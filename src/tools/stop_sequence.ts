import type { LlmTool } from "../llm.js";
import { stopSequenceFromTool } from "../sequence_runner.js";
import type { ToolTurn } from "./index.js";
import { OWNER_NAME } from "../profile.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "stop_sequence",
  description:
    `Stop automatic follow-up sequences that email a prospect, or cancel one that hasn't begun, at ${OWNER_NAME}'s own request ("stop following up with Rahul", "don't email Acme again"). A stop is final: to hold them for now ("pause all follow-ups"), use change_sequence. If more than one matches, ask him which; nothing is stopped yet.`,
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
