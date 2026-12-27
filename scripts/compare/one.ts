/**
 * One run of the model comparison. run.ts starts it in a process of its own, on a copy of the
 * data folder that is thrown away afterwards. Every model finds the same surroundings, and can
 * look things up in them and nothing else:
 *
 * - its clock starts at the end of the evidence's period, and it reaches nothing but the models;
 * - Google's answers come from the evidence (replay.ts), and what isn't in there is refused;
 * - a tool that isn't declared a read is only simulated: its call is recorded and answered, and
 *   nothing is sent, saved or changed;
 * - the keys for Telegram, calls, CRM and code builds are not in its environment (run.ts).
 */
import { readFileSync, writeFileSync } from "node:fs";
import type { Role } from "./candidates.ts";
import { PAID_RUNS_OFF, stop } from "./cli.ts";
import { aboutEvidence, fingerprint } from "./evidence.ts";
import { keepMeanings, reachOnlyModels, setClock, setDatabaseClock } from "./isolation.ts";

export interface Scenario {
  id: string;
  /** What it is for: "correction", "draft". */
  about: string;
  /** Earlier messages this one follows, his and Aadi's by turns, put after the copied chat. */
  before?: Array<{ his: string; aadi: string }>;
  /** What he writes. For an agent, the goal it is given. */
  message: string;
  /** What a full answer has to contain, approved by him before the run. Never shown to a model. */
  expected?: string[];
  /** Only the work Aadi hands to an agent is scored. What that agent finds then differs by itself between runs. */
  judge?: "handover";
}

export interface OneRun {
  role: Role;
  model: string;
  scenario: Scenario;
  /** The captured evidence, and the folder where the runs share their lookups by meaning. */
  evidence: string;
  meanings: string;
}

export interface Usage {
  /** When it really was: some prices depend on the hour. */
  timestamp: string;
  /** The model's id, without its provider. */
  model: string;
  input_tokens: number;
  cache_write_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
}

export interface OneResult {
  /** The fingerprints of what it was given: the evidence, and Aadi's database before the run. */
  given?: { evidence: string; database: string };
  reply: string;
  cards: string[];
  /** Aadi's own calls in order, handing work over and opening a job among them. One that would have changed something says that it wasn't carried out. */
  calls: string[];
  /** Work handed to an agent, with the briefing it got. */
  jobs: Array<{ agent: string; goal: unknown; brief: unknown }>;
  /** Every lookup and change asked for, by Aadi and by the agents it used. */
  tools: Array<{ tool: string; input: unknown; how: "run" | "refused" | "simulated" }>;
  /** What the evidence had no answer for, as the model was told. */
  unanswered: string[];
  ms: number;
  firstMs?: number;
  usage: Usage[];
  error?: string;
}

// The only place where a comparison calls a model, so the switch holds here too.
if (PAID_RUNS_OFF) stop(PAID_RUNS_OFF);

const [jobPath, resultPath] = process.argv.slice(2) as [string, string];
const { role, model, scenario, evidence, meanings } = JSON.parse(readFileSync(jobPath, "utf8")) as OneRun;
const { until, accounts } = aboutEvidence(evidence);
const given = { evidence: await fingerprint(evidence), database: await fingerprint(process.env.AADI_DB_PATH!) };

// ---- The clock and the network, before any of Aadi is loaded.

const clock = setClock(Date.parse(until));
reachOnlyModels();
const missedMeanings = keepMeanings(meanings);

const { config } = await import("../../src/config.ts");
const { google } = await import("googleapis");
const { GOOGLE_API_TIMEOUT_MS } = await import("../../src/google/auth.ts");
const { NOT_SHOWN_TO_HIM, toolOutcome } = await import("../../src/receipt.ts");
const { tools } = await import("../../src/tools/index.ts");
const { runOwnerTurn } = await import("../../src/agents/orchestrator.ts");
const { onlyReads, toolOwnership } = await import("../../src/agents/registry.ts");
const { startWorkflow } = await import("../../src/agents/engine.ts");
const { issueGrant } = await import("../../src/agents/auth.ts");
const { currentMessageRow } = await import("../../src/agents/job_brief.ts");
const { jobReport } = await import("../../src/agents/job_report.ts");
const { jobBrief, lastDelegatedWorkflow, listWorkflowTasks, parseTaskInput } = await import("../../src/agents/store.ts");
const { sweepCache } = await import("../../src/agents/cache.ts");
const { setAgentModelSetting } = await import("../../src/models/agent_models.ts");
const { clearRoleModel, EMBEDDINGS_ROLE, MODEL_ROLES } = await import("../../src/model_settings.ts");
const { db, saveMessage } = await import("../../src/db.ts");
const { replay, standInSignIns } = await import("./replay.ts");

const chatId = config.ownerTelegramId;
/** A Telegram message id no message in the copy has. */
const confirmation = { chatId, messageId: 1_000_000_000 };

const result: OneResult = { given, reply: "", cards: [], calls: [], jobs: [], tools: [], unanswered: [], ms: 0, usage: [] };

// ---- What it can look up: the evidence, and Aadi's own records in this copy.

standInSignIns(accounts);
google.options({
  timeout: GOOGLE_API_TIMEOUT_MS,
  fetchImplementation: replay(evidence, accounts, (what) => void result.unanswered.push(what)),
});
setDatabaseClock(db);
// Kept from lookups in production, which saw his live mail.
sweepCache(Date.parse("9999-01-01"));
// No side job of its own: the chat's summary stays the one stored in the copy, for every model.
for (const { id, group } of MODEL_ROLES) {
  if (group === "jobs" && id !== EMBEDDINGS_ROLE) clearRoleModel(id, "comparison");
}

