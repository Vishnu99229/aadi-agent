import { randomUUID } from "node:crypto";
import { google, type calendar_v3, type gmail_v1 } from "googleapis";
import { config } from "./config.js";
import {
  claimCommandSend,
  markCommandSendUnconfirmed,
  recordCommandSendSent,
  releaseCommandSend,
} from "./db.js";
import { parseAddressList, type ParsedMailbox } from "./mail_helpers.js";
import { getGoogleAccount, loadGoogleAccounts } from "./google/auth.js";
import { gmailClient } from "./google/mail.js";
import {
  findSlots,
  formatSlotIst,
  type BusyInterval,
} from "./meeting_slots.js";
import { isSelfEmail } from "./mom_logic.js";
import { allowOwnerChatCreateEvent } from "./security/send_approval.js";
import { assertTestSeam } from "./test_seam.js";
import { confirmAction, declined, failedAction, noChange, unconfirmedAction } from "./receipt.js";
import { askOwner, holdAddressForOwnerChoice } from "./email_outcomes.js";
import { createOnce, sendOnce, rejectionReason, UNRESOLVED_CREATE_TEXT } from "./calendar_writes.js";

const TIME_ZONE = "Asia/Kolkata";
const WORK_SEARCH = "-in:chats";

export interface OwnerMeetingInput {
  person: string;
  title?: string;
  startTime?: string;
  endTime?: string;
  durationMinutes?: number;
  confirmation: { chatId: number; messageId: number } | undefined;
  /** His own words for this turn: an address typed there is his choice. */
  ownerText?: string;
}

export interface OwnerMeetingInsert {
  title: string;
  startIso: string;
  endIso: string;
  attendeeEmail: string;
  attendeeName: string;
  sendUpdates: "all";
  guestsCanSeeOtherGuests: true;
}

export type OwnerMeetingLookup =
  | { kind: "one"; mailbox: ParsedMailbox }
  | { kind: "several"; mailboxes: ParsedMailbox[] }
  | { kind: "none" };

interface OwnerMeetingHooks {
  lookup?: (person: string) => Promise<OwnerMeetingLookup>;
  loadBusy?: (timeMin: Date, timeMax: Date) => Promise<BusyInterval[]>;
  insert?: (event: OwnerMeetingInsert) => Promise<{
    hangoutLink?: string;
    htmlLink?: string;
  }>;
  insertCommand?: (event: CommandEventInsert) => Promise<{
    id?: string;
    hangoutLink?: string;
    htmlLink?: string;
  }>;
}

let testHooks: OwnerMeetingHooks = {};

export function setOwnerMeetingTestHooks(hooks: OwnerMeetingHooks): void {
  assertTestSeam("setOwnerMeetingTestHooks");
  testHooks = hooks;
}

export function resetOwnerMeetingTestHooks(): void {
  testHooks = {};
}

