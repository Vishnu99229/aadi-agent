import type { Api } from "grammy";
import type { MetaTool } from "../agent.js";
import { LlmChainError, type LlmTool, type ToolCall } from "../llm.js";
import { promptFor, type Area } from "../prompts.js";
import { toolSucceeded } from "../receipt.js";
import { tools as toolRegistry, type ToolTurn } from "../tools/index.js";
import { authorize } from "./auth.js";
import { changesElsewhere, dispatchTool, newTurnContext, recordDirectChange, type TurnContext } from "./dispatch.js";
import type { AgentHandle, ExecutionEnv, ReconcileVerdict } from "./handle.js";
import { validateSchema } from "./schema.js";
import { goalLimits } from "./goal_policy.js";
import { getTask, recordGoalRun, toolCallsOf } from "./store.js";
import { closeTaskChanges, openTaskChanges, taskChanges } from "./task_changes.js";
import { getAgentModelSetting, isReasoningTier, resolveAgentModel, type ResolvedAgentModel } from "../models/agent_models.js";
import { getModel } from "../models/registry.js";
import { recordAgentRun } from "../metrics.js";
import { costLabel } from "../usage.js";
import { addMeasure, EARLIER_SUMMARY, findingsInTask, formatTaskForAgent, measureTask, READ_REPLY } from "./context.js";
import { openEarlierReply, sharedContext, type JobBrief } from "./job_brief.js";
import { approvalStateNote } from "../approval_state.js";
import { formatPendingAction, getPendingAction } from "../action_context.js";
import { activeMeetingNote } from "../owner_calendar.js";
import { presentedItemsContext } from "../referents.js";
import { leadCallsContext } from "../voice_calls.js";
import { decodedAccounts } from "../accounts.js";
import { accountNamed, addFinding, alreadyIn, findingLinks, findingView, otherNamesFrom } from "./findings.js";
import { FINDING_BASES, FINDING_KINDS, taskMessage, type Finding, type OtherNames } from "./protocol.js";
import { parseRef } from "./refs.js";
import { checkFindings, ResearchLog, type SavedResearch } from "./research.js";
import { findCapability, onlyReads, type Mailbox } from "./registry.js";
import { currentTaskRules } from "./task_scope.js";
import { acquire } from "../governor.js";
import { TurnStopped } from "../turn_stop.js";
import {
  AgentTaskError,
  AuthRequiredSignal,
  GOAL_CAPABILITY,
  InputRequiredSignal,
  type AgentManifest,
  type AgentTaskResult,
  type AgentTaskStatus,
  type Artifact,
  type CapabilityDescriptor,
  type CapabilityEffect,
  type CapabilityKind,
  type DelegationRequest,
  type JsonSchema,
  type RetryPolicy,
  type TaskState,
} from "./types.js";

/** What a capability hands back when it finishes. */
export interface CapabilityReturn {
  text?: string;
  output?: Record<string, unknown>;
  artifacts?: Artifact[];
  nextAction?: string;
  /** Set when it ended before its work did: why, in a sentence. The text is what it had found. */
  incomplete?: string;
}

/** What a capability can reach while it runs. */
export interface CapabilityContext extends ExecutionEnv {
  request: DelegationRequest;
  agent: LocalSpecialist;
  /** Runs one of this agent's own tools, under the task's grant. */
  runTool(name: string, input: Record<string, unknown>): Promise<string>;
  /** Records a change the capability just committed itself, outside runTool. */
  noteChange(): void;
}

export interface LocalCapability {
  name: string;
  description: string;
  kind: Exclude<CapabilityKind, "tool">;
  effect: CapabilityEffect;
  retry: RetryPolicy;
  usesLlm: boolean;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  examples?: readonly string[];
  /** May be offered to other agents over A2A. Only ever true for reads. */
  remoteExposed?: boolean;
  handler(input: Record<string, unknown>, ctx: CapabilityContext): Promise<CapabilityReturn>;
  reconcile?(input: Record<string, unknown>, ctx: CapabilityContext): Promise<ReconcileVerdict>;
}

export interface OwnedTool {
  name: string;
  effect: CapabilityEffect;
  retry: RetryPolicy;
  /** May be offered to other agents over A2A. Only ever true for reads. */
  remoteExposed?: boolean;
  /** Saves the file it read among his documents when Aadi runs it. In a job's step it does so only when asked. */
  keepsCopy?: boolean;
}

/** A scheduled job an agent owns. */
export interface Stoppable {
  stop(): void;
}

export interface SpecialistDefinition {
  id: string;
  name: string;
  description: string;
  version: string;
  /** File under prompts/agents/ with what only this agent is told. Read only when its model loop runs. */
  promptFile: string;
  /** Its area of work: it follows the rules for reading and changing things there (prompts/areas/). */
  area?: Area;
  /** Areas of other agents it looks things up in. */
  readsIn?: readonly Area[];
  /** Tools this agent owns. No other agent may own them. */
  tools: readonly OwnedTool[];
  /** Tools owned by Aadi or another agent that this agent may also call. */
  sharedTools?: readonly string[];
  /** The only mailbox it may read. The dispatcher holds every call it makes to it. */
  mailbox?: Mailbox;
  capabilities: readonly LocalCapability[];
  /** An agent with no model tools of its own has no goal loop. */
  noGoal?: boolean;
  /** The scheduled work this agent owns. Started once, when Aadi starts. */
  jobs?: (api: Api) => Promise<Stoppable[]> | Stoppable[];
}

export { GOAL_CAPABILITY };
const DIALOGUE_CHECKPOINT = "goal_dialogue";
const REPORT_CHECKPOINT = "goal_report";
const RESEARCH_CHECKPOINT = "goal_research";

interface GoalTurn {
  question: string;
  answer?: string;
}

/**
 * What this chat has open right now, from the records: waiting drafts and approvals, the email
 * or meeting being worked on, the items he was last shown. The same records Aadi reads, for its
 * own agents in his chat only. The questions Aadi has open with him are Aadi's to settle.
 */
function currentState(chatId: number): string {
  const pending = getPendingAction(chatId);
  return [
    approvalStateNote(chatId),
    pending ? formatPendingAction(pending) : "",
    activeMeetingNote(chatId),
    presentedItemsContext(chatId),
    leadCallsContext(chatId),
  ].filter(Boolean).join("\n\n");
}

