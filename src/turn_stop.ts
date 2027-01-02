import { AsyncLocalStorage } from "node:async_hooks";
import { OWNER_NAME } from "./profile.js";

/**
 * The owner's Stop on the chat turn that is running. A turn has no overall time limit: it ends
 * when its work does, or when he presses Stop (turn_progress.ts posts the button).
 *
 * After Stop no model call, tool or external write starts. A read under way is let go, a write
 * already begun finishes and is recorded, and Aadi writes its reply from what was found so far
 * (agent.ts). Only the turn's own work is stopped: a detached job is not part of it.
 */
export class TurnStopped extends Error {
  constructor(message = `Stopped: ${OWNER_NAME} pressed Stop.`) {
    super(message);
    this.name = "TurnStopped";
  }
}

/** He said something more on the live call. What hasn't begun waits until that has been read. */
export class SpokeAgain extends TurnStopped {
  constructor() {
    super(`Stopped: ${OWNER_NAME} spoke again on the call.`);
    this.name = "SpokeAgain";
  }
}

/** Gmail refused to read more mail over its quota, and when it says to try again, if it said so. */
export interface GmailQuota {
  retryAt?: number;
}

/** Why an agent's work in his mail ended early. */
export const GMAIL_QUOTA_REACHED = "Gmail's quota was reached";

const mailRefusals = new AsyncLocalStorage<{ refused: boolean }>();

/** Gmail's quota kept the tool call running now from reading mail, whether or not the tool says so. */
export function noteMailRefused(): void {
  const call = mailRefusals.getStore();
  if (call) call.refused = true;
}

/** Runs one tool call, and says whether Gmail's quota kept it from reading mail. */
export async function watchingMail<T>(run: () => Promise<T>): Promise<{ value: T; refused: boolean }> {
  const call = { refused: false };
  const value = await mailRefusals.run(call, run);
  return { value, refused: call.refused };
}

export interface TurnControl {
  /** The chat turn's id, carried by its Stop button. */
  readonly id: number;
  readonly controller: AbortController;
  /** The agents at work for the turn now, by task id, for the progress message. */
  readonly working: Map<string, string>;
  /** Set once Gmail refused a read of this turn over its quota (google/auth.ts). */
  gmailQuota?: GmailQuota;
}

const scope = new AsyncLocalStorage<TurnControl | undefined>();
/** A part of a turn that can be ended without the rest of it: the signal for that or for the turn. */
const part = new AsyncLocalStorage<AbortSignal | undefined>();
/** The turns that can still be stopped. */
const running = new Map<number, TurnControl>();

export function newTurnControl(id: number): TurnControl {
  return { id, controller: new AbortController(), working: new Map() };
}

/** Runs a turn's work so that a Stop reaches all of it. */
export async function stoppable<T>(control: TurnControl, work: () => Promise<T>): Promise<T> {
  running.set(control.id, control);
  try {
    return await part.run(undefined, () => scope.run(control, work));
  } finally {
    running.delete(control.id);
  }
}

/**
 * Runs a part of a turn that `signal` ends as a Stop would, and the turn goes on: a step he called
 * off on the phone, or an approved action he spoke again before (voice_turn.ts). As with a Stop,
 * a change that has begun is finished and recorded.
 */
export function endingWith<T>(signal: AbortSignal, work: () => T): T {
  const outer = part.getStore() ?? scope.getStore()?.controller.signal;
  return part.run(outer ? AbortSignal.any([outer, signal]) : signal, work);
}

/** Work that goes on whatever he does with the turn: a detached job, a closing reply. */
export function outsideStop<T>(fn: () => T): T {
  return part.run(undefined, () => scope.run(undefined, fn));
}

/** False when that turn has already ended. */
export function requestStop(id: number): boolean {
  const control = running.get(id);
  if (!control) {
    return false;
  }
  if (!control.controller.signal.aborted) {
    control.controller.abort(new TurnStopped());
  }
  return true;
}

export function currentTurnControl(): TurnControl | undefined {
  return scope.getStore();
}

/**
 * One tool call's external writes. A call that had begun writing when he pressed Stop finishes
 * all of what it does (an event and its invitation); one that had not started writing does not.
 */
const change = new AsyncLocalStorage<{ begun: boolean }>();

export function asOneChange<T>(fn: () => T): T {
  return change.getStore() ? fn() : change.run({ begun: false }, fn);
}

/** An external write of this call was let through (lifecycle.ts). */
export function noteWriteBegun(): void {
  const call = change.getStore();
  if (call) call.begun = true;
}

/** The signal that ends the turn's work at Stop. None for a call that has begun to change something. */
export function stopSignal(): AbortSignal | undefined {
  return change.getStore()?.begun ? undefined : part.getStore() ?? scope.getStore()?.controller.signal;
}

export function turnStopped(): boolean {
  return stopSignal()?.aborted === true;
}

export function checkStopped(): void {
  stopSignal()?.throwIfAborted();
}

/** He spoke again on the call before this change began. Not so for one that has begun, or at a Stop. */
export function spokeFirst(): boolean {
  return stopSignal()?.reason instanceof SpokeAgain;
}

/** For a change that looks something up before it writes: right before the write. */
export function checkSpokeFirst(): void {
  if (spokeFirst()) throw new SpokeAgain();
}

/** Lets go of a wait at Stop. What it waited for settles on its own, and is ignored. */
export function untilStopped<T>(work: Promise<T>): Promise<T> {
  const signal = stopSignal();
  if (!signal) {
    return work;
  }
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}
