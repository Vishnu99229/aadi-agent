import { randomUUID } from "node:crypto";
import type { gmail_v1 } from "googleapis";
import type { LlmTool } from "../llm.js";
import {
  accountsForFilter,
  parseGoogleAccountFilter,
  type LoadedGoogleAccount,
} from "../google/auth.js";
import { gmailClient, gmailDraftIds } from "../google/mail.js";
import { gmailDraftApproval } from "../approval_state.js";
import { nameTokens } from "../command_logic.js";
import { describeContact, nameKey, peopleNamedInQuery, rewriteQuery, type Contact, type NamedInQuery } from "../contact_logic.js";
import { askWhichContact, type UnresolvedContact } from "../contact_questions.js";
import { resolveForSearch } from "../contacts.js";
import type { ToolTurn } from "./index.js";
import { headerPeople, noteShownPeople } from "../conversation_people.js";
import { fromClause, senderCheck, withoutPlainName, withSender, type SenderFilter } from "../gmail_query.js";
import { redactEmailCodes } from "../otp_redaction.js";
import { emailTime, indiaTime } from "../email_time.js";
import { checkStopped } from "../turn_stop.js";
import { OWNER_NAME } from "../profile.js";
import { byMailboxes } from "../customer_mode.js";

/** How many emails a search returns from each mailbox when the call doesn't say. An agent's task goes
 *  through more of his mail than a question in the chat, and each page costs it another step. */
const PAGE_IN_CHAT = 10;
const PAGE_IN_TASK = 50;

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "search_emails",
  description:
    `Search ${byMailboxes("personal and work", "his")} Gmail. Returns metadata and snippets, not full bodies. One-time and sign-in codes come back as [redacted]. Who an email is from goes in sender. What it says or is about, its dates, labels and recipients go in query, in Gmail query syntax, e.g. "is:unread newer_than:1d": a name there matches every email that mentions it, whoever sent it. A person in sender, or a name in from: or to: (to:rahul, to:"rahul sharma"), is resolved to that one person's address, and if several people share it ${OWNER_NAME} is asked which one. The result starts with what was really searched, and names any argument that had no effect. If a name was narrowed to a contact he did not mean, search again with it as an organization. When more emails match than were returned, more_matching names the mailboxes and next_page continues exactly this search from where it stopped. An empty result says only that nothing matched that search.`,
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description:
          "Everything but who it is from, in Gmail search operators: words in the email, subject:, dates, to:, labels. Leave it out when sender is enough. Use from: here only for several senders at once.",
      },
      sender: {
        type: "object",
        description:
          "Who the mail is from, whenever he asks for mail from someone. Not for mail that only mentions them. Don't repeat the name in query.",
        properties: {
          name: { type: "string", description: "The name as he said it, or an exact address or domain." },
          kind: {
            type: "string",
            enum: ["person", "organization"],
            description:
              "person: one human being, resolved to their own address. organization: a company, brand, service or team; mail from every sender with that name is searched.",
          },
        },
        required: ["name", "kind"],
      },
      max_results: {
        type: "number",
        description:
          `How many emails to return from each mailbox, the last received first. ${PAGE_IN_CHAT} when left out; ask for as many as the question needs.`,
      },
      next_page: {
        type: "string",
        description:
          `Go on with an earlier search: the next_page its result gave, copied exactly. It keeps that search's query, sender, names and number of emails, so leave those out.${byMailboxes(" account can limit it to one mailbox.", "")}`,
      },
      account: {
        type: "string",
        enum: ["personal", "work"],
        description:
          "Limit the search to one mailbox. Omit to search both.",
      },
      organizations: {
        type: "array",
        items: { type: "string" },
        description:
          "Only for names in query's own to:, cc: or from: that mean a company, brand or service rather than a person, spelled as there. They are searched as written. It filters nothing by itself. Never list a person here.",
      },
    },
  },
};

