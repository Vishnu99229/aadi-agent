/**
 * One run of the model comparison. run.ts starts it in a process of its own, on a copy of the
 * data folder that is thrown away afterwards. It can look things up and nothing else:
 *
 * - a tool that isn't declared a read is recorded with its arguments and not run;
 * - Google takes only requests that read, and Gmail shows nothing from after the period;
 * - the keys for Telegram, calls, CRM and code builds are not in its environment (run.ts).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { google } from "googleapis";
import type { Role } from "./candidates.ts";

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
}

export interface OneRun {
  role: Role;
  model: string;
  scenario: Scenario;
  /** The research period's last moment, ISO 8601. */
  until: string;
}

export interface Usage {
  timestamp: string;
  /** The model's id, without its provider. */
  model: string;
  input_tokens: number;
  cache_write_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
}

export interface OneResult {
  reply: string;
  cards: string[];
  /** Aadi's own calls in order, handing work over and opening a job among them. */
  calls: string[];
  /** Work handed to an agent, with the briefing it got. */
  jobs: Array<{ agent: string; goal: unknown; brief: unknown }>;
  /** Every lookup and change asked for, by Aadi and by the agents it used. */
  tools: Array<{ tool: string; input: unknown; run: boolean }>;
  ms: number;
  firstMs?: number;
  usage: Usage[];
  error?: string;
}

const [jobPath, resultPath] = process.argv.slice(2) as [string, string];
const { role, model, scenario, until } = JSON.parse(readFileSync(jobPath, "utf8")) as OneRun;

const { config } = await import("../../src/config.ts");
const { GOOGLE_API_TIMEOUT_MS } = await import("../../src/google/auth.ts");
const { tools } = await import("../../src/tools/index.ts");
const { runOwnerTurn } = await import("../../src/agents/orchestrator.ts");
const { onlyReads } = await import("../../src/agents/registry.ts");
const { startWorkflow } = await import("../../src/agents/engine.ts");
const { issueGrant } = await import("../../src/agents/auth.ts");
const { currentMessageRow } = await import("../../src/agents/job_brief.ts");
const { jobReport } = await import("../../src/agents/job_report.ts");
const { jobBrief, lastDelegatedWorkflow, listWorkflowTasks, parseTaskInput } = await import("../../src/agents/store.ts");
const { setAgentModelSetting } = await import("../../src/models/agent_models.ts");
const { db, saveMessage } = await import("../../src/db.ts");

const chatId = config.ownerTelegramId;
/** A Telegram message id no message in the copy has. */
const confirmation = { chatId, messageId: 1_000_000_000 };

// ---- Google: requests that read, and mail up to the end of the period.

const MAIL_LISTS = ["/messages", "/threads", "/drafts"];
/** The one read Google takes as a POST: when he is free. */
const FREE_BUSY = "/freeBusy";
const end = Date.parse(until);

google.options({
  timeout: GOOGLE_API_TIMEOUT_MS,
  adapter: async (options, send) => {
    const url = new URL(String(options.url));
    if ((options.method ?? "GET").toUpperCase() !== "GET" && !url.pathname.endsWith(FREE_BUSY)) {
      throw new Error("Refused: a comparison run only reads.");
    }
    const mail = url.pathname.includes("/gmail/");
    if (mail && MAIL_LISTS.some((list) => url.pathname.endsWith(list))) {
      const query = url.searchParams.get("q");
      const before = `before:${Math.floor(end / 1000)}`;
      url.searchParams.set("q", query ? `(${query}) ${before}` : before);
      options.url = url;
    }
    const response = await send(options);
    // A conversation is returned whole, with what came after the period.
    const thread = response.data as { messages?: Array<{ internalDate?: string | null }> } | undefined;
    if (mail && url.pathname.includes("/threads/") && Array.isArray(thread?.messages)) {
      thread.messages = thread.messages.filter(({ internalDate }) => !internalDate || Number(internalDate) < end);
    }
    return response;
  },
});

// ---- Tools: a read runs, anything else is only recorded.

const result: OneResult = { reply: "", cards: [], calls: [], jobs: [], tools: [], ms: 0, usage: [] };
for (const [name, tool] of Object.entries(tools)) {
  const reads = onlyReads(name);
  tools[name] = {
    ...tool,
    handler: (input, turn) => {
      result.tools.push({ tool: name, input, run: reads });
      // Answered as in real use, so the reply is one he could get. The scoring page says it did not run.
      return reads ? tool.handler(input, turn) : "Done.";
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
    .map(({ tool_name }) => tool_name);
  // Newest first, back to the first job this run started.
  for (let back = 0; ; back += 1) {
    const job = lastDelegatedWorkflow(chatId, back);
    if (!job || Date.parse(job.created_at) < startedAt) break;
    result.jobs.unshift(...listWorkflowTasks(job.workflow_id).map((task) => ({
      agent: task.agent_id, goal: parseTaskInput(task).goal, brief: jobBrief(task.task_id),
    })));
  }
}
result.usage = db.prepare(
  "SELECT timestamp, model, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens FROM usage_log WHERE id > ? ORDER BY id",
).all(firstUsage) as Usage[];
// Without a model that answers, Aadi says so in a line of its own. That is no answer to score.
if (!result.usage.some((call) => model.endsWith(`:${call.model}`))) result.error ??= "The model never answered.";
writeFileSync(resultPath, JSON.stringify(result, null, 2), { mode: 0o600 });
process.exit(0);
