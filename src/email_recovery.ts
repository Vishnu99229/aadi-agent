import {
  db, getClosedEmailContext, getCommandChoice, getSalesSequence, getSalesSequenceByThread, getScheduledSend,
  latestDraftAction, pendingActionForCommandKey, recordedClosedEmail,
  unconfirmedDraftDelivery, type GoogleAccountId,
} from "./db.js";
import { parseAddressList } from "./address_list.js";
import { repliedDraftForTurn } from "./email_references.js";
import {
  emailOutcomeTime, EmailOperationError,
  type EmailExecutionRecord, type EmailFailureReason, type EmailTurnOutcomes,
} from "./email_outcomes.js";
import type { ToolTurn } from "./tools/index.js";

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
export function allocateEmailExecutionId(journal: EmailTurnOutcomes): string {
  journal.executionSeq += 1;
  return `exec:${journal.startedAt.toString(36)}:${journal.executionSeq}`;
}

/** @deprecated Prefer allocateEmailExecutionId. */
export function emailRecoveryOperationId(callId: string): string {
  return callId;
}

export function executionTargetFromInput(tool: string, input: unknown): EmailExecutionRecord {
  const draftId = textField(input, "draft_id");
  const emailId = textField(input, "email_id");
  const subject = textField(input, "subject");
  const recipient = recipientField(input);
  const threadId = textField(input, "thread_id");
  return {
    tool,
    ...(draftId ? { draft_id: draftId } : {}),
    ...(emailId ? { email_id: emailId } : {}),
    ...(recipient ? { recipient } : {}),
    ...(subject ? { subject } : {}),
    ...(threadId ? { thread_id: threadId } : {}),
  };
}

export function rememberEmailExecution(
  journal: EmailTurnOutcomes,
  operationId: string,
  record: EmailExecutionRecord,
): void {
  journal.executions.set(operationId, record);
}

function fieldMatches(
  prior: string | number | null | undefined,
  current: string | undefined,
): boolean {
  if (prior == null || current == undefined) return true;
  return String(prior).trim().toLowerCase() === current.trim().toLowerCase();
}

function targetsCompatible(
  prior: EmailRecovery["state"] | EmailExecutionRecord,
  current: EmailExecutionRecord,
): boolean {
  if ("tool" in prior && prior.tool != null && prior.tool !== current.tool) return false;
  if (!fieldMatches(prior.draft_id, current.draft_id)) return false;
  if (!fieldMatches(prior.email_id, current.email_id)) return false;
  if (!fieldMatches(prior.subject, current.subject)) return false;
  if (!fieldMatches(prior.thread_id, current.thread_id)) return false;
  if (!fieldMatches(prior.recipient, current.recipient)) return false;
  if (prior.email_id != null && current.tool === "draft_reply" && !current.email_id) return false;
  if (prior.draft_id != null &&
    (current.tool === "update_draft" || current.tool === "confirm_send_pending_draft") &&
    !current.draft_id) {
    return false;
  }
  return true;
}

/**
 * Validate retry_of against the current turn: known execution, same tool,
 * compatible target, and not an uncertain/read_only recovery. Returns the
 * operation to clear, or undefined when the reference is not a genuine retry.
 * Never grants authorization or bypasses dedupe — callers still run those checks.
 */
export function resolveRetryOf(
  journal: EmailTurnOutcomes,
  retryOf: string,
  current: EmailExecutionRecord,
): string | undefined {
  if (journal.uncertain) return undefined;
  const recorded = journal.executions.get(retryOf);
  if (!recorded || recorded.tool !== current.tool) return undefined;
  if (!targetsCompatible(recorded, current)) return undefined;
  const prior = journal.recoveries.get(retryOf);
  if (!prior || prior.read_only) return undefined;
  if (!targetsCompatible(prior.state, current)) return undefined;
  return retryOf;
}

/**
 * Clear one prior recoverable failure when resolveRetryOf accepted it.
 * Never clears read_only / uncertain recoveries.
 */
