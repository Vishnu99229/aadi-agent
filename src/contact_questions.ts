import type { CardButton } from "./agents/helpers.js";
import { decodedAccounts } from "./accounts.js";
import { addressIn } from "./command_logic.js";
import {
  describeContact,
  displayQuery,
  optionLabels,
  optionsShown,
  unknownQuestion,
  whichQuestion,
  type Contact,
  type ContactResolution,
} from "./contact_logic.js";
import { rememberContactChoice, resolveContact } from "./contacts.js";
import {
  closeContactQuestion,
  getContactQuestion,
  getOpenContactQuestion,
  latestContactQuestionId,
  openContactQuestion,
  type ContactQuestionRecord,
} from "./db.js";
import { companyFromEmail } from "./mail_helpers.js";
import { OWNER_NAME } from "./profile.js";

/**
 * "Which Hardik are you referring to?" as a question that survives the turn.
 * A tool that can't tell who the owner means opens one here; the turn ends with
 * the question. On his next turn the question and its numbered options reach the
 * model as state (contactQuestionContext); the model reads whether his message
 * answers it and calls answer_contact_question with the option number, an address
 * he typed or a fuller name. A tap on an option button answers it too. Nothing reads
 * his wording to decide whether it was an answer.
 *
 * Only his own chat or voice turn can open a question, and only his own message
 * or tap can answer it. The answer decides who is looked up. It is not a
 * send approval: the request is carried out through the same gates as any other turn.
 */

const QUESTION_MS = 15 * 60 * 1000;
const BUTTON_TEXT_MAX = 48;
const DROPPED_REPLY =
  "Okay, leaving that. Send me their email address or full name if you want me to look again.";

/** The parts of a tool turn that say whose turn it is. */
export interface AskingTurn {
  confirmation?: { chatId: number };
  userText?: string;
}

export type UnresolvedContact = Exclude<ContactResolution, { kind: "one" }>;

interface StoredOptions {
  options: Contact[];
  knownAs?: string;
}

export interface AskedQuestion {
  id: number;
  text: string;
  buttons: CardButton[][];
}

export type ContactAnswer =
  /** He chose. Carry out `request`, his earlier message, telling the model `note`. */
  | { kind: "resume"; request: string; note: string }
  /** Say this and wait. */
  | { kind: "reply"; text: string; buttons: CardButton[][] };

function since(): string {
  return new Date(Date.now() - QUESTION_MS).toISOString();
}

function stored(row: ContactQuestionRecord): StoredOptions {
  try {
    const parsed = JSON.parse(row.options) as StoredOptions;
    return { options: Array.isArray(parsed.options) ? parsed.options : [], knownAs: parsed.knownAs };
  } catch {
    return { options: [] };
  }
}

function questionText(row: ContactQuestionRecord): string {
  const { options, knownAs } = stored(row);
  return options.length > 0 ? whichQuestion(row.query, options) : unknownQuestion(row.query, knownAs);
}

function questionButtons(row: ContactQuestionRecord): CardButton[][] {
  const shown = optionsShown(stored(row).options);
  if (shown.length === 0) {
    return [];
  }
  return [
    ...optionLabels(shown).map((label, index) => [
      {
        text: label.length > BUTTON_TEXT_MAX ? `${label.slice(0, BUTTON_TEXT_MAX - 1)}…` : label,
        data: `contact:pick:${row.id}:${index}`,
      },
    ]),
    [{ text: "Someone else", data: `contact:drop:${row.id}` }],
  ];
}

function present(row: ContactQuestionRecord): AskedQuestion {
  return { id: row.id, text: questionText(row), buttons: questionButtons(row) };
}

/**
 * For a tool that can't tell who the owner means. On his own turn this opens the
 * question for him; either way it returns the text for the tool result, which
 * starts with "Not" so nothing counts it as a successful lookup.
 */
