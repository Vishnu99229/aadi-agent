/**
 * Who an email, an invite or a follow-up is for, from facts only: never from whether a
 * name happens to be in his message.
 *
 * Asked for a person (the model's argument), this finds exactly one address among, in
 * this order:
 *   1. the conversation: an address he typed (this message or his recent ones), a
 *      participant of an email, draft, event or contact a read tool showed on his own
 *      turn, the people on the Aadi message he replied to, the chat's open email or its
 *      last closed one, and the addresses a card just offered him;
 *   2. what is saved: a confirmed contact, the person he picked for this name before, an
 *      address he has sent to, a memory he told Aadi himself, and the To/Cc headers of
 *      his own Sent mail.
 * Headers and attendee lists only: an address that is only in an email body or a photo's
 * text is never one of these. (An address from a photo he replied to is send_email's
 * alone, and always goes through the new-address card: see sendEmailFromTool.) The first tier with any match decides; several there is a
 * question, none at all is a question. Downstream checks (the new-address card, the
 * recent-send card, domain blocks) still apply to whatever this returns.
 *
 * Matching a name against these records is a lookup, not a reading of what he meant:
 * every word of the name must be a word of the person's name or address.
 *
 * Which name an address is then shown and emailed under goes by where the name came from,
 * never by its length (shownName):
 *   1. the name he writes with the address in this message, when the request repeats it;
 *   2. a contact he confirmed;
 *   3. a mail header, a calendar attendee or a contact lookup;
 *   4. Aadi's own copies: a draft, a card, the chat's open email or meeting, its last email;
 *   5. his own text, as far as the address or the request bears the name out;
 *   6. a name made from the address, then any other words he wrote before it.
 */
import type { gmail_v1 } from "googleapis";
import {
  isNameFromAddress, nameFromOwnAddress, parseAddressList, parseMailboxesInText, type ParsedMailbox,
} from "./address_list.js";
import { getPendingAction, lastEmailReference } from "./action_context.js";
import { addressesInMemory, isAutomatedAddress, mailboxMatches, nameTokens } from "./command_logic.js";
import {
  cardRecipientsOnMessage,
  conversationParticipants,
  draftCardForTelegramMessage,
  externalAddresses,
  latestDraftAction,
  listCanonicalContacts,
  listKnownRecipientEmails,
  recordConversationParticipants,
  searchMemories,
  telegramMessageParticipants,
} from "./db.js";
import { chosenContact } from "./contacts.js";
import { contactNamesForAddress } from "./email_grounding.js";
import { CONVERSATION_WINDOW_MS, repliedMessageForTurn } from "./email_references.js";
import { messageHeader } from "./gmail_attachments.js";
import { getGoogleAccount, type GoogleAccountId } from "./google/auth.js";
import { gmailClient } from "./google/mail.js";
import { knownRecipients } from "./known_recipients.js";
import { loadFollowupSelfAddresses } from "./mail_helpers.js";
import { isSelfEmail } from "./mom_logic.js";
import { OWNER_NAME } from "./profile.js";
import { ONE_MAILBOX } from "./customer_mode.js";

const SENT_SEARCH_RESULTS = 25;
const SENT_SEARCH_TIMEOUT_MS = 5_000;
const MEMORY_RESULTS = 8;

export interface PeopleContext {
  chatId: number;
  /** His own message this turn. */
  messageId: number;
  /** His own words this turn: an address typed there is a fact he gave. */
  ownerText: string;
  /** Addresses a card in this chat just offered him to pick from. */
  offered?: readonly ParsedMailbox[];
  threadPeople?: readonly ParsedMailbox[];
  /** An earlier delivery must not identify the recipient of a new composition. */
  excludeClosedEmail?: boolean;
  now?: Date;
}

export type FactMatch =
  | { kind: "one"; mailbox: ParsedMailbox; tier: "conversation" | "saved" }
  | { kind: "many"; options: ParsedMailbox[] }
  | { kind: "none"; reason: "address_not_known" | "no_match" | "self" };

interface Candidate {
  email: string;
  name: string;
}

function lower(email: string): string {
  return email.trim().toLowerCase();
}

/** Where a name came from: his own text, Aadi's own copies, or a record. */
type NameSource = "text" | "copy" | "record";

/** How far a name is trusted as the one to show. */
const TRUST = { none: 0, textMadeFromAddress: 1, text: 2, madeFromAddress: 3, textBorneOut: 4, copy: 5, record: 6 } as const;

export interface KnownPerson {
  /** The name to show: the most trusted one, and the first of those added. */
  name: string;
  trust: number;
  /** Every name a source gave this address: any of them finds the person. */
  names: string[];
}

