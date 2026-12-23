import { postScheduledNotice } from "./telegram_notice.js";
import { refreshIgnoreRules, reminderIsIgnored } from "./ignore.js";
import { runTrackedJob } from "./scheduler.js";
import { checkExecution } from "./execution_budget.js";
import { InlineKeyboard, type Api, type Context } from "grammy";
import { config } from "./config.js";
import {
  cancelPendingRemindersForBill,
  cancelPendingRemindersForTask,
  createReminder,
  db,
  getDueReminders,
  getReminder,
  markTaskDone,
  reminderNoticeIdentity,
  transitionBillStatus,
  transitionReminderStatus,
  type ReminderRecord,
} from "./db.js";

const TIME_ZONE = "Asia/Kolkata";
const ONE_DAY_MS = 24 * 60 * 60 * 1_000;
const activeButtons = new Set<number>();
const missedAtStartup = new Set<number>();
let processingDueReminders = false;

function reminderKeyboard(id: number): InlineKeyboard {
  return new InlineKeyboard()
    .text("Done", `reminder:done:${id}`)
    .text("Snooze 1h", `reminder:snooze:${id}`)
    .text("Tomorrow 9am", `reminder:tomorrow:${id}`);
}

function formatKolkataDateTime(date: Date): string {
  return new Intl.DateTimeFormat("en-IN", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: TIME_ZONE,
  }).format(date);
}

function kolkataWeekday(date: Date): number {
  const name = new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    timeZone: TIME_ZONE,
  }).format(date);
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(name);
}

function nextOccurrence(
  reminder: ReminderRecord,
  now: Date,
): string | undefined {
  if (reminder.recurrence === "none") {
    return undefined;
  }

  let candidate = new Date(reminder.remind_at);
  const increment =
    reminder.recurrence === "weekly" ? 7 * ONE_DAY_MS : ONE_DAY_MS;

  do {
    candidate = new Date(candidate.getTime() + increment);
  } while (
    candidate.getTime() <= now.getTime() ||
    (reminder.recurrence === "weekdays" &&
      (kolkataWeekday(candidate) === 0 || kolkataWeekday(candidate) === 6))
  );

  return candidate.toISOString();
}

function tomorrowAtNineInKolkata(now: Date): Date {
  const parts = new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    timeZone: TIME_ZONE,
  }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((value) => value.type === type)?.value);

  // Asia/Kolkata is UTC+05:30, so 09:00 there is 03:30 UTC.
  return new Date(
    Date.UTC(part("year"), part("month") - 1, part("day") + 1, 3, 30),
  );
}

function shortReminderText(text: string): string {
  const characters = Array.from(text);
  return characters.length <= 3_500
    ? text
    : `${characters.slice(0, 3_499).join("")}…`;
}

async function deliverReminder(
  api: Api,
  reminder: ReminderRecord,
  missedWhileOffline: boolean,
): Promise<void> {
  const current = getReminder(reminder.id);
  // A reminder moved since the due scan read it (move_reminder) goes at its new time, not
  // this one. Nothing awaits between this check and the notice claim below, so a move can't
  // land in between; once the claim is taken, rescheduleReminder refuses.
  if (
    !current ||
    current.status !== "pending" ||
    current.remind_at !== reminder.remind_at ||
    reminderIsIgnored(current)
  ) {
    return;
  }
  const heading = missedWhileOffline
    ? "⏰ Reminder (missed while offline)"
    : "⏰ Reminder";
  const message = `${heading}\n\n${shortReminderText(reminder.text)}\n\n${formatKolkataDateTime(
    new Date(reminder.remind_at),
  )} (${reminder.tag})`;

  const posted = await postScheduledNotice(reminderNoticeIdentity(reminder.id), () => api.sendMessage(config.ownerTelegramId, message, {
    reply_markup: reminderKeyboard(reminder.id),
  }));
  if (!posted) return;

  db.transaction(() => {
    if (!transitionReminderStatus(reminder.id, "pending", "sent")) return;
    const nextAt = nextOccurrence(reminder, new Date());
    if (nextAt) createReminder(reminder.text, reminder.tag, nextAt, reminder.recurrence, { seriesId: reminder.series_id });
  }).immediate();
}

