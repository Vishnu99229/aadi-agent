import { newEmailBoundary, sentEmailBoundary } from "./sent_email_reference.js";
import { deliveryApi } from "./telegram_transport.js";
import { Api, InlineKeyboard, type Context } from "grammy";
import type { gmail_v1 } from "googleapis";
import {
  isAutomatedAddress,
  nameTokens,
} from "./command_logic.js";
import {
  authorizationWords,
  clearPendingAction,
  getPendingAction,
  linkPublishedDraft,
  pendingResolvedEmails,
  rememberBookedMeeting,
  rememberScheduledSend,
  savePendingAction,
  type ResolvedAttendee,
} from "./action_context.js";
import { rememberContactChoice } from "./contacts.js";
import { photoOnlyRecipients, photoRecipientForNewEmail, repliedDraftForTurn, repliedMessageForTurn } from "./email_references.js";
import { writeCommandEmail } from "./command_writer.js";
import { knownRecipients, markRecipientsKnown } from "./known_recipients.js";
import { cardReason, decideSendAction, recentSendLine, type RecentSend, type SendVerdict } from "./security/send_decision.js";
import { choiceCardKey, postConfirmCard } from "./confirm_cards.js";
import { recordSequenceSend } from "./sequences.js";
import { mailDomainRefusal, parseRecipientNameClaims, type RecipientNameClaim } from "./email_grounding.js";
import { config } from "./config.js";
import {
  closeCommandChoice,
  createCommandChoice,
  createScheduledSend,
  getCommandChoice,
  getCommandSendByKey,
  sentMessageForDraft,
  setCommandSendTelegramMessage,
  listOpenCommandChoices,
  draftRecipientsShownBefore,
  externalAddresses,
  isRecentDeliveryIds,
  recentSendWarningsShownBefore,
  claimCommandSend,
  markCommandSendUnconfirmed,
  releaseCommandSend,
  settleCommandWithoutCard,
  pendingActionForCommandKey,
  latestDraftAction,
  scheduledSendByKey,
  cardRecipientsForMessage,
  type RecentSendAcknowledgements,
} from "./db.js";
import { formatMailbox, formatMailboxList } from "./draft_recipients.js";
import { draftRecentSendWarningKey, recentSendsFor, toAddresses } from "./recent_sends.js";
import { confirmedContacts, personMatches, personRefusal, resolvePersonFromFacts } from "./recipient_facts.js";
import { parseAddressList, type ParsedMailbox } from "./address_list.js";
import { getSentThreadMetadata, loadFollowupSelfAddresses } from "./mail_helpers.js";
import { messageHeader } from "./gmail_attachments.js";
import { getGoogleAccount, type GoogleAccountId, type LoadedGoogleAccount } from "./google/auth.js";
import {
  createNewEmailDraft,
  createThreadReplyDraft,
  gmailClient,
  messageHeader as draftHeader,
  plainTextBody,
  resolveGmailDraft,
  signatureHtmlFor,
  signaturePlainText,
  stripSignature,
} from "./google/mail.js";
import { isSelfEmail } from "./mom_logic.js";
import { bookResolvedMeeting, freeSlotsText, parseCommandTimes } from "./owner_meeting.js";
import {
  CommandSendPostponedError,
  CommandSendRefusedError,
  CommandSendRejectedError,
  CommandSendUnconfirmedError,
  evaluateCommandSendGate,
  sendCommandEmail,
} from "./security/command_send.js";
import { SendNotApprovedError } from "./security/send_approval.js";
import { installCaptionEditFallback, installOutgoingTextGuard } from "./telegram_io.js";
import { assertTestSeam } from "./test_seam.js";
import {
  awaitRecipientDelivery, DRAFT_REPLACED, DRAFT_REREAD_FAILED, otherDraftsAwaitingApproval,
  queueDraftApproval, RECIPIENT_SEND_UNCONFIRMED, repostPendingCard,
} from "./approvals.js";
import { holdForVoiceNote } from "./voice_cards.js";
import { sameConversation } from "./subject_logic.js";
import type { ToolTurn } from "./tools/index.js";
import { awaitingApproval, declined, type OutcomeState } from "./receipt.js";
import { recordTap, tapExecution } from "./outcome_records.js";
import type { EmailFailureReason } from "./email_outcomes.js";
import {
  definitelyRejectedWrite, EMAIL_FAILURE_STATE, emailCardAcknowledgement, emailProviderRead, emailProviderWrite, EmailOperationError, noteEmailFailure, refuseEmail,
  noteEmailTarget, outcomeRecipient, recordEmailOutcome, requireWritableEmailTurn, scheduleResultLine, trackEmailProviderWrite,
  askOwner, holdAddressForOwnerChoice, holdOfferedAddresses,
} from "./email_outcomes.js";

const CHOICE_TTL_MS = 6 * 60 * 60 * 1000;
const TELEGRAM_BODY_CHARS = 3400;
const MAX_BUTTONS = 8;

/** What happened, in words for Vishnu. The hint is only for the chat model. */
export interface Outcome {
  text: string;
  hint?: string;
  /** He has already seen this in Telegram. */
  shown?: boolean;
  /** postponed: Aadi began shutting down and its write gate refused the send before
   *  Gmail, so nothing went out. The command claim is already released; the caller
   *  releases its own. Never a delivery failure.
   *  rejected: Gmail answered and refused it, so nothing went out. The command claim is
   *  already released; the caller settles its own as failed. Never retried by itself.
   *  unknown: Gmail may have taken it. Every claim stays and nothing is retried. */
  result?: "sent" | "not_sent" | "unknown" | "write_failed" | "cancelled" | "recent_send" | "recipient_unconfirmed" | "postponed" | "rejected";
  messageId?: string;
  /** For recent_send: who was emailed in the window, from records, when it was held. */
  recentSends?: RecentSend[];
  repeat?: boolean;
  /** A schedule that waits for his Confirm: it is asked for, not scheduled. */
  awaitingConfirm?: boolean;
  cardActionId?: number;
  recoverable?: boolean;
  /** Why the email command stopped, when it did not state that where it stopped
   *  (noteEmailFailure): stated at the tool boundary (asToolResult). Never set on a meeting. */
  reason?: EmailFailureReason;
  /** A meeting that was not booked and is not in doubt: his request stays open for the
   *  missing piece (bookMeetingFromTool). */
  meetingOpen?: true;
  /** What it established when neither a reason nor a send result says: a schedule set, a
   *  meeting booked or in doubt. Read by a tap that ran it (tapOutcomeState). */
  state?: OutcomeState;
}

/** What a command a tap continued established, from what its code stated: a failure
 *  reason, a send result, or its own state. Stated nothing: unknown, never success. */
function tapOutcomeState(outcome: Outcome): OutcomeState {
  if (outcome.reason) return EMAIL_FAILURE_STATE[outcome.reason];
  if (outcome.awaitingConfirm) return "pending_approval";
  switch (outcome.result) {
    case "sent": return "completed";
    case "unknown": return "uncertain";
    case "rejected": case "write_failed": return "failed";
    case "not_sent": case "cancelled": case "recent_send": case "recipient_unconfirmed": case "postponed": return "declined";
    case undefined: return outcome.state ?? (outcome.meetingOpen ? "declined" : "uncertain");
  }
}

function asToolResult(outcome: Outcome): string {
  const text = outcome.hint ? `${outcome.text} ${outcome.hint}` : outcome.text;
  return outcome.reason ? refuseEmail(text, outcome.reason) : text;
}

export interface RecipientSlot {
  query: string;
  mailbox?: ParsedMailbox;
  options?: ParsedMailbox[];
  /** The addresses he chose between, so the same choice isn't asked again at fire time. */
  seen?: ParsedMailbox[];
}

export interface CommandRequest {
  to: RecipientSlot[];
  cc: RecipientSlot[];
  threadId: string | null;
  instruction: string;
  ownWords: string;
  account: GoogleAccountId;
  kind?: "email" | "meeting";
  meeting?: { title?: string; startIso: string; endIso: string };
  /** Who the greeting addresses (the model's recipient_names), checked against each
   *  address when the email is written. */
  recipientNameClaims?: RecipientNameClaim[];
  /** The opening he asked for, copied from his message. */
  requestedGreeting?: string;
  /** Present on a scheduled email. */
  sendAt?: string;
  /** Whether the schedule was ever set to go out: false while it waits for his first
   *  Confirm, true from then on. Absent on a schedule made before this was recorded. The
   *  row's status is its state; this only tells, once it has ended, if he had confirmed it. */
  everScheduled?: boolean;
  subject?: string;
  /** A scheduled email made from this Gmail draft, named explicitly and checked against
   *  its mailbox and people. The only link between a draft and a schedule. */
  draftId?: string;
  /** He changed the subject himself. A reply whose subject no longer matches its thread
   *  goes out as a new conversation, with exactly his subject. */
  subjectEdited?: boolean;
  finalSubject?: string;
  /** The thread's subject when a reply was scheduled. */
  threadSubject?: string;
  /** It came straight from his own chat turn (dispatch's mark), not a delegated goal. */
  ownTurn?: boolean;
  /** Addresses he confirmed by a tap (an offered address button, or Confirm on a held
   *  schedule), or that were known when he scheduled it. */
  confirmedRecipients?: string[];
  /** Deliveries shown on the Confirm card he tapped. */
  recentSendDeliveryIdsConfirmed?: Record<string, readonly string[]>;
  /** Legacy timestamps lacked delivery identity and cannot confirm a repeat. */
  recentSendsConfirmed?: Record<string, string>;
  /** Recipients available only from a photo linked to the turn. */
  externalRecipients?: string[];
}

let telegram: Api | undefined;

export function setCommandEmailTestHooks(hooks: { telegram?: Api }): void {
  assertTestSeam("setCommandEmailTestHooks");
  telegram = hooks.telegram;
}

export function commandApi(): Api {
  if (!telegram) {
    telegram = deliveryApi(config.telegramBotToken);
    installCaptionEditFallback(telegram);
    installOutgoingTextGuard(telegram);
  }
  return telegram;
}

const api = commandApi;

function stringList(value: unknown): string[] {
  const items = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  return items
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}

