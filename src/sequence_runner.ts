import { Api, InlineKeyboard, type Context } from "grammy";
import { externalWritesOpen } from "./lifecycle.js";
import { google, type gmail_v1 } from "googleapis";
import { accountMatchesEmail } from "./account_logic.js";
import { decodedAccounts } from "./accounts.js";
import { config } from "./config.js";
import {
  addSalesDoNotContact,
  countSalesSendsSince,
  getSalesSequence,
  getSalesSequenceStep,
  isSalesDoNotContact,
  isSalesSequenceSentMessage,
  lastSalesSendAt,
  listActiveSalesSequences,
  listDraftSalesSequences,
  listOpenSalesSequences,
  listSalesSequenceSteps,
  postponeSalesSequence,
  recoverSalesStepSent,
  salesSequenceDueAt,
  setSalesSequenceTimezone,
  stopActiveSalesSequence,
  stopProposedSalesSequence,
  type SalesSequenceRecord,
} from "./db.js";
import { parseAddressList } from "./mail_helpers.js";
import { getSentThreadMetadata, loadFollowupSelfAddresses } from "./mail_helpers.js";
import type { LoadedGoogleAccount } from "./google/auth.js";
import { plainTextBody, signatureHtmlFor } from "./google/mail.js";
import { messageHeader } from "./gmail_attachments.js";
import { isSelfEmail } from "./mom_logic.js";
import { blockedAutoSendDomains, PERSONAL_DOMAINS } from "./meeting_book.js";
import { everyMs, type IntervalJob } from "./scheduler.js";
import { allowInboundCommands } from "./security/owner_lock.js";
import {
  allowOwnerChatSequenceTimezone,
  allowOwnerChatStopSequence,
} from "./security/send_approval.js";
import {
  sendSequenceStep,
  SequenceSendRefusedError,
  SequenceSendPostponedError,
  SequenceSendRejectedError,
  SequenceSendUnconfirmedError,
} from "./security/sequence_send.js";
import {
  countManualFollowups,
  domainInSet,
  domainOf,
  isBounceSender,
  matchesProspect,
  OWN_DOMAIN,
  prospectDisplay,
  SEQUENCE_STEPS,
} from "./sequence_logic.js";
import {
  evaluateStopRules,
  inSendWindow,
  istDayStart,
  matchSequencesForStop,
  nextSendWindow,
  sequenceRecipient,
  type InboundFact,
  type OwnSendFact,
  type StopDecision,
  type StopFacts,
} from "./sequence_rules.js";
import {
  localClock,
  needsTimezoneRefresh,
  resolveProspectTimezone,
  zoneDisplay,
  zoneFromWords,
  zoneLabel,
} from "./sequence_timezone.js";
import { prepareSequenceStep } from "./sequence_writer.js";
import { planFacts, settingsOf } from "./sequence_plan.js";
import { inboundFactOf, ownAddressOf, startSentDraftSequences, workGmail } from "./sequences.js";
import { assertTestSeam } from "./test_seam.js";
import type { ToolTurn } from "./tools/index.js";
import { recordEmailOutcome } from "./email_outcomes.js";
import { NOT_SHOWN_TO_HIM, toolOutcome } from "./receipt.js";
import { OWNER_NAME } from "./profile.js";

const TICK_INTERVAL_MS = 5 * 60 * 1000;
const TICK_TIMEOUT_MS = 10 * 60 * 1000;
const RETRY_AFTER_MS = 60 * 60 * 1000;
const MAX_PREPARES_PER_TICK = 3;
const STOP_SCAN_RESULTS = 20;
/** The largest page Calendar gives. Every page is read. */
const CALENDAR_PAGE = 2500;
const TIME_ZONE = "Asia/Kolkata";

interface CalendarEventFact {
  /** When it was put on the calendar. Moving a meeting doesn't change it. */
  created?: string | null;
  status?: string | null;
  attendees?: Array<{ email?: string | null }> | null;
  organizer?: { email?: string | null } | null;
}

let calendarEventsHook:
  | ((email: string, sinceIso: string) => Promise<CalendarEventFact[]>)
  | undefined;

export function setSequenceRunnerTestHooks(hooks: {
  calendarEvents?: (email: string, sinceIso: string) => Promise<CalendarEventFact[]>;
}): void {
  assertTestSeam("setSequenceRunnerTestHooks");
  calendarEventsHook = hooks.calendarEvents;
}

