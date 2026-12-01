// PR A1: people come from the conversation's records, closed emails are data, and a
// second email to someone Aadi just emailed always asks first. The 26-27 Nov incidents,
// replayed against the real handlers with a fake Gmail and Telegram. Nothing real is sent.
import type { Api, Context } from "grammy";
import type { gmail_v1 } from "googleapis";
import { setImmediate } from "node:timers/promises";
import { clearPendingAction, focusSelectedDraft, savePendingAction } from "../src/action_context.ts";
import { awaitRecipientDelivery, handleApprovalCallback, queueDraftApproval, sendCreatedDraftNow, sendPendingDraftByText, setApprovalsTestHooks } from "../src/approvals.ts";
import { resolveCommandAttendee, scheduledSendVerdict, sendEmailFromTool, setCommandEmailTestHooks, type CommandRequest } from "../src/command_email.ts";
import { config } from "../src/config.ts";
import { renderConfirmCard } from "../src/confirm_cards.ts";
import { closedDraftMiss, closedEmailFacts } from "../src/context_draft.ts";
import { noteShownPeople } from "../src/conversation_people.ts";
import {
  createDocument,
  rememberTelegramDocumentRef,
  claimCommandSend,
  conversationParticipants,
  db,
  getClosedEmailContext,
  getCommandSendByKey,
  getPendingAction,
  getScheduledSend,
  linkTelegramMessageParticipants,
  listOpenScheduledSends,
  recentSendWarningsForMessage,
  recentSendWarningsShownBefore,
  recordCardRecentSendWarnings,
  recordCommandSendSent,
  recordConversationParticipants,
  recordExternalAddress,
  recordKnownRecipient,
  unconfirmedDraftDelivery,
  type GoogleAccountId,
} from "../src/db.ts";
import { bindPhotoForTurn } from "../src/email_references.ts";
import { fireScheduledSend, handleScheduledSendCallback } from "../src/scheduled_sends.ts";
import { setDomainLookupForTests } from "../src/email_grounding.ts";
import { setGoogleAccountForTests, type LoadedGoogleAccount } from "../src/google/auth.ts";
import { setGmailClientForTests } from "../src/google/mail.ts";
import { setCompleteForTests, type CompleteParams, type CompleteResult } from "../src/llm.ts";
import { JOB, setRoleModel } from "../src/model_settings.ts";
// A selected-draft edit and a draft rewrite run on the draft-revision job's own model.
setRoleModel(JOB.draftRevision, "anthropic", "test-model-a", "test");
import { draftRecentSendWarningKey, recentSendsFor, setRecentSendGuardForTests } from "../src/recent_sends.ts";
import { noteRepliedPeople, resolvePersonFromFacts } from "../src/recipient_facts.ts";
import { cardReason, decideSendAction, recentSendLine } from "../src/security/send_decision.ts";
import { setSequenceTestHooks, startSequenceFromTool } from "../src/sequences.ts";
import { handler as readEmail } from "../src/tools/read_email.ts";
import { modelReply } from "./fakes.ts";
import { readFile } from "node:fs/promises";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

if (process.env.AADI_DB_PATH !== ":memory:") {
  throw new Error("test-people-from-records.ts must run with AADI_DB_PATH=:memory:");
}

const log = console.log;
console.log = () => undefined;
console.error = () => undefined;
console.warn = () => undefined;

const ME = "vishnu.rajan@epicode.in";
const settings = config as unknown as Record<string, unknown>;
settings.sendOnCommandEnabled = true;
settings.sequencesEnabled = true;

// ---- a small Gmail: mail, drafts and sends ----
interface Mail { id: string; threadId: string; from: string; to: string; cc?: string; subject: string; body: string; sent?: boolean; at: number }
const world: Mail[] = [];
let mailCounter = 0;
function mail(input: Omit<Mail, "id" | "at">): Mail {
  mailCounter += 1;
  const item = { ...input, id: `m${mailCounter}`, at: Date.now() - 60_000 + mailCounter };
  world.push(item);
  return item;
}
function toGmail(item: Mail): gmail_v1.Schema$Message {
  return {
    id: item.id, threadId: item.threadId, internalDate: String(item.at),
    labelIds: item.sent ? ["SENT"] : ["INBOX"], snippet: item.body.slice(0, 80),
    payload: {
      mimeType: "text/plain",
      headers: [
        { name: "From", value: item.from }, { name: "To", value: item.to }, { name: "Cc", value: item.cc ?? "" },
        { name: "Subject", value: item.subject }, { name: "Message-ID", value: `<${item.id}@mail.example>` },
        { name: "Date", value: new Date(item.at).toUTCString() },
      ].filter((header) => header.value !== ""),
      body: { data: Buffer.from(item.body, "utf8").toString("base64url") },
    },
  };
}
function search(q: string): Mail[] {
  const terms = [...q.matchAll(/\b(?:to|cc|bcc|from):"?([^\s")]+)"?/g)].map((match) => match[1]!.toLowerCase());
  return world
    .filter((item) => (!/\bin:sent\b/.test(q) || item.sent) &&
      (terms.length === 0 || terms.some((term) => `${item.from} ${item.to} ${item.cc ?? ""}`.toLowerCase().includes(term))))
    .sort((left, right) => right.at - left.at);
}

interface Draft { to: string; cc: string; subject: string; body: string; threadId?: string }
const drafts = new Map<string, Draft>();
const personalDrafts = new Map<string, Draft>();
const draftSends: string[] = [];
const messageSends: Array<{ account: GoogleAccountId; to: string; cc: string }> = [];
type DeliveryKind = "message" | "draft";
const sendAttempts: Array<{ account: GoogleAccountId; kind: DeliveryKind }> = [];
let beforeDelivery: ((account: GoogleAccountId, kind: DeliveryKind) => Promise<void>) | undefined;

/** Pause one mailbox's provider call while another delivery is prepared. */
function holdDelivery(account: GoogleAccountId, kind: DeliveryKind, failure?: Error) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let signalStarted!: () => void;
  const started = new Promise<void>((resolve) => { signalStarted = resolve; });
  beforeDelivery = async (actualAccount, actualKind) => {
    if (actualAccount !== account || actualKind !== kind) return;
    signalStarted();
    await held;
    if (failure) throw failure;
  };
  return { started, release: () => { beforeDelivery = undefined; release(); } };
}

