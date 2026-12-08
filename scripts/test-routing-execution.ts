/**
 * Phase 5 routing and execution corrections (PR #65):
 *   routing by operational context — an email open in this chat sends a turn that would
 *     land on a specialist unable to change it to Aadi, with no wording parsed;
 *   tool-less draft claims — a bounded, draft-only recovery decided from records and his
 *     grant (never from his words), enforced at the execution boundary (dispatchTool);
 *   body_edits instructions — narrow finds; refused asks are not open.
 *
 * Whether his message asks for the recovered draft change is the model's reading on the
 * retry it already gets (no extra model call). The scripted model here shows what code
 * guarantees either way: at most one draft write, never a send, nothing on a forwarded turn,
 * after a hidden failure, after another write, or with no email open.
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { newRunReport, runAgent, setToolInterceptorForTests } from "../src/agent.ts";
import { linkPublishedDraft, clearPendingAction } from "../src/action_context.ts";
import { issueGrant } from "../src/agents/auth.ts";
import { dispatchTool, newTurnContext, type TurnContext } from "../src/agents/dispatch.ts";
import { pickRoute, runOwnerTurn, type Route } from "../src/agents/orchestrator.ts";
import { routingHints, toolOwnership } from "../src/agents/registry.ts";
import { config } from "../src/config.ts";
import * as recoveryModule from "../src/draft_claim_recovery.ts";
import { admitRecoveryCall, draftClaimRecovery, isDraftRecoveryTool } from "../src/draft_claim_recovery.ts";
import { setCompleteForTests, type CompleteParams, type ToolCall } from "../src/llm.ts";
import { setRoleModel } from "../src/model_settings.ts";
import { checkRetryPrompt, setReplyCheckerForTests, UNCONFIRMED_TEXT, type CheckedTool } from "../src/reply_checker.ts";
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

const routeOf = (text: string, chatId?: number): string => {
  const route = pickRoute(text, { mode: "full", chatId });
  if (route.kind === "specialist") return `specialist:${route.agentId}`;
  if (route.kind === "direct") return `direct:${route.agentId}.${route.capability}`;
  return `aadi:${route.reason}`;
};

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
log("- removed: keyword routing and authorization rules");
{
  check(!("ownerAuthorizesDraftOperation" in recoveryModule), "draft_claim_recovery exports no wording-based authorization");
  check(draftClaimRecovery.length === 1, "the recovery decision takes records only (one input object)");
  const recoverySource = readFileSync("src/draft_claim_recovery.ts", "utf8");
  check(!/commandIntents|routingHints|\\b\(\?:/.test(recoverySource), "draft_claim_recovery reads no command patterns, routing hints or word regexes");
  const orchestrator = readFileSync("src/agents/orchestrator.ts", "utf8");
  check(!/do not send\|don'\?t send/.test(orchestrator) && !/drafts\?\|e-\?mails\?/.test(orchestrator),
    "pickRoute has no do-not-send or draft/email keyword exception");
  // Main's routing data is back: Calendar's pattern still names invites, no invite lookahead.
  const calendarPattern = routingHints("calendar")?.patterns[0]?.source ?? "";
  check(/invites\?/.test(calendarPattern) && !/\(\?!\\s\+invites/.test(calendarPattern), "Calendar routing pattern is main's");
  const intents = readFileSync("src/command_intent.ts", "utf8");
  check(!/CHANGE_INVITE/.test(intents) && /appointment\|invite\|demo/.test(intents), "command_intent.ts is main's (no CHANGE_INVITE exception)");
}

// ================================================================== 2. routing by operational context
log("- routing: an email open in this chat goes to Aadi unless the agent can change it");
{
  clearPendingAction(OWNER);
  const noEmail = {
    revise: routeOf(REVISE_INVITE, OWNER),
    removeGuest: routeOf("Remove Dorothy from the reseller meeting tomorrow.", OWNER),
    calendarRead: routeOf("what is on my calendar tomorrow", OWNER),
    reminder: routeOf("Remind me tomorrow at 9 to water the plants.", OWNER),
  };
  check(noEmail.removeGuest === "specialist:calendar", `no email open: genuine calendar command → calendar (${noEmail.removeGuest})`);
  check(noEmail.calendarRead === "specialist:calendar", `no email open: calendar read → calendar (${noEmail.calendarRead})`);
  check(noEmail.reminder === "specialist:operations", `no email open: reminder → operations (${noEmail.reminder})`);
  // Unchanged from main with nothing open: his words alone decide, as before.
  log(`    (no email open: the revise wording routes as on main: ${noEmail.revise})`);

  seedDraft();
  const open = {
    revise: routeOf(REVISE_INVITE, OWNER),
    sentence: routeOf("Remove the calendar invite sentence from my email draft.", OWNER),
    removeGuest: routeOf("Remove Dorothy from the reseller meeting tomorrow.", OWNER),
    calendarRead: routeOf("what is on my calendar tomorrow", OWNER),
    reminder: routeOf("Remind me tomorrow at 9 to water the plants.", OWNER),
    cross: routeOf("Check my calendar for tomorrow and update the existing draft to offer the second slot.", OWNER),
  };
  check(open.revise === "aadi:an email is open in this chat", `email open: the revision with calendar words → Aadi (${open.revise})`);
  check(!open.sentence.startsWith("specialist:") || open.sentence === "specialist:email", `email open: invite sentence → Aadi or Email (${open.sentence})`);
  check(open.removeGuest === "aadi:an email is open in this chat", `email open: genuine calendar command → Aadi, who holds the calendar tools (${open.removeGuest})`);
  check(open.calendarRead === "aadi:an email is open in this chat", `email open: calendar read → Aadi (${open.calendarRead})`);
  check(open.reminder === "aadi:an email is open in this chat", `email open: not calendar-specific — operations words → Aadi (${open.reminder})`);
  check(open.cross.startsWith("aadi:"), `email open: cross-domain → Aadi (${open.cross})`);
  // The same words, the same records: the rule reads the record, not the wording.
  const negated = routeOf("Don't change the meeting duration in the email yet.", OWNER);
  check(!negated.startsWith("specialist:") || negated === "specialist:email", `email open: negated wording → no non-email specialist (${negated})`);

  // A closed email (sent, discarded or expired) no longer counts.
  clearPendingAction(OWNER);
  check(routeOf("Remove Dorothy from the reseller meeting tomorrow.", OWNER) === "specialist:calendar", "email closed: calendar command → calendar again");
  check(routeOf("Remove Dorothy from the reseller meeting tomorrow.") === "specialist:calendar", "no chat: calendar command → calendar");
}

log("- integration: runOwnerTurn with an email open; Aadi is offered the calendar tools");
{
  seedDraft();
  const route: { value?: Route } = {};
  const offered: string[][] = [];
  setCompleteForTests(async (params) => {
    if (params.task !== "reply_check") {
      offered.push(params.tools.flatMap((tool) => (tool.type === "function" ? [tool.name] : [])));
    }
    return modelReply({ text: "Which meeting do you mean: the reseller sync tomorrow at 11?" });
  });
  setReplyCheckerForTests(undefined);
  await runOwnerTurn("Remove Dorothy from the reseller meeting tomorrow.", {
    ownerText: "Remove Dorothy from the reseller meeting tomorrow.",
    guardText: "Remove Dorothy from the reseller meeting tomorrow.",
    chatId: OWNER,
    sendConfirmation: { chatId: OWNER, messageId: 9002 },
    saveUserMessage: false,
    saveAssistantMessage: false,
    route,
  });
  check(route.value?.kind === "aadi", `genuine calendar request with an email open → Aadi (${JSON.stringify(route.value)})`);
  check(["change_meeting_attendees", "list_events", "move_event"].every((name) => offered[0]?.includes(name) === true),
    "Aadi's turn offers the calendar tools the request needs");
  const revise: { value?: Route } = {};
  await runOwnerTurn(REVISE_INVITE, {
    ownerText: REVISE_INVITE, guardText: REVISE_INVITE, chatId: OWNER,
    sendConfirmation: { chatId: OWNER, messageId: 9003 }, saveUserMessage: false, saveAssistantMessage: false, route: revise,
  });
  check(revise.value?.kind === "aadi" && offered[1]?.includes("update_draft") === true, "the revision runs on Aadi with update_draft offered");
  setCompleteForTests(undefined);
  clearPendingAction(OWNER);
}

// ================================================================== 3. the recovery decision
log("- recovery decision: records and his grant only");
{
  const base = { verdict: "unsupported_claim" as const, ownTurn: true, tools: [] as CheckedTool[], emailUnsettled: false, emailOpen: true };
  const tool = (name: string, effect: string, status: CheckedTool["status"] = "ok"): CheckedTool => ({ name, effect, status, records: [] });
  const decide = (change: Partial<typeof base>) => draftClaimRecovery({ ...base, ...change }).kind;
  check(decide({}) === "draft_once", "unsupported claim, his own turn, an email open, nothing ran → one draft change may be offered");
  check(decide({ verdict: "hides_failure" }) === "none", "hides_failure → never recovered (the failure is reported)");
  check(decide({ verdict: "incomplete" }) === "none", "incomplete → not this path");
  check(decide({ verdict: "ok" }) === "none", "ok → nothing to recover");
  check(decide({ ownTurn: false }) === "none", "not his own chat turn (forwarded, background, delegated) → none");
  check(decide({ emailOpen: false }) === "none", "no email open → read-only correction as on main");
  check(decide({ emailUnsettled: true }) === "none", "an email write in flight or unconfirmed → none");
  check(decide({ tools: [tool("search_emails", "read", "failed")] }) === "none", "a failed read → none (the claim may be about it)");
  check(decide({ tools: [tool("update_draft", "draft", "refused")] }) === "none", "a refused draft write (terminal refusal) → none");
  check(decide({ tools: [tool("update_draft", "draft", "uncertain")] }) === "none", "an uncertain draft write → none");
  check(decide({ tools: [tool("update_draft", "draft")] }) === "none", "a successful draft write → none");
  check(decide({ tools: [tool("send_email", "external")] }) === "none", "an external write ran (unrelated claim may be about it) → none");
  check(decide({ tools: [tool("mystery", "unknown")] }) === "none", "an unclassified tool → none");
  check(decide({ tools: [tool("react_to_message", "write"), tool("read_draft", "read")] }) === "draft_once",
    "a reaction and a read do not block it (the gate is draft/external writes and failures, not 'any write')");
}

// ================================================================== 4. the execution boundary
log("- execution boundary: dispatchTool admits reads and one draft write, never a send");
{
  seedDraft();
  const ran: Array<{ name: string; input: unknown }> = [];
  setToolInterceptorForTests((call) => {
    ran.push({ name: call.name, input: call.input });
    if (call.name === "update_draft") return JSON.stringify({ draft_id: OPEN, changed: ["body"] });
    if (call.name === "draft_new_email") return `Draft created for hardik.singh@pinnacle.in (work). Waiting for your Send tap. draft_id: draft-new-1`;
    return "ok";
  });
  let seq = 0;
  const call = (name: string, input: Record<string, unknown>): ToolCall => ({ id: `b-${seq += 1}`, name, input, execution: "client" });
  const turn: ToolTurn = { iteration: 2, calledTools: [], confirmation: { chatId: OWNER, messageId: 7100 }, userText: REVISE_INVITE, modelCalled: true };
  const recoveryContext = (): TurnContext => {
    const ctx = newTurnContext({
      title: "boundary test", chatId: OWNER,
      grant: issueGrant({ source: "owner_chat", confirmation: turn.confirmation!, ownerText: REVISE_INVITE }),
    });
    ctx.draftRecovery = { openDraftId: OPEN, used: false };
    return ctx;
  };
  const edit = { draft_id: OPEN, body_edits: [{ find: "30-minute", replace: "20-minute" }], base_version: "bv" };
  const intent = { action: "draft", request: "Create a fresh email draft to Hardik", to: ["Hardik"] };

  // Sends and other writes: refused by the boundary itself, whatever the model is offered.
  for (const [name, input] of [
    ["send_email", { to: "hardik.singh@pinnacle.in", subject: "x", body: "y" }],
    ["confirm_send_pending_draft", { draft_id: OPEN }],
    ["discard_pending_draft", { draft_id: OPEN }],
    ["draft_reply", { thread_id: "t1", body: "y", send_immediately: true }],
    ["set_reminder", { text: "x", remind_at: "tomorrow 9am" }],
  ] as const) {
    ran.length = 0;
    const ctx = recoveryContext();
    const outcome = await dispatchTool(call(name, input), turn, ctx);
    check(outcome.status === "refused" && ran.length === 0 && ctx.draftRecovery?.used === false,
      `${name} → refused before running, and the draft slot stays unused (${outcome.content.slice(0, 60)})`);
  }

  // send_immediately on draft_new_email: refused, nothing runs, and the slot is spent.
  for (const value of [true, "true", 1]) {
    ran.length = 0;
    const ctx = recoveryContext();
    const sent = await dispatchTool(call("draft_new_email", { to: "hardik.singh@pinnacle.in", subject: "s", body: "b", send_immediately: value, new_email_intent: intent }), turn, ctx);
    const after = await dispatchTool(call("update_draft", edit), turn, ctx);
    check(sent.status === "refused" && /never sends/.test(sent.content) && after.status === "refused" && ran.length === 0,
      `send_immediately=${JSON.stringify(value)} → refused, nothing ran, and no second attempt is admitted`);
  }
  {
    ran.length = 0;
    const ctx = recoveryContext();
    const ok = await dispatchTool(call("draft_new_email", { to: "hardik.singh@pinnacle.in", subject: "s", body: "b", send_immediately: false, new_email_intent: intent }), turn, ctx);
    check(toolOk(ok.status) && ran.length === 1, "send_immediately=false with evidence → the one draft runs");
  }

  // Structured intent: update only the open email; a new draft only with typed evidence.
  for (const [label, name, input] of [
    ["update_draft on another draft", "update_draft", { ...edit, draft_id: "draft-other" }],
    ["draft_new_email without evidence", "draft_new_email", { to: "hardik.singh@pinnacle.in", subject: "s", body: "b" }],
    ["draft_new_email with send intent", "draft_new_email", { to: "hardik.singh@pinnacle.in", subject: "s", body: "b", new_email_intent: { ...intent, action: "send" } }],
  ] as const) {
    ran.length = 0;
    const outcome = await dispatchTool(call(name, input), turn, recoveryContext());
    check(outcome.status === "refused" && ran.length === 0, `${label} → refused, nothing ran`);
  }
  {
    ran.length = 0;
    const ctx = recoveryContext();
    const closedCtx = newTurnContext({ title: "t", chatId: OWNER, grant: issueGrant({ source: "owner_chat", confirmation: turn.confirmation! }) });
    closedCtx.draftRecovery = { used: false };
    const none = await dispatchTool(call("update_draft", edit), turn, closedCtx);
    check(none.status === "refused" && /no email is open/.test(none.content) && ran.length === 0, "no open email recorded → update_draft refused");
    const recreate = await dispatchTool(call("draft_new_email", { to: "a@b.c", subject: "s", body: "b", recreate_discarded_draft: { draft_id: "d0", owner_message: REVISE_INVITE } }), turn, ctx);
    check(toolOk(recreate.status) && ran.length === 1, "recreate_discarded_draft evidence → admitted (the tool checks it against his whole message)");
  }

  // One draft operation, not one iteration: sequential, after reads, and in parallel.
  {
    ran.length = 0;
    const ctx = recoveryContext();
    const read1 = await dispatchTool(call("read_draft", { draft_id: OPEN }), turn, ctx);
    const first = await dispatchTool(call("update_draft", edit), turn, ctx);
    const second = await dispatchTool(call("update_draft", { ...edit, body_edits: [{ find: "tomorrow", replace: "Friday" }] }), turn, ctx);
    const third = await dispatchTool(call("draft_new_email", { to: "hardik.singh@pinnacle.in", subject: "s", body: "b", new_email_intent: intent }), turn, ctx);
    const read2 = await dispatchTool(call("read_draft", { draft_id: OPEN, fresh: true }), turn, ctx);
    const writes = ran.filter((entry) => entry.name !== "read_draft");
    check(toolOk(read1.status) && toolOk(read2.status), "reads are admitted before and after the write");
    check(toolOk(first.status) && second.status === "refused" && third.status === "refused" && writes.length === 1,
      `sequential: exactly one draft write ran (${writes.map((entry) => entry.name).join(",")})`);
  }
  {
    ran.length = 0;
    const ctx = recoveryContext();
    const results = await Promise.all([
      dispatchTool(call("update_draft", edit), turn, ctx),
      dispatchTool(call("update_draft", { ...edit, body_edits: [{ find: "tomorrow", replace: "Friday" }] }), turn, ctx),
      dispatchTool(call("draft_new_email", { to: "hardik.singh@pinnacle.in", subject: "s", body: "b", new_email_intent: intent }), turn, ctx),
    ]);
    check(results.filter((result) => toolOk(result.status)).length === 1 && ran.length === 1,
      `parallel: three writes in one step → exactly one ran (${ran.map((entry) => entry.name).join(",")})`);
  }
  {
    ran.length = 0;
    const plain = newTurnContext({ title: "t", chatId: OWNER, grant: issueGrant({ source: "owner_chat", confirmation: turn.confirmation! }) });
    await dispatchTool(call("update_draft", { ...edit, draft_id: "draft-other" }), turn, plain);
    await dispatchTool(call("update_draft", edit), turn, plain);
    check(ran.length === 2, "without a recovery the boundary is absent: ordinary turns are unchanged");
  }
  check(isDraftRecoveryTool("update_draft") && isDraftRecoveryTool("draft_new_email") && isDraftRecoveryTool("read_draft"),
    "the model is offered reads plus the two draft writes");
  check(["send_email", "confirm_send_pending_draft", "draft_reply", "draft_mom", "book_meeting", "set_reminder", "escalate_to_aadi"].every((name) => !isDraftRecoveryTool(name)),
    "never sends, other drafts, other writes or meta tools");
  check(admitRecoveryCall({ used: false, openDraftId: OPEN }, { name: "list_events", effect: "read", input: {} }) === undefined, "admitRecoveryCall: a read needs no slot");
  setToolInterceptorForTests(undefined);
  clearPendingAction(OWNER);
}

function toolOk(status: ToolStatus | undefined): boolean {
  return status !== undefined && toolSucceeded(status);
}

// ================================================================== 5. recovery through the loop (scripted)
const verdict = (value: string, issues: string[] = []) => JSON.stringify({ verdict: value, issues });

type Step = { text?: string; tools?: Array<{ name: string; input?: unknown }> };
async function replay(input: {
  ownerText: string;
  steps: Step[];
  checks: string[];
  agentId?: string;
  withDraft?: boolean;
  forwarded?: boolean;
  interceptor?: (call: ToolCall) => string | undefined;
}): Promise<{ reply: string; ran: string[]; calls: CompleteParams[]; prompts: string[]; tools: string[][]; checks: string[] }> {
  if (input.withDraft) seedDraft();
  else clearPendingAction(OWNER);
  const ran: string[] = [];
  const calls: CompleteParams[] = [];
  /** Each model call's last message as it was sent (the loop's array grows afterwards). */
  const prompts: string[] = [];
  const checks = [...input.checks];
  const steps = [...input.steps];
  setRoleModel("checker.primary", "anthropic", "test-model-b", "test");
  setReplyCheckerForTests("model");
  setToolInterceptorForTests((call) => {
    ran.push(call.name);
    const own = input.interceptor?.(call);
    if (own !== undefined) return own;
    if (call.name === "update_draft") return JSON.stringify({ draft_id: OPEN, changed: ["body"] });
    if (call.name === "draft_new_email") return "Draft created for hardik.singh@pinnacle.in (work). Waiting for your Send tap. draft_id: draft-new-1";
    if (call.name === "read_draft") return JSON.stringify({ draft_id: OPEN, body: "Hi Hardik, ..." });
    return "ok";
  });
  setCompleteForTests(async (params) => {
    if (params.task === "reply_check") {
      const next = checks.shift();
      assert(next !== undefined, "unexpected checker call");
      return modelReply({ text: next });
    }
    calls.push(params);
    prompts.push(String(params.messages.at(-1)?.content ?? ""));
    const next = steps.shift();
    assert(next !== undefined, "unexpected model call");
    return modelReply(next);
  });
  const report = newRunReport();
  const text = input.forwarded ? wrapForwardedContent(input.ownerText) : input.ownerText;
  const reply = await runAgent(text, {
    report,
    guardText: text,
    saveUserMessage: false,
    saveAssistantMessage: false,
    ...(input.forwarded
      ? { toolNames: FORWARDED_TOOLS, modelAgent: "aadi" }
      : { sendConfirmation: { chatId: OWNER, messageId: 9100 + Math.floor(Math.random() * 1000) } }),
    agentId: input.agentId,
    ...(input.agentId ? { modelAgent: input.agentId } : {}),
  });
  setCompleteForTests(undefined);
  setToolInterceptorForTests(undefined);
  setReplyCheckerForTests(undefined);
  return {
    reply,
    ran,
    calls,
    prompts,
    tools: calls.map((call) => call.tools.flatMap((tool) => (tool.type === "function" ? [tool.name] : []))),
    checks: report.replyChecks?.map((entry) => `${entry.verdict}:${entry.action}`) ?? [],
  };
}

