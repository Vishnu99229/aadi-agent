import { AsyncLocalStorage } from "node:async_hooks";
import { getScheduledSend, type ScheduledSendRecord } from "./db.js";
import { parseAddressList } from "./address_list.js";
import { DRAFT_CARD_ONLY } from "./draft_confirm.js";
import {
  recoveryNoticesForOwner,
  type EmailRecovery, type EmailRecoveryUpdate,
} from "./email_recovery.js";

/**
 * Which Gmail draft one outcome line is about, and what happened to it. Presentation
 * reads this, never the line's words, to give each draft one announcement.
 */
export interface DraftOutcomeRef {
  draftId: string;
  account?: "work" | "personal";
  /** created / updated: the Gmail write. card_posted / card_updated: Telegram confirmed its approval card. */
  event: "created" | "updated" | "card_posted" | "card_updated";
}

export interface EmailOutcome {
  id: string;
  line: string;
  recordedAt: number;
  /** Set when the line is about one Gmail draft. */
  draft?: DraftOutcomeRef;
  /** A schedule's effect and its Telegram acknowledgement share this row. */
  scheduleId?: number;
  scheduleCard?: "held" | "scheduled";
}

/**
 * Structured execution identity for email writes. Shared by dispatch recording
 * and retry_of validation. Not presentation text and not provider evidence.
 */
export interface EmailExecutionTarget {
  tool: string;
  /** Original selectors, including names that the tool could not resolve. */
  requestedTo?: string[];
  requestedCc?: string[];
  resolved?: Omit<EmailExecutionFacts, "to" | "cc" | "bcc"> & {
    to: string[];
    cc: string[];
    bcc?: string[];
  };
}

/** Taken from the write tool after its normal recipient and mailbox resolution. */
export interface EmailExecutionFacts {
  account: "work" | "personal";
  /** Live address headers or addresses already resolved by the handler. */
  to: string | readonly string[];
  cc: string | readonly string[];
  bcc?: string;
  draft_id?: string;
  email_id?: string;
  /** Null means the write explicitly starts a new conversation. */
  thread_id?: string | null;
  subject?: string;
  intent?: string;
  send_at?: string;
}

/** @deprecated Alias of EmailExecutionTarget. */
export type EmailExecutionRecord = EmailExecutionTarget;

export interface EmailTurnOutcomes {
  startedAt: number;
  writes: Map<string, EmailOutcome>;
  notices: Set<string>;
  recoveries: Map<EmailRecoveryUpdate["operation"], EmailRecovery>;
  recoveryUpdates: WeakSet<EmailRecoveryUpdate>;
  /** Turn-wide execution identities allocated by dispatch (not provider call ids). */
  executions: Map<string, EmailExecutionTarget>;
  uncertain: boolean;
  inFlight: number;
  /** Tools that changed something this turn (any write that went through). */
  changed: Set<string>;
  /** Plain-word confirmations of changes this turn's tools completed, from their own
   *  records (confirmAction). Rendered once above the reply, like the email lines. */
  confirmations: Set<string>;
  onLateOutcome?: (outcome: EmailOutcome) => void;
}

export interface EmailToolObservation {
  writes: EmailOutcome[];
  failure?: EmailOperationError;
  recoveryTool?: string;
  target?: EmailExecutionFacts;
}

const turns = new AsyncLocalStorage<EmailTurnOutcomes>();
const operations = new AsyncLocalStorage<EmailToolObservation>();
const providerWrites = new AsyncLocalStorage<boolean>();

export function currentEmailTurn(): EmailTurnOutcomes | undefined {
  return turns.getStore();
}

export function newEmailTurn(): EmailTurnOutcomes {
  return {
    startedAt: Date.now(),
    writes: new Map(),
    notices: new Set(),
    recoveries: new Map(),
    recoveryUpdates: new WeakSet(),
    executions: new Map(),
    uncertain: false,
    inFlight: 0,
    changed: new Set(),
    confirmations: new Set(),
  };
}

export function withEmailTurn<T>(journal: EmailTurnOutcomes, work: () => T): T {
  return turns.run(journal, work);
}

export function observeEmailTool<T>(observation: EmailToolObservation, work: () => T): T {
  return operations.run(observation, work);
}

export function addEmailOutcomes(outcomes: readonly EmailOutcome[]): void {
  const journal = currentEmailTurn();
  if (!journal) return;
  for (const outcome of outcomes) {
    if (journal.writes.has(outcome.id)) continue;
    journal.writes.set(outcome.id, outcome);
    journal.onLateOutcome?.(outcome);
  }
}

