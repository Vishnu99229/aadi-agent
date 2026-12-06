import { transport, DeliveryUncertain, pollTransportMs } from "./telegram_transport.js";
import { postRecordedNotice } from "./telegram_notice.js";
import { repliedToSentEmail } from "./sent_email_reference.js";
import { queueReply } from "./telegram_inbox.js";
import { executionBudget } from "./execution_budget.js";
import { trace, withCorrelation } from "./execution_trace.js";
import { Bot, InlineKeyboard, Keyboard, type Api, type Context } from "grammy";
// Aliased: the orchestrator exports a different runOwnerTurn (the model turn), imported below.
import { isShuttingDown, runOwnerTurn as runTrackedTurn } from "./lifecycle.js";
import { inTestRun } from "./test_seam.js";
import { isDraftCardOnly } from "./draft_confirm.js";
import { defaultToolNames, runAgent, type RunReport } from "./agent.js";
import { issueGrant, revokeGrant } from "./agents/auth.js";
import { listWorkflows } from "./agents/store.js";
import type { CardButton } from "./agents/helpers.js";
import {
  answerContactQuestion,
  contactQuestionAsked,
  contactQuestionMark,
  dropContactQuestion,
  hasOpenContactQuestion,
  pickContactOption,
  type ContactAnswer,
} from "./contact_questions.js";
import { runCapability, runOwnerTurn, tryDirectAnswer, type Route } from "./agents/orchestrator.js";
import { parseSettingPhrase } from "./settings_logic.js";
import {
  applyOwnerContextTurn,
  pendingMeetingRemoval,
  continuePendingAction,
  focusSelectedDraft,
  getPendingAction,
  lastEmailReference,
  reconcileOpenEmail,
  savePendingAction,
} from "./action_context.js";
import { bindPhotoForTurn, bindRepliedMessageForTurn, recordOwnerTypedEmailAddresses, repliedDraftForTurn } from "./email_references.js";
import { attendeesForEmailDraft, attendeesForNewMeeting, bookedMeetingNamed, noteCalendarReference } from "./owner_calendar.js";
import { noteRepliedPeople } from "./recipient_facts.js";
import { closedDraftMiss, draftReadMiss, linkedDraftWriteInProgress, publishReadyDraft, tryReviseLinkedDraft } from "./context_draft.js";
import { routeMiss, type PreRouteResult } from "./pre_route.js";
import {
  currentEmailTurn, EmailOperationError, newEmailTurn, noteEmailNotice, outcomeShownByCard, renderEmailOutcomes,
  turnMayHaveChanged, withEmailTurn,
} from "./email_outcomes.js";
import { parseAddressList } from "./address_list.js";
import { toolOwnership } from "./agents/registry.js";
import { draftUpdateNotice, handler as updateDraft } from "./tools/update_draft.js";
import { recordingOwnerTurn, recordOwnerTurn } from "./conversation_record.js";
import { bookPendingMeetingAt, handleCommandSendCallback } from "./command_email.js";
import { handleScheduledSendCallback, handleScheduledSendsCommand } from "./scheduled_sends.js";
import { FORWARDED_TOOLS } from "./tools/index.js";
import { handleSequenceCallback, handleSequenceCommand } from "./sequences.js";
import {
  handleSequencesCommand,
  handleSequenceStopCallback,
  sequencesPanel,
} from "./sequence_runner.js";
import { reactToSimpleGratitude } from "./gratitude.js";
import {
  createReactionSession,
  startContextualReaction,
  type ReactionSession,
} from "./contextual_react.js";
import { findAccountByName } from "./account_logic.js";
import { decodedAccounts } from "./accounts.js";
import type { ModelTask } from "./agent.js";
import { JOB, NoModelError } from "./model_settings.js";
import {
  consumeDraftEdit,
  hasPendingDraftEdit,
  readDraftSnapshot,
  selectedDraftEditInstruction,
  handleApprovalCallback,
  type SendConfirmation,
} from "./approvals.js";
import { sendMorningBrief } from "./brief.js";
import { config } from "./config.js";
import {
  allowInboundCommands,
  isForwardedMessage,
  ownerOnly,
  wrapForwardedContent,
} from "./security/owner_lock.js";
import {
  getRecentMessages,
  isMeetingNotification,
  telegramMessageParticipants,
  claimTelegramMessage,
  clearMessages,
  getMeetingBrief,
  getSetting,
  pruneProcessedMessages,
  saveMessage,
  setSetting,
} from "./db.js";
import { answerPendingIgnore } from "./ignore_pending.js";
import { formatCostReport } from "./usage.js";
import { handler as listBills } from "./tools/list_bills.js";
import { handler as ignoreItem } from "./tools/ignore_item.js";
import { handler as listTasks } from "./tools/list_tasks.js";
import {
  handleBillCallback,
  handleBillDuplicateCallback,
} from "./bills.js";
import { handlePromiseDuplicateCallback } from "./promises.js";
import { handleModelSettingsCallback, handleTypedModelInput, sendModelSettingsPanel } from "./model_settings_panel.js";
import {
  handleIgnorePanelCallback,
  sendIgnoredItemsPanel,
} from "./ignore_panel.js";
import { formatAgentsReport } from "./metrics.js";
import { runWithPriority } from "./governor.js";
import { noteOwnerMessage, noteRetryTap } from "./feedback.js";
import { computeRecommendations, decideRecommendation, formatRecommendations } from "./models/evaluation.js";
import { resolveAgentModel } from "./models/agent_models.js";
import { modelLabel } from "./models/registry.js";
import {
  consumeBuildFollowup,
  formatRecentBuilds,
  handleBuildCallback,
  handleBuildVoice,
  notSetupMessage,
  promptBuild,
  sendBuildsPanel,
  submitBuildFollowup,
} from "./builds.js";
import { isBuildConfigured } from "./build_logic.js";
import { handleDateWishCallback } from "./important_dates.js";
import { sendWeeklyReview } from "./weekly.js";
import { handleReminderCallback } from "./reminders.js";
import {
  documentFailureReply,
  IMAGE_READ_ERROR,
  handleDocumentCallback,
  ingestDocumentBytes,
  ingestDocumentText,
  processIncomingDocument,
  processIncomingPhoto,
} from "./documents.js";
import {
  allDriveFileIds,
  fetchDriveFile,
  hasDriveLink,
} from "./google/drive.js";
import { deliverWrapUp, handleNoteCallback } from "./notes.js";
import { START_GREETING } from "./start_greeting.js";
import {
  nudgeJobWorker,
  handleJobChatCommand,
  jobsListText,
  tryStartBigJob,
} from "./job_worker.js";
import { isWrapUpText, stripWrapUpPrefix } from "./wrapup_triggers.js";
import { transcribeTelegramVoice } from "./voice.js";
import {
  deliverVoiceTurn,
  setVoiceRepliesEnabled,
  voiceRepliesEnabled,
  wantsItInWriting,
} from "./voice_reply.js";
import { collectVoiceCards, postCard, type VoiceCard } from "./voice_cards.js";
import {
  consumePendingMeetingWrapUp,
  formatWrapUpPrefill,
  handleMeetingCallback,
  markMeetingWrapped,
  sendNextMeetingBrief,
} from "./meetings.js";
import { handleAccountUpdateCallback } from "./accounts.js";
import { sendDatabaseBackup } from "./backup.js";
import { handleAttachmentAlertCallback } from "./attachment_alerts.js";
import { formatHealthReport } from "./scheduler.js";
import {
  formatMeetingsReport,
  handleMeetingBookCallback,
  tryHandleMeetingChat,
} from "./meeting_book.js";
import { meetingFromBrief } from "./mom.js";
import {
  captureFromUserMessage,
  handleForgetAllCallback,
  handleMemoryAccountCallback,
  handleMemoryConfirmCallback,
  handleMemoryForgetCallback,
  handleMemoryReminderCallback,
  sendMemoryList,
} from "./memory.js";
import { ranMemoryTool } from "./memory_logic.js";
import { quotedMessageText, withQuotedContext } from "./reply_context.js";
import {
  installCaptionEditFallback,
  installOutgoingTextGuard,
  redactBotToken,
  safeErrorText,
  splitForTelegram,
} from "./telegram_io.js";
import { FORMAT_PROBLEM_TEXT, isRawPayload } from "./raw_text_guard.js";
import {
  attachRetryText,
  beginTurn,
  closeTurn,
  failureCause,
  formatTurnFailure,
  markTurnForwarded,
  retryKeyboard,
  retryTextFor,
  turnWasForwarded,
  settleChatWork,
  turnTimeoutMs,
  type TurnFailureCause,
  type TurnGate,
} from "./turns.js";

const TYPING_REFRESH_MS = 4_000;

/** Tests only (in-memory database): a local fake of the Telegram Bot API. */
function testTelegramApiRoot(): string | undefined {
  return inTestRun() ? process.env.AADI_TEST_TELEGRAM_API_ROOT?.trim() || undefined : undefined;
}

const testApiRoot = testTelegramApiRoot();
export const bot = new Bot(config.telegramBotToken, { client: { apiRoot: testApiRoot, timeoutSeconds: pollTransportMs / 1000 } });
bot.api.config.use(transport);
installCaptionEditFallback(bot.api);
installOutgoingTextGuard(bot.api);

// Intake stops claiming durable rows on shutdown. An admitted turn may finish
// under the existing lifecycle gate. Standalone middleware callers use this guard too.
bot.use(async (ctx, next) => {
  if (isShuttingDown()) {
    console.log(`Shutdown: not starting a turn for update ${ctx.update.update_id}.`);
    return;
  }
  await withCorrelation(`telegram:${ctx.update.update_id}`, () => runTrackedTurn(() => next()));
});

bot.use(ownerOnly(config.ownerTelegramId));