export function displayName(row: { prospect_name: string; prospect_email: string }): string {
  return row.prospect_name.trim() || row.prospect_email;
}

function listLine(row: SalesSequenceRecord): string {
  const company = row.prospect_company ? `, ${row.prospect_company}` : "";
  return `${prospectDisplay(row.prospect_name, row.prospect_email)}${company}`;
}

/** "Munil Shah, Talkdesk - US Pacific" */
function zoneLine(row: SalesSequenceRecord): string {
  const company = row.prospect_company ? `, ${row.prospect_company}` : "";
  return `${displayName(row)}${company} - ${zoneDisplay(row.prospect_timezone, row.prospect_timezone_source)}`;
}

async function stopSequence(row: SalesSequenceRecord, reason: string): Promise<boolean> {
  const stopped = row.status === "proposed"
    ? stopProposedSalesSequence(row.id, reason)
    : stopActiveSalesSequence(row.id, reason);
  if (stopped) {
    console.log(`Sequence ${row.id}: status -> stopped reason=${reason}`);
  }
  return stopped;
}

async function listIds(gmail: gmail_v1.Gmail, q: string): Promise<string[]> {
  const listed = await gmail.users.messages.list({
    userId: "me",
    q,
    maxResults: STOP_SCAN_RESULTS,
  });
  return (listed.data.messages ?? [])
    .map((item) => item.id)
    .filter((id): id is string => Boolean(id));
}

function senderOf(message: gmail_v1.Schema$Message): string {
  return parseAddressList(messageHeader(message, "From"))[0]?.email ?? "";
}

async function inboundSince(
  gmail: gmail_v1.Gmail,
  row: SalesSequenceRecord,
  sinceMs: number,
): Promise<InboundFact[]> {
  const who = PERSONAL_DOMAINS.has(row.prospect_domain)
    ? row.prospect_email
    : row.prospect_domain;
  const ids = await listIds(gmail, `from:${who} after:${Math.floor(sinceMs / 1000)}`);
  const facts: InboundFact[] = [];
  for (const id of ids) {
    const { data: message } = await gmail.users.messages.get({
      userId: "me",
      id,
      format: "full",
    });
    const labels = message.labelIds ?? [];
    const fact = inboundFactOf(message, message.payload ? plainTextBody(message.payload) : "");
    if (
      labels.includes("DRAFT") ||
      labels.includes("SENT") ||
      fact.at < sinceMs ||
      !matchesProspect(fact.from, row.prospect_email, PERSONAL_DOMAINS)
    ) {
      continue;
    }
    facts.push({ ...fact, id });
  }
  return facts;
}

async function bouncedSince(
  gmail: gmail_v1.Gmail,
  row: SalesSequenceRecord,
  sinceMs: number,
): Promise<boolean> {
  const ids = await listIds(
    gmail,
    `from:(mailer-daemon OR postmaster) after:${Math.floor(sinceMs / 1000)} "${row.prospect_email}"`,
  );
  for (const id of ids) {
    const { data: message } = await gmail.users.messages.get({
      userId: "me",
      id,
      format: "metadata",
      metadataHeaders: ["From"],
    });
    if (isBounceSender(senderOf(message)) && Number(message.internalDate ?? 0) >= sinceMs) {
      return true;
    }
  }
  return false;
}

/** His own mail to them since enrolment, or to their company on this thread. Another email
 *  to a colleague of theirs leaves this sequence alone. A message recorded against a step,
 *  even one he approved from a blocked card, is the sequence's and doesn't count. */
async function ownSendsSince(
  gmail: gmail_v1.Gmail,
  row: SalesSequenceRecord,
  sinceMs: number,
): Promise<OwnSendFact[]> {
  const who = PERSONAL_DOMAINS.has(row.prospect_domain)
    ? row.prospect_email
    : row.prospect_domain;
  const ids = await listIds(
    gmail,
    `in:sent after:${Math.floor(sinceMs / 1000)} (to:${who} OR cc:${who} OR bcc:${who})`,
  );
  const facts: OwnSendFact[] = [];
  for (const id of ids) {
    if (isSalesSequenceSentMessage(id)) {
      continue;
    }
    const { data: message } = await gmail.users.messages.get({
      userId: "me",
      id,
      format: "metadata",
      metadataHeaders: ["To", "Cc", "Bcc"],
    });
    const at = Number(message.internalDate ?? 0);
    const recipients = ["To", "Cc", "Bcc"].flatMap((name) =>
      parseAddressList(messageHeader(message, name)).map((item) => item.email),
    );
    const theirs = recipients.includes(row.prospect_email) || (message.threadId === row.thread_id &&
      recipients.some((email) => matchesProspect(email, row.prospect_email, PERSONAL_DOMAINS)));
    if (message.labelIds?.includes("DRAFT") || at < sinceMs || !theirs) {
      continue;
    }
    facts.push({ id, threadId: message.threadId ?? "", at });
  }
  return facts;
}

