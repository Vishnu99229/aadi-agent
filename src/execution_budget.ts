import { AsyncLocalStorage } from "node:async_hooks";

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

const scopes = new AsyncLocalStorage<ExecutionBudget>();

export class ExecutionBudget {
  readonly controller = new AbortController();
  readonly end: number;
  private timer: NodeJS.Timeout;
  constructor(ms: number, readonly options: { externalWrites?: false } = {}) {
    this.end = Date.now() + ms;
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
export function checkExecution(): void { executionBudget()?.check(); }
export function outsideExecutionBudget<T>(fn: () => T): T { return scopes.exit(fn); }

export function providerOptions(timeout?: number) {
  const budget = executionBudget();
  if (!budget) return timeout ? { timeout } : undefined;
  budget.check();
  return { timeout: Math.max(1, Math.min(timeout ?? Infinity, budget.end - Date.now())),
    signal: budget.controller.signal, maxRetries: 0 };
}

// A cancelled model read has no authority to resume the agent loop. The SDK
// promise still owns its governor slot until it actually settles.
export function waitForRead<T>(work: Promise<T>): Promise<T> {
  const signal = executionBudget()?.controller.signal;
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}
