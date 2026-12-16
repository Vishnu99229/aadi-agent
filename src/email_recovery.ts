import { randomUUID } from "node:crypto";
import {
  db, getClosedEmailContext, getCommandChoice, getSalesSequence, getSalesSequenceByThread, getScheduledSend,
  latestDraftAction, pendingActionForCommandKey, recordedClosedEmail,
  unconfirmedDraftDelivery, type GoogleAccountId,
} from "./db.js";
import { parseAddressList } from "./address_list.js";
import { repliedDraftForTurn } from "./email_references.js";
import {
  emailOutcomeTime, EmailOperationError,
  type EmailExecutionFacts, type EmailExecutionTarget, type EmailFailureReason, type EmailTurnOutcomes,
} from "./email_outcomes.js";
import type { ToolTurn } from "./tools/index.js";
import { failureLine } from "./turn_outcomes.js";

/** @deprecated Prefer EmailExecutionTarget. */
export type EmailExecutionRecord = EmailExecutionTarget;

const EMAIL_WRITE_TOOLS = new Set([
  "send_email", "draft_new_email", "draft_reply", "update_draft",
  "confirm_send_pending_draft", "start_sequence",
]);

export function hasEmailRecovery(tool: string): boolean {
  return EMAIL_WRITE_TOOLS.has(tool);
}

type ReadAction = { tool: "read_email" | "read_draft" | "search_emails"; arguments: Record<string, string> };
type NextAction = ReadAction | { tool: "resend_draft_card" | "draft_reply"; arguments: Record<string, string> } | { owner_input: string };

export interface EmailRecovery {
  reason: EmailFailureReason;
  state: Record<string, string | number | null>;
  next: NextAction;
  read_only: boolean;
  terminal: boolean;
  userMessage: string;
  /** Only a producer-supplied ID binds this notice to a schedule. */
  scheduleId?: number;
}

export type EmailRecoveryUpdate = { operation: string } & (
  { recovery: EmailRecovery } | { acknowledged: true }
);

export function recordEmailRecovery(journal: EmailTurnOutcomes, update: EmailRecoveryUpdate): void {
  // A delegated result may be credited back to the journal that already saw it.
  if (journal.recoveryUpdates.has(update)) return;
  journal.recoveryUpdates.add(update);
  const previous = journal.recoveries.get(update.operation);
  if ("recovery" in update) {
    // The diagnostic trace keeps the identity marks; the owner's reply never does.
    const tool = typeof update.recovery.state.tool === "string" ? update.recovery.state.tool : undefined;
    console.log(`email recovery: ${formatRecoveryDiagnostic(update.recovery, tool, update.operation)}`);
    if (update.recovery.read_only) journal.uncertain = true;
    // A blocked call cannot replace the original uncertainty with a new notice.
    if (!previous?.read_only) journal.recoveries.set(update.operation, update.recovery);
  } else {
    // Only this exact execution id is cleared here. A later success clears a
    // prior failure only via clearLinkedRecoverableFailure(retry_of).
    const current = journal.recoveries.get(update.operation);
    if (current?.read_only) return;
    journal.recoveries.delete(update.operation);
  }
}

/**
 * Argument-dedupe key used by dispatch (inflight / doneCalls / emailFailures).
 * Not the recovery identity — each dispatch allocates a turn-wide execution id.
 */
export function emailWriteDedupeKey(tool: string, input: unknown): string {
  const sort = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sort);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, child]) => [key, sort(child)]),
      );
    }
    return value;
  };
  try {
    return `${tool}:${JSON.stringify(sort(input))}`;
  } catch {
    return `${tool}:?`;
  }
}

/** @deprecated Alias of emailWriteDedupeKey for older call sites. */
export function emailWriteOperationKey(tool: string, input: unknown): string {
  return emailWriteDedupeKey(tool, input);
}

/**
 * Allocate a turn-wide execution identity. Provider tool-call ids such as
 * Gemini's `call-0` are never used as recovery keys.
 */
export function allocateEmailExecutionId(): string {
  return `exec:${randomUUID()}`;
}

