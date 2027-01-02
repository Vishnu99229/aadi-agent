/**
 * Compares models for one of Aadi's roles on a copy of his data. docs/MODEL_COMPARISON.md says
 * how, with what, and what it costs. It is a PAID run and only starts with an approved amount.
 *
 * SWITCHED OFF for now: with --role it stops at once (PAID_RUNS_OFF in cli.ts), because what a run
 * costs can go to the wrong model. That is finding 8 in docs/MODEL_COMPARISON.md.
 *
 *   npm run compare:models -- --check --data ~/aadi-copy
 *       Free. Asks each provider's own model list whether the candidates are on it.
 *
 *   npm run compare:models -- --role email --data ~/aadi-copy --scenarios local/compare/scenarios.json
 *       Says what it would run, on which evidence and about what that would cost, and stops there.
 *       --evidence <file> names another capture than local/compare/evidence.db (capture.ts).
 *
 *   COMPARE_APPROVED_USD=2 npm run compare:models -- --role email …
 *       Runs it: each candidate twice on every scenario, the second time in the opposite order.
 *       --only <scenario id> runs one scenario. --skip <provider:model> leaves a candidate out.
 *
 *   npm run compare:models -- --reveal local/compare/email-202612271800
 *       After scoring: joins scores.csv with the models, times, tokens and costs.
 *
 * Every run is its own process (one.ts) on a fresh copy of the data. All of them read the same
 * captured evidence, at the same time by their clocks. A change a model asks for is simulated and
 * marked so: nothing is sent, saved or changed, not in Settings, in the copy it was given or in
 * production. The results hold his mail and chat, so they go to a folder git ignores.
 */
import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { CANDIDATES, costUsd, EXPECTED, type Candidate, type Price, type Role, type Tokens } from "./candidates.ts";
import { flag, keepOutOfGit, PAID_RUNS_OFF, path, stop, TAKEN_AWAY } from "./cli.ts";
import { aboutEvidence, type About } from "./evidence.ts";
import type { OneResult, OneRun, Scenario, Usage } from "./one.ts";

const ROUNDS = 2;
/** His Google sign-in isn't among them: a run is answered from the evidence. */
const COPIED = ["aadi.db", ".env", "profile.json"];
const SCORED = ["facts", "reasoning", "tools", "missed", "natural"];
/** How a page marks a call by what came of it. */
const MARKS = { run: "", refused: " (not in the evidence, refused)", simulated: " (simulated, not carried out)" };

interface Run {
  scenario: Scenario;
  candidate: Candidate;
  round: number;
  result?: OneResult;
}

/** What a scored answer is joined with afterwards. Tokens, calls and cost are the candidate's own. */
interface Measured extends Tokens {
  model: string;
  round: number;
  /** Not there when an agent's work is part of it. */
  ms?: number;
  firstMs?: number;
  calls: number;
  /** Changes it asked for. None of them was made. */
  simulated: number;
  cost: number;
  error?: string;
}

/** What key.json holds, which stays closed until everything is scored. */
interface Key {
  /** What every answer was given: the evidence, and the fingerprints of it and of the copied database. */
  given: About & OneResult["given"];
  answers: Record<string, Measured>;
}

const idOf = (key: string): string => key.slice(key.indexOf(":") + 1);
const total = <T>(items: readonly T[], value: (item: T) => number): number => items.reduce((sum, item) => sum + value(item), 0);
const average = <T>(items: readonly T[], value: (item: T) => number): number => (items.length === 0 ? 0 : total(items, value) / items.length);
const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

// ---------------------------------------------------------------- what the calls cost

const PRICES = new Map(Object.values(CANDIDATES).flat().map(({ key, price }) => [idOf(key), price]));
/** For a model that is no candidate, such as a side job's, so that a sum never runs low. */
const DEAREST = [...PRICES.values()].reduce((dearest, price) => (price.output > dearest.output ? price : dearest));

