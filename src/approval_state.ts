/**
 * What is waiting for Vishnu's approval right now, from Aadi's records, for every model
 * turn: Aadi's own (whatever started it: his message, a button tap, a retry, a forward)
 * and a specialist's, direct or delegated. The chat history keeps what was true when each
 * message was written ("Card's up — tap Send"); these records say what is true now, so a
 * card that has since been sent, discarded, cancelled, replaced or expired is never
 * presented as waiting. History can still show which email he means. Built from records
 * only, with no model or tool call and nothing read from his words.
 *
 * A discard tap or an expiry writes nothing in the chat, so the cards made in the last day
 * that no longer wait are listed in the order they were made, with their outcome and any
 * time the records hold (close times mostly are not recorded). A closed card's
 * outcome is final, so it never goes stale.
 */
import { lastEmailReference, reconcileOpenEmail } from "./action_context.js";
import { approvalLapsesAtMs, cardsAwaitingApproval, eligibleDrafts, recentlyClosedCards, type SendConfirmation } from "./approvals.js";
import { messageTime, type DraftOnRecord } from "./chat_history.js";
import { closedEmailFacts } from "./context_draft.js";
import { firstDraftCardAt, latestDraftAction, type PendingAction } from "./db.js";
import type { GoogleAccountId } from "./google/auth.js";

/** At most this many waiting cards are listed; the rest are counted. */
const LISTED_CARDS = 5;

/** How the current state and history are read against each other, for every turn. */
const CURRENT_AND_HISTORY =
  "These records (what waits, what has closed, and any open email, meeting or question given with them) are the current state. Earlier messages, the conversation summary and the tool log are history: they show what happened and what he may be referring to, never that something is still open, waiting or done now. What he wants now is in his current message and the open items given here; an earlier request that is not one of them is not an instruction for this turn unless he asks for it again, and history never authorizes an action. A new request is new unless his message or an open item ties it to an earlier one.";

function cardItem(card: PendingAction): string {
  if (card.type === "create_event") {
    return `a calendar event "${card.event_title ?? "untitled"}"${card.event_start ? ` at ${card.event_start}` : ""}`;
  }
  const to = card.live_to_header ?? card.to_header;
  return `an email${to ? ` to ${to}` : ""} from the ${card.google_account} mailbox${card.subject ? `, subject "${card.subject}"` : ""}` +
    `${card.draft_id ? `, draft_id ${card.draft_id}` : ""}`;
}

function made(card: PendingAction): string {
  const at = messageTime(card.created_at);
  return at ? `made ${at}` : "";
}

function describeCard(card: PendingAction, listed: ReadonlySet<number>): string {
  const kind = card.type === "create_event" ? "Create card" : "Send card";
  const when = made(card);
  // A draft the PENDING DRAFTS list gives in full (To, Cc, subject, when it changed) is
  // named here by its id only: one description of each draft per turn.
  if (listed.has(card.id) && card.draft_id) {
    return `draft_id ${card.draft_id} (${kind}${when ? `, ${when}` : ""}; its details are under PENDING DRAFTS)`;
  }
  return `${cardItem(card)} (${kind}${when ? `, ${when}` : ""})`;
}

/**
 * A closed card's outcome, with its time only when the records hold one. A discard deletes
 * the Gmail draft (only performDraftDiscard marks a card discarded, after the delete); an
 * expiry only closes the approval and deletes nothing. Whether that Gmail draft is still
 * there is not in the records: only a Gmail search or read shows it (`seenInGmail`, for a
 * result that returned the draft itself).
 */
function outcome(card: PendingAction, seenInGmail = false): string {
  switch (card.status) {
    case "sent": {
      const at = card.sent_at ? messageTime(card.sent_at) : "";
      return at ? `sent ${at}` : "sent, time not recorded";
    }
    case "created":
      return "event created after his tap, time not recorded";
    case "discarded":
      return "discarded, which deleted its Gmail draft; time not recorded";
    case "cancelled":
      return "cancelled, time not recorded";
    case "superseded":
      return "replaced by another card, time not recorded";
    default: {
      // Expired, or pending past its approval window and not yet swept: lapsed by rule.
      const lapsed = messageTime(new Date(approvalLapsesAtMs(card)).toISOString());
      const rule = card.type === "create_event" ? "24 hours after the card was made" : "3 hours after its last change";
      const kept = card.type === "send_draft" && !seenInGmail
        ? "; expiry deletes nothing, and whether its Gmail draft is still there is not on record"
        : "";
      return `approval expired${lapsed ? ` ${lapsed}` : ""}, ${rule}, so it is not waiting for his tap${kept}`;
    }
  }
}