/** @deprecated Prefer allocateEmailExecutionId. */
export function emailRecoveryOperationId(callId: string): string {
  return callId;
}

function normalizedRecipients(recipients: string | readonly string[]): string[] | undefined {
  const addresses = typeof recipients === "string"
    ? parseAddressList(recipients).map(({ email }) => email)
    : recipients.map(email => email.trim().toLowerCase());
  // A present header with no parseable addresses is different from a known empty header.
  if ((typeof recipients === "string" && recipients.trim() && addresses.length === 0) ||
      addresses.some(email => !email.includes("@"))) return undefined;
  return [...new Set(addresses)].sort();
}

function requestedRecipients(value: unknown): string[] | undefined {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  return undefined;
}

/** Keep the request for unresolved targets; only the handler's facts can prove a match. */
export function executionTargetFromInput(
  tool: string,
  input: unknown,
  facts?: EmailExecutionFacts,
): EmailExecutionTarget {
  const args = input as { to?: unknown; cc?: unknown; prospect?: unknown } | undefined;
  const target: EmailExecutionTarget = {
    tool,
    requestedTo: requestedRecipients(tool === "start_sequence" ? args?.prospect : args?.to),
    requestedCc: requestedRecipients(args?.cc),
  };
  if (!facts) return target;
  const { to, cc, bcc, ...identity } = facts;
  const resolvedTo = normalizedRecipients(to);
  const resolvedCc = normalizedRecipients(cc);
  const resolvedBcc = bcc === undefined ? undefined : normalizedRecipients(bcc);
  if (resolvedTo && resolvedCc && (bcc === undefined || resolvedBcc)) {
    target.resolved = { ...identity, to: resolvedTo, cc: resolvedCc, bcc: resolvedBcc };
  }
  return target;
}

export function rememberEmailExecution(
  journal: EmailTurnOutcomes,
  operationId: string,
  record: EmailExecutionTarget,
): void {
  journal.executions.set(operationId, record);
}

function sameEmailList(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((email, index) => email === right[index]);
}

type ResolvedTarget = NonNullable<EmailExecutionTarget["resolved"]>;

function hasRequiredIdentity(tool: string, target: EmailExecutionTarget["resolved"]): target is ResolvedTarget {
  if (!target?.account || !target.to?.length || !target.cc) return false;
  switch (tool) {
    case "send_email":
      if (target.thread_id === undefined) return false;
      return target.intent === "schedule"
        ? Boolean(target.send_at && target.subject !== undefined)
        : Boolean(target.subject && (target.intent === "send" || target.intent === "draft"));
    case "draft_new_email":
      return target.thread_id === null && Boolean(target.subject && target.intent);
    case "draft_reply":
      return Boolean(target.email_id && target.thread_id && target.subject && target.intent);
    case "update_draft":
      return Boolean(target.draft_id && target.thread_id !== undefined && target.bcc && target.subject !== undefined);
    case "confirm_send_pending_draft":
      return Boolean(target.draft_id && target.thread_id && target.bcc && target.subject !== undefined);
    case "start_sequence":
      return Boolean(target.email_id && target.thread_id && target.intent);
    default:
      return false;
  }
}

/** Compare execution facts only after both tools have established their targets. */
export function executionTargetsEqual(left: EmailExecutionTarget, right: EmailExecutionTarget): boolean {
  const a = left.resolved;
  const b = right.resolved;
  if (left.tool !== right.tool || !hasRequiredIdentity(left.tool, a) || !hasRequiredIdentity(right.tool, b)) {
    return false;
  }
  return a.account === b.account &&
    a.draft_id === b.draft_id &&
    a.email_id === b.email_id &&
    a.thread_id === b.thread_id &&
    a.subject === b.subject &&
    a.intent === b.intent &&
    a.send_at === b.send_at &&
    sameEmailList(a.to, b.to) &&
    sameEmailList(a.cc, b.cc) &&
    sameEmailList(a.bcc ?? [], b.bcc ?? []);
}

/**
 * Validate retry_of against the current turn's recorded execution target only.
 * Never grants authorization or bypasses dedupe — callers still run those checks.
 */
