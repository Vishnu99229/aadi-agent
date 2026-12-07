/**
 * Recreating a discarded draft (Phase 5 investigation A). Four things stay apart:
 *  - Authorization: only his current message authorizes the new draft. `request` must be an
 *    exact excerpt of it. Nothing from history authorizes anything.
 *  - Reference: the conversation identifies which draft he means: the card he was shown,
 *    named by its draft_id. It is evidence of identity and content, never permission.
 *  - Identity: the records fix who it goes to and from which mailbox: that card's To, Cc and
 *    account, checked against the call. Recipients are not re-chosen or widened here.
 *  - The earlier approval: it stays discarded and is never reused. The result is a new Gmail
 *    draft with its own approval card, and this path never sends.
 * A reference that cannot be bound safely (unknown, still pending, sent, forgotten, only
 * partly recorded, different people or content) creates nothing and says why. Each refusal
 * carries an explicit terminal reason, so the same write is not retried this turn with
 * other evidence (the dispatcher's existing rule for grounding evidence).
 */
import { parseAddressList } from "./address_list.js";
import { cardsAwaitingApproval } from "./approvals.js";
import { config } from "./config.js";
import { parseShownDraft, type ShownDraft } from "./conversation_record.js";
import { emailDeliveryUnsettled, latestDraftAction, latestShownDraftCard } from "./db.js";
import { EmailOperationError, noteEmailFailure } from "./email_outcomes.js";
import type { ToolTurn } from "./tools/index.js";

export const recreateDiscardedDraftField = {
  type: "object",
  description: "Only when his current message asks to recreate (redo, restore, bring back) an email draft he discarded in this chat. It names that draft: pass the To, Cc, account, subject and body exactly as its card last showed them. It is how a recreation shows which draft and which people he means, so do not also pass new_email_intent for those people. The old card authorizes nothing: this makes a new draft with a new Send card and never sends.",
  properties: {
    draft_id: { type: "string", description: "The discarded draft's draft_id, as recorded with its card in this chat (\"draft <id>\") or in the most recent closed email record." },
    request: { type: "string", description: "An exact excerpt of his current message asking for the recreation." },
  },
  required: ["draft_id", "request"],
} as const;

export interface BoundRecreation {
  draftId: string;
  card: ShownDraft;
}

type RecreationTurn = Pick<ToolTurn, "confirmation" | "userText" | "modelCalled">;

const addresses = (header: string): string[] =>
  [...new Set(parseAddressList(header).map(({ email }) => email.toLowerCase()))].sort();
const sameSet = (left: string[], right: string[]): boolean =>
  left.length === right.length && left.every((value, index) => value === right[index]);
