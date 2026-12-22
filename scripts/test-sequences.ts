import "dotenv/config";
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InlineKeyboard, type Api, type Context } from "grammy";
import type { gmail_v1 } from "googleapis";
import { fakeTelegramApi, type TelegramLog } from "./fakes.ts";
import { config } from "../src/config.ts";
import {
  addSalesDoNotContact,
  getSalesSequence,
  claimCommandSend,
  createPendingAction,
  createProposedSalesSequence,
  declineProposedSalesSequence,
  getSalesSequenceByThread,
  isSalesDoNotContact,
  getSalesPitchScan,
  createAccount,
  listSalesSequenceSteps,
  migrateSalesSequenceLimits,
  recordCommandSendSent,
  salesSequenceStepCap,
  setCommandSendTelegramMessage,
  setPendingActionSentMessage,
  setPendingActionTelegramMessage,
  setProposedSalesSequenceSettings,
  setSalesSequenceCardMessage,
  setSalesSequenceStepCapForTests,
  stopProposedSalesSequence,
  transitionPendingAction,
  upsertMeetingThread,
} from "../src/db.ts";
import { bindRepliedMessageForTurn } from "../src/email_references.ts";
import { setGoogleAccountForTests, type LoadedGoogleAccount } from "../src/google/auth.ts";
import { setGmailClientForTests } from "../src/google/mail.ts";
import { setCompleteForTests, type CompleteResult } from "../src/llm.ts";
import { PERSONAL_DOMAINS } from "../src/meeting_book.ts";
import {
  countManualFollowups,
  EXCLUSION_LABELS,
  evaluatePitchExclusion,
  firstStepAt,
  hasOriginalOutreach,
  matchesProspect,
  ownTeamCc,
  parsePitchClassification,
  pitchCardText,
  pitchClassifierInput,
  prospectKey,
  type PitchEnvironment,
  type PitchFacts,
} from "../src/sequence_logic.ts";
import {
  detectPitches,
  handleSequenceCallback,
  postSequenceCard,
  registerSequenceDetection,
  runSequenceDetection,
  startSequenceFromTool,
} from "../src/sequences.ts";
import { FORWARDED_TOOLS, TOOL_ORDER, tools } from "../src/tools/index.ts";
import { collectVoiceCards, postCard } from "../src/voice_cards.ts";

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}

/** What "/outbox <name>" did: a Start card for that person, now start_sequence with preview
 *  on his own model-driven turn. Nothing enrols until he taps Start. */
let previewMessage = 9000;
const previewCard = (person: string, api: Api) =>
  startSequenceFromTool(
    person,
    { confirmation: { chatId: 1, messageId: ++previewMessage }, userText: `show me a follow-up card for ${person}`, ownTurn: true, modelCalled: true },
    api,
    { preview: true },
  );

if (process.env.AADI_DB_PATH !== ":memory:") {
  throw new Error("test-sequences.ts must run with AADI_DB_PATH=:memory:");
}

const ME = "vishnu.rajan@epicode.in";
const DAY = 24 * 60 * 60 * 1000;
const settings = config as { sequenceDetectionEnabled: boolean; sequencesEnabled: boolean };

// ---- pure exclusion logic ----
function mailbox(email: string, name = "Priya") {
  return { name, email };
}

function facts(overrides: Partial<PitchFacts> = {}): PitchFacts {
  return {
    to: [mailbox("priya@acme.com")],
    cc: [],
    threadSenders: [],
    earlierTo: [],
    earlierCc: [],
    manualFollowups: 0,
    isCalendarOrAutomated: false,
    noReplyOrIgnored: false,
    ...overrides,
  };
}

function env(overrides: Partial<PitchEnvironment> = {}): PitchEnvironment {
  return {
    selfAddresses: new Set([ME, "vishnu@gmail.example"]),
    blockedDomains: new Set(["epicode.in", "pinnacle.in"]),
    personalDomains: PERSONAL_DOMAINS,
    isAccountEmail: () => false,
    isDoNotContact: () => false,
    threadHasSequence: false,
    prospectHasOpenSequence: () => false,
    threadInMeetingFlow: false,
    ...overrides,
  };
}

assert(evaluatePitchExclusion(facts(), env()) === null, "a lone prospect passes");
const cases: Array<[string, PitchFacts, PitchEnvironment, string]> = [
  ["automated", facts({ isCalendarOrAutomated: true }), env(), "calendar_or_automated"],
  ["self only", facts({ to: [mailbox(ME)] }), env(), "no_external_recipient"],
  ["colleagues only", facts({ to: [mailbox("sam@epicode.in")] }), env(), "no_external_recipient"],
  ["colleague in To", facts({ to: [mailbox("priya@acme.com"), mailbox("sam@epicode.in")] }), env(), "colleague_on_email"],
  ["only a colleague in To, prospect on Cc", facts({ to: [mailbox("sam@epicode.in")], cc: [mailbox("priya@acme.com")] }), env(), "colleague_on_email"],
  ["colleague in To, another colleague on Cc", facts({ to: [mailbox("priya@acme.com"), mailbox("sam@epicode.in")], cc: [mailbox("lee@epicode.in")] }), env(), "colleague_on_email"],
  ["colleagues only, To and Cc", facts({ to: [mailbox("sam@epicode.in")], cc: [mailbox("lee@epicode.in")] }), env(), "no_external_recipient"],
  ["partner in To, colleague on Cc", facts({ to: [mailbox("a@pinnacle.in")], cc: [mailbox("sam@epicode.in")] }), env(), "partner_or_self_domain"],
  ["partner on Cc", facts({ cc: [mailbox("pia@pinnacle.in")] }), env(), "external_cc"],
  ["supertron partner on Cc", facts({ cc: [mailbox("ravi@supertroninfotech.com")] }), env(), "external_cc"],
  ["colleague and partner on Cc", facts({ cc: [mailbox("sam@epicode.in"), mailbox("pia@pinnacle.in")] }), env(), "external_cc"],
  ["colleague on Cc wrote on the thread", facts({ cc: [mailbox("sam@epicode.in")], threadSenders: ["sam@epicode.in"] }), env(), "other_sender"],
  ["two recipients", facts({ to: [mailbox("priya@acme.com"), mailbox("raj@acme.com")] }), env(), "multiple_recipients"],
  ["external Cc", facts({ cc: [mailbox("raj@acme.com")] }), env(), "external_cc"],
  ["Cc only", facts({ to: [mailbox(ME)], cc: [mailbox("raj@acme.com")] }), env(), "external_cc"],
  ["partner domain", facts({ to: [mailbox("a@pinnacle.in")] }), env(), "partner_or_self_domain"],
  ["partner subdomain", facts({ to: [mailbox("a@mail.pinnacle.in")] }), env(), "partner_or_self_domain"],
  ["account", facts(), env({ isAccountEmail: () => true }), "account_match"],
  ["no-reply", facts({ noReplyOrIgnored: true }), env(), "noreply_or_ignored"],
  ["do not contact", facts(), env({ isDoNotContact: () => true }), "do_not_contact"],
  ["replied", facts({ threadSenders: ["priya@acme.com"] }), env(), "replied"],
  ["colleague of prospect replied", facts({ threadSenders: ["raj@acme.com"] }), env(), "replied"],
  ["bounce", facts({ threadSenders: ["mailer-daemon@googlemail.com"] }), env(), "bounced"],
  ["stranger", facts({ threadSenders: ["x@other.com"] }), env(), "other_sender"],
  ["earlier others", facts({ earlierTo: ["raj@acme.com"] }), env(), "other_recipient_in_thread"],
  ["earlier external on Cc", facts({ earlierCc: ["raj@acme.com"] }), env(), "other_recipient_in_thread"],
  ["partner on Cc of an earlier email", facts({ earlierCc: ["pia@pinnacle.in"] }), env(), "other_recipient_in_thread"],
  ["colleague in To of an earlier email", facts({ earlierTo: ["sam@epicode.in"] }), env(), "other_recipient_in_thread"],
  ["colleague in To earlier, Cc later", facts({ earlierTo: ["sam@epicode.in"], earlierCc: ["sam@epicode.in"] }), env(), "other_recipient_in_thread"],
  ["in sequence", facts(), env({ threadHasSequence: true }), "in_sequence"],
  ["open prospect", facts(), env({ prospectHasOpenSequence: () => true }), "prospect_in_sequence"],
  ["meeting flow", facts(), env({ threadInMeetingFlow: true }), "meeting_auto_scheduling"],
];
for (const [label, item, environment, expected] of cases) {
  const actual = evaluatePitchExclusion(item, environment);
  assert(actual === expected, `${label}: expected ${expected}, got ${actual}`);
}
// His own team on Cc (epicode.in colleagues, his own addresses) never blocks.
const ownTeamAllowed: Array<[string, PitchFacts]> = [
  ["colleague on Cc", facts({ cc: [mailbox("sam@epicode.in")] })],
  ["own address on Cc", facts({ cc: [mailbox("vishnu@gmail.example")] })],
  ["colleague and own address on Cc", facts({ cc: [mailbox("sam@epicode.in"), mailbox("vishnu@gmail.example")] })],
  ["two colleagues on Cc", facts({ cc: [mailbox("sam@epicode.in"), mailbox("lee@epicode.in")] })],
  ["colleague on Cc of an earlier email", facts({ earlierCc: ["sam@epicode.in"] })],
  ["colleague on Cc earlier and now", facts({ cc: [mailbox("sam@epicode.in")], earlierCc: ["sam@epicode.in"] })],
  ["prospect on an earlier email, colleague on its Cc", facts({ earlierTo: ["priya@acme.com"], earlierCc: ["sam@epicode.in"] })],
];
for (const [label, item] of ownTeamAllowed) {
  const actual = evaluatePitchExclusion(item, env());
  assert(actual === null, `${label}: expected it to be offerable, got ${actual}`);
}
{
  const self = new Set([ME, "vishnu@gmail.example"]);
  const cc = [
    mailbox("sam@epicode.in", "Sam"),
    mailbox("Lee@Epicode.in", "Lee"),
    mailbox("vishnu@gmail.example", "Vishnu"),
    mailbox(ME, "Vishnu"),
    mailbox("pia@pinnacle.in", "Pia"),
    mailbox("raj@acme.com", "Raj"),
    mailbox("sam@epicode.in", "Sam again"),
  ];
  const kept = ownTeamCc(cc, self, ME);
  assert(
    JSON.stringify(kept) === JSON.stringify(["sam@epicode.in", "lee@epicode.in", "vishnu@gmail.example"]),
    `own-team Cc keeps colleagues and his other addresses, drops the sender, externals and repeats: ${JSON.stringify(kept)}`,
  );
  assert(ownTeamCc([], self, ME).length === 0, "no Cc means none kept");
}
assert(
  evaluatePitchExclusion(
    facts({ to: [mailbox("priya@acme.com")], cc: [mailbox(ME)] }),
    env(),
  ) === null,
  "Vishnu's own address on Cc does not exclude",
);
assert(
  evaluatePitchExclusion(
    facts({ to: [mailbox("priya@gmail.com")], threadSenders: ["other@gmail.com"] }),
    env(),
  ) === "other_sender",
  "a stranger on the same free-mail domain is not the prospect replying",
);
assert(
  matchesProspect("priya@gmail.com", "priya@gmail.com", PERSONAL_DOMAINS),
  "free mail matches the exact address",
);
assert(
  !matchesProspect("other@gmail.com", "priya@gmail.com", PERSONAL_DOMAINS),
  "free mail never matches on domain",
);
assert(
  matchesProspect("raj@acme.com", "priya@acme.com", PERSONAL_DOMAINS),
  "a company domain matches on domain",
);

