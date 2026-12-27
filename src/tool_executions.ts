/**
 * Which earlier call of a turn a completed call resolves, from identifiers code holds:
 * the dispatcher's execution id for each call, the canonical operation key of the input
 * it ran, and the record id the call acted on. No reply, result text, name, title or other
 * descriptive argument is compared.
 *
 * A failed or refused call is resolved only when a later call completed (status ok) and
 * either
 *   - ran the identical operation: same tool, same canonical input; or
 *   - named it with `retry_of`, and both calls name the same record id: same tool, a tool
 *     that acts on one record by id (RETRY_LINKS), and, where the tool's other arguments
 *     are the change itself, the same arguments supplied. The execution id alone proves
 *     nothing: without the same record id the link does not hold.
 * Anything else leaves the failure standing: a call identified only by a description (a
 * reminder's text, an event's title, a person or account name) is never linked. An
 * uncertain call may have happened outside, so it is resolved only once a read has looked
 * at what is there (`looked`), and then by the same rules. Email writes keep their
 * own retry_of validation (email_recovery): the same tool and resolved target or, for a
 * write refused on its arguments before it reached any target (wrote nothing, left nothing
 * in doubt), a later-step call of the same tool that names it with retry_of and completes a
 * write agreeing with every identifier the refused call carried, at least one of them a draft
 * id, message id or recipient address (email_recovery.correctsRefusal). Without retry_of, or
 * for a refusal that named only a mailbox or a name, nothing is linked.
 */
import { randomUUID } from "node:crypto";
import type { UntargetedRefusal } from "./email_recovery.js";
import type { ToolStatus } from "./receipt.js";

/** One dispatched call, as the dispatcher recorded it. */
export interface ToolExecution {
  id: string;
  tool: string;
  /** Canonical tool + input (the dispatcher's dedupe key). Equal keys: the same operation. */
  operationKey: string;
  /** The argument names supplied, sorted. */
  argumentNames: string;
  /** The record id the call named (canonical), for a tool in RETRY_LINKS; undefined when it named none. */
  recordId?: string;
  status: ToolStatus;
  /** The execution id of the later call that resolved this one. */
  resolvedBy?: string;
  /** Uncertain, and what is there now was read after it ended: it may be made again. */
  looked?: true;
  /** Set when an email write was refused on its arguments before reaching any target. */
  untargeted?: UntargetedRefusal;
}

interface RetryLink {
  /** The argument holding the id of the one record the tool acts on (from a list or a lookup, never a description). */
  recordId: string;
  /**
   * The tool's other arguments are the change itself (an update): a link also needs the
   * same arguments supplied, so a call changing a different field never resolves this one.
   */
  sameArguments?: true;
}

/**
 * Tools whose failed call a later call may claim with `retry_of`: each acts on one record
 * named by id. Registry data keyed by tool name. Any other tool, including one identified
 * by text, title or name, is resolved only by an identical re-run. Email writes
 * (email_recovery) are not listed: they have their own validation.
 */
const RETRY_LINKS: Readonly<Record<string, RetryLink>> = {
  cancel_reminder: { recordId: "id" },
  move_reminder: { recordId: "id", sameArguments: true },
  complete_task: { recordId: "id" },
  delete_task: { recordId: "id" },
  remove_date: { recordId: "id" },
  mark_bill_paid: { recordId: "id" },
  update_memory: { recordId: "id", sameArguments: true },
  forget_memory: { recordId: "memory_ids" },
  learn_qa_bank: { recordId: "document_id" },
  update_account: { recordId: "id", sameArguments: true },
  remove_account: { recordId: "id" },
  discard_pending_draft: { recordId: "draft_id" },
};

/** Statuses a later call can resolve: it did not happen (TurnTool failed or refused). */
const RESOLVABLE: ReadonlySet<ToolStatus> = new Set<ToolStatus>(["failed", "refused", "expired", "cancelled"]);

function resolvable(prior: ToolExecution): boolean {
  return RESOLVABLE.has(prior.status) || (prior.status === "uncertain" && prior.looked === true);
}

export function allocateExecutionId(): string {
  return `exec:${randomUUID()}`;
}

/** Whether a failed call of this tool can be claimed by a later call's retry_of. */
export function acceptsRetryLink(tool: string): boolean {
  return Object.hasOwn(RETRY_LINKS, tool);
}

/** The record-id argument a linked retry must keep, for the model's retry hint. */
export function retryRecordArgument(tool: string): string | undefined {
  return RETRY_LINKS[tool]?.recordId;
}

/** The schema property a linkable tool advertises. Stripped by the dispatcher before the tool runs.
 *  When the link clears a failure is said with the failure itself (retryLinkForModel). */
export const RETRY_LINK_PROPERTY = {
  type: "string",
  description:
    "Only when redoing one change that failed earlier this turn, on the same record id with corrected values (an update supplies the same arguments): the execution id its result gave. It clears that failure only if this call completes. Grants no authority and skips no check.",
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
  const field = RETRY_LINKS[tool]?.recordId;
  return {
    id,
    tool,
    operationKey,
    argumentNames: Object.keys(args).sort().join(","),
    ...(field && Object.hasOwn(args, field) ? { recordId: canonical(args[field]) } : {}),
    status,
  };
}

/** Why a retry_of link does not hold, for the log; undefined when it holds. */
function linkProblem(prior: ToolExecution | undefined, current: ToolExecution): string | undefined {
  if (!prior) return "unknown execution";
  if (prior.tool !== current.tool) return "different tool";
  if (!acceptsRetryLink(current.tool)) return "tool takes no linked retries";
  if (prior.resolvedBy !== undefined) return "already resolved";
  if (!resolvable(prior)) return `prior status ${prior.status}`;
  if (prior.recordId === undefined || current.recordId === undefined) return "record id not named";
  if (prior.recordId !== current.recordId) return "different record";
  if (RETRY_LINKS[current.tool]?.sameArguments && prior.argumentNames !== current.argumentNames) return "different change";
  return undefined;
}

/**
 * The earlier executions `current` resolves, marked resolved by it. Only a completed call
 * (status ok, not a card awaiting his tap) resolves anything. `reconciled` are those of them
 * that were uncertain and had been looked at. `rejected` says why a `retry_of` named by the
 * call did not link, for the log.
 */
export function resolveEarlierExecutions(
  executions: ReadonlyMap<string, ToolExecution>,
  current: ToolExecution,
  retryOf: string | undefined,
): { resolves: string[]; reconciled?: string[]; rejected?: string } {
  if (current.status !== "ok") {
    return { resolves: [], ...(retryOf ? { rejected: `status ${current.status}` } : {}) };
  }
  const resolves: string[] = [];
  for (const prior of executions.values()) {
    if (prior.id === current.id || prior.tool !== current.tool || prior.resolvedBy !== undefined) continue;
    if (!resolvable(prior)) continue;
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
  const reconciled = resolves.filter((id) => executions.get(id)?.status === "uncertain");
  return { resolves, ...(reconciled.length > 0 ? { reconciled } : {}), ...(rejected ? { rejected } : {}) };
}

/** Records an email write's execution resolved by email_recovery's own retry_of validation. */
export function markExecutionResolved(executions: ReadonlyMap<string, ToolExecution>, id: string, by: string): void {
  const prior = executions.get(id);
  if (prior && prior.resolvedBy === undefined) prior.resolvedBy = by;
}
