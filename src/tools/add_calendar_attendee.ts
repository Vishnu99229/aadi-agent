import { resolveCommandAttendee } from "../command_email.js";
import { config } from "../config.js";
import type { LlmTool } from "../llm.js";
import { addOwnerCalendarAttendee } from "../owner_calendar.js";
import type { ToolTurn } from "./index.js";
import { toolOutcome } from "../receipt.js";
import { OWNER_NAME } from "../profile.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "add_calendar_attendee",
  description:
    `Add a guest to an event that is already on the work calendar, at ${OWNER_NAME}'s own request, and send them the invite. Searches the work calendar by event_title (and date). One match: adds them. Several: lists them and asks which. None: says so. It never creates or deletes a meeting. The guest was added only when it returns Added [email] to [event].`,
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
      attendee_email: {
        type: "string",
        description: "Email address to add and invite.",
      },
    },
    required: ["event_title", "attendee_email"],
  },
};

export async function handler(input: unknown, turn: ToolTurn): Promise<string> {
  const values = (input ?? {}) as {
    event_title?: unknown;
    date?: unknown;
    attendee_email?: unknown;
  };
  const eventTitle =
    typeof values.event_title === "string" ? values.event_title : "";
  let attendeeEmail =
    typeof values.attendee_email === "string" ? values.attendee_email : "";
  // The invite takes the same path as email while this is on. For a customer it always does:
  // only somebody they named or wrote to, never an address that stands in a mail.
  if (config.sendOnCommandEnabled || config.askBeforeInviting) {
    if (!turn.confirmation) {
      return `Not added: only ${OWNER_NAME}'s own message can add a calendar attendee.`;
    }
    const resolved = await resolveCommandAttendee(attendeeEmail, {
      chatId: turn.confirmation.chatId,
      messageId: turn.confirmation.messageId,
      ownerText: turn.userText ?? "",
    });
    if ("refused" in resolved) {
      return resolved.refused;
    }
    attendeeEmail = resolved.email;
  }
  try {
    return await addOwnerCalendarAttendee({
      eventTitle,
      date: typeof values.date === "string" ? values.date : undefined,
      attendeeEmail,
      confirmation: turn.confirmation,
    });
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.log(`add_calendar_attendee: handler failed (${errorType})`);
    const message = error instanceof Error ? error.message : String(error);
    return toolOutcome("failed", `Failed to add ${attendeeEmail} to ${eventTitle}. Error: ${message}`);
  }
}