interface LiveThread {
  subject: string;
  inReplyTo: string;
  references: string;
  mailboxes: ParsedMailbox[];
}

/** Threading comes from the live thread, never from anything stored. */
export async function readThread(gmail: gmail_v1.Gmail, threadId: string): Promise<LiveThread | undefined> {
  const thread = await getSentThreadMetadata(gmail, threadId);
  const messages = (thread.messages ?? [])
    .filter((message) => !message.labelIds?.includes("DRAFT"))
    .sort((left, right) => Number(left.internalDate ?? 0) - Number(right.internalDate ?? 0));
  const latest = messages[messages.length - 1];
  if (!latest) {
    return undefined;
  }
  const mailboxes = new Map<string, ParsedMailbox>();
  for (const message of messages) {
    for (const header of ["From", "To", "Cc"]) {
      for (const mailbox of parseAddressList(messageHeader(message, header))) {
        mailboxes.set(mailbox.email, mailbox);
      }
    }
  }
  return {
    subject: messageHeader(messages[0]!, "Subject"),
    inReplyTo: messageHeader(latest, "Message-ID"),
    references: messageHeader(latest, "References"),
    mailboxes: [...mailboxes.values()],
  };
}

export function replySubject(subject: string): string {
  return /^re\s*:/i.test(subject) ? subject : `Re: ${subject}`;
}

function sendKey(base: string, to: readonly ParsedMailbox[]): string {
  return `${base}:${to.map((item) => item.email).sort().join(",")}`;
}

function shown(body: string): string {
  return body.length <= TELEGRAM_BODY_CHARS
    ? body
    : `${body.slice(0, TELEGRAM_BODY_CHARS)}…\n(cut here for Telegram; the whole email went out)`;
}

/** What he's told when handling a command threw: what the command's claim records,
 *  never a guess. A claim still 'sending' has had its call end without an answer
 *  recorded, so Gmail may or may not have it: it becomes 'unconfirmed', never retried. */
export function commandFailureText(key: string): string {
  const claim = getCommandSendByKey(key);
  if (claim?.status === "sending") markCommandSendUnconfirmed(key);
  switch (claim?.status) {
    case undefined:
      return "Something broke before anything was sent, so nothing went out. Ask me again.";
    case "sent":
      return "It went out, but something broke afterwards. Check your Sent mail before asking again.";
    case "awaiting_approval":
      return "Something broke after its Send card was made. Nothing has been sent: tap Send on the card if you still want it.";
    case "not_sent":
      return "Something broke, and nothing was sent. Ask me again.";
    default:
      return "Something broke while it was going out, so it may or may not have been sent. I won't resend it. Check your Sent mail.";
  }
}

/** Writes the email and sends it. Everything that decides who gets it is already
 *  settled, and the writer can't change it. */
/**
 * The same send command again (Telegram redelivery, or his message replayed later):
 * at most one email per command. A command that became a card is answered from that
 * card: still waiting (the same card again, never a second draft), sent, or discarded
 * (he is asked before anything new is made). Undefined: this command is new.
 */
async function repeatedCommand(key: string): Promise<Outcome | undefined> {
  const command = getCommandSendByKey(key);
  if (!command) return undefined;
  const card = pendingActionForCommandKey(key);
  if (card?.status === "sent") {
    return { text: "Not sent again: this command was already handled.", result: "not_sent", repeat: true, reason: "already_handled" };
  }
  if (command.status === "unconfirmed") {
    noteEmailFailure(new EmailOperationError("Gmail didn't confirm the earlier attempt. Check Gmail before any further action.", "write_unconfirmed"));
    return { text: "Not sent again: this command was already handled.", result: "unknown", repeat: true };
  }
  if (!card) {
    return { text: "Not sent again: this command was already handled.", result: "not_sent", repeat: true, reason: "already_handled" };
  }
  if (card.status === "superseded") return { text: DRAFT_REPLACED, result: "not_sent", repeat: true, reason: "draft_closed" };
  let status = card.status;
  if (status === "pending") {
    const reposted = await repostPendingCard(card);
    if (reposted.state === "reposted") {
      console.log(`Command send: repeat of a command waiting on card ${card.id}; same card again`);
      const fresh = reposted.newAddresses.length > 0 ? ` New address: ${reposted.newAddresses.join(", ")}.` : "";
      return {
        text: `Not sent yet: it's waiting on the card I've posted again for ${reposted.to || card.to_header || "them"}.${fresh} Tap Send to confirm.`,
        hint: "Nothing has been sent and no new draft was made. Answer in one short line.",
        shown: true,
        repeat: true,
        reason: "approval_required",
      };
    }
    if (reposted.state === "read_failed") {
      return { text: DRAFT_REREAD_FAILED, result: "not_sent", repeat: true, reason: "provider_read_failed" };
    }
    if (reposted.state === "unconfirmed") {
      // Only Telegram is unsure: the card is still pending, and so is the command.
      return { text: "Telegram didn't confirm the refreshed card. Check Telegram before using it.", result: "unknown", repeat: true, reason: "write_unconfirmed" };
    }
    if (reposted.state === "failed") {
      return {
        text: "Not sent yet: it's still waiting on its card above. Tap Send to confirm.",
        result: "not_sent", repeat: true, reason: "approval_required",
      };
    }
    status = "expired";
  }
  return {
    text: status === "expired"
      ? "Not sent: the draft from this message expired, so nothing went out. Want me to make a new one?"
      : "Not sent: you discarded the draft from this message, so nothing went out. Want me to make a new one?",
    hint: "Ask him before making a new draft; don't make one now.",
    result: "not_sent", repeat: true, reason: "draft_closed",
  };
}

/** What he's told when the content gate (or a send check) refuses: the same words
 *  whether the email would have gone out directly or as a card. */
function gateRefusal(reason: string): Outcome {
  if (reason === "refers_to_attachment") {
    return {
      text: "Not sent: the email it wrote mentions an attachment and I can't attach anything, so nothing went out.",
      hint: "Ask Vishnu how he wants to handle the file.",
      result: "not_sent",
      reason: "refused",
    };
  }
  return {
    text:
      reason === "already_handled"
        ? "Not sent again: this command was already handled."
        : `Not sent: a delivery check refused it (${reason}), so nothing went out.`,
    result: "not_sent",
    reason: reason === "already_handled" ? "already_handled" : "refused",
    ...(reason === "already_handled" ? { repeat: true } : {}),
  };
}

/** The written email as a Gmail draft on its Send card. The tap sends it. */
async function showSendCard(input: {
  /** The command's key: claimed here exactly as a direct send would claim it. */
  key: string;
  request: CommandRequest;
  account: LoadedGoogleAccount;
  confirmation: { chatId: number; messageId: number } | undefined;
  verdict: Exclude<SendVerdict, { action: "send" }>;
  toHeader: string;
  ccHeader: string;
  subject: string;
  body: string;
  reply?: { threadId: string; inReplyTo: string; references: string };
}): Promise<Outcome> {
  // One command, at most one email: the key is claimed before any draft exists, so a
  // repeat of this command finds this card instead of making another.
  // It waits on his tap, so it is 'awaiting_approval', not 'sending': the card settles it.
  if (!claimCommandSend({ key: input.key, account: input.account.id, threadId: input.request.threadId, status: "awaiting_approval" })) {
    return (await repeatedCommand(input.key)) ?? { text: "Not sent again: this command was already handled.", result: "not_sent", reason: "already_handled" };
  }
  let signatureHtml: string;
  let draftId: string;
  try {
    signatureHtml = await emailProviderRead(() => signatureHtmlFor(input.account),
      "I couldn't read the mailbox signature. No draft write was attempted.", { account: input.account.id, recipient: input.toHeader });
    noteEmailTarget("send_email", {
      account: input.account.id, to: input.toHeader, cc: input.ccHeader,
      thread_id: input.reply?.threadId ?? null, subject: input.subject, intent: "draft",
    });
    draftId = input.reply
      ? (
          await createThreadReplyDraft({
            account: input.account,
            threadId: input.reply.threadId,
            to: input.toHeader,
            cc: input.ccHeader || undefined,
            subject: input.subject,
            inReplyTo: input.reply.inReplyTo,
            references: input.reply.references,
            body: input.body,
            signatureHtml,
          })
        ).draftId
      : (
          await createNewEmailDraft({
            account: input.account,
            to: [input.toHeader],
            cc: input.ccHeader ? [input.ccHeader] : undefined,
            subject: input.subject,
            body: input.body,
            signatureHtml,
          })
        ).draftId;
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Command send: card draft failed (${errorType})`);
    const uncertain = error instanceof EmailOperationError && error.reason === "write_unconfirmed";
    if (uncertain) markCommandSendUnconfirmed(input.key);
    else releaseCommandSend(input.key);
    if (error instanceof EmailOperationError) noteEmailFailure(error);
    return {
      text: error instanceof EmailOperationError ? error.message : "I couldn't prepare the draft. Check Gmail before asking for a new one.",
      result: uncertain ? "unknown" : "not_sent", recoverable: true,
      ...(error instanceof EmailOperationError ? {} : { reason: "refused" as const }),
    };
  }
  const signature = signaturePlainText(signatureHtml);
  let actionId: number;
  try {
    actionId = await queueDraftApproval({
      draftId,
      threadId: input.reply?.threadId ?? null,
      to: input.toHeader,
      cc: input.ccHeader || undefined,
      subject: input.subject,
      body: input.body,
      googleAccount: input.account.id,
      ...(signature ? { signature } : {}),
    }, { commandKey: input.key });
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Command send: card post failed (${errorType})`);
    const saved = latestDraftAction(draftId, input.account.id);
    const uncertain = error instanceof EmailOperationError && error.reason === "write_unconfirmed";
    // A saved card carries this command and settles its claim when it closes. With no
    // card nothing can send this command's email, so the command ends 'not_sent'.
    if (!saved) settleCommandWithoutCard(input.key);
    const text = saved?.status === "superseded" ? DRAFT_REPLACED
      : uncertain ? "The draft is saved. Telegram didn't confirm its card. Check Telegram and Gmail." :
        "The draft is saved, but its card wasn't shown. Read the saved draft before requesting its card.";
    if (!uncertain && saved?.status !== "superseded") noteEmailFailure(new EmailOperationError(text, "card_not_shown",
      { draftId, account: input.account.id, recipient: input.toHeader }));
    return {
      text, result: uncertain ? "unknown" : "not_sent", recoverable: saved?.status !== "superseded",
      ...(saved?.status === "superseded" ? { reason: "draft_closed" as const } : uncertain ? { reason: "write_unconfirmed" as const } : {}),
    };
  }
  if (latestDraftAction(draftId, input.account.id)?.status === "superseded") {
    return { text: DRAFT_REPLACED, result: "not_sent", reason: "draft_closed" };
  }
  if (input.confirmation) {
    linkPublishedDraft({
      chatId: input.confirmation.chatId,
      draftId,
      to: input.toHeader,
      cc: input.ccHeader,
      subject: input.subject,
      body: input.body,
      account: input.account.id === "personal" ? "personal" : "work",
    });
  }
  console.log(`Command send: card instead of a send new=${input.verdict.action === "card" ? input.verdict.newAddresses.length : 0}`);
  const approval = cardReason(input.verdict, input.toHeader);
  // Structured recovery reports this outcome; do not also park it in notices.
  noteEmailFailure(new EmailOperationError(approval, "approval_required",
    { draftId, account: input.account.id, recipient: input.toHeader }));
  return {
    text: approval,
    hint: "Nothing has been sent. He has the card; answer in one short line.",
    cardActionId: actionId,
    shown: true,
  };
}