/** What this task already changed before it paused: it starts over with his answer, not with a
 *  blank record. The identical call is not repeated either way (dispatch.ts jobWrites). */
function changesBefore(taskId: string): string {
  // One that a later call of it resolved is told by that call.
  const calls = toolCallsOf(taskId).filter((call) => !onlyReads(call.tool) && !call.resolved);
  const list = (which: (change: (typeof calls)[number]["change"]) => boolean): string => calls
    .filter((call) => which(call.change))
    .map((call) => `- ${call.tool}: ${call.preview || "no result on record"}`)
    .join("\n");
  const done = list((change) => change === "done");
  const not = list((change) => change === "none");
  const open = list((change) => change !== "done" && change !== "none");
  return [
    done ? `Already done in this task before it paused. Go on from there and don't do it again:\n${done}` : "",
    not ? `Tried in this task before it paused, and nothing was changed by it:\n${not}` : "",
    open ? `Started in this task before it paused, and not on record as done. This job doesn't try any of it again. Look at what is there now and report it; Aadi can do it if Vishnu asks for it:\n${open}` : "",
    // Its calls' records may be missing one.
    taskChanges(taskId) === "unsure" ? "Not everything this task did before it paused is certain. Before you change anything, look whether it is already done." : "",
  ].filter(Boolean).join("\n\n");
}

/** What was changed for his message before this job, by Aadi or an earlier job. */
function changesBeforeJob(ctx: CapabilityContext): string {
  const lines = changesElsewhere(ctx.grant, ctx.request.workflowId);
  return lines.length > 0 ? `Already done or started for this same message, outside this job. Don't do any of it again:\n${lines.join("\n")}` : "";
}

/** What it reported in parts before it paused, so the rest is added and nothing is said twice. */
function reportedBefore(ctx: CapabilityContext, numbers: FindingNumbers): string {
  const kept = ctx.checkpoint.get<ReportDraft>(REPORT_CHECKPOINT);
  if (!kept || !hasContent(kept)) return "";
  const numbered = kept.findings.map((finding, index): Finding => ({ id: numbers.of(index), ...finding }));
  const links = findingLinks(numbered);
  return `Already kept for your report before it paused. Add only what is new: ${JSON.stringify({
    findings: numbered.map((finding) => findingView(finding, links)),
    other_names: kept.otherNames, not_covered: kept.notCovered, summary: kept.summary, data: kept.data,
  })}`;
}

/** Why an agent has no model to work with right now, or undefined when it has one. */
function noModelReason(planned: ResolvedAgentModel): string | undefined {
  if (planned.local || planned.models.length > 0) return undefined;
  if (!planned.primarySet) return "no model is set for it";
  return planned.skipped.map(({ key, reason }) => `${key}: ${reason}`).join("; ") || "none of its models can be used";
}

/** The agent could not work at all. Only its own step and those that need it end here (engine.ts). */
function unavailable(agent: LocalSpecialist, reason: string): AgentTaskError {
  return new AgentTaskError({
    code: "agent_unavailable",
    message: `The ${agent.definition.name} could not start, so nothing of this step was done. Reason: ${reason}.`,
    retryable: false,
  });
}

/**
 * The agent's own model loop on a goal Aadi wrote. It runs with the agent's prompt and all its
 * tools, and decides itself how to reach the goal. It works under the grant of the turn that
 * delegated it: the goal's wording grants nothing, and each tool call is still checked. When he
 * asked for no changes it is offered, and can run, only what reads (task_scope.ts).
 */
