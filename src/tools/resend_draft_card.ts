import type { LlmTool } from "../llm.js";
import { resendDraftCard } from "../approvals.js";
import type { ToolTurn } from "./index.js";
import { toolOutcome } from "../receipt.js";
import { OWNER_NAME } from "../profile.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "resend_draft_card",
  description:
    "Post a fresh approval card for a pending draft, when he asks to see it. Does not send the email.",
  inputSchema: {
    type: "object",
    properties: {
      draft_id: {
        type: "string",
        description:
          "The draft's id from the pending-draft list in context.",
      },
    },
    required: ["draft_id"],
  },
};

export async function handler(input: unknown, turn: ToolTurn): Promise<string> {
  if (!turn.confirmation) {
    return toolOutcome("refused", `No card posted: only ${OWNER_NAME}'s own chat message can request the card.`);
  }
  const draftId =
    typeof input === "object" &&
    input !== null &&
    "draft_id" in input &&
    typeof (input as { draft_id?: unknown }).draft_id === "string"
      ? (input as { draft_id: string }).draft_id.trim()
      : "";
  if (!draftId) {
    return toolOutcome("refused", "No card posted: pass draft_id from the pending-draft list in your context.");
  }
  const result = await resendDraftCard(turn.confirmation, draftId);
  return result.message;
}
