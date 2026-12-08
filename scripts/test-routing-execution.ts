/**
 * Phase 5 routing and execution corrections (production investigation 8 Dec 2026):
 *   P1 semantic routing — email draft revisions with calendar wording;
 *   P1 tool-less draft claims — bounded recovery through a draft-capable agent;
 *   P2 body_edits instructions — narrow finds; refused asks are not open.
 *
 * Also: discarded-draft recreation still offered; B07–B09 surfaces untouched here
 * (execution suite remains the reliability gate).
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { newRunReport, runAgent, setToolInterceptorForTests } from "../src/agent.ts";
import { linkPublishedDraft, clearPendingAction } from "../src/action_context.ts";
import { pickRoute, runOwnerTurn, type Route } from "../src/agents/orchestrator.ts";
import { config } from "../src/config.ts";
import {
  draftClaimRecovery,
  ownerAuthorizesDraftOperation,
  isDraftRecoveryTool,
} from "../src/draft_claim_recovery.ts";
import { setCompleteForTests, type CompleteParams } from "../src/llm.ts";
import { setRoleModel } from "../src/model_settings.ts";
import {
  setReplyCheckerForTests,
  UNCONFIRMED_TEXT,
} from "../src/reply_checker.ts";
import { applyBodyEdits } from "../src/draft_body.ts";
import { definition as updateDraftDefinition } from "../src/tools/update_draft.ts";
import { definition as draftNewEmailDefinition } from "../src/tools/draft_new_email.ts";
import { commandIntents } from "../src/command_intent.ts";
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
    console.error = log;
    log(`  FAIL: ${message}`);
  }
}

const routeOf = (text: string, chatId?: number): string => {
  const route = pickRoute(text, { mode: "full", chatId });
  if (route.kind === "specialist") return `specialist:${route.agentId}`;
  if (route.kind === "direct") return `direct:${route.agentId}.${route.capability}`;
  return `aadi:${route.reason}`;
};

const seedDraft = (draftId = "draft-live"): void => {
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

log("- unit: CHANGE_EVENT no longer treats email 'invite sentence' as a calendar command");
{
  check(!commandIntents(REVISE_INVITE).includes("calendar"), `revise+invite intents exclude calendar (${commandIntents(REVISE_INVITE).join(",")})`);
  check(commandIntents("Remove Dorothy from the reseller meeting tomorrow.").includes("calendar"), "remove attendee stays calendar");
  check(commandIntents("Cancel the invite for tomorrow.").includes("calendar"), "direct cancel invite stays calendar");
  check(commandIntents("Remove the invite from my calendar.").includes("calendar"), "remove the invite stays calendar");
}

log("- unit: routing by operational object");
{
  clearPendingAction(OWNER);
  check(routeOf(REVISE_INVITE, OWNER).startsWith("aadi:") || routeOf(REVISE_INVITE, OWNER) === "specialist:email",
    `revise+invite with no draft → aadi or email (${routeOf(REVISE_INVITE, OWNER)})`);
  check(routeOf(REVISE_INVITE, OWNER) !== "specialist:calendar", "revise+invite never calendar-only");

  seedDraft();
  const reviseWithDraft = routeOf(REVISE_INVITE, OWNER);
  check(reviseWithDraft === "specialist:email" || reviseWithDraft.startsWith("aadi:"),
    `revise+invite with active draft → email or aadi (${reviseWithDraft})`);
  check(reviseWithDraft !== "specialist:calendar", "active draft revise is not calendar");
  check(routeOf("Remove the calendar invite sentence from my email draft.", OWNER) === "specialist:email"
    || routeOf("Remove the calendar invite sentence from my email draft.", OWNER).startsWith("aadi:"),
    `invite sentence from email → email or aadi (${routeOf("Remove the calendar invite sentence from my email draft.", OWNER)})`);

  // Genuine calendar modification while a draft is active: command intent wins.
  const removeGuest = "Remove Dorothy from the reseller meeting tomorrow.";
  check(routeOf(removeGuest, OWNER) === "specialist:calendar", `remove attendee with active draft → calendar (${routeOf(removeGuest, OWNER)})`);

  clearPendingAction(OWNER);
  const propose = routeOf("Draft an email to Priya proposing a meeting time tomorrow. Do not send it.", OWNER);
  check(propose === "specialist:email" || propose.startsWith("aadi:"),
    `draft proposing a meeting → email or aadi (${propose})`);
  check(propose !== "specialist:calendar", "draft proposing a meeting is not calendar");

  seedDraft();
  const cross = "Check my calendar for tomorrow and update the existing draft to offer the second slot.";
  check(routeOf(cross, OWNER).startsWith("aadi:"), `cross-domain calendar+draft → aadi (${routeOf(cross, OWNER)})`);

  clearPendingAction(OWNER);
  check(routeOf("what is on my calendar tomorrow", OWNER) === "specialist:calendar",
    `pure calendar read → calendar (${routeOf("what is on my calendar tomorrow", OWNER)})`);
  check(routeOf("Create a fresh email draft to Hardik requesting a 60-minute meeting next Friday. Do not send it.", OWNER) === "specialist:email"
    || routeOf("Create a fresh email draft to Hardik requesting a 60-minute meeting next Friday. Do not send it.", OWNER).startsWith("aadi:"),
    `fresh draft request → email or aadi`);
}

log("- unit: draft claim recovery distinctions");
{
  seedDraft();
  check(ownerAuthorizesDraftOperation(REVISE_INVITE, OWNER) === true, "active draft + revise wording authorizes draft recovery");
  check(ownerAuthorizesDraftOperation("Did the email to Bharat go?", OWNER) === false, "a status question does not authorize a draft write");
  check(draftClaimRecovery({
    ownerText: REVISE_INVITE, chatId: OWNER, tools: [], uncertainTurn: false,
  }).kind === "draft_once", "no write attempted → draft_once");
  check(draftClaimRecovery({
    ownerText: REVISE_INVITE, chatId: OWNER,
    tools: [{ name: "update_draft", effect: "draft", status: "refused" }],
    uncertainTurn: false,
  }).kind === "none", "terminal refusal / attempted write → no recovery");
  check(draftClaimRecovery({
    ownerText: REVISE_INVITE, chatId: OWNER,
    tools: [{ name: "update_draft", effect: "draft", status: "uncertain" }],
    uncertainTurn: false,
  }).kind === "none", "uncertain draft write → no recovery");
  check(draftClaimRecovery({
    ownerText: REVISE_INVITE, chatId: OWNER, tools: [], uncertainTurn: true,
  }).kind === "none", "uncertain turn → no recovery");
  check(draftClaimRecovery({
    ownerText: "Create a fresh email draft to Hardik. Do not send it.", chatId: OWNER,
    tools: [{ name: "draft_new_email", effect: "draft", status: "ok" }],
    uncertainTurn: false,
  }).kind === "none", "successful draft write → no recovery");
  check(isDraftRecoveryTool("update_draft") && isDraftRecoveryTool("draft_new_email") && isDraftRecoveryTool("read_draft"),
    "recovery allows draft + read tools");
  check(!isDraftRecoveryTool("send_email") && !isDraftRecoveryTool("confirm_send_pending_draft") && !isDraftRecoveryTool("book_meeting"),
    "recovery never unlocks send/external tools");
  clearPendingAction(OWNER);
}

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
    check(result.body.includes("If tomorrow does not work, share a slot later in the week and I will align."),
      "unrelated closing paragraph preserved");
    check(result.body.includes("20-minute") && !result.body.includes("30-minute"), "duration replaced");
    check(!result.body.includes("calendar invite"), "invite sentence removed");
  }
}

// ================================================================== recovery through tools (scripted)
const verdict = (value: string, issues: string[] = []) => JSON.stringify({ verdict: value, issues });

async function replayDraftClaim(input: {
  ownerText: string;
  steps: Array<{ text?: string; tools?: Array<{ name: string; input?: unknown }> }>;
  checks: string[];
  agentId?: string;
  withDraft?: boolean;
}): Promise<{ reply: string; ran: string[]; toolsOnRetry: string[]; checks: string[] }> {
  if (input.withDraft) seedDraft();
  else clearPendingAction(OWNER);
  const ran: string[] = [];
  const calls: CompleteParams[] = [];
  const checks = [...input.checks];
  const steps = [...input.steps];
  setRoleModel("checker.primary", "anthropic", "test-model-b", "test");
  setReplyCheckerForTests("model");
  setToolInterceptorForTests((call) => {
    ran.push(call.name);
    if (call.name === "update_draft") {
      return JSON.stringify({ draft_id: "draft-live", changed: ["body"] });
    }
    if (call.name === "draft_new_email") {
      return "Draft created for hardik.singh@pinnacle.in (work). Waiting for your Send tap. draft_id: draft-new-1";
    }
    if (call.name === "escalate_to_aadi") {
      return "You are now Aadi, with every tool. Carry on with Vishnu's request from where it stands.";
    }
    return "ok";
  });
  setCompleteForTests(async (params) => {
    if (params.task === "reply_check") {
      const next = checks.shift();
      assert(next !== undefined, "unexpected checker call");
      return modelReply({ text: next });
    }
    calls.push(params);
    assert(steps.length > 0, "unexpected model call");
    return modelReply(steps.shift()!);
  });
  const report = newRunReport();
  const reply = await runAgent(input.ownerText, {
    report,
    guardText: input.ownerText,
    saveUserMessage: false,
    saveAssistantMessage: false,
    sendConfirmation: { chatId: OWNER, messageId: 9001 },
    agentId: input.agentId,
    modelAgent: input.agentId,
    metaTools: input.agentId && input.agentId !== "aadi"
      ? [{
          definition: {
            type: "function",
            name: "escalate_to_aadi",
            description: "Hand back to Aadi",
            inputSchema: { type: "object", properties: { reason: { type: "string" } }, required: ["reason"] },
          },
          handler: () => ({ content: "You are now Aadi, with every tool. Carry on with Vishnu's request from where it stands.", widen: true }),
        }]
      : undefined,
  });
  const retry = calls[1];
  const toolsOnRetry = (retry?.tools ?? [])
    .filter((tool): tool is { type: "function"; name: string } => tool.type === "function")
    .map((tool) => tool.name);
  setCompleteForTests(undefined);
  setToolInterceptorForTests(undefined);
  setReplyCheckerForTests(undefined);
  return {
    reply,
    ran,
    toolsOnRetry,
    checks: report.replyChecks?.map((entry) => `${entry.verdict}:${entry.action}`) ?? [],
  };
}

log("- recovery: unsupported draft claim with zero tools → one draft write");
{
  const result = await replayDraftClaim({
    ownerText: REVISE_INVITE,
    withDraft: true,
    steps: [
      { text: "Updated the draft to 20 minutes and removed the invite sentence." },
      { tools: [{ name: "update_draft", input: { draft_id: "draft-live", body_edits: [{ find: "30-minute", replace: "20-minute" }], base_version: "bv-test" } }] },
      { text: "Updated the draft (body changed)." },
    ],
    checks: [
      verdict("unsupported_claim", ["No tool was called to update the draft email."]),
      verdict("ok"),
    ],
  });
  check(result.ran.filter((name) => name === "update_draft").length === 1, `exactly one update_draft (${result.ran.join(",")})`);
  check(!result.ran.includes("send_email") && !result.ran.includes("confirm_send_pending_draft"), "recovery did not send");
  check(result.toolsOnRetry.includes("update_draft") && result.toolsOnRetry.includes("read_draft"), "retry offered draft + read tools");
  check(!result.toolsOnRetry.includes("send_email"), "retry did not offer send_email");
  check(result.checks[0] === "unsupported_claim:retry_tools" && result.checks.at(-1) === "ok:sent",
    `check actions ${result.checks.join(",")}`);
  check(!result.reply.includes(UNCONFIRMED_TEXT), "honest confirmed reply reached him");
}

log("- recovery: calendar specialist without draft tools widens, then writes once");
{
  const result = await replayDraftClaim({
    ownerText: REVISE_INVITE,
    withDraft: true,
    agentId: "calendar",
    steps: [
      { text: "I've updated the draft for you." },
      { tools: [{ name: "update_draft", input: { draft_id: "draft-live", body_edits: [{ find: "30-minute", replace: "20-minute" }], base_version: "bv-test" } }] },
      { text: "Draft updated." },
    ],
    checks: [
      verdict("unsupported_claim", ["No tool was called to update the draft email."]),
      verdict("ok"),
    ],
  });
  check(result.ran.filter((name) => name === "update_draft").length === 1, `calendar path: one update_draft after widen (${result.ran.join(",")})`);
  check(!result.reply.includes(UNCONFIRMED_TEXT), "calendar path: confirmed reply");
}

log("- recovery: no authorization → read-only retry, no write");
{
  const result = await replayDraftClaim({
    ownerText: "Did the email to Hardik go out?",
    withDraft: true,
    steps: [
      { text: "Yes, the draft was updated and sent." },
      { text: "Nothing was sent this turn." },
    ],
    checks: [
      verdict("unsupported_claim", ["No send on record."]),
      verdict("ok"),
    ],
  });
  check(result.ran.length === 0, `unauthorized claim: no tools (${result.ran.join(",")})`);
  check(!result.toolsOnRetry.includes("update_draft") && !result.toolsOnRetry.includes("draft_new_email"),
    "unauthorized: retry stays without draft writes");
  check(result.checks[0] === "unsupported_claim:retry_read_only", `unauthorized action ${result.checks[0]}`);
}

log("- recovery: uncertain turn → no draft unlock");
{
  clearPendingAction(OWNER);
  seedDraft();
  check(draftClaimRecovery({
    ownerText: "Create a fresh email draft to Hardik. Do not send it.",
    chatId: OWNER,
    tools: [],
    uncertainTurn: true,
  }).kind === "none", "uncertain blocks draft recovery");
}

log("- recovery: fresh draft request while another draft is pending still authorizes create");
{
  seedDraft();
  const words = "Create a fresh email draft to Hardik Singh requesting a 60-minute meeting next Friday. Do not send it.";
  check(ownerAuthorizesDraftOperation(words, OWNER) === true, "fresh draft ask is authorized even with a pending draft");
  check(draftClaimRecovery({ ownerText: words, chatId: OWNER, tools: [], uncertainTurn: false }).kind === "draft_once",
    "fresh draft with zero tools can recover once");
}

log("- integration: revise+invite with active draft is not handled by calendar alone");
{
  seedDraft();
  const route: { value?: Route } = {};
  setCompleteForTests(async () => modelReply({ text: "I will leave the draft as it is until you confirm." }));
  setReplyCheckerForTests(undefined); // default ok in tests
  await runOwnerTurn(REVISE_INVITE, {
    ownerText: REVISE_INVITE,
    guardText: REVISE_INVITE,
    chatId: OWNER,
    sendConfirmation: { chatId: OWNER, messageId: 9002 },
    route,
  });
  const kind = route.value?.kind;
  const agent = route.value && "agentId" in route.value ? route.value.agentId : undefined;
  check(kind === "aadi" || (kind === "specialist" && agent === "email"),
    `runOwnerTurn route is email or aadi (${JSON.stringify(route.value)})`);
  check(!(kind === "specialist" && agent === "calendar"), "runOwnerTurn did not pick calendar");
  setCompleteForTests(undefined);
  clearPendingAction(OWNER);
}

if (failures > 0) {
  log(`test-routing-execution: ${failures} check(s) FAILED`);
  process.exit(1);
}
log("test-routing-execution: all checks passed");
process.exit(0);
