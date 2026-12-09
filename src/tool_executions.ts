/**
 * Which earlier call of a turn a completed call resolves, from identifiers code holds:
 * the dispatcher's execution id for each call, the canonical operation key of the input
 * it ran, and, for a retry the model links with `retry_of`, the arguments that name what
 * the call acts on. No reply, result text or other words are read here.
 *
 * A failed or refused call is resolved only when a later call completed (status ok) and
 * either
 *   - ran the identical operation: same tool, same canonical input, so the same target; or
 *   - named it with `retry_of`, and the link holds: same tool, a tool that accepts linked
 *     retries, the same target arguments (present in both), and, where the tool's other
 *     arguments are the change itself, the same arguments supplied.
 * Anything else leaves the failure standing. An uncertain call is never resolved: it may
 * have happened outside. Email writes keep their own retry_of validation (email_recovery).
 */
import { randomUUID } from "node:crypto";
import type { ToolStatus } from "./receipt.js";

/** One dispatched call, as the dispatcher recorded it. */
export interface ToolExecution {
  id: string;
  tool: string;
  /** Canonical tool + input (the dispatcher's dedupe key). Equal keys: the same operation on the same target. */
  operationKey: string;
  /** The argument names supplied, sorted. */
  argumentNames: string;
  /** Canonical values of the tool's target arguments that were supplied; undefined when none were. */
  target?: string;
  status: ToolStatus;
  /** The execution id of the later call that resolved this one. */
  resolvedBy?: string;
}

interface RetryLink {
  /** Arguments that name what the call acts on: equal in both calls for a link to hold. */
  target: readonly string[];
  /**
   * The tool's other arguments are the change itself (an update): a link also needs the
   * same arguments supplied, so a call changing a different field never resolves this one.
   */
  sameArguments?: true;
}

/**
 * Tools whose failed calls a later call may claim with `retry_of`, and what must match.
 * Registry data keyed by tool name. A tool not listed is resolved only by an identical
 * re-run. Email writes (email_recovery) are not listed: they have their own validation.
 */
const RETRY_LINKS: Readonly<Record<string, RetryLink>> = {
  // Operations
  set_reminder: { target: ["text"] },
  cancel_reminder: { target: ["id"] },
  add_task: { target: ["text"] },
  complete_task: { target: ["id"] },
  delete_task: { target: ["id", "query"] },
  add_date: { target: ["person", "type"] },
  remove_date: { target: ["id", "query"] },
  mark_bill_paid: { target: ["id"] },
  ignore_bill: { target: ["query", "skip_cycle"] },
  // Knowledge
  save_memory: { target: ["fact"] },
  update_memory: { target: ["id"], sameArguments: true },
  forget_memory: { target: ["memory_ids", "items", "everything"] },
  learn_qa_bank: { target: ["document_id"] },
  // Sales
  add_account: { target: ["name"] },
  update_account: { target: ["id", "name"], sameArguments: true },
  remove_account: { target: ["id", "name"] },
  add_sales_fact: { target: ["fact"] },
  remove_sales_fact: { target: ["fact"] },
  stop_sequence: { target: ["target"] },
  set_sequence_timezone: { target: ["target"] },
  // Calendar
  create_event: { target: ["title"] },
  create_meeting: { target: ["person", "title"] },
  move_event: { target: ["event_title", "date"] },
  delete_calendar_event: { target: ["event_title", "date"] },
  add_calendar_attendee: { target: ["event_title", "date", "attendee_email"] },
  change_meeting_attendees: { target: ["operation", "person", "meeting", "calendar"] },
  // Email records outside the send journal
  discard_pending_draft: { target: ["draft_id"] },
  cancel_scheduled_send: { target: ["target", "all"] },
  edit_scheduled_email: { target: ["target"], sameArguments: true },
};

/** Statuses a later call can resolve: it did not happen (TurnTool failed or refused). */
const RESOLVABLE: ReadonlySet<ToolStatus> = new Set<ToolStatus>(["failed", "refused", "expired", "cancelled"]);

export function allocateExecutionId(): string {
  return `exec:${randomUUID()}`;
}

