/**
 * The two times of an email, as every model reads them. When it was sent comes from the sender's
 * own Date header; when it was received comes from Gmail, which took it in. They answer different
 * questions (who wrote first, and what could have been read by then), so one never stands in for
 * the other: a held-up email was sent before a message it arrives after, and a wrong clock can
 * claim any time at all.
 *
 * Both are in India time, in the form mail headers use ("Mon, 05 Oct 2026 09:30:00 +0530 (IST)"),
 * which code can still parse. Senders write their own zone, so the raw headers of one thread can
 * show a reply on an earlier day than the email it answers.
 */

/** Gmail normally takes an email in within seconds. From here on the two times are told apart. */
const APART_MS = 60_000;
const INDIA_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** A moment in India time, to the second. */
export function indiaTime(at: number): string {
  return new Date(at + INDIA_OFFSET_MS).toUTCString().replace("GMT", "+0530 (IST)");
}

export interface EmailTime {
  /** When it was sent, by the sender's own mail. Left out when that can't be read. */
  date?: string;
  /** The Date header word for word, when it isn't in India time or can't be read. */
  original_date?: string;
  /** When Gmail took it in: a minute or more from `date`, or the only time there is. */
  gmail_received?: string;
}

/** `internalDate` is Gmail's own time for the message, which is also what it orders mail by. */
export function emailTime(header: string, internalDate: string | null | undefined): EmailTime {
  const sent = Date.parse(header);
  const received = Number(internalDate);
  const wasSent = Number.isFinite(sent);
  const wasReceived = Number.isFinite(received) && received > 0;
  return {
    ...(wasSent ? { date: indiaTime(sent) } : {}),
    ...(header && !(wasSent && /\+0530\b/.test(header)) ? { original_date: header } : {}),
    ...(wasReceived && !(wasSent && Math.abs(sent - received) < APART_MS) ? { gmail_received: indiaTime(received) } : {}),
  };
}
