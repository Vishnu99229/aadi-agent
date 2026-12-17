import type { LlmTool } from "../llm.js";
import {
  confirmationForResume,
  findActiveRulesForQuery,
  ownerMayChangeIgnore,
  resumeAllIgnoreRules,
  resumeIgnore,
  resumeIgnoreByQuery,
  formatIgnoreRule,
} from "../ignore.js";
import type { ToolTurn } from "./index.js";
import { declined, noChange } from "../receipt.js";
import { askOwner, holdForOwnerChoice } from "../email_outcomes.js";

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
    return declined("Ignore preferences can only be changed from Vishnu's own chat or voice message.", "Not changed: ignore settings change only from your own message.");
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
      return noChange("That ignore rule is not active.", "Nothing resumed: that ignore rule isn't active.");
    }
    return confirmationForResume([rule]);
  }

  if (!query) {
    if (!all) {
      throw new Error("Provide id or query for the ignored item to resume, or all.");
    }
    if (findActiveRulesForQuery("").length === 0) {
      return declined("Nothing is currently ignored.", "Nothing resumed: nothing is currently ignored.");
    }
    return confirmationForResume(resumeAllIgnoreRules(authRef, instruction));
  }

  // The guard runs before the write: a rule he is choosing between is never resumed for him.
  const candidates = findActiveRulesForQuery(query);
  if (candidates.length === 1 || all) {
    for (const rule of candidates) {
      const held = holdForOwnerChoice(`ignore_rule:${rule.id}`, formatIgnoreRule(rule));
      if (held) return held;
    }
  }
  const result = resumeIgnoreByQuery(query, authRef, instruction, all);
  if (result.kind === "clarify") {
    askOwner({ kind: "choice", author: "code", operation: "resume_item", text: "More than one ignored item matched, so nothing was resumed. Which one?",
      choices: (result.rules ?? []).map((rule) => ({ label: `${formatIgnoreRule(rule)} (id ${rule.id})`, ref: `ignore_rule:${rule.id}` })) });
    return declined(result.question);
  }
  if (result.kind === "none") {
    return declined(result.message, "Nothing resumed: nothing matching that is ignored.");
  }
  return confirmationForResume(result.rules);
}