// Vishnu's messages run first in the global scheduler; his taps on cards next.
// Everything a turn starts (model calls, tools, workflows) inherits it.
bot.use((ctx, next) => runWithPriority(ctx.callbackQuery ? "continuation" : "foreground", () => next()));

// Telegram re-delivers the last un-acknowledged update after a crash or
// deploy. Without this guard Aadi would process the same message twice and
// send a second reply (sometimes the "still here, what's up?" nudge). Claim
// (chat_id, message_id) atomically before letting any message handler run;
// if the claim fails the duplicate is dropped silently. Callback queries do
// not populate ctx.message, so button taps are not affected.
let lastProcessedPruneAt = 0;
bot.use(async (ctx, next) => {
  const msg = ctx.message;
  if (!msg || !ctx.chat) {
    await next();
    return;
  }
  if (!claimTelegramMessage(ctx.chat.id, msg.message_id)) {
    console.log(
      `Dropping duplicate Telegram message ${ctx.chat.id}/${msg.message_id}.`,
    );
    return;
  }
  const now = Date.now();
  if (now - lastProcessedPruneAt > 10 * 60 * 1000) {
    lastProcessedPruneAt = now;
    try {
      pruneProcessedMessages();
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`Processed-message prune failed (${errorType}).`);
    }
  }
  const ownerText = msg.text ?? msg.caption;
  if (ownerText && allowInboundCommands(msg)) recordOwnerTypedEmailAddresses(ctx.chat.id, ownerText);
  await next();
});

async function sendPlainText(ctx: Context, text: string): Promise<void> {
  // Checked whole, before splitting: a long payload split in chunks is still raw data.
  if (isRawPayload(text)) {
    console.error(`Outgoing text guard: a ${text.trim().length}-char reply was raw data; sent the formatting notice instead.`);
    await ctx.reply(FORMAT_PROBLEM_TEXT);
    return;
  }
  for (const chunk of splitForTelegram(text)) {
    await ctx.reply(chunk);
  }
}

function startTyping(ctx: Context): () => void {
  if (!ctx.chat) {
    return () => undefined;
  }
  const sendTyping = () => {
    void ctx.api.sendChatAction(ctx.chat!.id, "typing").catch(() => undefined);
  };
  sendTyping();
  const interval = setInterval(sendTyping, TYPING_REFRESH_MS);
  return () => clearInterval(interval);
}

async function whileTyping<T>(
  ctx: Context,
  operation: () => Promise<T>,
): Promise<T> {
  const stop = startTyping(ctx);
  try {
    return await operation();
  } finally {
    stop();
  }
}

async function sendTurnFailure(
  ctx: Context,
  gate: TurnGate,
  cause: TurnFailureCause,
  changed: boolean,
): Promise<void> {
  const text = formatTurnFailure(cause, changed);
  try {
    await ctx.reply(text, { reply_markup: retryKeyboard(gate.id) });
  } catch (error) {
    console.error(`Turn failure reply failed: ${safeErrorText(error)}`);
  }
}

async function completeChatReply(
  ctx: Context,
  userText: string,
  work: () => Promise<string>,
  options: {
    forwarded?: boolean;
    retryText?: string;
    retry?: boolean;
    /** Non-forwarded owner voice note: also synthesize a spoken reply. */
    voiceReply?: boolean;
    /** Language detection source (usually the voice transcript). */
    voiceSourceText?: string;
    /** Buttons for a typed reply, read once the work is done. */
    replyButtons?: () => CardButton[][];
  } = {},
): Promise<void> {
  const forwarded = options.forwarded === true;
  const journal = currentEmailTurn() ?? newEmailTurn();
  const gate = beginTurn();
  if (options.retry !== false) attachRetryText(gate, options.retryText ?? userText);
  if (forwarded) {
    markTurnForwarded(gate, true);
  }
  const startedAt = Date.now();
  const stopTyping = startTyping(ctx);
  // A spoken turn keeps the cards its tools make, to put their buttons on the voice note.
  const held = options.voiceReply ? collectVoiceCards() : undefined;
  try {
    trace("response.generate");
    const execute = () => withEmailTurn(journal, () => held ? held.run(work) : work());
    const settled = await settleChatWork(execute, turnTimeoutMs());
    if (settled.status === "timeout" && journal.inFlight > 0) {
      journal.uncertain = true;
      journal.notices.add("An email write was still in progress. Check Gmail or Telegram before any further action.");
    }
    const prose = settled.status === "ok" ? settled.reply : "";
    const reply = renderEmailOutcomes(journal, prose);
    // A tool may finish after the chat deadline, or a voice card may only be
    // acknowledged on delivery. These are new acknowledgements, not retries.
    journal.onLateOutcome = (outcome) => {
      // A card that posts after the reply (a voice turn) announces itself: no line repeats it.
      if (outcomeShownByCard(outcome)) return;
      void postRecordedNotice(() => sendPlainText(ctx, outcome.line)).catch(() => undefined);
    };
    if (settled.status !== "ok" && reply) {
      gate.open = false;
      closeTurn(gate, settled.status === "failed" ? "failed" : settled.status === "timeout" ? "timeout" : "empty", startedAt);
      await sendPlainText(ctx, reply);
      return;
    }
    if (settled.status === "timeout") {
      gate.open = false;
      closeTurn(gate, "timeout", startedAt);
      await sendTurnFailure(ctx, gate, { kind: "timeout" }, turnMayHaveChanged(journal));
      return;
    }
    if (settled.status === "empty") {
      closeTurn(gate, "empty", startedAt);
      await sendTurnFailure(ctx, gate, { kind: "empty" }, turnMayHaveChanged(journal));
      return;
    }
    if (settled.status === "failed") {
      closeTurn(gate, "failed", startedAt, settled.reason);
      await sendTurnFailure(ctx, gate, settled.cause, turnMayHaveChanged(journal));
      return;
    }
    if (!gate.open) {
      closeTurn(gate, "timeout", startedAt);
      return;
    }
    if (isDraftCardOnly(reply)) {
      closeTurn(gate, "ok", startedAt);
      return;
    }
    if (options.voiceReply && ctx.chat) {
      const chatId = ctx.chat.id;
      const cards = held?.close() ?? [];
      try {
        await withEmailTurn(journal, () => deliverVoiceTurn({
          api: ctx.api,
          chatId,
          replyText: reply,
          sourceText: options.voiceSourceText ?? userText,
          cards: journal.uncertain ? cards.filter(card => !card.emailCard) : cards,
          sendText: (text) => sendPlainText(ctx, text),
          postCard: async (card) => {
            if (card.emailCard && journal.uncertain) return;
            try {
              await postCard(ctx.api, chatId, card);
            } catch (error) {
              if (!(error instanceof EmailOperationError)) throw error;
              await sendPlainText(ctx, error.message);
            }
          },
        }));
      } catch (error) {
        const status =
          error instanceof Error ? error.name : "UnknownError";
        console.error(`Voice reply failed: provider=sarvam status=${status}`);
        await sendPlainText(ctx, renderEmailOutcomes(journal, prose));
        await withEmailTurn(journal, () => postUnpostedCards(ctx, cards));
      }
    } else {
      const rows = options.replyButtons?.() ?? [];
      if (rows.length > 0) {
        await replyWithButtons(ctx, reply, rows);
      } else {
        if (ctx.chat && queueReply(ctx.chat.id, isRawPayload(reply) ? FORMAT_PROBLEM_TEXT : reply, gate.id, startedAt)) return;
        await sendPlainText(ctx, reply);
      }
    }
    closeTurn(gate, "ok", startedAt);
  } catch (error) {
    closeTurn(gate, "failed", startedAt);
    throw error;
  } finally {
    // Failed, timed out or empty: any card the turn made still gets shown. One made
    // after a timeout posts the usual way, because the collector is closed.
    await withEmailTurn(journal, () => postUnpostedCards(ctx, held?.close() ?? []));
    stopTyping();
  }
}

async function postUnpostedCards(ctx: Context, cards: readonly VoiceCard[]): Promise<void> {
  if (!ctx.chat) {
    return;
  }
  for (const card of cards) {
    if (card.posted || card.writeUnconfirmed || (card.emailCard && currentEmailTurn()?.uncertain)) {
      continue;
    }
    try {
      await postCard(ctx.api, ctx.chat.id, card);
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`Card post failed (${errorType}).`);
    }
  }
}

/** A short fixed reply, spoken on a spoken turn and typed otherwise. */
async function replyInKind(ctx: Context, text: string, spoken: boolean, sourceText: string): Promise<void> {
  if (!spoken || !ctx.chat) {
    await ctx.reply(text);
    return;
  }
  const chatId = ctx.chat.id;
  await deliverVoiceTurn({
    api: ctx.api,
    chatId,
    replyText: text,
    sourceText,
    sendText: (fallback) => sendPlainText(ctx, fallback),
    postCard: (card) => postCard(ctx.api, chatId, card),
  });
}

/** One path for every forwarded update: labelled text, no send confirmation, read and draft tools only. */
async function handleForwardedContent(ctx: Context, content: string): Promise<void> {
  const wrapped = wrapForwardedContent(content);
  await completeChatReply(
    ctx,
    wrapped,
    () =>
      runAgent(wrapped, {
        toolNames: FORWARDED_TOOLS,
        sendConfirmation: undefined,
        guardText: wrapped,
        // Aadi reads it and talks to Vishnu about it, so Aadi's own model answers.
        modelAgent: "aadi",
      }),
    { forwarded: true, retryText: content },
  );
}

function shortError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return (
    redactBotToken(message).replace(/\s+/g, " ").trim().slice(0, 180) ||
    "Unknown error"
  );
}

const KEYBOARD_SETTING = "reply_keyboard";
const QUICK_ACTIONS = ["Menu", "Brief", "Sequences", "Tasks"] as const;
/** Bumped when the reply keyboard's buttons change, so the new one is sent once. */
const KEYBOARD_LAYOUT_SETTING = "reply_keyboard_layout";
const KEYBOARD_LAYOUT = "sequences-v1";

