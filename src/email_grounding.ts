import { Resolver } from "node:dns/promises";
import type { gmail_v1 } from "googleapis";
import { listCanonicalContacts, listDocuments, listSequenceProspects, type CanonicalContactRow } from "./db.js";
import { isSelfEmail } from "./mom_logic.js";
import { parseWrittenAddressList } from "./address_list.js";
import { assertTestSeam } from "./test_seam.js";

/** Generic mailboxes. A greeting may not treat the local part as a person's name. */
const GENERIC_LOCAL = new Set([
  "contact", "info", "sales", "hello", "team", "support", "admin", "enquiry", "inquiry", "office",
]);
/** A generic local part here is still a person, not the mail provider. */
const FREE_MAIL = new Set([
  "gmail.com", "yahoo.com", "outlook.com", "hotmail.com", "icloud.com", "rediffmail.com",
]);
const CACHE_MS = 24 * 60 * 60 * 1000;
const LOOKUP_MS = 4000;

export type DomainStatus = "yes" | "no" | "unknown";
type Probe = "yes" | "no" | "timeout";

const cache = new Map<string, { at: number; result: DomainStatus }>();
let lookupOverride: ((domain: string) => Promise<DomainStatus>) | undefined;

export function setDomainLookupForTests(lookup: ((domain: string) => Promise<DomainStatus>) | undefined): void {
  assertTestSeam("setDomainLookupForTests");
  lookupOverride = lookup;
  cache.clear();
}

/** MX and A both missing is "no". A timeout on either side is "unknown" and must not block. */
export function outcomeFromLookup(mx: Probe, a: Probe): DomainStatus {
  if (mx === "yes" || a === "yes") {
    return "yes";
  }
  if (mx === "timeout" || a === "timeout") {
    return "unknown";
  }
  return "no";
}

function withTimeout<T>(promise: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { code: "ETIMEOUT" })), LOOKUP_MS);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function probeCode(error: unknown): Probe {
  const code = (error as { code?: string }).code;
  return code === "ENOTFOUND" || code === "ENODATA" ? "no" : "timeout";
}

async function liveLookup(domain: string): Promise<DomainStatus> {
  const resolver = new Resolver();
  resolver.setServers(["1.1.1.1", "8.8.8.8"]);
  let mx: Probe;
  try {
    const records = await withTimeout(resolver.resolveMx(domain));
    mx = records.length > 0 ? "yes" : "no";
  } catch (error) {
    mx = probeCode(error);
  }
  if (mx === "yes") {
    return "yes";
  }
  if (mx === "timeout") {
    return "unknown";
  }
  let a: Probe;
  try {
    const records = await withTimeout(resolver.resolve4(domain));
    a = records.length > 0 ? "yes" : "no";
  } catch (error) {
    a = probeCode(error);
  }
  return outcomeFromLookup("no", a);
}

export async function domainAcceptsMail(domain: string): Promise<DomainStatus> {
  const key = domain.toLowerCase();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) {
    return hit.result;
  }
  let result: DomainStatus;
  if (lookupOverride) {
    result = await lookupOverride(key);
  } else if (process.env.AADI_DB_PATH === ":memory:") {
    result = "unknown";
  } else {
    result = await liveLookup(key);
  }
  cache.set(key, { at: Date.now(), result });
  return result;
}

function emailDomain(email: string): string | undefined {
  const domain = email.split("@")[1]?.toLowerCase().replace(/\.$/, "");
  return domain && domain.includes(".") ? domain : undefined;
}

function titleCase(word: string): string {
  const letters = word.replace(/[^A-Za-z]/g, "");
  if (!letters) {
    return "";
  }
  return letters.charAt(0).toUpperCase() + letters.slice(1).toLowerCase();
}

