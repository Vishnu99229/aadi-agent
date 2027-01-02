import { setTimeout as sleep } from "node:timers/promises";
import { SpokeAgain } from "./turn_stop.js";

/**
 * One request from a phone call the owner makes to Aadi through BotCompose, and the callers still
 * waiting on the line for its answer. Types and in-memory plumbing only: what may run, and what
 * already ran, is decided from the queue and the approvals in the database.
 */
export interface CallTurn {
  by: "caller" | "assistant";
  text: string;
}

/** What voice_webhook.ts took from one delivery. Stored with the queued row until it has run. */
export interface VoiceRequest {
  callUuid: string;
  /** What BotCompose's own model made of what he said. A paraphrase, never his words or his approval.
   *  On a live call, his latest words. */
  request: string;
  /** The platform's own transcript of the call so far. Undefined when it sent none that can be read. */
  transcript?: CallTurn[];
  /** Neither his own words nor an id of the tool call came with it, so a repeated delivery can't be
   *  told from a second request. It may only read: running it twice then changes nothing. */
  readOnly?: true;
  /** Aadi is the model of this call itself (voice_llm.ts): it gets each thing he says, in the call's
   *  own history, not one BotCompose's model chose to pass on. */
  live?: true;
  /** BotCompose lets the model of this call hang up. */
  hangUp?: HangUpOffer;
}

/** BotCompose's own tool that ends the call, as the request at hand offers it. */
export interface HangUpOffer {
  /** JSON Schema of what it has to be given. Left out when that is nothing. */
  needs?: Record<string, unknown>;
}
/** What that tool is given. */
export type HangUp = Record<string, unknown>;

/** The request a turn answers. Set by code only, and only while that request is being answered. */
export interface VoiceCallTurn extends VoiceRequest {
  /** The queued row: one per spoken request, however often it is delivered. */
  identity: string;
  /** The row's own negative update id, which stands where a Telegram message id would. */
  updateId: number;
  receivedAt: number;
}

export interface WaitingCaller {
  /** Answers the HTTP request, and has BotCompose hang up after it if asked to. False when the
   *  caller is gone or was answered already. */
  send: (text: string, hangUp?: HangUp) => Promise<boolean>;
  /** Says something short while the answer is still being worked out. False when it can't be said. */
  meanwhile?: (text: string) => boolean;
  /** Ends the request with nothing more said. */
  drop?: () => void;
}

/** What he says on a live call while the turn that answers him is at work, as the agent loop reads it. */
export interface Hearing {
  /** He has said something the loop hasn't been given. */
  waiting(): boolean;
  /** Gives it to the loop. From then on the turn's answer is an answer to that as well. */
  take(): Promise<Heard | undefined>;
  /** Whether a tool may change something. None starts on words he has added to since. */
  changes(tool: string): boolean;
  /** Aborted as soon as he says something the loop hasn't been given. */
  spokeAgain(): AbortSignal | undefined;
  /** Settles once he has been kept waiting by the step at work, or at `over`. */
  keptWaiting(over: AbortSignal): Promise<void>;
  /** Says it to him now, and the turn goes on. */
  say(text: string): boolean;
  /** The step's results are in. */
  resultsIn(): void;
  count(what: HeardCount): void;
}
/** rethought: a finished answer was given up for one that fits what he added. held: a change waited
 *  for his words. answered: he got an answer during the work. ended: he called the work off. */
export type HeardCount = "rethought" | "held" | "answered" | "ended";

export interface Heard {
  /** His own words. */
  words: string;
  /** The same as they are kept in the conversation. */
  message: string;
  /** The call as it stands with them. */
  call: VoiceCallTurn;
  /** The memories that fit them. */
  memories: string;
}

/** Ends what is running, at his word. Only on a live call (voice_turn.ts). */
export const STOP_WORK = "stop_current_work";

/** Says goodbye and hangs up. Only on a live call whose platform offers that (voice_turn.ts). */
export const END_CALL = "end_call";

/** What code says on a call instead of an answer. */
export const SAY = {
  locked: "I can't help over the phone yet. Please use Telegram.",
  unclear: "Sorry, I didn't get that. Could you say it again?",
  late: "This is taking a little longer. I'll send the answer to you on Telegram.",
  busy: "I have too much waiting right now. Please try again in a few minutes.",
  restarting: "I'm restarting. Please ask me again in a minute.",
  sent: "I sent the answer to that on Telegram.",
  interrupted: "I was interrupted while working on that. Please check Telegram before asking again.",
} as const;

interface LiveRequest {
  callers: Set<WaitingCaller>;
  /** A caller was told the answer comes on Telegram, so it does, whatever a later delivery hears. */
  promised: boolean;
  /** The live call it belongs to. */
  callUuid?: string;
  /** He spoke again on that call before a turn had begun on it, or while its answer was being said. */
  overtaken?: true;
}

