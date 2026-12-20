const QUOTED_LEAD = 'Vishnu is replying to this earlier message from you:\n"""\n';
const QUOTED_END = '\n"""\n\n';

export function quotedMessageText(
  reply: { text?: string; caption?: string } | undefined,
): string {
  if (!reply) {
    return "";
  }
  return (reply.text ?? reply.caption ?? "").trim();
}

/** His own words in a stored message, without the quoted message withQuotedContext put first. */
export function withoutQuotedContext(stored: string): string {
  if (!stored.startsWith(QUOTED_LEAD)) {
    return stored;
  }
  const end = stored.lastIndexOf(QUOTED_END);
  return end === -1 ? "" : stored.slice(end + QUOTED_END.length);
}

export function withQuotedContext(userText: string, quoted: string): string {
  const quote = quoted.trim();
  if (!quote) {
    return userText;
  }
  return `${QUOTED_LEAD}${quote}${QUOTED_END}${userText}`;
}