/** A colleague wrote on the thread since enrolment, to the prospect or to him. All
 *  he sends carries the SENT label, aliases included, so his own mail never reads
 *  as a colleague's. */
async function colleagueWroteOnThread(
  gmail: gmail_v1.Gmail,
  row: SalesSequenceRecord,
  sinceMs: number,
): Promise<boolean> {
  const { data } = await gmail.users.threads.get({
    userId: "me",
    id: row.thread_id,
    format: "metadata",
    metadataHeaders: ["From"],
  });
  return (data.messages ?? []).some((message) => {
    const labels = message.labelIds ?? [];
    const from = senderOf(message);
    return (
      !labels.includes("SENT") &&
      !labels.includes("DRAFT") &&
      Number(message.internalDate ?? 0) >= sinceMs &&
      domainOf(from) === OWN_DOMAIN &&
      !isSelfEmail(from)
    );
  });
}

/**
 * Whether a meeting with them was booked since the follow-ups began: one put on his calendar
 * after that. One that was there before doesn't count, even when it is moved later, and neither
 * do times he only offered or an event card he hasn't approved: those are not on his calendar.
 */
async function bookedSince(
  account: LoadedGoogleAccount,
  email: string,
  sinceMs: number,
): Promise<boolean> {
  const sinceIso = new Date(sinceMs).toISOString();
  let events: CalendarEventFact[];
  if (calendarEventsHook) {
    events = await calendarEventsHook(email, sinceIso);
  } else {
    const calendar = google.calendar({ version: "v3", auth: account.client });
    events = [];
    let pageToken: string | undefined;
    do {
      // A repeating meeting is listed once, so the pages end however long it repeats.
      const listed = await calendar.events.list({
        calendarId: "primary",
        q: email,
        timeMin: sinceIso,
        maxResults: CALENDAR_PAGE,
        ...(pageToken ? { pageToken } : {}),
      });
      events.push(...(listed.data.items ?? []));
      pageToken = listed.data.nextPageToken ?? undefined;
    } while (pageToken);
  }
  const wanted = email.trim().toLowerCase();
  return events.some(
    (event) =>
      event.status !== "cancelled" &&
      // Google dates every event. One without a date is taken as new, which sends nothing.
      (!event.created || new Date(event.created).getTime() >= sinceMs) &&
      (event.organizer?.email?.toLowerCase() === wanted ||
        (event.attendees ?? []).some((item) => item.email?.toLowerCase() === wanted)),
  );
}

/** A partner or an account, unless he approved that very address on a Start card. */
function isBlockedParty(row: SalesSequenceRecord): boolean {
  if (domainInSet(row.prospect_domain, new Set([OWN_DOMAIN]))) {
    return true;
  }
  if (row.partner_ok === 1) {
    return false;
  }
  if (domainInSet(row.prospect_domain, blockedAutoSendDomains())) {
    return true;
  }
  return decodedAccounts().some(
    (account) =>
      (account.relationship === "partner" || account.relationship === "end_client") &&
      accountMatchesEmail(account, row.prospect_email),
  );
}

/** Everything the stop rules read. Only reads Gmail, Calendar and the database. */
export async function gatherStopFacts(
  gmail: gmail_v1.Gmail,
  account: LoadedGoogleAccount,
  row: SalesSequenceRecord,
  now: Date,
): Promise<StopFacts> {
  const sinceMs = new Date(row.enrolled_at ?? row.original_sent_at).getTime();
  // What they do counts from the email it follows, not from when follow-ups began.
  const theirsSinceMs = row.baseline_at ? new Date(row.baseline_at).getTime() : sinceMs;
  const steps = listSalesSequenceSteps(row.id);
  const claimed = steps.find((step) => step.status === "sending");
  const [inbound, bounced, ownSends, colleagueOnThread, meeting] = [
    await inboundSince(gmail, row, theirsSinceMs),
    await bouncedSince(gmail, row, theirsSinceMs),
    await ownSendsSince(gmail, row, sinceMs),
    await colleagueWroteOnThread(gmail, row, sinceMs),
    // Not looked up when he asked for the follow-ups to go on whatever is booked.
    settingsOf(row).stopOnMeeting && await bookedSince(account, row.prospect_email, sinceMs),
  ];
  return {
    now,
    threadId: row.thread_id,
    timezone: row.prospect_timezone,
    blockedParty: isBlockedParty(row),
    doNotContact: isSalesDoNotContact(row.prospect_email),
    bounced,
    inbound,
    meeting,
    ownSends,
    colleagueOnThread,
    claimed: claimed
      ? { stepNo: claimed.step_no, claimedAt: new Date(claimed.claimed_at ?? 0).getTime() }
      : undefined,
  };
}

