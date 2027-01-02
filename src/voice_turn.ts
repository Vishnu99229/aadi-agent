import type { Api } from "grammy";
import type { MetaTool } from "./agent.js";
import { runOwnerTurn } from "./agents/orchestrator.js";
import { config } from "./config.js";
import { spokenTag } from "./chat_history.js";
import { getActiveRecentMessages, latestMessageId, latestVoiceApproval, markReplyUndelivered, markVoiceApprovalOffered } from "./db.js";
import { isDraftCardOnly } from "./draft_confirm.js";
import {
  changeNotShown, composeEmailOutcomes, newEmailTurn, outcomeShownByCard, turnMayHaveChanged, withEmailTurn,
} from "./email_outcomes.js";
import { trace } from "./execution_trace.js";
import { runWithPriority } from "./governor.js";
import { isShuttingDown, runOwnerTurn as runTrackedTurn } from "./lifecycle.js";
import { memoryContextBlock, spokenMessage } from "./memory.js";
import { keyboardFrom } from "./owner_panels.js";
import { normalizeSpans, wholeSpan } from "./provenance.js";
import { isRawPayload } from "./raw_text_guard.js";
import { present } from "./receipt_delivery.js";
import {
  callRef, finishTaken, queueReply, recordPhoneAnswer, releaseVoiceIdentity, rowCorrelation, spokenAgainSince, takeIntoTurn, type InboxRow,
} from "./telegram_inbox.js";
import { splitForTelegram } from "./telegram_io.js";
import { postRecordedNotice } from "./telegram_notice.js";
import { showTurnProgress } from "./turn_progress.js";
import { newTurnControl, stoppable } from "./turn_stop.js";
import { beginTurn, closeTurn, formatTurnFailure, garbledReplyNotice, gmailQuotaNotice, settleChatWork, turnFailureDetail } from "./turns.js";
import { leftUnapproved, voiceApprovalContext, voiceApprovalRules, voiceApprovalTools } from "./voice_approvals.js";
import { stripForSpeech } from "./voice_reply.js";
import {
  answerOnCall, callerTurnCount, callerTurnsBefore, callerWords, END_CALL, finishRequest, listenOn, sayMeanwhile, STOP_WORK,
  telegramPromised, wasOvertaken, wordsSince, type HangUp, type HangUpOffer, type HeardCount, type Hearing, type VoiceCallTurn,
  type VoiceRequest,
} from "./voice_session.js";
import { answerDuringWork, endWait, hisWordsWait, nowDoing, onlyPrepares, recordWait, sayOwnLine } from "./voice_waiting.js";
import { OWNER_NAME } from "./profile.js";

/**
 * One request from a phone call, taken from the same queue as his Telegram messages and answered
 * by the same Aadi: its loop, history, tools, memory and agents. Only what is around it differs:
 * the call's own permissions (auth.ts voice_call), its approvals (voice_approvals.ts), and an
 * answer that is said on the call while he waits for it and sent to Telegram otherwise.
 *
 * What he says on a live call while a turn is at work is handed to that turn (voice_session.ts
 * LiveTurn). Nothing is stopped or started again for it: the model reads it at its next step, with
 * everything found so far, and judges what it means. Only what comes in once the answer is being
 * said, or before a turn has begun, is left for a turn of its own.
 */
export function voiceRequestHandler(api: Api): (row: InboxRow) => Promise<void> {
  return (row) => runTrackedTurn(() => runWithPriority("foreground", () => answerRequest(api, row)));
}

/** How many times he had spoken when each call's last request was taken up, or, on a live call,
 *  when the last one that is over was. Losing it at a restart only means the words of the next
 *  request are found from where the assistant last spoke. */