export function companyLabel(email: string, ocrText?: string): string {
  const label = email.split("@")[1]?.split(".")[0] ?? "";
  const fromDomain = titleCase(label);
  if (!ocrText || label.length < 3) {
    return fromDomain;
  }
  const brand = ocrText
    .split(/\n/)
    .map((line) => line.trim())
    .find((line) => !line.includes("@") && line.toLowerCase().includes(label.toLowerCase()));
  const word = brand?.split(/[^A-Za-z]+/).find((part) => part.toLowerCase().startsWith(label.slice(0, 4).toLowerCase()));
  return word ? titleCase(word) : fromDomain;
}

export function neutralGreeting(email: string, ocrText?: string): string {
  const local = email.split("@")[0]?.toLowerCase() ?? "";
  const domain = email.split("@")[1]?.toLowerCase() ?? "";
  if (!GENERIC_LOCAL.has(local) || FREE_MAIL.has(domain)) {
    return "Hi,";
  }
  const company = companyLabel(email, ocrText);
  return company ? `Hi ${company} team,` : "Hi,";
}

function usableContactName(name: string | undefined, email: string): string | undefined {
  const clean = name?.trim() ?? "";
  if (
    !clean ||
    clean.includes("@") ||
    clean.toLowerCase() === email.toLowerCase() ||
    GENERIC_LOCAL.has(clean.toLowerCase())
  ) {
    return undefined;
  }
  if (!/[A-Za-z]/.test(clean)) {
    return undefined;
  }
  return clean;
}

export function ocrTextForAddress(email: string): string | undefined {
  const want = email.toLowerCase();
  if (!want.includes("@")) {
    return undefined;
  }
  for (const doc of listDocuments(25)) {
    if (doc.extracted_text.toLowerCase().includes(want)) {
      return doc.extracted_text;
    }
  }
  return undefined;
}

/** Display name on a From header whose address is the reply's To. Later headers win, but only
 *  a name the header wrote: a bare address gives none, so it can't replace one. */
export function fromNameForAddress(fromHeaders: readonly string[], toEmail: string): string | undefined {
  const want = toEmail.toLowerCase();
  let found: string | undefined;
  for (const header of fromHeaders) {
    for (const mailbox of parseWrittenAddressList(header)) {
      if (mailbox.email !== want) {
        continue;
      }
      const usable = usableContactName(mailbox.name, toEmail);
      if (usable) {
        found = usable;
      }
    }
  }
  return found;
}

/** Contact sources whose names come from a record: Gmail headers, calendar attendees, accounts. */
const NAMED_SOURCES = new Set(["gmail", "calendar", "relationship"]);

/** A name that is only the address's local part re-spaced ("priya.sharma" as "priya sharma"). */
function nameFromAddress(name: string, email: string): boolean {
  const letters = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  return letters(name) === letters(email.split("@")[0] ?? "");
}

/**
 * Whether a stored contact's name establishes who the address is. A contact he confirmed
 * (his answer to "which one?") counts unless its name was made from the address itself. An
 * unconfirmed one counts only when its name came from a record (Gmail, calendar, accounts):
 * a lookup that found the address alone stores the name he searched with, which is not a record.
 */
function nameIsRecorded(row: CanonicalContactRow, email: string): boolean {
  if (row.confirmed === 1) {
    return !nameFromAddress(row.display_name, email);
  }
  try {
    const sources = JSON.parse(row.sources_json) as unknown;
    return Array.isArray(sources) && sources.some((source) => NAMED_SOURCES.has(String(source)));
  } catch {
    return false;
  }
}

/** The prospect name on a follow-up sequence to this address: a record he set up. */
export function prospectNameForAddress(email: string): string | undefined {
  const want = email.toLowerCase();
  const prospect = listSequenceProspects().find((row) => row.email.toLowerCase() === want);
  return usableContactName(prospect?.name, email);
}

/** Names stored contacts give this exact address: those he confirmed, and the others whose
 *  names came from a record. */