function isValidIso(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

function nameTokens(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .map((token) => token.trim())
    .filter((token) => token.length >= 2);
}

export function mailboxMatchesName(
  query: string,
  mailbox: ParsedMailbox,
): boolean {
  const tokens = nameTokens(query);
  if (tokens.length === 0) {
    return false;
  }
  const hay = `${mailbox.name} ${mailbox.email} ${mailbox.email.split("@")[0]}`.toLowerCase();
  return tokens.every((token) => hay.includes(token));
}

function collectMailboxes(
  headers: gmail_v1.Schema$MessagePartHeader[] | undefined,
): ParsedMailbox[] {
  const names = ["From", "To", "Cc"];
  const found: ParsedMailbox[] = [];
  for (const name of names) {
    const value =
      headers?.find((item) => item.name?.toLowerCase() === name.toLowerCase())
        ?.value ?? "";
    found.push(...parseAddressList(value));
  }
  return found;
}

async function lookupPerson(person: string): Promise<OwnerMeetingLookup> {
  if (testHooks.lookup) {
    return testHooks.lookup(person);
  }
  const trimmed = person.trim();
  if (trimmed.includes("@")) {
    const parsed = parseAddressList(trimmed);
    const mailbox = parsed[0];
    if (!mailbox || isSelfEmail(mailbox.email)) {
      return { kind: "none" };
    }
    return { kind: "one", mailbox };
  }
  const account = await getGoogleAccount("work");
  const gmail = gmailClient(account);
  const quoted = trimmed.replace(/"/g, "");
  const query = `{from:"${quoted}" to:"${quoted}" cc:"${quoted}"} ${WORK_SEARCH}`;
  const listed = await gmail.users.messages.list({
    userId: "me",
    q: query,
    maxResults: 20,
  });
  const unique = new Map<string, ParsedMailbox>();
  for (const message of listed.data.messages ?? []) {
    if (!message.id) {
      continue;
    }
    const full = await gmail.users.messages.get({
      userId: "me",
      id: message.id,
      format: "metadata",
      metadataHeaders: ["From", "To", "Cc"],
    });
    for (const mailbox of collectMailboxes(full.data.payload?.headers)) {
      if (isSelfEmail(mailbox.email)) {
        continue;
      }
      if (!mailboxMatchesName(trimmed, mailbox)) {
        continue;
      }
      unique.set(mailbox.email, mailbox);
    }
  }
  const mailboxes = [...unique.values()];
  if (mailboxes.length === 0) {
    return { kind: "none" };
  }
  if (mailboxes.length === 1) {
    return { kind: "one", mailbox: mailboxes[0]! };
  }
  return { kind: "several", mailboxes };
}

function formatMailboxOption(item: ParsedMailbox): string {
  return item.name && item.name.toLowerCase() !== item.email
    ? `${item.name} <${item.email}>`
    : item.email;
}

function defaultTitle(person: string, mailbox: ParsedMailbox): string {
  const name = mailbox.name.trim() || person.trim();
  const display =
    name && !name.includes("@")
      ? name
      : person.trim() || mailbox.email.split("@")[0] || mailbox.email;
  return `Vishnu <> ${display}`;
}

function slotClash(
  start: Date,
  end: Date,
  busy: BusyInterval[],
): boolean {
  return busy.some((item) => start < item.end && end > item.start);
}

async function loadBusy(timeMin: Date, timeMax: Date): Promise<BusyInterval[]> {
  if (testHooks.loadBusy) {
    return testHooks.loadBusy(timeMin, timeMax);
  }
  const accounts = await loadGoogleAccounts();
  const busy: BusyInterval[] = [];
  for (const account of accounts) {
    const calendar = google.calendar({ version: "v3", auth: account.client });
    const response = await calendar.freebusy.query({
      requestBody: {
        timeMin: timeMin.toISOString(),
        timeMax: timeMax.toISOString(),
        timeZone: TIME_ZONE,
        items: [{ id: "primary" }],
      },
    });
    for (const period of response.data.calendars?.primary?.busy ?? []) {
      if (period.start && period.end) {
        busy.push({ start: new Date(period.start), end: new Date(period.end) });
      }
    }
  }
  return busy;
}

function offerSlots(now: Date, busy: BusyInterval[], durationMinutes: number): string {
  const slots = findSlots({
    now,
    busy,
    durationMinutes,
    hours: config.meetingHours,
    breakMinutes: config.meetingBreak,
    bufferMinutes: config.meetingBufferMinutes,
    minNoticeHours: config.meetingMinNoticeHours,
    horizonDays: config.meetingHorizonDays,
    slotsToOffer: config.meetingSlotsToOffer,
    timezone: config.meetingTimezone,
  });
  // Asking for a time is his to answer: the slots come from the calendars, as data.
  if (slots.length === 0) {
    askOwner({ kind: "input_required", author: "code", operation: "meeting_time", fields: ["time"],
      text: "Nothing booked yet: there are no free slots on either calendar in the next week. What time should it be?" });
    return declined("No free 30-minute slots on either calendar in the next week. Give me a time.");
  }
  const lines = slots.map((slot) => formatSlotIst(slot));
  askOwner({ kind: "input_required", author: "code", operation: "meeting_time", fields: ["time"],
    text: "Nothing booked yet: which time? Free on your calendars:", choices: lines.map((label) => ({ label })) });
  return declined(`I have not created anything. Free slots: ${lines.join("; ")}. Which one?`);
}

function meetLinkFromEvent(event: calendar_v3.Schema$Event): string | undefined {
  if (event.hangoutLink) {
    return event.hangoutLink;
  }
  const video = event.conferenceData?.entryPoints?.find(
    (entry) => entry.entryPointType === "video" && entry.uri,
  );
  return video?.uri ?? undefined;
}

/** Everything before the request happens here; the returned call only sends it. */
async function prepareWorkMeeting(
  event: OwnerMeetingInsert,
): Promise<() => Promise<{ hangoutLink?: string; htmlLink?: string }>> {
  const hook = testHooks.insert;
  if (hook) {
    return async () => hook(event);
  }
  const account = await getGoogleAccount("work");
  const calendar = google.calendar({ version: "v3", auth: account.client });
  return async () => {
    const created = await calendar.events.insert({
      calendarId: "primary",
      conferenceDataVersion: 1,
      sendUpdates: event.sendUpdates,
      requestBody: {
        summary: event.title,
        start: { dateTime: event.startIso, timeZone: TIME_ZONE },
        end: { dateTime: event.endIso, timeZone: TIME_ZONE },
        attendees: [{ email: event.attendeeEmail, displayName: event.attendeeName }],
        guestsCanSeeOtherGuests: true,
        conferenceData: {
          createRequest: {
            requestId: randomUUID(),
            conferenceSolutionKey: { type: "hangoutsMeet" },
          },
        },
      },
    }, sendOnce());
    return {
      hangoutLink: meetLinkFromEvent(created.data),
      htmlLink: created.data.htmlLink ?? undefined,
    };
  };
}

function formatWhen(startIso: string, endIso: string): string {
  const start = new Date(startIso);
  const end = new Date(endIso);
  const day = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE,
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(start);
  const clock = (iso: Date) =>
    new Intl.DateTimeFormat("en-GB", {
      timeZone: TIME_ZONE,
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    }).format(iso);
  return `${day}, ${clock(start)}–${clock(end)} IST`;
}

export async function createOwnerMeeting(
  input: OwnerMeetingInput,
): Promise<string> {
  try {
    allowOwnerChatCreateEvent(input.confirmation);
  } catch {
    return declined("Not created: only Vishnu's own chat message can create a meeting.", "Not created: only Vishnu's own chat message can create a meeting.");
  }

  const person = input.person.trim();
  if (!person) {
    return declined("Not created: I need the person's name or email.");
  }

  const lookup = await lookupPerson(person);
  if (lookup.kind === "none") {
    const text = `Not created: no work-mail From/To/Cc match for "${person}". Paste their email.`;
    return declined(text, text);
  }
  if (lookup.kind === "several") {
    const options = lookup.mailboxes.map(formatMailboxOption).join(" or ");
    askOwner({ kind: "choice", author: "code", operation: "create_meeting",
      text: `More than one address matched "${person}", so nothing was created. Which one?`,
      choices: lookup.mailboxes.map((mailbox) => ({ label: formatMailboxOption(mailbox), ref: `mailbox:${mailbox.email.toLowerCase()}` })) });
    return declined(`Not created: several matches — ${options}? Vishnu is shown them to choose from; do not pick one.`);
  }

  const mailbox = lookup.mailbox;
  // He may be choosing between addresses right now: one of them is never picked for him.
  const held = holdAddressForOwnerChoice(mailbox.email, input.ownerText);
  if (held) return held;
  const duration =
    typeof input.durationMinutes === "number" &&
    Number.isFinite(input.durationMinutes) &&
    input.durationMinutes > 0
      ? Math.round(input.durationMinutes)
      : config.meetingDefaultMinutes;
  const title = input.title?.trim() || defaultTitle(person, mailbox);
  const startIso = input.startTime?.trim() ?? "";
  const endIso = input.endTime?.trim() ?? "";

  if (!startIso) {
    const now = new Date();
    const horizon = new Date(
      now.getTime() + config.meetingHorizonDays * 24 * 60 * 60 * 1000,
    );
    const busy = await loadBusy(now, horizon);
    return offerSlots(now, busy, duration);
  }

  if (!isValidIso(startIso)) {
    return declined("Not created: start_time must be ISO 8601 with a +05:30 offset.");
  }
  const start = new Date(startIso);
  const end = endIso && isValidIso(endIso)
    ? new Date(endIso)
    : new Date(start.getTime() + duration * 60_000);
  if (!(end.getTime() > start.getTime())) {
    return declined("Not created: end_time must be after start_time.");
  }

  const busy = await loadBusy(
    new Date(start.getTime() - 60_000),
    new Date(end.getTime() + 60_000),
  );
  if (slotClash(start, end, busy)) {
    const now = new Date();
    const horizon = new Date(
      now.getTime() + config.meetingHorizonDays * 24 * 60 * 60 * 1000,
    );
    const weekBusy = await loadBusy(now, horizon);
    return declined(`Not created: that time clashes with an existing event. ${offerSlots(now, weekBusy, duration)}`, "Not created: that time clashes with something already on your calendar.");
  }

  const insert: OwnerMeetingInsert = {
    title,
    startIso: start.toISOString(),
    endIso: end.toISOString(),
    attendeeEmail: mailbox.email,
    attendeeName: mailbox.name || person,
    sendUpdates: "all",
    guestsCanSeeOtherGuests: true,
  };
  const send = await prepareWorkMeeting(insert);
  const result = await createOnce(
    { account: "work", start: insert.startIso, attendees: [mailbox.email], title },
    send,
  );
  const when = formatWhen(start.toISOString(), end.toISOString());
  const attendee = formatMailboxOption(mailbox);
  if (result.kind === "exists") {
    const text = `Already on your calendar: ${title}, ${when}. An earlier attempt did create it, so I didn't make another.`;
    return noChange(text, text);
  }
  if (result.kind === "unresolved") {
    const text = `Not created: ${UNRESOLVED_CREATE_TEXT}`;
    return declined(text, text);
  }
  if (result.kind === "rejected") {
    const text = `Not created: ${rejectionReason(result)}. Nothing was created.`;
    return failedAction(text, text);
  }
  if (result.kind === "unconfirmed") {
    const line = `Outcome unknown: Google Calendar didn't confirm creating ${title} (${when}). It may or may not exist; check your calendar before asking again.`;
    return unconfirmedAction(`Not confirmed: ${line} Do not say it was or wasn't created, and do not try again.`, line);
  }
  const created = result.value;
  const lines = [
    `Created: ${title}`,
    `When: ${when}`,
    `Attendee: ${attendee}`,
  ];
  if (created.hangoutLink) {
    lines.push(`Meet: ${created.hangoutLink}`);
  } else {
    lines.push("No Meet link came back from Google.");
  }
  lines.push("Invite emailed to the attendee.");
  confirmAction(lines.join("\n"));
  return lines.join("\n");
}

// ---- Calendar on command, while SEND_ON_COMMAND_ENABLED is on. No card. ----

export interface CommandEventInsert {
  title: string;
  /** Which Google account receives the event. Defaults to work. */
  account?: "work" | "personal";
  startIso?: string;
  endIso?: string;
  /** An all-day event: YYYY-MM-DD, with the end day exclusive. */
  startDate?: string;
  endDate?: string;
  attendees: ParsedMailbox[];
}

const PAST_GRACE_MS = 5 * 60 * 1000;

/** Delivery safety only: the toggle, and an invite can reach only addresses resolved
 *  from what Vishnu named. */
export function evaluateCommandEventGate(input: {
  enabled: boolean;
  attendees: readonly ParsedMailbox[];
  resolved: ReadonlySet<string>;
}): { ok: true } | { ok: false; reason: string } {
  if (!input.enabled) {
    return { ok: false, reason: "disabled" };
  }
  for (const attendee of input.attendees) {
    const email = attendee.email.toLowerCase();
    if (!input.resolved.has(email)) {
      return { ok: false, reason: "attendee_not_resolved" };
    }
    if (isSelfEmail(email)) {
      return { ok: false, reason: "attendee_is_self" };
    }
  }
  return { ok: true };
}

/** Exact start and end from what the model passed, or why it can't be used. */
export function parseCommandTimes(input: {
  startTime?: string;
  endTime?: string;
  durationMinutes?: number;
  now: Date;
}): { startIso: string; endIso: string } | { problem: string } {
  const startIso = input.startTime?.trim() ?? "";
  if (!isValidIso(startIso)) {
    return { problem: "start_time must be ISO 8601 with a +05:30 offset." };
  }
  const start = new Date(startIso);
  if (start.getTime() < input.now.getTime() - PAST_GRACE_MS) {
    return { problem: "that time has already passed." };
  }
  const duration =
    typeof input.durationMinutes === "number" && input.durationMinutes > 0
      ? Math.round(input.durationMinutes)
      : config.meetingDefaultMinutes;
  const endIso = input.endTime?.trim() ?? "";
  const end =
    endIso && isValidIso(endIso)
      ? new Date(endIso)
      : new Date(start.getTime() + duration * 60_000);
  if (end.getTime() <= start.getTime()) {
    return { problem: "end_time must be after start_time." };
  }
  return { startIso: start.toISOString(), endIso: end.toISOString() };
}

export async function freeSlotsText(durationMinutes: number | undefined, now: Date): Promise<string> {
  const duration =
    typeof durationMinutes === "number" && durationMinutes > 0
      ? Math.round(durationMinutes)
      : config.meetingDefaultMinutes;
  const horizon = new Date(now.getTime() + config.meetingHorizonDays * 24 * 60 * 60 * 1000);
  return offerSlots(now, await loadBusy(now, horizon), duration);
}

/** Everything before the request happens here; the returned call only sends it. */
async function prepareCommandEvent(
  event: CommandEventInsert,
): Promise<() => Promise<{ id?: string; hangoutLink?: string; htmlLink?: string }>> {
  const hook = testHooks.insertCommand;
  if (hook) {
    return async () => hook(event);
  }
  const account = await getGoogleAccount(event.account === "personal" ? "personal" : "work");
  const calendar = google.calendar({ version: "v3", auth: account.client });
  const invites = event.attendees.length > 0;
  return async () => {
    const created = await calendar.events.insert({
      calendarId: "primary",
      sendUpdates: invites ? "all" : "none",
      ...(invites ? { conferenceDataVersion: 1 } : {}),
      requestBody: {
        summary: event.title,
        start: event.startDate
          ? { date: event.startDate }
          : { dateTime: event.startIso, timeZone: TIME_ZONE },
        end: event.endDate
          ? { date: event.endDate }
          : { dateTime: event.endIso, timeZone: TIME_ZONE },
        ...(invites
          ? {
              attendees: event.attendees.map((item) => ({
                email: item.email,
                displayName: item.name || undefined,
              })),
              guestsCanSeeOtherGuests: true,
              conferenceData: {
                createRequest: {
                  requestId: randomUUID(),
                  conferenceSolutionKey: { type: "hangoutsMeet" },
                },
              },
            }
          : {}),
      },
    }, sendOnce());
    return {
      id: created.data.id ?? undefined,
      hangoutLink: meetLinkFromEvent(created.data),
      htmlLink: created.data.htmlLink ?? undefined,
    };
  };
}

/** Said alongside the event, because a clash doesn't stop it. A failed lookup just
 *  means no warning. */
async function clashNote(startIso: string | undefined, endIso: string | undefined): Promise<string[]> {
  if (!startIso || !endIso) {
    return [];
  }
  const start = new Date(startIso);
  const end = new Date(endIso);
  try {
    const busy = await loadBusy(new Date(start.getTime() - 60_000), new Date(end.getTime() + 60_000));
    return slotClash(start, end, busy) ? ["Heads up: this overlaps something already on your calendar."] : [];
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.log(`Command event: clash check failed (${errorType})`);
    return [];
  }
}

/** The gated call behind create_event and book_meeting. Own message, then the gate,
 *  then the claim, then Calendar. The claim means a repeat can't invite twice. */
export async function createCommandEvent(input: {
  key: string;
  confirmation: { chatId: number; messageId: number } | undefined;
  event: CommandEventInsert;
  /** The addresses resolved from what he named. */
  resolved: ReadonlySet<string>;
}): Promise<
  | { ok: true; eventId?: string; hangoutLink?: string; clash: string[] }
  | CommandFailure
> {
  try {
    allowOwnerChatCreateEvent(input.confirmation);
  } catch {
    return { ok: false, text: "only Vishnu's own message can do that.", outcome: "refused" };
  }
  const gate = evaluateCommandEventGate({
    enabled: config.sendOnCommandEnabled,
    attendees: input.event.attendees,
    resolved: input.resolved,
  });
  if (!gate.ok) {
    return { ok: false, text: `a delivery check refused it (${gate.reason}).`, outcome: "refused" };
  }
  if (!claimCommandSend({ key: input.key, account: input.event.account === "personal" ? "personal" : "work", threadId: null })) {
    return { ok: false, text: "this command was already handled.", outcome: "no_op" };
  }
  const clash = await clashNote(input.event.startIso, input.event.endIso);
  let send: Awaited<ReturnType<typeof prepareCommandEvent>>;
  try {
    send = await prepareCommandEvent(input.event);
  } catch (error) {
    // Nothing was sent: the same command may try again.
    releaseCommandSend(input.key);
    console.error(`Command event: provider=calendar status=not_sent (${error instanceof Error ? error.name : "UnknownError"})`);
    return { ok: false, text: "I couldn't reach that calendar account, so nothing was created.", outcome: "failed" };
  }
  const result = await createOnce({
    account: input.event.account === "personal" ? "personal" : "work",
    start: input.event.startIso ?? input.event.startDate ?? "",
    attendees: input.event.attendees.map((item) => item.email),
    title: input.event.title,
  }, send);
  if (result.kind === "unconfirmed") {
    markCommandSendUnconfirmed(input.key);
    return {
      ok: false,
      text: "Google Calendar didn't confirm it, so it may or may not exist. I won't try again. Check your calendar.",
      outcome: "uncertain",
    };
  }
  if (result.kind !== "created") {
    // This command attempted nothing that took effect.
    releaseCommandSend(input.key);
    if (result.kind === "exists") {
      return {
        ok: false, outcome: "no_op", whole: true,
        text: "It's already on your calendar: an earlier attempt did create it, so I didn't make another.",
      };
    }
    if (result.kind === "unresolved") return { ok: false, text: UNRESOLVED_CREATE_TEXT, outcome: "refused" };
    return { ok: false, text: `${rejectionReason(result)}. Nothing was created.`, outcome: "failed" };
  }
  const created = result.value;
  recordCommandSendSent(input.key, created.id ?? "unknown");
  console.log("Command event: provider=calendar status=created");
  return { ok: true, eventId: created.id, hangoutLink: created.hangoutLink, clash };
}

/** A calendar command that didn't complete. `whole`: the text needs no "Not booked:" lead. */
interface CommandFailure {
  ok: false;
  text: string;
  outcome: "refused" | "no_op" | "failed" | "uncertain";
  whole?: true;
}

/** A calendar command that didn't complete, stated as what its record shows. */
function statedCommandFailure(lead: string, result: CommandFailure): string {
  if (result.outcome === "uncertain") {
    return unconfirmedAction(`Not confirmed: ${result.text}`, `Outcome unknown: ${result.text}`);
  }
  const text = result.whole ? result.text : `${lead}: ${result.text}`;
  if (result.outcome === "no_op") return noChange(text, text);
  if (result.outcome === "failed") return failedAction(text, text);
  return declined(text, text);
}

/** Calendar only: nobody is invited or emailed. */
export async function createOwnerCalendarEvent(input: {
  title: string;
  startTime?: string;
  endTime?: string;
  durationMinutes?: number;
  date?: string;
  confirmation: { chatId: number; messageId: number } | undefined;
  now: Date;
}): Promise<string> {
  const title = input.title.trim();
  if (!title) {
    return declined("Not created: I need a title.");
  }
  let event: CommandEventInsert;
  let when: string;
  const date = input.date?.trim() ?? "";
  if (date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return declined("Not created: date must be YYYY-MM-DD.");
    }
    const next = new Date(`${date}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    event = { title, startDate: date, endDate: next.toISOString().slice(0, 10), attendees: [] };
    when = `${date}, all day`;
  } else {
    if (!input.startTime?.trim()) {
      return declined("Not created: I need a time. Ask Vishnu when.");
    }
    const times = parseCommandTimes({ ...input, now: input.now });
    if ("problem" in times) {
      return declined(`Not created: ${times.problem}`);
    }
    event = { title, startIso: times.startIso, endIso: times.endIso, attendees: [] };
    when = formatWhen(times.startIso, times.endIso);
  }
  const chat = input.confirmation;
  const result = await createCommandEvent({
    key: `event:${chat?.chatId}:${chat?.messageId}:${title}:${event.startIso ?? event.startDate}`,
    confirmation: input.confirmation,
    event,
    resolved: new Set(),
  });
  if (!result.ok) {
    return statedCommandFailure("Not created", result);
  }
  const created = [`Created: ${title}`, `When: ${when}`, "Nobody was invited."];
  confirmAction(created.join("\n"));
  return [...created, ...result.clash].join("\n");
}

/** Called only once every attendee is resolved to exactly one address. */
export async function bookResolvedMeeting(input: {
  key: string;
  confirmation: { chatId: number; messageId: number } | undefined;
  title?: string;
  fallbackName: string;
  startIso: string;
  endIso: string;
  attendees: ParsedMailbox[];
  account?: "work" | "personal";
  now: Date;
}): Promise<{ text: string; booked: boolean; eventId?: string; open?: true }> {
  if (new Date(input.startIso).getTime() < input.now.getTime() - PAST_GRACE_MS) {
    return { text: declined("Not booked: that time has already passed.", "Not booked: that time has already passed."), booked: false, open: true };
  }
  const title =
    input.title?.trim() ||
    defaultTitle(input.fallbackName, input.attendees[0] ?? { email: "", name: "" });
  const result = await createCommandEvent({
    key: `${input.key}:${input.startIso}`,
    confirmation: input.confirmation,
    event: {
      title,
      startIso: input.startIso,
      endIso: input.endIso,
      attendees: input.attendees,
      account: input.account === "personal" ? "personal" : "work",
    },
    resolved: new Set(input.attendees.map((item) => item.email.toLowerCase())),
  });
  if (!result.ok) {
    // Not booked and not in doubt: the request stays open for another try.
    return { text: statedCommandFailure("Not booked", result), booked: false, ...(result.outcome === "uncertain" ? {} : { open: true as const }) };
  }
  const booked = [
    `Booked: ${title}`,
    `When: ${formatWhen(input.startIso, input.endIso)}`,
    `Attendees: ${input.attendees.map(formatMailboxOption).join(", ")}`,
    result.hangoutLink ? `Meet: ${result.hangoutLink}` : "No Meet link came back from Google.",
    "Invite emailed.",
  ];
  // Outside a dispatched tool call (a card tap) this records nothing: that path shows its own text.
  confirmAction(booked.join("\n"));
  return {
    text: [...booked, ...result.clash].join("\n"),
    booked: true,
    eventId: result.eventId,
  };
}