async function tellOwner(api: Api, text: string): Promise<void> {
  try {
    await api.sendMessage(config.ownerTelegramId, text);
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Sequence notice failed (${errorType})`);
  }
}

function stopNotice(row: SalesSequenceRecord, decision: StopDecision): string | undefined {
  if (decision.action !== "stop") {
    return undefined;
  }
  const who = displayName(row);
  if (decision.reason === "own_email") {
    return `Stopped follow-ups to ${who}: you emailed them yourself.`;
  }
  if (decision.reason === "colleague_on_thread") {
    return `Stopped follow-ups to ${who}: a colleague wrote on that thread.`;
  }
  if (decision.reason === "send_recovered") {
    return `Stopped follow-ups to ${who}: follow-up ${decision.recovered?.stepNo} went out but wasn't recorded, so I stopped rather than risk a double send.`;
  }
  if (decision.reason === "send_unconfirmed") {
    return `Stopped follow-ups to ${who}: I can't confirm follow-up ${decision.unconfirmedStep} went out, and I won't resend it. Check your Sent mail.`;
  }
  return undefined;
}

type RuleOutcome = "clear" | "stopped" | "postponed";

/** Runs on every scan and again right before a send. */
async function applyStopRules(
  api: Api,
  gmail: gmail_v1.Gmail,
  account: LoadedGoogleAccount,
  row: SalesSequenceRecord,
  now: Date,
): Promise<RuleOutcome> {
  const decision = evaluateStopRules(await gatherStopFacts(gmail, account, row, now));
  if (decision.action === "none") {
    return "clear";
  }
  if (decision.action === "postpone") {
    if (decision.until.getTime() <= now.getTime()) {
      return "clear";
    }
    if (postponeSalesSequence(row.id, decision.until.toISOString())) {
      console.log(`Sequence ${row.id}: postponed reason=out_of_office`);
    }
    return "postponed";
  }
  if (decision.reason === "do_not_contact") {
    addSalesDoNotContact(row.prospect_email, "stop_rule");
    for (const email of decision.doNotContact ?? []) {
      addSalesDoNotContact(email, "stop_rule");
    }
  }
  if (decision.recovered) {
    recoverSalesStepSent({
      sequenceId: row.id,
      stepNo: decision.recovered.stepNo,
      sentMessageId: decision.recovered.message.id,
      sentAt: new Date(decision.recovered.message.at).toISOString(),
      reason: decision.reason,
    });
    console.log(`Sequence ${row.id}: status -> stopped reason=${decision.reason}`);
  } else {
    await stopSequence(row, decision.reason);
  }
  const notice = stopNotice(row, decision);
  if (notice) {
    await tellOwner(api, notice);
  }
  return "stopped";
}

function replySubject(subject: string): string {
  return /^re\s*:/i.test(subject) ? subject : `Re: ${subject}`;
}

/** Threading comes from the live thread each time, never from a stored id. */
export async function liveThreadFacts(
  gmail: gmail_v1.Gmail,
  row: SalesSequenceRecord,
): Promise<{ inReplyTo: string; references: string; followupsSoFar: number } | undefined> {
  const thread = await getSentThreadMetadata(gmail, row.thread_id);
  const messages = (thread.messages ?? [])
    .filter((message) => !message.labelIds?.includes("DRAFT"))
    .sort((left, right) => Number(left.internalDate ?? 0) - Number(right.internalDate ?? 0));
  const latest = messages[messages.length - 1];
  if (!latest) {
    return undefined;
  }
  return {
    inReplyTo: messageHeader(latest, "Message-ID"),
    references: messageHeader(latest, "References"),
    followupsSoFar: countManualFollowups(
      messages.map((message) => ({
        sentByMe: Boolean(message.labelIds?.includes("SENT")),
        toProspect: parseAddressList(messageHeader(message, "To")).some(
          (item) => item.email === row.prospect_email,
        ),
      })),
    ),
  };
}