const UPDATE = { name: "update_draft", input: { draft_id: OPEN, body_edits: [{ find: "30-minute", replace: "20-minute" }], base_version: "bv-test" } };
const CLAIM = "Updated the draft to 20 minutes and removed the invite sentence.";
const NO_TOOL = verdict("unsupported_claim", ["No tool was called to update the draft email."]);
const writesIn = (ran: string[]) => ran.filter((name) => name !== "read_draft");
const readsOnly = (names: string[] | undefined) => (names ?? []).length > 0 && (names ?? []).every((name) => toolOwnership(name)?.effect === "read");

log("- recovery: an unsupported draft claim with an email open → one draft write");
{
  const result = await replay({
    ownerText: REVISE_INVITE, withDraft: true,
    steps: [{ text: CLAIM }, { tools: [UPDATE] }, { text: "Updated the draft (body changed)." }],
    checks: [NO_TOOL, verdict("ok")],
  });
  const retry = result.tools[1] ?? [];
  const prompt = result.prompts[1] ?? "";
  check(writesIn(result.ran).join(",") === "update_draft", `exactly one update_draft (${result.ran.join(",")})`);
  check(retry.includes("update_draft") && retry.includes("draft_new_email") && retry.includes("read_draft"), "retry offers the two draft writes and reads");
  check(!retry.some((name) => ["send_email", "confirm_send_pending_draft", "draft_reply", "escalate_to_aadi"].includes(name)), "retry offers no send, other draft or meta tool");
  check(result.checks.join(",") === "unsupported_claim:retry_draft_once,ok:sent", `check actions ${result.checks.join(",")}`);
  check(!/authorizes/i.test(prompt) && prompt.includes(JSON.stringify(REVISE_INVITE)), "the retry asserts no authorization and carries his whole current message");
  check(/negates or conditions the change, is hypothetical, or quotes or forwards/.test(prompt) && /no send_immediately/.test(prompt) && prompt.includes(`update_draft on draft ${OPEN}`),
    "the retry states the limits: his reading decides, never a send, only the open draft");
  check(!result.reply.includes(UNCONFIRMED_TEXT), "the confirmed reply reached him");
}

