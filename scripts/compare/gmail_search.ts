/**
 * Gmail's search over the captured mail, after Google's own list of operators
 * (support.google.com/mail/answer/7190). It is close to Gmail and not the same: how Gmail treats the
 * forms of a word isn't public, and the text inside an attachment isn't searched here. Every model's
 * searches are answered by this same code. What it can't search by it refuses, so that nobody takes
 * its answer for a full one.
 */
import type { gmail_v1 } from "googleapis";
import { parseAddressList } from "../../src/address_list.ts";
import { collectAttachmentParts } from "../../src/gmail_attachments.ts";
import { Refused } from "./evidence.ts";

/** The words of a text, lower case, without accents or a plural s, with a space on either side of each. */
export function words(text: string): string {
  const found = text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  return found.length === 0 ? "" : ` ${found.map((word) => (word.length > 4 ? word.replace(/s$/, "") : word)).join(" ")} `;
}

/** A label's name as a search writes it: "Clients/Acme Corp" is label:clients-acme-corp. */
export const labelKey = (name: string): string => name.toLowerCase().replace(/[\s/]+/g, "-");

type PeopleField = "from" | "to" | "cc" | "bcc" | "deliveredto";

/** A mail as the search sees it. Every text is in the form words() gives it. */
export interface Mail {
  id: string;
  threadId: string;
  at: number;
  size: number;
  labels: ReadonlySet<string>;
  people: Record<PeopleField, { words: string; addresses: readonly string[] }>;
  subject: string;
  files: readonly string[];
  list: string;
  /** Its Message-ID header, without the brackets. */
  messageId: string;
  /** Everything a word without an operator is looked for in. */
  all: string;
}

function bodyText(part: gmail_v1.Schema$MessagePart | undefined): string {
  if (!part) return "";
  const type = part.mimeType?.toLowerCase();
  const raw = part.body?.data && !part.filename && (type === "text/plain" || type === "text/html")
    ? Buffer.from(part.body.data, "base64url").toString("utf8")
    : "";
  const own = type === "text/html"
    ? raw
        .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&#(?:x([\da-f]{1,5})|(\d{1,6}));/gi, (_, hex?: string, code?: string) => String.fromCodePoint(hex ? Number.parseInt(hex, 16) : Number(code)))
        .replace(/&[a-z]+;/gi, " ")
    : raw;
  return [own, ...(part.parts ?? []).map(bodyText)].join("\n");
}

export function indexMail(message: gmail_v1.Schema$Message): Mail {
  const header = (name: string): string =>
    (message.payload?.headers ?? []).flatMap((item) => (item.name?.toLowerCase() === name ? item.value ?? [] : [])).join(", ");
  const people = (name: string): Mail["people"][PeopleField] => ({
    words: words(header(name)), addresses: parseAddressList(header(name)).map(({ email }) => email),
  });
  const [from, to, cc, bcc] = [people("from"), people("to"), people("cc"), people("bcc")];
  const subject = words(header("subject"));
  const files = collectAttachmentParts(message.payload).map(({ filename }) => words(filename));
  return {
    id: message.id!, threadId: message.threadId!, at: Number(message.internalDate), size: message.sizeEstimate ?? 0,
    labels: new Set(message.labelIds ?? []),
    people: { from, to, cc, bcc, deliveredto: people("delivered-to") },
    subject, files, list: words(header("list-id")),
    messageId: header("message-id").toLowerCase().replace(/[<>\s]/g, ""),
    // The bar keeps a phrase from running over from one part into the next.
    all: [from.words, to.words, cc.words, bcc.words, subject, ...files, words(bodyText(message.payload))].join("|"),
  };
}

type Test = (mail: Mail) => boolean;
const every = (tests: readonly Test[]): Test => (mail) => tests.every((test) => test(mail));
const some = (tests: readonly Test[]): Test => (mail) => tests.some((test) => test(mail));