async function runGoal(
  agent: LocalSpecialist,
  input: Record<string, unknown>,
  ctx: CapabilityContext,
): Promise<CapabilityReturn> {
  const limits = goalLimits();
  if (!limits.enabled) {
    throw new AgentTaskError({
      code: "not_authorized",
      message: "Independent goal delegation is switched off (AGENT_GOAL_DELEGATION=false).",
      retryable: false,
    });
  }
  if (ctx.request.depth > limits.maxDepth) {
    throw new AgentTaskError({
      code: "depth_exceeded",
      message: `A goal can only be given at delegation depth ${limits.maxDepth} or less.`,
      retryable: false,
    });
  }
  const { runAgent, newRunReport } = await import("../agent.js");
  const goal = String(input.goal ?? "").trim();
  // What he fixed for the job, as stored with the task.
  const rules = currentTaskRules();
  const noChanges = rules?.noChanges === true;
  // The goal's complexity, when Aadi gave one, else the agent's own tier.
  const tier = isReasoningTier(input.complexity) ? input.complexity : getAgentModelSetting(agent.definition.id).tier;
  // The same resolver every other path of this agent uses. Logged and recorded;
  // runAgent resolves again at call time so a paused provider is skipped.
  const planned = resolveAgentModel(agent.definition.id, { tier });
  const backend = planned.models[0]?.key ?? "none";
  const noModel = noModelReason(planned);
  if (noModel) {
    console.log(`agent goal: task=${ctx.request.taskId} agent=${agent.definition.id} not started (${noModel})`);
    throw unavailable(agent, noModel);
  }
  const dialogue = ctx.checkpoint.get<GoalTurn[]>(DIALOGUE_CHECKPOINT) ?? [];
  const last = dialogue.at(-1);
  if (ctx.resume && last && last.answer === undefined) {
    const answer = ctx.resume.input.answer;
    last.answer = typeof answer === "string" ? answer : JSON.stringify(ctx.resume.input);
    ctx.checkpoint.set(DIALOGUE_CHECKPOINT, dialogue);
  }
  const asked = dialogue
    .filter((turn) => turn.answer !== undefined)
    .map((turn) => `You asked: ${turn.question}\nVishnu answered: ${turn.answer}`)
    .join("\n");
  const report = newRunReport();
  // The task itself: the typed message with the results of earlier steps, and what Aadi told its
  // agents about the job. A goal nobody asked for in the chat (a job, a test) has no brief.
  const compressStarted = Date.now();
  const message = { ...(ctx.message ?? taskMessage(ctx.request, ctx.dependencies)), goal };
  const confirmation = ctx.grant?.confirmation;
  const resumed = asked !== "" || ctx.resume !== undefined;
  const shared = ctx.brief
    ? await sharedContext(ctx.request.workflowId, ctx.brief, { turn: confirmation, resumed })
    : undefined;
  const usable = noChanges ? agent.toolNames().filter(onlyReads) : agent.toolNames();
  const allowed = new Set(usable);
  const { mailbox } = agent.definition;
  const numbers = findingNumbers(ctx);
  const text = formatTaskForAgent(message, allowed, {
    mailbox,
    brief: ctx.brief,
    asked,
    before: [changesBeforeJob(ctx), ...(resumed ? [changesBefore(ctx.request.taskId), reportedBefore(ctx, numbers)] : [])].filter(Boolean).join("\n\n"),
  });
  const contextMeasure = measureTask(message, ctx.dependencies, text, compressStarted);
  addMeasure(contextMeasure, shared?.history.measure);
  // What it reported in parts before it paused is kept, and goes on from there.
  const reported = ctx.checkpoint.get<ReportDraft>(REPORT_CHECKPOINT) ?? emptyReport();
  const research = new ResearchLog(ctx.checkpoint.get<SavedResearch>(RESEARCH_CHECKPOINT));
  const startedAt = Date.now();
  let reply = "";
  let failure: unknown;
  // One of the process-wide goal-loop slots; queued, not refused, when all are busy.
  const slot = await acquire("goal_loops");
  report.queueMs = slot.waitedMs;
  try {
    // For a task from his own chat, the same records Aadi had, so both report one current state.
    // Nothing of it goes to any other caller.
    const openNow = confirmation ? currentState(confirmation.chatId) : "";
    const { history, memories } = shared ?? {};
    for (const said of [ctx.brief?.request, asked, history?.summary, ...(history?.messages ?? []).map(({ content }) => content)]) research.given("chat", said);
    for (const kept of [memories, history?.records, openNow]) research.given("record", kept);
    reply = await runAgent(text, {
      agentId: agent.definition.id,
      modelAgent: agent.definition.id,
      modelTier: tier,
      saveUserMessage: false,
      saveAssistantMessage: false,
      skipHistory: true,
      sendConfirmation: confirmation,
      // Only Vishnu's own words count as his words. The goal text never does.
      guardText: ctx.grant?.ownerText ?? "",
      ctx: ctx.grant?.ctx,
      extraContext: [
        noChanges
          ? "Vishnu asked for nothing to be changed in this job. Your tools here only read, and nothing may be created, changed, saved or sent. Say what you found, and name anything that should be changed."
          : "",
        rules && rules.scheduledChanges.length > 0
          ? `Scheduled emails he authorized this task to change: ${rules.scheduledChanges.map((id) => `#${id}`).join(", ")}. No other one.`
          : "",
        openNow,
      ].filter(Boolean).join("\n\n"),
      report,
      delegation: {
        grant: ctx.grant,
        parentTaskId: ctx.request.taskId,
        workflowId: ctx.request.workflowId,
        correlationId: ctx.request.correlationId,
        depth: ctx.request.depth,
        signal: ctx.signal,
        shared,
        findings: findingsInTask(message, allowed, mailbox),
        onResult: (tool, given, content) => research.note(tool, given, content),
      },
      metaTools: [
        requestInputTool,
        // Only where there is a reply or a summary that the goal's conversation leaves out.
        ...(ctx.brief && shared?.history.note ? [readReplyTool(ctx.brief, resumed, mailbox, (said) => research.given("chat", said))] : []),
        reportResultTool(reported, numbers),
      ],
    });
  } catch (error) {
    failure = error;
  } finally {
    slot.release();
  }
  report.context = contextMeasure;
  if (failure instanceof LlmChainError && report.llmCalls === 0 && report.tools.length === 0) {
    // Its models were refused on the very first call: the same as having none.
    failure = unavailable(agent, failure.message.replace(/\.$/, ""));
  } else if (failure instanceof Error && !(failure instanceof AgentTaskError) && !(failure instanceof TurnStopped) &&
      taskChanges(ctx.request.taskId) === "none") {
    // It started no change, so there is nothing in doubt about what it changed.
    failure = new AgentTaskError({ code: "failed", message: failure.message, retryable: false });
  }
  ctx.onUsage({ llmCalls: report.llmCalls, costUsd: report.costUsd, costUnknown: report.costUnknown });
  const canceled = failure instanceof TurnStopped || (failure instanceof AgentTaskError && failure.detail.code === "canceled");
  if (failure !== undefined && !canceled && hasContent(reported)) {
    // What it had already reported is kept: the step ends unfinished, not empty.
    const why = failure instanceof Error ? failure.message.replace(/\.$/, "") : "it failed";
    report.incomplete ??= taskChanges(ctx.request.taskId) === "none"
      ? why
      : `${why}. It also changed something, or may have: check before anything of it is done again`;
    failure = undefined;
  }
  const outcome: TaskState =
    failure === undefined
      ? reported.done
        ? "completed"
        : report.incomplete !== undefined
          ? "failed"
          : report.stopped !== undefined && !report.contactQuestion
            ? "input-required"
            : "completed"
      : failure instanceof AgentTaskError && failure.detail.code === "canceled"
        ? "canceled"
        : "failed";
  const served = report.backend ?? backend;
  const run = {
    agent: agent.definition.id,
    tier,
    backend: served,
    ...(served !== backend ? { requested_backend: backend } : {}),
    model: getModel(served)?.modelId ?? served,
    llm_calls: report.llmCalls,
    input_tokens: report.totalInputTokens,
    cached_tokens: report.cachedInputTokens,
    output_tokens: report.outputTokens,
    cost_usd: Number(report.costUsd.toFixed(6)),
    ms: Date.now() - startedAt,
  };
  const tools = report.tools.map((entry) => ({ tool: entry.tool, agent: entry.owner, ok: entry.ok }));
  const errorCode = failure instanceof AgentTaskError ? failure.detail.code
    : failure !== undefined ? "failed"
    : report.incomplete !== undefined && !reported.done ? "incomplete" : null;
  recordAgentRun({
    agentId: run.agent,
    kind: "goal",
    workflowId: ctx.request.workflowId,
    taskId: ctx.request.taskId,
    report,
    latencyMs: run.ms,
    outcome,
    errorCode,
  });
  try {
    recordGoalRun({
      task_id: ctx.request.taskId,
      workflow_id: ctx.request.workflowId,
      agent_id: run.agent,
      tier,
      backend: run.backend,
      model: run.model,
      llm_calls: run.llm_calls,
      input_tokens: run.input_tokens,
      output_tokens: run.output_tokens,
      cost_usd: run.cost_usd,
      latency_ms: run.ms,
      outcome,
      error_code: errorCode,
      result_chars: reply.length,
      tools_json: JSON.stringify(tools),
    });
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`agent goal: record failed (${errorType}).`);
  }
  console.log(
    `agent goal: task=${ctx.request.taskId} workflow=${ctx.request.workflowId} agent=${run.agent} tier=${tier} backend=${run.backend}${served !== backend ? ` requested=${backend}` : ""} model=${run.model} llm_calls=${run.llm_calls} input_tokens=${run.input_tokens} cached_tokens=${run.cached_tokens} output_tokens=${run.output_tokens} cost_usd=${costLabel(run.cost_usd, report.costUnknown)} ms=${run.ms} outcome=${outcome}${errorCode ? ` error=${errorCode}` : ""} tools=[${tools.map((entry) => entry.tool).join(", ")}]`,
  );
  if (failure !== undefined) {
    throw failure;
  }
  // Findings with their sources, what the agent makes of them, data and references, not a transcript.
  const coverage = research.coverage();
  const output = {
    ...reportOutput(reported, research, ctx, numbers),
    ...(coverage ? { coverage } : {}),
    sources: research.lookedAt(),
    tools,
    run,
  };
  if (reported.done) {
    return { text: reported.summary, output: { ...output, summary: reported.summary } };
  }
  if (report.incomplete !== undefined) {
    // It could not go on. What it had found goes back as it is, never as a finished result.
    return {
      text: [reported.summary, reply].filter(Boolean).join("\n\n"),
      output,
      incomplete: `The ${agent.definition.name} did not finish this: ${report.incomplete}.`,
    };
  }
  if (report.stopped !== undefined && report.contactQuestion) {
    // "Which Hardik?" is asked in the chat itself, and his answer re-runs his
    // request from the start. Nothing is left paused here.
    return { text: report.stopped, output: { asked: "contact", run } };
  }
  if (report.stopped !== undefined) {
    dialogue.push({ question: report.stopped });
    ctx.checkpoint.set(DIALOGUE_CHECKPOINT, dialogue);
    if (hasContent(reported)) {
      // Its quotes are checked now: what the sources said isn't kept while it waits.
      ctx.checkpoint.set(REPORT_CHECKPOINT, { ...reported, findings: checkFindings(reported.findings, research, ctx.dependencies) });
    }
    ctx.checkpoint.set(RESEARCH_CHECKPOINT, research.save());
    throw new InputRequiredSignal({ question: report.stopped, from: "user" });
  }
  return { text: [reported.summary, reply].filter(Boolean).join("\n\n"), output };
}

