import { config } from "../config.js";
import type { LlmTool } from "../llm.js";
import { createOwnerMeeting } from "../owner_meeting.js";
import type { ToolTurn } from "./index.js";
import { OWNER_NAME } from "../profile.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "create_meeting",
  description:
    `Create an event with someone on the work calendar, at ${OWNER_NAME}'s own request: finds the person's email in work Gmail, ${config.askBeforeInviting ? "and posts a card with Create Event / Cancel" : "adds a Google Meet link and emails the invite"}. With no start_time it offers 3 free slots and creates nothing. If several addresses match, it asks which; if none, it asks for the email. ${config.askBeforeInviting ? "The event, its Meet link and the invite come only with his tap on the card." : "It creates the event itself: nothing waits for a tap."}`,
  inputSchema: {
    type: "object",
    properties: {
      person: {
        type: "string",
        description:
          "Name or email of the person to meet.",
      },
      title: {
        type: "string",
        description:
          `Event title, exactly as ${OWNER_NAME} said it. Omit to use '${OWNER_NAME} <> {name}'.`,
      },
      start_time: {
        type: "string",
        description:
          "Start as ISO 8601 with offset, for example 2026-10-28T16:00:00+05:30. Omit to offer 3 free slots.",
      },
      end_time: {
        type: "string",
        description:
          "End as ISO 8601 with offset. Omit for start plus 30 minutes.",
      },
      duration_minutes: {
        type: "number",
        description: "Length in minutes. Defaults to 30.",
      },
    },
    required: ["person"],
  },
};

export async function handler(input: unknown, turn: ToolTurn): Promise<string> {
  // book_meeting is the path while this is on, so its recipient check can't be bypassed.
  if (config.sendOnCommandEnabled) {
    return "Not created: use book_meeting for this.";
  }
  const values = (input ?? {}) as {
    person?: unknown;
    title?: unknown;
    start_time?: unknown;
    end_time?: unknown;
    duration_minutes?: unknown;
  };
  const person = typeof values.person === "string" ? values.person : "";
  return createOwnerMeeting({
    person,
    title: typeof values.title === "string" ? values.title : undefined,
    startTime:
      typeof values.start_time === "string" ? values.start_time : undefined,
    endTime: typeof values.end_time === "string" ? values.end_time : undefined,
    durationMinutes:
      typeof values.duration_minutes === "number"
        ? values.duration_minutes
        : undefined,
    confirmation: turn.confirmation,
  });
}
