/**
 * Name-based contact resolution, end to end: the real bot handlers, routing,
 * agent loops, dispatcher, search_emails, resolve_contact and the contact
 * service. Only the model (scripted), Telegram, Gmail and Calendar are
 * stand-ins. Nothing real is read or sent.
 */
import "dotenv/config";
import type { calendar_v3, gmail_v1 } from "googleapis";
import { setToolInterceptorForTests } from "../src/agent.ts";
import { issueGrant, revokeGrant } from "../src/agents/auth.ts";
import { continueTask, delegate } from "../src/agents/engine.ts";
import { specialistFor } from "../src/agents/index.ts";
import { toolOwnership } from "../src/agents/registry.ts";
import { listPausedTasks } from "../src/agents/store.ts";
import { bot } from "../src/bot.ts";
import { resolveRecipient } from "../src/command_recipients.ts";
import {
  optionLabels,
  peopleNamedInQuery,
  rewriteQuery,
  whichQuestion,
  type Contact,
} from "../src/contact_logic.ts";
import { answerContactQuestion, askWhichContact, contactQuestionAsked, openContactQuestionId, type ContactChoice } from "../src/contact_questions.ts";
import {
  clearContactCacheForTests,
  resolveContact,
  setContactCalendarForTests,
} from "../src/contacts.ts";
import { createAccount, createMemory, db } from "../src/db.ts";
import { setGoogleAccountForTests, type LoadedGoogleAccount } from "../src/google/auth.ts";
import { fromClause, senderFilterOf, withoutPlainName, withSender } from "../src/gmail_query.ts";
import { setGmailClientForTests } from "../src/google/mail.ts";
import { setCompleteForTests, type CompleteParams } from "../src/llm.ts";
import { FORWARDED_TOOLS, TOOL_ORDER, tools } from "../src/tools/index.ts";
import { modelReply, nextMessageId } from "./fakes.ts";

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}

if (process.env.AADI_DB_PATH !== ":memory:") {
  throw new Error("test-contact-resolution.ts must run with AADI_DB_PATH=:memory:");
}

const log = console.log;
console.log = () => undefined;
console.error = () => undefined;
console.warn = () => undefined;

const passed: string[] = [];
const CHAT = 1;
const SELF = "vishnu@epicode.com";
const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY);

// ---------------------------------------------------------------------
// The outside world: one work mailbox, one calendar, a few saved records
// ---------------------------------------------------------------------
interface Mail {
  id: string;
  from: string;
  to: string;
  cc?: string;
  subject: string;
  snippet: string;
  at: Date;
  labels?: string[];
  listUnsubscribe?: string;
}

const HARDIK_P = "hardik.singh@pinnacle-systems.com";
const HARDIK_E = "hardik@epicode.com";
const ME = `Vishnu Rajan <${SELF}>`;

const mailbox: Mail[] = [
  { id: "h1", from: `Hardik Singh <${HARDIK_P}>`, to: ME, subject: "Renewal terms", snippet: "Please send the renewal terms by Friday", at: ago(1) },
  { id: "h2", from: `Hardik <${HARDIK_E}>`, to: ME, subject: "Sprint demo", snippet: "Demo is moved to Thursday", at: ago(2) },
  { id: "h0", from: `Hardik Singh <${HARDIK_P}>`, to: ME, subject: "Intro", snippet: "Good to meet you", at: ago(20) },
  { id: "n1", from: "Hardik Digest <news@hardikdigest.com>", to: ME, subject: "Weekly digest", snippet: "Top stories", at: ago(0.5), listUnsubscribe: "<mailto:off@hardikdigest.com>" },
  { id: "p1", from: "Priya Nair <priya@acme.com>", to: ME, subject: "Pilot dates", snippet: "The pilot starts on the 20th", at: ago(3) },
  { id: "m1", from: ME, to: "Meera Iyer <meera@zenith.io>", subject: "Proposal", snippet: "Attached is the proposal", at: ago(5), labels: ["SENT"] },
  { id: "m2", from: "Meera Iyer <meera@zenith.io>", to: ME, subject: "Re: Proposal", snippet: "Looks good, one question", at: ago(4) },
  { id: "z1", from: "Z. Mistry <zm@farpoint.io>", to: ME, subject: "Invoice", snippet: "Invoice attached", at: ago(6) },
  { id: "a1", from: "Arjun Menon <arjun@northwind.co>", to: ME, subject: "Contract", snippet: "Signed copy", at: ago(7) },
  { id: "a2", from: "Arjun Menon <arjun.menon@gmail.com>", to: ME, subject: "From my phone", snippet: "Running late", at: ago(8) },
];

type Check = (mail: Mail) => boolean;

/** Enough of Gmail's query language for what Aadi sends: operators, groups, OR and -negation. */
function tokenize(query: string): string[] {
  const tokens: string[] = [];
  let index = 0;
  while (index < query.length) {
    const char = query[index]!;
    if (/\s/.test(char)) {
      index += 1;
    } else if (char === "(" || char === ")") {
      tokens.push(char);
      index += 1;
    } else {
      let end = index;
      let depth = 0;
      let quoted = false;
      while (end < query.length) {
        const at = query[end]!;
        if (at === '"') {
          quoted = !quoted;
        } else if (!quoted && at === "(" && query[end - 1] === ":") {
          depth += 1;
        } else if (!quoted && at === ")" && depth > 0) {
          depth -= 1;
        } else if (!quoted && depth === 0 && (/\s/.test(at) || at === ")")) {
          break;
        }
        end += 1;
      }
      tokens.push(query.slice(index, end));
      index = end;
    }
  }
  return tokens;
}

