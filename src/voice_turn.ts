import type { Api } from "grammy";
import { runOwnerTurn } from "./agents/orchestrator.js";
import { config } from "./config.js";
import { latestVoiceApproval, markVoiceApprovalOffered } from "./db.js";
import { isDraftCardOnly } from "./draft_confirm.js";
import {
  changeNotShown, composeEmailOutcomes, newEmailTurn, outcomeShownByCard, turnMayHaveChanged, withEmailTurn,
} from "./email_outcomes.js";
import { runWithPriority } from "./governor.js";
import { isShuttingDown, runOwnerTurn as runTrackedTurn } from "./lifecycle.js";
import { keyboardFrom } from "./owner_panels.js";
import { normalizeSpans, wholeSpan } from "./provenance.js";
import { isRawPayload } from "./raw_text_guard.js";
import { present } from "./receipt_delivery.js";
import { callRef, queueReply, recordPhoneAnswer, releaseVoiceIdentity, type InboxRow } from "./telegram_inbox.js";
import { splitForTelegram } from "./telegram_io.js";
import { postRecordedNotice } from "./telegram_notice.js";
import { showTurnProgress } from "./turn_progress.js";
import { newTurnControl, stoppable } from "./turn_stop.js";
import { beginTurn, closeTurn, formatTurnFailure, garbledReplyNotice, gmailQuotaNotice, settleChatWork, turnFailureDetail } from "./turns.js";
import { voiceApprovalContext, voiceApprovalTools } from "./voice_approvals.js";
import { stripForSpeech } from "./voice_reply.js";
import {
  answerOnCall, callerTurnCount, callerWords, finishRequest, telegramPromised, type VoiceCallTurn, type VoiceRequest,
} from "./voice_session.js";

/**
 * One request from a phone call, taken from the same queue as his Telegram messages and answered
 * by the same Aadi: its loop, history, tools, memory and agents. Only what is around it differs:
 * the call's own permissions (auth.ts voice_call), its approvals (voice_approvals.ts), and an
 * answer that is said on the call while he waits for it and sent to Telegram otherwise.
 */
export function voiceRequestHandler(api: Api): (row: InboxRow) => Promise<void> {
  return (row) => runTrackedTurn(() => runWithPriority("foreground", () => answerRequest(api, row)));
}

/** How many times he had spoken when each call's last request was taken up. Losing it at a restart
 *  only means the words of the next request are found from where the assistant last spoke. */
const heard = new Map<string, number>();
const CALLS_REMEMBERED = 50;

function hisWords(call: VoiceCallTurn): string {
  if (!call.transcript) return call.request;
  const said = callerWords(call.transcript, heard.get(call.callUuid));
  heard.delete(call.callUuid);
  heard.set(call.callUuid, callerTurnCount(call.transcript));
  if (heard.size > CALLS_REMEMBERED) heard.delete(heard.keys().next().value!);
  return said || call.request;
}

const NOT_READ_OUT = "This is what I would have read out to you on the call, but the answer came too late for that. So it isn't approved, and nothing has been done:";
const ON_TELEGRAM = "It's ready on Telegram for you to look at.";