// ---- classifier parsing and input ----
assert(
  parsePitchClassification('x {"is_sales_pitch":true,"confidence":1.7,"reason":" a  b "} y')
    ?.confidence === 1,
  "confidence is clamped",
);
assert(parsePitchClassification("nope") === undefined, "non-JSON yields no verdict");
assert(
  parsePitchClassification('{"is_sales_pitch":"yes","confidence":0.9}') === undefined,
  "a wrong type yields no verdict",
);
{
  const input = pitchClassifierInput([
    { from: "a", subject: "s", body: "old ".repeat(3000) },
    { from: "b", subject: "s", body: "> quoted line\nlatest words" },
  ]);
  assert(input.includes("latest words"), "the latest message always reaches the model");
  assert(!input.includes("quoted line"), "quoted lines are dropped");
  assert(input.startsWith("<<<UNTRUSTED_THREAD>>>"), "thread text is marked untrusted");
}

// ---- card and timing ----
assert(
  pitchCardText({
    name: "Priya",
    email: "priya@acme.com",
    company: "Acme",
    subject: "IraVoice demo",
  }) ===
    "Looks like a sales pitch to Priya (priya@acme.com), Acme ('IraVoice demo'). Start a 4-step follow-up sequence?",
  "card wording matches the spec",
);
{
  const now = new Date("2026-11-06T10:00:00Z");
  assert(
    firstStepAt(new Date(now.getTime() - DAY), 2, now).getTime() === now.getTime() + DAY,
    "step 1 waits a full interval from the last send",
  );
  assert(
    firstStepAt(new Date(now.getTime() - 9 * DAY), 2, now).getTime() === now.getTime(),
    "an old pitch is due now, never in the past",
  );
}

// ---- stub Gmail ----
interface FakeMessage {
  id: string;
  from: string;
  to: string;
  cc?: string;
  subject: string;
  sentAt: number;
  sent: boolean;
  body?: string;
}

const threads = new Map<string, FakeMessage[]>();
const mailCalls: string[] = [];
let sentMailScans = 0;

function toGmailMessage(threadId: string, message: FakeMessage): gmail_v1.Schema$Message {
  return {
    id: message.id,
    threadId,
    internalDate: String(message.sentAt),
    labelIds: message.sent ? ["SENT"] : ["INBOX"],
    payload: {
      mimeType: "text/plain",
      headers: [
        { name: "From", value: message.from },
        { name: "To", value: message.to },
        { name: "Cc", value: message.cc ?? "" },
        { name: "Subject", value: message.subject },
      ],
      body: {
        data: Buffer.from(message.body ?? "pitch body", "utf8").toString("base64url"),
      },
    },
  };
}

const gmailStub = {
  users: {
    getProfile: async () => ({ data: { emailAddress: ME } }),
    settings: { sendAs: { list: async () => ({ data: { sendAs: [{ sendAsEmail: ME }] } }) } },
    threads: {
      get: async ({ id }: { id: string }) => ({
        data: {
          id,
          messages: (threads.get(id) ?? []).map((message) => toGmailMessage(id, message)),
        },
      }),
    },
    messages: {
      get: async ({ id }: { id: string }) => {
        for (const [threadId, messages] of threads) {
          const found = messages.find((message) => message.id === id);
          if (found) {
            return { data: toGmailMessage(threadId, found) };
          }
        }
        throw new Error("no such message");
      },
      list: async ({ q }: { q: string }) => {
        if (/^in:sent newer_than:\d+d$/.test(q)) sentMailScans += 1;
        const from = /from:(\S+)/.exec(q)?.[1];
        if (from) {
          const after = Number(/after:(\d+)/.exec(q)?.[1] ?? 0) * 1000;
          const matches = [...threads.entries()].flatMap(([threadId, messages]) =>
            messages
              .filter(
                (message) =>
                  !message.sent && message.from.includes(from) && message.sentAt > after,
              )
              .map((message) => ({ id: message.id, threadId })),
          );
          return { data: { messages: matches } };
        }
        const to = /to:"([^"]+)"/.exec(q)?.[1]?.toLowerCase();
        const matches = [...threads.entries()].flatMap(([threadId, messages]) =>
          messages
            .filter(
              (message) =>
                message.sent && (!to || message.to.toLowerCase().includes(to)),
            )
            .map((message) => ({ id: message.id, threadId })),
        );
        return { data: { messages: matches } };
      },
      send: async () => {
        mailCalls.push("messages.send");
        return { data: { id: "never" } };
      },
    },
    drafts: {
      get: async ({ id }: { id: string }) => ({
        data: { id, message: { id: `m-${id}`, payload: { headers: [
          { name: "To", value: "Uma Rao <uma@uh.example>" }, { name: "Subject", value: "Draft pitch" },
        ] } } },
      }),
      send: async () => {
        mailCalls.push("drafts.send");
        return { data: { id: "never" } };
      },
      create: async () => {
        mailCalls.push("drafts.create");
        return { data: { id: "never" } };
      },
    },
  },
} as unknown as gmail_v1.Gmail;

const workAccount = {
  id: "work",
  tag: "work",
  label: "work (Epicode)",
  client: {},
} as unknown as LoadedGoogleAccount;

setGoogleAccountForTests((id) => (id === "work" ? workAccount : undefined));
setGmailClientForTests(() => gmailStub);

let modelCalls = 0;
let verdict = { is_sales_pitch: true, confidence: 0.92, reason: "Outbound product pitch" };
setCompleteForTests(async () => {
  modelCalls += 1;
  return {
    textParts: [JSON.stringify(verdict)],
    toolCalls: [],
    usage: { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 },
    stopReason: "end_turn",
  } as CompleteResult;
});

function pitch(threadId: string, to: string, subject: string, ageDays = 1, cc = ""): void {
  threads.set(threadId, [
    {
      id: `${threadId}-m1`,
      from: `Vishnu Rajan <${ME}>`,
      to,
      cc,
      subject,
      sentAt: Date.now() - ageDays * DAY,
      sent: true,
    },
  ]);
}

function card(api: TelegramLog): string {
  return api.sent[api.sent.length - 1] ?? "";
}

function callbackCtx(data: string, log: { edits: string[]; replies: string[] }, cardMessageId?: number): Context {
  return {
    callbackQuery: { data, ...(cardMessageId ? { message: { message_id: cardMessageId } } : {}) },
    answerCallbackQuery: async () => true,
    editMessageText: async (text: string) => {
      log.edits.push(text);
      return true;
    },
    editMessageReplyMarkup: async () => true,
    reply: async (text: string) => {
      log.replies.push(text);
      return {};
    },
  } as unknown as Context;
}

const telegram: TelegramLog = { sent: [], edited: [] };
const api: Api = fakeTelegramApi(telegram);

// ---- detection never enrols on its own ----
pitch("t-lone", "Priya Shah <priya@acme.com>", "IraVoice for Acme support");
pitch("t-partner", "Sonal <sonal@pinnacle.in>", "BotCompose");
pitch("t-colleague", "Raj <raj@beta.com>, Sam <sam@epicode.in>", "Dialer demo");
pitch("t-partner-cc", "Kim <kim@chi.com>", "IraVoice", 1, "Pia <pia@pinnacle.in>");
pitch("t-internal", "Sam <sam@epicode.in>", "Internal");
threads.set("t-replied", [
  {
    id: "r1",
    from: `Vishnu <${ME}>`,
    to: "Mina <mina@gamma.com>",
    subject: "Demo",
    sentAt: Date.now() - 3 * DAY,
    sent: true,
  },
  {
    id: "r2",
    from: "Mina <mina@gamma.com>",
    to: ME,
    subject: "Re: Demo",
    sentAt: Date.now() - 2 * DAY,
    sent: false,
  },
]);
pitch("t-dnc", "Dan <dan@delta.com>", "IraVoice");
addSalesDoNotContact("dan@delta.com", "test");
pitch("t-meeting", "Mo <mo@epsilon.com>", "IraVoice");
upsertMeetingThread({
  threadId: "t-meeting",
  recipientEmail: "mo@epsilon.com",
  recipientName: "Mo",
  company: "Epsilon",
  senderType: "prospect_enquiry",
  status: "proposed",
  subject: "IraVoice",
});
createAccount({
  name: "Zeta Corp",
  relationship: "end_client",
  emailDomains: JSON.stringify(["zeta.com"]),
});
pitch("t-client", "Zed <zed@zeta.com>", "Dialer");

{
  const sendingWasEnabled = settings.sequencesEnabled;
  settings.sequencesEnabled = true;
  assert(!config.sequenceDetectionEnabled, "detection defaults to off with the flag unset in CI");
  assert(registerSequenceDetection(api) === undefined, "sending alone does not register detection");
  assert(await runSequenceDetection(api) === 0, "disabled detection offers nothing");
  assert(sentMailScans === 0 && modelCalls === 0, "disabled detection does not scan or classify mail");
  assert(telegram.sent.length === 0 && getSalesSequenceByThread("t-lone") === undefined, "disabled detection creates no row or card");
  assert(getSalesPitchScan("t-lone-m1") === undefined, "disabled detection writes no scan record");

  settings.sequenceDetectionEnabled = true;
  const job = registerSequenceDetection(api);
  assert(job?.name === "sequence-detect", "the opt-in registers the detection job");
  job?.stop();
  settings.sequencesEnabled = sendingWasEnabled;
}

