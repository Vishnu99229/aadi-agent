import type { LlmTool } from "../llm.js";
import { confirmAction, declined, failedAction, noChange } from "../receipt.js";
import { reminderRowStatus } from "../row_status.js";
import { holdForOwnerChoice } from "../email_outcomes.js";
import { quoted } from "../confirm_text.js";
import {
  getReminder,
  transitionReminderStatus,
} from "../db.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "cancel_reminder",
  description:
    "Cancel a pending reminder using its numeric ID from list_reminders. Sent reminders cannot be cancelled.",
  inputSchema: {
    type: "object",
    properties: {
      id: {
        type: "number",
        description: "The numeric reminder ID.",
      },
    },
    required: ["id"],
  },
};

export function handler(input: unknown): string {
  const values = input as { id?: unknown };
  if (
    typeof values.id !== "number" ||
    !Number.isSafeInteger(values.id) ||
    values.id <= 0
  ) {
    throw new Error("id must be a positive integer reminder ID.");
  }

  const reminder = getReminder(values.id);
  if (!reminder) {
    throw new Error(`Reminder ${values.id} was not found.`);
  }
  if (reminder.status === "cancelled") {
    return noChange(JSON.stringify({
      id: reminder.id,
      tag: reminder.tag,
      status: "cancelled",
      already_cancelled: true,
    }), `Already cancelled: ${quoted(reminder.text)}.`, `reminder:${reminder.id}`);
  }
  const held = holdForOwnerChoice(`reminder:${reminder.id}`, quoted(reminder.text));
  if (held) return held;
  if (reminder.status !== "pending") {
    // Its row says why there is nothing to cancel (row_status.ts).
    const status = reminderRowStatus(reminder, quoted(reminder.text));
    return declined(`Reminder ${reminder.id} has already been sent.`, `Not cancelled. ${status.line}.`, { resource: `reminder:${reminder.id}` });
  }
  if (!transitionReminderStatus(reminder.id, "pending", "cancelled", "user")) {
    return failedAction(`Reminder ${reminder.id} could not be cancelled.`, `Not cancelled: the reminder ${quoted(reminder.text)} changed before it could be.`, `reminder:${reminder.id}`);
  }

  console.log(`Reminder ${reminder.id}: status -> cancelled`);
  confirmAction(`Reminder cancelled: ${quoted(reminder.text)}.`);
  return JSON.stringify({
    id: reminder.id,
    tag: reminder.tag,
    status: "cancelled",
  });
}