function graded(written: string, email: string, source: NameSource): { name: string; trust: number } {
  if (!written) return { name: "", trust: TRUST.none };
  const borneOut = source === "text" ? nameFromOwnAddress(written, email) : "";
  const name = borneOut || written;
  if (name.includes("@") || isNameFromAddress(name, email)) {
    return { name, trust: source === "text" ? TRUST.textMadeFromAddress : TRUST.madeFromAddress };
  }
  if (source === "text") return { name, trust: borneOut ? TRUST.textBorneOut : TRUST.text };
  return { name, trust: TRUST[source] };
}

function add(found: Map<string, KnownPerson>, candidate: Candidate, source: NameSource): void {
  const email = lower(candidate.email);
  if (!email.includes("@")) return;
  const written = (candidate.name ?? "").trim();
  const person = found.get(email) ?? { name: "", trust: TRUST.none, names: [] };
  if (written && !person.names.includes(written)) person.names.push(written);
  const { name, trust } = graded(written, email, source);
  if (trust > person.trust) {
    person.name = name;
    person.trust = trust;
  }
  found.set(email, person);
}

/** Every word asked for is a word of one of this person's names or of the address. */
export function personMatches(email: string, person: KnownPerson, tokens: readonly string[]): boolean {
  return ["", ...person.names].some((name) => mailboxMatches({ email, name }, tokens));
}

function fromHeader(header: string | null | undefined): Candidate[] {
  return parseAddressList(header ?? "").map((mailbox) => ({ email: mailbox.email, name: mailbox.name }));
}

/** Where a recorded participant's name came from. A draft's or a card's is Aadi's own copy. */
function participantSource(source: string): NameSource {
  if (source === "owner_text") return "text";
  return source === "draft" || source === "reply" ? "copy" : "record";
}

/** Tier 1: the people this conversation is about, from records. */
export function conversationPeople(context: PeopleContext): Map<string, KnownPerson> {
  const now = context.now ?? new Date();
  const found = new Map<string, KnownPerson>();
  for (const candidate of parseMailboxesInText(context.ownerText)) add(found, candidate, "text");
  const pending = getPendingAction(context.chatId, now);
  for (const supplied of pending?.ownerSupplied ?? []) add(found, supplied, "text");
  for (const person of [...(pending?.email?.to ?? []), ...(pending?.email?.cc ?? []), ...(pending?.meeting?.attendees ?? [])]) {
    if (person.resolved && person.email) add(found, person, "copy");
  }
  const closed = context.excludeClosedEmail ? undefined : lastEmailReference(context.chatId, now);
  if (!closed?.receiptOnly) {
    for (const candidate of fromHeader(closed?.to)) add(found, candidate, "copy");
  }
  const since = new Date(now.getTime() - CONVERSATION_WINDOW_MS).toISOString();
  const participants = conversationParticipants(context.chatId, since);
  for (const person of participants) add(found, person, participantSource(person.source));
  for (const person of context.threadPeople ?? []) add(found, person, "record");
  const replied = repliedMessageForTurn(context.chatId, context.messageId, now.getTime());
  if (replied !== undefined) {
    for (const person of telegramMessageParticipants(replied)) add(found, person, "record");
    const card = draftCardForTelegramMessage(replied);
    const action = card?.draft_id ? latestDraftAction(card.draft_id, card.google_account) : undefined;
    const named = new Map(
      [...fromHeader(action?.live_to_header ?? action?.to_header), ...fromHeader(action?.cc_header)].map((item) => [lower(item.email), item.name]),
    );
    for (const email of cardRecipientsOnMessage(replied)) add(found, { email, name: named.get(email) ?? "" }, "copy");
  }
  for (const option of context.offered ?? []) add(found, option, "copy");
  // Draft and card records can carry a photo recipient. Independent sources can still establish the address.
  const independent = new Set([
    ...fromHeader(context.ownerText).map((item) => lower(item.email)),
    ...(pending?.ownerSupplied ?? []).map((item) => lower(item.email)),
    ...participants.filter(person => person.source === "email" || person.source === "owner_text").map(person => person.email),
    ...(context.threadPeople ?? []).map(person => person.email),
  ]);
  for (const email of externalAddresses(context.chatId)) {
    if (!independent.has(email)) found.delete(email);
  }
  return found;
}

/** The people on an Aadi message he replied to (a meeting brief's attendees, a draft
 *  card's To and Cc), recorded for this chat so his next messages can mean them too.
 *  Only called for his own reply, never a forward. */