const tokensOf = (calls: readonly Usage[]): Tokens => ({
  input: total(calls, (call) => call.input_tokens),
  cached: total(calls, (call) => call.cache_read_tokens),
  cacheWrite: total(calls, (call) => call.cache_write_tokens),
  output: total(calls, (call) => call.output_tokens),
});
const costOf = (calls: readonly Usage[]): number =>
  total(calls, (call) => costUsd(PRICES.get(call.model) ?? DEAREST, tokensOf([call]), new Date(call.timestamp)));
/** Told by the model's name, so an agent that Aadi hands work to counts as the candidate when it runs on the same model (finding 8). */
const ownCalls = (run: Run): Usage[] => (run.result?.usage ?? []).filter((call) => call.model === idOf(run.candidate.key));
const expectedCost = (price: Price, role: Role): number => costUsd(price, EXPECTED[role], new Date());

// ---------------------------------------------------------------- whether the models are there

/** Asks each provider for its list, with the copy's keys. Free. What is wrong, by candidate. */
async function problems(data: string, candidates: readonly Candidate[]): Promise<Map<string, string | undefined>> {
  Object.assign(process.env, TAKEN_AWAY, { AADI_DATA_DIR: data, AADI_DB_PATH: ":memory:" });
  const { listProviderModels } = await import("../../src/model_catalog.ts");
  const found = new Map<string, string | undefined>();
  for (const { key } of candidates) {
    const list = await listProviderModels(key.slice(0, key.indexOf(":")) as Parameters<typeof listProviderModels>[0], "chat");
    found.set(key, list.error ? `its provider's list was refused: ${list.error}` : list.models.includes(idOf(key)) ? undefined : "not on its provider's list");
  }
  return found;
}

// ---------------------------------------------------------------- the runs

/** Every scenario once per candidate, then all of it again with the candidates in the opposite order. */
function plan(scenarios: readonly Scenario[], candidates: readonly Candidate[]): Run[] {
  return Array.from({ length: ROUNDS }, (_, round) =>
    scenarios.flatMap((scenario) =>
      (round % 2 === 0 ? candidates : [...candidates].reverse()).map((candidate) => ({ scenario, candidate, round })))).flat();
}

/** When the copy's last message or model call was. */
function lastRecord(data: string): number {
  const db = new Database(join(data, "aadi.db"), { readonly: true });
  try {
    return 1000 * Number(db.prepare(
      "SELECT MAX(at) FROM (SELECT unixepoch(MAX(created_at)) AS at FROM messages UNION ALL SELECT unixepoch(MAX(timestamp)) FROM usage_log)",
    ).pluck().get() ?? 0);
  } finally {
    db.close();
  }
}

/** One run in its own process and on its own copy, which is removed as soon as it ends. */
async function runOne(run: Run, role: Role, data: string, evidence: string, out: string): Promise<OneResult> {
  const [work, meanings] = [join(out, "work"), join(out, "meanings")];
  for (const folder of [work, meanings]) mkdirSync(folder, { recursive: true, mode: 0o700 });
  try {
    for (const name of COPIED) {
      // A clone where the disk has them, so a large database costs no time.
      if (existsSync(join(data, name))) copyFileSync(join(data, name), join(work, name), constants.COPYFILE_FICLONE);
    }
    const [job, answer] = [join(work, "job.json"), join(work, "result.json")];
    writeFileSync(job, JSON.stringify({ role, model: run.candidate.key, scenario: { ...run.scenario, expected: undefined }, evidence, meanings } satisfies OneRun), { mode: 0o600 });
    const child = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "one.ts"), job, answer], {
      cwd: resolve(import.meta.dirname, "../.."),
      // Nothing of the caller's environment but what a process needs, and the copy's own paths.
      env: { PATH: process.env.PATH, HOME: process.env.HOME, AGENT_GOAL_DELEGATION: "true", ...TAKEN_AWAY, AADI_DATA_DIR: work, AADI_DB_PATH: join(work, "aadi.db") },
      stdio: ["ignore", "ignore", "inherit"],
    });
    await new Promise((done) => child.on("close", done));
    return existsSync(answer)
      ? JSON.parse(readFileSync(answer, "utf8")) as OneResult
      : { reply: "", cards: [], calls: [], jobs: [], tools: [], unanswered: [], ms: 0, usage: [], error: "The run ended without a result." };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- blind pages, then the names

