import { createHash } from "node:crypto";
import { deliveryApi } from "./telegram_transport.js";
import { Api, InlineKeyboard, type Context } from "grammy";
import { JOB } from "./model_settings.js";
import type { gmail_v1 } from "googleapis";
import { accountMatchesEmail } from "./account_logic.js";
import { decodedAccounts } from "./accounts.js";
import { addressIn, mailboxMatches, nameTokens } from "./command_logic.js";
import { config } from "./config.js";
import {
  activateSalesSequence,
  approveWaitingSalesSequence,
  bindSalesSequenceToSentEmail,
  createProposedSalesSequence,
  declineProposedSalesSequence,
  deleteProposedSalesSequence,
  draftThreadId,
  getCommandSendByKey,
  getMeetingThread,
  getOpenMeetingProposalByThread,
  getOpenSalesSequenceForKey,
  getSalesPitchScan,
  commandSendForTelegramMessage,
  draftCardForTelegramMessage,
  getSalesSequence,
  getSalesSequenceByThread,
  isSalesDoNotContact,
  latestDraftAction,
  latestRecordedSendTo,
  listDraftSalesSequences,
  noteSalesSequenceDraftSeen,
  listPendingWorkDrafts,
  listSalesSequenceSteps,
  getPendingAction,
  setPendingActionFollowups,
  recordSalesPitchScan,
  reproposeDeclinedSalesSequence,
  SALES_SEQUENCE_DECLINED,
  salesSequenceDueAt,
  salesSequenceStepCap,
  setSalesSequenceCardMessage,
  setProposedSalesSequenceSettings,
  setSalesSequenceTimezone,
  stopProposedSalesSequence,
  type SalesSequenceRecord,
} from "./db.js";
import { parseAddressList, type ParsedMailbox } from "./mail_helpers.js";
import {
  getSentThreadMetadata,
  isAlgorithmicallyExcluded,
  isCalendarMessage,
  loadFollowupSelfAddresses,
} from "./mail_helpers.js";
import { getGoogleAccount, isGoogleNotFound, type LoadedGoogleAccount } from "./google/auth.js";
import { messageHeader } from "./gmail_attachments.js";
import {
  gmailClient, GmailDraftNotFoundError, plainTextBody, resolveGmailDraft, signatureHtmlFor, signaturePlainText,
} from "./google/mail.js";
import { completeBackground } from "./llm.js";
import { blockedAutoSendDomains, PERSONAL_DOMAINS } from "./meeting_book.js";
import { isSelfEmail } from "./mom_logic.js";
import { repliedMessageForTurn } from "./email_references.js";
import { resolvePersonFromFacts } from "./recipient_facts.js";
import {
  allowOwnerChatStartSequence,
  allowOwnTurnSequenceEnrollment,
} from "./security/send_approval.js";
import { everyMs, type IntervalJob } from "./scheduler.js";
import { installCaptionEditFallback, installOutgoingTextGuard } from "./telegram_io.js";
import { assertTestSeam } from "./test_seam.js";
import { holdForVoiceNote, shortCardText } from "./voice_cards.js";
import type { ToolTurn } from "./tools/index.js";
import {
  emailCardAcknowledgement, emailProviderWrite, EmailOperationError, noteEmailFailure, noteEmailNotice, noteEmailTarget, oneLine,
  recordEmailOutcome, requireWritableEmailTurn,
} from "./email_outcomes.js";
import {
  companyFromDomain,
  countManualFollowups,
  domainInSet,
  domainOf,
  EXCLUSION_LABELS,
  evaluatePitchExclusion,
  firstStepAt,
  hasOriginalOutreach,
  isBounceSender,
  matchesProspect,
  OWN_DOMAIN,
  outsideCc,
  ownTeamCc,
  prospectDisplay,
  parsePitchClassification,
  PITCH_SCHEMA,
  PITCH_SYSTEM,
  pitchCardText,
  pitchClassifierInput,
  prospectKey,
  SEQUENCE_STEPS,
  soleProspect,
  UNCLASSIFIABLE_EXCLUSIONS,
  type PitchClassification,
  type PitchEnvironment,
  type PitchExclusion,
  type PitchFacts,
} from "./sequence_logic.js";
import {
  ccForFollowup, describeCc, describeMeetingRule, describeSettings, followupCount, gapOf, hasFixedWording, limitFollowups, needsThisRelease,
  planFacts, planJson, readSettings, settingsInput, settingsOf, startSettings,
  type SequenceSettings, type SettingsInput,
} from "./sequence_plan.js";
import { NOT_SHOWN_TO_HIM, toolOutcome } from "./receipt.js";
import { isAnswer, nextSendWindow, type InboundFact } from "./sequence_rules.js";
import { resolveProspectTimezone, zoneDisplay, zoneLabel } from "./sequence_timezone.js";
import { redactEmailCodes } from "./otp_redaction.js";

const TIME_ZONE = "Asia/Kolkata";
const DETECT_INTERVAL_MS = 30 * 60 * 1000;
const DETECT_LOOKBACK_DAYS = 3;
const EXPLICIT_LOOKBACK_DAYS = 60;
const SENT_SEARCH_LIMIT = 100;
const SENT_READ_BATCH = 10;
const REPLY_SCAN_RESULTS = 20;
const DAY_MS = 24 * 60 * 60 * 1000;
/** An approved sequence whose draft is still unsent after this long is closed. */
const DRAFT_WAIT_DAYS = 14;
/** A sent email can take a while to show in Gmail search, so a draft that is gone gets this
 *  long before it counts as deleted. */
const DRAFT_MISSING_MS = 30 * 60 * 1000;

const telegram = deliveryApi(config.telegramBotToken);

installCaptionEditFallback(telegram);
installOutgoingTextGuard(telegram);
let telegramForTests: Api | undefined;

/** Tests post Start cards to a fake Telegram. Only against the in-memory database. */
export function setSequenceTestHooks(hooks: { telegram?: Api }): void {
  assertTestSeam("setSequenceTestHooks");
  telegramForTests = hooks.telegram;
}

function cardApi(api?: Api): Api {
  return api ?? telegramForTests ?? telegram;
}

export interface ThreadAssessment {
  threadId: string;
  latestSentId: string;
  sentAt: Date;
  subject: string;
  facts: PitchFacts;
  prospect: ParsedMailbox | undefined;
  /** First To address, for display only when the email has no sole prospect. */
  recipientDomain: string;
  exclusion: PitchExclusion | null;
}

export interface PitchDetectionRow extends ThreadAssessment {
  classification: PitchClassification | null;
}

export async function workGmail(): Promise<{
  account: LoadedGoogleAccount;
  gmail: gmail_v1.Gmail;
}> {
  const account = await getGoogleAccount("work");
  if (account.id !== "work") {
    throw new Error("Sales sequences run on the work account only.");
  }
  return { account, gmail: gmailClient(account) };
}

function isAutomated(message: gmail_v1.Schema$Message, subject: string): boolean {
  const autoSubmitted = messageHeader(message, "Auto-Submitted").toLowerCase();
  return (
    isCalendarMessage(message, subject) ||
    messageHeader(message, "List-Unsubscribe") !== "" ||
    (autoSubmitted !== "" && autoSubmitted !== "no")
  );
}

function sentMessagesOldestFirst(
  thread: gmail_v1.Schema$Thread,
): gmail_v1.Schema$Message[] {
  return (thread.messages ?? [])
    .filter(
      (message) =>
        message.labelIds?.includes("SENT") && !message.labelIds?.includes("DRAFT"),
    )
    .sort((left, right) => Number(left.internalDate ?? 0) - Number(right.internalDate ?? 0));
}

interface AssessOptions {
  ignoreSequence?: (row: SalesSequenceRecord) => boolean;
  /** He asked for this person himself: a thread he has answered or used before is fine, and
   *  a Start card he never tapped gives way. */
  requested?: boolean;
  /** He gave this partner's or account's exact address. */
  partnerNamed?: boolean;
}

function isOpen(row: SalesSequenceRecord): boolean {
  return row.status === "active" || row.status === "proposed";
}

function pitchEnvironment(threadId: string, selfAddresses: ReadonlySet<string>, options: AssessOptions): PitchEnvironment {
  const existing = getSalesSequenceByThread(threadId);
  const accounts = decodedAccounts();
  const ignored = (row: SalesSequenceRecord): boolean => options.ignoreSequence?.(row) ?? false;
  return {
    selfAddresses,
    blockedDomains: blockedAutoSendDomains(),
    personalDomains: PERSONAL_DOMAINS,
    isAccountEmail: (email) => accounts.some((account) => accountMatchesEmail(account, email)),
    isDoNotContact: isSalesDoNotContact,
    // A sequence that has ended is history to him; detection still offers a thread once only.
    threadHasSequence: existing !== undefined && (!options.requested || isOpen(existing)) && !ignored(existing),
    prospectHasOpenSequence: (email) => {
      const open = getOpenSalesSequenceForKey(prospectKey(email));
      return open !== undefined && !ignored(open) &&
        !(options.requested && open.status === "proposed" && !open.approved_at);
    },
    threadInMeetingFlow:
      getMeetingThread(threadId) !== undefined ||
      getOpenMeetingProposalByThread(threadId) !== undefined,
    requested: options.requested,
    partnerNamed: options.partnerNamed,
  };
}

function assessThread(
  thread: gmail_v1.Schema$Thread,
  threadId: string,
  selfAddresses: ReadonlySet<string>,
  ownAddress: string,
  options: AssessOptions,
): ThreadAssessment | undefined {
  const sent = sentMessagesOldestFirst(thread);
  const latest = sent[sent.length - 1];
  if (!latest?.id) {
    return undefined;
  }
  const notSelf = (email: string): boolean =>
    email !== ownAddress && !selfAddresses.has(email) && !isSelfEmail(email);
  const subject = messageHeader(latest, "Subject").trim() || "(no subject)";
  const toHeader = messageHeader(latest, "To");
  const ccHeader = messageHeader(latest, "Cc");
  const to = parseAddressList(toHeader);
  const cc = parseAddressList(ccHeader);

  // For his own request his latest email is the baseline: what came before it, he has
  // answered. A delivery failure anywhere on the thread still counts.
  const answered = (message: gmail_v1.Schema$Message): boolean =>
    options.requested === true && Number(message.internalDate ?? 0) <= Number(latest.internalDate ?? 0);
  const threadSenders = (thread.messages ?? [])
    .filter((message) => !message.labelIds?.includes("DRAFT"))
    .flatMap((message) =>
      parseAddressList(messageHeader(message, "From"))
        .map((item) => item.email)
        .filter((email) => !answered(message) || isBounceSender(email)),
    )
    .filter(notSelf);
  const earlier = (header: "To" | "Cc"): string[] =>
    sent
      .slice(0, -1)
      .flatMap((message) => parseAddressList(messageHeader(message, header)))
      .map((item) => item.email)
      .filter(notSelf);

  const candidate = soleProspect({ to }, { selfAddresses });
  const manualFollowups = candidate
    ? countManualFollowups(
        [...(thread.messages ?? [])]
          .filter((message) => !message.labelIds?.includes("DRAFT"))
          .sort(
            (left, right) =>
              Number(left.internalDate ?? 0) - Number(right.internalDate ?? 0),
          )
          .map((message) => ({
            sentByMe: Boolean(message.labelIds?.includes("SENT")),
            toProspect: parseAddressList(messageHeader(message, "To")).some(
              (item) => item.email === candidate.email,
            ),
          })),
      )
    : 0;
  const facts: PitchFacts = {
    to,
    cc,
    manualFollowups,
    threadSenders: [...new Set(threadSenders)],
    earlierTo: [...new Set(earlier("To"))],
    earlierCc: [...new Set(earlier("Cc"))],
    isCalendarOrAutomated: isAutomated(latest, subject),
    noReplyOrIgnored: isAlgorithmicallyExcluded(
      toHeader,
      ccHeader,
      ownAddress,
      selfAddresses,
    ),
  };
  const exclusion = evaluatePitchExclusion(facts, pitchEnvironment(threadId, selfAddresses, options));
  return {
    threadId,
    latestSentId: latest.id,
    sentAt: new Date(Number(latest.internalDate ?? 0)),
    subject,
    facts,
    prospect: soleProspect(facts, { selfAddresses }),
    recipientDomain: domainOf(to[0]?.email ?? ""),
    exclusion,
  };
}

