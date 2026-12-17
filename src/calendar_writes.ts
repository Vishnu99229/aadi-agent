import { createHash } from "node:crypto";
import { google } from "googleapis";
import { claimCommandSend, dropCommandSend, markCommandSendUnconfirmed, releaseCommandSend } from "./db.js";
import { definitelyRejectedWrite } from "./email_outcomes.js";
import { getGoogleAccount, type GoogleAccountId } from "./google/auth.js";
import { noteProviderAttempt } from "./receipt.js";

/**
 * What a calendar write establishes, for every path that makes one.
 *
 * A write is sent once: the client library's own retries are off (a repeated delete or an
 * invite could take effect twice, and a later attempt's answer says nothing about the
 * first). It is "rejected" only when Google answered with a 4xx other than 408 or 409, or
 * when nothing was ever sent. Every other failure may have taken effect.
 */

/**
 * Passed with every calendar write, evaluated as the request is sent: no client retry, and
 * the call running now is marked as having sent a provider write (receipt.ts), so an error
 * it then throws is classified from that evidence and never read as "nothing happened".
 */
export function sendOnce(): { retry: false } {
  noteProviderAttempt();
  return { retry: false };
}

/** A step before the request failed (finding the account): nothing was sent. */
export class CalendarNotSent extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "The calendar request was not sent.");
    this.name = "CalendarNotSent";
  }
}

export async function beforeSending<T>(prepare: () => Promise<T>): Promise<T> {
  try {
    return await prepare();
  } catch (cause) {
    throw new CalendarNotSent(cause);
  }
}

export type CalendarWriteFailure =
  /** Nothing changed. `status` is Google's answer; unset when nothing reached it. */
  | { kind: "rejected"; status?: number }
  /** A change or delete of an event that is no longer there: this request changed nothing. */
  | { kind: "gone" }
  /** It may or may not have taken effect. */
  | { kind: "unconfirmed" };

function httpStatus(error: unknown): number | undefined {
  const record = error as { status?: unknown; code?: unknown; response?: { status?: unknown } } | null;
  for (const value of [record?.response?.status, record?.status, record?.code]) {
    const status = Number(value);
    if (Number.isInteger(status) && status >= 100 && status < 600) return status;
  }
  return undefined;
}

export function calendarWriteFailure(error: unknown): CalendarWriteFailure {
  if (error instanceof CalendarNotSent) return { kind: "rejected" };
  if (!definitelyRejectedWrite(error)) return { kind: "unconfirmed" };
  const status = httpStatus(error);
  if (status === 404 || status === 410) return { kind: "gone" };
  return { kind: "rejected", ...(status !== undefined ? { status } : {}) };
}

/** Why a rejected write did not happen, in his words. */
export function rejectionReason(failure: { kind: "rejected" | "gone"; status?: number }): string {
  if (failure.kind === "gone") return "Google Calendar no longer has that event";
  return failure.status === undefined ? "Google Calendar couldn't be reached" : `Google Calendar refused it (${failure.status})`;
}

// ---- Creating an event: never sent twice while an attempt's outcome is unknown. ----

export interface CalendarCreateIdentity {
  account: GoogleAccountId;
  /** An ISO instant, or YYYY-MM-DD for an all-day event. */
  start: string;
  attendees: readonly string[];
  /** Tells events with nobody invited apart. */
  title: string;
}

export type CreateOnce<T> =
  | { kind: "created"; value: T }
  /** An earlier unconfirmed attempt did create it: found on the calendar. */
  | { kind: "exists"; eventId: string; htmlLink?: string }
  /** An earlier attempt is unresolved and the event wasn't found: not sent again. */
  | { kind: "unresolved" }
  | { kind: "rejected"; status?: number }
  | { kind: "unconfirmed" };

export const UNRESOLVED_CREATE_TEXT =
  "an earlier attempt to create this is still unconfirmed and I don't see it on your calendar, so I haven't sent it again. Check your calendar; if it's missing, add it there.";

function createKey(identity: CalendarCreateIdentity): string {
  const start = identity.start.includes("T") ? new Date(identity.start).toISOString() : identity.start;
  const attendees = identity.attendees.map((email) => email.trim().toLowerCase()).sort();
  const title = attendees.length ? "" : identity.title.trim().toLowerCase();
  // Hashed: the claim table keeps no address or title.
  const hash = createHash("sha256").update(JSON.stringify([identity.account, start, attendees, title])).digest("hex");
  return `calendar-create:${hash.slice(0, 40)}`;
}

/** The live event matching the identity, if Google shows one. */
async function findEvent(identity: CalendarCreateIdentity): Promise<{ eventId: string; htmlLink?: string } | undefined> {
  const account = await getGoogleAccount(identity.account);
  const calendar = google.calendar({ version: "v3", auth: account.client });
  const timed = identity.start.includes("T");
  const from = new Date(timed ? identity.start : `${identity.start}T00:00:00+05:30`);
  const listed = await calendar.events.list({
    calendarId: "primary",
    timeMin: new Date(from.getTime() - 60_000).toISOString(),
    timeMax: new Date(from.getTime() + (timed ? 60_000 : 24 * 60 * 60_000)).toISOString(),
    singleEvents: true,
  });
  const wanted = identity.attendees.map((email) => email.trim().toLowerCase());
  const found = (listed.data.items ?? []).find((event) => {
    if (event.status === "cancelled") return false;
    const starts = timed
      ? Boolean(event.start?.dateTime) && new Date(event.start!.dateTime!).getTime() === from.getTime()
      : event.start?.date === identity.start;
    if (!starts) return false;
    const invited = new Set((event.attendees ?? []).map((person) => (person.email ?? "").toLowerCase()));
    return wanted.length ? wanted.every((email) => invited.has(email)) : (event.summary ?? "").trim() === identity.title.trim();
  });
  return found?.id ? { eventId: found.id, ...(found.htmlLink ? { htmlLink: found.htmlLink } : {}) } : undefined;
}

/**
 * Sends one create under a claim on what is being created. An unconfirmed attempt keeps
 * the claim, so the same event is not sent again until the calendar shows it.
 */
export async function createOnce<T>(identity: CalendarCreateIdentity, send: () => Promise<T>): Promise<CreateOnce<T>> {
  const key = createKey(identity);
  if (!claimCommandSend({ key, account: identity.account, threadId: null })) {
    try {
      const found = await findEvent(identity);
      if (found) {
        dropCommandSend(key);
        return { kind: "exists", ...found };
      }
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.log(`calendar create: lookup of an unresolved attempt failed (${errorType})`);
    }
    return { kind: "unresolved" };
  }
  let value: T;
  try {
    value = await send();
  } catch (error) {
    const failure = calendarWriteFailure(error);
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.log(`calendar create: ${failure.kind} (${errorType})`);
    if (failure.kind === "unconfirmed") {
      markCommandSendUnconfirmed(key);
      return { kind: "unconfirmed" };
    }
    releaseCommandSend(key);
    return { kind: "rejected", ...(failure.kind === "rejected" && failure.status !== undefined ? { status: failure.status } : failure.kind === "gone" ? { status: 404 } : {}) };
  }
  releaseCommandSend(key);
  return { kind: "created", value };
}
