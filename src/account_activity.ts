import { google, type calendar_v3, type gmail_v1 } from "googleapis";
import {
  accountMatchesText,
  accountMatchesThread,
  gmailQueryForAccount,
  istDate,
  type AccountActivity,
  type AccountRecord,
  type InteractionLine,
} from "./account_logic.js";
import { searchNotes, type NoteRecord } from "./db.js";
import { checkExecution } from "./execution_budget.js";
import { getGoogleAccount, GOOGLE_API_TIMEOUT_MS, isGoogleNotFound, type LoadedGoogleAccount } from "./google/auth.js";
import { gmailClient, messageHeader } from "./google/mail.js";
import { isSelfEmail } from "./mom_logic.js";
import { redactEmailCodes } from "./otp_redaction.js";
import { OWN_DOMAIN } from "./sequence_logic.js";
import { assertTestSeam } from "./test_seam.js";

/**
 * When something last happened with an account, read from his work mail, his work calendar and
 * his meeting notes each time it is asked for. It only reads: no date is saved, so none can go
 * stale. A source that can't be read is named in the result and never counts as silence.
 */

const DAY_MS = 86_400_000;
const MEETINGS_BACK_DAYS = 365;
const MEETINGS_AHEAD_DAYS = 60;
/** The whole check, whatever the number of accounts. What isn't read by then is "not checked". */
const CHECK_MS = 25_000;
const ACCOUNTS_AT_ONCE = 5;
/** Messages opened to find the first one that is really with the account, and then to find more threads. */
const MAX_OPENED = 40;
const MAX_OPENED_FOR_MORE = 8;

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

/** The newest work-mail threads with an account, newest first. Throws when it can't be told. */
async function mailWith(
  account: AccountRecord,
  wanted: number,
  signal: AbortSignal,
): Promise<InteractionLine[]> {
  const query = gmailQueryForAccount(account);
  if (!query) {
    throw new Error("No name or domain to search mail by.");
  }
  const gmail = gmailClient(await getGoogleAccount("work"));
  const endClient = account.relationship === "end_client";
  const threads = new Map<string, InteractionLine>();
  let opened = 0;
  let pageToken: string | undefined;
  do {
    // Gmail lists the newest first. A draft is not something that happened with them.
    const listed = await gmail.users.messages.list(
      { userId: "me", q: `(${query}) -in:drafts`, maxResults: MAX_OPENED, pageToken },
      { signal },
    );
    for (const { id } of listed.data.messages ?? []) {
      if (!id) {
        continue;
      }
      if (threads.size >= wanted || opened >= (threads.size > 0 ? MAX_OPENED_FOR_MORE : MAX_OPENED)) {
        break;
      }
      opened += 1;
      const message = await gmail.users.messages
        .get(
          {
            userId: "me",
            id,
            format: endClient ? "full" : "metadata",
            metadataHeaders: ["From", "To", "Cc", "Subject", "Date"],
          },
          { signal },
        )
        .then((response) => response.data)
        .catch((error: unknown) => {
          // Deleted since it was listed.
          if (isGoogleNotFound(error)) return undefined;
          throw error;
        });
      if (!message || message.labelIds?.includes("DRAFT")) {
        continue;
      }
      const subject = messageHeader(message.payload?.headers, "Subject");
      const matches = accountMatchesThread(account, {
        from: messageHeader(message.payload?.headers, "From"),
        to: [messageHeader(message.payload?.headers, "To"), messageHeader(message.payload?.headers, "Cc")].filter(Boolean).join(", "),
        subject,
        body: endClient ? `${message.snippet ?? ""}\n${messageWords(message.payload)}` : "",
      });
      const at = Number(message.internalDate) || Date.parse(messageHeader(message.payload?.headers, "Date"));
      const threadId = message.threadId ?? id;
      if (!matches || !Number.isFinite(at) || threads.has(threadId)) {
        continue;
      }
      threads.set(threadId, {
        kind: "email",
        date: istDate(at),
        dateMs: at,
        text: redactEmailCodes(subject) || "(no subject)",
      });
    }
    pageToken = listed.data.nextPageToken ?? undefined;
  } while (pageToken && threads.size === 0 && opened < MAX_OPENED);
  if (threads.size === 0 && pageToken) {
    throw new Error("Too many messages only mention it to tell.");
  }
  return [...threads.values()];
}