/** Requests this process took in and has not finished. */
const live = new Map<string, LiveRequest>();

export function expectRequest(identity: string, liveCall?: string): void {
  if (!live.has(identity)) live.set(identity, { callers: new Set(), promised: false, ...(liveCall ? { callUuid: liveCall } : {}) });
}

function openOn(callUuid: string): Array<[identity: string, request: LiveRequest]> {
  return [...live].filter(([, request]) => request.callUuid === callUuid);
}

/**
 * The turn at work on a live call. What he says meanwhile is handed to it and ends nothing: the
 * turn reads it at its next step (agent.ts) and keeps all it has found. Listening ends just before
 * the answer is said; from then on what he says is a request of its own.
 */
export class LiveTurn {
  private unread: VoiceCallTurn[] = [];
  private oldest = 0;
  private spoke = new AbortController();

  constructor(readonly callUuid: string, private readonly onWords: (latest: VoiceCallTurn) => void) {}

  /** He has said something the turn hasn't read. */
  waiting(): boolean {
    return this.unread.length > 0;
  }

  /** Aborted as soon as he says something the turn hasn't read. A new one after each take(). */
  get spokeAgain(): AbortSignal {
    return this.spoke.signal;
  }

  hear(request: VoiceCallTurn): void {
    if (this.unread.length === 0) this.oldest = Date.now();
    this.unread.push(request);
    this.onWords(request);
    this.spoke.abort(new SpokeAgain());
  }

  /** What he has said since the last time, oldest first. The turn answers it from here on. */
  take(): VoiceCallTurn[] {
    const said = this.unread;
    if (said.length === 0) return [];
    this.unread = [];
    this.spoke = new AbortController();
    return said;
  }

  /** Settles once something he said has gone unread for `ms`, or at `over`. */
  async unreadFor(ms: number, over: AbortSignal): Promise<void> {
    while (!over.aborted) {
      if (!this.waiting()) {
        await new Promise<void>((resolve) => {
          for (const signal of [this.spokeAgain, over]) signal.addEventListener("abort", () => resolve(), { once: true });
        });
        continue;
      }
      const left = this.oldest + ms - Date.now();
      if (left <= 0) return;
      await sleep(left, undefined, { signal: over }).catch(() => undefined);
    }
  }

  close(): void {
    if (atWork.get(this.callUuid) === this) atWork.delete(this.callUuid);
  }
}

const atWork = new Map<string, LiveTurn>();

/** From here on the turn for this request takes in what he says on its call. Undefined when nobody
 *  is known to be on the line, or he has said something newer already. */
export function listenOn(call: VoiceCallTurn, onWords: (latest: VoiceCallTurn) => void): LiveTurn | undefined {
  const request = live.get(call.identity);
  if (!call.live || !request || request.overtaken) return undefined;
  const turn = new LiveTurn(call.callUuid, onWords);
  atWork.set(call.callUuid, turn);
  return turn;
}

/** Aborted once he says something the turn at work on this call hasn't read. */
export function spokeAgainOn(callUuid: string): AbortSignal | undefined {
  return atWork.get(callUuid)?.spokeAgain;
}

/**
 * He said something new on a live call. The older lines there are closed with nothing said, since
 * BotCompose never closes them itself and only the newest should be answered. A turn at work goes
 * on and reads it. Only for a request known to be the newest (telegram_inbox.ts olderThanTaken).
 */
export function handOver(next: VoiceCallTurn): { toTurn: boolean; overtaken: number } {
  const turn = atWork.get(next.callUuid);
  let overtaken = 0;
  for (const [identity, request] of openOn(next.callUuid)) {
    if (identity === next.identity) continue;
    for (const caller of request.callers) caller.drop?.();
    request.callers.clear();
    if (turn || request.overtaken) continue;
    request.overtaken = true;
    overtaken += 1;
  }
  turn?.hear(next);
  return { toTurn: turn !== undefined, overtaken };
}

export function wasOvertaken(identity: string): boolean {
  return live.get(identity)?.overtaken === true;
}

/** False when the request isn't being handled by this process, so nobody would ever answer. */
export function waitFor(identity: string, caller: WaitingCaller): boolean {
  const request = live.get(identity);
  if (!request || request.overtaken) return false;
  request.callers.add(caller);
  return true;
}

/** Said to whoever is on the live call's line, which stays open. True when it was handed over to anyone. */
export function sayMeanwhile(callUuid: string, text: string): boolean {
  let said = false;
  for (const [, { callers }] of openOn(callUuid)) {
    for (const caller of callers) said = caller.meanwhile?.(text) === true || said;
  }
  return said;
}

export function stopWaiting(identity: string, caller: WaitingCaller): void {
  live.get(identity)?.callers.delete(caller);
}

