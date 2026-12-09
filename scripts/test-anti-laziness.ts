import { recordImmediateDraftSend } from "../src/db.ts";
import { recordEmailOutcome } from "../src/email_outcomes.ts";
import { runAgent, setToolInterceptorForTests } from "../src/agent.ts";
import { isSuccessfulToolResult } from "../src/receipt.ts";
import { LlmChainError, setCompleteForTests } from "../src/llm.ts";
import { formatHealthReport } from "../src/scheduler.ts";
import {
  beginTurn,
  closeTurn,
  formatTurnFailure,
  formatTurnsHealthLine,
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
  await testThrownEmptyTimeout();
  testHealthCounts();
  console.log("test-anti-laziness: ok");
}

await main();