export function askWhichContact(turn: AskingTurn, query: string, resolution: UnresolvedContact): string {
  const question =
    resolution.kind === "many"
      ? whichQuestion(query, resolution.options)
      : unknownQuestion(query, resolution.knownAs);
  const why =
    resolution.kind === "many"
      ? `${resolution.options.length} people match "${displayQuery(query)}"`
      : `nobody called "${displayQuery(query)}" was found`;
  const chatId = turn.confirmation?.chatId;
  const request = turn.userText?.trim();
  if (chatId === undefined || !request) {
    return `Not looked up: ${why}. Don't pick one and don't guess an address. Ask ${OWNER_NAME}:\n${question}`;
  }
  const options: StoredOptions =
    resolution.kind === "many" ? { options: resolution.options } : { options: [], knownAs: resolution.knownAs };
  openContactQuestion({
    chatId,
    request,
    query,
    options: JSON.stringify(options),
    createdAt: new Date().toISOString(),
  });
  return `Not looked up: ${why}. ${OWNER_NAME} is being asked now, and his request is carried out when he answers. Stop here: don't search another way and don't guess.\n\n${question}`;
}

/** Marks where a turn starts, to tell later whether it asked a question. */
export function contactQuestionMark(chatId: number | undefined): number {
  return chatId === undefined ? 0 : latestContactQuestionId(chatId);
}

/** The question a turn opened since `mark`, if it opened one. */
export function contactQuestionAsked(chatId: number | undefined, mark: number): AskedQuestion | undefined {
  if (chatId === undefined) {
    return undefined;
  }
  const row = getOpenContactQuestion(chatId, since());
  return row && row.id > mark ? present(row) : undefined;
}


function chosen(row: ContactQuestionRecord, contact: Contact): ContactAnswer {
  if (!closeContactQuestion(row.id, "answered")) {
    return { kind: "reply", text: "That one's already answered.", buttons: [] };
  }
  rememberContactChoice(row.query, contact);
  return {
    kind: "resume",
    request: row.request,
    note: `[Aadi asked which ${displayQuery(row.query)} he meant. ${OWNER_NAME} chose: ${describeContact(contact)}. Carry out the request above for that person without asking again.]`,
  };
}

function typedAddress(row: ContactQuestionRecord, email: string): Contact {
  const asked = addressIn(row.query) ? "" : displayQuery(row.query);
  return { name: asked, emails: [email], company: companyFromEmail(email, decodedAccounts()), sources: [] };
}

/**
 * The open question as state for his next turn: who was asked about, the numbered
 * options and the request it came from. It is used up by that turn.
 */
export function contactQuestionContext(chatId: number | undefined): string {
  if (chatId === undefined) {
    return "";
  }
  const row = getOpenContactQuestion(chatId, since());
  if (!row) {
    return "";
  }
  const shown = optionsShown(stored(row).options);
  return [
    `Your open question from the previous turn (state, not his words): which ${displayQuery(row.query)} he meant, for his earlier request: ${JSON.stringify(row.request)}.`,
    ...(shown.length > 0 ? optionLabels(shown).map((label, index) => `${index + 1}. ${label}`) : ["Nobody matched; you asked for an address, full name or company."]),
    "It is used up after this message. If his message answers it, call answer_contact_question (option number, an address he typed, or a fuller name or company); if he drops it, call it with drop; if his message is about something else, leave it.",
  ].join("\n");
}

/** Marks the question this turn may answer, so it binds to one message only. */
export function openContactQuestionId(chatId: number | undefined): number | undefined {
  return chatId === undefined ? undefined : getOpenContactQuestion(chatId, since())?.id;
}

/** After his turn: a question open before it, and not answered or asked again, is dropped. */
export function settleContactQuestion(chatId: number | undefined, openBefore: number | undefined): void {
  if (chatId === undefined || openBefore === undefined) {
    return;
  }
  if (getOpenContactQuestion(chatId, since())?.id === openBefore) {
    closeContactQuestion(openBefore, "dropped");
  }
}

