import type { LlmTool } from "../llm.js";
import type { ToolTurn } from "./index.js";
import { getMemory, listRecentMemories } from "../db.js";
import { formatMemoryLine } from "../memory_logic.js";
import { notePresentedMemories, turnMessage } from "../memory.js";
import { MEMORY_SEARCH_MIN_SCORE, retrieveMemories, unavailableReason } from "../memory_retrieval.js";
import { OWNER_NAME } from "../profile.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "search_memory",
  description:
    "Search long-term memories by meaning, not by shared words. Each line starts with the memory's #id. Relevant memories are often already in context; use this for a broader search, a follow-up whose subject was set earlier in the conversation, or to find the ids before forget_memory.",
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description:
          'What to look for, as a standalone description with every reference resolved from the conversation: after talk about Acme, "who coordinates alliances there" is searched as "who handles partnerships or alliances at Acme". "#12" opens memory 12. Omit to list the most recent memories.',
      },
    },
    required: [],
  },
};

const LIMIT = 20;

export async function handler(input: unknown, turn?: ToolTurn): Promise<string> {
  const values = input as { query?: unknown };
  const query = typeof values.query === "string" ? values.query.trim() : "";
  if (!query) {
    const rows = listRecentMemories(LIMIT);
    notePresentedMemories(turnMessage(turn), rows.map((row) => row.id));
    return rows.length === 0 ? "No memories saved." : `Most recent memories:\n${rows.map((row) => formatMemoryLine(row)).join("\n")}`;
  }
  const byId = /^#(\d+)$/.exec(query);
  if (byId) {
    const memory = getMemory(Number(byId[1]));
    if (memory) notePresentedMemories(turnMessage(turn), [memory.id]);
    return memory ? formatMemoryLine(memory) : `No memory #${byId[1]}.`;
  }
  const retrieval = await retrieveMemories([query], { limit: LIMIT, minScore: MEMORY_SEARCH_MIN_SCORE });
  if (retrieval.status === "unavailable") {
    const recent = retrieval.recent.map((row) => formatMemoryLine(row));
    notePresentedMemories(turnMessage(turn), retrieval.recent.map((row) => row.id));
    return [
      `Memory search by meaning is unavailable (${unavailableReason(retrieval.reason)}), so "${query}" was not searched. Tell ${OWNER_NAME} memory search is degraded; don't say nothing is saved.`,
      recent.length > 0 ? `Most recent memories, not ranked for this query:\n${recent.join("\n")}` : "No memories saved.",
    ].join("\n");
  }
  notePresentedMemories(turnMessage(turn), [...retrieval.hits.map((hit) => hit.memory), ...retrieval.unindexed].map((row) => row.id));
  const lines = retrieval.hits.map((hit) => formatMemoryLine(hit.memory));
  const unindexed = retrieval.unindexed.map((row) => formatMemoryLine(row));
  return [
    lines.length > 0 ? lines.join("\n") : "No saved memory matches that by meaning.",
    unindexed.length > 0 ? `Saved too recently to be searched by meaning yet:\n${unindexed.join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
}
