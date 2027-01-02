import type { LlmTool } from "../llm.js";
import { listSalesFactsFromTool } from "../sales_facts.js";
import type { ToolTurn } from "./index.js";
import { OWNER_NAME, SALES_FACTS_LABEL } from "../profile.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "list_sales_facts",
  description:
    `Show every sales fact automatic follow-ups draw on: ${SALES_FACTS_LABEL} plus the points ${OWNER_NAME} added by chat.`,
  inputSchema: { type: "object", properties: {} },
};

export function handler(_input: unknown, turn: ToolTurn): string {
  return listSalesFactsFromTool(turn);
}
