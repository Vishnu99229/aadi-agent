// The inbox owns execution and delivery independently. Payloads are only retained
// while needed. A previously started execution is never reconstructed from chat history.
import { AsyncLocalStorage } from "node:async_hooks";
import type { Update } from "grammy/types";
import { db, latestMessageId, markReplyRowUndelivered, replyRowFor } from "./db.js";
import { checkExecution, milliseconds } from "./execution_budget.js";
import { currentCorrelation, trace, withCorrelation } from "./execution_trace.js";
import type { Presentation } from "./receipt_delivery.js";

export const inboxCapacity = milliseconds("TELEGRAM_INBOX_CAPACITY", 256);
export interface InboxRow { seq: number; update_id: number; payload: string; response: string; chat_id: number; turn_id: number | null; generated: number; started: number; message_id?: number | null; response_format?: string | null }

/** A queued reply's receipt formatting, bound to the exact response it was made for. */
export interface QueuedFormat { v: 1; length: number; entities: unknown[]; receipts: Presentation["receipts"]; origin: string | null }
const active = new AsyncLocalStorage<number>();
/** The newest conversation row when this update began: its own rows come after it. */
const rowsAfter = new AsyncLocalStorage<number>();
export function inUpdate<T>(row: InboxRow, fn: () => T): T {
  return withCorrelation(`telegram:${row.update_id}`, () => active.run(row.seq, () => rowsAfter.run(latestMessageId(), fn)));
}
export function outsideInboxUpdate<T>(fn: () => T): T { return active.exit(fn); }
export function availableCapacity(): number {
  return Math.max(0, inboxCapacity - pendingCount());
}
function pendingCount(): number {
  const row = db.prepare("SELECT count(*) n FROM telegram_inbox WHERE state IN ('queued','running') OR delivery IN ('queued','sending')").get() as { n: number };
  return row.n;
}
export const persistUpdates = db.transaction((updates: Update[], owner: number) => {
  const insert = db.prepare("INSERT INTO telegram_inbox(update_id,identity,payload,received,chat_id) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING");
  const accepted: number[] = [];
  for (const u of updates) {
    const from = u.message?.from ?? u.callback_query?.from;
    if (from?.id !== owner) continue;
    const key = u.message ? `m:${u.message.chat.id}:${u.message.message_id}` : `c:${u.callback_query!.id}`;
    const chat = u.message?.chat.id ?? u.callback_query?.message?.chat.id ?? owner;
    if (insert.run(u.update_id, key, JSON.stringify(u), Date.now(), chat).changes) accepted.push(u.update_id);
  }
  if (pendingCount() > inboxCapacity) throw new Error("Inbox full");
  return accepted;
});

export function takeUpdate(): InboxRow | undefined {
  return db.prepare(`UPDATE telegram_inbox SET state='running',started=? WHERE seq=(
    SELECT seq FROM telegram_inbox WHERE state='queued' ORDER BY seq LIMIT 1) RETURNING *`).get(Date.now()) as InboxRow | undefined;
}
export const finishUpdate = db.transaction((seq: number, state: "completed" | "failed" | "uncertain") => {
  db.prepare(`UPDATE telegram_inbox SET state=CASE WHEN failed=1 AND @state='completed' THEN 'failed' ELSE @state END,
    response=CASE WHEN @state='completed' AND failed=0 THEN response END,
    delivery=CASE WHEN (@state!='completed' OR failed=1) AND delivery='queued' THEN 'failed' ELSE delivery END,
    payload=NULL WHERE seq=@seq AND state='running'`).run({ state, seq });
  db.prepare(`UPDATE chat_turns SET outcome='failed',ended_at=CURRENT_TIMESTAMP
    WHERE outcome='running' AND id=(SELECT turn_id FROM telegram_inbox WHERE seq=? AND state IN ('failed','uncertain'))`).run(seq);
});
export function attachInboxTurn(turnId: number): void {
  const seq = active.getStore();
  if (seq !== undefined) db.prepare("UPDATE telegram_inbox SET turn_id=? WHERE seq=?").run(turnId, seq);
}
export function noteTurnFailure(): void {
  const seq = active.getStore();
  if (seq !== undefined) db.prepare("UPDATE telegram_inbox SET failed=1 WHERE seq=? AND state='running'").run(seq);
}
export function markDelivery(status: "sending" | "delivered" | "failed" | "uncertain"): void {
  const seq = active.getStore();
  if (seq !== undefined) db.prepare("UPDATE telegram_inbox SET delivery=? WHERE seq=? AND delivery NOT IN ('queued','uncertain')").run(status, seq);
}
export function queueReply(chatId: number, text: string, turnId: number, started: number, presentation?: Presentation): boolean {
  const seq = active.getStore();
  if (seq === undefined) return false;
  checkExecution();
  // The row this update stored the reply as (the drain runs one update at a time).
  const messageId = replyRowFor(text, rowsAfter.getStore() ?? latestMessageId()) ?? null;
  // Saved with the reply so a restart delivers the same receipts; only for this exact text.
  const format: QueuedFormat | undefined = presentation && presentation.text === text && presentation.entities.length > 0
    ? { v: 1, length: text.length, entities: presentation.entities, receipts: presentation.receipts, origin: currentCorrelation() ?? null }
    : undefined;
  const saved = db.prepare(`UPDATE telegram_inbox SET response=?, chat_id=?,turn_id=?,started=?,generated=?,delivery='queued',message_id=?,response_format=?
    WHERE seq=? AND state='running' AND response IS NULL AND delivery NOT IN ('uncertain','sending')`).run(text, chatId, turnId, started, Date.now(), messageId, format ? JSON.stringify(format) : null, seq);
  if (!saved.changes) throw new Error("Reply ownership lost");
  trace("response.queued");
  return true;
}
/** The stored receipt formatting of a queued reply, when it still matches the reply. */
export function queuedFormat(row: InboxRow): QueuedFormat | undefined {
  if (!row.response_format) return undefined;
  try {
    const format = JSON.parse(row.response_format) as QueuedFormat;
    return format?.v === 1 && format.length === row.response.length && Array.isArray(format.entities) ? format : undefined;
  } catch {
    return undefined;
  }
}