{
  const rows = await detectPitches({ lookbackDays: 21 });
  const byThread = new Map(rows.map((row) => [row.threadId, row]));
  assert(byThread.get("t-lone")?.exclusion === null, "lone prospect is offerable");
  assert(byThread.get("t-partner")?.exclusion === "partner_or_self_domain", "partner excluded");
  assert(byThread.get("t-colleague")?.exclusion === "colleague_on_email", "colleague in To excluded");
  assert(byThread.get("t-partner-cc")?.exclusion === "external_cc", "partner on Cc excluded");
  assert(byThread.get("t-internal")?.exclusion === "no_external_recipient", "internal excluded");
  assert(byThread.get("t-replied")?.exclusion === "replied", "replied excluded");
  assert(byThread.get("t-dnc")?.exclusion === "do_not_contact", "do-not-contact excluded");
  assert(byThread.get("t-meeting")?.exclusion === "meeting_auto_scheduling", "meeting flow excluded");
  assert(byThread.get("t-client")?.exclusion === "partner_or_self_domain", "end_client excluded");
  assert(modelCalls === 1, "only the surviving thread reaches the model");
  assert(getSalesSequenceByThread("t-lone") === undefined, "detectPitches writes no sequence row");
  assert(telegram.sent.length === 0, "detectPitches posts nothing");
}

modelCalls = 0;
{
  const rows = await detectPitches({ lookbackDays: 21, classifyExcluded: true });
  const internal = rows.find((row) => row.threadId === "t-internal");
  const partner = rows.find((row) => row.threadId === "t-partner");
  assert(internal?.classification === null, "the report never classifies internal mail");
  assert(partner?.classification !== null, "the report does classify excluded external mail");
  assert(partner?.exclusion === "partner_or_self_domain", "a verdict never clears an exclusion");
}

modelCalls = 0;
{
  const offered = await runSequenceDetection(api);
  assert(offered === 1, `one card for one candidate, got ${offered}`);
  assert(
    card(telegram) ===
      "Looks like a sales pitch to Priya Shah (priya@acme.com), Acme ('IraVoice for Acme support'). Start a 4-step follow-up sequence?",
    "the card names the prospect",
  );
  const row = getSalesSequenceByThread("t-lone")!;
  assert(row.status === "proposed", "a card leaves the sequence proposed");
  assert(listSalesSequenceSteps(row.id).length === 0, "no steps exist before Start");
  assert(row.next_step_at === null, "nothing is scheduled before Start");

  assert((await runSequenceDetection(api)) === 0, "the card is not repeated");
  assert(telegram.sent.length === 1, "one card only across scans");
  assert(modelCalls === 1, "a proposed thread is not classified again");

  settings.sequenceDetectionEnabled = false;
  const scansBefore = sentMailScans;
  assert(await runSequenceDetection(api) === 0, "explicitly disabling detection stops scans");
  assert(sentMailScans === scansBefore && telegram.sent.length === 1, "no further scan or card after disabling");
  assert(JSON.stringify(getSalesSequenceByThread("t-lone")) === JSON.stringify(row), "an existing proposal is preserved");
  settings.sequenceDetectionEnabled = true;
}

// ---- a low-confidence or negative verdict gets no card ----
{
  verdict = { is_sales_pitch: true, confidence: 0.4, reason: "Unsure" };
  pitch("t-unsure", "Una <una@eta.com>", "Hello");
  assert((await runSequenceDetection(api)) === 0, "low confidence gets no card");
  modelCalls = 0;
  await runSequenceDetection(api);
  assert(modelCalls === 0, "a classified message is not sent to the model again");
  verdict = { is_sales_pitch: false, confidence: 0.99, reason: "Not a pitch" };
  pitch("t-not", "Nia <nia@theta.com>", "Invoice");
  assert((await runSequenceDetection(api)) === 0, "a non-pitch gets no card");
  verdict = { is_sales_pitch: true, confidence: 0.92, reason: "Outbound product pitch" };
}

// ---- card buttons ----
{
  const row = getSalesSequenceByThread("t-lone")!;
  const log = { edits: [] as string[], replies: [] as string[] };
  await handleSequenceCallback(callbackCtx(`seq:start:${row.id}`, log));
  const active = getSalesSequenceByThread("t-lone")!;
  assert(active.status === "active", "Start activates");
  assert(active.next_step_at !== null, "Start schedules step 1");
  const steps = listSalesSequenceSteps(row.id);
  assert(steps.length === 4, "Start creates four steps");
  assert(steps.every((step) => step.status === "planned"), "all steps start planned");
  assert(steps[0]!.scheduled_at !== null && steps[1]!.scheduled_at === null, "only step 1 is scheduled");
  assert(log.edits[0]?.startsWith("Started a 4-step sequence"), "the card reports the start");

  await handleSequenceCallback(callbackCtx(`seq:start:${row.id}`, log));
  assert(listSalesSequenceSteps(row.id).length === 4, "a second tap changes nothing");
}

{
  pitch("t-no", "Noor <noor@iota.com>", "Pitch");
  await runSequenceDetection(api);
  const row = getSalesSequenceByThread("t-no")!;
  const log = { edits: [] as string[], replies: [] as string[] };
  await handleSequenceCallback(callbackCtx(`seq:no:${row.id}`, log));
  const stopped = getSalesSequenceByThread("t-no")!;
  assert(stopped.status === "stopped" && stopped.stop_reason === "declined", "No stops it");
  assert(listSalesSequenceSteps(row.id).length === 0, "No creates no steps");
  await handleSequenceCallback(callbackCtx(`seq:start:${row.id}`, log));
  assert(getSalesSequenceByThread("t-no")!.status === "stopped", "Start after No does nothing");
  const before = telegram.sent.length;
  await runSequenceDetection(api);
  assert(telegram.sent.length === before, "a declined thread is not offered again");
}

{
  pitch("t-never", "Nev <nev@kappa.com>", "Pitch");
  await runSequenceDetection(api);
  const row = getSalesSequenceByThread("t-never")!;
  const log = { edits: [] as string[], replies: [] as string[] };
  await handleSequenceCallback(callbackCtx(`seq:never:${row.id}`, log));
  assert(getSalesSequenceByThread("t-never")!.stop_reason === "do_not_contact", "Never stops it");
  pitch("t-never-2", "Nev <nev@kappa.com>", "Second pitch");
  const before = telegram.sent.length;
  await runSequenceDetection(api);
  assert(telegram.sent.length === before, "Never blocks that person's other threads");
  const reply = await previewCard("nev@kappa.com", api);
  assert(reply.startsWith("Not started"), "an explicit command cannot override do-not-contact");
}

// ---- No and Never act only on the card that shows the row as it is ----
{
  const proposed = (threadId: string, email: string): number => createProposedSalesSequence({
    threadId, prospectEmail: email, prospectDomain: email.split("@")[1]!, prospectKey: email, prospectName: "Sid",
    prospectCompany: "Stale", subject: "Pitch", originalMessageId: `${threadId}-m1`, originalSentAt: new Date().toISOString(),
    manualFollowups: 0, classifierConfidence: null, classifierReason: null,
  })!.id;
  // A card from his command: its settings, then the Telegram message it was posted as.
  const carded = (id: number, commandMessage: number, cardMessage?: number): string => {
    setProposedSalesSequenceSettings(id, { totalSteps: 3, stepDays: 3, cta: null, commandKey: `msg:1:${commandMessage}`, planVersion: 2, plan: "{}" });
    if (cardMessage) setSalesSequenceCardMessage(id, cardMessage, getSalesSequence(id)!.revision);
    return `${commandMessage}:${getSalesSequence(id)!.revision}`;
  };
  const tap = async (data: string, cardMessage?: number): Promise<string> => {
    const log = { edits: [] as string[], replies: [] as string[] };
    await handleSequenceCallback(callbackCtx(data, log, cardMessage));
    return log.edits.at(-1) ?? log.replies.at(-1) ?? "";
  };
  const untouched = (id: number, revision: number): boolean => {
    const row = getSalesSequence(id)!;
    return row.status === "proposed" && row.stop_reason === null && row.revision === revision;
  };

  // Cards whose No and Never carry the version, as Start's does.
  const a = proposed("t-stale-a", "sid.a@stale-a.example");
  const oldCard = carded(a, 7001, 9001);
  const newCard = carded(a, 7002, 9002);
  assert((await tap(`seq:no:${a}:${oldCard}`, 9001)).startsWith("This card is out of date"), "No on a replaced card is refused");
  assert(untouched(a, 2), "No on a replaced card changes nothing");
  assert((await tap(`seq:never:${a}:${oldCard}`, 9001)).startsWith("This card is out of date"), "Never on a replaced card is refused");
  assert(untouched(a, 2), "Never on a replaced card leaves the sequence as it is");
  assert(!isSalesDoNotContact("sid.a@stale-a.example"), "Never on a replaced card marks nobody do-not-contact");
  assert((await tap(`seq:no:${a}:${newCard}`, 9002)) === "No sequence for Sid (sid.a@stale-a.example).", "No on the newest card declines");
  assert(getSalesSequence(a)!.stop_reason === "declined", "No on the newest card records the decline");

  // Cards posted before No and Never carried a version: only the card on record counts.
  const b = proposed("t-stale-b", "sid.b@stale-b.example");
  carded(b, 7101, 9101);
  carded(b, 7102, 9102);
  assert((await tap(`seq:never:${b}`, 9101)).startsWith("This card is out of date"), "an unversioned Never on the old card is refused");
  assert(!isSalesDoNotContact("sid.b@stale-b.example") && untouched(b, 2), "an unversioned Never on the old card changes nothing");
  assert((await tap(`seq:no:${b}`)).startsWith("This card is out of date"), "an unversioned tap from no known card is refused");
  assert(untouched(b, 2), "an unversioned tap from no known card changes nothing");
  assert((await tap(`seq:never:${b}`, 9102)).startsWith("Never again"), "an unversioned Never on the newest card still works");
  assert(getSalesSequence(b)!.stop_reason === "do_not_contact" && isSalesDoNotContact("sid.b@stale-b.example"), "and marks the person do-not-contact");

  // Changed, and the new card not posted yet: the old card no longer counts.
  const c = proposed("t-stale-c", "sid.c@stale-c.example");
  carded(c, 7201, 9201);
  carded(c, 7202);
  assert(getSalesSequence(c)!.card_message_id === null, "changing the settings clears the card on record");
  assert((await tap(`seq:no:${c}`, 9201)).startsWith("This card is out of date"), "the replaced card can't decline before the new one is posted");
  assert(untouched(c, 2), "nothing changes meanwhile");

  // The decline is written only at the revision checked, and Never's two writes go together.
  const d = proposed("t-stale-d", "sid.d@stale-d.example");
  carded(d, 7301, 9301);
  const revision = getSalesSequence(d)!.revision;
  assert(!declineProposedSalesSequence(d, { revision: revision - 1, reason: "do_not_contact", doNotContact: { email: "sid.d@stale-d.example", reason: "owner_card" } }),
    "a decline at an older revision is refused");
  assert(untouched(d, revision) && !isSalesDoNotContact("sid.d@stale-d.example"), "and writes neither the stop nor do-not-contact");

  // A card posted late, after a slow send or a voice note, never replaces a newer card's record.
  const e = proposed("t-stale-e", "sid.e@stale-e.example");
  carded(e, 7401, 990401);
  const first = getSalesSequence(e)!;
  carded(e, 7402, 990402);
  const keyboard = new InlineKeyboard().text("Start", `seq:start:${e}`);
  assert(!setSalesSequenceCardMessage(e, 990401, first.revision), "a card for an older revision isn't recorded");
  assert(getSalesSequence(e)!.card_message_id === 990402, "the newer card stays on record");
  assert((await postSequenceCard(first, { text: "Late card", keyboard, name: "Start card" }, api)) === "posted",
    "a late card still posts");
  assert(getSalesSequence(e)!.card_message_id === 990402, "a slow send for an older revision doesn't take the newer card's place");
  const voice = collectVoiceCards();
  await voice.run(() => postSequenceCard(getSalesSequence(e)!, { text: "Held card", keyboard, name: "Start card" }, api));
  const [held] = voice.close();
  assert(held !== undefined, "a spoken turn holds the card for its voice note");
  carded(e, 7403, 990403);
  await postCard(api, config.ownerTelegramId, held!);
  assert(held!.posted === true && getSalesSequence(e)!.card_message_id === 990403,
    "a held card posted after a change doesn't take the newer card's place");
  const voiceNow = collectVoiceCards();
  await voiceNow.run(() => postSequenceCard(getSalesSequence(e)!, { text: "Held current card", keyboard, name: "Start card" }, api));
  const [current] = voiceNow.close();
  await postCard(api, config.ownerTelegramId, current!);
  const recorded = getSalesSequence(e)!.card_message_id;
  assert(recorded !== null && recorded !== 990403, "a held card for the current revision is recorded once posted");
}

