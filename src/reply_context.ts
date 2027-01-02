import { redactEmailCodes } from "./otp_redaction.js";
import { RECORD_NAME } from "./profile.js";

/** How a draft he was shown is recorded in the conversation (shownDraftHeader). */
export const SHOWN_DRAFT_MARK = `[Draft shown to ${RECORD_NAME} for approval`;
const QUOTE_OPEN = `${RECORD_NAME} is replying to this earlier message from you:\n"""\n`;
const QUOTE_CLOSE = '\n"""\n\n';

/**
 * Stored conversation as a model may be given it: replies kept from before email text was
 * redacted can still hold a one-time code, so it comes out here, on a copy. The stored rows
 * stay as they are. His own words stay exactly as he wrote them, apart from an earlier message
 * he quoted, and so does a draft he was shown: an email is written from both.
 */
export function withoutStoredCodes<T extends { role: string; content: string }>(messages: readonly T[]): T[] {
  return messages.map((message) => {
    const content = message.role === "assistant"
      ? message.content.startsWith(SHOWN_DRAFT_MARK) ? message.content : redactEmailCodes(message.content)
      : message.role === "user" ? withoutQuotedCodes(message.content) : message.content;
    return content === message.content ? message : { ...message, content };
  });
}

function withoutQuotedCodes(content: string): string {
  const end = content.startsWith(QUOTE_OPEN) ? content.indexOf(QUOTE_CLOSE, QUOTE_OPEN.length) : -1;
  return end < 0 ? content : `${QUOTE_OPEN}${redactEmailCodes(content.slice(QUOTE_OPEN.length, end))}${content.slice(end)}`;
}

export function quotedMessageText(
  reply: { text?: string; caption?: string } | undefined,
): string {
  if (!reply) {
    return "";
  }
  return (reply.text ?? reply.caption ?? "").trim();
}

export function withQuotedContext(userText: string, quoted: string): string {
  // The quoted message may be from before email text was redacted.
  const quote = redactEmailCodes(quoted.trim());
  if (!quote) {
    return userText;
  }
  return `${QUOTE_OPEN}${quote}${QUOTE_CLOSE}${userText}`;
}