let draftCounter = 0;
const headerOf = (raw: string, name: string) =>
  new RegExp(`^${name}: (.*)$`, "im").exec(raw.split(/\r?\n\r?\n/)[0] ?? "")?.[1]?.trim() ?? "";
function draftPayload(drafts: Map<string, Draft>, id: string) {
  const draft = drafts.get(id);
  if (!draft) throw Object.assign(new Error("missing"), { code: 404 });
  return {
    data: {
      id,
      message: {
        id: `msg-${id}`, threadId: draft.threadId ?? `t-${id}`,
        payload: {
          mimeType: "text/plain",
          headers: [
            { name: "To", value: draft.to }, { name: "Cc", value: draft.cc }, { name: "Subject", value: draft.subject },
          ].filter((header) => header.value !== ""),
          body: { data: Buffer.from(draft.body, "utf8").toString("base64url") },
        },
      },
    },
  };
}
function gmailFake(account: GoogleAccountId, drafts: Map<string, Draft>): gmail_v1.Gmail {
  return {
    users: {
      getProfile: async () => ({ data: { emailAddress: ME } }),
      settings: { sendAs: { list: async () => ({ data: { sendAs: [{ sendAsEmail: ME, isDefault: true, signature: "" }] } }) } },
      messages: {
        list: async ({ q, maxResults }: { q: string; maxResults?: number }) => ({
          data: { messages: search(q).slice(0, maxResults ?? 25).map((item) => ({ id: item.id, threadId: item.threadId })) },
        }),
        get: async ({ id }: { id: string }) => {
          const found = world.find((item) => item.id === id);
          if (!found) throw Object.assign(new Error("missing"), { code: 404 });
          return { data: toGmail(found) };
        },
        send: async ({ requestBody }: { requestBody: { raw: string } }) => {
          sendAttempts.push({ account, kind: "message" });
          await beforeDelivery?.(account, "message");
          const raw = Buffer.from(requestBody.raw, "base64url").toString("utf8");
          messageSends.push({ account, to: headerOf(raw, "To"), cc: headerOf(raw, "Cc") });
          return { data: { id: `sent-${messageSends.length}` } };
        },
      },
      threads: {
        get: async ({ id }: { id: string }) => {
          const messages = world.filter((item) => item.threadId === id).map(toGmail);
          if (messages.length === 0) throw Object.assign(new Error("not found"), { response: { status: 404 } });
          return { data: { id, messages } };
        },
      },
      drafts: {
        create: async ({ requestBody }: { requestBody: { message: { raw: string; threadId?: string } } }) => {
          draftCounter += 1;
          const id = `draft-${draftCounter}`;
          const raw = Buffer.from(requestBody.message.raw, "base64url").toString("utf8");
          drafts.set(id, { to: headerOf(raw, "To"), cc: headerOf(raw, "Cc"), subject: headerOf(raw, "Subject"), body: "Hi,\n\nA note.", threadId: requestBody.message.threadId });
          return { data: { id, message: { id: `msg-${id}`, threadId: requestBody.message.threadId ?? `t-${id}` } } };
        },
        get: async ({ id }: { id: string }) => draftPayload(drafts, id),
        update: async ({ id }: { id: string }) => draftPayload(drafts, id),
        delete: async ({ id }: { id: string }) => { drafts.delete(id); return { data: {} }; },
        send: async ({ requestBody }: { requestBody: { id: string } }) => {
          sendAttempts.push({ account, kind: "draft" });
          await beforeDelivery?.(account, "draft");
          const draft = drafts.get(requestBody.id)!;
          draftSends.push(requestBody.id);
          drafts.delete(requestBody.id);
          // Gmail now has it in Sent, on its thread.
          const sent = mail({ threadId: draft.threadId ?? `t-${requestBody.id}`, from: `Vishnu <${ME}>`, to: draft.to, cc: draft.cc, subject: draft.subject, body: draft.body, sent: true });
          return { data: { id: sent.id, threadId: sent.threadId } };
        },
      },
    },
  } as unknown as gmail_v1.Gmail;
}
const gmail = gmailFake("work", drafts);
const personalGmail = gmailFake("personal", personalDrafts);
const gmailForAccount = (account: GoogleAccountId) => account === "personal" ? personalGmail : gmail;
const workAccount = { id: "work", tag: "work", label: "work (Epicode)", client: {} } as unknown as LoadedGoogleAccount;
const personalAccount = { id: "personal", tag: "personal", label: "personal (Gmail)", client: {} } as unknown as LoadedGoogleAccount;
setGoogleAccountForTests((id) => (id === "personal" ? personalAccount : workAccount));
setGmailClientForTests((account) => gmailForAccount(account.id));
setDomainLookupForTests(async () => "yes");

// ---- Telegram: every card and its buttons ----
let telegramId = 2000;
const told: Array<{ id: number; text: string; buttons: string[] }> = [];
const telegram = {
  sendMessage: async (_chat: unknown, text: string, extra?: { reply_markup?: { inline_keyboard?: Array<Array<{ callback_data?: string }>> } }) => {
    telegramId += 1;
    told.push({ id: telegramId, text, buttons: (extra?.reply_markup?.inline_keyboard ?? []).flat().map((item) => item.callback_data ?? "") });
    return { message_id: telegramId, date: 0, chat: { id: 1, type: "private" }, text };
  },
  editMessageText: async () => true,
} as unknown as Api;
setApprovalsTestHooks({ telegram, gmailFor: gmailForAccount });
setCommandEmailTestHooks({ telegram });
setSequenceTestHooks({ telegram });

setCompleteForTests(async (params: CompleteParams): Promise<CompleteResult> => {
  if (params.task === "command_send") {
    return modelReply({ text: JSON.stringify({ subject: "Following up from BTS", body: "Hi Ashwin,\n\nFollowing up from BTS." }) });
  }
  return modelReply({ text: '{"facts":[]}' });
});

