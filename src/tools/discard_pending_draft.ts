import { checkpointDiscard } from "../discard_evidence.js";
import type { LlmTool } from "../llm.js";
import { discardPendingDraftByText } from "../approvals.js";
import { forgetShownDraftContent } from "../db.js";
import { openSchedulesForDraft, unauthorizedScheduleChange } from "../action_context.js";
import type { ToolTurn } from "./index.js";
import { OWNER_NAME } from "../profile.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "discard_pending_draft",
  description:
    "Discard one pending email draft, when his message asks for that draft to be discarded, cancelled or not sent at all: its Gmail draft is deleted. A request to change a draft, even one that also says not to send it yet, is a revision (update_draft), never a discard. For several, call it once per draft. He can still ask about the draft he was shown or have it recreated later, unless he also asks you to forget what it said: then pass forget_content.",
  inputSchema: {
    type: "object",
    properties: {
      draft_id: {
        type: "string",
        description:
          "The draft's id from the pending-draft list in context. Never invent one.",
      },
      forget_content: {
        type: "boolean",
        description:
          "True only when he asks, in this message, for what the draft said to be forgotten as well. Its recorded content is then removed, and it can't be recreated.",
      },
    },
    required: ["draft_id"],
  },
};

export async function handler(input: unknown, turn: ToolTurn): Promise<string> {
  if (!turn.confirmation) {
    checkpointDiscard({ status: "refused" });
    return `Not discarded: only ${OWNER_NAME}'s own chat message can discard a draft.`;
  }
  const values = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  const draftId = typeof values.draft_id === "string" ? values.draft_id.trim() : "";
  if (!draftId) {
    checkpointDiscard({ status: "refused" });
    return "Not discarded: pass draft_id from the pending-draft list in your context.";
  }
  const scheduled = (["work", "personal"] as const).flatMap((account) => openSchedulesForDraft(draftId, account));
  const unauthorized = unauthorizedScheduleChange(scheduled, turn);
  if (unauthorized) {
    checkpointDiscard({ status: "refused" });
    return `Not discarded: ${unauthorized}`;
  }
  const result = await discardPendingDraftByText(turn.confirmation, draftId);
  if (result.ok && values.forget_content === true) {
    const forgotten = forgetShownDraftContent(draftId);
    return [
      result.message,
      "Its card and draft records in this chat were cleared, so it can't be recreated from them.",
      forgotten.summaryCleared ? "The summary of older conversation, which held it, was cleared too." : "",
      "Anything he or I wrote about it in other messages is unchanged.",
    ].filter(Boolean).join(" ");
  }
  return result.message;
}