/** The decision for an email he asked to send now: known or confirmed people only.
 *  Sending or scheduling a draft he was shown: whoever its card showed before this
 *  message counts as confirmed. */
async function sendVerdictFor(
  request: CommandRequest,
  confirmation: { chatId: number; messageId: number } | undefined,
): Promise<SendVerdict> {
  const recipients = [...request.to, ...request.cc].flatMap((slot) => (slot.mailbox ? [slot.mailbox.email] : []));
  const confirmed = new Set((request.confirmedRecipients ?? []).map((email) => email.toLowerCase()));
  if (request.draftId && confirmation) {
    for (const email of draftRecipientsShownBefore(request.draftId, confirmation.messageId)) {
      confirmed.add(email);
    }
  }
  return decideSendAction({
    intent: "send",
    ownTurn: request.ownTurn === true,
    recipients,
    known: await knownRecipients(recipients),
    confirmed,
    recentSends: recentSendsFor(toEmailsOf(request), acknowledgedFor(request, confirmation)),
    external: externalOf(request),
  });
}

/** The recent sends a card for this draft warned him about before his message. */
function acknowledgedFor(
  request: CommandRequest,
  confirmation: { chatId: number; messageId: number } | undefined,
): RecentSendAcknowledgements {
  return request.draftId && confirmation
    ? recentSendWarningsShownBefore(draftRecentSendWarningKey(request.account, request.draftId), confirmation.messageId,
      repliedMessageForTurn(confirmation.chatId, confirmation.messageId))
    : new Map();
}

/** Addresses taken from something he pointed at (a photo's text, a quoted message):
 *  always new on the card, even when known. */
function externalOf(request: CommandRequest): Set<string> {
  return new Set((request.externalRecipients ?? []).map((email) => email.toLowerCase()));
}

/** The To addresses a request goes to (never Cc), lowercased. */
function toEmailsOf(request: CommandRequest): string[] {
  return request.to.flatMap((slot) => (slot.mailbox ? [slot.mailbox.email.toLowerCase()] : []));
}

export async function writeAndSend(
  request: CommandRequest,
  base: string,
  confirmation: { chatId: number; messageId: number } | undefined,
  now: Date,
  options: {
    /** Runs once the email is written, right before Gmail. False stops the send. */
    beforeSend?: () => boolean;
    note?: string;
    /** A finished subject and body. Skips a fresh rewrite from older instructions. */
    prepared?: { subject: string; body: string };
    /** A subject he changed himself. On a reply it wins over the thread's, and if it no
     *  longer matches the thread the email goes out as a new conversation. */
    explicitSubject?: string;
    /** decideSendAction's answer for these recipients. Anything but "send" leaves the
     *  written email as a draft with its card. */
    verdict: SendVerdict;
    /** The deliveries shown on his approval card, rechecked right before Gmail. */
    acknowledged?: RecentSendAcknowledgements;
    /** A scheduled send: a recent send returns result recent_send for the caller to hold
     *  for his Confirm, instead of making a Send card. */
    holdOnRecentSend?: boolean;
  },
): Promise<Outcome> {
  const to = request.to.map((slot) => slot.mailbox!);
  const cc = request.cc.map((slot) => slot.mailbox!);
  const domainRefusal = await mailDomainRefusal([...to, ...cc].map((item) => item.email));
  if (domainRefusal) {
    return { text: domainRefusal, result: "not_sent", reason: "refused" };
  }
  const key = sendKey(base, to);
  const repeat = await repeatedCommand(key);
  if (repeat) {
    return repeat;
  }
  const account = await emailProviderRead(() => getGoogleAccount(request.account),
    "I couldn't open the mailbox. No send was attempted.", { account: request.account, threadId: request.threadId ?? undefined });
  const gmail = gmailClient(account);
  let thread: LiveThread | undefined;
  if (request.threadId) {
    try {
      thread = await readThread(gmail, request.threadId);
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`Command send: thread read failed (${errorType})`);
    }
    if (!thread) {
      return {
        text: "Not sent: I couldn't read that thread, so nothing went out.",
        hint: "Ask Vishnu which thread he means.",
        result: "not_sent",
        recoverable: true,
        reason: "provider_read_failed",
      };
    }
    const onThread = new Set(thread.mailboxes.map((item) => item.email));
    if (!to.some((item) => onThread.has(item.email))) {
      return {
        text: `Not sent: ${formatMailboxList(to)} isn't on that thread, so nothing went out.`,
        hint: "Ask Vishnu whether this is the right thread.",
        result: "not_sent",
        reason: "refused",
      };
    }
  }

  const toHeader = formatMailboxList(to);
  const ccHeader = formatMailboxList(cc);
  let written: { subject: string; body: string };
  if (options.prepared?.body.trim()) {
    written = { subject: options.prepared.subject, body: options.prepared.body };
  } else try {
    written = await writeCommandEmail({
      gmail,
      ownWords: request.ownWords,
      instruction: request.instruction,
      recipientNames: [...request.to, ...request.cc].map((slot) => slot.mailbox!.name || slot.query),
      recipientAddresses: [...to, ...cc].map((item) => item.email),
      ...(request.recipientNameClaims ? { recipientNameClaims: request.recipientNameClaims } : {}),
      ...(request.requestedGreeting ? { requestedGreeting: request.requestedGreeting } : {}),
      threadId: request.threadId,
      now,
    });
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Command send: writer failed (${errorType})`);
    return {
      text: "Not sent: I couldn't write the email because the writer didn't answer. No email went out.",
      result: "write_failed",
      reason: "provider_read_failed",
    };
  }

  const explicit = options.explicitSubject?.trim();
  // Gmail keeps a reply in its thread only while the subject matches, so a changed subject
  // is sent as a new conversation: no thread id and no reply headers.
  const newConversation = Boolean(thread && explicit && !sameConversation(explicit, thread.subject));
  const subject = newConversation
    ? explicit!
    : thread
      ? replySubject(thread.subject)
      : explicit || options.prepared?.subject.trim() || request.subject?.trim() || written.subject;
  const reply = !newConversation && thread && request.threadId
    ? { threadId: request.threadId, inReplyTo: thread.inReplyTo, references: thread.references }
    : undefined;
  const threadId = reply?.threadId ?? null;
  const selfAddresses = await loadFollowupSelfAddresses();
  const named = new Set([...to, ...cc].map((item) => item.email));
  const leftOff = (newConversation ? [] : thread?.mailboxes ?? []).filter(
    (item) =>
      !named.has(item.email) &&
      !selfAddresses.has(item.email) &&
      !isSelfEmail(item.email) &&
      !isAutomatedAddress(item.email),
  );
  // One content gate for both routes, on the written email, before it can go out
  // directly or become a card: a refusal here makes no draft and no card.
  const gate = evaluateCommandSendGate({
    enabled: config.sendOnCommandEnabled,
    to: toHeader,
    cc: ccHeader,
    resolved: named,
    subject,
    body: written.body,
    threadId,
    inReplyTo: reply?.inReplyTo ?? "",
  });
  if (!gate.ok) {
    console.log(`Command send: content gate refused reason=${gate.reason}`);
    return gateRefusal(gate.reason);
  }
  if (options.verdict.action !== "send") {
    // Nothing goes out: the email he asked for waits as a draft on its card.
    return showSendCard({
      key,
      request,
      account,
      confirmation,
      verdict: options.verdict,
      toHeader,
      ccHeader,
      subject,
      body: written.body,
      reply,
    });
  }
  // Narrowed above; a closure below would lose the narrowing of options.verdict.
  const decision = options.verdict;
  const signatureHtml = await signatureHtmlFor(account);
  const toRecipients = toAddresses(toHeader);
  const deliveryClaim = await awaitRecipientDelivery(toRecipients);
  if (deliveryClaim === "unconfirmed") {
    noteEmailFailure(new EmailOperationError(RECIPIENT_SEND_UNCONFIRMED, "write_unconfirmed", { recipient: toHeader, lookup: "sent" }));
    return { text: RECIPIENT_SEND_UNCONFIRMED, result: "recipient_unconfirmed", recoverable: true };
  }
  if (!deliveryClaim) {
    if (getCommandSendByKey(key)) return gateRefusal("already_handled");
    return { text: "Not sent: another email to that recipient is already going out.", result: "cancelled", recoverable: true, reason: "write_blocked" };
  }
  let messageId: string;
  let unconfirmed = false;
  try {
    // Another mailbox could have delivered while this command waited.
    if (getCommandSendByKey(key)) return gateRefusal("already_handled");
    const repeats = recentSendsFor(toRecipients, options.acknowledged);
    if (repeats.length > 0) {
      console.log(`Command send: held at delivery, recipient emailed recently key=${key.slice(0, 8)}`);
      if (options.holdOnRecentSend) {
        return { text: `Not sent: ${recentSendLine(repeats)}`, result: "recent_send", recentSends: repeats };
      }
      return showSendCard({
        key,
        request,
        account,
        confirmation,
        verdict: { action: "card", newAddresses: [], notOwnTurn: false, recentSends: repeats },
        toHeader,
        ccHeader,
        subject,
        body: written.body,
        reply,
      });
    }
    if (options.beforeSend && !options.beforeSend()) {
      return { text: "Not sent: it was cancelled.", result: "cancelled", reason: "draft_closed" };
    }
    noteEmailTarget("send_email", {
      account: account.id, to: to.map(({ email }) => email), cc: cc.map(({ email }) => email),
      thread_id: threadId, subject, intent: "send", draft_id: request.draftId,
    });
    unconfirmed = true;
    ({ messageId } = await trackEmailProviderWrite(() => sendCommandEmail({
      decision,
      key,
      confirmation,
      account,
      to: toHeader,
      cc: ccHeader,
      resolved: named,
      subject,
      body: written.body,
      signatureHtml,
      threadId,
      inReplyTo: reply?.inReplyTo ?? "",
      references: reply?.references ?? "",
      sourceDraftId: request.draftId,
    })));
    unconfirmed = false;
  } catch (error) {
    if (error instanceof CommandSendRefusedError) {
      unconfirmed = false;
      return gateRefusal(error.reason);
    }
    if (error instanceof CommandSendPostponedError) {
      unconfirmed = false;
      return {
        text: "Not sent: Aadi is restarting, so nothing went out.",
        hint: "Tell Vishnu to ask again once Aadi is back.",
        result: "postponed",
        recoverable: true,
        reason: "refused",
      };
    }
    if (error instanceof CommandSendRejectedError) {
      unconfirmed = false;
      noteEmailFailure(new EmailOperationError("Gmail refused the send. Check the thread or recipient before issuing a new command.", "provider_rejected",
        { account: account.id, recipient: toHeader, threadId: threadId ?? undefined }));
      return {
        text: `Not sent: Gmail refused the email (${error.status}), so nothing went out.`,
        result: "rejected",
        recoverable: true,
      };
    }
    if (error instanceof CommandSendUnconfirmedError) {
      const text = "Not confirmed: Gmail didn't answer, so the email may or may not have gone out. I won't resend it. Check your Sent mail.";
      noteEmailFailure(new EmailOperationError(text, "write_unconfirmed", { account: account.id, recipient: toHeader, threadId: threadId ?? undefined, lookup: "sent" }));
      return {
        text,
        result: "unknown",
      };
    }
    if (error instanceof SendNotApprovedError) {
      unconfirmed = false;
      return {
        text: "Not sent: that didn't come from your own message, so nothing went out.",
        result: "not_sent",
        reason: "not_authorized",
      };
    }
    // Anything else came after the claim (Gmail may already have it): the call has ended,
    // so the command is 'unconfirmed' now rather than left 'sending'. Never retried.
    if (getCommandSendByKey(key)?.status === "sending") {
      markCommandSendUnconfirmed(key);
      noteEmailFailure(new EmailOperationError("Delivery is unconfirmed. Check Sent mail before asking again.",
        "write_unconfirmed", { account: account.id, recipient: toHeader, lookup: "sent" }));
    }
    throw error;
  } finally {
    deliveryClaim.release(unconfirmed);
  }

  markRecipientsKnown([...to, ...cc].map((item) => item.email));
  const lines = [
    `Sent to ${toHeader}.`,
    ...(ccHeader ? [`Cc: ${ccHeader}`] : []),
    `Subject: ${subject}`,
    ...(newConversation ? ["Sent as a new conversation, because the subject no longer matches the thread."] : []),
    ...(leftOff.length > 0 ? [`Left off the thread: ${formatMailboxList(leftOff)}`] : []),
    ...(options.note ? [options.note] : []),
  ];
  const summary = lines.join("\n");
  try {
    const full = `${summary}\n\n${shown(written.body)}`;
    // Which message said it went out, so a reply to it can name this email.
    const noted = (telegramMessageId: number): void => {
      try {
        setCommandSendTelegramMessage(key, telegramMessageId);
      } catch {
        console.error("Command send: sent note not recorded");
      }
    };
    if (!holdForVoiceNote({ text: full, caption: summary, onPosted: noted })) {
      const posted = await api().sendMessage(config.ownerTelegramId, full);
      noted(posted.message_id);
    }
    return {
      text: summary,
      hint: "Vishnu has already been shown the full email. Answer in one short line and don't repeat it.",
      shown: true,
      result: "sent",
      messageId,
    };
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Command send: confirmation failed (${errorType})`);
    return {
      text: `${summary}\n\n${written.body}`,
      hint: "Give him this text as it is.",
      result: "sent",
      messageId,
    };
  }
}