/** In a job's step: larger pages, because a task often goes through a whole period or client. */
export const taskDefinition: Extract<LlmTool, { type: "function" }> = {
  ...definition,
  inputSchema: {
    ...definition.inputSchema,
    properties: {
      ...definition.inputSchema.properties,
      max_results: {
        type: "number",
        description:
          `How many emails to return from each mailbox, the last received first. ${PAGE_IN_TASK} when left out. For a whole period or client ask for 100 or more at once: one large page is quicker than several small ones, and there is no limit.`,
      },
    },
  },
};

function header(
  headers: gmail_v1.Schema$MessagePartHeader[] | undefined,
  name: string,
): string {
  return (
    headers?.find((item) => item.name?.toLowerCase() === name.toLowerCase())
      ?.value ?? ""
  );
}

/** Emails opened at once in one mailbox. */
const OPENED_AT_ONCE = 20;
/** The most Gmail lists on one page. */
const GMAIL_PAGE = 500;

interface MailFound {
  account: LoadedGoogleAccount["id"];
  tag: LoadedGoogleAccount["tag"];
  id?: string | null;
  sent: boolean;
  draft: boolean;
  from: string;
  to: string;
  cc: string;
  subject: string;
  /** Sent, as the sender wrote it, and received: see emailTime. */
  date?: string;
  original_date?: string;
  gmail_received?: string;
  snippet: string;
  draft_id?: string;
  approval?: string;
}

/** The newest `maxResults` emails that match, and whether the mailbox holds more. */
async function searchAccount(
  account: LoadedGoogleAccount,
  query: string,
  maxResults: number,
  startAt?: string,
): Promise<{ emails: MailFound[]; next?: string; oldest?: string }> {
  const gmail = gmailClient(account);
  const messages: gmail_v1.Schema$Message[] = [];
  let pageToken = startAt;
  let oldestAt = Infinity;
  do {
    checkStopped();
    const listed = await gmail.users.messages.list({
      userId: "me",
      q: query,
      maxResults: Math.min(GMAIL_PAGE, maxResults - messages.length),
      ...(pageToken ? { pageToken } : {}),
    });
    messages.push(...(listed.data.messages ?? []));
    pageToken = listed.data.nextPageToken ?? undefined;
  } while (pageToken && messages.length < maxResults);

  const open = async (message: gmail_v1.Schema$Message): Promise<MailFound> => {
    const response = await gmail.users.messages.get({
      userId: "me",
      id: message.id!,
      format: "metadata",
      metadataHeaders: ["From", "To", "Cc", "Subject", "Date"],
    });
    const headers = response.data.payload?.headers;
    const subject = header(headers, "Subject");
    const at = Number(response.data.internalDate);
    if (at > 0) oldestAt = Math.min(oldestAt, at);

    return {
      account: account.id,
      tag: account.tag,
      id: response.data.id ?? message.id,
      sent: response.data.labelIds?.includes("SENT") === true,
      draft: response.data.labelIds?.includes("DRAFT") === true,
      from: header(headers, "From"),
      to: header(headers, "To"),
      cc: header(headers, "Cc"),
      // One-time codes never leave this tool: not to the model, the saved result or a log.
      subject: redactEmailCodes(subject),
      ...emailTime(header(headers, "Date"), response.data.internalDate),
      snippet: redactEmailCodes(response.data.snippet ?? "", subject),
    };
  };
  const found: MailFound[] = [];
  for (let from = 0; from < messages.length; from += OPENED_AT_ONCE) {
    checkStopped();
    found.push(...await Promise.all(messages.slice(from, from + OPENED_AT_ONCE).map(open)));
  }
  // A Gmail draft found here is not an approval card: each one carries its draft id and its
  // approval from Aadi's records, matched by that id in this mailbox (one draft-list call,
  // only when drafts were found).
  const draftMessages = found.flatMap((email) => (email.draft && email.id ? [email.id] : []));
  const rest = {
    ...(pageToken ? { next: pageToken } : {}),
    ...(Number.isFinite(oldestAt) ? { oldest: indiaTime(oldestAt) } : {}),
  };
  if (draftMessages.length === 0) return { emails: found, ...rest };
  const draftIds = await gmailDraftIds(gmail, draftMessages, query);
  const emails = found.map((email) => {
    if (!email.draft) return email;
    const draftId = email.id ? draftIds?.get(email.id) : undefined;
    return {
      ...email,
      ...(draftId ? { draft_id: draftId } : {}),
      approval: gmailDraftApproval(draftId, account.id),
    };
  });
  return { emails, ...rest };
}

