import type { LlmTool } from "../llm.js";
import { listMemories } from "../db.js";
import { groupedMemoryText } from "../memory_logic.js";
import { notePresentedMemories, turnMessage } from "../memory.js";
import type { ToolTurn } from "./index.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "list_memories",
  description:
    "List every long-term memory grouped by category, for an overview he asks for in chat.",
  inputSchema: {
    type: "object",
    properties: {},
    required: [],
  },
};

export function handler(_input?: unknown, turn?: ToolTurn): string {
  const memories = listMemories();
  notePresentedMemories(turnMessage(turn), memories.map((memory) => memory.id));
  return groupedMemoryText(memories);
}