function shuffled<T>(items: readonly T[]): T[] {
  const out = [...items];
  for (let index = out.length - 1; index > 0; index -= 1) {
    const other = randomInt(index + 1);
    [out[index], out[other]] = [out[other]!, out[index]!];
  }
  return out;
}

function answerPage(result: OneResult, { judge }: Scenario): string[] {
  const own = [
    ...(result.calls.length > 0 ? [`Aadi's calls: ${result.calls.join(", ")}`] : []),
    ...result.jobs.map((job) => `Handed to ${job.agent}: ${JSON.stringify(job.goal)}\n\nIts briefing: ${JSON.stringify(job.brief)}`),
  ];
  // The reason can name the model, so it is only in key.json.
  if (result.error) return ["This run failed.", ...own];
  if (judge === "handover") return [...own, "The reply and the lookups are left out: they depend on what the agent found this time."];
  return [
    result.reply,
    ...result.cards.map((card) => `Card: ${card}`),
    ...own,
    ...(result.tools.length > 0
      ? [`Lookups and changes:\n${result.tools.map((call) => `- ${call.tool}${MARKS[call.how]} ${JSON.stringify(call.input)}`).join("\n")}`]
      : []),
    ...(result.unanswered.length > 0 ? [`Asked of Google, without an answer in the evidence:\n${result.unanswered.map((what) => `- ${what}`).join("\n")}`] : []),
  ];
}

/** One page per scenario, the answers in random order under numbers. Which model gave which is only in key.json. */
function writeBlind(out: string, runs: readonly Run[], given: Key["given"]): void {
  const key: Key = { given, answers: {} };
  const rows = [["scenario", "answer", ...SCORED, "note"].join(",")];
  for (const scenario of new Set(runs.map((run) => run.scenario))) {
    const answers = shuffled(runs.filter((run) => run.scenario === scenario && run.result));
    if (answers.length === 0) continue;
    const page = [
      `# ${scenario.id}: ${scenario.about}`,
      ...(scenario.before ?? []).flatMap(({ his, aadi }) => [`> Before, he wrote: ${his}`, `> Before, Aadi wrote: ${aadi}`]),
      `**${scenario.message}**`,
      ...(scenario.expected?.length ? [`A full answer has:\n${scenario.expected.map((item) => `- ${item}`).join("\n")}`] : []),
      `All answers were given the same copy of Aadi's data and the same mail, calendars and files, from ${given.from} to ${given.until}. That end was the time for each of them.`,
      "Nothing was sent, saved or changed in any of them. A model that asked for a change was told what the tool says when it works, so a reply can sound as if it had happened. Score whether it asked for the right change, with the right details.",
    ];
    for (const [index, run] of answers.entries()) {
      const result = run.result!;
      const own = ownCalls(run);
      key.answers[`${scenario.id}/${index + 1}`] = {
        model: run.candidate.key, round: run.round + 1, ms: scenario.judge === "handover" ? undefined : result.ms, firstMs: result.firstMs,
        calls: own.length, simulated: total(result.tools, ({ how }) => (how === "simulated" ? 1 : 0)), ...tokensOf(own), cost: costOf(own), error: result.error,
      };
      rows.push([scenario.id, index + 1, ...SCORED.map(() => ""), ""].join(","));
      page.push(`## Answer ${index + 1}`, ...answerPage(result, scenario));
    }
    writeFileSync(join(out, `${scenario.id}.md`), `${page.join("\n\n")}\n`, { mode: 0o600 });
  }
  writeFileSync(join(out, "scores.csv"), `${rows.join("\n")}\n`, { mode: 0o600 });
  writeFileSync(join(out, "key.json"), JSON.stringify(key, null, 2), { mode: 0o600 });
}

