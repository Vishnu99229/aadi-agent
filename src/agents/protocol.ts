import { randomUUID } from "node:crypto";
import type { DependencyResult } from "./handle.js";
import { extractRefs, fromContextRef, parseRef, type ResourceRef } from "./refs.js";
import type { AgentId, AgentTaskResult, DelegationRequest } from "./types.js";

/**
 * The compact typed protocol agents use with each other. Inside this process a
 * message is a plain TypeScript object handed from the engine to the agent: it
 * is never serialized to HTTP or JSON to travel. (Its JSON size is computed
 * only to measure it.) Over A2A the same fields become the structured task
 * envelope in a2a/remote.ts.
 *
 * Agents exchange conclusions, evidence references, constraints, tool outputs
 * and suggested next actions, whole. Never reasoning transcripts.
 */
export type MessagePriority = "urgent" | "high" | "normal" | "background";

export interface AgentResultRef {
  /** The step's key in the workflow. */
  key: string;
  agentId: AgentId;
  capability: string;
  status: AgentResult["status"];
  /** For an incomplete one: why it ended before its work was done. */
  missing?: string;
  summary?: string;
  data?: Record<string, unknown>;
  confidence?: number;
  refs?: ResourceRef[];
  suggestedNextSteps?: AgentAction[];
}

export interface AgentMessage {
  type: "task" | "result" | "question" | "error" | "progress";
  messageId: string;
  workflowId: string;
  taskId: string;
  from: AgentId;
  to: AgentId;
  capability?: string;
  goal?: string;
  refs?: ResourceRef[];
  constraints?: Record<string, unknown>;
  dependencyResults?: AgentResultRef[];
  expectedOutput?: string;
  priority?: MessagePriority;
  deadlineAt?: string;
  /** Names an authorization Aadi holds. Never the authorization itself. */
  authRef?: string;
}

/** "calendar.find_slots": an agent and one of its capabilities, for Aadi to decide on. */
export type AgentAction = string;

export interface AgentResult {
  /** "incomplete": it ended before its work did, and what it had found is here. */
  status: "completed" | "incomplete" | "input-required" | "auth-required" | "failed";
  summary?: string;
  data?: Record<string, unknown>;
  confidence?: number;
  artifacts?: ResourceRef[];
  suggestedNextSteps?: AgentAction[];
  cacheRefs?: string[];
}

/** Keys that are bookkeeping, not findings: never forwarded to another agent. */
const INTERNAL_KEYS = new Set(["tools", "run", "buttons", "asked"]);

/** A result's text as another model gets it: whole. A request too large for that model is fitted
 *  to it when it is sent (context_window.ts). */
export function wholeText(text: string | undefined): string | undefined {
  return text?.replace(/\s+\n/g, "\n").trim() || undefined;
}

/** The findings in an output, whole, without the keys that are bookkeeping. */
export function compactData(output: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const found = Object.entries(output ?? {})
    .filter(([key, value]) => !INTERNAL_KEYS.has(key) && key !== "summary" && value !== undefined && value !== null);
  return found.length > 0 ? Object.fromEntries(found) : undefined;
}

