// Scheduled emails follow every approved edit, and the worker never sends a stale copy.
// Fake Gmail, fake Telegram, stub models, an in-memory database. Nothing real is sent.
import type { Api, Context } from "grammy";
import type { gmail_v1 } from "googleapis";
import { applyToSchedule, focusSelectedDraft, getPendingAction } from "../src/action_context.ts";
import { cardsAwaitingApproval, handleApprovalCallback, queueDraftApproval, setApprovalsTestHooks } from "../src/approvals.ts";
import { sendEmailFromTool, setCommandEmailTestHooks } from "../src/command_email.ts";
import { config } from "../src/config.ts";
import { checkUnresolvedWrites } from "../src/release_check.ts";
import { handler as editScheduledEmail } from "../src/tools/edit_scheduled_email.ts";
import {
  createScheduledSend,
  db,
  getClosedEmailContext,
  listDueScheduledSends,
  unconfirmedDraftDelivery,
  getScheduledSend,
  getPendingAction as getApprovalActionById,
  latestDraftAction,
  getTask,
  listOpenScheduledSends,
  listScheduledSendsForDraft,
  recordKnownRecipient,
  transitionScheduledSend,
  type ScheduledSendRecord,
} from "../src/db.ts";
import { setGoogleAccountForTests, type LoadedGoogleAccount } from "../src/google/auth.ts";
import { setGmailClientForTests } from "../src/google/mail.ts";
import { setCompleteForTests, setRouteModelCompleteForTests, type CompleteParams, type CompleteResult } from "../src/llm.ts";
import { setLifecyclePhaseForTests, trackExternalWrite } from "../src/lifecycle.ts";
import { JOB, setRoleModel } from "../src/model_settings.ts";
import { setAgentModelSetting } from "../src/models/agent_models.ts";
import { cancelScheduledSendFromTool, fireScheduledSend, handleScheduledSendCallback, runScheduledSendTick } from "../src/scheduled_sends.ts";
import { handler as discardPendingDraft } from "../src/tools/discard_pending_draft.ts";
import { handler as draftNewEmail } from "../src/tools/draft_new_email.ts";
import { handler as readDraft } from "../src/tools/read_draft.ts";
import { handler as updateDraft } from "../src/tools/update_draft.ts";
import { modelReply } from "./fakes.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    process.stderr.write(`${logged.slice(-15).join("\n")}\n`);
    throw new Error(message);
  }
}

if (process.env.AADI_DB_PATH !== ":memory:") {
  throw new Error("test-scheduled-edits.ts must run with AADI_DB_PATH=:memory:");
}

const log = console.log;
const logged: string[] = [];
const record = (...items: unknown[]): void => {
  logged.push(items.join(" "));
};
console.log = record;
console.error = record;
console.warn = record;

const ME = "vishnu.rajan@epicode.in";

// ---- fake Gmail: drafts in place, sent mail recorded, two people called Lata ----
interface SentMail {
  to: string;
  cc: string;
  subject: string;
  body: string;
  threadId?: string;
  inReplyTo: string;
}
const sends: SentMail[] = [];
const GMAIL_SEND = { kind: "google POST", target: "gmail.googleapis.com/gmail/v1/users/me/messages/send" };
const GMAIL_DRAFT_SEND = { kind: "google POST", target: "gmail.googleapis.com/gmail/v1/users/me/drafts/send" };
/** How Gmail answers a draft send (his tap on a card). never: no case here should send one. */
const draftSend = { mode: "never" as "never" | "ok" | "reject" | "silent" | "shutdown", sent: [] as string[] };
type StoredDraft = {
  to: string;
  cc: string;
  subject: string;
  body: string;
  inReplyTo?: string;
  references?: string;
  threadId?: string;
};
/** Threads he can reply to. Raghavendra wrote "Voice AI Discussion". */
const threads = new Map([
  [
    "voice-thread",
    {
      subject: "Voice AI Discussion",
      from: "Raghavendra KV <raghavendra.kv@tenxpipe.com>",
      messageId: "<voice-1@tenxpipe.com>",
    },
  ],
]);
/** Each mailbox keeps its own drafts, as Gmail does. */
const mailboxes = { work: new Map<string, StoredDraft>(), personal: new Map<string, StoredDraft>() };
const drafts = mailboxes.work;
let draftCounter = 0;
/** Runs inside Gmail's send call: the worker has already claimed the row. */
let duringSend: (() => Promise<void>) | undefined;

function headerOf(raw: string, name: string): string {
  const block = raw.split(/\r?\n\r?\n/)[0] ?? "";
  return new RegExp(`^${name}: (.*)$`, "im").exec(block)?.[1]?.trim() ?? "";
}

function bodyOf(raw: string): string {
  const encoded = /Content-Transfer-Encoding: base64\r?\n\r?\n([A-Za-z0-9+/=\r\n]+)/.exec(raw)?.[1];
  if (encoded) {
    return Buffer.from(encoded.replace(/\s/g, ""), "base64").toString("utf8").trim();
  }
  return raw.split(/\r?\n\r?\n/).slice(1).join("\n").trim();
}

function storeDraft(store: Map<string, StoredDraft>, id: string, raw: string, threadId?: string): void {
  store.set(id, {
    inReplyTo: headerOf(raw, "In-Reply-To") || undefined,
    references: headerOf(raw, "References") || undefined,
    threadId: threadId ?? `thread-${id}`,
    to: headerOf(raw, "To"),
    cc: headerOf(raw, "Cc"),
    subject: headerOf(raw, "Subject"),
    body: bodyOf(raw),
  });
}

let lataSearches = 0;
const latas = [
  { id: "lata-1", from: "Lata Rao <lata@one.example>" },
  { id: "lata-2", from: "Lata Menon <lata.m@two.example>" },
];

function mailbox(account: "work" | "personal"): gmail_v1.Gmail {
  const drafts = mailboxes[account];
  const prefix = account === "work" ? "draft" : "pdraft";
  return {
  users: {
    getProfile: async () => ({ data: { emailAddress: ME } }),
    settings: {
      sendAs: { list: async () => ({ data: { sendAs: [{ sendAsEmail: ME, isDefault: true, signature: "" }] } }) },
    },
    messages: {
      list: async ({ q }: { q: string }) => {
        const lata = /\blata\b/i.test(q);
        lataSearches += lata ? 1 : 0;
        return { data: { messages: lata ? latas.map((item) => ({ id: item.id, threadId: item.id })) : [] } };
      },
      get: async ({ id }: { id: string }) => {
        const hit = latas.find((item) => item.id === id)!;
        return {
          data: {
            id,
            threadId: id,
            labelIds: ["INBOX"],
            payload: { headers: [{ name: "From", value: hit.from }, { name: "To", value: ME }] },
          },
        };
      },
      // Sends pass Aadi's shutdown gate, as the real Google client's requests do.
      send: ({ requestBody }: { requestBody: { raw: string } }) => trackExternalWrite(GMAIL_SEND, async () => {
        if (duringSend) {
          const hook = duringSend;
          duringSend = undefined;
          await hook();
        }
        const raw = Buffer.from(requestBody.raw, "base64url").toString("utf8");
        sends.push({
          to: headerOf(raw, "To"),
          cc: headerOf(raw, "Cc"),
          subject: headerOf(raw, "Subject"),
          body: bodyOf(raw),
          threadId: (requestBody as { threadId?: string }).threadId,
          inReplyTo: headerOf(raw, "In-Reply-To"),
        });
        return { data: { id: `sent-${sends.length}` } };
      }),
    },
    threads: {
      get: async ({ id }: { id: string }) => {
        const thread = threads.get(id);
        if (!thread) {
          throw Object.assign(new Error("not found"), { response: { status: 404 }, code: 404 });
        }
        return {
          data: {
            id,
            messages: [
              {
                id: `${id}-1`,
                threadId: id,
                labelIds: ["INBOX"],
                internalDate: "1700000000000",
                payload: {
                  headers: [
                    { name: "From", value: thread.from },
                    { name: "To", value: ME },
                    { name: "Subject", value: thread.subject },
                    { name: "Message-ID", value: thread.messageId },
                  ],
                },
              },
            ],
          },
        };
      },
    },
    drafts: {
      create: async ({ requestBody }: { requestBody: { message: { raw: string; threadId?: string } } }) => {
        draftCounter += 1;
        const id = `${prefix}-${draftCounter}`;
        storeDraft(drafts, id, Buffer.from(requestBody.message.raw, "base64url").toString("utf8"), requestBody.message.threadId);
        return { data: { id, message: { id, threadId: `thread-${id}` } } };
      },
      get: async ({ id }: { id: string }) => {
        const draft = drafts.get(id);
        if (!draft) {
          throw Object.assign(new Error("missing"), { code: 404 });
        }
        return {
          data: {
            id,
            message: {
              id,
              threadId: draft.threadId,
              payload: {
                headers: [
                  { name: "To", value: draft.to },
                  { name: "Cc", value: draft.cc },
                  { name: "Subject", value: draft.subject },
                  ...(draft.inReplyTo ? [{ name: "In-Reply-To", value: draft.inReplyTo }] : []),
                  ...(draft.references ? [{ name: "References", value: draft.references }] : []),
                ],
                mimeType: "text/plain",
                body: { data: Buffer.from(draft.body, "utf8").toString("base64url") },
              },
            },
          },
        };
      },
      update: async ({ id, requestBody }: { id: string; requestBody: { message: { raw: string; threadId?: string } } }) => {
        // Without a thread id, Gmail files the draft in a new thread of its own.
        const threadId = requestBody.message.threadId ?? `new-thread-${id}`;
        storeDraft(drafts, id, Buffer.from(requestBody.message.raw, "base64url").toString("utf8"), threadId);
        return { data: { id, message: { id, threadId } } };
      },
      delete: async ({ id }: { id: string }) => {
        drafts.delete(id);
        return { data: {} };
      },
      send: ({ requestBody }: { requestBody: { id: string } }) => {
        if (draftSend.mode === "shutdown") {
          setLifecyclePhaseForTests("draining");
        }
        // Draft sends pass Aadi's shutdown gate, as the real Google client's requests do.
        return trackExternalWrite(GMAIL_DRAFT_SEND, async () => {
          if (draftSend.mode === "reject") {
            throw Object.assign(new Error("Invalid draft"), { response: { status: 400 }, code: 400 });
          }
          if (draftSend.mode === "silent") {
            throw new Error("socket hang up");
          }
          if (draftSend.mode !== "ok") {
            throw new Error("a scheduled email must not send the Gmail draft");
          }
          draftSend.sent.push(requestBody.id);
          return { data: { id: `sent-${requestBody.id}-${draftSend.sent.length}`, threadId: `thread-${requestBody.id}` } };
        });
      },
    },
  },
  } as unknown as gmail_v1.Gmail;
}
const gmail = mailbox("work");
const personalGmail = mailbox("personal");

