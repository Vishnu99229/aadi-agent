import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { config } from "./config.js";
import { isShuttingDown } from "./lifecycle.js";
import { callRef, olderThanTaken, persistVoiceRequest, rowCorrelation, spokenIdentity } from "./telegram_inbox.js";
import {
  callerWords, expectRequest, finishRequest, handOver, SAY, stopWaiting, waitFor, type CallTurn, type HangUp, type HangUpOffer,
  type VoiceRequest, type WaitingCaller,
} from "./voice_session.js";
import { hisWordsWait } from "./voice_waiting.js";

/**
 * Aadi as the model of a phone call. BotCompose sends the call so far each time the owner has said
 * something, in the form of an OpenAI chat completion, and says whatever comes back.
 *
 * Nothing runs here either: what he said joins the same queue as his Telegram messages, and
 * voice_turn.ts answers it. BotCompose drops a request only after a minute without any data, so
 * one that takes longer is kept open with comments that nobody hears, for as long as the work
 * takes. It never closes a request he talks over: his next words do that here, and go to the turn at
 * work, which answers on the newest line (handOver).
 *
 * To hang up, BotCompose's model calls the tool end_conversation, which BotCompose offers in each
 * request and carries out itself. Here that call follows the farewell, in the same answer.
 */
export const LLM_PATH = "/voice/v1/chat/completions";
/** Well under BotCompose's minute: the phone's own timers can run three times slower than asked. */
const KEEP_ALIVE_MS = 8_000;

export async function answerCompletion(req: Request, res: Response, notify: () => void): Promise<void> {
  const startedAt = Date.now();
  const body = isFields(req.body) ? req.body : {};
  const parsed = readCall(body);
  const ref = parsed.callUuid ? callRef(parsed.callUuid) : "none";
  const line = openLine(res, body, (how, chars) => console.log(`Voice call: call=${ref} ${how} chars=${chars} ms=${Date.now() - startedAt}`));
  console.log(`Voice call: received call=${ref} stream=${body.stream === true} turns=${parsed.turns?.length ?? 0} readable=${parsed.turns !== undefined}`);
  const instead = (text: string, how: string): void => { void line.say(text, how); };

  if (!config.voiceCallerRestrictionConfirmed) return instead(SAY.locked, "refused: caller restriction not confirmed");
  if (!parsed.callUuid) return instead(SAY.locked, "refused: the bot's instructions give no call id");
  if (isShuttingDown()) return instead(SAY.restarting, "refused: restarting");
  const said = parsed.turns ? callerWords(parsed.turns) : "";
  if (!parsed.turns || !said) return instead(SAY.unclear, "refused: nothing he said can be read");

  const { callUuid } = parsed;
  // One thing he says is one request, however often it is delivered.
  const identity = spokenIdentity(callUuid, parsed.turns.filter((turn) => turn.by === "caller").map((turn) => turn.text));
  // The call has moved on: it stops nothing, runs nothing, and an answer to it is not said again.
  if (olderThanTaken(identity)) return line.end("ignored: older than what he said since");
  const hangUp = offeredHangUp(body);
  const request: VoiceRequest = { callUuid, request: said, transcript: parsed.turns, live: true, ...(hangUp ? { hangUp } : {}) };
  const caller: WaitingCaller = {
    send: (text, end) => (end && hangUp ? line.say(text, "answered, then asked BotCompose to hang up", end) : line.say(text, "answered")),
    meanwhile: (text) => line.meanwhile(text),
    drop: () => line.end("line closed, a newer one or nothing left to say"),
  };
  res.once("close", () => stopWaiting(identity, caller));

  // One thread, and no await between here and the end: the turn can't begin before he is waiting.
  const row = persistVoiceRequest(identity, request, config.ownerTelegramId);
  if (row.kind === "full") return instead(SAY.busy, "refused: queue full");
  if (row.kind === "seen") {
    // He has said nothing since: this is BotCompose telling its model that the tool ran.
    if (hungUpSince(body)) return line.end("nothing more to say: BotCompose came back from hanging up");
    if (row.answer) return instead(row.answer, "repeated delivery, same answer again");
    if (row.state === "queued" || row.state === "running") {
      if (waitFor(identity, caller)) return console.log(`Voice call: call=${ref} repeated delivery joined the request under way`);
      return line.end("repeated delivery of one no longer waited for");
    }
    return row.state === "completed"
      ? instead(SAY.sent, "repeated delivery, answered on Telegram")
      : instead(SAY.interrupted, "repeated delivery of one that did not finish");
  }
  expectRequest(identity, callUuid);
  waitFor(identity, caller);
  const { toTurn, overtaken } = handOver({ ...request, identity, updateId: row.updateId, receivedAt: row.received });
  hisWordsWait(callUuid, rowCorrelation({ update_id: row.updateId, identity }));
  console.log(`Voice call: call=${ref} queued request=${-row.updateId} ${toTurn ? "handed to the turn at work" : `overtook=${overtaken}`}`);
  try {
    notify();
  } catch (error) {
    finishRequest(identity);
    throw error;
  }
}

// ---------------------------------------------------------------- what BotCompose sends

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);

