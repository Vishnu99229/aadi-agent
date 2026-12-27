import type { DependencyResult } from "./handle.js";
import { words } from "./owner_request.js";
import type { Finding } from "./protocol.js";
import { extractRefs, identityOf, makeRef, parseRef, type ResourceRef } from "./refs.js";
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

/** Text a tool returned, as words, to look a quote up in. */
interface Held {
  /** What was opened itself, a search's preview of an email, a file attached to it, or another tool's answer. */
  kind: "opened" | "preview" | "attachment" | "answer";
  /** The sources it belongs to: an email under its own id and its thread's. */
  sources: string[];
  /** The source or the tool, to say where a quote was found instead. */
  from: string;
  text: string;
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

/** What a quote's check says when its words are in the source the finding names. */
export const QUOTE_FOUND = "in the source";
/** What a source's check says when this task opened it. */
export const SOURCE_OPENED = "opened";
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
  /** What the tools returned, for this run only: it is never saved, logged or reported. */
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

  private hold(kind: Held["kind"], from: string, sources: ReadonlyArray<ResourceRef | undefined>, content: string): void {
    this.held.push({ kind, from, sources: [...identities(sources.filter((ref) => ref !== undefined))], text: ` ${words(content).join(" ")} ` });
  }

  /** One call that finished, as its tool answered it. */
  note(tool: string, input: unknown, content: string): void {
    for (const ref of extractRefs(content)) {
      // These name their emails with the mailbox (below); an id in an email's text has none.
      if (!EMAIL_TOOLS.has(tool) || parseRef(ref)?.kind !== "email") this.seen.add(ref);
    }
    if (tool === "search_emails") {
      const value = json(content);
      for (const { id, account, date, subject, snippet } of emailRecords(value)) {
        if (typeof id !== "string" || typeof account !== "string") continue;
        const ref = makeRef("email", id, { account });
        this.seen.add(ref);
        this.hold("preview", ref, [ref], [text(subject), text(snippet)].filter(Boolean).join("\n"));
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
      for (const { id, account, thread_id: thread, subject, body, attachments_not_read: files } of records) {
        if (typeof id !== "string" || typeof account !== "string") continue;
        const ref = makeRef("email", id, { account });
        const threadRef = typeof thread === "string" && thread ? makeRef("email", thread, { account }) : undefined;
        this.opened.add(ref);
        if (threadRef) this.threads.add(threadRef);
        this.hold("opened", ref, [ref, threadRef], [text(subject), text(body)].filter(Boolean).join("\n"));
        if (Array.isArray(files) && files.length > 0) this.attachments.set(identityOf(ref)!, new Set(files.map(String)));
      }
    } else if (tool === "read_document") {
      const id = (input as { id?: unknown } | null)?.id;
      if (id === undefined) return;
      const ref = makeRef("document", String(id));
      this.opened.add(ref);
      this.hold("opened", ref, [ref], plainText(content));
    } else if (tool === "read_attachment") {
      const { email_id: id, account, attachment } = (input ?? {}) as { email_id?: unknown; account?: unknown; attachment?: unknown };
      const mailbox = text(account) ?? [...this.opened].map(parseRef).find((ref) => ref?.kind === "email" && ref.id === String(id))?.account ?? "work";
      const ref = makeRef("email", String(id), { account: mailbox });
      this.hold("attachment", ref, [ref], plainText(content));
      // By its file name, so one opened by its id and again by its name counts once.
      const read = this.attachmentsRead.get(identityOf(ref)!) ?? new Set();
      this.attachmentsRead.set(identityOf(ref)!, read.add(text(json(content)?.file_name) ?? String(attachment)));
    } else {
      this.hold("answer", tool, [], plainText(content));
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

  /**
   * Where the words a finding quotes stand in what this goal's tools returned: in the source it
   * names, or else where they were found instead. Case, spacing and punctuation don't count, and
   * "…" stands for words left out. It shows that the words are there, not that the finding reads
   * them right. Undefined without a quote.
   */
  quoteCheck({ quote, ref }: Pick<Finding, "quote" | "ref">, earlier: Record<string, DependencyResult>): string | undefined {
    const parts = (quote ?? "").split(/\[?(?:\.{3,}|…)\]?/).map((part) => words(part).join(" ")).filter(Boolean);
    if (parts.length === 0) return undefined;
    const has = (content: string): boolean => parts.every((part) => content.includes(` ${part} `));
    const found = this.held.filter((item) => has(item.text));
    const kind = ref ? parseRef(ref)?.kind : undefined;
    // Of another kind of source code can't tell which call read it, so where the words are is all it says.
    const source = kind && CHECKED_KINDS.has(kind) ? identityOf(ref!) : undefined;
    if (source !== undefined) {
      const inIt = new Set(found.filter(({ sources }) => sources.includes(source)).map((item) => item.kind));
      if (inIt.has("opened")) return QUOTE_FOUND;
      if (inIt.has("attachment")) return "in a file attached to the source";
      if (inIt.has("preview")) return "only in the search preview of the source";
      const before = Object.values(earlier)
        .flatMap((step) => (Array.isArray(step.output?.findings) ? (step.output.findings as Finding[]) : []))
        .find((finding) => finding.quote_check === QUOTE_FOUND && finding.ref !== undefined && identityOf(finding.ref) === source && has(` ${words(finding.quote ?? "").join(" ")} `));
      if (before) return `in the source, as ${before.id ?? "an earlier step"} quotes it`;
    }
    const other = found.find((item) => item.kind !== "preview") ?? found[0];
    if (other) {
      const where = { opened: other.from, preview: `the search preview of ${other.from}`, attachment: `a file attached to ${other.from}`, answer: `what ${other.from} returned` }[other.kind];
      return source === undefined ? `in ${where}` : `not in the source it names, but in ${where}`;
    }
    if (source === undefined) return "not found in what this task read";
    if (this.held.some((item) => item.kind === "opened" && item.sources.includes(source))) return "not found in the source";
    // What was opened before the task paused for his answer isn't held any more.
    return this.openedBefore.has(source) ? "not checked again after the task paused" : "not found: this task did not open the source it names";
  }
}

/** Findings with what code adds to each: how its source was looked at, and where its quote stands. */
export function checkFindings(findings: readonly Finding[], log: ResearchLog, earlier: Record<string, DependencyResult>): Finding[] {
  return findings.map((finding) => {
    const source = finding.ref ? log.standing(finding.ref, earlier) : undefined;
    // One checked before the task paused keeps that, unless the words are found in the source now.
    const quote = log.quoteCheck(finding, earlier);
    const quoteCheck = quote === QUOTE_FOUND ? quote : finding.quote_check ?? quote;
    return { ...finding, ...(source ? { source_check: source } : {}), ...(quoteCheck ? { quote_check: quoteCheck } : {}) };
  });
}
