/**
 * Compares models for one of Aadi's roles on a copy of his data. docs/MODEL_COMPARISON.md says
 * how, with what, and what it costs. It is a PAID run and only starts with an approved amount.
 *
 *   npm run compare:models -- --check --data ~/aadi-copy
 *       Free. Asks each provider's own model list whether the candidates are on it.
 *
 *   npm run compare:models -- --role email --data ~/aadi-copy --scenarios local/compare/scenarios.json --until 2026-12-27T18:00:00+05:30
 *       Says what it would run and about what that would cost, and stops there.
 *
 *   COMPARE_APPROVED_USD=2 npm run compare:models -- --role email …
 *       Runs it: each candidate twice on every scenario, the second time in the opposite order.
 *       --only <scenario id> runs one scenario. --skip <provider:model> leaves a candidate out.
 *
 *   npm run compare:models -- --reveal local/compare/email-202612271800
 *       After scoring: joins scores.csv with the models, times, tokens and costs.
 *
 * Every run gets a fresh copy of the data and is its own process (one.ts), which can only read.
 * Settings, the copy it was given and production are never changed. The results hold his mail and
 * chat, so they go to a folder git ignores.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { CANDIDATES, costUsd, EXPECTED, type Candidate, type Price, type Role, type Tokens } from "./candidates.ts";
import type { OneResult, OneRun, Scenario, Usage } from "./one.ts";

const ROUNDS = 2;
const COPIED = ["aadi.db", ".env", "google-credentials.json", "google-token.json", "google-token-work.json"];
/** What a run has no use for. A value here, an empty one too, wins over the copied .env. */
const TAKEN_AWAY = {
  TELEGRAM_BOT_TOKEN: "comparison",
  VOICE_CALLS_ENABLED: "false", VOICE_CALL_URL: "",
  CRM_LEADS_ENABLED: "false", ZOHO_MCP_URL: "",
  CURSOR_API_KEY: "", GITHUB_TOKEN: "", AUTO_DEPLOY: "false",
  A2A_SERVER_ENABLED: "false", A2A_REMOTE_AGENTS: "",
  // The laptop model would answer in a candidate's place.
  LOCAL_MODEL_ENABLED: "false", AGENT_GOAL_AGENT_BACKENDS: "",
};
const SCORED = ["facts", "reasoning", "tools", "missed", "natural"];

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
  ms: number;
  firstMs?: number;
  calls: number;
  cost: number;
  error?: string;
}

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const at = args.indexOf(`--${name}`);
  return at < 0 ? undefined : args[at + 1];
};
const path = (value: string | undefined): string | undefined => value && resolve(value.replace(/^~(?=\/)/, homedir()));
const stop = (message: string): never => {
  console.log(message);
  process.exit(1);
};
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

/** One run in its own process and on its own copy, which is removed as soon as it ends. */
async function runOne(run: Run, role: Role, data: string, until: string, work: string): Promise<OneResult> {
  mkdirSync(work, { recursive: true, mode: 0o700 });
  try {
    for (const name of COPIED) {
      // A clone where the disk has them, so a large database costs no time.
      if (existsSync(join(data, name))) copyFileSync(join(data, name), join(work, name), constants.COPYFILE_FICLONE);
    }
    const [job, answer] = [join(work, "job.json"), join(work, "result.json")];
    writeFileSync(job, JSON.stringify({ role, model: run.candidate.key, scenario: { ...run.scenario, expected: undefined }, until } satisfies OneRun), { mode: 0o600 });
    const child = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "one.ts"), job, answer], {
      cwd: resolve(import.meta.dirname, "../.."),
      // Nothing of the caller's environment but what a process needs, and the copy's own paths.
      env: { PATH: process.env.PATH, HOME: process.env.HOME, AGENT_GOAL_DELEGATION: "true", ...TAKEN_AWAY, AADI_DATA_DIR: work, AADI_DB_PATH: join(work, "aadi.db") },
      stdio: ["ignore", "ignore", "inherit"],
    });
    await new Promise((done) => child.on("close", done));
    return existsSync(answer)
      ? JSON.parse(readFileSync(answer, "utf8")) as OneResult
      : { reply: "", cards: [], calls: [], jobs: [], tools: [], ms: 0, usage: [], error: "The run ended without a result." };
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