function termCheck(term: string): Check {
  const negated = term.startsWith("-");
  const body = negated ? term.slice(1) : term;
  const operator = /^(from|to|cc|bcc):(.*)$/i.exec(body);
  let check: Check;
  if (operator) {
    const field = operator[1]!.toLowerCase() as "from" | "to" | "cc";
    const alternatives = operator[2]!
      .replace(/^[("]+|[)"]+$/g, "")
      .split(/\s+OR\s+/)
      .map((value) => value.toLowerCase().split(/\s+/).filter(Boolean));
    check = (mail) => {
      const header = (mail[field] ?? "").toLowerCase();
      return alternatives.some((words) => words.every((word) => header.includes(word)));
    };
  } else if (/^[a-z_]+:/i.test(body)) {
    check = () => true;
  } else {
    const word = body.replace(/"/g, "").toLowerCase();
    check = (mail) => `${mail.subject} ${mail.snippet}`.toLowerCase().includes(word);
  }
  return negated ? (mail) => !check(mail) : check;
}

function parse(tokens: string[], position: { at: number }): Check {
  const clauses: Check[][] = [];
  let joinNext = false;
  while (position.at < tokens.length && tokens[position.at] !== ")") {
    const token = tokens[position.at]!;
    position.at += 1;
    if (token === "OR") {
      joinNext = true;
      continue;
    }
    let item: Check;
    if (token === "(") {
      item = parse(tokens, position);
      position.at += 1;
    } else {
      item = termCheck(token);
    }
    if (joinNext && clauses.length > 0) {
      clauses.at(-1)!.push(item);
    } else {
      clauses.push([item]);
    }
    joinNext = false;
  }
  return (mail) => clauses.every((clause) => clause.some((check) => check(mail)));
}

const matches = (query: string): Mail[] =>
  mailbox.filter(parse(tokenize(query), { at: 0 })).sort((left, right) => right.at.getTime() - left.at.getTime());

/** Every Gmail query Aadi ran, so a test can see exactly who was searched for. */
let queries: string[] = [];
const searches = () => queries.filter((query) => /^from:/.test(query));

function fakeGmail(mails: readonly Mail[], address: string): gmail_v1.Gmail {
  return {
    users: {
      getProfile: async () => ({ data: { emailAddress: address } }),
      messages: {
        list: async ({ q, maxResults }: { q: string; maxResults?: number }) => {
          queries.push(q);
          const found = mails === mailbox ? matches(q) : [];
          return { data: { messages: found.slice(0, maxResults ?? 100).map((mail) => ({ id: mail.id })) } };
        },
        get: async ({ id }: { id: string }) => {
          const mail = mailbox.find((item) => item.id === id)!;
          return {
            data: {
              id,
              labelIds: mail.labels ?? ["INBOX"],
              internalDate: String(mail.at.getTime()),
              snippet: mail.snippet,
              payload: {
                headers: [
                  { name: "From", value: mail.from },
                  { name: "To", value: mail.to },
                  { name: "Cc", value: mail.cc ?? "" },
                  { name: "Subject", value: mail.subject },
                  { name: "Date", value: mail.at.toUTCString() },
                  ...(mail.listUnsubscribe ? [{ name: "List-Unsubscribe", value: mail.listUnsubscribe }] : []),
                ],
              },
            },
          };
        },
      },
    },
  } as unknown as gmail_v1.Gmail;
}

const events = [
  {
    summary: "Orbit sync",
    start: { dateTime: ago(10).toISOString() },
    attendees: [
      { email: "rohan@orbit.in", displayName: "Rohan Mehta" },
      { email: SELF, displayName: "Vishnu Rajan", self: true },
    ],
  },
  {
    summary: "Pinnacle renewal call",
    start: { dateTime: ago(15).toISOString() },
    attendees: [{ email: HARDIK_P, displayName: "Hardik Singh" }],
  },
];

function fakeCalendar(own: boolean): calendar_v3.Calendar {
  return {
    events: {
      list: async ({ q }: { q?: string }) => {
        const words = (q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
        const items = own
          ? events.filter((event) => {
              const text = `${event.summary} ${event.attendees.map((who) => `${who.displayName} ${who.email}`).join(" ")}`.toLowerCase();
              return words.every((word) => text.includes(word));
            })
          : [];
        return { data: { items } };
      },
    },
  } as unknown as calendar_v3.Calendar;
}

const account = (id: "work" | "personal"): LoadedGoogleAccount =>
  ({ id, tag: id, label: id, tokenPath: "", client: {} }) as unknown as LoadedGoogleAccount;
const work = account("work");
const personal = account("personal");
setGoogleAccountForTests((id) => (id === "work" ? work : personal));
setGmailClientForTests((which) =>
  which.id === "work" ? fakeGmail(mailbox, SELF) : fakeGmail([], "vishnu.personal@gmail.com"),
);
setContactCalendarForTests((which) => fakeCalendar(which.id === "work"));

// Relationship record: the account knows Hardik's full name and whose domain this is.
createAccount({
  name: "Pinnacle",
  emailDomains: JSON.stringify(["pinnacle-systems.com"]),
  people: JSON.stringify(["Hardik Singh"]),
});
// Known contacts: a follow-up prospect, and an address Vishnu told Aadi himself.
db.prepare(
  `INSERT INTO sales_sequences (thread_id, prospect_email, prospect_domain, prospect_key, prospect_name,
     prospect_company, original_message_id, original_sent_at, status)
   VALUES ('t-anita', 'anita@lumen.co', 'lumen.co', 'anita@lumen.co', 'Anita Rao', 'Lumen', 'm-anita', ?, 'stopped')`,
).run(ago(9).toISOString());
createMemory({ content: "Kabir's email is ks@helio.dev.", category: "person", tag: "work", source: "explicit" });
// Something Aadi read, not something he said: it must not make a contact.
createMemory({ content: "Dev's email is dev@elsewhere.example.", category: "person", tag: "work", source: "auto" });

const forget = () => {
  db.prepare("DELETE FROM contact_choices").run();
  db.prepare("DELETE FROM canonical_contacts").run();
  db.prepare("UPDATE contact_questions SET status = 'dropped' WHERE status = 'open'").run();
};
const emailsOf = (contact: Contact) => contact.emails.join(",");

const HARDIK_QUESTION = "Which Hardik are you referring to?\n- Hardik Singh, Pinnacle\n- Hardik, Epicode";
const hasOpenContactQuestion = (chatId: number) => openContactQuestionId(chatId) !== undefined;
/** Aadi's reading of his answer to its open question, as the model's structured tool call. */
const answer = (input: ContactChoice): Step => ({ tools: [{ name: "answer_contact_question", input }] });

// =====================================================================
// 1. The service: unique names, full names, capitals and spaces
// =====================================================================
for (const query of ["Priya", "priya", "  PRIYA  ", "Priya Nair", "priya   NAIR", "nair priya"]) {
  const found = await resolveContact(query);
  assert(found.kind === "one" && emailsOf(found.contact) === "priya@acme.com", `"${query}" is Priya Nair (${found.kind})`);
}
passed.push('unique name: "Priya", "  PRIYA  ", "Priya Nair" and "priya   NAIR" all resolve to priya@acme.com');

const meera = await resolveContact("meera");
assert(meera.kind === "one" && emailsOf(meera.contact) === "meera@zenith.io", "someone he only wrote to is found from sent mail");
const rohan = await resolveContact("Rohan");
assert(
  rohan.kind === "one" && emailsOf(rohan.contact) === "rohan@orbit.in" && rohan.contact.sources.join() === "calendar" && rohan.contact.company === "Orbit",
  "a calendar attendee with no mail is found",
);
const anita = await resolveContact("anita");
assert(anita.kind === "one" && emailsOf(anita.contact) === "anita@lumen.co" && anita.contact.sources.includes("known"), "a follow-up prospect is a known contact");
const kabir = await resolveContact("Kabir");
assert(kabir.kind === "one" && emailsOf(kabir.contact) === "ks@helio.dev", "an address Vishnu told Aadi is a known contact");
assert((await resolveContact("Dev")).kind === "none", "an address from an automatic memory is not");
assert((await resolveContact("Vishnu")).kind === "none", "Vishnu himself is never a match");
passed.push("sources: Gmail (received and sent), calendar attendees, sequence prospects and his own memories each resolve a name; automatic memories and his own address don't");

const arjun = await resolveContact("Arjun");
assert(
  arjun.kind === "one" && emailsOf(arjun.contact) === "arjun@northwind.co,arjun.menon@gmail.com",
  `one person with a work and a personal address is one match (${JSON.stringify(arjun)})`,
);
passed.push("same full name on a company and a personal address is one person with both addresses, not a question");

// =====================================================================
// 2. Duplicate names are never narrowed
// =====================================================================
const hardik = await resolveContact("Hardik");
assert(hardik.kind === "many" && hardik.options.length === 2, `two Hardiks (${JSON.stringify(hardik)})`);
if (hardik.kind !== "many") {
  throw new Error("unreachable");
}
assert(optionLabels(hardik.options).join(" | ") === "Hardik Singh, Pinnacle | Hardik, Epicode", `labels: ${optionLabels(hardik.options).join(" | ")}`);
assert(whichQuestion("hardik", hardik.options) === HARDIK_QUESTION, "the question lists both");
assert(!hardik.options.some((option) => option.emails.includes("news@hardikdigest.com")), "a newsletter sender is not a person");
assert(
  hardik.options[0]!.sources.includes("relationship") && hardik.options[0]!.sources.includes("calendar") && hardik.options[0]!.sources.includes("gmail"),
  "Hardik Singh is known from mail, the calendar and the Pinnacle account record",
);
passed.push('duplicate name: "Hardik" is two people (Hardik Singh, Pinnacle / Hardik, Epicode); the newsletter "Hardik Digest" is not one of them');

for (const [query, email] of [
  ["Hardik Singh", HARDIK_P],
  ["hardik  SINGH", HARDIK_P],
  ["Hardik from Pinnacle", HARDIK_P],
  ["Hardik at Epicode", HARDIK_E],
  [HARDIK_E, HARDIK_E],
] as const) {
  const found = await resolveContact(query);
  assert(found.kind === "one" && emailsOf(found.contact) === email, `"${query}" is ${email} (${JSON.stringify(found)})`);
}
passed.push('full name: "Hardik Singh", "hardik  SINGH" and "Hardik from Pinnacle" pick out one of the two; "Hardik at Epicode" the other');

const company = await resolveContact("Pinnacle");
assert(company.kind === "none" && company.company === "Pinnacle", "a company name is not a person");
const nobody = await resolveContact("Zubin");
assert(nobody.kind === "none" && !nobody.company, "an unknown name matches nobody");
passed.push('unknown: "Zubin" matches nobody; "Pinnacle" is recognised as a company, not a person');

// =====================================================================
// 3. Reading an answer: exactly one, or nothing
// =====================================================================
// The model reads his answer; code checks its structured choice against the open question.
const openHardik = () =>
  askWhichContact({ confirmation: { chatId: CHAT }, userText: "Find the latest email from Hardik" }, "Hardik", hardik as never);
const choose = async (choice: ContactChoice, ownText = "") => {
  forget();
  openHardik();
  const result = await answerContactQuestion(CHAT, choice, ownText);
  return result.kind === "resume" ? /Vishnu chose: ([^\]]+?)\. Carry/.exec(result.note)?.[1] ?? "resume" : result.text;
};
assert((await choose({ option: 1 })).includes(HARDIK_P) && (await choose({ option: 2 })).includes(HARDIK_E), "option numbers pick from the list as shown");
assert((await choose({ name: "Hardik Singh" })).includes(HARDIK_P), "a fuller name he gave picks exactly one");
assert((await choose({ email: HARDIK_E }, `it's ${HARDIK_E}`)).includes(HARDIK_E), "an address he typed in this message");
const untyped = await choose({ email: HARDIK_E }, "the Epicode one");
assert(/accepted only when Vishnu typed it/.test(untyped) && hasOpenContactQuestion(CHAT), "an address he did not type is refused, and the question stays open");
const outOfRange = await choose({ option: 3 });
assert(/not on the list/.test(outOfRange) && hasOpenContactQuestion(CHAT), "an option not on the list chooses nobody, and the question stays open");
const both = await choose({ name: "Hardik" });
assert(both.startsWith("Which Hardik") && hasOpenContactQuestion(CHAT), "a name that fits both settles nothing; asked again");
const dropAnswer = await choose({ drop: true });
assert(!hasOpenContactQuestion(CHAT) && dropAnswer.length > 0, "drop closes it");
forget();
passed.push("answers: option numbers, a fuller name, or an address he typed pick exactly one; a name that fits both, an untyped address or a wrong number picks nobody and keeps the question open");

const named = peopleNamedInQuery('from:hardik to:"priya nair" cc:(meera iyer) -from:bob from:x@y.com from:pinnacle.com from:me from:(a OR b) from:support is:unread');
assert(named.map((item) => `${item.operator}:${item.name}`).join("|") === "from:hardik|to:priya nair|cc:meera iyer", `names in a query: ${JSON.stringify(named)}`);
assert(
  rewriteQuery("from:arjun newer_than:7d", [{ named: peopleNamedInQuery("from:arjun newer_than:7d")[0]!, contact: (arjun as { contact: Contact }).contact }]) ===
    "from:(arjun@northwind.co OR arjun.menon@gmail.com) newer_than:7d",
  "a name is swapped for the person's addresses",
);

// =====================================================================
// The bot, as Vishnu sees it
// =====================================================================
interface Sent {
  text: string;
  buttons: Array<{ text: string; data: string }>;
}
const chat: Sent[] = [];
bot.api.config.use(async (_prev, method, payload) => {
  if (method === "getMe") {
    return { ok: true, result: { id: 999, is_bot: true, first_name: "Aadi", username: "aadi_test_bot" } } as never;
  }
  if (method === "sendMessage") {
    const { text, reply_markup: markup } = payload as {
      text: string;
      reply_markup?: { inline_keyboard?: Array<Array<{ text: string; callback_data: string }>> };
    };
    chat.push({
      text,
      buttons: (markup?.inline_keyboard ?? []).flat().map((button) => ({ text: button.text, data: button.callback_data })),
    });
    return { ok: true, result: { message_id: nextMessageId(), date: 0, chat: { id: CHAT, type: "private" }, text } } as never;
  }
  return { ok: true, result: true } as never;
});
await bot.init();

type Step = { text?: string; tools?: Array<{ name: string; input?: unknown }> };
let script: Step[] = [];
let modelCalls: CompleteParams[] = [];
let extraction: Record<string, unknown> = {};
setCompleteForTests(async (params) => {
  if (params.jsonSchema) {
    return modelReply({ text: JSON.stringify(extraction) });
  }
  if (params.tools.length === 0) {
    return modelReply({ text: '{"facts":[]}' });
  }
  // The loop keeps adding to the same array, so keep what this call was given.
  modelCalls.push({ ...params, messages: [...params.messages] });
  const next = script.shift();
  if (!next) {
    throw new Error("the model was called more times than the test scripted");
  }
  return modelReply(next);
});

const bodies: Record<string, string> = {
  h1: "From: Hardik Singh\nPlease send the renewal terms by Friday.",
  h2: "From: Hardik\nThe sprint demo is moved to Thursday.",
  p1: "From: Priya Nair\nThe pilot starts on the 20th.",
  m2: "From: Meera Iyer\nLooks good, one question on pricing.",
  z1: "From: Z. Mistry\nInvoice attached.",
};
let toolsRun: string[] = [];
let stubSearch: ((query: string) => string) | undefined;
setToolInterceptorForTests((call) => {
  toolsRun.push(call.name);
  const input = call.input as Record<string, unknown>;
  if (call.name === "read_email") {
    return bodies[String(input.id)] ?? "Not found.";
  }
  if (call.name === "list_events") {
    return "1. [work] Orbit sync\nAccount: work\nStart: 2026-11-03T15:00:00+05:30\nAttendees: Rohan Mehta <rohan@orbit.in>";
  }
  if (call.name === "add_task") {
    return "Task added (work).";
  }
  if (call.name === "get_current_time") {
    return "Friday, 13 November 2026 at 11:00:00 am IST";
  }
  if (call.name === "search_emails" && stubSearch) {
    return stubSearch(String(input.query));
  }
  return undefined;
});

function reset(steps: Step[]): void {
  script = steps;
  modelCalls = [];
  toolsRun = [];
  queries = [];
}

async function say(text: string, steps: Step[] = []): Promise<Sent[]> {
  reset(steps);
  const before = chat.length;
  const messageId = nextMessageId();
  await bot.handleUpdate({
    update_id: messageId,
    message: {
      message_id: messageId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: CHAT, type: "private", first_name: "Vishnu" },
      from: { id: CHAT, is_bot: false, first_name: "Vishnu" },
      text,
    },
  } as never);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert(script.length === 0, `the model made every scripted call (${script.length} left) for "${text}": ${chat.slice(before).map((item) => item.text).join(" / ")}`);
  return chat.slice(before);
}

async function tap(data: string, steps: Step[] = []): Promise<Sent[]> {
  reset(steps);
  const before = chat.length;
  const id = nextMessageId();
  await bot.handleUpdate({
    update_id: id,
    callback_query: {
      id: String(id),
      chat_instance: "test",
      from: { id: CHAT, is_bot: false, first_name: "Vishnu" },
      message: { message_id: nextMessageId(), date: 0, chat: { id: CHAT, type: "private", first_name: "Vishnu" }, text: "question" },
      data,
    },
  } as never);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert(script.length === 0, `the model made every scripted call (${script.length} left) after the tap`);
  return chat.slice(before);
}

const search = (query: string): Step => ({ tools: [{ name: "search_emails", input: { query, account: "work" } }] });
const read = (id: string): Step => ({ tools: [{ name: "read_email", input: { id, account: "work" } }] });
const texts = (sent: Sent[]) => sent.map((item) => item.text).join(" / ");

// =====================================================================
// 4. One match: resolved and carried out, and "sent" in a summary is fine
// =====================================================================
const PRIYA_SUMMARY = "Priya's latest email was sent on Tuesday. She says the pilot starts on the 20th.";
const unique = await say("Find the latest email from Priya and summarise it", [search("from:priya"), read("p1"), { text: PRIYA_SUMMARY }]);
assert(unique.length === 1 && unique[0]!.text === PRIYA_SUMMARY, `the summary is the reply (${texts(unique)})`);
assert(searches().join("|") === "from:(priya@acme.com)", `the search ran on her address (${searches().join("|")})`);
assert(!hasOpenContactQuestion(CHAT) && unique[0]!.buttons.length === 0, "nothing was asked");
assert(modelCalls.length === 3, `no retry was forced (${modelCalls.length} model calls)`);
passed.push('unique: "Find the latest email from Priya and summarise it" searched from:(priya@acme.com) and answered in one go');
passed.push('read-only summary: a reply saying her email "was sent on Tuesday" is delivered as written');

// =====================================================================
// 5. Two matches: asked, with the request kept
// =====================================================================
const ASK = "Find the latest email from Hardik and summarise it";
const asked = await say(ASK, [search("from:hardik")]);
assert(asked.length === 1 && asked[0]!.text === HARDIK_QUESTION, `Aadi asks which Hardik (${texts(asked)})`);
assert(
  asked[0]!.buttons.map((button) => button.text).join("|") === "Hardik Singh, Pinnacle|Hardik, Epicode|Someone else",
  `the choices are buttons too (${asked[0]!.buttons.map((button) => button.text).join("|")})`,
);
assert(modelCalls.length === 1, `the turn ended on the question (${modelCalls.length} model calls)`);
assert(searches().length === 0 && !toolsRun.includes("read_email"), "no mail was searched or read for either Hardik");
assert(hasOpenContactQuestion(CHAT), "the question is waiting for him");
passed.push(`duplicate: "${ASK}" ends the turn with "Which Hardik are you referring to?" and both choices; nothing was searched or read`);

// "Hardik" fits both, so it settles nothing and nobody is picked.
const vague = await say("Hardik", [answer({ name: "Hardik" })]);
assert(vague.length === 1 && vague[0]!.text.includes(HARDIK_QUESTION) && vague[0]!.buttons.length === 3, `asked again, with the buttons (${texts(vague)})`);
assert(searches().length === 0 && hasOpenContactQuestion(CHAT), "still nothing searched, and the question stays open");
passed.push('never the first: answering "Hardik" (fits both) asks again and searches nothing');

// =====================================================================
// 6. His answer completes the original request
// =====================================================================
const HARDIK_SUMMARY = "Hardik Singh's latest email asks for the renewal terms by Friday.";
const answered = await say("Pinnacle", [answer({ option: 1 }), search("from:hardik"), read("h1"), { text: HARDIK_SUMMARY }]);
assert(answered.length === 1 && answered[0]!.text === HARDIK_SUMMARY, `the summary follows the answer (${texts(answered)})`);
assert(searches().join("|") === `from:(${HARDIK_P})`, `only Hardik Singh's mail was searched (${searches().join("|")})`);
const questionInContext = JSON.stringify(modelCalls[0]!.system);
assert(questionInContext.includes("Your open question from the previous turn") && questionInContext.includes("1. Hardik Singh"), "the open question and its options are in the model's context");
const answerResult = JSON.stringify(modelCalls[1]!.messages.at(-1));
assert(
  answerResult.includes(ASK) && answerResult.includes(`Vishnu chose: Hardik Singh <${HARDIK_P}>, Pinnacle`),
  `the model gets his original request and who he chose (${answerResult.slice(0, 300)})`,
);
assert(!hasOpenContactQuestion(CHAT), "the question is closed");
passed.push('follow-up: after "Pinnacle" Aadi re-ran his original request, searched from:(hardik.singh@pinnacle-systems.com) and summarised it, with no repeat from him');

// His choice of who to read is not a choice of who gets mail: the send path still sees two.
const recipient = await resolveRecipient({ gmail: fakeGmail(mailbox, SELF), query: "Hardik", selfAddresses: new Set([SELF]) });
assert(recipient.kind === "many", `the send gate's own lookup is unchanged (${recipient.kind})`);
passed.push("authorization: choosing which Hardik to read does not choose a recipient; the send path's own lookup still finds two and asks");

// The same question by tap, for the other Hardik.
forget();
const again = await say(ASK, [search("from:hardik")]);
const epicodeButton = again[0]!.buttons.find((button) => button.text === "Hardik, Epicode")!;
const EPICODE_SUMMARY = "Hardik says the sprint demo is moved to Thursday.";
const tapped = await tap(epicodeButton.data, [search("from:hardik"), read("h2"), { text: EPICODE_SUMMARY }]);
assert(tapped.length === 1 && tapped[0]!.text === EPICODE_SUMMARY, `the tap completes the request (${texts(tapped)})`);
assert(searches().join("|") === `from:(${HARDIK_E})`, `the other Hardik's mail was searched (${searches().join("|")})`);
const twice = await tap(epicodeButton.data);
assert(twice.length === 1 && /expired/.test(twice[0]!.text) && modelCalls.length === 0, "a second tap does nothing");
passed.push('follow-up by tap: tapping "Hardik, Epicode" re-ran the request for hardik@epicode.com; a second tap does nothing');

// A new request that happens to name one of them is a new request, not an answer.
forget();
await say(ASK, [search("from:hardik")]);
const newRequest = await say("draft a note to Hardik Singh about pricing", [{ text: "What should the note say?" }]);
assert(newRequest.length === 1 && newRequest[0]!.text === "What should the note say?" && searches().length === 0, `a new request is not taken as an answer (${texts(newRequest)})`);
assert(!hasOpenContactQuestion(CHAT), "and the old question is dropped");

// A message that isn't an answer drops the question and is handled normally.
forget();
await say(ASK, [search("from:hardik")]);
const other = await say("what is 2 plus 2", [{ text: "4." }]);
assert(other.length === 1 && other[0]!.text === "4." && !hasOpenContactQuestion(CHAT), `an unrelated message is answered and the question dropped (${texts(other)})`);
passed.push("unrelated reply: a message that isn't an answer is handled as a new message and nobody is picked");

// =====================================================================
// 7. Nobody matches: ask for an address or more detail
// =====================================================================
forget();
const ZUBIN_ASK = "Find the latest email from Zubin and summarise it";
const unknown = await say(ZUBIN_ASK, [search("from:zubin")]);
assert(
  unknown.length === 1 &&
    unknown[0]!.text ===
      "I couldn't find anyone called Zubin in your contacts, Gmail, calendar or accounts. What's their email address, or their full name or company?",
  `Aadi asks for an address or more detail (${texts(unknown)})`,
);
assert(unknown[0]!.buttons.length === 0 && modelCalls.length === 1, "one question, no guesses");
const ZUBIN_SUMMARY = "Z. Mistry's latest email has the invoice attached.";
const gaveAddress = await say("zm@farpoint.io", [answer({ email: "zm@farpoint.io" }), search("from:zubin"), read("z1"), { text: ZUBIN_SUMMARY }]);
assert(gaveAddress.length === 1 && gaveAddress[0]!.text === ZUBIN_SUMMARY, `the address completes the request (${texts(gaveAddress)})`);
assert(searches().join("|") === "from:(zm@farpoint.io)", `searched the address he gave (${searches().join("|")})`);
passed.push('unknown: "Zubin" → Aadi asks for an email address or full name/company; "zm@farpoint.io" completes the original request');

forget();
await say("Find the latest email from Mira and summarise it", [search("from:mira")]);
const MEERA_SUMMARY = "Meera says it looks good and has one question on pricing.";
const gaveName = await say("Meera Iyer", [answer({ name: "Meera Iyer" }), search("from:mira"), read("m2"), { text: MEERA_SUMMARY }]);
assert(gaveName.length === 1 && gaveName[0]!.text === MEERA_SUMMARY && searches().join("|") === "from:(meera@zenith.io)", `a fuller name completes it (${texts(gaveName)} ${searches().join("|")})`);
forget();
await say(ZUBIN_ASK, [search("from:zubin")]);
const stillNot = await say("Farpoint Labs", [answer({ name: "Farpoint Labs" })]);
assert(stillNot.length === 1 && /email address/.test(stillNot[0]!.text) && hasOpenContactQuestion(CHAT), `more detail that still matches nobody asks again for the address, and the question stays open (${texts(stillNot)})`);
const dropped = await say("never mind", [answer({ drop: true }), { text: "OK, leaving that." }]);
assert(dropped.length === 1 && /leaving that/.test(dropped[0]!.text) && !hasOpenContactQuestion(CHAT), "he can drop it");
passed.push('unknown, more detail: "Meera Iyer" for "Mira" completes the request; detail that still matches nobody asks for the address; "never mind" drops it');

// A sender that is not a person (a newsletter, a company) is searched as written.
forget();
const digest = await say("any email from pinnacle this week?", [search("from:pinnacle newer_than:7d"), { text: "One from Hardik Singh about renewal terms." }]);
assert(digest[0]!.text === "One from Hardik Singh about renewal terms." && searches().join("|") === "from:pinnacle newer_than:7d", `a company search is left as written (${searches().join("|")})`);
passed.push('company: "from:pinnacle" is searched as written, with no question');

// =====================================================================
// 8. One service for Email, Calendar and Sales
// =====================================================================
for (const id of ["email", "calendar", "sales"]) {
  assert(specialistFor(id)!.toolNames().includes("resolve_contact"), `the ${id} agent has resolve_contact`);
}
assert(toolOwnership("resolve_contact")?.owner === "aadi" && toolOwnership("resolve_contact")?.effect === "read", "it is a shared read tool");
assert(TOOL_ORDER.indexOf("list_documents") < TOOL_ORDER.indexOf("show_panel") && !(FORWARDED_TOOLS as readonly string[]).includes("resolve_contact"), "the earlier tool list is unchanged; the tools that replaced slash commands come after it");

forget();
const met = await say("When did I last meet Rohan?", [
  { tools: [{ name: "resolve_contact", input: { name: "Rohan" } }] },
  { tools: [{ name: "list_events", input: { start_date: "2026-10-01", end_date: "2026-11-13" } }] },
  { text: "You last met Rohan Mehta of Orbit on 3 November." },
]);
assert(met.at(-1)!.text === "You last met Rohan Mehta of Orbit on 3 November.", `the Calendar Agent answers (${texts(met)})`);
const resolvedFor = JSON.stringify(modelCalls[1]!.messages.at(-1));
assert(/One match for .*Rohan Mehta <rohan@orbit\.in>, Orbit/.test(resolvedFor), `resolve_contact told it who Rohan is (${resolvedFor.slice(0, 200)})`);
assert((db.prepare("SELECT COUNT(*) AS n FROM canonical_contacts").get() as { n: number }).n === 0, "and looking Rohan up saved no contact");

const whoCalendar = await say("When did I last meet Hardik?", [{ tools: [{ name: "resolve_contact", input: { name: "Hardik" } }] }]);
assert(whoCalendar.length === 1 && whoCalendar[0]!.text === HARDIK_QUESTION && !toolsRun.includes("list_events"), `the Calendar Agent asks too (${texts(whoCalendar)})`);
forget();
const whoSales = await say("where are we with Hardik's account?", [{ tools: [{ name: "resolve_contact", input: { name: "Hardik" } }] }]);
assert(whoSales.length === 1 && whoSales[0]!.text === HARDIK_QUESTION, `and so does an account question (${texts(whoSales)})`);
passed.push("reusable: resolve_contact is shared by the Email, Calendar and Sales agents; a calendar and an account question about Hardik get the same question");

// Through Aadi's own loop: a delegated goal that hits two Hardiks ends the whole turn on the question.
forget();
const viaAadi = await say("Ask the email agent to find the latest email from Hardik, and add a task to chase him", [
  {
    tools: [
      {
        name: "delegate_tasks",
        input: {
          title: "Hardik's email",
          owner_request: "Ask the email agent to find the latest email from Hardik",
          tasks: [{ key: "mail", agent: "email", capability: "goal", input: { goal: "Find the latest email from Hardik and summarise it" } }],
        },
      },
    ],
  },
  search("from:hardik"),
]);
assert(viaAadi.length === 1 && viaAadi[0]!.text === HARDIK_QUESTION && viaAadi[0]!.buttons.length === 3, `a delegated task asks the same way (${texts(viaAadi)})`);
assert(listPausedTasks(CHAT).length === 0 && !toolsRun.includes("add_task"), "nothing is left paused and nothing else was done");
const DONE = "Hardik Singh wants the renewal terms by Friday. Task added.";
const viaAadiAnswered = await say("Hardik Singh", [
  answer({ name: "Hardik Singh" }),
  search("from:hardik"),
  read("h1"),
  { tools: [{ name: "add_task", input: { title: "Chase Hardik Singh on renewal terms", tag: "work" } }] },
  { text: DONE },
]);
assert(viaAadiAnswered.at(-1)!.text === DONE && searches().join("|") === `from:(${HARDIK_P})`, `his answer completes both parts (${texts(viaAadiAnswered)})`);
passed.push("delegated: a goal Aadi handed to the Email Agent ends the turn on the same question, leaves no paused task, and the answer completes the whole request");

// A capability that runs as a task pauses the task instead, and resumes with his answer.
forget();
extraction = { confirmed_time: null, summary: "The demo is moved to Thursday." };
let taskQueries: string[] = [];
stubSearch = (query) => {
  taskQueries.push(query);
  return JSON.stringify([{ id: "h2", account: "work", from: `Hardik <${HARDIK_E}>`, subject: "Sprint demo", date: ago(2).toUTCString(), snippet: "Demo is moved" }]);
};
const grant = issueGrant({ source: "owner_chat", confirmation: { chatId: CHAT, messageId: nextMessageId() }, ownerText: "did Hardik reply about the demo?" });
const paused = await delegate({ agentId: "email", capability: "check_reply", input: { person: "Hardik" }, chatId: CHAT, grant });
assert(paused.state === "input-required" && paused.inputRequired?.question.startsWith(HARDIK_QUESTION) === true, `check_reply pauses on two Hardiks (${paused.state})`);
assert(taskQueries.length === 0, "and searches nothing until he answers");
// Aadi fills the task's fields from its reading of his answer ("Epicode" → option 2).
const resumed = await continueTask(paused.taskId, { option: 2 }, grant);
assert(resumed?.state === "completed" && resumed.output?.replied === true, `it resumes with his answer (${resumed?.state})`);
assert(taskQueries[0] === `from:(${HARDIK_E}) newer_than:7d`, `and checks only that Hardik (${taskQueries[0]})`);
// Only a list that came back empty is "no reply"; anything else is unknown, and says so.
const replyScope = { gmail_query: "from:(priya@acme.com) newer_than:7d", mailboxes: ["work"], max_per_mailbox: 5 };
stubSearch = () => JSON.stringify({ search: replyScope, result: "No emails matched this search.", emails: [] });
const noReply = await delegate({ agentId: "email", capability: "check_reply", input: { person: "Priya" }, chatId: CHAT, grant });
assert(
  noReply.state === "completed" && noReply.output?.replied === false && /priya@acme\.com/.test(noReply.text ?? "") &&
    JSON.stringify(noReply.output.search_scope).includes('"searched_as":"one_contact"'),
  `an empty search is no reply, with its scope (${JSON.stringify(noReply)})`,
);
for (const bad of ["Not looked up: nobody was found.", "Tool failed: Gmail unavailable", "", '[{"id":', '{"emails":"x"}', '[{"subject":"no id"}]']) {
  stubSearch = () => bad;
  const unknownReply = await delegate({ agentId: "email", capability: "check_reply", input: { person: "Priya" }, chatId: CHAT, grant });
  assert(unknownReply.state === "failed" && unknownReply.output?.replied === undefined && !/No reply/.test(unknownReply.text ?? ""), `a search that gave no list is not "no reply" (${bad}: ${unknownReply.state})`);
}
passed.push("check_reply: an empty search is no reply with its scope; a refused, failed or unreadable one is reported as not checked");
revokeGrant(grant.ref);
stubSearch = undefined;
taskQueries = [];
passed.push('workflow: check_reply for "Hardik" pauses the task with the same question and, on option 2 (Epicode), checks from:(hardik@epicode.com) only');

// =====================================================================
// 8b. Companies and brands, the scope of a search, and saving nothing
// =====================================================================
forget();
const savedContacts = () => (db.prepare("SELECT COUNT(*) AS n FROM canonical_contacts").get() as { n: number }).n;
interface Scoped {
  search: { gmail_query: string; mailboxes: string[]; names?: Array<{ name: string; searched_as: string; addresses?: string[]; closest_contact?: string }> };
  emails: Array<{ id: string }>;
}
const scoped = async (input: Record<string, unknown>): Promise<Scoped> =>
  JSON.parse(await tools.search_emails!.handler({ account: "work", ...input }, { iteration: 1, calledTools: ["search_emails"] })) as Scoped;
const idsOf = (found: Scoped) => found.emails.map((email) => email.id).sort().join(",");
// A brand with one billing mailbox under its display name, and shop mail from a bulk sender.
mailbox.push(
  { id: "b1", from: "Solstice Cloud Services <invoicing@scs.example>", to: ME, subject: "Invoice", snippet: "Your invoice", at: ago(30) },
  { id: "b2", from: "Solstice Shop <shipment@solstice.example>", to: ME, subject: "Shipped", snippet: "On its way", at: ago(1), listUnsubscribe: "<mailto:off@solstice.example>" },
);
clearContactCacheForTests();
const brand = await scoped({ query: "from:solstice" });
assert(brand.search.gmail_query === "from:solstice" && idsOf(brand) === "b1,b2", `a brand is not narrowed to its billing mailbox (${JSON.stringify(brand.search)})`);
assert(brand.search.names![0]!.searched_as === "as_written" && brand.search.mailboxes.join() === "work", "the scope says so, with the mailbox searched");
// The same with the contact an earlier release saved under the brand's name.
db.prepare(
  `INSERT INTO canonical_contacts (name_key, display_name, emails_json, company, aliases_json, sources_json, confirmed, updated_at)
   VALUES ('cloud services solstice', 'Solstice Cloud Services', '["invoicing@scs.example"]', 'Scs', '["solstice"]', '["gmail"]', 0, ?)`,
).run(new Date().toISOString());
assert(idsOf(await scoped({ query: "from:solstice" })) === "b1,b2", "a contact saved earlier under the brand's name does not narrow it either");
forget();
const person = await scoped({ query: "from:priya" });
assert(person.search.gmail_query === "from:(priya@acme.com)" && person.search.names![0]!.addresses!.join() === "priya@acme.com", "a person still becomes their address, and the scope shows it");
const listed = await scoped({ query: "from:priya", organizations: ["Priya"] });
assert(listed.search.gmail_query === "from:priya", "a name listed in organizations is searched as written");
const empty = await tools.search_emails!.handler({ query: "from:priya subject:nothinglikethis", account: "work" }, { iteration: 1, calledTools: ["search_emails"] });
const emptyResult = JSON.parse(empty) as Scoped;
assert(emptyResult.emails.length === 0 && emptyResult.search.gmail_query.includes("priya@acme.com"), "an empty result is an empty list that states its scope");
// A brand one or two letters from a saved person, with no mail of its own: similar is not the same.
const insertContact = (key: string, display: string, email: string, alias: string, confirmed: number) =>
  db.prepare(
    `INSERT INTO canonical_contacts (name_key, display_name, emails_json, company, aliases_json, sources_json, confirmed, updated_at)
     VALUES (?, ?, ?, NULL, ?, '["gmail"]', ?, ?)`,
  ).run(key, display, JSON.stringify([email]), JSON.stringify([alias]), confirmed, new Date().toISOString());
for (const [alias, confirmed] of [["priya", 0], ["priyo", 1]] as const) {
  forget();
  insertContact("nair priya", "Priya Nair", "priya@acme.com", alias, confirmed);
  const near = await scoped({ query: "from:priyo" });
  assert(
    near.search.gmail_query === "from:priyo" && near.emails.length === 0 && /priya@acme\.com/.test(near.search.names![0]!.closest_contact ?? ""),
    `a similar spelling does not narrow the search, only names the closest contact (${JSON.stringify(near.search)})`,
  );
}
forget();
assert(savedContacts() === 0, `a search saves no contact (${savedContacts()})`);
mailbox.splice(-2);
clearContactCacheForTests();
passed.push("companies: a brand is searched as written, a person by address; every result states its scope; no search saves a contact");

// =====================================================================
// 8c. Who sent it, or what it says: the sender argument and what a result states
// =====================================================================
forget();
for (const [query, filter] of [
  ["newer_than:7d Solstice India", "none"],
  ["from:solstice newer_than:7d", "applied"],
  ["from:(a@x.com OR b@x.com) invoice", "applied"],
  ["from:a@x.com OR from:b@x.com newer_than:7d", "applied"],
  ["(from:a@x.com OR from:b@x.com) (invoice OR receipt)", "applied"],
  ["{from:a@x.com from:b@x.com}", "applied"],
  ["from:hardik OR to:hardik", "partial"],
  ["{from:a@x.com subject:invoice}", "partial"],
  ["is:sent -from:epicode.in", "none"],
  ["-(from:a@x.com) invoice", "none"],
  ['"reply from: the bank"', "none"],
] as const) {
  assert(senderFilterOf(query) === filter, `${query}: ${senderFilterOf(query)}, expected ${filter}`);
}
assert(fromClause('Solstice "India" OR (x)') === "from:(Solstice India or x)" && fromClause("  -(  ") === "" && fromClause("a@x.com, b@x.com") === "from:(a@x.com OR b@x.com)", "a name never brings Gmail syntax with it");
for (const [query, rest] of [
  ['newer_than:7d Solstice India subject:"Solstice India"', 'newer_than:7d subject:"Solstice India"'],
  ["Solstice India", ""],
  // Conditions, not a repeat of the name: kept exactly.
  ['"Solstice India"', '"Solstice India"'],
  ['"the great  Solstice India sale"', '"the great  Solstice India sale"'],
  ["subject:(new Solstice India store)", "subject:(new Solstice India store)"],
  ["subject: Solstice India", "subject: Solstice India"],
  ["to:(the Solstice India team) refund", "to:(the Solstice India team) refund"],
  ["{refund Solstice India}", "{refund Solstice India}"],
  ["Solstice India OR refund", "Solstice India OR refund"],
  ["refund | Solstice India", "refund | Solstice India"],
  ["-Solstice India", "-Solstice India"],
  ['"an open quote Solstice India', '"an open quote Solstice India'],
] as const) {
  assert(withoutPlainName(query, "solstice india") === rest, `${query}: ${withoutPlainName(query, "solstice india")}`);
}
assert(
  withSender("from:a", "invoice OR receipt") === "from:a (invoice OR receipt)" && withSender("from:a", 'to:(b OR c) "x | y"') === 'from:a to:(b OR c) "x | y"' &&
    withSender("", "a OR b") === "a OR b" && withSender("from:a", "") === "from:a",
  "an OR in the conditions never makes the sender an alternative, and a query without a sender is left alone",
);
interface Checked extends Scoped {
  search: Scoped["search"] & { sender_filter: string; unused_arguments?: Array<{ argument: string; value?: string }> };
  candidate_senders?: {
    sample_only: boolean;
    note: string;
    searched?: string[];
    more_emails_not_read?: string[];
    words_not_tried?: string[];
    repeated_name_left_out?: string;
    senders?: Array<{ from: string; matched_words: string[]; emails_seen: number }>;
  };
}
const checked = async (input: Record<string, unknown>): Promise<Checked> => (await scoped(input)) as Checked;
// A shop that signs as "Solstice.in", a stranger who shares the other word, and a bank alert that mentions the shop.
mailbox.push(
  { id: "s1", from: "Solstice.in <ship@solstice.example>", to: ME, subject: "Shipped", snippet: "On its way", at: ago(1) },
  { id: "s2", from: "Fly India <news@flyindia.example>", to: ME, subject: "Fares", snippet: "Sale", at: ago(2) },
  { id: "s3", from: "Bank Alerts <alerts@bank.example>", to: ME, subject: "Card used", snippet: "Rs 503 at SOLSTICE India", at: ago(1) },
);
clearContactCacheForTests();
const org = await checked({ query: "newer_than:7d Solstice India", sender: { name: "Solstice India", kind: "organization" } });
assert(
  org.search.gmail_query === "from:(Solstice India) newer_than:7d Solstice India" && org.search.sender_filter === "applied" && org.emails.length === 0,
  `an organization is a from: filter (${JSON.stringify(org.search)})`,
);
assert(
  org.candidate_senders!.senders!.map((item) => `${item.from}:${item.matched_words.join("+")}`).join("|") ===
    "Solstice.in <ship@solstice.example>:solstice|Fly India <news@flyindia.example>:india" && /not confirmed/.test(org.candidate_senders!.note),
  `senders with one word are candidates, and a mention is not one (${JSON.stringify(org.candidate_senders)})`,
);
assert(
  org.candidate_senders!.sample_only && org.candidate_senders!.repeated_name_left_out === "Solstice India" && !org.candidate_senders!.more_emails_not_read &&
    /does not show that it sent nothing/.test(org.candidate_senders!.note),
  "candidates say they are a sample, and which words were left out",
);
// Every other condition stays, as Gmail ran it: people resolved, phrases and OR untouched.
const narrowed = await checked({ query: 'to:priya "Solstice India sale" (invoice OR receipt)', sender: { name: "Solstice India Retail Group", kind: "organization" } });
assert(
  narrowed.search.gmail_query === 'from:(Solstice India Retail Group) to:(priya@acme.com) "Solstice India sale" (invoice OR receipt)' &&
    narrowed.candidate_senders!.searched!.join("|") ===
      ["solstice", "india", "retail"].map((word) => `from:${word} to:(priya@acme.com) "Solstice India sale" (invoice OR receipt)`).join("|"),
  `candidate searches keep every condition (${JSON.stringify(narrowed.candidate_senders)})`,
);
assert(
  narrowed.candidate_senders!.words_not_tried!.join() === "group" && !narrowed.candidate_senders!.senders && !narrowed.candidate_senders!.repeated_name_left_out &&
    /does not show that it sent nothing/.test(narrowed.candidate_senders!.note),
  "none found is still a sample, with the word not tried",
);
const bulk = Array.from({ length: 9 }, (_, index) => ({ id: `n${index}`, from: "Fly India <news@flyindia.example>", to: ME, subject: "Fares", snippet: "Sale", at: ago(3 + index) }));
mailbox.push(...bulk);
const crowded = await checked({ query: "newer_than:30d", sender: { name: "Solstice India", kind: "organization" } });
assert(
  crowded.candidate_senders!.more_emails_not_read!.join() === "from:india newer_than:30d (work)" &&
    crowded.candidate_senders!.senders!.find((item) => /flyindia/.test(item.from))!.emails_seen === 8,
  `what was not read is stated (${JSON.stringify(crowded.candidate_senders)})`,
);
mailbox.splice(-bulk.length);
const mention = await checked({ query: "newer_than:7d Solstice India", organizations: ["Solstice India"] });
assert(
  idsOf(mention) === "s3" && mention.search.sender_filter === "none" && mention.search.unused_arguments![0]!.value === "Solstice India" && !mention.candidate_senders,
  `a content search says it checked no sender and used no organization (${JSON.stringify(mention.search)})`,
);
const byAddress = await checked({ sender: { name: "ship@solstice.example", kind: "organization" } });
assert(idsOf(byAddress) === "s1" && !byAddress.candidate_senders, "a sender alone is enough, and an address is exact");
const priyaSender = await checked({ query: "newer_than:30d", sender: { name: "Priya", kind: "person" } });
assert(priyaSender.search.gmail_query === "from:(priya@acme.com) newer_than:30d", `a person in sender is resolved as in from: (${priyaSender.search.gmail_query})`);
const bothWays = await checked({ query: "newer_than:30d", sender: { name: "Priya", kind: "person" }, organizations: ["Priya"] });
assert(
  bothWays.search.gmail_query === "from:(priya@acme.com) newer_than:30d" && bothWays.search.unused_arguments![0]!.argument === "organizations",
  `organizations never overrides a person in sender (${JSON.stringify(bothWays.search)})`,
);
for (const sender of ["Solstice", { name: "Solstice" }, { name: "", kind: "person" }]) {
  const refused = await checked({ query: "newer_than:7d", sender }).then(() => "", (error: Error) => error.message);
  assert(/^Nothing was searched/.test(refused), `a sender that can't be read is refused, not dropped (${JSON.stringify(sender)})`);
}
assert(savedContacts() === 0, "none of it saves a contact");
const senderAsked = await say(ASK, [{ tools: [{ name: "search_emails", input: { query: "newer_than:7d", sender: { name: "Hardik", kind: "person" }, account: "work" } }] }]);
assert(
  senderAsked[0]!.text === HARDIK_QUESTION && !queries.some((query) => query.includes("newer_than:7d")) && hasOpenContactQuestion(CHAT),
  `two Hardiks in sender are asked about too, before any search (${texts(senderAsked)})`,
);
forget();
mailbox.splice(-3);
clearContactCacheForTests();
passed.push("sender: a person is resolved or asked about, an organization is searched as written with similar senders as candidates; every result says whether the sender was checked and what was not used");

// =====================================================================
// 9. Who may ask, and who may answer
// =====================================================================
forget();
reset([]);
const offTurn = await tools.search_emails!.handler({ query: "from:hardik", account: "work" }, { iteration: 1, calledTools: ["search_emails"] });
const offTurnResult = JSON.parse(offTurn) as { search: { names: Array<{ searched_as: string }> }; emails: unknown[] };
assert(offTurnResult.emails.length > 0 && offTurnResult.search.names[0]!.searched_as === "as_written" && !hasOpenContactQuestion(CHAT), "a background or forwarded search is left as it was and opens no question");
const cantAsk = askWhichContact({}, "Hardik", hardik);
assert(/^Not looked up/.test(cantAsk) && /Ask Vishnu/.test(cantAsk) && contactQuestionAsked(CHAT, 0) === undefined, "off his own turn the tool only reports; it can't open a question for him");
passed.push("authorization: only Vishnu's own turn opens a question; background and forwarded searches are unchanged and can't ask on his behalf");

// A forwarded message can't answer an open question.
await say(ASK, [search("from:hardik")]);
reset([{ text: "That's a forwarded note about Pinnacle." }]);
const forwardId = nextMessageId();
await bot.handleUpdate({
  update_id: forwardId,
  message: {
    message_id: forwardId,
    date: Math.floor(Date.now() / 1000),
    chat: { id: CHAT, type: "private", first_name: "Vishnu" },
    from: { id: CHAT, is_bot: false, first_name: "Vishnu" },
    forward_origin: { type: "hidden_user", sender_user_name: "Someone", date: 0 },
    text: "Pinnacle",
  },
} as never);
await new Promise((resolve) => setTimeout(resolve, 30));
assert(searches().length === 0 && hasOpenContactQuestion(CHAT), "a forwarded \"Pinnacle\" chooses nobody and the question stays open");
passed.push('authorization: a forwarded message saying "Pinnacle" does not answer the question');
forget();


setCompleteForTests(undefined);
setToolInterceptorForTests(undefined);
setGmailClientForTests(undefined);
setGoogleAccountForTests(undefined);
setContactCalendarForTests(undefined);
clearContactCacheForTests();

for (const line of passed) {
  log(`ok  ${line}`);
}
log("Contact resolution checks passed.");
process.exit(0);