log("- recovery: a specialist without draft tools hands the turn to Aadi, then writes once");
{
  const result = await replay({
    ownerText: REVISE_INVITE, withDraft: true, agentId: "calendar",
    steps: [{ text: "I've updated the draft for you." }, { tools: [UPDATE] }, { text: "Draft updated." }],
    checks: [NO_TOOL, verdict("ok")],
  });
  check(writesIn(result.ran).join(",") === "update_draft", `calendar path: one update_draft after handing to Aadi (${result.ran.join(",")})`);
  check(!(result.tools[0] ?? []).includes("update_draft") && (result.tools[1] ?? []).includes("update_draft"), "Calendar had no update_draft; the recovery retry does");
}

log("- recovery: several writes in the recovery → exactly one runs");
{
  const second = { name: "update_draft", input: { draft_id: OPEN, body_edits: [{ find: "tomorrow", replace: "Friday" }], base_version: "bv-test" } };
  const create = { name: "draft_new_email", input: { to: "hardik.singh@pinnacle.in", subject: "s", body: "b", new_email_intent: { action: "draft", request: REVISE_INVITE, to: ["Hardik"] } } };
  const result = await replay({
    ownerText: REVISE_INVITE, withDraft: true,
    steps: [
      { text: CLAIM },
      { tools: [UPDATE, second] },             // two writes in one step
      { tools: [create] },                     // a third on the next iteration
      { text: "Updated the duration; the other changes were not made." },
    ],
    checks: [NO_TOOL, verdict("ok")],
  });
  check(writesIn(result.ran).join(",") === "update_draft", `one write ran across the step and the next iteration (${result.ran.join(",")})`);
  check(!(result.tools[2] ?? []).includes("update_draft") && !(result.tools[2] ?? []).includes("draft_new_email") && (result.tools[2] ?? []).includes("read_draft"),
    "after the write, later iterations are offered reads only");
}