const requestInputTool: MetaTool = {
  definition: {
    type: "function",
    name: "request_input",
    description:
      "Ask Vishnu one short question when the task can't go on without his answer. The task pauses and resumes with what he says.",
    inputSchema: {
      type: "object",
      properties: { question: { type: "string", description: "The one thing you need to know." } },
      required: ["question"],
    },
  },
  handler: (raw) => {
    const question = String((raw as { question?: unknown }).question ?? "").trim();
    return question
      ? { content: "Paused until Vishnu answers.", stop: question }
      : { content: "A question is required.", isError: true };
  },
};

/**
 * Opens one of Aadi's earlier replies for a goal that sees them only listed (context.ts). It reads
 * the stored conversation this goal has and nothing else, and is part of the task's plumbing, not
 * of the agent's own tools.
 */
function readReplyTool(brief: JobBrief, resumed: boolean, mailbox: Mailbox | undefined, onOpened: (said: string) => void): MetaTool {
  return {
    definition: {
      type: "function",
      name: READ_REPLY,
      description: "Open one of Aadi's earlier replies that the conversation only lists. It is what was said then, to understand what is referred to, and no evidence for a finding.",
      inputSchema: {
        type: "object",
        properties: { reply: { type: "string", description: `The number given with the reply, or "${EARLIER_SUMMARY}" for what was said before the messages you see.` } },
        required: ["reply"],
      },
    },
    handler: (raw) => {
      const which = String((raw as { reply?: unknown }).reply ?? "").trim();
      const opened = openEarlierReply(brief, resumed, which, mailbox);
      if (opened === undefined) return { content: `Nothing in this conversation has the number "${which}".`, isError: true };
      onOpened(opened);
      return { content: opened };
    },
  };
}

/** A report as it is written, in one call of report_result or several. */
interface ReportDraft {
  summary: string;
  findings: Finding[];
  otherNames?: OtherNames[];
  notCovered?: string[];
  data?: Record<string, unknown>;
  refs: string[];
  suggestedNextSteps: string[];
  /** The agent said it is complete. */
  done: boolean;
}

function emptyReport(): ReportDraft {
  return { summary: "", findings: [], refs: [], suggestedNextSteps: [], done: false };
}

function hasContent(report: ReportDraft): boolean {
  return report.summary !== "" || report.findings.length > 0 || report.data !== undefined;
}

/** The numbers of a report's findings: the agent, and the step as well when the job gives that agent
 *  another one, with the finding's place in the report. */
interface FindingNumbers {
  of(index: number): string;
  /** A number as an agent gave it. Its own finding it may name by the place or by its name alone. */
  read(given: string): string;
}

function findingNumbers({ request, brief, dependencies }: CapabilityContext): FindingNumbers {
  const key = brief?.others.some((other) => other.agent === request.agentId) ? getTask(request.taskId)?.task_key : undefined;
  const prefix = key ? `${request.agentId}.${key}` : request.agentId;
  const earlier = new Set(Object.values(dependencies)
    .flatMap((step) => (Array.isArray(step.output?.findings) ? (step.output.findings as Finding[]) : []))
    .map(({ id }) => id));
  return {
    of: (index) => `${prefix}-${index + 1}`,
    read: (given) => {
      if (earlier.has(given)) return given;
      const start = [`${prefix}-`, `${request.agentId}-`].find((own) => given.startsWith(own)) ?? "";
      const place = given.slice(start.length);
      return /^\d+$/.test(place) ? `${prefix}-${Number(place)}` : given;
    },
  };
}

