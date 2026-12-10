import { readFile } from "node:fs/promises";
import { runAgent, setToolInterceptorForTests } from "../src/agent.ts";
import {
  discardPendingDraftByText,
  eligibleDrafts,
  queueDraftApproval,
  resendDraftCard,
  sendPendingDraftByText,
  setApprovalsTestHooks,
} from "../src/approvals.ts";
import { setCompleteForTests } from "../src/llm.ts";
import type { gmail_v1 } from "googleapis";
import { setGoogleAccountForTests, type LoadedGoogleAccount } from "../src/google/auth.ts";
import { setGmailClientForTests } from "../src/google/mail.ts";
import { noteDraftEditedThisTurn } from "../src/tools/confirm_send_pending_draft.ts";
import { modelReply, scriptedModel } from "./fakes.ts";
import {
  createPendingAction,
  getPendingAction,
  getPendingActionForDraft,
  setPendingActionDraftMeta,
  setPendingActionTelegramMessage,
  setPendingActionTimestampsForTests,
  transitionPendingAction,
  claimTelegramMessage,
  recordCardRecipients,
} from "../src/db.ts";
import {
  fakeGmail,
  fakeTelegramApi,
  nextMessageId,
  type GmailLog,
  type TelegramLog,
} from "./fakes.ts";
import {
  definition as confirmDef,
  handler as confirmHandler,
} from "../src/tools/confirm_send_pending_draft.ts";
import { handler as discardHandler } from "../src/tools/discard_pending_draft.ts";
import { bindRepliedMessageForTurn } from "../src/email_references.ts";
import { handler as resendHandler } from "../src/tools/resend_draft_card.ts";
import type { ToolTurn } from "../src/tools/index.ts";


/** A posted card shows these people: its To/Cc, and the record for its message, as the
 *  card builder writes them once Telegram confirms the card. */
function showOnCard(id: number, meta: { toHeader: string; ccHeader: string; subject: string }): void {
  setPendingActionDraftMeta(id, meta);
  const action = getPendingAction(id)!;
  if (action.telegram_message_id && action.draft_id) {
    recordCardRecipients(action.telegram_message_id, action.draft_id, `${meta.toHeader},${meta.ccHeader}`);
  }
}

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}

const gmail: GmailLog = { sent: [], created: [], deleted: [] };
const cards: TelegramLog = { sent: [], edited: [] };
// What each draft holds in Gmail: the same people its card showed.
const draftMeta: Record<string, { to?: string; cc?: string; subject?: string }> = {};
setApprovalsTestHooks({
  telegram: fakeTelegramApi(cards),
  gmailFor: () => fakeGmail(gmail, draftMeta),
});

const chatId = 1;
const created: number[] = [];

function sqliteHoursAgo(hours: number): string {
  return new Date(Date.now() - hours * 3600_000)
    .toISOString()
    .slice(0, 19)
    .replace("T", " ");
}

function showDraft(
  draftId: string,
  meta: { to: string; cc?: string; subject: string },
): number {
  const action = createPendingAction(draftId, null, "work");
  draftMeta[draftId] = { to: meta.to, cc: meta.cc, subject: meta.subject };
  setPendingActionTelegramMessage(action.id, nextMessageId());
  showOnCard(action.id, {
    toHeader: meta.to,
    ccHeader: meta.cc ?? "",
    subject: meta.subject,
  });
  created.push(action.id);
  return action.id;
}

function clear(): void {
  for (const id of created) {
    const row = getPendingAction(id);
    if (row?.status === "pending") {
      transitionPendingAction(id, "pending", "discarded");
    }
  }
  created.length = 0;
  gmail.sent.length = 0;
  gmail.deleted?.splice(0);
}

function ownerTurn(messageId: number, extra: Partial<ToolTurn> = {}): ToolTurn {
  return {
    iteration: 1,
    calledTools: ["confirm_send_pending_draft"],
    confirmation: { chatId, messageId },
    // Dispatch marks his own chat turn; these tests stand in for it.
    ownTurn: true,
    ...extra,
  };
}

const aspirare = {
  to: "satyapramod@aspirare.in",
  cc: "ashwini@epicode.in, sendhil@epicode.in",
  subject: "Reminder: Epicode <> Aspirare call today at 11:30 am",
};

