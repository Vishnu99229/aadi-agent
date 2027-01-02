import { deliverDiscardTranscript } from "./discard_evidence.js";
import { transport, DeliveryUncertain, pollTransportMs } from "./telegram_transport.js";
import { postRecordedNotice } from "./telegram_notice.js";
import { repliedToSentEmail } from "./sent_email_reference.js";
import { queueReply } from "./telegram_inbox.js";
import { newTurnControl, stoppable } from "./turn_stop.js";
import { showTurnProgress } from "./turn_progress.js";
import { executionBudget } from "./execution_budget.js";
import { trace, withCorrelation } from "./execution_trace.js";
import { Bot, InlineKeyboard, Keyboard, type Api, type Context } from "grammy";
// Aliased: the orchestrator exports a different runOwnerTurn (the model turn), imported below.
import { isShuttingDown, runOwnerTurn as runTrackedTurn } from "./lifecycle.js";
import { inTestRun } from "./test_seam.js";
import { isDraftCardOnly } from "./draft_confirm.js";
import { defaultToolNames, NO_ANSWER_TEXT, PARTIAL_REPLY_NOTE, runAgent, type MetaTool, type RunReport } from "./agent.js";
import { listWorkflows } from "./agents/store.js";
import type { CardButton } from "./agents/helpers.js";
import {
  contactQuestionAsked,
  contactQuestionMark,
  dropContactQuestion,
  pickContactOption,
  type ContactAnswer,
} from "./contact_questions.js";
import { runCapability, runOwnerTurn, type Route } from "./agents/orchestrator.js";
import { withOwnerChat } from "./owner_chat.js";
import { registerOwnerSurface, replyWithButtonsIn } from "./owner_panels.js";
import { formatCostReport } from "./usage.js";
import { formatMeetingsReport } from "./meeting_book.js";
import {
  focusSelectedDraft,
  recordOwnerSuppliedContacts,
  reconcileOpenEmail,
} from "./action_context.js";
import { bindPhotoForTurn, bindRepliedMessageForTurn, recordOwnerTypedEmailAddresses, repliedDraftForTurn } from "./email_references.js";
import { noteRepliedPeople } from "./recipient_facts.js";
import { draftReadMiss, linkedDraftWriteInProgress } from "./context_draft.js";
import { routeMiss, type PreRouteResult } from "./pre_route.js";
import {
  changeNotShown, composeEmailOutcomes, currentEmailTurn, EmailOperationError, newEmailTurn, noteEmailNotice, outcomeShownByCard,
  turnMayHaveChanged, withEmailTurn, type ComposedEmailReply, type EmailOutcome, type EmailTurnOutcomes,
} from "./email_outcomes.js";
import { normalizeSpans, receiptText, sliceSpans, wholeSpan, withPresentation, type ReplySpan } from "./provenance.js";
import { present, sendPresented, type Presentation } from "./receipt_delivery.js";
import { parseAddressList } from "./address_list.js";
import { toolOwnership } from "./agents/registry.js";
import { recordingOwnerTurn, recordOwnerTurn } from "./conversation_record.js";
import { handleCommandSendCallback } from "./command_email.js";
import { handleLeadCallTap, leadCallTapText } from "./voice_calls.js";
import { handleScheduledSendCallback, handleScheduledSendsCommand } from "./scheduled_sends.js";
import { FORWARDED_TOOLS } from "./tools/index.js";
import { handleSequenceCallback } from "./sequences.js";
import {
  handleSequencesCommand,
  handleSequenceStopCallback,
  sequencesPanel,
} from "./sequence_runner.js";
import { handleSequenceWordingCallback } from "./sequence_changes.js";
import {
  createReactionSession,
  startContextualReaction,
  type ReactionSession,
} from "./contextual_react.js";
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
  isMeetingNotification,
  telegramMessageParticipants,
  claimTelegramMessage,
  clearMessages,
  getMeetingBrief,
  getSetting,
  pruneProcessedMessages,
  saveMessage,
  setSetting,
  type LeadCall,
} from "./db.js";
import { billList, type ListedBill } from "./tools/list_bills.js";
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
import { noteRetryTap } from "./feedback.js";
import { computeRecommendations, decideRecommendation, formatRecommendations } from "./models/evaluation.js";
import { resolveAgentModel } from "./models/agent_models.js";
import { modelLabel } from "./models/registry.js";
import {
  consumeBuildFollowup,
  formatRecentBuilds,
  handleBuildCallback,
  notSetupMessage,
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
import { jobsListText } from "./job_worker.js";
import { transcribeTelegramVoice } from "./voice.js";
import {
  deliverVoiceTurn,
  setVoiceRepliesEnabled,
  voiceRepliesEnabled,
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
import { handleMeetingBookCallback } from "./meeting_book.js";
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
import { ranMemoryWrite } from "./memory_logic.js";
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
  CHECK_BEFORE_RETRY,
  closeTurn,
  failureCause,
  formatTurnFailure,
  garbledReplyNotice,
  gmailQuotaNotice,
  offerRetry,
  RETRY_CLOSED_TEXT,
  takeRetry,
  turnFailureDetail,
  markTurnForwarded,
  retryKeyboard,
  retryTextFor,
  turnWasForwarded,
  settleChatWork,
  type TurnFailureCause,
  type TurnGate,
} from "./turns.js";
import { OWNER_NAME } from "./profile.js";
import { OWNER_TOOLS_OFFERED } from "./customer_mode.js";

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

// The owner's messages run first in the global scheduler; his taps on cards next.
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

/**
 * A reply as text. With a presentation of exactly this text, its receipt spans go as
 * Telegram blockquotes (receipt_delivery.ts); everything else, and any text without one,
 * goes plain, as before.
 */
async function sendPlainText(ctx: Context, text: string, presentation?: Presentation): Promise<void> {
  // Checked whole, before splitting: a long payload split in chunks is still raw data.
  if (isRawPayload(text)) {
    console.error(`Outgoing text guard: a ${text.trim().length}-char reply was raw data; sent the formatting notice instead.`);
    const journal = currentEmailTurn();
    await ctx.reply(garbledReplyNotice(journal !== undefined && turnMayHaveChanged(journal)));
    return;
  }
  const presented = presentation?.text === text ? presentation : undefined;
  await deliverDiscardTranscript(currentEmailTurn(), text, async () => {
    if (!presented) {
      for (const chunk of splitForTelegram(text)) await ctx.reply(chunk);
      return;
    }
    await sendPresented((chunk, entities) => ctx.reply(chunk, entities ? { entities } : undefined), presented,
      { surface: "message", chatId: ctx.chat?.id });
  });
}

/** A composed reply for delivery: the report's spans as composed, the body as the
 *  agent returned it (its authorship was recorded where it was saved). */
function presentReply(composed: ComposedEmailReply): Presentation {
  return present({ text: composed.text, spans: normalizeSpans([...composed.prefix, ...wholeSpan(composed.body, "unattributed")]) });
}

/** A late outcome line, as recorded: a receipt unless it is a card waiting for his tap. */
function presentLateOutcome(outcome: EmailOutcome): Presentation {
  if (outcome.card || !outcome.execution) {
    const spans: ReplySpan[] = outcome.line ? [{ origin: "code", kind: outcome.card ? "pending" : "statement", length: outcome.line.length }] : [];
    return present({ text: outcome.line, spans });
  }
  return present(receiptText(outcome.line, outcome.execution));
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

/**
 * What failed, and whether asking again is safe, from the turn's execution record. Retry is
 * offered only when that record shows nothing changed; with no record, nothing is promised.
 */
async function sendTurnFailure(
  ctx: Context,
  gate: TurnGate,
  cause: TurnFailureCause,
  journal: EmailTurnOutcomes | undefined,
): Promise<void> {
  // A turn he stopped himself gets no Retry button.
  const stopped = cause.kind === "stopped";
  const changed = journal === undefined || (stopped ? turnMayHaveChanged(journal) : !offerRetry(gate.id, journal));
  const text = formatTurnFailure(cause, changed);
  console.log(`Turn failure: ${turnFailureDetail(cause)} may_have_changed=${changed}`);
  try {
    await ctx.reply(text, changed || stopped ? undefined : { reply_markup: retryKeyboard(gate.id) });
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
    /** Non-forwarded owner voice note: also synthesize a spoken reply. A function is
     *  read once the work is done (the model may have decided he wants it in writing). */
    voiceReply?: boolean | (() => boolean);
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
  // The turn takes the time it needs. Once it has gone on for a while he sees that, with a Stop button.
  const control = newTurnControl(gate.id);
  const endProgress = ctx.chat ? showTurnProgress(ctx.api, ctx.chat.id, control) : () => undefined;
  // A spoken turn keeps the cards its tools make, to put their buttons on the voice note.
  const held = options.voiceReply ? collectVoiceCards() : undefined;
  const speak = (): boolean => (typeof options.voiceReply === "function" ? options.voiceReply() : options.voiceReply === true);
  try {
    trace("response.generate");
    const execute = () => withEmailTurn(journal, () => held ? held.run(work) : work());
    const settled = await settleChatWork(() => stoppable(control, execute));
    if (control.gmailQuota) {
      await ctx.reply(gmailQuotaNotice(control.gmailQuota)).catch((error: unknown) => {
        console.error(`Gmail quota notice failed: ${safeErrorText(error)}`);
      });
    }
    const prose = settled.status === "ok" ? settled.reply : "";
    const composed = composeEmailOutcomes(journal, prose);
    const reply = composed.text;
    const presented = presentReply(composed);
    // A voice card may only be acknowledged on delivery. That is a new acknowledgement, not a retry.
    journal.onLateOutcome = (outcome) => {
      // A card that posts after the reply (a voice turn) announces itself: no line repeats it.
      if (outcomeShownByCard(outcome)) return;
      void postRecordedNotice(() => sendPlainText(ctx, outcome.line, presentLateOutcome(outcome))).catch(() => undefined);
    };
    if (settled.status !== "ok" && reply) {
      closeTurn(gate, settled.status === "empty" ? "empty" : "failed", startedAt);
      await sendPlainText(ctx, reply, presented);
      // Those lines are about other calls: a change none of them shows is not left out.
      if (changeNotShown(journal)) {
        await sendTurnFailure(ctx, gate, settled.status === "failed" ? settled.cause : { kind: settled.status }, journal);
      }
      return;
    }
    if (settled.status === "stopped") {
      closeTurn(gate, "failed", startedAt, "stopped");
      await sendTurnFailure(ctx, gate, { kind: "stopped" }, journal);
      return;
    }
    if (settled.status === "empty") {
      closeTurn(gate, "empty", startedAt);
      await sendTurnFailure(ctx, gate, { kind: "empty" }, journal);
      return;
    }
    if (settled.status === "failed") {
      closeTurn(gate, "failed", startedAt, settled.reason);
      await sendTurnFailure(ctx, gate, settled.cause, journal);
      return;
    }
    if (isDraftCardOnly(reply)) {
      closeTurn(gate, "ok", startedAt);
      return;
    }
    if (speak() && ctx.chat) {
      const chatId = ctx.chat.id;
      const cards = held?.close() ?? [];
      try {
        await withEmailTurn(journal, () => deliverVoiceTurn({
          api: ctx.api,
          chatId,
          replyText: reply,
          sourceText: options.voiceSourceText ?? userText,
          // The caption carries the receipts; the spoken words are unchanged.
          receipt: presented.entities.length > 0 ? {
            head: present({ text: composed.report, spans: sliceSpans(composed.prefix, 0, composed.report.length) }),
            body: composed.body,
          } : undefined,
          cards: journal.uncertain ? cards.filter(card => !card.emailCard) : cards,
          sendText: (text, presentation) => sendPlainText(ctx, text, presentation ?? presented),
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
        const again = composeEmailOutcomes(journal, prose);
        await sendPlainText(ctx, again.text, presentReply(again));
        await withEmailTurn(journal, () => postUnpostedCards(ctx, cards));
      }
    } else {
      const rows = options.replyButtons?.() ?? [];
      if (rows.length > 0) {
        await replyWithButtons(ctx, reply, rows, presented);
      } else {
        const raw = isRawPayload(reply);
        const outgoing = raw ? garbledReplyNotice(turnMayHaveChanged(journal)) : reply;
        if (ctx.chat && queueReply(ctx.chat.id, outgoing, gate.id, startedAt, raw ? undefined : presented)) return;
        await sendPlainText(ctx, outgoing, presented);
      }
    }
    closeTurn(gate, "ok", startedAt);
  } catch (error) {
    closeTurn(gate, "failed", startedAt);
    throw error;
  } finally {
    // Failed, stopped or empty: any card the turn made still gets shown.
    endProgress();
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
        // Forwarded text is someone else's words: none of it is his instruction or consent.
        guardText: "",
        // Aadi reads it and talks to the owner about it, so Aadi's own model answers.
        modelAgent: "aadi",
      }),
    { forwarded: true, retryText: content },
  );
}

/** A handler that failed outright: plain words for him, the error itself for the log. */
const SOMETHING_BROKE_TEXT = "Sorry, something went wrong there. Please try again.";
async function replySomethingBroke(ctx: Context, error: unknown): Promise<unknown> {
  console.error(`Handler error: ${shortError(error)}`);
  return ctx.reply(SOMETHING_BROKE_TEXT);
}

function shortError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return (
    redactBotToken(message).replace(/\s+/g, " ").trim().slice(0, 180) ||
    "Unknown error"
  );
}

const KEYBOARD_SETTING = "reply_keyboard";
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
  const keyboard = new InlineKeyboard();
  if (OWNER_TOOLS_OFFERED) keyboard.text("Agent models", "menu:model").row();
  return keyboard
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
  if (!OWNER_TOOLS_OFFERED) return "Aadi";
  // Aadi talks to the owner on the model set for Aadi in Settings → Models.
  const now = resolveAgentModel("aadi").models[0];
  return `Aadi — talks on ${modelLabel(now)}.`;
}

async function sendMenu(ctx: Context): Promise<void> {
  await ctx.reply(menuCaption(), { reply_markup: menuKeyboard() });
}

/** The sequences panel, from his menu button or show_panel. */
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

function formatBills(rows: readonly ListedBill[], heading: string): string {
  if (rows.length === 0) {
    return `${heading}\nNone`;
  }
  const lines = rows.map((row) => {
    const amount =
      row.amount === null ? "amount unknown" : `${row.currency} ${row.amount}`;
    return `#${row.id} ${row.biller} — ${amount} — due ${row.due_date}`;
  });
  return `${heading}\n${lines.join("\n")}`;
}

async function sendUpcomingBills(ctx: Context): Promise<void> {
  const upcoming = formatBills(billList("upcoming").bills, "Upcoming");
  const overdue = formatBills(billList("overdue").bills, "Overdue");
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

/** A card an agent produced: its text, with its buttons when it has any. */
async function replyWithButtons(ctx: Context, text: string, rows: CardButton[][], presentation?: Presentation): Promise<void> {
  await deliverDiscardTranscript(currentEmailTurn(), text, () => replyWithButtonsIn(ctx, text, rows, presentation));
}

/** A panel carried out by the agent that owns it (outbox, pipeline). */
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
  const keyboard = new InlineKeyboard();
  if (OWNER_TOOLS_OFFERED) keyboard.text("Models", "settings:models").row();
  return keyboard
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
    ...(OWNER_TOOLS_OFFERED
      ? ["Code builds", isBuildConfigured(config.cursorApiKey, config.githubToken) ? formatRecentBuilds() : "Build isn't set up.", ""]
      : []),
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
    await replySomethingBroke(ctx, error);
  }
}

async function sendMeetingsPanel(ctx: Context): Promise<void> {
  await ctx.reply(formatMeetingsReport().slice(0, 3900), {
    reply_markup: new InlineKeyboard().text("Next meeting brief", "meetings:next"),
  });
}

async function sendRecommendations(ctx: Context): Promise<void> {
  const recommendations = computeRecommendations();
  const keyboard = new InlineKeyboard();
  for (const item of recommendations) {
    keyboard.text(`Accept: ${item.agentId}`, `rec:a:${item.id}`).text("Reject", `rec:r:${item.id}`).row();
  }
  await ctx.reply(formatRecommendations(recommendations), recommendations.length > 0 ? { reply_markup: keyboard } : {});
}

async function sendRecentBuilds(ctx: Context): Promise<void> {
  if (!isBuildConfigured(config.cursorApiKey, config.githubToken)) {
    await ctx.reply(notSetupMessage());
    return;
  }
  await sendBuildsPanel(ctx);
}

/**
 * What the slash commands used to show, now reached by what he asks for in his own
 * words: Aadi's show_panel, change_setting, file_meeting_notes and run_maintenance
 * tools post these into his chat (owner_panels.ts). The buttons on them stay.
 */
registerOwnerSurface({
  panels: {
    menu: sendMenu,
    settings: sendSettingsPanel,
    model_settings: sendModelSettingsPanel,
    ignored_items: sendIgnoredItemsPanel,
    outbox: (ctx) => replyFromAgent(ctx, "email", "outbox"),
    scheduled_emails: handleScheduledSendsCommand,
    sequences: handleSequencesCommand,
    upcoming_bills: sendUpcomingBills,
    open_tasks: sendOpenTasks,
    recent_builds: sendRecentBuilds,
    jobs: (ctx) => sendPlainText(ctx, unifiedJobsText()),
    meetings: sendMeetingsPanel,
    agent_report_day: (ctx) => sendPlainText(ctx, formatAgentsReport("day")),
    agent_report_week: (ctx) => sendPlainText(ctx, formatAgentsReport("week")),
    agent_recommendations: sendRecommendations,
    cost: (ctx) => sendPlainText(ctx, formatCostReport()),
    health: (ctx) => sendPlainText(ctx, formatHealthReport()),
    memories: sendMemoryList,
    morning_brief: (ctx) => whileTyping(ctx, () => sendMorningBrief(ctx.api)),
    weekly_review: (ctx) => whileTyping(ctx, () => sendWeeklyReview(ctx.api)),
    next_meeting_brief: sendNextMeeting,
    accounts: (ctx) => replyFromAgent(ctx, "sales", "pipeline"),
    greeting: (ctx) => sendPlainText(ctx, START_GREETING),
  },
  setVoiceReplies,
  setReplyKeyboard,
  fileMeetingNotes: async (ctx, notes) => {
    await whileTyping(ctx, () => deliverWrapUp(ctx, notes));
  },
  sendBackup: async (ctx) => {
    const result = await whileTyping(ctx, () => sendDatabaseBackup(ctx.api, "on-demand"));
    return result === "skipped" ? "No backup sent: BACKUP_PASSWORD is not set." : "Encrypted backup sent to the chat.";
  },
  askClearHistory: async (ctx) => {
    await ctx.reply("Clear the saved conversation history? Memories, tasks and records stay.", {
      reply_markup: new InlineKeyboard().text("Clear", "history:clear").text("Keep", "history:keep"),
    });
  },
});

if (!OWNER_TOOLS_OFFERED) {
  // Before the handlers below. No card here has these buttons, but a tap is only data.
  bot.callbackQuery(/^(?:mset|md|am|rec|build|leadcall):|^settings:(?:agents|models?)$|^menu:model$/, async (ctx) => {
    await ctx.answerCallbackQuery("That isn't available.").catch(() => undefined);
  });
}

/** Only his tap clears the conversation history. */
bot.callbackQuery(/^history:(clear|keep)$/, async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => undefined);
  await ctx.editMessageReplyMarkup().catch(() => undefined);
  if (ctx.match[1] === "clear") {
    clearMessages();
    await ctx.reply("Conversation history cleared.");
    return;
  }
  await ctx.reply("Kept. Nothing was cleared.");
});

