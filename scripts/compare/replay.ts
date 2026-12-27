/**
 * Stands in for Google in a comparison run: it answers Aadi's own requests from the captured
 * evidence, in Google's format. What the evidence doesn't hold is "not found". A request, or an
 * argument, it has no answer for is refused in the same words whichever model asks, never passed over.
 */
import { writeFileSync } from "node:fs";
import type { calendar_v3, drive_v3, gmail_v1 } from "googleapis";
import { GOOGLE_ACCOUNT_CONFIGS, GOOGLE_CREDENTIALS_PATH } from "../../src/google/auth.ts";
import { eventTime, openEvidence, Refused, type Account, type Kind } from "./evidence.ts";
import { gmailSearch, indexMail, labelKey, words, type Mail, type SearchedMailbox } from "./gmail_search.ts";

/** Signs both mailboxes in without Google: the token only says whose request it is. */
export function standInSignIns(accounts: readonly Account[]): void {
  const mode = { mode: 0o600 };
  writeFileSync(GOOGLE_CREDENTIALS_PATH, JSON.stringify({ installed: { client_id: "comparison", client_secret: "comparison" } }), mode);
  for (const { id, tokenPath } of GOOGLE_ACCOUNT_CONFIGS) {
    if (accounts.includes(id)) writeFileSync(tokenPath, JSON.stringify({ access_token: id, expiry_date: Date.parse("9999-01-01") }), mode);
  }
}

interface Mailbox extends SearchedMailbox {
  /** Newest first, as Gmail lists them. */
  mails: Mail[];
}

const notFound = (): Refused => new Refused(404, "Not found.");

/** An argument that is passed over would look as if it had been heeded, so an unknown one is refused. */
function only(query: URLSearchParams, ...known: string[]): void {
  for (const name of query.keys()) {
    if (!known.includes(name)) throw new Refused(400, `Not available here: ${name}.`);
  }
}

/** One page of a list. The place where the next one starts is its token. */
function page<T>(items: readonly T[], query: URLSearchParams, size: string, usual: number): { on: T[]; next: { nextPageToken?: string } } {
  const start = Number(query.get("pageToken") ?? 0);
  const end = start + Number(query.get(size) ?? usual);
  return { on: items.slice(start, end), next: end < items.length ? { nextPageToken: String(end) } : {} };
}

function inFormat(message: gmail_v1.Schema$Message, query: URLSearchParams): gmail_v1.Schema$Message {
  only(query, "format", "metadataHeaders");
  const format = query.get("format") ?? "full";
  if (format === "full") return message;
  const { payload, ...rest } = message;
  if (format === "minimal") return rest;
  if (format !== "metadata") throw new Refused(400, `Not available here: format ${format}.`);
  const wanted = query.getAll("metadataHeaders").map((name) => name.toLowerCase());
  const headers = (payload?.headers ?? []).filter(({ name }) => wanted.length === 0 || wanted.includes(name?.toLowerCase() ?? ""));
  return { ...rest, payload: { mimeType: payload?.mimeType, headers } };
}

/** Every word asked for is in the event's title, text, place or people. */
function saysAll(event: calendar_v3.Schema$Event, asked: string): boolean {
  const people = [event.organizer, event.creator, ...(event.attendees ?? [])].flatMap((person) => [person?.displayName, person?.email]);
  const said = words([event.summary, event.description, event.location, ...people].join(" "));
  return words(asked).split(" ").every((word) => said.includes(` ${word} `) || word === "");
}

/**
 * Google, as this evidence has it. The mail is read in here, so that no lookup in a run waits for
 * it. `unanswered` is told what the evidence has no answer for.
 */
