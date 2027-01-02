import type { LlmTool } from "../llm.js";
import { addSalesFactFromTool } from "../sales_facts.js";
import type { ToolTurn } from "./index.js";
import { EXAMPLE_FACT_SECTION, OWNER_NAME } from "../profile.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "add_sales_fact",
  description:
    `Add one point, as ${OWNER_NAME} said it, to the sales facts that automatic follow-up emails draw on, when he himself asks for that; optionally under a section he names.`,
  inputSchema: {
    type: "object",
    properties: {
      fact: { type: "string", description: `The point to add, in ${OWNER_NAME}'s words.` },
      section: {
        type: "string",
        description: `The section he named, such as "${EXAMPLE_FACT_SECTION}" or "Trusted by". Leave out when he named none.`,
      },
    },
    required: ["fact"],
  },
};

export function handler(input: unknown, turn: ToolTurn): string {
  return addSalesFactFromTool(input, turn);
}