export function contactNamesForAddress(email: string): { confirmed: string[]; recorded: string[] } {
  const want = email.toLowerCase();
  const found = { confirmed: [] as string[], recorded: [] as string[] };
  for (const row of listCanonicalContacts()) {
    let emails: unknown;
    try {
      emails = JSON.parse(row.emails_json);
    } catch {
      continue;
    }
    if (!Array.isArray(emails) || !emails.some((item) => String(item).toLowerCase() === want)) {
      continue;
    }
    if (!nameIsRecorded(row, email)) {
      continue;
    }
    const usable = usableContactName(row.display_name, email);
    if (usable) {
      (row.confirmed === 1 ? found.confirmed : found.recorded).push(usable);
    }
  }
  return found;
}

// ---------------------------------------------------------------- greetings
//
// Who an address is, and what to call them, is the model's reading of the thread and the
// contact records, passed as structured recipient_names. Code never reads a name out of his
// wording, and a name he only typed is not proof of who an address is. A greeting name must
// be on a record for that exact address: a contact he confirmed (which comes first), or else
// a contact named by Gmail, the calendar or an account, a sequence prospect, or the thread's
// own headers. Documents give no names: OCR text holds no stated tie between a name and an
// address, and a line near an address is not one. Records that disagree give no name.
//
// When no record names the address, the model may greet by the first name the address
// itself shows ("Priya" for priya@…, "Rahul" for rahul.sharma@…): which name that is, is
// its reading, and code checks only that the name opens the address (addressShowsName) and
// that it isn't a shared mailbox. Otherwise the greeting is neutral, unless he dictated it
// word for word (requested_greeting).

/** The model's claim: greet the person at this address by this name. */
export interface RecipientNameClaim {
  email: string;
  name: string;
}

export const recipientNamesField = {
  type: "array",
  description:
    "Each person the greeting names: their exact address from this email's To or Cc and the name a record for that address gives (the thread, a confirmed contact, Gmail, calendar, an account or a sequence), or else the first name the address itself plainly shows (Priya for priya@…, Rahul for rahul.sharma@…; none for sales@ or info@); never a name from the topic, a forwarded message or someone else he mentioned. Code drops any other name and the greeting turns neutral. Omit when unsure; a dictated opening line goes in requested_greeting.",
  items: {
    type: "object",
    properties: {
      email: { type: "string", description: "The recipient's exact address, as in To or Cc." },
      name: { type: "string", description: "The name to greet them by." },
    },
    required: ["email", "name"],
  },
} as const;

export const greetingField = {
  type: "string",
  description:
    'The greeting line alone, exactly as the email opens ("Hi Priya,", "Hi all,"), or "" for none; body starts after it. Code checks the line against the recipients and puts it on top.',
} as const;

export const requestedGreetingField = {
  type: "string",
  description:
    "Only when he dictated the opening line: that greeting, copied exactly from his current message. The body's first line must be it.",
} as const;

export function parseRecipientNameClaims(value: unknown): RecipientNameClaim[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((item) => {
    const claim = item as { email?: unknown; name?: unknown } | null;
    return typeof claim?.email === "string" && typeof claim.name === "string" && claim.email.trim() && claim.name.trim()
      ? [{ email: claim.email.trim().toLowerCase(), name: claim.name.trim() }]
      : [];
  });
}

export interface GreetingEvidence {
  to: readonly string[];
  cc: readonly string[];
  /** His own words this turn (or those stored with a scheduled email): only where a
   *  requested greeting must appear verbatim, never as evidence of who an address is. */
  ownWords: string;
  claims?: readonly RecipientNameClaim[];
  /** Display names from Gmail headers of the thread, by lower-case address: records. */
  headerNames?: ReadonlyMap<string, readonly string[]>;
  /** Names the current greeting already uses, when its recipients are unchanged. */
  keptNames?: readonly string[];
  requestedGreeting?: string;
}

interface VerifiedRecipient {
  email: string;
  names: string[];
  /** The name to greet with: a verified claim as given, else a record's first name. */
  greet?: string;
  /** No record names this address, and none disagree: a name it shows may greet them. */
  unrecorded: boolean;
}

