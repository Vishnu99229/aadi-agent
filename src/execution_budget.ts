import { AsyncLocalStorage } from "node:async_hooks";
import { checkStopped, outsideStop, stopSignal, untilStopped } from "./turn_stop.js";

export function milliseconds(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) throw new Error(`Invalid ${name}`);
  return value;
}

export class ExecutionExpired extends Error {
  constructor() { super("Execution deadline exceeded"); }
}

/** Work with no overall time limit: it ends when it is done, or when he stops the turn. */
export const NO_DEADLINE = Infinity;

const scopes = new AsyncLocalStorage<ExecutionBudget>();

export class ExecutionBudget {
  readonly controller = new AbortController();
  readonly end: number;
  private timer: NodeJS.Timeout | undefined;
  constructor(ms: number, readonly options: { externalWrites?: false } = {}) {
    this.end = Date.now() + ms;
    if (ms === NO_DEADLINE) return;
    this.timer = setTimeout(() => this.expire(), ms);
    this.timer.unref();
  }
  expire(): void { this.controller.abort(new ExecutionExpired()); }
  check(): void {
    if (Date.now() >= this.end) this.expire();
    this.controller.signal.throwIfAborted();
  }
  run<T>(fn: () => T): T { return scopes.run(this, fn); }
  close(): void {
    clearTimeout(this.timer);
    // Detached continuations inherit this object. Completion ends admission too.
    if (!this.controller.signal.aborted) this.controller.abort(new Error("Execution completed"));
  }
}

export function executionBudget(): ExecutionBudget | undefined { return scopes.getStore(); }
/** Throws when the work this belongs to is out of time, or he stopped the turn it is part of. */
export function checkExecution(): void {
  executionBudget()?.check();
  checkStopped();
}
export function outsideExecutionBudget<T>(fn: () => T): T { return outsideStop(() => scopes.exit(fn)); }

/** Options for one model request: its own timeout (the client's when none is given), cut to what
 *  is left of a deadline when the work has one, and cancelled with the work or at Stop. */
export function providerOptions(timeout?: number) {
  const budget = executionBudget();
  const stop = stopSignal();
  if (!budget && !stop) return timeout ? { timeout } : undefined;
  checkExecution();
  const limit = Math.min(timeout ?? Infinity, (budget?.end ?? Infinity) - Date.now());
  const signals = [budget?.controller.signal, stop].filter((signal): signal is AbortSignal => signal !== undefined);
  return {
    ...(Number.isFinite(limit) ? { timeout: Math.max(1, limit) } : {}),
    signal: signals.length === 1 ? signals[0]! : AbortSignal.any(signals),
    maxRetries: 0,
  };
}

// A cancelled model read has no authority to resume the agent loop. The SDK
// promise still owns its governor slot until it actually settles.
export function waitForRead<T>(read: Promise<T>): Promise<T> {
  return withinBudget(untilStopped(read));
}

/** Waits for work that ends itself at Stop, so what it has by then is not lost: only a deadline lets go of it. */
export function withinBudget<T>(work: Promise<T>): Promise<T> {
  const signal = executionBudget()?.controller.signal;
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}