/**
 * A meeting booking that stopped before Google Calendar, stated where it stopped
 * (book_meeting's result contract). An email command's stops are the email journal's.
 */
function meetingStop(request: CommandRequest, status: "refused", text: string, line?: string): string {
  return request.kind === "meeting" ? declined(text, line) : text;
}

/** A stop before anything was attempted: a meeting states its own (meetingStop) and stays
 *  open; an email states its reason at the tool boundary. */
function stopFields(request: CommandRequest, reason: EmailFailureReason): Pick<Outcome, "reason" | "meetingOpen"> {
  return request.kind === "meeting" ? { meetingOpen: true } : { reason };
}

function notDone(request: CommandRequest): string {
  if (request.sendAt) {
    return "Not scheduled";
  }
  return request.kind === "meeting" ? "Not booked" : "Not sent";
}

export function scheduledWhen(iso: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  })
    .format(new Date(iso))
    .replace(/,/g, "")
    .replace(/ at /, " ");
}

/** Saved, with a visible task, once every recipient is settled. The email itself is
 *  written when it goes out, so it reflects whatever has changed by then. */
function addressSet(items: readonly { email: string }[]): string {
  return [...new Set(items.map((item) => item.email.toLowerCase()))].sort().join(",");
}

/**
 * The draft he named for this schedule, checked: it is in the mailbox the email will go
 * from, and it is addressed to exactly the people his own words resolved to. Its wording
 * as it stands now, including any edits made before scheduling, becomes the scheduled copy.
 */
async function draftForSchedule(
  request: CommandRequest,
): Promise<{ subject: string; body: string; threadId: string | null } | { stop: string; reason: EmailFailureReason }> {
  const draftId = request.draftId!;
  const refused = (stop: string) => ({ stop, reason: "refused" as const });
  if (latestDraftAction(draftId, request.account)?.status === "superseded") return { stop: DRAFT_REPLACED, reason: "draft_closed" };
  let found: Awaited<ReturnType<typeof resolveGmailDraft>>;
  try {
    found = await resolveGmailDraft(draftId, request.account);
  } catch {
    return { stop: `Not scheduled: I couldn't find that draft in your ${request.account} mailbox, so nothing was scheduled.`, reason: "provider_read_failed" };
  }
  if (found.account.id !== request.account) {
    return refused(`Not scheduled: that draft is in a different mailbox, so nothing was scheduled.`);
  }
  const message = found.draft.message;
  const headers = message?.payload?.headers;
  const draftTo = parseAddressList(draftHeader(headers, "To"));
  const draftCc = parseAddressList(draftHeader(headers, "Cc"));
  const to = request.to.map((slot) => slot.mailbox!);
  const cc = request.cc.map((slot) => slot.mailbox!);
  if (addressSet(draftTo) !== addressSet(to) || addressSet(draftCc) !== addressSet(cc)) {
    const shown = [formatMailboxList(draftTo), draftCc.length ? `Cc ${formatMailboxList(draftCc)}` : ""].filter(Boolean).join(", ");
    return refused(`Not scheduled: that draft is addressed to ${shown || "nobody"}, not ${formatMailboxList([...to, ...cc])}, so nothing was scheduled.`);
  }
  const body = stripSignature(plainTextBody(message?.payload ?? {}).trim()).body.trim();
  if (!body) {
    return refused("Not scheduled: that draft is empty, so nothing was scheduled.");
  }
  const replyThread = draftHeader(headers, "In-Reply-To") ? message?.threadId ?? null : null;
  if (replyThread && request.threadId && replyThread !== request.threadId) {
    return refused("Not scheduled: that draft replies on a different thread, so nothing was scheduled.");
  }
  return { subject: draftHeader(headers, "Subject").trim(), body, threadId: request.threadId ?? replyThread };
}

