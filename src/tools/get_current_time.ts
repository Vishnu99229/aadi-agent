import type { LlmTool } from "../llm.js";
import { OWNER_NAME } from "../profile.js";

const TIME_ZONE = "Asia/Kolkata";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "get_current_time",
  description:
    `Get the current date, time, and weekday in ${OWNER_NAME}'s timezone, Asia/Kolkata.`,
  inputSchema: {
    type: "object",
    properties: {},
    required: [],
  },
};

export function handler(): string {
  return new Intl.DateTimeFormat("en-IN", {
    dateStyle: "full",
    timeStyle: "long",
    timeZone: TIME_ZONE,
  }).format(new Date());
}