const heard = new Map<string, number>();
/** On a live call, a turn whose answer never got through had already changed something. For the turn after it. */
const cutOff = new Map<string, string>();
/** On a live call, the last answer was said after his next words had come in already. For the turn that answers those. */
const saidAfterHisWords = new Map<string, true>();
/** A step goes on this long after he spoke before he gets an answer beside it. Most are over sooner. */
const ANSWER_DURING_WORK_AFTER_MS = 3_000;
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
  // What he says is answered once: words whose answer never got through stay open until one does.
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
  /** The call as it stands with the last thing he said that this turn has read. */
  let call: VoiceCallTurn = { ...request, identity: row.identity, updateId: row.update_id, receivedAt: row.received ?? 0 };
  const chatId = config.ownerTelegramId;
  let answered: string | undefined;
  const gate = beginTurn();
  const startedAt = Date.now();
  const journal = newEmailTurn();
  const control = newTurnControl(gate.id);
  const since = latestMessageId();
  // The queue knows it too, for one that was waiting there when Aadi restarted.
  const overtakenEarlier = call.live === true && spokenAgainSince(call.identity);
  /** What he said during the work, which this turn answers too. */
  const taken: string[] = [];
  const answers = (): string[] => [row.identity, ...taken];
  const overtaken = (): boolean => overtakenEarlier || answers().some(wasOvertaken);
  const counts: Record<HeardCount, number> = { rethought: 0, held: 0, answered: 0, ended: 0 };
  /** The memories that fit what he said last, looked up as he says it so that no step waits for them. */
  let fitting: Promise<string> = Promise.resolve("");
  let listening: ReturnType<typeof listenOn>;
  const hearing: Hearing = {
    waiting: () => listening?.waiting() === true,
    take: async () => {
      const said = listening?.take() ?? [];
      const latest = said.at(-1);
      if (!latest) return undefined;
      for (const { identity } of said) {
        takeIntoTurn(identity);
        taken.push(identity);
      }
      const words = wordsSince(call.transcript ?? [], latest.transcript ?? []) || latest.request;
      // The turn keeps its own id: what it searched, showed and prepared is on record under that.
      call = { ...latest, updateId: call.updateId };
      console.log(`Voice call: call=${callRef(call.callUuid)} request=${-call.updateId} read what he said meanwhile (${said.length}), work kept`);
      return { words, message: `${spokenTag(callRef(call.callUuid), true)} ${words}`, call: { ...call }, memories: await fitting };
    },
    changes: (tool) => !onlyPrepares(tool),
    spokeAgain: () => listening?.spokeAgain,
    keptWaiting: (over) => listening?.unreadFor(ANSWER_DURING_WORK_AFTER_MS, over) ?? Promise.resolve(),
    say: (text) => {
      const line = speakable(text);
      return line !== "" && answerDuringWork(call.callUuid, line);
    },
    resultsIn: () => nowDoing(call.callUuid, "reading"),
    count: (what) => {
      counts[what] += 1;
      trace(`call.${what}`, counts[what]);
    },
  };
  const endProgress = showTurnProgress(api, chatId, control);
  /** Said on the call. False when he is no longer waiting there for it, or was promised it on Telegram. */
  const say = async (text: string, hangUp?: HangUp): Promise<boolean> => {
    listening?.close();
    endWait(call.callUuid);
    // He said something in the last moment: he hears this first, and that is answered on the same line.
    const more = hearing.waiting();
    const sent = more ? sayMeanwhile(call.callUuid, text) : await answerOnCall(answers(), text, hangUp);
    if (more) hisWordsWait(call.callUuid, rowCorrelation(row), text);
    if (!sent) return false;
    if (more) remember(saidAfterHisWords, call.callUuid, true);
    answered = text;
    return !telegramPromised(call.identity);
  };
  const sendText = async (text: string): Promise<void> => {
    for (const part of splitForTelegram(text)) await api.sendMessage(chatId, part);
  };
  /** What an earlier turn whose answer never got through had done, still to be told. */
  const doneEarlier = call.live ? takeCutOff(call) : "";
  /** He spoke before the last answer was said, and has it now. */
  const answerCameAfter = saidAfterHisWords.has(call.callUuid);
  /** His words of this turn go to the next one, unanswered. */
  let passedOn = false;
  /** Nothing was said: what he said next is answered instead. */
  let gaveWay = false;
  /** Aadi has ended the call, with this for BotCompose. Taken back if he speaks before it is said. */
  let hangUp: HangUp | undefined;
  let crashed = false;
  /**
   * He spoke again before a turn began on this, or before its answer got through. His new words,
   * queued already, get the answer, with these beside them. Nothing is said or sent about this turn,
   * unless it had changed something.
   */
  const giveWay = async (reply: string): Promise<void> => {
    gaveWay = true;
    closeTurn(gate, "ok", startedAt, "overtaken on the call");
    if (reply) markReplyUndelivered(reply, "overtaken", since);
    const changed = turnMayHaveChanged(journal);
    trace("call.given_way", Date.now() - call.receivedAt);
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
    // No await since `overtaken`: whatever he says from here on reaches this turn.
    listening = listenOn(call, (latest) => {
      const added = wordsSince(call.transcript ?? [], latest.transcript ?? []);
      const recent = getActiveRecentMessages(6).filter((message) => !message.tool_name);
      fitting = runWithPriority("foreground", () => memoryContextBlock(added, recent, spokenMessage(call))).catch(() => "");
    });
    nowDoing(call.callUuid, "thinking", rowCorrelation(row));
    const settled = await settleChatWork(() => stoppable(control, () => withEmailTurn(journal, () => runOwnerTurn(`${spokenTag(callRef(call.callUuid))} ${words}`, {
      ownerText: words,
      guardText: words,
      chatId,
      voiceCall: { ...call },
      voiceAnswer: "phone",
      extraContext: callContext(call, doneEarlier, answerCameAfter),
      standingRules: standingRules(call),
      ...(call.live ? { onWorking: (text, tools) => sayWhileWorking(call.callUuid, text, tools) } : {}),
      ...(listening ? { hearing } : {}),
      // Last, so that the tools before it are the same as on a request without it.
      extraMetaTools: [...voiceApprovalTools(api), ...(listening ? [stopWorkTool] : []),
        ...(listening && call.hangUp ? [endCallTool(call.hangUp, () => control.gmailQuota !== undefined || somethingToHear(journal), (given) => { hangUp = given; })] : [])],
      postCard: async (text, buttons) => {
        const parts = splitForTelegram(text);
        for (const [index, part] of parts.entries()) {
          const reply_markup = index === parts.length - 1 ? keyboardFrom(buttons) : undefined;
          await api.sendMessage(chatId, part, reply_markup ? { reply_markup } : {});
        }
      },
    }))));
    if (settled.status !== "ok") hangUp = undefined;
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

    if (raw) hangUp = undefined;
    // He spoke after all, before the goodbye was said: it isn't, and the call goes on with his words.
    if (hangUp && hearing.waiting()) return await giveWay(settled.reply);
    const said = await say([quota, spokenAnswer(spoken, readback)].filter(Boolean).join(" "), hangUp);
    // Whoever heard it can now approve it, also when the same answer goes to Telegram as well.
    if (answered !== undefined && readback) markVoiceApprovalOffered(call.identity);
    if (!said && overtaken()) return await giveWay(settled.reply);
    if (hangUp) {
      trace("call.hang_up", said ? 1 : 0);
      console.log(`Voice call: call=${callRef(call.callUuid)} request=${-call.updateId} ${said ? "goodbye handed over, BotCompose asked to hang up" : "he had hung up before the goodbye"}`);
      // A goodbye alone is no use on Telegram.
      if (!said && !quota && !composed.report) {
        markReplyUndelivered(settled.reply, "hung_up", since);
        closeTurn(gate, "ok", startedAt, "he had hung up before the goodbye");
        return;
      }
    }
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
    crashed = true;
    hangUp = undefined;
    closeTurn(gate, "failed", startedAt);
    if (answered === undefined) {
      const text = formatTurnFailure({ kind: "error", reason: "internal error" }, true);
      if (!await say(text)) await sendText(text).catch(() => undefined);
    }
    throw error;
  } finally {
    endProgress();
    listening?.close();
    if (call.live && !passedOn) {
      if (answerCameAfter && !hearing.waiting()) saidAfterHisWords.delete(call.callUuid);
      remember(heard, call.callUuid, callerTurnCount(call.transcript ?? []));
    }
    // With words of his still open the wait goes on, in the turn that answers them.
    if (!hearing.waiting() && !overtaken()) endWait(call.callUuid);
    recordWait(call.callUuid, answered !== undefined ? "said" : overtaken() || gaveWay ? "none" : "telegram",
      `read_during_work=${taken.length} left_for_next=${hearing.waiting()} restarted=${passedOn} ${Object.entries(counts).map(([what, times]) => `${what}=${times}`).join(" ")}`);
    finishTaken(taken, crashed ? "failed" : "completed", answered);
    // A delivery that joined while the answer was being said gets the same one.
    if (answered !== undefined) void answerOnCall(answers(), answered, hangUp);
    if (call.readOnly && (answered !== undefined || telegramPromised(call.identity))) releaseVoiceIdentity(call.identity);
    for (const identity of answers()) finishRequest(identity);
  }
}