async function scheduleRequest(
  request: CommandRequest,
  base: string,
  confirmation: { chatId: number; messageId: number } | undefined,
): Promise<Outcome> {
  if (!confirmation) {
    return { text: "Not scheduled: only Vishnu's own message can do that.", reason: "not_authorized" };
  }
  const domainRefusal = await mailDomainRefusal(
    [...request.to, ...request.cc].flatMap((slot) => (slot.mailbox ? [slot.mailbox.email] : [])),
  );
  if (domainRefusal) {
    return { text: domainRefusal, result: "not_sent", reason: "refused" };
  }
  const to = request.to.map((slot) => slot.mailbox!);
  let draft: { subject: string; body: string } | undefined;
  if (request.draftId) {
    const checked = await draftForSchedule(request);
    if ("stop" in checked) {
      return { text: checked.stop, hint: "Tell Vishnu as it is. Nothing was scheduled.", reason: checked.reason };
    }
    draft = checked;
    request = { ...request, threadId: checked.threadId, subject: checked.subject || request.subject };
  }
  let subject = request.subject?.trim() ?? "";
  if (request.threadId) {
    const gmail = gmailClient(await emailProviderRead(() => getGoogleAccount(request.account),
      "I couldn't open the mailbox to verify the draft. Nothing was scheduled.", { account: request.account, draftId: request.draftId }));
    const thread = await readThread(gmail, request.threadId).catch(() => undefined);
    if (!thread) {
      return {
        text: "Not scheduled: I couldn't read that thread.",
        hint: "Ask Vishnu which thread he means.",
        reason: "provider_read_failed",
      };
    }
    const onThread = new Set(thread.mailboxes.map((item) => item.email));
    if (!to.some((item) => onThread.has(item.email))) {
      return {
        text: `Not scheduled: ${formatMailboxList(to)} isn't on that thread.`,
        hint: "Ask Vishnu whether this is the right thread.",
        reason: "refused",
      };
    }
    // A reply keeps the thread's "Re:" subject unless the draft he named carries a subject
    // he changed. That one is kept exactly, and the email will start a new conversation.
    if (draft?.subject && !sameConversation(draft.subject, thread.subject)) {
      subject = draft.subject;
      request = { ...request, subjectEdited: true };
    } else {
      subject = replySubject(thread.subject);
    }
    request = { ...request, threadSubject: thread.subject };
  }
  const shownSubject = subject || request.instruction.split(/\s+/).slice(0, 8).join(" ");
  const names = request.to.map((slot) => slot.mailbox!.name || slot.query).join(", ");
  const itemText = `Send email to ${names} — ${shownSubject} — ${scheduledWhen(request.sendAt!)}`;
  // Known people (or ones he tapped) are scheduled; a new address waits on his Confirm.
  const verdict = await sendVerdictFor(request, confirmation);
  const recipients = [...request.to, ...request.cc].flatMap((slot) => (slot.mailbox ? [slot.mailbox.email.toLowerCase()] : []));
  // An existing draft while another draft waits for approval, and his message is not a
  // reply to this draft's card: the model's choice of draft is never the approval by itself,
  // so the schedule waits on his Confirm (approvals.otherDraftsAwaitingApproval).
  const repliedDraft = request.draftId ? repliedDraftForTurn(confirmation.chatId, confirmation.messageId) : undefined;
  const otherDrafts = request.draftId &&
    !(repliedDraft?.draft_id === request.draftId && repliedDraft.google_account === request.account)
    ? otherDraftsAwaitingApproval({ draftId: request.draftId, account: request.account })
    : [];
  const held = verdict.action !== "send" || otherDrafts.length > 0;
  if (!held) {
    request = { ...request, confirmedRecipients: [...new Set([...(request.confirmedRecipients ?? []), ...recipients])] };
  }
  if (request.draftId && latestDraftAction(request.draftId, request.account)?.status === "superseded") {
    return { text: DRAFT_REPLACED, reason: "draft_closed" };
  }
  const scheduleKey = `${sendKey(base, to)}:${request.sendAt}`;
  requireWritableEmailTurn();
  noteEmailTarget("send_email", {
    account: request.account,
    to: to.map(({ email }) => email),
    cc: request.cc.map(slot => slot.mailbox!.email),
    draft_id: request.draftId,
    thread_id: request.threadId,
    subject,
    intent: "schedule",
    send_at: request.sendAt,
  });
  const row = createScheduledSend({
    held,
    key: scheduleKey,
    sendAt: request.sendAt!,
    itemText,
    tag: request.account === "personal" ? "personal" : "work",
    request: JSON.stringify({
      ...request,
      everScheduled: !held,
      subject,
      ...(draft ? { finalSubject: subject, finalBody: draft.body } : {}),
    }),
    confirmChat: confirmation.chatId,
    confirmMessage: confirmation.messageId,
  });
  if (!row) {
    // The same command again: one schedule per command. One still held for his Confirm
    // gets its Confirm card again, bound to the people it goes to now.
    const existing = scheduledSendByKey(scheduleKey);
    if (existing?.status === "held") {
      // The card shows, and its Confirm confirms, who the schedule goes to NOW (he may
      // have corrected it since): never the original wording alone.
      let current: Pick<CommandRequest, "to" | "cc">;
      try {
        current = JSON.parse(existing.request) as Pick<CommandRequest, "to" | "cc">;
      } catch {
        return { text: "Not scheduled again: this command was already handled.", repeat: true, reason: "already_handled" };
      }
      const text = `Not scheduled yet: ${existing.item_text}\nIt's waiting on your Confirm. Tap Confirm to schedule for ${scheduledWhen(existing.send_at)}.`;
      await postConfirmCard(
        {
          kind: "schedule_confirm",
          scheduleId: existing.id,
          to: formatMailboxList(current.to.flatMap((slot) => (slot.mailbox ? [slot.mailbox] : []))),
          cc: formatMailboxList(current.cc.flatMap((slot) => (slot.mailbox ? [slot.mailbox] : []))),
          headline: text,
        },
        { api: api(), repeated: true },
      );
      noteEmailFailure(new EmailOperationError(text, "approval_required", { account: request.account, scheduleId: existing.id }));
      console.log(`Scheduled send ${existing.id}: repeat of a held command; Confirm card posted again`);
      return {
        text: awaitingApproval(text),
        hint: "Nothing is scheduled until he taps Confirm. Answer in one short line.",
        shown: true,
        repeat: true,
        awaitingConfirm: true,
      };
    }
    if (existing) {
      const text = `No new schedule created. ${scheduleResultLine(existing)}`;
      noteEmailFailure(new EmailOperationError(text, "already_handled", { account: request.account, scheduleId: existing.id }));
      return { text: declined(text), repeat: true };
    }
    return { text: "Not scheduled again: this command was already handled.", repeat: true, reason: "already_handled" };
  }
  console.log(`Scheduled send ${row.id}: status -> ${held ? "held for confirm" : "scheduled"}`);
  if (!held) recordEmailOutcome(`schedule:${row.id}`,
    `Scheduled email to ${outcomeRecipient(formatMailboxList(to))} for ${scheduledWhen(row.send_at)} on '${shownSubject.replace(/[\r\n]+/g, " ")}'.`, undefined, row.id);
  rememberScheduledSend({
    chatId: confirmation.chatId,
    scheduledSendId: row.id,
    sendAt: request.sendAt!,
    to: formatMailboxList(to),
    subject: shownSubject,
    account: request.account === "personal" ? "personal" : "work",
    draftId: request.draftId,
    body: draft?.body,
  });
  if (held) {
    // Nothing is scheduled until his tap: the card says why and what it would do.
    const heldText =
      verdict.action === "card" && verdict.newAddresses.length > 0
        ? `New address: ${verdict.newAddresses.join(", ")}. Tap Confirm to schedule for ${scheduledWhen(request.sendAt!)}.`
        : verdict.action === "send" && otherDrafts.length > 0
          ? `Ready to schedule '${shownSubject.replace(/[\r\n]+/g, " ")}' to ${names} for ${scheduledWhen(request.sendAt!)}, but ${otherDrafts.length + 1} drafts are waiting for your approval. Tap Confirm to schedule this one.`
          : `Ready to schedule for ${scheduledWhen(request.sendAt!)}, but this didn't come straight from your own message. Tap Confirm to schedule it.`;
    await postConfirmCard(
      {
        kind: "schedule_confirm",
        scheduleId: row.id,
        to: formatMailboxList(to),
        cc: formatMailboxList(request.cc.flatMap((slot) => (slot.mailbox ? [slot.mailbox] : []))),
        headline: heldText,
      },
      { api: api() },
    );
    // Structured recovery reports this outcome; do not also park it in notices.
    noteEmailFailure(new EmailOperationError(heldText, "approval_required",
      { account: request.account, scheduleId: row.id, recipient: formatMailboxList(to) }));
    return {
      text: awaitingApproval(heldText),
      hint: "Nothing is scheduled until he taps Confirm. Answer in one short line.",
      shown: true,
      awaitingConfirm: true,
    };
  }
  const scheduledCard = {
    text: `Scheduled: ${itemText}`,
    caption: `Scheduled: ${itemText}`,
    keyboard: new InlineKeyboard().text("Cancel", `cmdsend:cancelsched:${row.id}`),
    onPosted: emailCardAcknowledgement(`schedule:${row.id}`, `Schedule card posted for ${outcomeRecipient(formatMailboxList(to))}.`, undefined, { id: row.id, status: "scheduled" }),
    emailCard: { scheduleId: row.id, account: request.account },
  };
  if (!holdForVoiceNote(scheduledCard)) {
    const posted = await emailProviderWrite(() => api().sendMessage(config.ownerTelegramId, scheduledCard.text, {
      reply_markup: scheduledCard.keyboard,
    }), {
      rejected: "Telegram rejected the schedule card.",
      unconfirmed: "Telegram didn't confirm the schedule card. Check your outbox and Telegram before any further action.",
      evidence: { scheduleId: row.id, account: request.account },
    });
    scheduledCard.onPosted(posted.message_id);
  }
  return {
    text: `Scheduled: ${itemText}`,
    hint: "It's on his task list, and he's been shown it with a Cancel button. Answer in one short line.",
    shown: true,
    state: "completed",
  };
}

/** At send time: the people he confirmed when he scheduled it pass; anyone else must
 *  be known now. A schedule only exists once he asked for it himself. */
export async function scheduledSendVerdict(request: CommandRequest): Promise<SendVerdict> {
  const recipients = [...request.to, ...request.cc].flatMap((slot) => (slot.mailbox ? [slot.mailbox.email] : []));
  return decideSendAction({
    intent: "send",
    ownTurn: true,
    recipients,
    known: await knownRecipients(recipients),
    confirmed: new Set((request.confirmedRecipients ?? []).map((email) => email.toLowerCase())),
    // At fire time: another email to someone Aadi emailed in the last 30 minutes waits
    // for his Confirm, unless he confirmed it on a card that said so.
    recentSends: recentSendsFor(toEmailsOf(request), scheduledAcknowledged(request)),
    external: externalOf(request),
  });
}

/** The exact deliveries confirmed on a held schedule's card. */
export function scheduledAcknowledged(request: CommandRequest): RecentSendAcknowledgements {
  return new Map(Object.entries(request.recentSendDeliveryIdsConfirmed ?? {}).flatMap(([email, ids]) =>
    isRecentDeliveryIds(ids) ? [[email, ids] as const] : []));
}