export function takeReply(): InboxRow | undefined {
  return db.prepare(`UPDATE telegram_inbox SET delivery='sending' WHERE seq=(
    SELECT seq FROM telegram_inbox WHERE state IN ('completed','failed','uncertain') AND delivery='queued' ORDER BY seq LIMIT 1) RETURNING *`).get() as InboxRow | undefined;
}
export const finishReply = db.transaction((row: InboxRow, status: "delivered" | "failed" | "uncertain" | "expired") => {
  db.prepare("UPDATE telegram_inbox SET delivery=?,response=NULL,response_format=NULL WHERE seq=?").run(status, row.seq);
  // The conversation keeps the reply, marked as one he has not (or may not have) seen:
  // exactly the row it was stored as. With none bound, no other turn's row is guessed at.
  if (status !== "delivered" && row.message_id) markReplyRowUndelivered(row.message_id, status === "uncertain" ? "uncertain" : "failed");
  if (row.turn_id) db.prepare("UPDATE chat_turns SET ended_at=CURRENT_TIMESTAMP,duration_ms=?,outcome=? WHERE id=? AND outcome='running'")
    .run(Date.now()-row.started, status === "delivered" ? "ok" : "failed", row.turn_id);
});
export const recoverInbox = db.transaction(() => {
  db.prepare("UPDATE telegram_inbox SET delivery='uncertain',response=NULL,response_format=NULL WHERE delivery='sending' OR (delivery='queued' AND state='running')").run();
  db.prepare("UPDATE telegram_inbox SET state='uncertain',payload=NULL WHERE state='running'").run();
  db.prepare("UPDATE chat_turns SET outcome='failed',ended_at=CURRENT_TIMESTAMP WHERE outcome='running' AND id IN (SELECT turn_id FROM telegram_inbox WHERE state='uncertain' OR delivery='uncertain')").run();
});
/** The turn ran out of time part-way, so part of it may have gone through: said plainly, in
 *  the same words as formatTurnFailure (turns.ts imports this module, so it is not shared). */
const TIMEOUT_NOTICE =
  "Sorry, that took too long and I couldn't finish it. Part of it may already have gone through, so please check before trying again.";
export function queueTimeoutNotice(row: InboxRow): void {
  db.prepare(`UPDATE telegram_inbox SET delivery='queued',response=?,response_format=NULL,chat_id=?,generated=?
    WHERE seq=? AND response IS NULL AND delivery='none'`)
    .run(TIMEOUT_NOTICE, row.chat_id, Date.now(), row.seq);
}
export function pruneInbox(): void {
  db.prepare("DELETE FROM telegram_inbox WHERE received < ? AND payload IS NULL AND response IS NULL").run(Date.now()-48*3600_000);
}