/** What Aadi marks, beside its tool calls, as words for him. Anything else written there is a note on its work. */
const FOR_HIM = /<say>([^<]*)<\/say>/;

/**
 * A step begins. The sentence Aadi marked for him beside its tool calls is said while they run: no
 * model is asked for it. With none marked, or with one just said, voice_waiting.ts sees to it that
 * the line doesn't go dead. The sentence is never said ahead of a step that approves or changes
 * something, so it can't sound like the outcome.
 */
function sayWhileWorking(callUuid: string, text: string, tools: readonly string[]): void {
  const marked = FOR_HIM.exec(text)?.[1] ?? "";
  if (marked && tools.every(onlyPrepares) && !isRawPayload(marked) && !tools.some((tool) => marked.includes(tool))) {
    const line = speakable(marked);
    if (line) sayOwnLine(callUuid, line);
  }
  nowDoing(callUuid, tools);
}

/** The agent loop carries it out itself while calls are running (agent.ts). Otherwise nothing runs. */
const stopWorkTool: MetaTool = {
  definition: {
    type: "function",
    name: STOP_WORK,
    description:
      `On this phone call: end the calls that are running now, when what ${OWNER_NAME} says meanwhile calls them off or makes them pointless. What was found so far is kept, and a change that has begun is finished. Only for calls that are said to be running still. To leave something you haven't started, just don't do it.`,
    inputSchema: { type: "object", properties: {} },
  },
  handler: () => ({ content: "Nothing is running now. Just don't go on with what he no longer wants." }),
};