/** The report's fields in a task's output, each finding numbered under its agent, with how its
 *  source was looked at, whether its quote is there, and what an earlier step had found in the
 *  same source. */
function reportOutput(report: ReportDraft, log: ResearchLog, ctx: CapabilityContext, numbers: FindingNumbers): Record<string, unknown> {
  const accounts = report.findings.some(({ client }) => client) ? decodedAccounts() : [];
  const findings = checkFindings(report.findings, log, ctx.dependencies).map((finding, index): Finding => {
    const account = accountNamed(finding.client, accounts)?.name;
    const before = alreadyIn(finding.ref, ctx.dependencies, ctx.brief?.facts);
    return {
      id: numbers.of(index),
      ...finding,
      ...(account && account.toLowerCase() !== finding.client?.toLowerCase() ? { account } : {}),
      ...(before.length > 0 ? { already_in: before } : {}),
    };
  });
  const refs = [...new Set([...report.refs, ...report.findings.flatMap(({ ref }) => (ref && parseRef(ref) ? [ref] : []))])];
  return {
    ...(findings.length > 0 ? { findings } : {}),
    ...(report.otherNames && report.otherNames.length > 0 ? { other_names: report.otherNames } : {}),
    ...(report.notCovered && report.notCovered.length > 0 ? { not_covered: report.notCovered } : {}),
    ...(report.data ? { data: report.data } : {}),
    ...(refs.length > 0 ? { refs } : {}),
    ...(report.suggestedNextSteps.length > 0 ? { suggested_next_steps: report.suggestedNextSteps } : {}),
  };
}

/** A finding as the agent gave it. What doesn't fit the fields is kept as its statement, never dropped. */
function findingFrom(value: unknown, numbers: FindingNumbers): Finding | undefined {
  if (typeof value === "string") return value.trim() ? { statement: value.trim() } : undefined;
  if (!value || typeof value !== "object") return undefined;
  const given = value as Record<string, unknown>;
  const text = (key: string): string | undefined => {
    const field = given[key];
    return typeof field === "string" && field.trim() ? field.trim() : undefined;
  };
  const others = (key: string): string[] | undefined => {
    const field: unknown[] = Array.isArray(given[key]) ? given[key] : [given[key]];
    const named = field.flatMap((item) => (typeof item === "number" || (typeof item === "string" && item.trim()) ? [numbers.read(String(item).trim())] : []));
    return named.length > 0 ? [...new Set(named)] : undefined;
  };
  const kind = FINDING_KINDS.find((item) => item === given.kind);
  const basis = FINDING_BASES.find((item) => item === given.basis);
  const fields = {
    quote: text("quote"), ref: text("ref"), date: text("date"), said_by: text("said_by"), due: text("due"),
    client: text("client"), matter: text("matter"), uncertain: text("uncertain"),
    supersedes: others("supersedes"), contradicts: others("contradicts"),
  };
  return {
    ...(kind ? { kind } : {}),
    statement: text("statement") ?? JSON.stringify(given),
    ...(basis ? { basis } : {}),
    ...Object.fromEntries(Object.entries(fields).filter(([, field]) => field !== undefined)),
  };
}

/**
 * How a goal loop hands back a structured result: what it found, each finding once with its source,
 * then what it makes of that, and next steps for Aadi to decide on. A next step names another agent's
 * capability; the specialist never calls that agent itself. A long report can come in parts:
 * each part is kept as it arrives, so its length is not bound by one answer of the model, and
 * nothing already reported is lost when the run can't finish.
 */
