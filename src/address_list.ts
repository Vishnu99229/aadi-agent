export interface ParsedMailbox {
  name: string;
  email: string;
}

const MAILBOXES =
  /(?:"([^"]+)"|([^,<>]+?))?\s*<([^>]+)>|([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})/gi;

/** Every address in `raw`, once each, with the name `unquotedName` reads from the text before it.
 *  Without a written name, `fill` makes one from the address; otherwise the name is "". */
function mailboxes(raw: string, unquotedName: (before: string) => string, fill = true): ParsedMailbox[] {
  const results: ParsedMailbox[] = [];
  const seen = new Set<string>();
  for (const match of raw.matchAll(MAILBOXES)) {
    const email = (match[3] ?? match[4] ?? "").trim().toLowerCase();
    if (!email || seen.has(email)) {
      continue;
    }
    seen.add(email);
    const name = match[1]?.trim() || unquotedName(match[2]?.trim() ?? "");
    results.push({ name: displayName(name, email, fill), email });
  }
  return results;
}

/** Parse actual mailbox addresses, excluding address-like text in display names. */
export function parseAddressList(raw: string): ParsedMailbox[] {
  return mailboxes(raw, headerName);
}

/**
 * The same mailboxes with only the display names the header itself wrote: "" for a bare
 * address, never a name made from it. For telling who an address is, where a made-up name
 * would count as a second record of the person.
 */
export function parseWrittenAddressList(raw: string): ParsedMailbox[] {
  return mailboxes(raw, headerName, false);
}

/** A header continues on the next line only when that line is indented. Any other line
 *  break ends what came before it, so it is never part of the name. */
function headerName(before: string): string {
  return lastLine(before.replace(/\r?\n(?=[ \t])/g, " "));
}

/**
 * The same addresses as parseAddressList, from text a person wrote. What stands before an
 * address there can be a date, a list or a sentence, so a name stays on its own line, after
 * any label ("To:") and list marker ("1.", "-"). Words of the same sentence can still be in
 * it: nameFromOwnAddress and recipient_facts.ts decide how far it is trusted.
 */
export function parseMailboxesInText(text: string): ParsedMailbox[] {
  return mailboxes(text, (before) => {
    const line = lastLine(before.replace(/[\s:;]+$/, ""));
    const quoted = /"([^"]+)"$/.exec(line)?.[1]?.trim();
    if (quoted) return quoted;
    const words = (line.split(/[:;]/).at(-1) ?? "").split(/\s+/).filter(Boolean);
    while (words.length > 0 && !hasLetter(words[0]!)) words.shift();
    while (words.length > 0 && !hasLetter(words.at(-1)!)) words.pop();
    return words.join(" ");
  });
}

/** Whether a name only repeats its address ("Priya Sharma" for priya.sharma@…), so it says
 *  nothing the address doesn't. */
export function isNameFromAddress(name: string, email: string): boolean {
  return letters(name) === letters(localPart(email));
}

/**
 * The part of a name written in text that its own address bears out: from the first word the
 * address also has ("email Priya Sharma" for priya@… is "Priya Sharma"), after any date, number
 * or label. Empty when the address has none of the words.
 */
export function nameFromOwnAddress(written: string, email: string): string {
  const local = localPart(email).toLowerCase();
  const parts = new Set(local.split(/[._+-]+/).filter((part) => part.length >= 2));
  let name: string[] = [];
  for (const word of written.split(/\s+/).filter(Boolean)) {
    if (!hasLetter(word) || /[:;]$/.test(word)) {
      name = [];
      continue;
    }
    const plain = letters(word);
    if (name.length > 0 || parts.has(plain) || (plain.length >= 3 && local.startsWith(plain))) {
      name.push(word);
    }
  }
  return name.join(" ").replace(/^[^\p{L}]+/u, "");
}

function lastLine(text: string): string {
  return text.split(/[\r\n]+/).at(-1)?.trim() ?? "";
}

function hasLetter(word: string): boolean {
  return /\p{L}/u.test(word);
}

function letters(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function localPart(email: string): string {
  return email.split("@")[0] ?? "";
}

function displayName(rawName: string, email: string, fill = true): string {
  const cleaned = rawName.replace(/^['"]|['"]$/g, "").trim();
  if (cleaned && !cleaned.includes("@")) {
    return cleaned.replace(/\s+/g, " ");
  }
  if (!fill) {
    return "";
  }
  return localPart(email)
    .split(/[._-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}
