/**
 * Tool-call records: how a call ended and the confirmation it left, as the tool itself
 * recorded them. Code-written lines are built from these records, never from a reply's
 * words; there is no reply checker.
 */
import assert from "node:assert/strict";
import { confirmAction, isDeliveryTool, isSuccessfulToolResult, legacyToolStatus, runToolCall, toolOutcome } from "../src/receipt.ts";
import { didNotFinish, failureLine, failureLines, isSilentTool, markRetried, stillUnfinished, type TurnTool } from "../src/turn_outcomes.ts";
import { resolveEarlierExecutions, toolExecution, type ToolExecution } from "../src/tool_executions.ts";
import type { ToolStatus } from "../src/receipt.ts";

assert.equal(process.env.AADI_DB_PATH, ":memory:");
assert.equal(process.env.DOTENV_CONFIG_PATH, "scripts/fixtures/test.env");

const originalLog = console.log;
console.log = () => undefined;
const failures: string[] = [];
let count = 0;

async function test(name: string, run: () => void | Promise<void>): Promise<void> {
  try { await run(); count++; originalLog(`PASS ${name}`); }
  catch (error) { failures.push(name); originalLog(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`); }
}

await test("a completed change leaves its confirmation and status on the call's record", async () => {
  const result = await runToolCall(() => {
    confirmAction("Task added (work):   \"Call  Ravi\".");
    return toolOutcome("ok", "{\"id\":7}");
  });
  assert.equal(result.value, "{\"id\":7}");
  assert.equal(result.status, "ok");
  assert.equal(result.confirmation, "Task added (work): \"Call Ravi\".", "whitespace is folded; the record's words are kept");
});

await test("a call that changes several things keeps a line for each, a repeated line once", async () => {
  const result = await runToolCall(async () => {
    confirmAction("Forgotten: \"a\".");
    confirmAction("Forgotten: \"a\".");
    confirmAction("Forgotten: \"b\".");
    return "done";
  });
  assert.equal(result.confirmation, "Forgotten: \"a\".\nForgotten: \"b\".");
});

await test("a call that recorded no change leaves no confirmation", async () => {
  const refused = await runToolCall(() => toolOutcome("refused", "Not changed: which one?"));
  assert.equal(refused.confirmation, undefined);
  assert.equal(refused.status, "refused");
  const blank = await runToolCall(() => { confirmAction("   "); return "x"; });
  assert.equal(blank.confirmation, undefined, "an empty line records nothing");
});

await test("outside a dispatched call, confirmAction and toolOutcome record nothing", async () => {
  confirmAction("Reminder set.");
  assert.equal(toolOutcome("ok", "text"), "text");
  const next = await runToolCall(() => "plain");
  assert.equal(next.confirmation, undefined, "nothing leaks from outside into the next call");
  assert.equal(next.status, undefined);
});

await test("a nested call keeps its own record", async () => {
  const outer = await runToolCall(async () => {
    const inner = await runToolCall(() => { confirmAction("Inner change."); return toolOutcome("ok", "inner"); });
    assert.equal(inner.confirmation, "Inner change.");
    return "outer";
  });
  assert.equal(outer.confirmation, undefined, "the inner call's line belongs to the inner call");
  assert.equal(outer.status, undefined);
});

await test("tool results and delivery tools are read from records, not wording", () => {
  assert.equal(isSuccessfulToolResult("Not sent: missing draft_id."), false);
  assert.equal(isSuccessfulToolResult("Sent to alice@example.test."), true);
  assert.equal(isSuccessfulToolResult("Sent.", true), false);
  assert.equal(legacyToolStatus("Tool failed: boom"), "failed");
  assert.equal(isDeliveryTool("send_email") && isDeliveryTool("confirm_send_pending_draft"), true);
  assert.equal(isDeliveryTool("search_emails"), false);
});

const tool = (name: string, status: TurnTool["status"], effect = "write"): TurnTool => ({ name, effect, status, records: [] });

await test("failure lines are plain words from the records, never a tool name", () => {
  const lines = failureLines([
    tool("set_reminder", "failed"),
    tool("set_reminder", "failed"),
    tool("move_event", "uncertain", "external"),
    tool("some_new_tool", "refused"),
    tool("search_emails", "failed", "read"),
  ]);
  assert.deepEqual(lines, [
    "I couldn't set the reminder.",
    "I can't confirm I managed to move the event, so please check before trying again.",
    "One of the changes I tried hasn't gone through yet.",
    "I couldn't look something up just now, so part of this may be missing.",
  ]);
  assert.equal(failureLine(tool("change_meeting_attendees", "refused", "external")), "I haven't been able to change the attendees yet.",
    "a refusal (or a question first) is said so it fits both: nothing changed yet");
  for (const line of lines) assert.doesNotMatch(line, /[a-z]+_[a-z]+/, "no snake_case tool name reaches him");
  assert.equal(failureLine(tool("complete_task", "no_op")), undefined, "a no-op is not a failure");
  assert.equal(didNotFinish(tool("complete_task", "no_op")), false);
});

await test("an emoji reaction is silent, done or not", () => {
  assert.equal(isSilentTool("react_to_message"), true);
  assert.equal(failureLine(tool("react_to_message", "failed")), undefined);
  assert.deepEqual(failureLines([tool("react_to_message", "refused")]), []);
});

await test("a completed call resolves only the earlier calls the dispatcher linked to it, never by tool name", () => {
  const linked = { ...tool("complete_task", "failed"), executionId: "exec:a" };
  const unlinked = { ...tool("complete_task", "failed"), executionId: "exec:b" };
  const uncertain = { ...tool("complete_task", "uncertain"), executionId: "exec:c" };
  const other = { ...tool("add_task", "refused"), executionId: "exec:d" };
  const tools = [linked, unlinked, uncertain, other];
  assert.deepEqual(markRetried(tools, { name: "complete_task", executionId: "exec:e" }), [],
    "the same tool completing later resolves nothing on its own");
  assert.equal(stillUnfinished(linked), true);
  assert.deepEqual(markRetried(tools, { name: "complete_task", executionId: "exec:e", resolves: ["exec:a", "exec:c", "exec:d"] }), [linked],
    "only the linked failure of the same tool; never an uncertain call or another tool's");
  assert.equal(linked.resolvedBy, "exec:e");
  assert.equal(stillUnfinished(unlinked), true, "an unlinked failure of the same tool stays");
  assert.equal(stillUnfinished(uncertain), true, "it may have happened outside: still shown");
  assert.equal(stillUnfinished(other), true, "a different tool is untouched");
  assert.deepEqual(failureLines(tools), [
    "I couldn't complete the task.",
    "I can't confirm I managed to complete the task, so please check before trying again.",
    "I haven't been able to add the task yet.",
  ], "the unlinked failure keeps its line");
});

await test("the dispatcher links a retry only for the same operation and target", () => {
  const executions = new Map<string, ToolExecution>();
  let next = 0;
  const run = (name: string, input: Record<string, unknown>, status: ToolStatus, retryOf?: string) => {
    const id = `exec:${next++}`;
    const execution = toolExecution(id, name, `${name}:${JSON.stringify(input)}`, input, status);
    const result = resolveEarlierExecutions(executions, execution, retryOf);
    executions.set(id, execution);
    return { id, ...result };
  };
  // An identical re-run is the same operation on the same target.
  const flaky = run("complete_task", { id: 5 }, "failed");
  assert.deepEqual(run("complete_task", { id: 5 }, "ok").resolves, [flaky.id]);
  // The same tool completing on another record resolves nothing, linked or not.
  const missing = run("complete_task", { id: 7 }, "failed");
  assert.deepEqual(run("complete_task", { id: 8 }, "ok").resolves, []);
  const wrongTarget = run("complete_task", { id: 9 }, "ok", missing.id);
  assert.deepEqual(wrongTarget.resolves, []);
  assert.equal(wrongTarget.rejected, "different target");
  assert.equal(executions.get(missing.id)!.resolvedBy, undefined, "its failure stands");
  // A corrected retry, linked, on the same target.
  const pastTime = run("set_reminder", { text: "Call Ravi", tag: "work", remind_at: "2026-12-01T10:00:00Z" }, "failed");
  assert.deepEqual(run("set_reminder", { text: "Call Ravi", tag: "work", remind_at: "2026-12-10T10:00:00Z" }, "ok", pastTime.id).resolves, [pastTime.id]);
  // Not linked: no retry_of, or a different reminder.
  const other = run("set_reminder", { text: "Pay rent", tag: "personal", remind_at: "2026-12-01T10:00:00Z" }, "failed");
  assert.deepEqual(run("set_reminder", { text: "Pay rent", tag: "personal", remind_at: "2026-12-11T10:00:00Z" }, "ok").resolves, [],
    "without retry_of a corrected call is a different operation");
  assert.equal(run("set_reminder", { text: "Call Amma", tag: "personal", remind_at: "2026-12-11T10:00:00Z" }, "ok", other.id).rejected, "different target");
  // An update that changes a different field is a different change.
  const stage = run("update_account", { id: 3, stage: "Negotation" }, "refused");
  assert.equal(run("update_account", { id: 3, next_step: "Send deck" }, "ok", stage.id).rejected, "different change");
  assert.deepEqual(run("update_account", { id: 3, stage: "negotiation" }, "ok", stage.id).resolves, [stage.id]);
  // Never: an uncertain call, a card awaiting his tap, another tool, or a tool with no link rule.
  const unsure = run("move_event", { event_title: "Standup", new_start: "2026-12-10T10:00:00Z" }, "uncertain");
  assert.equal(run("move_event", { event_title: "Standup", new_start: "2026-12-10T11:00:00Z" }, "ok", unsure.id).rejected, "prior status uncertain");
  const card = run("discard_pending_draft", { draft_id: 4 }, "failed");
  assert.equal(run("discard_pending_draft", { draft_id: 4 }, "awaiting_approval", card.id).rejected, "status awaiting_approval");
  assert.equal(run("add_task", { text: "x", tag: "work" }, "ok", card.id).rejected, "different tool");
  const setting = run("change_setting", { panel: "models", setting: "a" }, "failed");
  assert.equal(run("change_setting", { panel: "models", setting: "b" }, "ok", setting.id).rejected, "tool takes no linked retries");
  // A link is used once.
  const once = run("cancel_reminder", { id: 2 }, "failed");
  assert.deepEqual(run("cancel_reminder", { id: 2 }, "ok", once.id).resolves, [once.id]);
  assert.equal(run("cancel_reminder", { id: 2 }, "ok", once.id).rejected, "already resolved");
});

console.log = originalLog;
originalLog(`Receipt checks: ${count} passed, ${failures.length} failed.`);
if (failures.length) process.exitCode = 1;