export function resolveRetryOf(
  journal: EmailTurnOutcomes,
  retryOf: string,
  current: EmailExecutionTarget,
): string | undefined {
  if (journal.uncertain) return undefined;
  const recorded = journal.executions.get(retryOf);
  if (!recorded) return undefined;
  if (!executionTargetsEqual(recorded, current)) return undefined;
  const prior = journal.recoveries.get(retryOf);
  if (!prior || prior.read_only) return undefined;
  return retryOf;
}

/**
 * Clear one prior recoverable failure when resolveRetryOf accepted it, and return its
 * execution id (undefined when the link did not hold). Never clears read_only / uncertain
 * recoveries.
 */
export function clearLinkedRecoverableFailure(
  journal: EmailTurnOutcomes,
  operationId: string,
  current: EmailExecutionTarget,
): string | undefined {
  const resolved = resolveRetryOf(journal, operationId, current);
  if (!resolved) return undefined;
  journal.recoveries.delete(resolved);
  return resolved;
}

/**
 * What an email write refused on its arguments carried, when it stopped before reaching any
 * target: the tool threw before it resolved a recipient, draft or message, wrote nothing and
 * left nothing in doubt (draft_new_email given a name instead of an address, a missing
 * subject). Only the identifiers it did carry are kept, to be checked against the call that
 * names it with retry_of: never a name, subject or other description. Nothing resolves it
 * without that explicit link, and nothing resolves it at all unless it carried a
 * target-specific identifier (a draft or message id, or a recipient address): a mailbox
 * alone, or a name, cannot show which email the later call wrote.
 */
export interface UntargetedRefusal {
  /** The agent-loop step it ran in. */
  iteration: number;
  /** The mailbox it named, when it named one. */
  account?: "work" | "personal";
  /** The draft or message id it named, when it named one. */
  recordId?: string;
  /** The recipient addresses it named (lower case, each with an @); a name carries none. */
  addresses: string[];
}

export function untargetedRefusal(input: unknown, iteration: number): UntargetedRefusal {
  const account = textField(input, "account");
  const recordId = textField(input, "draft_id") ?? textField(input, "email_id");
  const values = input as { to?: unknown; cc?: unknown } | null;
  const headers = [...(requestedRecipients(values?.to) ?? []), ...(requestedRecipients(values?.cc) ?? [])];
  const addresses = [...new Set(headers.flatMap((header) => parseAddressList(header).map(({ email }) => email.toLowerCase())))]
    .filter((email) => email.includes("@"));
  return {
    iteration,
    ...(account === "work" || account === "personal" ? { account } : {}),
    ...(recordId ? { recordId } : {}),
    addresses,
  };
}

/** Whether the refused call named something that identifies one email: a draft or message
 *  id, or a recipient address. Its mailbox alone does not. */
export function refusalIdentifiesTarget(refusal: UntargetedRefusal): boolean {
  return Boolean(refusal.recordId) || refusal.addresses.length > 0;
}

/**
 * Validation for a retry_of link from a completed write to an untargeted refusal of the same
 * tool: the refused call named a target-specific identifier (refusalIdentifiesTarget), the
 * write ran on a later step of the same agent loop (after the model read the refusal), and
 * every identifier the refused call carried agrees with the target this call wrote to: its
 * mailbox, its draft or message id, each address it named. A refusal that named none of
 * these is never linked, so its failure line stays. This only checks that the claimed link
 * is possible; the claim itself must come from retry_of.
 */
export function correctsRefusal(refusal: UntargetedRefusal, iteration: number, current: EmailExecutionTarget): boolean {
  const target = current.resolved;
  if (!target || iteration <= refusal.iteration || !refusalIdentifiesTarget(refusal)) return false;
  if (refusal.account && refusal.account !== target.account) return false;
  if (refusal.recordId && refusal.recordId !== target.draft_id && refusal.recordId !== target.email_id) return false;
  const reached = new Set([...target.to, ...target.cc, ...(target.bcc ?? [])].map((email) => email.toLowerCase()));
  return refusal.addresses.every((email) => reached.has(email));
}

