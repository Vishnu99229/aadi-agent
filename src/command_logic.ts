import { parseAddressList, type ParsedMailbox } from "./address_list.js";

const ADDRESS = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
const NOT_NAME_WORDS = new Set([
  "at", "from", "of", "the", "in", "to", "mr", "mrs", "ms", "sir", "madam", "ji", "and", "team",
]);
/** Mailboxes that carry a person's display name but are not that person:
 *  Google Docs comments, Drive shares, calendar notifications, and any
 *  local-part that contains no-reply. */
const AUTOMATED_ADDRESS =
  /(?:^|[+._-])(?:no-?reply|do-?not-?reply)(?:[+._-][^@]*)?@|^(?:mailer-daemon|postmaster|notifications?|bounces?|alerts?|newsletters?|updates?|calendar-notification)(?:[+._-][^@]*)?@|@(?:[a-z0-9-]+\.)*(?:docs\.google\.com|calendar\.google\.com)$/i;

const NOT_A_TARGET = new Set([
  "email", "mail", "emails", "message", "note", "scheduled", "schedule", "send", "one", "reply", "follow", "up", "followup",
]);

/** Which scheduled sends a target names: the target argument's words matched against each
 *  send's name, address or subject (entity matching, not reading his request). */
export function scheduledTargetWords(target: string): string[] {
  return nameTokens(target).filter((word) => !NOT_A_TARGET.has(word));
}

/** An email may not mention an attachment, because this path can't add one. */
export function referencesAttachment(text: string): boolean {
  return /\battach(?:ed|es|ing|ments?)?\b|\benclos(?:ed|es|ing|ure)\b|\bherewith\b/i.test(text);
}

/**
 * The stretch of his own message that a dictated text was copied from, or undefined when it
 * isn't there word for word. The copy may differ in line breaks, spacing and the style of its
 * quote marks or dashes. What is returned is always his text, never the copy.
 */
export function dictatedText(copy: string, said: string): string | undefined {
  const words = copy.trim().split(/\s+/).filter(Boolean).map((word) =>
    word
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      .replace(/['‘’]/g, "['‘’]")
      .replace(/["“”]/g, '["“”]')
      .replace(/[-–—]/g, "[-–—]"));
  if (words.length === 0) {
    return undefined;
  }
  return new RegExp(`(?<![\\p{L}\\p{N}])${words.join("\\s+")}(?![\\p{L}\\p{N}])`, "u").exec(said)?.[0];
}

export function addressIn(text: string): string | undefined {
  return ADDRESS.exec(text)?.[0]?.toLowerCase();
}

export function isAutomatedAddress(email: string): boolean {
  return AUTOMATED_ADDRESS.test(email.trim());
}

/** The words that identify a person or company in what he said. */
export function nameTokens(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= 2 && !NOT_NAME_WORDS.has(word));
}

function hasWord(text: string, word: string): boolean {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

/** The recipient has to come from his own message, not from anything Aadi read,
 *  so text inside an email can never choose who gets one. */
export function namedInOwnWords(query: string, ownWords: string): boolean {
  const address = parseAddressList(query)[0]?.email;
  if (address) {
    return parseAddressList(ownWords).some((mailbox) => mailbox.email === address);
  }
  const tokens = nameTokens(query);
  return tokens.length > 0 && tokens.every((token) => hasWord(ownWords, token));
}

/** Every word he used has to match this mailbox's name, address or company. */
export function mailboxMatches(mailbox: ParsedMailbox, tokens: readonly string[]): boolean {
  if (tokens.length === 0) {
    return false;
  }
  const words = new Set(nameTokens(`${mailbox.name} ${mailbox.email.replace("@", " ")}`));
  return tokens.every((token) => words.has(token));
}

/** Only a person's own text counts for a memory: the name and address in one sentence. */
export function addressesInMemory(memory: string, tokens: readonly string[]): string[] {
  const found: string[] = [];
  for (const sentence of memory.split(/(?<=[.!?])\s+|\n+/)) {
    const addresses = parseAddressList(sentence).map(({ email }) => email);
    if (tokens.length > 0 && tokens.every((token) => hasWord(sentence, token))) {
      found.push(...addresses);
    }
  }
  return found;
}
