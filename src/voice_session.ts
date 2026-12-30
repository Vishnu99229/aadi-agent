/**
 * One request from a phone call Vishnu makes to Aadi through BotCompose, and the callers still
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
}

/** The request a turn answers. Set by code only, and only while that request is being answered. */
export interface VoiceCallTurn extends VoiceRequest {
  /** The queued row: one per spoken request, however often it is delivered. */
  identity: string;
  /** The row's own negative update id, which stands where a Telegram message id would. */
  updateId: number;
  receivedAt: number;
}

export interface WaitingCaller {
  /** Answers the HTTP request. False when the caller is gone or was answered already. */
  send: (text: string) => Promise<boolean>;
  /** Says something short while the answer is still being worked out. False when it can't be said. */
  meanwhile?: (text: string) => boolean;
  /** Ends the request with nothing more said. */
  drop?: () => void;
}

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
  /** He spoke again on that call before it was answered. */
  overtaken?: true;
  /** Ends the turn at work on it. */
  stop?: () => void;
}

/** Requests this process took in and has not finished. */
const live = new Map<string, LiveRequest>();

export function expectRequest(identity: string, liveCall?: string): void {
  if (!live.has(identity)) live.set(identity, { callers: new Set(), promised: false, ...(liveCall ? { callUuid: liveCall } : {}) });
}

/**
 * He said something new on a live call: whatever is still open there is closed, queued or
 * running. Only for a request known to be the newest (telegram_inbox.ts olderThanTaken). BotCompose never closes it itself, and would go on to say an answer to old words.
 */
export function overtakeOlder(callUuid: string, identity: string): number {
  let overtaken = 0;
  for (const [id, request] of live) {
    if (id === identity || request.callUuid !== callUuid || request.overtaken) continue;
    request.overtaken = true;
    overtaken += 1;
    for (const caller of request.callers) caller.drop?.();
    request.callers.clear();
    request.stop?.();
  }
  return overtaken;
}

export function wasOvertaken(identity: string): boolean {
  return live.get(identity)?.overtaken === true;
}

export function stopWhenOvertaken(identity: string, stop: () => void): void {
  const request = live.get(identity);
  if (request) request.stop = stop;
}

/** False when the request isn't being handled by this process, so nobody would ever answer. */
export function waitFor(identity: string, caller: WaitingCaller): boolean {
  const request = live.get(identity);
  if (!request || request.overtaken) return false;
  request.callers.add(caller);
  return true;
}

/** Said to whoever waits, before the answer. True when it was said to anyone. */
export function sayMeanwhile(identity: string, text: string): boolean {
  let said = false;
  for (const caller of live.get(identity)?.callers ?? []) said = caller.meanwhile?.(text) === true || said;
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

/** Says it on the call. True only when it was handed over to a caller still on the line. */
export async function answerOnCall(identity: string, text: string): Promise<boolean> {
  const callers = [...live.get(identity)?.callers ?? []];
  const sent = await Promise.all(callers.map((caller) => caller.send(text)));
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
