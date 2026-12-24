import { getBill, type ReminderRecord } from "./db.js";

const TIME_ZONE = "Asia/Kolkata";
const ONE_DAY_MS = 24 * 60 * 60 * 1_000;

/** The days, relative to a bill's due date, on which its notices go out at 9:00 am IST. */
export const BILL_REMINDER_OFFSETS = [-3, -1, 0] as const;

/** Whole days from the reminder's date in Asia/Kolkata to the due date; null when either can't be read. */
function daysBeforeDue(remindAt: string, dueDate: string): number | null {
  const at = new Date(remindAt);
  const due = Date.parse(`${dueDate}T00:00:00Z`);
  if (Number.isNaN(at.getTime()) || Number.isNaN(due)) return null;
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);
  return Math.round((due - Date.parse(`${day}T00:00:00Z`)) / ONE_DAY_MS);
}

/**
 * For the model, below the rows list_reminders returns: which bill each pending bill reminder
 * belongs to and how many days before the due date it goes out. A bill's notices share one
 * text, so without this they read as copies of each other. Facts from the stored links only:
 * no text is compared and nothing is judged here. Empty when no listed row has a bill.
 */
export function billReminderContext(reminders: readonly ReminderRecord[]): string {
  const byBill = new Map<number, ReminderRecord[]>();
  for (const reminder of reminders) {
    if (reminder.status !== "pending" || reminder.related_bill_id === null) continue;
    const group = byBill.get(reminder.related_bill_id) ?? [];
    group.push(reminder);
    byBill.set(reminder.related_bill_id, group);
  }
  const lines: string[] = [];
  for (const [billId, group] of byBill) {
    const bill = getBill(billId);
    if (!bill) continue;
    // JSON keeps a biller's name, which comes from an email, on one line of its own.
    lines.push(JSON.stringify({
      bill_id: bill.id,
      biller: bill.biller,
      due_date: bill.due_date,
      bill_status: bill.status,
      ...(bill.suspected_duplicate_of !== null ? { suspected_duplicate_of_bill: bill.suspected_duplicate_of } : {}),
      reminders: group.map((reminder) => ({
        id: reminder.id,
        days_before_due: daysBeforeDue(reminder.remind_at, bill.due_date),
      })),
    }));
  }
  if (lines.length === 0) return "";
  const schedule = BILL_REMINDER_OFFSETS.map((offset) => Math.abs(offset)).join(", ");
  return [
    `Bills behind the pending bill reminders above. Each bill gets advance notices by design, ${schedule} days before its due date (0 is the due date), so reminders of one bill_id with different days_before_due are not duplicates:`,
    ...lines,
  ].join("\n");
}