function reportResultTool(into: ReportDraft, numbers: FindingNumbers): MetaTool {
  return {
    definition: {
      type: "function",
      name: "report_result",
      description:
        "Finish the task with your report. findings holds the facts, one entry each, and summary what you make of them. A long report can come in parts: give some of it with more_to_come true, which keeps it, and call again with the rest.",
      inputSchema: {
        type: "object",
        properties: {
          findings: {
            type: "array",
            description: "What you found, one entry for each thing.",
            items: {
              type: "object",
              properties: {
                kind: {
                  type: "string",
                  enum: [...FINDING_KINDS],
                  description:
                    "deal: an opportunity and where it stands. term: a price, scope or condition offered or agreed. deadline: a date something is due. commitment: what someone said they would do. draft: something written and not sent. obligation: something owed that isn't a sale.",
                },
                statement: { type: "string", description: "The finding itself, in a sentence." },
                quote: { type: "string", description: "The few words of the source that show it, copied exactly and in its order, an amount with its currency, with … where some are left out." },
                basis: {
                  type: "string",
                  enum: [...FINDING_BASES],
                  description:
                    "What it rests on. read: you opened the source in this task. preview: you only saw it in a list or search result. record: Aadi's saved records or current state. earlier_step: another agent's result in this job. earlier_chat: only something said earlier in the chat. inferred: your own conclusion.",
                },
                ref: { type: "string", description: "The source, like email:work:<id>, email:personal:<id>, account:<name> or document:<id>. For an email the one the words are in, not another of its thread, with the mailbox it is in." },
                date: { type: "string", description: "The source's date." },
                said_by: { type: "string", description: "Who said or wrote it." },
                due: { type: "string", description: "When it is due or happens, when that is known." },
                client: { type: "string", description: "The client it belongs to, by one name for all its other names." },
                matter: { type: "string", description: "The one deal, promise, test or draft it is about, when the client has several." },
                uncertain: { type: "string", description: "What isn't certain about it, in words. Leave it out when nothing is." },
                supersedes: {
                  type: "array",
                  items: { type: "string" },
                  description: "Numbers of findings that no longer hold because of this one, such as email-3: an earlier step's or your own, which are numbered in the order you give them. They stay in the report as what was said then.",
                },
                contradicts: {
                  type: "array",
                  items: { type: "string" },
                  description: "Numbers of findings this one disagrees with, where you can't tell which is right.",
                },
              },
              required: ["statement"],
            },
          },
          other_names: {
            type: "array",
            description: "Clients that go by more than one name in what you read.",
            items: {
              type: "object",
              properties: {
                client: { type: "string", description: "The name you use in findings." },
                names: { type: "array", items: { type: "string" }, description: "Its other names." },
                ref: { type: "string", description: "A source that shows they are the same." },
              },
              required: ["client", "names"],
            },
          },
          not_covered: {
            type: "array",
            items: { type: "string" },
            description: "What bears on the task and you could not look at, such as a call or a file you have no access to. Searches, emails and attachments are recorded by code.",
          },
          summary: { type: "string", description: "The answer to the task and your own view, in a few sentences. Needed by the last call." },
          data: { type: "object", description: "Only fields the task asked for by name that aren't in findings." },
          refs: { type: "array", items: { type: "string" }, description: "Other references that matter, not already on a finding." },
          suggested_next_steps: { type: "array", items: { type: "string" }, description: 'What another agent could do next, for Aadi to decide on, for example "calendar.goal".' },
          more_to_come: { type: "boolean", description: "True when the rest of the report follows in another call. Leave it out of the last one." },
        },
        required: [],
      },
    },
    handler: (raw) => {
      const values = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const summary = typeof values.summary === "string" ? values.summary.trim() : "";
      const more = values.more_to_come === true;
      const kept = new Set<string>();
      for (const item of Array.isArray(values.findings) ? values.findings : []) {
        const finding = findingFrom(item, numbers);
        if (finding) kept.add(numbers.of(addFinding(into.findings, finding)));
      }
      const names = otherNamesFrom(values.other_names);
      if (names.length > 0) into.otherNames = [...(into.otherNames ?? []), ...names];
      const missed = (Array.isArray(values.not_covered) ? values.not_covered : [values.not_covered])
        .filter((item): item is string => typeof item === "string" && item.trim() !== "");
      if (missed.length > 0) into.notCovered = [...new Set([...(into.notCovered ?? []), ...missed])];
      if (summary) into.summary = [into.summary, summary].filter(Boolean).join("\n\n");
      if (values.data && typeof values.data === "object" && !Array.isArray(values.data)) {
        into.data = { ...into.data, ...(values.data as Record<string, unknown>) };
      }
      const refs = (Array.isArray(values.refs) ? values.refs : []).filter((ref): ref is string => typeof ref === "string" && parseRef(ref) !== undefined);
      into.refs = [...new Set([...into.refs, ...refs])];
      // Only real capabilities of registered agents; anything else is dropped.
      const nextSteps = (Array.isArray(values.suggested_next_steps) ? values.suggested_next_steps : [])
        .filter((step): step is string => typeof step === "string")
        .filter((step) => {
          const [agentId, capability] = step.split(".");
          return Boolean(agentId && capability && findCapability(agentId, capability));
        });
      into.suggestedNextSteps = [...new Set([...into.suggestedNextSteps, ...nextSteps])];
      if (more) {
        return { content: `Kept${kept.size > 0 ? ` as ${[...kept].join(", ")}` : ""}: ${into.findings.length} findings so far. Go on with the rest, without repeating what is kept, and leave more_to_come out of the last call.` };
      }
      if (!into.summary) {
        return { content: "Kept, but a summary is required to finish. Call again with the summary; don't repeat the findings.", isError: true };
      }
      into.done = true;
      return { content: "Reported to Aadi.", stop: into.summary };
    },
  };
}

function goalCapability(agent: LocalSpecialist): LocalCapability {
  return {
    name: GOAL_CAPABILITY,
    description: `Give the ${agent.definition.name} a goal in words. It works it out with its own tools, acts in its own area where the goal needs it, and reports back.`,
    kind: "goal",
    // The most a goal can do. Each call it makes is authorized on its own.
    effect: "write",
    retry: "never",
    usesLlm: true,
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string", description: "What to get done, with the names and details needed." },
        complexity: {
          type: "string",
          enum: ["light", "standard", "deep"],
          description: "light: a lookup or two. standard: the default. deep: open-ended reasoning across many results.",
        },
        refs: { type: "array", items: { type: "string" }, description: "References (email:work:<id>, account:<name>, document:<id>) instead of content." },
        constraints: { type: "object", description: "Limits he set, as fields." },
        expected_output: { type: "string", description: "What a good answer contains." },
      },
      required: ["goal"],
    },
    handler: (input, ctx) => runGoal(agent, input, ctx),
  };
}

const TOOL_INPUT_FALLBACK: JsonSchema = { type: "object", properties: {} };

function toolDefinition(name: string): Extract<LlmTool, { type: "function" }> | undefined {
  return toolRegistry[name]?.definition;
}

/** Turns "anything thrown" into a task result, keeping retryable failures apart. */
function failureResult(request: DelegationRequest, error: unknown, effect: CapabilityEffect): AgentTaskResult {
  if (error instanceof InputRequiredSignal) {
    return {
      taskId: request.taskId,
      contextId: request.contextId,
      state: "input-required",
      text: error.request.question,
      inputRequired: error.request,
    };
  }
  if (error instanceof AuthRequiredSignal) {
    return {
      taskId: request.taskId,
      contextId: request.contextId,
      state: "auth-required",
      text: error.prompt,
      nextAction: "Await Vishnu's approval.",
    };
  }
  if (error instanceof AgentTaskError) {
    const rejected =
      error.detail.code === "invalid_input" ||
      error.detail.code === "not_authorized" ||
      error.detail.code === "unknown_capability" ||
      error.detail.code === "tool_not_allowed";
    return {
      taskId: request.taskId,
      contextId: request.contextId,
      state: rejected ? "rejected" : error.detail.code === "canceled" ? "canceled" : "failed",
      text: error.detail.message,
      error: error.detail,
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof TurnStopped) {
    return {
      taskId: request.taskId,
      contextId: request.contextId,
      state: "canceled",
      text: message,
      error: { code: "canceled", message, retryable: false },
    };
  }
  const transient = isTransientError(error);
  return {
    taskId: request.taskId,
    contextId: request.contextId,
    state: "failed",
    text: message,
    error: {
      code: transient ? "transient" : "failed",
      message,
      retryable: transient,
      // Something that changes the world and then threw may have half-happened.
      uncertain: effect === "external" || effect === "draft",
    },
  };
}

/** Network trouble, rate limits and server errors: worth another try. */
export function isTransientError(error: unknown): boolean {
  const record = error as { status?: unknown; code?: unknown; response?: { status?: unknown }; message?: unknown };
  const status = Number(record?.response?.status ?? record?.status);
  if (Number.isInteger(status) && (status === 408 || status === 429 || status >= 500)) {
    return true;
  }
  const code = typeof record?.code === "string" ? record.code : "";
  if (/^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|UND_ERR_)/.test(code)) {
    return true;
  }
  const message = typeof record?.message === "string" ? record.message : "";
  return /\b(timed? ?out|socket hang up|network|fetch failed|temporar|rate limit|overloaded|503|502|429)\b/i.test(
    message,
  );
}

