import { callRole, validArguments } from "../turn_decision.js";
import type { CapabilityEffect, JsonSchema } from "./types.js";
import { beginDiscard, checkpointDiscard, discardTurnOrigin, noteDiscardException } from "../discard_evidence.js";
import { repliedToSentEmail } from "../sent_email_reference.js";
import { checkExecution } from "../execution_budget.js";
import { currentCorrelation, trace } from "../execution_trace.js";
import { withExecutionScope, type ExecutionRef } from "../provenance.js";
import type { ToolCall } from "../llm.js";
import {
  completedLines, legacyToolStatus, outcomeStatus, runStatedBody, satisfied, settledForReuse,
  type ExecutionStatus, type Outcome, type OutcomeState, type StatedCall,
} from "../receipt.js";
import {
  allocateEmailExecutionId,
  clearLinkedRecoverableFailure,
  clearResolvedRecoveries,
  correctsRefusal,
  emailRecoveryFor,
  emailWriteDedupeKey,
  executionTargetFromInput,
  hasEmailRecovery,
  recordEmailRecovery,
  rememberEmailExecution,
  retryOfFromInput,
  untargetedRefusal,
  type EmailRecovery, type EmailRecoveryUpdate, type UntargetedRefusal,
} from "../email_recovery.js";
import {
  currentEmailTurn, definitelyRejectedWrite, EmailOperationError, newEmailTurn, noteConfirmation, noteEmailNotice, observeEmailTool, RECORDS_VIEW_LIMIT, TURN_WRITE_BLOCKED, withEmailTurn,
  type EmailExecutionTarget, type EmailOutcome, type EmailToolObservation, type EmailTurnOutcomes,
  type OwnerQuestion, type OwnerView, type RecordNote, type RecordsView,
} from "../email_outcomes.js";
import { isRawPayload } from "../raw_text_guard.js";
import { assertTestSeam } from "../test_seam.js";
import { tools as toolRegistry, type ToolTurn } from "../tools/index.js";
import { authorize, type AuthGrant, type AuthSource } from "./auth.js";
import { CalendarNotSent } from "../calendar_writes.js";
import { ExecutionExpired } from "../execution_budget.js";
import { toolOwnership } from "./registry.js";
import {
  beginInlineTask,
  closeInlineWorkflow,
  endInlineTask,
  openInlineWorkflow,
  type WorkflowOrigin,
} from "./store.js";
import { CORE_OWNER } from "./types.js";
import { cacheBypassed, cacheGet, cachePut, invalidateOwner, isCacheable } from "./cache.js";
import { contactQuestionAsked, contactQuestionMark } from "../contact_questions.js";
import { notePresentedFromTool } from "../referents.js";
import { acquire } from "../governor.js";
import {
  allocateExecutionId,
  markExecutionResolved,
  resolveEarlierExecutions,
  toolExecution,
  type ToolExecution,
} from "../tool_executions.js";

/**
 * The single route from a model's tool call to a tool handler. Whoever asks
 * (Aadi's loop, or a specialist's), the call is checked against the caller's
 * allowlist and the turn's grant, handed to the agent that owns the tool, and
 * recorded as a delegated task.
 */
export const WORKER_ID = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
const INLINE_LEASE_MS = 10 * 60 * 1000;
const PREVIEW_CHARS = 200;

/**
 * One execution, as the dispatcher records it: the canonical result contract (receipt.ts).
 * Its status is combine() over its outcomes, stated by the code that knew them; `content`
 * is for the model only and is never read for a status.
 */
export interface ExecutionRecord {
  /**
   * Turn-wide execution identity (not the provider tool-call id): every dispatched call
   * that ran or was refused here has one. Email recoveries are keyed by it.
   */
  executionId?: string;
  /** The tool, or agent.capability, that ran. */
  operation: string;
  /** The agent that owns the operation, and its registry effect. */
  agent?: string;
  effect?: CapabilityEffect;
  /** Under whose authority it ran: the turn grant's source (auth.ts). */
  authority?: AuthSource;
  /** What it answers (provenance origin): the message, or the correlation it ran under. */
  origin?: string | null;
  /** How it ended: combine() over the outcomes, never set from text. */
  status: ExecutionStatus;
  /** What it did and did not do, each with its code-written line where it has one. */
  outcomes: Outcome[];
  /** Completed outcomes of earlier calls this turn that this call undid (withdrawConfirmation). */
  withdrawn?: string[];
  content: string;
  isError?: boolean;
  /**
   * Earlier executions of this turn that this call resolved: the same operation on the
   * same target, established by the dispatcher (an identical re-run, or a validated
   * retry_of link). For an email write the link may also name an earlier call of the same
   * tool refused on its arguments before it reached any target, which this call corrects on
   * a later step with every identifier the refused call carried agreeing
   * (email_recovery.correctsRefusal). Only on a satisfied status. Never inferred from the
   * tool name alone, and never without retry_of naming the earlier call.
   */
  resolves?: string[];
  emailRecovery?: EmailRecovery;
  emailRecoveryUpdate?: EmailRecoveryUpdate;
  emailOutcomes?: readonly EmailOutcome[];
  /** What the owner must answer before this operation can go on, from its records
   *  (askOwner). Carried through delegation; never a receipt. */
  ownerQuestions?: readonly OwnerQuestion[];
  /** A verified read for the owner (showOwnerView), captured whether or not it is shown:
   *  presentation shows it for a report he asked to see. Never a receipt. */
  ownerViews?: readonly OwnerView[];
  /** Code-written context the call noted that is not an outcome (noteEmailNotice). */
  notes?: readonly RecordNote[];
  /** The call was a terminal report he asked to see (turn_decision.callRole), not a
   *  lookup. Delegated reporting reads this; it carries no evidence of an effect. */
  report?: true;
}