/**
 * A search that found more than it returned, kept so it can go on exactly where it stopped:
 * the query Gmail ran, with its names already resolved, and Gmail's own place in each mailbox.
 * The model gets a short id for it, not Gmail's token. In memory: after a restart it searches again.
 */
interface SearchPlace {
  query: string;
  names: SearchedName[];
  page: number;
  /** Emails returned so far, over all its pages. */
  returned: number;
  /** How many it asked for from each mailbox, which its next page asks for too. */
  perPage: number;
  tokens: Partial<Record<LoadedGoogleAccount["id"], string>>;
}

const PLACES_KEPT = 500;
const places = new Map<string, SearchPlace>();

function keepPlace(place: SearchPlace): string {
  if (places.size >= PLACES_KEPT) places.delete(places.keys().next().value!);
  const id = `p${randomUUID().replace(/-/g, "").slice(0, 10)}`;
  places.set(id, place);
  return id;
}

/** True when any mail at all carries this name, whatever the rest of the query asked for. */
async function nameAppearsInMail(accounts: LoadedGoogleAccount[], name: string): Promise<boolean> {
  const found = await Promise.all(
    accounts.map(async (account) => {
      const result = await gmailClient(account).users.messages.list({
        userId: "me",
        q: `from:(${name}) OR to:(${name}) OR cc:(${name})`,
        maxResults: 1,
      });
      return (result.data.messages ?? []).length > 0;
    }),
  );
  return found.some(Boolean);
}

/** How one name in from:/to:/cc: was searched, so a narrowed search is never taken for a full one. */
export interface SearchedName {
  name: string;
  searched_as: "one_contact" | "as_written";
  contact?: string;
  addresses?: string[];
  reason?: string;
  /** A saved contact with a similar spelling. Their mail was not searched for. */
  closest_contact?: string;
}

/** An argument the search was given that changed nothing in it. */
export interface UnusedArgument {
  argument: string;
  value?: string;
  reason: string;
}

/** What was really searched: the query Gmail ran, where, whether it checked who sent the mail,
 *  what became of each name, and what it was given and did not use. */
export interface SearchScope {
  gmail_query: string;
  mailboxes: string[];
  max_per_mailbox: number;
  /** Which page of the search this is, from 2 on. */
  page?: number;
  /** Emails returned by this search so far, its earlier pages included. */
  returned?: number;
  /** When Gmail received the oldest email of this page, by mailbox. */
  oldest_returned?: Record<string, string>;
  /** Mailboxes that hold more matching emails than were returned. */
  more_matching?: string[];
  /** What to pass as next_page to go on from here. */
  next_page?: string;
  sender_filter: SenderFilter;
  matched_on: string;
  names?: SearchedName[];
  unused_arguments?: UnusedArgument[];
}

/** A sender who shares words of the organization's name. Never a match by itself. */
export interface CandidateSender {
  from: string;
  account: LoadedGoogleAccount["id"];
  /** The words of the name this sender carries. */
  matched_words: string[];
  emails_seen: number;
  /** When Gmail received the newest of them. */
  latest_received: string;
}

/** What a bounded look for candidate senders read. Always a sample: it can suggest who an
 *  organization writes as, and never shows that it sent nothing. */
export interface CandidateSenders {
  sample_only: true;
  note: string;
  searched?: string[];
  /** Searches that matched more emails than were read. */
  more_emails_not_read?: string[];
  words_not_tried?: string[];
  /** The name, when query repeated it as plain words: not a condition of these searches. */
  repeated_name_left_out?: string;
  senders?: CandidateSender[];
  senders_not_listed?: number;
}

/** The names the model marked as organizations, as keys that ignore order, case and spacing. */
function organizationKeys(value: unknown): Set<string> {
  return new Set(listedNames(value).map(nameKey).filter(Boolean));
}

