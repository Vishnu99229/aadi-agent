import { progress } from "./runtime_progress.js";
import { executionBudget } from "./execution_budget.js";
import { noteWriteBegun, turnStopped } from "./turn_stop.js";
import { trace } from "./execution_trace.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { writeDurableFile } from "./heartbeat.js";
import { dataDir, releaseSha } from "./paths.js";
import { OWNER_NAME } from "./profile.js";

/**
 * Graceful shutdown. Once it begins:
 * - no new Telegram turn starts (the bot's first middleware drops the update unconfirmed,
 *   so Telegram delivers it again to the next process);
 * - schedulers, background jobs, sequence sends, meeting/pre-brief jobs and delegated
 *   workflows cannot start a new external write;
 * - the turn already running may finish, including its own writes, until the
 *   ordinary-work deadline. From the deadline (or as soon as ordinary work has
 *   finished) no write may start at all, that turn's included.
 * SHUTDOWN_TIMEOUT_S caps ordinary work only. An external write in flight is never
 * abandoned: shutdown waits until it resolves or hits its own request timeout. A write
 * still unresolved at the cap is recorded durably as uncertain at once; the record is
 * cleared only if the write later resolves with a known outcome. If a record cannot be
 * written or cleared, the shutdown is reported as not clean.
 */

export type LifecyclePhase = "running" | "draining" | "stopped";

let phase: LifecyclePhase = "running";

/**
 * Who may start an external write.
 * - open: running; anyone.
 * - turn: draining before the deadline; only the Telegram turn still being handled.
 * - closed: from the deadline until exit; nobody. It never reopens in this process.
 */
type WriteAdmission = "open" | "turn" | "closed";

let admission: WriteAdmission = "open";
let admissionClosedAt = "";
let refusedAfterClose = 0;

/** The Telegram turn being handled. Work it started keeps the store but loses the right
 *  to write once the turn itself has returned. */
const turnScope = new AsyncLocalStorage<{ active: boolean }>();

export function outsideOwnerTurn<T>(fn: () => T): T { return turnScope.exit(fn); }

export function lifecyclePhase(): LifecyclePhase {
  return phase;
}

export function isShuttingDown(): boolean {
  return phase !== "running";
}