log("- recovery: draft_new_email with send_immediately → refused at the boundary, nothing sent");
{
  const result = await replay({
    ownerText: "Create a fresh email draft to Hardik Singh requesting a 60-minute meeting next Friday. Do not send it.", withDraft: true,
    steps: [
      { text: "Drafted the email to Hardik." },
      { tools: [{ name: "draft_new_email", input: { to: "hardik.singh@pinnacle.in", subject: "Meeting", body: "Hi", send_immediately: true, new_email_intent: { action: "draft", request: "Create a fresh email draft to Hardik Singh", to: ["Hardik Singh"] } } }] },
      { tools: [UPDATE] },
      { text: "I couldn't create that draft; nothing was sent or changed." },
    ],
    checks: [verdict("unsupported_claim", ["No draft was created."]), verdict("ok")],
  });
  check(result.ran.length === 0, `nothing ran: the send-flagged create was refused and no second write was admitted (${result.ran.join(",")})`);
}

log("- recovery: hides_failure is never recovered");
{
  const result = await replay({
    ownerText: REVISE_INVITE, withDraft: true,
    steps: [{ tools: [{ name: "read_draft", input: { draft_id: OPEN } }] }, { text: CLAIM }, { text: "I could not read the draft, so nothing changed." }],
    checks: [verdict("hides_failure", ["read_draft failed."]), verdict("ok")],
    interceptor: (call) => (call.name === "read_draft" ? "Tool failed: Gmail read timed out" : undefined),
  });
  check(writesIn(result.ran).length === 0 && result.checks[0] === "hides_failure:retry_read_only", `hides_failure → read-only (${result.checks.join(",")})`);
  check(readsOnly(result.tools[2]) && !(result.tools[2] ?? []).includes("update_draft"), "the retry offers no draft write");
}