function folded(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** The same name, or its first name. */
function nameMatches(candidate: string, known: readonly string[]): boolean {
  const want = folded(candidate);
  return known.some((name) => {
    const have = folded(name);
    return have === want || have.split(" ")[0] === want;
  });
}

interface AddressRecords {
  names: string[];
  /** The disagreeing names, when the records don't agree on who this is. */
  conflict?: string;
}

/** A contact he confirmed outranks every other record; otherwise every address-bound record
 *  counts, and records naming different people (different first names) give no name. */
function recordNames(email: string, headerNames?: ReadonlyMap<string, readonly string[]>): AddressRecords {
  const agreed = (candidates: readonly (string | undefined)[]): AddressRecords => {
    const names = [...new Set(candidates.map((name) => usableContactName(name, email)).filter((name): name is string => Boolean(name)))];
    const people = new Set(names.map((name) => folded(name).split(" ")[0]));
    return people.size > 1 ? { names: [], conflict: names.join(" / ") } : { names };
  };
  const contacts = contactNamesForAddress(email);
  if (contacts.confirmed.length > 0) {
    return agreed(contacts.confirmed);
  }
  return agreed([...contacts.recorded, prospectNameForAddress(email), ...(headerNames?.get(email) ?? [])]);
}

/**
 * Whether the address itself shows this name: it opens the address's local part ("Priya"
 * for priya@…, "Rahul" for rahul.sharma@…) and the address isn't a shared mailbox (sales@,
 * info@). Which name an address shows is the model's reading; this only keeps a name from
 * the topic, a memory or someone else off an address it isn't in.
 */
function addressShowsName(name: string, email: string): boolean {
  const letters = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const local = email.split("@")[0]?.toLowerCase() ?? "";
  const wanted = letters(name);
  return wanted.length >= 2 && !GENERIC_LOCAL.has(local.split(/[._+-]/)[0] ?? "") && letters(local).startsWith(wanted);
}

function recipientsOf(evidence: GreetingEvidence): { recipients: VerifiedRecipient[]; rejected: string[] } {
  const addresses = [...new Set([...evidence.to, ...evidence.cc].map((email) => email.trim().toLowerCase()).filter(Boolean))];
  const records = new Map(addresses.map((email) => [email, recordNames(email, evidence.headerNames)]));
  const recipients: VerifiedRecipient[] = addresses.map((email) => {
    const record = records.get(email)!;
    const names = [...record.names];
    return { email, names, unrecorded: names.length === 0 && !record.conflict, ...(names[0] ? { greet: names[0].split(" ")[0]! } : {}) };
  });
  const rejected: string[] = [];
  for (const claim of evidence.claims ?? []) {
    const recipient = recipients.find((item) => item.email === claim.email);
    const record = records.get(claim.email);
    const known = record?.names ?? [];
    if (!recipient) {
      rejected.push(`${claim.name}: ${claim.email} is not a recipient of this email`);
    } else if (/[@\d]/.test(claim.name) || claim.name.length > 60) {
      rejected.push(`${claim.name}: not a name`);
    } else if (record?.conflict) {
      rejected.push(`${claim.name}: the records for ${claim.email} disagree (${record.conflict})`);
    } else if (known.length === 0) {
      // No record: the first name the address shows, greeted as the model read it.
      const first = claim.name.trim().split(/\s+/)[0]!;
      if (addressShowsName(first, claim.email)) {
        if (!nameMatches(first, recipient.names)) recipient.names.unshift(first);
        recipient.greet = first;
      } else {
        rejected.push(`${claim.name}: no record names ${claim.email}, and the address doesn't show that name`);
      }
    } else if (!nameMatches(claim.name, known)) {
      rejected.push(`${claim.name}: ${claim.email} is ${known.join(" / ")} in the records`);
    } else {
      if (!nameMatches(claim.name, recipient.names)) recipient.names.unshift(claim.name);
      recipient.greet = claim.name;
    }
  }
  return { recipients, rejected };
}

const SALUTATION = /^(hi|hello|hey|dear|greetings|good\s+(?:morning|afternoon|evening))\b[\s,]*(.*)$/i;
const NO_NAME = new Set(["all", "everyone", "everybody", "team", "there", "folks", "both", "sir", "madam", "sir or madam", "sir/madam", "colleagues"]);

// A name as a greeting writes it: one to four capitalised words ("Rahul", "R. K. Rao", "Jan van Dyke").
const CAPITALISED = "[\\p{Lu}\\p{Lt}\\p{Lo}][\\p{L}\\p{M}.'’-]*";
const WRITTEN_NAME = `${CAPITALISED}(?:\\s+(?:(?:van|von|der|den|de|da|di|del|bin|ibn|al|el)\\s+)*${CAPITALISED}){0,3}(?:\\s+[Tt]eam)?`;
const WHOLE_NAME = new RegExp(`^${WRITTEN_NAME}$`, "u");
const OPENING_NAMES = new RegExp(`^${WRITTEN_NAME}(?:\\s+(?:and|&)\\s+${WRITTEN_NAME})*(?=\\s|$)`, "u");
/** What can end a name in a greeting. Not the full stop of a title or an initial ("Dr. Rao"). */
const GREETING_BREAK = /[,!?:;]|(?<!(?:^|[^\p{L}])(?:dr|mr|mrs|ms|prof|sr|jr|st|\p{L}))\.(?=\s|$)|(?:^|\s)[–—-]+(?=\s)/iu;

/** Whether this part of a greeting is only names. `anyCase`: a single lowercase word counts too. */
function onlyNames(part: string, anyCase: boolean): boolean {
  return part.split(/\s*(?:&|\band\b)\s*/i).filter(Boolean).every((name) =>
    NO_NAME.has(folded(name)) || WHOLE_NAME.test(name) || (anyCase && /^\S+$/.test(name)));
}

/**
 * A body's first line, split where its greeting ends. A line that is all greeting
 * ("Hi Rahul, Priya,") is greeting whole. When the email runs on in the same line
 * ("Hi Rahul, this is a test"), the greeting is the salutation and the names after it, every
 * one of them, and the rest is the email's own text: never read as a name, never replaced.
 */
function splitGreeting(line: string): { greeting: string; text: string } {
  const opening = SALUTATION.exec(line)?.[2];
  if (!opening || line.endsWith(",")) {
    return { greeting: line, text: "" };
  }
  const cut = (at: number) => ({ greeting: line.slice(0, at).trim(), text: line.slice(at).trim() });
  const start = line.length - opening.length;
  let at = start;
  let anyCase = true;
  while (at < line.length) {
    const rest = line.slice(at);
    const stop = GREETING_BREAK.exec(rest);
    const part = rest.slice(0, stop?.index).trim();
    if (!onlyNames(part, anyCase)) {
      if (at > start) return cut(at);
      // "Hi, this is a test": the greeting closed before any name.
      if (line.slice(0, start).includes(",")) return cut(start);
      // "Hi Rahul this is a test", with nothing between the name and the text.
      const names = OPENING_NAMES.exec(part)?.[0];
      if (names) return cut(at + names.length);
      // Lowercase names ("hi rahul sharma, ..."): up to the comma, or else the first word.
      if (stop?.[0] !== ",") return cut(at + part.search(/\s|$/));
    }
    if (at === start) anyCase = /^\p{Ll}/u.test(part) && !NO_NAME.has(folded(part));
    at += stop ? stop.index + stop[0].length : rest.length;
    if (stop?.[0] !== ",") break;
  }
  return cut(at);
}

function joinNames(names: readonly string[]): string {
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function greetingFor(to: readonly string[], recipients: readonly VerifiedRecipient[]): { name?: string; line: string } {
  const first = to[0]?.trim().toLowerCase() ?? "";
  const named = to.map((email) => recipients.find((item) => item.email === email.trim().toLowerCase())?.greet);
  if (named.length > 0 && named.every(Boolean)) {
    const name = joinNames(named as string[]);
    return { name, line: `Hi ${name},` };
  }
  return { line: to.length > 1 ? "Hi all," : neutralGreeting(first, ocrTextForAddress(first)) };
}

/** What the writer may greet with: the verified name(s) for To, or the neutral line. */
export function suggestedGreeting(evidence: GreetingEvidence): { name?: string; fullNames: string[]; line: string } {
  const { recipients } = recipientsOf(evidence);
  const fullNames = evidence.to.flatMap((email) => recipients.find((item) => item.email === email.trim().toLowerCase())?.names.slice(0, 1) ?? []);
  return { ...greetingFor(evidence.to, recipients), fullNames };
}

export type GreetingCheck =
  | { ok: true; rejected: string[] }
  /** line: the greeting itself. text: what the email says after it in the same line, if anything. */
  | { ok: false; line: string; text: string; unverified: string[]; replacement: string; rejected: string[] };

/**
 * Checks the greeting of the email's own first line, the text that goes out: it may name only
 * recipients verified for these addresses (or the company of a team address). A body with
 * no greeting, a nameless one ("Hi all,") or the greeting he asked for word for word passes.
 */
export function checkGreeting(body: string, evidence: GreetingEvidence): GreetingCheck {
  return checkLine(body.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim() ?? "", evidence, false);
}

/**
 * One greeting line. From a body (structured false) a line counts as a greeting only when it
 * opens with a salutation; a greeting passed on its own (structured true) is a greeting by
 * construction, so a bare name ("Priya,") is checked as one, and nothing in the body is read.
 */
function checkLine(line: string, evidence: GreetingEvidence, structured: boolean): GreetingCheck {
  const { recipients, rejected } = recipientsOf(evidence);
  const { greeting: current, text } = structured ? { greeting: line, text: "" } : splitGreeting(line);
  const salutation = SALUTATION.exec(current);
  if (!current || (!salutation && !structured)) {
    return { ok: true, rejected };
  }
  const requested = evidence.requestedGreeting?.trim();
  const plain = (value: string) => folded(value).replace(/[,.!:;\s]+$/g, "");
  if (requested && folded(evidence.ownWords).includes(folded(requested)) &&
      [line, current].some((value) => plain(value) === plain(requested))) {
    return { ok: true, rejected };
  }
  const rest = (salutation ? salutation[2]! : current).replace(/[,.!?:;\s–—-]+$/g, "").trim();
  if (!rest) {
    return { ok: true, rejected };
  }
  const names = [...recipients.flatMap((item) => item.names), ...(evidence.keptNames ?? [])];
  // A recipient no record names may be greeted by the name their own address shows.
  const shown = (part: string) => recipients.some((item) => item.unrecorded && addressShowsName(part, item.email));
  const companies = recipients.map((item) => folded(companyLabel(item.email, ocrTextForAddress(item.email)))).filter(Boolean);
  const unverified = rest.split(/\s*(?:,|&|\band\b)\s*/i).filter(Boolean).filter((part) => {
    const want = folded(part);
    if (NO_NAME.has(want)) {
      return false;
    }
    if (want.endsWith(" team")) {
      const team = want.slice(0, -" team".length).trim();
      return !companies.includes(team) && !nameMatches(team, names);
    }
    return !nameMatches(part, names) && !shown(part);
  });
  if (unverified.length === 0) {
    return { ok: true, rejected };
  }
  return { ok: false, line: current, text, unverified, replacement: greetingFor(evidence.to, recipients).line, rejected };
}

/** The names a greeting line uses, kept as verified while its recipients don't change. */
export function greetingNames(body: string): string[] {
  const current = splitGreeting(body.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim() ?? "").greeting;
  const rest = SALUTATION.exec(current)?.[2]?.replace(/[,.!?:;\s–—-]+$/g, "").trim() ?? "";
  return rest ? rest.split(/\s*(?:,|&|\band\b)\s*/i).filter(Boolean) : [];
}

/** For a new email: an unverified greeting line is replaced, and the change is reported. */
export function enforceGreeting(body: string, evidence: GreetingEvidence): { body: string; note?: string } {
  const check = checkGreeting(body, evidence);
  const rejectedNote = check.rejected.length > 0 ? ` Names not used: ${check.rejected.join("; ")}.` : "";
  if (check.ok) {
    return rejectedNote ? { body, note: rejectedNote.trim() } : { body };
  }
  const lines = body.split(/\r?\n/);
  const index = lines.findIndex((line) => line.trim().length > 0);
  lines[index] = check.text ? `${check.replacement} ${check.text}` : check.replacement;
  return {
    body: lines.join("\n"),
    note: `Greeting changed from "${check.line}" to "${check.replacement}": ${check.unverified.join(", ")} isn't verified as a recipient of this email.${rejectedNote}`,
  };
}

/** For a revision: an unverified greeting is refused, never rewritten behind his back. */
export function greetingRefusal(body: string, evidence: GreetingEvidence): string | undefined {
  const check = checkGreeting(body, evidence);
  if (check.ok) {
    return undefined;
  }
  return `Nothing changed: the greeting "${check.line}" names ${check.unverified.join(", ")}, who isn't verified as a recipient of this email (${evidence.to.join(", ")}).${check.rejected.length > 0 ? ` ${check.rejected.join("; ")}.` : ""} Change the greeting in the same call (for example to "${check.replacement}"), pass recipient_names when the thread or a contact record names that address, or pass requested_greeting when he dictated the greeting.`;
}

export type ComposedGreeting = { ok: true; body: string; note?: string } | { ok: false; refusal: string };

/**
 * The body with its greeting, from the structured greeting field when the model passed one:
 * that line is checked whole and placed first, and body is taken as content after it. A new
 * email ("replace") gets an unverified greeting replaced and reported; a revision ("refuse")
 * is refused. "" means no greeting, by choice. With no greeting field, the body's own first
 * line is checked as before.
 */
export function composeGreeting(
  greeting: string | undefined,
  body: string,
  evidence: GreetingEvidence,
  mode: "replace" | "refuse",
): ComposedGreeting {
  if (greeting === undefined) {
    if (mode === "refuse") {
      const refusal = greetingRefusal(body, evidence);
      return refusal ? { ok: false, refusal } : { ok: true, body };
    }
    return { ok: true, ...enforceGreeting(body, evidence) };
  }
  const line = greeting.replace(/\s+/g, " ").trim();
  const content = body.replace(/^\s*\n/, "");
  if (!line) {
    return { ok: true, body: content };
  }
  const check = checkLine(line, evidence, true);
  const rejectedNote = check.rejected.length > 0 ? ` Names not used: ${check.rejected.join("; ")}.` : "";
  if (check.ok) {
    return { ok: true, body: `${line}\n\n${content}`, ...(rejectedNote ? { note: rejectedNote.trim() } : {}) };
  }
  if (mode === "refuse") {
    return {
      ok: false,
      refusal: `Nothing changed: the greeting "${line}" names ${check.unverified.join(", ")}, who isn't verified as a recipient of this email (${evidence.to.join(", ")}).${check.rejected.length > 0 ? ` ${check.rejected.join("; ")}.` : ""} Pass greeting "${check.replacement}" (or "" for none), recipient_names when the thread or a contact record names that address, or requested_greeting when he dictated the greeting.`,
    };
  }
  return {
    ok: true,
    body: `${check.replacement}\n\n${content}`,
    note: `Greeting changed from "${line}" to "${check.replacement}": ${check.unverified.join(", ")} isn't verified as a recipient of this email.${rejectedNote}`,
  };
}

/**
 * Names the thread's own headers give addresses, from messages that aren't drafts: each
 * sender's display name for its own address, and the To and Cc names on mail others sent.
 * Names on mail from his own mailbox were written on his side, possibly by Aadi, so they
 * aren't evidence of who an address is. A bare address gives no name: one the parser made
 * from it would be no record, and could read as a second person beside the header's own.
 */
export function headerIdentityNames(messages: readonly { from: string; to: string; cc: string }[]): Map<string, string[]> {
  const names = new Map<string, string[]>();
  const add = (box: { email: string; name?: string }) => {
    const name = box.name?.trim();
    if (!name || name.includes("@")) return;
    const email = box.email.toLowerCase();
    names.set(email, [...new Set([...(names.get(email) ?? []), name])]);
  };
  for (const message of messages) {
    const senders = parseWrittenAddressList(message.from);
    senders.forEach(add);
    if (senders.length > 0 && senders.every((box) => !isSelfEmail(box.email))) {
      [...parseWrittenAddressList(message.to), ...parseWrittenAddressList(message.cc)].forEach(add);
    }
  }
  return names;
}

/** headerIdentityNames for one thread of one mailbox: a single metadata read of that thread. */
export async function threadIdentityNames(gmail: gmail_v1.Gmail, threadId: string): Promise<Map<string, string[]>> {
  const { data } = await gmail.users.threads.get({
    userId: "me",
    id: threadId,
    format: "metadata",
    metadataHeaders: ["From", "To", "Cc"],
  });
  const value = (message: gmail_v1.Schema$Message, name: string) =>
    message.payload?.headers?.find((item) => item.name?.toLowerCase() === name.toLowerCase())?.value ?? "";
  return headerIdentityNames(
    (data.messages ?? [])
      .filter((message) => !message.labelIds?.includes("DRAFT"))
      .map((message) => ({ from: value(message, "From"), to: value(message, "To"), cc: value(message, "Cc") })),
  );
}

function levenshtein(left: string, right: string): number {
  if (Math.abs(left.length - right.length) > 2) {
    return 3;
  }
  const row = [new Array<number>(right.length + 1), new Array<number>(right.length + 1)];
  for (let column = 0; column <= right.length; column += 1) {
    row[0]![column] = column;
  }
  for (let i = 1; i <= left.length; i += 1) {
    const current = row[i % 2]!;
    const previous = row[(i + 1) % 2]!;
    current[0] = i;
    let best = current[0]!;
    for (let column = 1; column <= right.length; column += 1) {
      const cost = left[i - 1] === right[column - 1] ? 0 : 1;
      current[column] = Math.min(current[column - 1]! + 1, previous[column]! + 1, previous[column - 1]! + cost);
      if (current[column]! < best) {
        best = current[column]!;
      }
    }
    if (best > 2) {
      return 3;
    }
  }
  return row[left.length % 2]![right.length]!;
}

function knownAddresses(): string[] {
  const found = new Set<string>();
  const email = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
  for (const doc of listDocuments(25)) {
    for (const match of doc.extracted_text.match(email) ?? []) {
      found.add(match.toLowerCase());
    }
  }
  for (const row of listCanonicalContacts()) {
    try {
      const emails = JSON.parse(row.emails_json) as unknown;
      if (Array.isArray(emails)) {
        for (const item of emails) {
          if (typeof item === "string" && item.includes("@")) {
            found.add(item.toLowerCase());
          }
        }
      }
    } catch {
      // A bad contact row cannot suggest an address.
    }
  }
  return [...found];
}

async function suggestionFor(typed: string, candidates: readonly string[]): Promise<string | undefined> {
  const want = typed.toLowerCase();
  let best: { email: string; dist: number } | undefined;
  for (const candidate of candidates) {
    if (candidate === want || Math.abs(candidate.length - want.length) > 2) {
      continue;
    }
    const dist = levenshtein(want, candidate);
    if (dist < 1 || dist > 2 || (best && dist >= best.dist)) {
      continue;
    }
    const domain = emailDomain(candidate);
    if (!domain || (await domainAcceptsMail(domain)) !== "yes") {
      continue;
    }
    best = { email: candidate, dist };
  }
  return best?.email;
}

/** Blocks only a domain that clearly has no MX and no A record. */
export async function mailDomainRefusal(emails: readonly string[]): Promise<string | undefined> {
  const candidates = knownAddresses();
  for (const email of emails) {
    const domain = emailDomain(email);
    if (!domain || (await domainAcceptsMail(domain)) !== "no") {
      continue;
    }
    const hint = await suggestionFor(email, candidates);
    return hint
      ? `Not sent: ${domain} doesn't accept email. Did you mean ${hint}?`
      : `Not sent: ${domain} doesn't accept email.`;
  }
  return undefined;
}
