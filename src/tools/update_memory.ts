import type { LlmTool } from "../llm.js";
import { getMemory, memoryHistory, updateMemory } from "../db.js";
import { isMemoryCategory, isSensitiveMemoryText } from "../memory_logic.js";
import { dropSavedThisTurn, noteDeliberateMemoryWrite, OWN_MESSAGE_ONLY, SAVED_LINE, savesStandThisTurn, SENSITIVE_REFUSAL } from "../memory.js";
import { confirmAction, declined, withdrawConfirmation } from "../receipt.js";
import type { ToolTurn } from "./index.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "update_memory",
  description:
    "Update an existing long-term memory by id, when a saved fact changed (a demo moved, a deal stage changed). You decide this; code never merges memories. The old text is kept in the memory's history.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "number", description: "The memory to update." },
      new_fact: { type: "string", description: "The fact as it is now, one short sentence." },
      category: {
        type: "string",
        enum: ["deal", "plan", "event", "person", "preference", "other"],
      },
      tag: { type: "string", enum: ["work", "personal"] },
      event_date: {
        type: "string",
        description: "YYYY-MM-DD, or empty to clear.",
      },
      replaces_saved_id: {
        type: "number",
        description:
          "When save_memory in this same turn saved the fact as new and you found it changes this memory instead: that new save's id. It is removed, so the fact isn't kept twice.",
      },
    },
    required: ["id"],
  },
};

export function handler(input: unknown, turn: ToolTurn): string {
  // Set by the dispatcher from the turn's grant, never by a caller: his own chat turn only.
  if (turn.ownTurn !== true || !turn.confirmation) {
    return declined(OWN_MESSAGE_ONLY, OWN_MESSAGE_ONLY);
  }
  const values = input as {
    id?: unknown;
    new_fact?: unknown;
    category?: unknown;
    tag?: unknown;
    event_date?: unknown;
    replaces_saved_id?: unknown;
  };
  if (
    typeof values.id !== "number" ||
    !Number.isSafeInteger(values.id) ||
    values.id <= 0
  ) {
    throw new Error("id must be a positive integer.");
  }
  const before = getMemory(values.id);
  if (!before) {
    throw new Error(`Memory ${values.id} was not found.`);
  }
  const replaces = values.replaces_saved_id;
  if (
    replaces !== undefined &&
    (typeof replaces !== "number" || !Number.isSafeInteger(replaces) || replaces <= 0 || replaces === values.id)
  ) {
    throw new Error("replaces_saved_id must be the id save_memory just returned, not the memory you update.");
  }
  // The same secret redaction every save passes.
  if (typeof values.new_fact === "string" && isSensitiveMemoryText(values.new_fact)) {
    return declined(SENSITIVE_REFUSAL, SENSITIVE_REFUSAL);
  }
  const updated = updateMemory(values.id, {
    content: typeof values.new_fact === "string" && values.new_fact.trim() ? values.new_fact.trim() : undefined,
    category:
      typeof values.category === "string" && isMemoryCategory(values.category)
        ? values.category
        : undefined,
    tag: values.tag === "work" || values.tag === "personal" ? values.tag : undefined,
    eventDate:
      values.event_date === ""
        ? null
        : typeof values.event_date === "string" &&
            /^\d{4}-\d{2}-\d{2}$/.test(values.event_date)
          ? values.event_date
          : undefined,
  });
  if (!updated) {
    throw new Error(`Memory ${values.id} was not found.`);
  }
  // His own change: an autosave of an earlier message never overwrites it.
  noteDeliberateMemoryWrite(updated.id);
  // Only a save from this same turn can be removed; any other id is left alone.
  const removed = typeof replaces === "number" ? dropSavedThisTurn(turn.confirmation, replaces) : false;
  const kept = memoryHistory(updated.id)[0];
  // The change is on record: one short code line, never the text, its tag or its id. A
  // same-turn save it merged is no longer a separate save.
  // The save line stands only while a save of this turn still does (every save shares it).
  if (removed && !savesStandThisTurn(turn.confirmation)) withdrawConfirmation(SAVED_LINE);
  confirmAction("Memory updated.", `memory:${updated.id}`);
  return JSON.stringify({
    id: updated.id,
    updated: true,
    memory: updated.content,
    hint: "Updated. Code confirms it to him in one short line; don't quote the saved text, its tag or its id.",
    ...(updated.content !== before.content ? { previous: before.content } : {}),
    ...(kept && updated.content !== before.content ? { previous_kept_in_history: kept.id } : {}),
    ...(typeof replaces === "number"
      ? removed
        ? { removed_new_save: replaces }
        : { not_removed: `#${replaces} was not saved by save_memory in this turn, so it was left as it is.` }
      : {}),
  });
}
