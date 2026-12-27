import type { DependencyResult } from "./handle.js";
import type { Finding } from "./protocol.js";
import { quotable, quoteParts, quotedText, standsIn } from "./quotes.js";
import { extractRefs, identityOf, makeRef, parseRef, sameSource, type ResourceRef } from "./refs.js";
import { isCoreTool, onlyReads } from "./registry.js";

/**
 * What one goal looked at, kept by code from its tools' own results as it works: which searches
 * ran and how far each got, which emails and documents it opened or only saw listed, and whether
 * the words a finding quotes are in them. It goes with the agent's report, so whoever builds on it
 * sees what the work rests on whatever the agent wrote. It adds facts and judges nothing: no
 * finding is rejected or changed for it.
 */
export interface SearchCoverage {
  query: string;
  mailbox: string;
  /** Which run of this same search it is, from 1, when more than one is listed. Each covers only itself. */
  run?: number;
  /** It started at this page of an earlier search, so the pages before it aren't in it. */
  from_page?: number;
  /** Different emails returned, over the pages this run read. */
  returned: number;
  /** How many of those were opened. */
  opened: number;
  /** When the oldest of them arrived. */
  oldest?: string;
  /** More emails match that this run never listed. next_page goes on from there. */
  more_not_seen?: true;
  next_page?: string;
}

export interface Coverage {
  /** What was looked at, in a line. None on a result from before there was one. */
  line?: string;
  searches: SearchCoverage[];
}

/** Text this goal has read or was given, to look a quote up in. */
interface Held {
  /** What was opened itself, a file attached to it, another tool's answer, his saved memories and
   *  records, a search's preview of an email, or the conversation. */
  kind: "opened" | "attachment" | "answer" | "record" | "preview" | "chat";
  /** The one source it is: an email under its own id, never its thread's. */
  source?: string;
  /** The thread an opened email is in. */
  thread?: string;
  /** The source or the tool, to say where a quote was found instead. */
  from: string;
  content: string;
  /** The content as quotes are looked up in it, made when the first one is. */
  words?: string;
}

/** Where a quote's words are said to be when they stand in several places: the first of these. */
const PLACES: ReadonlyArray<Held["kind"]> = ["opened", "attachment", "answer", "record", "preview", "chat"];

/** The references a goal opened or only saw, for the steps after it. Never shown to a model. */
export interface LookedAt {
  opened: ResourceRef[];
  /** Threads it opened an email of. */
  threads: ResourceRef[];
  seen: ResourceRef[];
}

/**
 * One run through a search's pages in one mailbox. The same query searched again is another run:
 * mail may have arrived since, so what an earlier run reached says nothing about how far this one
 * got, and the reverse.
 */
interface Traversal {
  query: string;
  mailbox: string;
  fromPage?: number;
  ids: Set<string>;
  oldest?: string;
  complete: boolean;
  /** The next_page that goes on from the furthest page read. */
  nextPage?: string;
  /** Every next_page this run was given or started from: a call with one of them belongs to it. */
  markers: Set<string>;
}

interface EmailRecord {
  id?: unknown;
  account?: unknown;
  thread_id?: unknown;
  from?: unknown;
  to?: unknown;
  cc?: unknown;
  date?: unknown;
  subject?: unknown;
  snippet?: unknown;
  body?: unknown;
  attachments_not_read?: unknown;
}

interface SearchedScope {
  gmail_query?: unknown;
  mailboxes?: unknown;
  page?: unknown;
  oldest_returned?: Record<string, string>;
  more_matching?: unknown;
  next_page?: unknown;
}

const READ_RECORD = /^Message record: (\{[^\n]*\})$/m;
const READ_THREAD = /^Thread ID: ([^\n]+)$/m;
const UNREAD_ATTACHMENTS = /^Attachments, not read: ([^\n]+)$/m;

/** The kinds of reference whose reading code can tell from the tools' results. */
const CHECKED_KINDS: ReadonlySet<string> = new Set(["email", "document"]);
/** Tools whose results name each email with its mailbox, so none of it is worked out from text. */
const EMAIL_TOOLS: ReadonlySet<string> = new Set(["search_emails", "read_email"]);

