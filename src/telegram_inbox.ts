// The inbox owns execution and delivery independently. Payloads are only retained
// while needed. A previously started execution is never reconstructed from chat history.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { MessageEntity, Update } from "grammy/types";
import { db, latestMessageId, markReplyRowUndelivered, replyRowFor } from "./db.js";
import { checkExecution, milliseconds } from "./execution_budget.js";
import { currentCorrelation, trace, withCorrelation } from "./execution_trace.js";
import {
  receiptEntities, receiptsOf, restoreExecutionRef, restoreReceiptEntities, restoreSpans, sliceSpans, spansLength,
  type ExecutionRef, type ReplySpan,
} from "./provenance.js";
import type { Presentation } from "./receipt_delivery.js";

export const inboxCapacity = milliseconds("TELEGRAM_INBOX_CAPACITY", 256);
export interface InboxRow { seq: number; update_id: number; identity: string; payload: string; response: string; received?: number; chat_id: number; turn_id: number | null; generated: number; started: number; message_id?: number | null; response_format?: string | null }

/**
 * A queued reply's receipt formatting, bound to the exact response it was made for.
 * v2 keeps the reply's spans, so each Telegram part names only the executions whose
 * receipt spans fall inside it, and its entities are made again from them. v1 (written
 * before v2) kept the entities and the whole reply's receipts.
 */
type QueuedFormat =
  | { v: 2; length: number; spans: ReplySpan[]; origin: string | null }
  | { v: 1; length: number; entities: unknown[]; receipts: unknown; origin: string | null };

/** A queued reply's receipt formatting, restored for delivery. */
export interface QueuedPresentation {
  entities: MessageEntity[];
  /** The executions whose receipt spans fall inside response[start, end). */
  receiptsIn(start: number, end: number): ExecutionRef[];
  origin: string | null;
}
/** A request from one of his phone calls (voice_webhook.ts). Telegram's own update ids are positive. */
export function isVoiceRow(row: Pick<InboxRow, "update_id">): boolean {
  return row.update_id < 0;
}
/** Where a row's work and replies are traced to. A call is named by a digest of its call_uuid,
 *  which is kept whole only in the row's identity. */