export function recordEmailOutcome(id: string, line: string, draft?: DraftOutcomeRef, scheduleId?: number): void {
  const outcome: EmailOutcome = { id, line, recordedAt: Date.now(), ...(scheduleId !== undefined ? { scheduleId } : {}), ...(draft ? { draft } : {}) };
  operations.getStore()?.writes.push(outcome);
  addEmailOutcomes([outcome]);
}

export function noteEmailNotice(message: string): void {
  if (message.trim()) currentEmailTurn()?.notices.add(message);
}

export function noteEmailTarget(tool: string, target: EmailExecutionFacts): void {
  const observation = operations.getStore();
  if (observation?.recoveryTool === tool) observation.target = target;
}

/** Voice cards are acknowledged after the model has finished its turn. */
export function emailCardAcknowledgement(
  key: string,
  line: string,
  draft?: DraftOutcomeRef,
  schedule?: { id: number; status: "held" | "scheduled" },
): (messageId: number) => void {
  const journal = currentEmailTurn();
  const observation = operations.getStore();
  return (messageId) => {
    const outcome: EmailOutcome = {
      id: `card:${messageId}:${key}`, line, recordedAt: Date.now(),
      ...(draft ? { draft } : {}),
      ...(schedule ? { scheduleId: schedule.id, scheduleCard: schedule.status } : {}),
    };
    observation?.writes.push(outcome);
    if (journal) withEmailTurn(journal, () => addEmailOutcomes([outcome]));
  };
}

/** Code-written lines for this turn: deliveries, cards, notices and recoveries. */
export function hasEmailOutcomeLines(journal: EmailTurnOutcomes): boolean {
  return journal.writes.size > 0 || journal.confirmations.size > 0 || journal.notices.size > 0 || journal.recoveries.size > 0;
}

/** Something this turn may have changed: a recorded write, a write tool that went through, or one still in doubt. */
export function turnMayHaveChanged(journal: EmailTurnOutcomes): boolean {
  return journal.writes.size > 0 || journal.changed.size > 0 || journal.uncertain || journal.inFlight > 0;
}

function sameDraft(left: DraftOutcomeRef, right: DraftOutcomeRef): boolean {
  return left.draftId === right.draftId &&
    (left.account === undefined || right.account === undefined || left.account === right.account);
}

/**
 * A confirmed approval card shows the whole draft, so it is the draft's announcement:
 * no line repeats it. Read from the outcome's own record, never from its words.
 */
export function outcomeShownByCard(outcome: EmailOutcome): boolean {
  return outcome.draft?.event === "card_posted" || outcome.scheduleCard !== undefined;
}

/**
 * The outcome lines Vishnu reads: one announcement per operation.
 * - A draft whose approval card Telegram confirmed this turn is announced by that card,
 *   so its "created" line and the card line are left out.
 * - A revision keeps its one "updated" line (the edited card may be far above); the card
 *   line for it is left out.
 * - A draft with no confirmed card keeps its "created" line, so a failed card never hides
 *   that the draft exists. Deliveries, schedules and anything without a draft record are
 *   shown as recorded. The journal itself keeps every outcome.
 */
export function presentedOutcomeLines(outcomes: Iterable<EmailOutcome>): string[] {
  const all = [...outcomes];
  const refs = all.flatMap((outcome) => (outcome.draft ? [outcome.draft] : []));
  const has = (draft: DraftOutcomeRef, events: readonly DraftOutcomeRef["event"][]): boolean =>
    refs.some((other) => events.includes(other.event) && sameDraft(draft, other));
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const outcome of all) {
    const draft = outcome.draft;
    if (outcomeShownByCard(outcome)) continue;
    if (draft) {
      if (draft.event === "created" && has(draft, ["card_posted"])) continue;
      if (draft.event === "card_updated" && has(draft, ["created", "updated"])) continue;
    }
    if (seen.has(outcome.line)) continue;
    seen.add(outcome.line);
    lines.push(outcome.line);
  }
  return lines;
}

/**
 * What Vishnu already sees for these outcomes, said for the model: a confirmed card as
 * the card, anything else as its line. Successful outcomes only; failures stay the
 * model's to explain.
 */
