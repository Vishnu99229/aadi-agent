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
  mailDown?: boolean;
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
        list: async ({ q = "" }: gmail_v1.Params$Resource$Users$Messages$List) => {
          if (work.mailDown) throw new Error("gmail is down");
          searches.push(q);
          const terms = /^\((.*)\) -in:drafts$/.exec(q)![1]!.split(" OR ");
          return { data: { messages: mail.filter((item) => !item.draft && terms.some((term) => termFinds(term, item))).map(({ id }) => ({ id })) } };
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
