import type { calendar_v3, gmail_v1 } from "googleapis";
import { setAccountCalendarForTests } from "../src/account_activity.ts";
import { setGoogleAccountForTests } from "../src/google/auth.ts";
import { setGmailClientForTests } from "../src/google/mail.ts";

export interface FakeMail {
  id: string;
  threadId?: string;
  from: string;
  to?: string;
  cc?: string;
  subject: string;
  at: number;
  draft?: boolean;
  html?: string;
}

/** His work mailbox and calendar, as account activity reads them. */
export interface FakeWork {
  mail?: FakeMail[];
  events?: calendar_v3.Schema$Event[];
  /** The occurrences of a repeating event, by its id. */
  occurrences?: Record<string, calendar_v3.Schema$Event[]>;
  /** Messages on a page of search results; all of them without it. */
  pageSize?: number;
  mailDown?: boolean;
  /** The search fails from this page on (the first is 0). */
  mailDownFrom?: number;
  calendarDown?: boolean;
}

const NOT_CONNECTED = () => {
  throw new Error("no Google account in this test");
};

/** Whether one term of a search ("from:@acme.example", "\"acme\"") finds the message. */
function termFinds(term: string, mail: FakeMail): boolean {
  const [, field, raw] = /^(?:(from|to|cc|subject):)?"?@?([^"]*)"?$/.exec(term.trim())!;
  const where = field ? (mail[field as "from" | "to" | "cc" | "subject"] ?? "") : [mail.from, mail.to, mail.cc, mail.subject, mail.html?.replace(/<[^>]+>/g, " ")].join(" ").replace(/\s+/g, " ");
  return where.toLowerCase().includes(raw!.toLowerCase());
}

/** Answers with this mailbox and calendar until called again; undefined disconnects Google. */
export function useFakeWork(work: FakeWork | undefined): { searches: string[] } {
  const searches: string[] = [];
  if (!work) {
    setGoogleAccountForTests(NOT_CONNECTED);
    setGmailClientForTests(undefined);
    setAccountCalendarForTests(undefined);
    return { searches };
  }
  const mail = [...(work.mail ?? [])].sort((left, right) => right.at - left.at);
  setGoogleAccountForTests(() => ({ id: "work", tag: "work", label: "work", client: {} }) as never);
  setGmailClientForTests(() => ({
    users: {
      messages: {
        list: async ({ q = "", pageToken }: gmail_v1.Params$Resource$Users$Messages$List) => {
          const page = Number(pageToken ?? 0);
          if (work.mailDown || page >= (work.mailDownFrom ?? Infinity)) throw new Error("gmail is down");
          searches.push(q);
          const [, any, before] = /^\((.*)\) -in:drafts(?: before:(\d+))?$/.exec(q)!;
          const hits = mail.filter((item) =>
            !item.draft && (!before || item.at < Number(before) * 1000) && any!.split(" OR ").some((term) => termFinds(term, item)));
          const size = work.pageSize ?? Math.max(1, hits.length);
          return {
            data: {
              messages: hits.slice(page * size, (page + 1) * size).map(({ id, threadId }) => ({ id, threadId: threadId ?? id })),
              nextPageToken: hits.length > (page + 1) * size ? String(page + 1) : undefined,
            },
          };
        },
        get: async ({ id }: gmail_v1.Params$Resource$Users$Messages$Get) => {
          const item = mail.find((entry) => entry.id === id)!;
          return {
            data: {
              id,
              threadId: item.threadId ?? id,
              internalDate: String(item.at),
              payload: {
                ...(item.html ? { mimeType: "text/html", body: { data: Buffer.from(item.html).toString("base64url") } } : {}),
                headers: [
                  { name: "From", value: item.from },
                  { name: "To", value: item.to ?? "" },
                  { name: "Cc", value: item.cc ?? "" },
                  { name: "Subject", value: item.subject },
                ],
              },
            },
          };
        },
      },
    },
  }) as never);
  setAccountCalendarForTests(() => ({
    events: {
      list: async () => {
        if (work.calendarDown) throw new Error("calendar is down");
        return { data: { items: work.events ?? [] } };
      },
      instances: async ({ eventId = "", timeMin, timeMax }: calendar_v3.Params$Resource$Events$Instances) => {
        const at = (event: calendar_v3.Schema$Event) => Date.parse(event.start?.dateTime ?? "");
        return {
          data: {
            items: (work.occurrences?.[eventId] ?? []).filter((event) =>
              (!timeMin || at(event) >= Date.parse(timeMin)) && (!timeMax || at(event) < Date.parse(timeMax))),
          },
        };
      },
    },
  }) as never);
  return { searches };
}

export const daysFromNow = (days: number): number => Date.now() + days * 86_400_000;

/** A calendar event with these guests; he is always one of them. */
export function fakeMeeting(at: number, summary: string, guests: string[], more: Partial<calendar_v3.Schema$Event> = {}): calendar_v3.Schema$Event {
  return {
    status: "confirmed",
    summary,
    start: { dateTime: new Date(at).toISOString() },
    attendees: [{ email: "me@epicode.in", self: true, responseStatus: "accepted" }, ...guests.map((email) => ({ email }))],
    ...more,
  };
}