let messageCounter = 3000;
const ownTurn = (chatId: number, userText: string) => {
  messageCounter += 1;
  return { userText, confirmation: { chatId, messageId: messageCounter }, ownTurn: true };
};
function tapCtx(data: string, messageId: number) {
  const alerts: string[] = [];
  const ctx = {
    callbackQuery: { data, message: { message_id: messageId } },
    answerCallbackQuery: async (input?: unknown) => {
      alerts.push(typeof input === "string" ? input : String((input as { text?: string } | undefined)?.text ?? ""));
      return true;
    },
    editMessageText: async () => true,
    reply: async () => undefined,
  } as unknown as Context;
  return { ctx, alerts };
}
const sendButton = (card: { buttons: string[] }) => card.buttons.find((data) => data.startsWith("approval:send:"))!;

function recordDeliveryAt(key: string, account: GoogleAccountId, to: string, messageId: string, sentAt: string): void {
  assert(claimCommandSend({ key, account, threadId: null, to }), "the test delivery has an independent command key");
  recordCommandSendSent(key, messageId);
  db.prepare("UPDATE command_sends SET sent_at = ? WHERE idem_key = ?").run(sentAt, key);
}

// ---- 1. The decision: a recent send to a To recipient is always a card ----
{
  const sentAt = "2026-11-26T06:34:35.000Z"; // 12:04 IST
  const recent = [{ email: "ashwin.kumar@logosys.cloud", name: "Ashwin Kumar", sentAt }];
  const plain = decideSendAction({ intent: "send", ownTurn: true, recipients: ["ashwin.kumar@logosys.cloud"], known: new Set(["ashwin.kumar@logosys.cloud"]) });
  assert(plain.action === "send", "a known address with no recent send goes out");
  const repeat = decideSendAction({ intent: "send", ownTurn: true, recipients: ["ashwin.kumar@logosys.cloud"], known: new Set(["ashwin.kumar@logosys.cloud"]), recentSends: recent });
  assert(repeat.action === "card" && repeat.recentSends?.length === 1, "a recent send to the same person makes it a card");
  assert(cardReason(repeat, "Ashwin Kumar") === "You emailed Ashwin Kumar at 12:04. Send another? Tap Send to confirm.", `the card says so: ${cardReason(repeat, "x")}`);
  assert(recentSendLine([...recent, { email: "ashwini@epicode.in", name: "", sentAt }]) === "You emailed Ashwin Kumar at 12:04 and ashwini@epicode.in at 12:04. Send another?", "two people are both named");
  const other = decideSendAction({ intent: "send", ownTurn: true, recipients: ["someone@else.example"], known: new Set(["someone@else.example"]), recentSends: recent });
  assert(other.action === "send", "a recent send to someone else doesn't hold this one");
  const card = renderConfirmCard({ kind: "schedule_confirm", scheduleId: 1, to: "Ashwin Kumar <ashwin.kumar@logosys.cloud>", cc: "", headline: "Held, not sent: x\nTap Confirm to send it.", recentSends: recent });
  assert(card.text.startsWith("You emailed Ashwin Kumar at 12:04. Send another?"), "a schedule's card shows it too");
}

// ---- 2. Records: Aadi's own sends, To only, and what a card already warned about ----
setRecentSendGuardForTests(true);
{
  claimCommandSend({ key: "k-ash-direct", account: "work", threadId: null, to: "Ash Direct <ash.direct@guard.example>" });
  recordCommandSendSent("k-ash-direct", "sent-direct");
  claimCommandSend({ key: "k-cc-only", account: "work", threadId: null, to: "Someone <someone@guard.example>" });
  recordCommandSendSent("k-cc-only", "sent-cc");
  const found = recentSendsFor(["ash.direct@guard.example"]);
  assert(found.length === 1 && found[0]!.name === "Ash Direct", "a direct command send is a recent send to its To");
  assert(recentSendsFor(["nobody@guard.example"]).length === 0, "others aren't");
  assert(recentSendsFor(["ash.direct@guard.example"], new Map([["ash.direct@guard.example", found[0]!.deliveryIds]])).length === 0, "a card that showed this delivery acknowledges it");
  assert(recentSendsFor(["ash.direct@guard.example"], new Map([["ash.direct@guard.example", ["other-delivery"]]])).length === 1, "a different delivery cannot use this acknowledgement");
  assert(recentSendsFor(["ash.direct@guard.example"], new Map(), new Date(Date.now() + 31 * 60_000)).length === 0, "after 30 minutes it no longer counts");
  setRecentSendGuardForTests(false);
  assert(recentSendsFor(["ash.direct@guard.example"]).length === 0, "the in-memory test seam can switch it off");
  setRecentSendGuardForTests(true);
}

// ---- 3. Ashwin, 26 Nov: send the draft, then "start follow-ups", then "send it" again ----
{
  const chat = config.ownerTelegramId;
  const to = "Ashwin Kumar <ashwin.kumar@logosys.cloud>";
  const cc = "Ashwini <ashwini@epicode.in>";
  const subject = "Following up from BTS - Epicode voice AI and contact center";
  drafts.set("d-ash", { to, cc, subject, body: "Hi Ashwin,\n\nGreat meeting you at BTS.", threadId: "t-ash" });
  const actionId = await queueDraftApproval({ draftId: "d-ash", threadId: null, to, cc, subject, body: "Hi Ashwin,\n\nGreat meeting you at BTS.", googleAccount: "work" });
  focusSelectedDraft(chat, { draftId: "d-ash", to, cc, subject, body: "Hi Ashwin,", account: "work" });
  // 12:04 "sent it and put three more follow ups": the draft he was shown goes out.
  const first = ownTurn(chat, "sent it and put three more follow ups");
  const sent = await sendPendingDraftByText(first.confirmation, "d-ash", { ownTurn: true });
  assert(sent.ok && draftSends.join() === "d-ash", `the shown draft is sent once: ${sent.message}`);
  assert(getPendingAction(actionId)?.status === "sent", "and recorded as sent");
  assert(getClosedEmailContext(chat)?.to?.includes("ashwin.kumar@logosys.cloud"), "the chat's closed email is Ashwin's");

  // 12:06 "start 3 follow-ups for Ashwin gap every 2 day", the model passes "Ashwin Kumar".
  const sequence = await startSequenceFromTool("Ashwin Kumar", { ...ownTurn(chat, "start 3 follow-ups for Ashwin gap every 2 day"), modelCalled: true }, telegram);
  assert(!sequence.includes('no email to "Ashwin gap"'), `the person comes from the records, not a misread name: ${sequence}`);
  assert(!/found no email/i.test(sequence), `the email that just went out is found: ${sequence}`);

  // 12:07 "yes please send it and start the 3 follow up": whatever path it takes, no
  // second email goes to Ashwin.
  const before = messageSends.length + draftSends.length;
  const again = await sendEmailFromTool({ to: ["ashwin kumar"], instruction: "follow up on BTS" }, ownTurn(chat, "yes please send it and start the 3 follow up"));
  assert(messageSends.length + draftSends.length === before, `nothing else goes out: ${again}`);
  assert(!again.includes("isn't a name or address"), `he isn't refused for not repeating the name: ${again}`);

  // A fresh command to email him again, three minutes later: a card that says so.
  const cardsBefore = told.length;
  const repeat = await sendEmailFromTool({ to: ["Ashwin Kumar"], instruction: "say we met at BTS" }, ownTurn(chat, "email Ashwin Kumar saying we met at BTS"));
  assert(messageSends.length + draftSends.length === before, `a second email to him is never silent: ${repeat}`);
  assert(/You emailed Ashwin Kumar at \d\d:\d\d\. Send another\?/.test(repeat), `the reply names the earlier send: ${repeat}`);
  const card = told.slice(cardsBefore).find((item) => item.text.includes("You emailed Ashwin Kumar"));
  assert(card && sendButton(card), "and the card shows it with its Send button");
  // His tap on that very card confirms the second email.
  const actionOf = Number(sendButton(card).split(":").pop());
  const { ctx } = tapCtx(sendButton(card), card.id);
  await handleApprovalCallback(ctx, "send", actionOf);
  assert(messageSends.length + draftSends.length === before + 1, "a tap on the card that warned him sends it");
}