export function ownerVisibleOutcomes(outcomes: readonly EmailOutcome[]): string[] {
  const cards = outcomes.flatMap((outcome) => outcomeShownByCard(outcome) && outcome.draft
    ? [`the approval card for draft_id=${outcome.draft.draftId} (it shows the To, Cc, subject and body, and waits for his Send tap)`]
    : []);
  const scheduleCards = outcomes.filter(outcome => outcome.scheduleCard).map(outcome => outcome.line);
  return [...new Set([...cards, ...scheduleCards, ...presentedOutcomeLines(outcomes)])];
}

/** A schedule can change while a reply is being composed. A held or
 * claimed row never establishes delivery, even after a Confirm tap. */
export function scheduleResultLine(row: ScheduledSendRecord | undefined): string {
  if (!row) return "I couldn't confirm the current state of that email request.";
  const item = oneLine(row.item_text);
  switch (row.status) {
    case "scheduled": return `Scheduled: ${item}`;
    case "held": return `Held for your confirmation: ${item}`;
    case "sending": return `Sending is in progress. Delivery is still unconfirmed: ${item}`;
    case "sent": return `Sent: ${item}`;
    case "cancelled": return `Cancelled: ${item}`;
    case "failed": return row.claimed_at
      ? `I can't confirm whether this went out. Check Sent mail: ${item}`
      : `Sending failed: ${item}`;
  }
}

/**
 * Put recorded outcomes, notices and unresolved failures before the reply, leaving its
 * prose intact. Owner-facing text only: execution ids and identity marks stay in the
 * journal, the model's recovery payload and the diagnostic log.
 */
export function renderEmailOutcomes(journal: EmailTurnOutcomes, reply: string): string {
  if (!hasEmailOutcomeLines(journal)) return reply;
  const writes = [...journal.writes.values()];
  const lines = presentedOutcomeLines(writes.filter(write => write.scheduleId === undefined));
  const schedules = new Set<number>();
  const cards = new Map(writes.flatMap(write =>
    write.scheduleId !== undefined && write.scheduleCard ? [[write.scheduleId, write.scheduleCard] as const] : []));
  const recoveries: EmailRecovery[] = [];
  // A request can be confirmed or cancelled during composition. Read the
  // exact row once per rendering. An acknowledged card displaying that
  // state is already the confirmation. A queued voice card is not.
  function presentSchedule(id: number): void {
    if (schedules.has(id)) return;
    schedules.add(id);
    // A successful cancellation is terminal and already attested by the
    // conditional update. No lookup per row when cancelling a batch.
    const cancellation = journal.writes.get(`cancel_schedule:${id}`);
    if (cancellation) {
      lines.push(cancellation.line);
      return;
    }
    let row: ScheduledSendRecord | undefined;
    try {
      row = getScheduledSend(id);
    } catch {
      console.error("Unable to read the schedule for an email reply.");
    }
    if (row && cards.get(id) === row.status) return;
    lines.push(scheduleResultLine(row));
  }
  for (const write of writes) {
    if (write.scheduleId !== undefined) presentSchedule(write.scheduleId);
  }
  for (const recovery of journal.recoveries.values()) {
    if (recovery.scheduleId !== undefined) {
      presentSchedule(recovery.scheduleId);
      // The current row replaces the earlier request to tap Confirm.
      // An independent failure posting the card must still be shown.
      if (recovery.reason === "approval_required" || recovery.reason === "already_handled") continue;
    }
    recoveries.push(recovery);
  }
  lines.push(...journal.confirmations);
  // A draft approval can also be reported by its owner-facing recovery.
  // Preserve separate recoveries, even when two attempts have identical text.
  const seenNotices = new Set(recoveries
    .filter(recovery => recovery.state.tool === "confirm_send_pending_draft")
    .map(recovery => recovery.userMessage));
  for (const notice of journal.notices) {
    if (seenNotices.has(notice)) continue;
    seenNotices.add(notice);
    lines.push(notice);
  }
  // Each unresolved operation failure is emitted once, even when messages match.
  lines.push(...recoveryNoticesForOwner(recoveries));
  if (lines.length === 0) return reply;
  const report = lines.join("\n");
  // The card-only marker means the model had nothing to add: the report is the reply.
  return reply === "" || reply === DRAFT_CARD_ONLY ? report : `${report}\n\n${reply}`;
}