function replyKeyboardOn(): boolean {
  return getSetting(KEYBOARD_SETTING) === "on";
}

function replyKeyboard(): Keyboard {
  const keyboard = new Keyboard()
    .text("Menu")
    .text("Brief")
    .text("Sequences")
    .text("Tasks");
  keyboard.resize_keyboard = true;
  keyboard.is_persistent = true;
  return keyboard;
}

function menuKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("Agent models", "menu:model")
    .row()
    .text("Morning brief", "menu:brief")
    .row()
    .text("Sequences", "menu:sequences")
    .row()
    .text("Outbox", "menu:outbox")
    .text("Settings", "menu:settings")
    .row()
    .text("Upcoming bills", "menu:bills")
    .row()
    .text("Open tasks", "menu:tasks")
    .row()
    .text(
      replyKeyboardOn() ? "Hide keyboard" : "Show keyboard",
      "menu:keyboard",
    );
}

function menuCaption(): string {
  // Aadi talks to Vishnu on the model set for Aadi in Settings → Models.
  const now = resolveAgentModel("aadi").models[0];
  return `Aadi — talks on ${modelLabel(now)}.`;
}

function isAccountOrMeetingQuestion(text: string): boolean {
  if (findAccountByName(decodedAccounts(), text).length > 0) {
    return true;
  }
  return /\b(account status|where are we with|meeting brief)\b/i.test(text);
}

async function sendMenu(ctx: Context): Promise<void> {
  await ctx.reply(menuCaption(), { reply_markup: menuKeyboard() });
}

/** The /sequences panel from his own menu button. */
async function sendSequencesPanel(ctx: Context): Promise<void> {
  const panel = sequencesPanel();
  await ctx.reply(panel.text, panel.keyboard ? { reply_markup: panel.keyboard } : {});
}

/** Sends the reply keyboard again once after its buttons change, since Telegram
 *  keeps showing the old one until a new one arrives. Only when it's switched on. */
export async function refreshReplyKeyboardOnce(api: Api): Promise<boolean> {
  if (!replyKeyboardOn() || getSetting(KEYBOARD_LAYOUT_SETTING) === KEYBOARD_LAYOUT) {
    return false;
  }
  await api.sendMessage(config.ownerTelegramId, "Your keyboard now has Sequences in place of Waiting on.", {
    reply_markup: replyKeyboard(),
  });
  setSetting(KEYBOARD_LAYOUT_SETTING, KEYBOARD_LAYOUT);
  return true;
}

function formatBills(raw: string, heading: string): string {
  if (raw === "No matching bills.") {
    return `${heading}\nNone`;
  }
  try {
    const rows = JSON.parse(raw) as Array<{
      id: number;
      biller: string;
      amount: number | null;
      currency: string;
      due_date: string;
      status: string;
    }>;
    if (!Array.isArray(rows) || rows.length === 0) {
      return `${heading}\nNone`;
    }
    const lines = rows.map((row) => {
      const amount =
        row.amount === null ? "amount unknown" : `${row.currency} ${row.amount}`;
      return `#${row.id} ${row.biller} — ${amount} — due ${row.due_date}`;
    });
    return `${heading}\n${lines.join("\n")}`;
  } catch {
    return `${heading}\nNone`;
  }
}

async function sendUpcomingBills(ctx: Context): Promise<void> {
  const upcoming = formatBills(listBills({ filter: "upcoming" }), "Upcoming");
  const overdue = formatBills(listBills({ filter: "overdue" }), "Overdue");
  await sendPlainText(ctx, `${upcoming}\n\n${overdue}`);
}

async function sendOpenTasks(ctx: Context): Promise<void> {
  await sendPlainText(ctx, listTasks({ status: "open" }));
}

async function setReplyKeyboard(ctx: Context, on: boolean): Promise<void> {
  setSetting(KEYBOARD_SETTING, on ? "on" : "off");
  if (on) {
    setSetting(KEYBOARD_LAYOUT_SETTING, KEYBOARD_LAYOUT);
    await ctx.reply("Keyboard on.", { reply_markup: replyKeyboard() });
    return;
  }
  await ctx.reply("Keyboard hidden.", {
    reply_markup: { remove_keyboard: true },
  });
}

function keyboardFrom(rows: CardButton[][]): InlineKeyboard | undefined {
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

/** A card an agent produced: its text, with its buttons when it has any. */
async function replyWithButtons(ctx: Context, text: string, rows: CardButton[][]): Promise<void> {
  const keyboard = keyboardFrom(rows);
  const chunks = splitForTelegram(text);
  for (let index = 0; index < chunks.length; index += 1) {
    const last = index === chunks.length - 1;
    await ctx.reply(chunks[index]!, last && keyboard ? { reply_markup: keyboard } : {});
  }
}

/** A slash command carried out by the agent that owns it. */
async function replyFromAgent(
  ctx: Context,
  agentId: string,
  capability: string,
  input: Record<string, unknown> = {},
): Promise<void> {
  const answer = await whileTyping(ctx, () =>
    runCapability({ agentId, capability, input, origin: "command", chatId: ctx.chat?.id }),
  );
  await replyWithButtons(ctx, answer.text, answer.buttons);
}

function settingsKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("Models", "settings:models")
    .row()
    .text("Ignored items", "settings:ignored")
    .row()
    .text(`Voice replies: ${voiceRepliesEnabled() ? "on" : "off"}`, "settings:voice")
    .row()
    .text(`Keyboard: ${replyKeyboardOn() ? "shown" : "hidden"}`, "settings:keyboard");
}

function settingsCaption(): string {
  return `Settings\n${menuCaption()}\nVoice replies after your voice notes: ${voiceRepliesEnabled() ? "on" : "off"}.\nQuick-action keyboard: ${replyKeyboardOn() ? "shown" : "hidden"}.`;
}

async function sendSettingsPanel(ctx: Context): Promise<void> {
  await ctx.reply(settingsCaption(), { reply_markup: settingsKeyboard() });
}

async function setVoiceReplies(ctx: Context, on: boolean): Promise<void> {
  setVoiceRepliesEnabled(on);
  await ctx.reply(
    on ? "Voice replies on. I'll speak after your voice notes." : "Voice replies off. Text only after voice notes.",
  );
}

/** Big jobs, code builds and delegated agent work, in one list. */
function unifiedJobsText(): string {
  const workflows = listWorkflows({ origins: ["delegate", "a2a"], limit: 8 });
  const agentLines =
    workflows.length === 0
      ? "None"
      : workflows.map((row) => `${row.state} — ${row.title.replace(/\s+/g, " ").slice(0, 70)}`).join("\n");
  return [
    "Big jobs",
    jobsListText(),
    "",
    "Code builds",
    isBuildConfigured(config.cursorApiKey, config.githubToken) ? formatRecentBuilds() : "Build isn't set up.",
    "",
    "Agent workflows",
    agentLines,
  ].join("\n");
}

async function sendNextMeeting(ctx: Context): Promise<void> {
  try {
    const text = await whileTyping(ctx, () => sendNextMeetingBrief(ctx.api));
    await sendPlainText(ctx, text);
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Next meeting brief failed (${errorType}).`);
    await ctx.reply(`Something broke: ${shortError(error)}`);
  }
}

async function sendWrapUp(ctx: Context, text: string, usage: string): Promise<void> {
  if (!text) {
    await ctx.reply(usage);
    return;
  }
  try {
    await whileTyping(ctx, () => deliverWrapUp(ctx, text));
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Wrap-up failed (${errorType}).`);
    await ctx.reply(`Something broke: ${shortError(error)}`);
  }
}

function commandArgument(ctx: Context, command: string): string {
  return (ctx.message?.text ?? "").replace(new RegExp(`^/${command}(?:@\\w+)?\\s*`, "i"), "").trim();
}

bot.command("start", async (ctx) => {
  await ctx.reply(START_GREETING);
});

bot.command("reset", async (ctx) => {
  clearMessages();
  await ctx.reply("Conversation history cleared.");
});

bot.command("memory", async (ctx) => {
  try {
    await sendMemoryList(ctx);
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Memory list failed (${errorType}).`);
    await ctx.reply(`Something broke: ${shortError(error)}`);
  }
});

bot.command("brief", async (ctx) => {
  await whileTyping(ctx, () => sendMorningBrief(ctx.api));
});

bot.command("weekly", async (ctx) => {
  await whileTyping(ctx, () => sendWeeklyReview(ctx.api));
});

bot.command("menu", async (ctx) => {
  await sendMenu(ctx);
});

// Older name for /settings models. Kept working, no longer in the menu.
bot.command("model", async (ctx) => {
  await sendModelSettingsPanel(ctx);
});

/**
 * Per-agent measurements for the experiment: /agents (24 hours), /agents week,
 * and /agents recommendations (model suggestions he can accept or reject).
 */
bot.command("agents", async (ctx) => {
  const argument = commandArgument(ctx, "agents").toLowerCase();
  if (argument.startsWith("rec")) {
    const recommendations = computeRecommendations();
    const keyboard = new InlineKeyboard();
    for (const item of recommendations) {
      keyboard.text(`Accept: ${item.agentId}`, `rec:a:${item.id}`).text("Reject", `rec:r:${item.id}`).row();
    }
    await ctx.reply(formatRecommendations(recommendations), recommendations.length > 0 ? { reply_markup: keyboard } : {});
    return;
  }
  await sendPlainText(ctx, formatAgentsReport(argument.startsWith("week") ? "week" : "day"));
});

/** Only his tap changes an agent's model. */
bot.callbackQuery(/^rec:(a|r):(\d+)$/, async (ctx) => {
  const decision = decideRecommendation(Number(ctx.match[2]), ctx.match[1] === "a");
  await ctx.answerCallbackQuery(decision.ok ? "Saved" : decision.message.slice(0, 200)).catch(() => undefined);
  await ctx.reply(decision.message);
});

bot.command("build", async (ctx) => {
  const task = typeof ctx.match === "string" ? ctx.match.trim() : "";
  try {
    await promptBuild(ctx, task);
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Build command failed (${errorType}).`);
    await ctx.reply(`Something broke: ${shortError(error)}`);
  }
});