// ---- 4. Mukesh: a card posted before another email went to him can't send silently ----
{
  const to = "mukesh <mukesh@excellentcyber.in>";
  personalDrafts.set("d-muk", { to, cc: "", subject: "Following up from BTS", body: "Hi Mukesh," });
  const actionId = await queueDraftApproval({ draftId: "d-muk", threadId: null, to, subject: "Following up from BTS", body: "Hi Mukesh,", googleAccount: "personal" });
  const firstCard = told.at(-1)!;
  assert(!firstCard.text.includes("You emailed"), "no warning before anything went to him");
  // Tap the personal draft while a work email to the same address is in flight.
  const address = "mukesh@excellentcyber.in";
  recordKnownRecipient(address, "test");
  const held = holdDelivery("work", "message");
  const work = sendEmailFromTool({ to: [address], instruction: "say hello", account: "work" },
    ownTurn(30, `email ${address} saying hello from work`));
  await held.started;
  const sendsBefore = draftSends.length;
  const { ctx, alerts } = tapCtx(sendButton(firstCard), firstCard.id);
  const tap = handleApprovalCallback(ctx, "send", actionId);
  await setImmediate();
  held.release();
  const [workResult] = await Promise.all([work, tap]);
  assert(workResult.startsWith("Sent to"), workResult);
  assert(draftSends.length === sendsBefore, "the older card's tap sends nothing");
  assert(alerts.some((text) => /You emailed mukesh at \d\d:\d\d\. Send another\?/.test(text)), `he's told why: ${alerts.join(" | ")}`);
  const fresh = told.at(-1)!;
  assert(fresh.id !== firstCard.id && fresh.text.startsWith("You emailed mukesh at"), "a new card says so");
  const second = tapCtx(sendButton(fresh), fresh.id);
  await handleApprovalCallback(second.ctx, "send", actionId);
  assert(draftSends.length === sendsBefore + 1 && draftSends.at(-1) === "d-muk", "his tap on the card that warned him sends it, once");
}

// ---- 5. A scheduled email at fire time waits for his Confirm ----
{
  const request: CommandRequest = {
    to: [{ query: "mukesh", mailbox: { email: "mukesh@excellentcyber.in", name: "mukesh" } }],
    cc: [], threadId: null, instruction: "x", ownWords: "x", account: "work",
    confirmedRecipients: ["mukesh@excellentcyber.in"],
  };
  const held = await scheduledSendVerdict(request);
  assert(held.action === "card" && (held.recentSends?.length ?? 0) === 1, "a scheduled email to someone just emailed is held");
  const latest = recentSendsFor(["mukesh@excellentcyber.in"])[0]!;
  const legacy = await scheduledSendVerdict({ ...request, recentSendsConfirmed: { [latest.email]: latest.sentAt } });
  assert(legacy.action === "card", "a saved timestamp without delivery IDs requires a new confirmation");
  const confirmed = await scheduledSendVerdict({ ...request, recentSendDeliveryIdsConfirmed: { [latest.email]: latest.deliveryIds } });
  assert(confirmed.action === "send", "his Confirm covers the exact deliveries the card named");
}

// ---- 6. Bharat, 27 Nov: a reply to the meeting brief, "Send him...", "Yes" ----
{
  const chat = 12;
  const brief = 7001;
  linkTelegramMessageParticipants(brief, "event", "evt-bharat", [{ email: "bharat@modernsolutions.example", name: "bharat" }]);
  noteRepliedPeople(chat, brief); // his reply: "Reminder that I'm waiting on the bridge..."
  const sendHim = ownTurn(chat, "Send him a quick quick message.");
  const resolved = await resolvePersonFromFacts("Bharat", { chatId: chat, messageId: sendHim.confirmation.messageId, ownerText: sendHim.userText });
  assert(resolved.kind === "one" && resolved.mailbox.email === "bharat@modernsolutions.example", "Bharat comes from the meeting he replied to");
  const yes = ownTurn(chat, "Yes");
  const onYes = await resolvePersonFromFacts("Bharat", { chatId: chat, messageId: yes.confirmation.messageId, ownerText: yes.userText });
  assert(onYes.kind === "one" && onYes.mailbox.email === "bharat@modernsolutions.example", "and still on his \"Yes\", with no name in it");
  const before = messageSends.length;
  const result = await sendEmailFromTool({ to: ["Bharat"], instruction: "I'm on the video link waiting for you" }, sendHim);
  assert(!result.includes("isn't a name or address"), `the name needn't be in his words: ${result}`);
  assert(result.includes("New address: bharat@modernsolutions.example") && messageSends.length === before, `a never-emailed address still gets the card: ${result}`);
}

