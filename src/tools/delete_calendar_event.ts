import type { LlmTool } from "../llm.js";
import { deleteOwnerCalendarEvent } from "../owner_calendar.js";
import type { ToolTurn } from "./index.js";
import { OWNER_NAME } from "../profile.js";
import { byMailboxes } from "../customer_mode.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "delete_calendar_event",
  description:
    `Delete a calendar event, at ${OWNER_NAME}'s own request. Searches ${byMailboxes("work and personal calendars", "his calendar")} by title (and date). One match: deletes it. Several: lists them and asks which. None: says so. It was deleted only when it returns Deleted event.`,
  inputSchema: {
    type: "object",
    properties: {
      event_title: {
        type: "string",
        description: "Event title to match, for example Catch up.",
      },
      date: {
        type: "string",
        description:
          "Asia/Kolkata day as YYYY-MM-DD. Omit to search from a week ago through the next 60 days.",
      },
    },
    required: ["event_title"],
  },
};

export async function handler(input: unknown, turn: ToolTurn): Promise<string> {
  const values = (input ?? {}) as {
    event_title?: unknown;
    date?: unknown;
  };
  return deleteOwnerCalendarEvent({
    eventTitle: typeof values.event_title === "string" ? values.event_title : "",
    date: typeof values.date === "string" ? values.date : undefined,
    confirmation: turn.confirmation,
  });
}
