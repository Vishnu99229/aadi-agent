import { AsyncLocalStorage } from "node:async_hooks";

/**
 * How a tool call ended, recorded by the code that knows it (F05), separate from the
 * words the model reads:
 * - ok: it did what was asked.
 * - awaiting_approval: it was prepared and waits on his card (a proposal, a draft).
 * - no_op: nothing needed doing or nothing matched, so nothing changed.
 * - refused: a rule stopped it, or it needs his answer first. Nothing changed.
 * - failed: it was tried and did not happen.
 * - uncertain: it may or may not have happened outside.
 * - cancelled: it was stopped before it happened.
 * - expired: its window ran out, so nothing happened.
 */
export type ToolStatus = "ok" | "awaiting_approval" | "no_op" | "refused" | "failed" | "uncertain" | "cancelled" | "expired";

/**
 * What a tool call left behind, as the loop records it. Code-written outcome lines are
 * built from these records (turn_outcomes.ts, email_outcomes.ts), never from a reply's
 * words.
 */
export interface ToolReceipt {
  name: string;
  success: boolean;
  status: ToolStatus;
  content?: string;
}

/** Whether the call did what was asked: for de-duplication, caching and the turn's success record. */
export function toolSucceeded(status: ToolStatus): boolean {
  return status === "ok" || status === "awaiting_approval";
}

/** An outcome other than a completed change, settled by the tool where it happened. */
export type SettledStatus = "awaiting_approval" | "no_op" | "refused" | "failed" | "uncertain";

/**
 * What a tool settled at its commit (or stop) point, other than a completed change
 * (confirmAction): a card or deferred setting waiting on his tap, a no-op, a refusal or a
 * failure. The line is written by code from the record, in plain words; it is shown to him
 * as code's and never as a receipt. Without a line the runtime's plain line for the status
 * is shown.
 */
export interface SettledOutcome {
  status: SettledStatus;
  line?: string;
  /** The record the line is about (provenance only). */
  resource?: string;
  /** Held only because he is choosing between candidates this one is among (askOwner). */
  waitsOnChoice?: boolean;
}

interface CallSlot {
  status?: ToolStatus;
  confirmations?: string[];
  /** The records the confirmations are about, when the tool names them (provenance only). */
  resources?: string[];
  withdrawn?: string[];
  settled?: SettledOutcome[];
}

const callStatus = new AsyncLocalStorage<CallSlot>();

/**
 * Returns a tool's text and records how the call ended, for the tool call running now
 * (the dispatcher reads it). Outside a dispatched call (a direct caller, a test) it only
 * returns the text. The last status recorded in a call is the one that counts.
 */
export function toolOutcome(status: ToolStatus, text: string): string {
  const slot = callStatus.getStore();
  if (slot) slot.status = status;
  return text;
}

/**
 * Records, for the tool call running now, the line Vishnu is shown for what it just did:
 * called by the tool right after its write is on record, in plain words, from that record
 * (never from the model's arguments alone). Only a completed change records one; a card
 * waiting on his tap, a no-op, a refusal or a failure records none. Outside a dispatched
 * call it does nothing. A call that changes several things records a line for each; a
 * repeated line is kept once.
 */
export function confirmAction(line: string, resource?: string): void {
  const slot = callStatus.getStore();
  const text = confirmationText(line);
  if (!slot || !text) return;
  slot.confirmations ??= [];
  if (!slot.confirmations.includes(text)) slot.confirmations.push(text);
  if (resource) {
    slot.resources ??= [];
    if (!slot.resources.includes(resource)) slot.resources.push(resource);
  }
}

const SETTLED_ORDER: readonly SettledStatus[] = ["uncertain", "failed", "refused", "awaiting_approval", "no_op"];

function settle(outcome: SettledOutcome): void {
  const slot = callStatus.getStore();
  if (!slot) return;
  const line = outcome.line ? confirmationText(outcome.line) : undefined;
  const settled = slot.settled ??= [];
  if (line && settled.some(item => item.line === line)) return;
  settled.push({ ...outcome, ...(line ? { line } : { line: undefined }) });
}

/**
 * Nothing changed and nothing needed to: the record was already in the asked state, or
 * nothing matched. Returns the tool's text for the model.
 */
export function noChange(text: string, line?: string, resource?: string): string {
  settle({ status: "no_op", line, resource });
  return text;
}

/** A rule, a missing value or his pending choice stopped it before anything changed. */
export function declined(text: string, line?: string, options: { resource?: string; waitsOnChoice?: boolean } = {}): string {
  settle({ status: "refused", line, ...options });
  return text;
}