/** One of their emails as the stop rules read it. */
export function inboundFactOf(message: gmail_v1.Schema$Message, body = ""): InboundFact {
  return {
    id: message.id ?? "",
    threadId: message.threadId ?? "",
    from: parseAddressList(messageHeader(message, "From"))[0]?.email ?? "",
    subject: messageHeader(message, "Subject"),
    autoSubmitted: messageHeader(message, "Auto-Submitted"),
    autoReplyHeader:
      messageHeader(message, "X-Autoreply") !== "" ||
      messageHeader(message, "X-Autorespond") !== "",
    precedence: messageHeader(message, "Precedence"),
    listUnsubscribe: messageHeader(message, "List-Unsubscribe") !== "",
    answersEmail:
      messageHeader(message, "In-Reply-To") !== "" || messageHeader(message, "References") !== "",
    body,
    at: Number(message.internalDate ?? 0),
  };
}

/** Stop rules only look after his email, so a prospect who has already written
 *  to the owner on another thread since then has to be caught here. Their company's
 *  newsletters and automatic replies are not them writing. */
async function hasWrittenSince(
  gmail: gmail_v1.Gmail,
  threadId: string,
  prospectEmail: string,
  since: Date,
): Promise<boolean> {
  const domain = domainOf(prospectEmail);
  const from = PERSONAL_DOMAINS.has(domain) ? prospectEmail : domain;
  const listed = await gmail.users.messages.list({
    userId: "me",
    q: `from:${from} after:${Math.floor(since.getTime() / 1000)}`,
    maxResults: REPLY_SCAN_RESULTS,
  });
  for (const { id } of listed.data.messages ?? []) {
    if (!id) continue;
    const { data: message } = await gmail.users.messages.get({ userId: "me", id, format: "metadata" });
    const fact = inboundFactOf(message);
    if (
      !message.labelIds?.includes("DRAFT") &&
      fact.at >= since.getTime() &&
      matchesProspect(fact.from, prospectEmail, PERSONAL_DOMAINS) &&
      isAnswer(fact, threadId)
    ) {
      return true;
    }
  }
  return false;
}

async function assessLive(
  gmail: gmail_v1.Gmail,
  threadId: string,
  selfAddresses: ReadonlySet<string>,
  ownAddress: string,
  options: AssessOptions = {},
): Promise<ThreadAssessment | undefined> {
  const thread = await getSentThreadMetadata(gmail, threadId);
  const assessed = assessThread(thread, threadId, selfAddresses, ownAddress, options);
  if (
    assessed &&
    !assessed.exclusion &&
    assessed.prospect &&
    (await hasWrittenSince(gmail, threadId, assessed.prospect.email, assessed.sentAt))
  ) {
    assessed.exclusion = "replied_elsewhere";
  }
  return assessed;
}

export async function ownAddressOf(gmail: gmail_v1.Gmail): Promise<string> {
  const profile = await gmail.users.getProfile({ userId: "me" });
  const address = profile.data.emailAddress?.trim().toLowerCase();
  if (!address) {
    throw new Error("Gmail profile did not return an email address.");
  }
  return address;
}

export async function classifySalesPitch(
  gmail: gmail_v1.Gmail,
  threadId: string,
): Promise<PitchClassification | undefined> {
  const thread = await gmail.users.threads.get({
    userId: "me",
    id: threadId,
    format: "full",
  });
  const lines = (thread.data.messages ?? [])
    .filter((message) => !message.labelIds?.includes("DRAFT"))
    .sort((left, right) => Number(left.internalDate ?? 0) - Number(right.internalDate ?? 0))
    .map((message) => ({
      from: messageHeader(message, "From"),
      subject: redactEmailCodes(messageHeader(message, "Subject")),
      body: message.payload ? redactEmailCodes(plainTextBody(message.payload), messageHeader(message, "Subject")) : "",
    }));
  const result = await completeBackground({
    role: JOB.followupPitch,
    task: "sequence",
    system: { cacheable: PITCH_SYSTEM },
    messages: [{ role: "user", content: pitchClassifierInput(lines) }],
    tools: [],
    jsonSchema: PITCH_SCHEMA,
    maxTokens: 200,
    cacheTtl: "5m",
  });
  return parsePitchClassification(result.textParts.join(""));
}

async function listSentThreadIds(
  gmail: gmail_v1.Gmail,
  query: string,
): Promise<string[]> {
  const threadIds = new Set<string>();
  let pageToken: string | undefined;
  do {
    const response = await gmail.users.messages.list({
      userId: "me",
      q: query,
      maxResults: 500,
      pageToken,
    });
    for (const message of response.data.messages ?? []) {
      if (message.threadId) {
        threadIds.add(message.threadId);
      }
    }
    pageToken = response.data.nextPageToken ?? undefined;
  } while (pageToken);
  return [...threadIds];
}

/** Reads Gmail and the model, and writes nothing. Passing classifyExcluded also
 *  asks the model about excluded external threads, so a report can show what
 *  the exclusions removed. */
export async function detectPitches(options: {
  lookbackDays: number;
  classifyExcluded?: boolean;
  useScanCache?: boolean;
}): Promise<PitchDetectionRow[]> {
  const { gmail } = await workGmail();
  const ownAddress = await ownAddressOf(gmail);
  const selfAddresses = await loadFollowupSelfAddresses();
  const threadIds = await listSentThreadIds(
    gmail,
    `in:sent newer_than:${options.lookbackDays}d`,
  );
  const rows: PitchDetectionRow[] = [];
  for (const threadId of threadIds) {
    const assessed = await assessLive(gmail, threadId, selfAddresses, ownAddress);
    if (!assessed) {
      continue;
    }
    let classification: PitchClassification | null = null;
    const cached = options.useScanCache
      ? getSalesPitchScan(assessed.latestSentId)
      : undefined;
    const wanted =
      !assessed.exclusion ||
      (options.classifyExcluded && !UNCLASSIFIABLE_EXCLUSIONS.has(assessed.exclusion));
    if (cached) {
      classification = {
        is_sales_pitch: cached.is_sales_pitch === 1,
        confidence: cached.confidence,
        reason: cached.reason,
      };
    } else if (wanted) {
      try {
        classification = (await classifySalesPitch(gmail, threadId)) ?? null;
      } catch (error) {
        const errorType = error instanceof Error ? error.name : "UnknownError";
        console.error(`Sequence classifier failed (${errorType}); thread=${threadId}`);
      }
    }
    rows.push({ ...assessed, classification });
  }
  return rows;
}

/** Which command a card shows: the message that set its settings. A detection card
 *  has none. Start enrols only while the row still holds that card's settings.
 *  A card changed since, or one an older release would enrol without all it shows, carries
 *  the row's revision too: that release doesn't know such a button and ignores the tap. */
function cardVersion(row: SalesSequenceRecord): string | undefined {
  const message = row.command_key ? /^msg:-?\d+:(\d+)$/.exec(row.command_key)?.[1] ?? row.command_key : undefined;
  return row.revision > 1 || row.plan_version === 2 ? `${message ?? "0"}:${row.revision}` : message;
}

/** Attached to a draft that hasn't been seen to go out. */
export function waitsForDraft(row: SalesSequenceRecord): boolean {
  return row.draft_id !== null && row.thread_id === draftThreadId(row.draft_id);
}

/** Every button carries the card's version, so No and Never, like Start, act only on the
 *  settings this card shows. */
function pitchCardKeyboard(id: number, version?: string): InlineKeyboard {
  const button = (action: "start" | "no" | "never"): string => version ? `seq:${action}:${id}:${version}` : `seq:${action}:${id}`;
  return new InlineKeyboard()
    .text("Start", button("start"))
    .text("No", button("no"))
    .row()
    .text("Never for this person", button("never"));
}

/** Whether a No or Never tap came from the card that shows the row as it is now: its version
 *  is the row's, as for Start. A card posted before those buttons carried one has none: it is
 *  current only for a row that has no version (a detection card never changed), or when it
 *  is the card on record, the one posted last. Changing the settings clears that record. */
function declineIsCurrent(row: SalesSequenceRecord, version: string | undefined, cardMessageId: number | undefined): boolean {
  const expected = cardVersion(row);
  if (version !== undefined || expected === undefined) return version === expected;
  return cardMessageId !== undefined && cardMessageId === row.card_message_id;
}

type CardResult = "posted" | "refused" | "unconfirmed";

async function sendPitchCard(api: Api, row: SalesSequenceRecord, cardText?: string): Promise<CardResult> {
  if (!waitsForDraft(row) && !hasOriginalOutreach(row.original_message_id)) {
    console.log(`Sequence ${row.id}: no original sent message; card not sent`);
    return "refused";
  }
  const text = cardText ?? pitchCardText({
    name: row.prospect_name,
    email: row.prospect_email,
    company: row.prospect_company,
    subject: row.subject,
    manualFollowups: row.manual_followups,
  });
  return postSequenceCard(row, { text, keyboard: pitchCardKeyboard(row.id, cardVersion(row)), name: "Start card" }, api);
}