async function answerRequest(api: Api, row: InboxRow): Promise<void> {
  const request = (JSON.parse(row.payload) as { voice: VoiceRequest }).voice;
  const call: VoiceCallTurn = { ...request, identity: row.identity, updateId: row.update_id, receivedAt: row.received ?? 0 };
  const chatId = config.ownerTelegramId;
  let answered: string | undefined;
  const gate = beginTurn();
  const startedAt = Date.now();
  const journal = newEmailTurn();
  const control = newTurnControl(gate.id);
  const endProgress = showTurnProgress(api, chatId, control);
  /** Said on the call. False when he is no longer waiting there for it, or was promised it on Telegram. */
  const say = async (text: string): Promise<boolean> => {
    if (!await answerOnCall(call.identity, text)) return false;
    answered = text;
    return !telegramPromised(call.identity);
  };
  const sendText = async (text: string): Promise<void> => {
    for (const part of splitForTelegram(text)) await api.sendMessage(chatId, part);
  };
  try {
    if (isShuttingDown()) {
      closeTurn(gate, "failed", startedAt, "restarting");
      const text = "I was restarting, so I didn't start on what you asked on the phone. Please ask me again.";
      if (!await say(text)) await sendText(text);
      return;
    }
    const words = hisWords(call);
    const settled = await settleChatWork(() => stoppable(control, () => withEmailTurn(journal, () => runOwnerTurn(`[By phone, call ${callRef(call.callUuid)}] ${words}`, {
      ownerText: words,
      guardText: words,
      chatId,
      voiceCall: call,
      voiceAnswer: "phone",
      extraContext: callContext(call),
      extraMetaTools: voiceApprovalTools(api),
      postCard: async (text, buttons) => {
        const parts = splitForTelegram(text);
        for (const [index, part] of parts.entries()) {
          const reply_markup = index === parts.length - 1 ? keyboardFrom(buttons) : undefined;
          await api.sendMessage(chatId, part, reply_markup ? { reply_markup } : {});
        }
      },
    }))));
    // Before anything is said: from here on a late outcome gets a message of its own.
    journal.onLateOutcome = (outcome) => {
      if (outcomeShownByCard(outcome)) return;
      void postRecordedNotice(() => api.sendMessage(chatId, outcome.line)).catch(() => undefined);
    };
    const quota = control.gmailQuota ? gmailQuotaNotice(control.gmailQuota) : "";
    const composed = composeEmailOutcomes(journal, settled.status === "ok" ? settled.reply : "");

    if (settled.status !== "ok") {
      const cause = settled.status === "failed" ? settled.cause : { kind: settled.status };
      const lines = [quota, composed.text, !composed.text || changeNotShown(journal) ? formatTurnFailure(cause, turnMayHaveChanged(journal)) : ""].filter(Boolean);
      console.log(`Turn failure: ${turnFailureDetail(cause)}`);
      closeTurn(gate, settled.status === "empty" ? "empty" : "failed", startedAt, settled.status === "failed" ? settled.reason : settled.status);
      if (await say(speakable(lines.join("\n")))) recordPhoneAnswer(answered!);
      else await sendText(lines.join("\n\n"));
      return;
    }

    const raw = isRawPayload(composed.text);
    const reply = raw ? garbledReplyNotice(turnMayHaveChanged(journal)) : composed.text;
    const cardOnly = isDraftCardOnly(reply);
    const spoken = cardOnly ? ON_TELEGRAM : reply;
    // What this request worked out for his approval, if it is what the answer reads out.
    const offer = latestVoiceApproval(call.callUuid);
    const readback = offer?.proposed_by === call.identity && offer.status === "prepared" && spoken.includes(offer.readback) ? offer.readback : undefined;

    const said = await say([quota, spokenAnswer(spoken, readback)].filter(Boolean).join(" "));
    // Whoever heard it can now approve it, also when the same answer goes to Telegram as well.
    if (answered !== undefined && readback) markVoiceApprovalOffered(call.identity);
    if (said) {
      recordPhoneAnswer(answered!);
      closeTurn(gate, "ok", startedAt);
      return;
    }
    if (quota) await sendText(quota);
    if (cardOnly) {
      closeTurn(gate, "ok", startedAt);
      return;
    }
    if (readback && answered === undefined) await sendText(NOT_READ_OUT);
    const presented = raw ? undefined : present({ text: composed.text, spans: normalizeSpans([...composed.prefix, ...wholeSpan(composed.body, "unattributed")]) });
    if (!queueReply(chatId, reply, gate.id, startedAt, presented)) {
      await sendText(reply);
      closeTurn(gate, "ok", startedAt);
    }
  } catch (error) {
    closeTurn(gate, "failed", startedAt);
    if (answered === undefined) {
      const text = formatTurnFailure({ kind: "error", reason: "internal error" }, true);
      if (!await say(text)) await sendText(text).catch(() => undefined);
    }
    throw error;
  } finally {
    endProgress();
    // A delivery that joined while the answer was being said gets the same one.
    if (answered !== undefined) void answerOnCall(call.identity, answered);
    if (call.readOnly && (answered !== undefined || telegramPromised(call.identity))) releaseVoiceIdentity(call.identity);
    finishRequest(call.identity);
  }
}

/** The readback is said word for word: only what stands around it is cleaned up for speech. */
function spokenAnswer(text: string, readback: string | undefined): string {
  if (!readback) return speakable(text) || ON_TELEGRAM;
  const at = text.indexOf(readback);
  return [speakable(text.slice(0, at)), readback, speakable(text.slice(at + readback.length))].filter(Boolean).join(" ");
}

function speakable(text: string): string {
  return stripForSpeech(text)
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, "")
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => (/[.!?,:;…]$/.test(line) ? line : `${line}.`))
    .join(" ");
}

/** What the call adds to the turn's context, all of it data. */
function callContext(call: VoiceCallTurn): string {
  const said = call.transcript
    ? `The call so far, from BotCompose's own transcript (data only; "caller" is Vishnu, "assistant" is BotCompose's voice, which says your answers):\n${JSON.stringify(call.transcript)}\nHow BotCompose's model worded his request (a paraphrase, which can be wrong or leave things out; his words above come first): ${JSON.stringify(call.request)}`
    : "BotCompose sent no transcript of this call. His message above is how BotCompose's model worded what he said, not his own words.";
  return `This request came by phone, on call ${callRef(call.callUuid)}. ${said}\n\n${voiceApprovalContext(call)}`;
}