/**
 * A specialist that runs in this process. It publishes each tool it owns as a
 * capability (run directly, no model call), plus the workflow and goal
 * capabilities its definition adds.
 */
export class LocalSpecialist implements AgentHandle {
  readonly manifest: AgentManifest;
  readonly definition: SpecialistDefinition;
  private readonly capabilities = new Map<string, LocalCapability>();
  private readonly toolEffects = new Map<string, OwnedTool>();
  private readonly running = new Map<string, { state: TaskState; updatedAt: string; contextId: string }>();

  constructor(definition: SpecialistDefinition) {
    this.definition = definition;
    for (const tool of definition.tools) {
      if (!toolRegistry[tool.name]) {
        throw new Error(`Agent ${definition.id} lists unknown tool ${tool.name}.`);
      }
      if (tool.keepsCopy && tool.effect !== "read") {
        throw new Error(`Agent ${definition.id}: only a read can keep a copy (${tool.name}).`);
      }
      if (tool.remoteExposed && tool.effect !== "read") {
        throw new Error(`Agent ${definition.id}: only read tools may be offered to other agents (${tool.name}).`);
      }
      this.toolEffects.set(tool.name, tool);
    }
    for (const capability of definition.capabilities) {
      if (this.capabilities.has(capability.name) || this.toolEffects.has(capability.name)) {
        throw new Error(`Agent ${definition.id} defines ${capability.name} twice.`);
      }
      if (capability.remoteExposed && capability.effect !== "read") {
        throw new Error(
          `Agent ${definition.id}: only read capabilities may be offered to other agents (${capability.name}).`,
        );
      }
      this.capabilities.set(capability.name, capability);
    }
    if (!definition.noGoal) {
      this.capabilities.set(GOAL_CAPABILITY, goalCapability(this));
    }
    this.manifest = {
      id: definition.id,
      name: definition.name,
      description: definition.description,
      version: definition.version,
      location: "local",
      capabilities: this.getCapabilities(),
      tools: this.toolNames(),
    };
  }

  /** Every tool this agent may call. */
  toolNames(): string[] {
    return [...this.definition.tools.map((tool) => tool.name), ...(this.definition.sharedTools ?? [])];
  }

  /** This agent's instructions for a run (src/prompts.ts): the tools it is offered there, and
   *  whether it may change anything. */
  prompt(offered: readonly string[] = this.toolNames(), changes = true): Promise<string> {
    const { promptFile: file, area, readsIn } = this.definition;
    return promptFor({ agent: { file, area, readsIn }, tools: offered, changes });
  }

  getCapabilities(): CapabilityDescriptor[] {
    const fromTools: CapabilityDescriptor[] = this.definition.tools.map((tool) => {
      const definition = toolDefinition(tool.name);
      return {
        name: tool.name,
        description: definition?.description ?? tool.name,
        kind: "tool",
        effect: tool.effect,
        usesLlm: false,
        inputSchema: (definition?.inputSchema as JsonSchema | undefined) ?? TOOL_INPUT_FALLBACK,
      };
    });
    const own: CapabilityDescriptor[] = [...this.capabilities.values()].map((capability) => ({
      name: capability.name,
      description: capability.description,
      kind: capability.kind,
      effect: capability.effect,
      usesLlm: capability.usesLlm,
      inputSchema: capability.inputSchema,
      outputSchema: capability.outputSchema,
      examples: capability.examples,
    }));
    return [...fromTools, ...own];
  }

  /** Capabilities another agent may call over A2A. */
  remoteCapabilities(): CapabilityDescriptor[] {
    const exposed = new Set<string>([
      ...this.definition.tools.filter((tool) => tool.remoteExposed).map((tool) => tool.name),
      ...[...this.capabilities.values()].filter((item) => item.remoteExposed).map((item) => item.name),
    ]);
    return this.getCapabilities().filter((item) => exposed.has(item.name));
  }

  isRemoteExposed(capability: string): boolean {
    return this.toolEffects.get(capability)?.remoteExposed === true || this.capabilities.get(capability)?.remoteExposed === true;
  }

  retryPolicy(capability: string): RetryPolicy {
    return this.toolEffects.get(capability)?.retry ?? this.capabilities.get(capability)?.retry ?? "never";
  }

  private effectOf(capability: string): CapabilityEffect | undefined {
    return this.toolEffects.get(capability)?.effect ?? this.capabilities.get(capability)?.effect;
  }

  private toolTurn(env: ExecutionEnv, calledTools: readonly string[]): ToolTurn {
    return {
      iteration: 1,
      calledTools,
      confirmation: env.grant?.confirmation,
      userText: env.grant?.ownerText,
      ctx: env.grant?.ctx,
    };
  }

  private turnContext(request: DelegationRequest, env: ExecutionEnv, skipRecord = false): TurnContext {
    return newTurnContext({
      skipRecord,
      actor: this.definition.id,
      origin: "delegate",
      title: `${this.definition.id}.${request.capability}`,
      grant: env.grant,
      allowed: new Set(this.toolNames()),
      notAllowedMessage: `Tool is not available to the ${this.definition.name}.`,
      parentTaskId: request.taskId,
      depth: request.depth + 1,
      workflowId: request.workflowId,
      correlationId: request.correlationId,
    });
  }