/** This turn has something he may want to answer: a step that failed, one whose end isn't known, or
 *  a change that no line of code's tells him about. */
function somethingToHear(journal: ReturnType<typeof newEmailTurn>): boolean {
  return journal.notices.size > 0 || journal.recoveries.size > 0 || journal.uncertain || journal.inFlight > 0 || journal.openWrites > 0 ||
    changeNotShown(journal);
}

/**
 * Hangs up. Whether he is done is Aadi's to judge from what he says: no word of his does it, and
 * no other model is asked. Code sees to it that nothing is cut off. It is refused beside other
 * calls and while something he has to hear isn't said yet, and a goodbye never stands in for an
 * approval. If he speaks before it is said, it is taken back (agent.ts, takeBack).
 */
function endCallTool(offer: HangUpOffer, mustHear: () => boolean, ask: (hangUp: HangUp | undefined) => void): MetaTool {
  const goesOn = (content: string): ReturnType<MetaTool["handler"]> => ({ content: `The call goes on. ${content}`, isError: true });
  return {
    definition: {
      type: "function",
      name: END_CALL,
      description:
        `On this phone call: say goodbye to ${OWNER_NAME} and hang up. Use it when he means that he is done with the call itself: he says goodbye, asks you to hang up, or, after you asked or finished, tells you there is nothing else. Judge that from what he says in this conversation, not from single words. Cancelling, stopping or postponing a task, declining an action, a thank-you on its own, or silence doesn't end the call. When you can't tell, answer him and stay on the line. If his words also ask for, change or approve something, do that first with its own tool, and call this alone in a later step. It ends your turn, and the farewell is all he still hears.`,
      inputSchema: {
        type: "object",
        properties: {
          farewell: { type: "string", description: "Your goodbye, as you say it to him: one short, warm sentence that fits this call, never a stock phrase. If he asked something in the same breath, its short answer comes first. No question, and nothing that wasn't done." },
          ...(offer.needs ? { arguments: { ...offer.needs, description: "What the phone platform's own hang-up tool asks for." } } : {}),
        },
        required: ["farewell", ...(offer.needs ? ["arguments"] : [])],
      },
    },
    handler: (raw, turn) => {
      const input = (raw ?? {}) as { farewell?: unknown; arguments?: unknown };
      if (turn.calledTools.length > 1) return goesOn("Finish the other calls first, then end it in a step of its own if he still wants that.");
      // Its own refusals aside, which nothing came of.
      if (mustHear() || turn.unfinished?.some((name) => name !== END_CALL)) {
        return goesOn("Something in this turn failed, isn't confirmed or came with a note for him, and he has to hear that while he can still answer. Tell him now, without a goodbye.");
      }
      const farewell = typeof input.farewell === "string" ? speakable(input.farewell) : "";
      if (!farewell || isRawPayload(farewell)) return goesOn("Give the farewell in plain words.");
      const given = (typeof input.arguments === "object" && input.arguments !== null ? input.arguments : {}) as HangUp;
      const needed = (offer.needs?.required ?? []) as string[];
      const missing = needed.filter((name) => given[name] === undefined);
      if (missing.length > 0) return goesOn(`arguments has to hold ${missing.join(", ")}.`);
      ask(Object.fromEntries(needed.map((name) => [name, given[name]])));
      const left = turn.voice ? leftUnapproved(turn.voice) : "";
      return {
        content: "The goodbye is said now, and then the call ends.",
        stop: [left, farewell].filter(Boolean).join(" "),
        takeBack: () => {
          ask(undefined);
          return "The call goes on: he spoke before the goodbye was said. What he said comes next. Answer that.";
        },
      };
    },
  };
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
  `Call him ${OWNER_NAME} the way a friend does: when you greet him, to get his attention, or to cheer him on. Not in every answer, and never twice in one. Greet him once at most in a call. Don't repeat his request back. Ask one question at a time.`,
  "The cheer is for him alone. An email you write for him keeps its own tone, and anything he has to approve, and how it ended, is said plainly, with no joke in it.",
  "When what he asks takes long enough that he would wonder whether you are still there, put one short sentence for him between <say> and </say>, in the same response as your tool calls, and he hears it while they run. Say it as yourself, about the very thing he asked, never a stock phrase; playful now and then, when the moment is light. In long work you may do it again at a later step, with something new to say. This is the one exception to never saying that you will look something up. Leave it out when the work is quick, and never make a response just for it: when it stays quiet for long, code says a short line for you, so don't comment on those. It never says that something was found, sent or done, and never mentions tools, agents, steps or what you are thinking. Nothing outside the mark is heard there, so write nothing else beside a tool call. An answer needs no mark.",
  "He can speak while you work. His words then come as his next message, after the results you have by then, and your answer covers everything he has said. Judge what they do to the work from what he means: a correction or an addition changes it, calling it off ends it, a question how far you are gets a short, true answer, and someone who only checks that you are there just wants you to go on. Keep what you have found, and look up again only what his words change. Never start over because he spoke, and don't apologise for the wait more than once.",
  "His message holds everything he has said that has no answer yet, so it can take up his last message in the history and add to it, or change it. Read it as one: a correction replaces what it corrects, and \"no, wait\" or \"leave it\" ends what it is about.",
  "The history shows what was sent to be said, not what he heard. When he talks over an answer it can still hold all of that answer, and can put it after words he said later. Never take it that he heard an answer he cut into, or the end of a long one. Go by what he says now, and give again, briefly, only what he still needs.",
  "Speech is turned into text and can be wrong about names, numbers, addresses and dates. When one of those matters and looks odd or fits nothing you know, check it with him before you use it.",
].join("\n");