/** It was tried and did not happen. */
export function failedAction(text: string, line?: string, resource?: string): string {
  settle({ status: "failed", line, resource });
  return text;
}

/**
 * It is set up and waits on his tap or a later step: a proposal card he must approve, or a
 * setting saved to apply once an approval goes through. Nothing outside changed yet.
 */
/** The write was attempted and its provider never confirmed or refused it: it may exist. */
export function unconfirmedAction(text: string, line: string, resource?: string): string {
  settle({ status: "uncertain", line, resource });
  return text;
}

export function awaitingApproval(text: string, line: string, resource?: string): string {
  settle({ status: "awaiting_approval", line, resource });
  return text;
}

/**
 * Records, for the tool call running now, that a confirmation an earlier call in the turn
 * recorded no longer holds, because this call undid that change from its record (a memory
 * saved moments ago, merged into an update and removed). The line is the earlier call's,
 * word for word. Outside a dispatched call it does nothing.
 */
export function withdrawConfirmation(line: string): void {
  const slot = callStatus.getStore();
  const text = confirmationText(line);
  if (!slot || !text) return;
  slot.withdrawn ??= [];
  if (!slot.withdrawn.includes(text)) slot.withdrawn.push(text);
}

function confirmationText(line: string): string {
  return line.replace(/\s+/g, " ").trim();
}

/**
 * Runs one tool call and returns its result with the status, confirmation and withdrawn
 * confirmations the tool recorded, if any.
 */
export async function runToolCall<T>(
  run: () => T | Promise<T>,
): Promise<{
  value: T; status?: ToolStatus; stated?: ToolStatus; confirmation?: string; confirmationResources?: string[];
  withdrawn?: string[]; settled?: SettledOutcome[];
}> {
  const slot: CallSlot = {};
  const value = await callStatus.run(slot, run);
  return {
    value, status: slot.status, stated: statedStatus(slot), confirmation: slot.confirmations?.join("\n"),
    confirmationResources: slot.resources, withdrawn: slot.withdrawn, settled: slot.settled,
  };
}

/** What a call stated, as runToolCall returns it (without its value). */
export type StatedCall = Omit<Awaited<ReturnType<typeof runToolCall>>, "value">;

/**
 * Like runToolCall, for a capability's own body: what it stated is kept even when it then
 * throws (a bill tracked before its reminder step failed is still a committed change).
 */
export async function runStatedBody<T>(run: () => Promise<T>): Promise<{ stated: StatedCall } & ({ value: T } | { error: unknown })> {
  const slot: CallSlot = {};
  const statedOf = (): StatedCall => ({
    status: slot.status, stated: statedStatus(slot), confirmation: slot.confirmations?.join("\n"),
    confirmationResources: slot.resources, withdrawn: slot.withdrawn, settled: slot.settled,
  });
  try {
    const value = await callStatus.run(slot, run);
    return { value, stated: statedOf() };
  } catch (error) {
    return { error, stated: statedOf() };
  }
}

/**
 * The status a call's own statements establish: a completed change it confirmed, else
 * the weightiest outcome it settled. Undefined when the tool stated nothing, which is
 * never read as success.
 */
function statedStatus(slot: CallSlot): ToolStatus | undefined {
  if (slot.confirmations?.length) return "ok";
  for (const status of SETTLED_ORDER) {
    if (slot.settled?.some(item => item.status === status)) return status;
  }
  return undefined;
}

/**
 * The status of a plain-text result from a tool that recorded none: the historical
 * convention, where "Not …", "Tool failed…" and "Unknown tool…" mean nothing was done.
 * A tool that records its status with toolOutcome is never read this way.
 */
export function legacyToolStatus(content: string, isError?: boolean): ToolStatus {
  if (isError) {
    return "failed";
  }
  const text = content.trim();
  if (!text || /^Tool failed/i.test(text)) {
    return "failed";
  }
  if (/^Not\s/i.test(text) || /^Unknown tool/i.test(text)) {
    return "refused";
  }
  return "ok";
}

/** Tools that can deliver an email. */
const DELIVERY_TOOLS: ReadonlySet<string> = new Set([
  "draft_reply",
  "draft_new_email",
  "confirm_send_pending_draft",
  "send_email",
]);

export function isDeliveryTool(name: string): boolean {
  return DELIVERY_TOOLS.has(name);
}

/** For a plain-text result with no recorded status only: see legacyToolStatus. */
export function isSuccessfulToolResult(
  content: string,
  isError?: boolean,
): boolean {
  return toolSucceeded(legacyToolStatus(content, isError));
}
