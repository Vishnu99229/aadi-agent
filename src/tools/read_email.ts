import type { gmail_v1 } from "googleapis";
import type { LlmTool } from "../llm.js";
import { parseGoogleAccountFilter, type LoadedGoogleAccount } from "../google/auth.js";
import { gmailClient, gmailDraftIds, GmailMessageNotFoundError, resolveGmailMessage } from "../google/mail.js";
import { collectAttachmentParts } from "../gmail_attachments.js";
import { noteIncompleteRead } from "../receipt.js";
import { checkStopped } from "../turn_stop.js";
import { gmailDraftApproval } from "../approval_state.js";
import type { ToolTurn } from "./index.js";
import { headerPeople, noteShownPeople } from "../conversation_people.js";
import { redactEmailCodes } from "../otp_redaction.js";
import { emailTime } from "../email_time.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "read_email",
  description:
    "Open Gmail messages by id from search_emails: one, several at once, or whole threads. Returns headers, a cleaned body (quoted replies stripped) and the names of attachments, which are not read. One-time and sign-in codes come back as [redacted].",
  inputSchema: {
    type: "object",
    properties: {
      id: {
        type: "string",
        description: "The Gmail message ID returned by search_emails.",
      },
      ids: {
        type: "array",
        items: { type: "string" },
        description: "Several message IDs, to open together. Use it instead of id, for as many as you need.",
      },
      whole_thread: {
        type: "boolean",
        description: "True to open every message of each email's thread, in the order Gmail received them, with older messages and his own replies.",
      },
      account: {
        type: "string",
        enum: ["personal", "work"],
        description:
          "Optional mailbox. Omit to try connected accounts until the ID is found.",
      },
    },
    required: [],
  },
};

function header(
  headers: gmail_v1.Schema$MessagePartHeader[] | undefined,
  name: string,
): string {
  return (
    headers?.find((item) => item.name?.toLowerCase() === name.toLowerCase())
      ?.value ?? ""
  );
}

function decodeBody(data: string | null | undefined): string {
  return data ? Buffer.from(data, "base64url").toString("utf8") : "";
}

function collectParts(
  part: gmail_v1.Schema$MessagePart,
  mimeType: "text/plain" | "text/html",
): string[] {
  const content: string[] = [];

  if (part.mimeType?.toLowerCase() === mimeType && part.body?.data) {
    content.push(decodeBody(part.body.data));
  }

  for (const child of part.parts ?? []) {
    content.push(...collectParts(child, mimeType));
  }

  return content;
}