/** The completed outcomes' lines: what he is shown as done. */
export function confirmationOf(record: Pick<ExecutionRecord, "outcomes">): string | undefined {
  return completedLines(record.outcomes);
}

type ToolInterceptor = (call: ToolCall, turn: ToolTurn) => string | undefined;
let toolInterceptor: ToolInterceptor | undefined;

/** Lets a test or eval see which tools would run and answer them itself, so
 *  nothing real happens. Returning undefined runs the real tool. */
export function setToolInterceptorForTests(interceptor: ToolInterceptor | undefined): void {
  assertTestSeam("setToolInterceptorForTests");
  toolInterceptor = interceptor;
}

/** A tool call made inside a delegated task. */
export interface WorkflowToolRun extends ExecutionRecord {
  taskId?: string;
  tool: string;
  ok: boolean;
}

const MAX_TRACKED_WORKFLOWS = 50;
const MAX_RUNS_PER_WORKFLOW = 60;
const workflowToolRuns = new Map<string, WorkflowToolRun[]>();

function noteWorkflowToolRun(ctx: TurnContext, run: WorkflowToolRun): void {
  const { workflowId, parentTaskId } = ctx;
  if (!workflowId || !parentTaskId) return;
  let runs = workflowToolRuns.get(workflowId);
  if (!runs) {
    if (workflowToolRuns.size >= MAX_TRACKED_WORKFLOWS) {
      workflowToolRuns.delete(workflowToolRuns.keys().next().value!);
    }
    runs = [];
    workflowToolRuns.set(workflowId, runs);
  }
  if (runs.length < MAX_RUNS_PER_WORKFLOW) {
    runs.push({ ...run, taskId: parentTaskId });
  }
}

/**
 * A capability's own write, made in its body rather than through a tool and stated there
 * (confirmAction, noChange, ...): recorded as one of the workflow's runs, with a fresh
 * execution id, so the foreground reports it under the same contract as any tool's.
 * Nothing stated, nothing recorded: a capability's return is never read as a write.
 */
export function noteCapabilityRun(ctx: TurnContext, capability: string, effect: CapabilityEffect, stated: StatedCall, content: string): void {
  if (!stated.outcomes.length) return;
  const status = outcomeStatus(stated.outcomes) ?? "uncertain";
  const executionId = allocateExecutionId();
  noteWorkflowToolRun(ctx, {
    tool: capability, operation: capability, ok: satisfied(status), status, outcomes: stated.outcomes,
    ...(stated.withdrawn?.length ? { withdrawn: stated.withdrawn } : {}),
    content: content.slice(0, 2000), executionId, effect,
  });
}

/**
 * The tool calls the agents made while working on a workflow, handed over once.
 * Aadi uses it to know what a delegated job actually did (kept in memory only).
 */
export function takeWorkflowToolRuns(workflowId: string): WorkflowToolRun[] {
  const runs = workflowToolRuns.get(workflowId) ?? [];
  workflowToolRuns.delete(workflowId);
  return runs;
}

export interface TurnContext {
  /** Whose loop is asking: Aadi, or a specialist by id. */
  actor: string;
  origin: WorkflowOrigin;
  title: string;
  chatId?: number;
  grant?: AuthGrant;
  /** When set, nothing outside this list runs. */
  allowed?: ReadonlySet<string>;
  /** What the model is told about a tool outside the list. */
  notAllowedMessage?: string;
  /** Set when these calls happen inside a delegated task. */
  parentTaskId?: string;
  depth?: number;
  workflowId?: string;
  correlationId?: string;
  /** The call is already a recorded task of its own, so don't record it again. */
  skipRecord?: boolean;
  /** Results of writes already done this turn, so a repeated call can't do it twice. */
  doneWrites: Map<string, { content: string; status: ExecutionStatus }>;
  /** Every settled call this turn, so a provider fallback can be handed the same result. */
  doneCalls: Map<string, { content: string; status: ExecutionStatus; outcomes: Outcome[]; executionId?: string }>;
  /** The model answering this step is a fallback. An identical call is not run again. */
  suppressRepeat: boolean;
  /** One entry per call, in order: what ran and who ran it. */
  trace: Array<{ tool: string; owner: string; ok: boolean; uncertain?: boolean; reused?: boolean; cached?: boolean; ms: number }>;
  /** Calls refused because the turn's grant doesn't allow them. */
  refused: number;
  /** Calls answered from the shared result cache. */
  cacheHits: number;
  /** Calls running right now, so an identical write started alongside waits for it. */
  inflight: Map<string, Promise<ExecutionRecord>>;
  emailFailures: Map<string, ExecutionRecord>;
  emailTurn: EmailTurnOutcomes;
  /** Each call this context dispatched, by execution id: what a later call may resolve. */
  executions?: Map<string, ToolExecution>;
}

/** His own chat turn: an owner_chat grant with his confirmation, at the top level of
 *  a chat turn. A delegated goal, a workflow step, A2A and background work all fail. */
export function isOwnChatTurn(
  ctx: Pick<TurnContext, "origin" | "depth" | "grant">,
  confirmation: { chatId: number; messageId: number } | undefined,
): boolean {
  return (
    ctx.origin === "chat" &&
    (ctx.depth ?? 0) === 0 &&
    ctx.grant?.source === "owner_chat" &&
    confirmation !== undefined &&
    Number.isSafeInteger(confirmation.chatId) &&
    Number.isSafeInteger(confirmation.messageId)
  );
}