export function emailOutcomeTime(timestamp?: string | null): string | undefined {
  if (!timestamp) return undefined;
  const parsed = new Date(timestamp.includes("T") ? timestamp : `${timestamp.replace(" ", "T")}Z`);
  if (!Number.isFinite(parsed.getTime())) return undefined;
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(parsed);
}

export function outcomeRecipient(header: string): string {
  return parseAddressList(header).map(({ name, email }) => name ? `${oneLine(name)} <${email}>` : email).join(", ") || "the recipient";
}

export function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

export function sentOutcomeLine(to: string, sentAt?: string | null, subject?: string | null): string {
  const time = emailOutcomeTime(sentAt);
  return `Sent to ${outcomeRecipient(to)}${time ? ` at ${time} IST` : ""}${subject ? ` on '${oneLine(subject)}'` : ""}.`;
}

export type EmailFailureReason =
  | "input_needed" | "choice_required" | "not_authorized" | "refused" | "excluded"
  | "approval_required" | "already_handled" | "provider_read_failed" | "provider_rejected"
  | "write_unconfirmed" | "draft_closed" | "draft_missing" | "message_missing" | "card_not_shown"
  /** A draft body was to be replaced before its whole current body had been read. Nothing was written. */
  | "body_not_read";

export class EmailOperationError extends Error {
  constructor(
    message: string,
    readonly reason: EmailFailureReason,
    readonly evidence: {
      account?: "work" | "personal";
      draftId?: string;
      threadId?: string;
      recipient?: string;
      messageId?: string;
      sequenceId?: number;
      scheduleId?: number;
      choiceId?: number;
      lookup?: "sent" | "drafts";
    } = {},
    /** What Vishnu reads when `message` is written for the model; the tool result keeps
     *  `message`. Unset: he reads `message` as written. */
    readonly ownerText?: string,
  ) {
    super(message);
    this.name = "EmailOperationError";
  }
}

export function noteEmailFailure(failure: EmailOperationError): string {
  const observation = operations.getStore();
  if (observation?.failure?.reason === "write_unconfirmed") return failure.message;
  if (observation) observation.failure = failure;
  const journal = currentEmailTurn();
  if (journal && failure.reason === "write_unconfirmed") {
    journal.uncertain = true;
    if (!observation?.recoveryTool) journal.notices.add(failure.message);
  }
  return failure.message;
}

export function definitelyRejectedWrite(error: unknown): boolean {
  const response = error as { error_code?: unknown; code?: unknown; status?: unknown; response?: { status?: unknown } } | null;
  const status = Number(response?.response?.status ?? response?.error_code ?? response?.status ?? response?.code);
  return status >= 400 && status < 500 && status !== 408 && status !== 409;
}

export function emailProviderWriteInProgress(): boolean {
  return providerWrites.getStore() === true;
}

export function requireWritableEmailTurn(): void {
  if (currentEmailTurn()?.uncertain) {
    throw new EmailOperationError("An email write is unconfirmed. Use read-only tools to check its status.", "write_unconfirmed");
  }
}

export async function emailProviderRead<T>(
  operation: () => Promise<T>, message: string, evidence: EmailOperationError["evidence"] = {},
): Promise<T> {
  try {
    return await operation();
  } catch (cause) {
    if (cause instanceof EmailOperationError) throw cause;
    throw new EmailOperationError(message, "provider_read_failed", evidence);
  }
}

/** Wrap only the provider write, after local validation and provider reads. */
export async function trackEmailProviderWrite<T>(operation: () => Promise<T>): Promise<T> {
  requireWritableEmailTurn();
  const journal = currentEmailTurn();
  if (journal) journal.inFlight += 1;
  try {
    return await providerWrites.run(true, operation);
  } finally {
    if (journal) journal.inFlight -= 1;
  }
}

export async function emailProviderWrite<T>(operation: () => Promise<T>, input: {
  rejected: string;
  unconfirmed: string;
  evidence?: EmailOperationError["evidence"];
  reportRejection?: boolean;
}): Promise<T> {
  try {
    return await trackEmailProviderWrite(operation);
  } catch (cause) {
    if (cause instanceof EmailOperationError) throw cause;
    const rejected = definitelyRejectedWrite(cause);
    const error = new EmailOperationError(
      rejected ? input.rejected : input.unconfirmed,
      rejected ? "provider_rejected" : "write_unconfirmed",
      input.evidence,
    );
    if (!rejected || input.reportRejection !== false) noteEmailFailure(error);
    throw error;
  }
}
