import { google, type calendar_v3, type gmail_v1 } from "googleapis";
import {
  accountMatchesText,
  accountMatchesThread,
  extractEmailAddresses,
  gmailQueryForAccount,
  istDate,
  type AccountActivity,
  type AccountRecord,
  type InteractionLine,
} from "./account_logic.js";
import { allNotes, type NoteRecord } from "./db.js";
import { checkExecution } from "./execution_budget.js";
import { getGoogleAccount, GOOGLE_API_TIMEOUT_MS, isGoogleNotFound, type LoadedGoogleAccount } from "./google/auth.js";
import { gmailClient, messageHeader } from "./google/mail.js";
import { isSelfEmail } from "./mom_logic.js";
import { redactEmailCodes } from "./otp_redaction.js";
import { OWN_DOMAIN } from "./sequence_logic.js";
import { assertTestSeam } from "./test_seam.js";

/**
 * What happened with an account, read from his work mail, his work calendar and his meeting notes
 * each time it is asked for. It only reads: nothing is saved, so nothing can go stale.
 *
 * It reads as far as the request needs and stops when it has the answer. There is no limit on the
 * accounts, the emails opened, the pages or the time span. What bounds it is each request's own
 * timeout and the turn or job it runs in. A source that couldn't be read to the end is named in the
 * result and never counts as silence.
 */

/** The part of the past a request is about, and how far ahead it looks. */
export interface Timeframe {
  /** Everything from here on is wanted. Whatever came last before it is found too when there is nothing. */
  since: number;
  /** Nothing from here on is wanted. Without it: everything up to now, and every meeting ahead. */
  until?: number;
}

/** Only when something last happened: enough to date an account. */
export const NEWEST_ONLY: Timeframe = { since: Infinity };
export const WHOLE_HISTORY: Timeframe = { since: -Infinity };

/** Google turns requests away when one user has too many running. The rest wait their turn. */
const REQUESTS_AT_ONCE = 8;
/** The largest pages Gmail and Calendar give. Every page is read. */
const MAIL_PAGE = 500;
const CALENDAR_PAGE = 2500;
const EVENT_FIELDS =
  "nextPageToken,items(id,status,summary,description,start,recurrence,organizer(email,displayName,self),attendees(email,displayName,self,resource,responseStatus))";

let running = 0;
const queued: Array<() => void> = [];

async function inTurn<T>(request: () => Promise<T>): Promise<T> {
  if (running < REQUESTS_AT_ONCE) {
    running += 1;
  } else {
    await new Promise<void>((resolve) => queued.push(resolve));
  }
  try {
    return await request();
  } finally {
    const next = queued.shift();
    if (next) next();
    else running -= 1;
  }
}

let fakeCalendar: ((account: LoadedGoogleAccount) => calendar_v3.Calendar) | undefined;

export function setAccountCalendarForTests(
  fake: ((account: LoadedGoogleAccount) => calendar_v3.Calendar) | undefined,
): void {
  assertTestSeam("setAccountCalendarForTests");
  fakeCalendar = fake;
}

/** All the words of a message, HTML included, on one line: a name broken over two lines, or found
 *  only in an HTML mail, still counts. For matching only. */
function messageWords(part: gmail_v1.Schema$MessagePart | undefined): string {
  if (!part) {
    return "";
  }
  const type = part.mimeType?.toLowerCase();
  const raw = part.body?.data && !part.filename && (type === "text/plain" || type === "text/html")
    ? Buffer.from(part.body.data, "base64url").toString("utf8")
    : "";
  const own = type === "text/html"
    ? raw
        .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&amp;/gi, "&")
    : raw;
  return [own, ...(part.parts ?? []).map(messageWords)].join(" ").replace(/\s+/g, " ");
}

interface OpenedMessage extends InteractionLine {
  threadId: string;
  /** Really with the account, not only found by the search. */
  matches: boolean;
}

async function openMessage(
  gmail: gmail_v1.Gmail,
  account: AccountRecord,
  item: gmail_v1.Schema$Message,
): Promise<OpenedMessage | undefined> {
  const endClient = account.relationship === "end_client";
  const message = await inTurn(() =>
    gmail.users.messages.get({
      userId: "me",
      id: item.id!,
      format: endClient ? "full" : "metadata",
      metadataHeaders: ["From", "To", "Cc", "Subject", "Date"],
    }),
  )
    .then((response) => response.data)
    .catch((error: unknown) => {
      // Deleted since it was listed.
      if (isGoogleNotFound(error)) return undefined;
      throw error;
    });
  if (!message || message.labelIds?.includes("DRAFT")) {
    return undefined;
  }
  const header = (name: string): string => messageHeader(message.payload?.headers, name);
  const at = Number(message.internalDate) || Date.parse(header("Date"));
  if (!Number.isFinite(at)) {
    return undefined;
  }
  const from = header("From");
  const subject = header("Subject");
  return {
    kind: extractEmailAddresses(from).some(isOwnTeam) ? "email sent" : "email received",
    date: istDate(at),
    dateMs: at,
    text: redactEmailCodes(subject) || "(no subject)",
    threadId: message.threadId ?? item.id!,
    matches: accountMatchesThread(account, {
      from,
      to: [header("To"), header("Cc")].filter(Boolean).join(", "),
      subject,
      body: endClient ? `${message.snippet ?? ""}\n${messageWords(message.payload)}` : "",
    }),
  };
}

