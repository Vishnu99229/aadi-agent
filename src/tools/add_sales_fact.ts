import type { LlmTool } from "../llm.js";
import { addSalesFactFromTool } from "../sales_facts.js";
import type { ToolTurn } from "./index.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "add_sales_fact",
  description:
    "Add one point, as Vishnu said it, to the sales facts that automatic follow-up emails draw on, when he himself asks for that; optionally under a section he names.",
  inputSchema: {
    type: "object",
    properties: {
      fact: { type: "string", description: "The point to add, in Vishnu's words." },
      section: {
        type: "string",
        description: "The section he named, such as \"BotCompose\" or \"Trusted by\". Leave out when he named none.",
      },
    },
    required: ["fact"],
  },
};

export function handler(input: unknown, turn: ToolTurn): string {
  return addSalesFactFromTool(input, turn);
}
