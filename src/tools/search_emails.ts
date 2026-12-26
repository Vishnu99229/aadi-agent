import type { gmail_v1 } from "googleapis";
import type { LlmTool } from "../llm.js";
import {
  accountsForFilter,
  parseGoogleAccountFilter,
  type LoadedGoogleAccount,
} from "../google/auth.js";
import { gmailClient, gmailDraftIds } from "../google/mail.js";
import { gmailDraftApproval } from "../approval_state.js";
import { describeContact, nameKey, peopleNamedInQuery, rewriteQuery, type Contact, type NamedInQuery } from "../contact_logic.js";
import { askWhichContact, type UnresolvedContact } from "../contact_questions.js";
import { resolveForSearch } from "../contacts.js";
import type { ToolTurn } from "./index.js";
import { headerPeople, noteShownPeople } from "../conversation_people.js";
import { redactEmailCodes } from "../otp_redaction.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "search_emails",
  description:
    'Search personal and work Gmail. Returns metadata and snippets, not full bodies. One-time and sign-in codes come back as [redacted]: he reads those in Gmail himself. Gmail query syntax, e.g. "is:unread newer_than:1d". Omit account to search both mailboxes. For mail from or to a person, put their name as Vishnu said it in from: or to: (from:hardik, from:"hardik singh"): the name is resolved to that one person\'s address, and if several people share it Vishnu is asked which one. A company, brand or service is not a person: write it in from: the same way and list it in organizations, so mail from all its senders is searched. The result starts with what was really searched (Gmail query, mailboxes, and whether each name was narrowed to one contact\'s addresses); an empty result says only that nothing matched that search. If a name was narrowed to a contact he did not mean, search again with it in organizations. If a closest_contact is given and he plainly meant that person, search again with their address.',
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "A Gmail search query using Gmail search operators.",
      },
      max_results: {
        type: "number",
        description:
          "Maximum messages to return per account. Defaults to 10 and is capped at 50.",
      },
      account: {
        type: "string",
        enum: ["personal", "work"],
        description:
          "Optional mailbox filter. Omit to search both connected accounts.",
      },
      organizations: {
        type: "array",
        items: { type: "string" },
        description:
          "Names in this query's from:, to: or cc: that mean a company, brand or service rather than a person, spelled as in the query. They are searched as written. Never list a person here.",
      },
    },
    required: ["query"],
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

async function searchAccount(
  account: LoadedGoogleAccount,
  query: string,
  maxResults: number,
): Promise<Array<{
  account: LoadedGoogleAccount["id"];
  tag: LoadedGoogleAccount["tag"];
  id?: string | null;
  sent: boolean;
  draft: boolean;
  from: string;
  to: string;
  cc: string;
  subject: string;
  date: string;
  snippet: string;
  draft_id?: string;
  approval?: string;
}>> {
  const gmail = gmailClient(account);
  const result = await gmail.users.messages.list({
    userId: "me",
    q: query,
    maxResults,
  });

  const messages = result.data.messages ?? [];
  const found = await Promise.all(
    messages.map(async (message) => {
      const response = await gmail.users.messages.get({
        userId: "me",
        id: message.id!,
        format: "metadata",
        metadataHeaders: ["From", "To", "Cc", "Subject", "Date"],
      });
      const headers = response.data.payload?.headers;
      const subject = header(headers, "Subject");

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
        date: header(headers, "Date"),
        snippet: redactEmailCodes(response.data.snippet ?? "", subject),
      };
    }),
  );
  // A Gmail draft found here is not an approval card: each one carries its draft id and its
  // approval from Aadi's records, matched by that id in this mailbox (one draft-list call,
  // only when drafts were found).
  const draftMessages = found.flatMap((email) => (email.draft && email.id ? [email.id] : []));
  if (draftMessages.length === 0) return found;
  const draftIds = await gmailDraftIds(gmail, draftMessages, query);
  return found.map((email) => {
    if (!email.draft) return email;
    const draftId = email.id ? draftIds?.get(email.id) : undefined;
    return {
      ...email,
      ...(draftId ? { draft_id: draftId } : {}),
      approval: gmailDraftApproval(draftId, account.id),
    };
  });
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