/**
 * The work-mail threads with an account into `found`, newest first, each by its newest message:
 * all of the timeframe, or the last one before it when it holds none.
 */
async function mailWith(account: AccountRecord, frame: Timeframe, found: InteractionLine[]): Promise<void> {
  const query = gmailQueryForAccount(account);
  if (!query) {
    throw new Error("No name or domain to search mail by.");
  }
  const gmail = gmailClient(await getGoogleAccount("work"));
  // A draft is not something that happened with them.
  const q = `(${query}) -in:drafts${frame.until === undefined ? "" : ` before:${Math.floor(frame.until / 1000)}`}`;
  // The newest alone is most often the first one opened, so nothing is opened alongside it.
  const together = frame.since === Infinity ? 1 : REQUESTS_AT_ONCE;
  const threads = new Set<string>();
  let pageToken: string | undefined;
  do {
    // Gmail lists the newest first.
    const listed = await inTurn(() =>
      gmail.users.messages.list({ userId: "me", q, maxResults: MAIL_PAGE, pageToken }),
    );
    const messages = (listed.data.messages ?? []).filter((item) => item.id);
    for (let from = 0; from < messages.length; from += together) {
      const batch = messages.slice(from, from + together).filter((item) => !threads.has(item.threadId ?? ""));
      for (const message of await Promise.all(batch.map((item) => openMessage(gmail, account, item)))) {
        if (!message) {
          continue;
        }
        if (found.length > 0 && message.dateMs < frame.since) {
          return;
        }
        if (message.matches && !threads.has(message.threadId)) {
          threads.add(message.threadId);
          const { kind, date, dateMs, text } = message;
          found.push({ kind, date, dateMs, text });
        }
      }
      if (found.length > 0 && frame.since === Infinity) {
        return;
      }
    }
    pageToken = listed.data.nextPageToken ?? undefined;
  } while (pageToken);
}

async function workCalendar(): Promise<calendar_v3.Calendar> {
  const work = await getGoogleAccount("work");
  return fakeCalendar
    ? fakeCalendar(work)
    : google.calendar({ version: "v3", auth: work.client, timeout: GOOGLE_API_TIMEOUT_MS });
}

/** Goes through every page, until `take` says it has what it needs. */
async function eachEvent(
  page: (pageToken: string | undefined) => Promise<{ data: calendar_v3.Schema$Events }>,
  take: (event: calendar_v3.Schema$Event) => boolean | void,
): Promise<void> {
  let pageToken: string | undefined;
  do {
    const token = pageToken;
    const listed = await inTurn(() => page(token));
    for (const event of listed.data.items ?? []) {
      if (take(event) === true) {
        return;
      }
    }
    pageToken = listed.data.nextPageToken ?? undefined;
  } while (pageToken);
}

/** Every event of his work calendar, past and coming. A repeating one is there once, with the
 *  occurrences that were changed on their own, so the list ends however long it repeats. */
async function allEvents(found: calendar_v3.Schema$Event[]): Promise<void> {
  const calendar = await workCalendar();
  await eachEvent(
    (pageToken) => calendar.events.list({ calendarId: "primary", maxResults: CALENDAR_PAGE, fields: EVENT_FIELDS, pageToken }),
    (event) => void found.push(event),
  );
}

function isOwnTeam(address: string): boolean {
  const email = address.trim().toLowerCase();
  return isSelfEmail(email) || email.endsWith(`@${OWN_DOMAIN}`);
}

/** The people of an event from outside his own team who haven't declined, as a To line. */
function outsideGuests(event: calendar_v3.Schema$Event): string {
  const attendees = event.attendees ?? [];
  const organizer = event.organizer;
  const people = [
    ...attendees.filter((person) => !person.resource && person.responseStatus !== "declined"),
    ...(organizer && !attendees.some((person) => person.email === organizer.email) ? [organizer] : []),
  ];
  return people
    .filter((person) => {
      const email = person.email?.trim().toLowerCase() ?? "";
      return email !== "" && !person.self && !isOwnTeam(email) && !email.endsWith("calendar.google.com");
    })
    .map((person) => `${person.displayName ?? ""} <${person.email}>`)
    .join(", ");
}

/** The event as a meeting with the account: one with someone from outside that he didn't decline. */
function meetingWith(account: AccountRecord, event: calendar_v3.Schema$Event): InteractionLine | undefined {
  const start = event.start?.dateTime ?? (event.start?.date ? `${event.start.date}T00:00:00+05:30` : "");
  const at = Date.parse(start);
  const declined = event.attendees?.some((person) => person.self && person.responseStatus === "declined");
  const guests = outsideGuests(event);
  if (event.status === "cancelled" || declined || !guests || !Number.isFinite(at)) {
    return undefined;
  }
  const subject = event.summary ?? "";
  return accountMatchesThread(account, { from: "", to: guests, subject, body: event.description ?? "" })
    ? { kind: "meeting", date: istDate(at), dateMs: at, text: subject || "(untitled meeting)" }
    : undefined;
}