function listedNames(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "") : [];
}

interface Sender {
  name: string;
  kind: "person" | "organization";
  /** The from: clause its name makes. */
  clause: string;
}

/** The sender argument, or undefined when none was given. One that can't be read is refused:
 *  searching without it would look like a search for that sender. */
function senderOf(value: unknown): Sender | undefined {
  if (value === undefined || value === null) return undefined;
  const { name, kind } = (typeof value === "object" ? value : {}) as { name?: unknown; kind?: unknown };
  const clause = typeof name === "string" ? fromClause(name) : "";
  if (!clause || (kind !== "person" && kind !== "organization")) {
    throw new Error('Nothing was searched: sender needs a name and a kind, "person" or "organization".');
  }
  return { name: (name as string).trim(), kind, clause };
}

/** The arguments this tool reads. fresh belongs to the dispatcher's cache. */
const KNOWN_ARGUMENTS: ReadonlySet<string> = new Set(["query", "sender", "organizations", "account", "max_results", "next_page", "fresh"]);
const MAX_UNUSED_LISTED = 8;

/** How far the search for candidate senders goes: a few words of the name, a few recent
 *  emails for each in each mailbox, read for their From and Date only. */
const CANDIDATE_WORDS = 3;
const CANDIDATE_EMAILS = 8;
const CANDIDATE_SENDERS = 10;

/**
 * When an organization's whole name finds nothing, who carries one word of it. `conditions` is
 * the rest of the search as Gmail ran it, with the people in it already resolved, and every
 * one of them still applies. A company can write under another name than the one he uses. Code can't
 * tell such a sender from a stranger who shares a word, so they are listed for the model to
 * judge, apart from the emails, and never counted as found. They are not recorded as people
 * shown in the chat either. Undefined when the name has no second word to try.
 */
async function candidateSenders(accounts: LoadedGoogleAccount[], name: string, conditions: string): Promise<CandidateSenders | undefined> {
  const rest = withoutPlainName(conditions, name);
  // An address or a domain is exact: its parts are not words of a name.
  const words = [...new Set(/\s/.test(name) && !name.includes("@") ? nameTokens(name) : [])];
  if (words.length < 2) return undefined;
  const searches = words.slice(0, CANDIDATE_WORDS).map((word) => ({ word, query: withSender(`from:${word}`, rest) }));
  const notRead = new Set<string>();
  const senders = new Map<string, CandidateSender & { ids: Set<string>; at: number }>();
  // Not "no such sender": the other conditions may be what ruled their mail out.
  const nothing = `No email from a sender with the whole name "${name}" met this search's conditions.`;
  try {
    // One word at a time, so the reads never go out as one large burst.
    for (const { word, query } of searches) {
      await Promise.all(accounts.map(async (account) => {
        const gmail = gmailClient(account);
        // One more than is read, to know whether there were more.
        const listed = (await gmail.users.messages.list({ userId: "me", q: query, maxResults: CANDIDATE_EMAILS + 1 })).data.messages ?? [];
        if (listed.length > CANDIDATE_EMAILS) notRead.add(`${query} (${account.id})`);
        await Promise.all(listed.slice(0, CANDIDATE_EMAILS).map(async (message) => {
          const { data } = await gmail.users.messages.get({
            userId: "me",
            id: message.id!,
            format: "metadata",
            metadataHeaders: ["From"],
          });
          const from = header(data.payload?.headers, "From");
          const at = Number(data.internalDate) || 0;
          const latest_received = at > 0 ? indiaTime(at) : "";
          const key = `${account.id} ${headerPeople(from)[0]?.email ?? from.toLowerCase()}`;
          const sender = senders.get(key) ?? { from, account: account.id, matched_words: [], emails_seen: 0, latest_received, ids: new Set<string>(), at };
          if (!sender.matched_words.includes(word)) sender.matched_words.push(word);
          sender.ids.add(String(message.id));
          if (at > sender.at) Object.assign(sender, { from, latest_received, at });
          senders.set(key, sender);
        }));
      }));
    }
  } catch (error) {
    console.error(`search_emails: candidate senders not read (${error instanceof Error ? error.name : "UnknownError"})`);
    return { sample_only: true, note: `${nothing} Looking for senders who share part of the name did not complete, so whether there are any is unknown.` };
  }
  const coverage = {
    searched: searches.map(({ query }) => query),
    ...(notRead.size > 0 ? { more_emails_not_read: [...notRead] } : {}),
    ...(words.length > CANDIDATE_WORDS ? { words_not_tried: words.slice(CANDIDATE_WORDS) } : {}),
    ...(rest !== conditions ? { repeated_name_left_out: name } : {}),
  };
  const absence = "It may write under a name that shares none of these words, so this does not show that it sent nothing.";
  if (senders.size === 0) {
    return { sample_only: true, note: `${nothing} The searches listed here, for one word of it each, found none either. ${absence}`, ...coverage };
  }
  const ranked = [...senders.values()].sort((left, right) => right.matched_words.length - left.matched_words.length || right.at - left.at);
  return {
    sample_only: true,
    note: `Candidates from a sample, not confirmed matches. ${nothing} These senders share only its matched_words and may be unrelated: judge from each name and address whether one is who he means. Only the ${CANDIDATE_EMAILS} most recent emails for each word and mailbox were read: emails_seen is not a total, and a sender missing here may still have written. ${absence} To see a sender's emails, search again with that address as sender.`,
    ...coverage,
    senders: ranked.slice(0, CANDIDATE_SENDERS).map(({ ids, at: _at, ...sender }) => ({ ...sender, emails_seen: ids.size })),
    ...(ranked.length > CANDIDATE_SENDERS ? { senders_not_listed: ranked.length - CANDIDATE_SENDERS } : {}),
  };
}

