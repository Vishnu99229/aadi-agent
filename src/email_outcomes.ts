import { AsyncLocalStorage } from "node:async_hooks";
import { parseAddressList } from "./address_list.js";
import {
  formatRecoveryNotice, toolFromOperationKey,
  type EmailRecovery, type EmailRecoveryUpdate,
} from "./email_recovery.js";

export interface EmailOutcome {
  id: string;
  line: string;
  recordedAt: number;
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

export function recordEmailOutcome(id: string, line: string): void {
  const outcome = { id, line, recordedAt: Date.now() };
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
export function emailCardAcknowledgement(key: string, line: string): (messageId: number) => void {
  const journal = currentEmailTurn();
  const observation = operations.getStore();
  return (messageId) => {
    const outcome = { id: `card:${messageId}:${key}`, line, recordedAt: Date.now() };
    observation?.writes.push(outcome);
    if (journal) withEmailTurn(journal, () => addEmailOutcomes([outcome]));
  };
}

/** Code-written lines for this turn: deliveries, cards, notices and recoveries. */
export function hasEmailOutcomeLines(journal: EmailTurnOutcomes): boolean {
  return journal.writes.size > 0 || journal.notices.size > 0 || journal.recoveries.size > 0;
}

/** Something this turn may have changed: a recorded write, a write tool that went through, or one still in doubt. */
export function turnMayHaveChanged(journal: EmailTurnOutcomes): boolean {
  return journal.writes.size > 0 || journal.changed.size > 0 || journal.uncertain || journal.inFlight > 0;
}

/** Put recorded outcomes and notices before the reply, leaving its prose intact. */
export function renderEmailOutcomes(journal: EmailTurnOutcomes, reply: string): string {
  const lines: string[] = [];
  const seenWrites = new Set<string>();
  for (const outcome of journal.writes.values()) {
    if (seenWrites.has(outcome.line)) continue;
    seenWrites.add(outcome.line);
    lines.push(outcome.line);
  }
  const seenNotices = new Set<string>();
  for (const notice of journal.notices) {
    if (seenNotices.has(notice)) continue;
    seenNotices.add(notice);
    lines.push(notice);
  }
  // Each unresolved operation failure is emitted once, even when messages match.
  for (const [operation, recovery] of journal.recoveries) {
    const tool =
      typeof recovery.state.tool === "string"
        ? recovery.state.tool
        : toolFromOperationKey(operation);
    lines.push(formatRecoveryNotice(recovery, tool, operation));
  }
  if (lines.length === 0) return reply;
  const report = lines.join("\n");
  return reply === "" ? report : `${report}\n\n${reply}`;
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
  | "write_unconfirmed" | "draft_closed" | "draft_missing" | "message_missing" | "card_not_shown";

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
