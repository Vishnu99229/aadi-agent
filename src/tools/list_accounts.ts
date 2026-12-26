import type { LlmTool } from "../llm.js";
import { formatAccountsList } from "../accounts.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "list_accounts",
  description:
    "List tracked Epicode deals, most stale first. Each line: id, name, partner/end-client, stage, and the last work email, meeting or note with them, read now. \"Not checked\" means that source couldn't be read, not that nothing happened.",
  inputSchema: {
    type: "object",
    properties: {},
    required: [],
  },
};

export function handler(_input: unknown): Promise<string> {
  return formatAccountsList();
}