// ---- Start re-checks the live thread ----
{
  pitch("t-late", "Lee <lee@lambda.com>", "Pitch");
  await runSequenceDetection(api);
  const row = getSalesSequenceByThread("t-late")!;
  threads.get("t-late")!.push({
    id: "t-late-r",
    from: "Lee <lee@lambda.com>",
    to: ME,
    subject: "Re: Pitch",
    sentAt: Date.now(),
    sent: false,
  });
  const log = { edits: [] as string[], replies: [] as string[] };
  await handleSequenceCallback(callbackCtx(`seq:start:${row.id}`, log));
  const after = getSalesSequenceByThread("t-late")!;
  assert(after.status === "stopped", "a reply since the card blocks Start");
  assert(after.stop_reason === "excluded:replied", "the stop reason names the exclusion");
  assert(listSalesSequenceSteps(row.id).length === 0, "no steps when Start is refused");
  assert(log.edits[0]?.startsWith("Not started"), "the card says why");
}

{
  pitch("t-other", "Ola <ola@mu.com>", "Pitch", 2);
  threads.set("t-other-2", [
    {
      id: "ola-inbound",
      from: "Ola <ola@mu.com>",
      to: ME,
      subject: "Separate topic",
      sentAt: Date.now() - DAY,
      sent: false,
    },
  ]);
  const rows = await detectPitches({ lookbackDays: 21 });
  assert(
    rows.find((row) => row.threadId === "t-other")?.exclusion === "replied_elsewhere",
    "mail from the prospect on another thread since the pitch excludes it",
  );
}

assert(!hasOriginalOutreach("") && !hasOriginalOutreach(null) && hasOriginalOutreach("1a1cba5a"), "a card needs a sent message id");
{
  const shown = pitchCardText({
    name: "Aadi QA Demo",
    email: "qa-prospect@example.com",
    company: "",
    subject: "Demo",
    manualFollowups: 0,
  });
  assert(shown.includes("(qa-prospect@example.com)"), "the card shows the stored address");
  assert(!shown.includes("<qa-prospect@example.com>"), "the address is not wrapped in angle brackets");
}
{
  const before = telegram.sent.length;
  const refused = await startSequenceFromTool(
    "qa-prospect@example.com",
    {
      confirmation: { chatId: 1, messageId: 9 },
      userText:
        'For my test account "Aadi QA Demo", propose a follow-up sequence to qa-prospect@example.com. Do not start the sequence or send any emails.',
    },
    api,
  );
  assert(refused.startsWith("Not started"), `no originating sent email means no card (${refused})`);
  assert(telegram.sent.length === before, "no Start card was posted");
}
{
  pitch("t-explicit", "Asha Rao <asha@nu.com>", "BotCompose intro", 5);
  modelCalls = 0;
  const before = telegram.sent.length;
  const reply = await previewCard("Asha", api);
  assert(reply.startsWith("Start card sent for Asha Rao (asha@nu.com)"), `explicit card: ${reply}`);
  assert(telegram.sent.length === before + 1, "an explicit request sends one card");
  assert(card(telegram).includes("Asha Rao (asha@nu.com)"), `a Start card for that person: ${card(telegram)}`);
  assert(getSalesSequenceByThread("t-explicit")!.prospect_email === "asha@nu.com", "the card's address is the stored recipient");
  assert(modelCalls === 0, "an explicit request needs no classifier");
  const row = getSalesSequenceByThread("t-explicit")!;
  assert(row.status === "proposed", "an explicit request never enrols");
  assert(row.enrolled_at === null && row.next_step_at === null, "nothing is scheduled");
  assert(listSalesSequenceSteps(row.id).length === 0, "no steps before Start");

  const log = { edits: [] as string[], replies: [] as string[] };
  // The card's Start is bound to the message that set its settings.
  const version = /^msg:-?\d+:(\d+)$/.exec(row.command_key ?? "")?.[1];
  await handleSequenceCallback(callbackCtx(version ? `seq:start:${row.id}:${version}` : `seq:start:${row.id}`, log));
  assert(getSalesSequenceByThread("t-explicit")!.status === "active", "only Start enrols");
  assert(
    (await previewCard("Asha", api)).startsWith("Not started"),
    "no second card once active",
  );
}
{
  pitch("t-amb-1", "Vik One <vik.one@xi.com>", "One");
  pitch("t-amb-2", "Vik Two <vik.two@omicron.com>", "Two");
  const before = telegram.sent.length;
  const reply = await previewCard("Vik", api);
  assert(reply.includes("Which one?"), "several people asks which");
  assert(telegram.sent.length === before, "ambiguous sends no card");
  assert(getSalesSequenceByThread("t-amb-1") === undefined, "ambiguous creates no row");
  assert(getSalesSequenceByThread("t-amb-2") === undefined, "ambiguous creates no row");
}
{
  assert((await previewCard("sonal", api)).includes("partner"), "partner refused");
  assert((await previewCard("zed", api)).includes("partner"), "end_client refused");
  assert((await previewCard("nobody-here", api)).startsWith("Not started"), "no match refused");
  assert(getSalesSequenceByThread("t-partner") === undefined, "no row for a partner");
}
{
  const declined = createProposedSalesSequence({
    threadId: "t-revive",
    prospectEmail: "ria@pi.com",
    prospectDomain: "pi.com",
    prospectKey: "ria@pi.com",
    prospectName: "Ria",
    prospectCompany: "Pi",
    subject: "Pitch",
    originalMessageId: "t-revive-m1",
    originalSentAt: new Date().toISOString(),
    manualFollowups: 0,
    classifierConfidence: 0.9,
    classifierReason: "x",
  })!;
  stopProposedSalesSequence(declined.id, "declined");
  pitch("t-revive", "Ria <ria@pi.com>", "Pitch");
  const reply = await previewCard("ria@pi.com", api);
  assert(reply.startsWith("Start card sent"), "an explicit request can re-offer a declined thread");
  assert(getSalesSequenceByThread("t-revive")!.status === "proposed", "re-offering does not enrol");
  assert(listSalesSequenceSteps(declined.id).length === 0, "re-offering creates no steps");
}

// ---- one open sequence per person, several per company ----
assert(prospectKey("Mira@CallCloud.com") === "mira@callcloud.com", "the key is the person's address");
assert(prospectKey("Ravi@Gmail.com") === "ravi@gmail.com", "free-mail key is the address too");
{
  verdict = { is_sales_pitch: true, confidence: 0.92, reason: "Outbound product pitch" };
  await runSequenceDetection(api);
  pitch("t-co-1", "Ana <ana@upsilon.com>", "Pitch one");
  pitch("t-co-2", "Ben <ben@upsilon.com>", "Pitch two");
  const before = telegram.sent.length;
  const offered = await runSequenceDetection(api);
  assert(offered === 2, `a card for each of two contacts at one company, got ${offered}`);
  assert(telegram.sent.length === before + 2, "two cards were posted");
  const ana = getSalesSequenceByThread("t-co-1")!;
  const ben = getSalesSequenceByThread("t-co-2")!;
  assert(ana.status === "proposed" && ben.status === "proposed", "both colleagues have a row");
  const log = { edits: [] as string[], replies: [] as string[] };
  await handleSequenceCallback(callbackCtx(`seq:start:${ana.id}`, log));
  await handleSequenceCallback(callbackCtx(`seq:start:${ben.id}`, log));
  assert(getSalesSequenceByThread("t-co-1")!.status === "active", "the first colleague starts");
  assert(getSalesSequenceByThread("t-co-2")!.status === "active", "the second colleague starts too");
}
{
  pitch("t-same-1", "Eve <eve@phi.com>", "Pitch one", 2);
  pitch("t-same-2", "Eve <eve@phi.com>", "Pitch two", 1);
  assert((await runSequenceDetection(api)) === 1, "one person on two threads gets one card");
  const rows = [getSalesSequenceByThread("t-same-1"), getSalesSequenceByThread("t-same-2")];
  assert(rows.filter(Boolean).length === 1, "only one open row for that person");
}
{
  pitch("t-free-1", "Ravi <ravi@gmail.com>", "Pitch");
  pitch("t-free-2", "Sara <sara@gmail.com>", "Pitch");
  assert((await runSequenceDetection(api)) === 2, "two free-mail people are two separate prospects");
  assert(getSalesSequenceByThread("t-free-1")!.status === "proposed", "first free-mail card");
  assert(getSalesSequenceByThread("t-free-2")!.status === "proposed", "second free-mail card");
}

