import { checkUnresolvedDraftWrites } from "../draft_reconciliation.js";
import type { LlmTool } from "../llm.js";
import type { ToolTurn } from "./index.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "check_unresolved_draft_writes",
  description:
    "When Vishnu asks to check or settle an unresolved draft write (a draft creation or update whose outcome Gmail never confirmed, which blocks writing to that draft or recipient), read what Gmail shows for each and post a card per write. Only his tap on a card settles it; this call settles nothing, retries nothing and sends nothing.",
  inputSchema: {
    type: "object",
    properties: {
      account: { type: "string", enum: ["work", "personal"], description: "Only this mailbox. Omit for both." },
    },
  },
};

export function handler(input: unknown, turn: ToolTurn): Promise<string> {
  const values = (input ?? {}) as { account?: unknown };
  return checkUnresolvedDraftWrites(
    { account: values.account === "work" || values.account === "personal" ? values.account : undefined },
    turn,
  );
}