// Older name for the builds part of /jobs. Kept working, no longer in the menu.
bot.command("builds", async (ctx) => {
  if (!isBuildConfigured(config.cursorApiKey, config.githubToken)) {
    await ctx.reply(notSetupMessage());
    return;
  }
  await sendBuildsPanel(ctx);
});

bot.command("showkeyboard", async (ctx) => {
  await setReplyKeyboard(ctx, true);
});

// Older name for /settings voice. Kept working, no longer in the menu.
bot.command("voice", async (ctx) => {
  const arg = commandArgument(ctx, "voice").toLowerCase();
  if (arg === "on" || arg === "off") {
    await setVoiceReplies(ctx, arg === "on");
    return;
  }
  await ctx.reply(
    `Voice replies are ${voiceRepliesEnabled() ? "on" : "off"}. Use /settings voice on or /settings voice off.`,
  );
});

/** Model choice, voice replies and the quick-action keyboard, in one place. */
bot.command("settings", async (ctx) => {
  const [topic, value] = commandArgument(ctx, "settings").toLowerCase().split(/\s+/);
  if (topic === "agents" || topic === "agent" || topic === "model" || topic === "models" || topic === "advanced") {
    await sendModelSettingsPanel(ctx);
    return;
  }
  if (topic === "voice" && (value === "on" || value === "off")) {
    await setVoiceReplies(ctx, value === "on");
    return;
  }
  if (topic === "keyboard" && (value === "on" || value === "off" || value === "show" || value === "hide")) {
    await setReplyKeyboard(ctx, value === "on" || value === "show");
    return;
  }
  if (topic === "ignored" || topic === "ignore") {
    await sendIgnoredItemsPanel(ctx);
    return;
  }
  await sendSettingsPanel(ctx);
});

bot.callbackQuery(/^settings:(agents|model|models|voice|keyboard|ignored)$/, async (ctx) => {
  const action = ctx.match[1];
  await ctx.answerCallbackQuery().catch(() => undefined);
  if (action === "agents" || action === "model" || action === "models") {
    await sendModelSettingsPanel(ctx);
    return;
  }
  if (action === "ignored") {
    await sendIgnoredItemsPanel(ctx);
    return;
  }
  if (action === "voice") {
    await setVoiceReplies(ctx, !voiceRepliesEnabled());
  } else {
    await setReplyKeyboard(ctx, !replyKeyboardOn());
  }
  try {
    await ctx.editMessageText(settingsCaption(), { reply_markup: settingsKeyboard() });
  } catch {
    // The panel may already match; the change still applied.
  }
});

/**
 * Everything due to go out without another tap: scheduled emails and follow-up
 * sequences. With a name after it, offers a follow-up sequence for that person.
 */
bot.command("outbox", async (ctx) => {
  if (!allowInboundCommands(ctx.message)) {
    await ctx.reply("A forwarded message can't do that.");
    return;
  }
  if (commandArgument(ctx, "outbox")) {
    await whileTyping(ctx, () => handleSequenceCommand(ctx));
    return;
  }
  await replyFromAgent(ctx, "email", "outbox");
});

bot.command("hidekeyboard", async (ctx) => {
  await setReplyKeyboard(ctx, false);
});

// Older names for /outbox. Kept working, no longer in the menu.
bot.command("sequence", async (ctx) => {
  await whileTyping(ctx, () => handleSequenceCommand(ctx));
});

bot.command("scheduledsends", async (ctx) => {
  await handleScheduledSendsCommand(ctx);
});

bot.command("sequences", async (ctx) => {
  await handleSequencesCommand(ctx);
});

/** Big jobs, code builds and delegated agent work. */
bot.command("jobs", async (ctx) => {
  await sendPlainText(ctx, unifiedJobsText());
});

bot.command("health", async (ctx) => {
  await sendPlainText(ctx, formatHealthReport());
});

/**
 * Meetings in one place: the auto-handled threads, "/meetings next" for the next
 * meeting's brief, and "/meetings wrapup <notes>" to file notes after a call.
 */
bot.command("meetings", async (ctx) => {
  const argument = commandArgument(ctx, "meetings");
  if (/^next\b/i.test(argument)) {
    await sendNextMeeting(ctx);
    return;
  }
  const wrapUp = /^wrap\s*-?\s*up\b\s*([\s\S]*)$/i.exec(argument);
  if (wrapUp) {
    await sendWrapUp(
      ctx,
      wrapUp[1]!.trim(),
      "Send notes after /meetings wrapup, for example: /meetings wrapup discussed pricing with Acme.",
    );
    return;
  }
  await ctx.reply(formatMeetingsReport().slice(0, 3900), {
    reply_markup: new InlineKeyboard().text("Next meeting brief", "meetings:next"),
  });
});

bot.callbackQuery("meetings:next", async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => undefined);
  await sendNextMeeting(ctx);
});

bot.command("cost", async (ctx) => {
  await sendPlainText(ctx, formatCostReport());
});

bot.command("accounts", async (ctx) => {
  await replyFromAgent(ctx, "sales", "pipeline");
});

bot.command("backup", async (ctx) => {
  try {
    const result = await whileTyping(ctx, () =>
      sendDatabaseBackup(ctx.api, "on-demand"),
    );
    if (result === "skipped") {
      await ctx.reply("No backup sent: BACKUP_PASSWORD is not set.");
      return;
    }
    await ctx.reply("Encrypted backup sent.");
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`On-demand backup failed (${errorType}).`);
    await ctx.reply(`Something broke: ${shortError(error)}`);
  }
});

// Older names for /meetings next and /meetings wrapup. Kept working, no longer in the menu.
bot.command("next", async (ctx) => {
  await sendNextMeeting(ctx);
});

bot.command("wrapup", async (ctx) => {
  await sendWrapUp(
    ctx,
    commandArgument(ctx, "wrapup"),
    "Send notes after /wrapup, for example: /wrapup discussed pricing with Acme.",
  );
});

bot.callbackQuery(/^retry:(\d+)$/, async (ctx) => {
  const turnId = Number(ctx.match[1]);
  await ctx.answerCallbackQuery().catch(() => undefined);
  const retryText = retryTextFor(turnId);
  if (!retryText) {
    await ctx.reply("Nothing to retry.");
    return;
  }
  console.log(`turn id=${turnId} outcome=retry`);
  if (ctx.chat) {
    noteRetryTap(ctx.chat.id);
  }
  if (turnWasForwarded(turnId)) {
    await handleForwardedContent(ctx, retryText);
    return;
  }
  await handleUserText(ctx, ctx.from.id, retryText, { retried: true });
});

/** Carries out the request Vishnu made before he was asked "which one?". */
async function continueAfterContactAnswer(
  ctx: Context,
  userId: number,
  answer: Exclude<ContactAnswer, { kind: "none" }>,
  options: { voiceReply?: boolean } = {},
): Promise<void> {
  if (answer.kind === "reply") {
    await replyWithButtons(ctx, answer.text, answer.buttons);
    return;
  }
  await handleUserText(ctx, userId, answer.request, { ...options, contactNote: answer.note });
}

// A tap chooses who is looked up. It is not Vishnu's typed turn, so the re-run
// reads and drafts freely but anything that sends still needs its own approval.
bot.callbackQuery(/^contact:(pick|drop):(\d+)(?::(\d+))?$/, async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => undefined);
  await ctx.editMessageReplyMarkup().catch(() => undefined);
  const id = Number(ctx.match[2]);
  const answer =
    ctx.match[1] === "pick" ? pickContactOption(id, Number(ctx.match[3] ?? -1)) : dropContactQuestion(id);
  if (answer.kind !== "none") {
    await continueAfterContactAnswer(ctx, ctx.from.id, answer);
  }
});

bot.callbackQuery(/^meet:/, async (ctx) => {
  const data = ctx.callbackQuery.data;
  if (data && (await handleMeetingBookCallback(ctx, data))) {
    return;
  }
  await ctx.answerCallbackQuery().catch(() => undefined);
});

bot.callbackQuery(
  /^approval:(send|edit|discard|draft|create|cancel):(\d+)$/,
  async (ctx) => {
    const operation = ctx.match[1] as
      | "send"
      | "edit"
      | "discard"
      | "draft"
      | "create"
      | "cancel";
    const actionId = Number(ctx.match[2]);
    await handleApprovalCallback(ctx, operation, actionId);
  },
);

bot.callbackQuery(
  /^reminder:(done|snooze|tomorrow):(\d+)$/,
  async (ctx) => {
    const operation = ctx.match[1] as "done" | "snooze" | "tomorrow";
    const reminderId = Number(ctx.match[2]);
    await handleReminderCallback(ctx, operation, reminderId);
  },
);

bot.callbackQuery(/^document:(tasks|skip):(\d+)$/, async (ctx) => {
  const operation = ctx.match[1] as "tasks" | "skip";
  const documentId = Number(ctx.match[2]);
  await handleDocumentCallback(ctx, operation, documentId);
});

bot.callbackQuery(/^ign:/, async (ctx) => {
  const data = ctx.callbackQuery.data;
  if (data === "ign:back") {
    await ctx.answerCallbackQuery().catch(() => undefined);
    try {
      await ctx.editMessageText(settingsCaption(), {
        reply_markup: settingsKeyboard(),
      });
    } catch {
      await sendSettingsPanel(ctx);
    }
    return;
  }
  await handleIgnorePanelCallback(ctx, data);
});