// ---- manual follow-ups count toward the 4 ----
{
  const me = { sentByMe: true, toProspect: true };
  const note = { sentByMe: true, toProspect: false };
  const reply = { sentByMe: false, toProspect: false };
  assert(countManualFollowups([me]) === 0, "the pitch alone is no follow-up");
  assert(countManualFollowups([me, me]) === 1, "one bump");
  assert(countManualFollowups([me, me, me, me]) === 3, "three bumps");
  assert(countManualFollowups([me, note, note]) === 0, "a note to self is no follow-up");
  assert(countManualFollowups([me, me, reply, me]) === 1, "a reply in between resets the count");

  assert(
    pitchCardText({ name: "Priya", email: "p@a.com", company: "A", subject: "S", manualFollowups: 1 }) ===
      "Looks like a sales pitch to Priya (p@a.com), A ('S'). You've already followed up once - Aadi will send up to 3 more. Start the follow-up sequence?",
    "one manual follow-up on the card",
  );
  assert(
    pitchCardText({ name: "Priya", email: "p@a.com", company: "A", subject: "S", manualFollowups: 2 }).includes(
      "You've already followed up twice - Aadi will send up to 2 more.",
    ),
    "two manual follow-ups on the card",
  );
  assert(
    evaluatePitchExclusion(facts({ manualFollowups: 3 }), env()) === null,
    "three bumps still leaves one step",
  );
  assert(
    evaluatePitchExclusion(facts({ manualFollowups: 4 }), env()) === "followups_used_up",
    "four bumps means no card",
  );
}
function bumped(threadId: string, to: string, subject: string, bumps: number): void {
  const now = Date.now();
  threads.set(
    threadId,
    Array.from({ length: bumps + 1 }, (_, index) => ({
      id: `${threadId}-m${index}`,
      from: `Vishnu Rajan <${ME}>`,
      to,
      subject: index === 0 ? subject : `Re: ${subject}`,
      sentAt: now - (bumps + 1 - index) * DAY,
      sent: true,
    })),
  );
}
{
  bumped("t-bump", "Bo <bo@psi.com>", "Pitch", 1);
  const before = telegram.sent.length;
  await runSequenceDetection(api);
  assert(telegram.sent.length === before + 1, "a bumped thread still gets a card");
  assert(
    card(telegram).includes("You've already followed up once - Aadi will send up to 3 more."),
    "the card counts the manual follow-up",
  );
  const row = getSalesSequenceByThread("t-bump")!;
  assert(row.manual_followups === 1, "the count is stored");
  const log = { edits: [] as string[], replies: [] as string[] };
  await handleSequenceCallback(callbackCtx(`seq:start:${row.id}`, log));
  const active = getSalesSequenceByThread("t-bump")!;
  assert(active.current_step === 2, "the sequence starts at step 2");
  const steps = listSalesSequenceSteps(row.id);
  assert(steps[0]!.status === "skipped" && steps[0]!.reason === "manual_followup", "his bump takes step 1");
  assert(steps.filter((step) => step.status === "planned").length === 3, "at most 3 more");
  assert(steps[1]!.scheduled_at !== null && steps[2]!.scheduled_at === null, "step 2 is next");
  assert(log.edits[0]?.includes("up to 3 more"), "the start message says how many");
}
{
  bumped("t-late-bump", "Cy <cy@omega.com>", "Pitch", 0);
  await runSequenceDetection(api);
  const row = getSalesSequenceByThread("t-late-bump")!;
  assert(row.manual_followups === 0, "no bump when the card went out");
  bumped("t-late-bump", "Cy <cy@omega.com>", "Pitch", 2);
  const log = { edits: [] as string[], replies: [] as string[] };
  await handleSequenceCallback(callbackCtx(`seq:start:${row.id}`, log));
  const active = getSalesSequenceByThread("t-late-bump")!;
  assert(active.manual_followups === 2 && active.current_step === 3, "Start recounts from the live thread");
}
{
  bumped("t-used-up", "Di <di@alpha.com>", "Pitch", 4);
  const before = telegram.sent.length;
  await runSequenceDetection(api);
  assert(telegram.sent.length === before, "four manual follow-ups means no card");
  assert(getSalesSequenceByThread("t-used-up") === undefined, "and no row");
  assert(
    (await previewCard("di@alpha.com", api)).includes("all 4 follow-ups"),
    "an explicit request gets the same refusal",
  );
  threads.delete("t-used-up");
}
{
  threads.set("t-self-notes", [
    { id: "n1", from: `V <${ME}>`, to: "Eli <eli@beta2.com>", subject: "Pitch", sentAt: Date.now() - 3 * DAY, sent: true },
  ]);
  await runSequenceDetection(api);
  assert(getSalesSequenceByThread("t-self-notes")!.manual_followups === 0, "the lone pitch counts as zero");
}

// ---- forwarded and non-owner paths ----
{
  let threw = false;
  try {
    await startSequenceFromTool("Priya", { userText: "start a sequence for Priya" }, api);
  } catch {
    threw = true;
  }
  assert(threw, "the tool refuses a turn without owner confirmation");

  pitch("t-tool", "Tia <tia@phi.com>", "Pitch");
  const confirmation = { chatId: 1, messageId: 5 };
  const sentBefore = telegram.sent.length;
  const clear = await startSequenceFromTool(
    "tia@phi.com",
    { confirmation, userText: "start a sequence for Tia" },
    api,
  );
  assert(clear.startsWith("Start card sent"), "a clear phrase shows the card");
  assert(getSalesSequenceByThread("t-tool")!.status === "proposed", "the tool never enrols");


}

// ---- schema guards ----
{
  const first = createProposedSalesSequence({
    threadId: "t-dup-a",
    prospectEmail: "dup@sigma.com",
    prospectDomain: "sigma.com",
    prospectKey: "dup@sigma.com",
    prospectName: "Dup",
    prospectCompany: "Sigma",
    subject: "A",
    originalMessageId: "a",
    originalSentAt: new Date().toISOString(),
    manualFollowups: 0,
    classifierConfidence: null,
    classifierReason: null,
  });
  const second = createProposedSalesSequence({
    threadId: "t-dup-b",
    prospectEmail: "dup@sigma.com",
    prospectDomain: "sigma.com",
    prospectKey: "dup@sigma.com",
    prospectName: "Dup",
    prospectCompany: "Sigma",
    subject: "B",
    originalMessageId: "b",
    originalSentAt: new Date().toISOString(),
    manualFollowups: 0,
    classifierConfidence: null,
    classifierReason: null,
  });
  const colleague = createProposedSalesSequence({
    threadId: "t-dup-c",
    prospectEmail: "other@sigma.com",
    prospectDomain: "sigma.com",
    prospectKey: "other@sigma.com",
    prospectName: "Other",
    prospectCompany: "Sigma",
    subject: "C",
    originalMessageId: "c",
    originalSentAt: new Date().toISOString(),
    manualFollowups: 0,
    classifierConfidence: null,
    classifierReason: null,
  });
  assert(first !== undefined && second === undefined, "the database allows one open sequence per person");
  assert(colleague !== undefined, "a colleague at the same company gets their own");
}

// ---- his own team on Cc: offered, enrolled, kept for follow-up 1 only ----
{
  const SELF_ALIAS = "vishnu.self@selftest.example";
  const previousSelf = process.env.SELF_EMAIL_ADDRESSES;
  process.env.SELF_EMAIL_ADDRESSES = SELF_ALIAS;
  const sent = (threadId: string, index: number, to: string, cc: string, daysAgo: number) => ({
    id: `${threadId}-m${index}`,
    from: `Vishnu Rajan <${ME}>`,
    to,
    cc,
    subject: index === 0 ? "IraVoice for Sigma" : "Re: IraVoice for Sigma",
    sentAt: Date.now() - daysAgo * DAY,
    sent: true,
  });
  const propose = (threadId: string, email: string, manual = 0) =>
    createProposedSalesSequence({
      threadId,
      prospectEmail: email,
      prospectDomain: email.split("@")[1]!,
      prospectKey: email,
      prospectName: "Gita Rao",
      prospectCompany: "Sigma",
      subject: "IraVoice for Sigma",
      originalMessageId: `${threadId}-m0`,
      originalSentAt: new Date().toISOString(),
      manualFollowups: manual,
      classifierConfidence: 0.9,
      classifierReason: "pitch",
    })!;

  threads.set("t-team-cc", [
    sent("t-team-cc", 0, "Gita Rao <gita@sigma2.com>", `Sam Iyer <sam@epicode.in>, Vishnu <${SELF_ALIAS}>`, 1),
  ]);
  threads.set("t-team-cc-bump", [
    sent("t-team-cc-bump", 0, "Hana <hana@sigma3.com>", "Sam Iyer <sam@epicode.in>", 3),
    sent("t-team-cc-bump", 1, "Hana <hana@sigma3.com>", "", 2),
  ]);
  threads.set("t-team-to-earlier", [
    sent("t-team-to-earlier", 0, "Sam Iyer <sam@epicode.in>", "", 3),
    sent("t-team-to-earlier", 1, "Ivy <ivy@sigma4.com>", "", 2),
  ]);
  threads.set("t-partner-cc-earlier", [
    sent("t-partner-cc-earlier", 0, "Jo <jo@sigma5.com>", "Pia <pia@pinnacle.in>", 3),
    sent("t-partner-cc-earlier", 1, "Jo <jo@sigma5.com>", "", 2),
  ]);
  const rows = await detectPitches({ lookbackDays: 21 });
  const byThread = new Map(rows.map((row) => [row.threadId, row]));
  assert(byThread.get("t-team-cc")?.exclusion === null, `a colleague on Cc is offerable, got ${byThread.get("t-team-cc")?.exclusion}`);
  assert(byThread.get("t-team-cc")?.prospect?.email === "gita@sigma2.com", "the prospect is the one in To");
  assert(byThread.get("t-team-cc-bump")?.exclusion === null, `a colleague on Cc of an earlier email is offerable, got ${byThread.get("t-team-cc-bump")?.exclusion}`);
  assert(byThread.get("t-team-to-earlier")?.exclusion === "other_recipient_in_thread", "a colleague in To of an earlier email still blocks");
  assert(byThread.get("t-partner-cc-earlier")?.exclusion === "other_recipient_in_thread", "a partner on Cc of an earlier email still blocks");

  // Start on the pitch with Sam and his own alias on Cc.
  const row = propose("t-team-cc", "gita@sigma2.com");
  const log = { edits: [] as string[], replies: [] as string[] };
  await handleSequenceCallback(callbackCtx(`seq:start:${row.id}`, log));
  const active = getSalesSequenceByThread("t-team-cc")!;
  assert(active.status === "active", `Start enrols with his own team on Cc: ${log.edits[0] ?? log.replies[0]}`);
  assert(active.prospect_email === "gita@sigma2.com", "the enrolled prospect is unchanged");
  const steps = listSalesSequenceSteps(row.id);
  assert(steps.length === 4, "four step rows exist");
  assert(steps[0]!.cc === `sam@epicode.in, ${SELF_ALIAS}`, `follow-up 1 keeps the colleague and his own address on Cc: ${steps[0]!.cc}`);
  assert(steps.slice(1).every((step) => step.cc === null), "follow-ups 2-4 have no Cc");

  // He bumped once himself: his bump took follow-up 1, so no sequence step has a Cc.
  const bumpRow = propose("t-team-cc-bump", "hana@sigma3.com", 1);
  await handleSequenceCallback(callbackCtx(`seq:start:${bumpRow.id}`, log));
  const bumped = getSalesSequenceByThread("t-team-cc-bump")!;
  assert(bumped.status === "active" && bumped.current_step === 2, "an earlier Cc does not block Start");
  const bumpSteps = listSalesSequenceSteps(bumpRow.id);
  assert(bumpSteps[0]!.status === "skipped", "his bump is follow-up 1");
  assert(bumpSteps.every((step) => step.cc === null), "the sequence never copies the colleague from follow-up 2 on");

  // A colleague moved into To before the tap: Start refuses.
  threads.set("t-team-to-now", [
    sent("t-team-to-now", 0, "Kai <kai@sigma6.com>", "Sam Iyer <sam@epicode.in>", 1),
  ]);
  const toRow = propose("t-team-to-now", "kai@sigma6.com");
  threads.get("t-team-to-now")!.push(
    sent("t-team-to-now", 1, "Kai <kai@sigma6.com>, Sam Iyer <sam@epicode.in>", "", 0.5),
  );
  const refusedLog = { edits: [] as string[], replies: [] as string[] };
  await handleSequenceCallback(callbackCtx(`seq:start:${toRow.id}`, refusedLog));
  const refusedRow = getSalesSequenceByThread("t-team-to-now")!;
  assert(refusedRow.status === "stopped" && refusedRow.stop_reason === "excluded:colleague_on_email", "a colleague in To still blocks Start");
  assert(refusedLog.edits[0]?.includes("a colleague is on the email"), "and says why");
  assert(listSalesSequenceSteps(toRow.id).length === 0, "no steps when Start is refused");

  if (previousSelf === undefined) {
    delete process.env.SELF_EMAIL_ADDRESSES;
  } else {
    process.env.SELF_EMAIL_ADDRESSES = previousSelf;
  }
}

