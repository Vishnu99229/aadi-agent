import type { DependencyResult } from "./handle.js";
import { extractRefs, makeRef, parseRef, type ResourceRef } from "./refs.js";

/**
 * What one goal looked at, kept by code from its tools' own results as it works: which searches
 * ran and how far each got, and which emails and documents it opened or only saw listed. It goes
 * with the agent's report, so whoever builds on it sees what the work rests on whatever the agent
 * wrote. It adds facts and judges nothing: no finding is rejected or changed for it.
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

/** What a reference points to: for an email its mailbox and its id, since an id says nothing
 *  outside its own mailbox. */
function identityOf(ref: ResourceRef): string | undefined {
  const parsed = parseRef(ref);
  return parsed ? `${parsed.kind}:${parsed.account ?? ""}:${parsed.id}` : undefined;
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
}

export class ResearchLog {
  /** In the order they started. */
  private readonly searches: Traversal[];
  private readonly opened: Set<ResourceRef>;
  private readonly threads: Set<ResourceRef>;
  private readonly seen: Set<ResourceRef>;

  constructor(saved?: SavedResearch) {
    this.searches = (saved?.searches ?? []).map((search) => ({ ...search, ids: new Set(search.ids), markers: new Set(search.markers) }));
    this.opened = new Set(saved?.opened);
    this.threads = new Set(saved?.threads);
    this.seen = new Set(saved?.seen);
  }

  save(): SavedResearch {
    return {
      searches: this.searches.map((search) => ({ ...search, ids: [...search.ids], markers: [...search.markers] })),
      opened: [...this.opened],
      threads: [...this.threads],
      seen: [...this.seen],
    };
  }

  /** One call that finished, as its tool answered it. */
  note(tool: string, input: unknown, content: string): void {
    for (const ref of extractRefs(content)) {
      // These name their emails with the mailbox (below); an id in an email's text has none.
      if (!EMAIL_TOOLS.has(tool) || parseRef(ref)?.kind !== "email") this.seen.add(ref);
    }
    if (tool === "search_emails") {
      const value = json(content);
      for (const { id, account } of emailRecords(value)) {
        if (typeof id === "string" && typeof account === "string") this.seen.add(makeRef("email", id, { account }));
      }
      this.noteSearch(value, text((input as { next_page?: unknown } | null)?.next_page));
    } else if (tool === "read_email") {
      const value = json(content);
      const [header = ""] = content.split("\nFrom: ", 1);
      const records = value ? emailRecords(value) : [
        { ...json(READ_RECORD.exec(header)?.[1] ?? ""), thread_id: READ_THREAD.exec(header)?.[1]?.trim() },
      ];
      for (const { id, account, thread_id: thread } of records) {
        if (typeof id !== "string" || typeof account !== "string") continue;
        this.opened.add(makeRef("email", id, { account }));
        if (typeof thread === "string" && thread) this.threads.add(makeRef("email", thread, { account }));
      }
    } else if (tool === "read_document") {
      const id = (input as { id?: unknown } | null)?.id;
      if (id !== undefined) this.opened.add(makeRef("document", String(id)));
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

  coverage(): Coverage | undefined {
    if (this.searches.length === 0) return undefined;
    const opened = identities(this.opened);
    const told = this.searches.filter((search, index) => !this.searches.slice(index + 1).some((later) => supersedes(later, search)));
    return {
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
    if (identities(this.opened).has(source)) return "opened";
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