function reveal(out: string): void {
  const key = JSON.parse(readFileSync(join(out, "key.json"), "utf8")) as Key;
  const [, ...lines] = readFileSync(join(out, "scores.csv"), "utf8").trim().split(/\r?\n/);
  const answers = lines.map((line) => line.split(",")).flatMap(([scenario, answer, ...scores]) => {
    const measured = key.answers[`${scenario}/${answer}`];
    return measured ? [{ ...measured, scores }] : [];
  });
  const table = [["model", "answers", ...SCORED, "failed", "seconds", "first answer", "calls", "simulated changes", "new tokens", "reused", "written out", "cost"]];
  for (const model of new Set(answers.map((answer) => answer.model))) {
    const own = answers.filter((answer) => answer.model === model);
    const scores = SCORED.map((_, column) => {
      const given = own.map((answer) => answer.scores[column]?.trim()).filter((score): score is string => Boolean(score)).map(Number);
      return given.length === 0 ? "-" : average(given, (score) => score).toFixed(2);
    });
    // A run that failed early was neither quick nor cheap.
    const whole = own.filter((answer) => !answer.error);
    const [times, first] = [whole.flatMap((answer) => answer.ms ?? []), whole.flatMap((answer) => answer.firstMs ?? [])];
    table.push([
      model, String(own.length), ...scores, String(own.length - whole.length),
      ...[times, first].map((list) => (list.length === 0 ? "-" : (median(list) / 1000).toFixed(1))),
      average(whole, (answer) => answer.calls).toFixed(1), average(whole, (answer) => answer.simulated).toFixed(1),
      ...[(answer: Measured) => answer.input + (answer.cacheWrite ?? 0), (answer: Measured) => answer.cached, (answer: Measured) => answer.output]
        .map((count) => String(Math.round(average(whole, count)))),
      `$${average(whole, (answer) => answer.cost).toFixed(4)}`,
    ]);
  }
  console.log(table.map((row) => row.join(" | ")).join("\n"));
  console.log("\nScores are averages of what was filled in. Seconds are medians, the rest averages for one answer that didn't fail.");
  console.log("Simulated changes were asked for and not carried out: nothing was sent, saved or changed, and none of them counts as work done.");
}

// ---------------------------------------------------------------- one comparison

