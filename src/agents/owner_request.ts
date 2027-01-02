/** The words of a text. Case, punctuation, spacing and quote marks don't count when a passage is compared. */
export function words(text: string): string[] {
  return text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

/**
 * True when `passage` really is part of the message the owner just sent, so nothing starts on
 * words he never said. What the passage means, and whether it asks for the agents, is the
 * model's reading: no word is looked for here. A single word counts only when it is his whole
 * message ("yes", to an offer), because one word can be found in almost any message.
 */
export function isFromOwnerMessage(passage: unknown, ownerText: string | undefined): boolean {
  if (typeof passage !== "string" || !ownerText) {
    return false;
  }
  const quoted = words(passage);
  const message = words(ownerText);
  if (quoted.length === 0 || (quoted.length === 1 && message.length !== 1)) {
    return false;
  }
  return ` ${message.join(" ")} `.includes(` ${quoted.join(" ")} `);
}
