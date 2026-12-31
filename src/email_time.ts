/**
 * When an email was sent, as every model reads it: in India time, in the form mail headers use
 * ("Mon, 05 Oct 2026 09:30:00 +0530 (IST)"), which code can still parse. Senders write their own
 * zone, so the raw headers of one thread can show a reply on an earlier day than the email it
 * answers. The sender's own header is kept beside it whenever it says anything different.
 */

/** Gmail's receipt time normally follows the sender's clock by seconds. Past this the two disagree. */
const SAME_MOMENT_MS = 60_000;
const INDIA_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** A moment in India time, to the second. */
export function indiaTime(at: number): string {
  return new Date(at + INDIA_OFFSET_MS).toUTCString().replace("GMT", "+0530 (IST)");
}

export interface EmailTime {
  date: string;
  /** The Date header word for word, when it is in another zone or names another moment. */
  original_date?: string;
}

/**
 * The sender's own moment, unless Gmail took the email in at a clearly different one (a wrong
 * clock, a held-up delivery) or the header can't be read: then Gmail's time, which is also what
 * orders a mailbox and a thread. With neither, the header stands as it is.
 */
export function emailTime(header: string, internalDate: string | null | undefined): EmailTime {
  const sent = Date.parse(header);
  const received = Number(internalDate);
  const known = Number.isFinite(received) && received > 0;
  const at = Number.isFinite(sent) && (!known || Math.abs(sent - received) < SAME_MOMENT_MS) ? sent : known ? received : NaN;
  if (!Number.isFinite(at)) return { date: header };
  const same = at === sent && /\+0530\b/.test(header);
  return { date: indiaTime(at), ...(header && !same ? { original_date: header } : {}) };
}