// ---- 7. Only headers, attendees and his own words: never a body or a photo's text ----
{
  const chat = 13;
  mail({ threadId: "t-kavya", from: "Kavya Rao <kavya@inbound.example>", to: ME, subject: "Intro", body: "Please write to Rohan at rohan.body@only.example" });
  const read = ownTurn(chat, "what did Kavya send?");
  await readEmail({ id: world.at(-1)!.id }, { ...read, iteration: 1, calledTools: [] });
  const context = (text: string) => ({ chatId: chat, messageId: (messageCounter += 1), ownerText: text });
  const kavya = await resolvePersonFromFacts("Kavya", context("reply to her"));
  assert(kavya.kind === "one" && kavya.mailbox.email === "kavya@inbound.example", "the email's sender (a header) is a fact");
  const bodyName = await resolvePersonFromFacts("Rohan", context("send it to the person in that email"));
  assert(bodyName.kind === "none", "a name only in the body is not");
  const bodyAddress = await resolvePersonFromFacts("rohan.body@only.example", context("send it to the person in that email"));
  assert(bodyAddress.kind === "none" && bodyAddress.reason === "address_not_known", "nor an address only in the body");
  createDocument("card.jpg", "work", "Sales lead: Priyanka, ocr.only@photo.example", null);
  const ocr = await resolvePersonFromFacts("ocr.only@photo.example", context("email the person on that card"));
  assert(ocr.kind === "none", "an address only in a photo's text is not");
  const typed = await resolvePersonFromFacts("ocr.only@photo.example", context("email ocr.only@photo.example saying hi"));
  assert(typed.kind === "one", "unless he wrote it himself");
  recordConversationParticipants(chat, [{ email: "sam.a@one.example", name: "Sam Ahuja" }, { email: "sam.b@two.example", name: "Sam Bose" }], "email", "search");
  const many = await resolvePersonFromFacts("Sam", context("email Sam"));
  assert(many.kind === "many" && many.options.length === 2, "two people of that name: he's asked which");
  const nobody = await resolvePersonFromFacts("Zubin", context("email Zubin"));
  assert(nobody.kind === "none" && nobody.reason === "no_match", "nobody: he's asked who");
}

// ---- 8. Forwarded and delegated turns: no facts recorded, no send ----
{
  noteShownPeople({ ownTurn: false, confirmation: { chatId: 14 } }, [{ email: "x@forwarded.example", name: "X" }], "email", "fwd");
  assert(conversationParticipants(14, "2000-01-01T00:00:00.000Z").length === 0, "a read off his own turn records nobody");
  const before = messageSends.length + draftSends.length;
  const forwarded = await sendEmailFromTool({ to: ["kavya@inbound.example"], instruction: "x" }, { userText: "send Kavya a note" });
  assert(forwarded.startsWith("Not sent") && forwarded.includes("own message"), `a forwarded message can't send: ${forwarded}`);
  const delegated = await sendEmailFromTool(
    { to: ["delegated@typed.example"], instruction: "x" },
    { ...ownTurn(15, "email delegated@typed.example saying hi"), ownTurn: false },
  );
  assert(delegated.includes("Tap Send to confirm.") && messageSends.length + draftSends.length === before, `a delegated goal gets a card, never a send: ${delegated}`);
}

// ---- 9. A closed email is data: no note, no narrowed tools ----
{
  const reference = { account: "work" as const, draftId: "d-old", status: "sent" as const, to: "Ashwin Kumar <ashwin.kumar@logosys.cloud>", threadId: "t-old", sentAt: "2026-11-27 06:23:07" };
  const miss = closedDraftMiss(reference);
  assert(!("notice" in miss) && miss.scope === undefined, "a closed draft adds no note to his reply and narrows nothing");
  const facts = closedEmailFacts(reference);
  assert(facts.includes("data only") && facts.includes("11:53") && facts.includes("t-old"), "its record reaches the model as data");
  assert(closedEmailFacts(reference, reference) === "", "and only once");
  const bot = await readFile(new URL("../src/bot.ts", import.meta.url), "utf8");
  assert(!bot.includes("looksLikeEmailContext(userText)") && !/repl\(\?:y\|ied\|ies\)/.test(bot), "no word trigger names the closed email");
  assert(!bot.includes("focusMessageId === previous") && !bot.includes("replyDraftThread"), "no focus rule and no thread scoping");
}

// ---- 10. Two commands to the same known person at once: one email and one card ----
{
  const chat = 20;
  const address = "both.at.once@known.example";
  recordKnownRecipient(address, "test");
  const before = messageSends.length;
  const results = await Promise.all([
    sendEmailFromTool({ to: [address], instruction: "say hello" }, ownTurn(chat, `email ${address} saying hello`)),
    sendEmailFromTool({ to: [address], instruction: "say hello again" }, ownTurn(chat, `email ${address} saying hello again`)),
  ]);
  assert(messageSends.length === before + 1, `two commands at once send one email: ${results.join(" | ")}`);
  assert(results.filter((result) => result.startsWith("Sent to")).length === 1, `one of them is sent: ${results.join(" | ")}`);
  assert(results.some((result) => /You emailed .+ at \d\d:\d\d\. Send another\?/.test(result)), `the other is the card: ${results.join(" | ")}`);
}

// ---- 11. A Retry while that send is still going out: the card, not a second email ----
{
  const chat = 21;
  const address = "retry.during@known.example";
  recordKnownRecipient(address, "test");
  const held = holdDelivery("work", "message");
  const before = messageSends.length;
  const first = sendEmailFromTool({ to: [address], instruction: "say hello" }, ownTurn(chat, `email ${address} saying hello`));
  await held.started;
  // His Retry: the same words as a new turn, decided while Gmail is still sending.
  const retry = sendEmailFromTool({ to: [address], instruction: "say hello" }, ownTurn(chat, `email ${address} saying hello`));
  await setImmediate();
  held.release();
  const [firstResult, retryResult] = await Promise.all([first, retry]);
  assert(firstResult.startsWith("Sent to") && messageSends.length === before + 1, `the first goes out once: ${firstResult}`);
  assert(/You emailed .+ at \d\d:\d\d\. Send another\?/.test(retryResult), `the Retry is the card: ${retryResult}`);
}