/** One of a sequence's cards. The card is its own announcement, so code adds no line for it. */
export async function postSequenceCard(
  row: SalesSequenceRecord,
  card: { text: string; keyboard: InlineKeyboard; name: "Start card" | "approval card" },
  explicitApi?: Api,
): Promise<CardResult> {
  const api = cardApi(explicitApi);
  const { text, keyboard, name } = card;
  try {
    const acknowledged = emailCardAcknowledgement(`sequence:${row.id}`,
      `${name[0]!.toUpperCase()}${name.slice(1)} posted for ${oneLine(prospectLabel(row))}. Waiting for your tap.`,
      undefined, undefined, { shown: false });
    // The card shows the row at this revision. It may be posted later, after a voice note,
    // or after a slow send: by then a newer card may be on record, and keeps its place.
    const revision = row.revision;
    const onPosted = (messageId: number): void => {
      acknowledged(messageId);
      if (!setSalesSequenceCardMessage(row.id, messageId, revision)) {
        console.log(`Sequence ${row.id}: card ${messageId} posted for revision ${revision}, since replaced; not recorded`);
      }
    };
    if (
      holdForVoiceNote({
        text,
        caption: shortCardText(text),
        keyboard,
        onPosted,
        emailCard: { account: "work", sequenceId: row.id, threadId: row.thread_id, recipient: row.prospect_email },
      })
    ) {
      return "posted";
    }
    const message = await emailProviderWrite(() => api.sendMessage(config.ownerTelegramId, text, { reply_markup: keyboard }), {
      rejected: `Telegram rejected the ${name}. ${name === "Start card" ? "No sequence was enrolled." : "The sequence stays paused."}`,
      unconfirmed: `Telegram didn't confirm the ${name}. Check Telegram before requesting another card.`,
      evidence: { account: "work", sequenceId: row.id, threadId: row.thread_id, recipient: row.prospect_email },
    });
    onPosted(message.message_id);
    return "posted";
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Sequence card failed (${errorType}); sequence=${row.id}`);
    return error instanceof EmailOperationError && error.reason === "write_unconfirmed" ? "unconfirmed" : "refused";
  }
}

/** Finds new pitches and offers one card each. Creates no active sequence. */
export async function runSequenceDetection(api: Api): Promise<number> {
  if (!config.sequenceDetectionEnabled) return 0;

  const rows = await detectPitches({
    lookbackDays: DETECT_LOOKBACK_DAYS,
    useScanCache: true,
  });
  let offered = 0;
  for (const row of rows) {
    if (!row.classification) {
      continue;
    }
    recordSalesPitchScan({
      messageId: row.latestSentId,
      threadId: row.threadId,
      isSalesPitch: row.classification.is_sales_pitch,
      confidence: row.classification.confidence,
      reason: row.classification.reason,
    });
    if (
      row.exclusion ||
      !row.prospect ||
      !row.classification.is_sales_pitch ||
      row.classification.confidence < config.sequencePitchMinConfidence
    ) {
      continue;
    }
    const domain = domainOf(row.prospect.email);
    const company = companyFromDomain(domain, PERSONAL_DOMAINS);
    const proposed = createProposedSalesSequence({
      threadId: row.threadId,
      prospectEmail: row.prospect.email,
      prospectDomain: domain,
      prospectKey: prospectKey(row.prospect.email),
      prospectName: row.prospect.name,
      prospectCompany: company,
      subject: row.subject,
      originalMessageId: row.latestSentId,
      originalSentAt: row.sentAt.toISOString(),
      manualFollowups: row.facts.manualFollowups,
      classifierConfidence: row.classification.confidence,
      classifierReason: row.classification.reason,
    });
    if (!proposed) {
      continue;
    }
    const posted = await sendPitchCard(api, proposed);
    if (posted === "posted") {
      offered += 1;
    } else if (posted === "refused") {
      deleteProposedSalesSequence(proposed.id);
    }
  }
  console.log(`Sequence detection: threads=${rows.length} offered=${offered}`);
  return offered;
}

function formatFirstStep(at: Date): string {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: TIME_ZONE,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(at);
}

function prospectLabel(row: {
  prospect_name: string;
  prospect_email: string;
}): string {
  return prospectDisplay(row.prospect_name, row.prospect_email);
}

function switchedOffNote(): string {
  return config.sequencesEnabled
    ? ""
    : " Sending is switched off (SEQUENCES_ENABLED), so nothing goes out until it's on.";
}

function startedText(
  row: SalesSequenceRecord,
  firstAt: Date,
  manualFollowups: number,
  zone?: { zone: string; source: string },
): string {
  const scope =
    manualFollowups > 0
      ? `Started follow-ups for ${prospectLabel(row)} ('${row.subject}'): up to ${SEQUENCE_STEPS - manualFollowups} more.`
      : `Started a 4-step sequence for ${prospectLabel(row)} ('${row.subject}').`;
  const name = row.prospect_name.trim().split(/\s+/)[0] || row.prospect_email;
  const fallback = zone?.source === "fallback";
  const where = !zone
    ? ""
    : fallback
      ? ` Time zone: ${zoneDisplay(zone.zone, zone.source)}. If you know where they are, tell me, e.g. "${name} is in New York".`
      : ` Their time zone: ${zoneDisplay(zone.zone, zone.source)}. If that's wrong, tell me, e.g. "${name} is in New York".`;
  const hours = fallback ? `${zoneLabel(zone.zone)} time` : "their time";
  return `${scope} First follow-up goes out Mon-Fri 9am-5pm ${hours}, from ${formatFirstStep(firstAt)} IST.${where}${switchedOffNote()}`;
}

export async function handleSequenceCallback(ctx: Context): Promise<void> {
  const match = /^seq:(start|no|never):(\d+)(?::(\d+(?::\d+)?))?$/.exec(ctx.callbackQuery?.data ?? "");
  if (!match) {
    await ctx.answerCallbackQuery().catch(() => undefined);
    return;
  }
  const action = match[1]!;
  const id = Number(match[2]);
  await ctx.answerCallbackQuery().catch(() => undefined);
  const row = getSalesSequence(id);
  if (!row || row.status !== "proposed") {
    await ctx.editMessageReplyMarkup().catch(() => undefined);
    return;
  }
  const finish = async (text: string): Promise<void> => {
    await ctx.editMessageText(text, { reply_markup: undefined }).catch(async () => {
      await ctx.reply(text);
    });
  };

  if (action === "no" || action === "never") {
    // An older card declines nothing: neither the settings that replaced it nor the person.
    // The decline is written at the revision checked here, or not at all.
    const outOfDate = `This card is out of date: a newer card for ${prospectLabel(row)} replaced it, so nothing was changed. Use the newest card.`;
    if (!declineIsCurrent(row, match[3], ctx.callbackQuery?.message?.message_id)) {
      console.log(`Sequence ${id}: ${action} from an out-of-date card refused`);
      await finish(outOfDate);
      return;
    }
    const declined = declineProposedSalesSequence(id, action === "no"
      ? { revision: row.revision, reason: SALES_SEQUENCE_DECLINED }
      : { revision: row.revision, reason: "do_not_contact", doNotContact: { email: row.prospect_email, reason: "owner_card" } });
    if (!declined) {
      const now = getSalesSequence(id);
      if (now?.status === "proposed") await finish(outOfDate);
      else await ctx.editMessageReplyMarkup().catch(() => undefined);
      return;
    }
    await finish(action === "no"
      ? `No sequence for ${prospectLabel(row)}.`
      : `Never again: ${prospectLabel(row)} is marked do-not-contact.`);
    return;
  }

  // Each Start is bound to its own card: once a newer card replaced the settings, an
  // older card can't enrol them.
  if (match[3] !== cardVersion(row)) {
    await finish(`This card is out of date: a newer card for ${prospectLabel(row)} replaced it. Tap Start on the newest card.`);
    return;
  }
  // Follow-ups on a draft: his tap approves them, and they begin once he has sent it.
  if (row.draft_id !== null) {
    let settled: DraftSettlement;
    try {
      settled = await settleDraft((await workGmail()).gmail, row);
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`Sequence ${id}: draft check failed (${errorType})`);
      settled = { state: "missing" };
    }
    if (settled.state === "missing") {
      await ctx.reply("I couldn't find that draft in Gmail, so nothing started. Tap Start again.");
      return;
    }
    if (settled.state === "changed") {
      await finish(OUT_OF_DATE(row));
      return;
    }
    if (settled.state === "closed") {
      await finish(`Not started for ${prospectLabel(row)}: ${settled.why}.`);
      return;
    }
    if (settled.state === "unsent") {
      if (!approveWaitingSalesSequence(id, row.revision, new Date().toISOString())) {
        const now = getSalesSequence(id);
        if (now?.status === "proposed" && now.revision !== row.revision) await finish(OUT_OF_DATE(row));
        else await ctx.editMessageReplyMarkup().catch(() => undefined);
        return;
      }
      console.log(`Sequence ${id}: approved, waiting for its draft`);
      await finish(
        `Approved: ${followupCount(row.total_steps - row.manual_followups)} to ${prospectLabel(row)}. They begin once you send '${row.subject}'. That email still needs its own Send tap.${switchedOffNote()}`,
      );
      return;
    }
  }
  // A command card enrols exactly what it showed; a detection card, the standard 4. Both at
  // the revision this card was checked against above, or not at all.
  const outcome = await enrolProposed(id, enrolPlanOf(row));
  if (!outcome.ok) {
    if (outcome.reason === "changed") {
      await finish(OUT_OF_DATE(row));
      return;
    }
    if (outcome.reason === "check_failed") {
      await ctx.reply("I couldn't check that thread, so nothing started. Tap Start again.");
      return;
    }
    if (outcome.reason === "excluded") {
      await finish(`Not started for ${prospectLabel(row)}: ${EXCLUSION_LABELS[outcome.exclusion]}.`);
      return;
    }
    await ctx.editMessageReplyMarkup().catch(() => undefined);
    return;
  }
  await finish(
    row.command_key !== null || row.plan !== null
      ? commandStartedText(outcome.row)
      : startedText(row, outcome.firstAt, outcome.manualFollowups, outcome.zone),
  );
}

function OUT_OF_DATE(row: SalesSequenceRecord): string {
  return `This card is out of date: the follow-ups to ${prospectLabel(row)} were changed while I was checking. Tap Start on the newest card.`;
}

/** What is being enrolled, and the revision that was approved. A detection card's Start sets
 *  no settings: 4 steps, the default gap and the ask in his email. */
interface EnrolPlan {
  /** The card's revision for a tap, the row's when his command started. */
  revision: number;
  /** Approved earlier on a draft: the approval has to stand when it activates. */
  requireApproval?: boolean;
  settings?: SequenceSettings;
  commandKey?: string | null;
}

/** What a card's Start enrols: exactly what the card showed, at that revision. */
function enrolPlanOf(row: SalesSequenceRecord): EnrolPlan {
  return {
    revision: row.revision,
    ...(row.command_key !== null || row.plan !== null ? { settings: settingsOf(row), commandKey: row.command_key } : {}),
  };
}

type EnrolOutcome =
  | {
      ok: true;
      row: SalesSequenceRecord;
      firstAt: Date;
      manualFollowups: number;
      zone?: { zone: string; source: string };
    }
  | { ok: false; reason: "check_failed" | "not_proposed" | "too_many" | "changed" }
  | { ok: false; reason: "excluded"; exclusion: PitchExclusion };

/** The one way a proposed row becomes active, for the Start tap, a command and an approved
 *  draft alike: the live thread is read again and every exclusion checked, right now. Only the
 *  approved revision activates, in the same write that activates it. */