/** Runs on the first Google account lookup of a fire, after the worker has read its row. */
let duringPrepare: (() => void) | undefined;
const workAccount = { id: "work", tag: "work", label: "work", client: {} } as unknown as LoadedGoogleAccount;
const personalAccount = { id: "personal", tag: "personal", label: "personal", client: {} } as unknown as LoadedGoogleAccount;
setGoogleAccountForTests((id) => {
  if (duringPrepare) {
    const hook = duringPrepare;
    duringPrepare = undefined;
    hook();
  }
  return id === "personal" ? personalAccount : workAccount;
});
setGmailClientForTests((account) => (account.id === "personal" ? personalGmail : gmail));

const told: string[] = [];
/** Every Confirm button posted, newest last, as its callback data. */
const confirmButtons: string[] = [];
const telegram = {
  sendMessage: async (_chat: unknown, text: string, extra?: { reply_markup?: { inline_keyboard?: Array<Array<{ callback_data?: string }>> } }) => {
    told.push(text);
    for (const button of (extra?.reply_markup?.inline_keyboard ?? []).flat()) {
      if (button.callback_data?.startsWith("cmdsend:confirmsched:")) {
        confirmButtons.push(button.callback_data);
      }
    }
    return { message_id: 900 + told.length, date: 0, chat: { id: 1, type: "private" }, text };
  },
  editMessageText: async (_chat: unknown, _id: unknown, text: string) => {
    told.push(text);
    return true;
  },
} as unknown as Api;
setCommandEmailTestHooks({ telegram });
setApprovalsTestHooks({ telegram, gmailFor: (account) => (account === "personal" ? personalGmail : gmail) });

// ---- models: the Email Agent rewrites, the Command writer writes at send time ----
setAgentModelSetting("email", { primary: "anthropic:test-model-b", fallbacks: [] });
for (const job of [JOB.draftRevision, JOB.commandEmail, JOB.followupWriting]) {
  setRoleModel(job, "anthropic", "test-model-b", "test");
}
/** What the Email Agent was shown, newest last. */
const agentFacts: string[] = [];
const KYC_DRAFT =
  "Hi Raghavendra,\n\nEpicode can integrate with your dialer.\nWe will automate the KYC requirements: document capture and identity verification.\nHappy to start with a two-week pilot.";

/** Revises exactly the body it is shown, so a stale or missing body shows up in the result. */
function reviseShown(facts: string): string | undefined {
  const shown = /Current body:\n([\s\S]*?)\n\nVishnu's correction:\n([\s\S]*?)\n\n/.exec(facts);
  if (!shown) {
    return undefined;
  }
  const lines = shown[1]!.trimEnd().split("\n");
  const correction = shown[2]!.trim();
  if (/shorter/i.test(correction)) {
    return lines.slice(0, -1).join("\n");
  }
  if (/formal/i.test(correction)) {
    return lines.join("\n").replace(/^Hi /, "Dear ");
  }
  return `${lines.join("\n")}\n${correction.replace(/^(?:add this point:|mention that)\s*/i, "")}`;
}

function emailAgentReply(params: Pick<CompleteParams, "messages">): CompleteResult {
  const facts = params.messages.map((message) => (typeof message.content === "string" ? message.content : "")).join("\n");
  agentFacts.push(facts);
  if (/dialer|KYC/i.test(facts)) {
    return modelReply({ text: JSON.stringify({ subject: "Dialer and KYC", body: reviseShown(facts) ?? KYC_DRAFT }) });
  }
  const friday = /friday/i.test(facts) ? " The proposal will be shared Friday." : "";
  return modelReply({ text: JSON.stringify({ subject: "Agent subject", body: `Hi,\n\nHere is where the proposal stands.${friday}` }) });
}
setRouteModelCompleteForTests(async (_spec, params) => emailAgentReply(params));
const writerCalls: CompleteParams[] = [];
/** Runs while the Command writer is composing a copy at send time. */
let duringWrite: (() => void | Promise<void>) | undefined;
const standardModel = async (params: CompleteParams): Promise<CompleteResult> => {
  if (params.task === "command_send") {
    writerCalls.push(params);
    if (duringWrite) {
      const hook = duringWrite;
      duringWrite = undefined;
      await hook();
    }
    const asked = JSON.stringify(params.messages);
    const line = /Revised plan/.test(asked) ? "The revised plan is below." : "The note he asked for.";
    return modelReply({ text: JSON.stringify({ subject: "Writer subject", body: `Hi,\n\n${line}` }) });
  }
  if (params.task === "drafting") {
    return emailAgentReply(params);
  }
  return modelReply({ text: '{"facts":[]}' });
};
setCompleteForTests(standardModel);