// ---- Two mailboxes race to deliver to the same normalized To address ----
{
  const address = "cross-account@known.example";
  const unrelated = "unrelated@known.example";
  recordKnownRecipient(address, "test");
  recordKnownRecipient(unrelated, "test");
  const held = holdDelivery("work", "message");
  const attemptsBefore = sendAttempts.length;
  const cardsBefore = told.length;
  const work = sendEmailFromTool({ to: [address], instruction: "say hello", account: "work" },
    ownTurn(27, `email ${address} saying hello from work`));
  await held.started;
  const upper = address.toUpperCase();
  const personal = sendEmailFromTool({ to: [upper], instruction: "say hello again", account: "personal" },
    ownTurn(28, `email ${upper} saying hello again from personal`));
  const other = sendEmailFromTool({ to: [unrelated], instruction: "say hello", account: "personal" },
    ownTurn(29, `email ${unrelated} saying hello from personal`));
  await setImmediate();
  const attemptsWhileHeld = sendAttempts.slice(attemptsBefore);
  const otherDeliveredWhileHeld = messageSends.some((send) => send.account === "personal" && send.to.includes(unrelated));
  held.release();
  const [workResult, personalResult, otherResult] = await Promise.all([work, personal, other]);
  assert(attemptsWhileHeld.map((attempt) => attempt.account).join() === "work,personal" && otherDeliveredWhileHeld,
    "only the unrelated recipient reaches Gmail while the work send holds the address");
  assert(workResult.startsWith("Sent to") && otherResult.startsWith("Sent to") && personalResult.includes("Send another?"), personalResult);
  assert(sendAttempts.length === attemptsBefore + 2, "the personal repeat waits for an explicit tap");
  const card = told.slice(cardsBefore).find((entry) => entry.text.includes("Send another?") && sendButton(entry));
  assert(card, "the repeat card names the prior send");
  const button = sendButton(card);
  const actionId = Number(button.split(":").at(-1));
  const action = getPendingAction(actionId);
  assert(action?.google_account === "personal" && action.draft_id && personalDrafts.has(action.draft_id),
    "the repeat draft belongs to the requested mailbox");
  await handleApprovalCallback(tapCtx(button, card.id).ctx, "send", actionId);
  await handleApprovalCallback(tapCtx(button, card.id).ctx, "send", actionId);
  const sent = getPendingAction(actionId);
  assert(sent?.status === "sent" && sent.sent_message_id && sendAttempts.length === attemptsBefore + 3 &&
    sendAttempts.at(-1)?.account === "personal" && sendAttempts.at(-1)?.kind === "draft",
    "the warning card authorizes exactly one send from the personal mailbox");
}

// ---- 12. A scheduled personal send races a manual work send ----
for (const unconfirmed of [false, true]) {
  const chat = 22;
  const address = unconfirmed ? "scheduled.after-uncertain@known.example" : "scheduled.after@known.example";
  recordKnownRecipient(address, "test");
  const tomorrow = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(Date.now() + 24 * 60 * 60 * 1000));
  const scheduled = await sendEmailFromTool(
    { to: [address], instruction: "say hello", send_on: tomorrow, send_time: "10:00", subject: "Hello", account: "personal" },
    ownTurn(chat, `email ${address} tomorrow at 10 am saying hello`),
  );
  const row = listOpenScheduledSends().find((item) => item.request.includes(address));
  assert(row && row.status === "scheduled", `it is scheduled: ${scheduled}`);
  const held = holdDelivery("work", "message", unconfirmed ? new Error("connection lost") : undefined);
  const before = sendAttempts.length;
  const cardsBefore = told.length;
  const manual = sendEmailFromTool({ to: [address], instruction: "quick note", account: "work" },
    ownTurn(26, `email ${address} saying quick note from work`));
  await held.started;
  const scheduledDelivery = fireScheduledSend(row, new Date(row.send_at));
  await setImmediate();
  const attemptsWhileHeld = sendAttempts.length;
  held.release();
  const [manualResult] = await Promise.all([manual, scheduledDelivery]);
  assert(attemptsWhileHeld === before + 1 && sendAttempts.length === before + 1,
    "only the work attempt reaches Gmail, even though the scheduled send was already due");
  if (unconfirmed) {
    assert(manualResult.startsWith("Not confirmed") && getScheduledSend(row.id)?.status === "failed",
      "the scheduled send stops after an uncertain delivery to the same address");
    assert(getCommandSendByKey(`sched:${row.id}:${address}`) === undefined &&
      told.slice(cardsBefore).some((entry) => entry.text.includes("This email wasn't sent") && entry.text.includes("Check Sent mail")),
      "the worker reports the block without claiming a provider attempt");
    await fireScheduledSend(row, new Date(row.send_at));
    assert(sendAttempts.length === before + 1, "the worker does not retry the blocked send");
  } else {
    assert(manualResult.startsWith("Sent to") && getScheduledSend(row.id)?.status === "held", "it is held for his Confirm");
    const confirmButton = (card: { buttons: string[] }) => card.buttons.find((data) => data.startsWith(`cmdsend:confirmsched:${row.id}:`));
    const firstCard = told.slice(cardsBefore).find((card) => confirmButton(card));
    assert(firstCard?.text.includes("Send another?"), "the Confirm card names the prior send");
    const sentAt = recentSendsFor([address])[0]!.sentAt;
    recordDeliveryAt("scheduled-same-time", "work", address, "another-delivery", sentAt);
    await handleScheduledSendCallback(tapCtx(confirmButton(firstCard)!, firstCard.id).ctx);
    await fireScheduledSend(row, new Date(row.send_at));
    assert(getScheduledSend(row.id)?.status === "held" && sendAttempts.length === before + 1,
      "the old schedule confirmation cannot authorize an additional delivery at the same timestamp");
    const fresh = told.at(-1)!;
    assert(fresh.id !== firstCard.id && fresh.text.includes("2 recent emails"), "the replacement schedule card shows both deliveries");
    await handleScheduledSendCallback(tapCtx(confirmButton(fresh)!, fresh.id).ctx);
    await fireScheduledSend(row, new Date(row.send_at));
    assert(getScheduledSend(row.id)?.status === "sent" && sendAttempts.length === before + 2 && messageSends.at(-1)?.account === "personal",
      "the fresh schedule confirmation authorizes one repeat in the scheduled mailbox");
  }
}