function maxResultsOf(value: unknown, otherwise: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(1, Math.floor(value)) : otherwise;
}

/** Who these emails are from and to (headers only) is what a name can mean next. */
function noteShown(emails: readonly MailFound[], turn: ToolTurn | undefined): void {
  for (const email of emails) {
    noteShownPeople(turn, headerPeople(email.from, email.to, email.cc), email.draft ? "draft" : "email", String(email.id ?? ""));
  }
}

/** How far one page of a search reached in each mailbox, and how to go on from it. */
function pageScope(
  accounts: readonly LoadedGoogleAccount[],
  searched: ReadonlyArray<{ next?: string; oldest?: string }>,
  search: Omit<SearchPlace, "tokens">,
): Pick<SearchScope, "page" | "returned" | "oldest_returned" | "more_matching" | "next_page"> {
  const tokens: SearchPlace["tokens"] = {};
  const oldest: Record<string, string> = {};
  accounts.forEach((account, index) => {
    const { next, oldest: at } = searched[index]!;
    if (next) tokens[account.id] = next;
    if (at) oldest[account.id] = at;
  });
  const more = Object.keys(tokens);
  return {
    ...(search.page > 1 ? { page: search.page } : {}),
    returned: search.returned,
    ...(Object.keys(oldest).length > 0 ? { oldest_returned: oldest } : {}),
    ...(more.length > 0 ? { more_matching: more, next_page: keepPlace({ ...search, tokens }) } : {}),
  };
}