/** What was really searched: the query Gmail ran, where, and what became of each name. */
export interface SearchScope {
  gmail_query: string;
  mailboxes: string[];
  max_per_mailbox: number;
  names?: SearchedName[];
}

type FoundEmail = Awaited<ReturnType<typeof searchAccount>>[number];

/** The names the model marked as organizations, as keys that ignore order, case and spacing. */
function organizationKeys(value: unknown): Set<string> {
  const names = Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  return new Set(names.map(nameKey).filter(Boolean));
}

/** The search itself, for the tool and for search_everywhere: the mail and its scope, or the
 *  question Vishnu has to answer first. */
export async function findEmails(
  input: unknown,
  turn?: ToolTurn,
): Promise<{ question: string } | { scope: SearchScope; emails: FoundEmail[] }> {
  const values = input as {
    query?: unknown;
    max_results?: unknown;
    account?: unknown;
    organizations?: unknown;
  };
  if (typeof values.query !== "string" || !values.query.trim()) {
    throw new Error("query must be a non-empty Gmail search query.");
  }

  const requestedMax =
    typeof values.max_results === "number" &&
    Number.isFinite(values.max_results)
      ? values.max_results
      : 10;
  const maxResults = Math.min(50, Math.max(1, Math.floor(requestedMax)));
  const accounts = await accountsForFilter(
    parseGoogleAccountFilter(values.account),
  );

  // A name in from:/to:/cc: means one person. Gmail would match everyone who
  // shares it, so the name is resolved first: one person becomes their address,
  // and several are Vishnu's to choose between on his own turn. A company or brand is
  // nobody's address: it stays as written, whether the model says so or the match shows it.
  const ownTurn = turn?.confirmation !== undefined && Boolean(turn.userText?.trim());
  const resolved: Array<{ named: NamedInQuery; contact: Contact }> = [];
  let unknown: { name: string; resolution: UnresolvedContact } | undefined;
  const organizations = organizationKeys(values.organizations);
  const names: SearchedName[] = [];
  const asWritten = (name: string, reason: string, closest?: Contact): void => {
    names.push({ name, searched_as: "as_written", reason, ...(closest ? { closest_contact: describeContact(closest) } : {}) });
  };
  for (const named of peopleNamedInQuery(values.query)) {
    if (organizations.has(nameKey(named.name))) {
      asWritten(named.name, "listed in organizations");
      continue;
    }
    const resolution = await resolveForSearch(named.name);
    if (resolution.kind === "one") {
      const { name, emails } = resolution.contact;
      resolved.push({ named, contact: resolution.contact });
      names.push({ name: named.name, searched_as: "one_contact", ...(name ? { contact: name } : {}), addresses: emails });
    } else if (resolution.kind === "as_written") {
      asWritten(
        named.name,
        resolution.closest
          ? "no contact by this name; the closest one is spelled differently"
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
  const query = rewriteQuery(values.query, resolved).trim();

  const emails = (
    await Promise.all(
      accounts.map((account) => searchAccount(account, query, maxResults)),
    )
  ).flat();

  if (emails.length === 0) {
    // Nothing matched and the name is nowhere in his mail or contacts: that's
    // an unknown person, not an empty inbox.
    if (unknown && ownTurn && !(await nameAppearsInMail(accounts, unknown.name))) {
      return { question: askWhichContact(turn ?? {}, unknown.name, unknown.resolution) };
    }
  }

  // Who these emails are from and to (headers only) is what a name can mean next.
  for (const email of emails) {
    noteShownPeople(turn, headerPeople(email.from, email.to, email.cc), email.draft ? "draft" : "email", String(email.id ?? ""));
  }
  const scope: SearchScope = {
    gmail_query: query,
    mailboxes: accounts.map((account) => account.id),
    max_per_mailbox: maxResults,
    ...(names.length > 0 ? { names } : {}),
  };
  return { scope, emails };
}

export async function handler(input: unknown, turn?: ToolTurn): Promise<string> {
  const found = await findEmails(input, turn);
  if ("question" in found) {
    return found.question;
  }
  // The scope comes first and with an empty result too: "none" only ever means none within it.
  // An empty search is still a list, so a caller can tell it from one that didn't run.
  return JSON.stringify(
    { search: found.scope, ...(found.emails.length === 0 ? { result: "No emails matched this search." } : {}), emails: found.emails },
    null,
    2,
  );
}