// ---- Stage 2 has no send path ----
assert(mailCalls.length === 0, `nothing touched a send or draft API: ${mailCalls.join(",")}`);
for (const file of ["src/sequences.ts", "src/sequence_logic.ts", "src/tools/start_sequence.ts"]) {
  const src = await readFile(file, "utf8");
  assert(!src.includes("messages.send"), `${file} must not call messages.send`);
  assert(!src.includes("drafts."), `${file} must not touch drafts`);
}
// ---- the startup rebuild: wider limits, the same rows, never a crash ----
const OLD_SALES_SCHEMA = `
  CREATE TABLE sales_sequences (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL,
    account TEXT NOT NULL DEFAULT 'work' CHECK (account = 'work'),
    prospect_email TEXT NOT NULL,
    prospect_domain TEXT NOT NULL,
    prospect_key TEXT NOT NULL,
    prospect_name TEXT NOT NULL DEFAULT '',
    prospect_company TEXT NOT NULL DEFAULT '',
    prospect_timezone TEXT,
    subject TEXT NOT NULL DEFAULT '',
    original_message_id TEXT NOT NULL,
    original_sent_at TEXT NOT NULL,
    status TEXT NOT NULL
      CHECK (status IN ('proposed', 'active', 'stopped', 'completed')),
    stop_reason TEXT,
    current_step INTEGER NOT NULL DEFAULT 1 CHECK (current_step BETWEEN 1 AND 4),
    steps_sent INTEGER NOT NULL DEFAULT 0 CHECK (steps_sent BETWEEN 0 AND 4),
    manual_followups INTEGER NOT NULL DEFAULT 0 CHECK (manual_followups BETWEEN 0 AND 3),
    original_ask TEXT CHECK (original_ask IN ('demo', 'partnership_call', 'meeting')),
    next_step_at TEXT,
    enrolled_at TEXT,
    classifier_confidence REAL,
    classifier_reason TEXT,
    card_message_id INTEGER,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (account, thread_id)
  );
  CREATE UNIQUE INDEX idx_sales_sequences_open_prospect
    ON sales_sequences (prospect_key)
    WHERE status IN ('proposed', 'active');
  CREATE TABLE sales_sequence_steps (
    sequence_id INTEGER NOT NULL REFERENCES sales_sequences (id),
    step_no INTEGER NOT NULL CHECK (step_no BETWEEN 1 AND 4),
    scheduled_at TEXT,
    draft_text TEXT,
    check_result TEXT,
    status TEXT NOT NULL DEFAULT 'planned'
      CHECK (status IN ('planned', 'sending', 'sent', 'blocked', 'skipped')),
    sent_message_id TEXT,
    sent_at TEXT,
    reason TEXT,
    draft_id TEXT,
    claimed_at TEXT,
    blocked_at TEXT,
    waiting_ping_at TEXT,
    slot_lines TEXT,
    PRIMARY KEY (sequence_id, step_no)
  );
  CREATE INDEX idx_sales_sequence_steps_sent_message
    ON sales_sequence_steps (sent_message_id);
  ALTER TABLE sales_sequences ADD COLUMN prospect_timezone_source TEXT;
  ALTER TABLE sales_sequence_steps ADD COLUMN cc TEXT;
`;

