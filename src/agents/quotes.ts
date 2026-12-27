/**
 * Whether the words an agent quotes stand in a text, told from the text alone. Case, spacing and
 * ordinary punctuation don't count, since mail is cleaned before a model reads it. What changes
 * what a number says does: its currency or percent sign and the marks inside it, so $5,000 is
 * neither ₹5,000 nor 5,000, and 4.5 is not 4-5.
 */

/** The space some writers leave between an amount and its sign. A sign between two numbers belongs to
 *  the second. */
const SPACE_AFTER_SIGN = /(\p{Sc})\s+(?=\p{N})/gu;
const SPACE_BEFORE_SIGN = /(\p{N}\p{L}*)\s+(?=%|\p{Sc}(?!\p{N}))/gu;
/** A word, or a number with the marks inside it and its sign; or a sign that stands on its own. */
const TOKEN = /\p{Sc}?[\p{L}\p{M}\p{N}]+(?:[.,'’](?<=\p{N}.)(?=\p{N})[\p{L}\p{M}\p{N}]+)*(?:%|\p{Sc}(?!\p{N}))?|\p{Sc}|%/gu;

/** Between the parts of a quote that leaves words out. No text has it as a word. */
const LEFT_OUT = " … ";

function tokens(text: string): string {
  const joined = text.normalize("NFKC").toLowerCase().replace(SPACE_AFTER_SIGN, "$1").replace(SPACE_BEFORE_SIGN, "$1");
  return (joined.match(TOKEN) ?? []).join(" ");
}

/** A text to look quotes up in. */
export function quotable(text: string): string {
  return ` ${tokens(text)} `;
}

/** What a quote says stands in its source, in the order it gives it: "…" is for words left out. */
export function quoteParts(quote: string | undefined): string[] {
  return (quote ?? "").split(/\[?(?:\.{3,}|…)\]?/).map(tokens).filter(Boolean);
}

/** A quote as a text to look another quote up in. What it leaves out it doesn't show. */
export function quotedText(quote: string | undefined): string {
  return ` ${quoteParts(quote).join(LEFT_OUT)} `;
}

/** Whether the parts stand in the text one after another, each after the end of the one before. */
export function standsIn(parts: readonly string[], text: string): boolean {
  let from = 0;
  return parts.length > 0 && parts.every((part) => {
    const at = text.indexOf(` ${part} `, from);
    // The space after a part can be the one before the next.
    from = at + part.length + 1;
    return at >= 0;
  });
}

/** Whether two sentences say the same in the same words and amounts. */
export function sameWords(a: string, b: string): boolean {
  return tokens(a) === tokens(b);
}