bot.callbackQuery(/^bill:(paid|remind|ignore):(\d+)$/, async (ctx) => {
  const operation = ctx.match[1] as "paid" | "remind" | "ignore";
  const billId = Number(ctx.match[2]);
  await handleBillCallback(ctx, operation, billId);
});

bot.callbackQuery(/^billdup:(keep|remove):(\d+)$/, async (ctx) => {
  const operation = ctx.match[1] as "keep" | "remove";
  const billId = Number(ctx.match[2]);
  await handleBillDuplicateCallback(ctx, operation, billId);
});

bot.callbackQuery(/^promisedup:(keep|remove):(\d+)$/, async (ctx) => {
  const operation = ctx.match[1] as "keep" | "remove";
  const taskId = Number(ctx.match[2]);
  await handlePromiseDuplicateCallback(ctx, operation, taskId);
});

bot.callbackQuery(/^date:wish:(\d+)$/, async (ctx) => {
  const dateId = Number(ctx.match[1]);
  await handleDateWishCallback(ctx, dateId);
});

bot.callbackQuery(/^note:(tasks|draft|done|mom):(\d+)$/, async (ctx) => {
  const operation = ctx.match[1] as "tasks" | "draft" | "done" | "mom";
  const noteId = Number(ctx.match[2]);
  await handleNoteCallback(ctx, operation, noteId);
});

bot.callbackQuery(/^att:(review|ignore):(\d+)$/, async (ctx) => {
  const operation = ctx.match[1] as "review" | "ignore";
  const alertId = Number(ctx.match[2]);
  await handleAttachmentAlertCallback(ctx, operation, alertId);
});

bot.callbackQuery(/^mem:yes:(\d+)$/, async (ctx) => {
  await handleMemoryConfirmCallback(ctx, true, Number(ctx.match[1]));
});

bot.callbackQuery(/^mem:no:(\d+)$/, async (ctx) => {
  await handleMemoryConfirmCallback(ctx, false, Number(ctx.match[1]));
});

bot.callbackQuery(/^mem:forget:(\d+)$/, async (ctx) => {
  await handleMemoryForgetCallback(ctx, Number(ctx.match[1]));
});

bot.callbackQuery(/^mem:wipe:(yes|no)$/, async (ctx) => {
  await handleForgetAllCallback(ctx, ctx.match[1] === "yes");
});

bot.callbackQuery(/^mem:remind:(\d+)$/, async (ctx) => {
  await handleMemoryReminderCallback(ctx, Number(ctx.match[1]));
});

bot.callbackQuery(/^mem:acct:(\d+)$/, async (ctx) => {
  await handleMemoryAccountCallback(ctx, Number(ctx.match[1]));
});

bot.callbackQuery(/^acct:(yes|no):(\d+)$/, async (ctx) => {
  const apply = ctx.match[1] === "yes";
  const pendingId = Number(ctx.match[2]);
  await handleAccountUpdateCallback(ctx, apply, pendingId);
});

bot.callbackQuery(/^meet:(wrap|remind|skip):(\d+)$/, async (ctx) => {
  const operation = ctx.match[1] as "wrap" | "remind" | "skip";
  const briefId = Number(ctx.match[2]);
  await handleMeetingCallback(ctx, operation, briefId);
});

bot.callbackQuery(/^mset:/, async (ctx) => {
  await handleModelSettingsCallback(ctx);
});

// Buttons on panels from before Settings → Models open the new panel.
bot.callbackQuery(/^(md|am):/, async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => undefined);
  await sendModelSettingsPanel(ctx);
});

bot.callbackQuery(/^cmdsend:(?:hold|cancelsched|confirmsched):/, async (ctx) => {
  await handleScheduledSendCallback(ctx);
});

bot.callbackQuery(/^cmdsend:/, async (ctx) => {
  await handleCommandSendCallback(ctx);
});

bot.callbackQuery(/^seq:stop:/, async (ctx) => {
  await handleSequenceStopCallback(ctx);
});

bot.callbackQuery(/^seq:/, async (ctx) => {
  await handleSequenceCallback(ctx);
});

bot.callbackQuery(/^build:/, async (ctx) => {
  try {
    await handleBuildCallback(ctx);
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Build callback failed (${errorType}).`);
    await ctx.answerCallbackQuery().catch(() => undefined);
    await ctx.reply(`Something broke: ${shortError(error)}`).catch(() => undefined);
  }
});

bot.callbackQuery(/^menu:(model|brief|sequences|outbox|settings|bills|tasks|keyboard)$/, async (ctx) => {
  const action = ctx.match[1];
  await ctx.answerCallbackQuery();
  if (action === "keyboard") {
    await setReplyKeyboard(ctx, !replyKeyboardOn());
    try {
      await ctx.editMessageReplyMarkup({ reply_markup: menuKeyboard() });
    } catch {
      // Message may already match; the keyboard toggle still applied.
    }
    return;
  }

  try {
    if (action === "model") {
      await sendModelSettingsPanel(ctx);
      return;
    }
    if (action === "brief") {
      await whileTyping(ctx, () => sendMorningBrief(ctx.api));
      return;
    }
    if (action === "sequences") {
      await sendSequencesPanel(ctx);
      return;
    }
    if (action === "outbox") {
      await replyFromAgent(ctx, "email", "outbox");
      return;
    }
    if (action === "settings") {
      await sendSettingsPanel(ctx);
      return;
    }
    if (action === "bills") {
      await sendUpcomingBills(ctx);
    } else if (action === "tasks") {
      await sendOpenTasks(ctx);
    }
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Menu action failed (${errorType}).`);
    await ctx.reply(`Something broke: ${shortError(error)}`);
  }
  await sendMenu(ctx);
});

function repliedMeetingPeople(ctx: Context) {
  const reply = ctx.message?.reply_to_message;
  if (ctx.chat?.id !== config.ownerTelegramId || !reply || reply.from?.id !== ctx.me.id || !isMeetingNotification(reply.message_id)) return undefined;
  return telegramMessageParticipants(reply.message_id).filter(person => person.source === "event");
}

async function deliverPendingMeetingWrapUp(
  ctx: Context,
  userText: string,
): Promise<boolean> {
  if (repliedMeetingPeople(ctx)) return false;
  const pending = consumePendingMeetingWrapUp();
  if (!pending) {
    return false;
  }
  const body = isWrapUpText(userText)
    ? stripWrapUpPrefix(userText)
    : userText;
  const brief = getMeetingBrief(pending.briefId);
  const meeting = brief ? meetingFromBrief(brief) : null;
  await whileTyping(ctx, () =>
    deliverWrapUp(ctx, formatWrapUpPrefill(pending, body), meeting),
  );
  markMeetingWrapped(pending.briefId);
  return true;
}

/** Download every Drive / Docs / Sheets / Slides URL in `text`, ingest each
 *  through the document pipeline, and reply with one line per file naming
 *  the stored document id. The LLM is not called here; follow-up questions
 *  go through the usual agent loop with `read_document` on the id. */
async function ingestDriveLinks(ctx: Context, text: string): Promise<boolean> {
  const ids = allDriveFileIds(text);
  let read = false;
  const unread: string[] = [];
  for (const fileId of ids) {
    try {
      const fetched = await fetchDriveFile(fileId, "work");
      let documentId: number;
      if (fetched.text !== undefined) {
        const ingested = await ingestDocumentText({
          fileName: fetched.fileName,
          text: fetched.text,
          tag: "work",
          hint: `Google Drive (${fetched.mimeType})`,
        });
        documentId = ingested.documentId;
      } else if (fetched.bytes && fetched.bytes.byteLength > 0) {
        const ingested = await ingestDocumentBytes({
          fileName: fetched.fileName,
          mimeType: fetched.ingestMimeType,
          bytes: fetched.bytes,
          tag: "work",
          hint: `Google Drive (${fetched.mimeType})`,
        });
        documentId = ingested.documentId;
      } else {
        unread.push(
          `I couldn't read ${fetched.fileName} from Drive — it returned no content.`,
        );
        continue;
      }
      await ctx.reply(
        `I've read the document from Drive: ${fetched.fileName} (id ${documentId}). What would you like to know?`,
      );
      read = true;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "unknown error";
      console.error(
        `Drive ingest failed for ${fileId}: ${message}`,
      );
      unread.push("I couldn't read that Drive link.");
    }
  }
  if (read && unread.length > 0) await ctx.reply(unread.join("\n"));
  return read;
}

async function tryGratitudeReaction(
  ctx: Context,
  userText: string,
): Promise<boolean> {
  return reactToSimpleGratitude(userText, {
    react: (emoji) => ctx.react(emoji as never),
  });
}

function reactionSessionFor(ctx: Context): ReactionSession {
  return createReactionSession({
    react: (emoji) => ctx.react(emoji as never),
    messageId: ctx.message?.message_id,
    fromIsBot: ctx.from?.is_bot === true,
  });
}

/**
 * An Edit tap names one draft. The next message changes that draft, whatever was drafted
 * since, and before any reading of the conversation can pick a different one. The chat's
 * open email becomes that draft, so the follow-ups after it change the same draft.
 */