export function rowCorrelation(row: Pick<InboxRow, "update_id" | "identity">): string {
  return isVoiceRow(row) ? `voice:${callRef(callOf(row.identity))}:${-row.update_id}` : `telegram:${row.update_id}`;
}
export function callRef(callUuid: string): string {
  return createHash("sha256").update(callUuid).digest("hex").slice(0, 12);
}
const callOf = (identity: string): string => identity.split("|")[1] ?? "";
const active = new AsyncLocalStorage<number>();
/** The newest conversation row when this update began: its own rows come after it. */
const rowsAfter = new AsyncLocalStorage<number>();
export function inUpdate<T>(row: InboxRow, fn: () => T): T {
  return withCorrelation(rowCorrelation(row), () => active.run(row.seq, () => rowsAfter.run(latestMessageId(), fn)));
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

export type VoiceRowState =
  | { kind: "accepted"; updateId: number; received: number }
  /** The same request came before: where it got to, with the answer he was given on the call. */
  | { kind: "seen"; state: string; delivery: string; answer: string | null }
  | { kind: "full" };
/** The identity of one spoken request, the same for every delivery of it. */
export function voiceIdentity(callUuid: string, request: string): string {
  return `voice|${callUuid}|${request}`;
}
const SPOKEN = "l:";
/**
 * The identity of one thing he said on a live call: all he has said on it so far, a digest for
 * each time he spoke. Aadi's own replies are no part of it, since BotCompose adds or moves those
 * later. It only ever adds to what he said, so this also tells which of two requests is older.
 */
export function spokenIdentity(callUuid: string, said: readonly string[]): string {
  return voiceIdentity(callUuid, SPOKEN + said.map((text) => createHash("sha256").update(text).digest("hex").slice(0, 12)).join("."));
}
/** Every request taken in on that live call, in the order they came. An older one never joins them late. */
function spokenOn(callUuid: string): string[] {
  const start = voiceIdentity(callUuid, SPOKEN);
  return (db.prepare("SELECT identity FROM telegram_inbox WHERE substr(identity, 1, ?) = ? ORDER BY seq").all(start.length, start) as Array<{ identity: string }>)
    .map((row) => row.identity);
}
/** Whether a request taken in on a live call has been followed by a newer one, before a restart too. */
export function spokenAgainSince(identity: string): boolean {
  const taken = spokenOn(callOf(identity));
  return taken.includes(identity) && taken.at(-1) !== identity;
}
/**
 * Whether a request arriving now is older than one already taken in: a repeat of an earlier one,
 * or one held up on its way, whose call had not got as far. Judged by what he had said, not by
 * when it arrived. The last thing said may read differently there; anything before it may not, so
 * that a history BotCompose has shortened isn't taken for an old one.
 */
export function olderThanTaken(identity: string): boolean {
  if (spokenAgainSince(identity)) return true;
  const saidIn = (id: string): string[] => id.slice(id.lastIndexOf(SPOKEN) + SPOKEN.length).split(".");
  const said = saidIn(identity);
  return spokenOn(callOf(identity)).some((other) => {
    const later = saidIn(other);
    return said.length < later.length && said.every((digest, index) => digest === later[index] || (index > 0 && index === said.length - 1));
  });
}
/** Queues a request from a call beside his Telegram messages. The unique identity is what keeps a
 *  repeated delivery from running again, after a restart too. */
export const persistVoiceRequest = db.transaction((identity: string, payload: unknown, chatId: number): VoiceRowState => {
  const seen = db.prepare("SELECT state, delivery, response FROM telegram_inbox WHERE identity=?").get(identity) as
    { state: string; delivery: string; response: string | null } | undefined;
  if (seen) return { kind: "seen", state: seen.state, delivery: seen.delivery, answer: seen.delivery === "answered" ? seen.response : null };
  if (availableCapacity() === 0) return { kind: "full" };
  const { lowest } = db.prepare("SELECT min(update_id) lowest FROM telegram_inbox").get() as { lowest: number | null };
  const received = Date.now();
  const updateId = Math.min(-received, (lowest ?? 0) - 1);
  db.prepare("INSERT INTO telegram_inbox(update_id,identity,payload,received,chat_id) VALUES(?,?,?,?,?)")
    .run(updateId, identity, JSON.stringify({ update_id: updateId, voice: payload }), received, chatId);
  return { kind: "accepted", updateId, received };
});
/** For a request known only by its words (VoiceRequest.readOnly), once it is over and he has heard
 *  back about it: the same words after that are a new request, not a repeated delivery. */
export function releaseVoiceIdentity(identity: string): void {
  db.prepare("UPDATE telegram_inbox SET identity = identity || '|' || seq WHERE identity = ?").run(identity);
}
/**
 * The turn at work on a live call takes in what he said next, so it isn't run again as a request of
 * its own. It carries no turn id: after a restart only the turn's own row says that it was cut off.
 * False when it isn't queued any more.
 */
export function takeIntoTurn(identity: string): boolean {
  return db.prepare("UPDATE telegram_inbox SET state='running',started=? WHERE identity=? AND state='queued'").run(Date.now(), identity).changes === 1;
}
/** Closes what a turn took in, with the answer he was given on the call to all of it, if it was. */
export const finishTaken = db.transaction((identities: readonly string[], state: "completed" | "failed", answer?: string) => {
  const close = db.prepare(`UPDATE telegram_inbox SET state=@state, payload=NULL, response=@answer,
    delivery=CASE WHEN @answer IS NULL THEN delivery ELSE 'answered' END WHERE identity=@identity AND state='running'`);
  for (const identity of identities) close.run({ identity, state, answer: state === "completed" ? answer ?? null : null });
});
/** The answer he was given on the call, kept so that a repeated delivery gets the same one. */
export function recordPhoneAnswer(text: string): void {
  const seq = active.getStore();
  if (seq !== undefined) db.prepare("UPDATE telegram_inbox SET response=?,delivery='answered' WHERE seq=? AND state='running'").run(text, seq);
}

export function takeUpdate(): InboxRow | undefined {
  return db.prepare(`UPDATE telegram_inbox SET state='running',started=? WHERE seq=(
    SELECT seq FROM telegram_inbox WHERE state='queued' ORDER BY seq LIMIT 1) RETURNING *`).get(Date.now()) as InboxRow | undefined;
}
export const finishUpdate = db.transaction((seq: number, state: "completed" | "failed") => {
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
  const format: QueuedFormat | undefined = presentation && presentation.text === text && presentation.entities.length > 0 &&
    spansLength(presentation.spans) === text.length
    ? { v: 2, length: text.length, spans: presentation.spans, origin: currentCorrelation() ?? null }
    : undefined;
  const saved = db.prepare(`UPDATE telegram_inbox SET response=?, chat_id=?,turn_id=?,started=?,generated=?,delivery='queued',message_id=?,response_format=?
    WHERE seq=? AND state='running' AND response IS NULL AND delivery NOT IN ('uncertain','sending')`).run(text, chatId, turnId, started, Date.now(), messageId, format ? JSON.stringify(format) : null, seq);
  if (!saved.changes) throw new Error("Reply ownership lost");
  trace("response.queued");
  return true;
}
/**
 * The stored receipt formatting of a queued reply, when it still matches the reply.
 * Anything malformed is dropped whole, and the reply goes plain with no executions named.
 */
export function queuedFormat(row: InboxRow): QueuedPresentation | undefined {
  if (!row.response_format) return undefined;
  let format: QueuedFormat;
  try {
    format = JSON.parse(row.response_format) as QueuedFormat;
  } catch {
    return undefined;
  }
  const text = row.response;
  if (typeof format !== "object" || format === null || format.length !== text.length) return undefined;
  const origin = typeof format.origin === "string" ? format.origin : null;
  if (format.v === 2) {
    const spans = restoreSpans(format.spans, text);
    if (!spans) return undefined;
    // The same entities and per-part receipts sendPresented makes from these spans.
    return {
      entities: receiptEntities({ text, spans }), origin,
      receiptsIn: (start, end) => receiptsOf({ text: text.slice(start, end), spans: sliceSpans(spans, start, end) }),
    };
  }
  if (format.v === 1 && Array.isArray(format.entities)) {
    // Which part holds which receipt was not kept: the whole reply's executions are named
    // only for a part that is the whole reply, and no part names any otherwise.
    const receipts = Array.isArray(format.receipts) ? format.receipts.map(restoreExecutionRef) : [];
    const whole = receipts.every((ref): ref is ExecutionRef => ref !== undefined) ? receipts : [];
    return {
      entities: restoreReceiptEntities(format.entities, text), origin,
      receiptsIn: (start, end) => (start === 0 && end === text.length ? whole : []),
    };
  }
  return undefined;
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
/** A chat turn the restart cut off: said once, in the words of formatTurnFailure (turns.ts
 *  imports this module, so it is not shared). Nothing of the turn goes on by itself. */
const RESTART_NOTICE =
  "Sorry, I restarted while I was working on your last message, so I didn't finish it. Part of it may already have gone through, so please check before trying again.";
export const recoverInbox = db.transaction(() => {
  const cutOff = db.prepare(
    "SELECT seq FROM telegram_inbox WHERE state='running' AND turn_id IS NOT NULL AND response IS NULL AND delivery NOT IN ('queued','sending','uncertain')",
  ).all() as Array<{ seq: number }>;
  db.prepare("UPDATE telegram_inbox SET delivery='uncertain',response=NULL,response_format=NULL WHERE delivery='sending' OR (delivery='queued' AND state='running')").run();
  db.prepare("UPDATE telegram_inbox SET state='uncertain',payload=NULL WHERE state='running'").run();
  db.prepare("UPDATE chat_turns SET outcome='failed',ended_at=CURRENT_TIMESTAMP WHERE outcome='running' AND id IN (SELECT turn_id FROM telegram_inbox WHERE state='uncertain' OR delivery='uncertain')").run();
  const notice = db.prepare("UPDATE telegram_inbox SET delivery='queued',response=?,response_format=NULL,generated=? WHERE seq=?");
  for (const { seq } of cutOff) notice.run(RESTART_NOTICE, Date.now(), seq);
});
export function pruneInbox(): void {
  db.prepare("DELETE FROM telegram_inbox WHERE received < ? AND payload IS NULL AND (response IS NULL OR delivery='answered')").run(Date.now()-48*3600_000);
}