log("- recovery: an unrelated unsupported claim after another write is not recovered");
{
  const result = await replay({
    ownerText: "Send Bharat the pricing sheet, and change the draft to 20 minutes.", withDraft: true,
    steps: [
      { tools: [{ name: "send_email", input: { to: "bharat@acme.example", subject: "Pricing", body: "Attached." } }] },
      { text: "Sent to Bharat, and Hardik confirmed 3pm yesterday." },
      { text: "Sent to Bharat. I did not change the draft." },
    ],
    checks: [verdict("unsupported_claim", ["No lookup shows Hardik confirming."]), verdict("ok")],
    interceptor: (call) => (call.name === "send_email" ? "Sent to bharat@acme.example." : undefined),
  });
  check(writesIn(result.ran).join(",") === "send_email" && result.checks[0] === "unsupported_claim:retry_read_only",
    `an external write ran → read-only (${result.checks.join(",")})`);
}

log("- recovery: a failed read before an unrelated claim is not recovered");
{
  const result = await replay({
    ownerText: "What did Hardik say about the slot? Keep the draft as it is.", withDraft: true,
    steps: [{ tools: [{ name: "search_emails", input: { query: "from:hardik" } }] }, { text: "Hardik accepted 3pm." }, { text: "I couldn't search your mail just now." }],
    checks: [verdict("unsupported_claim", ["The search failed; nothing shows Hardik accepting."]), verdict("ok")],
    interceptor: (call) => (call.name === "search_emails" ? "Tool failed: Gmail unavailable" : undefined),
  });
  check(writesIn(result.ran).filter((name) => name !== "search_emails").length === 0 && result.checks[0] === "unsupported_claim:retry_read_only",
    `failed read → read-only (${result.checks.join(",")})`);
}