function oldSalesDatabase(file = ":memory:"): Database.Database {
  const handle = new Database(file);
  handle.pragma("foreign_keys = ON");
  handle.exec(OLD_SALES_SCHEMA);
  const insert = handle.prepare(
    `INSERT INTO sales_sequences (thread_id, prospect_email, prospect_domain, prospect_key, prospect_name,
       subject, original_message_id, original_sent_at, status, current_step, steps_sent, manual_followups,
       original_ask, next_step_at, enrolled_at, prospect_timezone, prospect_timezone_source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insert.run("th-a", "ann@a.example", "a.example", "ann@a.example", "Ann", "Pitch A", "ma", "2026-11-01T05:00:00.000Z",
    "active", 2, 1, 0, "demo", "2026-11-25T05:00:00.000Z", "2026-11-02T05:00:00.000Z", "Asia/Kolkata", "email");
  insert.run("th-b", "ben@b.example", "b.example", "ben@b.example", "Ben", "Pitch B", "mb", "2026-10-01T05:00:00.000Z",
    "completed", 4, 4, 0, null, null, "2026-10-02T05:00:00.000Z", null, null);
  const step = handle.prepare(
    `INSERT INTO sales_sequence_steps (sequence_id, step_no, scheduled_at, draft_text, status, sent_message_id, sent_at, cc)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  step.run(1, 1, "2026-11-03T05:00:00.000Z", "Hi Ann", "sent", "s1", "2026-11-03T05:00:00.000Z", "sam@epicode.in");
  for (const stepNo of [2, 3, 4]) {
    step.run(1, stepNo, stepNo === 2 ? "2026-11-25T05:00:00.000Z" : null, null, "planned", null, null, null);
  }
  for (const stepNo of [1, 2, 3, 4]) {
    step.run(2, stepNo, null, `Hi Ben ${stepNo}`, "sent", `b${stepNo}`, "2026-10-05T05:00:00.000Z", null);
  }
  return handle;
}

function salesRows(handle: Database.Database): { sequences: Array<Record<string, unknown>>; steps: Array<Record<string, unknown>> } {
  return {
    sequences: handle.prepare("SELECT * FROM sales_sequences ORDER BY id").all() as Array<Record<string, unknown>>,
    steps: handle.prepare("SELECT * FROM sales_sequence_steps ORDER BY sequence_id, step_no").all() as Array<Record<string, unknown>>,
  };
}

function sameOldColumns(before: Array<Record<string, unknown>>, after: Array<Record<string, unknown>>): boolean {
  return before.length === after.length &&
    before.every((row, index) => Object.keys(row).every((column) => row[column] === after[index]![column]));
}

function tableSql(handle: Database.Database, name: string): string {
  return (handle.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as { sql: string } | undefined)?.sql ?? "";
}

{
  const handle = oldSalesDatabase();
  const before = salesRows(handle);
  assert(migrateSalesSequenceLimits(handle) === "rebuilt", "an old database is rebuilt");
  const after = salesRows(handle);
  assert(sameOldColumns(before.sequences, after.sequences), "every sequence row is unchanged");
  assert(sameOldColumns(before.steps, after.steps), "every step row is unchanged, Cc included");
  assert(
    after.sequences.every((row) => row.total_steps === 4 && row.step_days === null && row.cta === null && row.command_key === null),
    "old sequences keep 4 steps, the default gap and the inferred ask",
  );
  assert(tableSql(handle, "sales_sequence_steps").includes("step_no BETWEEN 1 AND 9"), "steps now go up to 9");
  assert(tableSql(handle, "sales_sequences").includes("current_step BETWEEN 1 AND 9"), "and so does the current step");
  assert((handle.pragma("foreign_key_check") as unknown[]).length === 0, "foreign keys hold");
  assert(handle.pragma("integrity_check", { simple: true }) === "ok", "integrity holds");
  assert(handle.pragma("foreign_keys", { simple: true }) === 1, "foreign keys are back on");
  assert(
    (handle.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_sales_%' ORDER BY name").all() as Array<{ name: string }>)
      .map((row) => row.name).join(",") === "idx_sales_sequence_steps_sent_message,idx_sales_sequences_open_prospect,idx_sales_sequences_open_thread",
    "the indexes are back, with one open sequence per thread",
  );
  let blocked = false;
  try {
    handle.prepare("INSERT INTO sales_sequence_steps (sequence_id, step_no, status) VALUES (999, 1, 'planned')").run();
  } catch {
    blocked = true;
  }
  assert(blocked, "a step for a missing sequence is still refused");
  handle.prepare("INSERT INTO sales_sequence_steps (sequence_id, step_no, status) VALUES (1, 9, 'planned')").run();
  assert(migrateSalesSequenceLimits(handle) === "skipped", "a rebuilt database is left alone");
  handle.close();
}

async function quietErrors<T>(run: () => T | Promise<T>): Promise<{ value: T; errors: string[] }> {
  const errors: string[] = [];
  const original = console.error;
  console.error = (...items: unknown[]) => errors.push(items.join(" "));
  try {
    return { value: await run(), errors };
  } finally {
    console.error = original;
  }
}

{
  // Fails before anything changes: the work table's name is taken.
  const handle = oldSalesDatabase();
  handle.exec("CREATE TABLE sales_sequences_rebuild (x TEXT)");
  const before = salesRows(handle);
  const { value, errors } = await quietErrors(() => migrateSalesSequenceLimits(handle));
  assert(value === "failed", "a blocked rebuild reports failure");
  assert(errors.length === 1 && /rebuild failed/i.test(errors[0]!) && /capped at 4/.test(errors[0]!), `one clear error line, got ${JSON.stringify(errors)}`);
  assert(tableSql(handle, "sales_sequence_steps").includes("step_no BETWEEN 1 AND 4"), "the old schema stays");
  const after = salesRows(handle);
  assert(JSON.stringify(after) === JSON.stringify(before), "nothing changed");
  assert(handle.pragma("foreign_keys", { simple: true }) === 1, "foreign keys are back on after a failure");
  handle.close();
}

{
  // Fails at the very end, after the old tables were dropped: everything rolls back.
  const handle = oldSalesDatabase();
  handle.pragma("foreign_keys = OFF");
  handle.prepare("INSERT INTO sales_sequence_steps (sequence_id, step_no, status) VALUES (999, 1, 'planned')").run();
  handle.pragma("foreign_keys = ON");
  const before = salesRows(handle);
  const { value, errors } = await quietErrors(() => migrateSalesSequenceLimits(handle));
  assert(value === "failed" && errors.length === 1, "a foreign-key problem fails the rebuild with one line");
  assert(tableSql(handle, "sales_sequences").includes("current_step BETWEEN 1 AND 4"), "the old sequences table is back");
  assert(tableSql(handle, "sales_sequence_steps").includes("step_no BETWEEN 1 AND 4"), "the old steps table is back");
  assert(tableSql(handle, "sales_sequences_rebuild") === "" && tableSql(handle, "sales_sequence_steps_rebuild") === "", "no work tables are left");
  assert(JSON.stringify(salesRows(handle)) === JSON.stringify(before), "every row is as it was");
  handle.close();
}

{
  // The app itself starts on a database whose rebuild fails, and caps at 4.
  const dir = mkdtempSync(join(tmpdir(), "aadi-rebuild-"));
  try {
    const file = join(dir, "aadi.db");
    const handle = oldSalesDatabase(file);
    handle.exec("CREATE TABLE sales_sequences_rebuild (x TEXT)");
    handle.close();
    const child = spawnSync(
      process.execPath,
      ["--import", "tsx", "-e", "import('./src/db.ts').then((m) => { console.log('CAP=' + m.salesSequenceStepCap() + ' ROWS=' + m.listActiveSalesSequences().length); })"],
      { env: { ...process.env, AADI_DB_PATH: file }, encoding: "utf8" },
    );
    assert(child.status === 0, `startup continues after a failed rebuild, exit ${child.status}: ${child.stderr}`);
    assert(child.stdout.includes("CAP=4 ROWS=1"), `it runs capped at 4 with its rows: ${child.stdout}`);
    const lines = child.stderr.split("\n").filter((line) => /rebuild failed/i.test(line));
    assert(lines.length === 1, `one error line at startup, got ${JSON.stringify(lines)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
assert(salesSequenceStepCap() === 9, "a fresh database allows 9 steps");

// ---- follow-ups by his own command: what actually happens ----
{
  settings.sequenceDetectionEnabled = false;
  let ownMessage = 300;
  const owner = (userText: string, extra: { modelCalled?: boolean; ownTurn?: boolean; messageId?: number } = {}) => ({
    confirmation: { chatId: 1, messageId: extra.messageId ?? ++ownMessage },
    userText,
    ownTurn: extra.ownTurn ?? true,
    modelCalled: extra.modelCalled ?? true,
  });
  const sentBefore = telegram.sent.length;
  pitch("t-cmd", "Mayur Galande <mayur@caia.example>", "IraVoice for Caia", 1);
  const turn = owner("start a 3-step follow-up to Mayur, 4 days apart, asking for a demo");
  const settingsArgs = { total_steps: 3, step_days: 4, cta: "ask for a demo" };
  const reply = await startSequenceFromTool("Mayur", turn, api, settingsArgs);
  assert(
    reply.startsWith("Started 3 follow-ups to Mayur Galande (mayur@caia.example), every 4 days, CTA: ask for a demo. First one goes "),
    `the owner's model-driven tool call enrols at once: ${reply}`,
  );
  assert(telegram.sent.length === sentBefore, "with no Start card");
  const row = getSalesSequenceByThread("t-cmd")!;
  assert(row.status === "active" && row.total_steps === 3 && row.step_days === 4 && row.cta === "ask for a demo", "his settings");
  assert(row.command_key === `msg:1:${turn.confirmation.messageId}`, "keyed to his message");
  assert(listSalesSequenceSteps(row.id).length === 3, "three steps");
  const pitchAt = threads.get("t-cmd")![0]!.sentAt;
  assert(Math.abs(new Date(row.next_step_at!).getTime() - (pitchAt + 4 * DAY)) < 5_000, "the first is 4 days after his email");
  // The same message again (a repeated model call): the same start, nothing more.
  const again = await startSequenceFromTool("Mayur Galande", turn, api, settingsArgs);
  assert(again === reply && listSalesSequenceSteps(row.id).length === 3, `enrolled once: ${again}`);
  const later = await startSequenceFromTool("Mayur", owner("start a 3-step follow-up to Mayur"), api);
  assert(later.startsWith("Not started"), `a new message for the same person is refused: ${later}`);

  pitch("t-cmd-default", "Neeraja <neeraja@nu.example>", "Pitch for Neeraja", 1);
  const plain = await startSequenceFromTool("Neeraja", owner("start a sequence for Neeraja"), api);
  assert(plain.startsWith("Started 3 follow-ups to Neeraja (neeraja@nu.example), every 2 days, CTA: same ask as your email."), plain);

  // A call without model provenance needs a Start tap, even on the owner's turn.
  // The tap enrols exactly the settings shown on the card.
  pitch("t-cmd-non-model", "Farah <farah@fa.example>", "Pitch for Farah", 1);
  const cardsBefore = telegram.sent.length;
  const farahTurn = owner("start 2 follow-ups for Farah every 5 days, asking for a demo", { modelCalled: false });
  const cardReply = await startSequenceFromTool("Farah", farahTurn, api, { total_steps: 2, step_days: 5, cta: "ask for a demo" });
  assert(cardReply.startsWith("Start card sent for Farah (farah@fa.example):"), `the non-model call only offers a card: ${cardReply}`);
  assert(cardReply.includes("Nothing is enrolled until you tap Start."), "and says so");
  const farahCard = telegram.sent[telegram.sent.length - 1] ?? "";
  assert(telegram.sent.length === cardsBefore + 1, "one card");
  assert(
    farahCard.includes("2 follow-ups, every 5 days, CTA: ask for a demo"),
    `the card shows what was understood: ${farahCard}`,
  );
  const farah = getSalesSequenceByThread("t-cmd-non-model")!;
  assert(farah.status === "proposed", "nothing enrolled yet");
  const tapLog = { edits: [] as string[], replies: [] as string[] };
  // The card's own Start carries the message that set it.
  await handleSequenceCallback(callbackCtx(`seq:start:${farah.id}:${farahTurn.confirmation.messageId}`, tapLog));
  const tapped = getSalesSequenceByThread("t-cmd-non-model")!;
  assert(tapped.status === "active" && tapped.total_steps === 2 && tapped.step_days === 5 && tapped.cta === "ask for a demo", "Start enrols exactly that");
  assert(listSalesSequenceSteps(tapped.id).length === 2, "two steps");
  assert(tapLog.edits[0]?.startsWith("Started 2 follow-ups to Farah"), `the card reports it: ${tapLog.edits[0]}`);

  // Two cards for one thread: each Start enrols only what its own card showed. The
  // older card is out of date once a newer one replaced it.
  const markups: unknown[] = [];
  let cardMessage = 9000;
  const cardsApi = {
    sendMessage: async (_chat: unknown, text: string, extra?: { reply_markup?: unknown }) => {
      telegram.sent.push(text);
      markups.push(extra?.reply_markup);
      cardMessage += 1;
      return { message_id: cardMessage, date: 0, chat: { id: 1, type: "private" }, text };
    },
    editMessageText: async () => true,
  } as unknown as Api;
  pitch("t-cmd-twocards", "Gauri <gauri@ga.example>", "Pitch for Gauri", 1);
  const firstCard = await startSequenceFromTool(
    "Gauri",
    owner("start 2 follow-ups for Gauri every 3 days", { modelCalled: false }),
    cardsApi, { total_steps: 2, step_days: 3 },
  );
  assert(firstCard.startsWith("Start card sent for Gauri"), firstCard);
  const gauri = getSalesSequenceByThread("t-cmd-twocards")!;
  const firstButtons = markups[markups.length - 1];
  const secondCard = await startSequenceFromTool(
    "Gauri",
    owner("start 6 follow-ups for Gauri every 5 days", { modelCalled: false }),
    cardsApi, { total_steps: 6, step_days: 5 },
  );
  assert(secondCard.startsWith("Start card sent for Gauri"), secondCard);
  const secondButtons = markups[markups.length - 1];
  const startOf = (markup: unknown): string => {
    const rows = (markup as { inline_keyboard?: Array<Array<{ text: string; callback_data?: string }>> } | undefined)?.inline_keyboard ?? [];
    return rows.flat().find((button) => button.text === "Start")?.callback_data ?? "";
  };
  assert(startOf(firstButtons) !== "" && startOf(firstButtons) !== startOf(secondButtons), "each card has its own Start");
  const staleLog = { edits: [] as string[], replies: [] as string[] };
  await handleSequenceCallback(callbackCtx(startOf(firstButtons), staleLog));
  assert(getSalesSequence(gauri.id)!.status === "proposed", "the older card enrols nothing");
  assert(
    [...staleLog.edits, ...staleLog.replies].some((text) => text.includes("out of date")),
    `and says it's out of date: ${JSON.stringify(staleLog)}`,
  );
  const freshLog = { edits: [] as string[], replies: [] as string[] };
  await handleSequenceCallback(callbackCtx(startOf(secondButtons), freshLog));
  const gauriActive = getSalesSequence(gauri.id)!;
  assert(gauriActive.status === "active" && gauriActive.total_steps === 6 && gauriActive.step_days === 5, "the newest card enrols what it showed");

  // He followed up himself after an older proposal: the card's 2 means 2 from Aadi.
  pitch("t-cmd-bumped", "Ira Sen <ira@ir.example>", "Pitch for Ira", 2);
  const oldProposal = createProposedSalesSequence({
    threadId: "t-cmd-bumped",
    prospectEmail: "ira@ir.example",
    prospectDomain: "ir.example",
    prospectKey: prospectKey("ira@ir.example"),
    prospectName: "Ira Sen",
    prospectCompany: "Ir",
    subject: "Pitch for Ira",
    originalMessageId: "t-cmd-bumped-m1",
    originalSentAt: new Date(Date.now() - 2 * DAY).toISOString(),
    manualFollowups: 0,
    classifierConfidence: 0.9,
    classifierReason: "pitch",
  })!;
  threads.get("t-cmd-bumped")!.push({
    id: "t-cmd-bumped-m2",
    from: `Vishnu Rajan <${ME}>`,
    to: "Ira Sen <ira@ir.example>",
    subject: "Re: Pitch for Ira",
    sentAt: Date.now() - DAY,
    sent: true,
  });
  const iraTurn = owner("start 2 follow-ups for Ira", { modelCalled: false });
  const iraCard = await startSequenceFromTool("Ira", iraTurn, cardsApi, { total_steps: 2 });
  assert(iraCard.startsWith("Start card sent for Ira Sen"), iraCard);
  const iraLog = { edits: [] as string[], replies: [] as string[] };
  await handleSequenceCallback(callbackCtx(`seq:start:${oldProposal.id}:${iraTurn.confirmation.messageId}`, iraLog));
  const ira = getSalesSequence(oldProposal.id)!;
  assert(ira.status === "active", `the card enrols: ${JSON.stringify(iraLog)}`);
  assert(ira.manual_followups === 1 && ira.total_steps === 3, `his own bump plus the 2 the card offered: ${ira.manual_followups}/${ira.total_steps}`);
  assert(
    listSalesSequenceSteps(ira.id).filter((step) => step.status === "planned").length === 2,
    "exactly 2 automatic follow-ups, as the card said",
  );

  // A detection card shown before a command card is out of date too.
  pitch("t-cmd-detected", "Hema <hema@he.example>", "Pitch for Hema", 1);
  const detected = createProposedSalesSequence({
    threadId: "t-cmd-detected",
    prospectEmail: "hema@he.example",
    prospectDomain: "he.example",
    prospectKey: prospectKey("hema@he.example"),
    prospectName: "Hema",
    prospectCompany: "He",
    subject: "Pitch for Hema",
    originalMessageId: "t-cmd-detected-m1",
    originalSentAt: new Date().toISOString(),
    manualFollowups: 0,
    classifierConfidence: 0.9,
    classifierReason: "pitch",
  })!;
  await startSequenceFromTool("Hema", owner("start 5 follow-ups for Hema", { modelCalled: false }), cardsApi, { total_steps: 5 });
  const oldTap = { edits: [] as string[], replies: [] as string[] };
  await handleSequenceCallback(callbackCtx(`seq:start:${detected.id}`, oldTap));
  assert(getSalesSequence(detected.id)!.status === "proposed", "the older detection card can't enrol the command's settings");

  // Not his own turn (a delegated goal or a workflow): a card.
  pitch("t-cmd-deleg", "Olufemi <olufemi@omicron.example>", "Pitch for Olufemi", 1);
  const delegated = await startSequenceFromTool("Olufemi", owner("start 3 follow-ups for Olufemi", { ownTurn: false }), api);
  assert(delegated.startsWith("Start card sent") && getSalesSequenceByThread("t-cmd-deleg")!.status === "proposed", delegated);

  // An explicit tool preview shows the Start card and leaves the sequence proposed.
  pitch("t-cmd-preview", "Pamposh <pamposh@pi3.example>", "Pitch for Pamposh", 1);
  const preview = await startSequenceFromTool("Pamposh", owner("show me a follow-up card for Pamposh"), api, { preview: true });
  assert(preview.startsWith("Start card sent for Pamposh") && preview.includes("Nothing is enrolled until you tap Start."), preview);
  assert(getSalesSequenceByThread("t-cmd-preview")?.status === "proposed", "a preview does not enrol the sequence");
  // Exclusions refuse with their reason, card or not. The newest email decides.
  pitch("t-cmd-old", "Rayyan <rayyan@rho2.example>", "Old pitch", 10);
  pitch("t-cmd-new", "Rayyan <rayyan@rho2.example>", "New pitch", 1, "Rajiv <rajiv@rho2.example>");
  const newest = await startSequenceFromTool("Rayyan", owner("start follow-ups for Rayyan"), api);
  assert(newest.startsWith("Start card sent for Rayyan (rayyan@rho2.example)") && newest.includes("rajiv@rho2.example on Cc won't be copied"), newest);
  assert(!getSalesSequenceByThread("t-cmd-old") && getSalesSequenceByThread("t-cmd-new")?.status === "proposed", "an outsider on Cc is left out, on a Start card only");
  for (const [threadId, to, label] of [
    ["t-cmd-partner", "Siobhan <siobhan@pinnacle.in>", "partner_or_self_domain"],
    ["t-cmd-colleague", "Tomasz <tomasz@tau2.example>, Sam <sam@epicode.in>", "colleague_on_email"],
    ["t-cmd-two", "Urvashi <urvashi@up.example>, Vikrant <vikrant@up.example>", "multiple_recipients"],
  ] as const) {
    pitch(threadId, to, `Pitch ${threadId}`, 1);
    const first = to.split("<")[0]!.trim();
    const refused = await startSequenceFromTool(first, owner(`start 3 follow-ups for ${first}`), api);
    assert(refused.includes(EXCLUSION_LABELS[label]), `${label} still refuses with its reason: ${refused}`);
    assert(getSalesSequenceByThread(threadId)?.status !== "active", `${label}: nothing active`);
  }

  // The configured database cap is applied after validating the tool settings.
  setSalesSequenceStepCapForTests(4);
  try {
    pitch("t-cmd-cap", "Wesley <wesley@we.example>", "Pitch for Wesley", 1);
    const capped = await startSequenceFromTool("Wesley", owner("Please set up follow-ups"), api, { total_steps: 5 });
    assert(capped.startsWith("Started 4 follow-ups to Wesley") && capped.includes("Capped at 4 additional follow-ups"), capped);
  } finally {
    setSalesSequenceStepCapForTests(undefined);
  }

  pitch("t-cmd-out-of-range", "Leena <leena@le.example>", "Pitch for Leena", 1, "Sam <sam@epicode.in>");
  const capped = await tools.start_sequence!.handler({
    prospect: "Leena", total_steps: 20, step_days: 30, cta: "Request a demo", cc_first_only: false,
  }, { ...owner("Please set up the outreach.", { messageId: 8123 }), iteration: 1, calledTools: ["start_sequence"] });
  assert(capped.includes("Adjusted 20 requested follow-ups to 6"), capped);
  assert(capped.includes("Adjusted the interval from 30 to 14 days"), capped);
  const bounded = getSalesSequenceByThread("t-cmd-out-of-range")!;
  assert(bounded.status === "active" && bounded.total_steps === 6 && bounded.step_days === 14, "the capped settings reach the database");
  assert(bounded.cta === "Request a demo" && bounded.cc_first_only === 0, "the CTA and Cc policy reach the database");
  assert(listSalesSequenceSteps(bounded.id).every(step => step.cc === "sam@epicode.in"), "the opted-in Cc is stored on every step");

  // Replying to an Aadi message about an email: that message only says which email.
  const draftCard = createPendingAction("d-unsent", null, "work");
  setPendingActionTelegramMessage(draftCard.id, 7001);
  const unsentTurn = owner("put this email in a follow up sequence");
  bindRepliedMessageForTurn(1, unsentTurn.confirmation.messageId, 7001);
  const onDraft = await startSequenceFromTool("", unsentTurn, api, { source: "replied_email" });
  assert(onDraft.startsWith("Start card sent for Uma Rao (uma@uh.example)"), onDraft);
  assert(getSalesSequenceByThread("draft:d-unsent")?.status === "proposed", "an unsent draft gets a Start card and enrols nothing");
  pitch("t-sent-cmd", "Umaima <umaima@upsilon.example>", "Hello Umaima", 0);
  claimCommandSend({ key: "msg:1:150:umaima@upsilon.example", account: "work", threadId: null });
  recordCommandSendSent("msg:1:150:umaima@upsilon.example", "t-sent-cmd-m1");
  setCommandSendTelegramMessage("msg:1:150:umaima@upsilon.example", 7002);
  const sentTurn = owner("add this to follow-ups");
  bindRepliedMessageForTurn(1, sentTurn.confirmation.messageId, 7002);
  const fromSent = await startSequenceFromTool("", sentTurn, api, { source: "replied_email" });
  assert(fromSent.startsWith("Started 3 follow-ups to Umaima (umaima@upsilon.example)"), fromSent);
  pitch("t-sent-draft", "Valtteri <valtteri@vee.example>", "Hello Valtteri", 0);
  const sentCard = createPendingAction("d-sent", null, "work");
  setPendingActionTelegramMessage(sentCard.id, 7003);
  transitionPendingAction(sentCard.id, "pending", "sent");
  setPendingActionSentMessage(sentCard.id, "t-sent-draft-m1");
  const draftTurn = owner("put this email in a follow-up sequence, 2 follow-ups");
  bindRepliedMessageForTurn(1, draftTurn.confirmation.messageId, 7003);
  const fromDraft = await startSequenceFromTool("", draftTurn, api, { source: "replied_email", total_steps: 2 });
  assert(fromDraft.startsWith("Started 2 follow-ups to Valtteri (valtteri@vee.example)"), fromDraft);
  const unknownTurn = owner("add this to follow-ups");
  bindRepliedMessageForTurn(1, unknownTurn.confirmation.messageId, 9999);
  const unknown = await startSequenceFromTool("", unknownTurn, api, { source: "replied_email" });
  assert(unknown.startsWith("Not started: reply to a message about a sent email"), unknown);

  const early = await startSequenceFromTool("", owner("Please prepare the follow-ups"), api, { source: "current_send" });
  assert(early.startsWith("Not started yet"), early);
  settings.sequenceDetectionEnabled = true;
}

{
  const logs: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => logs.push(args.join(" "));
  pitch("t-log", "Secret Name <secret@tau.com>", "Secret subject");
  threads.get("t-log")![0]!.body = "secret body";
  await runSequenceDetection(api);
  console.log = original;
  const joined = logs.join("\n");
  assert(!/secret/i.test(joined), "logs carry no names, addresses, subjects or bodies");
}

setGoogleAccountForTests(undefined);
setGmailClientForTests(undefined);
setCompleteForTests(undefined);
console.log("test-sequences: ok");
