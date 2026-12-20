import type { LlmTool } from "../llm.js";
import { getMemory, memoryHistory, updateMemory } from "../db.js";
import { isMemoryCategory, isSensitiveMemoryText, normalizedMemoryText } from "../memory_logic.js";
import {
  confirmMemoryWrite,
  dropSavedThisTurn,
  memoryPresentedThisTurn,
  noteDeliberateMemoryWrite,
  notePresentedMemories,
  OWN_MESSAGE_ONLY,
  SENSITIVE_REFUSAL,
  withdrawMemoryConfirmation,
} from "../memory.js";
import { toolOutcome } from "../receipt.js";
import type { ToolTurn } from "./index.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "update_memory",
  description:
    "Update an existing long-term memory by id, when a saved fact changed (a demo moved, a deal stage changed). You decide this; code never merges memories. The old text is kept in the memory's history. The id must be one shown to you in this turn (the memories in context, search_memory, list_memories or save_memory's similar list), and expected_content must be that memory's current text exactly as shown: if either does not match the stored memory, nothing is changed and you find the intended memory again by meaning with search_memory, not by retrying the id.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "number", description: "The memory to update." },
      expected_content: {
        type: "string",
        description: "The memory's current text exactly as it was shown to you (the line after its #id). Nothing is changed if it differs from what is stored.",
      },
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
    required: ["id", "expected_content"],
  },
};

export function handler(input: unknown, turn: ToolTurn): string {
  // Set by the dispatcher from the turn's grant, never by a caller: his own chat turn only.
  if (turn.ownTurn !== true || !turn.confirmation) {
    return OWN_MESSAGE_ONLY;
  }
  const values = input as {
    id?: unknown;
    expected_content?: unknown;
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
  // Identity checks, by record ids and stored text only. The model chose this id; code
  // changes the memory only if the model was shown it in this turn and read it as it is.
  if (!memoryPresentedThisTurn(turn.confirmation, values.id)) {
    throw new Error(
      `Memory #${values.id} was not shown to you in this turn, so nothing was changed. That id may be wrong: do not retry it or open it just to get past this. Find the memory he means by meaning: call search_memory with a standalone description of the fact he wants changed (his words and the subject), choose the memory whose text is that fact, then call update_memory with the id and text shown there. If none matches, tell him you couldn't find it.`,
    );
  }
  if (typeof values.expected_content !== "string" || !values.expected_content.trim()) {
    throw new Error(
      `expected_content is required: the text of memory #${values.id} exactly as it was shown to you in this turn. Nothing was changed.`,
    );
  }
  if (normalizedMemoryText(values.expected_content) !== normalizedMemoryText(before.content)) {
    throw new Error(
      `Memory #${values.id} reads "${before.content}", which is not the expected_content you gave, so nothing was changed. Do not just copy that text back: first check it is the fact he wants changed. If it is, call update_memory again with this exact text; if it is a different fact, find the right one by meaning with search_memory (a standalone description of what he wants changed) and use the id and text shown there.`,
    );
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
    return SENSITIVE_REFUSAL;
  }
  const asked = {
    content: typeof values.new_fact === "string" && values.new_fact.trim() ? values.new_fact.trim() : undefined,
    category:
      typeof values.category === "string" && isMemoryCategory(values.category)
        ? values.category
        : undefined,
    tag: values.tag === "work" || values.tag === "personal" ? (values.tag as "work" | "personal") : undefined,
    eventDate:
      values.event_date === ""
        ? null
        : typeof values.event_date === "string" &&
            /^\d{4}-\d{2}-\d{2}$/.test(values.event_date)
          ? values.event_date
          : undefined,
  };
  if (Object.values(asked).every((value) => value === undefined)) {
    // No value for the memory was given: nothing is written, relabelled or removed.
    return toolOutcome("no_op", JSON.stringify({
      id: before.id,
      updated: false,
      memory: before.content,
      hint: "Nothing was changed: no valid new_fact, category, tag or event_date was given. To change the memory, call update_memory again with the new value.",
    }));
  }
  const factChanged =
    (asked.content !== undefined && asked.content !== before.content) ||
    (asked.category !== undefined && asked.category !== before.category) ||
    (asked.tag !== undefined && asked.tag !== before.tag) ||
    (asked.eventDate !== undefined && asked.eventDate !== before.event_date);
  // The fact already reads this way, but only the background step had kept it: his own
  // request, giving the fact itself, makes it explicit. That is a real change (an auto memory
  // is trusted less), so it is written, kept in history and confirmed. A matching tag,
  // category or date alone never promotes text he did not give.
  const sourceOnly = !factChanged && asked.content !== undefined && before.source === "auto";
  // His own change through his own turn, like save_memory: whatever wrote the memory before.
  const updated = factChanged || sourceOnly ? updateMemory(values.id, { ...asked, source: "explicit" }) : before;
  if (!updated) {
    throw new Error(`Memory ${values.id} was not found.`);
  }
  // His own change: an autosave of an earlier message never overwrites it.
  noteDeliberateMemoryWrite(updated.id);
  notePresentedMemories(turn.confirmation, [updated.id]);
  // Only a save from this same turn can be removed; any other id is left alone.
  const removed = typeof replaces === "number" ? dropSavedThisTurn(turn.confirmation, replaces) : false;
  if (removed) withdrawMemoryConfirmation(replaces as number);
  const replacedNote = typeof replaces === "number"
    ? removed
      ? { removed_new_save: replaces }
      : { not_removed: `#${replaces} was not saved by save_memory in this turn, so it was left as it is.` }
    : {};
  if (!factChanged && !sourceOnly) {
    // This memory was not written, so it is not confirmed as updated. Removing the turn's
    // duplicate save is still a completed change (ok), which withdraws that save's line.
    return toolOutcome(removed ? "ok" : "no_op", JSON.stringify({
      id: updated.id,
      updated: false,
      memory: updated.content,
      hint: "This memory already reads exactly this, so he is shown no confirmation. Tell him it was already saved that way.",
      ...replacedNote,
    }));
  }
  // His confirmation is the stored row, read back after the write.
  confirmMemoryWrite(factChanged ? "Memory updated" : "Confirmed in memory", updated);
  const kept = memoryHistory(updated.id)[0];
  return JSON.stringify({
    id: updated.id,
    updated: true,
    memory: updated.content,
    ...(updated.content !== before.content ? { previous: before.content } : {}),
    ...(sourceOnly ? { note: "The text is unchanged. It is now saved as his own request." } : {}),
    ...(kept ? { previous_kept_in_history: kept.id } : {}),
    ...replacedNote,
  });
}