async function enrolProposed(id: number, { revision, requireApproval = false, settings, commandKey }: EnrolPlan): Promise<EnrolOutcome> {
  const row = getSalesSequence(id);
  if (!row || row.status !== "proposed" || waitsForDraft(row)) {
    return { ok: false, reason: "not_proposed" };
  }
  if (row.revision !== revision || (requireApproval && !row.approved_at)) {
    return { ok: false, reason: "changed" };
  }
  let assessed: ThreadAssessment | undefined;
  let account: LoadedGoogleAccount;
  let liveGmail: gmail_v1.Gmail;
  let ownAddress: string;
  let selfAddresses: Set<string>;
  try {
    ({ account, gmail: liveGmail } = await workGmail());
    ownAddress = await ownAddressOf(liveGmail);
    selfAddresses = await loadFollowupSelfAddresses();
    assessed = await assessLive(liveGmail, row.thread_id, selfAddresses, ownAddress, {
      ignoreSequence: (other) => other.id === id,
      requested: settings !== undefined,
      // Only a Start card that named the partner sets this.
      partnerNamed: row.partner_ok === 1,
    });
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Sequence ${id}: start check failed (${errorType})`);
    return { ok: false, reason: "check_failed" };
  }
  const live = assessed?.prospect;
  if (!assessed || assessed.exclusion || !live || prospectKey(live.email) !== row.prospect_key) {
    const reason = !assessed ? "calendar_or_automated" : assessed.exclusion ?? "recipient_mismatch";
    // Closed only as it was checked: if he changed it meanwhile, his newer card stands.
    if (!stopProposedSalesSequence(id, `excluded:${reason}`, revision)) return { ok: false, reason: "changed" };
    return { ok: false, reason: "excluded", exclusion: reason };
  }
  const now = new Date();
  // Never before the email it follows, so his own email never reads as a later send.
  const enrolledAt = new Date(Math.max(now.getTime(), assessed.sentAt.getTime() + 1000));
  const manualFollowups = assessed.facts.manualFollowups;
  const firstAt = firstStepAt(assessed.sentAt, settings ? gapOf(settings, 1, config.sequenceStepDays) : config.sequenceStepDays, now);
  const team = ownTeamCc(assessed.facts.cc, selfAddresses, ownAddress);
  const steps = settings?.steps.map((step, index) => ({
    gapDays: step.days, brief: step.brief, text: step.text, cc: ccForFollowup(settings, index + 1, team),
  }));
  const stepOneCc = steps ? steps[0]!.cc : team;
  // An older release would drop his content, refuse the partner, or refuse a Cc on any step
  // but the first, so it must hold these instead.
  const planVersion = settings && (needsThisRelease(settings) || row.partner_ok === 1 ||
    (settings.cc === "first" && manualFollowups > 0 && stepOneCc.length > 0)) ? 2 : 1;
  requireWritableEmailTurn();
  noteEmailTarget("start_sequence", {
    account: account.id, to: [row.prospect_email], cc: stepOneCc, thread_id: row.thread_id,
    email_id: row.original_message_id, subject: row.subject, intent: "enroll",
  });
  let activated: boolean;
  try {
    activated = activateSalesSequence(id, {
      revision,
      requireApproval,
      nextStepAt: firstAt.toISOString(),
      enrolledAt: enrolledAt.toISOString(),
      manualFollowups,
      stepOneCc,
      steps,
      planVersion,
      plan: settings ? planJson(settings, { ...planFacts(row), team }) : null,
      baseline: { messageId: assessed.latestSentId, sentAt: assessed.sentAt.toISOString(), subject: assessed.subject },
      ccFirstOnly: settings ? settings.cc !== "all" : undefined,
      followups: settings?.followups,
      stepDays: settings?.gapDays ?? null,
      cta: settings?.cta ?? null,
      objective: settings?.objective ?? null,
      commandKey: commandKey ?? null,
    });
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Sequence ${id}: not activated (${errorType})`);
    return { ok: false, reason: "too_many" };
  }
  if (!activated) {
    return { ok: false, reason: getSalesSequence(id)?.status === "proposed" ? "changed" : "not_proposed" };
  }
  console.log(`Sequence ${id}: status -> active revision=${revision}`);
  const activatedRow = getSalesSequence(id)!;
  recordEmailOutcome(`sequence:enrolled:${id}:${activatedRow.enrolled_at ?? enrolledAt.toISOString()}`,
    `Started ${activatedRow.total_steps - activatedRow.manual_followups} follow-ups to ${oneLine(prospectLabel(activatedRow))}.`,
    undefined, undefined, { shown: false });
  let zone: { zone: string; source: string } | undefined;
  try {
    zone = await resolveProspectTimezone(liveGmail, row);
    if (!setSalesSequenceTimezone(id, zone.zone, zone.source)) {
      zone = undefined; // he set it meanwhile: the row holds his zone, not this one
    }
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Sequence ${id}: timezone lookup failed (${errorType}); retried before the first send`);
  }
  return {
    ok: true,
    row: getSalesSequence(id)!,
    firstAt,
    manualFollowups,
    zone,
  };
}

/** The draft as last seen unsent. It is how the email the draft became is recognised when he
 *  sends it from Gmail himself: its own message, or the one email on its thread sent since
 *  then that is still the draft as seen. Never a subject or the newest email alone. */
interface DraftSighting {
  messageId: string;
  threadId: string;
  at: string;
  subject: string;
  /** His words in the draft (hisWords): their length and SHA-256. */
  bodyLength: number;
  bodyHash: string;
}

/** Where the email a sequence waits for is now. */
type DraftLocation =
  | { state: "unsent"; to: string; cc: string; subject: string; seen: DraftSighting | null }
  | { state: "sent"; messageId: string }
  | { state: "discarded" }
  | { state: "missing" }
  /** Something went out, but not anything that is surely that draft. */
  | { state: "unconfirmed"; why: string };

/** Gmail's clock and the phone's can differ a little. */
const CLOCK_MARGIN_MS = 2 * 60 * 1000;

function plainWords(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Gmail's line above the quoted thread of a reply: "On <date>, <who> <address> wrote:". */
const QUOTE_ATTRIBUTION = /^On\s[\s\S]*<[^<>\s]+@[^<>\s]+>[\s\S]*\swrote:$/;

/** The lines above the quoted thread Gmail puts at the end of a reply. It is recognised only
 *  by its shape: the attribution line, which Gmail may wrap over up to three lines, then
 *  nothing but quoted (">") and blank lines to the end. */
function withoutQuotedReply(lines: readonly string[]): string[] | undefined {
  let start = lines.length;
  while (start > 0 && (lines[start - 1]!.trim() === "" || lines[start - 1]!.trimStart().startsWith(">"))) start -= 1;
  if (!lines.slice(start).some((line) => line.trimStart().startsWith(">"))) return undefined;
  for (let top = start - 1; top >= Math.max(0, start - 3) && lines[top]!.trim() !== ""; top -= 1) {
    // Gmail may break the line inside the address, just after "<".
    const attribution = lines.slice(top, start).map((line) => line.trim()).join(" ").replace(/<\s+/g, "<").replace(/\s+>/g, ">");
    if (QUOTE_ATTRIBUTION.test(attribution)) return lines.slice(0, top);
  }
  return undefined;
}

/** The lines above his own Gmail signature at the end, and above its "-- " line if it has one.
 *  Only that exact signature: other text at the end stays. */
function withoutSignature(lines: readonly string[], signature: string): string[] | undefined {
  const wanted = plainWords(signature);
  if (!wanted) return undefined;
  let end = lines.length;
  while (end > 0 && lines[end - 1]!.trim() === "") end -= 1;
  for (let start = end - 1; start >= 0; start -= 1) {
    const tail = plainWords(lines.slice(start, end).join(" "));
    if (tail.length > wanted.length) return undefined;
    if (tail !== wanted) continue;
    let cut = start;
    while (cut > 0 && lines[cut - 1]!.trim() === "") cut -= 1;
    if (cut > 0 && lines[cut - 1]!.trim() === "--") cut -= 1;
    return lines.slice(0, cut);
  }
  return undefined;
}

/** His words in an email: its text with only what Gmail reliably adds at the end taken off,
 *  the quoted thread and his own signature, in either order. Anything else he or anyone wrote
 *  stays, so a draft and its sent email match only when his words are the same. */
function hisWords(message: gmail_v1.Schema$Message, signature: string | null): string {
  let lines = (message.payload ? plainTextBody(message.payload) : "").replace(/\r\n?/g, "\n").split("\n");
  for (let pass = 0; pass < 4; pass += 1) {
    const next = withoutQuotedReply(lines) ?? (signature ? withoutSignature(lines, signature) : undefined);
    if (!next) break;
    lines = next;
  }
  return plainWords(lines.join("\n"));
}

/** His work signature as text, as Gmail adds it. None known: only the quoted thread comes off. */
async function workSignature(): Promise<string | null> {
  const html = await signatureHtmlFor((await workGmail()).account);
  return html ? signaturePlainText(html) || null : null;
}

function sightingOf(message: gmail_v1.Schema$Message | undefined, at: Date, signature: string | null): DraftSighting | null {
  if (!message?.id || !message.threadId) return null;
  const body = hisWords(message, signature);
  return {
    messageId: message.id, threadId: message.threadId, at: at.toISOString(),
    subject: plainWords(messageHeader(message, "Subject")).toLowerCase(), bodyLength: body.length, bodyHash: digest(body),
  };
}

function sightingIn(row: SalesSequenceRecord): DraftSighting | null {
  if (!row.draft_seen) return null;
  try {
    const seen = JSON.parse(row.draft_seen) as Partial<DraftSighting>;
    return typeof seen.messageId === "string" && typeof seen.threadId === "string" && typeof seen.at === "string" &&
      typeof seen.subject === "string" && typeof seen.bodyLength === "number" && typeof seen.bodyHash === "string"
      ? seen as DraftSighting
      : null;
  } catch {
    return null;
  }
}

/** Same subject and exactly the same words of his. Gmail's quoted thread and his signature
 *  may be added; any other text, added or changed, means it isn't surely the draft. */
function isDraftAsSeen(message: gmail_v1.Schema$Message, seen: DraftSighting, signature: string | null): boolean {
  if (seen.bodyLength === 0 || plainWords(messageHeader(message, "Subject")).toLowerCase() !== seen.subject) return false;
  const body = hisWords(message, signature);
  return body.length === seen.bodyLength && digest(body) === seen.bodyHash;
}

/** The email a draft he sent from Gmail became, recognised only by its identity. */
async function sentFromGmail(gmail: gmail_v1.Gmail, seen: DraftSighting | null, prospect: string): Promise<DraftLocation> {
  if (!seen) return { state: "missing" };
  // The draft's own message, now sent.
  try {
    const { data } = await gmail.users.messages.get({ userId: "me", id: seen.messageId, format: "minimal" });
    if (data.labelIds?.includes("SENT") && !data.labelIds.includes("DRAFT")) return { state: "sent", messageId: seen.messageId };
  } catch (error) {
    if (!isGoogleNotFound(error)) throw error;
  }
  // Else its thread: what he sent the prospect there since the draft was last seen unsent.
  let thread: gmail_v1.Schema$Thread;
  try {
    thread = (await gmail.users.threads.get({ userId: "me", id: seen.threadId, format: "full" })).data;
  } catch (error) {
    if (isGoogleNotFound(error)) return { state: "missing" };
    throw error;
  }
  const since = new Date(seen.at).getTime() - CLOCK_MARGIN_MS;
  const sent = (thread.messages ?? []).filter((message) =>
    message.id && message.labelIds?.includes("SENT") && !message.labelIds.includes("DRAFT") &&
    Number(message.internalDate ?? 0) >= since &&
    parseAddressList(messageHeader(message, "To")).some(({ email }) => email === prospect));
  if (sent.length === 0) return { state: "missing" };
  const signature = await workSignature();
  const same = sent.filter((message) => isDraftAsSeen(message, seen, signature));
  if (same.length === 1) return { state: "sent", messageId: same[0]!.id! };
  return {
    state: "unconfirmed",
    why: same.length > 1
      ? "more than one email you sent on that thread matches the draft, so I can't tell which one they are for"
      : "the email you sent on that thread isn't the draft as I last saw it, so I can't be sure it's the one you approved them for",
  };
}

/** Reads only. Aadi's own record of the send comes first, then the draft in Gmail, then, for
 *  one he sent from Gmail himself, the email it became, recognised by its identity. */
async function locateDraft(
  gmail: gmail_v1.Gmail,
  draftId: string,
  sentByHand?: { seen: DraftSighting | null; prospect: string },
): Promise<DraftLocation> {
  const action = latestDraftAction(draftId, "work");
  const recorded = action?.status === "sent"
    ? action.sent_message_id
    : getCommandSendByKey(`draftnow:work:${draftId}`)?.sent_message_id;
  if (recorded && recorded !== "unknown") return { state: "sent", messageId: recorded };
  try {
    const { draft } = await resolveGmailDraft(draftId, "work");
    const header = (name: string): string => draft.message ? messageHeader(draft.message, name) : "";
    return {
      state: "unsent", to: header("To"), cc: header("Cc"), subject: header("Subject").trim() || "(no subject)",
      seen: sightingOf(draft.message, new Date(), await workSignature()),
    };
  } catch (error) {
    if (!(error instanceof GmailDraftNotFoundError)) throw error;
  }
  if (action?.status === "discarded") return { state: "discarded" };
  return sentByHand ? sentFromGmail(gmail, sentByHand.seen, sentByHand.prospect) : { state: "missing" };
}

type DraftSettlement = { state: "unsent" | "sent" | "missing" | "changed" } | { state: "closed"; why: string };

/** Brings a sequence attached to a draft up to date with it, at the revision read: if he
 *  changed it meanwhile, nothing is written and it is read again. Once the email is out, the
 *  sequence follows that email; if it now goes to someone else, the sequence closes. */
async function settleDraft(gmail: gmail_v1.Gmail, row: SalesSequenceRecord): Promise<DraftSettlement> {
  if (!waitsForDraft(row)) return { state: "sent" };
  const close = (reason: string, why: string): DraftSettlement => {
    if (!stopProposedSalesSequence(row.id, reason, row.revision)) return { state: "changed" };
    console.log(`Sequence ${row.id}: closed reason=${reason}`);
    return { state: "closed", why };
  };
  const selfAddresses = await loadFollowupSelfAddresses();
  const stillTheirs = (toHeader: string): boolean =>
    soleProspect({ to: parseAddressList(toHeader) }, { selfAddresses })?.email === row.prospect_email;
  const found = await locateDraft(gmail, row.draft_id!, { seen: sightingIn(row), prospect: row.prospect_email });
  if (found.state === "missing") return { state: "missing" };
  if (found.state === "discarded") return close("draft_discarded", "the draft was discarded");
  if (found.state === "unconfirmed") return close("draft_unconfirmed", found.why);
  if (found.state === "unsent") {
    if (found.to.trim() && !stillTheirs(found.to)) {
      return close("draft_recipient_changed", "the draft is addressed to someone else now");
    }
    if (found.seen) noteSalesSequenceDraftSeen(row.id, row.draft_id!, JSON.stringify(found.seen));
    return { state: "unsent" };
  }
  const { data: message } = await gmail.users.messages.get({ userId: "me", id: found.messageId, format: "metadata" });
  if (!message.threadId || !stillTheirs(messageHeader(message, "To"))) {
    return close("draft_recipient_changed", "the email went to someone else");
  }
  const bound = bindSalesSequenceToSentEmail(row.id, {
    draftId: row.draft_id!, revision: row.revision,
    threadId: message.threadId, messageId: found.messageId,
    sentAt: new Date(Number(message.internalDate ?? 0)).toISOString(),
    subject: messageHeader(message, "Subject").trim() || "(no subject)",
  });
  if (bound === "changed") return { state: "changed" };
  return bound === "bound" ? { state: "sent" } : close("thread_in_sequence", EXCLUSION_LABELS.in_sequence);
}

/** SQLite's CURRENT_TIMESTAMP is UTC with no zone on it. */
function utcTime(stamp: string): number {
  return new Date(`${stamp.replace(" ", "T")}Z`).getTime();
}

const draftMissingSince = new Map<number, number>();

/** The approved sequences whose draft has gone out begin here, on the runner's tick. Returns
 *  what he has to know: the ones he approved that won't begin, and why. */
export async function startSentDraftSequences(gmail: gmail_v1.Gmail, now: Date): Promise<string[]> {
  const notices: string[] = [];
  for (const row of listDraftSalesSequences()) {
    const wontStart = (why: string): void => {
      if (row.approved_at) notices.push(`Follow-ups to ${prospectLabel(row)} won't start: ${why}.`);
    };
    try {
      const settled = await settleDraft(gmail, row);
      if (settled.state !== "missing") draftMissingSince.delete(row.id);
      // He changed it while it was being read: the next tick reads it again.
      if (settled.state === "changed") continue;
      if (settled.state === "closed") {
        wontStart(settled.why);
        continue;
      }
      if (settled.state === "missing") {
        const since = draftMissingSince.get(row.id) ?? now.getTime();
        draftMissingSince.set(row.id, since);
        if (now.getTime() - since >= DRAFT_MISSING_MS) {
          draftMissingSince.delete(row.id);
          if (stopProposedSalesSequence(row.id, "draft_missing", row.revision)) {
            wontStart(`the draft '${row.subject}' is gone, and I found no sent email I can be sure it became`);
          }
        }
        continue;
      }
      if (settled.state === "unsent") {
        const since = row.approved_at ? new Date(row.approved_at).getTime() : utcTime(row.created_at);
        if (now.getTime() - since >= DRAFT_WAIT_DAYS * DAY_MS && stopProposedSalesSequence(row.id, "draft_unsent", row.revision)) {
          wontStart(`the draft '${row.subject}' was still unsent after ${DRAFT_WAIT_DAYS} days`);
        }
        continue;
      }
      // Only what his Start tap approved, at the revision it approved, and only while that
      // approval stands: a change after it needs a new tap.
      const approved = getSalesSequence(row.id);
      if (!approved?.approved_at) continue;
      const outcome = await enrolProposed(row.id, { ...enrolPlanOf(approved), requireApproval: true });
      if (outcome.ok || outcome.reason === "check_failed" || outcome.reason === "not_proposed" || outcome.reason === "changed") continue;
      if (outcome.reason === "too_many" && !stopProposedSalesSequence(row.id, "too_many", approved.revision)) continue;
      wontStart(outcome.reason === "excluded" ? EXCLUSION_LABELS[outcome.exclusion] : "that thread has reached its follow-up limit");
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`Sequence ${row.id}: draft check failed (${errorType}); tried again next tick`);
    }
  }
  return notices;
}

