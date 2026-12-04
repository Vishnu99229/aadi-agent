/**
 * What is waiting for Vishnu's approval right now, from Aadi's records, for every model
 * turn: Aadi's own (whatever started it: his message, a button tap, a retry, a forward)
 * and a specialist's, direct or delegated. The chat history keeps what was true when each
 * message was written ("Card's up — tap Send"); these records say what is true now, so a
 * card that has since been sent, discarded, cancelled, replaced or expired is never
 * presented as waiting. History can still show which email he means. Built from records
 * only, with no model or tool call and nothing read from his words.
 */
import { lastEmailReference, reconcileOpenEmail } from "./action_context.js";
import { cardsAwaitingApproval } from "./approvals.js";
import { closedEmailFacts } from "./context_draft.js";
import type { PendingAction } from "./db.js";

/** At most this many waiting cards are listed; the rest are counted. */
const LISTED_CARDS = 5;

function describeCard(card: PendingAction): string {
  if (card.type === "create_event") {
    return `a calendar event "${card.event_title ?? "untitled"}"${card.event_start ? ` at ${card.event_start}` : ""} (Create card)`;
  }
  const to = card.live_to_header ?? card.to_header;
  return `an email${to ? ` to ${to}` : ""} from the ${card.google_account} mailbox${card.subject ? `, subject "${card.subject}"` : ""}` +
    `${card.draft_id ? `, draft_id ${card.draft_id}` : ""} (Send card)`;
}

export function approvalStateNote(chatId: number | undefined): string {
  // Records only: the chat's open email is closed first if its draft's card has closed.
  const closed = chatId === undefined ? undefined : reconcileOpenEmail(chatId) ?? lastEmailReference(chatId);
  const waiting = cardsAwaitingApproval();
  const listed = waiting.slice(0, LISTED_CARDS).map(describeCard);
  const more = waiting.length - listed.length;
  const lines = [
    "Approvals now, from Aadi's records. They override anything earlier in the chat: an email or event an earlier message called waiting may since have been sent, discarded, cancelled, replaced or expired. Earlier messages may show which one he means, never whether it is still waiting.",
    listed.length === 0
      ? "- Waiting for his tap: nothing."
      : `- Waiting for his tap: ${listed.join("; ")}${more > 0 ? `; and ${more} more` : ""}.`,
  ];
  const facts = closedEmailFacts(closed);
  if (facts) lines.push(`- ${facts}`);
  return lines.join("\n");
}