function answerPage(result: OneResult): string[] {
  return [
    // The reason can name the model, so it is only in key.json.
    result.error ? "This run failed." : result.reply,
    ...result.cards.map((card) => `Card: ${card}`),
    ...(result.calls.length > 0 ? [`Aadi's calls: ${result.calls.join(", ")}`] : []),
    ...result.jobs.map((job) => `Handed to ${job.agent}: ${JSON.stringify(job.goal)}\n\nIts briefing: ${JSON.stringify(job.brief)}`),
    ...(result.tools.length > 0
      ? [`Lookups and changes:\n${result.tools.map((call) => `- ${call.tool}${call.run ? "" : " (recorded, not run)"} ${JSON.stringify(call.input)}`).join("\n")}`]
      : []),
  ];
}

/** One page per scenario, the answers in random order under numbers. Which model gave which is only in key.json. */
function writeBlind(out: string, runs: readonly Run[]): void {
  const key: Record<string, Measured> = {};
  const rows = [["scenario", "answer", ...SCORED, "note"].join(",")];
  for (const scenario of new Set(runs.map((run) => run.scenario))) {
    const answers = shuffled(runs.filter((run) => run.scenario === scenario && run.result));
    if (answers.length === 0) continue;
    const page = [
      `# ${scenario.id}: ${scenario.about}`,
      ...(scenario.before ?? []).flatMap(({ his, aadi }) => [`> Before, he wrote: ${his}`, `> Before, Aadi wrote: ${aadi}`]),
      `**${scenario.message}**`,
      ...(scenario.expected?.length ? [`A full answer has:\n${scenario.expected.map((item) => `- ${item}`).join("\n")}`] : []),
    ];
    for (const [index, run] of answers.entries()) {
      const result = run.result!;
      const own = ownCalls(run);
      key[`${scenario.id}/${index + 1}`] = {
        model: run.candidate.key, round: run.round + 1, ms: result.ms, firstMs: result.firstMs,
        calls: own.length, ...tokensOf(own), cost: costOf(own), error: result.error,
      };
      rows.push([scenario.id, index + 1, ...SCORED.map(() => ""), ""].join(","));
      page.push(`## Answer ${index + 1}`, ...answerPage(result));
    }
    writeFileSync(join(out, `${scenario.id}.md`), `${page.join("\n\n")}\n`, { mode: 0o600 });
  }
  writeFileSync(join(out, "scores.csv"), `${rows.join("\n")}\n`, { mode: 0o600 });
  writeFileSync(join(out, "key.json"), JSON.stringify(key, null, 2), { mode: 0o600 });
}

function reveal(out: string): void {
  const key = JSON.parse(readFileSync(join(out, "key.json"), "utf8")) as Record<string, Measured>;
  const [, ...lines] = readFileSync(join(out, "scores.csv"), "utf8").trim().split(/\r?\n/);
  const answers = lines.map((line) => line.split(",")).flatMap(([scenario, answer, ...scores]) => {
    const measured = key[`${scenario}/${answer}`];
    return measured ? [{ ...measured, scores }] : [];
  });
  const table = [["model", "answers", ...SCORED, "failed", "seconds", "first answer", "calls", "new tokens", "reused", "written out", "cost"]];
  for (const model of new Set(answers.map((answer) => answer.model))) {
    const own = answers.filter((answer) => answer.model === model);
    const scores = SCORED.map((_, column) => {
      const given = own.map((answer) => answer.scores[column]?.trim()).filter((score): score is string => Boolean(score)).map(Number);
      return given.length === 0 ? "-" : average(given, (score) => score).toFixed(2);
    });
    // A run that failed early was neither quick nor cheap.
    const whole = own.filter((answer) => !answer.error);
    const first = whole.flatMap((answer) => answer.firstMs ?? []);
    table.push([
      model, String(own.length), ...scores, String(own.length - whole.length),
      (median(whole.map((answer) => answer.ms)) / 1000).toFixed(1), first.length === 0 ? "-" : (median(first) / 1000).toFixed(1),
      average(whole, (answer) => answer.calls).toFixed(1),
      ...[(answer: Measured) => answer.input + (answer.cacheWrite ?? 0), (answer: Measured) => answer.cached, (answer: Measured) => answer.output]
        .map((count) => String(Math.round(average(whole, count)))),
      `$${average(whole, (answer) => answer.cost).toFixed(4)}`,
    ]);
  }
  console.log(table.map((row) => row.join(" | ")).join("\n"));
  console.log("\nScores are averages of what was filled in. Seconds are medians, tokens and cost averages for one answer that didn't fail.");
}

// ---------------------------------------------------------------- one comparison

