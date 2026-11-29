import type { LlmTool } from "../llm.js";
import { searchMemories } from "../db.js";
import { formatMemoryLine } from "../memory_logic.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "search_memory",
  description:
    "Search long-term memories. Each line starts with the memory's #id. Relevant memories are often already in context; use this for a broader search, or to find the ids before forget_memory.",
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "What to look for. Omit to list the most recent memories.",
      },
    },
    required: [],
  },
};

export function handler(input: unknown): string {
  const values = input as { query?: unknown };
  const query = typeof values.query === "string" ? values.query : "";
  const rows = searchMemories(query, 20);
  if (rows.length === 0) {
    return "No matching memories.";
  }
  return rows.map((row) => formatMemoryLine(row)).join("\n");
}
