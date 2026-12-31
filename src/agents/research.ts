import { normalizeArgs } from "./cache.js";
import type { DependencyResult } from "./handle.js";
import { extractRefs, identityOf, makeRef, parseRef, type ResourceRef } from "./refs.js";
import { isCoreTool, onlyReads } from "./registry.js";

/**
 * What one goal looked at, kept by code from its tools' own results as it works: which searches
 * ran and how far each got, and which emails and documents it opened or only saw listed. It goes
 * with the agent's report, so whoever builds on it sees what the work rests on whatever the agent
 * wrote. It adds facts and judges nothing: what a source says and means is the models' to read.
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
  date?: unknown;
  gmail_received?: unknown;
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

/** The same search again has the same key, however its arguments are ordered or spaced. */
function searchKey(input: unknown): string {
  return JSON.stringify(normalizeArgs(input));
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
  notOpened?: string[];
  failedSearches?: string[];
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
  /** Ids of emails it tried to open and couldn't, and searches that failed, until a later try worked. */
  private readonly notOpened: Set<string>;
  private readonly failedSearches: Set<string>;

  constructor(saved?: SavedResearch) {
    this.searches = (saved?.searches ?? []).map((search) => ({ ...search, ids: new Set(search.ids), markers: new Set(search.markers) }));
    this.opened = new Set(saved?.opened);
    this.threads = new Set(saved?.threads);
    this.seen = new Set(saved?.seen);
    this.newest = new Map(saved?.newest);
    this.attachments = new Map((saved?.attachments ?? []).map(([email, names]) => [email, new Set(names)]));
    this.attachmentsRead = new Map((saved?.attachmentsRead ?? []).map(([email, names]) => [email, new Set(names)]));
    this.lookups = new Map(saved?.lookups);
    this.notOpened = new Set(saved?.notOpened);
    this.failedSearches = new Set(saved?.failedSearches);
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
      notOpened: [...this.notOpened],
      failedSearches: [...this.failedSearches],
    };
  }

  /** One call that failed: what it was to read stays unread unless a later call reads it. */
  noteFailure(tool: string, input: unknown): void {
    if (tool === "search_emails") this.failedSearches.add(searchKey(input));
    if (tool !== "read_email") return;
    const { id, ids } = (input ?? {}) as { id?: unknown; ids?: unknown };
    for (const one of [id, ...(Array.isArray(ids) ? ids : [])]) {
      if (typeof one === "string" && one.trim()) this.notOpened.add(one.trim());
    }
  }

  /** One call that finished, as its tool answered it. */
  note(tool: string, input: unknown, content: string): void {
    for (const ref of extractRefs(content)) {
      // These name their emails with the mailbox (below); an id in an email's text has none.
      if (!EMAIL_TOOLS.has(tool) || parseRef(ref)?.kind !== "email") this.seen.add(ref);
    }
    if (tool === "search_emails") {
      const value = json(content);
      for (const { id, account, date, gmail_received: received } of emailRecords(value)) {
        if (typeof id !== "string" || typeof account !== "string") continue;
        this.seen.add(makeRef("email", id, { account }));
        // By receipt, as the oldest one is and as Gmail searches.
        const at = Date.parse(text(received) ?? text(date) ?? "");
        if (at > Date.parse(this.newest.get(account) ?? "1970-01-01") && at < Date.now() + DAY_MS) this.newest.set(account, new Date(at).toISOString());
      }
      this.noteSearch(value, text((input as { next_page?: unknown } | null)?.next_page));
      this.failedSearches.delete(searchKey(input));
    } else if (tool === "read_email") {
      const value = json(content);
      const [header = ""] = content.split("\nFrom: ", 1);
      const [senderHeaders = ""] = content.slice(header.length).split("\n\n", 1);
      const records: EmailRecord[] = value ? emailRecords(value) : [{
        ...json(READ_RECORD.exec(header)?.[1] ?? ""), thread_id: READ_THREAD.exec(header)?.[1]?.trim(),
        attachments_not_read: UNREAD_ATTACHMENTS.exec(senderHeaders)?.[1]?.split("; "),
      }];
      for (const { id, account, thread_id: thread, attachments_not_read: files } of records) {
        if (typeof id !== "string" || typeof account !== "string") continue;
        const ref = makeRef("email", id, { account });
        this.opened.add(ref);
        this.notOpened.delete(id);
        if (typeof thread === "string" && thread) this.threads.add(makeRef("email", thread, { account }));
        if (Array.isArray(files) && files.length > 0) this.attachments.set(identityOf(ref)!, new Set(files.map(String)));
      }
      if (Array.isArray(value?.not_read)) this.noteFailure(tool, { ids: (value.not_read as EmailRecord[]).map(({ id }) => id) });
    } else if (tool === "read_document") {
      const id = (input as { id?: unknown } | null)?.id;
      if (id !== undefined) this.opened.add(makeRef("document", String(id)));
    } else if (tool === "read_attachment") {
      const { email_id: id, attachment } = (input ?? {}) as { email_id?: unknown; attachment?: unknown };
      const file = json(content);
      // The mailbox the tool found the email in. A call may leave it open, and it is never guessed here.
      const account = text(file?.account);
      if (!account) return;
      const email = identityOf(makeRef("email", String(id), { account }))!;
      // By its file name, so one opened by its id and again by its name counts once.
      const read = this.attachmentsRead.get(email) ?? new Set();
      this.attachmentsRead.set(email, read.add(text(file?.file_name) ?? String(attachment)));
    } else if (onlyReads(tool) && !isCoreTool(tool)) {
      this.lookups.set(tool, (this.lookups.get(tool) ?? 0) + 1);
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
      // Kept in one form, so two of them compare as text.
      const oldestAt = Date.parse(scope.oldest_returned?.[mailbox] ?? "");
      const oldest = Number.isFinite(oldestAt) ? new Date(oldestAt).toISOString() : undefined;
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
      ...(this.notOpened.size > 0 ? [`${counted(this.notOpened.size, "email")} it tried to open could not be opened`] : []),
      ...(this.failedSearches.size > 0 ? [`${counted(this.failedSearches.size, "mail search", "mail searches")} failed`] : []),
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

  /** How a source a finding names was looked at when this run didn't open it itself. Undefined when it
   *  did, or for a kind code can't tell. The same id in another mailbox is another email, and says
   *  nothing about this one. */
  standing(ref: ResourceRef, earlier: Record<string, DependencyResult>): string | undefined {
    const parsed = parseRef(ref);
    if (!parsed || !CHECKED_KINDS.has(parsed.kind)) return undefined;
    const source = identityOf(ref)!;
    if (identities(this.opened).has(source)) return undefined;
    if (this.attachmentsRead.has(source)) return "a file attached to it was read, not the email itself";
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
}