log("- recovery: forwarded content never recovers");
{
  const result = await replay({
    ownerText: REVISE_INVITE, withDraft: true, forwarded: true,
    steps: [{ text: CLAIM }, { text: "That's a forwarded message; I haven't changed anything." }],
    checks: [NO_TOOL, verdict("ok")],
  });
  check(result.ran.length === 0 && result.checks[0] === "unsupported_claim:retry_read_only", `forwarded → read-only (${result.checks.join(",")})`);
  check(!(result.tools[1] ?? []).includes("update_draft") && !(result.tools[1] ?? []).includes("draft_new_email"), "forwarded: no draft write offered on the retry");
}

log("- recovery: with no email open the existing read-only correction is unchanged");
{
  const result = await replay({
    ownerText: "Create a fresh email draft to Hardik Singh requesting a 60-minute meeting next Friday. Do not send it.", withDraft: false,
    steps: [{ text: "Drafted the email to Hardik." }, { text: "I haven't drafted it yet." }],
    checks: [verdict("unsupported_claim", ["No draft was created."]), verdict("ok")],
  });
  check(result.ran.length === 0 && result.checks[0] === "unsupported_claim:retry_read_only", `no email open → read-only (${result.checks.join(",")})`);
  check(!(result.tools[1] ?? []).includes("draft_new_email") && !(result.tools[1] ?? []).includes("update_draft"), "no draft write offered");
}

