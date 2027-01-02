import { sentEmailBoundary } from "../sent_email_reference.js";
import { config } from "../config.js";
import type { LlmTool } from "../llm.js";
import {
  eligibleDrafts,
  sendPendingDraftByText,
} from "../approvals.js";
import { recordDraftSendForSequence } from "../command_email.js";
import { repliedMessageForTurn } from "../email_references.js";
import type { ToolTurn } from "./index.js";
import { EmailOperationError, noteEmailFailure } from "../email_outcomes.js";
import { OWNER_NAME } from "../profile.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "confirm_send_pending_draft",
  description:
    "Send an existing draft when his current message confirms its delivery. Pass the exact draft_id from the pending cards. A reply to a Send card can confirm only that card, and a bare yes requires a live card it replies to: otherwise ask which draft. To edit and then send, use update_draft first, then confirm that same draft.",
  inputSchema: {
    type: "object",
    properties: {
      draft_id: {
        type: "string",
        description:
          "Gmail draft ID from the pending-draft list in context. Required.",
      },
    },
    required: ["draft_id"],
  },
};

/** "cc Ashwini and send it": the draft he edited earlier in this same turn, by his
 *  message. Only that draft may then be confirmed in a later step. */
const editedThisTurn = new Map<string, { draftId: string; at: number }>();
const EDIT_TTL_MS = 10 * 60_000;

function turnKey(confirmation: { chatId: number; messageId: number }): string {
  return `${confirmation.chatId}:${confirmation.messageId}`;
}

export function noteDraftEditedThisTurn(
  confirmation: { chatId: number; messageId: number } | undefined,
  draftId: string,
): void {
  if (!confirmation) {
    return;
  }
  const now = Date.now();
  for (const [key, entry] of editedThisTurn) {
    if (now - entry.at > EDIT_TTL_MS) {
      editedThisTurn.delete(key);
    }
  }
  editedThisTurn.set(turnKey(confirmation), { draftId, at: now });
}

const DRAFTING_TOOLS = new Set([
  "draft_reply",
  "draft_new_email",
  "draft_mom",
  "update_draft",
]);

export async function handler(input: unknown, turn: ToolTurn): Promise<string> {
  if (!turn.confirmation || turn.ownTurn !== true || turn.confirmation.chatId !== config.ownerTelegramId) {
    return `Not sent: only ${OWNER_NAME}'s own message in the approval chat can confirm a send.`;
  }
  const closed = sentEmailBoundary(turn);
  if (closed) return closed;
  const draftId =
    typeof input === "object" && input !== null && "draft_id" in input && typeof (input as { draft_id?: unknown }).draft_id === "string"
      ? (input as { draft_id: string }).draft_id.trim()
      : "";
  // A later step only for "edit it and send it": the same draft he just had changed.
  if (turn.iteration !== 1 && editedThisTurn.get(turnKey(turn.confirmation))?.draftId !== draftId) {
    return `Not sent: a send must be confirmed by ${OWNER_NAME}'s message before anything else is read. Ask him to confirm again.`;
  }
  if (turn.calledTools.some((name) => DRAFTING_TOOLS.has(name))) {
    return `Not sent: a draft is being written or changed in this same step. Show it to ${OWNER_NAME} and let him confirm.`;
  }
  const replyToMessageId = repliedMessageForTurn(turn.confirmation.chatId, turn.confirmation.messageId);
  if (!draftId) {
    return eligibleDrafts(turn.confirmation).length === 0
      ? "No draft is waiting for your approval, so nothing was sent."
      : "Not sent: pass draft_id from the pending-draft list in your context.";
  }
  const result = await sendPendingDraftByText(turn.confirmation, draftId, { ownTurn: turn.ownTurn === true, replyToMessageId });
  if (result.failure === "uncertain") {
    noteEmailFailure(new EmailOperationError(result.message, "write_unconfirmed", { draftId }));
  }
  recordDraftSendForSequence(turn.confirmation, draftId, result);
  return result.message;
}