export function promiseTelegram(identity: string): void {
  const request = live.get(identity);
  if (request) request.promised = true;
}

export function telegramPromised(identity: string): boolean {
  return live.get(identity)?.promised === true;
}

/** Whether this process took the request in. After a restart his approval is asked for again. */
export function takenInHere(identity: string): boolean {
  return live.has(identity);
}

/** Says it on the call to whoever waits for any of these requests. True only when it was handed over to a caller still on the line. */
export async function answerOnCall(identities: readonly string[], text: string, hangUp?: HangUp): Promise<boolean> {
  const callers = identities.flatMap((identity) => [...live.get(identity)?.callers ?? []]);
  const sent = await Promise.all(callers.map((caller) => caller.send(text, hangUp)));
  return sent.some(Boolean);
}

export function finishRequest(identity: string): void {
  const callers = live.get(identity)?.callers;
  live.delete(identity);
  // Nobody is left on an open line that nothing will ever answer.
  for (const caller of callers ?? []) caller.drop?.();
}

/**
 * What he has said on the call since `handled` of his turns, joined. With nothing new, or no such
 * count, the last he said before now: the assistant may already have filled the pause after it.
 */
export function callerWords(turns: readonly CallTurn[], handled?: number): string {
  const said = turns.filter((turn) => turn.by === "caller").map((turn) => turn.text);
  if (handled !== undefined && handled < said.length) return said.slice(handled).join("\n");
  let end = turns.length;
  while (end > 0 && turns[end - 1]!.by === "assistant") end -= 1;
  let start = end;
  while (start > 0 && turns[start - 1]!.by === "caller") start -= 1;
  return turns.slice(start, end).map((turn) => turn.text).join("\n");
}

/** What he has said between two transcripts of one call. BotCompose can add to his last words after a pause. */
export function wordsSince(before: readonly CallTurn[], after: readonly CallTurn[]): string {
  const said = (turns: readonly CallTurn[]): string[] => turns.filter((turn) => turn.by === "caller").map((turn) => turn.text);
  const [earlier, now] = [said(before), said(after)];
  let same = 0;
  while (same < now.length && now[same] === earlier[same]) same += 1;
  // Nothing in common to count from: a history that was shortened.
  return same < now.length && (same > 0 || earlier.length <= 1) ? now.slice(same).join("\n") : callerWords(after);
}

/** How often he had spoken before the words callerWords gives when it has no count. */
export function callerTurnsBefore(turns: readonly CallTurn[]): number {
  let end = turns.length;
  while (end > 0 && turns[end - 1]!.by === "assistant") end -= 1;
  while (end > 0 && turns[end - 1]!.by === "caller") end -= 1;
  return callerTurnCount(turns.slice(0, end));
}

export function callerTurnCount(turns: readonly CallTurn[]): number {
  return turns.filter((turn) => turn.by === "caller").length;
}

/**
 * Text as it is compared with a transcript. Only what can't change its meaning is evened out:
 * spacing, the case of words, curly quotes and dashes, and punctuation that ends a word. Whatever
 * stands inside a word or before it stays (a.b@x.com, 1,500.50, -5, $20, 12/01), and so does
 * the case of anything with a digit in it.
 */
function comparable(text: string): string {
  return text.normalize("NFC")
    .replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/[\u2010-\u2015\u2212]/g, "-")
    .split(/\s+/)
    .map((word) => word.replace(/[.,!?;:\u2026]+$/, ""))
    .map((word) => (/\p{N}/u.test(word) ? word : word.toLowerCase()))
    .filter(Boolean)
    .join(" ");
}

/** Whether the last thing the assistant said was this readback, so that nothing has been said about his answer to it. */
export function readbackSaidLast(turns: readonly CallTurn[], readback: string): boolean {
  const last = turns.filter((turn) => turn.by === "assistant").at(-1);
  const wanted = comparable(readback);
  return wanted !== "" && last !== undefined && ` ${comparable(last.text)} `.includes(` ${wanted} `);
}

/**
 * Whether the transcript shows the assistant saying all of `readback`, later than the point the
 * call had reached when the action was worked out, and him speaking after that: the least there
 * must be for an approval. It may have come in several turns, with other words before or after it.
 */
export function answeredReadback(turns: readonly CallTurn[], callerTurnsBefore: number, readback: string): boolean {
  const wanted = comparable(readback);
  if (!wanted) return false;
  let callers = 0;
  let said = "";
  for (const turn of turns) {
    if (turn.by === "assistant") {
      if (callers >= callerTurnsBefore) said += ` ${turn.text}`;
      continue;
    }
    // Whole words only: "15" is not read out by "150".
    if (said && ` ${comparable(said)} `.includes(` ${wanted} `)) return true;
    callers += 1;
  }
  return false;
}
