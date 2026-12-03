import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { writeDurableFile } from "./heartbeat.js";
import { dataDir, releaseSha } from "./paths.js";

/**
 * Graceful shutdown. Once it begins:
 * - no new Telegram turn starts (the bot's first middleware drops the update unconfirmed,
 *   so Telegram delivers it again to the next process);
 * - schedulers, background jobs, sequence sends, meeting/pre-brief jobs and delegated
 *   workflows cannot start a new external write;
 * - the turn already running may finish, including its own writes.
 * SHUTDOWN_TIMEOUT_S caps ordinary work only. An external write in flight is never
 * abandoned: shutdown waits until it resolves or hits its own request timeout. A write
 * still unresolved at the cap is recorded durably as uncertain at once; the record is
 * cleared only if the write later resolves with a known outcome.
 */

export type LifecyclePhase = "running" | "draining" | "stopped";

let phase: LifecyclePhase = "running";

/** The Telegram turn being handled. Work it started keeps the store but loses the right
 *  to write once the turn itself has returned. */
const turnScope = new AsyncLocalStorage<{ active: boolean }>();

export function lifecyclePhase(): LifecyclePhase {
  return phase;
}

export function isShuttingDown(): boolean {
  return phase !== "running";
}

/** May an external write (Gmail, Calendar) start here and now? */
export function externalWritesOpen(): boolean {
  if (phase === "running") {
    return true;
  }
  return turnScope.getStore()?.active === true;
}

/** Runs one Telegram update as the current turn. */
export async function runOwnerTurn<T>(fn: () => Promise<T>): Promise<T> {
  const scope = { active: true };
  try {
    return await turnScope.run(scope, fn);
  } finally {
    scope.active = false;
  }
}

/**
 * Thrown before a write is sent once shutdown has begun. It carries HTTP 423 so every
 * existing classifier treats it as a definite rejection: the request never went out,
 * so a claim taken for it is released rather than marked unconfirmed.
 */
export class ExternalWritesClosedError extends Error {
  readonly status = 423;
  readonly code = 423;
  readonly response = { status: 423 };

  constructor(target: string) {
    super(`Not sent: Aadi is restarting, so ${target} was not started. Nothing went out.`);
    this.name = "ExternalWritesClosedError";
  }
}

interface InFlightWrite {
  id: string;
  kind: string;
  target: string;
  startedAt: string;
  recordedUncertain: boolean;
}

type WriteOutcome = "resolved" | "rejected" | "unknown";

/** Where an unresolved write is kept durably (the database). Installed at startup, so
 *  this module never opens the database itself. */
export interface UncertainWriteStore {
  record: (entry: { id: string; kind: string; target: string; startedAt: string; releaseSha: string }) => void;
  clear: (id: string) => void;
}

let uncertainStore: UncertainWriteStore | undefined;

export function setUncertainWriteStore(store: UncertainWriteStore | undefined): void {
  uncertainStore = store;
}

const inFlight = new Map<string, InFlightWrite>();
const settleWaiters = new Set<() => void>();
/** Writes recorded as uncertain during this shutdown whose outcome stayed unknown. */
const uncertainKept = new Map<string, InFlightWrite>();

function definitelyRejected(error: unknown): boolean {
  const record = error as { status?: unknown; code?: unknown; response?: { status?: unknown } } | null;
  for (const value of [record?.response?.status, record?.status, record?.code]) {
    const status = Number(value);
    if (Number.isInteger(status) && status >= 100 && status < 600) {
      return status >= 400 && status < 500 && status !== 408 && status !== 409;
    }
  }
  return false;
}

export function inFlightExternalWrites(): number {
  return inFlight.size;
}

function notifySettled(): void {
  for (const wake of [...settleWaiters]) {
    wake();
  }
}

function nextSettle(): Promise<void> {
  return new Promise((resolve) => {
    const wake = () => {
      settleWaiters.delete(wake);
      resolve();
    };
    settleWaiters.add(wake);
  });
}