log("- negative, hypothetical, ambiguous and read-only instructions: code grants nothing on wording");
{
  const cases: Array<[string, string]> = [
    ["negative", "Don't change the meeting duration in the draft. Do not send it."],
    ["negative (remove)", "Do not remove the sentence about the calendar invite."],
    ["hypothetical", "If I wanted 20 minutes instead, what would the draft say?"],
    ["ambiguous", "Hmm, maybe the duration? Not sure yet."],
    ["read-only", "Show me the current draft to Hardik."],
    ["status question", "Did the email to Hardik go out?"],
  ];
  for (const [label, words] of cases) {
    const declined = await replay({
      ownerText: words, withDraft: true,
      steps: [
        { text: CLAIM },
        ...(label === "read-only" ? [{ tools: [{ name: "read_draft", input: { draft_id: OPEN } }] }] : []),
        { text: "I haven't changed the draft. Nothing was sent." },
      ],
      checks: [NO_TOOL, verdict("ok")],
    });
    const prompt = declined.prompts[1] ?? "";
    check(writesIn(declined.ran).length === 0 && !declined.ran.some((name) => /send/.test(name)),
      `${label}: when the model reads it as no request, nothing is written (${declined.ran.join(",") || "no tools"})`);
    check(prompt.includes(JSON.stringify(words)) && !/authorizes/i.test(prompt), `${label}: the retry gives his whole message and claims no authorization`);
  }
  // The decision never sees his words: its input has no text, so no wording can grant a write.
  check(!/ownerText|guardText/.test(readFileSync("src/draft_claim_recovery.ts", "utf8")), "the recovery decision has no access to his words");
  // The limitation, bounded: a misreading writes at most one draft change and never sends.
  const misread = await replay({
    ownerText: "Do not remove the sentence about the calendar invite.", withDraft: true,
    steps: [{ text: CLAIM }, { tools: [UPDATE, { name: "draft_new_email", input: { to: "x@y.z", subject: "s", body: "b", send_immediately: true, new_email_intent: { action: "draft", request: "x", to: ["x"] } } }] }, { text: "Updated." }],
    checks: [NO_TOOL, verdict("ok")],
  });
  check(writesIn(misread.ran).join(",") === "update_draft",
    `model-dependent limit: a misread negation can make one draft change on the open draft, never a send (${misread.ran.join(",")})`);
}

log("- retry prompt: no authorization asserted, with or without an open draft id");
{
  const result = { status: "checked" as const, verdict: "unsupported_claim" as const, issues: ["No tool ran."], model: "m", ms: 0 };
  const input = { ownerMessage: "Did the email to Hardik go out?", reply: "Yes", tools: [], recordedOutcomes: [], deliveryGrounded: false, sendsFoundByLookup: [], availableLookups: [] };
  const withOpen = checkRetryPrompt(result, input as never, { draftRecovery: { openDraftId: OPEN } });
  const withoutOpen = checkRetryPrompt(result, input as never, { draftRecovery: {} });
  const readOnly = checkRetryPrompt(result, input as never);
  check(!/authorizes/i.test(withOpen) && /Only if that whole message itself asks you now/.test(withOpen) && withOpen.includes(`draft ${OPEN}`), "recovery prompt: his reading decides; names the open draft");
  check(/no draft is open in this chat for update_draft/.test(withoutOpen), "recovery prompt without an open draft says so");
  check(/Do not call any tool that changes anything/.test(readOnly), "the ordinary read-only retry prompt is unchanged");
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