/** The next emails of an earlier search, from Gmail's own place in it, so none is skipped or repeated. */
async function nextPage(
  id: string,
  values: Record<string, unknown>,
  turn: ToolTurn | undefined,
): Promise<{ scope: SearchScope; emails: MailFound[] }> {
  const place = places.get(id);
  if (!place) {
    throw new Error("Nothing was searched: that next_page is not known any more. Make the search again with its query, and fresh true.");
  }
  // Only the mailboxes this caller may search and that hold more.
  const accounts = (await accountsForFilter(parseGoogleAccountFilter(values.account)))
    .filter((account) => place.tokens[account.id] !== undefined);
  if (accounts.length === 0) {
    throw new Error(`Nothing was searched: that search holds no more emails in ${typeof values.account === "string" ? `the ${values.account} mailbox` : "a connected mailbox"}.`);
  }
  const maxResults = maxResultsOf(values.max_results, place.perPage);
  const searched = await Promise.all(accounts.map((account) => searchAccount(account, place.query, maxResults, place.tokens[account.id])));
  const emails = searched.flatMap((found) => found.emails);
  noteShown(emails, turn);
  const unused = ["query", "sender", "organizations"]
    .filter((argument) => (values[argument] ?? undefined) !== undefined)
    .map((argument): UnusedArgument => ({ argument, reason: "next_page goes on with the earlier search as it was. For another search, leave next_page out." }));
  const search = { query: place.query, names: place.names, page: place.page + 1, returned: place.returned + emails.length, perPage: maxResults };
  return {
    scope: {
      gmail_query: place.query,
      mailboxes: accounts.map((account) => account.id),
      max_per_mailbox: maxResults,
      ...pageScope(accounts, searched, search),
      ...senderCheck(place.query),
      ...(place.names.length > 0 ? { names: place.names } : {}),
      ...(unused.length > 0 ? { unused_arguments: unused } : {}),
    },
    emails,
  };
}

/** The search itself, for the tool and for search_everywhere: the mail and its scope, or the
 *  question the owner has to answer first. */
