import type { LlmTool } from "../llm.js";
import { leadCallStatus } from "../voice_calls.js";
import type { ToolTurn } from "./index.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "lead_call_status",
  description:
    "What is known about calls to one CRM lead: Aadi's own record of each attempt (waiting for his tap, started, not started, unconfirmed) and the calls the CRM lists for the lead, read live. Use it when he asks what happened with a call. Started means the calling service accepted it, not that anyone answered. What he reported himself about an unconfirmed attempt is his report, not a verified outcome. A CRM call that fits in time is only potentially associated with Aadi's attempt: say so, and never call an attempt completed. Without lead_id it uses the last lead he asked Aadi to call.",
  inputSchema: {
    type: "object",
    properties: {
      lead_id: { type: "string", description: "The lead id from find_crm_leads, for a particular lead." },
    },
    required: [],
  },
};

export async function handler(input: unknown, turn: ToolTurn): Promise<string> {
  const value = ((input ?? {}) as Record<string, unknown>).lead_id;
  const leadId = typeof value === "string" ? value.trim() : "";
  if (leadId && !/^\d{1,30}$/.test(leadId)) {
    throw new Error("lead_id must be an id find_crm_leads returned.");
  }
  return leadCallStatus(leadId || undefined, turn);
}