export function newTurnContext(input: {
  actor?: string;
  origin?: WorkflowOrigin;
  title: string;
  chatId?: number;
  grant?: AuthGrant;
  allowed?: ReadonlySet<string>;
  notAllowedMessage?: string;
  parentTaskId?: string;
  depth?: number;
  workflowId?: string;
  correlationId?: string;
  skipRecord?: boolean;
}): TurnContext {
  return {
    actor: input.actor ?? CORE_OWNER,
    origin: input.origin ?? "chat",
    title: input.title,
    chatId: input.chatId,
    grant: input.grant,
    allowed: input.allowed,
    notAllowedMessage: input.notAllowedMessage,
    parentTaskId: input.parentTaskId,
    depth: input.depth,
    workflowId: input.workflowId,
    correlationId: input.correlationId,
    skipRecord: input.skipRecord,
    doneWrites: new Map(),
    doneCalls: new Map(),
    suppressRepeat: false,
    trace: [],
    refused: 0,
    cacheHits: 0,
    inflight: new Map(),
    emailFailures: new Map(),
    emailTurn: currentEmailTurn() ?? newEmailTurn(),
    executions: new Map(),
  };
}

/** Argument-dedupe key for inflight / doneCalls / emailFailures — not recovery id. */
function stableKey(name: string, input: unknown): string {
  if ((name === "send_email" || name === "draft_new_email") && isRecord(input) &&
      ("new_email_intent" in input || "recreate_discarded_draft" in input)) {
    // Changing the grounding excerpt or the recreation evidence does not make the
    // proposed write distinct.
    const { new_email_intent: _intent, recreate_discarded_draft: _recreation, ...operation } = input;
    return emailWriteDedupeKey(name, operation);
  }
  return emailWriteDedupeKey(name, input);
}

/**
 * What nothing stated means (combine rule 1). A read completed. A tool that declared it
 * states its result and stated nothing is uncertain: never success, and visible. An email
 * write with no journal entry, failure or statement changed nothing it could show (its
 * remaining text returns are converted in plan step 6). A silent tool has no line either way.
 */
function statedNothing(tool: string, contract: ReturnType<typeof contractOf>, content: string): OutcomeState {
  if (contract === "read") return "completed";
  if (contract === "stated") {
    console.warn(`agent dispatch: ${tool} returned without stating its result; reported uncertain.`);
    return "uncertain";
  }
  if (contract === "email_journal") return "declined";
  return legacyToolStatus(content);
}

function contractOf(ownership: NonNullable<ReturnType<typeof toolOwnership>>): "read" | "stated" | "email_journal" | "silent" {
  return ownership.effect === "read" ? "read" : ownership.result ?? "stated";
}

/** What an email failure the call observed or threw establishes. */
const EMAIL_FAILURE_STATE: Readonly<Record<EmailOperationError["reason"], OutcomeState>> = {
  write_unconfirmed: "uncertain",
  approval_required: "pending_approval",
  provider_rejected: "failed",
  provider_read_failed: "failed",
  card_not_shown: "failed",
  input_needed: "declined",
  choice_required: "declined",
  not_authorized: "declined",
  refused: "declined",
  excluded: "declined",
  already_handled: "declined",
  draft_closed: "declined",
  draft_missing: "declined",
  message_missing: "declined",
  write_blocked: "declined",
  body_not_read: "declined",
};

/**
 * The outcomes a call's email journal establishes: each Gmail write it made is completed;
 * a failure it observed is what that failure says. A card it posted waits on his tap (a
 * follow-on gate when its poster declared one), unless the call already says what the card
 * is for: an observed failure (an approval it needs, a choice) or an outcome it stated.
 */
function journalOutcomes(observation: EmailToolObservation, statedAny: boolean): Outcome[] {
  const outcomes: Outcome[] = observation.writes.filter(write => !write.card).map(write => ({ state: "completed" as const, resource: write.id }));
  const failure = observation.failure?.reason;
  if (failure) outcomes.push({ state: EMAIL_FAILURE_STATE[failure] });
  else if (!statedAny) {
    for (const card of observation.writes.filter(write => write.card)) {
      outcomes.push({ state: "pending_approval", resource: card.id, ...(card.gate ? { gate: true as const } : {}) });
    }
  }
  return outcomes;
}

function hasErrorCode(error: unknown): boolean {
  const record = error as { code?: unknown; status?: unknown; response?: unknown } | null;
  return !!record && typeof record === "object" &&
    (typeof record.code === "string" || typeof record.code === "number" || typeof record.status === "number" || record.response !== undefined);
}

/**
 * What a thrown error establishes, from the evidence the call left, never from its message:
 * - an email failure says what it is (EMAIL_FAILURE_STATE);
 * - once a provider write was sent (noteProviderAttempt), only a definite rejection proves
 *   it did not happen: anything else is uncertain;
 * - after the call stated an outcome, the step that threw was tried and failed;
 * - a provider, storage or runtime error, or a deadline, before any write: failed;
 * - our own code stopping before anything was sent (a plain Error): declined.
 */