function revivable(row: SalesSequenceRecord): boolean {
  return (
    row.status === "proposed" ||
    (row.status === "stopped" &&
      row.steps_sent === 0 &&
      row.stop_reason === SALES_SEQUENCE_DECLINED)
  );
}

type CommandTurn = Pick<ToolTurn, "confirmation" | "userText" | "ownTurn" | "modelCalled">;
type Mailbox = Pick<ParsedMailbox, "name" | "email">;
type SendState = "pending" | "failed" | "unconfirmed" | "scheduled" | "sent";

const WHO = "Who is the prospect?";
const UNKNOWN_EMAIL = "Not started: reply to a message about a sent email, or name the prospect.";
const SEND_STATE_TEXT: Record<Exclude<SendState, "sent">, string> = {
  pending: "Not started yet: the email has not gone out.",
  failed: "No follow-ups started: the email didn't go out.",
  unconfirmed: "No follow-ups started: Gmail didn't confirm the email went out.",
  scheduled: "No follow-ups started: the email is scheduled. Start them once it goes out.",
};

export interface SequenceArguments extends SettingsInput {
  prospect?: unknown;
  source?: unknown;
  draft_id?: unknown;
  preview?: unknown;
}

/** What a draft card keeps until its Send tap: the settings, and who he asked to send it to. */
interface DeferredSequence extends SequenceArguments {
  authorized_to: string[];
  /** He gave the address itself, not a name that led to it. */
  named_exactly: boolean;
}

interface SequenceRequest {
  prospect: string;
  source: "prospect" | "current_send" | "replied_email" | "draft";
  draftId?: string;
  preview: boolean;
  settings: SequenceSettings;
  adjustments: string[];
}

function sequenceRequest(values: SequenceArguments): SequenceRequest | string {
  const draftId = typeof values.draft_id === "string" ? values.draft_id.trim() : "";
  const { source = draftId ? "draft" : "prospect", preview = false } = values;
  if (source !== "prospect" && source !== "current_send" && source !== "replied_email" && source !== "draft") {
    return "Not started: choose a prospect, this turn's send, the replied-to email, or an unsent draft.";
  }
  if (typeof preview !== "boolean") {
    return "Not started: preview and cc_first_only must be true or false.";
  }
  const change = readSettings(values, "Not started");
  if (typeof change === "string") return change;
  const prospect = typeof values.prospect === "string" ? values.prospect.trim() : "";
  if (source === "prospect" && !prospect) return WHO;
  const settings = startSettings(change, "Not started");
  if (typeof settings === "string") return settings;
  return { prospect, source, ...(draftId ? { draftId } : {}), preview, settings, adjustments: change.adjustments };
}

type SequenceDecision = {
  action: "enroll" | "card";
  via: SequenceRequest["source"];
  person: string | null;
  draftId?: string;
  settings: SequenceSettings;
  reasons: string[];
};

function commandKeyOf(turn: CommandTurn): string | undefined {
  return turn.confirmation ? `msg:${turn.confirmation.chatId}:${turn.confirmation.messageId}` : undefined;
}

function dayAndTime(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(at);
}

/** Exactly what was set, worked out from the row, so a repeat reports the same. */
function commandStartedText(row: SalesSequenceRecord): string {
  const settings = settingsOf(row, listSalesSequenceSteps(row.id));
  const own = row.manual_followups > 0 ? ` (you've sent ${row.manual_followups} yourself)` : "";
  const first = nextSendWindow(new Date(salesSequenceDueAt(row) ?? Date.now()), row.prospect_timezone);
  const when = row.prospect_timezone
    ? `${dayAndTime(first, row.prospect_timezone)} ${zoneDisplay(row.prospect_timezone, row.prospect_timezone_source)}`
    : `${dayAndTime(first, TIME_ZONE)} IST, once their time zone is checked`;
  const plan = describeSettings(
    `Started ${followupCount(settings.followups, row.manual_followups > 0)} to ${prospectLabel(row)}${own}`,
    settings, config.sequenceStepDays,
  );
  const copied = settings.cc !== "first" || settings.ccPeople ? `${describeCc(settings)}. ` : "";
  const meetings = settings.stopOnMeeting ? "" : `${describeMeetingRule(settings)} `;
  return `${plan}${plan.includes("\n") ? "\n" : ". "}${copied}${meetings}First one goes ${when}.${switchedOffNote()}`;
}

interface SequenceSend {
  state: SendState;
  sentMessageId?: string;
  cardActionId?: number;
  account: string;
  /** Everyone he asked, in this turn, to send it to: the only people its follow-ups are for. */
  to: readonly ParsedMailbox[];
}

const turnSends = new Map<string, { send: SequenceSend; at: number }>();
const TURN_STATE_TTL_MS = 30 * 60_000;

export function recordSequenceSend(confirmation: NonNullable<CommandTurn["confirmation"]>, send: SequenceSend): void {
  const now = Date.now();
  for (const [key, entry] of turnSends) {
    if (now - entry.at > TURN_STATE_TTL_MS) turnSends.delete(key);
  }
  turnSends.set(commandKeyOf({ confirmation })!, { send, at: now });
}

function noSentEmailTo(who: string): string {
  return `Not started: I found no email to "${who}" in your work Sent mail from the last ${EXPLICIT_LOOKBACK_DAYS} days.`;
}