export function replay(evidence: string, accounts: readonly Account[], unanswered: (what: string) => void): typeof fetch {
  const db = openEvidence(evidence);
  const oneItem = db.prepare("SELECT json FROM item WHERE account = ? AND kind = ? AND id = ?").pluck();
  const allItems = db.prepare("SELECT json FROM item WHERE account = ? AND kind = ? ORDER BY at, id").pluck();
  const oneAnswer = db.prepare("SELECT type, body FROM answer WHERE account = ? AND address = ?");

  const find = <T>(account: Account, kind: Kind, id: string): T | undefined => {
    const json = oneItem.get(account, kind, id) as string | undefined;
    return json === undefined ? undefined : JSON.parse(json) as T;
  };
  const list = <T>(account: Account, kind: Kind): T[] => (allItems.all(account, kind) as string[]).map((json) => JSON.parse(json) as T);
  const whole = (account: Account, address: string): { type: string; body: Buffer } | undefined =>
    oneAnswer.get(account, address) as { type: string; body: Buffer } | undefined;
  const read = <T>(account: Account, address: string): T => JSON.parse(String(whole(account, address)?.body ?? "{}")) as T;

  const mailboxes = new Map<Account, Mailbox>(accounts.map((account) => {
    const mails: Mail[] = [];
    for (const json of allItems.iterate(account, "message") as IterableIterator<string>) mails.push(indexMail(JSON.parse(json) as gmail_v1.Schema$Message));
    const { emailAddress } = read<gmail_v1.Schema$Profile>(account, "profile");
    const { sendAs = [] } = read<gmail_v1.Schema$ListSendAsResponse>(account, "settings/sendAs");
    const { labels = [] } = read<gmail_v1.Schema$ListLabelsResponse>(account, "labels");
    return [account, {
      mails: mails.reverse(),
      own: new Set([emailAddress, ...sendAs.map((alias) => alias.sendAsEmail)].flatMap((address) => address?.toLowerCase() ?? [])),
      labels: new Map(labels.flatMap(({ id, name }) => (id && name ? [[labelKey(name), id] as const] : []))),
    }];
  }));

  function gmail(account: Account, asked: string, query: URLSearchParams): unknown {
    const mailbox = mailboxes.get(account);
    if (!mailbox) throw notFound();
    const search = (): Mail[] => mailbox.mails.filter(gmailSearch(query.get("q") ?? "", mailbox, query.get("includeSpamTrash") === "true"));
    const message = (id: string): gmail_v1.Schema$Message => {
      const held = find<gmail_v1.Schema$Message>(account, "message", id);
      if (!held) throw notFound();
      return inFormat(held, query);
    };
    const [what, id, part] = asked.split("/");
    if (asked === "messages") {
      only(query, "q", "maxResults", "pageToken", "includeSpamTrash");
      const found = search();
      const { on, next } = page(found, query, "maxResults", 100);
      return { messages: on.map((mail) => ({ id: mail.id, threadId: mail.threadId })), ...next, resultSizeEstimate: found.length };
    }
    if (asked === "drafts") {
      only(query, "q", "maxResults", "pageToken", "includeSpamTrash");
      const drafts = new Map(list<gmail_v1.Schema$Draft>(account, "draft").map((draft) => [draft.message?.id, draft]));
      const found = search().flatMap((mail) => drafts.get(mail.id) ?? []);
      const { on, next } = page(found, query, "maxResults", 100);
      return { drafts: on, ...next, resultSizeEstimate: found.length };
    }
    if (what === "messages" && id && !part) return message(id);
    if (what === "threads" && id && !part) {
      const messages = mailbox.mails.filter((mail) => mail.threadId === id).reverse().map((mail) => message(mail.id));
      if (messages.length === 0) throw notFound();
      return { id, messages };
    }
    if (what === "drafts" && id && !part) {
      const draft = find<gmail_v1.Schema$Draft>(account, "draft", id);
      if (!draft?.message?.id) throw notFound();
      return { id, message: message(draft.message.id) };
    }
    if (asked === "profile" || asked === "settings/sendAs" || (what === "messages" && part === "attachments")) {
      if (!whole(account, asked)) throw notFound();
      return read(account, asked);
    }
    throw new Refused(400, `Not available here: ${what}.`);
  }

  function calendar(account: Account, asked: string, query: URLSearchParams): unknown {
    // `fields` only asks for less of each event, and `timeZone` is the one the capture used.
    only(query, "singleEvents", "orderBy", "timeMin", "timeMax", "timeZone", "q", "maxResults", "pageToken", "fields");
    const [id, part] = asked.split("/");
    const single = query.get("singleEvents") === "true";
    // An event that repeats is found by when it takes place, not by its first time.
    if (!id && !single) only(query, "maxResults", "pageToken", "fields", "timeZone");
    const listed = (events: calendar_v3.Schema$Event[]): unknown => {
      const [after, before, q] = [query.get("timeMin"), query.get("timeMax"), query.get("q")];
      const { on, next } = page(events.filter((event) =>
        (!after || eventTime(event.end) > Date.parse(after)) && (!before || eventTime(event.start) < Date.parse(before)) && (!q || saysAll(event, q))),
      query, "maxResults", 250);
      return { items: on, ...next };
    };
    if (!id) return listed(list(account, single ? "occurrence" : "event"));
    if (part === "instances") return listed(list<calendar_v3.Schema$Event>(account, "occurrence").filter((event) => event.recurringEventId === id));
    const event = part ? undefined : find(account, "event", id) ?? find(account, "occurrence", id);
    if (!event) throw notFound();
    return event;
  }

  function drive(account: Account, asked: string, query: URLSearchParams): unknown {
    if (!asked) {
      only(query, "q", "pageSize", "orderBy", "fields", "supportsAllDrives", "includeItemsFromAllDrives");
      const name = /^name contains '([\s\S]*)' and trashed = false$/.exec(query.get("q") ?? "")?.[1];
      if (name === undefined) throw new Refused(400, "Not available here: this search for files.");
      // Drive finds a name by how its words begin.
      const start = words(name).trimEnd();
      const found = list<drive_v3.Schema$File>(account, "file").reverse().filter((file) => start !== "" && words(file.name ?? "").includes(start));
      return { files: page(found, query, "pageSize", 100).on };
    }
    only(query, "fields", "alt", "mimeType", "supportsAllDrives");
    const [id = "", part] = asked.split("/");
    const file = find<drive_v3.Schema$File>(account, "file", id);
    if (!file) throw notFound();
    if (!part && query.get("alt") !== "media") return file;
    const contents = whole(account, `files/${id}`);
    if (!contents) throw new Refused(400, "The contents of this file aren't available here.");
    return new Response(new Uint8Array(contents.body), { headers: { "content-type": contents.type } });
  }

  const parts: Array<[string, (account: Account, asked: string, query: URLSearchParams) => unknown]> = [
    ["/gmail/v1/users/me/", gmail], ["/calendar/v3/calendars/primary/events", calendar], ["/drive/v3/files", drive],
  ];
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const address = decodeURIComponent(url.pathname);
    const account = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") as Account;
    try {
      const part = (init?.method ?? "GET").toUpperCase() === "GET" ? parts.find(([start]) => address.startsWith(start)) : undefined;
      if (!part) throw new Refused(400, "Not available here.");
      const [start, answer] = part;
      const found = answer(account, address.slice(start.length).replace(/^\//, ""), url.searchParams);
      return found instanceof Response ? found : Response.json(found);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      if (error.status === 400) unanswered(error.message);
      return Response.json({ error: { code: error.status, message: error.message } }, { status: error.status });
    }
  };
}