/** Still running, with the settings its next email was written for. */
function sameToSend(row: SalesSequenceRecord | undefined, revision: number): boolean {
  return row?.status === "active" && !row.paused_at && row.revision === revision;
}

function capOrSpacingHolds(now: Date): boolean {
  if (countSalesSendsSince(istDayStart(now).toISOString()) >= config.sequenceDailySendCap) {
    return true;
  }
  const last = lastSalesSendAt();
  return (
    last !== undefined &&
    (now.getTime() - new Date(last).getTime()) / 60_000 < config.sequenceMinSpacingMinutes
  );
}

export interface SequenceTickResult {
  scanned: number;
  stopped: number;
  postponed: number;
  sent: number;
}

/** One tick: every stop rule on every active sequence, then at most one send.
 *  Nothing here messages the owner about a normal send. */
export async function runSequenceTick(
  api: Api,
  options: { now?: Date; factsPath?: string } = {},
): Promise<SequenceTickResult> {
  const now = options.now ?? new Date();
  const result: SequenceTickResult = { scanned: 0, stopped: 0, postponed: 0, sent: 0 };
  if (!config.sequencesEnabled) {
    return result;
  }
  const { account, gmail } = await workGmail();
  const fromAddress = await ownAddressOf(gmail);
  for (const notice of await startSentDraftSequences(gmail, now)) {
    await tellOwner(api, notice);
  }

  const failedScan = new Set<number>();
  for (const row of listActiveSalesSequences()) {
    try {
      const outcome = await applyStopRules(api, gmail, account, row, now);
      result.scanned += 1;
      if (outcome === "stopped") {
        result.stopped += 1;
      } else if (outcome === "postponed") {
        result.postponed += 1;
      }
    } catch (error) {
      failedScan.add(row.id);
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`Sequence ${row.id}: stop check failed (${errorType}); no send this tick`);
    }
  }
  if (capOrSpacingHolds(now)) {
    return result;
  }

  const selfAddresses = await loadFollowupSelfAddresses();
  let prepares = 0;
  for (const listed of listActiveSalesSequences()) {
    if (prepares >= MAX_PREPARES_PER_TICK || !externalWritesOpen()) {
      break;
    }
    const due = salesSequenceDueAt(listed);
    if (
      failedScan.has(listed.id) ||
      listed.paused_at ||
      !due ||
      new Date(due).getTime() > now.getTime()
    ) {
      continue;
    }
    let row = listed;
    if (needsTimezoneRefresh(row.prospect_timezone, row.prospect_timezone_source)) {
      try {
        const found = await resolveProspectTimezone(gmail, row);
        if (!setSalesSequenceTimezone(row.id, found.zone, found.source)) {
          // He set the zone while the lookup ran: his stands, and the next tick uses it.
          continue;
        }
        row = { ...row, prospect_timezone: found.zone, prospect_timezone_source: found.source };
      } catch (error) {
        const errorType = error instanceof Error ? error.name : "UnknownError";
        console.error(`Sequence ${row.id}: timezone lookup failed (${errorType}); no send this tick`);
        continue;
      }
    }
    if (!inSendWindow(now, row.prospect_timezone)) {
      continue;
    }
    const stepNo = row.current_step;
    prepares += 1;
    const prepared = await prepareSequenceStep(row.id, {
      now,
      factsPath: options.factsPath,
    });
    if (prepared.kind === "deferred") {
      postponeSalesSequence(row.id, new Date(now.getTime() + RETRY_AFTER_MS).toISOString());
      continue;
    }
    if (prepared.kind !== "ready") {
      continue;
    }
    try {
      const fresh = getSalesSequence(row.id);
      if (!fresh || !sameToSend(fresh, prepared.revision)) {
        continue;
      }
      const check = await applyStopRules(api, gmail, account, fresh, now);
      if (check !== "clear") {
        result[check === "stopped" ? "stopped" : "postponed"] += 1;
        continue;
      }
      const live = await liveThreadFacts(gmail, fresh);
      if (!live) {
        continue;
      }
      if (live.followupsSoFar >= totalSteps(fresh)) {
        await stopSequence(fresh, "followups_used_up");
        result.stopped += 1;
        continue;
      }
      // Shutdown has begun: no new follow-up is started; the next process sends it.
      if (!externalWritesOpen()) {
        console.log(`Sequence ${row.id}: step not started, Aadi is restarting`);
        break;
      }
      await sendSequenceStep({
        sequenceId: fresh.id,
        stepNo,
        account,
        fromAddress,
        threadId: fresh.thread_id,
        to: sequenceRecipient(fresh),
        cc: getSalesSequenceStep(fresh.id, stepNo)?.cc ?? undefined,
        subject: replySubject(fresh.subject),
        inReplyTo: live.inReplyTo,
        references: live.references,
        body: prepared.body,
        revision: prepared.revision,
        signatureHtml: await signatureHtmlFor(account),
        selfAddresses,
        now,
      });
      result.sent += 1;
      break;
    } catch (error) {
      if (error instanceof SequenceSendRefusedError) {
        console.log(`Sequence ${row.id}: send refused reason=${error.reason}`);
        // He paused, changed or stopped it while the email was being checked: his word
        // stands, and the next tick reads it afresh.
        if (!sameToSend(getSalesSequence(row.id), prepared.revision)) {
          continue;
        }
        if (error.hold) {
          break;
        }
        await stopSequence(row, `refused:${error.reason}`);
        await tellOwner(
          api,
          `Stopped follow-ups to ${displayName(row)}: a safety check refused the send (${error.reason}).`,
        );
        result.stopped += 1;
        continue;
      }
      if (error instanceof SequenceSendPostponedError) {
        // Shutdown began and the gate refused it before Gmail. The claim is already
        // released; its time is kept, so the next process sends it as planned.
        console.log(`Sequence ${row.id}: step ${stepNo} postponed, Aadi is restarting; nothing was sent`);
        break;
      }
      if (error instanceof SequenceSendRejectedError) {
        if (error.status === 400) {
          await stopSequence(row, "send_rejected");
          await tellOwner(
            api,
            `Stopped follow-ups to ${displayName(row)}: Gmail refused the email as invalid.`,
          );
          result.stopped += 1;
        } else {
          postponeSalesSequence(row.id, new Date(now.getTime() + RETRY_AFTER_MS).toISOString());
        }
        continue;
      }
      if (error instanceof SequenceSendUnconfirmedError) {
        break;
      }
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`Sequence ${row.id}: send step failed (${errorType})`);
      break;
    }
  }
  console.log(
    `Sequence tick: scanned=${result.scanned} stopped=${result.stopped} postponed=${result.postponed} sent=${result.sent}`,
  );
  return result;
}

