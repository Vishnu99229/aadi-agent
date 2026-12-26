import { startTrace, trace, withCorrelation } from "../src/execution_trace.ts";
// Exercise the public runtime against a fake grammY Bot API and isolated storage.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import Database from "better-sqlite3";
import { Bot } from "grammy";
import type { Update } from "grammy/types";
import { beginChatTurn, createReminder, transitionReminderStatus, db } from "../src/db.ts";
import { checkExecution, ExecutionBudget } from "../src/execution_budget.ts";
import { externalWritesOpen, trackExternalWrite } from "../src/lifecycle.ts";
import { progress } from "../src/runtime_progress.ts";
import { finishReply, takeReply, finishUpdate, inboxCapacity, inUpdate, markDelivery, persistUpdates, queueReply, recoverInbox, takeUpdate } from "../src/telegram_inbox.ts";
import { postRecordedNotice } from "../src/telegram_notice.ts";
import { runTrackedJob } from "../src/scheduler.ts";
import { TelegramRuntime } from "../src/telegram_runtime.ts";
import { deliveryMs, transport } from "../src/telegram_transport.ts";
import { newTurnControl, requestStop, stoppable } from "../src/turn_stop.ts";
import "../src/agents/index.ts";
import { dispatchTool, newTurnContext, STOPPED_BEFORE_START } from "../src/agents/dispatch.ts";
import { setGovernorLimitsForTests } from "../src/governor.ts";
import { tools } from "../src/tools/index.ts";

assert.equal(process.env.AADI_DB_PATH, ":memory:");
const owner = 1;
const botInfo = { id: 999, is_bot: true, first_name: "Fixture", username: "fixture_bot",
  can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false } as const;
const message = (id: number): Update => ({ update_id: id, message: { message_id: id, date: 1,
  from: { id: owner, is_bot: false, first_name: "Fixture" }, chat: { id: owner, type: "private", first_name: "Fixture" }, text: "Hello" } });
async function until(predicate: () => boolean) {
  const end = Date.now() + 6000;
  while (!predicate()) {
    assert(Date.now() < end, "fixture condition timed out");
    await sleep(5);
  }
}
function state(id: number) {
  return db.prepare("SELECT state,delivery FROM telegram_inbox WHERE update_id=?").get(id) as { state:string; delivery:string };
}

function testExecutionAndDeliveryStates() {
  for (const [id, terminal] of ["delivered", "failed", "uncertain", "expired", "interrupted"].entries()) {
    persistUpdates.immediate([message(100 + id)], owner);
    const row = takeUpdate()!;
    const turnId = beginChatTurn();
    const outcome = () => (db.prepare("SELECT outcome FROM chat_turns WHERE id=?").get(turnId) as {outcome:string}).outcome;
    inUpdate(row, () => queueReply(owner, "sample", turnId, Date.now()));
    assert.equal(takeReply(), undefined);
    if (terminal === "interrupted") {
      recoverInbox();
      assert.equal(takeReply(), undefined);
      assert.equal(outcome(), "failed");
      continue;
    }
    finishUpdate(row.seq, "completed");
    assert.equal(outcome(), "running");
    const delivery = takeReply()!;
    assert.equal(outcome(), "running");
    finishReply(delivery, terminal as "delivered" | "failed" | "uncertain" | "expired");
    assert.equal(outcome(), terminal === "delivered" ? "ok" : "failed");
    assert.deepEqual(state(100 + id), {state:"completed", delivery:terminal});
  }
  console.log("PASS handler completion, delivery claim, ack, rejection, expiry and lost ack have distinct records");
}

function testTelemetry() {
  const stop = startTrace(db);
  withCorrelation("telegram:fixture", () => {
    for (let i=0; i<600; i++) trace("test.phase", i);
  });
  stop();
  const events = db.prepare("SELECT at,execution,phase,value FROM execution_events WHERE phase='test.phase'").all() as {at:string;execution:string;value:number}[];
  assert(events.length > 0 && events.length <= 512);
  assert(events.every(event => event.execution === "telegram:fixture" && event.at.endsWith("Z") && typeof event.value === "number"));
  console.log("PASS correlated UTC metadata and bounded trace buffer");
}

