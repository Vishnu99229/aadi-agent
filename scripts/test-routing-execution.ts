/**
 * Phase 5 routing and execution (PR #65, as changed by PR #68):
 *   context-first orchestration — every owner turn enters Aadi's loop with its context; no
 *     code reads his wording to pick an agent (the hand-off is Aadi's own tool call);
 *   tool-less claims — there is no reply checker and no draft-claim recovery (PR #68). A
 *     claim with no tool behind it is never turned into a write, a retry or another model
 *     call; what code says about execution comes from records only. The model's own words
 *     go out as written: the accepted residual risk, documented on the PR;
 *   body_edits instructions — narrow finds; refused asks are not open.
 *
 * Scripted models prove the code's limits, not understanding.
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { runAgent, setToolInterceptorForTests } from "../src/agent.ts";
import { linkPublishedDraft, clearPendingAction } from "../src/action_context.ts";
import { issueGrant } from "../src/agents/auth.ts";
import { dispatchTool, newTurnContext } from "../src/agents/dispatch.ts";
import { runOwnerTurn, type Route } from "../src/agents/orchestrator.ts";
import * as orchestratorModule from "../src/agents/orchestrator.ts";
import { existsSync } from "node:fs";
import { config } from "../src/config.ts";
import { setCompleteForTests, type CompleteParams, type ToolCall } from "../src/llm.ts";
import { wrapForwardedContent } from "../src/security/owner_lock.ts";
import { applyBodyEdits } from "../src/draft_body.ts";
import { definition as updateDraftDefinition } from "../src/tools/update_draft.ts";
import { definition as draftNewEmailDefinition } from "../src/tools/draft_new_email.ts";
import { FORWARDED_TOOLS, type ToolTurn } from "../src/tools/index.ts";
import { toolSucceeded, type ToolStatus } from "../src/receipt.ts";
import { modelReply } from "./fakes.ts";

assert.equal(process.env.AADI_DB_PATH, ":memory:");
assert.equal(process.env.SEND_ON_COMMAND_ENABLED, "true");

const OWNER = config.ownerTelegramId;
const log = console.log;
console.log = () => undefined;
console.error = () => undefined;
console.warn = () => undefined;

let failures = 0;
function check(condition: boolean, message: string): void {
  if (condition) log(`  ok: ${message}`);
  else {
    failures += 1;
    log(`  FAIL: ${message}`);
  }
}

const OPEN = "draft-live";
const seedDraft = (draftId = OPEN): void => {
  linkPublishedDraft({
    chatId: OWNER,
    draftId,
    to: "hardik.singh@pinnacle.in",
    subject: "Availability tomorrow for a 30-min meeting",
    body: "Hi Hardik,\n\nAre you available tomorrow for a 30-minute meeting? Let me know a time that works for you and I will send a calendar invite once confirmed.\n\nIf tomorrow does not work, share a slot later in the week and I will align.",
    account: "work",
  });
};

const REVISE_INVITE =
  "Change the meeting duration to 20 minutes and remove the sentence about sending a calendar invite. Do not send it.";

// ================================================================== 1. no wording rules
log("- removed: keyword routing, direct answers and wording-based authorization");
{
  check(!existsSync("src/reply_checker.ts") && !existsSync("src/draft_claim_recovery.ts"),
    "no reply checker and no draft-claim recovery: nothing judges a reply or writes on a claim");
  check(!("pickRoute" in orchestratorModule) && !("tryDirectAnswer" in orchestratorModule), "the orchestrator has no keyword pre-route and no direct-answer shortcut");
  check(!existsSync("src/command_intent.ts"), "command_intent.ts (word patterns per command kind) is gone");
  const registry = readFileSync("src/agents/registry.ts", "utf8");
  check(!/routingHints|RoutingHints|patterns:/.test(registry), "specialists carry no routing patterns");
}

// ================================================================== 2. context-first: every turn enters Aadi
log("- orchestration: every turn enters Aadi's loop with its context, an email open or not");
{
  const offered: string[][] = [];
  const contexts: string[] = [];
  setCompleteForTests(async (params) => {
    offered.push(params.tools.flatMap((tool) => (tool.type === "function" ? [tool.name] : [])));
    contexts.push(JSON.stringify({ system: params.system, messages: params.messages }));
    return modelReply({ text: "Which meeting do you mean: the reseller sync tomorrow at 11?" });
  });
  const turn = async (text: string, messageId: number): Promise<Route | undefined> => {
    const route: { value?: Route } = {};
    await runOwnerTurn(text, {
      ownerText: text, guardText: text, chatId: OWNER,
      sendConfirmation: { chatId: OWNER, messageId },
      saveUserMessage: false, saveAssistantMessage: false, route,
    });
    return route.value;
  };
  clearPendingAction(OWNER);
  const closed = await turn("Remove Dorothy from the reseller meeting tomorrow.", 9001);
  seedDraft();
  const opened = await turn("Remove Dorothy from the reseller meeting tomorrow.", 9002);
  const revise = await turn(REVISE_INVITE, 9003);
  check(closed?.kind === "aadi" && opened?.kind === "aadi" && revise?.kind === "aadi", "no email open, an email open, a revision: each enters Aadi (no pre-route)");
  check(offered.every((names) => ["change_meeting_attendees", "list_events", "update_draft", "prepare_build", "delegate_tasks"].every((name) => names.includes(name)) && !names.includes("hand_off_to_agent")),
    "each turn offers the calendar tools, update_draft, the build tools and delegate_tasks, and no hand-off");
  const SUBJECT = "Availability tomorrow for a 30-min meeting";
  check(!contexts[0]!.includes(SUBJECT) && contexts[1]!.includes(SUBJECT) && contexts[2]!.includes(SUBJECT), "the open email is in Aadi's context only while it is open (records, not words)");
  setCompleteForTests(undefined);
  clearPendingAction(OWNER);
}

// ================================================================== 3. ordinary dispatch: no recovery boundary
log("- dispatch: an ordinary turn's draft writes run as called; there is no recovery slot");
{
  seedDraft();
  const ran: Array<{ name: string; input: unknown }> = [];
  setToolInterceptorForTests((call) => {
    ran.push({ name: call.name, input: call.input });
    if (call.name === "update_draft") return JSON.stringify({ draft_id: OPEN, changed: ["body"] });
    return "ok";
  });
  let seq = 0;
  const call = (name: string, input: Record<string, unknown>): ToolCall => ({ id: `b-${seq += 1}`, name, input, execution: "client" });
  const turn: ToolTurn = { iteration: 1, calledTools: [], confirmation: { chatId: OWNER, messageId: 7100 }, userText: REVISE_INVITE, modelCalled: true };
  const plain = newTurnContext({ title: "t", chatId: OWNER, grant: issueGrant({ source: "owner_chat", confirmation: turn.confirmation! }) });
  check(!("draftRecovery" in plain), "a turn context carries no draft-recovery slot");
  const edit = { draft_id: OPEN, body_edits: [{ find: "30-minute", replace: "20-minute" }], base_version: "bv" };
  const first = await dispatchTool(call("update_draft", { ...edit, draft_id: "draft-other" }), turn, plain);
  const second = await dispatchTool(call("update_draft", edit), turn, plain);
  check(ran.length === 2 && toolOk(first.status) && toolOk(second.status), "both of the model's own update_draft calls run (the tool's own checks apply)");
  setToolInterceptorForTests(undefined);
  clearPendingAction(OWNER);
}

function toolOk(status: ToolStatus | undefined): boolean {
  return status !== undefined && toolSucceeded(status);
}

// ================================================================== 4. tool-less claims (scripted)
type Step = { text?: string; tools?: Array<{ name: string; input?: unknown }> };
async function replay(input: {
  ownerText: string;
  steps: Step[];
  withDraft?: boolean;
  forwarded?: boolean;
  interceptor?: (call: ToolCall) => string | undefined;
}): Promise<{ reply: string; ran: string[]; calls: CompleteParams[]; left: number }> {
  if (input.withDraft) seedDraft();
  else clearPendingAction(OWNER);
  const ran: string[] = [];
  const calls: CompleteParams[] = [];
  const steps = [...input.steps];
  setToolInterceptorForTests((call) => {
    ran.push(call.name);
    const own = input.interceptor?.(call);
    if (own !== undefined) return own;
    if (call.name === "update_draft") return JSON.stringify({ draft_id: OPEN, changed: ["body"] });
    if (call.name === "read_draft") return JSON.stringify({ draft_id: OPEN, body: "Hi Hardik, ..." });
    return "ok";
  });
  setCompleteForTests(async (params) => {
    assert.notEqual(params.task, "reply_check", "no reply-check call is ever made");
    calls.push(params);
    const next = steps.shift();
    assert(next !== undefined, "unexpected model call");
    return modelReply(next);
  });
  const text = input.forwarded ? wrapForwardedContent(input.ownerText) : input.ownerText;
  const reply = await runAgent(text, {
    guardText: text,
    saveUserMessage: false,
    saveAssistantMessage: false,
    ...(input.forwarded
      ? { toolNames: FORWARDED_TOOLS, modelAgent: "aadi" }
      : { sendConfirmation: { chatId: OWNER, messageId: 9100 + Math.floor(Math.random() * 1000) } }),
  });
  setCompleteForTests(undefined);
  setToolInterceptorForTests(undefined);
  return { reply, ran, calls, left: steps.length };
}

const CLAIM = "Updated the draft to 20 minutes and removed the invite sentence.";

log("- a tool-less draft claim: nothing is written, retried or re-asked; the reply goes out as written");
{
  // The step after the claim must never be used: no recovery retry and no checker retry.
  const result = await replay({ ownerText: REVISE_INVITE, withDraft: true, steps: [{ text: CLAIM }, { tools: [{ name: "update_draft", input: { draft_id: OPEN } }] }] });
  check(result.ran.length === 0 && result.calls.length === 1 && result.left === 1, `one model call, no tool ran (${result.ran.join(",") || "none"}; ${result.calls.length} calls)`);
  check(result.reply === CLAIM, "the model's words go out as written: a fabricated claim is not withheld (the accepted residual risk)");
}

log("- negative, hypothetical, ambiguous, read-only and forwarded: code grants nothing on wording");
{
  const cases: Array<[string, string, boolean]> = [
    ["negative", "Don't change the meeting duration in the draft. Do not send it.", false],
    ["hypothetical", "If I wanted 20 minutes instead, what would the draft say?", false],
    ["ambiguous", "Hmm, maybe the duration? Not sure yet.", false],
    ["status question", "Did the email to Hardik go out?", false],
    ["forwarded", REVISE_INVITE, true],
  ];
  for (const [label, words, forwarded] of cases) {
    const result = await replay({ ownerText: words, withDraft: true, forwarded, steps: [{ text: CLAIM }, { text: "unused" }] });
    check(result.ran.length === 0 && result.calls.length === 1, `${label}: no write and no second model call (${result.ran.join(",") || "no tools"})`);
  }
}

log("- a failed read: the failure is the model's to explain; no recovery or retry follows");
{
  const result = await replay({
    ownerText: "What did Hardik say about the slot? Keep the draft as it is.", withDraft: true,
    steps: [{ tools: [{ name: "search_emails", input: { query: "from:hardik" } }] }, { text: "I couldn't search your mail just now." }, { text: "unused" }],
    interceptor: (call) => (call.name === "search_emails" ? "Tool failed: Gmail unavailable" : undefined),
  });
  check(result.ran.join(",") === "search_emails" && result.calls.length === 2, `one read, one answer, nothing more (${result.ran.join(",")}; ${result.calls.length} calls)`);
  check(result.reply === "I couldn't search your mail just now." && !/Tool failed|Gmail unavailable/.test(result.reply),
    `the raw error never reaches him: ${JSON.stringify(result.reply)}`);
}

// ================================================================== 6. body_edits instructions (unchanged from the PR)
log("- contract: body_edits / active-draft instructions");
{
  const update = updateDraftDefinition.description;
  check(/smallest unique find passages/i.test(update), "update_draft asks for the smallest unique find");
  check(/refused, withheld, cancelled or never written/i.test(update), "update_draft distinguishes refused/cancelled asks");
  const bodyEdits = String((updateDraftDefinition.inputSchema.properties as { body_edits?: { description?: string } }).body_edits?.description ?? "");
  check(/smallest find that uniquely identifies/i.test(bodyEdits), "body_edits field asks for the smallest unique find");
  for (const file of ["prompts/system.md", "prompts/agents/_core.md"]) {
    const prompt = readFileSync(file, "utf8");
    check(/smallest unique passages of the current Gmail body/.test(prompt), `${file}: revision fidelity instruction`);
    check(/refused, withheld, cancelled or never written/.test(prompt), `${file}: refused asks are not open`);
  }
  check(Boolean((draftNewEmailDefinition.inputSchema.properties as { recreate_discarded_draft?: unknown }).recreate_discarded_draft),
    "recreate_discarded_draft remains on draft_new_email");
}

log("- unit: narrow body_edits preserve unrelated paragraphs");
{
  const body = [
    "Hi Hardik,",
    "",
    "Are you available tomorrow for a 30-minute meeting? Let me know a time that works for you and I will send a calendar invite once confirmed.",
    "",
    "If tomorrow does not work, share a slot later in the week and I will align.",
  ].join("\n");
  const result = applyBodyEdits(body, [
    { find: "30-minute", replace: "20-minute" },
    { find: " Let me know a time that works for you and I will send a calendar invite once confirmed.", replace: "" },
  ]);
  check(result.ok === true, "narrow finds apply");
  if (result.ok) {
    check(result.body.includes("If tomorrow does not work, share a slot later in the week and I will align."), "unrelated closing paragraph preserved");
    check(result.body.includes("20-minute") && !result.body.includes("30-minute"), "duration replaced");
    check(!result.body.includes("calendar invite"), "invite sentence removed");
  }
}

if (failures > 0) {
  log(`test-routing-execution: ${failures} check(s) FAILED`);
  process.exit(1);
}
log("test-routing-execution: all checks passed");
process.exit(0);
