import { recordImmediateDraftSend } from "../src/db.ts";
import { changeNotShown, newEmailTurn, recordEmailOutcome, turnMayHaveChanged } from "../src/email_outcomes.ts";
import { NO_ANSWER_TEXT, runAgent, setToolInterceptorForTests } from "../src/agent.ts";
import { summaryForOwner } from "../src/agents/orchestrator.ts";
import { mayHaveChanged, recordChange } from "../src/agents/dispatch.ts";
import { operationsAgent } from "../src/agents/specialists/operations.ts";
import { AgentTaskError } from "../src/agents/types.ts";
import { isSuccessfulToolResult } from "../src/receipt.ts";
import { LlmChainError, setCompleteForTests } from "../src/llm.ts";
import { formatHealthReport } from "../src/scheduler.ts";
import {
  beginTurn,
  CHECK_BEFORE_RETRY,
  closeTurn,
  formatTurnFailure,
  formatTurnsHealthLine,
  offerRetry,
  takeRetry,
  turnFailureDetail,
  retryKeyboard,
  settleChatWork,
} from "../src/turns.ts";
import { modelReply } from "./fakes.ts";

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}

function testToolResults(): void {
  assert(
    !isSuccessfulToolResult("Not sent: missing draft_id."),
    "Not sent is not success",
  );
  assert(isSuccessfulToolResult("Sent to priya@acme.com."), "Sent to is success");
}

/**
 * No reply checker: a claim with no tool behind it is not read, judged or withheld, and no
 * extra model call is made to check it. What code adds comes from records only, so a turn
 * where nothing ran gets no confirmation line. The model's own words go out as written:
 * the accepted residual risk of removing the checker (prompts carry the claim rule).
 */
async function testNoToolNoRecordLine(): Promise<void> {
  const tasks: string[] = [];
  setCompleteForTests(async (params) => {
    tasks.push(String(params.task ?? "agent"));
    if (params.tools.length === 0) {
      return modelReply({ text: '{"facts":[]}' });
    }
    return modelReply({ text: "Here's what I'd say to Priya." });
  });
  let ran = 0;
  setToolInterceptorForTests(() => {
    ran += 1;
    return "should not run";
  });
  const reply = await runAgent("what should I tell Priya?", {
    saveUserMessage: false,
    saveAssistantMessage: false,
    skipHistory: true,
  });
  assert(ran === 0, "no tool ran");
  assert(!tasks.includes("reply_check"), `no checker call is made (${tasks.join(", ")})`);
  assert(reply === "Here's what I'd say to Priya.", `the reply carries no code-written line when nothing ran, got: ${reply}`);
  setCompleteForTests(undefined);
  setToolInterceptorForTests(undefined);
}

async function testRealToolSuccessAllowed(): Promise<void> {
  setCompleteForTests(async (params) => {
    if (params.tools.length === 0) {
      return modelReply({ text: '{"facts":[]}' });
    }
    const last = params.messages.at(-1);
    if (last?.role === "tool") {
      return modelReply({ text: "I sent the email to Priya." });
    }
    return modelReply({
      text: "",
      tools: [{ name: "draft_reply", input: { send_immediately: true } }],
    });
  });
  setToolInterceptorForTests(() => {
    const line = "Sent to priya@acme.com.";
    recordImmediateDraftSend({ key: "test-delivery", account: "work", threadId: null, to: "priya@acme.com", sentMessageId: "test-sent" });
    recordEmailOutcome("send:work:test-sent", line);
    return line;
  });
  const reply = await runAgent("send the Eternal email", {
    saveUserMessage: false,
    saveAssistantMessage: false,
    skipHistory: true,
  });
  assert(
    reply === "Sent to priya@acme.com.\n\nI sent the email to Priya.",
    `successful send tool allows the claim, got: ${reply}`,
  );
  setCompleteForTests(undefined);
  setToolInterceptorForTests(undefined);
}

function testRetryButton(): void {
  const keyboard = retryKeyboard(42);
  const row = keyboard.inline_keyboard[0]?.[0];
  assert(row?.text === "Retry", "failure keyboard is labelled Retry");
  assert(row?.callback_data === "retry:42", "Retry callback includes the turn id");
}

/** F-228: Retry follows the turn's live execution record, at the button and at the tap. */
function testRetryFollowsRecord(): void {
  const unchanged = newEmailTurn();
  assert(offerRetry(9001, unchanged), "a turn that changed nothing offers Retry");
  assert(takeRetry(9001), "and its tap runs it");
  assert(!takeRetry(9001), "a second tap on the same button is refused");

  const changed = newEmailTurn();
  changed.changed.add("set_reminder");
  assert(!offerRetry(9002, changed) && !takeRetry(9002), "a turn that set a reminder has no Retry");

  const running = newEmailTurn();
  running.openWrites = 1;
  assert(!offerRetry(9003, running), "nor does one whose write is still running");

  const late = newEmailTurn();
  assert(offerRetry(9004, late), "offered while nothing had changed");
  late.changed.add("create_event");
  assert(!takeRetry(9004), "a change recorded after the button was shown closes it");
  assert(!takeRetry(9005), "a button from before a restart has no record, so it is closed");
}

