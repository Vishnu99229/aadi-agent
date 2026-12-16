import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The canonical result contract. Every execution (a tool call, a capability's own write, a
 * delegated step, a job, a turn) ends with outcomes stated by the code that knows them, at
 * the point they happened, and its status is combine() over them: never set directly and
 * never read from the words the model sees.
 *
 * - completed: the asked operation happened and is on record.
 * - unchanged: it was already as asked. Only that: "nothing matched" or "nothing to do" is
 *   declined.
 * - pending_approval: prepared, and waits on his tap. It has not happened.
 * - declined: a rule, a missing value, no matching record or his open choice stopped it
 *   before anything changed.
 * - failed: it was tried and did not happen.
 * - uncertain: it may or may not have happened outside.
 */
export type OutcomeState = "completed" | "unchanged" | "pending_approval" | "declined" | "failed" | "uncertain";

/** How an execution ended. `partial` only ever comes out of combine(). */
export type ExecutionStatus = OutcomeState | "partial";

/** One thing an execution did or did not do, with the line code writes for it. */
export interface Outcome {
  state: OutcomeState;
  /** Code-written, from the record (never from the model's arguments alone). */
  line?: string;
  /** The record the line is about (provenance only). */
  resource?: string;
  /**
   * pending_approval only: an approval card for a follow-on operation, offered after the
   * operation that was asked for (a Send card after a draft is written). It is listed as
   * waiting and left out of the call's status. Declared by the code that posts the card,
   * from the operation it was asked to do, never from the registry effect alone.
   */
  gate?: true;
  /** declined only: held because he is choosing between candidates this one is among. */
  waitsOnChoice?: true;
}

/**
 * The status of a set of outcomes or of executions' statuses. Undefined when there are
 * none: the caller decides what nothing stated means (a read is completed; anything else
 * is not success).
 *
 * 1. Any uncertain: uncertain.
 * 2. Any partial, or some completed, unchanged or pending together with some failed or
 *    declined: partial.
 * 3. Otherwise any failed: failed; otherwise any declined: declined.
 * 4. Otherwise any pending: pending_approval.
 * 5. Otherwise any completed: completed; otherwise unchanged.
 */
export function combine(statuses: Iterable<ExecutionStatus>): ExecutionStatus | undefined {
  const seen = new Set(statuses);
  if (seen.size === 0) return undefined;
  if (seen.has("uncertain")) return "uncertain";
  const done = seen.has("completed") || seen.has("unchanged") || seen.has("pending_approval");
  const notDone = seen.has("failed") || seen.has("declined");
  if (seen.has("partial") || (done && notDone)) return "partial";
  if (seen.has("failed")) return "failed";
  if (seen.has("declined")) return "declined";
  if (seen.has("pending_approval")) return "pending_approval";
  return seen.has("completed") ? "completed" : "unchanged";
}

/** A call's own status from its outcomes: gates are listed but are not part of it. */
export function outcomeStatus(outcomes: readonly Outcome[]): ExecutionStatus | undefined {
  return combine(outcomes.filter(outcome => !outcome.gate).map(outcome => outcome.state));
}

/** The operation is in the asked state: the only statuses that satisfy a prerequisite. */
export function satisfied(status: ExecutionStatus): boolean {
  return status === "completed" || status === "unchanged";
}

/**
 * Some of it is on record or waiting on his tap, so an identical call is answered with this
 * record and never run again in the turn.
 */
export function settledForReuse(status: ExecutionStatus): boolean {
  return status === "completed" || status === "unchanged" || status === "pending_approval" || status === "partial";
}

/** It did not finish as asked: a line names it, and nothing may depend on it. */
export function didNotFinish(status: ExecutionStatus): boolean {
  return status === "declined" || status === "failed" || status === "uncertain" || status === "partial";
}

/** A status in his words, for a line that says something was not run because of it. */
export const STATUS_WORDS: Readonly<Record<ExecutionStatus, string>> = {
  completed: "completed",
  unchanged: "needed no change",
  pending_approval: "is waiting for your approval",
  partial: "only partly went through",
  declined: "stopped before it changed anything",
  failed: "didn't go through",
  uncertain: "may or may not have gone through",
};

/** It did not happen, so a later identical or validly linked call may resolve it. */
export function resolvable(status: ExecutionStatus): boolean {
  return status === "declined" || status === "failed";
}

/** The completed outcomes' lines, one per line: what he is shown as done. */
export function completedLines(outcomes: readonly Outcome[]): string | undefined {
  const lines = outcomes.filter(outcome => outcome.state === "completed" && outcome.line).map(outcome => outcome.line!);
  return lines.length ? lines.join("\n") : undefined;
}

/** The records the completed outcomes are about, when the tool named them. */
export function completedResources(outcomes: readonly Outcome[]): string[] {
  return [...new Set(outcomes.filter(outcome => outcome.state === "completed" && outcome.resource).map(outcome => outcome.resource!))];
}

interface CallSlot {
  outcomes: Outcome[];
  /** Lines of earlier calls' completed outcomes this call undid (withdrawConfirmation). */
  withdrawn?: string[];
  /** A provider write was sent for this call (noteProviderAttempt): its outcome is evidence. */
  attempted?: true;
}