function thrownState(error: unknown, stated: StatedCall): OutcomeState {
  if (error instanceof EmailOperationError) return EMAIL_FAILURE_STATE[error.reason];
  if (stated.attempted) return definitelyRejectedWrite(error) ? "failed" : "uncertain";
  if (stated.outcomes.length > 0) return "failed";
  if (error instanceof CalendarNotSent || error instanceof ExecutionExpired || hasErrorCode(error) ||
      error instanceof TypeError || error instanceof RangeError || error instanceof ReferenceError || error instanceof SyntaxError) {
    return "failed";
  }
  return "declined";
}

/** The owner's records a presenting read returned, for a record section. Raw payloads never. */
function recordsView(operation: string, title: string, content: string, execution: ExecutionRef): RecordsView | undefined {
  const text = content.replace(/\r\n?/g, "\n").trim();
  if (!text || isRawPayload(text)) return undefined;
  const truncated = text.length > RECORDS_VIEW_LIMIT;
  return {
    kind: "records", operation, title, execution,
    text: truncated ? `${text.slice(0, text.lastIndexOf("\n", RECORDS_VIEW_LIMIT) > 0 ? text.lastIndexOf("\n", RECORDS_VIEW_LIMIT) : RECORDS_VIEW_LIMIT)}` : text,
    ...(truncated ? { truncated: true } : {}),
  };
}

/**
 * What a read returns to the caller that owns presentation: the one record-rendering
 * contract for a fresh read, a cache hit and a reused result alike. A read he asked to
 * see (callRole "report") is marked so, and a presenting read carries its records as a
 * bounded, attributed section, unless the tool already recorded its own view.
 */