function testMayHaveChanged(): void {
  assert(mayHaveChanged({ tool: "set_reminder", status: "ok" }), "a completed write");
  assert(mayHaveChanged({ tool: "create_event", status: "failed", isError: true }), "an external write that threw");
  assert(!mayHaveChanged({ tool: "set_reminder", status: "refused" }), "a refused write");
  assert(!mayHaveChanged({ tool: "cancel_reminder", status: "no_op" }), "nothing matched");
  assert(!mayHaveChanged({ tool: "list_reminders", status: "ok" }), "a read");
  assert(!mayHaveChanged({ tool: "react_to_message", status: "ok" }), "a reaction");
}

/** F-228: a reply that is empty or raw data never asks him to repeat a completed change. */
async function testLostReplyAfterChange(): Promise<void> {
  const lostReply = async (tool: string, input: Record<string, unknown>, text: string): Promise<string> => {
    let called = false;
    setCompleteForTests(async (params) => {
      if (params.tools.length === 0) return modelReply({ text: '{"facts":[]}' });
      if (called) return modelReply({ text });
      called = true;
      return modelReply({ text: "", tools: [{ name: tool, input }] });
    });
    setToolInterceptorForTests(() => "{\"status\":\"pending\"}");
    try {
      return await runAgent("remind me to call the bank", { saveUserMessage: false, saveAssistantMessage: false, skipHistory: true });
    } finally {
      setCompleteForTests(undefined);
      setToolInterceptorForTests(undefined);
    }
  };
  const reminder = { text: "call the bank", remind_at: "2030-01-31T10:00:00+05:30" };
  const empty = await lostReply("set_reminder", reminder, "");
  assert(empty === formatTurnFailure({ kind: "empty" }, true), `empty after a change: ${empty}`);
  const garbled = await lostReply("set_reminder", reminder, '{"tool":"x"}');
  assert(garbled.includes(CHECK_BEFORE_RETRY) && !garbled.includes("ask that again"), `garbled after a change: ${garbled}`);
  const read = await lostReply("list_reminders", {}, "");
  assert(read === NO_ANSWER_TEXT, `empty after a read still asks again: ${read}`);
}

/** F-228: a change with its own line never hides one beside it that has none. */
function testMixedChanges(): void {
  const mixed = newEmailTurn();
  recordChange(mixed, { tool: "add_task", status: "ok", confirmation: "Task added: \u201cPay rent\u201d." });
  assert(turnMayHaveChanged(mixed) && !changeNotShown(mixed), "a confirmed change is shown");
  recordChange(mixed, { tool: "set_reminder", status: "refused", isError: true });
  assert(!changeNotShown(mixed), "a refused call changed nothing");
  recordChange(mixed, { tool: "set_reminder", status: "ok" });
  assert(changeNotShown(mixed), "the reminder beside it is not shown by the task's line");

  const running = newEmailTurn();
  running.openWrites = 1;
  assert(changeNotShown(running), "nor is a write still running");
  running.inFlight = 1;
  assert(!changeNotShown(running), "an email write under way has its own notice");
}

/** F-228: the bill is committed first, so it stays on record when its reminder fails. */
async function testBillKeptWhenReminderFails(): Promise<void> {
  const capability = operationsAgent.capabilities!.find((item) => item.name === "track_bill_with_reminder")!;
  const order: string[] = [];
  const ctx = {
    dependencies: {},
    request: { taskId: "bill-test" },
    noteChange: () => order.push("change"),
    runTool: async () => {
      order.push("reminder");
      throw new AgentTaskError({ code: "failed", message: "Tool failed: disk full", retryable: false });
    },
  };
  let failure: unknown;
  await capability.handler({ biller: "Example Power", amount: 100, due_date: "2030-01-31" }, ctx as never)
    .catch((error: unknown) => { failure = error; });
  assert(order.join(",") === "change,reminder", `the bill is recorded before the reminder is tried (${order.join(",")})`);
  assert(failure instanceof AgentTaskError && /bill is tracked \(created\).*setting its reminder failed/.test(failure.message),
    `the model is told which part is done: ${String(failure)}`);
  assert(mayHaveChanged({ tool: "track_bill_with_reminder", status: "ok", direct: true }), "a direct commit counts as a change");
}

