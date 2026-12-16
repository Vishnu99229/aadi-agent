import { AsyncLocalStorage } from "node:async_hooks";
import { db, type DiscardReplyPart, type PendingAction, type StoredMessage } from "./db.js";
import type { EmailTurnOutcomes } from "./email_outcomes.js";
import { allocateExecutionId } from "./tool_executions.js";

/** The draft_discard_evidence.status column (its CHECK constraint): the stored evidence's own words. */
type Status = "ok" | "refused" | "failed" | "uncertain" | "partial";
interface Attempt {
  id: string;
  source: "tool" | "callback";
  origin: string;
  approval: number | null;
  account: string | null;
  draft: string | null;
  status: Status;
  gmail: "unattempted" | "uncertain" | "rejected" | "confirmed";
  cancelled: number;
  discarded: number;
  markedSent: number;
  cardMessage: number | null;
}

const active = new AsyncLocalStorage<Attempt>();
const origins = new WeakMap<EmailTurnOutcomes, string>();
const executions = new WeakMap<EmailTurnOutcomes, Set<string>>();

/** The discard attempt running now (its Phase 1 execution id), for receipt provenance. */
export function currentDiscardExecution(): string | undefined {
  return active.getStore()?.id;
}

export function discardExecutionIds(journal?: EmailTurnOutcomes): string[] {
  return journal ? [...(executions.get(journal) ?? [])] : [];
}

export function discardTurnOrigin(journal: EmailTurnOutcomes, message?: { chatId: number; messageId: number }, correlationId?: string): string {
  if (message) return `telegram:${message.chatId}:${message.messageId}`;
  if (correlationId) return correlationId;
  const origin = origins.get(journal) ?? allocateExecutionId();
  origins.set(journal, origin);
  return origin;
}

// Each checkpoint is a full snapshot. A later checkpoint can recover from an
// earlier audit-write failure without running any part of the operation again.
export function checkpointDiscard(fields: Partial<Pick<Attempt, "status" | "gmail" | "cancelled" | "discarded" | "markedSent" | "cardMessage">>): void {
  const attempt = active.getStore();
  if (!attempt) return;
  Object.assign(attempt, fields);
  try {
    db.prepare(`INSERT INTO draft_discard_evidence
      (execution_id, source, origin_id, approval_id, account, draft_id, status, gmail_delete,
       schedules_cancelled, approval_discarded, approval_marked_sent, updated_card_message_id)
      VALUES (@id,@source,@origin,@approval,@account,@draft,@status,@gmail,@cancelled,@discarded,@markedSent,@cardMessage)
      ON CONFLICT(execution_id) DO UPDATE SET approval_id=excluded.approval_id,
        account=excluded.account, draft_id=excluded.draft_id, status=excluded.status,
        gmail_delete=excluded.gmail_delete, schedules_cancelled=excluded.schedules_cancelled,
        approval_discarded=excluded.approval_discarded, approval_marked_sent=excluded.approval_marked_sent,
        updated_card_message_id=excluded.updated_card_message_id
      ON CONFLICT DO NOTHING`).run(attempt);
  } catch {
    console.error("Discard evidence checkpoint could not be saved.");
  }
}

/** A failed audit write cannot allow an untracked delete. Verify the
 * checkpoint before crossing the provider boundary, including after restart. */
export function discardCheckpointSaved(state: Attempt["gmail"]): boolean {
  const attempt = active.getStore();
  if (!attempt?.draft || !attempt.account) return false;
  return !!db.prepare(`SELECT 1 FROM draft_discard_evidence
    WHERE execution_id=? AND draft_id=? AND account=? AND gmail_delete=?`)
    .get(attempt.id, attempt.draft, attempt.account, state);
}

export function earlierDiscardUnsettled(draft: string, account: string): boolean {
  return !!db.prepare(`SELECT 1 FROM draft_discard_evidence WHERE draft_id=? AND account=?
    AND gmail_delete IN ('uncertain','confirmed') LIMIT 1`).get(draft, account);
}

/** An exception before a Gmail request is a known failure. After the request,
 * keep the last provider checkpoint even if card presentation or cleanup threw. */
export function noteDiscardException(): void {
  const attempt = active.getStore();
  if (attempt?.gmail === "unattempted" && attempt.status === "uncertain") {
    checkpointDiscard({ status: attempt.cancelled ? "partial" : "failed" });
  }
}

export function identifyDiscard(action: PendingAction): void {
  const attempt = active.getStore();
  if (!attempt || action.type !== "send_draft") return;
  attempt.approval = action.id;
  attempt.account = action.google_account;
  attempt.draft = action.draft_id ?? null;
  checkpointDiscard({});
}

export function beginDiscard<T>(source: Attempt["source"], id: string, origin: string,
  run: () => T, journal?: EmailTurnOutcomes, approval: number | null = null): T {
  if (journal) {
    const ids = executions.get(journal) ?? new Set<string>();
    ids.add(id);
    executions.set(journal, ids);
  }
  return active.run({ id, source, origin, approval, account: null, draft: null, status: "uncertain",
    gmail: "unattempted", cancelled: 0, discarded: 0, markedSent: 0, cardMessage: null }, () => {
    checkpointDiscard({});
    return run();
  });
}