async function processDue(
  api: Api,
): Promise<void> {
  if (processingDueReminders) {
    return;
  }
  processingDueReminders = true;

  try {
    const now = new Date();
    refreshIgnoreRules(now);
    const reminders = getDueReminders(now.toISOString()).filter(
      (reminder) => !reminderIsIgnored(reminder),
    );
    for (const reminder of reminders) {
      checkExecution();
      try {
        await deliverReminder(api, reminder, missedAtStartup.has(reminder.id));
        missedAtStartup.delete(reminder.id);
      } catch (error) {
        const errorType = error instanceof Error ? error.name : "UnknownError";
        console.error(
          `Reminder ${reminder.id}: delivery failed (${errorType}); status remains pending`,
        );
      }
    }
  } finally {
    processingDueReminders = false;
  }
}

export async function registerReminderScheduler(
  api: Api,
  waitForStartupScan = true,
): Promise<NodeJS.Timeout> {
  const started = new Date();
  refreshIgnoreRules(started);
  for (const reminder of getDueReminders(started.toISOString())) {
    missedAtStartup.add(reminder.id);
  }
  const scan = () => runTrackedJob("reminders", () => processDue(api));
  const first = scan();
  if (waitForStartupScan) await first;
  const interval = setInterval(() => {
    // Reminders are due now: they go ahead of agent and background work.
    void scan();
  }, 60_000);
  console.log(`Reminder scheduler registered (every minute, ${TIME_ZONE}).`);
  return interval;
}

function callbackMessageText(ctx: Context): string {
  const text = ctx.callbackQuery?.message?.text;
  return typeof text === "string" ? text : "⏰ Reminder";
}

async function editHandledMessage(
  ctx: Context,
  statusLine: string,
): Promise<void> {
  await ctx.editMessageText(`${callbackMessageText(ctx)}\n\n${statusLine}`, {
    reply_markup: { inline_keyboard: [] },
  });
}

export async function handleReminderCallback(
  ctx: Context,
  operation: "done" | "snooze" | "tomorrow",
  reminderId: number,
): Promise<void> {
  if (activeButtons.has(reminderId)) {
    await ctx.answerCallbackQuery("Already processing.");
    return;
  }
  const reminder = getReminder(reminderId);
  if (!reminder || reminder.status !== "sent") {
    await ctx.answerCallbackQuery("This reminder is no longer available.");
    return;
  }

  activeButtons.add(reminderId);
  try {
    await ctx.answerCallbackQuery();

    checkExecution();
    // The claim and domain changes commit together. A lost edit acknowledgement
    // or a second tap after a process restart cannot create another reminder.
    const statusLine = db.transaction(() => {
      const claimed = db.prepare("UPDATE reminders SET button_action=? WHERE id=? AND status='sent' AND button_action IS NULL").run(operation, reminderId);
      if (!claimed.changes) return undefined;
      if (operation === "done") {
        if (reminder.related_task_id !== null) {
          markTaskDone(reminder.related_task_id);
          cancelPendingRemindersForTask(reminder.related_task_id);
        }
        if (reminder.related_bill_id !== null) {
          transitionBillStatus(reminder.related_bill_id, "upcoming", "paid");
          cancelPendingRemindersForBill(reminder.related_bill_id);
        }
        return "Done";
      }
      const at = operation === "snooze" ? new Date(Date.now() + 3600000) : tomorrowAtNineInKolkata(new Date());
      createReminder(reminder.text, reminder.tag, at.toISOString(), "none");
      return `${operation === "snooze" ? "Snoozed" : "Rescheduled"} until ${formatKolkataDateTime(at)}`;
    }).immediate();
    if (statusLine) await editHandledMessage(ctx, statusLine);
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(
      `Reminder ${reminderId}: button ${operation} failed (${errorType})`,
    );
    try {
      await ctx.answerCallbackQuery("Something broke. Please try again.");
    } catch {
      // The first callback acknowledgement may already have succeeded.
    }
  } finally {
    activeButtons.delete(reminderId);
  }
}