async function finishRequest(
  request: CommandRequest,
  base: string,
  confirmation: { chatId: number; messageId: number } | undefined,
  now: Date,
): Promise<Outcome> {
  if (request.sendAt) {
    return scheduleRequest(request, base, confirmation);
  }
  if (request.kind !== "meeting") {
    return writeAndSend(request, base, confirmation, now, {
      verdict: await sendVerdictFor(request, confirmation),
      acknowledged: acknowledgedFor(request, confirmation),
    });
  }
  const attendees = request.to.map((slot) => slot.mailbox!);
  const result = await bookResolvedMeeting({
    key: sendKey(base, attendees),
    confirmation,
    title: request.meeting!.title,
    fallbackName: request.to[0]!.query,
    startIso: request.meeting!.startIso,
    endIso: request.meeting!.endIso,
    attendees,
    account: request.account === "personal" ? "personal" : "work",
    now,
  });
  if (result.booked && result.eventId && confirmation) {
    rememberBookedMeeting(confirmation.chatId, {
      eventId: result.eventId,
      accountId: request.account === "personal" ? "personal" : "work",
      title: request.meeting!.title ?? request.to[0]?.query ?? "Meeting",
      startIso: request.meeting!.startIso,
      attendees: attendees.map((person) => ({
        name: person.name || person.email,
        email: person.email.toLowerCase(),
      })),
    }, now);
  }
  return {
    text: result.text,
    ...(result.open ? { meetingOpen: true as const } : {}),
    // A meeting booked, still open for a missing piece, or neither: in doubt.
    state: result.booked ? "completed" : result.open ? "declined" : "uncertain",
  };
}

/** Fills in each recipient it can. Collects genuine ambiguities and asks once. */
async function resolveAndContinue(
  request: CommandRequest,
  base: string,
  confirmation: { chatId: number; messageId: number } | undefined,
  now: Date,
): Promise<Outcome> {
  const missing: string[] = [];
  const ambiguous: Array<{ slot: RecipientSlot; options: ParsedMailbox[] }> = [];
  const resolved: string[] = [];
  for (const slot of [...request.to, ...request.cc]) {
    if (slot.mailbox) {
      resolved.push(slot.mailbox.name || slot.query);
      continue;
    }
    // The facts already gave several people (recipient_facts.ts): he picks on the card.
    // A slot with neither is never looked up across his whole mailbox.
    const options = slot.options ?? [];
    if (options.length === 0) {
      missing.push(slot.query);
      continue;
    }
    if (options.length > MAX_BUTTONS) {
      const text = `${notDone(request)}: "${slot.query}" matches ${options.length} addresses, so nothing went out.`;
      return {
        text: meetingStop(request, "refused", text, `Not booked: "${slot.query}" matches ${options.length} addresses. Say the full name or address.`),
        hint: "Ask Vishnu for the person's full name or address.",
        ...stopFields(request, "input_needed"),
      };
    }
    ambiguous.push({ slot, options });
  }
  if (ambiguous.length > 0) {
    holdOfferedAddresses(ambiguous.flatMap((item) => item.options.map((option) => option.email)));
    const first = ambiguous[0]!;
    const choiceId = createCommandChoice(JSON.stringify(request), now.toISOString());
    const extra =
      ambiguous.length > 1
        ? `\nI also need to know which ${ambiguous
            .slice(1)
            .map((item) => item.slot.query)
            .join(", ")} you mean.`
        : "";
    const found =
      resolved.length > 0 ? `I resolved ${resolved.join(", ")}. ` : "";
    await postConfirmCard(
      {
        kind: "address_choice",
        choiceId,
        options: first.options,
        headline: `${found}Which ${first.slot.query}? Nothing has gone out.${extra}`,
      },
      { api: api() },
    );
    noteEmailFailure(new EmailOperationError(
      `Which ${first.slot.query}? Choose the intended address on the posted card.`, "choice_required",
      { account: request.account, choiceId },
    ));
    return {
      // The card's question is his (its line is the email journal's choice_required).
      text: meetingStop(request, "refused", `${notDone(request)} yet: ${found}"${first.slot.query}" matches ${first.options.length} people and I've asked with buttons.${extra}`),
      hint: "Tell him to tap one, and don't pick one yourself.",
      shown: true,
      // Stated above (choice_required) for an email.
      ...(request.kind === "meeting" ? { meetingOpen: true as const } : {}),
    };
  }
  if (missing.length > 0) {
    const text = `${notDone(request)}: I found no address for ${missing.map((name) => `"${name}"`).join(", ")}, so nothing went out.`;
    return {
      text: meetingStop(request, "refused", text, text),
      hint: "Ask Vishnu for the address.",
      ...stopFields(request, "input_needed"),
    };
  }
  return finishRequest(request, base, confirmation, now);
}

/** The people on the Gmail thread a reply names (headers only), or none. */
async function threadPeopleOf(values: { thread_id?: unknown; account?: unknown }): Promise<ParsedMailbox[]> {
  const threadId = typeof values.thread_id === "string" ? values.thread_id.trim() : "";
  if (!threadId) return [];
  try {
    const account = await getGoogleAccount(values.account === "personal" ? "personal" : "work");
    return (await readThread(gmailClient(account), threadId))?.mailboxes ?? [];
  } catch {
    // Unreadable: the send path below refuses it on its own read.
    return [];
  }
}

/** Who each person he wants is, from facts (recipient_facts.ts), or why not. One
 *  address fills the slot; several leave options for the address-choice card; none is
 *  a refusal that says how to find the person. Whether it then sends or becomes a card
 *  (a new address, a recent send, not his own turn) is decided downstream as before. */
async function recipientSlots(
  queries: readonly string[],
  context: Parameters<typeof resolvePersonFromFacts>[1],
  now: Date,
  refusal: string,
  record: (effect: () => void) => void = effect => effect(),
): Promise<RecipientSlot[] | { stop: string; reason: EmailFailureReason }> {
  // A card that offered him addresses to pick from: typing one of them answers it.
  const open = listOpenCommandChoices(new Date(now.getTime() - CHOICE_TTL_MS).toISOString());
  const offeredBy = new Map<string, number[]>();
  for (const choice of open) {
    const request = JSON.parse(choice.request) as CommandRequest;
    for (const slot of [...request.to, ...request.cc]) {
      for (const option of slot.options ?? []) {
        offeredBy.set(option.email, [...(offeredBy.get(option.email) ?? []), choice.id]);
      }
    }
  }
  const offered = open.flatMap((choice) => {
    const request = JSON.parse(choice.request) as CommandRequest;
    return [...request.to, ...request.cc].flatMap((slot) => slot.options ?? []);
  });
  const answered = new Set<number>();
  const slots: RecipientSlot[] = [];
  for (const query of queries) {
    // The thread he wants a reply on is one this chat refers to: its people count.
    const match = await resolvePersonFromFacts(query, { ...context, offered, now });
    if (match.kind === "none") {
      return { stop: personRefusal(refusal, query, match), reason: match.reason === "self" || match.reason === "address_not_known" ? "refused" : "input_needed" };
    }
    if (match.kind === "many") {
      slots.push({ query, options: match.options });
      continue;
    }
    for (const id of offeredBy.get(match.mailbox.email) ?? []) answered.add(id);
    // A name found in what's saved is remembered for the next turn, as the Gmail lookup
    // this replaces did. One found only in this conversation is not.
    if (match.tier === "saved" && parseAddressList(query).length === 0) {
      record(() => rememberContactChoice(query, { name: match.mailbox.name, emails: [match.mailbox.email], company: undefined, sources: ["gmail"] }));
    }
    slots.push({ query, mailbox: match.mailbox });
  }
  // Answered by typing, so the old buttons can't act a second time.
  if (answered.size) record(() => answered.forEach(id => closeCommandChoice(id, "used")));
  return slots;
}

const DEFAULT_SEND_TIME = "10:00";
const MAX_SCHEDULE_DAYS = 370;

/** When a scheduled email goes out: undefined for now, or why it can't be used. */
function parseSendAt(
  sendOn: unknown,
  sendTime: unknown,
  now: Date,
): string | undefined | { refused: string } {
  if (sendOn === undefined && sendTime === undefined) return undefined;
  if (typeof sendOn !== "string" || !sendOn.trim() || sendTime !== undefined && typeof sendTime !== "string") {
    return { refused: "Not scheduled: provide send_on as YYYY-MM-DD and send_time, if given, as HH:MM in IST." };
  }
  const date = sendOn.trim();
  const time = typeof sendTime === "string" && sendTime.trim() ? sendTime.trim() : DEFAULT_SEND_TIME;
  const at = new Date(`${date}T${time.padStart(5, "0")}:00+05:30`);
  // Date normalizes impossible dates and 24:00. Require the same IST minute back.
  const local = new Date(at.getTime() + 330 * 60_000);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{1,2}:\d{2}$/.test(time) ||
      Number.isNaN(at.getTime()) || local.toISOString().slice(0, 16) !== `${date}T${time.padStart(5, "0")}`) {
    return { refused: "Not scheduled: send_on must be YYYY-MM-DD and send_time HH:MM in IST." };
  }
  if (at.getTime() <= now.getTime()) {
    return { refused: "Not scheduled: that time has already passed. Ask Vishnu when he means." };
  }
  if (at.getTime() > now.getTime() + MAX_SCHEDULE_DAYS * 24 * 60 * 60 * 1000) {
    return { refused: "Not scheduled: that's over a year away. Ask Vishnu to confirm the date." };
  }
  return at.toISOString();
}