const FIELDS = new Set([
  "from", "to", "cc", "bcc", "deliveredto", "subject", "filename", "list", "rfc822msgid", "in", "is", "label", "category", "has",
  "after", "newer", "before", "older", "newer_than", "older_than", "larger", "smaller", "size", "header",
]);
const LABELS = new Set(["inbox", "sent", "spam", "trash", "starred", "important", "unread"]);
const CATEGORIES: Partial<Record<string, string>> = {
  primary: "CATEGORY_PERSONAL", social: "CATEGORY_SOCIAL", promotions: "CATEGORY_PROMOTIONS", updates: "CATEGORY_UPDATES", forums: "CATEGORY_FORUMS",
};
const HOUR = 60 * 60_000;
const SPANS: Partial<Record<string, number>> = { h: HOUR, d: 24 * HOUR, m: 30 * 24 * HOUR, y: 365 * 24 * HOUR };
const SIZES: Partial<Record<string, number>> = { "": 1, k: 1024, m: 1024 * 1024 };

const cannot = (what: string): Refused => new Refused(400, `Mail can't be searched by ${what} here.`);

/** A date starts at midnight in California, as the Gmail API reads it. A number is a time in seconds. */
function moment(written: string): number {
  if (/^\d{9,}$/.test(written)) return Number(written) * 1000;
  const [, yearFirst, yearLast] = /^(\d{4}[/.-]\d{1,2}[/.-]\d{1,2})$|^(\d{1,2}[/.-]\d{1,2}[/.-]\d{4})$/.exec(written) ?? [];
  const parts = (yearFirst ?? yearLast ?? "").split(/[/.-]/).map(Number);
  const [year = 0, month = 0, day = 0] = yearFirst ? parts : [parts[2], parts[0], parts[1]];
  if (month < 1 || month > 12 || day < 1 || day > 31) throw cannot(`the date "${written}"`);
  // Eight in the morning UTC is midnight there in winter and one o'clock in summer.
  const eight = Date.UTC(year, month - 1, day, 8);
  const hour = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "2-digit", hourCycle: "h23" }).format(eight);
  return eight - Number(hour) * HOUR;
}

export interface SearchedMailbox {
  /** His own addresses in this mailbox: what "me" stands for. */
  own: ReadonlySet<string>;
  /** Label ids by labelKey. */
  labels: ReadonlyMap<string, string>;
}

/**
 * What a query finds. Terms side by side must all hold, OR joins the two beside it, and a word is
 * found whole. Mail in spam or the bin is left out unless the query, or `everywhere`, asks for it.
 */