function json(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function emailRecords(value: Record<string, unknown> | undefined): EmailRecord[] {
  return Array.isArray(value?.emails) ? (value.emails as EmailRecord[]) : [];
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** The text in a result: every value of a JSON one, without its field names and escapes. */
function plainText(content: string): string {
  const values = (value: unknown): string[] =>
    typeof value === "string" || typeof value === "number" ? [String(value)]
      : value && typeof value === "object" ? Object.values(value).flatMap(values) : [];
  try {
    return values(JSON.parse(content) as unknown).join("\n");
  } catch {
    return content;
  }
}

/** An email's record written as read_email writes an email it opens alone, so that a quote is looked up
 *  in the same text however the email was read. */
function recordText({ from, to, cc, subject, date, attachments_not_read: files }: EmailRecord, body: unknown): string {
  const line = (name: string, value: unknown): string[] => (text(value) ? [`${name}: ${text(value)}`] : []);
  return [
    ...line("From", from), ...line("To", to), ...line("Cc", cc), ...line("Subject", subject), ...line("Date", date),
    ...line("Attachments, not read", Array.isArray(files) ? files.join("; ") : undefined),
    "",
    text(body) ?? "",
  ].join("\n");
}

/** What a source's check says when this task opened it. */
export const SOURCE_OPENED = "opened";

/** What a quote's check says when its words stand where the finding takes them from. */
const IN_SOURCE = "in the source";
const IN_FILE = "in a file attached to the source";
const IN_SOURCE_BEFORE = "in the source, as an earlier step read it";
const IN_FILE_BEFORE = "in a file attached to the source, as an earlier step read it";
const IN_LOOKUP = "in what a lookup returned";
const IN_RECORDS = "in his saved memories or records";
const IN_CHAT = "in the conversation";
const STANDING: ReadonlySet<string> = new Set([IN_SOURCE, IN_FILE, IN_SOURCE_BEFORE, IN_FILE_BEFORE, IN_LOOKUP, IN_RECORDS, IN_CHAT]);

/** Whether a quote's check found its words where the finding takes them from. Any other check says what
 *  is not right. Either way it is about the words: not about what they mean, nor whether what they say
 *  still holds. */
export function quoteStands(check: string | undefined): boolean {
  return check !== undefined && STANDING.has(check);
}

/** What earlier steps' checks found of these words in the same source. Words that only stood in the
 *  conversation are no source's. */
function checksBefore(parts: readonly string[], ref: ResourceRef | undefined, earlier: Record<string, DependencyResult>): Set<string> {
  return new Set(Object.values(earlier)
    .flatMap((step) => (Array.isArray(step.output?.findings) ? (step.output.findings as Finding[]) : []))
    .filter((finding) => ref === undefined || finding.ref === ref || (finding.ref !== undefined && sameSource(finding.ref, ref)))
    .filter((finding) => standsIn(parts, quotedText(finding.quote)))
    .flatMap(({ quote_check: check }) => (check !== undefined && check !== IN_CHAT && quoteStands(check) ? [check] : [])));
}

/** A date further ahead than this is a wrong clock on the sender's side, not a newer email. */
const DAY_MS = 86_400_000;

function counted(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function day(iso: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" }).format(new Date(iso));
}

function identities(refs: Iterable<ResourceRef>): Set<string> {
  return new Set([...refs].flatMap((ref) => identityOf(ref) ?? []));
}

function sameSearch(a: Pick<Traversal, "query" | "mailbox">, b: Pick<Traversal, "query" | "mailbox">): boolean {
  return a.query === b.query && a.mailbox === b.mailbox;
}

/** Whether a later run of the same search holds all an earlier one returned, so it alone is told. */
function supersedes(later: Traversal, earlier: Traversal): boolean {
  return sameSearch(later, earlier) && (later.fromPage === undefined || earlier.fromPage !== undefined) &&
    [...earlier.ids].every((id) => later.ids.has(id));
}

/** The log as it is kept with a task that pauses for his answer. */
export interface SavedResearch {
  searches: Array<Omit<Traversal, "ids" | "markers"> & { ids: string[]; markers: string[] }>;
  opened: ResourceRef[];
  threads: ResourceRef[];
  seen: ResourceRef[];
  newest?: Array<[string, string]>;
  attachments?: Array<[string, string[]]>;
  attachmentsRead?: Array<[string, string[]]>;
  lookups?: Array<[string, number]>;
}

export class ResearchLog {
  /** In the order they started. */
  private readonly searches: Traversal[];
  private readonly opened: Set<ResourceRef>;
  private readonly threads: Set<ResourceRef>;
  private readonly seen: Set<ResourceRef>;
  /** The date of the newest email listed, by mailbox. */
  private readonly newest: Map<string, string>;
  /** By email: the attachments named on it when it was opened, and those that were read. */
  private readonly attachments: Map<string, Set<string>>;
  private readonly attachmentsRead: Map<string, Set<string>>;
  /** Calls of the other tools that only read. */
  private readonly lookups: Map<string, number>;
  /** What was read and given, for this run only: it is never saved, logged or reported. */
  private readonly held: Held[] = [];
  /** Opened before the task paused for his answer, so its text isn't held any more. */
  private readonly openedBefore: ReadonlySet<string>;

  constructor(saved?: SavedResearch) {
    this.searches = (saved?.searches ?? []).map((search) => ({ ...search, ids: new Set(search.ids), markers: new Set(search.markers) }));
    this.opened = new Set(saved?.opened);
    this.threads = new Set(saved?.threads);
    this.seen = new Set(saved?.seen);
    this.newest = new Map(saved?.newest);
    this.attachments = new Map((saved?.attachments ?? []).map(([email, names]) => [email, new Set(names)]));
    this.attachmentsRead = new Map((saved?.attachmentsRead ?? []).map(([email, names]) => [email, new Set(names)]));
    this.lookups = new Map(saved?.lookups);
    this.openedBefore = identities([...this.opened, ...this.threads]);
  }

  save(): SavedResearch {
    return {
      searches: this.searches.map((search) => ({ ...search, ids: [...search.ids], markers: [...search.markers] })),
      opened: [...this.opened],
      threads: [...this.threads],
      seen: [...this.seen],
      newest: [...this.newest],
      attachments: [...this.attachments].map(([email, names]) => [email, [...names]]),
      attachmentsRead: [...this.attachmentsRead].map(([email, names]) => [email, [...names]]),
      lookups: [...this.lookups],
    };
  }

  private hold(kind: Held["kind"], from: string, content: string, ref?: ResourceRef, thread?: ResourceRef): void {
    this.held.push({ kind, from, content, source: ref && identityOf(ref), thread: thread && identityOf(thread) });
  }

  /** What the goal has without a lookup: the conversation, or his saved memories and current records.
   *  What earlier steps reported isn't told here, since a quote of theirs is checked as theirs. */
  given(kind: "chat" | "record", content: string | undefined): void {
    if (content?.trim()) this.hold(kind, kind === "chat" ? "the conversation" : "his saved memories or records", content);
  }

  /** One call that finished, as its tool answered it. */
  note(tool: string, input: unknown, content: string): void {
    for (const ref of extractRefs(content)) {
      // These name their emails with the mailbox (below); an id in an email's text has none.
      if (!EMAIL_TOOLS.has(tool) || parseRef(ref)?.kind !== "email") this.seen.add(ref);
    }
    if (tool === "search_emails") {
      const value = json(content);
      for (const email of emailRecords(value)) {
        const { id, account, date, snippet } = email;
        if (typeof id !== "string" || typeof account !== "string") continue;
        const ref = makeRef("email", id, { account });
        this.seen.add(ref);
        this.hold("preview", ref, recordText(email, snippet), ref);
        const at = Date.parse(text(date) ?? "");
        if (at > Date.parse(this.newest.get(account) ?? "1970-01-01") && at < Date.now() + DAY_MS) this.newest.set(account, new Date(at).toISOString());
      }
      this.noteSearch(value, text((input as { next_page?: unknown } | null)?.next_page));
    } else if (tool === "read_email") {
      const value = json(content);
      const [header = ""] = content.split("\nFrom: ", 1);
      const whole = content.slice(header.length);
      const records: EmailRecord[] = value ? emailRecords(value) : [{
        ...json(READ_RECORD.exec(header)?.[1] ?? ""), thread_id: READ_THREAD.exec(header)?.[1]?.trim(), body: whole,
        attachments_not_read: UNREAD_ATTACHMENTS.exec(whole.split("\n\n", 1)[0] ?? "")?.[1]?.split("; "),
      }];
      for (const email of records) {
        const { id, account, thread_id: thread, body, attachments_not_read: files } = email;
        if (typeof id !== "string" || typeof account !== "string") continue;
        const ref = makeRef("email", id, { account });
        const threadRef = typeof thread === "string" && thread ? makeRef("email", thread, { account }) : undefined;
        this.opened.add(ref);
        if (threadRef) this.threads.add(threadRef);
        // One opened alone has its headers in its text already.
        this.hold("opened", ref, value ? recordText(email, body) : whole, ref, threadRef);
        if (Array.isArray(files) && files.length > 0) this.attachments.set(identityOf(ref)!, new Set(files.map(String)));
      }
    } else if (tool === "read_document") {
      const id = (input as { id?: unknown } | null)?.id;
      if (id === undefined) return;
      const ref = makeRef("document", String(id));
      this.opened.add(ref);
      this.hold("opened", ref, plainText(content), ref);
    } else if (tool === "read_attachment") {
      const { email_id: id, attachment } = (input ?? {}) as { email_id?: unknown; attachment?: unknown };
      const file = json(content);
      // The mailbox the tool found the email in. A call may leave it open, and it is never guessed here.
      const account = text(file?.account);
      if (!account) {
        this.hold("answer", tool, plainText(content));
        return;
      }
      const ref = makeRef("email", String(id), { account });
      this.hold("attachment", ref, plainText(content), ref);
      // By its file name, so one opened by its id and again by its name counts once.
      const read = this.attachmentsRead.get(identityOf(ref)!) ?? new Set();
      this.attachmentsRead.set(identityOf(ref)!, read.add(text(file?.file_name) ?? String(attachment)));
    } else {
      this.hold("answer", tool, plainText(content));
      if (onlyReads(tool) && !isCoreTool(tool)) this.lookups.set(tool, (this.lookups.get(tool) ?? 0) + 1);
    }
  }

  /** One page of a search. `from` is the next_page the call went on from, if it did. */
  private noteSearch(value: Record<string, unknown> | undefined, from: string | undefined): void {
    const scope = value?.search as SearchedScope | undefined;
    if (!scope || typeof scope.gmail_query !== "string" || !Array.isArray(scope.mailboxes)) return;
    const more = Array.isArray(scope.more_matching) ? scope.more_matching : [];
    const next = text(scope.next_page);
    for (const mailbox of scope.mailboxes.map(String)) {
      const hasMore = more.includes(mailbox);
      const marker = hasMore ? next : undefined;
      // A first page with a next_page already known is that same page again, from the cache.
      const known = from ?? marker;
      let search = known === undefined ? undefined
        : this.searches.find((item) => item.mailbox === mailbox && item.markers.has(known));
      const started = search === undefined;
      if (!search) {
        search = {
          query: scope.gmail_query, mailbox, ids: new Set(), complete: false, markers: new Set(from ? [from] : []),
          // Going on from a page this log never saw: an earlier step read the ones before it.
          ...(from ? { fromPage: typeof scope.page === "number" ? scope.page : 2 } : {}),
        };
        this.searches.push(search);
      }
      const before = search.ids.size;
      for (const { id, account } of emailRecords(value)) {
        if (account === mailbox && typeof id === "string") search.ids.add(id);
      }
      const oldest = scope.oldest_returned?.[mailbox];
      if (oldest && (!search.oldest || oldest < search.oldest)) search.oldest = oldest;
      if (marker) search.markers.add(marker);
      // The furthest page decides how far this run got. Reading an earlier page of it again,
      // which adds nothing, takes nothing back.
      const furthest = started || search.ids.size > before || (from !== undefined && from === search.nextPage);
      if (!hasMore) {
        search.complete = true;
        search.nextPage = undefined;
      } else if (furthest) {
        search.complete = false;
        search.nextPage = marker;
      }
    }
  }

  /** The searches worth telling: a run that a later one of the same search takes in is left out. */
  private told(): Traversal[] {
    return this.searches.filter((search, index) => !this.searches.slice(index + 1).some((later) => supersedes(later, search)));
  }

  /** What was looked at, in a line written from this record. */
  private line(): string {
    const told = this.told();
    const emails = [...this.opened].map(parseRef).filter((ref) => ref?.kind === "email");
    const documents = [...this.opened].filter((ref) => parseRef(ref)?.kind === "document").length;
    const mailboxes = [...new Set([...told.map(({ mailbox }) => mailbox), ...emails.map((ref) => ref!.account ?? "work")])];
    const mail = mailboxes.map((mailbox) => {
      const runs = told.filter((search) => search.mailbox === mailbox);
      const listed = new Set(runs.flatMap(({ ids }) => [...ids])).size;
      const oldest = runs.flatMap((search) => search.oldest ?? []).sort()[0];
      const newest = this.newest.get(mailbox);
      const from = oldest ? day(oldest) : undefined;
      const to = newest ? day(newest) : undefined;
      const dates = from && to && from !== to ? `, dated ${from} to ${to}` : from ?? to ? `, dated ${from ?? to}` : "";
      const unfinished = runs.filter(({ complete }) => !complete).length;
      const opened = emails.filter((ref) => (ref!.account ?? "work") === mailbox).length;
      return [
        `${mailbox} mail: ${runs.length === 0 ? "no search of its own" : `${counted(runs.length, "search", "searches")} listed ${counted(listed, "email")}${listed > 0 ? dates : ""}`}`,
        `${opened === 0 ? "none" : counted(opened, "email")} opened`,
        ...(unfinished > 0 ? [`${unfinished === runs.length && runs.length === 1 ? "more emails match that search" : `more emails match ${unfinished} of these searches`} and were not listed`] : []),
      ].join(", ");
    });
    const unread = [...this.attachments].reduce((sum, [email, names]) => sum + Math.max(0, names.size - (this.attachmentsRead.get(email)?.size ?? 0)), 0);
    return [
      ...mail,
      ...(unread > 0 ? [`${counted(unread, "attachment")} on the opened emails not read`] : []),
      ...(documents > 0 ? [`${counted(documents, "document")} opened`] : []),
      ...(this.lookups.size > 0 ? [`other lookups: ${[...this.lookups].map(([tool, count]) => (count > 1 ? `${tool} ${count} times` : tool)).join(", ")}`] : []),
    ].join("; ");
  }

  coverage(): Coverage | undefined {
    const line = this.line();
    if (!line) return undefined;
    const opened = identities(this.opened);
    const told = this.told();
    return {
      line,
      searches: told.map((search) => {
        const { query, mailbox, fromPage, ids, oldest, complete, nextPage } = search;
        const runs = told.filter((other) => sameSearch(other, search));
        return {
          query,
          mailbox,
          ...(runs.length > 1 ? { run: runs.indexOf(search) + 1 } : {}),
          ...(fromPage !== undefined ? { from_page: fromPage } : {}),
          returned: ids.size,
          opened: [...ids].filter((id) => opened.has(identityOf(makeRef("email", id, { account: mailbox }))!)).length,
          ...(oldest ? { oldest } : {}),
          ...(complete ? {} : { more_not_seen: true as const, ...(nextPage ? { next_page: nextPage } : {}) }),
        };
      }),
    };
  }

  lookedAt(): LookedAt {
    return {
      opened: [...this.opened],
      threads: [...this.threads],
      seen: [...this.seen].filter((ref) => !this.opened.has(ref)),
    };
  }

  /** How a source a finding names was looked at, or undefined for a kind code can't tell. The
   *  same id in another mailbox is another email, and says nothing about this one. */
  standing(ref: ResourceRef, earlier: Record<string, DependencyResult>): string | undefined {
    const parsed = parseRef(ref);
    if (!parsed || !CHECKED_KINDS.has(parsed.kind)) return undefined;
    const source = identityOf(ref)!;
    if (identities(this.opened).has(source)) return SOURCE_OPENED;
    if (identities(this.threads).has(source)) return "an email of this thread was opened";
    const steps = Object.values(earlier).map((step) => ({ step: step.key, looked: step.output?.sources as Partial<LookedAt> | undefined }));
    const by = (kind: keyof LookedAt) => steps.find(({ looked }) => identities(looked?.[kind] ?? []).has(source))?.step;
    const openedBy = by("opened");
    if (openedBy) return `opened by the earlier step "${openedBy}", not by this one`;
    const threadBy = by("threads");
    if (threadBy) return `an email of this thread was opened by the earlier step "${threadBy}", not by this one`;
    if (identities(this.seen).has(source)) return "only seen in a list or mentioned, not opened";
    const seenBy = by("seen");
    return seenBy ? `only seen by the earlier step "${seenBy}", not opened` : "not looked at in this job";
  }

  /** Whether this run holds what the source itself says. */
  reads(ref: ResourceRef | undefined): boolean {
    const source = ref && identityOf(ref);
    return source !== undefined && this.held.some((item) => item.kind === "opened" && item.source === source);
  }

  /** Where the words stand when that isn't where the finding says: an email of the same thread first. */
  private place(found: readonly Held[], source: string | undefined): string | undefined {
    // A finding may name the thread itself, whose id is no email that was opened.
    const thread = this.held.find((item) => item.thread !== undefined && item.source === source)?.thread ?? source;
    const near = (item: Held): boolean => item.thread !== undefined && item.thread === thread;
    const [item] = [...found].sort((a, b) => Number(near(b)) - Number(near(a)) || PLACES.indexOf(a.kind) - PLACES.indexOf(b.kind));
    if (!item) return undefined;
    return {
      opened: near(item) ? `another email of its thread, ${item.from}` : item.from,
      attachment: `a file attached to ${item.from}`,
      answer: `what ${item.from} returned`,
      record: item.from,
      preview: `the search preview of ${item.from}`,
      chat: item.from,
    }[item.kind];
  }

  /**
   * Where the words a finding quotes stand (quotes.ts), of an email or a document in the one it names
   * and in no other: another email of its thread is another source. What this run read there itself
   * decides, whatever was found before. What an earlier step found there counts when this one didn't
   * open it. Which call read any other kind of source code can't tell, so what any lookup returned
   * will do for that. Undefined without a quote.
   */
  quoteCheck({ quote, ref, basis }: Pick<Finding, "quote" | "ref" | "basis">, earlier: Record<string, DependencyResult>): string | undefined {
    const parts = quoteParts(quote);
    if (parts.length === 0) return undefined;
    const found = this.held.filter((item) => {
      item.words ??= quotable(item.content);
      return standsIn(parts, item.words);
    });
    const before = checksBefore(parts, ref, earlier);
    const kind = ref ? parseRef(ref)?.kind : undefined;
    if (!ref || !kind || !CHECKED_KINDS.has(kind)) {
      const kinds = new Set(found.map((item) => item.kind));
      if (kinds.has("answer")) return IN_LOOKUP;
      if (before.size > 0) return IN_SOURCE_BEFORE;
      if (kinds.has("record")) return IN_RECORDS;
      if (kinds.has("chat") && basis === "earlier_chat") return IN_CHAT;
      const where = this.place(found, undefined);
      if (!where) return "not found in what this task read";
      return ref ? `not in what was looked up for it, but in ${where}` : `it names no source; the words are in ${where}`;
    }
    const source = identityOf(ref)!;
    const inIt = new Set(found.filter((item) => item.source === source).map((item) => item.kind));
    if (inIt.has("opened")) return IN_SOURCE;
    if (inIt.has("attachment")) return IN_FILE;
    // A file's text isn't read with the email it is attached to.
    if (before.has(IN_FILE) || before.has(IN_FILE_BEFORE)) return IN_FILE_BEFORE;
    const read = this.reads(ref);
    if (!read && before.size > 0) return IN_SOURCE_BEFORE;
    if (inIt.has("preview")) return "only in the search preview of the source";
    const where = this.place(found, source);
    if (read) return where ? `not in the source it names, but in ${where}` : "not in the source it names";
    // What was opened before the task paused for his answer isn't held any more.
    const unread = this.openedBefore.has(source) ? "not checked again after the task paused" : "not checked: this task did not open the source it names";
    return where ? `${unread}; the words are in ${where}` : unread;
  }
}

/** Findings with what code adds to each: how its source was looked at, and where its quote stands. */
export function checkFindings(findings: readonly Finding[], log: ResearchLog, earlier: Record<string, DependencyResult>): Finding[] {
  return findings.map((finding) => {
    const source = finding.ref ? log.standing(finding.ref, earlier) : undefined;
    const now = log.quoteCheck(finding, earlier);
    // One made before the task paused stands for what wasn't read again since.
    const before = finding.quote_check;
    const keeps = before !== undefined && !quoteStands(now) && (before === IN_FILE || !log.reads(finding.ref));
    const quote = keeps ? before : now;
    return { ...finding, ...(source ? { source_check: source } : {}), ...(quote ? { quote_check: quote } : {}) };
  });
}