async function testDrainAndDelivery() {
  persistUpdates.immediate([message(10), message(11), message(12)], owner);
  const first = takeUpdate()!;
  inUpdate(first, () => queueReply(owner, "chunk ".repeat(1600), 0, Date.now()));
  finishUpdate(first.seq, "completed");
  const bot = new Bot("fixture", { botInfo });
  const dispatched: number[] = [];
  let release!: () => void;
  const paused = new Promise<void>(resolve => { release = resolve; });
  let chunks = 0;
  let polls = 0;
  bot.use(async ctx => {
    dispatched.push(ctx.update.update_id);
    if (ctx.update.update_id === 11) await paused;
  });
  bot.api.config.use(async (_prev, method) => {
    if (method === "getUpdates") {
      polls++;
      return { ok:false,error_code:429,description:"fixture",parameters:{retry_after:3600} } as never;
    }
    if (method === "sendMessage") {
      chunks++;
      await sleep(Math.round(deliveryMs * 0.67));
      return { ok:true, result:{ message_id:chunks } } as never;
    }
    return { ok:true,result:true } as never;
  });
  bot.api.config.use(transport);
  const runtime = new TelegramRuntime(bot, owner, () => assert.fail("unexpected recycle"));
  const poll = runtime.start(async () => {});
  try {
    await until(() => state(10).delivery === "uncertain");
    assert.equal(chunks, 2, "multiple chunks must share one absolute budget");
    assert(progress.retryAt - Date.now() > 3500000);
    assert.equal(polls, 1);
    assert.deepEqual(dispatched, [11]);
    runtime.stop();
    release();
    await poll;
    await Promise.all(runtime.work());
    assert.equal(state(11).state, "completed");
    assert.equal(state(12).state, "queued");
    const replacement = new TelegramRuntime(bot, owner, () => assert.fail("unexpected recycle"));
    const restarted = replacement.start(async () => {});
    try {
      await until(() => state(12).state === "completed");
      assert.deepEqual(dispatched, [11,12]);
      assert.equal(chunks, 2, "no replay of either prior response chunk");
    } finally { replacement.stop(); await restarted; await Promise.all(replacement.work()); }
  } finally { runtime.stop(); release(); await poll; }
  console.log("PASS aggregate chunk deadline, hour-long 429, graceful stop with queued work and resume");
}

async function testStopWhenInboxFull() {
  db.exec("DELETE FROM telegram_inbox");
  persistUpdates.immediate(Array.from({ length: inboxCapacity }, (_, index) => message(1_000 + index)), owner);
  const control = newTurnControl(77);
  const tap = { update_id: 5_000, callback_query: { id: "stop-tap", chat_instance: "1", data: "turn:stop:77",
    from: { id: owner, is_bot: false, first_name: "Fixture" } } } as Update;
  const bot = new Bot("fixture", { botInfo });
  // The first turn never ends by itself. The ones behind it are quick.
  bot.use(async () => {
    if (control.controller.signal.aborted) return;
    await stoppable(control, () => new Promise<void>(resolve => control.controller.signal.addEventListener("abort", () => resolve())));
  });
  const offsets: number[] = [];
  let answers = 0;
  bot.api.config.use(async (_prev, method, payload, signal) => {
    if (method === "getUpdates") {
      const offset = (payload as { offset: number }).offset;
      offsets.push(offset);
      // Telegram gives the tap again until its offset is confirmed.
      if (offset <= 5_000) return { ok: true, result: [tap] } as never;
      return new Promise<never>((_, reject) => signal!.addEventListener("abort", () => reject(Error("stop"))));
    }
    if (method === "answerCallbackQuery") answers++;
    return { ok: true, result: true } as never;
  });
  bot.api.config.use(transport);
  const runtime = new TelegramRuntime(bot, owner, () => assert.fail("unexpected recycle"));
  const poll = runtime.start(async () => {});
  try {
    await until(() => control.controller.signal.aborted);
    assert.equal(offsets[0], 0, "the full inbox confirms nothing");
    await until(() => state(1_000).state === "completed" && offsets.at(-1) === 5_001);
    assert.equal(answers, 1, "a tap given twice is dealt with once");
    assert.equal(state(5_000), undefined, "and never waits in the inbox");
  } finally { runtime.stop(); await poll; await Promise.all(runtime.work()); }
  console.log("PASS a Stop tap reaches the running turn while the inbox is full");
}