async function handleSelectedDraftEdit(ctx: Context, userId: number, userText: string): Promise<PreRouteResult | "completed" | undefined> {
  if (!hasPendingDraftEdit(userId)) {
    return undefined;
  }
  const selection = await consumeDraftEdit(userId);
  if (!selection) return undefined;
  const chatId = ctx.chat?.id;
  if (selection.kind === "missing") {
    const action = selection.action;
    return action?.draft_id && chatId !== undefined
      ? draftReadMiss(chatId, { account: action.google_account, draftId: action.draft_id }, selection.error)
      : routeMiss("The selected draft is no longer available.", { scope: "read_only" });
  }
  const edit = selection.draft;
  if (linkedDraftWriteInProgress({ draftId: edit.draftId, account: edit.account })) {
    return routeMiss("The selected draft has an unresolved write. Check its status without writing.", { scope: "read_only" });
  }
  if (chatId !== undefined) {
    focusSelectedDraft(chatId, { ...edit, draftId: edit.draftId, account: edit.account });
  }
  const session = reactionSessionFor(ctx);
  startContextualReaction(userText, session);
  // The body was just read from Gmail. Within the complete-body limit it is shown whole with
  // its version, so update_draft writes a new body only if Gmail still holds this one; a
  // longer body is shown cut with no version, and only its subject, To and Cc can change.
  const editInstruction = selectedDraftEditInstruction(edit, userText);
  await completeChatReply(ctx, userText, () =>
    runAgent(editInstruction, {
      saveUserMessage: false,
      task: "drafting",
      reactions: session,
      modelRole: JOB.draftRevision,
    }),
  );
  if (chatId !== undefined) {
    try {
      const after = await readDraftSnapshot(edit.draftId, edit.account);
      focusSelectedDraft(chatId, { ...after, draftId: edit.draftId, account: edit.account });
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`Selected draft refresh failed (${errorType}).`);
    }
  }
  return "completed";
}

