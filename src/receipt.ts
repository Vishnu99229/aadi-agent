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

interface CallSlot {
  status?: ToolStatus;
  confirmations?: string[];
  /** The records the confirmations are about, when the tool names them (provenance only). */
  resources?: string[];
  withdrawn?: string[];
  incomplete?: boolean;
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
 * Records, for the read running now, that one of its sources couldn't be read. Its result says
 * so and still counts, but isn't kept for the next call, which may reach that source again.
 */
export function noteIncompleteRead(): void {
  const slot = callStatus.getStore();
  if (slot) slot.incomplete = true;
}

/**
 * Records, for the tool call running now, the line the owner is shown for what it just did:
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

/**
 * For the model, in a tool's result: code showed him no line for this change, so its
 * acknowledgement is the reply's. What ran stays in the call's own records.
 */
export const NOT_SHOWN_TO_HIM = "No confirmation line is shown for this: tell him in your own words, without its #id.";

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
): Promise<{ value: T; status?: ToolStatus; confirmation?: string; confirmationResources?: string[]; withdrawn?: string[]; incomplete?: boolean }> {
  const slot: CallSlot = {};
  const value = await callStatus.run(slot, run);
  return { value, status: slot.status, confirmation: slot.confirmations?.join("\n"), confirmationResources: slot.resources, withdrawn: slot.withdrawn, incomplete: slot.incomplete };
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