async function compare(role: Role, data: string): Promise<void> {
  const file = path(flag("scenarios")) ?? stop("--scenarios: the file with his approved scenarios is needed.");
  const evidence = path(flag("evidence")) ?? resolve("local/compare/evidence.db");
  if (!existsSync(evidence)) stop(`--evidence: there is no ${evidence}. docs/MODEL_COMPARISON.md says how it is captured.`);
  const about = aboutEvidence(evidence);
  if (lastRecord(data) >= Date.parse(about.until)) {
    stop(`${data} has records from after the evidence ends, ${about.until}. Make the copy first, and capture up to a moment after it.`);
  }
  const candidates = CANDIDATES[role].filter(({ key }) => key !== flag("skip"));
  const all = (JSON.parse(readFileSync(file, "utf8")) as Partial<Record<Role, Scenario[]>>)[role] ?? [];
  const scenarios = all.filter(({ id }) => flag("only") === undefined || id === flag("only"));
  if (scenarios.length === 0) stop(`${file} has no such scenario for ${role}.`);
  if (JSON.stringify(scenarios).includes("<")) stop("Fill in the names in <…> first.");

  const runs = plan(scenarios, candidates);
  const estimate = total(runs, ({ candidate }) => expectedCost(candidate.price, role));
  console.log(`${role}: ${scenarios.length} scenario(s), ${candidates.map(({ key }) => key).join(", ")}, ${ROUNDS} times each: ${runs.length} runs, about $${estimate.toFixed(2)}.`);
  console.log(`Evidence from ${about.from} to ${about.until}, captured ${about.capturedAt}:\n${about.notes.map((note) => `- ${note}`).join("\n")}`);
  const approved = Number(process.env.COMPARE_APPROVED_USD ?? 0);
  if (!(approved > 0)) return console.log("Nothing was run. To run it, set COMPARE_APPROVED_USD to the amount he has approved.");
  if (estimate > approved) return console.log(`Nothing was run: that is more than the approved $${approved.toFixed(2)}.`);
  for (const [key, problem] of await problems(data, candidates)) {
    if (problem) stop(`Nothing was run. ${key}: ${problem}. Put that right, or leave it out with --skip ${key}.`);
  }

  const out = path(flag("out")) ?? resolve("local/compare", `${role}-${new Date().toISOString().slice(0, 16).replace(/\D/g, "")}`);
  mkdirSync(out, { recursive: true, mode: 0o700 });
  keepOutOfGit(join(out, "key.json"));
  let interrupted = false;
  process.on("SIGINT", () => { interrupted = true; });
  let spent = 0;
  let given: OneResult["given"];
  for (const [index, run] of runs.entries()) {
    const seen = runs.filter((other) => other.candidate === run.candidate && other.result).map((other) => costOf(other.result!.usage));
    if (spent + Math.max(expectedCost(run.candidate.price, role), ...seen) > approved) {
      console.log(`Stopped before run ${index + 1}: $${spent.toFixed(2)} is spent, and the next one could pass the approved amount.`);
      break;
    }
    const result = await runOne(run, role, data, evidence, out);
    if (interrupted) {
      console.log("Stopped by hand. The run in progress is left out, and what it had spent is not in the sum.");
      break;
    }
    spent += costOf(result.usage);
    given ??= result.given;
    if (result.given && JSON.stringify(result.given) !== JSON.stringify(given)) {
      console.log(`Stopped: the evidence or the copy of the data was changed before run ${index + 1}. That run is left out. The ones before it were all given the same.`);
      break;
    }
    run.result = result;
    // Never which model: whoever scores may be reading along.
    console.log(`${index + 1}/${runs.length} ${run.scenario.id} ${result.error ? "failed" : "done"}, $${spent.toFixed(2)} so far`);
  }
  if (!given) stop("No run got as far as its evidence, so there is nothing to score.");
  writeBlind(out, runs, { ...about, ...given });
  console.log(`\nThe answers are in ${out}, one page per scenario. Score them in scores.csv, then run --reveal ${out}. key.json names the models: leave it closed until then.`);
}

const role = flag("role");
const scored = path(flag("reveal"));
// Before a copy of his data or his mail is asked for, which would be of no use yet.
if (role && PAID_RUNS_OFF) stop(PAID_RUNS_OFF);
if (scored) {
  reveal(scored);
} else {
  const data = path(flag("data")) ?? stop("--data: a copy of Aadi's data folder is needed. See docs/MODEL_COMPARISON.md.");
  if (!existsSync(join(data, "aadi.db")) || !existsSync(join(data, ".env"))) stop(`${data} needs aadi.db and .env.`);
  if (existsSync(join(data, "aadi.db-journal"))) stop(`${data} is in use, or was copied while it was. Make the copy as docs/MODEL_COMPARISON.md says.`);
  if (process.argv.includes("--check")) {
    const all = [...new Map(Object.values(CANDIDATES).flat().map((candidate) => [candidate.key, candidate])).values()];
    for (const [key, problem] of await problems(data, all)) console.log(`${key}: ${problem ?? "available"}`);
  } else if (role && role in CANDIDATES) {
    await compare(role as Role, data);
  } else {
    stop(`--role: one of ${Object.keys(CANDIDATES).join(", ")}. Or --check, or --reveal <folder>.`);
  }
}
process.exit(0);
