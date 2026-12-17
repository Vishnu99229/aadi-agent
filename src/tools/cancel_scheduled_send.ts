import type { LlmTool } from "../llm.js";
import { refuseEmail } from "../email_outcomes.js";
import { cancelScheduledSendFromTool } from "../scheduled_sends.js";
import { config } from "../config.js";
import type { ToolTurn } from "./index.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "cancel_scheduled_send",
  description:
    "Cancel an email scheduled to send later, when he wants it not to go out. Its task closes too and nothing is sent. Pass the person, company or subject; set all only when he means every scheduled email. If it matches several, ask him which. Not when he only asks about it, or quotes or forwards someone else's words.",
  inputSchema: {
    type: "object",
    properties: {
      target: { type: "string", description: "The person, company or subject of the scheduled email." },
      all: { type: "boolean", description: "True only when he means every scheduled email." },
    },
    required: [],
  },
};

export function handler(input: unknown, turn: ToolTurn): string {
  if (!config.sendOnCommandEnabled) {
    return refuseEmail("Not cancelled: send-on-command is switched off. This request made no change.", "refused");
  }
  if (!turn.confirmation) {
    return refuseEmail("Not cancelled: only Vishnu's own message can do that.", "not_authorized");
  }
  const values = (input ?? {}) as { target?: unknown; all?: unknown };
  return cancelScheduledSendFromTool(typeof values.target === "string" ? values.target : "", turn, values.all === true);
}
