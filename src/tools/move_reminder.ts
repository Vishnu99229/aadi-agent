import type { LlmTool } from "../llm.js";
import { confirmWhen } from "../confirm_text.js";
import { getReminder, rescheduleReminder, type ReminderRecord } from "../db.js";
import { NOT_SHOWN_TO_HIM, toolOutcome } from "../receipt.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "move_reminder",
  description:
    "Give a pending reminder a new time, by its numeric ID from list_reminders, when Vishnu wants a reminder that already exists at a different time. It stays the same reminder: its text, tag and repeat are kept and only its time changes, and a repeating reminder repeats from the new time. Call get_current_time first, then pass the new exact ISO 8601 datetime in Asia/Kolkata. Past times are rejected, and a reminder already sent or cancelled can't be moved.",
  inputSchema: {
    type: "object",
    properties: {
      id: {
        type: "integer",
        description: "The reminder's numeric ID from list_reminders.",
      },
      remind_at: {
        type: "string",
        description:
          "The new exact ISO 8601 reminder datetime with offset, such as 2026-10-13T12:30:00+05:30.",
      },
    },
    required: ["id", "remind_at"],
  },
};

/** A stored instant as he reads it, weekday included: "Wed, 23 Dec, 12:30 pm IST". */
function when(iso: string): string {
  return `${confirmWhen(iso) ?? iso} IST`;
}

/** What the call did, for the model only: he is shown no line, so the reply says it. */
function details(row: ReminderRecord, previous: string): Record<string, unknown> {
  return {
    id: row.id,
    text: row.text,
    tag: row.tag,
    recurrence: row.recurrence,
    status: row.status,
    previous_remind_at: previous,
    previous_when: when(previous),
    remind_at: row.remind_at,
    when: when(row.remind_at),
  };
}

/**
 * Moves one pending reminder to a new time and nothing else: rescheduleReminder changes
 * only remind_at, so its id, text, tag, recurrence, series and links stay. A reminder whose
 * delivery has begun is refused there, by the same claim delivery takes (telegram_notices).
 * No confirmation is recorded: the result carries the old and new time, and the model tells
 * him in its own words.
 */
export function handler(input: unknown): string {
  const values = (input ?? {}) as { id?: unknown; remind_at?: unknown };
  if (
    typeof values.id !== "number" ||
    !Number.isSafeInteger(values.id) ||
    values.id <= 0
  ) {
    throw new Error("id must be a positive integer reminder ID from list_reminders.");
  }
  if (
    typeof values.remind_at !== "string" ||
    !/(?:Z|[+-]\d{2}:\d{2})$/.test(values.remind_at)
  ) {
    throw new Error(
      "remind_at must be an exact ISO 8601 datetime with a timezone offset.",
    );
  }
  const at = new Date(values.remind_at);
  if (Number.isNaN(at.getTime())) {
    throw new Error("remind_at must be a valid ISO 8601 datetime.");
  }
  if (at.getTime() <= Date.now()) {
    throw new Error(
      "remind_at is in the past. Call get_current_time and choose a future Asia/Kolkata datetime.",
    );
  }

  const before = getReminder(values.id);
  if (!before) {
    throw new Error(`Reminder ${values.id} was not found.`);
  }
  if (before.status !== "pending") {
    throw new Error(`Reminder ${before.id} was not moved: it has already been ${before.status}.`);
  }
  const remindAt = at.toISOString();
  if (before.remind_at === remindAt) {
    return toolOutcome(
      "no_op",
      `${JSON.stringify({ ...details(before, before.remind_at), moved: false, unchanged: true })}\nIt was already set for that time. ${NOT_SHOWN_TO_HIM}`,
    );
  }
  if (!rescheduleReminder(before.id, remindAt)) {
    const current = getReminder(before.id);
    throw new Error(
      current?.status === "pending"
        ? `Reminder ${before.id} was not moved: it is being delivered for ${when(before.remind_at)} right now.`
        : `Reminder ${before.id} was not moved: it has just been ${current?.status ?? "removed"}.`,
    );
  }
  const after = getReminder(before.id)!;
  console.log(`Reminder ${after.id}: moved from ${before.remind_at} to ${after.remind_at}`);
  return toolOutcome(
    "ok",
    `${JSON.stringify({ ...details(after, before.remind_at), moved: true })}\n${NOT_SHOWN_TO_HIM}`,
  );
}
