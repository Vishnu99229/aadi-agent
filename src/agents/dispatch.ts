import { beginDiscard, checkpointDiscard, discardTurnOrigin, noteDiscardException } from "../discard_evidence.js";
import { repliedToSentEmail } from "../sent_email_reference.js";
import { checkExecution, executionBudget } from "../execution_budget.js";
import { observeExternalWrites, type ExternalWrites } from "../lifecycle.js";
import { asOneChange, checkStopped, SpokeAgain, spokeFirst, TurnStopped, turnStopped, untilStopped } from "../turn_stop.js";
import { currentCorrelation, trace } from "../execution_trace.js";
import { withExecutionScope, type ExecutionRef } from "../provenance.js";
import type { ToolCall } from "../llm.js";
import { legacyToolStatus, runToolCall, toolSucceeded, type ToolStatus } from "../receipt.js";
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
  currentEmailTurn, EmailOperationError, newEmailTurn, observeEmailTool, withEmailTurn,
  type EmailExecutionTarget, type EmailOutcome, type EmailToolObservation, type EmailTurnOutcomes,
} from "../email_outcomes.js";
import { assertTestSeam } from "../test_seam.js";
import { tools as toolRegistry, type ToolTurn } from "../tools/index.js";
import { readsOnce } from "../documents.js";
import { authorize, type AuthGrant } from "./auth.js";
import { mailboxLimit, toolOwnership, type Mailbox } from "./registry.js";
import {
  beginInlineTask,
  closeInlineWorkflow,
  endInlineTask,
  getTask,
  inlineEnding,
  listWorkflowToolCalls,
  openInlineWorkflow,
  parseTaskResult,
  resolvedExecutions,
  type InlineEnding,
  type WorkflowOrigin,
} from "./store.js";
import { noteTaskChange } from "./task_changes.js";
import { changesNothing, currentTaskRules, NO_CHANGES_MESSAGE, NO_RULES, withTaskRules } from "./task_scope.js";
import { CORE_OWNER } from "./types.js";
import { cacheBypassed, cacheGet, cachePut, invalidateOwner, isCacheable } from "./cache.js";
import { contactQuestionAsked, contactQuestionMark } from "../contact_questions.js";
import { notePresentedFromTool } from "../referents.js";
import { acquire, type Slot } from "../governor.js";
import {
  allocateExecutionId,
  markExecutionResolved,
  resolveEarlierExecutions,
  toolExecution,
  type ToolExecution,
} from "../tool_executions.js";
import { isSilentTool } from "../turn_outcomes.js";
import { OWNER_NAME } from "../profile.js";

/**
 * The single route from a model's tool call to a tool handler. Whoever asks
 * (Aadi's loop, or a specialist's), the call is checked against the caller's
 * allowlist and the turn's grant, handed to the agent that owns the tool, and
 * recorded as a delegated task.
 */
export const WORKER_ID = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
const INLINE_LEASE_MS = 10 * 60 * 1000;
const PREVIEW_CHARS = 200;

