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
 * What a tool call left behind, as the loop records it. Whether a reply's words
 * match these records is the reply checker's call (reply_checker.ts), never a
 * pattern over the words.
 */
export interface ToolReceipt {
  name: string;
  success: boolean;
  status: ToolStatus;
  content?: string;
}

/** Whether the call did what was asked: de-duplication, caching and the reply check. */
export function toolSucceeded(status: ToolStatus): boolean {
  return status === "ok" || status === "awaiting_approval";
}

const callStatus = new AsyncLocalStorage<{ status?: ToolStatus }>();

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

/** Runs one tool call and returns its result with the status the tool recorded, if any. */
export async function runToolCall<T>(run: () => T | Promise<T>): Promise<{ value: T; status?: ToolStatus }> {
  const slot: { status?: ToolStatus } = {};
  const value = await callStatus.run(slot, run);
  return { value, status: slot.status };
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