/** Whether a failed call of this tool can be claimed by a later call's retry_of. */
export function acceptsRetryLink(tool: string): boolean {
  return Object.hasOwn(RETRY_LINKS, tool);
}

/** The arguments a linked retry must keep, for the model's retry hint. */
export function retryTargetArguments(tool: string): readonly string[] {
  return RETRY_LINKS[tool]?.target ?? [];
}

/** The schema property a linkable tool advertises. Stripped by the dispatcher before the tool runs. */
export const RETRY_LINK_PROPERTY = {
  type: "string",
  description:
    "Only when making again one specific change that failed earlier this turn, with corrected arguments: that attempt's execution id from its result. The earlier failure is cleared only if this call completes on the same target (and, for an update, with the same arguments supplied). Never grants authority or bypasses deduplication.",
} as const;

function canonical(value: unknown): string {
  const sort = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(sort);
    if (item && typeof item === "object") {
      return Object.fromEntries(
        Object.entries(item as Record<string, unknown>)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, child]) => [key, sort(child)]),
      );
    }
    return item;
  };
  return JSON.stringify(sort(value)) ?? "null";
}

function supplied(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  return Object.fromEntries(
    Object.entries(input as Record<string, unknown>).filter(([, value]) => value !== undefined && value !== null),
  );
}

/** The record of one call, from the tool name, the dispatcher's key and the input the tool ran with. */
export function toolExecution(id: string, tool: string, operationKey: string, input: unknown, status: ToolStatus): ToolExecution {
  const args = supplied(input);
  const fields = RETRY_LINKS[tool]?.target ?? [];
  const named = fields.filter((field) => Object.hasOwn(args, field));
  return {
    id,
    tool,
    operationKey,
    argumentNames: Object.keys(args).sort().join(","),
    ...(named.length > 0 ? { target: canonical(Object.fromEntries(named.map((field) => [field, args[field]]))) } : {}),
    status,
  };
}

/** Why a retry_of link does not hold, for the log; undefined when it holds. */
function linkProblem(prior: ToolExecution | undefined, current: ToolExecution): string | undefined {
  if (!prior) return "unknown execution";
  if (prior.tool !== current.tool) return "different tool";
  if (!acceptsRetryLink(current.tool)) return "tool takes no linked retries";
  if (prior.resolvedBy !== undefined) return "already resolved";
  if (!RESOLVABLE.has(prior.status)) return `prior status ${prior.status}`;
  if (prior.target === undefined || current.target === undefined) return "target not named";
  if (prior.target !== current.target) return "different target";
  if (RETRY_LINKS[current.tool]?.sameArguments && prior.argumentNames !== current.argumentNames) return "different change";
  return undefined;
}

/**
 * The earlier executions `current` resolves, marked resolved by it. Only a completed call
 * (status ok, not a card awaiting his tap) resolves anything. `rejected` says why a
 * `retry_of` named by the call did not link, for the log.
 */
export function resolveEarlierExecutions(
  executions: ReadonlyMap<string, ToolExecution>,
  current: ToolExecution,
  retryOf: string | undefined,
): { resolves: string[]; rejected?: string } {
  if (current.status !== "ok") {
    return { resolves: [], ...(retryOf ? { rejected: `status ${current.status}` } : {}) };
  }
  const resolves: string[] = [];
  for (const prior of executions.values()) {
    if (prior.id === current.id || prior.tool !== current.tool || prior.resolvedBy !== undefined) continue;
    if (!RESOLVABLE.has(prior.status)) continue;
    if (prior.operationKey === current.operationKey) resolves.push(prior.id);
  }
  let rejected: string | undefined;
  if (retryOf && !resolves.includes(retryOf)) {
    rejected = linkProblem(executions.get(retryOf), current);
    if (!rejected) resolves.push(retryOf);
  }
  for (const id of resolves) {
    const prior = executions.get(id);
    if (prior) prior.resolvedBy = current.id;
  }
  return { resolves, ...(rejected ? { rejected } : {}) };
}

/** Records an email write's execution resolved by email_recovery's own retry_of validation. */
export function markExecutionResolved(executions: ReadonlyMap<string, ToolExecution>, id: string, by: string): void {
  const prior = executions.get(id);
  if (prior && prior.resolvedBy === undefined) prior.resolvedBy = by;
}
