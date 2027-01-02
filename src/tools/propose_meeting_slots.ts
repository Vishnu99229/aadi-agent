import type { LlmTool } from "../llm.js";
import type { ToolTurn } from "./index.js";
import { toolOutcome } from "../receipt.js";
import { ownerChat } from "../owner_chat.js";
import { postMeetingSlotsCard } from "../meeting_book.js";
import { addressIn } from "../command_logic.js";
import { OWNER_NAME } from "../profile.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "propose_meeting_slots",
  description:
    `Post a card offering free time slots to one person by email, for ${OWNER_NAME} to send with its buttons (nothing is emailed until he taps). For offering someone times to meet rather than booking a fixed time. The address must be one he typed in this message; for a name, use book_meeting.`,
  inputSchema: {
    type: "object",
    properties: {
      email: { type: "string", description: "The person's address, as he typed it." },
      duration_minutes: { type: "number", description: "Meeting length, when he gave one." },
      window: { type: "string", description: "When, in his words, e.g. 'next week', 'Thursday afternoon'." },
    },
    required: ["email"],
  },
};

export async function handler(input: unknown, turn: ToolTurn): Promise<string> {
  const values = input as { email?: unknown; duration_minutes?: unknown; window?: unknown };
  const chat = ownerChat();
  if (turn.ownTurn !== true || !chat) {
    return toolOutcome("refused", `Not posted: only from ${OWNER_NAME}'s own chat turn.`);
  }
  const email = typeof values.email === "string" ? addressIn(values.email) : undefined;
  // Provenance: an exact address he typed in this message, never one found elsewhere.
  if (!email || !(turn.userText ?? "").toLowerCase().includes(email)) {
    return toolOutcome("refused", `Not posted: the address must be one ${OWNER_NAME} typed in this message. For a name, use book_meeting.`);
  }
  return postMeetingSlotsCard(chat.api, {
    email,
    durationMinutes: typeof values.duration_minutes === "number" ? values.duration_minutes : undefined,
    windowHint: typeof values.window === "string" ? values.window : undefined,
  });
}
