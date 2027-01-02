import { parseAddressList } from "./address_list.js";

/**
 * Gmail query text, built and read without touching mail, contacts or a model. These rules
 * are about Gmail's syntax only; nothing here looks at what the owner wrote.
 */

/**
 * The words of a name that are safe inside from:. Gmail's own syntax (quotes, brackets, OR, a
 * leading minus) is taken out, so a name can only ever be a name and never changes what the
 * rest of the query asks for.
 */
function nameWords(name: string): string[] {
  return name
    .replace(/["(){}|:]/g, " ")
    .split(/\s+/)
    .map((word) => word.replace(/^[-+]+/, ""))
    .filter((word) => /[\p{L}\p{N}]/u.test(word))
    .map((word) => (/^(?:OR|AND|AROUND)$/.test(word) ? word.toLowerCase() : word));
}

/** The from: clause for one sender, or "" when the name holds nothing to search for. Several
 *  words must all be in the sender's name or address, in any order; an address stands for
 *  itself, and any one of several will do. */
export function fromClause(name: string): string {
  const addresses = parseAddressList(name).map(({ email }) => email);
  if (addresses.length > 0) return addresses.length === 1 ? `from:${addresses[0]}` : `from:(${addresses.join(" OR ")})`;
  const words = nameWords(name);
  return words.length === 0 ? "" : words.length === 1 ? `from:${words[0]}` : `from:(${words.join(" ")})`;
}

/** The query's terms at its top level, as written. A quoted phrase, a bracketed group and an
 *  operator with its value are one term each; one that is never closed runs to the end. */
function topLevelTerms(query: string): string[] {
  const terms: string[] = [];
  let term = "";
  let depth = 0;
  let quoted = false;
  for (const char of query) {
    if (!quoted && depth === 0 && /\s/.test(char)) {
      if (term) terms.push(term);
      term = "";
      continue;
    }
    term += char;
    if (char === '"') quoted = !quoted;
    else if (!quoted && /[({]/.test(char)) depth += 1;
    else if (!quoted && /[)}]/.test(char) && depth > 0) depth -= 1;
  }
  if (term) terms.push(term);
  return terms;
}

/** Terms whose neighbours belong to them: a joining word, a minus on its own, or an operator
 *  written apart from its value ("subject: …"). */
const BINDS = /^(?:OR|AND|AROUND.*|[-+])$|^\||[:|]$/;

/**
 * The query without this name where it only stands as plain words of its own. Everything else
 * is kept exactly: a quoted phrase, an operator's value, a bracketed group, an excluded word,
 * and a name joined to something by OR are conditions, not a repeat of the name.
 */
export function withoutPlainName(query: string, name: string): string {
  const words = nameWords(name).map((word) => word.toLowerCase());
  const terms = topLevelTerms(query);
  const kept: string[] = [];
  for (let index = 0; index < terms.length; ) {
    const end = index + words.length;
    const isName = words.length > 0 && words.every((word, offset) => terms[index + offset]?.toLowerCase() === word);
    if (isName && !terms.slice(Math.max(0, index - 1), end + 1).some((term) => BINDS.test(term))) {
      index = end;
    } else {
      kept.push(terms[index]!);
      index += 1;
    }
  }
  return kept.length === terms.length ? query : kept.join(" ");
}

/** A from: clause with the rest of a search, both required. Conditions with an OR of their own
 *  are bracketed, so it can never make the sender one of its alternatives. */
export function withSender(clause: string, conditions: string): string {
  if (!clause || !conditions) return clause || conditions;
  const joined = topLevelTerms(conditions).some((term) => term === "OR" || (!term.startsWith('"') && term.includes("|")));
  return joined ? `${clause} (${conditions})` : `${clause} ${conditions}`;
}

/**
 * Whether a query checks who sent the mail. "applied": every match passed a from: filter.
 * "partial": from: is only one of the alternatives, so a match may be there for another
 * reason. "none": nothing in it asks for a sender; leaving one out (-from:) is not asking for
 * one.
 */
export type SenderFilter = "applied" | "partial" | "none";

const MARK: Record<SenderFilter, string> = { applied: "\u0001", partial: "\u0002", none: "\u0003" };
const KIND = new Map<string, SenderFilter>((Object.keys(MARK) as SenderFilter[]).map((kind) => [MARK[kind], kind]));

const FROM = /(^|[\s({])from:(?:"[^"]*"|\([^()]*\)|\{[^{}]*\}|[^\s(){}"]+)/gi;
/** An innermost group, with the minus that would negate it. */
const GROUP = /(-?)([({])([^(){}]*)[)}]/;

export function senderFilterOf(query: string): SenderFilter {
  let text = query
    .replace(FROM, `$1${MARK.applied}`)
    .replace(/"[^"]*"/g, MARK.none)
    .replace(/\|/g, " OR ");
  for (let group = GROUP.exec(text); group; group = GROUP.exec(text)) {
    const kind = group[1] ? "none" : combined(group[3]!, group[2] === "{");
    text = `${text.slice(0, group.index)} ${MARK[kind]} ${text.slice(group.index + group[0].length)}`;
  }
  return combined(text, false);
}

/** One level of a query: its terms are all required, except those joined by OR or, in braces,
 *  all of them, where any one is enough. */
function combined(level: string, anyIsEnough: boolean): SenderFilter {
  const alternatives: SenderFilter[][] = [];
  let joinNext = false;
  for (const term of level.split(/\s+/).filter(Boolean)) {
    if (term === "OR") {
      joinNext = true;
      continue;
    }
    const kind = KIND.get(term) ?? "none";
    if (alternatives.length > 0 && (joinNext || anyIsEnough)) alternatives.at(-1)!.push(kind);
    else alternatives.push([kind]);
    joinNext = false;
  }
  const required = alternatives.map((kinds): SenderFilter =>
    kinds.every((kind) => kind === "applied") ? "applied" : kinds.some((kind) => kind !== "none") ? "partial" : "none");
  return required.includes("applied") ? "applied" : required.includes("partial") ? "partial" : "none";
}

const MATCHED_ON: Record<SenderFilter, string> = {
  applied: "Who sent it: every email here passed this query's from: filter.",
  partial: "Not always the sender: from: is only one of this query's alternatives, so some emails here may match something else.",
  none: "Not the sender: this query does not ask who sent the mail. An email that mentions a name matches whoever sent it; its from field says who did.",
};

/** What a query's matches show about their sender, for the scope a search result states. */
export function senderCheck(query: string): { sender_filter: SenderFilter; matched_on: string } {
  const sender_filter = senderFilterOf(query);
  return { sender_filter, matched_on: MATCHED_ON[sender_filter] };
}