/** Whether a draft's latest card waits for his tap now, or how it ended. */
function cardNow(latest: PendingAction, seenInGmail = false): string {
  const waiting = latest.status === "pending" && cardsAwaitingApproval().some((card) => card.id === latest.id);
  return waiting
    ? "waiting for his tap"
    : latest.status === "pending" && latest.telegram_message_id === null
      ? "not on an approval card"
      : outcome(latest, seenInGmail);
}

/**
 * What the approval records hold about one email draft now, for its line in the tool log
 * (toolRecordsContext): its mailbox, recipient and subject, when its first card was made,
 * and whether it waits for his tap or how it ended. Its latest card is its state; an older
 * card of the same draft is not.
 */
export function draftOnRecord(draftId: string): DraftOnRecord | undefined {
  const latest = latestDraftAction(draftId);
  if (!latest) return undefined;
  const to = latest.live_to_header ?? latest.to_header;
  const first = firstDraftCardAt(draftId, latest.google_account);
  const now = cardNow(latest);
  return {
    label: `${latest.google_account} mailbox${to ? `, to ${to}` : ""}${latest.subject ? `, subject "${latest.subject}"` : ""}`,
    firstCard: first ? messageTime(first) : "",
    now,
    status: latest.status,
  };
}

/**
 * The approval of a Gmail draft that a search or read just returned, for that result: a
 * Gmail draft is not an approval card, and the result alone says nothing about his tap.
 * Matched only by the draft's own Gmail draft id in its own mailbox (gmailDraftIds), never
 * by thread, subject or recipient; a draft that could not be matched says so. The draft was
 * seen in Gmail by that result, so an expiry here needs no word on whether it still exists.
 */
export function gmailDraftApproval(draftId: string | undefined, account: GoogleAccountId): string {
  if (!draftId) {
    return "not matched to an approval record: only Aadi's approval records say whether a card for it waits for his tap";
  }
  const latest = latestDraftAction(draftId, account);
  return latest
    ? cardNow(latest, true)
    : "no approval card on record for this draft, so none waits for his tap";
}

/**
 * `confirmation`: his own message this turn answers, when the turn has one. The same turn's
 * PENDING DRAFTS list (formatPendingDraftContext, from the same confirmation) then gives the
 * drafts shown to him before it in full, so this note names those by id.
 */
export function approvalStateNote(chatId: number | undefined, confirmation?: SendConfirmation): string {
  // Records only: the chat's open email is closed first if its draft's card has closed.
  const closed = chatId === undefined ? undefined : reconcileOpenEmail(chatId) ?? lastEmailReference(chatId);
  const waiting = cardsAwaitingApproval();
  const inDraftList = new Set(confirmation ? eligibleDrafts(confirmation).map((action) => action.id) : []);
  const listed = waiting.slice(0, LISTED_CARDS).map((card) => describeCard(card, inDraftList));
  const more = waiting.length - listed.length;
  const outcomes = recentlyClosedCards().map((card) => {
    const when = made(card);
    return `  - ${cardItem(card)}${when ? `, ${when}` : ""}: ${outcome(card)}.`;
  });
  const lines = [
    "Approvals now, from Aadi's records. They override anything earlier in the chat: an email or event an earlier message called waiting may since have been sent, discarded, cancelled, replaced or expired. Earlier messages may show which one he means, never whether it is still waiting.",
    CURRENT_AND_HISTORY,
    listed.length === 0
      ? "- Waiting for his tap: nothing."
      : `- Waiting for his tap: ${listed.join("; ")}${more > 0 ? `; and ${more} more` : ""}.`,
    ...(outcomes.length > 0
      ? ["- No longer waiting, among the cards made in the last 24 hours, in the order the cards were made (not the order they closed, which is not recorded). Each has its final outcome; a time is shown only where the records hold one, and none is to be guessed:", ...outcomes]
      : []),
  ];
  const facts = closedEmailFacts(closed);
  if (facts) lines.push(`- ${facts}`);
  return lines.join("\n");
}