/** Reads of what the evidence doesn't hold: the web, a sheet, the CRM, code builds, a panel in Telegram. */
const NOT_IN_EVIDENCE: ReadonlySet<string> = new Set([
  "web_search", "latest_release", "read_sheet", "find_crm_leads", "get_build", "list_recent_builds", "get_build_checks", "get_repo_state", "show_panel",
]);

/**
 * What a tool that would change something answers instead: what it says when it has worked, so the
 * model goes on as in real use. These words begin as the email tools' own do, because a result that
 * begins otherwise counts as their refusal (src/email_recovery.ts).
 */
const SIMULATED: Partial<Record<string, string>> = {
  draft_new_email: "Draft created. Waiting for his Send tap.",
  draft_reply: "Draft created. Waiting for his Send tap.",
  update_draft: "Draft saved. Waiting for his Send tap.",
  start_sequence: "Start card sent. Nothing starts before his tap.",
  send_email: "Sent to the address given.",
  confirm_send_pending_draft: "Sent the draft.",
  react_to_message: "Reacted.",
};

for (const [name, tool] of Object.entries(tools)) {
  const how = !onlyReads(name) ? "simulated" : NOT_IN_EVIDENCE.has(name) ? "refused" : "run";
  const waits = toolOwnership(name)?.effect === "draft";
  tools[name] = {
    ...tool,
    handler: (input, turn) => {
      result.tools.push({ tool: name, input, how });
      if (how === "refused") return toolOutcome("refused", "Not looked up: this isn't available right now.");
      if (how === "simulated") {
        // "no_op" is Aadi's status for a call that changed nothing, so no record takes it for done.
        return toolOutcome("no_op", SIMULATED[name] ?? (waits ? "Prepared. Waiting for his tap on the card." : `Done. ${NOT_SHOWN_TO_HIM}`));
      }
      // A file that is read isn't kept as a document of his, which takes a model of its own.
      return tool.handler(input, { ...turn, noChanges: true });
    },
  };
}

// ---- The run, in this copy only: the model to compare, and none to stand in for it.

setAgentModelSetting(role, { primary: model, fallbacks: [] }, "comparison");
for (const { his, aadi } of scenario.before ?? []) {
  saveMessage("user", his);
  saveMessage("assistant", aadi);
}

const lastRow = (table: "usage_log" | "messages"): number =>
  (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM ${table}`).get() as { id: number }).id;
const firstUsage = lastRow("usage_log");
const firstMessage = lastRow("messages");
const startedAt = Date.now();
clock.start();
try {
  if (role === "aadi") {
    const route: NonNullable<Parameters<typeof runOwnerTurn>[1]["route"]> = {};
    result.reply = await runOwnerTurn(scenario.message, {
      ownerText: scenario.message,
      guardText: scenario.message,
      chatId,
      sendConfirmation: confirmation,
      postCard: async (text, buttons) => {
        result.cards.push(`${text} [${buttons.flat().map((button) => button.text).join("] [")}]`);
      },
      route,
    });
    result.firstMs = route.report?.firstModelMs;
  } else {
    saveMessage("user", scenario.message);
    const job = await startWorkflow({
      title: `Comparison: ${scenario.id}`,
      origin: "delegate",
      chatId,
      grant: issueGrant({ source: "owner_chat", confirmation, ownerText: scenario.message }),
      tasks: [{
        key: role,
        agentId: role,
        capability: "goal",
        input: { goal: scenario.message },
        rules: { noChanges: true, scheduledChanges: [] },
        dependsOn: [],
        depth: 1,
        maxAttempts: 1,
        brief: { request: scenario.message, replies: "listed", others: [], chatId, messageId: currentMessageRow() },
      }],
    });
    result.reply = jobReport(job, { noChanges: true });
  }
} catch (error) {
  result.error = error instanceof Error ? error.message.slice(0, 300) : "failed";
}
result.ms = Date.now() - startedAt;

if (role === "aadi") {
  result.calls = (db.prepare("SELECT tool_name FROM messages WHERE id > ? AND role = 'tool' ORDER BY id").all(firstMessage) as Array<{ tool_name: string }>)
    .map(({ tool_name: name }) => (name in tools && !onlyReads(name) ? `${name} (not carried out)` : name));
  // Newest first, back to the first job this run started.
  for (let back = 0; ; back += 1) {
    const job = lastDelegatedWorkflow(chatId, back);
    if (!job || Date.parse(job.created_at) < startedAt) break;
    result.jobs.unshift(...listWorkflowTasks(job.workflow_id).map((task) => ({
      agent: task.agent_id, goal: parseTaskInput(task).goal, brief: jobBrief(task.task_id),
    })));
  }
}
result.usage = (db.prepare(
  "SELECT timestamp, model, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens FROM usage_log WHERE id > ? ORDER BY id",
).all(firstUsage) as Usage[]).map((call) => ({ ...call, timestamp: clock.real(call.timestamp).toISOString() }));
// Without a model that answers, Aadi says so in a line of its own. That is no answer to score.
if (!result.usage.some((call) => model.endsWith(`:${call.model}`))) result.error ??= "The model never answered.";
if (missedMeanings() > 0) result.error ??= "A lookup by meaning failed, so this run saw less than the others.";
writeFileSync(resultPath, JSON.stringify(result, null, 2), { mode: 0o600 });
process.exit(0);
