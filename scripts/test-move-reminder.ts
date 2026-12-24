/**
 * move_reminder: a pending reminder gets a new time and keeps everything else, past times
 * and sent or cancelled reminders are refused, and a move never races delivery: refused
 * once delivery has claimed the notice, and a reminder moved after the due scan read it is
 * not posted at its old time.
 */
import assert from "node:assert/strict";
import type { Api } from "grammy";
import {
  createReminder,
  db,
  getDueReminders,
  getReminder,
  reminderNoticeIdentity,
  transitionReminderStatus,
} from "../src/db.ts";
import { NOT_SHOWN_TO_HIM } from "../src/receipt.ts";
import { registerReminderScheduler } from "../src/reminders.ts";
import { definition as cancelReminderDefinition } from "../src/tools/cancel_reminder.ts";
import { TOOL_ORDER, tools } from "../src/tools/index.ts";
import { definition as listRemindersDefinition } from "../src/tools/list_reminders.ts";
import { definition, handler as moveReminder } from "../src/tools/move_reminder.ts";
import { definition as setReminderDefinition } from "../src/tools/set_reminder.ts";

if (process.env.AADI_DB_PATH !== ":memory:") {
  throw new Error("test-move-reminder.ts must run with AADI_DB_PATH=:memory:");
}

const HOUR = 60 * 60 * 1000;
/** A whole second, so the instant survives a round trip through "+05:30" text. */
const inHours = (hours: number): string =>
  new Date(Math.ceil((Date.now() + hours * HOUR) / 1000) * 1000).toISOString();
/** The same instant written as the model writes it, in Asia/Kolkata. */
const ist = (iso: string): string =>
  new Date(new Date(iso).getTime() + 5.5 * HOUR).toISOString().replace(/\.\d{3}Z$/, "+05:30");
const details = (text: string): Record<string, unknown> =>
  JSON.parse(text.split("\n")[0]!) as Record<string, unknown>;
const count = (text: string): number =>
  (db.prepare("SELECT COUNT(*) AS n FROM reminders WHERE text = ?").get(text) as { n: number }).n;
const claimed = (id: number): boolean =>
  db.prepare("SELECT 1 FROM telegram_notices WHERE identity = ?").get(reminderNoticeIdentity(id)) !== undefined;

// Registered, offered to Aadi, and named where a move used to look like a new reminder.
assert.equal(definition.name, "move_reminder");
assert.ok((TOOL_ORDER as readonly string[]).includes("move_reminder") && tools.move_reminder, "a registered tool");
assert.equal(TOOL_ORDER.indexOf("move_reminder"), TOOL_ORDER.indexOf("change_sequence") + 1, "appended, so the cached tool prefix is unchanged");
for (const other of [setReminderDefinition, listRemindersDefinition, cancelReminderDefinition]) {
  assert.match(other.description ?? "", /move_reminder/, `${other.name} points to move_reminder`);
}

// The same reminder at a new time: only remind_at changes.
{
  const row = createReminder("Review the pricing proposal", "work", inHours(2), "none");
  const before = getReminder(row.id)!;
  const target = inHours(3.5);
  const text = moveReminder({ id: row.id, remind_at: ist(target) });
  const after = getReminder(row.id)!;
  assert.equal(after.remind_at, target, "the new time is stored");
  assert.deepEqual({ ...after, remind_at: before.remind_at }, before, "id, text, tag, recurrence, status and links are unchanged");
  assert.equal(count("Review the pricing proposal"), 1, "no second reminder");
  const out = details(text);
  assert.equal(out.moved, true);
  assert.equal(out.id, row.id);
  assert.equal(out.previous_remind_at, before.remind_at);
  assert.equal(out.remind_at, target);
  assert.match(String(out.when), /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), .+ IST$/, `the new time as he reads it, weekday included: ${String(out.when)}`);
  assert.match(String(out.previous_when), / IST$/);
  assert.ok(text.endsWith(NOT_SHOWN_TO_HIM), "no line is shown to him: the model confirms the move");
}

// A repeating reminder keeps its repeat and its series.
{
  const row = createReminder("Stretch", "personal", inHours(1), "daily");
  const before = getReminder(row.id)!;
  moveReminder({ id: row.id, remind_at: ist(inHours(1.5)) });
  const after = getReminder(row.id)!;
  assert.equal(after.recurrence, "daily");
  assert.equal(after.series_id, before.series_id, "the same series");
  assert.equal(after.tag, "personal");
}

