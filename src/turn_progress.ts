import { InlineKeyboard, type Api } from "grammy";
import type { Update } from "grammy/types";
import { getSetting, setSetting } from "./db.js";
import { outsideExecutionBudget } from "./execution_budget.js";
import { outsideInboxUpdate } from "./telegram_inbox.js";
import { requestStop, type TurnControl } from "./turn_stop.js";

/**
 * A turn that takes a while says so in one small message with a Stop button, removed when the
 * turn ends. Its words are written by code from the turn's own state: which agents are at work,
 * and whether he pressed Stop. The answer itself is always the model's, sent as its own message.
 */
const SHOW_AFTER_MS = 10_000;
const REFRESH_MS = 5_000;
const STOP_PREFIX = "turn:stop:";
/** The message on screen, so that one left by a restart is taken away at the next start. */
const LEFT_SETTING = "turn_progress_message";

function listed(names: readonly string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function progressText(control: TurnControl): string {
  if (control.controller.signal.aborted) {
    return "Stopping. Anything already being sent or saved will finish, and I'll tell you where it got to.";
  }
  const agents = [...new Set(control.working.values())];
  return agents.length > 0 ? `Still working on this. At work now: ${listed(agents)}.` : "Still working on this.";
}

/** Shows the message once the turn has run for a while. The returned function takes it away. */
export function showTurnProgress(api: Api, chatId: number, control: TurnControl): () => void {
  let messageId: number | undefined;
  let shown = "";
  let ended = false;
  let last: Promise<void> = Promise.resolve();
  const inOrder = (step: () => Promise<void>): void => {
    last = last.then(step).catch((error: unknown) => {
      console.error(`Turn progress message failed (${error instanceof Error ? error.name : "UnknownError"}).`);
    });
  };
  const refresh = (): void => inOrder(async () => {
    const text = progressText(control);
    if (ended || text === shown) {
      return;
    }
    const reply_markup = control.controller.signal.aborted
      ? new InlineKeyboard()
      : new InlineKeyboard().text("Stop", `${STOP_PREFIX}${control.id}`);
    if (messageId === undefined) {
      messageId = (await api.sendMessage(chatId, text, { reply_markup, disable_notification: true })).message_id;
      setSetting(LEFT_SETTING, `${chatId}:${messageId}`);
    } else {
      await api.editMessageText(chatId, messageId, text, { reply_markup });
    }
    shown = text;
  });
  // Not part of the turn's own delivery or its Stop: it must show while either is under way.
  return outsideExecutionBudget(() => outsideInboxUpdate(() => {
    let repeat: NodeJS.Timeout | undefined;
    const first = setTimeout(() => {
      refresh();
      repeat = setInterval(refresh, REFRESH_MS);
    }, SHOW_AFTER_MS);
    const onStop = (): void => {
      if (messageId !== undefined) refresh();
    };
    control.controller.signal.addEventListener("abort", onStop, { once: true });
    return () => outsideExecutionBudget(() => outsideInboxUpdate(() => {
      ended = true;
      clearTimeout(first);
      clearInterval(repeat);
      control.controller.signal.removeEventListener("abort", onStop);
      inOrder(async () => {
        if (messageId !== undefined) await takeAway(api, chatId, messageId);
      });
    }));
  }));
}

async function takeAway(api: Api, chatId: number, messageId: number): Promise<void> {
  setSetting(LEFT_SETTING, "");
  await api.deleteMessage(chatId, messageId);
}

/** A progress message whose turn ended with the process: nothing is running for it any more. */
export async function clearLeftProgress(api: Api): Promise<void> {
  const [chatId, messageId] = (getSetting(LEFT_SETTING) ?? "").split(":").map(Number);
  if (chatId && messageId) {
    await takeAway(api, chatId, messageId).catch((error: unknown) => {
      console.error(`Leftover progress message not removed (${error instanceof Error ? error.name : "UnknownError"}).`);
    });
  }
}

/** Stop taps already dealt with: while the inbox is full Telegram gives the same ones again. */
const answered = new Set<string>();

/**
 * A tap on Stop, acted on the moment it arrives: messages wait for the running turn to end, so
 * this one can't wait its turn with them. True when the update was one, and so is dealt with.
 */
export function handleStopTap(api: Api, update: Update, ownerId: number): boolean {
  const tap = update.callback_query;
  if (!tap?.data?.startsWith(STOP_PREFIX) || tap.from.id !== ownerId) {
    return false;
  }
  if (answered.has(tap.id)) {
    return true;
  }
  if (answered.size >= 200) answered.clear();
  answered.add(tap.id);
  const stopping = requestStop(Number(tap.data.slice(STOP_PREFIX.length)));
  console.log(`Stop tapped: turn=${tap.data.slice(STOP_PREFIX.length)} ${stopping ? "stopping" : "already ended"}`);
  void (async () => {
    await api.answerCallbackQuery(tap.id, { text: stopping ? "Stopping." : "That had already finished." });
    if (!stopping && tap.message) await takeAway(api, tap.message.chat.id, tap.message.message_id);
  })().catch((error: unknown) => {
    console.error(`Stop tap answer failed (${error instanceof Error ? error.name : "UnknownError"}).`);
  });
  return true;
}