// ---- 13. Immediate drafts share the lock, while their Gmail IDs stay mailbox-scoped ----
{
  const address = "immediate.draft@known.example";
  recordKnownRecipient(address, "test");
  drafts.set("d-now", { to: `Imm Ediate <${address}>`, cc: "", subject: "Now", body: "Hi,\n\nNow." });
  personalDrafts.set("d-now", { ...drafts.get("d-now")!, subject: "Personal copy" });
  const held = holdDelivery("work", "draft");
  const before = sendAttempts.length;
  const sendDraftNow = (account: GoogleAccountId) => sendCreatedDraftNow({
    draftId: "d-now", googleAccount: account,
    target: { tool: "draft_new_email" },
    ...ownTurn(23, `send ${address} the note now`),
  });
  settings.sendOnCommandEnabled = false;
  try {
    const work = sendDraftNow("work");
    await held.started;
    const personal = sendDraftNow("personal");
    await setImmediate();
    held.release();
    const [workResult, personalResult] = await Promise.all([work, personal]);
    assert(workResult.ok && !personalResult.ok && personalResult.reason === "card" && personalResult.message.includes("Send another?"),
      `only the work draft goes out: ${JSON.stringify([workResult, personalResult])}`);
    assert(sendAttempts.length === before + 1 && !drafts.has("d-now") && personalDrafts.has("d-now"),
      "the other mailbox's draft with the same Gmail ID remains untouched");
    assert(recentSendsFor([address]).length === 1, "the provider-confirmed draft is visible to the recent-send check");
  } finally {
    settings.sendOnCommandEnabled = true;
  }
}

// ---- A definite rejection releases the recipient for a waiting command ----
{
  const address = "delivery-rejected@known.example";
  recordKnownRecipient(address, "test");
  const held = holdDelivery("work", "message", Object.assign(new Error("Gmail refused"), { code: 403 }));
  const before = sendAttempts.length;
  const work = sendEmailFromTool({ to: [address], instruction: "say hello", account: "work" },
    ownTurn(31, `email ${address} saying hello from work`));
  await held.started;
  const personal = sendEmailFromTool({ to: [address], instruction: "say hello", account: "personal" },
    ownTurn(32, `email ${address} saying hello from personal`));
  await setImmediate();
  const attemptsWhileHeld = sendAttempts.length;
  held.release();
  const [workResult, personalResult] = await Promise.all([work, personal]);
  assert(attemptsWhileHeld === before + 1 && sendAttempts.length === before + 2 &&
    workResult.includes("Gmail refused") && personalResult.startsWith("Sent to") && messageSends.at(-1)?.account === "personal",
    `the rejected attempt releases the lock without counting as a send: ${workResult} | ${personalResult}`);
}

// ---- An uncertain command blocks its waiter and stays on record ----
{
  const address = "delivery-unknown@known.example";
  recordKnownRecipient(address, "test");
  const held = holdDelivery("work", "message", new Error("connection lost"));
  const before = sendAttempts.length;
  const attempt = { to: [address], instruction: "say hello", account: "work" };
  const turn = ownTurn(33, `email ${address} saying hello from work`);
  const work = sendEmailFromTool(attempt, turn);
  await held.started;
  const personal = sendEmailFromTool({ ...attempt, account: "personal" },
    ownTurn(34, `email ${address} saying hello from personal`));
  await setImmediate();
  held.release();
  const [workResult, personalResult] = await Promise.all([work, personal]);
  assert(workResult.startsWith("Not confirmed") && personalResult.includes("This email wasn't sent") && personalResult.includes("Check Sent mail"),
    `the waiter reports the earlier uncertainty: ${workResult} | ${personalResult}`);
  const key = `msg:${turn.confirmation.chatId}:${turn.confirmation.messageId}:${address}`;
  assert(getCommandSendByKey(key)?.status === "unconfirmed", "the original durable claim stays unconfirmed");
  await sendEmailFromTool(attempt, turn);
  assert(sendAttempts.length === before + 1 && recentSendsFor([address]).length === 0,
    "neither the waiter nor a replay calls Gmail, and uncertainty is not a receipt");
}

// ---- An uncertain draft blocks a waiting command and stays claimed in its own mailbox ----
{
  const address = "draft-delivery-unknown@known.example";
  const draftId = "d-unknown";
  recordKnownRecipient(address, "test");
  drafts.set(draftId, { to: address, cc: "", subject: "Unconfirmed draft", body: "Hi,\n\nA note." });
  const actionId = await queueDraftApproval({ ...drafts.get(draftId)!, draftId, threadId: null, googleAccount: "work" });
  const card = told.at(-1)!;
  const held = holdDelivery("work", "draft", new Error("connection lost"));
  const before = sendAttempts.length;
  const { ctx, alerts } = tapCtx(sendButton(card), card.id);
  const work = handleApprovalCallback(ctx, "send", actionId);
  await held.started;
  const personal = sendEmailFromTool({ to: [address], instruction: "say hello", account: "personal" },
    ownTurn(35, `email ${address} saying hello from personal`));
  await setImmediate();
  held.release();
  const [, personalResult] = await Promise.all([work, personal]);
  assert(alerts.some((text) => text.includes("Sent mail")) && personalResult.includes("This email wasn't sent"),
    `the draft failure and the blocked command both surface the uncertainty: ${personalResult}`);
  assert(unconfirmedDraftDelivery(draftId, "work") && !unconfirmedDraftDelivery(draftId, "personal"),
    "the unconfirmed draft claim stays in its Gmail mailbox");
  const released = await awaitRecipientDelivery([address], 0);
  assert(released && released !== "unconfirmed", "uncertainty releases the in-process lock");
  released.release();
  await handleApprovalCallback(tapCtx(sendButton(card), card.id).ctx, "send", actionId);
  assert(sendAttempts.length === before + 1 && recentSendsFor([address]).length === 0,
    "the waiter and a repeated tap make no provider call");
}

// ---- 14. A Sent record establishes the recipient independently of the photo ----
{
  const chat = 24;
  const address = "photo.known@known.example";
  recordKnownRecipient(address, "test");
  const turn = ownTurn(chat, "email this address saying we met at BTS");
  const photo = createDocument("business-card.jpg", "personal", address, null);
  rememberTelegramDocumentRef(chat, turn.confirmation.messageId, photo.id);
  bindPhotoForTurn({ ...turn.confirmation, currentPhoto: true });
  const before = messageSends.length;
  const result = await sendEmailFromTool({ to: [address], photo_address: address, instruction: "say we met at BTS" }, turn);
  assert(result.startsWith("Sent to") && messageSends.length === before + 1, `the independent Sent record uses the normal delivery decision: ${result}`);
}