export async function findEmails(
  input: unknown,
  turn?: ToolTurn,
): Promise<{ question: string } | { scope: SearchScope; emails: MailFound[]; candidates?: CandidateSenders }> {
  const values = input as {
    query?: unknown;
    sender?: unknown;
    max_results?: unknown;
    account?: unknown;
    organizations?: unknown;
    next_page?: unknown;
  };
  if (typeof values.next_page === "string" && values.next_page.trim()) {
    return nextPage(values.next_page.trim(), input as Record<string, unknown>, turn);
  }
  const sender = senderOf(values.sender);
  const conditions = typeof values.query === "string" ? values.query.trim() : "";
  if ((!conditions && !sender) || (typeof values.query !== "string" && (values.query ?? undefined) !== undefined)) {
    throw new Error("query must be a non-empty Gmail search query, or left out when sender is given.");
  }

  const maxResults = maxResultsOf(values.max_results, turn?.delegated ? PAGE_IN_TASK : PAGE_IN_CHAT);
  const accounts = await accountsForFilter(
    parseGoogleAccountFilter(values.account),
  );

  // A name in from:/to:/cc: means one person. Gmail would match everyone who
  // shares it, so the name is resolved first: one person becomes their address,
  // and several are the owner's to choose between on his own turn. A company or brand is
  // nobody's address: it stays as written, whether the model says so or the match shows it.
  const ownTurn = turn?.confirmation !== undefined && Boolean(turn.userText?.trim());
  const inSender: Array<{ named: NamedInQuery; contact: Contact }> = [];
  const inConditions: Array<{ named: NamedInQuery; contact: Contact }> = [];
  let unknown: { name: string; resolution: UnresolvedContact } | undefined;
  const organizations = organizationKeys(values.organizations);
  const names: SearchedName[] = [];
  const asWritten = (name: string, reason: string, closest?: Contact): void => {
    names.push({ name, searched_as: "as_written", reason, ...(closest ? { closest_contact: describeContact(closest) } : {}) });
  };
  const usedOrganizations = new Set<string>();
  if (sender?.kind === "organization") {
    usedOrganizations.add(nameKey(sender.name));
    asWritten(sender.name, "an organization, so mail from every sender with this name was searched");
  }
  // The sender's own kind says how it is taken; organizations is about the query's names.
  const namedPeople = [
    ...(sender?.kind === "person" ? peopleNamedInQuery(sender.clause) : []).map((named) => ({ named, isSender: true })),
    ...peopleNamedInQuery(conditions).map((named) => ({ named, isSender: false })),
  ];
  for (const { named, isSender } of namedPeople) {
    if (!isSender && organizations.has(nameKey(named.name))) {
      usedOrganizations.add(nameKey(named.name));
      asWritten(named.name, "listed in organizations");
      continue;
    }
    const resolution = await resolveForSearch(named.name);
    if (resolution.kind === "one") {
      const { name, emails } = resolution.contact;
      (isSender ? inSender : inConditions).push({ named, contact: resolution.contact });
      names.push({ name: named.name, searched_as: "one_contact", ...(name ? { contact: name } : {}), addresses: emails });
    } else if (resolution.kind === "as_written") {
      asWritten(
        named.name,
        resolution.closest
          ? "no contact by this name; the closest one is spelled differently. If he plainly meant that person, search again with their address"
          : "not clearly one person, so mail from every sender with this name was searched",
        resolution.closest,
      );
    } else if (resolution.kind === "many") {
      if (ownTurn) {
        return { question: askWhichContact(turn ?? {}, named.name, resolution) };
      }
      asWritten(named.name, "several contacts share this name");
    } else if (resolution.company) {
      asWritten(named.name, "a company on his accounts");
    } else {
      unknown ??= { name: named.name, resolution };
      asWritten(named.name, "no contact by this name");
    }
  }
  const searchedConditions = rewriteQuery(conditions, inConditions).trim();
  const query = withSender(rewriteQuery(sender?.clause ?? "", inSender), searchedConditions);

  const searched = await Promise.all(accounts.map((account) => searchAccount(account, query, maxResults)));
  const emails = searched.flatMap((found) => found.emails);

  if (emails.length === 0) {
    // Nothing matched and the name is nowhere in his mail or contacts: that's
    // an unknown person, not an empty inbox.
    if (unknown && ownTurn && !(await nameAppearsInMail(accounts, unknown.name))) {
      return { question: askWhichContact(turn ?? {}, unknown.name, unknown.resolution) };
    }
  }

  noteShown(emails, turn);
  const unused = [
    ...listedNames(values.organizations)
      .filter((name) => !usedOrganizations.has(nameKey(name)))
      .map((name): UnusedArgument => ({
        argument: "organizations",
        value: name.slice(0, 80),
        reason: "it is not a name in this query's from:, to: or cc:, so it filtered nothing. For mail from a company, use sender.",
      })),
    ...Object.keys(values)
      .filter((key) => !KNOWN_ARGUMENTS.has(key))
      .map((key): UnusedArgument => ({ argument: key.slice(0, 40), reason: "search_emails has no such argument, so it was ignored." })),
    ...((values.max_results ?? undefined) !== undefined && !Number.isFinite(values.max_results)
      ? [{ argument: "max_results", reason: `it is not a number, so the default of ${maxResults} was used.` }]
      : []),
  ].slice(0, MAX_UNUSED_LISTED);
  const scope: SearchScope = {
    gmail_query: query,
    mailboxes: accounts.map((account) => account.id),
    max_per_mailbox: maxResults,
    ...pageScope(accounts, searched, { query, names, page: 1, returned: emails.length, perPage: maxResults }),
    ...senderCheck(query),
    ...(names.length > 0 ? { names } : {}),
    ...(unused.length > 0 ? { unused_arguments: unused } : {}),
  };
  const candidates = emails.length === 0 && sender?.kind === "organization"
    ? await candidateSenders(accounts, sender.name, searchedConditions)
    : undefined;
  return { scope, emails, ...(candidates ? { candidates } : {}) };
}

export async function handler(input: unknown, turn?: ToolTurn): Promise<string> {
  const found = await findEmails(input, turn);
  if ("question" in found) {
    return found.question;
  }
  // The scope comes first and with an empty result too: "none" only ever means none within it.
  // An empty search is still a list, so a caller can tell it from one that didn't run.
  return JSON.stringify({
    search: found.scope,
    ...(found.emails.length === 0 ? { result: found.scope.page ? "No more emails match this search." : "No emails matched this search." } : {}),
    emails: found.emails.map(compactEmail),
    ...(found.candidates ? { candidate_senders: found.candidates } : {}),
  });
}

/** An email without what says nothing: an empty Cc, or that it was not sent by him or is no draft. */
function compactEmail({ tag: _tag, ...email }: MailFound): Partial<MailFound> {
  return Object.fromEntries(Object.entries(email).filter(([, value]) => value !== "" && value !== false && value !== null && value !== undefined));
}
