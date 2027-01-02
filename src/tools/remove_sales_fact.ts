import type { LlmTool } from "../llm.js";
import { removeSalesFactFromTool } from "../sales_facts.js";
import type { ToolTurn } from "./index.js";
import { OWNER_NAME } from "../profile.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "remove_sales_fact",
  description:
    `Delete one sales fact ${OWNER_NAME} added by chat, when he himself asks for that. Only added facts can be removed; if several match, ask him which.`,
  inputSchema: {
    type: "object",
    properties: {
      fact: {
        type: "string",
        description: "Words from the fact as he said them, or its number such as \"#3\".",
      },
    },
    required: ["fact"],
  },
};

export function handler(input: unknown, turn: ToolTurn): string {
  return removeSalesFactFromTool(input, turn);
}