/** Only where the platform lets Aadi hang up. */
const HANGING_UP =
  `When ${OWNER_NAME} is done with the call, don't keep him talking: end it with end_call, which says your goodbye and hangs up. That he wants a task cancelled, stopped or left for later is about the task: the call goes on. A goodbye approves nothing that was read out to him.`;

/** The rules in callContext that stay the same while the call lasts. */
function standingRules(call: VoiceCallTurn): string[] {
  return [call.live ? LIVE_CALL : "", voiceApprovalRules(call), call.live && call.hangUp ? HANGING_UP : ""].filter(Boolean);
}

/** What the call adds to the turn's context, all of it data. */
function callContext(call: VoiceCallTurn, cutOffNote: string, answerCameAfter: boolean): string {
  if (call.live) {
    return [
      `This is a live phone call, ${callRef(call.callUuid)}. You are the voice he is talking to: what you write is said to him as it is.`,
      LIVE_CALL,
      `The call so far, as BotCompose keeps it (data only; "caller" is ${OWNER_NAME}, "assistant" is what was sent to be said to him):\n${JSON.stringify(call.transcript)}`,
      cutOffNote
        ? `Your answer to what he said just before never got through to him, and that work had already changed something. The history shows what ran. He may not have heard about it: ${JSON.stringify(cutOffNote)} Don't do any of it again. If his earlier words asked for more than was done and he hasn't changed his mind, finish the rest with what he asks now.`
        : "",
      answerCameAfter
        ? "He said this just before your last answer, the last one in the conversation, was said to him. He has that answer now, although the call above doesn't show it. Don't repeat it: add only what his words still need. If they only checked that you are there, a few friendly words will do."
        : "",
      voiceApprovalContext(call),
      call.hangUp ? HANGING_UP : "",
    ].filter(Boolean).join("\n\n");
  }
  const said = call.transcript
    ? `The call so far, from BotCompose's own transcript (data only; "caller" is ${OWNER_NAME}, "assistant" is BotCompose's voice, which says your answers):\n${JSON.stringify(call.transcript)}\nHow BotCompose's model worded his request (a paraphrase, which can be wrong or leave things out; his words above come first): ${JSON.stringify(call.request)}`
    : "BotCompose sent no transcript of this call. His message above is how BotCompose's model worded what he said, not his own words.";
  return `This request came by phone, on call ${callRef(call.callUuid)}. ${said}\n\n${voiceApprovalContext(call)}`;
}