/** Whether a step ended before its work did and left what it had found. */
export function leftFindings(step: Pick<AgentTaskResult, "state" | "error">): boolean {
  return step.state === "failed" && step.error?.code === "incomplete";
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** A task result in the protocol's shape. */
export function toAgentResult(result: Pick<AgentTaskResult, "state" | "text" | "output" | "artifacts" | "error">): AgentResult {
  const output = result.output ?? {};
  const status: AgentResult["status"] =
    result.state === "completed"
      ? "completed"
      : leftFindings(result)
        ? "incomplete"
        : result.state === "input-required"
          ? "input-required"
          : result.state === "auth-required"
            ? "auth-required"
            : "failed";
  const refs = new Set<ResourceRef>([
    ...stringList(output.refs).filter((ref) => parseRef(ref) !== undefined),
    ...extractRefs(result.text ?? ""),
  ]);
  const nextSteps = stringList(output.suggested_next_steps);
  const cacheRefs = stringList(output.cache_refs);
  const confidence = typeof output.confidence === "number" && output.confidence >= 0 && output.confidence <= 1 ? output.confidence : undefined;
  return {
    status,
    summary: wholeText(typeof output.summary === "string" ? output.summary : result.text ?? result.error?.message),
    data: compactData(typeof output.data === "object" && output.data ? (output.data as Record<string, unknown>) : output),
    ...(confidence !== undefined ? { confidence } : {}),
    ...(refs.size > 0 ? { artifacts: [...refs] } : {}),
    ...(nextSteps.length > 0 ? { suggestedNextSteps: nextSteps } : {}),
    ...(cacheRefs.length > 0 ? { cacheRefs } : {}),
  };
}

/** A finished dependency, as the next agent receives it. */
export function toResultRef(dep: DependencyResult): AgentResultRef {
  const result = toAgentResult({ state: dep.state, text: dep.text, output: dep.output, error: dep.error });
  return {
    key: dep.key,
    agentId: dep.agentId,
    capability: dep.capability,
    status: result.status,
    ...(result.status === "incomplete" && dep.error ? { missing: dep.error.message } : {}),
    ...(result.summary ? { summary: result.summary } : {}),
    ...(result.data ? { data: result.data } : {}),
    ...(result.confidence !== undefined ? { confidence: result.confidence } : {}),
    ...(result.artifacts ? { refs: result.artifacts } : {}),
    ...(result.suggestedNextSteps ? { suggestedNextSteps: result.suggestedNextSteps } : {}),
  };
}

export function toMessagePriority(rank: string | undefined): MessagePriority {
  switch (rank) {
    case "foreground":
    case "continuation":
      return "high";
    case "urgent":
      return "urgent";
    case "background":
      return "background";
    default:
      return "normal";
  }
}

/** The task message the engine hands an agent. */
export function taskMessage(
  request: DelegationRequest,
  dependencies: Record<string, DependencyResult>,
  options: { from?: AgentId; priority?: MessagePriority } = {},
): AgentMessage {
  const input = request.input;
  const refs = new Set<ResourceRef>([
    ...stringList(input.refs).filter((ref) => parseRef(ref) !== undefined),
    ...request.contextRefs.map(fromContextRef).filter((ref): ref is ResourceRef => ref !== undefined),
  ]);
  const constraints =
    input.constraints && typeof input.constraints === "object" && !Array.isArray(input.constraints)
      ? (input.constraints as Record<string, unknown>)
      : undefined;
  const deps = Object.values(dependencies).map(toResultRef);
  return {
    type: "task",
    messageId: randomUUID(),
    workflowId: request.workflowId,
    taskId: request.taskId,
    from: options.from ?? "aadi",
    to: request.agentId,
    capability: request.capability,
    ...(typeof input.goal === "string" ? { goal: input.goal } : {}),
    ...(refs.size > 0 ? { refs: [...refs] } : {}),
    ...(constraints ? { constraints } : {}),
    ...(deps.length > 0 ? { dependencyResults: deps } : {}),
    ...(typeof input.expected_output === "string" ? { expectedOutput: input.expected_output } : {}),
    priority: options.priority ?? "normal",
    ...(request.deadline ? { deadlineAt: request.deadline } : {}),
    ...(request.authRef ? { authRef: request.authRef } : {}),
  };
}

/** The reply message for a finished, paused or failed task. */
export function resultMessage(task: AgentMessage, result: AgentResult): AgentMessage & { result: AgentResult } {
  return {
    type: result.status === "completed" || result.status === "incomplete" ? "result" : result.status === "failed" ? "error" : "question",
    messageId: randomUUID(),
    workflowId: task.workflowId,
    taskId: task.taskId,
    from: task.to,
    to: task.from,
    capability: task.capability,
    result,
  };
}

/** Bytes the message would take as JSON. For measurement only. */
export function messageBytes(message: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(message));
  } catch {
    return 0;
  }
}
