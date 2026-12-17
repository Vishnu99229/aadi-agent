/**
 * One mapping from a background record's row status to what it establishes (plan step 7),
 * for scheduled sends, sequence follow-ups and reminders.
 *
 * Each domain maps its row to one RowState. The state alone decides how the line is shown
 * (its span kind) and the outcome it reports; the domain supplies only the words. Built from
 * scheduleResultLine, which it now serves. Never read from the words of a notice.
 */
import type { ReminderRecord, SalesSequenceRecord, ScheduledSendRecord } from "./db.js";
import type { SpanKind } from "./provenance.js";
import type { OutcomeState } from "./receipt.js";

export type RowState =
  /** Set up and waiting for its time: scheduled, an active sequence, a pending reminder. */
  | "waiting"
  /** Waiting on his confirmation. */
  | "held"
  /** Claimed and going out now: not yet known. */
  | "in_progress"
  /** Happened, with the evidence that it did. */
  | "done"
  /** Ended without evidence that it happened, or with evidence it may have. */
  | "unverified"
  /** Stopped before it happened, as asked. */
  | "cancelled"
  /** Did not happen. */
  | "failed"
  /** No row to read. */
  | "unknown";

const KIND: Readonly<Record<RowState, SpanKind>> = {
  waiting: "receipt", held: "pending", in_progress: "uncertain", done: "receipt",
  unverified: "uncertain", cancelled: "receipt", failed: "failed", unknown: "uncertain",
};

const OUTCOME: Readonly<Record<RowState, OutcomeState>> = {
  waiting: "completed", held: "pending_approval", in_progress: "uncertain", done: "completed",
  unverified: "uncertain", cancelled: "completed", failed: "failed", unknown: "uncertain",
};

export interface RowStatus {
  state: RowState;
  kind: SpanKind;
  outcome: OutcomeState;
  line: string;
}

type RowWords = Readonly<Record<RowState, (item: string) => string>>;

function rowStatus(state: RowState, item: string, words: RowWords): RowStatus {
  return { state, kind: KIND[state], outcome: OUTCOME[state], line: words[state](item) };
}

const SCHEDULE_WORDS: RowWords = {
  waiting: (item) => `Scheduled: ${item}`,
  held: (item) => `Held for your confirmation: ${item}`,
  in_progress: (item) => `Sending is in progress. Delivery is still unconfirmed: ${item}`,
  done: (item) => `Sent: ${item}`,
  unverified: (item) => `I can't confirm whether this went out. Check Sent mail: ${item}`,
  cancelled: (item) => `Cancelled: ${item}`,
  failed: (item) => `Sending failed: ${item}`,
  unknown: () => "I couldn't confirm the current state of that email request.",
};

function scheduleState(row: ScheduledSendRecord | undefined): RowState {
  if (!row) return "unknown";
  switch (row.status) {
    case "scheduled": return "waiting";
    case "held": return "held";
    case "sending": return "in_progress";
    case "sent": return row.sent_message_id && row.sent_message_id !== "unknown" ? "done" : "unverified";
    case "cancelled": return "cancelled";
    case "failed": return row.claimed_at ? "unverified" : "failed";
  }
}

/** A scheduled email's row. */
export function scheduleRowStatus(row: ScheduledSendRecord | undefined, item: string): RowStatus {
  return rowStatus(scheduleState(row), item, SCHEDULE_WORDS);
}

const SEQUENCE_WORDS: RowWords = {
  waiting: (item) => `Follow-ups running: ${item}`,
  held: (item) => `Waiting for your Start: ${item}`,
  in_progress: (item) => `A follow-up is going out now: ${item}`,
  done: (item) => `Follow-ups finished: ${item}`,
  unverified: (item) => `A follow-up may or may not have gone out. Check Sent mail: ${item}`,
  cancelled: (item) => `Follow-ups stopped: ${item}`,
  failed: (item) => `Follow-ups not started: ${item}`,
  unknown: () => "I couldn't confirm the current state of those follow-ups.",
};

/** A follow-up sequence's row. */
export function sequenceRowStatus(row: Pick<SalesSequenceRecord, "status"> | undefined, item: string): RowStatus {
  const state: RowState = !row ? "unknown"
    : row.status === "proposed" ? "held"
      : row.status === "active" ? "waiting"
        : row.status === "completed" ? "done"
          : "cancelled";
  return rowStatus(state, item, SEQUENCE_WORDS);
}

const REMINDER_WORDS: RowWords = {
  waiting: (item) => `Reminder set: ${item}`,
  held: (item) => `Reminder waiting for you: ${item}`,
  in_progress: (item) => `Reminder going out now: ${item}`,
  done: (item) => `Already reminded: ${item}`,
  unverified: (item) => `Reminder may or may not have gone out: ${item}`,
  cancelled: (item) => `Reminder cancelled: ${item}`,
  failed: (item) => `Reminder not sent: ${item}`,
  unknown: () => "I couldn't find that reminder.",
};

/** A reminder's row. */
export function reminderRowStatus(row: Pick<ReminderRecord, "status"> | undefined, item: string): RowStatus {
  const state: RowState = !row ? "unknown" : row.status === "pending" ? "waiting" : row.status === "sent" ? "done" : "cancelled";
  return rowStatus(state, item, REMINDER_WORDS);
}