export interface ToolOutcome {
  content: string;
  /** How the call ended, as the tool or this dispatcher recorded it (F05). Authoritative
   *  for de-duplication, caching, receipts and outcome lines; never read from content. */
  status: ToolStatus;
  /** What the owner is shown for a change this call completed, recorded by the tool from its
   *  own write (confirmAction). Only on an ok status: never for a card awaiting his tap. */
  confirmation?: string;
  /** Confirmations of earlier calls this turn that this call undid (withdrawConfirmation). Only on an ok status. */
  withdrawn?: string[];
  /** The records the confirmation is about, when the tool named them. Provenance only. */
  confirmationResources?: string[];
  isError?: boolean;
  /**
   * Turn-wide execution identity of this call (not the provider tool-call id): every
   * dispatched call that ran or was refused here has one. Email recoveries are keyed by it.
   */
  executionId?: string;
  /**
   * Earlier executions of this turn that this completed call resolved: the same operation
   * on the same target, established by the dispatcher (an identical re-run, or a validated
   * retry_of link). For an email write the link may also name an earlier call of the same
   * tool refused on its arguments before it reached any target, which this call corrects on
   * a later step with every identifier the refused call carried agreeing
   * (email_recovery.correctsRefusal). Only on an ok status. Never inferred from the tool
   * name alone, and never without retry_of naming the earlier call.
   */
  resolves?: string[];
  /** Refused only because an earlier change for the same request may have gone through (heldBack). */
  held?: true;
  /** Not run because he spoke again on the call first. Nothing failed: the model reads his words and decides. */
  forHisWords?: true;
  emailRecovery?: EmailRecovery;
  emailRecoveryUpdate?: EmailRecoveryUpdate;
  emailOutcomes?: readonly EmailOutcome[];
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
export interface WorkflowToolRun extends ToolOutcome {
  taskId?: string;
  tool: string;
  ok: boolean;
  /** Committed by the capability named in `tool` itself, not through a tool call. */
  direct?: true;
}

/**
 * Whether a call changed something or may have, from its own record: a write that went
 * through, one whose outcome is unknown, or an external one that threw part-way (the same
 * rule as its task record's `uncertain`). An email write that did not finish is in doubt
 * only when its recovery says so. A reaction doesn't count: repeating it does no harm.
 */
export function mayHaveChanged(run: Pick<WorkflowToolRun, "tool" | "status" | "isError" | "emailRecovery" | "direct">): boolean {
  if (run.direct) return true;
  const effect = toolOwnership(run.tool)?.effect;
  if (!effect || effect === "read" || isSilentTool(run.tool)) return false;
  if (run.emailRecovery) return run.emailRecovery.read_only;
  return toolSucceeded(run.status) || run.status === "uncertain" ||
    (run.status === "failed" && run.isError === true && effect === "external");
}

/** Puts what a call changed, or may have, on a turn's record, and whether its own line or card shows it. */
export function recordChange(journal: EmailTurnOutcomes, run: Omit<WorkflowToolRun, "ok" | "content">): void {
  if (!mayHaveChanged(run)) return;
  journal.changed.add(run.tool);
  const shown = run.confirmation !== undefined || run.status === "awaiting_approval" ||
    run.emailRecovery !== undefined || run.emailOutcomes?.some((outcome) => !outcome.unshown);
  if (!shown) journal.changesNotShown.add(run.tool);
}

/** A change a capability committed itself, recorded as it happens, before any later step can fail. */
export function recordDirectChange(ctx: TurnContext, capability: string): void {
  noteTaskChange(ctx.parentTaskId, false);
  const run: WorkflowToolRun = { tool: capability, ok: true, status: "ok", content: "", direct: true };
  recordChange(ctx.emailTurn, run);
  noteWorkflowToolRun(ctx, run);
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
  // A long read never crowds out a change: that one is kept however many calls came before it.
  if (runs.length < MAX_RUNS_PER_WORKFLOW || mayHaveChanged(run)) {
    runs.push({ ...run, taskId: parentTaskId });
  }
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

/**
 * What was already done for one message of his, or is being done right now, by the same key as
 * the per-turn guard: two agents of one job, two jobs of one message, Aadi itself after a job, or
 * a step that starts over after his answer, don't make the identical change twice. `unsettled` are
 * the writes that were started and aren't known to have done nothing: put there before each one
 * runs and taken out only by a known outcome. In memory, and for a job read back from its calls'
 * records after a restart.
 */
interface JobWrites {
  done: Map<string, DoneWrite>;
  inflight: Map<string, Promise<ToolOutcome>>;
  /** By execution id. */
  unsettled: Map<string, UnsettledWrite>;
}

interface DoneWrite {
  tool: string;
  content: string;
  status: ToolStatus;
  workflowId?: string;
  /** The step it was done in. Aadi's own has none. */
  taskId?: string;
}

interface UnsettledWrite {
  tool: string;
  key: string;
  /** The step it ran in, and that step's job. Aadi's own has none. */
  taskId?: string;
  workflowId?: string;
  /** The message of his it was made for (messageKey), when this process knows it. */
  request?: string;
  /** running: not back yet. unknown: it may have gone through. threw: it broke off with nothing
   *  sent outside, maybe part-way in Aadi's own records, where only the identical call would repeat it. */
  state: "running" | "unknown" | "threw";
}
const jobWrites = new Map<string, JobWrites>();

function noWrites(): JobWrites {
  return { done: new Map(), inflight: new Map(), unsettled: new Map() };
}

/** The writes of a job this process has no memory of, from the records of its calls. */
function writesOnRecord(workflowId: string): JobWrites {
  const writes = noWrites();
  const rows = listWorkflowToolCalls(workflowId);
  const resolved = resolvedExecutions(rows);
  for (const row of rows) {
    const tool = row.capability;
    const effect = toolOwnership(tool)?.effect ?? "external";
    if (changesNothing(tool, effect)) continue;
    let key: string | undefined;
    try {
      key = stableKey(tool, JSON.parse(row.input_json));
    } catch {
      // Kept cut short: which exact call it was isn't known, so it counts as unknown below.
    }
    // How it ended as it was recorded, never read from its text. With no such record, unknown.
    const ended = inlineEnding(row);
    const executionId = ended?.execution ?? row.task_id;
    if (ended?.change === "none" || resolved.has(executionId)) continue;
    const taskId = row.parent_task_id ?? undefined;
    if (ended?.change === "done" && key !== undefined) {
      writes.done.set(key, { tool, content: parseTaskResult(row)?.text ?? "", status: ended.status, workflowId, taskId });
    } else {
      const threw = ended?.change === "threw" && key !== undefined;
      writes.unsettled.set(executionId, { tool, key: key ?? "", taskId, workflowId, state: threw ? "threw" : "unknown" });
    }
  }
  return writes;
}

/** The message a run works for, when it is his own. */
function messageKey(grant: AuthGrant | undefined): string | undefined {
  if (grant?.source === "voice_call" && grant.voice) return `message:voice:${-grant.voice.updateId}`;
  const from = grant?.source === "owner_chat" ? grant.confirmation : undefined;
  return from ? `message:${from.chatId}:${from.messageId}` : undefined;
}

/** Looked up at each use, never held across a wait: two records can become one meanwhile. A run
 *  that is neither in a job nor on his own message keeps a record of its own. */
function jobWritesFor(ctx: TurnContext): JobWrites {
  const job = ctx.parentTaskId ? ctx.workflowId : undefined;
  if (!job && !isOwnChatTurn(ctx, ctx.grant?.confirmation) && !isOwnCallTurn(ctx)) return ctx.ownWrites ??= noWrites();
  // A second job Aadi starts for the same message, to recover a step, shares the first one's
  // record, and so does Aadi's own turn on that message.
  const message = messageKey(ctx.grant);
  const keys = [job, message].filter((key): key is string => key !== undefined);
  const shared = message ? jobWrites.get(message) : undefined;
  const [writes = noWrites(), ...others] = new Set([
    ...(job ? [jobWrites.get(job) ?? writesOnRecord(job)] : []),
    ...(shared ? [shared] : []),
  ]);
  for (const other of others) {
    for (const [key, write] of other.done) writes.done.set(key, write);
    for (const [key, execution] of other.inflight) writes.inflight.set(key, execution);
    for (const [id, write] of other.unsettled) writes.unsettled.set(id, write);
    for (const [key, value] of jobWrites) if (value === other) jobWrites.set(key, writes);
  }
  for (const key of keys) {
    if (jobWrites.has(key)) continue;
    if (jobWrites.size >= 2 * MAX_TRACKED_WORKFLOWS) {
      jobWrites.delete(jobWrites.keys().next().value!);
    }
    jobWrites.set(key, writes);
  }
  return writes;
}

/** Aadi's own turn is held to what the jobs of its message did. Its own calls have the turn's guard. */
function fromAnotherRun(write: Pick<DoneWrite, "taskId">, ctx: TurnContext): boolean {
  return ctx.parentTaskId !== undefined || write.taskId !== undefined;
}

/**
 * Whether a write was made for the request this run works on: the same message of his, or the same
 * job. His next message is a request of its own, so what Aadi or a new job does for that one isn't
 * held back by an older one. A job that goes on with his answer still is: its goal was given before
 * the doubt, and an answer to its question doesn't say that he wants the change made again.
 */
function sameRequest(executionId: string, write: UnsettledWrite, ctx: TurnContext): boolean {
  if (ctx.executions?.has(executionId)) return true;
  const message = messageKey(ctx.grant);
  return (message !== undefined && write.request === message) ||
    (ctx.parentTaskId !== undefined && write.workflowId !== undefined && write.workflowId === ctx.workflowId);
}

/** One still running is no doubt while its own step waits for it. Once that step is over, nobody does. */
function mayHaveGoneThrough(write: UnsettledWrite): boolean {
  return write.state === "unknown" ||
    (write.state === "running" && write.taskId !== undefined && getTask(write.taskId)?.state !== "working");
}

/** The changes made for this request with one agent's tools, by any of its runs, that may have gone through. */
function openDoubts(ctx: TurnContext, owner: string): UnsettledWrite[] {
  return [...jobWritesFor(ctx).unsettled]
    .filter(([id, write]) => mayHaveGoneThrough(write) && sameRequest(id, write, ctx) && toolOwnership(write.tool)?.owner === owner)
    .map(([, write]) => write);
}

/**
 * Whether this change could repeat or cut across one that may have gone through. For the rest of
 * the request it is then not made, whatever a look shows: only he can say that it should be tried
 * again. The same change under other words or with another tool can't be told apart by code, so it
 * covers all that the same agent changes outside Aadi or prepares for that. Aadi's own records are
 * held back only from the tool in doubt. A change to them that broke off part-way in another run
 * holds back only the identical call. A definite failure leaves nothing here (runCall).
 */
function heldBack(ctx: TurnContext, tool: string, ownership: NonNullable<ReturnType<typeof toolOwnership>>, key: string): boolean {
  if (changesNothing(tool, ownership.effect)) return false;
  return openDoubts(ctx, ownership.owner).some((doubt) => doubt.tool === tool || ownership.effect !== "write") ||
    [...jobWritesFor(ctx).unsettled].some(([id, write]) => write.state === "threw" && write.key === key &&
      fromAnotherRun(write, ctx) && !ctx.executions?.has(id) && sameRequest(id, write, ctx));
}

/** What was changed for the same message outside this job, for an agent that starts work on it. */
export function changesElsewhere(grant: AuthGrant | undefined, workflowId: string): string[] {
  const key = messageKey(grant);
  const writes = key ? jobWrites.get(key) : undefined;
  if (!writes) return [];
  const own = (taskId: string | undefined): boolean => taskId !== undefined && getTask(taskId)?.workflow_id === workflowId;
  return [
    ...[...writes.done.values()].filter((write) => write.workflowId !== workflowId)
      .map((write) => `- ${write.tool}: ${write.content.slice(0, PREVIEW_CHARS)}`),
    ...[...writes.unsettled.values()].filter((write) => write.request === key && !own(write.taskId))
      .map((write) => `- ${write.tool}: started, but not known to have gone through`),
  ];
}

const ALREADY_DONE_IN_JOB = "\n\nThis was already done in this job, so it was not done a second time.";

/** What is left to do about a change that may have gone through, for the model to act on and put in its own words. */
function lookAndReport(ctx: TurnContext): string {
  return `Look with a read-only tool at what is there now, and say what you found. Whether to try again is ${OWNER_NAME}'s to decide: ${ctx.parentTaskId
    ? "this job can't, but Aadi can once he asks for it after hearing that."
    : "ask him if it is still needed, and do it once he says so in a new message."}`;
}

/** Added to a result whose change may have gone through. */
function unconfirmedNote(ctx: TurnContext): string {
  return `\n\nIt isn't known whether this went through, so nothing more is changed there for this request. ${lookAndReport(ctx)}`;
}

function heldBackMessage(ctx: TurnContext): string {
  return `Not done: an earlier change there for this same request may have gone through, so nothing more is changed there for it. ${lookAndReport(ctx)}`;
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
  /** He asked for no changes in this message: from here on the turn only reads. */
  noChanges?: boolean;
  /** What was changed and isn't settled, for a run outside any job or message of his (jobWritesFor). */
  ownWrites?: JobWrites;
  /** Results of writes already done this turn, so a repeated call can't do it twice. */
  doneWrites: Map<string, { content: string; status: ToolStatus }>;
  /** Every successful call this turn, so a provider fallback can be handed the same result. */
  doneCalls: Map<string, { content: string; status: ToolStatus }>;
  /** The model answering this step is a fallback. An identical call is not run again. */
  suppressRepeat: boolean;
  /** One entry per call, in order: what ran and who ran it. */
  trace: Array<{ tool: string; owner: string; ok: boolean; reused?: boolean; cached?: boolean; ms: number }>;
  /** Calls refused because the turn's grant doesn't allow them. */
  refused: number;
  /** Calls answered from the shared result cache. */
  cacheHits: number;
  /** Calls running right now, so an identical write started alongside waits for it. */
  inflight: Map<string, Promise<ToolOutcome>>;
  emailFailures: Map<string, ToolOutcome>;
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

/** Aadi's own turn on a phone call: it shares its record of writes with the jobs it starts. */
function isOwnCallTurn(ctx: Pick<TurnContext, "origin" | "depth" | "grant">): boolean {
  return ctx.origin === "chat" && (ctx.depth ?? 0) === 0 && ctx.grant?.source === "voice_call";
}

/** A job's step carried out on his own live message, by one of Aadi's own agents: for what
 *  needs his message but not the chat turn itself (memories, a build card). */
function isForOwner(ctx: TurnContext, confirmation: ToolTurn["confirmation"]): boolean {
  return ctx.parentTaskId !== undefined && ctx.grant?.source === "owner_chat" && confirmation !== undefined;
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

/** Whether a tool can reach either of his mailboxes or calendars, by its own arguments. */
function takesMailbox(tool: string): boolean {
  const properties = toolRegistry[tool]?.definition.inputSchema.properties as Record<string, { enum?: unknown }> | undefined;
  const accounts = properties?.account?.enum;
  return Array.isArray(accounts) && accounts.includes("personal") && accounts.includes("work");
}

/**
 * A call as an agent held to one mailbox may make it: that mailbox is set here, whatever the
 * model gave, so a search, an email or thread opened by id, a batch and the next page of an
 * earlier search all stay in it. One that names the other mailbox is refused.
 */
function withinMailbox(mailbox: Mailbox | undefined, tool: string, input: unknown): { input: unknown } | { refused: string } {
  if (!mailbox || !takesMailbox(tool)) return { input };
  const asked = isRecord(input) ? input.account : undefined;
  if (typeof asked === "string" && asked.trim() && asked.trim().toLowerCase() !== mailbox) {
    return { refused: `Not done: you may only read the ${mailbox} mailbox. Work from that, and name what would need the other one.` };
  }
  return { input: { ...(isRecord(input) ? input : {}), account: mailbox } };
}

/** The answer to a call made after he pressed Stop. */
export const STOPPED_BEFORE_START = `Not run: ${OWNER_NAME} pressed Stop before this started, so nothing was done.`;
/** The answer to a change he spoke again before, on a live call. */
export const HELD_FOR_HIS_WORDS =
  `Not run yet: ${OWNER_NAME} has just said something more, and it comes after these results. Read it first. Then make this call again, if it is still what he wants.`;

function notRun(): ToolOutcome {
  return spokeFirst()
    ? { content: HELD_FOR_HIS_WORDS, status: "refused", isError: true, forHisWords: true }
    : { content: STOPPED_BEFORE_START, status: "refused", isError: true };
}

export async function dispatchTool(
  call: ToolCall,
  turn: ToolTurn,
  ctx: TurnContext,
): Promise<ToolOutcome> {
  executionBudget()?.check();
  if (turnStopped()) return notRun();
  ctx.emailTurn.calls += 1;
  // `fresh` / `retry_of` are dispatcher-only; the tool never sees them.
  const fresh = isRecord(call.input) && call.input.fresh === true;
  const retryOf = retryOfFromInput(call.input);
  const given = isRecord(call.input) && ("fresh" in call.input || "retry_of" in call.input)
    ? withoutDispatchControls(call.input)
    : call.input;
  const held = withinMailbox(mailboxLimit(ctx.actor), call.name, given);
  const input = "input" in held ? held.input : given;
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
  const deny = (content: string, reason: "not_authorized" | "write_unconfirmed", ownerText?: string, held = false): ToolOutcome => {
    const operationId = beginExecution();
    if (call.name === "discard_pending_draft") captureDiscard(operationId, () => checkpointDiscard({ status: "refused" }));
    const recovery = emailRecoveryFor(call.name, input, turn, content, new EmailOperationError(content, reason, {}, ownerText));
    const emailRecoveryUpdate = recovery && operationId ? { operation: operationId, recovery } : undefined;
    if (emailRecoveryUpdate) {
      recordEmailRecovery(ctx.emailTurn, emailRecoveryUpdate);
    }
    const outcome: ToolOutcome = { content, status: "refused", isError: true, emailRecovery: recovery, executionId: operationId, emailRecoveryUpdate, ...(held ? { held } : {}) };
    // On record, so the same operation allowed later (by Aadi, after a step was refused it) resolves it.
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
    return { content: `Unknown tool: ${call.name}`, status: "refused", isError: true };
  }
  if ("refused" in held) {
    ctx.refused += 1;
    console.log(`agent dispatch: refused agent=${ctx.actor} capability=${call.name} reason=mailbox`);
    return deny(held.refused, "not_authorized");
  }
  // He asked for no changes: on this turn, or for the job this call is made in, wherever inside
  // it that is (its agent's loop, a fixed capability's step, or work one of its tools started).
  if ((ctx.noChanges === true || currentTaskRules()?.noChanges === true) && !changesNothing(call.name, ownership.effect)) {
    ctx.refused += 1;
    console.log(`agent dispatch: refused agent=${ownership.owner} capability=${call.name} reason=no_changes`);
    return deny(NO_CHANGES_MESSAGE, "not_authorized");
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
    return deny("An email write is unconfirmed. Use read-only tools to check what happened.", "write_unconfirmed");
  }

  const repeatable = ownership.effect === "read";
  // A look at what came of an unclear change is never answered from before that change.
  const looksAtDoubt = repeatable && openDoubts(ctx, ownership.owner).length > 0;
  const reuseRead = ctx.suppressRepeat && !looksAtDoubt;
  const failed = ctx.emailFailures.get(key);
  if (failed) return failed;
  // A write is never run twice in a turn. A read is, unless this answer is a
  // fallback for a provider that already ran the same call.
  const prior = ctx.doneCalls.get(key);
  if (prior !== undefined && (!repeatable || reuseRead)) {
    ctx.trace.push({ tool: call.name, owner: ownership.owner, ok: true, reused: true, ms: 0 });
    console.log(
      `agent dispatch: duplicate skipped agent=${ownership.owner} capability=${call.name} fallback=${ctx.suppressRepeat}`,
    );
    return { content: prior.content, status: prior.status };
  }
  const job = repeatable ? undefined : jobWritesFor(ctx);
  const doneInJob = job?.done.get(key);
  if (doneInJob && fromAnotherRun(doneInJob, ctx)) {
    ctx.trace.push({ tool: call.name, owner: ownership.owner, ok: true, reused: true, ms: 0 });
    console.log(`agent dispatch: duplicate skipped agent=${ownership.owner} capability=${call.name} scope=job`);
    return { content: doneInJob.content + ALREADY_DONE_IN_JOB, status: doneInJob.status };
  }

  // The same write started twice in one step (parallel calls): the second waits
  // for the first and gets its result instead of doing it again.
  const running = ctx.inflight.get(key) ?? job?.inflight.get(key);
  if (running && (!repeatable || reuseRead)) {
    const first = await running;
    ctx.trace.push({ tool: call.name, owner: ownership.owner, ok: toolSucceeded(first.status), reused: true, ms: 0 });
    console.log(`agent dispatch: duplicate joined agent=${ownership.owner} capability=${call.name}`);
    return { ...first, emailOutcomes: undefined };
  }
  if (heldBack(ctx, call.name, ownership, key)) {
    ctx.refused += 1;
    console.log(`agent dispatch: refused agent=${ownership.owner} capability=${call.name} reason=may_be_done`);
    return deny(heldBackMessage(ctx), "write_unconfirmed", "An earlier email change isn't confirmed, so I didn't make another one.", true);
  }
  const operationId = beginExecution();
  const execution = captureDiscard(operationId, () => runCall(call, input, key, repeatable, fresh || looksAtDoubt, retryOf, operationId, ownership, turn, ctx));
  ctx.inflight.set(key, execution);
  job?.inflight.set(key, execution);
  try {
    return await execution;
  } finally {
    ctx.inflight.delete(key);
    if (!repeatable) jobWritesFor(ctx).inflight.delete(key);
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
): Promise<ToolOutcome> {
  const tool = toolRegistry[call.name]!;
  // Whatever the caller said, these marks come from the turn context and the job's rules.
  const rules = currentTaskRules();
  const delegated = rules !== undefined;
  const noChanges = ctx.noChanges === true || rules?.noChanges === true;
  const voice = ctx.grant?.source === "voice_call" ? ctx.grant.voice : undefined;
  // An email already scheduled goes out without another approval, so no phone call may change one.
  const scheduledChanges = voice ? [] : rules?.scheduledChanges;
  const marks = { delegated, noChanges, forOwner: isForOwner(ctx, turn.confirmation), scheduledChanges, voice };
  // A file read without keeping it leaves no document, no cached text and no excerpt in the
  // call's record. A read that stores the file is a different result, so neither gets the other's.
  const readOnce = ownership.keepsCopy === true && readsOnce(marks, input);
  // The shared cache, behind every check above: only a caller allowed this tool
  // under its own grant ever sees a cached result for it. Whether he wants the current
  // state rather than a cached copy is the model's reading, passed as `fresh`.
  const cacheable = repeatable && !readOnce && isCacheable(call.name, input);
  if (cacheable && fresh) {
    cacheBypassed(call.name, ctx.actor);
  } else if (cacheable) {
    const hit = cacheGet(call.name, input, ctx.actor);
    if (hit) {
      // Only a successful read is ever cached.
      ctx.doneCalls.set(key, { content: hit.result, status: "ok" });
      ctx.cacheHits += 1;
      ctx.trace.push({ tool: call.name, owner: ownership.owner, ok: true, cached: true, ms: 0 });
      noteWorkflowToolRun(ctx, { tool: call.name, ok: true, content: hit.result, status: "ok" });
      console.log(`agent dispatch: cache hit actor=${ctx.actor} capability=${call.name} key=${hit.cacheKey}`);
      return { content: hit.result, status: "ok" };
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
  let slot: Slot | undefined;
  /** Its answer when it isn't started after all. */
  let notStarted: ToolOutcome | undefined;
  try {
    slot = await acquire("tools");
    checkStopped();
    // A change beside it may have ended without a clear answer while this waited its turn.
    if (heldBack(ctx, call.name, ownership, key)) notStarted = { content: heldBackMessage(ctx), status: "refused", isError: true, held: true };
  } catch (error) {
    if (!(error instanceof TurnStopped)) {
      slot?.release();
      throw error;
    }
    // He pressed Stop, or spoke again on the call, while this waited its turn. That is this call's
    // answer, not an error of the whole batch: a change running beside it is still waited for and recorded.
    notStarted = notRun();
  }
  if (!slot || notStarted !== undefined) {
    slot?.release();
    const answer = notStarted ?? notRun();
    const reason = answer.content;
    if (call.name === "discard_pending_draft") checkpointDiscard({ status: "refused" });
    if (taskId) {
      try {
        endInlineTask(taskId, {
          state: "failed",
          preview: reason.slice(0, PREVIEW_CHARS),
          ended: { status: "refused", change: "none" },
          error: { code: "canceled", message: reason.slice(0, PREVIEW_CHARS), retryable: false },
        });
      } catch (failure) {
        const errorType = failure instanceof Error ? failure.name : "UnknownError";
        console.error(`agent dispatch: record failed (${errorType}).`);
      }
    }
    return answer;
  }
  trace("tool.start");
  const startedAt = Date.now();
  let outcome: ToolOutcome;
  const tracksRecovery = hasEmailRecovery(call.name);
  const observation: EmailToolObservation = { writes: [], recoveryTool: tracksRecovery ? call.name : undefined };
  let stubbed = false;
  /** One of the read's sources couldn't be read (noteIncompleteRead). */
  let partial = false;
  // A test stand-in that throws is simulating a crash, not a tool error: it is
  // recorded like any failure and then thrown on, as it always was.
  let crash: { error: unknown } | undefined;
  /** The handler of a tool that can change something was started. */
  let wrote = false;
  /** How it ended, for its record. A handler that never started changed nothing. */
  let change: InlineEnding["change"] = "none";
  /** How what it wrote outside ended, from the writes themselves. */
  const external: ExternalWrites = { resolved: 0, rejected: 0, unknown: 0 };
  const writes = (): JobWrites | undefined => (repeatable ? undefined : jobWritesFor(ctx));
  try {
    // The test seam stands in for the handler only: every check above still ran.
    let intercepted: string | undefined;
    checkExecution();
    const handlerTurn: ToolTurn = { ...turn, ...marks, ownTurn: isOwnChatTurn(ctx, turn.confirmation) };
    try {
      intercepted = toolInterceptor?.(call, handlerTurn);
      stubbed = intercepted !== undefined;
    } catch (error) {
      crash = { error };
      throw error;
    }
    // The status the tool recorded (toolOutcome) is the call's status. A plain-text result
    // from a tool that records none falls back to the historical convention.
    // Effects recorded while the handler runs carry this call's execution identity
    // (provenance.ts). Presentation only: nothing here changes what the tool does.
    const turnConfirmation = turn.confirmation ?? ctx.grant?.confirmation;
    const execution: ExecutionRef = {
      executionId: operationId, operation: call.name, resource: null, source: "tool",
      origin: turnConfirmation ? `telegram:${turnConfirmation.chatId}:${turnConfirmation.messageId}` : ctx.correlationId ?? currentCorrelation() ?? null,
    };
    const { value: content, status, confirmation, confirmationResources, withdrawn, incomplete } = intercepted !== undefined ? { value: intercepted, status: undefined, confirmation: undefined, confirmationResources: undefined, withdrawn: undefined, incomplete: undefined } : await runToolCall(() =>
      withExecutionScope(execution, () => withEmailTurn(ctx.emailTurn, () =>
        observeEmailTool(observation, () => {
          if (!repeatable && ctx.emailTurn.uncertain) {
            throw new EmailOperationError("An email write is unconfirmed. Use read-only tools to check what happened.", "write_unconfirmed");
          }
          if (!repeatable) {
            wrote = true;
            ctx.emailTurn.openWrites += 1;
            if (!changesNothing(call.name, ownership.effect)) {
              // Said before it runs, so nothing that goes wrong from here on can leave it unsaid.
              noteTaskChange(ctx.parentTaskId, taskId !== undefined || ctx.skipRecord === true);
              writes()?.unsettled.set(operationId, {
                tool: call.name, key, taskId: ctx.parentTaskId, workflowId: ctx.parentTaskId ? ctx.workflowId : undefined,
                request: messageKey(ctx.grant), state: "running",
              });
            }
          }
          // On a turn he limited to reading, work the tool starts is held to it as well.
          const run = () => ctx.noChanges && !delegated
            ? withTaskRules(() => ({ ...NO_RULES, noChanges: true }), () => tool.handler(input, handlerTurn))
            : tool.handler(input, handlerTurn);
          // At Stop a read is let go. A change that has begun finishes, so its outcome is known.
          return repeatable ? untilStopped(Promise.resolve(run())) : observeExternalWrites(external, () => asOneChange(run));
        }),
      )),
    );
    outcome = { content, status: status ?? legacyToolStatus(content) };
    partial = incomplete === true;
    if (confirmation && outcome.status === "ok") {
      outcome.confirmation = confirmation;
      if (confirmationResources?.length) outcome.confirmationResources = confirmationResources;
    }
    if (withdrawn?.length && outcome.status === "ok") {
      outcome.withdrawn = withdrawn;
    }
    if (!outcome.isError) {
      notePresentedFromTool(call.name, outcome.content, turn.confirmation?.chatId ?? ctx.chatId);
    }
  } catch (error) {
    if (call.name === "discard_pending_draft") noteDiscardException();
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof EmailOperationError && !observation.failure) observation.failure = error;
    outcome = error instanceof SpokeAgain
      ? { content: HELD_FOR_HIS_WORDS, status: "refused", forHisWords: true }
      : { content: `Tool failed: ${message}`, status: "failed", isError: true };
  } finally {
    trace("tool.settle");
    slot.release();
  }
  if (observation.writes.length) outcome.emailOutcomes = observation.writes;
  const ok = toolSucceeded(outcome.status);
  /** The earlier email execution this call's validated retry_of resolved: the same target,
   *  or an untargeted refusal it corrects (email_recovery). */
  let emailResolved: string | undefined;
  if (tracksRecovery && !stubbed) {
    const target = executionTargetFromInput(call.name, input, observation.target);
    rememberEmailExecution(ctx.emailTurn, operationId, target);
    const recovery = emailRecoveryFor(call.name, input, turn, outcome.content, observation.failure, outcome.isError, target.resolved);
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
  // A write outside that got no clear answer leaves the call in doubt, however its tool put it. So
  // does one that went through before the call broke off. A refusal, or a request that reached
  // nobody, leaves nothing in doubt: that call may simply be made again.
  if (wrote && !ok && !tracksRecovery) {
    if (external.unknown > 0 || (outcome.isError && ownership.effect === "external" && external.resolved > 0)) {
      outcome.status = "uncertain";
    }
    if (outcome.status === "uncertain") outcome.content += unconfirmedNote(ctx);
  }
  if (wrote) {
    // On the turn's record as soon as this call ends, not once the calls beside it do.
    recordChange(ctx.emailTurn, { tool: call.name, ...outcome });
    ctx.emailTurn.openWrites -= 1;
    // Broken off, but its own writes show that nothing went out: no doubt about anything outside.
    const nothingSent = outcome.status === "failed" && external.unknown === 0 && external.resolved === 0;
    const unknown = outcome.emailRecovery?.read_only === true ||
      (!ok && !nothingSent && mayHaveChanged({ tool: call.name, ...outcome }));
    if (unknown) {
      noteTaskChange(ctx.parentTaskId, false);
      // What was read before it may no longer be true, for whoever looks next.
      invalidateOwner(ownership.owner);
    }
    const unsettled = writes()?.unsettled;
    const started = unsettled?.get(operationId);
    const threw = outcome.isError === true && !outcome.emailRecovery;
    if (started && (unknown || threw)) {
      started.state = unknown ? "unknown" : "threw";
    } else {
      unsettled?.delete(operationId);
    }
    change = unknown ? "unknown" : ok ? "done" : threw ? "threw" : "none";
  } else if (ok) {
    // Only a test's stand-in answers without the handler: taken at its word.
    change = "done";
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
    const unsettled = writes()?.unsettled;
    for (const id of resolves) unsettled?.delete(id);
    console.log(`agent dispatch: capability=${call.name} resolved ${resolves.length} earlier execution(s)`);
  }
  const ms = Date.now() - startedAt;
  if (ok) {
    ctx.doneCalls.set(key, { content: outcome.content, status: outcome.status });
    if (!repeatable) {
      ctx.doneWrites.set(key, { content: outcome.content, status: outcome.status });
      writes()?.done.set(key, { tool: call.name, content: outcome.content, status: outcome.status, workflowId: ctx.workflowId, taskId: ctx.parentTaskId });
      // Something changed: this agent's cached reads may no longer be true.
      invalidateOwner(ownership.owner);
    }
  }
  // A read that asked the owner "which one?" opened a question; its answer isn't a reusable result.
  // Neither is one that couldn't read all its sources: the next call may.
  if (ok && cacheable && !partial && !contactQuestionAsked(askChat, askMark)) {
    try {
      cachePut(call.name, input, outcome.content, ctx.actor);
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`agent dispatch: cache write failed (${errorType}).`);
    }
  }
  ctx.trace.push({ tool: call.name, owner: ownership.owner, ok, ms });
  noteWorkflowToolRun(ctx, { tool: call.name, ok, ...outcome });
  if (taskId) {
    try {
      endInlineTask(taskId, {
        state: outcome.isError ? "failed" : "completed",
        preview: readOnce ? "Read once, not kept." : outcome.content.slice(0, PREVIEW_CHARS),
        ...(repeatable ? {} : { ended: { status: outcome.status, change, execution: operationId, ...(resolves.length > 0 ? { resolves } : {}) } }),
        ...(outcome.isError
          ? {
              error: {
                code: "failed" as const,
                message: outcome.content.slice(0, PREVIEW_CHARS),
                retryable: false,
                uncertain: ownership.effect === "external",
              },
            }
          : {}),
      });
    } catch (error) {
      // How it ended is not on record.
      if (wrote && !changesNothing(call.name, ownership.effect)) noteTaskChange(ctx.parentTaskId, false);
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