/**
 * Drop the recoveries of executions the dispatcher resolved through a validated retry_of
 * link, so a journal they were credited into stops showing them. A recovery still in doubt
 * (read_only) is never dropped.
 */
export function clearResolvedRecoveries(journal: EmailTurnOutcomes, operations: readonly string[]): void {
  for (const operation of operations) {
    if (journal.recoveries.get(operation)?.read_only === false) journal.recoveries.delete(operation);
  }
}

/** Dispatch-only retry pointer: names the prior recovery operation (execution id). */
export function retryOfFromInput(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const value = (input as Record<string, unknown>).retry_of;
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

/** @deprecated Prefer allocateEmailExecutionId. */
export function emailRecoveryOperation(tool: string, input: unknown, _target?: EmailOperationError["evidence"]): string {
  return emailWriteDedupeKey(tool, input);
}

function textField(input: unknown, key: string): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function recipientField(input: unknown): string | undefined {
  const to = (input as { to?: unknown } | null)?.to;
  if (!Array.isArray(to)) return textField(input, "to") ?? textField(input, "prospect");
  return to.filter((item): item is string => typeof item === "string").join(", ") || undefined;
}

/** Quotes/newlines are stripped only for Gmail search queries and owner-facing marks. */
function sanitizeForSearchOrPresentation(value: string): string {
  return value.replace(/["\\\r\n]/g, " ");
}

function commandRecord(account: GoogleAccountId, turn: ToolTurn) {
  if (!turn.confirmation) return undefined;
  const { chatId, messageId } = turn.confirmation;
  return db.prepare(`SELECT idem_key, status, thread_id, sent_message_id, sent_at FROM command_sends
    WHERE account = ? AND idem_key GLOB ? ORDER BY id DESC LIMIT 1`)
    .get(account, `msg:${chatId}:${messageId}:*`) as {
      idem_key: string; status: string; thread_id: string | null; sent_message_id: string | null; sent_at: string | null;
    } | undefined;
}

/** Reads the fixed wording of tools that still return plain replies, never the owner's words. */
function legacyFailure(message: string): EmailFailureReason | undefined {
  if (/^(?:\{|Sent (?:to|the draft)|Draft created|Draft saved|Scheduled:|Start card sent|Started |Enrolled )/i.test(message)) return undefined;
  if (/only Vishnu|only your own|didn't come straight|forwarded|can't confirm a send|only allowed after.*approval/i.test(message)) return "not_authorized";
  if (/not confirmed|didn't confirm|already being (?:sent|processed)|may or may not|(?:still|already) going out/i.test(message)) return "write_unconfirmed";
  if (/^(?:New address:|Ready to schedule)|waiting on your Confirm|Tap Send|Tap Confirm/i.test(message)) return "approval_required";
  if (/already (?:handled|started|sent)|not (?:sent|scheduled) again/i.test(message)) return "already_handled";
  if (/draft was replaced|already went out|draft was never sent|cancelled|superseded/i.test(message)) return "draft_closed";
  if (/couldn't (?:re-read|read|check)|couldn't write the email|no email to |couldn't find/i.test(message)) return "provider_read_failed";
  if (/No draft is waiting|draft_id is not in|missing.*draft/i.test(message)) return "draft_missing";
  if (/Which |more than one|matches several/i.test(message)) return "choice_required";
  if (/^Not started for |caps follow-ups|only run from your work mailbox|more than \d+ emails/i.test(message)) return "excluded";
  if (/\b(?:pass|give me|say who|who should|what it should say|give the|ask him|must be|specify)\b/i.test(message)) return "input_needed";
  if (/nothing (?:has |is )?|no follow-ups|no card sent|one person per message|not in the pending set/i.test(message)) return "refused";
  return "refused";
}

/**
 * Failure reasons whose plain-text tool results are written for the model (an argument to
 * pass, a draft id it got wrong, another tool to use), not for him. He is shown a plain
 * line for these; the model still gets the tool's own text.
 */
const MODEL_FACING_REASONS: ReadonlySet<EmailFailureReason> = new Set(["input_needed", "draft_missing", "refused"]);

/**
 * What he is shown for a failed email write. A designed EmailOperationError: its owner text
 * when it has one (its message is then written for the model), else its message as written.
 * Otherwise the tool's own text, except when it is a crash (the dispatcher's
 * "Tool failed: <exception>") or written for the model: then a plain line for the action.
 */
function ownerMessage(tool: string, reason: EmailFailureReason, content: string, failure?: EmailOperationError, isError?: boolean): string {
  if (failure) return failure.ownerText ?? failure.message;
  const crashed = Boolean(isError) && content.startsWith("Tool failed:");
  if (!crashed && !MODEL_FACING_REASONS.has(reason) && content.trim()) return content;
  return failureLine({ name: tool, effect: "external", status: reason === "write_unconfirmed" ? "uncertain" : "declined" })
    ?? "A change I tried didn't go through.";
}

export function emailRecoveryFor(
  tool: string,
  input: unknown,
  turn: ToolTurn,
  content: string,
  failure?: EmailOperationError,
  isError?: boolean,
  resolved?: EmailExecutionTarget["resolved"],
): EmailRecovery | undefined {
  if (!hasEmailRecovery(tool)) return undefined;
  const reason = failure?.reason ?? (isError && !content.trim() ? "input_needed" : legacyFailure(content));
  if (!reason) return undefined;
  /** The tool's own words, for the model's next step. */
  const detail = failure?.message ?? content;
  /** What he is shown. */
  const userMessage = ownerMessage(tool, reason, content, failure, isError);
  const scheduleId = tool === "send_email" ? failure?.evidence.scheduleId : undefined;
  // A refused grant must not disclose records for identifiers guessed by a caller.
  if (reason === "not_authorized") return {
    reason, state: { status: "not_authorized", tool }, terminal: true, read_only: false,
    next: { owner_input: "A fresh instruction in Vishnu's own chat is required." }, userMessage,
  };

  const evidence = failure?.evidence;
  const accountArg = evidence?.account ?? resolved?.account ?? textField(input, "account");
  const mailbox = accountArg === "personal" ? "personal" : "work";
  // A schedule has its own identity. A different command from this same
  // Telegram message is not evidence about this schedule.
  const turnCommand = tool === "send_email" ? commandRecord(mailbox, turn) : undefined;
  const command = scheduleId === undefined ? turnCommand : undefined;
  const commandDraft = command ? pendingActionForCommandKey(command.idem_key) : undefined;
  const replied = tool === "confirm_send_pending_draft" && turn.confirmation
    ? repliedDraftForTurn(turn.confirmation.chatId, turn.confirmation.messageId)
    : undefined;
  const draftId = evidence?.draftId ?? replied?.draft_id ?? textField(input, "draft_id") ?? commandDraft?.draft_id ?? undefined;
  const draft = draftId ? latestDraftAction(draftId, accountArg === "personal" || accountArg === "work" ? accountArg : undefined) : undefined;
  const account = draft?.google_account ?? mailbox;
  const last = turn.confirmation ? getClosedEmailContext(turn.confirmation.chatId) : undefined;
  const closed = (draftId ? recordedClosedEmail({ account, draftId }) : undefined) ??
    (last && draftId && last.draftId === draftId && last.account === account ? last : undefined);
  const boundSchedule = evidence?.scheduleId ? getScheduledSend(evidence.scheduleId) :
    draftId ? db.prepare(`SELECT id, status, send_at FROM scheduled_sends
      WHERE json_valid(request)
        AND json_extract(request, '$.draftId') = ?
        AND json_extract(request, '$.account') = ?
      ORDER BY id DESC LIMIT 1`).get(draftId, account) as { id: number; status: string; send_at: string } | undefined
      : undefined;
  const uncertainty = draftId ? unconfirmedDraftDelivery(draftId, account) : undefined;
  const recipient = closed?.to ?? draft?.live_to_header ?? draft?.to_header ?? evidence?.recipient ?? recipientField(input);
  const threadId = closed?.threadId ?? draft?.thread_id ?? (resolved?.thread_id !== undefined
    ? resolved.thread_id
    : command?.thread_id ?? evidence?.threadId ?? textField(input, "thread_id"));
  const sentId = closed?.sentMessageId ?? draft?.sent_message_id ?? command?.sent_message_id;
  const sentAt = closed?.sentAt ?? draft?.sent_at ?? command?.sent_at;
  const seq = tool === "start_sequence"
    ? evidence?.sequenceId ? getSalesSequence(evidence.sequenceId) : threadId ? getSalesSequenceByThread(threadId) : undefined
    : undefined;
  const choice = evidence?.choiceId ? getCommandChoice(evidence.choiceId) : undefined;
  const status = scheduleId !== undefined ? boundSchedule?.status ?? "no_matching_record"
    : closed?.status ?? (uncertainty ? "unconfirmed" : undefined) ?? draft?.status ?? boundSchedule?.status ?? seq?.status ?? choice?.status ?? command?.status ?? "no_matching_record";
  const subject = resolved?.subject ?? textField(input, "subject") ?? draft?.subject ?? undefined;
  const sourceMessageId = evidence?.messageId ?? textField(input, "email_id");
  const state: EmailRecovery["state"] = {
    status, account: closed?.account ?? account,
    tool,
    ...(draftId ? { draft_id: draftId } : {}),
    ...(sourceMessageId ? { email_id: sourceMessageId } : {}),
    ...(recipient ? { recipient } : {}),
    ...(threadId ? { thread_id: threadId } : {}),
    ...(subject ? { subject } : {}),
    ...(sentId && scheduleId === undefined ? { sent_message_id: sentId } : {}),
    ...(sentAt && scheduleId === undefined ? { sent_at: sentAt, sent_at_ist: emailOutcomeTime(sentAt) ?? null } : {}),
    ...(uncertainty ? { attempted_at: uncertainty.attempted_at } : {}),
    ...(draft?.telegram_message_id ? { card_message_id: draft.telegram_message_id, card_state: "shown" } : {}),
    ...(boundSchedule ? { schedule_id: boundSchedule.id, schedule_status: boundSchedule.status, send_at: boundSchedule.send_at } : {}),
    ...(seq ? { sequence_id: seq.id, sequence_status: seq.status, recipient: seq.prospect_email, thread_id: seq.thread_id,
      ...(seq.card_message_id ? { card_message_id: seq.card_message_id, card_state: "shown" } : {}) } : {}),
    ...(choice ? { choice_id: choice.id, choice_status: choice.status } : {}),
  };
  const addresses = parseAddressList(recipient ?? "").map(item => item.email);
  const searchSubject = subject ? sanitizeForSearchOrPresentation(subject) : undefined;
  const target = addresses[0] ?? (tool === "start_sequence" && recipient
    ? sanitizeForSearchOrPresentation(recipient).trim() || undefined
    : undefined);
  const location = evidence?.lookup ?? (tool === "start_sequence" || status === "sent" || uncertainty ? "sent" : "anywhere");
  const query = [`in:${location}`,
    target ? `to:"${target}"` : "",
    searchSubject ? `subject:"${searchSubject}"` : "", "newer_than:30d"].filter(Boolean).join(" ");
  const search: ReadAction = { tool: "search_emails", arguments: { query, account: closed?.account ?? account } };
  const readDraft: ReadAction = { tool: "read_draft", arguments: draftId ? { draft_id: draftId } : {} };
  const readSent: ReadAction = sentId
    ? { tool: "read_email", arguments: { id: sentId, account: closed?.account ?? account } }
    : search;
  // The turn's uncertain-delivery guard still applies across targets.
  const readOnly = reason === "write_unconfirmed" || (status !== "sent" && turnCommand?.status === "unconfirmed") || Boolean(uncertainty);
  if (status === "sent" && scheduleId === undefined) {
    state.reply_context = threadId ? "Use this mailbox, thread and recipient for a fresh reply. Read the latest inbound message before drafting."
      : "The historical row has no thread ID. Read the sent message to recover it before drafting a reply.";
    return { reason: "draft_closed", state, next: readSent, read_only: readOnly, terminal: true, userMessage };
  }
  let next: NextAction;
  if (reason === "write_blocked") {
    // Nothing was attempted: an earlier write is the unresolved one, and only he settles it.
    next = { owner_input: "Nothing was attempted. An earlier email write is unresolved and only Vishnu can settle it. If he asks, call check_unresolved_draft_writes for a draft write, or check Gmail with read-only tools." };
  } else if (readOnly) next = draftId && tool === "update_draft" && !uncertainty ? readDraft : search;
  else if (reason === "approval_required") next = { owner_input: tool === "start_sequence" ? "Wait for Vishnu to tap Start." : "Wait for Vishnu to tap Send or Confirm on the shown card." };
  else if (reason === "choice_required" && choice) next = { owner_input: "Wait for Vishnu to choose the intended address on the posted card." };
  else if (reason === "choice_required" || reason === "input_needed") next = { owner_input: detail.replace(/\bTry again\./gi, "").trim() };
  else if (reason === "card_not_shown" && draftId) next = draft?.telegram_message_id
    ? { tool: "resend_draft_card", arguments: { draft_id: draftId } }
    : readDraft;
  else if (reason === "provider_read_failed" && (tool === "draft_reply" || tool === "start_sequence") && sourceMessageId) next = { tool: "read_email", arguments: { id: sourceMessageId, account } };
  else if ((reason === "provider_read_failed" || reason === "provider_rejected" || reason === "body_not_read") && draftId && status !== "superseded" && status !== "discarded") next = readDraft;
  else if (reason === "refused" || reason === "excluded" || reason === "already_handled") {
    next = { owner_input: reason === "excluded" ? "A different eligible thread in work Sent mail is required."
      : reason === "already_handled" ? "No further confirmation is needed for this command." : detail };
  } else next = search;
  return {
    reason, state, next, read_only: readOnly,
    terminal: readOnly || ["approval_required", "excluded", "refused", "choice_required", "already_handled", "draft_closed", "write_blocked"].includes(reason),
    userMessage, scheduleId,
  };
}

export function emailRecoveryForModel(recovery: EmailRecovery, operation: string | undefined): string {
  const { userMessage: _userMessage, scheduleId: _scheduleId, ...modelOnly } = recovery;
  const payload = {
    ...modelOnly,
    ...(operation ? { operation } : {}),
  };
  const retryHint = operation && !recovery.read_only
    ? ` If you call this tool again for this same email (corrected arguments included), pass retry_of=${JSON.stringify(operation)}. Only a verified link clears this failure: the same tool and target or, for an attempt refused before it reached any recipient, draft or message, the same tool on a later step keeping the draft id, message id or recipient addresses that attempt named (one that named none of these is never cleared, so say in your reply what happened to it). Without retry_of the failure stays.`
    : recovery.read_only
      ? " This outcome is unconfirmed; use read-only tools to reconcile it. retry_of cannot clear it."
      : "";
  const presentation = recovery.state.tool === "send_email" || recovery.state.tool === "confirm_send_pending_draft"
    ? " Code reports unresolved attempts. Add only needed clarification or commentary." : "";
  return `\n\nEmail recovery (recorded data and next step): ${JSON.stringify(payload)}.${retryHint}${presentation}`;
}

function operationFingerprint(operation: string): string {
  let hash = 0;
  for (let index = 0; index < operation.length; index += 1) {
    hash = (hash * 31 + operation.charCodeAt(index)) | 0;
  }
  return Math.abs(hash).toString(36);
}

/**
 * Diagnostic identity of one unresolved recovery: tool, records and the execution
 * fingerprint. For logs and explicitly requested diagnostics, never for an ordinary
 * reply: the owner reads recoveryNoticesForOwner.
 */
export function formatRecoveryDiagnostic(
  recovery: EmailRecovery,
  tool?: string,
  operation?: string,
): string {
  const mark = (value: string | number | null | undefined): string =>
    value == null ? "" : sanitizeForSearchOrPresentation(String(value));
  const marks = [
    tool ? `tool=${tool}` : "",
    `reason=${recovery.reason}`,
    recovery.state.draft_id != null ? `draft_id=${mark(recovery.state.draft_id)}` : "",
    recovery.state.email_id != null ? `email_id=${mark(recovery.state.email_id)}` : "",
    recovery.state.thread_id != null ? `thread_id=${mark(recovery.state.thread_id)}` : "",
    recovery.state.sequence_id != null ? `sequence_id=${mark(recovery.state.sequence_id)}` : "",
    recovery.state.schedule_id != null ? `schedule_id=${mark(recovery.state.schedule_id)}` : "",
    operation ? `op=${operationFingerprint(operation)}` : "",
  ].filter(Boolean);
  return marks.join("; ");
}

function recoveryMailbox(recovery: EmailRecovery): "work" | "personal" | undefined {
  const account = recovery.state.account;
  return account === "work" || account === "personal" ? account : undefined;
}

/** Who and what one recovery is about, in his words: the recipient, the subject and,
 *  when the colliding operations span both mailboxes, which mailbox. */
function ownerTargetLabel(recovery: EmailRecovery, withMailbox: boolean): string {
  const recipient = typeof recovery.state.recipient === "string" ? recovery.state.recipient : "";
  const people = parseAddressList(recipient)
    .map(({ name, email }) => (name ? `${sanitizeForSearchOrPresentation(name).trim()} <${email}>` : email))
    .join(", ") || sanitizeForSearchOrPresentation(recipient).trim();
  const subject = typeof recovery.state.subject === "string"
    ? sanitizeForSearchOrPresentation(recovery.state.subject).replace(/\s+/g, " ").trim()
    : "";
  const mailbox = withMailbox ? recoveryMailbox(recovery) : undefined;
  return [people ? `to ${people}` : "", subject ? `on '${subject}'` : "", mailbox ? `from the ${mailbox} mailbox` : ""]
    .filter(Boolean).join(" ");
}

/**
 * What Vishnu reads for this turn's unresolved operations: one line per operation, in
 * order, carrying only its own message. Two operations with the same message stay two
 * lines, told apart by recipient, subject and (across mailboxes) mailbox from their
 * records, and by their order when those match too. Execution ids, tool names and draft ids never reach him here;
 * they stay in the journal, the model's recovery payload and the diagnostic log.
 */
export function recoveryNoticesForOwner(recoveries: readonly EmailRecovery[]): string[] {
  const byMessage = new Map<string, number>();
  const mailboxes = new Map<string, Set<string>>();
  for (const recovery of recoveries) {
    byMessage.set(recovery.userMessage, (byMessage.get(recovery.userMessage) ?? 0) + 1);
    const seenMailboxes = mailboxes.get(recovery.userMessage) ?? new Set<string>();
    seenMailboxes.add(recoveryMailbox(recovery) ?? "");
    mailboxes.set(recovery.userMessage, seenMailboxes);
  }
  const labels = recoveries.map((recovery) =>
    (byMessage.get(recovery.userMessage) ?? 0) > 1
      ? ownerTargetLabel(recovery, (mailboxes.get(recovery.userMessage)?.size ?? 0) > 1)
      : "");
  const byLabel = new Map<string, number>();
  for (const [index, recovery] of recoveries.entries()) {
    const key = `${recovery.userMessage}\u0000${labels[index]}`;
    byLabel.set(key, (byLabel.get(key) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  return recoveries.map((recovery, index) => {
    if ((byMessage.get(recovery.userMessage) ?? 0) <= 1) return recovery.userMessage;
    const label = labels[index]!;
    const key = `${recovery.userMessage}\u0000${label}`;
    const total = byLabel.get(key) ?? 1;
    const position = (seen.get(key) ?? 0) + 1;
    seen.set(key, position);
    const detail = [label, total > 1 ? `${position} of ${total}` : ""].filter(Boolean).join(", ");
    return detail ? `${recovery.userMessage} (${detail})` : recovery.userMessage;
  });
}