// ---- 15. A photo's address is never an attendee or an invitee unless he types it ----
{
  const chat = 25;
  const address = "ocr.attendee@photo.example";
  recordExternalAddress(chat, address, "document:2");
  // An open email made from that photo lists it as a resolved recipient.
  savePendingAction(chat, {
    action: "send_email", status: "open", ownerWords: "", confirmChat: chat, confirmMessage: 1, updatedAt: new Date().toISOString(),
    email: { to: [{ query: address, name: "", email: address, resolved: true }], cc: [], notes: [], purpose: "x", account: "work", waiting: "confirm" },
  });
  const context = (text: string) => ({ chatId: chat, messageId: (messageCounter += 1), ownerText: text });
  const attendee = await resolveCommandAttendee(address, context("add him to the standup"));
  assert("refused" in attendee, `never added from the photo: ${JSON.stringify(attendee)}`);
  const invite = await resolvePersonFromFacts(address, context("book a meeting with him"));
  assert(invite.kind === "none", "nor invited to a meeting");
  const typedAttendee = await resolveCommandAttendee(address, context(`add ${address} to the standup`));
  assert("email" in typedAttendee && typedAttendee.email === address, "his typed address is added");
  const typedInvite = await resolvePersonFromFacts(address, context(`book a meeting with ${address}`));
  assert(typedInvite.kind === "one", "and invited");
  // The photo's record stays; only the open email is put away before he types it.
  clearPendingAction(chat);
  const typedEmail = await sendEmailFromTool({ to: [address], instruction: "say hi" }, ownTurn(chat, `email ${address} saying hi`));
  assert(typedEmail.includes(`New address: ${address}`), `and a typed email to it goes through the card as any new address: ${typedEmail}`);
}

// ---- A warning survives refreshes as evidence for the exact deliveries shown ----
{
  const address = "same-time@known.example";
  const sentAt = new Date(Date.now() - 5_000).toISOString();
  const draft = { to: address, cc: "", subject: "Repeat", body: "Hi,\n\nAnother note." };
  const draftId = "d-same-time";
  const preview = { ...draft, draftId, googleAccount: "personal" as const, threadId: null };
  const warningKey = draftRecentSendWarningKey(preview.googleAccount, draftId);
  personalDrafts.set(draftId, draft);
  recordDeliveryAt("tied-work", "work", address, "same-provider-id", sentAt);
  const actionId = await queueDraftApproval(preview);
  const old = told.at(-1)!;
  const oldWarning = recentSendWarningsForMessage(warningKey, old.id);
  assert(oldWarning.get(address)?.length === 1, "the first card records one delivery");
  recordDeliveryAt("tied-work-alias", "work", address, "same-provider-id", sentAt);
  assert(recentSendsFor([address], oldWarning).length === 0, "two records of one Gmail delivery count once");
  recordDeliveryAt("tied-personal", "personal", address, "same-provider-id", sentAt);
  const [warning] = recentSendsFor([address], oldWarning);
  assert(warning?.sentAt === sentAt && warning.deliveryIds.length === 2,
    "equal timestamps and Gmail IDs in different mailboxes are separate deliveries");

  await queueDraftApproval(preview);
  const refreshed = told.at(-1)!;
  assert(refreshed.id !== old.id && refreshed.text.includes("2 recent emails"), "changed evidence gets a new card and shows both deliveries");
  assert(recentSendWarningsForMessage(warningKey, old.id).get(address)?.length === 1,
    "refreshing the draft does not upgrade the evidence on its older button");
  assert(recentSendWarningsShownBefore(draftRecentSendWarningKey("work", draftId), messageCounter + 1).size === 0,
    "a draft in another mailbox cannot inherit the personal draft's warning");

  const before = sendAttempts.length;
  await handleApprovalCallback(tapCtx(sendButton(old), old.id).ctx, "send", actionId);
  const reply = await sendPendingDraftByText(ownTurn(config.ownerTelegramId, "send it").confirmation, draftId, {
    ownTurn: true, replyToMessageId: old.id,
  });
  assert(sendAttempts.length === before && !reply.ok && reply.message.includes("Send another?"),
    "neither a stale tap nor a reply to the old card can authorize the repeat");
  const fresh = told.at(-1)!;
  await handleApprovalCallback(tapCtx(sendButton(fresh), fresh.id).ctx, "send", actionId);
  await handleApprovalCallback(tapCtx(sendButton(fresh), fresh.id).ctx, "send", actionId);
  assert(sendAttempts.length === before + 1 && sendAttempts.at(-1)?.account === "personal",
    "a tap on the current warning authorizes exactly one repeat");
}

// ---- A timestamp-only draft card keeps its recipients and asks for a fresh warning ----
{
  const address = "legacy-warning@known.example";
  const sentAt = new Date(Date.now() - 5_000).toISOString();
  const draftId = "d-legacy-warning";
  const draft = { to: address, cc: "", subject: "Legacy warning", body: "Hi,\n\nAnother note." };
  personalDrafts.set(draftId, draft);
  const actionId = await queueDraftApproval({ ...draft, draftId, googleAccount: "personal", threadId: null });
  const old = told.at(-1)!;
  recordDeliveryAt("legacy-previous", "work", address, "legacy-prior-id", sentAt);
  recordCardRecentSendWarnings(old.id, draftId, [{ email: address, sentAt }]);
  const before = sendAttempts.length;
  await handleApprovalCallback(tapCtx(sendButton(old), old.id).ctx, "send", actionId);
  const fresh = told.at(-1)!;
  assert(sendAttempts.length === before && fresh.id !== old.id && fresh.text.includes("Send another?"),
    "the legacy card refreshes without sending when its timestamp is the only evidence");
  await handleApprovalCallback(tapCtx(sendButton(fresh), fresh.id).ctx, "send", actionId);
  assert(sendAttempts.length === before + 1 && getPendingAction(actionId)?.status === "sent",
    "the same legacy draft can be sent with its fresh approval");
}

setRecentSendGuardForTests(false);
log("people from records: ok");
