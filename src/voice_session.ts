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
  /** What BotCompose's own model made of what he said. A paraphrase, never his words or his approval. */
  request: string;
  /** The platform's own transcript of the call so far. Undefined when it sent none that can be read. */
  transcript?: CallTurn[];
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
}

interface LiveRequest {
  callers: Set<WaitingCaller>;
  /** A caller was told the answer comes on Telegram, so it does, whatever a later delivery hears. */
  promised: boolean;
}

/** Requests this process took in and has not finished. */
const live = new Map<string, LiveRequest>();

export function expectRequest(identity: string): void {
  if (!live.has(identity)) live.set(identity, { callers: new Set(), promised: false });
}

/** False when the request isn't being handled by this process, so nobody would ever answer. */
export function waitFor(identity: string, caller: WaitingCaller): boolean {
  const request = live.get(identity);
  request?.callers.add(caller);
  return request !== undefined;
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
  live.delete(identity);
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

export function callerTurnCount(turns: readonly CallTurn[]): number {
  return turns.filter((turn) => turn.by === "caller").length;
}

/**
 * Whether the transcript shows him speaking after the assistant did, both later than the point
 * the call had reached when an action was worked out: the least there must be for an approval.
 */
export function spokeAfterReadback(turns: readonly CallTurn[], callerTurnsBefore: number): boolean {
  let callers = 0;
  let assistantSpoke = false;
  for (const turn of turns) {
    if (turn.by === "caller") {
      if (assistantSpoke) return true;
      callers += 1;
    } else if (callers >= callerTurnsBefore) {
      assistantSpoke = true;
    }
  }
  return false;
}
