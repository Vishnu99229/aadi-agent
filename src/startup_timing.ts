import { performance } from "node:perf_hooks";

/**
 * Startup speed is measured, not assumed: each phase is stamped once, in
 * milliseconds since the process started, and the heartbeat carries the marks.
 */
const marks = new Map<string, number>();

/** Records the phase the first time it is reached and returns its mark. */
export function markStartup(phase: string): number {
  const existing = marks.get(phase);
  if (existing !== undefined) {
    return existing;
  }
  const ms = Math.round(performance.now());
  marks.set(phase, ms);
  return ms;
}

/** Records the phase (if new) and logs one line with its time since process start. */
export function logStartup(phase: string): void {
  console.log(`Startup timing: ${phase} at +${markStartup(phase)} ms`);
}

export function startupMarks(): Record<string, number> {
  return Object.fromEntries(marks);
}
