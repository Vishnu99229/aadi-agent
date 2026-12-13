import { AsyncLocalStorage } from "node:async_hooks";
import { db, type PendingAction } from "./db.js";
import type { EmailTurnOutcomes } from "./email_outcomes.js";
import type { ToolStatus } from "./receipt.js";
import { allocateExecutionId } from "./tool_executions.js";

type Status = Extract<ToolStatus, "ok" | "refused" | "failed" | "uncertain"> | "partial";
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
