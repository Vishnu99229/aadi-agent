import { readFile } from "node:fs/promises";
import {
  queueDraftApproval,
  sendCreatedDraftNow,
  setApprovalsTestHooks,
} from "../src/approvals.ts";
import { sendEmailFromTool, setCommandEmailTestHooks } from "../src/command_email.ts";
import { config } from "../src/config.ts";
import { getClosedEmailContext, getPendingActionForDraft, recordKnownRecipient, upsertCanonicalContact } from "../src/db.ts";
import { setGoogleAccountForTests } from "../src/google/auth.ts";
import { setGmailClientForTests } from "../src/google/mail.ts";
import type { LoadedGoogleAccount } from "../src/google/auth.ts";
import { resolvePersonFromFacts } from "../src/recipient_facts.ts";
import { handler as draftNewEmail } from "../src/tools/draft_new_email.ts";
import type { ToolTurn } from "../src/tools/index.ts";
import {
  fakeGmail,
  fakeTelegramApi,
  nextMessageId,
  type GmailLog,
  type TelegramLog,
} from "./fakes.ts";
import { aadiPromptText } from "./prompt_text.ts";

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}

const gmailLog: GmailLog = { sent: [], created: [] };
const cards: TelegramLog = { sent: [], edited: [] };
// Each created draft goes to whoever its raw MIME says, the way Gmail keeps it.
const draftMeta: Record<string, { to?: string; cc?: string; subject?: string }> = {};
const base = fakeGmail(gmailLog, draftMeta);
// He has emailed priya@acme.com before (Sent), so she is known; anyone else is new.
const knownAddresses = new Set(["priya@acme.com"]);
const baseDrafts = (base.users as unknown as { drafts: Record<string, (input: never) => Promise<{ data: { id: string } }>> }).drafts;
const gmail = {
  users: {
    ...(base.users as object),
    drafts: {
      ...baseDrafts,
      create: async (input: { requestBody: { message: { raw: string } } }) => {
        const result = await baseDrafts.create!(input as never);
        const raw = Buffer.from(input.requestBody.message.raw, "base64url").toString("utf8");
        draftMeta[result.data.id] = { to: /^To: (.*)$/im.exec(raw)?.[1]?.trim() ?? "", cc: /^Cc: (.*)$/im.exec(raw)?.[1]?.trim() };
        return result;
      },
    },
    messages: {
      list: async ({ q }: { q: string }) => {
        const address = /to:([^\s)]+)/.exec(q)?.[1] ?? "";
        return { data: { messages: knownAddresses.has(address) ? [{ id: `known-${address}`, threadId: "k" }] : [] } };
      },
      get: async ({ id }: { id: string }) => ({
        data: { id, threadId: "k", labelIds: ["SENT"], payload: { headers: [{ name: "To", value: id.replace(/^known-/, "") }] } },
      }),
    },
  },
} as unknown as typeof base;
setGmailClientForTests(() => gmail);
setApprovalsTestHooks({
  telegram: fakeTelegramApi(cards),
  gmailFor: () => gmail,
});

const workAccount = {
  id: "work",
  tag: "work",
  label: "work (Epicode)",
  client: {},
} as unknown as LoadedGoogleAccount;
setGoogleAccountForTests((id) => (id === "work" ? workAccount : undefined));

function ownerTurn(userText = "send priya@acme.com an email about the demo", ownTurn = true) {
  return {
    iteration: 1,
    calledTools: ["draft_new_email"],
    confirmation: { chatId: 1, messageId: nextMessageId() },
    userText,
    // Dispatch marks his own chat turn; these tests stand in for it.
    ownTurn,
  } satisfies ToolTurn;
}

function clearLogs(): void {
  gmailLog.sent.length = 0;
  gmailLog.created.length = 0;
  cards.sent.length = 0;
  cards.edited.length = 0;
}

{
  clearLogs();
  const sent = await sendCreatedDraftNow({
    draftId: "draft-direct",
    googleAccount: "work",
    target: { tool: "draft_new_email" },
    confirmation: { chatId: 1, messageId: nextMessageId() },
    ownTurn: true,
    userText: "send priya@acme.com an email about the demo",
  });
  assert(sent.ok === true, "owner-chat send_immediately sends");
  assert(gmailLog.sent.includes("draft-direct"), "Gmail drafts.send ran");
  assert(
    getPendingActionForDraft("draft-direct") === undefined,
    "immediate send does not create a pending action",
  );
  assert(cards.sent.length === 0, "immediate send does not post an approval card");
}