const callSlot = new AsyncLocalStorage<CallSlot>();

function lineText(line: string): string {
  return line.replace(/\s+/g, " ").trim();
}

function state(outcome: Outcome): void {
  const slot = callSlot.getStore();
  if (!slot) return;
  const line = outcome.line ? lineText(outcome.line) : undefined;
  if (line && slot.outcomes.some(item => item.line === line && item.state === outcome.state)) return;
  slot.outcomes.push({
    state: outcome.state,
    ...(line ? { line } : {}),
    ...(outcome.resource ? { resource: outcome.resource } : {}),
    ...(outcome.gate ? { gate: true as const } : {}),
    ...(outcome.waitsOnChoice ? { waitsOnChoice: true as const } : {}),
  });
}

/**
 * The change he asked for is on record: called by the tool right after its write, with the
 * line he is shown, from that record. A call that changes several things states each.
 * Outside a dispatched call it does nothing.
 */
export function confirmAction(line: string, resource?: string): void {
  if (lineText(line)) state({ state: "completed", line, resource });
}

/** Done, with no line of its own (the call's result is what he sees). Returns the text. */
export function completed(text: string, line?: string, resource?: string): string {
  state({ state: "completed", line, resource });
  return text;
}

/** It was already as asked: nothing needed to change. Never for "nothing matched". */
export function noChange(text: string, line?: string, resource?: string): string {
  state({ state: "unchanged", line, resource });
  return text;
}

/**
 * A rule, a missing or unknown value, no matching record, or his open choice stopped it
 * before anything changed.
 */
export function declined(text: string, line?: string, options: { resource?: string; waitsOnChoice?: boolean } = {}): string {
  state({ state: "declined", line, resource: options.resource, ...(options.waitsOnChoice ? { waitsOnChoice: true as const } : {}) });
  return text;
}

/** It was tried and did not happen. */
export function failedAction(text: string, line?: string, resource?: string): string {
  state({ state: "failed", line, resource });
  return text;
}

/**
 * The write was attempted and its provider never confirmed or refused it: it may exist. An
 * email write may leave the line to its recovery (email_recovery), which names the target.
 */
export function unconfirmedAction(text: string, line?: string, resource?: string): string {
  state({ state: "uncertain", line, resource });
  return text;
}

/**
 * It is set up and waits on his tap: a proposal card he must approve, or a setting saved to
 * apply once an approval goes through. Nothing outside changed yet. `gate` marks a card for
 * a follow-on operation, offered after the asked operation completed. An email card may leave
 * the line to its recovery (email_recovery), as an unconfirmed email write does.
 */
export function awaitingApproval(text: string, line?: string, options: { resource?: string; gate?: boolean } = {}): string {
  state({ state: "pending_approval", line, resource: options.resource, ...(options.gate ? { gate: true as const } : {}) });
  return text;
}

/**
 * A completed outcome an earlier call in the turn stated no longer holds, because this call
 * undid that change from its record (a memory saved moments ago, merged into an update and
 * removed). The line is the earlier call's, word for word.
 */
export function withdrawConfirmation(line: string): void {
  const slot = callSlot.getStore();
  const text = lineText(line);
  if (!slot || !text) return;
  slot.withdrawn ??= [];
  if (!slot.withdrawn.includes(text)) slot.withdrawn.push(text);
}

/**
 * A provider write is being sent for the call running now. From here on, an error the call
 * throws is no evidence that nothing happened: unless the provider definitely refused the
 * write, the outcome is uncertain.
 */
export function noteProviderAttempt(): void {
  const slot = callSlot.getStore();
  if (slot) slot.attempted = true;
}

/** What a call stated, kept even when its body then throws. */
export interface StatedCall {
  outcomes: Outcome[];
  withdrawn?: string[];
  attempted?: true;
}

/**
 * Runs one call's body and returns what it stated with its value or its error: a change
 * stated before a later step threw is still a committed change.
 */
export async function runStatedBody<T>(run: () => Promise<T>): Promise<{ stated: StatedCall } & ({ value: T } | { error: unknown })> {
  const slot: CallSlot = { outcomes: [] };
  const statedOf = (): StatedCall => ({
    outcomes: slot.outcomes,
    ...(slot.withdrawn?.length ? { withdrawn: slot.withdrawn } : {}),
    ...(slot.attempted ? { attempted: true as const } : {}),
  });
  try {
    const value = await callSlot.run(slot, run);
    return { value, stated: statedOf() };
  } catch (error) {
    return { error, stated: statedOf() };
  }
}

/**
 * The state of a plain-text result from a tool that states nothing yet: the historical
 * convention, where "Not …", "Tool failed…" and "Unknown tool…" mean nothing was done.
 * Only for the returns not yet converted to stated outcomes (plan step 6 removes it). A
 * tool whose registry contract is "stated" is never read this way.
 */
export function legacyToolStatus(content: string): OutcomeState {
  const text = content.trim();
  if (!text || /^Tool failed/i.test(text)) return "failed";
  if (/^Not\s/i.test(text) || /^Unknown tool/i.test(text)) return "declined";
  return "completed";
}
