import type { LlmTool } from "../llm.js";
import { formatAccountsList } from "../accounts.js";
import { COMPANY } from "../profile.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "list_accounts",
  description:
    `List tracked ${COMPANY} deals, most stale first. Each line: id, name, the other names its mail and notes are matched by ("also matched as": usually other names of the same client, sometimes people there), partner/end-client, stage, who is waiting on whom, next step, the last work email, meeting or note with them and their next meeting, read now. "Not fully checked" means that source couldn't be read to the end, not that nothing happened.`,
  inputSchema: {
    type: "object",
    properties: {},
    required: [],
  },
};

export function handler(_input: unknown): Promise<string> {
  return formatAccountsList();
}