/** How many follow-ups this sequence has in all: 4 for a Start tap, his own number
 *  (plus any he sent himself) for a command. */
function totalSteps(row: SalesSequenceRecord): number {
  return row.total_steps ?? SEQUENCE_STEPS;
}

export function progress(row: SalesSequenceRecord): string {
  if (row.status === "proposed") {
    return row.approved_at ? "approved, waiting for its draft to go out" : "not started, on a Start card";
  }
  return `${row.manual_followups + row.steps_sent} of ${totalSteps(row)} follow-ups sent`;
}

/** A follow-up taken for sending whose outcome isn't recorded yet. A pause or stop can't
 *  call it back: it may already be in their inbox. */
export function followupInFlight(row: SalesSequenceRecord): boolean {
  return row.status === "active" && listSalesSequenceSteps(row.id).some((step) => step.status === "sending");
}

/** What he has to be told about those, after a pause or a stop. */
export function inFlightNote(rows: readonly SalesSequenceRecord[], done: "paused" | "stopped"): string {
  if (rows.length === 0) return "";
  const who = rows.map((row) => listLine(row)).join(", ");
  const after = done === "paused" ? "Nothing after it goes out until he resumes." : "Nothing after it will be sent.";
  return `Already on its way: ${rows.length === 1 ? "a follow-up" : "follow-ups"} to ${who} ${rows.length === 1 ? "was" : "were"} being sent when this was ${done}, so ${rows.length === 1 ? "it" : "they"} may have gone out. ${after}`;
}

/** One line per sequence, for a result that names several. */
export function sequenceList(rows: readonly SalesSequenceRecord[]): string {
  return rows.map((row) => `- ${listLine(row)} (${progress(row)})`).join("\n");
}

/** Evidence of a change he asked for. The reply tells him: code shows no line for it. */
export function recordSequenceChange(row: SalesSequenceRecord, change: string, line: string): void {
  recordEmailOutcome(`sequence:${change}:${row.id}:${row.revision}`, line, undefined, undefined, { shown: false });
}