export function noteRepliedPeople(chatId: number, repliedMessageId: number, now = new Date()): void {
  const people: Candidate[] = telegramMessageParticipants(repliedMessageId).map((person) => ({ email: person.email, name: person.name }));
  const card = draftCardForTelegramMessage(repliedMessageId);
  const action = card?.draft_id ? latestDraftAction(card.draft_id, card.google_account) : undefined;
  const named = new Map(
    [...fromHeader(action?.live_to_header ?? action?.to_header), ...fromHeader(action?.cc_header)].map((item) => [lower(item.email), item.name]),
  );
  for (const email of cardRecipientsOnMessage(repliedMessageId)) people.push({ email, name: named.get(email) ?? "" });
  if (people.length === 0) return;
  try {
    recordConversationParticipants(chatId, people, "reply", String(repliedMessageId), now);
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Recipient facts: replied people not recorded (${errorType})`);
  }
}

/** His confirmed contacts by address, and the addresses he picked for exactly this name
 *  before. Records only. */
export function confirmedContacts(query = ""): { people: Map<string, KnownPerson>; picked: Set<string> } {
  const people = new Map<string, KnownPerson>();
  for (const row of listCanonicalContacts()) {
    if (!row.confirmed) continue;
    let emails: string[] = [];
    try {
      emails = JSON.parse(row.emails_json) as string[];
    } catch {
      continue;
    }
    for (const email of emails) add(people, { email, name: row.display_name }, "record");
  }
  const choice = query ? chosenContact(query) : undefined;
  for (const email of choice?.emails ?? []) add(people, { email, name: choice?.name || query }, choice?.name ? "record" : "text");
  return { people, picked: new Set((choice?.emails ?? []).map(lower)) };
}

/** Tier 2, without Gmail: confirmed contacts, the person he picked for this name before,
 *  known recipients and his own memories. */
function savedPeople(query: string, tokens: readonly string[]): Map<string, KnownPerson> {
  const found = new Map<string, KnownPerson>();
  const picked = query ? chosenContact(query) : undefined;
  for (const email of picked?.emails ?? []) add(found, { email, name: picked?.name || query }, picked?.name ? "record" : "text");
  for (const row of listCanonicalContacts()) {
    if (!row.confirmed) continue;
    let emails: string[] = [];
    try {
      emails = JSON.parse(row.emails_json) as string[];
    } catch {
      continue;
    }
    for (const email of emails) add(found, { email, name: row.display_name }, "record");
  }
  for (const email of listKnownRecipientEmails()) add(found, { email, name: "" }, "record");
  if (tokens.length > 0) {
    for (const memory of searchMemories(tokens.join(" "), MEMORY_RESULTS)) {
      // Only what he told Aadi or confirmed: an automatic memory may have come from
      // something Aadi read.
      if (memory.source === "auto") continue;
      for (const email of addressesInMemory(memory.content, tokens)) add(found, { email, name: "" }, "record");
    }
  }
  return found;
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("lookup timed out")), ms);
    work.then((value) => { clearTimeout(timer); resolve(value); }, (error: unknown) => { clearTimeout(timer); reject(error); });
  });
}

/** People he has sent to whose name or address has every one of these words: the To
 *  and Cc headers of his own Sent mail, in either mailbox. */
async function sentPeople(tokens: readonly string[]): Promise<Map<string, KnownPerson>> {
  const found = new Map<string, KnownPerson>();
  if (tokens.length === 0) return found;
  const wanted = tokens.map((token) => `(to:${token} OR cc:${token})`).join(" ");
  for (const accountId of (ONE_MAILBOX ? ["work"] : ["work", "personal"]) as GoogleAccountId[]) {
    try {
      await withTimeout((async () => {
        const gmail: gmail_v1.Gmail = gmailClient(await getGoogleAccount(accountId));
        const listed = await gmail.users.messages.list({ userId: "me", q: `in:sent ${wanted}`, maxResults: SENT_SEARCH_RESULTS });
        for (const item of listed.data.messages ?? []) {
          if (!item.id) continue;
          const { data: message } = await gmail.users.messages.get({
            userId: "me", id: item.id, format: "metadata", metadataHeaders: ["To", "Cc"],
          });
          if (message.labelIds && !message.labelIds.includes("SENT")) continue;
          for (const header of ["To", "Cc"]) {
            for (const mailbox of parseAddressList(messageHeader(message, header))) {
              if (mailboxMatches(mailbox, tokens)) add(found, mailbox, "record");
            }
          }
        }
      })(), SENT_SEARCH_TIMEOUT_MS);
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`Recipient facts: ${accountId} Sent lookup failed (${errorType}); no evidence from it`);
    }
  }
  return found;
}

function eligible(found: Map<string, KnownPerson>, selfAddresses: ReadonlySet<string>): Map<string, KnownPerson> {
  return new Map([...found].filter(([email]) => !selfAddresses.has(email) && !isSelfEmail(email) && !isAutomatedAddress(email)));
}

/** Whether this text has exactly this name right before this address in angle brackets. */
function writtenWith(text: string, name: string, email: string): boolean {
  const flat = (value: string): string =>
    ` ${value.replace(/["“”]/g, "").replace(/\s*</g, " <").replace(/\s+/g, " ").trim().toLowerCase()}`;
  return name.trim() !== "" && flat(text).includes(`${flat(name)} <${email}>`);
}

/**
 * The name this address is shown and emailed under, in the order at the top of this file.
 * It only names an address already resolved: who an email goes to is never decided here.
 */
function shownName(email: string, person: KnownPerson | undefined, query: string, ownerText: string): string {
  const inRequest = parseMailboxesInText(query)[0];
  if (inRequest && writtenWith(query, inRequest.name, email) && writtenWith(ownerText, inRequest.name, email)) {
    return inRequest.name;
  }
  const contact = contactNamesForAddress(email);
  if (contact.confirmed[0]) return contact.confirmed[0];
  const trust = person?.trust ?? TRUST.none;
  if (trust < TRUST.record && contact.recorded[0]) return contact.recorded[0];
  if (!inRequest && trust < TRUST.textBorneOut && writtenWith(ownerText, query, email)) return query.trim();
  return person?.name ?? "";
}

function decide(
  found: Map<string, KnownPerson>,
  tokens: readonly string[],
  tier: "conversation" | "saved",
  /** What shownName needs: the name asked for, and his own words this turn. */
  asked: { query: string; ownerText: string },
  /** Addresses saved under exactly this name (his own earlier pick): a match as they are. */
  pickedFor: ReadonlySet<string> = new Set(),
): FactMatch | undefined {
  const matches = [...found]
    .filter(([email, person]) => pickedFor.has(email) || personMatches(email, person, tokens))
    .map(([email, person]) => ({ email, name: shownName(email, person, asked.query, asked.ownerText) }));
  if (matches.length === 0) return undefined;
  if (matches.length === 1) return { kind: "one", mailbox: matches[0]!, tier };
  // His own answer to "Which <name>?" for exactly this name, kept for an hour, settles the
  // same tie again (B02). It is never a different name's answer and never permanent.
  const chosen = matches.filter((mailbox) => pickedFor.has(mailbox.email));
  if (chosen.length === 1) return { kind: "one", mailbox: chosen[0]!, tier };
  return { kind: "many", options: matches };
}

/** Exactly one address for this person, several to ask between, or none. */
export async function resolvePersonFromFacts(query: string, context: PeopleContext): Promise<FactMatch> {
  const selfAddresses = await loadFollowupSelfAddresses();
  const conversation = eligible(conversationPeople(context), selfAddresses);
  const typed = parseAddressList(query)[0]?.email;
  if (typed) {
    const email = lower(typed);
    if (selfAddresses.has(email) || isSelfEmail(email)) return { kind: "none", reason: "self" };
    if (conversation.has(email)) return { kind: "one", mailbox: { email, name: shownName(email, conversation.get(email), query, context.ownerText) }, tier: "conversation" };
    const saved = savedPeople("", []);
    if (saved.has(email) || (await knownRecipients([email])).has(email)) {
      return { kind: "one", mailbox: { email, name: shownName(email, saved.get(email), query, context.ownerText) }, tier: "saved" };
    }
    return { kind: "none", reason: "address_not_known" };
  }
  const tokens = nameTokens(query);
  if (tokens.length === 0) return { kind: "none", reason: "no_match" };
  const picked = new Set((chosenContact(query)?.emails ?? []).map(lower));
  // A pick only breaks a tie among people already in the conversation; it adds no one.
  const asked = { query, ownerText: context.ownerText };
  const inConversation = decide(conversation, tokens, "conversation", asked, new Set([...picked].filter((email) => conversation.has(email))));
  if (inConversation) return inConversation;
  const saved = eligible(savedPeople(query, tokens), selfAddresses);
  for (const [email, person] of await sentPeople(tokens)) {
    if (selfAddresses.has(email) || isSelfEmail(email) || isAutomatedAddress(email)) continue;
    for (const name of ["", ...person.names]) add(saved, { email, name }, "record");
  }
  return decide(saved, tokens, "saved", asked, picked) ?? { kind: "none", reason: "no_match" };
}

/** What a refused person means for the model: never a guess at someone else. */
export function personRefusal(refusal: string, query: string, match: Extract<FactMatch, { kind: "none" }>): string {
  if (match.reason === "self") return `${refusal}: "${query}" is ${OWNER_NAME}'s own address, so nothing went out.`;
  if (match.reason === "address_not_known") {
    return `${refusal}: ${query} isn't in ${OWNER_NAME}'s own message, this conversation, his contacts or anyone he has emailed, so nothing went out. An address only inside an email body or a photo is never used. Ask ${OWNER_NAME} to confirm the address.`;
  }
  return `${refusal}: I have no address for "${query}" from this conversation or his contacts, so nothing went out. Look the person up with resolve_contact or search_emails and pass the address shown there, or ask ${OWNER_NAME} who he means.`;
}