export async function sendEmailFromTool(
  input: unknown,
  /** directSend: a path with no model after it (the referenced-email send in bot.ts). */
  turn: Pick<ToolTurn, "confirmation" | "userText" | "ownTurn" | "modelCalled"> & {
    onRecovery?: (note: string) => void;
  },
  now = new Date(),
): Promise<string> {
  if (!config.sendOnCommandEnabled) {
    return refuseEmail("Not sent: send-on-command is switched off. Use draft_new_email or draft_reply.", "refused");
  }
  const confirmation = turn.confirmation;
  if (!confirmation) {
    return refuseEmail("Not sent: only Vishnu's own message can send an email.", "not_authorized");
  }
  const ownWords = turn.userText ?? "";
  const values = (input ?? {}) as {
    to?: unknown;
    cc?: unknown;
    instruction?: unknown;
    thread_id?: unknown;
    account?: unknown;
    attachment_requested?: unknown;
    send_on?: unknown;
    send_time?: unknown;
    subject?: unknown;
    draft_id?: unknown;
    photo_address?: unknown;
    new_email_intent?: unknown;
    recipient_names?: unknown;
    requested_greeting?: unknown;
  };
  const closed = sentEmailBoundary(turn);
  if (closed) return closed;
  if (values.attachment_requested === true) {
    return refuseEmail("Not sent: I can't attach a file here. Ask whether to send without it or draft the email so Vishnu can add it.", "refused");
  }
  const pendingEmail = getPendingAction(confirmation.chatId, now)?.email;
  const parsedWhen = parseSendAt(values.send_on, values.send_time, now);
  if (typeof parsedWhen === "object") return refuseEmail(parsedWhen.refused, "input_needed");
  const when = parsedWhen ?? (typeof values.draft_id === "string" && pendingEmail?.draftId === values.draft_id ? pendingEmail?.sendAt : undefined);
  const toQueries = stringList(values.to);
  const ccQueries = stringList(values.cc);
  const instruction = typeof values.instruction === "string" ? values.instruction.trim() : "";
  const threadPeople = await threadPeopleOf(values);
  const sourceOptions = { threadPeople, now };
  const photo = await photoRecipientForNewEmail(
    turn, toQueries.flatMap(parseAddressList), ccQueries.flatMap(parseAddressList), values.photo_address, sourceOptions,
  );
  if (photo.error) return refuseEmail(`Not sent: ${photo.error}`, "refused");
  const referencedEmail = photo.recipient;
  if (referencedEmail && (when || values.thread_id || values.draft_id)) {
    return refuseEmail("Not sent: a photo-only address requires a new email with a Send card. Use draft_new_email to prepare it.", "refused");
  }
  if (!when && values.draft_id !== undefined) {
    return refuseEmail("Use confirm_send_pending_draft to send an existing draft from its card.", "refused");
  }
  if (toQueries.length === 0) {
    return refuseEmail("Not sent: he didn't name anyone. Ask him who it's for.", "input_needed");
  }
  if (!instruction) {
    return refuseEmail("Not sent: I don't know what it should say. Ask him.", "input_needed");
  }
  // Only a photo-only recipient needs a Send card because of its source.
  const referencedSlot: RecipientSlot | undefined = referencedEmail
    ? { query: referencedEmail, mailbox: { email: referencedEmail, name: "" } }
    : undefined;
  const recipientEffects: Array<() => void> = [];
  const resolvedSlots = await recipientSlots(
    referencedSlot ? ccQueries : [...toQueries, ...ccQueries],
    {
      chatId: confirmation.chatId, messageId: confirmation.messageId, ownerText: ownWords, threadPeople,
      excludeClosedEmail: values.new_email_intent !== undefined,
    },
    now,
    when ? "Not scheduled" : "Not sent",
    effect => { recipientEffects.push(effect); },
  );
  const slots = "stop" in resolvedSlots || !referencedSlot ? resolvedSlots : [referencedSlot, ...resolvedSlots];
  if ("stop" in slots) {
    // A missing address must not discard the owner's original scheduled
    // instruction and time. A follow-up can identify the person without
    // having to repeat all the wording. This stores no permission beyond the
    // existing short send-authorization window, and does not schedule yet.
    if (when && turn.ownTurn === true && values.new_email_intent === undefined) {
      const unresolved = (query: string): ResolvedAttendee => ({
        query, name: query, email: "", resolved: false,
      });
      savePendingAction(confirmation.chatId, {
        action: "send_email", status: "open",
        ownerWords: ownWords, authorizedAt: now.toISOString(),
        confirmChat: confirmation.chatId, confirmMessage: confirmation.messageId,
        updatedAt: now.toISOString(),
        email: {
          to: toQueries.map(unresolved), cc: ccQueries.map(unresolved),
          notes: [instruction], purpose: instruction, subject: typeof values.subject === "string" ? values.subject : undefined,
          sendAt: when, account: values.account === "personal" ? "personal" : "work",
          waiting: "recipient",
        },
      }, now);
      return refuseEmail(`${slots.stop} I kept the email wording and scheduled time. Identify the recipient, then explicitly confirm scheduling.`, slots.reason);
    }
    return refuseEmail(slots.stop, slots.reason);
  }
  const to = slots.slice(0, toQueries.length);
  const cc = slots.slice(toQueries.length);
  const candidates = ({ mailbox, options }: RecipientSlot) => (mailbox ? [mailbox] : options ?? []).map(({ email }) => email);
  const composition = await newEmailBoundary(turn, "send", values.new_email_intent, {
    to: to.map(candidates), cc: cc.map(candidates),
  }, now);
  if (composition) return composition;
  const resolvedPeople = slots.slice(referencedEmail ? 1 : 0)
    .flatMap(slot => slot.mailbox ? [slot.mailbox] : slot.options ?? []);
  if ((await photoOnlyRecipients(turn, resolvedPeople, sourceOptions)).size > 0) {
    return refuseEmail("Not sent: select the address from the linked photo as To to prepare its Send card.", "refused");
  }
  for (const effect of recipientEffects) effect();
  const request: CommandRequest = {
    kind: "email",
    to,
    cc,
    threadId:
      typeof values.thread_id === "string" && values.thread_id.trim() ? values.thread_id.trim() : null,
    instruction,
    ownWords,
    ownTurn: turn.ownTurn === true,
    ...(parseRecipientNameClaims(values.recipient_names).length > 0
      ? { recipientNameClaims: parseRecipientNameClaims(values.recipient_names) }
      : {}),
    ...(typeof values.requested_greeting === "string" && values.requested_greeting.trim()
      ? { requestedGreeting: values.requested_greeting.trim() }
      : {}),
    account: values.account === "personal" ? "personal" : "work",
    ...(when ? { sendAt: when } : {}),
    ...(typeof values.subject === "string" && values.subject.trim()
      ? { subject: values.subject.trim() }
      : {}),
    // Only a scheduled email is made from a draft. It is checked when it is scheduled.
    ...(when && typeof values.draft_id === "string" && values.draft_id.trim()
      ? { draftId: values.draft_id.trim() }
      : {}),
    ...(referencedEmail ? { externalRecipients: [referencedEmail] } : {}),
  };
  const outcome = await resolveAndContinue(
    request,
    `msg:${confirmation.chatId}:${confirmation.messageId}`,
    confirmation,
    now,
  );
  if (outcome.recoverable || outcome.result === "write_failed" || outcome.result === "unknown") {
    turn.onRecovery?.(outcome.text);
  }
  if (outcome.repeat || turn.ownTurn !== true) return asToolResult(outcome);
  const first = request.to[0]?.mailbox;
  recordSequenceSend(confirmation, {
    state: outcome.result === "sent" && outcome.messageId ? "sent"
      : outcome.result === "unknown" ? "unconfirmed"
      : outcome.result === undefined && request.sendAt && !outcome.awaitingConfirm ? "scheduled"
      : outcome.result === undefined ? "pending"
      : "failed",
    sentMessageId: outcome.messageId,
    cardActionId: outcome.cardActionId,
    account: request.account,
    recipient: first,
  });
  return asToolResult(outcome);
}

export function recordDraftSendForSequence(
  confirmation: NonNullable<ToolTurn["confirmation"]>,
  draftId: string,
  result: { ok: boolean; failure?: string },
): void {
  const delivered = result.ok ? sentMessageForDraft(draftId) : undefined;
  recordSequenceSend(confirmation, {
    state: delivered?.sent_message_id ? "sent" : result.failure === "uncertain" ? "unconfirmed" : "failed",
    sentMessageId: delivered?.sent_message_id ?? undefined,
    account: delivered?.google_account ?? "work",
    recipient: parseAddressList(delivered?.to_header ?? "")[0],
  });
}

/** "Book a meeting with X". The event is created at once, but only after the attendee
 *  resolves to exactly one address, so the invite can't reach the wrong person. */
export async function bookMeetingFromTool(
  input: unknown,
  turn: Pick<ToolTurn, "confirmation" | "userText" | "ownTurn">,
  now = new Date(),
): Promise<string> {
  if (!config.sendOnCommandEnabled) {
    return declined("Not booked: this is switched off. Use create_meeting.");
  }
  const confirmation = turn.confirmation;
  if (!confirmation) {
    return declined("Not booked: only Vishnu's own message can book a meeting.", "Not booked: only your own message can book a meeting.");
  }
  const ownWords = turn.userText?.trim() ?? "";
  // Whether he wants it booked now is the model's reading; with no attendees named, the
  // meeting waiting for a time (pending state, shown in context) is the one booked.
  const pending = getPendingAction(confirmation.chatId, now);
  const values = (input ?? {}) as {
    attendees?: unknown;
    title?: unknown;
    start_time?: unknown;
    end_time?: unknown;
    duration_minutes?: unknown;
  };
  const authWords = authorizationWords(confirmation.chatId, ownWords, now);
  let queries = stringList(values.attendees);
  if (queries.length === 0 && pending?.meeting?.attendees.length) {
    queries = pending.meeting.attendees.map((item) => item.query);
  }
  if (queries.length === 0) {
    return declined("Not booked: he didn't name anyone. For a calendar-only event use create_event.");
  }
  // What resolving would record (an answered address card, a remembered contact) waits:
  // an address he hasn't chosen records nothing.
  const effects: Array<() => void> = [];
  const slots = await recipientSlots(
    queries,
    { chatId: confirmation.chatId, messageId: confirmation.messageId, ownerText: ownWords },
    now,
    "Not booked",
    (effect) => { effects.push(effect); },
  );
  for (const slot of "stop" in slots ? [] : slots) {
    const held = slot.mailbox ? holdAddressForOwnerChoice(slot.mailbox.email, ownWords) : undefined;
    if (held) return held;
  }
  for (const effect of effects) effect();
  if ("stop" in slots) {
    // No single address for someone he named: stated as not booked (the runtime's line).
    return declined(slots.stop);
  }
  const calendar = pending?.meeting?.calendar === "personal" ? "personal" : "work";
  const duration =
    typeof values.duration_minutes === "number"
      ? values.duration_minutes
      : pending?.meeting?.durationMinutes;
  const startTime = typeof values.start_time === "string" ? values.start_time : "";
  const title =
    typeof values.title === "string"
      ? values.title
      : pending?.meeting?.title;
  if (!startTime.trim()) {
    const resolved = await resolveAttendeesForPending(slots, now);
    if (typeof resolved === "string") {
      return declined(resolved);
    }
    savePendingAction(confirmation.chatId, {
      action: "create_meeting",
      ownerWords: authWords,
      confirmChat: confirmation.chatId,
      confirmMessage: confirmation.messageId,
      updatedAt: now.toISOString(),
      meeting: {
        title,
        calendar,
        attendees: resolved,
        durationMinutes: duration,
        waiting: resolved.every((item) => item.resolved) ? "time" : "attendees",
        resolutionAttempts: {},
      },
    });
    const found = resolved
      .filter((item) => item.resolved)
      .map((item) => `${item.name} at ${item.email}`)
      .join(", ");
    const prefix = found ? `I found ${found}. ` : "";
    // freeSlotsText asks him for a time (askOwner) and states that nothing was booked.
    return `${prefix}${await freeSlotsText(duration, now)}`;
  }
  const times = parseCommandTimes({
    startTime,
    endTime: typeof values.end_time === "string" ? values.end_time : undefined,
    durationMinutes: duration,
    now,
  });
  if ("problem" in times) {
    return declined(`Not booked: ${times.problem}`);
  }
  const request: CommandRequest = {
    kind: "meeting",
    to: slots,
    cc: [],
    threadId: null,
    instruction: "",
    ownWords: authWords,
    account: calendar,
    meeting: {
      title,
      startIso: times.startIso,
      endIso: times.endIso,
    },
  };
  const outcome = await resolveAndContinue(
    request,
    `meeting:${confirmation.chatId}:${confirmation.messageId}`,
    confirmation,
    now,
  );
  // Booked, or in doubt: his request is finished. Anything else leaves it open for the
  // missing piece. From the outcome, never from its words.
  if (!outcome.meetingOpen) {
    clearPendingAction(confirmation.chatId, now);
  }
  return asToolResult(outcome);
}

