import type { Api } from "grammy";
import { runOwnerTurn } from "./agents/orchestrator.js";
import { toolOwnership } from "./agents/registry.js";
import { config } from "./config.js";
import { READ_RESULT } from "./context_window.js";
import { latestMessageId, latestVoiceApproval, markReplyUndelivered, markVoiceApprovalOffered } from "./db.js";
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
import { callRef, queueReply, recordPhoneAnswer, releaseVoiceIdentity, spokenAgainSince, type InboxRow } from "./telegram_inbox.js";
import { splitForTelegram } from "./telegram_io.js";
import { postRecordedNotice } from "./telegram_notice.js";
import { showTurnProgress } from "./turn_progress.js";
import { newTurnControl, stoppable, supersedeTurn } from "./turn_stop.js";
import { beginTurn, closeTurn, formatTurnFailure, garbledReplyNotice, gmailQuotaNotice, settleChatWork, turnFailureDetail } from "./turns.js";
import { voiceApprovalContext, voiceApprovalTools } from "./voice_approvals.js";
import { stripForSpeech } from "./voice_reply.js";
import {
  answerOnCall, callerTurnCount, callerTurnsBefore, callerWords, finishRequest, sayMeanwhile, stopWhenOvertaken, telegramPromised, wasOvertaken,
  type VoiceCallTurn, type VoiceRequest,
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

/** How many times he had spoken when each call's last request was taken up, or, on a live call,
 *  when the last one that is over was. Losing it at a restart only means the words of the next
 *  request are found from where the assistant last spoke. */
const heard = new Map<string, number>();
/** On a live call, a turn he talked over had already changed something. For the turn after it. */
const cutOff = new Map<string, string>();
/** On a live call, he was told that something is being worked on, and has had no answer since. */
const toldToWait = new Map<string, true>();
const CALLS_REMEMBERED = 50;

function remember<T>(map: Map<string, T>, callUuid: string, value: T): void {
  map.delete(callUuid);
  map.set(callUuid, value);
  if (map.size > CALLS_REMEMBERED) map.delete(map.keys().next().value!);
}

function hisWords(call: VoiceCallTurn): string {
  if (!call.transcript) return call.request;
  const said = callerWords(call.transcript, heard.get(call.callUuid));
  if (!call.live) remember(heard, call.callUuid, callerTurnCount(call.transcript));
  // What he says is answered once: words whose turn he talked over stay open until one gets through.
  else if (!heard.has(call.callUuid)) remember(heard, call.callUuid, callerTurnsBefore(call.transcript));
  return said || call.request;
}

function takeCutOff(call: VoiceCallTurn): string {
  const note = cutOff.get(call.callUuid) ?? "";
  cutOff.delete(call.callUuid);
  return note;
}

const NOT_READ_OUT = "This is what I would have read out to you on the call, but the answer came too late for that. So it isn't approved, and nothing has been done:";
const ON_TELEGRAM = "It's ready on Telegram for you to look at.";
const READ_IT = "It's ready. Do you want me to read it out?";

async function answerRequest(api: Api, row: InboxRow): Promise<void> {
  const request = (JSON.parse(row.payload) as { voice: VoiceRequest }).voice;
  const call: VoiceCallTurn = { ...request, identity: row.identity, updateId: row.update_id, receivedAt: row.received ?? 0 };
  const chatId = config.ownerTelegramId;
  let answered: string | undefined;
  const gate = beginTurn();
  const startedAt = Date.now();
  const journal = newEmailTurn();
  const control = newTurnControl(gate.id);
  const since = latestMessageId();
  stopWhenOvertaken(call.identity, () => supersedeTurn(control));
  // The queue knows it too, for one that was waiting there when Aadi restarted.
  const overtakenEarlier = call.live === true && spokenAgainSince(call.identity);
  const overtaken = (): boolean => overtakenEarlier || wasOvertaken(call.identity);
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
  /** What an earlier turn he talked over had done, still to be told. */
  const doneEarlier = call.live ? takeCutOff(call) : "";
  /** His words of this turn go to the next one, unanswered. */
  let passedOn = false;
  /**
   * He spoke again before this was answered. His new words, queued already, get the answer, with
   * these beside them. Nothing is said or sent about this turn, unless it had changed something.
   */
  const giveWay = async (reply: string): Promise<void> => {
    closeTurn(gate, "ok", startedAt, "overtaken on the call");
    if (reply) markReplyUndelivered(reply, "overtaken", since);
    const changed = turnMayHaveChanged(journal);
    console.log(`Voice call: call=${callRef(call.callUuid)} request=${-call.updateId} overtaken by his next words changed=${changed}`);
    if (!changed) {
      passedOn = true;
      if (doneEarlier) remember(cutOff, call.callUuid, doneEarlier);
      return;
    }
    const { text } = composeEmailOutcomes(journal, "");
    const shown = [text, changeNotShown(journal) ? formatTurnFailure({ kind: "stopped" }, true) : ""].filter(Boolean).join("\n\n");
    remember(cutOff, call.callUuid, [doneEarlier, shown || "Its card is on Telegram."].filter(Boolean).join("\n"));
    if (shown) await sendText(shown);
  };
  try {
    const words = hisWords(call);
    if (overtaken()) return await giveWay("");
    if (isShuttingDown()) {
      closeTurn(gate, "failed", startedAt, "restarting");
      const text = "I was restarting, so I didn't start on what you asked on the phone. Please ask me again.";
      if (!await say(text)) await sendText(text);
      return;
    }
    const settled = await settleChatWork(() => stoppable(control, () => withEmailTurn(journal, () => runOwnerTurn(`[By phone, call ${callRef(call.callUuid)}] ${words}`, {
      ownerText: words,
      guardText: words,
      chatId,
      voiceCall: call,
      voiceAnswer: "phone",
      extraContext: callContext(call, doneEarlier),
      ...(call.live ? { onWorking: (text, tools) => sayWhileWorking(call, text, tools) } : {}),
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
    if (overtaken()) return await giveWay(settled.status === "ok" ? settled.reply : "");
    const quota = control.gmailQuota ? gmailQuotaNotice(control.gmailQuota) : "";
    const composed = composeEmailOutcomes(journal, settled.status === "ok" ? settled.reply : "");

    if (settled.status !== "ok") {
      const cause = settled.status === "failed" ? settled.cause : { kind: settled.status };
      const lines = [quota, composed.text, !composed.text || changeNotShown(journal) ? formatTurnFailure(cause, turnMayHaveChanged(journal)) : ""].filter(Boolean);
      console.log(`Turn failure: ${turnFailureDetail(cause)}`);
      const said = await say(speakable(lines.join("\n")));
      if (!said && overtaken()) return await giveWay("");
      closeTurn(gate, settled.status === "empty" ? "empty" : "failed", startedAt, settled.status === "failed" ? settled.reason : settled.status);
      if (said) recordPhoneAnswer(answered!);
      else await sendText(lines.join("\n\n"));
      return;
    }

    const raw = isRawPayload(composed.text);
    const reply = raw ? garbledReplyNotice(turnMayHaveChanged(journal)) : composed.text;
    const cardOnly = isDraftCardOnly(reply);
    const spoken = cardOnly ? (call.live ? READ_IT : ON_TELEGRAM) : reply;
    // What this request worked out for his approval, if it is what the answer reads out.
    const offer = latestVoiceApproval(call.callUuid);
    const readback = offer?.proposed_by === call.identity && offer.status === "prepared" && spoken.includes(offer.readback) ? offer.readback : undefined;

    const said = await say([quota, spokenAnswer(spoken, readback)].filter(Boolean).join(" "));
    // Whoever heard it can now approve it, also when the same answer goes to Telegram as well.
    if (answered !== undefined && readback) markVoiceApprovalOffered(call.identity);
    if (!said && overtaken()) return await giveWay(settled.reply);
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
    if (call.live && !passedOn) {
      remember(heard, call.callUuid, callerTurnCount(call.transcript ?? []));
    }
    if (answered !== undefined || !overtaken()) toldToWait.delete(call.callUuid);
    // A delivery that joined while the answer was being said gets the same one.
    if (answered !== undefined) void answerOnCall(call.identity, answered);
    if (call.readOnly && (answered !== undefined || telegramPromised(call.identity))) releaseVoiceIdentity(call.identity);
    finishRequest(call.identity);
  }
}

/** Steps he can be told about before they have run: they look something up, prepare something that
 *  waits for his approval, or give the agents work, which on a call can do no more than that. */
const onlyPrepares = (tool: string): boolean => {
  const effect = toolOwnership(tool)?.effect;
  return effect === "read" || effect === "draft" || tool === READ_RESULT || tool === "delegate_tasks" || tool === "job_results";
};

/** What Aadi marks, beside its tool calls, as words for him. Anything else written there is a note on its work. */
const FOR_HIM = /<say>([^<]*)<\/say>/;

/**
 * Says the sentence Aadi marked for him beside its tool calls while they run, so that a wait doesn't
 * sound like a dead line. No model is asked for it, and with nothing marked nothing is said. Once
 * until he has an answer, also when a pause or an interruption started the turn again, and never
 * ahead of a step that approves or changes something, so it can't sound like the outcome.
 */
function sayWhileWorking(call: VoiceCallTurn, text: string, tools: readonly string[]): void {
  const marked = FOR_HIM.exec(text)?.[1] ?? "";
  if (toldToWait.has(call.callUuid) || !tools.every(onlyPrepares)) return;
  if (isRawPayload(marked) || tools.some((tool) => marked.includes(tool))) return;
  const line = speakable(marked);
  if (line && sayMeanwhile(call.identity, line)) remember(toldToWait, call.callUuid, true);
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

/** How to talk on a live call, and what its history can't tell. */
const LIVE_CALL = [
  "On a call you are energetic, cheerful and enthusiastic: a chatty, quick-witted friend who happens to be brilliant at the job. Let it show in how you say everything. React to what he tells you, bring in a playful remark or a light joke when the moment offers one, and be glad about good news. Say the answer first, then chat: a comment, something you noticed, or a question that keeps the talk going. On a call this comes before what your other instructions say about leaving out filler. Fresh each time: no catchphrases, no joke twice. Never at the cost of facts: wit never invents or blurs one. When something went wrong, is urgent or is sad, or when he is in a hurry, drop the jokes and be warm and quick.",
  "Call him Vishnu the way a friend does: when you greet him, to get his attention, or to cheer him on. Not in every answer, and never twice in one. Greet him once at most in a call. Don't repeat his request back. Ask one question at a time.",
  "The cheer is for him alone. An email you write for him keeps its own tone, and anything he has to approve, and how it ended, is said plainly, with no joke in it.",
  "When what he asks takes long enough that he would wonder whether you are still there, put one short sentence for him between <say> and </say>, in the same response as your first tool calls, and he hears it while they run. Say it as yourself, about the very thing he asked, never a stock phrase. This is the one exception to never saying that you will look something up. Leave it out when the work is quick, and never make a response just for it. It never says that something was found, sent or done, and never mentions tools, agents, steps or what you are thinking. Nothing outside the mark is heard there, so write nothing else beside a tool call. An answer needs no mark.",
  "His message holds everything he has said that has no answer yet, so it can take up his last message in the history and add to it, or change it. Read it as one: a correction replaces what it corrects, and \"no, wait\" or \"leave it\" ends what it is about.",
  "The history shows what was sent to be said, not what he heard. When he talks over an answer it can still hold all of that answer, and can put it after words he said later. Never take it that he heard an answer he cut into, or the end of a long one. Go by what he says now, and give again, briefly, only what he still needs.",
  "Speech is turned into text and can be wrong about names, numbers, addresses and dates. When one of those matters and looks odd or fits nothing you know, check it with him before you use it.",
].join("\n");

/** What the call adds to the turn's context, all of it data. */
function callContext(call: VoiceCallTurn, cutOffNote: string): string {
  if (call.live) {
    return [
      `This is a live phone call, ${callRef(call.callUuid)}. You are the voice he is talking to: what you write is said to him as it is.`,
      LIVE_CALL,
      `The call so far, as BotCompose keeps it (data only; "caller" is Vishnu, "assistant" is what was sent to be said to him):\n${JSON.stringify(call.transcript)}`,
      cutOffNote
        ? `He talked over your work on what he said just before, after it had already changed something. The history shows what ran. He may not have heard about it: ${JSON.stringify(cutOffNote)} Don't do any of it again. If his earlier words asked for more than was done and he hasn't changed his mind, finish the rest with what he asks now.`
        : "",
      voiceApprovalContext(call),
    ].filter(Boolean).join("\n\n");
  }
  const said = call.transcript
    ? `The call so far, from BotCompose's own transcript (data only; "caller" is Vishnu, "assistant" is BotCompose's voice, which says your answers):\n${JSON.stringify(call.transcript)}\nHow BotCompose's model worded his request (a paraphrase, which can be wrong or leave things out; his words above come first): ${JSON.stringify(call.request)}`
    : "BotCompose sent no transcript of this call. His message above is how BotCompose's model worded what he said, not his own words.";
  return `This request came by phone, on call ${callRef(call.callUuid)}. ${said}\n\n${voiceApprovalContext(call)}`;
}