async function testStopWhileToolsWait() {
  const real = { add_task: tools.add_task!, list_tasks: tools.list_tasks! };
  const turn = { iteration: 1, calledTools: ["add_task", "list_tasks"] };
  setGovernorLimitsForTests({ tools: 1 });
  let writing = false;
  let finishWrite = () => {};
  let reads = 0;
  tools.add_task = { ...real.add_task, handler: async () => {
    await trackExternalWrite({ kind: "fixture", target: "fixture" }, () => {
      writing = true;
      return new Promise<void>(resolve => { finishWrite = resolve; });
    });
    return "Added.";
  } };
  tools.list_tasks = { ...real.list_tasks, handler: async () => { reads++; return "None."; } };
  try {
    const ctx = newTurnContext({ title: "fixture", chatId: owner });
    const control = newTurnControl(78);
    // The write has the only slot, and the read beside it waits for one.
    const batch = stoppable(control, () => Promise.all([
      dispatchTool({ id: "a", name: "add_task", input: { text: "fixture", tag: "work" }, execution: "client" }, turn, ctx),
      dispatchTool({ id: "b", name: "list_tasks", input: {}, execution: "client" }, turn, ctx),
    ]));
    await until(() => writing);
    assert(requestStop(78));
    await sleep(20);
    finishWrite();
    const [write, read] = await batch;
    assert.equal(write.content, "Added.", "a write under way is waited for, and its result kept");
    assert.equal(write.status, "ok");
    assert.equal(ctx.doneWrites.size, 1);
    assert.equal(read.content, STOPPED_BEFORE_START, "a call still waiting says it was not run");
    assert.equal(reads, 0);
    const open = db.prepare("SELECT COUNT(*) AS n FROM agent_tasks WHERE state = 'working'").get() as { n: number };
    assert.equal(open.n, 0, "and neither call is left open on record");
  } finally {
    Object.assign(tools, real);
    setGovernorLimitsForTests(undefined);
  }
  console.log("PASS Stop while a tool waits its turn leaves the write beside it to finish and be recorded");
}

async function testBusyDeadline() {
  const dir = mkdtempSync(join(tmpdir(), "b07-contention-"));
  const lock = new Database(join(dir, "lock.db"));
  const waiter = new Database(join(dir, "lock.db"), { timeout: 60 });
  const budget = new ExecutionBudget(20);
  let writes = 0;
  try {
    lock.exec("CREATE TABLE fixture(id INTEGER); BEGIN IMMEDIATE");
    assert.throws(() => waiter.exec("INSERT INTO fixture VALUES(1)"), {code:"SQLITE_BUSY"});
    assert(Date.now() >= budget.end);
    await assert.rejects(budget.run(() => trackExternalWrite({kind:"fixture",target:"fixture"}, async () => ++writes)));
    assert.equal(writes, 0);
  } finally {
    budget.close(); waiter.close(); lock.close(); rmSync(dir, { recursive:true, force:true });
  }
  console.log("PASS SQLite contention delays timers while wall-clock admission fences late writes");
}
async function testDuplicateReminderTap() {
  const { handleReminderCallback } = await import("../src/reminders.ts");
  const reminder = createReminder("fixture", "work", new Date().toISOString(), "none");
  transitionReminderStatus(reminder.id, "pending", "sent");
  let attempts = 0;
  const ctx = {
    answerCallbackQuery: async () => true,
    editMessageText: async () => { attempts++; throw new Error("lost edit acknowledgement"); },
  } as never;
  await handleReminderCallback(ctx, "snooze", reminder.id);
  await handleReminderCallback(ctx, "tomorrow", reminder.id);
  assert.equal(attempts, 1);
  assert.equal((db.prepare("SELECT count(*) n FROM reminders WHERE status='pending'").get() as {n:number}).n, 1);
  console.log("PASS duplicate reminder tap after lost acknowledgement creates one snooze");
}
testTelemetry();
testExecutionAndDeliveryStates();
persistUpdates.immediate([message(110)], owner);
const recorded = takeUpdate()!;
finishUpdate(recorded.seq, "completed");
const finished = new ExecutionBudget(100);
finished.close();
let posted = 0;
await inUpdate(recorded, () => finished.run(() => postRecordedNotice(async () => {
  checkExecution();
  assert(!externalWritesOpen());
  posted++;
  markDelivery("delivered");
})));
assert.equal(posted, 1);
assert.deepEqual(state(110), { state: "completed", delivery: "none" });
console.log("PASS recorded notice gets bounded delivery after turn closure without changing the originating inbox row");
let prebriefWakes = 0;
await finished.run(() => sleep(1).then(() => runTrackedJob("meeting-prebrief", async () => {
  checkExecution();
  prebriefWakes++;
})));
assert.equal(prebriefWakes, 1);
console.log("PASS precise meeting timer callback runs under a fresh tracked scan budget");
await testDuplicateReminderTap();
await testBusyDeadline();
await testDrainAndDelivery();
await testStopWhenInboxFull();
await testStopWhileToolsWait();