async function resolveAttendeesForPending(
  slots: RecipientSlot[],
  now: Date,
): Promise<ResolvedAttendee[] | string> {
  const attendees: ResolvedAttendee[] = [];
  const missing: string[] = [];
  const ambiguous: string[] = [];
  for (const slot of slots) {
    if (slot.mailbox) {
      attendees.push({
        query: slot.query,
        name: slot.mailbox.name,
        email: slot.mailbox.email,
        resolved: true,
      });
      continue;
    }
    // Several people from the facts: he says which. Never a mailbox-wide guess.
    if (slot.options?.length) {
      ambiguous.push(
        `"${slot.query}" (${slot.options.map((item) => item.email).join(", ")})`,
      );
      attendees.push({ query: slot.query, name: slot.query, email: "", resolved: false });
      continue;
    }
    missing.push(slot.query);
    attendees.push({ query: slot.query, name: slot.query, email: "", resolved: false });
  }
  if (ambiguous.length > 0) {
    askOwner({ kind: "choice", author: "code", operation: "book_meeting",
      text: "More than one address matched, so nothing was booked. Which one?",
      choices: slots.flatMap((slot) => (slot.options ?? []).map((option) => ({
        label: formatMailbox(option), ref: `mailbox:${option.email.toLowerCase()}`,
      }))) });
    const found = attendees
      .filter((item) => item.resolved)
      .map((item) => item.name)
      .join(", ");
    const prefix = found ? `I resolved ${found}. ` : "";
    return `${prefix}I found more than one person for ${ambiguous.join("; ")}. Which unique identity should I use?`;
  }
  if (missing.length > 0 && attendees.every((item) => !item.resolved)) {
    return `Not booked: I found no address for ${missing.map((name) => `"${name}"`).join(", ")}.`;
  }
  return attendees;
}


/** add_calendar_attendee while this is on: the invite goes only to an address in his own
 *  words (this message or the open workflow's), one of his confirmed contacts (or his
 *  earlier pick for this name), or an attendee already resolved on this workflow. An
 *  address from a photo, an email or a lookup is never invited unless he typed it. */
export async function resolveCommandAttendee(
  query: string,
  context: { chatId: number; messageId: number; ownerText: string },
): Promise<{ email: string } | { refused: string }> {
  const typed = parseAddressList(query)[0]?.email.toLowerCase();
  const ownWords = parseAddressList(authorizationWords(context.chatId, context.ownerText)).map((mailbox) => mailbox.email.toLowerCase());
  // An attendee resolved earlier on this workflow counts, unless it came from a photo or
  // a quoted message and he hasn't typed it.
  const external = externalAddresses(context.chatId);
  const remembered = pendingResolvedEmails(context.chatId).get(typed ?? query.trim().toLowerCase());
  // While he is choosing between addresses, one of them is never invited for him.
  const resolvedTo = (email: string): { email: string } | { refused: string } => {
    const held = holdAddressForOwnerChoice(email, context.ownerText);
    return held ? { refused: held } : { email };
  };
  if (remembered?.resolved && (!external.has(remembered.email.toLowerCase()) || ownWords.includes(remembered.email.toLowerCase()))) {
    return resolvedTo(remembered.email);
  }
  const { people, picked } = confirmedContacts(typed ? "" : query);
  if (typed) {
    if (ownWords.includes(typed) || people.has(typed)) {
      return resolvedTo(typed);
    }
    return {
      refused: `Not added: ${typed} isn't in Vishnu's own message or one of his confirmed contacts. An address from a photo, an email or a lookup is never invited; ask him to type it.`,
    };
  }
  const tokens = nameTokens(query);
  const matches = [...people]
    .filter(([email, person]) => picked.has(email) || (tokens.length > 0 && personMatches(email, person, tokens)))
    .map(([email, person]) => ({ email, name: person.name }));
  if (matches.length === 1) {
    return resolvedTo(matches[0]!.email);
  }
  if (matches.length > 1) {
    askOwner({ kind: "choice", author: "code", operation: "add_calendar_attendee",
      text: `More than one contact matched "${query}", so nobody was added. Which one?`,
      choices: matches.map((match) => ({ label: formatMailbox(match), ref: `mailbox:${match.email.toLowerCase()}` })) });
    return { refused: `Not added: "${query}" matches ${matches.map(formatMailbox).join(", ")}. Ask Vishnu which one.` };
  }
  return {
    refused: `Not added: "${query}" isn't one of Vishnu's confirmed contacts. Ask him for the address and add it once he has typed it.`,
  };
}

/** A tap on one of the addresses Aadi offered, or on Don't send. */
export async function handleCommandSendCallback(ctx: Context): Promise<void> {
  await ctx.answerCallbackQuery().catch(() => undefined);
  const match = /^cmdsend:(pick|drop):(\d+)(?::(\d+))?$/.exec(ctx.callbackQuery?.data ?? "");
  const now = new Date();
  const choice = match ? getCommandChoice(Number(match[2])) : undefined;
  const finish = async (text: string): Promise<void> => {
    await ctx.editMessageText(text, { reply_markup: undefined }).catch(() => undefined);
  };
  const expired = "That choice is no longer available. This tap made no change.";
  const resource = `command_choice:${match?.[2] ?? "unknown"}`;
  const note = (state: OutcomeState, line: string) =>
    recordTap(tapExecution(ctx, match?.[1] === "drop" ? "command_choice_drop" : "command_choice_pick", resource, state), { state, line });
  if (
    !match ||
    !choice ||
    new Date(choice.created_at).getTime() < now.getTime() - CHOICE_TTL_MS ||
    // One tap wins: a double tap finds this already closed.
    !closeCommandChoice(choice.id, match[1] === "drop" ? "cancelled" : "used")
  ) {
    note("declined", expired);
    await finish(expired);
    return;
  }
  if (match[1] === "drop") {
    note("completed", "Not sent: the choice is closed.");
    await finish("Not sent.");
    return;
  }
  const request = JSON.parse(choice.request) as CommandRequest;
  const slot = [...request.to, ...request.cc].find((item) => !item.mailbox && item.options);
  const picked = slot?.options?.[Number(match[3])];
  if (!slot || !picked) {
    note("declined", expired);
    await finish(expired);
    return;
  }
  // The tap confirms only an address its card message showed (when that was recorded).
  const tappedCard = ctx.callbackQuery?.message?.message_id;
  const shownThere = tappedCard === undefined ? new Set<string>() : cardRecipientsForMessage(choiceCardKey(choice.id), tappedCard);
  if (shownThere.size > 0 && !shownThere.has(picked.email.toLowerCase())) {
    note("declined", expired);
    await finish(expired);
    return;
  }
  slot.mailbox = picked;
  slot.seen = slot.options;
  delete slot.options;
  // His tap on an offered address confirms it, even a new one.
  request.confirmedRecipients = [...(request.confirmedRecipients ?? []), picked.email.toLowerCase()];
  await finish(`Picked ${formatMailbox(picked)}.`);
  const message = ctx.callbackQuery?.message;
  try {
    const outcome = await resolveAndContinue(
      request,
      `choice:${choice.id}`,
      { chatId: message?.chat.id ?? config.ownerTelegramId, messageId: message?.message_id ?? 0 },
      now,
    );
    // The tap's record carries what the continued command established, linked to this card.
    note(tapOutcomeState(outcome), outcome.text);
    if (!outcome.shown) {
      await ctx.reply(outcome.text);
    }
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Command send: tap failed (${errorType})`);
    note(definitelyRejectedWrite(error) ? "failed" : "uncertain", "The command stopped with an error; its rows say what happened.");
    if (request.kind === "meeting") {
      await ctx.reply(commandFailureText(`choice:${choice.id}`));
      return;
    }
    // Use the same scoped command key as writeAndSend / scheduleRequest.
    const recipients = request.to.flatMap(slot => slot.mailbox ? [slot.mailbox] : []);
    const key = sendKey(`choice:${choice.id}`, recipients);
    if (request.sendAt) {
      await ctx.reply(scheduleResultLine(scheduledSendByKey(`${key}:${request.sendAt}`)));
    } else {
      const claim = getCommandSendByKey(key);
      const description = claim?.status === "sent" && claim.sent_message_id && claim.sent_message_id !== "unknown"
        ? "Gmail accepted the email, but a later step failed."
        : claim?.status === "awaiting_approval"
          ? "The email still needs approval."
          : "I couldn't confirm delivery. Check your Sent mail before asking again.";
      await ctx.reply(description);
    }
  }
}
