import {
  db, getClosedEmailContext, getCommandChoice, getSalesSequence, getSalesSequenceByThread, getScheduledSend,
  latestDraftAction, pendingActionForCommandKey, recordedClosedEmail,
  unconfirmedDraftDelivery, type GoogleAccountId,
} from "./db.js";
import { decodedAccounts } from "./accounts.js";
import { parseAddressList } from "./address_list.js";
import { formatMailboxList, splitDraftRecipients } from "./draft_recipients.js";
import { repliedDraftForTurn } from "./email_references.js";
import { isSelfEmail } from "./mom_logic.js";
import {
  emailOutcomeTime, EmailOperationError,
  type EmailExecutionTarget, type EmailFailureReason, type EmailTurnOutcomes,
} from "./email_outcomes.js";
import type { ToolTurn } from "./tools/index.js";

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

function sortedEmails(header: string): string[] {
  return parseAddressList(header)
    .map((item) => item.email)
    .filter(Boolean)
    .sort();
}

function dropSelfHeader(header: string): string {
  return formatMailboxList(parseAddressList(header).filter((item) => !isSelfEmail(item.email)));
}

function stringList(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

/** Effective mailbox: same default the write tools use (personal only when explicit). */
export function resolveExecutionAccount(input: unknown): "work" | "personal" {
  return textField(input, "account") === "personal" ? "personal" : "work";
}

/**
 * Build the structured execution target for an email write from tool input,
 * applying the same To/Cc and account resolution the handlers use. Identity
 * only — not provider evidence and not presentation text.
 */
export function executionTargetFromInput(tool: string, input: unknown): EmailExecutionTarget {
  const account = resolveExecutionAccount(input);
  const draftId = textField(input, "draft_id");
  const emailId = textField(input, "email_id");
  const threadId = textField(input, "thread_id");
  const subject = textField(input, "subject");
  const { to, cc } = normalizeExecutionRecipients(tool, input, subject);
  return {
    tool,
    account,
    to,
    cc,
    ...(draftId ? { draft_id: draftId } : {}),
    ...(emailId ? { email_id: emailId } : {}),
    ...(threadId ? { thread_id: threadId } : {}),
    ...(subject ? { subject } : {}),
  };
}

function normalizeExecutionRecipients(
  tool: string,
  input: unknown,
  subject: string | undefined,
): { to: string[]; cc: string[] } {
  if (tool === "start_sequence") {
    const prospect = textField(input, "prospect");
    const emails = prospect ? sortedEmails(prospect) : [];
    if (emails.length > 0) return { to: emails, cc: [] };
    return { to: prospect ? [prospect.trim().toLowerCase()] : [], cc: [] };
  }

  if (tool === "send_email") {
    const toRaw = stringList((input as { to?: unknown } | null)?.to).join(", ");
    const ccRaw = stringList((input as { cc?: unknown } | null)?.cc).join(", ");
    return { to: sortedEmails(dropSelfHeader(toRaw)), cc: sortedEmails(dropSelfHeader(ccRaw)) };
  }

  if (tool === "draft_new_email") {
    const selectedTo = textField(input, "to") ?? "";
    let toHeader = dropSelfHeader(selectedTo);
    let ccHeader = "";
    const ccValue = (input as { cc?: unknown } | null)?.cc;
    const photo = textField(input, "photo_address");
    if (ccValue !== undefined) {
      ccHeader = dropSelfHeader(stringList(ccValue).join(", "));
    } else if (!photo) {
      const split = splitDraftRecipients(
        parseAddressList(toHeader),
        `${subject ?? ""}\n${textField(input, "body") ?? ""}`,
        decodedAccounts(),
      );
      toHeader = formatMailboxList(split.to);
      ccHeader = formatMailboxList(split.cc);
    }
    return { to: sortedEmails(toHeader), cc: sortedEmails(ccHeader) };
  }

  if (tool === "draft_reply" || tool === "update_draft") {
    const toValue = (input as { to?: unknown } | null)?.to;
    const ccValue = (input as { cc?: unknown } | null)?.cc;
    const toHeader = toValue !== undefined ? dropSelfHeader(stringList(toValue).join(", ")) : "";
    const ccHeader = ccValue !== undefined ? dropSelfHeader(stringList(ccValue).join(", ")) : "";
    return { to: sortedEmails(toHeader), cc: sortedEmails(ccHeader) };
  }

  // confirm_send_pending_draft: recipients come from the draft, not tool args.
  return { to: [], cc: [] };
}

export function rememberEmailExecution(
  journal: EmailTurnOutcomes,
  operationId: string,
  record: EmailExecutionTarget,
): void {
  journal.executions.set(operationId, record);
}

/** Provider ids and other required identity strings: both absent, or exact match. */
function exactIdentityField(
  left: string | undefined,
  right: string | undefined,
): boolean {
  if (left === undefined && right === undefined) return true;
  if (left === undefined || right === undefined) return false;
  return left === right;
}

function sameEmailList(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((email, index) => email === right[index]);
}

/**
 * Compare two structured execution targets. Never mixes presentation or
 * provider-evidence fields. Unreliable/missing identity → not equal.
 */
export function executionTargetsEqual(
  left: EmailExecutionTarget,
  right: EmailExecutionTarget,
): boolean {
  if (left.tool !== right.tool) return false;
  if (left.account !== right.account) return false;
  if (!exactIdentityField(left.draft_id, right.draft_id)) return false;
  if (!exactIdentityField(left.email_id, right.email_id)) return false;
  if (!exactIdentityField(left.thread_id, right.thread_id)) return false;
  if (!exactIdentityField(left.subject, right.subject)) return false;
  if (!sameEmailList(left.to, right.to)) return false;
  if (!sameEmailList(left.cc, right.cc)) return false;
  return true;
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
 * Clear one prior recoverable failure when resolveRetryOf accepted it.
 * Never clears read_only / uncertain recoveries.
 */
export function clearLinkedRecoverableFailure(
  journal: EmailTurnOutcomes,
  operationId: string,
  options?: { tool?: string; input?: unknown },
): void {
  if (!options?.tool) return;
  const current = executionTargetFromInput(options.tool, options.input);
  const resolved = resolveRetryOf(journal, operationId, current);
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