function testLateStepLines(): void {
  const line = (status: "ok" | "refused" | "awaiting_approval", tool = "set_reminder", agentId = "operations"): string => summaryForOwner({
    workflowId: "wf", title: "Reminder", state: "completed",
    tasks: [{ key: "a", taskId: "t", contextId: "c", agentId, capability: tool, state: "completed", attempts: 1, output: { ok: status !== "refused" } }],
    toolsRun: [{ taskId: "t", tool, ok: status !== "refused", status, content: "" }],
  });
  assert(line("ok").endsWith(": Done."), "a completed step");
  assert(line("refused").endsWith(": Didn't go through, so nothing was changed."), "a refused step is never called done");
  assert(line("awaiting_approval", "request_lead_call", "sales").endsWith(": Ready, and waiting for your tap on its card."), "a call card is not a call");
}

async function testThrownEmptyTimeout(): Promise<void> {
  const thrown = await settleChatWork(async () => {
    throw new Error("boom from model");
  }, 1_000);
  assert(thrown.status === "failed", "thrown work is failed");
  if (thrown.status === "failed") {
    assert(thrown.reason === "boom from model", "the logged reason is the error");
    assert(
      formatTurnFailure(thrown.cause) === "Sorry, I ran into a problem and couldn't finish that. It's safe to try again.",
      `an internal error gets the fixed plain message, got: ${formatTurnFailure(thrown.cause)}`,
    );
  }

  // A provider 400 with a JSON body: he gets a plain line; the provider and class go to the log only, never the body.
  const body = '400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.1: bad"}}';
  const provider = await settleChatWork(async () => {
    throw new LlmChainError(`All models for aadi failed: [anthropic:test-model-a:${body}]`, [
      { provider: "anthropic", model: "anthropic:test-model-a", outcome: "other" },
      { provider: "gemini", model: "gemini:test-model-a", outcome: "rate_limit" },
    ]);
  }, 1_000);
  assert(provider.status === "failed", "a provider failure is failed");
  if (provider.status === "failed") {
    const text = formatTurnFailure(provider.cause);
    assert(text === "Sorry, I ran into a problem and couldn't finish that. It's safe to try again.", `fixed provider message, got: ${text}`);
    assert(!text.includes("{") && !text.includes("invalid_request_error"), "no JSON from the provider body");
    assert(!text.includes("Claude") && !text.includes("request rejected"), "no provider name or failure class in his message");
    assert(turnFailureDetail(provider.cause) === "Claude: request rejected", `the detail stays in the log, got: ${turnFailureDetail(provider.cause)}`);
    assert(
      formatTurnFailure(provider.cause, true) === "Sorry, I ran into a problem and couldn't finish that. Part of it may already have gone through, so please check before trying again.",
      "a turn that wrote something does not promise that nothing changed",
    );
  }
  const limited = await settleChatWork(async () => {
    throw new LlmChainError("All LLM backends failed: [gemini:429]", [{ provider: "gemini", model: "gemini", outcome: "rate_limit" }]);
  }, 1_000);
  if (limited.status === "failed") {
    assert(formatTurnFailure(limited.cause) === "Sorry, I couldn't finish that because the service I rely on is busy right now. It's safe to try again.", "rate limit, in plain words");
  }

  const empty = await settleChatWork(async () => "", 1_000);
  assert(empty.status === "empty", "empty string is empty");
  assert(
    formatTurnFailure({ kind: "empty" }) === "Sorry, I couldn't put an answer together for that. It's safe to try again.",
    "empty failure message",
  );

  const timed = await settleChatWork(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 400);
    });
    return "late";
  }, 30);
  assert(timed.status === "timeout", "slow work times out");
  assert(
    formatTurnFailure({ kind: "timeout" }) ===
      "Sorry, that took too long and I couldn't finish it. It's safe to try again.",
    "timeout failure message",
  );
}

function testHealthCounts(): void {
  const gate = beginTurn();
  closeTurn(gate, "failed", Date.now() - 12, "boom");
  const timed = beginTurn();
  closeTurn(timed, "timeout", Date.now() - 60_000);
  const line = formatTurnsHealthLine();
  assert(/1 failed/.test(line), `health failed count: ${line}`);
  assert(/1 timed out/.test(line), `health timeout count: ${line}`);
  const report = formatHealthReport();
  assert(report.includes("turns today:"), "health report includes turns today");
}

async function main(): Promise<void> {
  testToolResults();
  await testNoToolNoRecordLine();
  await testRealToolSuccessAllowed();
  testRetryButton();
  testRetryFollowsRecord();
  testMayHaveChanged();
  await testLostReplyAfterChange();
  testMixedChanges();
  await testBillKeptWhenReminderFails();
  testLateStepLines();
  await testThrownEmptyTimeout();
  testHealthCounts();
  console.log("test-anti-laziness: ok");
}

await main();
