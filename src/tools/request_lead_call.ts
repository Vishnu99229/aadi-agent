import type { LlmTool } from "../llm.js";
import { toolOutcome } from "../receipt.js";
import { REPEAT_MINUTES, requestLeadCall } from "../voice_calls.js";
import type { ToolTurn } from "./index.js";
import { OWNER_NAME } from "../profile.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "request_lead_call",
  description:
    `Post a Call/Cancel card for an automated voice call to one CRM lead. It places no call: only ${OWNER_NAME}'s tap on Call does. Use it when he wants a lead called. First run find_crm_leads in this same turn, narrow enough that it returns only the lead he means, and pass that lead_id; an id from an earlier turn is refused. If his words fit more than one lead, ask him which before making a card. If it returns a call started in the last ${REPEAT_MINUTES} minutes, use again: true only when his own words ask for another. If an earlier attempt is unconfirmed, this makes no Call card: it brings up the card asking him whether that call rang. Use it in the turn he asks, and say a card is there only when the result says so. Only his tap on that card settles the attempt; what he types does not. Afterwards never say the lead was called: say what the result says, in your own words.`,
  inputSchema: {
    type: "object",
    properties: {
      lead_id: { type: "string", description: "The lead id find_crm_leads returned in this turn." },
      again: { type: "boolean", description: "True only when his own words ask for another call to a lead that was just called." },
    },
    required: ["lead_id"],
  },
};

export async function handler(input: unknown, turn: ToolTurn): Promise<string> {
  const values = (input ?? {}) as Record<string, unknown>;
  const leadId = typeof values.lead_id === "string" ? values.lead_id.trim() : "";
  if (!/^\d{1,30}$/.test(leadId)) {
    return toolOutcome("refused", "No card was made and nothing was called: lead_id must be the id find_crm_leads returned.");
  }
  return requestLeadCall({ leadId, again: values.again === true }, turn);
}
