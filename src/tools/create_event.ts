import { config } from "../config.js";
import type { LlmTool } from "../llm.js";
import { createOwnerCalendarEvent } from "../owner_meeting.js";
import type { ToolTurn } from "./index.js";
import { OWNER_NAME } from "../profile.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "create_event",
  description:
    `Put an event on ${OWNER_NAME}'s work calendar now, with no card: an event or blocked time. Nobody is invited or emailed; to meet with someone he names, use book_meeting.`,
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", description: "Event title, as he said it." },
      start_time: {
        type: "string",
        description: "Start as ISO 8601 with offset, for example 2026-10-28T16:00:00+05:30.",
      },
      end_time: { type: "string", description: "End as ISO 8601 with offset. Omit to use duration." },
      duration_minutes: { type: "number", description: "Length in minutes. Defaults to 30." },
      date: {
        type: "string",
        description: "For an all-day event, the day as YYYY-MM-DD. Use instead of start_time.",
      },
    },
    required: ["title"],
  },
};

export async function handler(input: unknown, turn: ToolTurn): Promise<string> {
  if (!config.sendOnCommandEnabled) {
    return "Not created: this is switched off. Use propose_calendar_event.";
  }
  const values = (input ?? {}) as Record<string, unknown>;
  const text = (key: string) => (typeof values[key] === "string" ? (values[key] as string) : undefined);
  return createOwnerCalendarEvent({
    title: text("title") ?? "",
    startTime: text("start_time"),
    endTime: text("end_time"),
    durationMinutes: typeof values.duration_minutes === "number" ? values.duration_minutes : undefined,
    date: text("date"),
    confirmation: turn.confirmation,
    now: new Date(),
  });
}