function presentedRead(
  name: string,
  ownership: NonNullable<ReturnType<typeof toolOwnership>>,
  turn: ToolTurn,
  outcome: Pick<ExecutionRecord, "content" | "status" | "ownerViews">,
  executionId: string | null,
): Pick<ExecutionRecord, "report" | "ownerViews"> {
  if (callRole(name, turn.displayRead === true) !== "report") return {};
  if (!ownership.presents || outcome.status !== "completed" || outcome.ownerViews?.length) return { report: true };
  const view = recordsView(name, ownership.presents, outcome.content, { executionId, operation: name, resource: null, source: "tool", origin: null });
  return view ? { report: true, ownerViews: [view] } : { report: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Strip dispatcher-only controls (`fresh`, `retry_of`) before dedupe and the tool. */
function withoutDispatchControls(input: Record<string, unknown>): Record<string, unknown> {
  const { fresh: _fresh, retry_of: _retryOf, ...rest } = input;
  return rest;
}

/**
 * The untargeted refusal a completed write names with retry_of, when the link holds: that
 * execution, in this agent loop, is an untargeted refusal of the same tool, still unresolved
 * and not in doubt, that named a draft id, message id or recipient address, and the completed
 * write ran on a later step with every identifier the refusal carried agreeing
 * (email_recovery.correctsRefusal). Its recovery is dropped and its
 * execution id returned. Nothing is ever linked without retry_of: a completed write of the
 * same tool may be a different email, so an unnamed refusal keeps its failure line.
 */
function linkedUntargetedRefusal(
  ctx: TurnContext, retryOf: string, tool: string, iteration: number, target: EmailExecutionTarget,
): string | undefined {
  if (ctx.emailTurn.uncertain) return undefined;
  const prior = ctx.executions?.get(retryOf);
  const refusal: UntargetedRefusal | undefined = prior?.untargeted;
  if (!prior || !refusal || prior.tool !== tool || prior.resolvedBy !== undefined) return undefined;
  if (ctx.emailTurn.recoveries.get(prior.id)?.read_only !== false) return undefined;
  if (!correctsRefusal(refusal, iteration, target)) return undefined;
  clearResolvedRecoveries(ctx.emailTurn, [prior.id]);
  return prior.id;
}

function recordExecution(ctx: TurnContext, execution: ToolExecution): void {
  (ctx.executions ??= new Map()).set(execution.id, execution);
}

function ensureWorkflow(ctx: TurnContext): void {
  if (ctx.workflowId && ctx.correlationId) {
    return;
  }
  const opened = openInlineWorkflow({ title: ctx.title, origin: ctx.origin, chatId: ctx.chatId });
  ctx.workflowId = opened.workflowId;
  ctx.correlationId = opened.correlationId;
}

/** Marks the turn's workflow finished. Safe to call when no tool ran. */
export function closeTurnContext(ctx: TurnContext): void {
  if (!ctx.workflowId || ctx.parentTaskId) {
    return;
  }
  try {
    closeInlineWorkflow(ctx.workflowId);
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`agent dispatch: close workflow failed (${errorType}).`);
  }
}

export async function dispatchTool(
  call: ToolCall,
  turn: ToolTurn,
  ctx: TurnContext,
): Promise<ExecutionRecord> {
  checkExecution();
  // `fresh` / `retry_of` are dispatcher-only; the tool never sees them.
  const fresh = isRecord(call.input) && call.input.fresh === true;
  const retryOf = retryOfFromInput(call.input);
  const input = isRecord(call.input) && ("fresh" in call.input || "retry_of" in call.input)
    ? withoutDispatchControls(call.input)
    : call.input;
  const key = stableKey(call.name, input);
  const beginExecution = (): string => {
    // Provider ids (e.g. Gemini call-0) are not execution keys; allocate turn-wide.
    if (!hasEmailRecovery(call.name)) return allocateExecutionId();
    const operationId = allocateEmailExecutionId();
    rememberEmailExecution(ctx.emailTurn, operationId, executionTargetFromInput(call.name, input));
    return operationId;
  };
  const captureDiscard = <T>(id: string, work: () => T): T => call.name === "discard_pending_draft"
    ? beginDiscard("tool", id, discardTurnOrigin(ctx.emailTurn, turn.confirmation ?? ctx.grant?.confirmation, ctx.correlationId), work, ctx.emailTurn)
    : work();
  const deny = (content: string, reason: "not_authorized" | "write_blocked", ownerText?: string): ExecutionRecord => {
    const operationId = beginExecution();
    if (call.name === "discard_pending_draft") captureDiscard(operationId, () => checkpointDiscard({ status: "refused" }));
    const recovery = emailRecoveryFor(call.name, input, turn, content, new EmailOperationError(content, reason, {}, ownerText));
    const emailRecoveryUpdate = recovery && operationId ? { operation: operationId, recovery } : undefined;
    if (emailRecoveryUpdate) {
      recordEmailRecovery(ctx.emailTurn, emailRecoveryUpdate);
    }
    const owner = toolOwnership(call.name);
    const outcome: ExecutionRecord = {
      operation: call.name, ...(owner ? { agent: owner.owner, effect: owner.effect } : {}),
      ...(ctx.grant ? { authority: ctx.grant.source } : {}),
      content, status: "declined", isError: true, emailRecovery: recovery, executionId: operationId, emailRecoveryUpdate,
      // A tool with no email recovery still gets its own line: blocked, nothing attempted.
      outcomes: [{ state: "declined", ...(!recovery && ownerText ? { line: ownerText } : {}) }],
    };
    // On record, so the same operation allowed later (another agent's tool, after a hand-off) resolves it.
    recordExecution(ctx, toolExecution(operationId, call.name, key, input, outcome.status));
    noteWorkflowToolRun(ctx, { tool: call.name, ok: false, ...outcome });
    return outcome;
  };
  if (ctx.allowed && !ctx.allowed.has(call.name)) {
    return deny(ctx.notAllowedMessage ?? "Tool is not available for a forwarded message.", "not_authorized");
  }
  const tool = toolRegistry[call.name];
  const ownership = toolOwnership(call.name);
  if (!tool || !ownership) {
    return { operation: call.name, content: `Unknown tool: ${call.name}`, status: "declined", outcomes: [{ state: "declined" }], isError: true };
  }
  if (ownership.owner === "email" && !validArguments(call.input, tool.definition.inputSchema as JsonSchema)) {
    return deny("Invalid email operation parameters.", "not_authorized");
  }
  // Under another agent's request, only a tool that is itself open to other agents runs.
  const decision = authorize(ctx.grant, {
    effect: ownership.effect,
    tool: call.name,
    remoteExposed: ownership.remoteExposed,
  });
  if (!decision.ok) {
    ctx.refused += 1;
    console.log(
      `agent dispatch: refused agent=${ownership.owner} capability=${call.name} source=${ctx.grant?.source ?? "none"}`,
    );
    return deny(`Not done: ${decision.reason}`, "not_authorized");
  }
  if (["send_email", "draft_new_email", "draft_mom", "draft_reply", "confirm_send_pending_draft"].includes(call.name) && repliedToSentEmail(ctx.grant?.confirmation ?? turn.confirmation)) {
    return deny("That email has already been sent. Ask for a fresh instruction before composing another email.", "not_authorized");
  }
  if (ctx.emailTurn.uncertain && ownership.effect !== "read") {
    // The earlier write is the uncertain one. This call attempted nothing.
    return deny("An earlier write in this turn is unconfirmed, so this one was not attempted. Use read-only tools to check what happened.",
      "write_blocked", TURN_WRITE_BLOCKED);
  }

  const repeatable = ownership.effect === "read";
  const failed = ctx.emailFailures.get(key);
  if (failed) return failed;
  // A write is never run twice in a turn. A read is, unless this answer is a
  // fallback for a provider that already ran the same call.
  const prior = ctx.doneCalls.get(key);
  if (prior !== undefined && (!repeatable || ctx.suppressRepeat)) {
    ctx.trace.push({ tool: call.name, owner: ownership.owner, ok: true, reused: true, ms: 0 });
    console.log(
      `agent dispatch: duplicate skipped agent=${ownership.owner} capability=${call.name} fallback=${ctx.suppressRepeat}`,
    );
    // A reused read he asked to see still shows its records, attributed to the read that
    // ran, in the foreground and in delegated workflow reporting.
    const reused: ExecutionRecord = {
      operation: call.name, content: prior.content, status: prior.status, outcomes: prior.outcomes,
      ...presentedRead(call.name, ownership, turn, prior, prior.executionId ?? null),
    };
    if (repeatable && reused.report) noteWorkflowToolRun(ctx, { tool: call.name, ok: true, ...reused });
    return reused;
  }

  // The same write started twice in one step (parallel calls): the second waits
  // for the first and gets its result instead of doing it again.
  const running = ctx.inflight.get(key);
  if (running && (!repeatable || ctx.suppressRepeat)) {
    const first = await running;
    ctx.trace.push({ tool: call.name, owner: ownership.owner, ok: satisfied(first.status), reused: true, ms: 0 });
    console.log(`agent dispatch: duplicate joined agent=${ownership.owner} capability=${call.name}`);
    // The first call reports its own effects and views; a joined read he asked to see
    // shows the same records (deduplicated by content), never a second effect.
    const joined: ExecutionRecord = { ...first, emailOutcomes: undefined, ownerQuestions: undefined, ownerViews: undefined, report: undefined,
      ...(repeatable ? presentedRead(call.name, ownership, turn, { content: first.content, status: first.status }, first.executionId ?? null) : {}) };
    if (repeatable && joined.report) noteWorkflowToolRun(ctx, { tool: call.name, ok: satisfied(joined.status), ...joined });
    return joined;
  }
  const operationId = beginExecution();
  const execution = captureDiscard(operationId, () => runCall(call, input, key, repeatable, fresh, retryOf, operationId, ownership, turn, ctx));
  ctx.inflight.set(key, execution);
  try {
    return await execution;
  } finally {
    ctx.inflight.delete(key);
  }
}

async function runCall(
  call: ToolCall,
  input: unknown,
  key: string,
  repeatable: boolean,
  fresh: boolean,
  retryOf: string | undefined,
  operationId: string,
  ownership: NonNullable<ReturnType<typeof toolOwnership>>,
  turn: ToolTurn,
  ctx: TurnContext,
): Promise<ExecutionRecord> {
  const tool = toolRegistry[call.name]!;
  // The shared cache, behind every check above: only a caller allowed this tool
  // under its own grant ever sees a cached result for it. Whether he wants the current
  // state rather than a cached copy is the model's reading, passed as `fresh`.
  const cacheable = repeatable && isCacheable(call.name, input);
  const wantsFresh = fresh;
  if (cacheable && wantsFresh) {
    cacheBypassed(call.name, ctx.actor);
  } else if (cacheable) {
    const hit = cacheGet(call.name, input, ctx.actor);
    if (hit) {
      // Only a completed read is ever cached.
      ctx.doneCalls.set(key, { content: hit.result, status: "completed", outcomes: [], executionId: operationId });
      ctx.cacheHits += 1;
      ctx.trace.push({ tool: call.name, owner: ownership.owner, ok: true, cached: true, ms: 0 });
      // A cached read he asked to see is rendered exactly as a fresh one, here and in
      // delegated workflow reporting.
      const cached: ExecutionRecord = { operation: call.name, content: hit.result, status: "completed", outcomes: [] };
      Object.assign(cached, presentedRead(call.name, ownership, turn, cached, operationId));
      noteWorkflowToolRun(ctx, { tool: call.name, ok: true, ...cached });
      console.log(`agent dispatch: cache hit actor=${ctx.actor} capability=${call.name} key=${hit.cacheKey}`);
      return cached;
    }
  }
  const askChat = turn.confirmation?.chatId ?? ctx.chatId;
  const askMark = cacheable ? contactQuestionMark(askChat) : 0;

  let taskId: string | undefined;
  if (!ctx.skipRecord) {
    try {
      ensureWorkflow(ctx);
      taskId = beginInlineTask({
        workflowId: ctx.workflowId!,
        correlationId: ctx.correlationId!,
        parentTaskId: ctx.parentTaskId,
        agentId: ownership.owner,
        capability: call.name,
        input,
        authRef: ctx.grant?.ref,
        depth: ctx.depth,
        leaseOwner: WORKER_ID,
        leaseMs: INLINE_LEASE_MS,
      });
    } catch (error) {
      // The record is for the audit trail. Losing it must not lose the answer.
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`agent dispatch: record failed (${errorType}).`);
    }
  }

  // A slot in the global scheduler; queued, not refused, when tools are busy.
  trace("tool.queue");
  const slot = await acquire("tools");
  trace("tool.start");
  const startedAt = Date.now();
  let outcome: ExecutionRecord;
  const tracksRecovery = hasEmailRecovery(call.name);
  const observation: EmailToolObservation = { writes: [], recoveryTool: tracksRecovery ? call.name : undefined };
  let stubbed = false;
  /** What the tool itself stated with a line of its own, for the recovery step below. */
  let statedBySelf: ExecutionStatus | undefined;
  /** What the call stated before it ended, returned or threw. */
  let stated: StatedCall = { outcomes: [] };
  // A test stand-in that throws is simulating a crash, not a tool error: it is
  // recorded like any failure and then thrown on, as it always was.
  let crash: { error: unknown } | undefined;
  const contract = contractOf(ownership);
  const turnConfirmation = turn.confirmation ?? ctx.grant?.confirmation;
  const identity = {
    operation: call.name, agent: ownership.owner, effect: ownership.effect,
    ...(ctx.grant ? { authority: ctx.grant.source } : {}),
    origin: turnConfirmation ? `telegram:${turnConfirmation.chatId}:${turnConfirmation.messageId}` : ctx.correlationId ?? currentCorrelation() ?? null,
  };
  try {
    // The test seam stands in for the handler only: every check above still ran.
    let intercepted: string | undefined;
    // Whatever the caller said, the own-turn mark comes from the turn context.
    checkExecution();
    const handlerTurn: ToolTurn = { ...turn, ownTurn: isOwnChatTurn(ctx, turn.confirmation) };
    try {
      intercepted = toolInterceptor?.(call, handlerTurn);
      stubbed = intercepted !== undefined;
    } catch (error) {
      crash = { error };
      throw error;
    }
    // Effects recorded while the handler runs carry this call's execution identity
    // (provenance.ts). Presentation only: nothing here changes what the tool does.
    const execution: ExecutionRef = { executionId: operationId, operation: call.name, resource: null, source: "tool", origin: identity.origin };
    const body = intercepted !== undefined ? undefined : await runStatedBody(async () =>
      withExecutionScope(execution, () => withEmailTurn(ctx.emailTurn, () =>
        observeEmailTool(observation, () => {
          if (!repeatable && ctx.emailTurn.uncertain) {
            throw new EmailOperationError("An earlier write in this turn is unconfirmed, so this one was not attempted. Use read-only tools to check what happened.",
              "write_blocked", {}, TURN_WRITE_BLOCKED);
          }
          return tool.handler(input, handlerTurn);
        }),
      )),
    );
    stated = body?.stated ?? stated;
    const confirmation = completedLines(stated.outcomes);
    /** A step after the committed change that threw. */
    let laterStep: Outcome | undefined;
    let content: string;
    if (body && "error" in body) {
      // What the call committed, or left in doubt, outlives what fails after it. An email
      // failure keeps its own path (the journal and recovery), with the line still shown.
      const emailFailed = Boolean(observation.failure) || body.error instanceof EmailOperationError;
      const inDoubt = stated.outcomes.some(item => item.state === "uncertain");
      if (emailFailed || !(confirmation || inDoubt)) {
        if (confirmation) withEmailTurn(ctx.emailTurn, () => noteConfirmation(ctx.emailTurn, confirmation, execution));
        throw body.error;
      }
      const errorType = body.error instanceof Error ? body.error.name : "UnknownError";
      console.error(`agent dispatch: capability=${call.name} failed after stating its outcome (${errorType}).`);
      // The committed change stands; the step after it is recorded as what it was.
      laterStep = { state: thrownState(body.error, stated) };
      content = confirmation
        ? `${confirmation}\nThat is saved. A later step then failed, such as sending a message or card. Do not repeat the change.`
        : "The outcome is unconfirmed and a later step failed too. Do not repeat it; say only what is recorded.";
      if (confirmation) {
        // The failed step is reported on its own: it is not a failure of the change.
        withEmailTurn(ctx.emailTurn, () =>
          noteEmailNotice("A change was saved, but a step after it failed, such as sending a message or card."));
      }
    } else {
      content = body ? body.value : intercepted!;
    }
    // Only an outcome with its own line can stand in for a recovery notice.
    if (stated.outcomes.some(item => item.line)) statedBySelf = outcomeStatus(stated.outcomes);
    // The status is combine() over what the call stated where it happened and, for an email
    // write, what its journal recorded: never read from a normal return.
    const outcomes = [
      ...stated.outcomes,
      ...(contract !== "read" ? journalOutcomes(observation, stated.outcomes.length > 0) : []),
      ...(laterStep ? [laterStep] : []),
    ];
    // Nothing stated (combine rule 1) is itself recorded, so the status is always combine()
    // over the record's own outcomes.
    if (outcomeStatus(outcomes) === undefined) outcomes.push({ state: statedNothing(call.name, contract, content) });
    outcome = { ...identity, content, outcomes, status: outcomeStatus(outcomes)! };
    if (stated.withdrawn?.length && satisfied(outcome.status)) outcome.withdrawn = stated.withdrawn;
    if (!outcome.isError) {
      notePresentedFromTool(call.name, outcome.content, turn.confirmation?.chatId ?? ctx.chatId);
    }
  } catch (error) {
    if (call.name === "discard_pending_draft") noteDiscardException();
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof EmailOperationError && !observation.failure) observation.failure = error;
    // What the call stated, and what its journal recorded, before it threw stay on record
    // beside what the error establishes (thrownState).
    const noted = observation.failure !== error ? observation.failure : undefined;
    const outcomes: Outcome[] = [
      ...stated.outcomes,
      ...(contract !== "read" ? journalOutcomes({ ...observation, failure: noted }, true) : []),
      { state: thrownState(error, stated) },
    ];
    if (crash) outcomes[outcomes.length - 1] = { state: "failed" };
    outcome = { ...identity, content: `Tool failed: ${message}`, outcomes, status: outcomeStatus(outcomes)!, isError: true };
  } finally {
    trace("tool.settle");
    slot.release();
  }
  if (observation.writes.length) outcome.emailOutcomes = observation.writes;
  // A question or a view rides with the call that produced it; presentation decides. The
  // candidates a choice offers are held on the journal from the moment they were offered
  // (email_outcomes.holdForOwnerChoice): a later call on one of them is held, not run.
  if (observation.questions?.length && !satisfied(outcome.status)) outcome.ownerQuestions = observation.questions;
  // A view and a note are captured with the call whatever it ends as; presentation decides.
  if (observation.views?.length) outcome.ownerViews = observation.views;
  if (observation.notes?.length) outcome.notes = observation.notes;
  // A read of his own records he asked to see beside changes: the records as the tool
  // formatted them, bounded, attributed to the read. Never a receipt.
  Object.assign(outcome, presentedRead(call.name, ownership, turn, outcome, operationId));
  if (observation.failure?.reason === "write_unconfirmed" && outcome.status !== "uncertain") {
    outcome.outcomes = [...outcome.outcomes, { state: "uncertain" }];
    outcome.status = "uncertain";
  }
  if (outcome.status === "uncertain") ctx.emailTurn.uncertain = true;
  /** Settled so that an identical call is answered with this record, never run again. */
  const ok = settledForReuse(outcome.status);
  /** The earlier email execution this call's validated retry_of resolved: the same target,
   *  or an untargeted refusal it corrects (email_recovery). */
  let emailResolved: string | undefined;
  if (tracksRecovery && !stubbed) {
    const target = executionTargetFromInput(call.name, input, observation.target);
    rememberEmailExecution(ctx.emailTurn, operationId, target);
    // Legacy negative diagnostics can still supply recovery guidance, but presentation
    // text cannot reclassify what is already on record: an acknowledged effect, or a
    // pending card or setting, a no-op or a refusal the tool stated itself (its own line
    // says it). A failure the call observed or threw is still classified.
    const settledByTool = !outcome.isError && !observation.failure && statedBySelf !== undefined &&
      (statedBySelf === "pending_approval" || statedBySelf === "unchanged" || statedBySelf === "declined");
    const recovery = settledByTool || (ok && observation.writes.length && !observation.failure)
      ? undefined
      : emailRecoveryFor(call.name, input, turn, outcome.content, observation.failure, outcome.isError, target.resolved);
    // A later step can throw after the producer already recorded Gmail's
    // message ID. Only the current call's delivery receipt can establish this.
    if (recovery && outcome.isError && (call.name === "send_email" || call.name === "confirm_send_pending_draft")
        && observation.writes.some(write => write.id.startsWith("send:"))) {
      recovery.userMessage = "A later step failed after Gmail accepted the email.";
    }
    // Recovery identity is the allocated execution id; argument dedupe stays separate.
    outcome.executionId = operationId;
    if (recovery) {
      outcome.emailRecovery = recovery;
      outcome.emailRecoveryUpdate = { operation: operationId, recovery };
      recordEmailRecovery(ctx.emailTurn, outcome.emailRecoveryUpdate);
      if (recovery.terminal || observation.writes.length > 0) {
        ctx.emailFailures.set(key, { ...outcome, emailOutcomes: undefined });
      }
    } else if (ok && observation.writes.length > 0) {
      outcome.emailRecoveryUpdate = { operation: operationId, acknowledged: true };
      recordEmailRecovery(ctx.emailTurn, outcome.emailRecoveryUpdate);
      // Clear a prior failure only when retry_of names it and the link is validated: the
      // same tool and resolved target, or an untargeted refusal this write corrects. Without
      // retry_of, or when the link does not hold, the earlier failure stays on record.
      if (retryOf) {
        emailResolved = clearLinkedRecoverableFailure(ctx.emailTurn, retryOf, target) ??
          linkedUntargetedRefusal(ctx, retryOf, call.name, turn.iteration, target);
        if (!emailResolved) console.log(`agent dispatch: retry_of not linked capability=${call.name} reason=email target or recovery`);
      }
    }
  }
  // Which earlier calls this one resolved, from execution records only: never because the
  // same tool succeeded later. Email writes are resolved only by their own validated retry_of
  // (the same target, or an untargeted refusal it corrects); never by tool name alone.
  const execution = toolExecution(operationId, call.name, key, input, outcome.status);
  // Refused on its arguments before it reached any target: nothing was written or is in
  // doubt. Only a later call naming it with retry_of, and validated, may resolve it.
  if (tracksRecovery && !stubbed && outcome.isError && outcome.emailRecovery && !outcome.emailRecovery.read_only &&
      outcome.emailRecovery.reason !== "not_authorized" && !observation.failure && !observation.target &&
      observation.writes.length === 0 && !ctx.emailTurn.uncertain) {
    execution.untargeted = untargetedRefusal(input, turn.iteration);
  }
  const executions = ctx.executions ??= new Map();
  let resolves: string[] = [];
  if (tracksRecovery) {
    if (emailResolved) {
      markExecutionResolved(executions, emailResolved, operationId);
      resolves = [emailResolved];
    }
  } else {
    outcome.executionId = operationId;
    const linked = resolveEarlierExecutions(executions, execution, retryOf);
    resolves = linked.resolves;
    if (linked.rejected) console.log(`agent dispatch: retry_of not linked capability=${call.name} reason=${linked.rejected}`);
  }
  executions.set(operationId, execution);
  if (resolves.length > 0) {
    outcome.resolves = resolves;
    console.log(`agent dispatch: capability=${call.name} resolved ${resolves.length} earlier execution(s)`);
  }
  const ms = Date.now() - startedAt;
  if (ok) {
    ctx.doneCalls.set(key, { content: outcome.content, status: outcome.status, outcomes: outcome.outcomes, executionId: operationId });
    if (!repeatable) {
      ctx.doneWrites.set(key, { content: outcome.content, status: outcome.status });
      // Something changed: this agent's cached reads may no longer be true.
      invalidateOwner(ownership.owner);
    }
  }
  // A read that asked Vishnu "which one?" opened a question; its answer isn't a reusable result.
  if (outcome.status === "completed" && cacheable && !contactQuestionAsked(askChat, askMark)) {
    try {
      cachePut(call.name, input, outcome.content, ctx.actor);
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`agent dispatch: cache write failed (${errorType}).`);
    }
  }
  ctx.trace.push({ tool: call.name, owner: ownership.owner, ok, ...(outcome.status === "uncertain" ? { uncertain: true } : {}), ms });
  noteWorkflowToolRun(ctx, { tool: call.name, ok, ...outcome });
  if (taskId) {
    try {
      const failed = outcome.isError || (ownership.owner === "email" && !ok);
      endInlineTask(taskId, {
        state: failed ? "failed" : "completed",
        preview: outcome.content.slice(0, PREVIEW_CHARS),
        ...(failed
          ? {
              error: {
                code: "failed" as const,
                message: outcome.content.slice(0, PREVIEW_CHARS),
                retryable: false,
                uncertain: outcome.status === "uncertain",
              },
            }
          : {}),
      });
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`agent dispatch: record failed (${errorType}).`);
    }
  }
  console.log(
    `agent dispatch: actor=${ctx.actor} agent=${ownership.owner} capability=${call.name} ok=${ok} ms=${ms}`,
  );
  if (crash) {
    throw crash.error;
  }
  return outcome;
}