// Delivery of one logical reply can involve several Telegram messages. Scope
// the outbound-history exemption to delivery of the exact already-stored reply.
const transcripts = new WeakMap<EmailTurnOutcomes, string>();
const recordedDelivery = new AsyncLocalStorage<boolean>();

export function rememberDiscardTranscript(journal: EmailTurnOutcomes, text: string): void {
  transcripts.set(journal, text);
}

export function deliverDiscardTranscript<T>(journal: EmailTurnOutcomes | undefined, text: string, deliver: () => T): T {
  return journal && transcripts.get(journal) === text ? recordedDelivery.run(true, deliver) : deliver();
}

export function deliveringRecordedDiscard(): boolean {
  return recordedDelivery.getStore() === true;
}

interface DiscardRecord {
  account: string;
  draft_id: string;
  approval_id: number;
  source: Attempt["source"];
  status: Status;
  gmail_delete: Attempt["gmail"];
  approval_discarded: number;
  schedules_cancelled: number;
}

/** This describes an attempt at the time. The current approval and any
 * newer Gmail observation are independent of this historical effect. */
function discardFact(row: DiscardRecord): string {
  const effects: string[] = [];
  if (row.schedules_cancelled) effects.push(`${row.schedules_cancelled} schedule(s) cancelled`);
  if (row.gmail_delete === "confirmed") {
    effects.push("Gmail deletion confirmed");
    if (!row.approval_discarded) effects.push("approval update unconfirmed");
  } else if (row.gmail_delete === "uncertain") {
    effects.push("Gmail deletion uncertain");
  } else if (row.gmail_delete === "rejected") {
    effects.push("Gmail rejected deletion");
  }
  return [`${row.source} discard attempt: ${row.status}`, ...effects].join(", ");
}

/** Only the cards already selected for the current context. A more recent
 * refusal cannot erase an earlier confirmed provider effect. */
export function discardFactsForCards(cards: readonly PendingAction[]): Map<number, string> {
  const drafts = cards.filter(card => card.type === "send_draft" && card.draft_id);
  const facts = new Map<number, string>();
  if (!drafts.length) return facts;
  const rows = db.prepare(`SELECT account, draft_id, approval_id, source, status,
      gmail_delete, approval_discarded, schedules_cancelled
    FROM draft_discard_evidence WHERE operation = 'discard_pending_draft' ORDER BY rowid DESC LIMIT 32`).all() as DiscardRecord[];
  for (const row of rows) {
    if (!drafts.some(card => card.id === row.approval_id && card.google_account === row.account && card.draft_id === row.draft_id)) continue;
    if (facts.has(row.approval_id) && row.gmail_delete !== "confirmed") continue;
    facts.set(row.approval_id, discardFact(row));
  }
  return facts;
}

/** Recover an older turn's receipts through its original message ID, even
 * after it has folded out of conversation. Never match by snippet or name. */
export function discardFactsForReplies(ids: readonly number[]): string[] {
  if (!ids.length) return [];
  const rows = db.prepare(`SELECT DISTINCT e.execution_id, e.account, e.draft_id, e.approval_id,
      e.source, e.status, e.gmail_delete, e.approval_discarded, e.schedules_cancelled
    FROM discard_reply_provenance p
    CROSS JOIN json_each(CASE WHEN json_valid(p.execution_ids_json) THEN p.execution_ids_json ELSE '[]' END) link
    CROSS JOIN draft_discard_evidence e ON e.execution_id = link.value
    WHERE p.message_id IN (SELECT value FROM json_each(?))
      AND e.operation = 'discard_pending_draft' AND e.account IS NOT NULL AND e.draft_id IS NOT NULL
    ORDER BY e.rowid DESC LIMIT 3`).all(JSON.stringify(ids)) as DiscardRecord[];
  return rows.map(row => `${row.account} draft:${row.draft_id} — ${discardFact(row)}`);
}

/** A fold gets the exact speaker boundaries captured by the composer. Keep
 * the original assistant turn if a delivery prefix or later edit changed it. */
export function attributeDiscardReplies(rows: StoredMessage[]): StoredMessage[] {
  const ids = rows.filter(row => row.role === "assistant").map(row => row.id);
  if (!ids.length) return rows;
  const stored = db.prepare(`SELECT message_id, parts_json FROM discard_reply_provenance
    WHERE message_id IN (SELECT value FROM json_each(?)) AND json_valid(parts_json)`)
    .all(JSON.stringify(ids)) as Array<{ message_id: number; parts_json: string }>;
  if (!stored.length) return rows;
  const sources = new Map(stored.map(row => [row.message_id, JSON.parse(row.parts_json)]));
  return rows.map(row => {
    const parts: DiscardReplyPart[] | undefined = sources.get(row.id);
    if (!Array.isArray(parts) || !parts.every(part => part && Number.isSafeInteger(part.length) && part.length > 0)) return row;
    let offset = 0;
    const lines = parts.map(part => {
      const text = row.content.slice(offset, offset + part.length);
      offset += part.length;
      return (part.origin === "code" ? "[presentation] " : part.origin === "model" ? "[assistant speech] " : "[unattributed] ") + text;
    });
    return offset === row.content.length ? { ...row, content: lines.join("") } : row;
  });
}
