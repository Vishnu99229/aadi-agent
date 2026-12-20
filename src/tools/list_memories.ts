import type { LlmTool } from "../llm.js";
import { listMemories } from "../db.js";
import { groupedMemoryText } from "../memory_logic.js";
import { notePresentedMemories } from "../memory.js";
import type { ToolTurn } from "./index.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "list_memories",
  description:
    "List every long-term memory grouped by category. Use for an overview he asks for in chat; show_panel memories posts the panel with its Forget buttons.",
  inputSchema: {
    type: "object",
    properties: {},
    required: [],
  },
};

export function handler(_input?: unknown, turn?: ToolTurn): string {
  const memories = listMemories();
  notePresentedMemories(turn?.confirmation, memories.map((memory) => memory.id));
  return groupedMemoryText(memories);
}
