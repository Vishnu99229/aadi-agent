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
  /** Different emails returned, over all the pages read. */
  returned: number;
  /** How many of those were opened. */
  opened: number;
  /** When the oldest of them arrived. */
  oldest?: string;
  /** More emails match that were never listed. next_page goes on from there. */
  more_not_seen?: true;
  next_page?: string;
}

export interface Coverage {
  searches: SearchCoverage[];
}

/** The references a goal opened or only saw, for the steps after it. Never shown to a model. */
export interface LookedAt {
  opened: ResourceRef[];
  seen: ResourceRef[];
}

interface Search {
  query: string;
  mailbox: string;
  ids: Set<string>;
  oldest?: string;
  complete: boolean;
  nextPage?: string;
}

function searchKey(search: Pick<Search, "query" | "mailbox">): string {
  return `${search.mailbox} ${search.query}`;
}

interface EmailRecord {
  id?: unknown;
  account?: unknown;
  thread_id?: unknown;
}

const READ_RECORD = /^Message record: (\{[^\n]*\})$/m;
const READ_THREAD = /^Thread ID: ([^\n]+)$/m;

/** The kinds of reference whose reading code can tell from the tools' results. */
const CHECKED_KINDS: ReadonlySet<string> = new Set(["email", "document"]);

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

/** A reference by what it names, so a slip in its mailbox doesn't make it another email. */
function nameOf(ref: ResourceRef): string | undefined {
  const parsed = parseRef(ref);
  return parsed ? `${parsed.kind}:${parsed.id}` : undefined;
}

function names(refs: Iterable<ResourceRef>): Set<string> {
  return new Set([...refs].flatMap((ref) => nameOf(ref) ?? []));
}

/** The log as it is kept with a task that pauses for his answer. */
export interface SavedResearch {
  searches: Array<Omit<Search, "ids"> & { ids: string[] }>;
  opened: ResourceRef[];
  threads: ResourceRef[];
  seen: ResourceRef[];
}

export class ResearchLog {
  private readonly searches: Map<string, Search>;
  private readonly opened: Set<ResourceRef>;
  private readonly threads: Set<ResourceRef>;
  private readonly seen: Set<ResourceRef>;

  constructor(saved?: SavedResearch) {
    this.searches = new Map((saved?.searches ?? []).map((search) => [searchKey(search), { ...search, ids: new Set(search.ids) }]));
    this.opened = new Set(saved?.opened);
    this.threads = new Set(saved?.threads);
    this.seen = new Set(saved?.seen);
  }

  save(): SavedResearch {
    return {
      searches: [...this.searches.values()].map((search) => ({ ...search, ids: [...search.ids] })),
      opened: [...this.opened],
      threads: [...this.threads],
      seen: [...this.seen],
    };
  }

  /** One call that finished, as its tool answered it. */
  note(tool: string, input: unknown, content: string): void {
    for (const ref of extractRefs(content)) this.seen.add(ref);
    if (tool === "search_emails") {
      this.noteSearch(json(content));
    } else if (tool === "read_email") {
      const value = json(content);
      const records = value ? emailRecords(value) : [
        { ...json(READ_RECORD.exec(content)?.[1] ?? ""), thread_id: READ_THREAD.exec(content)?.[1]?.trim() },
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

  private noteSearch(value: Record<string, unknown> | undefined): void {
    const scope = value?.search as {
      gmail_query?: unknown; mailboxes?: unknown; oldest_returned?: Record<string, string>; more_matching?: unknown; next_page?: unknown;
    } | undefined;
    if (!scope || typeof scope.gmail_query !== "string" || !Array.isArray(scope.mailboxes)) return;
    const more = Array.isArray(scope.more_matching) ? scope.more_matching : [];
    for (const mailbox of scope.mailboxes.map(String)) {
      const key = searchKey({ query: scope.gmail_query, mailbox });
      const search: Search = this.searches.get(key) ?? { query: scope.gmail_query, mailbox, ids: new Set<string>(), complete: false };
      const before = search.ids.size;
      for (const { id, account } of emailRecords(value)) {
        if (account === mailbox && typeof id === "string") search.ids.add(id);
      }
      const oldest = scope.oldest_returned?.[mailbox];
      if (oldest && (!search.oldest || oldest < search.oldest)) search.oldest = oldest;
      // Read to its end once is read to its end, whatever a shorter repeat of it returns.
      if (!more.includes(mailbox)) search.complete = true;
      else if (typeof scope.next_page === "string" && (search.ids.size > before || !search.nextPage)) search.nextPage = scope.next_page;
      this.searches.set(key, search);
    }
  }

  coverage(): Coverage | undefined {
    if (this.searches.size === 0) return undefined;
    const opened = names(this.opened);
    return {
      searches: [...this.searches.values()].map(({ query, mailbox, ids, oldest, complete, nextPage }) => ({
        query,
        mailbox,
        returned: ids.size,
        opened: [...ids].filter((id) => opened.has(`email:${id}`)).length,
        ...(oldest ? { oldest } : {}),
        ...(complete ? {} : { more_not_seen: true as const, ...(nextPage ? { next_page: nextPage } : {}) }),
      })),
    };
  }

  lookedAt(): LookedAt {
    return { opened: [...this.opened], seen: [...this.seen].filter((ref) => !this.opened.has(ref)) };
  }

  /** How a source a finding names was looked at, or undefined for a kind code can't tell. */
  standing(ref: ResourceRef, earlier: Record<string, DependencyResult>): string | undefined {
    const parsed = parseRef(ref);
    if (!parsed || !CHECKED_KINDS.has(parsed.kind)) return undefined;
    const name = nameOf(ref)!;
    if (names(this.opened).has(name)) return "opened";
    if (names(this.threads).has(name)) return "an email of this thread was opened";
    const steps = Object.values(earlier).map((step) => ({ step: step.key, looked: step.output?.sources as LookedAt | undefined }));
    const by = (kind: keyof LookedAt) => steps.find(({ looked }) => names(looked?.[kind] ?? []).has(name))?.step;
    const openedBy = by("opened");
    if (openedBy) return `opened by the earlier step "${openedBy}", not by this one`;
    if (names(this.seen).has(name)) return "only seen in a list or mentioned, not opened";
    const seenBy = by("seen");
    return seenBy ? `only seen by the earlier step "${seenBy}", not opened` : "not looked at in this job";
  }
}