function decodeHtmlEntities(text: string): string {
  const named: Record<string, string> = {
    amp: "&",
    apos: "'",
    gt: ">",
    lt: "<",
    nbsp: " ",
    quot: '"',
  };

  return text.replace(
    /&(#x[\da-f]+|#\d+|[a-z]+);/gi,
    (entity, code: string) => {
      if (code.startsWith("#x")) {
        return String.fromCodePoint(Number.parseInt(code.slice(2), 16));
      }
      if (code.startsWith("#")) {
        return String.fromCodePoint(Number.parseInt(code.slice(1), 10));
      }
      return named[code.toLowerCase()] ?? entity;
    },
  );
}

function htmlToText(html: string): string {
  const quoteStarts = [
    html.search(/<[^>]+class=["'][^"']*\bgmail_quote\b/i),
    html.search(/<blockquote\b/i),
  ].filter((index) => index >= 0);
  const withoutQuotes =
    quoteStarts.length > 0 ? html.slice(0, Math.min(...quoteStarts)) : html;

  return decodeHtmlEntities(
    withoutQuotes
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(div|p|li|tr|h[1-6])>/gi, "\n")
      .replace(/<li\b[^>]*>/gi, "- ")
      .replace(/<[^>]+>/g, ""),
  );
}

function removeQuotedReplies(text: string): string {
  const normalized = text.replace(/\r\n?/g, "\n");
  const markers = [
    /^On .+wrote:\s*$/im,
    /^-{2,}\s*Original Message\s*-{2,}\s*$/im,
    /^From:\s.+\n(?:Sent|Date):\s/im,
    /^_{5,}\s*$/m,
  ];
  const markerIndexes = markers
    .map((marker) => normalized.search(marker))
    .filter((index) => index >= 0);
  const currentMessage =
    markerIndexes.length > 0
      ? normalized.slice(0, Math.min(...markerIndexes))
      : normalized;

  return currentMessage
    .split("\n")
    .filter((line) => !line.trimStart().startsWith(">"))
    .join("\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** One email as both forms of the result hold it. */
interface OpenedEmail {
  account: LoadedGoogleAccount;
  id: string;
  threadId: string;
  sent: boolean;
  trashed: boolean;
  /** Set for a Gmail draft: its draft id, when it could be matched, and its approval. */
  draft?: { id?: string; approval: string };
  from: string;
  to: string;
  cc: string;
  subject: string;
  /** Sent, as the sender wrote it, and received: see emailTime. */
  date?: string;
  original_date?: string;
  gmail_received?: string;
  attachments: string[];
  body: string;
}

/** Reads what a message holds, with its quoted replies and one-time codes taken out. */
async function openMessage(
  account: LoadedGoogleAccount,
  message: gmail_v1.Schema$Message,
  turn: ToolTurn | undefined,
): Promise<OpenedEmail> {
  const payload = message.payload;
  if (!payload) {
    throw new Error("The email did not contain a readable MIME payload.");
  }
  const plainParts = collectParts(payload, "text/plain");
  const htmlParts = collectParts(payload, "text/html");
  const rawBody =
    plainParts.length > 0
      ? plainParts.join("\n")
      : htmlToText(htmlParts.join("\n"));
  const headers = payload.headers;
  const subject = header(headers, "Subject");
  const cc = header(headers, "Cc");
  const id = message.id ?? "";
  // The people on it (headers only, never the body) are who a name can mean next.
  const isDraft = message.labelIds?.includes("DRAFT") === true;
  noteShownPeople(turn, headerPeople(header(headers, "From"), header(headers, "To"), cc), isDraft ? "draft" : "email", id);
  // A Gmail draft is not an approval card: it carries its draft id and its approval from
  // Aadi's records, matched by that id in this mailbox (one draft-list call, drafts only).
  const draftId = isDraft ? (await gmailDraftIds(gmailClient(account), [id]))?.get(id) : undefined;
  return {
    account,
    id,
    threadId: message.threadId ?? "",
    sent: message.labelIds?.includes("SENT") === true,
    trashed: message.labelIds?.includes("TRASH") === true,
    ...(isDraft ? { draft: { ...(draftId ? { id: draftId } : {}), approval: gmailDraftApproval(draftId, account.id) } } : {}),
    from: header(headers, "From"),
    to: header(headers, "To"),
    cc,
    // One-time codes never leave this tool.
    subject: redactEmailCodes(subject),
    ...emailTime(header(headers, "Date"), message.internalDate),
    attachments: collectAttachmentParts(payload).map((item) => item.filename),
    body: redactEmailCodes(removeQuotedReplies(rawBody), subject) || "(No plain-text body found.)",
  };
}

function asText(email: OpenedEmail): string {
  return [
    `Account: ${email.account.label}`,
    `Tag: ${email.account.tag}`,
    `Message record: ${JSON.stringify({ account: email.account.id, id: email.id, sent: email.sent })}`,
    ...(email.threadId ? [`Thread ID: ${email.threadId}`] : []),
    ...(email.draft
      ? [...(email.draft.id ? [`Gmail draft ID: ${email.draft.id}`] : []), `Approval: ${email.draft.approval}`]
      : []),
    `From: ${email.from}`,
    `To: ${email.to}`,
    ...(email.cc ? [`Cc: ${email.cc}`] : []),
    `Subject: ${email.subject}`,
    ...(email.date ? [`Date: ${email.date}`] : []),
    ...(email.original_date ? [`Original date: ${email.original_date}`] : []),
    ...(email.gmail_received ? [`Gmail received: ${email.gmail_received}`] : []),
    ...(email.attachments.length > 0 ? [`Attachments, not read: ${email.attachments.join("; ")}`] : []),
    "",
    email.body,
  ].join("\n");
}

/** The same email as a record: the mailbox before the id, as search_emails gives them (refs.ts). */
function asRecord(email: OpenedEmail): Record<string, unknown> {
  return {
    account: email.account.id,
    id: email.id,
    thread_id: email.threadId,
    ...(email.sent ? { sent: true } : {}),
    ...(email.trashed ? { in_trash: true } : {}),
    ...(email.draft ? { draft: true, ...(email.draft.id ? { draft_id: email.draft.id } : {}), approval: email.draft.approval } : {}),
    from: email.from,
    to: email.to,
    ...(email.cc ? { cc: email.cc } : {}),
    subject: email.subject,
    ...(email.date ? { date: email.date } : {}),
    ...(email.original_date ? { original_date: email.original_date } : {}),
    ...(email.gmail_received ? { gmail_received: email.gmail_received } : {}),
    ...(email.attachments.length > 0 ? { attachments_not_read: email.attachments } : {}),
    body: email.body,
  };
}

/** Emails or threads fetched at once. */
const OPENED_AT_ONCE = 8;

/** Several emails, or whole threads, in one result. One that can't be opened is named with why. */
async function openSeveral(
  ids: readonly string[],
  wholeThread: boolean,
  filter: ReturnType<typeof parseGoogleAccountFilter>,
  turn: ToolTurn | undefined,
): Promise<string> {
  const notRead: Array<{ id: string; reason: string }> = [];
  const threads = new Map<string, Promise<gmail_v1.Schema$Message[]>>();
  const open = async (id: string): Promise<Array<{ account: LoadedGoogleAccount; message: gmail_v1.Schema$Message }>> => {
    const { account, message } = await resolveGmailMessage(id, filter, wholeThread ? "metadata" : "full", wholeThread ? ["Subject"] : undefined);
    if (!wholeThread || !message.threadId) return [{ account, message }];
    const key = `${account.id} ${message.threadId}`;
    // Two ids of one thread open it once.
    if (threads.has(key)) return [];
    const reading = gmailClient(account).users.threads
      .get({ userId: "me", id: message.threadId, format: "full" })
      .then(({ data }) => data.messages ?? []);
    threads.set(key, reading);
    return (await reading).map((item) => ({ account, message: item }));
  };
  const emails: OpenedEmail[] = [];
  const seen = new Set<string>();
  for (let from = 0; from < ids.length; from += OPENED_AT_ONCE) {
    checkStopped();
    const opened = await Promise.all(ids.slice(from, from + OPENED_AT_ONCE).map(async (id) => {
      try {
        const found = await open(id);
        return await Promise.all(found.map(({ account, message }) => openMessage(account, message, turn)));
      } catch (error) {
        const missing = error instanceof GmailMessageNotFoundError;
        // Another call may reach it, so a result without it isn't kept.
        if (!missing) noteIncompleteRead();
        notRead.push({ id, reason: missing ? "no such message in the mailbox searched" : error instanceof Error ? error.message : "it could not be read" });
        return [];
      }
    }));
    for (const email of opened.flat()) {
      const key = `${email.account.id} ${email.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      emails.push(email);
    }
  }
  if (emails.length === 0) {
    throw new Error(`None of these emails could be opened: ${notRead.map(({ id, reason }) => `${id} (${reason})`).join("; ")}.`);
  }
  return JSON.stringify({
    ...(wholeThread ? { threads: "Whole threads, each in the order Gmail received the emails." } : {}),
    emails: emails.map(asRecord),
    ...(notRead.length > 0 ? { not_read: notRead } : {}),
  });
}

export async function handler(input: unknown, turn?: ToolTurn): Promise<string> {
  const values = input as { id?: unknown; ids?: unknown; whole_thread?: unknown; account?: unknown };
  const ids = [...new Set([values.id, ...(Array.isArray(values.ids) ? values.ids : [])]
    .filter((id): id is string => typeof id === "string" && id.trim() !== "")
    .map((id) => id.trim()))];
  if (ids.length === 0) {
    throw new Error("Give the Gmail message ID in id, or several in ids.");
  }
  const filter = parseGoogleAccountFilter(values.account);
  if (ids.length > 1 || values.whole_thread === true) {
    return openSeveral(ids, values.whole_thread === true, filter, turn);
  }
  const { account, message } = await resolveGmailMessage(ids[0]!, filter);
  return asText(await openMessage(account, { ...message, id: message.id ?? ids[0]! }, turn));
}