// ---- time: two days out, 10:00 in Kolkata ----
const DAY_MS = 24 * 60 * 60 * 1000;
const istDate = (at: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(at);
const atIst = (date: string, time: string) => new Date(`${date}T${time}:00+05:30`);
const SEND_DAY = istDate(new Date(Date.now() + 2 * DAY_MS));
const FIRE = atIst(SEND_DAY, "10:01");

let messageId = 100;
const turnIn = (chatId: number, userText: string) => ({
  iteration: 1,
  calledTools: [] as string[],
  userText,
  confirmation: { chatId, messageId: ++messageId },
  // Dispatch marks his own chat turn; these direct calls stand in for it.
  ownTurn: true,
});
// What he says is the model's to read; these cases call the tool the model would choose
// (update_draft for a draft-bound schedule, edit_scheduled_email for a schedule-only one).
// C: the emails scheduled straight from his words (no draft card first) are to people he
// has emailed before; these cases are about edits reaching the schedule, not new addresses.
for (const email of ["priya@example.com", "gita@example.com", "jaya@example.com", "alice@example.com"]) {
  recordKnownRecipient(email, "test");
}
const requestOf = (id: number) =>
  JSON.parse(getScheduledSend(id)!.request) as {
    to: Array<{ query: string; mailbox: { email: string } }>;
    cc: Array<{ mailbox: { email: string } }>;
    subject?: string;
    finalSubject?: string;
    finalBody?: string;
    draftId?: string;
  };

/** A Gmail draft to this address, then "send it at 10" in the same chat. */
async function draftThenSchedule(chatId: number, address: string, subject: string): Promise<{ draftId: string; row: ScheduledSendRecord }> {
  const created = await draftNewEmail(
    { to: address, subject, body: "Hi,\n\nA first note about the proposal." },
    turnIn(chatId, `Draft an email to ${address} about the proposal`),
  );
  const draftId = /draft_id:\s*(\S+)/.exec(created)?.[1];
  assert(draftId, `the draft is created, got ${created}`);
  const words = `send it to ${address} on ${SEND_DAY} at 10am`;
  const { row } = await scheduleDraftByText(draftId, () => sendEmailFromTool(
    { to: [address], instruction: "send the proposal note", send_on: SEND_DAY, send_time: "10:00", subject, draft_id: draftId },
    turnIn(chatId, words),
  ));
  return { draftId, row };
}

/**
 * His text schedules an existing draft; returns what he was told and the schedule. Each
 * draft is its own approval (PR #71): while another draft waits on its card, his text is
 * never the approval by itself (and only a reply to the draft's card in his own chat is), so
 * the schedule is held on a Confirm card and his tap schedules it. Earlier cases leave their
 * drafts pending, so which way it goes is read from the records first.
 */
async function scheduleDraftByText(draftId: string, schedule: () => Promise<string>): Promise<{ result: string; row: ScheduledSendRecord }> {
  const othersWaiting = cardsAwaitingApproval().some((card) => card.type === "send_draft" && card.draft_id !== draftId);
  const result = await schedule();
  const newest = () => listOpenScheduledSends().sort((left, right) => right.id - left.id)[0]!;
  if (othersWaiting) {
    assert(result.startsWith("Ready to schedule '") && result.includes("drafts are waiting for your approval. Tap Confirm to schedule this one."),
      `with another draft waiting, the schedule waits on his Confirm, got ${result}`);
    const held = newest();
    assert(held.status === "held" && requestOf(held.id).draftId === draftId, "nothing is scheduled before his tap");
    await tapConfirmFor(held.id);
  } else {
    assert(result.startsWith("Scheduled:"), `it is scheduled, got ${result}`);
  }
  const row = newest();
  assert(row.status === "scheduled" && requestOf(row.id).draftId === draftId, "the schedule is bound to the draft");
  return { result, row };
}

async function fire(): Promise<void> {
  await runScheduledSendTick(FIRE);
}

/** The newest Confirm button posted for this scheduled send. */
function latestConfirm(id: number): string {
  const data = confirmButtons.filter((item) => item.startsWith(`cmdsend:confirmsched:${id}:`)).at(-1);
  assert(data, `a Confirm card was posted for ${id}`);
  return data!;
}

/** His tap on a Confirm button (by default the newest card's). */
async function tapConfirmFor(id: number, data = latestConfirm(id)): Promise<string[]> {
  const edits: string[] = [];
  await handleScheduledSendCallback({
    callbackQuery: { data },
    answerCallbackQuery: async () => true,
    editMessageText: async (text: string) => {
      edits.push(text);
      return true;
    },
  } as unknown as Context);
  return edits;
}

// 1. The example: schedule for 10, change the subject, then mention Friday, then edit the
//    body by hand. The email at 10 carries the subject and the last body he approved.
{
  const chat = 1;
  const address = "raghavendra.kv@tenxpipe.com";
  const { draftId, row } = await draftThenSchedule(chat, address, "Proposal");

  await updateDraft({ draft_id: draftId, subject: "Proposal timeline" }, turnIn(chat, "Change the subject to Proposal timeline"));
  assert(requestOf(row.id).subject === "Proposal timeline", "the scheduled subject changes");
  assert(drafts.get(draftId)!.subject === "Proposal timeline", "and the draft's");

  // "Also mention that the proposal will be shared Friday": the model's revision of the body.
  const revised = await updateDraft(
    { draft_id: draftId, body: "Hi,\n\nA first note about the proposal. The proposal will be shared Friday." },
    turnIn(chat, "Also mention that the proposal will be shared Friday"),
  );
  assert(JSON.parse(revised).schedule === "synced", `the revision reaches the schedule, got ${revised}`);
  let stored = requestOf(row.id);
  assert(stored.finalSubject === "Proposal timeline" && /shared Friday/.test(stored.finalBody ?? ""), "the finalized copy has both revisions");

  // Codex P2: a later ordinary update_draft must replace the finalized body, not append to
  // an instruction that the finalized copy overrides.
  const handBody = "Hi Raghavendra,\n\nThe proposal will be shared Friday, with pricing in a separate note.";
  const edited = await updateDraft({ draft_id: draftId, body: handBody }, turnIn(chat, "use this wording"));
  assert(JSON.parse(edited).schedule === "synced", `update_draft reports the scheduled copy, got ${edited}`);
  stored = requestOf(row.id);
  assert(stored.finalBody === handBody, "the finalized body is the one he just approved");
  assert(told.at(-1)!.includes("The scheduled email was updated to match this draft."), "the refreshed card says so");

  // A later subject-only edit by hand also beats the finalized subject.
  await updateDraft({ draft_id: draftId, subject: "Proposal on Friday" }, turnIn(chat, "subject: Proposal on Friday"));
  assert(requestOf(row.id).finalSubject === "Proposal on Friday", "the finalized subject follows a subject-only edit");

  const writes = writerCalls.length;
  await fire();
  assert(sends.length === 1, `one email goes out, got ${sends.length}`);
  assert(sends[0]!.to.includes(address), "to Raghavendra");
  assert(sends[0]!.subject === "Proposal on Friday", `with the last subject, got ${sends[0]!.subject}`);
  assert(sends[0]!.body.startsWith(handBody), `with the last approved body, got ${sends[0]!.body}`);
  assert(writerCalls.length === writes, "a finalized copy is not rewritten at send time");
  assert(getScheduledSend(row.id)!.status === "sent" && getTask(row.task_id)!.status === "done", "recorded as sent");
  await runScheduledSendTick(new Date(FIRE.getTime() + 60_000));
  assert(sends.length === 1, "it never goes twice");
}

// 2. Edits after scheduling from the Edit button (no chat turn), and recipient and Cc corrections.
{
  const chat = 2;
  const { draftId, row } = await draftThenSchedule(chat, "bob@example.com", "Invoice");
  await updateDraft({ draft_id: draftId, body: "Hi,\n\nA first note about the proposal. The invoice is due Friday." }, turnIn(chat, "mention that the invoice is due Friday"));
  assert(typeof requestOf(row.id).finalBody === "string", "a revision finalized the copy");

  // An Edit tap runs update_draft without a chat confirmation.
  const tapBody = "Hi Carol,\n\nThe invoice is due on the 30th.";
  const tapped = await updateDraft({ draft_id: draftId, body: tapBody, subject: "Invoice due date" });
  assert(JSON.parse(tapped).schedule === "synced", `an Edit-tap edit reaches the schedule, got ${tapped}`);
  const corrected = await updateDraft({ draft_id: draftId, to: "Carol Iyer <carol@example.com>", cc: ["dave@example.com"] });
  assert(JSON.parse(corrected).schedule === "synced", "the recipient correction reaches it too");
  const stored = requestOf(row.id);
  assert(stored.to.length === 1 && stored.to[0]!.mailbox.email === "carol@example.com", "the scheduled To is Carol only");
  assert(stored.to[0]!.query === "carol@example.com", "and the send-time check looks up her exact address");
  assert(stored.cc.length === 1 && stored.cc[0]!.mailbox.email === "dave@example.com", "the Cc follows");
  assert(stored.finalBody === tapBody && stored.finalSubject === "Invoice due date", "body and subject follow");

  const before = sends.length;
  // C: Carol and Dave came in by an edit after he confirmed the schedule, and he has
  // never emailed them: at send time it is held for his Confirm, not sent.
  const toldBefore = told.length;
  await fire();
  assert(sends.length === before, "nothing goes out to the new addresses");
  assert(getScheduledSend(row.id)!.status === "held", "it is held");
  assert(
    told.slice(toldBefore).some((text) => text.includes("New address: carol@example.com, dave@example.com. Tap Confirm to send it.")),
    `he is told why: ${told.slice(toldBefore).join(" | ")}`,
  );
  // Codex P1: the people change while it's held (another edit adds Erin). The card he was
  // shown named Carol and Dave only, so its Confirm confirms nothing and sends nothing.
  const shownCard = latestConfirm(row.id);
  const addedErin = await updateDraft({ draft_id: draftId, cc: ["dave@example.com", "erin@example.com"] });
  assert(JSON.parse(addedErin).schedule === "synced", "the held schedule takes the edit");
  assert(requestOf(row.id).cc.some((slot) => slot.mailbox.email === "erin@example.com"), "Erin is on it now");
  const toldBeforeStale = told.length;
  const staleEdits = await tapConfirmFor(row.id, shownCard);
  assert(getScheduledSend(row.id)!.status === "held", "the old card's Confirm leaves it held");
  assert(sends.length === before, "and sends nothing");
  assert(staleEdits.some((text) => text.startsWith("Not confirmed: the people on it changed")), `the old card says why: ${staleEdits.join(" | ")}`);
  assert(
    told.slice(toldBeforeStale).some((text) => text.includes("It now goes to carol@example.com, dave@example.com, erin@example.com.") && text.includes("New address: carol@example.com, dave@example.com, erin@example.com.")),
    `a fresh card shows who now: ${told.slice(toldBeforeStale).join(" | ")}`,
  );
  assert(latestConfirm(row.id) !== shownCard, "with its own Confirm");
  await tapConfirmFor(row.id, shownCard);
  assert(getScheduledSend(row.id)!.status === "held", "the old card stays out of date");
  // His Confirm tap on the fresh card puts it back on the schedule, once; a second tap does nothing.
  const tapConfirm = () => tapConfirmFor(row.id);
  await tapConfirm();
  assert(getScheduledSend(row.id)!.status === "scheduled", "Confirm schedules it again");
  await tapConfirm();
  await fire();
  assert(sends.length === before + 1, "one email goes out");
  const sent = sends.at(-1)!;
  assert(sent.to.includes("carol@example.com") && !sent.to.includes("bob@example.com"), `only to Carol, got ${sent.to}`);
  assert(sent.cc.includes("dave@example.com") && sent.cc.includes("erin@example.com"), `Cc Dave and Erin, got ${sent.cc}`);
  assert(sent.subject === "Invoice due date" && sent.body.startsWith(tapBody), "with the edited subject and body");
}

// 3. A scheduled email with no Gmail draft: a subject change, then subject and content together.
{
  const chat = 3;
  const address = "priya@example.com";
  const scheduled = await sendEmailFromTool(
    { to: [address], instruction: "Share the roadmap and ask for feedback.", send_on: SEND_DAY, send_time: "10:00", subject: "Roadmap" },
    turnIn(chat, `email ${address} on ${SEND_DAY} at 10am about the roadmap`),
  );
  assert(scheduled.startsWith("Scheduled:"), `scheduled, got ${scheduled}`);
  const row = listOpenScheduledSends().sort((left, right) => right.id - left.id)[0]!;
  assert(!requestOf(row.id).draftId && getPendingAction(chat)?.email?.scheduledSendId === row.id, "no draft, linked by chat");

  const retitled = await editScheduledEmail({ subject: "Roadmap review" }, turnIn(chat, "Change the subject to Roadmap review"));
  assert(/^Updated the scheduled email/.test(retitled) && /Roadmap review/.test(retitled), `he is told, got ${retitled}`);
  assert(requestOf(row.id).subject === "Roadmap review" || requestOf(row.id).finalSubject === "Roadmap review", "the scheduled subject changes without a draft");

  // Subject and content together: one call, both land or neither.
  const both = await editScheduledEmail(
    { subject: "Roadmap and pricing", body: "Hi Priya,\n\nSharing the roadmap for your feedback. The proposal will be shared Friday." },
    turnIn(chat, "Change the subject to Roadmap and pricing and mention that the proposal will be shared Friday"),
  );
  assert(/^Updated the scheduled email/.test(both), `got ${both}`);
  // A schedule-only edit names no address he did not type, and a draft-bound schedule is refused here.
  const untyped = await editScheduledEmail({ to: ["mallory@example.com"] }, turnIn(chat, "send it to her instead"));
  assert(/not an address Vishnu typed/.test(untyped) && !requestOf(row.id).to.some((slot) => slot.mailbox.email === "mallory@example.com"), `an address he did not type is refused, got ${untyped}`);

  const before = sends.length;
  await fire();
  const sent = sends.at(-1)!;
  assert(sends.length === before + 1, "one email");
  assert(sent.subject === "Roadmap and pricing" && /shared Friday/.test(sent.body), `both revisions go out, got ${sent.subject} / ${sent.body}`);
  assert(!getPendingAction(chat)?.email && getClosedEmailContext(chat)?.scheduleId === row.id, "schedule-only delivery closes the chat link");
}

// 4. Changes while the worker prepares a finalized copy: the stale copy is thrown away and
//    the latest saved version goes out, once, to the corrected recipient only.
{
  const chat = 4;
  const { draftId, row } = await draftThenSchedule(chat, "erin@example.com", "Kickoff");
  await updateDraft({ draft_id: draftId, body: "Hi Erin,\n\nKickoff is Monday." }, turnIn(chat, "edit"));
  let refusedEdit: Promise<string> | undefined;
  duringPrepare = () => {
    // "Send it to frank@example.com instead" mid-prepare: the scheduled copy takes it (as
    // update_draft would sync it); the draft-bound path is refused by edit_scheduled_email.
    refusedEdit = editScheduledEmail({ to: ["frank@example.com"] }, turnIn(chat, "Send it to frank@example.com instead"));
    const sync = applyToSchedule(row.id, { to: [{ name: "frank@example.com", email: "frank@example.com" }] });
    assert(sync.kind === "synced", `the correction lands mid-prepare, got ${sync.kind}`);
  };
  const before = sends.length;
  await fire();
  assert(!duringPrepare, "the change happened while preparing");
  const refused = await refusedEdit!;
  assert(/update_draft/.test(refused), `a draft-bound schedule changes through update_draft, got ${refused}`);
  // C: Frank is new and came in by a correction, so the latest version is held for his
  // Confirm: nothing goes to Erin, nor to Frank unconfirmed.
  assert(sends.length === before, `nothing goes out before Confirm, got ${sends.length - before}`);
  assert(getScheduledSend(row.id)!.status === "held", "it is held for Confirm");
  await tapConfirmFor(row.id);
  await fire();
  assert(sends.length === before + 1, `exactly one email, got ${sends.length - before}`);
  const sent = sends.at(-1)!;
  assert(sent.to.includes("frank@example.com") && !sent.to.includes("erin@example.com"), `only the corrected recipient, got ${sent.to}`);
  assert(sent.body.startsWith("Hi Erin,\n\nKickoff is Monday."), "with the saved body");
  assert(logged.some((line) => line.includes(`Scheduled send ${row.id}: changed while preparing`)), "the stale copy was discarded");
  assert(getScheduledSend(row.id)!.status === "sent", "recorded once");
  await runScheduledSendTick(new Date(FIRE.getTime() + 60_000));
  assert(sends.length === before + 1, "and not again");
}

// 5. A change while the Command writer is composing a copy from instructions.
{
  const chat = 5;
  const address = "gita@example.com";
  await sendEmailFromTool(
    { to: [address], instruction: "Share the plan.", send_on: SEND_DAY, send_time: "10:00", subject: "Plan" },
    turnIn(chat, `email ${address} on ${SEND_DAY} at 10am about the plan`),
  );
  const row = listOpenScheduledSends().sort((left, right) => right.id - left.id)[0]!;
  duringWrite = async () => {
    const turn = await editScheduledEmail({ subject: "Revised plan" }, turnIn(chat, "Change the subject to Revised plan"));
    assert(/^Updated the scheduled email/.test(turn) && !/Too late/.test(turn), `a subject change while writing is accepted, got ${turn}`);
  };
  const writes = writerCalls.length;
  const before = sends.length;
  await fire();
  assert(writerCalls.length === writes + 2, `the stale copy is rewritten from the new version, got ${writerCalls.length - writes} writes`);
  assert(sends.length === before + 1, "one email");
  assert(sends.at(-1)!.subject === "Revised plan", `with the new subject, got ${sends.at(-1)!.subject}`);
  assert(getScheduledSend(row.id)!.status === "sent", "recorded");
}

// 6. A correction while recipients are being re-checked does not get overwritten by a hold.
{
  // C: both are people he has emailed before; this case is about the ambiguity race.
  recordKnownRecipient("lata@one.example", "test");
  recordKnownRecipient("zed@example.com", "test");
  const created = createScheduledSend({
    key: "hold-race",
    sendAt: atIst(SEND_DAY, "10:00").toISOString(),
    itemText: "Send email to Lata — Notes",
    tag: "work",
    request: JSON.stringify({
      to: [{ query: "Lata", mailbox: { email: "lata@one.example", name: "Lata Rao" } }],
      cc: [],
      threadId: null,
      instruction: "Send the notes.",
      ownWords: "send Lata the notes",
      account: "work",
      subject: "Notes",
      finalSubject: "Notes",
      finalBody: "Hi,\n\nThe notes.",
    }),
    confirmChat: 6,
    confirmMessage: 1,
  });
  assert(created, "row made");
  const { writeScheduledCopy } = await import("../src/db.ts");
  duringPrepare = () => {
    assert(writeScheduledCopy(created.id, { to: [{ name: "Lata Rao", email: "lata@one.example" }], body: "Hi,\n\nThe updated notes." }).ok, "saved");
    assert(writeScheduledCopy(created.id, { to: [{ name: "Zed", email: "zed@example.com" }] }).ok, "retargeted");
  };
  const before = sends.length;
  const toldBefore = told.length;
  const searches = lataSearches;
  await fire();
  assert(lataSearches > searches, "the stale copy found two Latas and tried to hold");
  assert(!told.slice(toldBefore).some((text) => text.startsWith("Held, not sent")), "the stale ambiguity does not hold the corrected row");
  assert(getScheduledSend(created.id)!.status === "sent", "the corrected row went out instead");
  assert(sends.length === before + 1 && sends.at(-1)!.to.includes("zed@example.com"), `it goes to the corrected address, got ${sends.at(-1)?.to}`);
  assert(sends.at(-1)!.body.startsWith("Hi,\n\nThe updated notes."), "with the saved body");
}

// 7. After the claim: every correction is refused clearly and changes nothing.
{
  const chat = 7;
  const { draftId, row } = await draftThenSchedule(chat, "hari@example.com", "Contract");
  const approved = "Hi Hari,\n\nThe contract is ready.";
  await updateDraft({ draft_id: draftId, body: approved }, turnIn(chat, "edit"));
  const replies: string[] = [];
  let lateDiscard = "";
  duringSend = async () => {
    assert(getScheduledSend(row.id)!.status === "sending", "Gmail is called only after the claim");
    const draftBefore = { ...drafts.get(draftId)! };
    const requestBefore = getScheduledSend(row.id)!.request;
    replies.push(await updateDraft({ draft_id: draftId, subject: "Contract v2" }, turnIn(chat, "Change the subject to Contract v2")));
    replies.push(await updateDraft({ draft_id: draftId, body: `${approved}\nThe signing deadline is Monday.` }, turnIn(chat, "Also mention the signing deadline is Monday")));
    replies.push(await updateDraft({ draft_id: draftId, to: "ivy@example.com" }, turnIn(chat, "Send it to ivy@example.com instead")));
    replies.push(await updateDraft({ draft_id: draftId, body: "late body" }, turnIn(chat, "late edit")));
    replies.push(await updateDraft({ draft_id: draftId, subject: "late subject" }));
    // F01: "don't send that email" is the model's reading; both tools it could pick refuse
    // while the claim holds, and say why.
    replies.push(cancelScheduledSendFromTool("Hari", turnIn(chat, "Don't send that email")));
    // Scheduling retired the draft's card, so a discard can't even pick it: a refusal too.
    lateDiscard = await discardPendingDraft({ draft_id: draftId }, turnIn(chat, "Don't send that email"));
    assert(JSON.stringify(drafts.get(draftId)) === JSON.stringify(draftBefore), "the Gmail draft is unchanged");
    assert(getScheduledSend(row.id)!.request === requestBefore, "the claimed request is unchanged");
  };
  const before = sends.length;
  await fire();
  assert(replies.length === 6, "every correction was tried after the claim");
  const lateSchedule = await editScheduledEmail({ target: "Hari", subject: "Contract v3" }, turnIn(chat, "Change the subject to Contract v3"));
  assert(/Too late|update_draft|Nothing changed/.test(lateSchedule) && !/^Updated/.test(lateSchedule), `edit_scheduled_email changes nothing after the claim, got ${lateSchedule}`);
  for (const reply of replies) {
    assert(/^Too late/.test(reply), `a late correction is refused, got ${reply}`);
    assert(!/Updated|Using|now says|Cancelled/.test(reply), `and never acknowledged, got ${reply}`);
  }
  assert(/already being sent/.test(replies[0]!), "it says the email is going out");
  assert(/Too late to cancel/.test(replies[5]!), `a cancel says it is too late, got ${replies[5]}`);
  assert(/^(?:Not discarded|Too late)/.test(lateDiscard) && !/^Discarded|was discarded/.test(lateDiscard), `a discard is refused and never claimed, got ${lateDiscard}`);
  assert(sends.length === before + 1, "one email");
  const sent = sends.at(-1)!;
  assert(sent.to.includes("hari@example.com") && !sent.to.includes("ivy@example.com"), "to the claimed recipient only");
  assert(sent.subject === "Contract" && sent.body.startsWith(approved), "with the claimed content");
  assert(getScheduledSend(row.id)!.status === "sent", "recorded");

  const afterSent = await updateDraft({ draft_id: draftId, body: "later still" });
  assert(/^Too late/.test(afterSent) && /already went out/.test(afterSent), `after it went out, too, got ${afterSent}`);
  assert(!getPendingAction(chat)?.email, "delivery closes the scheduled draft in chat");
  assert(getClosedEmailContext(chat)?.status === "sent" && getClosedEmailContext(chat)?.draftId === draftId, "delivery leaves a reference for a later reply");
  await runScheduledSendTick(new Date(FIRE.getTime() + 60_000));
  assert(sends.length === before + 1, "no second send");
}

// 8. A writer failure does not bring back a send he cancelled meanwhile.
{
  const chat = 8;
  const address = "jaya@example.com";
  await sendEmailFromTool(
    { to: [address], instruction: "Share the plan.", send_on: SEND_DAY, send_time: "10:00", subject: "Plan" },
    turnIn(chat, `email ${address} on ${SEND_DAY} at 10am about the plan`),
  );
  const row = listOpenScheduledSends().sort((left, right) => right.id - left.id)[0]!;
  setCompleteForTests(async (params: CompleteParams): Promise<CompleteResult> => {
    if (params.task === "command_send") {
      transitionScheduledSend(row.id, ["scheduled", "held"], "cancelled");
      throw new Error("writer down");
    }
    if (params.task === "drafting") {
      return emailAgentReply(params);
    }
    return modelReply({ text: '{"facts":[]}' });
  });
  const before = sends.length;
  const toldBefore = told.length;
  await fire();
  assert(getScheduledSend(row.id)!.status === "cancelled", `a cancel during a failed write stays cancelled, got ${getScheduledSend(row.id)!.status}`);
  assert(!told.slice(toldBefore).some((text) => text.includes("keep trying")), "and he isn't told it will retry");
  await runScheduledSendTick(new Date(FIRE.getTime() + 20 * 60_000));
  assert(sends.length === before, "nothing is sent");
}

setCompleteForTests(standardModel);

const newestOpen = () => listOpenScheduledSends().sort((left, right) => right.id - left.id)[0]!;

// 9. Two emails to the same person in different mailboxes stay independent: editing or
//    cancelling one never touches the other.
{
  const chat = 9;
  const created = await draftNewEmail(
    { to: "alice@example.com", subject: "Work plan", body: "Hi Alice,\n\nThe work plan." },
    turnIn(chat, "Draft an email to alice@example.com about the work plan"),
  );
  const workDraft = /draft_id:\s*(\S+)/.exec(created)![1]!;
  const scheduled = await sendEmailFromTool(
    { to: ["alice@example.com"], instruction: "Wish her a happy birthday.", send_on: SEND_DAY, send_time: "10:00", subject: "Birthday", account: "personal" },
    turnIn(chat, `email alice@example.com from my personal account on ${SEND_DAY} at 10am wishing her a happy birthday`),
  );
  assert(scheduled.startsWith("Scheduled:"), `the personal email is scheduled, got ${scheduled}`);
  const personal = newestOpen();
  const personalRequest = getScheduledSend(personal.id)!.request;
  assert(!requestOf(personal.id).draftId, "a shared recipient does not bind the work draft");
  assert(!getPendingAction(chat)?.email?.draftId, "the chat's email is the personal one, with no draft");

  const edited = await updateDraft({ draft_id: workDraft, body: "Hi Alice,\n\nThe revised work plan." }, turnIn(chat, "edit the work plan"));
  assert(!JSON.parse(edited).schedule, `editing the work draft reports no schedule, got ${edited}`);
  assert(getScheduledSend(personal.id)!.request === personalRequest, "and the personal email is unchanged");

  // Focused on the work draft, "cancel that email" retires that draft only: the model's
  // discard of the draft in focus (F01). Focusing it deletes nothing.
  const draft = drafts.get(workDraft)!;
  focusSelectedDraft(chat, { draftId: workDraft, to: draft.to, subject: draft.subject, body: draft.body, account: "work" });
  assert(drafts.has(workDraft), "focusing deletes nothing");
  // As production dispatches it: his own chat (the owner's id), a message after the card.
  const cancelled = await discardPendingDraft(
    { draft_id: workDraft },
    { ...turnIn(chat, "cancel that email"), confirmation: { chatId: config.ownerTelegramId, messageId: 100_000 + ++messageId } },
  );
  assert(/^Discarded/.test(cancelled), `the work draft is the one cancelled, got ${cancelled}`);
  assert(!drafts.has(workDraft), "its Gmail draft is gone");
  assert(getScheduledSend(personal.id)!.status === "scheduled", "the personal email stays scheduled");

  // Account isolation in the lookup itself: the same draft id in two mailboxes.
  for (const [key, account] of [["iso-work", "work"], ["iso-personal", "personal"]] as const) {
    createScheduledSend({
      key,
      sendAt: atIst(SEND_DAY, "23:00").toISOString(),
      itemText: `Send email to Iso — ${account}`,
      tag: account,
      request: JSON.stringify({ to: [], cc: [], instruction: "x", draftId: "same-id", account }),
      confirmChat: chat,
      confirmMessage: 1,
    });
  }
  assert(listScheduledSendsForDraft("same-id", "work").every((row) => row.item_text.endsWith("work")), "a draft id never reaches another mailbox's schedule");
  assert(listScheduledSendsForDraft("same-id", "personal").length === 1, "each mailbox sees only its own");
  for (const row of listOpenScheduledSends().filter((item) => item.item_text.startsWith("Send email to Iso"))) {
    transitionScheduledSend(row.id, ["scheduled"], "cancelled");
  }

  const before = sends.length;
  await fire();
  assert(sends.length === before + 1 && sends.at(-1)!.subject === "Birthday", "the personal email goes out on its own terms");
}

// 10. A named draft that isn't verified is refused: wrong mailbox, or different people.
{
  const chat = 10;
  const created = await draftNewEmail(
    { to: "ben@example.com", subject: "Quote", body: "Hi Ben,\n\nThe quote." },
    turnIn(chat, "Draft an email to ben@example.com with the quote"),
  );
  const workDraft = /draft_id:\s*(\S+)/.exec(created)![1]!;
  const open = listOpenScheduledSends().length;
  const otherMailbox = await sendEmailFromTool(
    { to: ["ben@example.com"], instruction: "send the quote", send_on: SEND_DAY, send_time: "10:00", account: "personal", draft_id: workDraft },
    turnIn(chat, `send it to ben@example.com from my personal account on ${SEND_DAY} at 10am`),
  );
  assert(/^Not scheduled: I couldn't find that draft in your personal mailbox/.test(otherMailbox), `a draft from another mailbox is refused, got ${otherMailbox}`);
  const otherPeople = await sendEmailFromTool(
    { to: ["cara@example.com"], instruction: "send the quote", send_on: SEND_DAY, send_time: "10:00", draft_id: workDraft },
    turnIn(chat, `send it to cara@example.com on ${SEND_DAY} at 10am`),
  );
  assert(/^Not scheduled: that draft is addressed to .*ben@example\.com/.test(otherPeople), `a draft to other people is refused, got ${otherPeople}`);
  assert(listOpenScheduledSends().length === open, "neither made a schedule");
}

// 11. Independent drafts: only the scheduled draft follows edits to its Gmail id.
{
  const chat = 11;
  const { draftId: first, row } = await draftThenSchedule(chat, "dan@example.com", "Offer");
  const second = /draft_id:\s*(\S+)/.exec(
    await draftNewEmail({ to: "lunch@example.com", subject: "Lunch", body: "Hi,\n\nLunch on Friday?" }, turnIn(chat, "Draft an email to lunch@example.com about lunch")),
  )![1]!;
  const kept = getScheduledSend(row.id)!.request;
  await updateDraft({ draft_id: second, body: "Hi,\n\nLunch on Saturday?" });
  assert(getScheduledSend(row.id)!.request === kept, "editing the other draft leaves the schedule alone");
  await updateDraft({ draft_id: first, body: "Hi Dan,\n\nThe offer is attached below in text." });
  assert(requestOf(row.id).finalBody === "Hi Dan,\n\nThe offer is attached below in text.", "editing the scheduled draft reaches it");
  transitionScheduledSend(row.id, ["scheduled"], "cancelled");
}

// Each draft is its own approval (PR #71): a second draft to the same person leaves the first
// draft and its scheduled delivery alone. Replacing it is explicit: discarding the first by
// its id also cancels its queued delivery.
{
  const chat = 11;
  const { draftId, row } = await draftThenSchedule(chat, "dan@example.com", "First note");
  const separate = await draftNewEmail(
    { to: "dan@example.com", subject: "New note", body: "Hi Dan,\n\nHere is the latest note." },
    turnIn(chat, "Draft an email to dan@example.com with the latest note"),
  );
  const secondId = /draft_id:\s*(\S+)/.exec(separate)?.[1];
  assert(secondId && secondId !== draftId && !separate.includes("Replaced"), `a second, separate draft, got ${separate}`);
  assert(getScheduledSend(row.id)?.status === "scheduled" && latestDraftAction(draftId, "work")?.status === "pending",
    "the first draft and its schedule are untouched");
  const kept = getScheduledSend(row.id)!.request;
  const edited = await updateDraft({ draft_id: secondId!, body: "Hi Dan,\n\nHere is the newest note." });
  assert(edited.startsWith("{") && getScheduledSend(row.id)!.request === kept, `editing the second draft leaves the first one's schedule alone, got ${edited}`);
  const discarded = await discardPendingDraft(
    { draft_id: draftId },
    { ...turnIn(chat, "Replace the first note to Dan with the new one"), confirmation: { chatId: config.ownerTelegramId, messageId: 100_000 + ++messageId } },
  );
  assert(/^Discarded/.test(discarded), `the explicit replacement discards the first draft, got ${discarded}`);
  assert(getScheduledSend(row.id)?.status === "cancelled", "and cancels its queued delivery");
  assert(latestDraftAction(secondId!, "work")?.status === "pending", "the new draft stays pending");
}

// A new draft never cancels a scheduled delivery or another draft, even when a display name
// quotes the scheduled recipient's address.
{
  const chat = 11;
  const { draftId: formerDraftId, row: formerSchedule } = await draftThenSchedule(chat, "former@example.com", "Former recipient");
  const queueRawTo = async (to: string, subject: string) => {
    const created = await gmail.users.drafts.create({
      userId: "me",
      requestBody: { message: { raw: Buffer.from(`To: ${to}\r\nSubject: ${subject}\r\n\r\nHi,\n\nA note.`).toString("base64url") } },
    });
    const actionId = await queueDraftApproval({
      draftId: created.data.id!, threadId: null, to, subject,
      body: "Hi,\n\nA note.", googleAccount: "work",
    });
    return { actionId };
  };
  const actualRecipient = await queueRawTo("current@example.net", "Current recipient");
  const quotedDraft = await queueRawTo('"former@example.com" <current@example.net>', "Quoted name");
  assert(getScheduledSend(formerSchedule.id)?.status === "scheduled" &&
    getApprovalActionById(actualRecipient.actionId)?.status === "pending" && getApprovalActionById(quotedDraft.actionId)?.status === "pending",
    `the former schedule and both new drafts stay as they were: former schedule=${getScheduledSend(formerSchedule.id)?.status}, current=${getApprovalActionById(actualRecipient.actionId)?.status}, quoted=${getApprovalActionById(quotedDraft.actionId)?.status}`);
  transitionScheduledSend(formerSchedule.id, ["scheduled"], "cancelled");
  assert(!getPendingAction(chat)?.email && getClosedEmailContext(chat)?.scheduleId === formerSchedule.id, "cancelling a scheduled copy closes its exact chat link");
  assert(drafts.has(formerDraftId) && latestDraftAction(formerDraftId, "work")?.status === "pending", "the scheduled-copy cancel neither deletes the Gmail draft nor discards its approval");
}

// 12. Edits made before scheduling are what the scheduled email sends.
{
  const chat = 12;
  const created = await draftNewEmail(
    { to: "esha@example.com", subject: "Draft subject", body: "Hi Esha,\n\nFirst wording." },
    turnIn(chat, "Draft an email to esha@example.com"),
  );
  const draftId = /draft_id:\s*(\S+)/.exec(created)![1]!;
  await updateDraft({ draft_id: draftId, subject: "Final subject", body: "Hi Esha,\n\nThe wording he settled on." });
  const { result: scheduled, row } = await scheduleDraftByText(draftId, () => sendEmailFromTool(
    { to: ["esha@example.com"], instruction: "send the draft", send_on: SEND_DAY, send_time: "10:00", draft_id: draftId },
    turnIn(chat, `send it to esha@example.com on ${SEND_DAY} at 10am`),
  ));
  assert(scheduled.includes("Final subject"), `the scheduled item shows the draft's subject, got ${scheduled}`);
  assert(requestOf(row.id).finalBody === "Hi Esha,\n\nThe wording he settled on.", "the copy is the edited draft");
  assert(getPendingAction(chat)?.email?.draftId === draftId && getPendingAction(chat)?.email?.scheduledSendId === row.id, "the chat's email is that draft and its schedule");
  const writes = writerCalls.length;
  const before = sends.length;
  await fire();
  const sent = sends.at(-1)!;
  assert(sends.length === before + 1 && sent.subject === "Final subject" && sent.body.startsWith("Hi Esha,\n\nThe wording he settled on."), `the edits before scheduling go out, got ${sent.subject} / ${sent.body}`);
  assert(writerCalls.length === writes, "and nothing is rewritten at send time");
}

// 13. A sent email stays as sent. Edits are refused, and a new draft is independent.
{
  const chat = 13;
  const { draftId, row } = await draftThenSchedule(chat, "farah@example.com", "Agenda");
  await updateDraft({ draft_id: draftId, body: "Hi Farah,\n\nThe agenda." }, turnIn(chat, "edit"));
  await fire();
  const sentRow = getScheduledSend(row.id)!;
  assert(sentRow.status === "sent", "it went out");
  const sentCount = sends.length;
  const draftBefore = JSON.stringify(drafts.get(draftId));

  const late = await updateDraft({ draft_id: draftId, body: "Hi Farah,\n\nA changed agenda." }, turnIn(chat, "change it"));
  assert(/already went out/.test(late) && /stays as it was sent/.test(late) && /draft a new email/.test(late), `an edit after sending is refused and offers a new draft, got ${late}`);
  assert(JSON.stringify(drafts.get(draftId)) === draftBefore, "the draft is untouched");
  assert(!getPendingAction(chat)?.email && getClosedEmailContext(chat)?.status === "sent", "the delivered draft is closed in chat; nothing can reopen it");
  const after = getScheduledSend(row.id)!;
  assert(after.request === sentRow.request && after.sent_message_id === sentRow.sent_message_id && after.status === "sent", "the sent record never changes");

  const followUp = /draft_id:\s*(\S+)/.exec(
    await draftNewEmail({ to: "farah@example.com", subject: "Agenda follow-up", body: "Hi Farah,\n\nOne more item." }, turnIn(chat, "Draft a new email to farah@example.com with one more item")),
  )![1]!;
  assert(followUp !== draftId, "a new draft is created");
  assert(!getPendingAction(chat)?.email?.scheduledSendId, "it is not tied to the sent email");
  const edited = await updateDraft({ draft_id: followUp, body: "Hi Farah,\n\nOne more item, and a question." }, turnIn(chat, "edit"));
  assert(edited.startsWith("{") && !JSON.parse(edited).schedule, `the new draft can be edited freely, got ${edited}`);
  const revised = await updateDraft({ draft_id: followUp, body: "Hi Farah,\n\nOne more item. The proposal will be shared Friday." }, turnIn(chat, "mention that the proposal will be shared Friday"));
  assert(revised.startsWith("{") && !JSON.parse(revised).schedule, `and rewritten, got ${revised}`);
  assert(getScheduledSend(row.id)!.request === sentRow.request, "the sent record still never changes");
  await runScheduledSendTick(new Date(FIRE.getTime() + 60_000));
  assert(sends.length === sentCount, "nothing is resent");
}

// 14 (removed): drafting from chat context by the pre-route (applyOwnerContextTurn,
//     publishReadyDraft, reviseLinkedDraft) is gone; the model drafts with draft_new_email and
//     revises with update_draft body_edits against the current Gmail body (version-checked;
//     see test-phase5-corrections and test-draft-fidelity).

// 15. Scheduled replies: an unchanged subject stays "Re:" in the thread; a subject he changes
//     goes out exactly, as a new conversation, and the card, record and email all agree.
{
  const raghav = "raghavendra.kv@tenxpipe.com";
  const scheduleReply = async (chat: number, extra: Record<string, unknown> = {}) => {
    const schedule = () => sendEmailFromTool(
      { to: [raghav], instruction: "Reply with the integration plan.", thread_id: "voice-thread", send_on: SEND_DAY, send_time: "10:00", ...extra },
      turnIn(chat, `reply to ${raghav} on ${SEND_DAY} at 10am with the integration plan`),
    );
    // A reply draft scheduled by its id goes the way any draft does.
    if (typeof extra.draft_id === "string") return (await scheduleDraftByText(extra.draft_id, schedule)).row;
    const result = await schedule();
    assert(result.startsWith("Scheduled:"), `the reply is scheduled, got ${result}`);
    return newestOpen();
  };
  const itemSubject = (row: ScheduledSendRecord) => getScheduledSend(row.id)!.item_text.split(" — ")[1];
  /** A reply draft as draft_reply leaves it: in the thread, with its approval card. */
  const replyDraft = async (body: string): Promise<string> => {
    const created = await gmail.users.drafts.create({
      userId: "me",
      requestBody: {
        message: {
          threadId: "voice-thread",
          raw: Buffer.from(
            `To: Raghavendra KV <${raghav}>\r\nSubject: Re: Voice AI Discussion\r\nIn-Reply-To: <voice-1@tenxpipe.com>\r\nReferences: <voice-1@tenxpipe.com>\r\n\r\n${body}`,
          ).toString("base64url"),
        },
      },
    });
    const draftId = created.data.id!;
    await queueDraftApproval({
      draftId,
      threadId: "voice-thread",
      to: `Raghavendra KV <${raghav}>`,
      subject: "Re: Voice AI Discussion",
      body,
      googleAccount: "work",
    });
    return draftId;
  };

  // a. Unchanged: "Re:", the thread, and the reply headers.
  {
    const row = await scheduleReply(151);
    assert(requestOf(row.id).subject === "Re: Voice AI Discussion", "a reply keeps the thread's subject");
    const before = sends.length;
    await fire();
    const sent = sends.at(-1)!;
    assert(sends.length === before + 1, "one reply");
    assert(sent.subject === "Re: Voice AI Discussion" && sent.threadId === "voice-thread" && sent.inReplyTo === "<voice-1@tenxpipe.com>", `it stays in the thread, got ${JSON.stringify(sent)}`);
    await runScheduledSendTick(new Date(FIRE.getTime() + 60_000));
    assert(sends.length === before + 1, "and never goes twice");
  }

  // b. Changed in chat, with no draft: his exact subject, as a new conversation.
  {
    const chat = 152;
    const row = await scheduleReply(chat);
    const changed = await editScheduledEmail({ subject: "Dialer and KYC Automation Proposal" }, turnIn(chat, "Change the subject to Dialer and KYC Automation Proposal"));
    assert(/Dialer and KYC Automation Proposal/.test(changed) && /new conversation/.test(changed), `he is told it starts a new conversation, got ${changed}`);
    assert(itemSubject(row) === "Dialer and KYC Automation Proposal", "the scheduled item shows the new subject");
    assert(getTask(row.task_id)!.text === getScheduledSend(row.id)!.item_text, "and so does the task");
    const before = sends.length;
    await fire();
    const sent = sends.at(-1)!;
    assert(sends.length === before + 1 && sent.subject === "Dialer and KYC Automation Proposal", `the new subject goes out exactly, got ${sent.subject}`);
    assert(!sent.threadId && !sent.inReplyTo, `as a new conversation, got ${JSON.stringify(sent)}`);
    assert(/new conversation/.test(told.at(-1) ?? ""), "and the sent notice says so");
  }

  // c. A reply draft scheduled by id, then re-subjected: draft, card, record and email agree.
  {
    const chat = 153;
    const draftId = await replyDraft("Hi Raghavendra,\n\nHere is the integration plan.");
    const row = await scheduleReply(chat, { draft_id: draftId });
    assert(requestOf(row.id).draftId === draftId && requestOf(row.id).subject === "Re: Voice AI Discussion", "bound, still a reply");
    assert(!(JSON.parse(getScheduledSend(row.id)!.request) as { subjectEdited?: boolean }).subjectEdited, "the unchanged subject is not an edit");

    // A body-only edit keeps it in the thread.
    await updateDraft({ draft_id: draftId, body: "Hi Raghavendra,\n\nHere is the full integration plan." }, turnIn(chat, "edit"));
    assert(drafts.get(draftId)!.inReplyTo === "<voice-1@tenxpipe.com>" && drafts.get(draftId)!.threadId === "voice-thread", "a body edit stays a reply");

    const result = await updateDraft({ draft_id: draftId, subject: "Dialer and KYC Automation Proposal" }, turnIn(chat, "change the subject"));
    const card = told.at(-1)!;
    assert(/Subject: Dialer and KYC Automation Proposal/.test(card), "the card shows the new subject");
    assert(/new conversation, not as a reply in the original thread/.test(card), `the card says it starts a new conversation, got ${card}`);
    assert(JSON.parse(result).new_conversation, "and so does the tool result");
    const draft = drafts.get(draftId)!;
    assert(draft.subject === "Dialer and KYC Automation Proposal" && !draft.inReplyTo && draft.threadId !== "voice-thread", `the Gmail draft is a new conversation too, got ${JSON.stringify(draft)}`);
    const stored = requestOf(row.id);
    assert(stored.finalSubject === "Dialer and KYC Automation Proposal" && itemSubject(row) === stored.finalSubject, "the scheduled record agrees");

    const before = sends.length;
    await fire();
    const sent = sends.at(-1)!;
    assert(sends.length === before + 1, "one email");
    assert(sent.subject === stored.finalSubject && sent.subject === draft.subject, "the email sent has the same subject as the draft, card and record");
    assert(!sent.threadId && !sent.inReplyTo, "and is not forced into the old thread");
    assert(sent.body.startsWith("Hi Raghavendra,\n\nHere is the full integration plan."), "with the approved body");
  }

  // d. A reply draft whose subject he changed before scheduling goes out the same way.
  {
    const chat = 154;
    const draftId = await replyDraft("Hi Raghavendra,\n\nThe proposal.");
    await updateDraft({ draft_id: draftId, subject: "Pilot proposal" });
    const row = await scheduleReply(chat, { draft_id: draftId });
    assert(requestOf(row.id).subject === "Pilot proposal" && itemSubject(row) === "Pilot proposal", "his subject is scheduled, not the thread's");
    await fire();
    const sent = sends.at(-1)!;
    assert(sent.subject === "Pilot proposal" && !sent.threadId && !sent.inReplyTo, `it goes out as he wrote it, got ${JSON.stringify(sent)}`);
  }

  // Owner authorization still applies to scheduled replies.
  const unowned = await sendEmailFromTool(
    { to: [raghav], instruction: "x", thread_id: "voice-thread", send_on: SEND_DAY },
    { userText: `reply to ${raghav} on ${SEND_DAY}` },
  );
  assert(unowned.startsWith("Not sent") && unowned.includes("own message"), "only his own message can schedule a reply");
}

// Codex P2: shutdown begins while a draft-bound scheduled email is being prepared. Its
// claim goes through claimDraftDelivery; the gate refuses the send before Gmail. The
// schedule is put back as it was (no failure, no unconfirmed draft delivery, nothing to
// tell him) and the next process sends it exactly once.
/** What every deploy's release check (src/release_check.ts, run by the next release on a
 *  copy of this database) finds: status 1 when anything is unresolved, out lists it, and
 *  unprotected counts what that release would repeat (any one stops the deploy). */
function deployWriteCheck(): { status: number; out: string; count: (table: string) => number; unprotected: number } {
  const { unresolved, unprotected } = checkUnresolvedWrites();
  return {
    status: unresolved.length > 0 ? 1 : 0,
    out: JSON.stringify(unresolved.map((write) => write.ref).sort()),
    count: (table) => unresolved.filter((write) => write.table === table).length,
    unprotected: unprotected.length,
  };
}

{
  const chat = 160;
  const address = "postponed.draft@example.com";
  recordKnownRecipient(address, "test");
  const { draftId, row } = await draftThenSchedule(chat, address, "Postponed note");
  const count = sends.length;
  const toldBefore = told.length;
  const checkBefore = deployWriteCheck();
  duringPrepare = () => setLifecyclePhaseForTests("draining");
  await fireScheduledSend(getScheduledSend(row.id)!, FIRE);
  duringPrepare = undefined;
  const kept = getScheduledSend(row.id)!;
  assert(sends.length === count, "nothing reached Gmail");
  assert(kept.status === "scheduled" && kept.claimed_at === null, `the draft delivery claim is released, got ${kept.status} ${kept.claimed_at}`);
  assert(kept.send_at === row.send_at && kept.request === row.request && kept.retry_at === row.retry_at && kept.write_failures === row.write_failures,
    "its time, request and retry state are as they were");
  assert(!unconfirmedDraftDelivery(draftId, "work") && drafts.has(draftId), "no draft delivery is left unconfirmed, and the draft is kept");
  assert(getTask(row.task_id)!.status === "open" && told.length === toldBefore, "its task stays open and he isn't told it failed");
  const checkAfter = deployWriteCheck();
  assert(checkAfter.status === checkBefore.status && checkAfter.out === checkBefore.out, `the release check finds nothing new: ${checkAfter.out}`);

  // The next process.
  setLifecyclePhaseForTests("running");
  const later = new Date(FIRE.getTime() + 60_000);
  assert(listDueScheduledSends(later.toISOString(), 50).some((due) => due.id === row.id), "the next process's tick finds it due");
  await runScheduledSendTick(later);
  assert(sends.length === count + 1 && sends.at(-1)!.to.includes(address) && sends.at(-1)!.subject === "Postponed note", "the next process sends it");
  assert(getScheduledSend(row.id)!.status === "sent", "recorded as sent");
  await runScheduledSendTick(new Date(FIRE.getTime() + 120_000));
  assert(sends.length === count + 1, "it goes exactly once");
  const checkSent = deployWriteCheck();
  assert(checkSent.status === checkBefore.status && checkSent.out === checkBefore.out, "and leaves nothing unresolved");
}

// 16. A narrow edit (update_draft body_edits) to a draft bound to a scheduled email: the Gmail
//     draft, the scheduled copy and the refreshed card all carry the edited body; the recipient
//     and delivery time stay as they were; the edit sends nothing. Fake Gmail only.
{
  const chat = 165;
  const address = "nisha@example.com";
  recordKnownRecipient(address, "test");
  const { draftId, row } = await draftThenSchedule(chat, address, "Proposal");
  const scheduledBefore = getScheduledSend(row.id)!;
  /** The draft body he wrote, and the signature Gmail holds after it. */
  const parts = () => {
    const [authored, signature] = drafts.get(draftId)!.body.split("\n\n-- \n");
    return { authored, signature };
  };
  const signatureBefore = parts().signature;
  const words = "In the scheduled email, change 'a first note' to 'a short note' and mention next week's pricing.";
  const modelTurn = () => ({ ...turnIn(chat, words), modelCalled: true });
  const version = /Body version: (bv-[0-9a-f]+)/.exec(await readDraft({ draft_id: draftId }, modelTurn()))?.[1];
  assert(version, "read_draft gives the whole body with its version");
  const mailBefore = sends.length;
  const draftSendsBefore = draftSend.sent.length;
  const toldBefore = told.length;
  const edited = await updateDraft({
    draft_id: draftId,
    body_edits: [{ find: "A first note about the proposal.", replace: "A short note about the proposal and next week's pricing." }],
    base_version: version,
  }, modelTurn());
  const result = JSON.parse(edited) as { schedule?: string; changed?: string[]; to?: string };
  const expected = "Hi,\n\nA short note about the proposal and next week's pricing.";
  assert(result.schedule === "synced" && JSON.stringify(result.changed) === '["body"]' && (result.to ?? "").includes(`<${address}>`),
    `body_edits reach the schedule and change only the body, got ${edited}`);
  assert(parts().authored === expected && parts().signature === signatureBefore && drafts.get(draftId)!.to === result.to &&
    drafts.get(draftId)!.cc === "" && drafts.get(draftId)!.subject === "Proposal",
    `the Gmail draft has the edited body, its signature, the same recipient and subject, got ${JSON.stringify(drafts.get(draftId))}`);
  const stored = requestOf(row.id);
  assert(stored.finalBody === expected, `the scheduled copy carries the edited body, got ${stored.finalBody}`);
  assert(stored.draftId === draftId && stored.to.length === 1 && stored.to[0]!.mailbox.email === address && stored.cc.length === 0,
    "the scheduled copy keeps the same draft and recipient, and gains no Cc");
  const scheduledAfter = getScheduledSend(row.id)!;
  assert(scheduledAfter.status === scheduledBefore.status && scheduledAfter.send_at === scheduledBefore.send_at && scheduledAfter.claimed_at === null,
    `the delivery time and state are unchanged, got ${scheduledAfter.status} ${scheduledAfter.send_at}`);
  const card = told.slice(toldBefore).at(-1) ?? "";
  assert(card.includes("A short note about the proposal and next week's pricing.") && !card.includes("A first note") &&
    card.includes(address) && card.includes("The scheduled email was updated to match this draft."),
    `the refreshed card shows the edited body, the recipient and the schedule note, got ${card}`);
  const action = latestDraftAction(draftId, "work");
  assert(action?.status === "pending" && (action.live_to_header ?? action.to_header ?? "").includes(address), "its card still waits for his tap, to the same recipient");
  assert(sends.length === mailBefore && draftSend.sent.length === draftSendsBefore, "the edit sends nothing");

  // A passage from before the edit is no longer in the body: nothing changes anywhere.
  const fresh = /Body version: (bv-[0-9a-f]+)/.exec(await readDraft({ draft_id: draftId }, modelTurn()))?.[1];
  let refused = "";
  try {
    await updateDraft({ draft_id: draftId, body_edits: [{ find: "A first note about the proposal.", replace: "A first note." }], base_version: fresh }, modelTurn());
  } catch (error) {
    refused = error instanceof Error ? error.message : String(error);
  }
  assert(/not in the draft's current body/.test(refused), `a stale passage is refused, got ${refused}`);
  assert(parts().authored === expected && requestOf(row.id).finalBody === expected && getScheduledSend(row.id)!.send_at === scheduledBefore.send_at,
    "the draft and the scheduled copy are untouched by the refused edit");

  // At the scheduled time, in the fake Gmail only: the edited copy goes to the same person, once.
  await fireScheduledSend(getScheduledSend(row.id)!, FIRE);
  const out = sends.at(-1)!;
  assert(sends.length === mailBefore + 1 && draftSend.sent.length === draftSendsBefore, "one scheduled email, and the Gmail draft itself is not sent");
  assert(out.to.includes(address) && out.cc === "" && out.subject === "Proposal" && out.body.startsWith(expected),
    `the scheduled email carries the edited body to the same recipient, got ${JSON.stringify(out)}`);
  assert(getScheduledSend(row.id)!.status === "sent", "recorded as sent");
}

// ---- his tap on Send for a draft that also has a schedule: every outcome settles ----
/** His tap on the card's Send. Returns what he was told. */
async function tapSend(actionId: number): Promise<string[]> {
  const answers: string[] = [];
  await handleApprovalCallback({
    callbackQuery: {
      data: `approval:send:${actionId}`,
      message: { chat: { id: config.ownerTelegramId }, message_id: getApprovalActionById(actionId)?.telegram_message_id ?? 1 },
    },
    from: { id: config.ownerTelegramId },
    chat: { id: config.ownerTelegramId },
    answerCallbackQuery: async (answer?: string | { text?: string }) => {
      answers.push(typeof answer === "string" ? answer : answer?.text ?? "");
      return true;
    },
    editMessageText: async () => true,
    editMessageReplyMarkup: async () => true,
    reply: async (text: string) => {
      answers.push(text);
      return {};
    },
  } as unknown as Context, "send", actionId);
  return answers;
}
const deliveriesOf = (draftId: string) => draftSend.sent.filter((id) => id === draftId).length;
/** A draft with its card and a schedule bound to it, to someone he has emailed before. */
async function tappableSchedule(chat: number, address: string, subject: string) {
  recordKnownRecipient(address, "test");
  const made = await draftThenSchedule(chat, address, subject);
  const action = latestDraftAction(made.draftId, "work");
  assert(action?.status === "pending", "the draft has a pending card");
  return { ...made, actionId: action!.id };
}

// Shutdown refusal: the schedule the tap claimed goes back exactly as it was, and the
// next process's schedule sends it once.
{
  const { draftId, row, actionId } = await tappableSchedule(171, "tap.postponed@example.com", "Tap postponed");
  const checkBefore = deployWriteCheck();
  draftSend.mode = "shutdown";
  const answers = await tapSend(actionId);
  draftSend.mode = "never";
  setLifecyclePhaseForTests("running");
  const kept = getScheduledSend(row.id)!;
  assert(deliveriesOf(draftId) === 0, "nothing reached Gmail");
  assert(kept.status === "scheduled" && kept.claimed_at === null && kept.send_at === row.send_at && kept.request === row.request,
    `the schedule the tap claimed is back as it was, got ${kept.status} ${kept.claimed_at}`);
  assert(!unconfirmedDraftDelivery(draftId, "work") && getApprovalActionById(actionId)!.status === "pending", "no unconfirmed delivery, and the card is still pending");
  assert(answers.some((text) => text.includes("Aadi is restarting")), `he is told nothing went out: ${answers.join(" | ")}`);
  assert(deployWriteCheck().out === checkBefore.out, "the release check finds nothing new");
  const mailBefore = sends.length;
  await runScheduledSendTick(new Date(FIRE.getTime() + 60_000));
  assert(sends.length === mailBefore + 1 && getScheduledSend(row.id)!.status === "sent", "the next process's schedule sends it");
  await runScheduledSendTick(new Date(FIRE.getTime() + 120_000));
  assert(sends.length === mailBefore + 1 && deliveriesOf(draftId) === 0, "exactly once");
}

// Gmail refuses the tapped send: the schedule it claimed is settled as failed with no
// claim, in the same transaction as the draft's delivery record. Nothing is left
// unresolved, nothing retries by itself, and his own taps (even together) send it once.
{
  const { draftId, row, actionId } = await tappableSchedule(172, "tap.rejected@example.com", "Tap rejected");
  const checkBefore = deployWriteCheck();
  draftSend.mode = "reject";
  const answers = await tapSend(actionId);
  draftSend.mode = "never";
  const settled = getScheduledSend(row.id)!;
  assert(deliveriesOf(draftId) === 0, "nothing was delivered");
  assert(settled.status === "failed" && settled.claimed_at === null, `no orphaned sending claim: the schedule is failed and unclaimed, got ${settled.status} ${settled.claimed_at}`);
  assert(settled.send_at === row.send_at && settled.request === row.request, "its saved email is unchanged");
  assert(!unconfirmedDraftDelivery(draftId, "work"), "no unconfirmed draft delivery is left");
  assert(getApprovalActionById(actionId)!.status === "pending" && getTask(row.task_id)!.status === "open", "the card stays pending and the task stays as his reminder");
  assert(answers.some((text) => text.includes("Gmail rejected the send") && text.includes("scheduled send is stopped")),
    `he is told, including that the schedule stopped: ${answers.join(" | ")}`);
  const checkAfter = deployWriteCheck();
  assert(checkAfter.status === checkBefore.status && checkAfter.out === checkBefore.out, `the release check does not list it as unresolved: ${checkAfter.out}`);
  const mailBefore = sends.length;
  await runScheduledSendTick(new Date(FIRE.getTime() + 60_000));
  assert(sends.length === mailBefore && getScheduledSend(row.id)!.status === "failed", "the schedule is not retried by itself");

  // His own taps may send it again: two at once deliver it once, and a later tap never again.
  draftSend.mode = "ok";
  await Promise.all([tapSend(actionId), tapSend(actionId)]);
  assert(deliveriesOf(draftId) === 1, `two taps together deliver it once, got ${deliveriesOf(draftId)}`);
  await tapSend(actionId);
  draftSend.mode = "never";
  assert(deliveriesOf(draftId) === 1 && sends.length === mailBefore, "a later tap doesn't deliver it again, and nothing else sends it");
  assert(getApprovalActionById(actionId)!.status === "sent", "the card is recorded as sent");
  assert(deployWriteCheck().out === checkBefore.out, "and nothing is left unresolved");
}

// Gmail refuses the scheduled send of a draft: settled the same way (failed, no claim).
// It is not an unconfirmed send, so his own tap on the card can still send it, once.
{
  const { draftId, row, actionId } = await tappableSchedule(173, "sched.rejected@example.com", "Schedule rejected");
  const checkBefore = deployWriteCheck();
  const mailBefore = sends.length;
  const toldBefore = told.length;
  duringSend = async () => {
    throw Object.assign(new Error("refused"), { response: { status: 403 } });
  };
  await fireScheduledSend(getScheduledSend(row.id)!, FIRE);
  duringSend = undefined;
  const settled = getScheduledSend(row.id)!;
  assert(sends.length === mailBefore, "nothing was sent");
  assert(settled.status === "failed" && settled.claimed_at === null, `Gmail's refusal settles the schedule, got ${settled.status} ${settled.claimed_at}`);
  assert(told.slice(toldBefore).some((text) => text.includes("Gmail refused the email (403)")), "he is told");
  assert(deployWriteCheck().out === checkBefore.out, "the release check does not list it as unresolved");
  await runScheduledSendTick(new Date(FIRE.getTime() + 60_000));
  assert(sends.length === mailBefore, "it is not retried by itself");
  draftSend.mode = "ok";
  await tapSend(actionId);
  await tapSend(actionId);
  draftSend.mode = "never";
  assert(deliveriesOf(draftId) === 1, "his tap sends it, once");
}

// The outcome is unknown (Gmail took the request and never answered): every claim stays,
// nothing retries, and every release check keeps listing it, refused, without blocking a deploy.
{
  const { draftId, row, actionId } = await tappableSchedule(174, "tap.unknown@example.com", "Tap unknown");
  const checkBefore = deployWriteCheck();
  draftSend.mode = "silent";
  await tapSend(actionId);
  draftSend.mode = "never";
  const kept = getScheduledSend(row.id)!;
  assert(kept.status === "sending" && kept.claimed_at !== null, "an unknown outcome keeps the schedule claimed");
  assert(Boolean(unconfirmedDraftDelivery(draftId, "work")), "and the draft's delivery unconfirmed");
  const checkAfter = deployWriteCheck();
  assert(checkAfter.status === 1 &&
    checkAfter.count("scheduled_sends") === checkBefore.count("scheduled_sends") + 1 &&
    checkAfter.count("unconfirmed_draft_deliveries") === checkBefore.count("unconfirmed_draft_deliveries") + 1 &&
    checkAfter.unprotected === checkBefore.unprotected,
    `the release check lists it as unresolved, and the next release refuses to repeat it: ${checkAfter.out}`);
  const mailBefore = sends.length;
  draftSend.mode = "ok";
  await tapSend(actionId);
  draftSend.mode = "never";
  await runScheduledSendTick(new Date(FIRE.getTime() + 60_000));
  assert(deliveriesOf(draftId) === 0 && sends.length === mailBefore, "neither another tap nor the schedule sends it again");
  const later = getScheduledSend(row.id)!;
  assert(later.claimed_at !== null && (later.status === "sending" || later.status === "failed"), "its claim is never cleared");
  const checkLater = deployWriteCheck();
  assert(checkLater.count("scheduled_sends") === checkAfter.count("scheduled_sends") &&
    checkLater.count("unconfirmed_draft_deliveries") === checkAfter.count("unconfirmed_draft_deliveries") &&
    checkLater.unprotected === checkBefore.unprotected, `it stays listed, and still refused: nothing clears it (${checkLater.out})`);
}

console.log = log;
console.log("scheduled edit checks passed.");