export function clearLinkedRecoverableFailure(
  journal: EmailTurnOutcomes,
  operationId: string,
  options?: { tool?: string; input?: unknown },
): void {
  const current = options?.tool
    ? executionTargetFromInput(options.tool, options.input)
    : undefined;
  const resolved = current
    ? resolveRetryOf(journal, operationId, current)
    : (() => {
        const prior = journal.recoveries.get(operationId);
        if (!prior || prior.read_only) return undefined;
        if (options?.tool && prior.state.tool != null && prior.state.tool !== options.tool) return undefined;
        return operationId;
      })();
  if (!resolved) return;
  journal.recoveries.delete(resolved);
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

/** Existing plain replies are still consumed by pre-routing and the receipt check. */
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

export function emailRecoveryFor(tool: string, input: unknown, turn: ToolTurn, content: string, failure?: EmailOperationError, isError?: boolean): EmailRecovery | undefined {
  if (!hasEmailRecovery(tool)) return undefined;
  const reason = failure?.reason ?? (isError && !content.trim() ? "input_needed" : legacyFailure(content));
  if (!reason) return undefined;
  const userMessage = failure?.message ?? content;
  // A refused grant must not disclose records for identifiers guessed by a caller.
  if (reason === "not_authorized") return {
    reason, state: { status: "not_authorized", tool }, terminal: true, read_only: false,
    next: { owner_input: "A fresh instruction in Vishnu's own chat is required." }, userMessage,
  };

  const evidence = failure?.evidence;
  const accountArg = evidence?.account ?? textField(input, "account");
  const mailbox = accountArg === "personal" ? "personal" : "work";
  const command = tool === "send_email" ? commandRecord(mailbox, turn) : undefined;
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
  const threadId = closed?.threadId ?? draft?.thread_id ?? command?.thread_id ?? evidence?.threadId ?? textField(input, "thread_id");
  const sentId = closed?.sentMessageId ?? draft?.sent_message_id ?? command?.sent_message_id;
  const sentAt = closed?.sentAt ?? draft?.sent_at ?? command?.sent_at;
  const seq = tool === "start_sequence"
    ? evidence?.sequenceId ? getSalesSequence(evidence.sequenceId) : threadId ? getSalesSequenceByThread(threadId) : undefined
    : undefined;
  const choice = evidence?.choiceId ? getCommandChoice(evidence.choiceId) : undefined;
  const status = closed?.status ?? (uncertainty ? "unconfirmed" : undefined) ?? draft?.status ?? boundSchedule?.status ?? seq?.status ?? choice?.status ?? command?.status ?? "no_matching_record";
  // Keep the original subject for retry identity; sanitize only for search/presentation.
  const subject = textField(input, "subject") ?? draft?.subject ?? undefined;
  const sourceMessageId = evidence?.messageId ?? textField(input, "email_id");
  const state: EmailRecovery["state"] = {
    status, account: closed?.account ?? account,
    tool,
    ...(draftId ? { draft_id: draftId } : {}),
    ...(sourceMessageId ? { email_id: sourceMessageId } : {}),
    ...(recipient ? { recipient } : {}),
    ...(threadId ? { thread_id: threadId } : {}),
    ...(subject ? { subject } : {}),
    ...(sentId ? { sent_message_id: sentId } : {}),
    ...(sentAt ? { sent_at: sentAt, sent_at_ist: emailOutcomeTime(sentAt) ?? null } : {}),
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
  const readOnly = reason === "write_unconfirmed" || (status !== "sent" && command?.status === "unconfirmed") || Boolean(uncertainty);
  if (status === "sent") {
    state.reply_context = threadId ? "Use this mailbox, thread and recipient for a fresh reply. Read the latest inbound message before drafting."
      : "The historical row has no thread ID. Read the sent message to recover it before drafting a reply.";
    return { reason: "draft_closed", state, next: readSent, read_only: readOnly, terminal: true, userMessage };
  }
  let next: NextAction;
  if (readOnly) next = draftId && tool === "update_draft" && !uncertainty ? readDraft : search;
  else if (reason === "approval_required") next = { owner_input: tool === "start_sequence" ? "Wait for Vishnu to tap Start." : "Wait for Vishnu to tap Send or Confirm on the shown card." };
  else if (reason === "choice_required" && choice) next = { owner_input: "Wait for Vishnu to choose the intended address on the posted card." };
  else if (reason === "choice_required" || reason === "input_needed") next = { owner_input: userMessage.replace(/\bTry again\./gi, "").trim() };
  else if (reason === "card_not_shown" && draftId) next = draft?.telegram_message_id
    ? { tool: "resend_draft_card", arguments: { draft_id: draftId } }
    : readDraft;
  else if (reason === "provider_read_failed" && (tool === "draft_reply" || tool === "start_sequence") && sourceMessageId) next = { tool: "read_email", arguments: { id: sourceMessageId, account } };
  else if ((reason === "provider_read_failed" || reason === "provider_rejected") && draftId && status !== "superseded" && status !== "discarded") next = readDraft;
  else if (reason === "refused" || reason === "excluded" || reason === "already_handled") {
    next = { owner_input: reason === "excluded" ? "A different eligible thread in work Sent mail is required."
      : reason === "already_handled" ? "No further confirmation is needed for this command." : userMessage };
  } else next = search;
  return {
    reason, state, next, read_only: readOnly,
    terminal: readOnly || ["approval_required", "excluded", "refused", "choice_required", "already_handled", "draft_closed"].includes(reason),
    userMessage,
  };
}

export function emailRecoveryForModel(recovery: EmailRecovery, operation?: string): string {
  const { userMessage: _userMessage, ...modelOnly } = recovery;
  const payload = {
    ...modelOnly,
    ...(operation ? { operation } : {}),
  };
  const retryHint = operation && !recovery.read_only
    ? ` To clear this failure after a successful retry of the same tool and target, pass retry_of=${JSON.stringify(operation)} on that tool call.`
    : recovery.read_only
      ? " This outcome is unconfirmed; use read-only tools to reconcile it. retry_of cannot clear it."
      : "";
  return `\n\nEmail recovery (recorded data and next step): ${JSON.stringify(payload)}.${retryHint}`;
}

function operationFingerprint(operation: string): string {
  let hash = 0;
  for (let index = 0; index < operation.length; index += 1) {
    hash = (hash * 31 + operation.charCodeAt(index)) | 0;
  }
  return Math.abs(hash).toString(36);
}

/** Owner-facing line for one unresolved recovery, with structured identity marks. */
export function formatRecoveryNotice(
  recovery: EmailRecovery,
  tool?: string,
  operation?: string,
): string {
  const mark = (value: string | number | null | undefined): string =>
    value == null ? "" : sanitizeForSearchOrPresentation(String(value));
  const marks = [
    tool ? `tool=${tool}` : "",
    recovery.state.draft_id != null ? `draft_id=${mark(recovery.state.draft_id)}` : "",
    recovery.state.email_id != null ? `email_id=${mark(recovery.state.email_id)}` : "",
    recovery.state.thread_id != null ? `thread_id=${mark(recovery.state.thread_id)}` : "",
    recovery.state.recipient != null ? `to=${mark(recovery.state.recipient)}` : "",
    recovery.state.subject != null ? `subject=${mark(recovery.state.subject)}` : "",
    recovery.state.sequence_id != null ? `sequence_id=${mark(recovery.state.sequence_id)}` : "",
    recovery.state.schedule_id != null ? `schedule_id=${mark(recovery.state.schedule_id)}` : "",
    operation ? `op=${operationFingerprint(operation)}` : "",
  ].filter(Boolean);
  return marks.length > 0 ? `${recovery.userMessage} [${marks.join("; ")}]` : recovery.userMessage;
}

/**
 * Tool name embedded in an argument-dedupe key (`tool:{...}`). Recovery
 * identities are tool-call ids — prefer recovery.state.tool for those.
 */
export function toolFromOperationKey(operation: string): string | undefined {
  const split = operation.indexOf(":");
  return split > 0 ? operation.slice(0, split) : undefined;
}
