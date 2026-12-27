import { randomUUID } from "node:crypto";
import type { DependencyResult } from "./handle.js";
import { extractRefs, fromContextRef, parseRef, type ResourceRef } from "./refs.js";
import type { Coverage, LookedAt } from "./research.js";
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

/** What a finding rests on, as the agent that made it says. */
export const FINDING_BASES = ["read", "preview", "record", "earlier_step", "earlier_chat", "inferred"] as const;

/** What a finding is, so what isn't a deal is found and told apart as well. */
export const FINDING_KINDS = ["deal", "term", "deadline", "commitment", "draft", "obligation", "other"] as const;

/** One thing an agent found, with where it comes from. */
export interface Finding {
  /** Added by code: the agent that found it and its place in that agent's report, like "email-3". */
  id?: string;
  kind?: (typeof FINDING_KINDS)[number];
  statement: string;
  /** The source's own words, short. */
  quote?: string;
  basis?: (typeof FINDING_BASES)[number];
  ref?: ResourceRef;
  /** The date of the source. */
  date?: string;
  said_by?: string;
  /** When what it is about is due or happens. */
  due?: string;
  client?: string;
  /** Added by code: his account of that name, when it is saved under another one (findings.ts). */
  account?: string;
  /** The one deal, promise, test or draft it is about. */
  matter?: string;
  /** What isn't certain about it, in words. */
  uncertain?: string;
  /** Numbers of findings, its own or an earlier step's, that no longer hold because of this one, as the
   *  agent that reports it sees it. */
  supersedes?: string[];
  /** Numbers of findings this one disagrees with, where that agent can't tell which is right. */
  contradicts?: string[];
  /** Added by code: how the source it names was looked at in this job (research.ts). */
  source_check?: string;
  /** Added by code: whether the quoted words are in that source, as quoted. It says nothing about what
   *  they mean, or whether what they say still holds. */
  quote_check?: string;
  /** Added by code: where this agent had been given this source, an earlier step's finding or Aadi's brief. */
  already_in?: string[];
  /** Added by code where a job is read (findings.ts), never kept with the finding: the numbers of those
   *  that supersede or contradict this one. */
  superseded_by?: string[];
  contradicted_by?: string[];
}

/** Other names one client goes by in what an agent read. */
export interface OtherNames {
  client: string;
  names: string[];
  ref?: ResourceRef;
}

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
  findings?: Finding[];
  otherNames?: OtherNames[];
  /** What it looked at, recorded by code (research.ts). */
  coverage?: Coverage;
  /** What it could not look at, where code can't tell. */
  notCovered?: string[];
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
  findings?: Finding[];
  otherNames?: OtherNames[];
  coverage?: Coverage;
  notCovered?: string[];
  artifacts?: ResourceRef[];
  suggestedNextSteps?: AgentAction[];
  cacheRefs?: string[];
}

/** Keys that are bookkeeping, not findings: never forwarded to another agent. */
const INTERNAL_KEYS = new Set(["tools", "run", "buttons", "asked", "sources"]);
/** Keys of a report that have a field of their own in the protocol. */
const REPORT_KEYS = new Set(["summary", "findings", "other_names", "not_covered", "coverage", "refs", "suggested_next_steps", "cache_refs"]);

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

/** An email id in a report's text stands there without its mailbox. It takes the one the report's
 *  own references or what the agent looked at give for that id, before the one guessed from text. */
function withRecordedMailbox(ref: ResourceRef, named: readonly ResourceRef[], sources: unknown): ResourceRef[] {
  const guess = parseRef(ref);
  if (guess?.kind !== "email") return [ref];
  const looked = (sources ?? {}) as Partial<LookedAt>;
  const recorded = [named, looked.opened ?? [], looked.threads ?? [], looked.seen ?? []]
    .map((refs) => refs.filter((other) => {
      const parsed = parseRef(other);
      return parsed?.kind === "email" && parsed.id === guess.id;
    }))
    .find((refs) => refs.length > 0);
  return recorded ?? [ref];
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
  const findings = Array.isArray(output.findings) ? (output.findings as Finding[]) : [];
  const otherNames = Array.isArray(output.other_names) ? (output.other_names as OtherNames[]) : [];
  const notCovered = stringList(output.not_covered);
  const coverage = output.coverage as Coverage | undefined;
  const named = stringList(output.refs).filter((ref) => parseRef(ref) !== undefined);
  const refs = new Set<ResourceRef>([
    ...named,
    ...extractRefs(result.text ?? "").flatMap((ref) => withRecordedMailbox(ref, named, output.sources)),
  ]);
  const nextSteps = stringList(output.suggested_next_steps);
  const cacheRefs = stringList(output.cache_refs);
  return {
    status,
    summary: wholeText(typeof output.summary === "string" ? output.summary : result.text ?? result.error?.message),
    data: compactData(typeof output.data === "object" && output.data
      ? (output.data as Record<string, unknown>)
      : Object.fromEntries(Object.entries(output).filter(([key]) => !REPORT_KEYS.has(key)))),
    ...(findings.length > 0 ? { findings } : {}),
    ...(otherNames.length > 0 ? { otherNames } : {}),
    ...(coverage ? { coverage } : {}),
    ...(notCovered.length > 0 ? { notCovered } : {}),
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
    ...(result.findings ? { findings: result.findings } : {}),
    ...(result.otherNames ? { otherNames: result.otherNames } : {}),
    ...(result.coverage ? { coverage: result.coverage } : {}),
    ...(result.notCovered ? { notCovered: result.notCovered } : {}),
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