async function compare(role: Role, data: string): Promise<void> {
  const file = path(flag("scenarios")) ?? stop("--scenarios: the file with his approved scenarios is needed.");
  const until = flag("until") ?? stop("--until: the research period's last moment is needed, so every run sees the same mail.");
  if (Number.isNaN(Date.parse(until))) stop(`--until ${until} is no date.`);
  const candidates = CANDIDATES[role].filter(({ key }) => key !== flag("skip"));
  const all = (JSON.parse(readFileSync(file, "utf8")) as Partial<Record<Role, Scenario[]>>)[role] ?? [];
  const scenarios = all.filter(({ id }) => flag("only") === undefined || id === flag("only"));
  if (scenarios.length === 0) stop(`${file} has no such scenario for ${role}.`);
  if (JSON.stringify(scenarios).includes("<")) stop("Fill in the names in <…> first.");

  const runs = plan(scenarios, candidates);
  const estimate = total(runs, ({ candidate }) => expectedCost(candidate.price, role));
  console.log(`${role}: ${scenarios.length} scenario(s), ${candidates.map(({ key }) => key).join(", ")}, ${ROUNDS} times each: ${runs.length} runs, about $${estimate.toFixed(2)}.`);
  const approved = Number(process.env.COMPARE_APPROVED_USD ?? 0);
  if (!(approved > 0)) return console.log("Nothing was run. To run it, set COMPARE_APPROVED_USD to the amount he has approved.");
  if (estimate > approved) return console.log(`Nothing was run: that is more than the approved $${approved.toFixed(2)}.`);
  for (const [key, problem] of await problems(data, candidates)) {
    if (problem) stop(`Nothing was run. ${key}: ${problem}. Put that right, or leave it out with --skip ${key}.`);
  }

  const out = path(flag("out")) ?? resolve("local/compare", `${role}-${new Date().toISOString().slice(0, 16).replace(/\D/g, "")}`);
  mkdirSync(out, { recursive: true, mode: 0o700 });
  // 1: inside a repository that would take the folder in. 0 is ignored, 128 is no repository.
  if (spawnSync("git", ["-C", out, "check-ignore", "-q", join(out, "key.json")]).status === 1) {
    stop(`Nothing was run. ${out} could be committed: choose a folder under local/ or outside the repository.`);
  }
  let interrupted = false;
  process.on("SIGINT", () => { interrupted = true; });
  let spent = 0;
  for (const [index, run] of runs.entries()) {
    const seen = runs.filter((other) => other.candidate === run.candidate && other.result).map((other) => costOf(other.result!.usage));
    if (spent + Math.max(expectedCost(run.candidate.price, role), ...seen) > approved) {
      console.log(`Stopped before run ${index + 1}: $${spent.toFixed(2)} is spent, and the next one could pass the approved amount.`);
      break;
    }
    const result = await runOne(run, role, data, until, join(out, "work"));
    if (interrupted) {
      console.log("Stopped by hand. The run in progress is left out, and what it had spent is not in the sum.");
      break;
    }
    run.result = result;
    spent += costOf(result.usage);
    // Never which model: whoever scores may be reading along.
    console.log(`${index + 1}/${runs.length} ${run.scenario.id} ${result.error ? "failed" : "done"}, $${spent.toFixed(2)} so far`);
  }
  writeBlind(out, runs);
  console.log(`\nThe answers are in ${out}, one page per scenario. Score them in scores.csv, then run --reveal ${out}. key.json names the models: leave it closed until then.`);
}

const role = flag("role");
const scored = path(flag("reveal"));
if (scored) {
  reveal(scored);
} else {
  const data = path(flag("data")) ?? stop("--data: a copy of Aadi's data folder is needed. See docs/MODEL_COMPARISON.md.");
  if (!existsSync(join(data, "aadi.db")) || !existsSync(join(data, ".env"))) stop(`${data} needs aadi.db and .env.`);
  if (existsSync(join(data, "aadi.db-journal"))) stop(`${data} is in use, or was copied while it was. Make the copy as docs/MODEL_COMPARISON.md says.`);
  if (args.includes("--check")) {
    const all = [...new Map(Object.values(CANDIDATES).flat().map((candidate) => [candidate.key, candidate])).values()];
    for (const [key, problem] of await problems(data, all)) console.log(`${key}: ${problem ?? "available"}`);
  } else if (role && role in CANDIDATES) {
    await compare(role as Role, data);
  } else {
    stop(`--role: one of ${Object.keys(CANDIDATES).join(", ")}. Or --check, or --reveal <folder>.`);
  }
}
process.exit(0);