// Four pending, to three people. The model naming one is never the approval by itself
// (PR #71): with other drafts waiting, a text confirmation sends nothing and posts the chosen
// draft's card again. His reply to that card sends it, and only it.
{
  clear();
  showDraft("sujoy-a", { to: "sujoy@x.com", subject: "One" });
  showDraft("sujoy-b", { to: "sujoy@x.com", subject: "Two" });
  showDraft("ashwini-old", { to: "ashwini@epicode.in", subject: "Hi" });
  const satya = showDraft("satya-draft", aspirare);
  setPendingActionTimestampsForTests(satya, {
    createdAt: sqliteHoursAgo(0.2),
    updatedAt: sqliteHoursAgo(0.1),
  });
  const postsBefore = cards.sent.length;
  const unreplied = await confirmHandler(
    { draft_id: "satya-draft" },
    ownerTurn(nextMessageId()),
  );
  assert(gmail.sent.length === 0 && unreplied.startsWith("Not sent: 4 drafts are waiting for your approval.") &&
    unreplied.includes(`Tap Send on the card for '${aspirare.subject}'`), `a text confirmation with other drafts waiting sends nothing: ${unreplied}`);
  assert(cards.sent.length > postsBefore && getPendingAction(satya)!.status === "pending", "the chosen draft's card is posted again");
  const messageId = nextMessageId();
  bindRepliedMessageForTurn(chatId, messageId, getPendingAction(satya)!.telegram_message_id!);
  const result = await confirmHandler(
    { draft_id: "satya-draft" },
    ownerTurn(messageId),
  );
  assert(gmail.sent.length === 1 && gmail.sent[0] === "satya-draft", "Aspirare draft is the only one sent");
  assert(result.includes("Sent the draft"), "confirm reports sent");
  assert(getPendingAction(satya)!.status === "sent", "Satyapramod row is sent");
}

// Editing in place: same draft_id stays one pending row and becomes latest.
{
  clear();
  const older = showDraft("keep-old", { to: "old@x.com", subject: "Old" });
  // In Gmail the edited draft goes to the people its refreshed card shows.
  draftMeta["edit-me"] = { to: aspirare.to, cc: aspirare.cc, subject: aspirare.subject };
  await queueDraftApproval({
    draftId: "edit-me",
    threadId: null,
    to: "everyone@epicode.in, satyapramod@aspirare.in",
    subject: aspirare.subject,
    body: "Hi",
    googleAccount: "work",
  });
  const pending = getPendingActionForDraft("edit-me");
  assert(pending !== undefined, "first queue created a pending row");
  created.push(pending!.id);
  setPendingActionTimestampsForTests(older, {
    createdAt: sqliteHoursAgo(1),
    updatedAt: sqliteHoursAgo(1),
  });
  await queueDraftApproval({
    draftId: "edit-me",
    threadId: null,
    to: aspirare.to,
    cc: aspirare.cc,
    subject: aspirare.subject,
    body: "Hi Satyapramod",
    googleAccount: "work",
  });
  assert(
    getPendingActionForDraft("edit-me")!.id === pending!.id,
    "edit refreshes the same pending row",
  );
  assert(
    getPendingActionForDraft("edit-me")!.to_header === aspirare.to,
    "To is updated in place",
  );
  // Another draft waits (keep-old), so a text send alone is not the approval: the edited
  // draft's card comes back. His reply to that card sends it.
  const unreplied = await sendPendingDraftByText({ chatId, messageId: nextMessageId() }, "edit-me", { ownTurn: true });
  assert(!unreplied.ok && unreplied.message.startsWith("Not sent: 2 drafts are waiting for your approval.") && gmail.sent.length === 0,
    `with another draft waiting, a text send sends nothing: ${unreplied.message}`);
  const sent = await sendPendingDraftByText({
    chatId,
    messageId: nextMessageId(),
  }, "edit-me", { ownTurn: true, replyToMessageId: getPendingActionForDraft("edit-me")!.telegram_message_id! });
  assert(sent.ok && gmail.sent.at(-1) === "edit-me", `the edited draft sends from a reply to its card: ${sent.message}`);
  assert(getPendingAction(older)!.status === "pending", "pre-edit sibling stays pending");
}

