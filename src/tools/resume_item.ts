import type { LlmTool } from "../llm.js";
import {
  confirmationForResume,
  findActiveRulesForQuery,
  ownerMayChangeIgnore,
  resumeAllIgnoreRules,
  resumeIgnore,
  resumeIgnoreByQuery,
} from "../ignore.js";
import type { ToolTurn } from "./index.js";
import { toolOutcome } from "../receipt.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "resume_item",
  description:
    "Stop ignoring something Vishnu previously asked to ignore, and start tracking it again. Does not send a burst of old reminders or create duplicate tasks. Call it only when, reading his message and the conversation, he wants it resumed now: not when he says not to, or asks what is ignored (show_panel ignored_items for that). Give id when known, else query; set all only when he means every match, or with no query every ignored item.",
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "The ignored item's or source's name, e.g. 'LinkedIn'.",
      },
      id: {
        type: "number",
        description: "Ignore rule id from list_ignored, when known.",
      },
      all: {
        type: "boolean",
        description: "True when he means every match of query, or with no query every ignored item.",
      },
    },
    required: [],
  },
};

export function handler(input: unknown, turn: ToolTurn): string {
  if (!ownerMayChangeIgnore(turn)) {
    return "Ignore preferences can only be changed from Vishnu's own chat or voice message.";
  }
  const values = input as { query?: unknown; id?: unknown; all?: unknown };
  const authRef = turn.confirmation
    ? `owner_chat:${turn.confirmation.chatId}:${turn.confirmation.messageId}`
    : "owner_chat";
  const query = typeof values.query === "string" ? values.query.trim() : "";
  const all = values.all === true;
  const instruction = (turn.userText?.trim() || query || "resume").slice(0, 500);

  if (typeof values.id === "number" && Number.isSafeInteger(values.id) && values.id > 0) {
    const rule = resumeIgnore(values.id, authRef, instruction);
    if (!rule) {
      return toolOutcome("no_op", "That ignore rule is not active.");
    }
    return confirmationForResume([rule]);
  }

  if (!query) {
    if (!all) {
      throw new Error("Provide id or query for the ignored item to resume, or all.");
    }
    if (findActiveRulesForQuery("").length === 0) {
      return toolOutcome("no_op", "Nothing is currently ignored.");
    }
    return confirmationForResume(resumeAllIgnoreRules(authRef, instruction));
  }

  const result = resumeIgnoreByQuery(query, authRef, instruction, all);
  if (result.kind === "clarify") {
    return result.question;
  }
  if (result.kind === "none") {
    return result.message;
  }
  return confirmationForResume(result.rules);
}