/** The events of his work calendar, a year back and the coming weeks. */
async function workCalendar(now: number, signal: AbortSignal): Promise<calendar_v3.Schema$Event[]> {
  const work = await getGoogleAccount("work");
  const calendar = fakeCalendar
    ? fakeCalendar(work)
    : google.calendar({ version: "v3", auth: work.client, timeout: GOOGLE_API_TIMEOUT_MS });
  const events: calendar_v3.Schema$Event[] = [];
  let pageToken: string | undefined;
  do {
    const listed = await calendar.events.list(
      {
        calendarId: "primary",
        timeMin: new Date(now - MEETINGS_BACK_DAYS * DAY_MS).toISOString(),
        timeMax: new Date(now + MEETINGS_AHEAD_DAYS * DAY_MS).toISOString(),
        singleEvents: true,
        orderBy: "startTime",
        maxResults: 2500,
        fields:
          "nextPageToken,items(status,summary,description,start,organizer(email,displayName,self),attendees(email,displayName,self,resource,responseStatus))",
        pageToken,
      },
      { signal },
    );
    events.push(...(listed.data.items ?? []));
    pageToken = listed.data.nextPageToken ?? undefined;
  } while (pageToken);
  return events;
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
      return (
        email !== "" && !person.self && !isSelfEmail(email) &&
        !email.endsWith(`@${OWN_DOMAIN}`) && !email.endsWith("calendar.google.com")
      );
    })
    .map((person) => `${person.displayName ?? ""} <${person.email}>`)
    .join(", ");
}

/** The account's meetings among his events: ones with someone from outside that he didn't decline. */
function meetingsWith(account: AccountRecord, events: readonly calendar_v3.Schema$Event[]): InteractionLine[] {
  return events.flatMap((event): InteractionLine[] => {
    const start = event.start?.dateTime ?? (event.start?.date ? `${event.start.date}T00:00:00+05:30` : "");
    const at = Date.parse(start);
    const declined = event.attendees?.some((person) => person.self && person.responseStatus === "declined");
    const guests = outsideGuests(event);
    if (event.status === "cancelled" || declined || !guests || !Number.isFinite(at)) {
      return [];
    }
    const subject = event.summary ?? "";
    return accountMatchesThread(account, { from: "", to: guests, subject, body: event.description ?? "" })
      ? [{ kind: "meeting", date: istDate(at), dateMs: at, text: subject || "(untitled meeting)" }]
      : [];
  });
}

/** The saved meeting notes that are about an account, newest first. */
export function matchingNotes(account: AccountRecord): NoteRecord[] {
  return searchNotes("").filter((note) =>
    accountMatchesText(account, `${note.title} ${note.people} ${note.content}`),
  );
}

function notesWith(account: AccountRecord): InteractionLine[] {
  return matchingNotes(account).flatMap((note): InteractionLine[] => {
    const at = Date.parse(`${note.created_at.replace(" ", "T")}Z`);
    return Number.isFinite(at) ? [{ kind: "note", date: istDate(at), dateMs: at, text: note.title }] : [];
  });
}

/** What a source holds, or undefined when it couldn't be read. A turn that was stopped stays stopped. */
async function tryRead<T>(source: string, signal: AbortSignal, read: () => Promise<T>): Promise<T | undefined> {
  try {
    signal.throwIfAborted();
    return await read();
  } catch (error) {
    checkExecution();
    console.error(`account activity: ${source} not read (${error instanceof Error ? error.name : "UnknownError"}).`);
    return undefined;
  }
}

/**
 * What happened with each account, by its id. The calendar is read once for all of them, mail
 * once for each. `threads` is how many mail threads to find: one is enough to date an account.
 */
export async function accountActivity(
  accounts: readonly AccountRecord[],
  threads: (account: AccountRecord) => number = () => 1,
): Promise<Map<number, AccountActivity>> {
  const activity = new Map<number, AccountActivity>();
  if (accounts.length === 0) {
    return activity;
  }
  const now = Date.now();
  const signal = AbortSignal.timeout(CHECK_MS);
  const mail = new Map<number, InteractionLine[] | undefined>();
  const queue = [...accounts];
  const readMail = async (): Promise<void> => {
    for (let account = queue.shift(); account; account = queue.shift()) {
      const current = account;
      mail.set(current.id, await tryRead(`mail account=${current.id}`, signal, () => mailWith(current, threads(current), signal)));
    }
  };
  const [events] = await Promise.all([
    tryRead("calendar", signal, () => workCalendar(now, signal)),
    ...Array.from({ length: Math.min(ACCOUNTS_AT_ONCE, accounts.length) }, readMail),
  ]);
  for (const account of accounts) {
    const emails = mail.get(account.id);
    const meetings = events ? meetingsWith(account, events) : [];
    activity.set(account.id, {
      interactions: [...(emails ?? []), ...meetings.filter((meeting) => meeting.dateMs <= now), ...notesWith(account)]
        .sort((left, right) => right.dateMs - left.dateMs),
      nextMeeting: meetings.filter((meeting) => meeting.dateMs > now).sort((left, right) => left.dateMs - right.dateMs)[0],
      unchecked: [...(emails ? [] : ["work email"]), ...(events ? [] : ["work calendar"])],
    });
  }
  const unread = [...activity.values()].filter((item) => item.unchecked.length > 0).length;
  console.log(`account activity: accounts=${accounts.length} not_fully_checked=${unread} ms=${Date.now() - now}`);
  return activity;
}