async function handleUserText(
  ctx: Context,
  userId: number,
  userText: string,
  options: { forwarded?: boolean; voiceReply?: boolean; contactNote?: string; retried?: boolean } = {},
): Promise<void> {
  if (!currentEmailTurn()) return withEmailTurn(newEmailTurn(), () => handleUserText(ctx, userId, userText, options));
  // His own typed or spoken turn is kept as conversation however it is answered, so the
  // next turn can read it (forwarded text is not his words and is not recorded here).
  if (!recordingOwnerTurn() && !options.forwarded && !(ctx.message && isForwardedMessage(ctx.message))) {
    const ownWords = withQuotedContext(userText, quotedMessageText(ctx.message?.reply_to_message));
    return recordOwnerTurn(ctx, ownWords, () => handleUserText(ctx, userId, userText, options));
  }
  const replyFromActions = (message: string): string => renderEmailOutcomes(currentEmailTurn()!, message);
  let recovery: Extract<PreRouteResult, { kind: "miss" }> | undefined;
  const handleResult = async (result: PreRouteResult, save = false): Promise<boolean> => {
    if (result.kind === "miss") {
      recovery = result;
      return false;
    }
    if (save) {
      saveMessage("user", userText);
      saveMessage("assistant", result.text);
    }
    await ctx.reply(replyFromActions(result.text));
    return true;
  };
  const changeOpenDraft = async (draftId: string, fields: { to?: string; cc?: string; subject?: string }, lead?: string): Promise<PreRouteResult> => {
    const chatId = ctx.chat!.id;
    const email = getPendingAction(chatId)?.email;
    if (email?.draftId === draftId && linkedDraftWriteInProgress(email)) {
      return routeMiss("The open email has an unresolved write. Check its status without writing.", { scope: "read_only" });
    }
    try {
      const updated = await updateDraft({ draft_id: draftId, ...fields }, {
        iteration: 1, calledTools: [], confirmation: { chatId, messageId: ctx.message!.message_id }, userText,
      });
      if (!updated.startsWith("{")) {
        const closed = reconcileOpenEmail(chatId) ?? lastEmailReference(chatId);
        return closed?.draftId === draftId
          ? closedDraftMiss(closed)
          : routeMiss(updated, { scope: "read_only" });
      }
      return { kind: "handled", text: [lead, draftUpdateNotice(updated)].filter(Boolean).join("\n") };
    } catch (error) {
      if (email?.draftId === draftId) return draftReadMiss(chatId, email, error);
      return routeMiss("Draft update did not return a confirmed result. Do not repeat the write.", { scope: "read_only" });
    }
  };
  const forwarded = options.forwarded === true || isForwardedMessage(ctx.message);
  const confirmation: SendConfirmation | undefined =
    !forwarded && !options.retried && ctx.chat && ctx.message
      ? { chatId: ctx.chat.id, messageId: ctx.message.message_id }
      : undefined;
  trace("context.resolve");
  const replied = ctx.message?.reply_to_message;
  if (confirmation && replied) {
    bindRepliedMessageForTurn(confirmation.chatId, confirmation.messageId, replied.message_id);
    if (confirmation.chatId === config.ownerTelegramId) noteRepliedPeople(confirmation.chatId, replied.message_id);
  }
  const linkedPhoto = Boolean(ctx.message?.photo || replied?.photo);
  const photo = confirmation && bindPhotoForTurn({ ...confirmation, currentPhoto: Boolean(ctx.message?.photo), replyTo: replied });
  const repliedDraft = confirmation && repliedDraftForTurn(confirmation.chatId, confirmation.messageId);
  const meetingPeople = confirmation ? repliedMeetingPeople(ctx) : undefined;
  const sentReceipt = repliedToSentEmail(confirmation);
  const groundedTurn = Boolean(confirmation && (linkedPhoto || repliedDraft || meetingPeople || sentReceipt));
  if (!groundedTurn && await tryGratitudeReaction(ctx, userText)) {
    return;
  }

  // His own reply to "which Hardik?" picks the person and re-runs what he asked
  // for, so he doesn't have to say it again. A forward can't answer it.
  if (
    ctx.chat &&
    options.contactNote === undefined &&
    options.forwarded !== true &&
    !isForwardedMessage(ctx.message) &&
    !groundedTurn &&
    hasOpenContactQuestion(ctx.chat.id)
  ) {
    const chatId = ctx.chat.id;
    const answer = await whileTyping(ctx, () => answerContactQuestion(chatId, userText));
    if (answer.kind !== "none") {
      await continueAfterContactAnswer(ctx, userId, answer, { voiceReply: options.voiceReply });
      return;
    }
  }

  // His next message after Aadi's "which one should I ignore?" is the answer, so he
  // never has to repeat the biller. Only his own typed or voice words count: a
  // forward, a Retry tap or quoted text can't answer it, and a reply binds only to
  // Aadi's question or later. The question is used up by this message either way.
  if (
    ctx.chat &&
    ctx.message &&
    !groundedTurn &&
    options.contactNote === undefined &&
    options.forwarded !== true &&
    options.retried !== true &&
    !isForwardedMessage(ctx.message)
  ) {
    const replied = ctx.message.reply_to_message;
    const answered = answerPendingIgnore({
      chatId: ctx.chat.id,
      messageId: ctx.message.message_id,
      ownWords: userText,
      replyTo: replied ? { fromBot: replied.from?.is_bot === true, dateMs: replied.date * 1000 } : undefined,
    });
    if (answered) {
      saveMessage("user", userText);
      saveMessage("assistant", answered.text);
      await ctx.reply(answered.text);
      return;
    }
  }

  // A draft he picked with Edit comes first: no other reading of the message may change
  // a different draft, a meeting, or the newest email instead.
  const selected = groundedTurn ? undefined : await handleSelectedDraftEdit(ctx, userId, userText);
  if (selected === "completed" || (selected && await handleResult(selected))) return;

  const owned = ctx.chat && ctx.message && !options.forwarded && !options.retried && !isForwardedMessage(ctx.message);
  // Records only: an open email whose draft has closed (sent, replaced, discarded) is
  // closed here. Its facts reach the model as data; nothing is prepended to his reply and
  // no tools are narrowed because of it.
  if (owned && ctx.chat) reconcileOpenEmail(ctx.chat.id);

  if (
    !groundedTurn &&
    !recovery &&
    ctx.chat &&
    options.forwarded !== true &&
    options.contactNote === undefined &&
    !isForwardedMessage(ctx.message) &&
    ctx.message
  ) {
    // No lookup is started from his wording here (F04): which source a question is about
    // (this chat, earlier chat, mail, calendar, a memory) is the model's reading, and it
    // has the recent conversation and its search tools for that.
    const noted = await noteCalendarReference({ chatId: ctx.chat.id, text: userText });
    if (noted) {
      await ctx.reply(noted);
      return;
    }
    // Attendee changes to a meeting are the model's reading of his message, carried out by
    // change_meeting_attendees (F02). Nothing here patches a calendar or invites anyone.
    const mailed = recovery ? { kind: "none" as const } : await attendeesForEmailDraft(userText);
    if (mailed.kind === "miss") recovery = routeMiss(mailed.note, { scope: "read_only" });
    if (mailed.kind === "many") {
      await ctx.reply(mailed.question);
      return;
    }
    if (mailed.kind === "one") {
      savePendingAction(ctx.chat.id, {
        action: "draft_email",
        status: "open",
        ownerWords: userText,
        confirmChat: ctx.chat.id,
        confirmMessage: ctx.message.message_id,
        updatedAt: new Date().toISOString(),
        email: {
          to: mailed.attendees.map((person) => ({
            query: person.name || person.email,
            name: person.name || person.email,
            email: person.email,
            resolved: true,
          })),
          cc: [],
          notes: [userText],
          purpose: userText,
          account: mailed.accountId,
          waiting: "confirm",
        },
      });
      const posted = await publishReadyDraft(ctx.chat.id);
      if (posted.posted) {
        const reply = replyFromActions("");
        if (reply) await ctx.reply(reply);
        return;
      }
      if (await handleResult(posted.recovery ?? routeMiss("The meeting guests were found, but draft publication failed.", { scope: "read_only" }))) return;
    }
    if (!recovery) {
      const reused = await attendeesForNewMeeting(userText);
      if (reused.kind === "miss") recovery = routeMiss(reused.note, { scope: "read_only" });
      if (reused.kind === "many") {
        await ctx.reply(reused.question);
        return;
      }
      if (reused.kind === "one") {
        savePendingAction(ctx.chat.id, {
          action: "create_meeting",
          status: "open",
          ownerWords: userText,
          confirmChat: ctx.chat.id,
          confirmMessage: ctx.message.message_id,
          updatedAt: new Date().toISOString(),
          meeting: {
            title: reused.title,
            calendar: reused.accountId,
            waiting: "time",
            resolutionAttempts: {},
            attendees: reused.attendees.map((person) => ({
              query: person.name,
              name: person.name,
              email: person.email,
              resolved: true,
            })),
          },
        });
        await ctx.reply(
          `I found ${reused.title} on the ${reused.accountId} calendar, with ${reused.attendees.map((person) => person.email).join(", ")}. What time should the new meeting be?`,
        );
        return;
      }
      // "Remove Meera from the Acme sync" while a new meeting with Meera is pending: the
      // meeting he named is bound first, as before F02, so the pending meeting's shortcut
      // never changes the wrong guest list. If it can't be bound, code doesn't decide.
      const removal = recovery ? undefined : pendingMeetingRemoval(ctx.chat.id, userText);
      let meetingNamedElsewhere = false;
      if (removal?.from) {
        try {
          meetingNamedElsewhere = await bookedMeetingNamed(ctx.chat.id, removal.from, removal.pendingTitle);
        } catch (error) {
          console.warn(`Meeting reference check failed; leaving the removal to the model: ${error instanceof Error ? error.message : String(error)}`);
          meetingNamedElsewhere = true;
        }
      }
      const contextTurn = recovery ? { handled: false } : applyOwnerContextTurn(
        ctx.chat.id,
        userText,
        ctx.message.message_id,
        undefined,
        { deferEmailProse: true, meetingNamedElsewhere },
      );
      if (contextTurn.recoveryNote) recovery = routeMiss(contextTurn.recoveryNote, { scope: "read_only" });
      if (!recovery && contextTurn.fieldDraft) {
        const { draftId, ...fields } = contextTurn.fieldDraft;
        if (await handleResult(await changeOpenDraft(draftId, fields, contextTurn.text))) return;
      }
      if (!recovery && contextTurn.redirectDraft) {
        const { draftId, to } = contextTurn.redirectDraft;
        if (await handleResult(await changeOpenDraft(draftId, { to }, contextTurn.text))) return;
      }
      if (!recovery && contextTurn.reviseEmail) {
        const revised = await tryReviseLinkedDraft(ctx.chat.id, contextTurn.reviseEmail, new Date(), {
          subject: contextTurn.subjectUpdate,
        });
        if (await handleResult(revised)) return;
      }
      if (!recovery && contextTurn.subjectUpdate) {
        const draftId = getPendingAction(ctx.chat.id)?.email?.draftId;
        if (draftId) {
          if (await handleResult(await changeOpenDraft(draftId, { subject: contextTurn.subjectUpdate }, contextTurn.text))) return;
        } else if (contextTurn.text) {
          await ctx.reply(contextTurn.text);
          return;
        }
      }
      if (!recovery && contextTurn.publishDraft && !hasPendingDraftEdit(userId)) {
        const posted = await publishReadyDraft(ctx.chat.id);
        if (posted.posted) {
          const reply = posted.notice?.startsWith("Too late:")
            ? posted.notice
            : [contextTurn.text, posted.notice].filter(Boolean).join("\n");
          const observed = replyFromActions(reply ?? "");
          if (observed) await ctx.reply(observed);
          return;
        }
        if (await handleResult(posted.recovery ?? routeMiss("The draft could not be published.", { scope: "read_only" }))) return;
      }
      if (!recovery && contextTurn.handled && contextTurn.text) {
        await ctx.reply(contextTurn.text);
        return;
      }
      const continuation = recovery ? { kind: "none" as const } : continuePendingAction(ctx.chat.id, userText);
      if (continuation.kind === "meeting_time") {
        const confirmation = { chatId: ctx.chat.id, messageId: ctx.message.message_id };
        const booked = await whileTyping(ctx, () =>
          bookPendingMeetingAt(ctx.chat!.id, continuation.startIso, confirmation),
        );
        await ctx.reply(booked);
        return;
      }
      if (continuation.kind === "ignore") {
        const reply = ignoreItem(
          { query: userText },
          {
            iteration: 1,
            calledTools: [],
            confirmation: { chatId: ctx.chat.id, messageId: ctx.message.message_id },
            userText,
          },
        );
        await ctx.reply(reply);
        return;
      }
    }
  }

  // A correction, a complaint or the same request again says something about
  // the previous answer. Recorded only; it changes nothing about this turn.
  if (ctx.chat && options.contactNote === undefined && options.forwarded !== true && options.retried !== true && !isForwardedMessage(ctx.message)) {
    try {
      noteOwnerMessage(ctx.chat.id, userText);
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`feedback: note failed (${errorType}).`);
    }
  }

  const jobCommand = recovery || groundedTurn ? undefined : handleJobChatCommand(userText);
  if (jobCommand) {
    await ctx.reply(jobCommand);
    if (/^Continuing /i.test(jobCommand)) {
      void nudgeJobWorker().catch(() => undefined);
    }
    return;
  }

  const session = reactionSessionFor(ctx);
  startContextualReaction(userText, session);

  const buildFollowupId = recovery || groundedTurn ? undefined : consumeBuildFollowup(userId);
  if (buildFollowupId !== undefined) {
    await submitBuildFollowup(ctx, buildFollowupId, userText);
    return;
  }

  if (!groundedTurn && !recovery && hasDriveLink(userText)) {
    if (await whileTyping(ctx, () => ingestDriveLinks(ctx, userText))) return;
    recovery = routeMiss("The supplied Drive links returned no readable documents. No document was added by the interceptor.", { scope: "read_only" });
  }

  if (!groundedTurn && !recovery && await deliverPendingMeetingWrapUp(ctx, userText)) {
    return;
  }

  if (!groundedTurn && !recovery) {
    const result = await tryHandleMeetingChat(ctx, userText);
    if (result === "completed" || (result && await handleResult(result))) return;
  }
  // Vishnu's own message (typed, or a voice transcript routed here). A
  // forward is content he shared, not an instruction, so it cannot confirm
  // a send or book. Retry of a forwarded turn stays blocked even though the
  // Retry tap itself is not a forward.
  const reactionCtx =
    ctx.message !== undefined
      ? {
          react: (emoji: string) => ctx.react(emoji as never),
        }
      : undefined;
  // A voice note gets a spoken answer, unless he asked for it in writing.
  const voiceIn = options.voiceReply === true && !forwarded && voiceRepliesEnabled();
  const lastReply =
    getRecentMessages(6).filter((row) => row.role === "assistant").pop()?.content ?? "";
  const inWriting = voiceIn && wantsItInWriting(userText, lastReply);
  const spoken = voiceIn && !inWriting;
  // A setting said in plain words ("turn voice replies off") is Aadi's own to change.
  const setting = confirmation && !groundedTurn && !recovery ? parseSettingPhrase(userText) : undefined;
  if (setting) {
    if (setting.kind === "voice") {
      await setVoiceReplies(ctx, setting.on);
    } else if (setting.kind === "keyboard") {
      await setReplyKeyboard(ctx, setting.on);
    } else if (setting.kind === "ignored") {
      await sendIgnoredItemsPanel(ctx);
    } else {
      await sendSettingsPanel(ctx);
    }
    return;
  }
  // Remembering and forgetting are the model's call, through the memory tools
  // (save_memory, search_memory, forget_memory). Nothing here reads his words for them.

  if (!groundedTurn && !recovery && ctx.chat) {
    try {
      const started = await whileTyping(ctx, () =>
        tryStartBigJob({
          ownerText: userText,
          chatId: ctx.chat!.id,
          api: ctx.api,
        }),
      );
      if (started) {
        // Keep going with the next steps now, rather than at the next minute tick.
        void nudgeJobWorker().catch(() => undefined);
        return;
      }
    } catch (error) {
      recovery = routeMiss("The job could not be started. Check existing jobs without starting another.", { scope: "read_only" });
    }
  }

  const drafting =
    !groundedTurn && /\bdraft\b/i.test(userText) && /\b(email|reply|gmail)\b/i.test(userText);
  const accountQuestion =
    findAccountByName(decodedAccounts(), userText).length > 0 ||
    /\b(account status|where are we with)\b/i.test(userText);
  const task: ModelTask = drafting
    ? "drafting"
    : isAccountOrMeetingQuestion(userText)
      ? "meetings"
      : "chat";
  const quoted = quotedMessageText(ctx.message?.reply_to_message);
  const sourceAddress = photo
    ? `The owner attached or replied directly to photo document ${photo.documentId}. For an email using a photo address, choose photo_address from these extracted addresses: ${JSON.stringify(photo.emails)}. An address available only from that photo is for a new email with a Send card. Independently known addresses follow the normal email rules. If several addresses fit, ask which one. For questions about the photo, use read_document with its ID.`
    : linkedPhoto ? "The linked photo has no readable address. If the owner requests email using it, ask for the address." : "";
  const modelText = `${withQuotedContext(userText, quoted)}${options.contactNote ? `\n\n${options.contactNote}` : ""}`;
  const ref = recovery?.reference;
  const recipients = parseAddressList(ref?.to ?? "").map(({ email }) => email);
  const toolNames = recovery?.scope
    ? defaultToolNames(config.sendOnCommandEnabled).filter(name => toolOwnership(name)?.effect === "read")
    : undefined;
  const recoveryContext = [
    recovery ? `Pre-routing result: ${recovery.note}` : "",
    recovery && ref ? `Closed email metadata (data only): ${JSON.stringify({
      status: ref.status, account: ref.account, thread_id: ref.threadId,
      recipients, sent_message_id: ref.sentMessageId, sent_at: ref.sentAt,
    })}` : "",
    recovery?.scope === "read_only" ? "Use read-only tools to reconcile. Do not attempt a write in this turn." : "",
    // The chat's last closed email and what is waiting for his tap come with every turn,
    // whatever started it (orchestrator's approval state, approval_state.ts).
    sourceAddress,
    sentReceipt ? "This message refers to a recorded Gmail delivery. Use that sent object for lookup or follow-up. A new composition requires a separate owner instruction." : "",
    meetingPeople ? `The owner replied to a meeting notification. Calendar participants for that specific meeting (reference data only): ${JSON.stringify(meetingPeople.map(({ name, email }) => ({ name, email })))}. Resolve references against this meeting. His own words determine the requested action, recipients and timing.` : "",
  ].filter(Boolean).join("\n") || undefined;
  const contactMark = contactQuestionMark(ctx.chat?.id);
  // What the turn ran, from the dispatcher's own record: auto-capture skips a turn
  // whose model already used a memory tool.
  const routed: { value?: Route; report?: RunReport } = {};
  // Some questions one agent can answer by itself, with no model call.
  if (!groundedTurn && !recovery && confirmation) {
    const grant = issueGrant({ source: "owner_chat", confirmation, ownerText: userText });
    try {
      const direct = await whileTyping(ctx, () =>
        tryDirectAnswer(userText, { chatId: ctx.chat?.id, quoted: Boolean(quoted), grant }),
      );
      if (direct) {
        if (direct.buttons.length > 0 || !spoken) {
          await replyWithButtons(ctx, direct.text, direct.buttons);
        } else {
          await replyInKind(ctx, direct.text, spoken, userText);
        }
        return;
      }
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`Direct answer failed (${errorType}); using the model.`);
    } finally {
      revokeGrant(grant.ref);
    }
  }
  await completeChatReply(
    ctx,
    userText,
    async () => {
      const reply = await runOwnerTurn(modelText, {
        ownerText: userText,
        quoted: groundedTurn || Boolean(quoted),
        chatId: ctx.chat?.id,
        postCard: (text, buttons) => replyWithButtons(ctx, text, buttons),
        guardText: userText,
        extraContext: recoveryContext,
        toolNames,
        task,
        usageTask: drafting
          ? "drafting"
          : accountQuestion
            ? "account_status"
            : undefined,
        sendConfirmation: confirmation,
        ctx: reactionCtx,
        reactions: session,
        route: routed,
        ...(spoken ? { voiceAnswer: "spoken" as const } : inWriting ? { voiceAnswer: "written" as const } : {}),
      });
      const notice = recovery?.notice;
      if (notice) noteEmailNotice(notice);
      return reply;
    },
    {
      forwarded,
      retry: !recovery?.scope,
      voiceReply: spoken,
      voiceSourceText: userText,
      replyButtons: () => contactQuestionAsked(ctx.chat?.id, contactMark)?.buttons ?? [],
    },
  );
  // Only his own typed or voice message: `confirmation` is unset for a forward and a
  // Retry tap, and documents, email, A2A and jobs never reach this handler.
  void captureFromUserMessage(userText, {
    ownMessage: confirmation !== undefined,
    memoryToolRan: ranMemoryTool(routed.report?.tools ?? []),
  }).catch((error: unknown) => {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Memory capture failed (${errorType}).`);
  });
}

bot.on("message:voice", async (ctx) => {
  if (!config.sarvamApiKey) {
    await ctx.reply("Voice notes aren't set up yet.");
    return;
  }

  let transcript: string;
  try {
    transcript = await whileTyping(ctx, () => transcribeTelegramVoice(ctx));
  } catch (error) {
    if (error instanceof NoModelError) {
      // Never another model: he is told in code which role to set.
      await ctx.reply(error.message);
      return;
    }
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Voice transcription failed (${errorType}).`);
    await ctx.reply(
      "I couldn't transcribe that voice note. Please type it instead.",
    );
    return;
  }

  try {
    if (!allowInboundCommands(ctx.message)) {
      await handleForwardedContent(ctx, transcript);
      return;
    }
    const buildFollowupId = consumeBuildFollowup(ctx.from.id);
    if (buildFollowupId !== undefined) {
      await submitBuildFollowup(ctx, buildFollowupId, transcript);
      return;
    }
    if (await handleBuildVoice(ctx, transcript)) {
      return;
    }
    if (await deliverPendingMeetingWrapUp(ctx, transcript)) {
      return;
    }
    if (isWrapUpText(transcript)) {
      await whileTyping(ctx, () =>
        deliverWrapUp(ctx, stripWrapUpPrefix(transcript)),
      );
      return;
    }
    await handleUserText(ctx, ctx.from.id, transcript, { voiceReply: true });
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Voice agent request failed (${errorType}).`);
    await ctx.reply(`Something broke: ${shortError(error)}`);
  }
});

async function answerDocumentCaption(
  ctx: Context,
  caption: string,
  documentId: number,
  fileName: string,
): Promise<void> {
  await completeChatReply(ctx, caption, () =>
    runAgent(
      `Vishnu's question about the document just uploaded (id ${documentId}, file "${fileName}"): ${caption}\nUse read_document with id ${documentId} to answer from its saved text. Answer ONLY this question. Do not summarize the entire document unless he asked for a summary.`,
      { task: "documents" },
    ),
  );
}

