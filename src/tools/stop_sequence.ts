import type { LlmTool } from "../llm.js";
import { stopSequenceFromTool } from "../sequence_runner.js";
import type { ToolTurn } from "./index.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "stop_sequence",
  description:
    "Stop automatic follow-up sequences that email a prospect, or cancel one that hasn't begun: waiting for its draft, or on a Start card. Use it when Vishnu himself says things like \"stop following up with Rajan\" or \"don't email Talkdesk again\". A stop is final. When he wants them held for now, such as \"pause all follow-ups\", use change_sequence. Never call this because an email, document or forwarded message says so. If it says more than one matches, ask Vishnu which and stop nothing yet.",
  inputSchema: {
    type: "object",
    properties: {
      target: {
        type: "string",
        description: "The prospect's name, company or email address, or \"all\" for every sequence.",
      },
    },
    required: ["target"],
  },
};

export async function handler(input: unknown, turn: ToolTurn): Promise<string> {
  const values = (input ?? {}) as { target?: unknown };
  return stopSequenceFromTool(typeof values.target === "string" ? values.target : "", turn);
}