// Refusals change nothing.
{
  const row = createReminder("Call the auditor", "work", inHours(2), "none");
  const unchanged = (): void => assert.equal(getReminder(row.id)!.remind_at, row.remind_at, "still at its own time");
  assert.throws(() => moveReminder({ id: row.id, remind_at: ist(inHours(-1)) }), /in the past/);
  unchanged();
  assert.throws(() => moveReminder({ id: row.id, remind_at: "2030-01-01T10:00:00" }), /timezone offset/);
  assert.throws(() => moveReminder({ id: row.id, remind_at: "2030-02-31T10:00:00+05:30x" }), /timezone offset|valid/);
  assert.throws(() => moveReminder({ id: String(row.id), remind_at: ist(inHours(3)) }), /positive integer/);
  assert.throws(() => moveReminder({ id: 999_999, remind_at: ist(inHours(3)) }), /not found/);
  unchanged();

  const same = moveReminder({ id: row.id, remind_at: ist(row.remind_at) });
  assert.equal(details(same).unchanged, true, "the same time is a no-op");
  unchanged();

  const sent = createReminder("Pay the electrician", "personal", inHours(2), "none");
  assert.ok(transitionReminderStatus(sent.id, "pending", "sent"));
  assert.throws(() => moveReminder({ id: sent.id, remind_at: ist(inHours(4)) }), /already been sent/);
  assert.equal(getReminder(sent.id)!.remind_at, sent.remind_at);

  const cancelled = createReminder("Book the cab", "personal", inHours(2), "none");
  assert.ok(transitionReminderStatus(cancelled.id, "pending", "cancelled", "user"));
  assert.throws(() => moveReminder({ id: cancelled.id, remind_at: ist(inHours(4)) }), /already been cancelled/);
  assert.equal(getReminder(cancelled.id)!.remind_at, cancelled.remind_at);
}

// Delivery. Both reminders are due, so one scan reads both. While the first one's notice is
// being posted, a move of it is refused (its notice is claimed), and a move of the second one,
// not yet claimed, lands: the scan then skips the second, which waits for its new time.
{
  const first = createReminder("Call the bank", "work", inHours(-0.2), "none");
  const second = createReminder("Renew the domain", "work", inHours(-0.1), "none");
  const firstTarget = inHours(5);
  const secondTarget = inHours(6);
  const posted: string[] = [];
  let firstMove: unknown;
  let secondMove: string | undefined;
  // Read during the post, checked after it: delivery catches a throw from the post.
  let claimedWhilePosting = false;
  let statusWhilePosting = "";
  const api = {
    sendMessage: async (_chat: number, text: string) => {
      posted.push(text);
      if (text.includes("Call the bank")) {
        claimedWhilePosting = claimed(first.id);
        statusWhilePosting = getReminder(first.id)!.status;
        try {
          firstMove = moveReminder({ id: first.id, remind_at: ist(firstTarget) });
        } catch (error) {
          firstMove = error;
        }
        try {
          secondMove = moveReminder({ id: second.id, remind_at: ist(secondTarget) });
        } catch (error) {
          secondMove = `{"error":${JSON.stringify(String(error))}}`;
        }
      }
      return { message_id: 9000 + posted.length };
    },
  } as unknown as Api;
  const interval = await registerReminderScheduler(api);
  clearInterval(interval);

  assert.ok(claimedWhilePosting, "delivery claims the notice before it posts");
  assert.equal(statusWhilePosting, "pending", "and the reminder is still pending while it posts");
  assert.ok(firstMove instanceof Error && /being delivered/.test(firstMove.message), `a move during its post is refused: ${String(firstMove)}`);
  assert.equal(getReminder(first.id)!.status, "sent", "it is marked sent");
  assert.equal(getReminder(first.id)!.remind_at, first.remind_at, "at the time it went out");
  assert.throws(() => moveReminder({ id: first.id, remind_at: ist(firstTarget) }), /already been sent/, "and after it is sent");

  assert.equal(details(secondMove ?? "{}").moved, true, `the second, read by the scan but not yet claimed, moves: ${secondMove}`);
  assert.equal(posted.filter((text) => text.includes("Renew the domain")).length, 0, "it is not posted at its old time");
  assert.ok(!claimed(second.id), "nor claimed");
  assert.equal(getReminder(second.id)!.status, "pending");
  assert.equal(getReminder(second.id)!.remind_at, secondTarget);
  const dueLater = new Date(new Date(secondTarget).getTime() + 1000).toISOString();
  assert.ok(getDueReminders(dueLater).some((row) => row.id === second.id), "it is due at its new time");
}

console.log("move_reminder checks passed.");