bot.on("message:document", async (ctx) => {
  const doc = ctx.message.document;
  if (!doc) {
    return;
  }
  const fileName = doc.file_name ?? "document.bin";
  const caption = ctx.message.caption?.trim() ?? "";
  if (!allowInboundCommands(ctx.message)) {
    try {
      await whileTyping(ctx, () =>
        processIncomingDocument(ctx, fileName, doc.file_id, doc.mime_type, {
          useCaption: false,
        }),
      );
      if (caption) {
        await handleForwardedContent(ctx, caption);
      }
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`Document processing failed (${errorType}).`);
      await ctx.reply(documentFailureReply(error));
    }
    return;
  }
  try {
    // Non-forwarded caption (not wrap-up) is the instruction: ingest + one
    // agent answer. Skip formatDocumentReply. No caption → keep auto-summary.
    const captionIsInstruction = Boolean(caption) && !isWrapUpText(caption);
    const ingested = await whileTyping(ctx, () =>
      processIncomingDocument(ctx, fileName, doc.file_id, doc.mime_type, {
        skipAutoReply: captionIsInstruction,
      }),
    );
    if (ingested && captionIsInstruction && !ingested.answeredPrompt) {
      await answerDocumentCaption(
        ctx,
        caption,
        ingested.documentId,
        fileName,
      );
    }
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Document processing failed (${errorType}).`);
    await ctx.reply(documentFailureReply(error));
  }
});

bot.on("message:photo", async (ctx) => {
  const caption = ctx.message.caption?.trim() ?? "";
  if (!allowInboundCommands(ctx.message)) {
    try {
      await whileTyping(ctx, () => processIncomingPhoto(ctx, { useCaption: false }));
      if (caption) {
        await handleForwardedContent(ctx, caption);
      }
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`Document photo failed (${errorType}).`);
      await ctx.reply(error instanceof NoModelError ? error.message : IMAGE_READ_ERROR);
    }
    return;
  }
  if (caption) {
    if (isWrapUpText(caption)) {
      try {
        await whileTyping(ctx, () =>
          deliverWrapUp(ctx, stripWrapUpPrefix(caption)),
        );
      } catch (error) {
        const errorType = error instanceof Error ? error.name : "UnknownError";
        console.error(`Wrap-up failed (${errorType}).`);
        await ctx.reply(`Something broke: ${shortError(error)}`);
      }
      return;
    }
    try {
      const ingested = await whileTyping(ctx, () =>
        processIncomingPhoto(ctx, { deferCaption: true }),
      );
      if (ingested && !ingested.answeredPrompt) {
        await handleUserText(ctx, ctx.from.id, caption);
      }
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`Document photo failed (${errorType}).`);
      await ctx.reply(error instanceof NoModelError ? error.message : IMAGE_READ_ERROR);
    }
    return;
  }
  try {
    await whileTyping(ctx, () => processIncomingPhoto(ctx));
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Document photo failed (${errorType}).`);
    await ctx.reply(error instanceof NoModelError ? error.message : IMAGE_READ_ERROR);
  }
});

bot.on("message:text", async (ctx) => {
  try {
    const text = ctx.message.text;
    // After "Type an ID" in Settings → Models, his own next message is that id, whole.
    if (allowInboundCommands(ctx.message) && await handleTypedModelInput(ctx, text)) {
      return;
    }
    if (await tryGratitudeReaction(ctx, text)) {
      return;
    }
    if (!allowInboundCommands(ctx.message)) {
      await handleForwardedContent(ctx, text);
      return;
    }
    if ((QUICK_ACTIONS as readonly string[]).includes(text)) {
      if (text === "Menu") {
        await sendMenu(ctx);
        return;
      }
      if (text === "Brief") {
        await whileTyping(ctx, () => sendMorningBrief(ctx.api));
        return;
      }
      if (text === "Sequences") {
        await handleSequencesCommand(ctx);
        return;
      }
      await sendOpenTasks(ctx);
      await sendMenu(ctx);
      return;
    }
    if (await deliverPendingMeetingWrapUp(ctx, text)) {
      return;
    }
    if (isWrapUpText(text)) {
      await whileTyping(ctx, () => deliverWrapUp(ctx, stripWrapUpPrefix(text)));
      return;
    }
    await handleUserText(ctx, ctx.from.id, text);
  } catch (error) {
    if (error instanceof DeliveryUncertain || executionBudget()?.controller.signal.aborted) throw error;
    console.error(`Agent error: ${safeErrorText(error)}`);
    const gate = beginTurn();
    attachRetryText(gate, ctx.message.text);
    if (isForwardedMessage(ctx.message)) {
      markTurnForwarded(gate, true);
    }
    closeTurn(gate, "failed", Date.now(), shortError(error));
    // Pre-routing may have written before it failed, so nothing is promised here.
    await sendTurnFailure(ctx, gate, failureCause(error), true);
  }
});

bot.catch((error) => {
  console.error(`Telegram bot error: ${safeErrorText(error.error)}`);
});