export interface ContactChoice {
  option?: number;
  email?: string;
  name?: string;
  drop?: boolean;
}

/**
 * The model's reading of his answer, checked against the open question: an option
 * number from the list, an address that he typed in this message (exact match), or a
 * fuller name or company that is looked up again.
 */
export async function answerContactQuestion(chatId: number, choice: ContactChoice, ownText: string): Promise<ContactAnswer> {
  const row = getOpenContactQuestion(chatId, since());
  if (!row) {
    return { kind: "reply", text: "There is no open question about who he meant.", buttons: [] };
  }
  if (choice.drop === true) {
    closeContactQuestion(row.id, "dropped");
    return { kind: "reply", text: DROPPED_REPLY, buttons: [] };
  }
  const { options } = stored(row);
  if (choice.option !== undefined) {
    const shown = optionsShown(options);
    const contact = Number.isInteger(choice.option) ? shown[choice.option - 1] : undefined;
    if (!contact) {
      askAgain(row);
      return { kind: "reply", text: `Option ${choice.option} is not on the list (1 to ${shown.length}). Nothing chosen.`, buttons: [] };
    }
    return chosen(row, contact);
  }
  if (choice.email !== undefined) {
    // Provenance, not wording: the address must be one he typed in this message.
    const email = addressIn(choice.email);
    const typed = email !== undefined && ownText.toLowerCase().includes(email);
    if (!email || !typed) {
      askAgain(row);
      return { kind: "reply", text: `Not chosen: an address is accepted only when ${OWNER_NAME} typed it in this message.`, buttons: [] };
    }
    const index = options.findIndex((option) => option.emails.includes(email));
    return chosen(row, index >= 0 ? options[index]! : typedAddress(row, email));
  }
  const name = choice.name?.trim();
  if (!name) {
    return { kind: "reply", text: "Give option, email, name or drop.", buttons: [] };
  }
  // What he gave may stand alone ("Meera Iyer") or add to the name ("Acme").
  let fuller = name;
  let resolution = await resolveContact(fuller);
  if (resolution.kind === "none") {
    fuller = `${row.query} ${name}`;
    resolution = await resolveContact(fuller);
  }
  if (resolution.kind === "one") {
    return chosen(row, resolution.contact);
  }
  if (resolution.kind === "many") {
    closeContactQuestion(row.id, "dropped");
    const id = openContactQuestion({
      chatId,
      request: row.request,
      query: fuller,
      options: JSON.stringify({ options: resolution.options } satisfies StoredOptions),
      createdAt: new Date().toISOString(),
    });
    const next = getContactQuestion(id)!;
    return { kind: "reply", text: questionText(next), buttons: questionButtons(next) };
  }
  askAgain(row);
  return {
    kind: "reply",
    text: `I still can't find ${displayQuery(fuller)}. What's their email address?`,
    buttons: [],
  };
}

/** The question stays open for his next message: it is asked again, as a new row, so the
 *  end of this turn (settleContactQuestion) does not drop it. */
function askAgain(row: ContactQuestionRecord): void {
  closeContactQuestion(row.id, "dropped");
  openContactQuestion({ chatId: row.chat_id, request: row.request, query: row.query, options: row.options, createdAt: new Date().toISOString() });
}

/** A tap on one of the choices. */
export function pickContactOption(id: number, index: number): ContactAnswer {
  const row = getContactQuestion(id);
  const contact = row ? stored(row).options[index] : undefined;
  if (!row || !contact || row.status !== "open" || row.created_at < since()) {
    return { kind: "reply", text: "That question has expired. Ask me again.", buttons: [] };
  }
  return chosen(row, contact);
}

/** A tap on "Someone else". */
export function dropContactQuestion(id: number): ContactAnswer {
  closeContactQuestion(id, "dropped");
  return { kind: "reply", text: DROPPED_REPLY, buttons: [] };
}
