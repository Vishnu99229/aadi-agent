import { InlineKeyboard, type Context } from "grammy";
import type { CardButton } from "./agents/helpers.js";
import { splitForTelegram } from "./telegram_io.js";
import { sendPresented, type Presentation } from "./receipt_delivery.js";
import { assertTestSeam } from "./test_seam.js";
import { OWNER_TOOLS_OFFERED } from "./customer_mode.js";

/**
 * Aadi's own panels, reports and settings, reached by what the owner asks for in his own
 * words (show_panel, change_setting and the other tools that replaced the Telegram
 * slash commands). bot.ts owns the Telegram rendering and registers it here at start,
 * so the tools need no import of bot.ts. Each one posts into the owner chat of the turn
 * being answered (owner_chat.ts) and only there.
 */
const ALL_PANELS = [
  "menu",
  "settings",
  "model_settings",
  "ignored_items",
  "outbox",
  "scheduled_emails",
  "sequences",
  "upcoming_bills",
  "open_tasks",
  "recent_builds",
  "jobs",
  "meetings",
  "agent_report_day",
  "agent_report_week",
  "agent_recommendations",
  "cost",
  "health",
  "memories",
  "morning_brief",
  "weekly_review",
  "next_meeting_brief",
  "accounts",
  "greeting",
] as const;

export type PanelName = (typeof ALL_PANELS)[number];

/** Models, builds and what the providers cost. */
const OWNER_PANELS: ReadonlySet<PanelName> = new Set<PanelName>([
  "model_settings", "recent_builds", "agent_report_day", "agent_report_week", "agent_recommendations", "cost",
]);

export const PANELS: readonly PanelName[] = ALL_PANELS.filter((panel) => OWNER_TOOLS_OFFERED || !OWNER_PANELS.has(panel));

export interface OwnerSurface {
  panels: Record<PanelName, (ctx: Context) => Promise<void>>;
  setVoiceReplies(ctx: Context, on: boolean): Promise<void>;
  setReplyKeyboard(ctx: Context, on: boolean): Promise<void>;
  fileMeetingNotes(ctx: Context, notes: string): Promise<void>;
  sendBackup(ctx: Context): Promise<string>;
  /** Shows a confirm card; only his tap clears the conversation history. */
  askClearHistory(ctx: Context): Promise<void>;
}

let surface: OwnerSurface | undefined;

export function registerOwnerSurface(value: OwnerSurface): void {
  surface = value;
}

export function ownerSurface(): OwnerSurface | undefined {
  return surface;
}

/** Test seam: a stand-in surface that records what was shown. */
export function setOwnerSurfaceForTests(value: OwnerSurface | undefined): void {
  assertTestSeam("setOwnerSurfaceForTests");
  surface = value;
}

export function keyboardFrom(rows: readonly CardButton[][]): InlineKeyboard | undefined {
  if (rows.length === 0) {
    return undefined;
  }
  const keyboard = new InlineKeyboard();
  for (const row of rows) {
    for (const button of row) {
      keyboard.text(button.text, button.data);
    }
    keyboard.row();
  }
  return keyboard;
}

/** A card: its text, with its buttons on the last part. With a presentation of exactly
 *  this text, its receipt spans are formatted (receipt_delivery.ts). */
export async function replyWithButtonsIn(ctx: Context, text: string, rows: readonly CardButton[][], presentation?: Presentation): Promise<void> {
  const keyboard = keyboardFrom(rows);
  if (presentation && presentation.text === text) {
    await sendPresented(
      (chunk, entities, last) => ctx.reply(chunk, { ...(last && keyboard ? { reply_markup: keyboard } : {}), ...(entities ? { entities } : {}) }),
      presentation,
      { surface: "message", chatId: ctx.chat?.id },
    );
    return;
  }
  const chunks = splitForTelegram(text);
  for (let index = 0; index < chunks.length; index += 1) {
    const last = index === chunks.length - 1;
    await ctx.reply(chunks[index]!, last && keyboard ? { reply_markup: keyboard } : {});
  }
}