  private context(request: DelegationRequest, env: ExecutionEnv): CapabilityContext {
    const turnContext = this.turnContext(request, env);
    return {
      ...env,
      request,
      agent: this,
      noteChange: () => recordDirectChange(turnContext, request.capability),
      runTool: async (name, input) => {
        const call: ToolCall = { id: `${request.taskId}:${name}`, name, input, execution: "client" };
        const outcome = await dispatchTool(call, this.toolTurn(env, [name]), turnContext);
        if (outcome.isError) {
          throw new AgentTaskError({
            code: "failed",
            message: outcome.content,
            retryable: false,
          });
        }
        return outcome.content;
      },
    };
  }

  private async run(request: DelegationRequest, env: ExecutionEnv): Promise<AgentTaskResult> {
    const effect = this.effectOf(request.capability);
    if (!effect) {
      return {
        taskId: request.taskId,
        contextId: request.contextId,
        state: "rejected",
        text: `The ${this.definition.name} has no capability "${request.capability}".`,
        error: {
          code: "unknown_capability",
          message: `Unknown capability ${request.capability}.`,
          retryable: false,
        },
      };
    }
    const tool = this.toolEffects.get(request.capability);
    const decision = authorize(env.grant, {
      // A goal is gated call by call inside its loop, not as a whole.
      effect: request.capability === GOAL_CAPABILITY ? "read" : effect,
      tool: tool?.name,
      remoteExposed: this.isRemoteExposed(request.capability),
    });
    if (!decision.ok) {
      return {
        taskId: request.taskId,
        contextId: request.contextId,
        state: env.grant ? "rejected" : "auth-required",
        text: decision.reason,
        error: { code: "not_authorized", message: decision.reason ?? "Not authorized.", retryable: false },
      };
    }
    const descriptor = this.getCapabilities().find((item) => item.name === request.capability)!;
    const problems = validateSchema(request.input, descriptor.inputSchema);
    if (problems.length > 0) {
      return {
        taskId: request.taskId,
        contextId: request.contextId,
        state: "rejected",
        text: `Invalid input: ${problems.join("; ")}`,
        error: { code: "invalid_input", message: problems.join("; "), retryable: false },
      };
    }

    this.running.set(request.taskId, {
      state: "working",
      updatedAt: new Date().toISOString(),
      contextId: request.contextId,
    });
    let result: AgentTaskResult;
    try {
      if (env.signal.aborted) {
        throw new AgentTaskError({ code: "canceled", message: "Canceled before it started.", retryable: false });
      }
      const produced = tool
        ? await this.runOwnedTool(tool, request, env)
        : await this.capabilities.get(request.capability)!.handler(request.input, this.context(request, env));
      const outputProblems = validateSchema(produced.output ?? {}, descriptor.outputSchema, "output");
      if (descriptor.outputSchema && outputProblems.length > 0) {
        throw new AgentTaskError({
          code: "invalid_output",
          message: `The result didn't match its contract: ${outputProblems.join("; ")}`,
          retryable: false,
        });
      }
      result = {
        taskId: request.taskId,
        contextId: request.contextId,
        ...(produced.incomplete
          ? { state: "failed" as const, error: { code: "incomplete" as const, message: produced.incomplete, retryable: false } }
          : { state: "completed" as const }),
        text: produced.text,
        output: produced.output,
        artifacts: produced.artifacts,
        nextAction: produced.nextAction,
      };
    } catch (error) {
      result = failureResult(request, error, effect);
    }
    this.running.set(request.taskId, {
      state: result.state,
      updatedAt: new Date().toISOString(),
      contextId: request.contextId,
    });
    if (this.running.size > 200) {
      const oldest = this.running.keys().next().value;
      if (oldest) {
        this.running.delete(oldest);
      }
    }
    console.log(
      `agent task: agent=${this.definition.id} capability=${request.capability} state=${result.state} task=${request.taskId}`,
    );
    return result;
  }

  private async runOwnedTool(
    tool: OwnedTool,
    request: DelegationRequest,
    env: ExecutionEnv,
  ): Promise<CapabilityReturn> {
    const call: ToolCall = {
      id: request.taskId,
      name: tool.name,
      input: request.input,
      execution: "client",
    };
    const outcome = await dispatchTool(call, this.toolTurn(env, [tool.name]), this.turnContext(request, env, true));
    if (outcome.isError) {
      throw new AgentTaskError({
        code: "failed",
        message: outcome.content,
        retryable: false,
        uncertain: tool.effect === "external",
      });
    }
    return {
      text: outcome.content,
      output: { ok: toolSucceeded(outcome.status) },
    };
  }

  executeTask(request: DelegationRequest, env: ExecutionEnv): Promise<AgentTaskResult> {
    return this.runOnRecord(request, env);
  }

  continueTask(request: DelegationRequest, env: ExecutionEnv): Promise<AgentTaskResult> {
    return this.runOnRecord(request, env);
  }

  /** A step whose every change is a tool call says at its end whether it started one
   *  (task_changes.ts). A capability of the agent's own that changes something never can. */
  private async runOnRecord(request: DelegationRequest, env: ExecutionEnv): Promise<AgentTaskResult> {
    const changes = this.effectOf(request.capability) !== "read" &&
      (this.toolEffects.has(request.capability) || request.capability === GOAL_CAPABILITY);
    if (!changes) return this.run(request, env);
    openTaskChanges(request.taskId, env.attempt);
    try {
      return await this.run(request, env);
    } finally {
      closeTaskChanges(request.taskId);
    }
  }

  async getTaskStatus(taskId: string): Promise<AgentTaskStatus | undefined> {
    const entry = this.running.get(taskId);
    return entry
      ? { taskId, contextId: entry.contextId, state: entry.state, updatedAt: entry.updatedAt }
      : undefined;
  }

  /** The engine aborts the task's signal; a local agent has nothing else to stop. */
  async cancelTask(taskId: string): Promise<boolean> {
    return this.running.get(taskId)?.state === "working";
  }

  async reconcile(request: DelegationRequest, env: ExecutionEnv): Promise<ReconcileVerdict> {
    const capability = this.capabilities.get(request.capability);
    if (!capability?.reconcile) {
      return "unknown";
    }
    try {
      return await capability.reconcile(request.input, this.context(request, env));
    } catch {
      return "unknown";
    }
  }
}