{
  clearLogs();
  const name = "Mina Shah";
  const addresses = ["mina@one.example", "mina@two.example"] as const;
  for (const email of addresses) {
    upsertCanonicalContact({
      nameKey: email, displayName: name, emailsJson: JSON.stringify([email]),
      aliasesJson: "[]", sourcesJson: "[]", confirmed: true, updatedAt: new Date().toISOString(),
    });
  }
  const [recipient] = addresses;
  recordKnownRecipient(recipient, "test");
  const draftId = "draft-receipt-only";
  draftMeta[draftId] = { to: `${name} <${recipient}>`, subject: "Meeting notes" };
  const origin = ownerTurn(`Send the meeting notes to ${recipient} now`);
  const sent = await sendCreatedDraftNow({
    draftId, googleAccount: "work", target: { tool: "draft_new_email" }, ...origin,
  });
  assert(sent.ok && gmailLog.sent.length === 1 && gmailLog.sent[0] === draftId &&
    cards.sent.length === 0, "Gmail delivers the draft once without approval");

  const fresh = ownerTurn(`Email ${name} about the budget`);
  const { chatId, messageId } = fresh.confirmation;
  const match = await resolvePersonFromFacts(name, {
    chatId, messageId, ownerText: fresh.userText,
  });
  assert(match.kind === "many" && match.options.length === 2 &&
    addresses.every(email => match.options.some(option => option.email === email)),
    `the receipt must not break the tie between two saved contacts: ${JSON.stringify(match)}`);
  setCommandEmailTestHooks({ telegram: fakeTelegramApi(cards) });
  const settings = config as { sendOnCommandEnabled: boolean };
  const commandEnabled = settings.sendOnCommandEnabled;
  settings.sendOnCommandEnabled = true;
  try {
    const reply = await sendEmailFromTool({
      to: [name], instruction: "Ask about the budget",
      new_email_intent: { action: "send", request: fresh.userText, to: [name] },
    }, { ...fresh, modelCalled: true });
    assert(reply.includes("matches 2 people") && cards.sent.at(-1)?.includes(`Which ${name}?`) &&
      gmailLog.sent.length === 1 && gmailLog.created.length === 0,
      "the fresh command asks for a choice without composing or sending again");
  } finally {
    settings.sendOnCommandEnabled = commandEnabled;
    setCommandEmailTestHooks({});
  }

  const receipt = getClosedEmailContext(chatId);
  assert(receipt?.receiptOnly === true && receipt.draftId === draftId && receipt.status === "sent" &&
    receipt.sentMessageId === `sent-${draftId}` && receipt.focusMessageId === origin.confirmation.messageId,
    "reconciliation preserves the receipt marker and the identity of the delivered email");
}

{
  clearLogs();
  const blocked = await sendCreatedDraftNow({
    draftId: "draft-blocked",
    googleAccount: "work",
    target: { tool: "draft_new_email" },
    confirmation: undefined,
    ownTurn: true,
    userText: "send priya@acme.com an email about the demo",
  });
  assert(blocked.ok === false, "no owner-chat confirmation means no send");
  assert(gmailLog.sent.length === 0, "unapproved send does not call Gmail");
}

{
  clearLogs();
  await queueDraftApproval({
    draftId: "draft-review",
    threadId: null,
    to: "priya@acme.com",
    subject: "Demo",
    body: "Hi Priya",
    googleAccount: "work",
  });
  const pending = getPendingActionForDraft("draft-review");
  assert(pending !== undefined && pending.status === "pending", "draft path creates a pending action");
  assert(cards.sent.length === 1, "draft path posts an approval card");
  assert(gmailLog.sent.length === 0, "draft path does not send");
}

{
  clearLogs();
  const reply = await draftNewEmail(
    {
      to: "priya@acme.com",
      subject: "Demo",
      body: "Hi Priya, the demo is Thursday.",
      send_immediately: true,
    },
    ownerTurn(),
  );
  assert(
    reply.includes("Sent to") && reply.includes("priya@acme.com"),
    `send command reports sent, got: ${reply}`,
  );
  assert(gmailLog.sent.length === 1, "send command calls drafts.send");
  assert(
    getPendingActionForDraft(gmailLog.sent[0]!) === undefined,
    "send command leaves no pending action",
  );
  assert(cards.sent.length === 0, "send command posts no approval card");
}