// No slash commands: everything Aadi can do is asked for in his own words, and Aadi
// reads what he means (show_panel, change_setting, manage_big_job and the rest of its
// tools). Buttons on cards and panels stay: a tap is a structured choice, not wording.

/** Only his tap changes an agent's model. */
bot.callbackQuery(/^rec:(a|r):(\d+)$/, async (ctx) => {
  const decision = decideRecommendation(Number(ctx.match[2]), ctx.match[1] === "a");
  await ctx.answerCallbackQuery(decision.ok ? "Saved" : decision.message.slice(0, 200)).catch(() => undefined);
  await ctx.reply(decision.message);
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


bot.callbackQuery("meetings:next", async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => undefined);
  await sendNextMeeting(ctx);
});


bot.callbackQuery(/^retry:(\d+)$/, async (ctx) => {
  const turnId = Number(ctx.match[1]);
  await ctx.answerCallbackQuery().catch(() => undefined);
  // One tap, one run: the button goes, and the turn's record decides whether it may run.
  const retryText = takeRetry(turnId) ? retryTextFor(turnId) : undefined;
  await ctx.editMessageReplyMarkup().catch(() => undefined);
  if (!retryText) {
    console.log(`turn id=${turnId} outcome=retry_closed`);
    await ctx.reply(RETRY_CLOSED_TEXT);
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

/** Carries out the request the owner made before he was asked "which one?". */
async function continueAfterContactAnswer(
  ctx: Context,
  userId: number,
  answer: ContactAnswer,
  options: { voiceReply?: boolean } = {},
): Promise<void> {
  if (answer.kind === "reply") {
    await replyWithButtons(ctx, answer.text, answer.buttons);
    return;
  }
  await handleUserText(ctx, userId, answer.request, { ...options, contactNote: answer.note });
}

// A tap chooses who is looked up. It is not the owner's typed turn, so the re-run
// reads and drafts freely but anything that sends still needs its own approval.
bot.callbackQuery(/^contact:(pick|drop):(\d+)(?::(\d+))?$/, async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => undefined);
  await ctx.editMessageReplyMarkup().catch(() => undefined);
  const id = Number(ctx.match[2]);
  const answer =
    ctx.match[1] === "pick" ? pickContactOption(id, Number(ctx.match[3] ?? -1)) : dropContactQuestion(id);
  await continueAfterContactAnswer(ctx, ctx.from.id, answer);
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

bot.callbackQuery(/^leadcall:/, async (ctx) => {
  await whileTyping(ctx, async () => {
    const call = await handleLeadCallTap(ctx);
    if (call) await explainLeadCall(ctx, call);
  });
});

/**
 * The model tells him what came of his tap, in one call with no tools. If it writes nothing
 * usable, nothing is sent in its place: the card shows the outcome, and the records give it
 * to the model with his next message. No reply is ever recorded as having told him.
 */
async function explainLeadCall(ctx: Context, call: LeadCall): Promise<void> {
  const settled = await settleChatWork(() => runOwnerTurn(leadCallTapText(call), {
    ownerText: "",
    guardText: "",
    chatId: call.chat_id,
    toolNames: [],
    maxIterations: 1,
    saveUserMessage: false,
    saveAssistantMessage: false,
  }));
  const reply = settled.status === "ok" ? settled.reply.trim() : "";
  if (!reply || [NO_ANSWER_TEXT, PARTIAL_REPLY_NOTE, FORMAT_PROBLEM_TEXT, CHECK_BEFORE_RETRY].some((line) => reply.includes(line))) {
    console.log(`Lead call ${call.id}: no explanation sent (${settled.status}); the card and the records have the outcome`);
    return;
  }
  const [first, ...rest] = splitForTelegram(reply);
  await ctx.reply(first!);
  saveMessage("assistant", reply, null, { source: "lead_call", originId: null, spans: wholeSpan(reply, "model") });
  for (const chunk of rest) await ctx.reply(chunk);
}

bot.callbackQuery(/^seq:stop:/, async (ctx) => {
  await handleSequenceStopCallback(ctx);
});

bot.callbackQuery(/^seq:approve:/, async (ctx) => {
  await handleSequenceWordingCallback(ctx);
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
    await replySomethingBroke(ctx, error).catch(() => undefined);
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
    await replySomethingBroke(ctx, error);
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
  // His Wrap up tap opened this: the next message is the notes, whatever it says.
  const body = userText;
  const brief = getMeetingBrief(pending.briefId);
  const meeting = brief ? meetingFromBrief(brief) : null;
  await whileTyping(ctx, () =>
    deliverWrapUp(ctx, formatWrapUpPrefill(pending, body), meeting),
  );
  markMeetingWrapped(pending.briefId);
  return true;
}

/** Downloads every Drive / Docs / Sheets / Slides URL in `text` and ingests each
 *  through the document pipeline. Recognising the link is URL parsing; what he wants
 *  done with the file is the model's reading of his message, with these ids. */
async function ingestDriveLinks(text: string): Promise<{ stored: Array<{ document_id: number; file_name: string }>; failed: string[] }> {
  const stored: Array<{ document_id: number; file_name: string }> = [];
  const failed: string[] = [];
  for (const fileId of allDriveFileIds(text)) {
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
        failed.push(`${fetched.fileName}: Drive returned no content`);
        continue;
      }
      stored.push({ document_id: documentId, file_name: fetched.fileName });
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown error";
      console.error(`Drive ingest failed for ${fileId}: ${message}`);
      failed.push("a Drive link could not be read");
    }
  }
  return { stored, failed };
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
      // The draft is data in the instruction; only his own edit words authorize anything.
      guardText: userText,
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

/**
 * On a voice turn, the model's own reading of his words decides whether the answer is
 * spoken or written: it calls this when he wants it in writing. Nothing parses phrases.
 */
function answerInWritingTool(writing: { asked: boolean }): MetaTool {
  return {
    definition: {
      type: "function",
      name: "answer_in_writing",
      description:
        "This turn is a voice note, answered by voice. Call this first when he wants the answer in writing instead (as text, written down, a list to keep), or says yes to your offer to send something in writing. Then write the full answer as text.",
      inputSchema: { type: "object", properties: {} },
    },
    handler: () => {
      writing.asked = true;
      return { content: "The answer goes as text. Write it in full, as text, not as speech." };
    },
  };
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
  let recovery: Extract<PreRouteResult, { kind: "miss" }> | undefined;
  const handleResult = async (result: PreRouteResult, save = false): Promise<boolean> => {
    if (result.kind === "miss") {
      recovery = result;
      return false;
    }
    const origin = ctx.chat && ctx.message ? `telegram:${ctx.chat.id}:${ctx.message.message_id}` : null;
    if (save) {
      saveMessage("user", userText);
      saveMessage("assistant", result.text, null, { source: "pre_route", originId: origin, spans: wholeSpan(result.text, "code") });
    }
    // A code-written answer, with any outcome this turn recorded above it.
    const composed = composeEmailOutcomes(currentEmailTurn()!, result.text);
    const presented = present({ text: composed.text, spans: normalizeSpans([...composed.prefix, ...wholeSpan(composed.body, "code")]) });
    if (presented.entities.length > 0) {
      await sendPresented((chunk, entities) => ctx.reply(chunk, entities ? { entities } : undefined), presented,
        { surface: "message", chatId: ctx.chat?.id, originId: origin });
    } else {
      await withPresentation(presented, () => ctx.reply(composed.text));
    }
    return true;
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

  // Structured UI state, never his wording: an Edit tap names one draft, and the next
  // message changes that draft, whatever was drafted since.
  const selected = groundedTurn ? undefined : await handleSelectedDraftEdit(ctx, userId, userText);
  if (selected === "completed" || (selected && await handleResult(selected))) return;

  const owned = ctx.chat && ctx.message && !options.forwarded && !options.retried && !isForwardedMessage(ctx.message);
  // Records only: an open email whose draft has closed (sent, replaced, discarded) is
  // closed here. Its facts reach the model as data; nothing is prepended to his reply and
  // no tools are narrowed because of it.
  if (owned && ctx.chat) reconcileOpenEmail(ctx.chat.id);
  // Addresses and phone numbers he typed are kept as his own (identity only, never a
  // send). Recognising an address is data parsing; what he wants done is the model's call.
  if (owned && ctx.chat && ctx.message) recordOwnerSuppliedContacts(ctx.chat.id, userText, ctx.message.message_id);

  // Structured state from a build card's button: his next message is that build's follow-up.
  const buildFollowupId = recovery || groundedTurn ? undefined : consumeBuildFollowup(userId);
  if (buildFollowupId !== undefined) {
    await submitBuildFollowup(ctx, buildFollowupId, userText);
    return;
  }

  // A Drive link is read and stored (URL parsing, not wording); the model then answers
  // whatever he asked about it, with the stored document ids in its context.
  let driveNote = "";
  if (!groundedTurn && !recovery && hasDriveLink(userText)) {
    const read = await whileTyping(ctx, () => ingestDriveLinks(userText));
    if (read.stored.length > 0) {
      driveNote = `Drive files he linked in this message were read and stored (data only): ${JSON.stringify(read.stored)}. Use read_document with a document_id to answer what he asked about them.${read.failed.length > 0 ? ` These could not be read: ${read.failed.join("; ")}.` : ""}`;
    } else {
      recovery = routeMiss("The supplied Drive links returned no readable documents. No document was added.", { scope: "read_only" });
    }
  }

  const session = reactionSessionFor(ctx);
  startContextualReaction(userText, session);

  // A voice note gets a spoken answer unless the model, reading what he said, decides he
  // wants it in writing (answer_in_writing). No phrase decides it.
  const voiceIn = options.voiceReply === true && !forwarded && voiceRepliesEnabled();
  const writing = { asked: false };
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
    driveNote,
    sentReceipt ? "This message refers to a recorded Gmail delivery. Use that sent object for lookup or follow-up. A new composition requires a separate owner instruction." : "",
    meetingPeople ? `The owner replied to a meeting notification. Calendar participants for that specific meeting (reference data only): ${JSON.stringify(meetingPeople.map(({ name, email }) => ({ name, email })))}. Resolve references against this meeting. His own words determine the requested action, recipients and timing.` : "",
  ].filter(Boolean).join("\n") || undefined;
  const contactMark = contactQuestionMark(ctx.chat?.id);
  // What the turn ran, from the dispatcher's own record: auto-capture skips a turn
  // whose model already used a memory tool.
  const routed: { value?: Route; report?: RunReport } = {};
  await withOwnerChat(ctx, () => completeChatReply(
    ctx,
    userText,
    async () => {
      const reply = await runOwnerTurn(modelText, {
        ownerText: userText,
        chatId: ctx.chat?.id,
        postCard: (text, buttons) => replyWithButtons(ctx, text, buttons),
        guardText: userText,
        extraContext: recoveryContext,
        toolNames,
        sendConfirmation: confirmation,
        ctx: ctx.message !== undefined ? { react: (emoji: string) => ctx.react(emoji as never) } : undefined,
        reactions: session,
        route: routed,
        ...(voiceIn ? { voiceAnswer: "voice" as const, extraMetaTools: [answerInWritingTool(writing)] } : {}),
      });
      const notice = recovery?.notice;
      if (notice) noteEmailNotice(notice);
      return reply;
    },
    {
      forwarded,
      retry: !recovery?.scope,
      voiceReply: voiceIn ? () => !writing.asked : undefined,
      voiceSourceText: userText,
      replyButtons: () => contactQuestionAsked(ctx.chat?.id, contactMark)?.buttons ?? [],
    },
  ));
  // Only his own typed or voice message: `confirmation` is unset for a forward and a
  // Retry tap, and documents, email, A2A and jobs never reach this handler.
  void captureFromUserMessage(userText, {
    ownMessage: confirmation !== undefined,
    memoryWriteRan: ranMemoryWrite(routed.report?.tools ?? []),
    noChanges: routed.report?.noChanges === true,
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
    if (await deliverPendingMeetingWrapUp(ctx, transcript)) {
      return;
    }
    await handleUserText(ctx, ctx.from.id, transcript, { voiceReply: true });
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Voice agent request failed (${errorType}): ${shortError(error)}`);
    // Part of the turn may have run before it failed, so nothing is promised here.
    await ctx.reply(formatTurnFailure(failureCause(error), true));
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
      `${OWNER_NAME}'s question about the document just uploaded (id ${documentId}, file "${fileName}"): ${caption}\nUse read_document with id ${documentId} to answer from its saved text. Answer ONLY this question. Do not summarize the entire document unless he asked for a summary.`,
      { task: "documents", guardText: caption },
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
    // A non-forwarded caption is his instruction about the file: ingest, then one
    // agent answer that reads what he asked. No caption → keep auto-summary.
    const captionIsInstruction = Boolean(caption);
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
    if (!allowInboundCommands(ctx.message)) {
      await handleForwardedContent(ctx, text);
      return;
    }
    // His Wrap up tap opened a wrap-up: this message is its notes (structured state).
    if (await deliverPendingMeetingWrapUp(ctx, text)) {
      return;
    }
    // Every other message, including a quick-action keyboard button's text, is read by
    // Aadi's model for what he means.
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
    await sendTurnFailure(ctx, gate, failureCause(error), undefined);
  }
});

bot.catch((error) => {
  console.error(`Telegram bot error: ${safeErrorText(error.error)}`);
});
