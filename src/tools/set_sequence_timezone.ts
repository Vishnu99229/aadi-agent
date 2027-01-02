import type { LlmTool } from "../llm.js";
import { setSequenceTimezoneFromTool } from "../sequence_runner.js";
import type { ToolTurn } from "./index.js";
import { OWNER_NAME } from "../profile.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "set_sequence_timezone",
  description:
    `Correct where a prospect in an automatic follow-up sequence is, which sets when their follow-ups go out (Mon-Fri 9am-5pm their time), when ${OWNER_NAME} himself says so ("Rahul is in New York", "set Jeff's timezone to Pacific"). If more than one matches, ask him which.`,
  inputSchema: {
    type: "object",
    properties: {
      target: { type: "string", description: "The prospect's name, company or email address." },
      timezone: {
        type: "string",
        description: "An IANA zone such as America/New_York, or the place or zone he said, such as \"Pacific\" or \"IST\".",
      },
    },
    required: ["target", "timezone"],
  },
};

export function handler(input: unknown, turn: ToolTurn): string {
  const values = (input ?? {}) as { target?: unknown; timezone?: unknown };
  return setSequenceTimezoneFromTool(
    {
      target: typeof values.target === "string" ? values.target : "",
      timezone: typeof values.timezone === "string" ? values.timezone : "",
    },
    turn,
  );
}