// 3-hour stale drafts do not count.
{
  clear();
  const stale = showDraft("stale", { to: "sujoy@x.com", subject: "Old" });
  const fresh = showDraft("fresh", aspirare);
  setPendingActionTimestampsForTests(stale, {
    createdAt: sqliteHoursAgo(4),
    updatedAt: sqliteHoursAgo(4),
  });
  setPendingActionTimestampsForTests(fresh, {
    createdAt: sqliteHoursAgo(0.2),
    updatedAt: sqliteHoursAgo(0.2),
  });
  const sent = await sendPendingDraftByText({
    chatId,
    messageId: nextMessageId(),
  }, "fresh", { ownTurn: true });
  assert(sent.ok && gmail.sent.at(-1) === "fresh", "stale draft is ignored");
  assert(getPendingAction(stale)!.status === "expired", "untouched 3h draft expires");
}

// discard and resend with valid ids; refuse invalid.
{
  clear();
  showDraft("keep", aspirare);
  const drop = showDraft("drop-me", { to: "sujoy@x.com", subject: "Bye" });
  const confirmation = { chatId, messageId: nextMessageId() };
  const discarded = await discardHandler(
    { draft_id: "drop-me" },
    { iteration: 1, calledTools: ["discard_pending_draft"], confirmation },
  );
  assert(discarded.includes("Discarded"), "discard reports success");
  assert(getPendingAction(drop)!.status === "discarded", "discarded row status");
  assert(gmail.deleted?.includes("drop-me"), "Gmail draft deleted");

  const forgedDiscard = await discardHandler(
    { draft_id: "nope" },
    { iteration: 1, calledTools: ["discard_pending_draft"], confirmation },
  );
  assert(forgedDiscard.startsWith("Not discarded"), "invalid discard id refused");

  const resent = await resendHandler(
    { draft_id: "keep" },
    { iteration: 1, calledTools: ["resend_draft_card"], confirmation },
  );
  assert(resent.includes("Posted a fresh approval card"), "resend posts a card");
  const forgedResend = await resendHandler(
    { draft_id: "nope" },
    { iteration: 1, calledTools: ["resend_draft_card"], confirmation },
  );
  assert(forgedResend.startsWith("Not resent"), "invalid resend id refused");
}

// Forged / same-turn id: no send.
{
  clear();
  const confirmation = { chatId, messageId: nextMessageId() };
  const forged = await confirmHandler(
    { draft_id: "forged" },
    ownerTurn(confirmation.messageId),
  );
  assert(/not in the pending set|No draft is waiting/i.test(forged), "forged id refused");
  assert(gmail.sent.length === 0, "forged id sends nothing");

  const createdThisTurn = createPendingAction("this-turn", null, "work");
  created.push(createdThisTurn.id);
  setPendingActionTelegramMessage(createdThisTurn.id, nextMessageId());
  showOnCard(createdThisTurn.id, {
    toHeader: "x@y.com",
    ccHeader: "",
    subject: "Nope",
  });
  const tooNew = await confirmHandler(
    { draft_id: "this-turn" },
    ownerTurn(confirmation.messageId),
  );
  assert(
    /not in the pending set|No draft is waiting/i.test(tooNew),
    "draft created this turn cannot be sent",
  );
  assert(getPendingAction(createdThisTurn.id)!.status === "pending", "same-turn draft stays pending");


}

assert(
  (confirmDef.inputSchema.required ?? []).includes("draft_id"),
  "confirm tool requires draft_id",
);

const systemMd = await readFile(new URL("../prompts/system.md", import.meta.url), "utf8");
assert(
  systemMd.includes("Never claim you did something a tool did not confirm"),
  "honesty rule is in the system prompt",
);
assert(
  systemMd.includes("I can't do that"),
  "honesty rule tells Aadi to say it cannot",
);