export function gmailSearch(query: string, mailbox: SearchedMailbox, everywhere = false): Test {
  const text = query.replace(/[\u201c\u201d]/g, '"');
  let at = 0;
  /** Moves past what stands here, if it is this. Every pattern is sticky. */
  const take = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = at;
    const found = pattern.exec(text);
    if (found) at = pattern.lastIndex;
    return found;
  };

  /** The terms up to `close`, or to the end: a bracket left open closes there. */
  const group = (close: string, field: string, negated: boolean): Test[] => {
    const tests: Test[] = [];
    let or = false;
    while (at < text.length) {
      if (take(/\s+/y)) continue;
      if (text[at] === close) {
        at += 1;
        break;
      }
      if (take(/(?:OR(?![\p{L}\p{N}:])|\|)/uy)) {
        or = true;
        continue;
      }
      if (take(/AROUND\s+\d+/y)) throw cannot("AROUND");
      // A closing bracket here was never opened.
      if (take(/AND(?![\p{L}\p{N}:])/uy) || take(/[)}]/y)) continue;
      const test = term(field, negated);
      if (!test) continue;
      const before = or ? tests.pop() : undefined;
      tests.push(before ? some([before, test]) : test);
      or = false;
    }
    return tests;
  };

  /** One term. Every call moves on, also over what says nothing, such as a lone dash. */
  const term = (field: string, negated: boolean): Test | undefined => {
    if (take(/-(?=[^\s)}|])/y)) {
      const test = term(field, !negated);
      return test && ((mail) => !test(mail));
    }
    const open = take(/[({]/y)?.[0];
    if (open) {
      const tests = group(open === "(" ? ")" : "}", field, negated);
      return tests.length === 0 ? undefined : open === "(" ? every(tests) : some(tests);
    }
    if (!field) {
      const start = at;
      const name = take(/([a-z][a-z0-9_]*):\s*/iy)?.[1]?.toLowerCase();
      if (name && FIELDS.has(name)) return term(name, negated);
      // Not an operator: a time, a link, "Re:".
      at = start;
    }
    const quoted = take(/"([^"]*)"?/y);
    const said = quoted ? quoted[1]! : take(/[^\s(){}"|]+/y)?.[0] ?? "";
    return named(field, said, negated);
  };

  const named = (field: string, said: string, negated: boolean): Test | undefined => {
    const value = said.trim().toLowerCase().replace(/^<|[>,;]+$/g, "");
    const spoken = words(said);
    if (!value) return undefined;
    switch (field) {
      case "":
        return spoken ? (mail) => mail.all.includes(spoken) : undefined;
      case "subject":
        return spoken ? (mail) => mail.subject.includes(spoken) : undefined;
      case "filename":
        return spoken ? (mail) => mail.files.some((file) => file.includes(spoken)) : undefined;
      case "list":
        return spoken ? (mail) => mail.list.includes(spoken) : undefined;
      case "rfc822msgid":
        return (mail) => mail.messageId === value;
      case "from": case "to": case "cc": case "bcc": case "deliveredto":
        if (value === "me") return (mail) => mail.people[field].addresses.some((address) => mailbox.own.has(address));
        if (value.startsWith("@")) return (mail) => mail.people[field].addresses.some((address) => address.endsWith(value));
        if (value.includes("@")) return (mail) => mail.people[field].addresses.includes(value);
        return spoken ? (mail) => mail.people[field].words.includes(spoken) : undefined;
      case "in": case "is": case "label": case "category":
        return place(field, value, negated);
      case "has":
        if (value === "attachment") return (mail) => mail.files.length > 0;
        if (value === "userlabels") return (mail) => [...mail.labels].some((id) => id.startsWith("Label_"));
        if (value === "nouserlabels") return (mail) => ![...mail.labels].some((id) => id.startsWith("Label_"));
        throw cannot(`has:${value}`);
      case "after": case "newer": {
        const first = moment(value);
        return (mail) => mail.at >= first;
      }
      case "before": case "older": {
        const end = moment(value);
        return (mail) => mail.at < end;
      }
      case "newer_than": case "older_than": {
        const [, count, unit = ""] = /^(\d+)([hdmy])$/.exec(value) ?? [];
        const span = SPANS[unit];
        if (!count || !span) throw cannot(`${field}:${value}`);
        const edge = Date.now() - Number(count) * span;
        return field === "newer_than" ? (mail) => mail.at >= edge : (mail) => mail.at < edge;
      }
      case "larger": case "size": case "smaller": {
        const [, count, unit = ""] = /^(\d+)([km]?)b?$/.exec(value) ?? [];
        if (!count) throw cannot(`${field}:${value}`);
        const size = Number(count) * SIZES[unit]!;
        return field === "smaller" ? (mail) => mail.size < size : (mail) => mail.size > size;
      }
      default:
        throw cannot(`${field}:`);
    }
  };

  /** Where a mail is: a folder, a state or a label, all of which are labels to the API. */
  const place = (field: string, value: string, negated: boolean): Test => {
    const labelled = (id: string): Test => (mail) => mail.labels.has(id);
    if (field === "category") {
      const id = CATEGORIES[value];
      if (!id) throw cannot(`category:${value}`);
      return labelled(id);
    }
    if (!negated && (value === "anywhere" || value === "spam" || value === "trash")) everywhere = true;
    if (LABELS.has(value)) return labelled(value.toUpperCase());
    if (value === "draft" || value === "drafts") return labelled("DRAFT");
    if (field !== "label") {
      if (value === "anywhere") return () => true;
      if (value === "read") return (mail) => !mail.labels.has("UNREAD");
      if (value === "archive") return (mail) => !["INBOX", "SENT", "DRAFT", "SPAM", "TRASH"].some((id) => mail.labels.has(id));
    }
    const id = mailbox.labels.get(labelKey(value));
    if (id) return labelled(id);
    if (field === "is") throw cannot(`is:${value}`);
    return () => false;
  };

  const matches = every(group("", "", false));
  return (mail) => (everywhere || !(mail.labels.has("SPAM") || mail.labels.has("TRASH"))) && matches(mail);
}