/** The account's meetings among his events into `found`. A repeating one counts for every time it
 *  took place, and ahead for its next time. */
async function meetingsWith(
  account: AccountRecord,
  events: readonly calendar_v3.Schema$Event[],
  now: number,
  until: number | undefined,
  found: InteractionLine[],
): Promise<void> {
  const seen = new Set<string>();
  const add = (event: calendar_v3.Schema$Event, repeats = false): boolean => {
    const meeting = meetingWith(account, event);
    if (!meeting || (repeats && meeting.dateMs <= now)) {
      return false;
    }
    // An occurrence changed on its own is both on the list and among its series.
    if (!event.id || !seen.has(event.id)) {
      seen.add(event.id ?? "");
      found.push(repeats ? { ...meeting, text: `${meeting.text} (repeats)` } : meeting);
    }
    return true;
  };
  for (const event of events) {
    if (!event.recurrence?.length) {
      add(event);
      continue;
    }
    if (!event.id || !meetingWith(account, event)) {
      continue;
    }
    const calendar = await workCalendar();
    const series = { calendarId: "primary", eventId: event.id, maxResults: CALENDAR_PAGE, fields: EVENT_FIELDS };
    const past = new Date(Math.min(now, until ?? now)).toISOString();
    await eachEvent((pageToken) => calendar.events.instances({ ...series, timeMax: past, pageToken }), (item) => void add(item));
    if (until === undefined || until > now) {
      const from = new Date(now).toISOString();
      await eachEvent((pageToken) => calendar.events.instances({ ...series, timeMin: from, pageToken }), (item) => add(item, true));
    }
  }
}

/** The saved meeting notes that are about an account, newest first. */
export function matchingNotes(account: AccountRecord): NoteRecord[] {
  return allNotes().filter((note) =>
    accountMatchesText(account, `${note.title} ${note.people} ${note.content}`),
  );
}

function notesWith(account: AccountRecord): InteractionLine[] {
  return matchingNotes(account).flatMap((note): InteractionLine[] => {
    const at = Date.parse(`${note.created_at.replace(" ", "T")}Z`);
    return Number.isFinite(at) ? [{ kind: "note", date: istDate(at), dateMs: at, text: note.title }] : [];
  });
}

/** What a source gave, and whether it was read to the end. A turn that was stopped stays stopped. */
async function readSource<T>(
  source: string,
  read: (found: T[]) => Promise<void>,
): Promise<{ found: T[]; complete: boolean }> {
  const found: T[] = [];
  try {
    await read(found);
    return { found, complete: true };
  } catch (error) {
    checkExecution();
    console.error(`account activity: ${source} not fully read (${error instanceof Error ? error.name : "UnknownError"}).`);
    return { found, complete: false };
  }
}

/**
 * What happened with each account, by its id. The calendar is read once for all of them, mail
 * for each. `frame` is what each one is asked about; without it, only what happened last.
 */
export async function accountActivity(
  accounts: readonly AccountRecord[],
  frame: (account: AccountRecord) => Timeframe = () => NEWEST_ONLY,
): Promise<Map<number, AccountActivity>> {
  if (accounts.length === 0) {
    return new Map();
  }
  const now = Date.now();
  const calendar = readSource("calendar", allEvents);
  const activity = new Map(
    await Promise.all(
      accounts.map(async (account): Promise<[number, AccountActivity]> => {
        const wanted = frame(account);
        const end = wanted.until ?? Infinity;
        const [mail, events, meetings] = await Promise.all([
          readSource<InteractionLine>(`mail account=${account.id}`, (found) => mailWith(account, wanted, found)),
          calendar,
          calendar.then(({ found: listed }) =>
            readSource<InteractionLine>(`meetings account=${account.id}`, (found) =>
              meetingsWith(account, listed, now, wanted.until, found),
            ),
          ),
        ]);
        const happened = [...mail.found, ...meetings.found.filter((item) => item.dateMs <= now), ...notesWith(account)]
          .filter((item) => item.dateMs < end)
          .sort((left, right) => right.dateMs - left.dateMs);
        return [
          account.id,
          {
            last: happened[0],
            interactions: happened.filter((item) => item.dateMs >= wanted.since),
            upcoming: meetings.found
              .filter((item) => item.dateMs > now && item.dateMs < end)
              .sort((left, right) => left.dateMs - right.dateMs),
            unchecked: [
              ...(mail.complete ? [] : ["work email"]),
              ...(events.complete && meetings.complete ? [] : ["work calendar"]),
            ],
          },
        ];
      }),
    ),
  );
  const partly = [...activity.values()].filter((item) => item.unchecked.length > 0).length;
  console.log(`account activity: accounts=${accounts.length} not_fully_checked=${partly} ms=${Date.now() - now}`);
  return activity;
}