function recordUncertain(entry: InFlightWrite): void {
  if (entry.recordedUncertain) {
    return;
  }
  if (!uncertainStore) {
    console.error(`Shutdown: ${entry.kind} ${entry.target} is unresolved and no store is installed to record it (${entry.id}).`);
    return;
  }
  try {
    uncertainStore.record({ ...entry, releaseSha: releaseSha() });
    entry.recordedUncertain = true;
    console.log(`Shutdown: ${entry.kind} ${entry.target} is still unresolved; recorded as uncertain (${entry.id}).`);
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Shutdown: could not record ${entry.id} as uncertain (${errorType}).`);
  }
}

function settle(entry: InFlightWrite, outcome: WriteOutcome): void {
  if (outcome === "unknown" && phase !== "running") {
    // The caller may not get to record what happened before the process exits.
    recordUncertain(entry);
    if (entry.recordedUncertain) {
      uncertainKept.set(entry.id, entry);
    }
    return;
  }
  if (entry.recordedUncertain && outcome !== "unknown") {
    try {
      uncertainStore?.clear(entry.id);
    } catch {
      // the record stays; the deploy reports it
    }
    entry.recordedUncertain = false;
    uncertainKept.delete(entry.id);
  }
}

/**
 * Wraps one external write. Refused (never sent) once shutdown has begun, unless it
 * belongs to the turn still running. Tracked until it resolves either way.
 */
export async function trackExternalWrite<T>(
  info: { kind: string; target: string },
  operation: () => Promise<T>,
): Promise<T> {
  if (!externalWritesOpen()) {
    console.log(`Shutdown: refused to start ${info.kind} ${info.target}; nothing was sent.`);
    throw new ExternalWritesClosedError(`${info.kind} ${info.target}`);
  }
  const entry: InFlightWrite = {
    id: `write:${randomUUID()}`,
    kind: info.kind,
    target: info.target,
    startedAt: new Date().toISOString(),
    recordedUncertain: false,
  };
  inFlight.set(entry.id, entry);
  let outcome: WriteOutcome = "unknown";
  try {
    const value = await operation();
    outcome = "resolved";
    return value;
  } catch (error) {
    outcome = definitelyRejected(error) ? "rejected" : "unknown";
    throw error;
  } finally {
    inFlight.delete(entry.id);
    settle(entry, outcome);
    writeShutdownState();
    notifySettled();
  }
}

export const SHUTDOWN_STATE_FILE = "shutdown-state.json";
export const SHUTDOWN_REPORT_FILE = "shutdown-report.json";

export interface ShutdownReport {
  pid: number;
  sha: string;
  signal: string;
  startedAt: string;
  finishedAt: string;
  ordinaryWorkCapped: boolean;
  writesInFlightAtExit: number;
  uncertainPersisted: Array<{ id: string; kind: string; target: string; startedAt: string }>;
  clean: boolean;
}

let shutdownSignal = "";
let shutdownStartedAt = "";

/** For the supervisor and deploy: while writes are in flight, nothing may kill this process. */
function writeShutdownState(): void {
  if (phase === "running") {
    return;
  }
  try {
    writeDurableFile(
      join(dataDir(), SHUTDOWN_STATE_FILE),
      `${JSON.stringify({
        pid: process.pid,
        phase,
        signal: shutdownSignal,
        since: shutdownStartedAt,
        inFlightWrites: inFlight.size,
        updatedAt: new Date().toISOString(),
      })}\n`,
    );
  } catch {
    // best effort; the report at exit is what the deploy trusts
  }
}

export interface ShutdownHooks {
  /** Stop Telegram polling (no new turns). */
  stopIntake: () => Promise<void> | void;
  /** Stop schedulers and anything else that starts work. */
  stopJobs: () => void;
  /** Ordinary work still running: the current turn's polling loop, job runs. */
  ordinaryWork: () => Array<Promise<unknown>>;
  /** Writes the report where the deploy reads it. */
  report: (report: ShutdownReport) => void;
  exit: (code: number) => void;
}

let shutdownPromise: Promise<ShutdownReport> | undefined;

function timer(ms: number): { done: Promise<void>; cancel: () => void } {
  let handle: NodeJS.Timeout | undefined;
  const done = new Promise<void>((resolve) => {
    handle = setTimeout(resolve, Math.max(0, ms));
  });
  return { done, cancel: () => clearTimeout(handle) };
}

function yieldTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export function shutdownTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const seconds = Number(env.SHUTDOWN_TIMEOUT_S ?? "30");
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 30_000;
}

/** Idempotent: a second signal returns the shutdown already under way. */
export function gracefulShutdown(signal: string, hooks: ShutdownHooks, timeoutMs = shutdownTimeoutMs()): Promise<ShutdownReport> {
  if (!shutdownPromise) {
    shutdownPromise = runShutdown(signal, hooks, timeoutMs);
  }
  return shutdownPromise;
}

async function runShutdown(signal: string, hooks: ShutdownHooks, timeoutMs: number): Promise<ShutdownReport> {
  const started = Date.now();
  const deadline = started + timeoutMs;
  phase = "draining";
  shutdownSignal = signal;
  shutdownStartedAt = new Date(started).toISOString();
  console.log(`Shutdown (${signal}): no new turns, jobs or external writes; waiting up to ${Math.round(timeoutMs / 1000)} s for ordinary work.`);
  writeShutdownState();

  try {
    hooks.stopJobs();
  } catch (error) {
    console.error(`Shutdown: stopping jobs failed (${error instanceof Error ? error.name : "UnknownError"}).`);
  }
  const intake = Promise.resolve()
    .then(() => hooks.stopIntake())
    .catch((error: unknown) => {
      console.error(`Shutdown: stopping Telegram polling failed (${error instanceof Error ? error.name : "UnknownError"}).`);
    });

  // Ordinary work: capped.
  const work = [intake, ...hooks.ordinaryWork()].map((item) => item.then(() => undefined, () => undefined));
  const cap = timer(deadline - Date.now());
  const finished = await Promise.race([
    Promise.all(work).then(() => true),
    cap.done.then(() => false),
  ]);
  cap.cancel();
  const capped = !finished;
  if (capped) {
    console.log(`Shutdown: ordinary work still running at the ${Math.round(timeoutMs / 1000)} s cap; it is abandoned.`);
  }

  // External writes: never abandoned.
  while (inFlight.size > 0) {
    if (Date.now() >= deadline) {
      for (const entry of inFlight.values()) {
        recordUncertain(entry);
      }
    }
    writeShutdownState();
    console.log(`Shutdown: waiting for ${inFlight.size} external write(s) to resolve.`);
    const wait = timer(Date.now() < deadline ? deadline - Date.now() : 5_000);
    await Promise.race([nextSettle(), wait.done]);
    wait.cancel();
  }
  // Let each caller record the outcome of the write it awaited before we exit.
  await yieldTurn();
  await yieldTurn();

  phase = "stopped";
  const report: ShutdownReport = {
    pid: process.pid,
    sha: releaseSha(),
    signal,
    startedAt: shutdownStartedAt,
    finishedAt: new Date().toISOString(),
    ordinaryWorkCapped: capped,
    writesInFlightAtExit: inFlight.size,
    uncertainPersisted: [...uncertainKept.values()].map(({ id, kind, target, startedAt }) => ({ id, kind, target, startedAt })),
    clean: inFlight.size === 0 && uncertainKept.size === 0,
  };
  writeShutdownState();
  try {
    hooks.report(report);
  } catch (error) {
    console.error(`Shutdown: could not write the report (${error instanceof Error ? error.name : "UnknownError"}).`);
  }
  console.log(
    `Shutdown complete in ${Date.now() - started} ms: writes in flight 0, uncertain ${report.uncertainPersisted.length}${capped ? ", ordinary work capped" : ""}.`,
  );
  hooks.exit(0);
  return report;
}

/** The default report sink: shutdown-report.json in the data folder, written durably. */
export function writeShutdownReport(report: ShutdownReport): void {
  writeDurableFile(join(dataDir(), SHUTDOWN_REPORT_FILE), `${JSON.stringify(report)}\n`);
}

/** Tests only: start draining without running the whole shutdown. */
export function setLifecyclePhaseForTests(next: LifecyclePhase): void {
  if (process.env.AADI_DB_PATH !== ":memory:") {
    throw new Error("setLifecyclePhaseForTests is only available in tests (AADI_DB_PATH=:memory:).");
  }
  phase = next;
  if (next === "running") {
    shutdownPromise = undefined;
    uncertainKept.clear();
  }
}
