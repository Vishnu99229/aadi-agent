import type { LlmTool } from "../llm.js";
import { toolOutcome } from "../receipt.js";
import { REPEAT_MINUTES, requestLeadCall } from "../voice_calls.js";
import type { ToolTurn } from "./index.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "request_lead_call",
  description:
    `Post a Call/Cancel card for an automated voice call to one CRM lead. It places no call: only Vishnu's tap on Call does. Use it when he wants a lead called. First run find_crm_leads in this same turn, narrow enough that it returns only the lead he means, and pass that lead_id; an id from an earlier turn is refused. If his words fit more than one lead, ask him which before making a card. If this returns an earlier call to the lead (one started in the last ${REPEAT_MINUTES} minutes, or one with an unknown outcome), tell him about it; only when he then asks again for a call, call this with again: true. Afterwards never say the lead was called: say what the result says, in your own words.`,
  inputSchema: {
    type: "object",
    properties: {
      lead_id: { type: "string", description: "The lead id find_crm_leads returned in this turn." },
      again: { type: "boolean", description: "True only when he was told about an earlier call to this lead and has asked for another in this message." },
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
