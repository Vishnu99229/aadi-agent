// The inbox owns execution and delivery independently. Payloads are only retained
// while needed. A previously started execution is never reconstructed from chat history.
import { AsyncLocalStorage } from "node:async_hooks";
import type { Update } from "grammy/types";
import { db } from "./db.js";
import { checkExecution, milliseconds } from "./execution_budget.js";
import { trace, withCorrelation } from "./execution_trace.js";

export const inboxCapacity = milliseconds("TELEGRAM_INBOX_CAPACITY", 256);
export interface InboxRow { seq: number; update_id: number; payload: string; response: string; chat_id: number; turn_id: number | null; generated: number; started: number }
const active = new AsyncLocalStorage<number>();
export function inInbox(): boolean { return active.getStore() !== undefined; }
export function inUpdate<T>(row: InboxRow, fn: () => T): T {
  return withCorrelation(`telegram:${row.update_id}`, () => active.run(row.seq, fn));
}
export function availableCapacity(): number {
  const { n } = db.prepare("SELECT count(*) n FROM telegram_inbox WHERE state IN ('queued','running') OR delivery IN ('queued','sending')").get() as { n: number };
  return Math.max(0, inboxCapacity - n);
}
export const persistUpdates = db.transaction((updates: Update[], owner: number) => {
  const insert = db.prepare("INSERT OR IGNORE INTO telegram_inbox(update_id,identity,payload,received) VALUES(?,?,?,?)");
  for (const u of updates) {
    const from = u.message?.from ?? u.callback_query?.from;
    if (from?.id !== owner) continue;
    const key = u.message ? `m:${u.message.chat.id}:${u.message.message_id}` : `c:${u.callback_query!.id}`;
    withCorrelation(`telegram:${u.update_id}`, () => {
      trace("update.received");
      if (insert.run(u.update_id, key, JSON.stringify(u), Date.now()).changes) trace("update.queued");
    });
  }
  if ((db.prepare("SELECT COUNT(*) n FROM telegram_inbox WHERE state='queued'").get() as {n:number}).n > inboxCapacity) throw new Error("Inbox full");
});

export function takeUpdate(): InboxRow | undefined {
  return db.prepare(`UPDATE telegram_inbox SET state='running',started=? WHERE seq=(
    SELECT seq FROM telegram_inbox WHERE state='queued' ORDER BY seq LIMIT 1) RETURNING *`).get(Date.now()) as InboxRow | undefined;
}
export function finishUpdate(seq: number, state: "completed" | "failed" | "uncertain"): void {
  db.prepare("UPDATE telegram_inbox SET state=CASE WHEN failed=1 AND ?='completed' THEN 'failed' ELSE ? END,payload=NULL WHERE seq=? AND state='running'").run(state, state, seq);
}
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
export function queueReply(chatId: number, text: string, turnId: number, started: number): boolean {
  const seq = active.getStore();
  if (seq === undefined) return false;
  checkExecution();
  const saved = db.prepare(`UPDATE telegram_inbox SET response=?, chat_id=?,turn_id=?,started=?,generated=?,delivery='queued'
    WHERE seq=? AND state='running' AND response IS NULL`).run(text, chatId, turnId, started, Date.now(), seq);
  if (!saved.changes) throw new Error("Reply ownership lost");
  trace("response.queued");
  return true;
}
export function takeReply(): InboxRow | undefined {
  return db.prepare(`UPDATE telegram_inbox SET delivery='sending' WHERE seq=(
    SELECT seq FROM telegram_inbox WHERE state IN ('completed','failed','uncertain') AND delivery='queued' ORDER BY seq LIMIT 1) RETURNING *`).get() as InboxRow | undefined;
}
export const finishReply = db.transaction((row: InboxRow, status: "delivered" | "failed" | "uncertain" | "expired") => {
  db.prepare("UPDATE telegram_inbox SET delivery=?,response=NULL WHERE seq=?").run(status, row.seq);
  if (row.turn_id) db.prepare("UPDATE chat_turns SET ended_at=CURRENT_TIMESTAMP,duration_ms=?,outcome=? WHERE id=? AND outcome='running'")
    .run(Date.now()-row.started, status === "delivered" ? "ok" : "failed", row.turn_id);
});
export const recoverInbox = db.transaction(() => {
  db.prepare("UPDATE telegram_inbox SET delivery='uncertain',response=NULL WHERE delivery='sending' OR (delivery='queued' AND state='running')").run();
  db.prepare("UPDATE telegram_inbox SET state='uncertain',payload=NULL WHERE state='running'").run();
  db.prepare("UPDATE chat_turns SET outcome='failed',ended_at=CURRENT_TIMESTAMP WHERE outcome='running' AND id IN (SELECT turn_id FROM telegram_inbox WHERE state='uncertain' OR delivery='uncertain')").run();
});
export function queueTimeoutNotice(row: InboxRow, chat: number): void {
  db.prepare(`UPDATE telegram_inbox SET delivery='queued',response=?,chat_id=?,generated=?
    WHERE seq=? AND response IS NULL AND delivery='none'`)
    .run("This request timed out. Check its status before trying again.", chat, Date.now(), row.seq);
}
export function pruneInbox(): void {
  db.prepare("DELETE FROM telegram_inbox WHERE received < ? AND payload IS NULL AND response IS NULL").run(Date.now()-48*3600_000);
}
