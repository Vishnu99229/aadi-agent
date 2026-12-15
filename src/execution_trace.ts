import { progress } from "./runtime_progress.js";
// Event names and numeric values only. Request payloads, provider errors and API URLs
// never enter this buffer. Authoritative inbox transitions are committed separately.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";

const correlation = new AsyncLocalStorage<string>();
interface Sample { at: string; execution: string; phase: string; value: number | null }
const pending: Sample[] = [];
const processId = randomUUID();
let enabled = false;
let dropped = 0;

export function withCorrelation<T>(id: string, fn: () => T): T {
  return correlation.run(id, fn);
}

/** The update or job this code runs for, when one is set. */
export function currentCorrelation(): string | undefined {
  return correlation.getStore();
}

export function trace(phase: string, value?: number): void {
  const id = correlation.getStore();
  if (progress.activeUpdate && id === `telegram:${progress.activeUpdate}`) progress.activePhase = phase;
  if (!enabled) return;
  if (pending.length >= 512) { dropped++; return; }
  pending.push({ at: new Date().toISOString(), execution: correlation.getStore() ?? processId, phase, value: value ?? null });
}

export function startTrace(db: Database.Database): () => void {
  db.exec(`CREATE TABLE IF NOT EXISTS execution_events (
    id INTEGER PRIMARY KEY, at TEXT NOT NULL, execution TEXT NOT NULL, phase TEXT NOT NULL, value INTEGER
  )`);
  const insert = db.prepare("INSERT INTO execution_events(at,execution,phase,value) VALUES (@at,@execution,@phase,@value)");
  const flush = db.transaction(() => {
    for (const sample of pending) insert.run(sample);
    db.prepare("DELETE FROM execution_events WHERE id <= (SELECT MAX(id)-8192 FROM execution_events)").run();
  });
  function save() {
    if (!pending.length) return;
    try {
      flush();
      pending.length = 0;
      if (dropped) { trace("trace.dropped", dropped); dropped = 0; }
    } catch { /* bounded buffer; retry at next tick */ }
  }
  enabled = true;
  trace("process.start", process.pid);
  const timer = setInterval(save, 5000);
  timer.unref();
  return () => { clearInterval(timer); trace("process.stop"); save(); enabled = false; };
}