/** The owner's stop, typed or spoken: running sequences, ones waiting for a draft, and Start
 *  cards he hasn't tapped. The tool result is exactly what was stopped. */
export async function stopSequenceFromTool(
  target: string,
  turn: Pick<ToolTurn, "confirmation">,
): Promise<string> {
  allowOwnerChatStopSequence(turn.confirmation);
  const rows = listOpenSalesSequences();
  if (rows.length === 0) {
    return toolOutcome("no_op", "Nothing stopped: there are no active follow-up sequences.");
  }
  const match = matchSequencesForStop(rows, target);
  const options = sequenceList;
  if (match.kind === "none") {
    return toolOutcome("no_op", `Nothing stopped: no active sequence matches "${target}". Active sequences:\n${options(rows)}`);
  }
  if (match.kind === "ambiguous") {
    return toolOutcome("refused", `Nothing stopped yet: "${target}" matches more than one sequence. Ask ${OWNER_NAME} which:\n${options(match.rows)}`);
  }
  const stopped: SalesSequenceRecord[] = [];
  const inFlight: SalesSequenceRecord[] = [];
  for (const row of match.rows) {
    const sending = followupInFlight(row);
    if (await stopSequence(row, "owner_stop")) {
      stopped.push(row);
      if (sending) inFlight.push(row);
      recordSequenceChange(row, "stopped", `Stopped follow-ups to ${listLine(row)}.${sending ? " One was already being sent and may have gone out." : ""}`);
    }
  }
  if (stopped.length === 0) {
    return toolOutcome("no_op", "Nothing stopped: that sequence had already ended.");
  }
  const line = `Stopped ${stopped.length === 1 ? "this sequence" : `these ${stopped.length} sequences`}. No ${inFlight.length > 0 ? "further" : "more"} automatic emails will go to:\n${options(stopped)}`;
  return toolOutcome("ok", [line, inFlightNote(inFlight, "stopped"), NOT_SHOWN_TO_HIM].filter(Boolean).join("\n"));
}

function clockText(at: Date, timeZone: string, withDay: boolean): string {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone,
    ...(withDay ? { weekday: "short", day: "numeric", month: "short" } : {}),
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  } as Intl.DateTimeFormatOptions).format(at);
}

function theirClock(at: Date, zone: string): string {
  if (/^[+-]\d{2}:\d{2}$/.test(zone)) {
    const { minutes } = localClock(at, zone);
    const hour = Math.floor(minutes / 60);
    return `${hour % 12 || 12}:${String(minutes % 60).padStart(2, "0")} ${hour < 12 ? "am" : "pm"}`;
  }
  return clockText(at, zone, false);
}

export function nextSendLabel(row: SalesSequenceRecord, now: Date): string {
  const step = listSalesSequenceSteps(row.id).find((item) => item.step_no === row.current_step);
  if (step?.status === "sending") {
    return "sending";
  }
  if (planFacts(row).unapproved) {
    return "paused until you approve its new wording";
  }
  const dueAt = salesSequenceDueAt(row);
  if (row.paused_at || !dueAt) {
    return "paused";
  }
  const due = new Date(dueAt);
  const at = nextSendWindow(due > now ? due : now, row.prospect_timezone);
  const ist = `${clockText(at, TIME_ZONE, true)} IST`;
  if (!row.prospect_timezone) {
    return `next ${ist}, once their time zone is checked`;
  }
  const label = zoneLabel(row.prospect_timezone);
  return label === "India" ? `next ${ist}` : `next ${ist} (${theirClock(at, row.prospect_timezone)} ${label})`;
}

export function sequencesPanel(now = new Date()): {
  text: string;
  keyboard: InlineKeyboard | undefined;
} {
  const waiting = listDraftSalesSequences().filter((row) => row.approved_at);
  const rows = [...listActiveSalesSequences(), ...waiting];
  if (rows.length === 0) {
    return { text: "No active follow-up sequences.", keyboard: undefined };
  }
  const keyboard = new InlineKeyboard();
  for (const row of rows) {
    keyboard.text(`Stop ${displayName(row)}`.slice(0, 60), `seq:stop:${row.id}`).row();
  }
  const lines = rows.map(
    (row) => row.status === "proposed"
      ? `- ${listLine(row)}\n  ${progress(row)}: '${row.subject}'`
      : `- ${zoneLine(row)}\n  step ${row.current_step} of ${totalSteps(row)}, ${nextSendLabel(row, now)}`,
  );
  const off = config.sequencesEnabled
    ? ""
    : "\n\nSending is switched off (SEQUENCES_ENABLED), so nothing goes out until it's on.";
  return { text: `Active follow-up sequences:\n${lines.join("\n")}${off}`, keyboard };
}