/** `{{ call_info }}` as BotCompose writes it into the bot's instructions: 'call_uuid': '…'. */
const CALL_ID = /(['"]?)\bcall_uuid\1\s*[:=]\s*(['"]?)([\w.:-]{16,128})\2/g;

/**
 * The call's id, from the bot's instructions alone (nothing he says can set it), and what both
 * said. One message that can't be read makes all of it unusable, since it could be his.
 */
function readCall(body: Fields): { callUuid?: string; turns?: CallTurn[] } {
  if (!Array.isArray(body.messages)) return {};
  const ids = new Set<string>();
  const turns: CallTurn[] = [];
  let readable = true;
  for (const message of body.messages) {
    if (!isFields(message)) { readable = false; continue; }
    const text = textOf(message.content);
    if (message.role === "system" || message.role === "developer") {
      for (const match of (text ?? "").matchAll(CALL_ID)) ids.add(match[3]!);
    } else if (message.role === "user" || message.role === "assistant") {
      // The bot calling one of its own tools says nothing.
      if (text === undefined && !(message.role === "assistant" && Array.isArray(message.tool_calls))) readable = false;
      if (text) turns.push({ by: message.role === "user" ? "caller" : "assistant", text });
    } else if (message.role !== "tool" && message.role !== "function") {
      readable = false;
    }
  }
  return { callUuid: ids.size === 1 ? [...ids][0] : undefined, turns: readable ? turns : undefined };
}

const END_CONVERSATION = "end_conversation";
/** Far more than it takes to describe a few arguments. It goes into Aadi's own tool (voice_turn.ts). */
const MAX_NEEDS_CHARS = 4_000;
let lastOffer = "";

/** Whether this request lets its model hang up, and what the tool has to be given. BotCompose's
 *  reference names the tool without its arguments, so they are read from what it sends. */
function offeredHangUp(body: Fields): HangUpOffer | undefined {
  if (body.stream !== true || !Array.isArray(body.tools)) return undefined;
  const tool = body.tools.map((item) => (isFields(item) && isFields(item.function) ? item.function : undefined)).find((item) => item?.name === END_CONVERSATION);
  if (!tool) return undefined;
  const schema = isFields(tool.parameters) ? tool.parameters : {};
  const known = isFields(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required.filter((name): name is string => typeof name === "string") : [];
  const offer = `arguments=[${Object.keys(known).join(",")}] required=[${required.join(",")}]`;
  if (offer !== lastOffer) console.log(`Voice call: BotCompose offers ${END_CONVERSATION} ${(lastOffer = offer).slice(0, 300)}`);
  if (required.length === 0) return {};
  const needs = { type: "object", properties: Object.fromEntries(required.map((name) => [name, isFields(known[name]) ? known[name] : {}])), required };
  return JSON.stringify(needs).length <= MAX_NEEDS_CHARS ? { needs } : undefined;
}

/** Whether its model has called for the hang-up since the last thing he said. */
function hungUpSince(body: Fields): boolean {
  const messages = Array.isArray(body.messages) ? body.messages.filter(isFields) : [];
  return messages.slice(messages.map((message) => message.role).lastIndexOf("user") + 1)
    .flatMap((message) => (Array.isArray(message.tool_calls) ? message.tool_calls : []))
    .some((call) => isFields(call) && isFields(call.function) && call.function.name === END_CONVERSATION);
}

function textOf(content: unknown): string | undefined {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return undefined;
  const parts = content.map((part) => (isFields(part) && part.type === "text" && typeof part.text === "string" ? part.text : undefined));
  return parts.some((part) => part === undefined) ? undefined : parts.join(" ").trim();
}

// ---------------------------------------------------------------- what goes back

interface Line {
  /** The whole answer. True once all of it was handed to the connection; false if it closed first. */
  say: (text: string, how: string, hangUp?: HangUp) => Promise<boolean>;
  meanwhile: (text: string) => boolean;
  end: (how: string) => void;
}

function openLine(res: Response, body: Fields, log: (how: string, chars: number) => void): Line {
  const about = { id: `chatcmpl-${randomUUID()}`, created: Math.floor(Date.now() / 1000), model: typeof body.model === "string" ? body.model.slice(0, 100) : "aadi" };
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const stream = body.stream === true;
  const wantsUsage = isFields(body.stream_options) && body.stream_options.include_usage === true;
  let done = false;
  let beat: NodeJS.Timeout | undefined;
  const event = (fields: Fields): void => {
    res.write(`data: ${JSON.stringify({ ...about, object: "chat.completion.chunk", ...fields })}\n\n`);
  };
  const delta = (content: Fields, finish: "stop" | "tool_calls" | null = null): void => event({ choices: [{ index: 0, delta: content, finish_reason: finish }] });
  if (stream) {
    res.status(200).set({ "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    delta({ role: "assistant", content: "" });
    beat = setInterval(() => { if (!res.destroyed) res.write(": still working\n\n"); }, KEEP_ALIVE_MS);
  }
  res.once("close", () => { done = true; clearInterval(beat); });

  const finish = (text: string, how: string, hangUp?: HangUp): Promise<boolean> => {
    if (done || res.destroyed) return Promise.resolve(false);
    done = true;
    clearInterval(beat);
    log(how, text.length);
    return new Promise<boolean>((resolve) => {
      // "finish": all of it was handed to the connection. "close" first means it never got through.
      res.once("finish", () => resolve(true));
      res.once("close", () => resolve(res.writableFinished));
      if (!stream) {
        res.json({ ...about, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage });
        return;
      }
      if (text) delta({ content: text });
      // After the farewell, so that it is being said by the time the call is ended.
      if (hangUp) {
        delta({ tool_calls: [{ index: 0, id: `call_${randomUUID().replaceAll("-", "")}`, type: "function", function: { name: END_CONVERSATION, arguments: JSON.stringify(hangUp) } }] });
      }
      delta({}, hangUp ? "tool_calls" : "stop");
      if (wantsUsage) event({ choices: [], usage });
      res.end("data: [DONE]\n\n");
    });
  };
  return {
    say: finish,
    meanwhile: (text) => {
      if (!stream || done || res.destroyed) return false;
      delta({ content: `${text} ` });
      return true;
    },
    end: (how) => { void finish("", how); },
  };
}