function whichPerson(asked: string, people: readonly Mailbox[]): string {
  const options = people.map((person) => `- ${prospectDisplay(person.name, person.email)}`);
  return `Not started: more than one person matches "${asked}". Which one?\n${options.join("\n")}`;
}

/** His sent emails whose own To line has someone this accepts, newest first. Gmail's to:
 *  search also returns mail a person was only copied on, so a search result never says who
 *  an email went to: only its To header does. */
async function sentAddressedTo(
  gmail: gmail_v1.Gmail,
  who: string,
  accepts: (mailbox: ParsedMailbox) => boolean,
  newestOnly = false,
): Promise<Array<{ id: string; threadId: string; at: number; subject: string; matched: ParsedMailbox[] }>> {
  const search = who.replace(/["\\\s]+/g, " ").trim();
  if (!search) return [];
  const listed = await gmail.users.messages.list({
    userId: "me",
    q: `in:sent newer_than:${EXPLICIT_LOOKBACK_DAYS}d to:"${search}"`,
    maxResults: SENT_SEARCH_LIMIT,
  });
  const ids = (listed.data.messages ?? []).map((message) => message.id).filter((id): id is string => Boolean(id));
  const found: Array<{ id: string; threadId: string; at: number; subject: string; matched: ParsedMailbox[] }> = [];
  // Gmail lists newest first, so the newest match is in the first batch that has one.
  for (let from = 0; from < ids.length && !(newestOnly && found.length > 0); from += SENT_READ_BATCH) {
    const batch = await Promise.all(ids.slice(from, from + SENT_READ_BATCH).map((id) =>
      gmail.users.messages.get({ userId: "me", id, format: "metadata", metadataHeaders: ["To", "Subject"] })));
    for (const { data: message } of batch) {
      const matched = parseAddressList(messageHeader(message, "To")).filter(accepts);
      if (matched.length > 0 && message.threadId && message.labelIds?.includes("SENT")) {
        found.push({
          id: message.id ?? "", threadId: message.threadId, at: Number(message.internalDate ?? 0),
          subject: messageHeader(message, "Subject"), matched,
        });
      }
    }
  }
  return found.sort((left, right) => right.at - left.at);
}

/** How his own request reads a thread: a card or a declined row on it is his to replace. */
function requestedThread(threadId: string, partnerNamed: boolean): AssessOptions {
  return {
    ignoreSequence: (row) => row.thread_id === threadId && revivable(row),
    requested: true,
    partnerNamed,
  };
}

/** The thread of his newest email to exactly this address. That email decides: if it can't
 *  be followed up, the caller says why, never an older one and never someone else's. */
async function newestThreadTo(
  gmail: gmail_v1.Gmail,
  address: string,
  selfAddresses: ReadonlySet<string>,
  ownAddress: string,
  partnerNamed: boolean,
): Promise<ThreadAssessment | undefined> {
  const [newest] = await sentAddressedTo(gmail, address, (mailbox) => mailbox.email === address, true);
  if (!newest) return undefined;
  return assessLive(gmail, newest.threadId, selfAddresses, ownAddress, requestedThread(newest.threadId, partnerNamed));
}

/** The Gmail message an Aadi message was about: a draft card that went out, or a
 *  "Sent to ..." note. */
function emailForTelegramMessage(
  telegramMessageId: number,
): { state: "sent"; sentMessageId: string; account: string } | { state: "unsent_draft"; draftId: string } | { state: "never_sent" | "unknown" } {
  const card = draftCardForTelegramMessage(telegramMessageId);
  if (card) {
    if (card.status === "pending") {
      return card.draft_id ? { state: "unsent_draft", draftId: card.draft_id } : { state: "unknown" };
    }
    if (card.status !== "sent") {
      return { state: "never_sent" };
    }
    return card.sent_message_id
      ? { state: "sent", sentMessageId: card.sent_message_id, account: card.google_account }
      : { state: "unknown" };
  }
  const sent = commandSendForTelegramMessage(telegramMessageId);
  if (sent?.status === "sent" && sent.sent_message_id) {
    return { state: "sent", sentMessageId: sent.sent_message_id, account: sent.account };
  }
  return { state: "unknown" };
}

/** How he already knows this address, when it belongs to a partner or an account. */
function knownParty(email: string): string | undefined {
  const account = decodedAccounts().find((item) => accountMatchesEmail(item, email));
  if (account?.relationship === "partner") return `they're at your partner ${account.name}`;
  if (account) return `they're in your accounts as ${account.name}${account.stage ? ` (${account.stage})` : ""}`;
  return domainInSet(domainOf(email), blockedAutoSendDomains()) ? "their company is one of your partners" : undefined;
}

/** The Start card, all from the row: whatever Start enrols is on it. */
async function sendCommandCard(api: Api, row: SalesSequenceRecord): ReturnType<typeof sendPitchCard> {
  const settings = settingsOf(row);
  const plan = describeSettings(followupCount(settings.followups), settings, config.sequenceStepDays);
  const leftOut = planFacts(row).leftOut ?? [];
  const party = row.partner_ok === 1 ? knownParty(row.prospect_email) : undefined;
  return sendPitchCard(api, row, [
    `Start follow-ups to ${prospectLabel(row)}? ${plan}${plan.includes("\n") ? "\n" : ". "}${describeCc(settings)}.`,
    describeMeetingRule(settings),
    party ? `Partner check: ${party}.` : "",
    leftOut.length > 0 ? `Left out: ${leftOut.join(", ")}. They were copied on your email, but the follow-ups won't copy them.` : "",
    waitsForDraft(row)
      ? `Your email '${row.subject}' is still an unsent draft. Start approves only the follow-ups: they begin once you send it.`
      : "",
    hasFixedWording(settings) ? "Exact wording goes out as shown, with the opt-out line and your signature added." : "",
  ].filter(Boolean).join("\n\n"));
}

interface CarryContext {
  turn: CommandTurn;
  api: Api;
  /** The email the follow-ups are for, when the email (not a name) decides. */
  email?: { sentMessageId: string; account: string };
  /** Who he asked to send that email to, when its card could be edited before it went out. If
   *  it went to anyone else, follow-ups need a new request. */
  authorizedTo?: readonly string[];
  /** He gave the address itself, when the request was kept for later. */
  namedExactly?: boolean;
  commandKey?: string;
}

/** The address he gave, exactly as given; for a name, the one person chat records show.
 *  A name they don't know comes back as it is. */
async function namedProspect(person: string, turn: CommandTurn): Promise<string | { reply: string }> {
  const typed = new Map(parseAddressList(person).map((mailbox) => [mailbox.email, mailbox]));
  if (typed.size > 1) {
    const options = [...typed.values()].map(({ name, email }) => `- ${prospectDisplay(name, email)}`);
    return { reply: `Not started: a sequence is for one person. Which one?\n${options.join("\n")}` };
  }
  const [address] = typed.keys();
  if (address) return address;
  const confirmation = turn.confirmation;
  if (!confirmation || turn.ownTurn !== true) return person;
  const match = await resolvePersonFromFacts(person, {
    chatId: confirmation.chatId, messageId: confirmation.messageId, ownerText: turn.userText ?? "",
  });
  if (match.kind === "one") return match.mailbox.email;
  return match.kind === "many" ? { reply: whichPerson(person, match.options) } : person;
}

/** The one address a request is for. A name no record knows must match, word for word, the
 *  name or address on the To line of something he sent. Nobody else is ever returned. */
async function prospectAddress(
  gmail: gmail_v1.Gmail,
  person: string,
  turn: CommandTurn,
  selfAddresses: ReadonlySet<string>,
): Promise<string | { reply: string }> {
  const named = await namedProspect(person, turn);
  if (typeof named !== "string") return named;
  const address = addressIn(named);
  if (address) return address;
  const tokens = nameTokens(named);
  const people = new Map<string, ParsedMailbox>();
  for (const { matched } of await sentAddressedTo(gmail, named, (mailbox) =>
    !selfAddresses.has(mailbox.email) && !isSelfEmail(mailbox.email) && mailboxMatches(mailbox, tokens))) {
    for (const mailbox of matched) {
      if (!people.has(mailbox.email)) people.set(mailbox.email, mailbox);
    }
  }
  const [only, ...others] = people.values();
  if (!only) return { reply: noSentEmailTo(named) };
  return others.length > 0 ? { reply: whichPerson(named, [only, ...others]) } : only.email;
}

function refusedFor(who: string, why: string, thread?: { threadId: string; subject?: string }): string {
  return noteEmailFailure(new EmailOperationError(
    `Not started for ${who}${thread?.subject ? ` ('${thread.subject}')` : ""}: ${why}.`, "excluded",
    { account: "work", threadId: thread?.threadId, recipient: who },
  ));
}

function mailboxList(people: readonly Mailbox[]): string {
  return people.map(({ name, email }) => prospectDisplay(name, email)).join(", ");
}

function sameAddresses(left: readonly string[], right: readonly string[]): boolean {
  const wanted = new Set(left);
  return wanted.size === new Set(right).size && right.every((email) => wanted.has(email));
}

/** For follow-ups on one particular email: whoever he named has to be one person it is
 *  addressed to. A name no record knows is matched, word for word, against its To line only.
 *  Several matches, none, or someone else: nothing starts and no card is offered. */
async function namedAddressee(
  person: string,
  sentTo: readonly ParsedMailbox[],
  turn: CommandTurn,
): Promise<string | { reply: string }> {
  const named = await namedProspect(person, turn);
  if (typeof named !== "string") return named;
  const address = addressIn(named);
  const tokens = nameTokens(named);
  const [only, ...others] = sentTo.filter((mailbox) =>
    address ? mailbox.email === address : mailboxMatches(mailbox, tokens));
  if (!only) return { reply: refusedFor(named, `that email is to ${mailboxList(sentTo)}`) };
  return others.length > 0 ? { reply: whichPerson(named, [only, ...others]) } : only.email;
}

/** Aadi's own record of its newest email to this address, when Gmail search hasn't
 *  caught up with it yet. */
async function recordedThreadFor(
  gmail: gmail_v1.Gmail,
  address: string,
  selfAddresses: ReadonlySet<string>,
  ownAddress: string,
  partnerNamed: boolean,
): Promise<ThreadAssessment | undefined> {
  const recorded = latestRecordedSendTo(address);
  if (!recorded || recorded.account !== "work") return undefined;
  const message = await gmail.users.messages.get({ userId: "me", id: recorded.sentMessageId, format: "minimal" });
  const threadId = message.data.threadId;
  if (!threadId) return undefined;
  return assessLive(gmail, threadId, selfAddresses, ownAddress, requestedThread(threadId, partnerNamed));
}

/** Why this person or email can't have follow-ups, in his words. */
function exclusionReason(exclusion: PitchExclusion, email: string): string {
  const reason = EXCLUSION_LABELS[exclusion];
  const partner = (exclusion === "partner_or_self_domain" || exclusion === "account_match") &&
    !domainInSet(domainOf(email), new Set([OWN_DOMAIN]));
  return partner ? `${reason}, so follow-ups need their exact email address and a Start tap` : reason;
}

/** The proposed row a card or an enrolment works on: the thread's own while it can still be
 *  used, else a new one, which takes the place of a card for this person he never tapped. */
function proposedRowFor(
  input: Parameters<typeof createProposedSalesSequence>[0],
): { row: SalesSequenceRecord; isNew: boolean } | { reply: string } {
  const existing = getSalesSequenceByThread(input.threadId);
  const thread = { threadId: input.threadId, subject: input.subject };
  // An open row keeps the person it was made for.
  if (existing?.status === "proposed" && existing.prospect_key !== input.prospectKey) {
    return { reply: refusedFor(input.prospectEmail, "an earlier follow-up card on that thread is for someone else", thread) };
  }
  if (existing?.status === "proposed") return { row: existing, isNew: false };
  const open = getOpenSalesSequenceForKey(input.prospectKey);
  if (existing && existing.prospect_key === input.prospectKey && revivable(existing) && !open) {
    const again = reproposeDeclinedSalesSequence(existing.id);
    if (again) return { row: again, isNew: false };
  }
  const row = createProposedSalesSequence({ ...input, replaceUntapped: true });
  return row
    ? { row, isNew: true }
    : { reply: refusedFor(input.prospectEmail, open ? EXCLUSION_LABELS.prospect_in_sequence : "that thread can't take another sequence", thread) };
}

interface CardOffer {
  settings: SequenceSettings;
  manualFollowups: number;
  commandKey: string | null;
  reasons: string[];
  partner: boolean;
  leftOut: string[];
  draftId: string | null;
  isNew: boolean;
  /** Anything a limit changed, for the result. */
  note?: string;
}

/** Posts the Start card. It holds exactly what was understood, and Start enrols exactly that. */
async function offerCard(row: SalesSequenceRecord, offer: CardOffer, api: Api): Promise<string> {
  const { settings } = offer;
  setProposedSalesSequenceSettings(row.id, {
    totalSteps: offer.manualFollowups + settings.followups,
    stepDays: settings.gapDays,
    cta: settings.cta,
    ccFirstOnly: settings.cc !== "all",
    commandKey: offer.commandKey,
    // Today's count of his own follow-ups, so the card's number is what Start enrols.
    manualFollowups: offer.manualFollowups,
    planVersion: needsThisRelease(settings) || offer.partner || offer.draftId ? 2 : 1,
    plan: planJson(settings, offer.leftOut.length > 0 ? { leftOut: offer.leftOut } : {}),
    objective: settings.objective,
    partnerOk: offer.partner,
    draftId: offer.draftId,
  });
  const carded = getSalesSequence(row.id)!;
  const waiting = waitsForDraft(carded);
  noteEmailTarget("start_sequence", {
    account: "work", to: [carded.prospect_email], cc: [], subject: carded.subject, intent: "card",
    ...(waiting ? { draft_id: carded.draft_id!, thread_id: null } : { thread_id: carded.thread_id, email_id: carded.original_message_id }),
  });
  const posted = await sendCommandCard(api, carded);
  if (posted === "unconfirmed") return "Telegram didn't confirm the Start card. Check Telegram before requesting another card.";
  if (posted === "refused") {
    if (offer.isNew) {
      deleteProposedSalesSequence(row.id);
    }
    return "Not started: the Start card wasn't posted. No sequence was enrolled.";
  }
  const plan = describeSettings(followupCount(settings.followups), settings, config.sequenceStepDays);
  return toolOutcome("awaiting_approval", [
    `Start card sent for ${prospectLabel(carded)}: ${offer.reasons.join("; ")}. Tap Start for ${plan.includes("\n") ? followupCount(settings.followups) : plan}. Nothing is enrolled until you tap Start.`,
    waiting ? "The email itself is still a draft with its own Send card: Start doesn't send it, and the follow-ups begin only once it goes out." : "",
    offer.note ?? "",
  ].filter(Boolean).join(" "));
}

/** The card again with changed settings, for a sequence that hasn't begun. An earlier Start
 *  no longer counts: he taps this one. */
export async function reofferSequence(
  row: SalesSequenceRecord,
  settings: SequenceSettings,
  turn: CommandTurn,
  explicitApi?: Api,
): Promise<string> {
  requireWritableEmailTurn();
  return offerCard(row, {
    settings, manualFollowups: row.manual_followups, commandKey: commandKeyOf(turn) ?? row.command_key,
    reasons: ["the settings changed"], partner: row.partner_ok === 1, leftOut: planFacts(row).leftOut ?? [],
    draftId: row.draft_id, isNew: false,
  }, cardApi(explicitApi));
}

/** The draft he means: his only unsent one to that person. */
function pendingDraftTo(person: string | undefined): string | { reply: string } {
  const address = person ? addressIn(person) : undefined;
  const tokens = person ? nameTokens(person) : [];
  const unsent = listPendingWorkDrafts()
    .map((action) => ({
      id: action.draft_id!, subject: action.subject ?? "(no subject)",
      to: parseAddressList(action.live_to_header ?? action.to_header ?? ""),
    }))
    .filter(({ to }) => !person || to.some((mailbox) => address ? mailbox.email === address : mailboxMatches(mailbox, tokens)));
  const [only, ...others] = unsent;
  if (!only) {
    return { reply: toolOutcome("refused", `Not started: there's no unsent draft${person ? ` to ${person}` : ""} on a Send card. For new outreach, create the email with draft_new_email first, then call this again with source draft.`) };
  }
  if (others.length > 0) {
    const options = unsent.map(({ id, subject, to }) => `- '${subject}' to ${mailboxList(to)} (draft_id: ${id})`);
    return { reply: toolOutcome("refused", `Not started: more than one unsent draft matches. If you made one of them for this request, call again with its draft_id; otherwise ask which one.\n${options.join("\n")}`) };
  }
  return only.id;
}

/** Follow-ups for an email that is still a draft. Always a Start card: the draft keeps its
 *  own Send card, and nothing here sends it. */
async function offerForDraft(decision: SequenceDecision, carry: CarryContext): Promise<string> {
  let person: string | undefined;
  if (decision.person) {
    const named = await namedProspect(decision.person, carry.turn);
    if (typeof named !== "string") return named.reply;
    person = named;
  }
  const draftId = decision.draftId ?? pendingDraftTo(person);
  if (typeof draftId !== "string") return draftId.reply;
  if (latestDraftAction(draftId)?.google_account === "personal") {
    return "Not started: follow-ups only run from your work mailbox.";
  }
  let found: DraftLocation;
  let ownAddress: string;
  let selfAddresses: ReadonlySet<string>;
  try {
    const { gmail } = await workGmail();
    ownAddress = await ownAddressOf(gmail);
    selfAddresses = await loadFollowupSelfAddresses();
    found = await locateDraft(gmail, draftId);
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Sequence command: draft check failed (${errorType})`);
    return noteEmailFailure(new EmailOperationError(
      "Not started: I couldn't read that draft. Read it before requesting follow-ups.", "provider_read_failed",
      { account: "work", draftId, recipient: person },
    ));
  }
  // It went out in the meantime: the same request, on the sent email.
  if (found.state === "sent") {
    return carryOutSequenceDecision({ ...decision, via: "replied_email" }, { ...carry, email: { sentMessageId: found.messageId, account: "work" } });
  }
  if (found.state !== "unsent") {
    return toolOutcome("refused", `Not started: that draft ${found.state === "discarded" ? "was discarded" : "isn't in Gmail any more"}.`);
  }
  const to = parseAddressList(found.to);
  if (person) {
    const named = await namedAddressee(person, to, carry.turn);
    if (typeof named !== "string") return named.reply;
  }
  const facts: PitchFacts = {
    to, cc: parseAddressList(found.cc), threadSenders: [], earlierTo: [], earlierCc: [], manualFollowups: 0,
    isCalendarOrAutomated: false,
    noReplyOrIgnored: isAlgorithmicallyExcluded(found.to, found.cc, ownAddress, selfAddresses),
  };
  const threadId = draftThreadId(draftId);
  const partnerNamed = carry.namedExactly ?? addressIn(decision.person ?? "") !== undefined;
  const exclusion = evaluatePitchExclusion(facts, pitchEnvironment(threadId, selfAddresses, requestedThread(threadId, partnerNamed)));
  const prospect = soleProspect(facts, { selfAddresses });
  if (exclusion || !prospect) {
    const who = prospect?.email ?? mailboxList(to);
    return refusedFor(who, exclusionReason(exclusion ?? "no_external_recipient", prospect?.email ?? ""), { threadId, subject: found.subject });
  }
  requireWritableEmailTurn();
  const domain = domainOf(prospect.email);
  const proposed = proposedRowFor({
    threadId, draftId, prospectEmail: prospect.email, prospectDomain: domain, prospectKey: prospectKey(prospect.email),
    prospectName: prospect.name, prospectCompany: companyFromDomain(domain, PERSONAL_DOMAINS), subject: found.subject,
    // Both are filled in from the email itself once it goes out.
    originalMessageId: "", originalSentAt: new Date().toISOString(),
    manualFollowups: 0, classifierConfidence: null, classifierReason: null,
  });
  if ("reply" in proposed) return proposed.reply;
  if (found.seen) noteSalesSequenceDraftSeen(proposed.row.id, draftId, JSON.stringify(found.seen));
  return offerCard(proposed.row, {
    settings: decision.settings, manualFollowups: 0, commandKey: carry.commandKey ?? commandKeyOf(carry.turn) ?? null,
    reasons: [...decision.reasons, "the email is still a draft"], partner: knownParty(prospect.email) !== undefined,
    leftOut: outsideCc(facts, prospect.email, selfAddresses), draftId, isNew: proposed.isNew,
  }, carry.api);
}

/** Enrol or post a pre-filled card.
 *  The live exclusion check runs here, for both. */
async function carryOutSequenceDecision(decision: SequenceDecision, carry: CarryContext): Promise<string> {
  const turn = carry.turn;
  const commandKey = carry.commandKey ?? commandKeyOf(turn);
  if (decision.via === "draft") {
    return offerForDraft(decision, carry);
  }
  if (decision.via !== "prospect" && !carry.email) {
    return UNKNOWN_EMAIL;
  }
  if (carry.email && carry.email.account !== "work") {
    return "Not started: follow-ups only run from your work mailbox.";
  }
  let chosen: ThreadAssessment | undefined;
  /** Who the email this rests on was addressed to. Nobody else can be enrolled from it. */
  let addressees: string[];
  let selfAddresses: ReadonlySet<string>;
  // A partner or an account is only ever the address he gave, and then only on a Start card.
  const partnerNamed = carry.namedExactly ?? addressIn(decision.person ?? "") !== undefined;
  try {
    const { gmail } = await workGmail();
    const ownAddress = await ownAddressOf(gmail);
    selfAddresses = await loadFollowupSelfAddresses();
    if (decision.via === "prospect") {
      const target = await prospectAddress(gmail, decision.person!, turn, selfAddresses);
      if (typeof target !== "string") {
        return target.reply;
      }
      if (selfAddresses.has(target) || isSelfEmail(target) || domainInSet(domainOf(target), new Set([OWN_DOMAIN]))) {
        return refusedFor(target, `follow-up sequences only go to people outside ${OWN_DOMAIN}`);
      }
      addressees = [target];
      chosen = (await newestThreadTo(gmail, target, selfAddresses, ownAddress, partnerNamed)) ??
        (await recordedThreadFor(gmail, target, selfAddresses, ownAddress, partnerNamed));
      if (!chosen) {
        return noSentEmailTo(target);
      }
    } else {
      const message = await gmail.users.messages.get({
        userId: "me", id: carry.email!.sentMessageId, format: "metadata", metadataHeaders: ["To"],
      });
      const threadId = message.data.threadId;
      const sentTo = parseAddressList(messageHeader(message.data, "To"));
      addressees = sentTo.map(({ email }) => email);
      if (!threadId || addressees.length === 0) {
        return UNKNOWN_EMAIL;
      }
      if (carry.authorizedTo && !sameAddresses(carry.authorizedTo, addressees)) {
        return refusedFor(carry.authorizedTo.join(", "),
          `that email went to ${mailboxList(sentTo)} instead. Ask for follow-ups again to start them for that recipient`, { threadId });
      }
      if (decision.person) {
        const named = await namedAddressee(decision.person, sentTo, turn);
        if (typeof named !== "string") {
          return named.reply;
        }
        addressees = [named];
      }
      chosen = await assessLive(gmail, threadId, selfAddresses, ownAddress, requestedThread(threadId, partnerNamed));
      if (!chosen) {
        return UNKNOWN_EMAIL;
      }
    }
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Sequence command: thread check failed (${errorType})`);
    return noteEmailFailure(new EmailOperationError(
      "Not started: I couldn't check that thread. Read the latest sent email before requesting follow-ups.", "provider_read_failed",
      { account: "work", messageId: carry.email?.sentMessageId ?? undefined, recipient: decision.person ?? undefined },
    ));
  }
  // Follow-ups go to whoever the thread's latest email went to, so that has to be the same
  // person. Without this, a thread they were once on would enrol someone he never named.
  const latestTo = chosen.prospect ? [chosen.prospect.email] : chosen.facts.to.map(({ email }) => email);
  if (!latestTo.some((email) => addressees.includes(email))) {
    return refusedFor(addressees.join(", "), EXCLUSION_LABELS.recipient_mismatch, chosen);
  }
  // The same message already enrolled this thread: report it, enrol nothing more.
  const already = getSalesSequenceByThread(chosen.threadId);
  if (commandKey && already?.status === "active" && already.command_key === commandKey) {
    noteEmailFailure(new EmailOperationError("That sequence is already active.", "already_handled",
      { account: "work", sequenceId: already.id }));
    return `${commandStartedText(already)} ${NOT_SHOWN_TO_HIM}`;
  }
  if (chosen.exclusion || !chosen.prospect) {
    return refusedFor(chosen.prospect?.email ?? addressees.join(", "),
      exclusionReason(chosen.exclusion ?? "no_external_recipient", chosen.prospect?.email ?? ""), chosen);
  }
  const remaining = salesSequenceStepCap() - chosen.facts.manualFollowups;
  if (remaining < 1) return "Not started: this thread has already reached its follow-up limit.";
  const settings = limitFollowups(decision.settings, remaining);
  const threadLimit = settings.followups < decision.settings.followups
    ? `Capped at ${settings.followups} additional follow-ups for this thread.`
    : "";
  if (threadLimit) noteEmailNotice(threadLimit);
  const prospect = chosen.prospect;
  requireWritableEmailTurn();
  const domain = domainOf(prospect.email);
  const proposed = proposedRowFor({
    threadId: chosen.threadId,
    prospectEmail: prospect.email,
    prospectDomain: domain,
    prospectKey: prospectKey(prospect.email),
    prospectName: prospect.name,
    prospectCompany: companyFromDomain(domain, PERSONAL_DOMAINS),
    subject: chosen.subject,
    originalMessageId: chosen.latestSentId,
    originalSentAt: chosen.sentAt.toISOString(),
    manualFollowups: chosen.facts.manualFollowups,
    classifierConfidence: null,
    classifierReason: null,
  });
  if ("reply" in proposed) return proposed.reply;
  const { row, isNew } = proposed;
  // Things he has to see before anything runs, however clearly he asked.
  const party = knownParty(prospect.email);
  const leftOut = outsideCc(chosen.facts, prospect.email, selfAddresses);
  const toCheck = [
    party ? `${party}, which needs a Start tap` : "",
    leftOut.length > 0 ? `${leftOut.join(", ")} on Cc won't be copied` : "",
    hasFixedWording(settings) ? "the exact wording needs a check" : "",
  ].filter(Boolean);
  if (decision.action === "enroll" && toCheck.length === 0) {
    allowOwnTurnSequenceEnrollment(turn);
    // The row as his command found it: a card changed meanwhile is not overwritten.
    const outcome = await enrolProposed(row.id, { revision: row.revision, settings, commandKey });
    if (outcome.ok) {
      console.log(`Sequence ${row.id}: enrolled by command steps=${outcome.row.total_steps}`);
      return toolOutcome("ok", [commandStartedText(outcome.row), threadLimit, NOT_SHOWN_TO_HIM].filter(Boolean).join(" "));
    }
    if (isNew && getSalesSequence(row.id)?.status === "proposed") {
      deleteProposedSalesSequence(row.id);
    }
    if (outcome.reason === "excluded") {
      return `Not started for ${prospect.email} ('${chosen.subject}'): ${EXCLUSION_LABELS[outcome.exclusion]}.`;
    }
    if (outcome.reason === "too_many") {
      return "Not started: the thread reached its follow-up limit while I was checking it.";
    }
    if (outcome.reason === "changed") {
      return "Not started: the follow-up settings for that thread changed while I was checking it. Nothing was enrolled; ask again if you still want them.";
    }
    return outcome.reason === "check_failed"
      ? noteEmailFailure(new EmailOperationError(
        "Not started: I couldn't check that thread. Read the latest sent email before requesting follow-ups.",
        "provider_read_failed", { account: "work", threadId: chosen.threadId, recipient: prospect.email },
      ))
      : "Not started: that sequence was already started or stopped.";
  }
  return offerCard(row, {
    settings, manualFollowups: chosen.facts.manualFollowups, commandKey: commandKey ?? null,
    reasons: [...decision.reasons, ...toCheck], partner: party !== undefined, leftOut, draftId: null, isNew, note: threadLimit,
  }, carry.api);
}

async function runSequenceRequest(request: SequenceRequest, carry: CarryContext): Promise<string> {
  const reasons: string[] = [];
  if (request.preview) reasons.push("confirmation required");
  if (carry.turn.ownTurn !== true || carry.turn.modelCalled !== true) {
    reasons.push("this did not come directly from your chat turn");
  }
  const result = await carryOutSequenceDecision({
    action: reasons.length ? "card" : "enroll",
    via: request.source,
    person: request.prospect || null,
    ...(request.draftId ? { draftId: request.draftId } : {}),
    settings: request.settings,
    reasons,
  }, carry);
  for (const adjustment of request.adjustments) noteEmailNotice(adjustment);
  return [result, ...request.adjustments].join(" ");
}

export async function startSequenceFromTool(
  target: string,
  turn: CommandTurn,
  explicitApi?: Api,
  values: SequenceArguments = {},
): Promise<string> {
  const api = cardApi(explicitApi);
  allowOwnerChatStartSequence(turn.confirmation);
  const request = sequenceRequest({ ...values, prospect: target });
  if (typeof request === "string") return request;
  const carry: CarryContext = { turn, api };
  if (request.source === "prospect" || request.source === "draft") return runSequenceRequest(request, carry);

  if (request.source === "replied_email") {
    if (turn.confirmation?.chatId !== config.ownerTelegramId) return UNKNOWN_EMAIL;
    const repliedTo = repliedMessageForTurn(turn.confirmation?.chatId, turn.confirmation?.messageId);
    if (repliedTo === undefined) return UNKNOWN_EMAIL;
    const found = emailForTelegramMessage(repliedTo);
    if (found.state !== "sent") {
      if (found.state === "unsent_draft") return runSequenceRequest({ ...request, source: "draft", draftId: found.draftId }, carry);
      if (found.state === "never_sent") return "Not started: that draft was never sent.";
      return UNKNOWN_EMAIL;
    }
    carry.email = found;
    return runSequenceRequest(request, carry);
  }

  const key = commandKeyOf(turn);
  const entry = key ? turnSends.get(key) : undefined;
  const sent = entry && Date.now() - entry.at <= TURN_STATE_TTL_MS ? entry.send : undefined;
  if (sent?.state === "sent" && sent.sentMessageId) {
    carry.email = { sentMessageId: sent.sentMessageId, account: sent.account };
    return runSequenceRequest(request, carry);
  }
  if (sent?.state === "pending" && key && sent.cardActionId !== undefined) {
    const card = getPendingAction(sent.cardActionId);
    if (card?.status === "sent" && card.sent_message_id) {
      carry.email = { sentMessageId: card.sent_message_id, account: card.google_account };
      carry.authorizedTo = sent.to.map(({ email }) => email);
      return runSequenceRequest({ ...request, preview: true }, carry);
    }
    // Whoever he named is checked now, while this chat's records can tell who that is.
    const named = request.prospect ? await namedAddressee(request.prospect, sent.to, turn) : "";
    if (typeof named !== "string") return named.reply;
    // Store the validated settings so the Send tap can offer the same sequence.
    const deferred: DeferredSequence = {
      ...settingsInput(request.settings), source: request.source, prospect: named,
      named_exactly: addressIn(request.prospect) !== undefined, authorized_to: sent.to.map(({ email }) => email),
    };
    if (card?.status === "pending" && setPendingActionFollowups(card.id, JSON.stringify(deferred), key)) {
      const message = "The follow-ups will be offered on a Start card after this email goes out.";
      for (const adjustment of request.adjustments) noteEmailNotice(adjustment);
      return [message, ...request.adjustments].join(" ");
    }
  }
  return sent && sent.state !== "sent" ? SEND_STATE_TEXT[sent.state] : SEND_STATE_TEXT.pending;
}

export async function offerFollowupsAfterCardSend(
  stored: { settings: string; key: string },
  send: { sentMessageId: string; account: string },
): Promise<string> {
  let values: SequenceArguments;
  let authorizedTo: string[];
  let namedExactly: boolean;
  try {
    const parsed: unknown = JSON.parse(stored.settings);
    if (typeof parsed !== "object" || parsed === null || !("source" in parsed) || parsed.source !== "current_send") {
      return "Ask for follow-ups again to choose the settings for the email you just sent.";
    }
    values = parsed;
    namedExactly = "named_exactly" in parsed && parsed.named_exactly === true;
    const to = "authorized_to" in parsed && Array.isArray(parsed.authorized_to) ? parsed.authorized_to : [];
    authorizedTo = to.filter((email): email is string => typeof email === "string");
    if (authorizedTo.length === 0) {
      return "Ask for follow-ups again: I have no record of who you wanted them for when you asked.";
    }
  } catch {
    return "Ask for follow-ups again to choose the settings for the email you just sent.";
  }
  const request = sequenceRequest(values);
  if (typeof request === "string") return request;
  return runSequenceRequest({ ...request, preview: true }, { turn: {}, api: cardApi(), email: send, authorizedTo, namedExactly, commandKey: stored.key });
}

export function registerSequenceDetection(api: Api): IntervalJob | undefined {
  if (!config.sequencesEnabled) {
    console.log("Sequence detection off (SEQUENCES_ENABLED).");
    return undefined;
  }
  if (!config.sequenceDetectionEnabled) {
    console.log("Sequence detection off (SEQUENCE_DETECTION_ENABLED).");
    return undefined;
  }
  const job = everyMs("sequence-detect", DETECT_INTERVAL_MS, async () => {
    await runSequenceDetection(api);
  });
  console.log("Sequence detection scheduled every 30 min.");
  return job;
}