const normalBody = (text: string): string => text.replace(/\r\n?/g, "\n").trim();
const normalLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Binds a model-selected reference to the discarded card it names, or says why it can't. */
export function recreationBoundary(
  turn: RecreationTurn,
  reference: unknown,
  call: { to: string; cc: readonly string[] | undefined; subject: unknown; body: unknown; account: "work" | "personal" },
): { refused: string } | { bound: BoundRecreation } {
  const refuse = (why: string) => ({
    refused: noteEmailFailure(new EmailOperationError(`Not drafted: ${why}`, "refused", { account: call.account, recipient: call.to })),
  });
  const values = reference as { draft_id?: unknown; request?: unknown } | null;
  const draftId = typeof values?.draft_id === "string" ? values.draft_id.trim() : "";
  const request = typeof values?.request === "string" ? values.request.trim() : "";
  if (!draftId || !request) return refuse("recreate_discarded_draft needs the discarded draft's draft_id and an exact excerpt of his current request.");

  // Authorization: his own message, this turn, in his own words.
  const owner = turn.confirmation;
  if (!owner || owner.chatId !== config.ownerTelegramId || turn.modelCalled !== true || !(turn.userText ?? "").includes(request)) {
    return refuse("a recreation needs his current message asking for it, quoted exactly. Ask him whether he wants it recreated.");
  }

  // Reference: a draft he discarded, standalone, with nothing in doubt about its delivery.
  const action = latestDraftAction(draftId);
  if (!action || action.type !== "send_draft") {
    return refuse("no draft with that draft_id is on record in this chat. Ask him which draft he means.");
  }
  if (action.status === "pending") {
    return refuse("that draft is still waiting for his Send tap, so there is nothing to recreate. Change it with update_draft instead.");
  }
  if (action.status === "sent") {
    return refuse("that draft was sent, not discarded. A new email to the same people needs his current instruction naming them.");
  }
  if (action.status !== "discarded") {
    return refuse(`that draft was ${action.status}, not discarded by him. Ask him which draft he means.`);
  }
  if (emailDeliveryUnsettled({ account: action.google_account, draftId })) {
    return refuse("delivery of that draft is unconfirmed. Check Sent mail before drafting it again.");
  }
  if (action.thread_id) {
    return refuse("that draft was a reply in an email thread; draft_new_email would make it a new conversation. Draft the reply again on its thread instead.");
  }

  // Content: the card as he last saw it, whole and not forgotten.
  const recorded = latestShownDraftCard(draftId);
  if (recorded === "forgotten") {
    return refuse("he asked for what that draft said to be forgotten, so it can't be recreated from this chat. Tell him, and ask for the content if he wants a new draft.");
  }
  const card = recorded ? parseShownDraft(draftId, recorded.text) : undefined;
  if (!card || card.account !== action.google_account) {
    return refuse("that draft's card is not recorded in this chat, so it can't be recreated from it. Ask him for the recipient and content.");
  }
  if (!card.complete) {
    return refuse("only the start of that draft's body is recorded in this chat, so it can't be recreated exactly. Tell him, and ask for the full text if he wants it drafted again.");
  }

  // Identity: the same mailbox and the same people. A recreation never re-chooses them.
  if (call.account !== card.account) {
    return refuse(`that draft was in the ${card.account} mailbox. A recreation uses the same mailbox: pass account "${card.account}".`);
  }
  const callTo = addresses(call.to);
  const callCc = addresses((call.cc ?? []).join(", "));
  const cardTo = addresses(card.to);
  const cardCc = addresses(card.cc);
  const samePeople = call.cc === undefined
    ? sameSet([...new Set([...callTo, ...callCc])].sort(), [...new Set([...cardTo, ...cardCc])].sort())
    : sameSet(callTo, cardTo) && sameSet(callCc, cardCc);
  if (!samePeople) {
    return refuse(`a recreation keeps that draft's recipients (To: ${card.to}; Cc: ${card.cc || "none"}). For anyone else it is a new email, and he must name them in his current message.`);
  }
  for (const [field, given, shown] of [
    ["subject", typeof call.subject === "string" ? normalLine(call.subject) : "", normalLine(card.subject)],
    ["body", typeof call.body === "string" ? normalBody(call.body) : "", normalBody(card.body)],
  ] as const) {
    if (given !== shown) {
      return refuse(`the ${field} differs from that draft as he was last shown it. A recreation copies it exactly; if he asked for changes, recreate it unchanged and then revise it with update_draft.`);
    }
  }

  // Duplicate: the same email already recreated and still waiting for his tap.
  const waiting = cardsAwaitingApproval().find((pending) => {
    if (pending.type !== "send_draft" || !pending.draft_id || pending.google_account !== card.account) return false;
    const shown = latestShownDraftCard(pending.draft_id);
    const other = shown && shown !== "forgotten" ? parseShownDraft(pending.draft_id, shown.text) : undefined;
    return other !== undefined && other.complete &&
      sameSet(addresses(other.to), cardTo) && sameSet(addresses(other.cc), cardCc) &&
      normalLine(other.subject) === normalLine(card.subject) && normalBody(other.body) === normalBody(card.body);
  });
  if (waiting) {
    return refuse(`it was already recreated: draft ${waiting.draft_id} with the same recipients, subject and body is waiting for his Send tap. Point him to that card.`);
  }
  return { bound: { draftId, card } };
}