{
  clearLogs();
  const draftTurn = ownerTurn("Prepare a draft for Priya about the Thursday demo");
  const reply = await draftNewEmail(
    {
      to: "priya@acme.com",
      subject: "Demo",
      body: "Hi Priya, the demo is Thursday.",
      new_email_intent: { action: "draft", request: draftTurn.userText, to: ["Priya"] },
    },
    { ...draftTurn, modelCalled: true },
  );
  assert(reply.includes("Waiting for your Send tap"), "draft command waits for a tap");
  assert(gmailLog.sent.length === 0, "draft command does not send");
  assert(gmailLog.created.length === 1, "draft command creates a Gmail draft");
  const draftId = /draft_id: (\S+)/.exec(reply)?.[1];
  assert(draftId !== undefined, "draft command returns a draft_id");
  const pending = getPendingActionForDraft(draftId);
  assert(pending !== undefined && pending.status === "pending", "draft command creates a pending action");
  assert(cards.sent.length === 1, "draft command posts an approval card");
}

{
  const newSrc = await readFile(new URL("../src/tools/draft_new_email.ts", import.meta.url), "utf8");
  const replySrc = await readFile(new URL("../src/tools/draft_reply.ts", import.meta.url), "utf8");
  const systemMd = await aadiPromptText();
  const approvalsSrc = await readFile(new URL("../src/approvals.ts", import.meta.url), "utf8");
  assert(newSrc.includes("send_immediately"), "draft_new_email accepts send_immediately");
  assert(replySrc.includes("send_immediately"), "draft_reply accepts send_immediately");
  assert(newSrc.includes("sendCreatedDraftNow"), "draft_new_email can send now");
  assert(replySrc.includes("sendCreatedDraftNow"), "draft_reply can send now");
  assert(!newSrc.includes("buildAutonomyFacts"), "draft_new_email has no autonomy facts");
  assert(!replySrc.includes("buildAutonomyFacts"), "draft_reply has no autonomy facts");
  assert(
    systemMd.includes("use send_email with the recipient and instruction"),
    "system prompt tells the LLM how to distinguish send vs draft",
  );
  assert(!systemMd.includes("5-minute"), "system prompt has no 5-minute auto-send window");
  assert(!systemMd.includes("Autonomy Rules Engine"), "system prompt has no autonomy engine");
  assert(!approvalsSrc.includes("startAutoSendDispatcher"), "auto-send dispatcher is gone");
  assert(!approvalsSrc.includes("evaluateDraft"), "rules engine is gone from approvals");
}

// ---- C: send_immediately only sends when every recipient is known ----
{
  clearLogs();
  const reply = await draftNewEmail(
    { to: "newbie@new-co.com", subject: "Hi", body: "Hi there.", send_immediately: true },
    ownerTurn("send newbie@new-co.com an email saying hi"),
  );
  assert(gmailLog.sent.length === 0, `a new address is never sent directly: ${reply}`);
  assert(reply.includes("New address: newbie@new-co.com. Tap Send to confirm."), `he's told why: ${reply}`);
  const cardFor = /draft_id: (\S+)/.exec(reply)?.[1] ?? "";
  assert(getPendingActionForDraft(cardFor)?.status === "pending", `the card is shown and waits: ${reply}`);
}
{
  // A delegated goal (not his own turn): a card, even for a known address.
  clearLogs();
  const delegated = ownerTurn("send priya@acme.com an email about the demo", false);
  const reply = await draftNewEmail(
    {
      to: "priya@acme.com", subject: "Demo", body: "Hi Priya.", send_immediately: true,
      new_email_intent: { action: "send", request: delegated.userText, to: ["priya@acme.com"] },
    },
    { ...delegated, modelCalled: true },
  );
  assert(gmailLog.sent.length === 0 && getPendingActionForDraft(/draft_id: (\S+)/.exec(reply)?.[1] ?? "")?.status === "pending", `a delegated goal only gets a card: ${reply}`);
}

setGoogleAccountForTests(undefined);
setGmailClientForTests(undefined);
setApprovalsTestHooks({});

console.log("Direct send checks passed.");