/** May an external write (Gmail, Calendar) start here and now? */
export function externalWritesOpen(): boolean {
  const budget = executionBudget();
  if (budget && (budget.options.externalWrites === false || budget.controller.signal.aborted || Date.now() >= budget.end)) return false;
  // He pressed Stop before this call had begun to change anything.
  if (turnStopped()) return false;
  if (admission === "open") {
    return true;
  }
  if (admission === "closed") {
    return false;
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
 * Thrown before a write is sent once shutdown has begun, or once he stopped the turn it is
 * part of: the request never went out.
 * It is a postponement, not a rejection or a failure. Every sender that holds a claim
 * checks for this class first and releases its claim as it was, so the next process does
 * the work on its original schedule (command_send, sequence_send, approvals, scheduled
 * sends). It also carries HTTP 423, so any other classifier still treats it as never
 * sent (a definite rejection), never as an unknown outcome.
 */
export class ExternalWritesClosedError extends Error {
  readonly status = 423;
  readonly code = 423;
  readonly response = { status: 423 };

  constructor(target: string) {
    super(`Not sent: ${turnStopped() ? `${OWNER_NAME} pressed Stop` : "Aadi is restarting"}, so ${target} was not started. Nothing went out.`);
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

export type WriteSummary = { id: string; kind: string; target: string; startedAt: string };

function summary({ id, kind, target, startedAt }: InFlightWrite): WriteSummary {
  return { id, kind, target, startedAt };
}

type WriteOutcome = "resolved" | "rejected" | "unknown";

/** Where an unresolved write is kept durably (the database). Installed at startup, so
 *  this module never opens the database itself. */
export interface UncertainWriteStore {
  admit?: (entry: WriteSummary & { releaseSha: string }) => void;
  record: (entry: { id: string; kind: string; target: string; startedAt: string; releaseSha: string }) => void;
  clear: (id: string) => void;
}

let uncertainStore: UncertainWriteStore | undefined;

export function setUncertainWriteStore(store: UncertainWriteStore | undefined): void {
  uncertainStore = store;
}

const inFlight = new Map<string, InFlightWrite>();
const settleWaiters = new Set<() => void>();
/** Outcome unknown during this shutdown, durably recorded as uncertain. */
const uncertainKept = new Map<string, InFlightWrite>();
/** Outcome unknown during this shutdown, and the uncertain record could not be written. */
const uncertainUnrecorded = new Map<string, InFlightWrite>();
/** Every uncertain record that could not be written or cleared during this shutdown,
 *  once per write and operation (a later retry may still succeed; it stays listed). */
const persistenceFailures = new Map<string, WriteSummary & { operation: "record" | "clear" }>();

function notePersistenceFailure(entry: InFlightWrite, operation: "record" | "clear"): void {
  persistenceFailures.set(`${operation}:${entry.id}`, { ...summary(entry), operation });
}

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

/** DNS and connect failures happen before a request can reach anyone. Any other broken
 *  connection says nothing about what was done at the other end. */
function neverReached(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, syscall, erroredSysCall, cause } = error as { code?: unknown; syscall?: unknown; erroredSysCall?: unknown; cause?: unknown };
  return code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "ECONNREFUSED" ||
    [syscall, erroredSysCall].some((call) => call === "getaddrinfo" || call === "connect") ||
    neverReached(cause);
}

/** What a write needs first (its account, its client) failed, so it was never sent. */
class WriteNotStartedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "WriteNotStartedError";
  }
}

export async function beforeWriting<T>(prepare: () => Promise<T>): Promise<T> {
  try {
    return await prepare();
  } catch (error) {
    throw new WriteNotStartedError(error);
  }
}

/**
 * Whether an external write that failed is known to have done nothing: it was refused, never
 * started, or never reached anyone. Every other failure (no answer, a server error, a conflict) may have
 * gone through, and is looked at before it is made again.
 */
export function writeDidNotHappen(error: unknown): boolean {
  return error instanceof WriteNotStartedError || definitelyRejected(error) || neverReached(error);
}

/** How the external writes made while one tool call ran ended. One still under way counts as unknown. */
export type ExternalWrites = Record<WriteOutcome, number>;

const observedWrites = new AsyncLocalStorage<ExternalWrites>();

export function observeExternalWrites<T>(writes: ExternalWrites, fn: () => T): T {
  return observedWrites.run(writes, fn);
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

/** True once the write is durably recorded as uncertain. A failure is kept for the report. */
function recordUncertain(entry: InFlightWrite): boolean {
  if (entry.recordedUncertain) {
    return true;
  }
  if (!uncertainStore) {
    console.error(`Shutdown: ${entry.kind} ${entry.target} is unresolved and no store is installed to record it (${entry.id}).`);
    notePersistenceFailure(entry, "record");
    return false;
  }
  try {
    uncertainStore.record({ ...summary(entry), releaseSha: releaseSha() });
    entry.recordedUncertain = true;
    console.log(`Shutdown: ${entry.kind} ${entry.target} is still unresolved; recorded as uncertain (${entry.id}).`);
    return true;
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Shutdown: could not record ${entry.id} as uncertain (${errorType}).`);
    notePersistenceFailure(entry, "record");
    return false;
  }
}

function settle(entry: InFlightWrite, outcome: WriteOutcome): void {
  if (outcome === "unknown") {
    if (phase === "running") {
      // Not shutting down: the caller's own reconciliation records it, as before.
      return;
    }
    // The caller may not get to record what happened before the process exits.
    if (recordUncertain(entry)) {
      uncertainKept.set(entry.id, entry);
      uncertainUnrecorded.delete(entry.id);
    } else {
      uncertainUnrecorded.set(entry.id, entry);
    }
    return;
  }
  uncertainKept.delete(entry.id);
  uncertainUnrecorded.delete(entry.id);
  if (entry.recordedUncertain) {
    try {
      if (!uncertainStore) {
        throw new Error("no uncertain-write store installed");
      }
      uncertainStore.clear(entry.id);
      entry.recordedUncertain = false;
    } catch (error) {
      // The record stays (every release check lists it; nothing retries it) and the report says why.
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`Shutdown: ${entry.id} resolved but its uncertain record could not be cleared (${errorType}).`);
      notePersistenceFailure(entry, "clear");
    }
  }
}

/**
 * Admission and registration in one synchronous step. trackExternalWrite calls this
 * before its first await, and closing admission is a synchronous assignment, so a write
 * either passed the check and is already in inFlight (the drain waits for it) or was
 * refused. None can slip in after admission closes.
 */
function admitExternalWrite(info: { kind: string; target: string }): InFlightWrite {
  if (!externalWritesOpen()) {
    if (admission === "closed") {
      refusedAfterClose += 1;
    }
    console.log(`${turnStopped() ? "Stop" : "Shutdown"}: refused to start ${info.kind} ${info.target}; nothing was sent.`);
    throw new ExternalWritesClosedError(`${info.kind} ${info.target}`);
  }
  const entry: InFlightWrite = {
    id: `write:${randomUUID()}`,
    kind: info.kind,
    target: info.target,
    startedAt: new Date().toISOString(),
    recordedUncertain: false,
  };
  if (uncertainStore?.admit) {
    // Commit before invoking the remote API. Process death leaves this record
    // available alongside the domain claim even without a shutdown callback.
    try {
      uncertainStore.admit({ ...summary(entry), releaseSha: releaseSha() });
      entry.recordedUncertain = true;
    } catch {
      throw new ExternalWritesClosedError("durable write registration");
    }
  }
  inFlight.set(entry.id, entry);
  noteWriteBegun();
  progress.writes = inFlight.size;
  return entry;
}

function closeWriteAdmission(reason: string): void {
  if (admission === "closed") {
    return;
  }
  admission = "closed";
  admissionClosedAt = new Date().toISOString();
  console.log(`Shutdown: no external write may start from now on, the running turn's included (${reason}).`);
}

/**
 * Wraps one external write. Refused (never sent) once shutdown has begun, unless it
 * belongs to the turn still running and the ordinary-work deadline has not passed.
 * Tracked until it resolves either way.
 */
export async function trackExternalWrite<T>(
  info: { kind: string; target: string },
  operation: () => Promise<T>,
): Promise<T> {
  // Synchronous, before any await: see admitExternalWrite.
  const entry = admitExternalWrite(info);
  trace("external.admitted");
  const observed = observedWrites.getStore();
  if (observed) observed.unknown += 1;
  let outcome: WriteOutcome = "unknown";
  try {
    const value = await operation();
    outcome = "resolved";
    return value;
  } catch (error) {
    outcome = writeDidNotHappen(error) ? "rejected" : "unknown";
    throw error;
  } finally {
    if (observed) {
      observed.unknown -= 1;
      observed[outcome] += 1;
    }
    inFlight.delete(entry.id);
    progress.writes = inFlight.size;
    trace("external." + outcome);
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
  /** When no external write could start any more (the deadline, or ordinary work done). */
  writeAdmissionClosedAt: string;
  /** Writes refused after that point (never sent). */
  writesRefusedAfterClose: number;
  writesInFlightAtExit: number;
  /** Outcome unknown, durably recorded in uncertain_external_writes. */
  uncertainPersisted: WriteSummary[];
  /** Outcome unknown and NOT durably recorded: the record could not be written. */
  uncertainNotPersisted: WriteSummary[];
  /** Any uncertain record that could not be written or cleared. */
  persistenceFailures: Array<WriteSummary & { operation: "record" | "clear" }>;
  /** True only when nothing was in flight, nothing stayed uncertain and every record write succeeded. */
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
        writeAdmission: admission,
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
  /** Local files still being saved (refreshed Google tokens): finished before exit. */
  localWrites?: () => Array<Promise<unknown>>;
}

let shutdownPromise: Promise<ShutdownReport> | undefined;

/** onFire runs synchronously inside the timer callback, before anything awaiting done. */
function timer(ms: number, onFire?: () => void): { done: Promise<void>; cancel: () => void } {
  let handle: NodeJS.Timeout | undefined;
  const done = new Promise<void>((resolve) => {
    handle = setTimeout(() => {
      onFire?.();
      resolve();
    }, Math.max(0, ms));
  });
  return { done, cancel: () => clearTimeout(handle) };
}

function yieldTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** How long shutdown waits for local file saves. Each is atomic, so one still running at
 *  this bound leaves the file it replaces whole. */
export const LOCAL_WRITES_WAIT_MS = 10_000;

/** Waits for local saves, including any queued while waiting, up to the bound. */
async function settleLocalWrites(pending: (() => Array<Promise<unknown>>) | undefined): Promise<void> {
  let waiting = pending?.() ?? [];
  if (waiting.length === 0) {
    return;
  }
  const bound = timer(LOCAL_WRITES_WAIT_MS);
  while (waiting.length > 0) {
    const done = await Promise.race([Promise.allSettled(waiting).then(() => true), bound.done.then(() => false)]);
    if (!done) {
      console.error(`Shutdown: ${waiting.length} local file save(s) still running after ${LOCAL_WRITES_WAIT_MS} ms; the files they replace stay whole.`);
      break;
    }
    waiting = pending?.() ?? [];
  }
  bound.cancel();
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
  progress.draining = true;
  trace("process.draining");
  phase = "draining";
  admission = "turn";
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

  // Ordinary work: capped. At the deadline write admission closes in the timer callback
  // itself, so not even a microtask queued at that moment can start a write.
  const work = [intake, ...hooks.ordinaryWork()].map((item) => item.then(() => undefined, () => undefined));
  const cap = timer(deadline - Date.now(), () => closeWriteAdmission("ordinary-work deadline"));
  const finished = await Promise.race([
    Promise.all(work).then(() => true),
    cap.done.then(() => false),
  ]);
  cap.cancel();
  const capped = !finished;
  if (capped) {
    console.log(`Shutdown: ordinary work still running at the ${Math.round(timeoutMs / 1000)} s cap; it is abandoned.`);
  }
  // From here no write may start, the abandoned turn's included (already closed at the
  // deadline; closed now if ordinary work finished first). inFlight can only shrink.
  closeWriteAdmission("ordinary work finished");
  writeShutdownState();

  // External writes: never abandoned. Drain everything admitted before the close.
  for (;;) {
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
    // A write's response can refresh Google tokens: let those saves finish.
    await settleLocalWrites(hooks.localWrites);
    // Let each caller record the outcome of the write it awaited before we exit.
    await yieldTurn();
    await yieldTurn();
    // Admission is closed, so nothing can have started; never exit with a write in flight anyway.
    if (inFlight.size === 0) {
      break;
    }
  }

  // The check above, the report and exit run in one synchronous block: no other code,
  // and so no write, can run between them.
  phase = "stopped";
  const uncertainPersisted = [...uncertainKept.values()].map(summary);
  const uncertainNotPersisted = [...uncertainUnrecorded.values()].map(summary);
  const report: ShutdownReport = {
    pid: process.pid,
    sha: releaseSha(),
    signal,
    startedAt: shutdownStartedAt,
    finishedAt: new Date().toISOString(),
    ordinaryWorkCapped: capped,
    writeAdmissionClosedAt: admissionClosedAt,
    writesRefusedAfterClose: refusedAfterClose,
    writesInFlightAtExit: inFlight.size,
    uncertainPersisted,
    uncertainNotPersisted,
    persistenceFailures: [...persistenceFailures.values()],
    clean: inFlight.size === 0 && uncertainPersisted.length === 0 && uncertainNotPersisted.length === 0 && persistenceFailures.size === 0,
  };
  writeShutdownState();
  try {
    hooks.report(report);
  } catch (error) {
    console.error(`Shutdown: could not write the report (${error instanceof Error ? error.name : "UnknownError"}).`);
  }
  console.log(
    `Shutdown complete in ${Date.now() - started} ms: writes in flight ${report.writesInFlightAtExit}, uncertain recorded ${uncertainPersisted.length}, ` +
      `uncertain NOT recorded ${uncertainNotPersisted.length}, record failures ${persistenceFailures.size}, refused after close ${refusedAfterClose}` +
      `${capped ? ", ordinary work capped" : ""}${report.clean ? "" : "; NOT clean"}.`,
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
  admission = next === "running" ? "open" : next === "draining" ? "turn" : "closed";
  if (next === "running") {
    shutdownPromise = undefined;
    uncertainKept.clear();
    uncertainUnrecorded.clear();
    persistenceFailures.clear();
    admissionClosedAt = "";
    refusedAfterClose = 0;
  }
}