{
  const honesty = scriptedModel((text) => {
    if (/flight/i.test(text)) {
      return {
        text: "I can't do that. Closest I can do is set a reminder, or put it on the calendar.",
      };
    }
    return { text: "ok" };
  });
  setCompleteForTests(honesty.fake);
  const called: string[] = [];
  setToolInterceptorForTests((call) => {
    called.push(call.name);
    return "should not run";
  });
  const reply = await runAgent("book me a flight to Delhi tomorrow", {
    saveUserMessage: false,
    saveAssistantMessage: false,
    skipHistory: true,
  });
  assert(/I can't do that/i.test(reply), "no-matching-tool reply says I can't do that");
  assert(/remind|calendar/i.test(reply), "no-matching-tool reply names a closest alternative");
  assert(called.length === 0, "no tool ran for a capability that does not exist");
  setCompleteForTests(undefined);
  setToolInterceptorForTests(undefined);
}

{
  setToolInterceptorForTests(undefined);
  setCompleteForTests(async (params) => {
    if (params.tools.length === 0) {
      return modelReply({ text: '{"facts":[]}' });
    }
    const last = params.messages.at(-1);
    if (last?.role === "tool") {
      assert(
        last.isError === true && /Unknown tool: book_flight/i.test(last.content),
        "hallucinated tool is reported as unknown",
      );
      return modelReply({
        text: "I can't do that. Closest I can do is set a reminder.",
      });
    }
    return modelReply({ tools: [{ name: "book_flight", input: {} }] });
  });
  const reply = await runAgent("book me a flight to Delhi tomorrow", {
    saveUserMessage: false,
    saveAssistantMessage: false,
    skipHistory: true,
  });
  assert(/I can't do that/i.test(reply), "unknown-tool follow-up says I can't do that");
  assert(/remind/i.test(reply), "unknown-tool follow-up names a closest alternative");
  assert(gmail.sent.length === 0, "honesty path sends no draft");
  setCompleteForTests(undefined);
}

// ---- C: "send it" sends what his card showed; a new address since needs the card ----
{
  clear();
  const knownAddresses = new Set(["ashwini@known-co.com"]);
  setGoogleAccountForTests((id) => ({ id, tag: id, label: id, client: {} }) as LoadedGoogleAccount);
  setGmailClientForTests(() => ({
    users: {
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
  }) as unknown as gmail_v1.Gmail);

  // Shown on a card before his message: "send it" sends.
  showDraft("c-shown", { to: "Ravi <ravi@shown-co.com>", subject: "Shown" });
  const shown = await sendPendingDraftByText({ chatId, messageId: nextMessageId() }, "c-shown", { ownTurn: true });
  assert(shown.ok && gmail.sent.at(-1) === "c-shown", `what his card showed sends: ${shown.message}`);

  // An edit in this same turn added a new Cc: the card comes back, nothing is sent.
  const edited = showDraft("c-newcc", { to: "Ravi <ravi@shown-co.com>", subject: "Edit" });
  const thisMessage = nextMessageId();
  claimTelegramMessage(chatId, thisMessage);
  draftMeta["c-newcc"] = { to: "Ravi <ravi@shown-co.com>", cc: "brand.new@new-co.com", subject: "Edit" };
  showOnCard(edited, { toHeader: "Ravi <ravi@shown-co.com>", ccHeader: "brand.new@new-co.com", subject: "Edit" });
  const blocked = await sendPendingDraftByText({ chatId, messageId: thisMessage }, "c-newcc", { ownTurn: true });
  assert(!blocked.ok && blocked.message.startsWith("New address: brand.new@new-co.com. Tap Send to confirm."), `the card comes back: ${blocked.message}`);
  assert(gmail.sent.at(-1) !== "c-newcc", "and nothing was sent");
  // Each draft is its own approval (PR #71): close this one, so the next text send has no
  // other draft to Ravi waiting (that case is covered below).
  transitionPendingAction(edited, "pending", "discarded");

  // "cc Ashwini and send it": the edit adds a known address this turn, and it sends.
  const cc = showDraft("c-knowncc", { to: "Ravi <ravi@shown-co.com>", subject: "Known" });
  const ccMessage = nextMessageId();
  claimTelegramMessage(chatId, ccMessage);
  draftMeta["c-knowncc"] = { to: "Ravi <ravi@shown-co.com>", cc: "Ashwini <ashwini@known-co.com>", subject: "Known" };
  showOnCard(cc, { toHeader: "Ravi <ravi@shown-co.com>", ccHeader: "Ashwini <ashwini@known-co.com>", subject: "Known" });
  noteDraftEditedThisTurn({ chatId, messageId: ccMessage }, "c-knowncc");
  const confirmTurn = {
    iteration: 2,
    calledTools: ["confirm_send_pending_draft"],
    confirmation: { chatId, messageId: ccMessage },
    userText: "cc Ashwini and send it",
    ownTurn: true,
  } as ToolTurn;
  const ccSent = await confirmHandler({ draft_id: "c-knowncc" }, confirmTurn);
  assert(gmail.sent.at(-1) === "c-knowncc", `the edit applies, then it sends: ${ccSent}`);
  // The same, without an edit of that draft this turn: a later step can't send.
  const other = showDraft("c-noedit", { to: "Ravi <ravi@shown-co.com>", subject: "No edit" });
  const noEdit = await confirmHandler({ draft_id: "c-noedit" }, { ...confirmTurn, confirmation: { chatId, messageId: nextMessageId() } } as ToolTurn);
  assert(noEdit.startsWith("Not sent") && gmail.sent.at(-1) !== "c-noedit", `a later step with no edit still refuses: ${noEdit}`);
  transitionPendingAction(other, "pending", "discarded");

  // Not his own turn (a delegated goal): never sends, even what the card showed.
  showDraft("c-deleg", { to: "Ravi <ravi@shown-co.com>", subject: "Deleg" });
  const delegated = await sendPendingDraftByText({ chatId, messageId: nextMessageId() }, "c-deleg", { ownTurn: false });
  assert(!delegated.ok && gmail.sent.at(-1) !== "c-deleg", `a delegated "send it" doesn't send: ${delegated.message}`);

  setGmailClientForTests(undefined);
  setGoogleAccountForTests(undefined);
}

// Each draft is its own approval (PR #71): two drafts to the same person are both offered.
// With another draft waiting, a text send sends neither: the chosen draft's card is posted
// again for his tap. A reply to that card sends it, and only it. A row superseded under the
// earlier one-draft-per-recipient rule stays closed.
{
  clear();
  const first = showDraft("same-first", { to: "Mukesh <MUKESH@EXAMPLE.COM>", subject: "Earlier" });
  const second = showDraft("same-second", { to: "mukesh@example.com", subject: "Latest" });
  const confirmation = { chatId, messageId: nextMessageId() };
  const shown = eligibleDrafts(confirmation);
  assert(shown.length === 2 && shown.some((row) => row.id === first) && shown.some((row) => row.id === second),
    "both drafts to Mukesh are offered");
  const postsBefore = cards.sent.length;
  const ambiguous = await sendPendingDraftByText(confirmation, "same-second", { ownTurn: true });
  assert(!ambiguous.ok && ambiguous.message.startsWith("Not sent: 2 drafts are waiting for your approval. Tap Send on the card for 'Latest'") &&
    gmail.sent.length === 0, `a text send with another draft waiting sends nothing: ${ambiguous.message}`);
  assert(cards.sent.length > postsBefore && cards.sent.at(-1)!.includes("Subject: Latest"),
    "the chosen draft's card is posted again for his tap");
  assert(getPendingAction(first)?.status === "pending" && getPendingAction(second)?.status === "pending", "both drafts stay pending");
  const card = getPendingAction(second)!.telegram_message_id!;
  const replied = await sendPendingDraftByText({ chatId, messageId: nextMessageId() }, "same-second", { ownTurn: true, replyToMessageId: card });
  assert(replied.ok && gmail.sent.join() === "same-second", `a reply to that draft's card sends it once: ${replied.message}`);
  assert(getPendingAction(first)?.status === "pending", "the other draft to Mukesh stays pending");

  // Legacy: a row superseded under the earlier rule can't be sent, even from a reply to its card.
  assert(transitionPendingAction(first, "pending", "superseded"), "a legacy superseded row");
  const legacy = await sendPendingDraftByText({ chatId, messageId: nextMessageId() }, "same-first", {
    ownTurn: true, replyToMessageId: getPendingAction(first)!.telegram_message_id!,
  });
  assert(!legacy.ok && legacy.message === "That draft was replaced by a newer one." && gmail.sent.length === 1,
    `a legacy superseded card sends nothing: ${legacy.message}`);
}

console.log("Pending draft checks passed.");