export async function handleSequencesCommand(ctx: Context): Promise<void> {
  if (!allowInboundCommands(ctx.message)) {
    await ctx.reply("A forwarded message can't do that.");
    return;
  }
  const panel = sequencesPanel();
  await ctx.reply(panel.text, panel.keyboard ? { reply_markup: panel.keyboard } : {});
}

export async function handleSequenceStopCallback(ctx: Context): Promise<void> {
  await ctx.answerCallbackQuery().catch(() => undefined);
  const match = /^seq:stop:(\d+)$/.exec(ctx.callbackQuery?.data ?? "");
  const row = match ? getSalesSequence(Number(match[1])) : undefined;
  const sending = row ? followupInFlight(row) : false;
  const stopped = row?.status === "active" || row?.status === "proposed" ? await stopSequence(row, "owner_stop") : false;
  if (stopped && row) {
    recordSequenceChange(row, "stopped", `Stopped follow-ups to ${listLine(row)}.${sending ? " One was already being sent and may have gone out." : ""}`);
  }
  const panel = sequencesPanel();
  const heading = row
    ? stopped
      ? `Stopped: ${listLine(row)} (${progress(row)}).${sending ? " A follow-up was already being sent, so it may have gone out; nothing after it will." : ""}`
      : `Already ended: ${listLine(row)}.`
    : "That sequence no longer exists.";
  const text = `${heading}\n\n${panel.text}`;
  const extra = panel.keyboard ? { reply_markup: panel.keyboard } : { reply_markup: undefined };
  await ctx.editMessageText(text, extra).catch(async () => {
    await ctx.reply(text, panel.keyboard ? { reply_markup: panel.keyboard } : {});
  });
}

/** The owner's correction, typed or spoken: "Munil is in New York". Owner-set zones
 *  are never looked up again. */
export function setSequenceTimezoneFromTool(
  input: { target: string; timezone: string },
  turn: Pick<ToolTurn, "confirmation">,
): string {
  allowOwnerChatSequenceTimezone(turn.confirmation);
  const zone = zoneFromWords(input.timezone);
  if (!zone) {
    return toolOutcome("refused", `Nothing changed: I don't know the time zone for "${input.timezone}". Ask ${OWNER_NAME} for a city or a zone such as Pacific, Eastern or IST.`);
  }
  const rows = listActiveSalesSequences();
  if (rows.length === 0) {
    return toolOutcome("no_op", "Nothing changed: there are no active follow-up sequences.");
  }
  const match = matchSequencesForStop(rows, input.target);
  const options = (items: SalesSequenceRecord[]): string =>
    items.map((row) => `- ${zoneLine(row)}`).join("\n");
  if (match.kind === "none") {
    return toolOutcome("no_op", `Nothing changed: no active sequence matches "${input.target}". Active sequences:\n${options(rows)}`);
  }
  if (match.kind !== "one") {
    return toolOutcome("refused", `Nothing changed yet: "${input.target}" matches more than one sequence. Ask ${OWNER_NAME} which:\n${options(match.rows)}`);
  }
  const row = match.rows[0]!;
  setSalesSequenceTimezone(row.id, zone, "owner");
  console.log(`Sequence ${row.id}: timezone set by owner`);
  const line = `Set: ${zoneLine({ ...row, prospect_timezone: zone, prospect_timezone_source: "owner" })}. Follow-ups now go out Mon-Fri 9am-5pm their time.`;
  recordSequenceChange(row, `timezone:${zone}`, line);
  return toolOutcome("ok", `${line} ${NOT_SHOWN_TO_HIM}`);
}

export function registerSequenceSend(api: Api): IntervalJob | undefined {
  if (!config.sequencesEnabled) {
    console.log("Sequence sending off (SEQUENCES_ENABLED).");
    return undefined;
  }
  const job = everyMs(
    "sequence-send",
    TICK_INTERVAL_MS,
    async () => {
      await runSequenceTick(api);
    },
    { jobTimeoutMs: TICK_TIMEOUT_MS },
  );
  console.log("Sequence send scheduled every 5 min.");
  return job;
}
