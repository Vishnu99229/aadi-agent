import { attributeDiscardReplies, discardExecutionIds, rememberDiscardTranscript } from "./discard_evidence.js";
import { config } from "./config.js";
import type { LlmMessage, LlmTool, ModelRoute, ToolCall } from "./llm.js";
import { resolveAgentModel, resolveJobModel, type ReasoningTier, type ResolvedAgentModel } from "./models/agent_models.js";
import type { LocalAgentModel } from "./models/local_agent_models.js";
import { completeOnLocalModel, LocalModelUnavailable } from "./local_agent_backend.js";
import { historyForSpecialist, type ContextMeasure } from "./agents/context.js";
import { readFile } from "node:fs/promises";
import { JOB, noModelMessage } from "./model_settings.js";
import { contactQuestionAsked, contactQuestionMark } from "./contact_questions.js";
import { DRAFT_CARD_ONLY } from "./draft_confirm.js";
import { DECISION_FORMAT, bindsPresentation, callRole, decisionTools, decodeDecision, isAction } from "./turn_decision.js";
import {
  CONVERSATION_SUMMARY_KEY,
  CONVERSATION_SUMMARY_UNTIL_KEY,
  getActiveRecentMessages,
  getRecentMessages, projectHistory,
  getSetting,
  saveMessage, saveDiscardReply, type DiscardReplyPart, type StoredProvenance,
  setSetting,
  type StoredMessage,
} from "./db.js";
import { complete, promptTokens } from "./llm.js";
import type { UsageTask } from "./usage.js";
import { memoryContextBlock } from "./memory.js";
import { recentUploadLine } from "./recent_upload.js";
import {
  SPECIALIST_ONLY_TOOLS,
  TOOL_ORDER,
  tools as customTools,
  type ToolTurn,
} from "./tools/index.js";
import {
  formatPendingDraftContext,
  type SendConfirmation,
} from "./approvals.js";
import { activeEditableEmail, getPendingAction as getChatPendingAction } from "./action_context.js";
import { issueGrant, revokeGrant, type AuthGrant } from "./agents/auth.js";
import {
  closeTurnContext,
  dispatchTool,
  newTurnContext,
  type TurnContext,
} from "./agents/dispatch.js";
import { specialistFor } from "./agents/index.js";
import { toolOwnership } from "./agents/registry.js";
import { AgentTaskError, type CapabilityEffect } from "./agents/types.js";
import type { ReactionSession } from "./contextual_react.js";
import { toolSucceeded, type SettledOutcome, type ToolReceipt, type ToolStatus } from "./receipt.js";
import { isRawPayload } from "./raw_text_guard.js";
import { clearResolvedRecoveries, emailRecoveryForModel, hasEmailRecovery, recordEmailRecovery, type EmailRecovery } from "./email_recovery.js";
import {
  addEmailOutcomes, addOwnerQuestion, addOwnerView, composeEmailOutcomes, currentEmailTurn, dropConfirmation, hasEmailOutcomeLines, newEmailTurn,
  noteConfirmation, noteNoticeKind, ownerVisibleOutcomes, renderEmailOutcomes, withEmailTurn, type ComposedEmailReply,
  holdChoices, noteSettled, noteUnanswered, type OwnerQuestion, type OwnerView,
} from "./email_outcomes.js";
import { currentCorrelation } from "./execution_trace.js";
import { authoredSpan, normalizeSpans, spansLength, wholeSpan, type ExecutionRef, type ReplySpan, type SpanKind } from "./provenance.js";
import { didNotFinish, failureLine, isSilentTool, markRetried, stillUnfinished, type TurnTool, type TurnToolStatus } from "./turn_outcomes.js";
import { acceptsRetryLink, retryRecordArgument } from "./tool_executions.js";
import { FORMAT_PROBLEM_TEXT } from "./raw_text_guard.js";
import type { WorkflowToolRun } from "./agents/dispatch.js";
import {
  parseSearchSources,
  replyCitationParts,
  type SearchHit,
} from "./web_search.js";
import {
  SUMMARISE_SYSTEM,
  buildSummarizerInput,
  historyLimits,
  messageTimeTag,
  planHistoryWindow,
  redactAllSecrets,
  stubLongToolOutputs,
  summarizerTurns,
  toolRecordsContext,
  toolRowRecord,
} from "./chat_history.js";
import { draftOnRecord } from "./approval_state.js";
import { saveOwnerMessageFirst } from "./conversation_record.js";
import { maybeShadowFoldSummary } from "./local_model.js";
import { assertTestSeam } from "./test_seam.js";

const TIME_ZONE = "Asia/Kolkata";

/** What a run is for: usage logging and whether its reply is checked. Never which model. */
export type ModelTask =
  | "chat"
  | "brief"
  | "documents"
  | "meetings"
  | "drafting"
  | "command"
  | "background"
  | "vision";
const MAX_ITERATIONS = 8;

/** The meta tool Aadi uses to hand a whole turn to one specialist (agents/orchestrator.ts). */
export const HAND_OFF_TOOL = "hand_off_to_agent";
/** Aadi's own meta tools for handing out work. A specialist the turn was handed to has none. */
const ORCHESTRATION_TOOLS = [HAND_OFF_TOOL, "delegate_tasks", "continue_task", "cancel_task"] as const;

const COMMAND_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "send_email",
  "create_event",
  "book_meeting",
  "move_event",
  "cancel_scheduled_send",
  "edit_scheduled_email",
]);

/** Off leaves the tool list exactly as it was, so nothing changes for the cached prefix. */
export function defaultToolNames(sendOnCommand: boolean): string[] {
  return TOOL_ORDER.filter((name) =>
    sendOnCommand ? name !== "create_meeting" : !COMMAND_ONLY_TOOLS.has(name),
  );
}

const toolDefinitions: LlmTool[] = defaultToolNames(config.sendOnCommandEnabled).map(
  (name) => customTools[name]!.definition,
);

const SPOKEN_ANSWER_NOTE =
  "Vishnu sent this as a voice note and will only hear your answer. Write it the way you'd say it out loud: no markdown, bullet points, numbered lists, headings, links, IDs or emoji, and say times and numbers the way people say them. Keep it short and easy to listen to, a few sentences and under about 80 words. If the full answer is long, such as a list, a document or many items, say a short summary and end with exactly: Want me to send that in writing? Buttons from any card a tool made appear on your voice note, so you can say \"tap Send\" or \"tap the one you mean\".";

const WRITTEN_ANSWER_NOTE =
  "Vishnu sent this as a voice note but wants the answer in writing. Give the full, detailed text answer. If he's saying yes to your offer to send something in writing, write out in full what you summarised before.";

/** A voice turn: spoken by default; the model, reading what he said, may switch the answer
 *  to writing with answer_in_writing. No phrase list decides it. */
const VOICE_ANSWER_NOTE = `${SPOKEN_ANSWER_NOTE} If he asks for the answer in writing (as text, written down, as a list he can keep), or says yes to your earlier offer to send something in writing, call answer_in_writing first and then give the full written answer instead: ${WRITTEN_ANSWER_NOTE}`;

const SEND_ON_COMMAND_NOTE =
  "Sending email: when Vishnu tells you in this message, in any language, to send an email or to reply to someone, call send_email straight away with the names as he said them. It finds the address and writes the email, so never ask him for an address or for wording first, and don't look the address up yourself. Ask him only when send_email tells you to. Use confirm_send_pending_draft for delivery of an existing draft. A bare affirmation can confirm only the live card the current message replies to. Resolve references to an existing email against its delivery record. Use query_state to report an earlier delivery. Only a distinct owner request for another delivery can authorize composing again. When the owner asks for follow-ups on this turn’s delivery, call start_sequence with source current_send after the send tool returns. draft_new_email and draft_reply are for when he says draft, write or prepare. \"Remind me to email X\" stays set_reminder, and \"follow up on my email to X\" or \"remind me to follow up with X\" is start_sequence. Calendar: when he tells you to create an event, block his calendar or add something to it, call create_event right away, on the work calendar and 30 minutes unless he said otherwise, and don't ask which calendar or how long; to meet with someone, call book_meeting with the names as he said them; to delete, cancel or move an event, call delete_calendar_event or move_event. None of these needs a card or a tap, and create_meeting is unavailable. Use propose_calendar_event only when he says propose or park. For add_calendar_attendee, pass the name as he said it in attendee_email. Sending later: when he says send on Monday or a date or time, call send_email with send_on (and send_time if he gave one), and a short subject for a new email; these timers do exist. A date inside what the email should say isn't a send date. To cancel one, call cancel_scheduled_send; to change one that has no Gmail draft, call edit_scheduled_email (one scheduled from a draft changes with update_draft).";

/**
 * What every turn of one agent is told, word for word the same on each turn: it goes after
 * the agent's prompt in the part providers cache, not into the per-turn context. Depends
 * only on the agent and the send-on-command setting, both fixed for the process, so the
 * cached prefix stays the same from turn to turn.
 */
function standingInstructions(agent: ReturnType<typeof specialistFor>): string {
  return [
    config.sendOnCommandEnabled && (!agent || agent.usesCommandTools())
      ? SEND_ON_COMMAND_NOTE
      : "",
    // Aadi's own prompt says this already (Documents).
    agent
      ? "If Vishnu asked a specific question about a document or photo, answer only that question. Do not dump a full summary unless he asked for a summary."
      : "",
  ].filter(Boolean).join("\n");
}

/** An agent's prompt with its standing instructions: the system text that is cached. */
/** The decision contract is for interactive turns; a read-only generator (the morning
 *  brief) answers in plain text and never gets it (RunAgentOptions.generator). */
function cacheablePrompt(prompt: string, agent: ReturnType<typeof specialistFor>, generator = false): string {
  return `${prompt.trim()}\n\n${standingInstructions(agent)}${generator ? "" : `\n\n${DECISION_FORMAT}`}`;
}

function formatCurrentTime(): string {
  return new Intl.DateTimeFormat("en-IN", {
    dateStyle: "full",
    timeStyle: "long",
    timeZone: TIME_ZONE,
  }).format(new Date());
}

export { setToolInterceptorForTests } from "./agents/dispatch.js";

/** What a meta-tool tells the loop to do besides answering the model. */
export interface MetaToolResult {
  content: string;
  isError?: boolean;
  /** Give the loop Aadi's own prompt and every tool from here on. */
  widen?: boolean;
  /**
   * Aadi handed the whole turn to one specialist (hand_off_to_agent): the loop
   * carries on as that agent, with its prompt, model setting and tools, plus
   * these meta tools (handing the turn back). The reverse of widen.
   */
  narrow?: { agentId: string; metaTools: readonly MetaTool[] };
  /** End the loop now with this as the reply. */
  stop?: string;
  /**
   * Tools that other agents ran while carrying this out. They are this turn's
   * records exactly as if called here, for the turn's code-written outcome lines.
   */
  toolsRun?: readonly WorkflowToolRun[];
  /** The work is paused for Vishnu's answer or still running elsewhere. */
  deferred?: boolean;
}

/**
 * A tool the loop's caller carries out itself: handing work to other agents,
 * asking for more input, or handing the turn back to Aadi. These are never part
 * of TOOL_ORDER, so the cached tool prefix is unchanged.
 */
export interface MetaTool {
  definition: Extract<LlmTool, { type: "function" }>;
  handler: (input: unknown, turn: ToolTurn) => Promise<MetaToolResult> | MetaToolResult;
}

/** Filled in by runAgent so the caller can see what the turn did and cost. */
export interface RunReport {
  agentId: string;
  llmCalls: number;
  costUsd: number;
  /** Context size of the first call. */
  inputTokens: number;
  /** Every call's input, cache included, and output. */
  totalInputTokens: number;
  outputTokens: number;
  backend?: string;
  /** The agent whose model setting this run used ("aadi" or a specialist id). */
  modelAgent?: string;
  /** The model the agent's setting put first for this run. */
  primaryModel?: string;
  /** What answered each model call, in order. */
  servedModels: string[];
  /** Model calls answered by something other than the primary. */
  fallbacks: number;
  /** Milliseconds from the start of the run to the first model answer. */
  firstModelMs?: number;
  /** Tool calls the dispatcher refused for lack of authorization. */
  authRefused?: number;
  /** Time spent queued in the global scheduler (model and tool slots). */
  queueMs?: number;
  /** Tool calls answered from the shared result cache. */
  cacheHits?: number;
  /** Context this run was given, against what it would have been given uncompressed. */
  context?: ContextMeasure;
  /** The run ended with a checked answer and no failed tool. */
  succeeded?: boolean;
  widened: boolean;
  /** Aadi handed this turn to a specialist, which answered it. */
  handedOffTo?: string;
  stopped?: string;
  /** Who wrote `stopped` when it is a question for him: the runtime (a clarify field's
   *  fixed question) or a model (request_input). Unset: not a question, or a model. */
  stoppedBy?: "runtime" | "model";
  /** The named fields his answer to `stopped` fills, when the runtime asked. */
  stoppedFields?: string[];
  /** The stop was "which person do you mean?": Vishnu's answer re-runs his request. */
  contactQuestion?: boolean;
  tools: Array<{ tool: string; owner: string; ok: boolean; reused?: boolean; ms: number }>;
}

export function newRunReport(): RunReport {
  return {
    agentId: "aadi",
    llmCalls: 0,
    costUsd: 0,
    inputTokens: 0,
    totalInputTokens: 0,
    outputTokens: 0,
    servedModels: [],
    fallbacks: 0,
    widened: false,
    tools: [],
  };
}

/** Where a delegated run sits in its workflow, and what it may do. */
export interface DelegationContext {
  grant?: AuthGrant;
  parentTaskId: string;
  workflowId: string;
  correlationId: string;
  depth: number;
  signal?: AbortSignal;
  budgetUsd?: number;
  /** Shared by every goal loop of the workflow: calls, spend and time. */
  meter?: { reserve(): string | undefined; add(costUsd: number): void };
}

function sendIntentContext(confirmation: SendConfirmation | undefined): string {
  if (!confirmation) {
    return "";
  }
  // The chat's open draft is marked in the list, so both views name the same draft.
  const active = activeEditableEmail(getChatPendingAction(confirmation.chatId));
  return formatPendingDraftContext(confirmation, active?.draftId ? { draftId: active.draftId, account: active.account } : undefined);
}

/** What this loop may call and how each call is carried out. */
interface ToolScope {
  turnContext: TurnContext;
  meta: Map<string, MetaTool>;
  widen: () => void;
  narrow: (target: { agentId: string; metaTools: readonly MetaTool[] }) => void;
  stop: (reply: string) => void;
  /** Records tools that ran on this loop's behalf inside a delegated job. */
  credit: (runs: readonly WorkflowToolRun[]) => void;
}

type AgentToolResult = Extract<LlmMessage, { role: "tool" }> & {
  emailRecovery?: EmailRecovery;
  delegatedRuns?: readonly WorkflowToolRun[];
  /** Turn-wide execution identity of the call (not the provider tool-call id). */
  executionId?: string;
  /** Earlier executions this completed call resolved, as the dispatcher established them. */
  resolves?: string[];
  /** A failed or refused call a later call may link to with retry_of: the record-id argument it must keep. */
  retryLink?: string;
  /** Ids of the outcomes the tool's write recorded (deliveries, cards). */
  recordIds?: string[];
  /** What code already showed Vishnu for this call's writes (its card, its outcome line). */
  shownToOwner?: string[];
  /** The tool's own confirmation of a change it completed (confirmAction), shown from the journal. */
  confirmation?: string;
  /** The records that confirmation is about (provenance only; never sent to the model). */
  confirmationResources?: string[];
  /** Earlier confirmations this call undid (withdrawConfirmation). */
  withdrawn?: string[];
  /** How the call ended, from the dispatcher's records (F05). Absent for a meta tool. */
  status?: ToolStatus;
  /** What the owner must answer before the call can go on, from its records. */
  ownerQuestions?: readonly OwnerQuestion[];
  /** A verified read he asked to see. */
  ownerViews?: readonly OwnerView[];
  /** What the call settled where it happened, other than a completed change. Never sent to the model. */
  settled?: readonly SettledOutcome[];
};

/**
 * Evidence for planning the next dependent step. The owner-facing report
 * always comes from the journal, independent of this model context.
 */
function toolResultForModel(result: AgentToolResult): LlmMessage {
  const { emailRecovery, delegatedRuns, recordIds: _recordIds, executionId, resolves: _resolves, retryLink, shownToOwner, status: _status, confirmation: _confirmation, confirmationResources: _confirmationResources, withdrawn: _withdrawn, ownerQuestions: _questions, ownerViews: _views, settled: _settled, ...raw } = result;
  const content = emailRecovery
    ? raw.content.replace(/\bTry again\./gi, "").trim() + emailRecoveryForModel(emailRecovery, executionId)
    : raw.content + (retryLink && executionId ? retryLinkForModel(executionId, retryLink) : "");
  const delegatedRecoveries = delegatedRuns?.flatMap(run =>
    run.emailRecovery ? [emailRecoveryForModel(run.emailRecovery, run.executionId)] : [],
  ).join("") ?? "";
  const shown = shownToOwner && shownToOwner.length > 0
    ? `\n\nRecorded outcomes: ${JSON.stringify(shownToOwner)}.`
    : "";
  return { ...raw, content: content + delegatedRecoveries + shown };
}

/**
 * How the model links a corrected attempt to this failed one. Only a link the dispatcher
 * validates (same tool, same record id, see tool_executions) clears the failure Vishnu is shown.
 */
function retryLinkForModel(executionId: string, recordArgument: string): string {
  return `\n\nThis attempt is recorded as execution ${JSON.stringify(executionId)}. If you make this same change again on the same ${recordArgument} with corrected arguments, pass retry_of=${JSON.stringify(executionId)}. Its failure is cleared only if that call completes on the same ${recordArgument}; otherwise it stays shown.`;
}

/** Statuses of a call that did not happen, which a later linked call may resolve. */
const LINKABLE_FAILURE: ReadonlySet<ToolStatus> = new Set<ToolStatus>(["failed", "refused", "expired", "cancelled"]);

/** Every tool call goes to the agent that owns the tool, through the dispatcher. */
async function runTool(
  call: ToolCall,
  turn: ToolTurn,
  state: ToolScope,
): Promise<AgentToolResult> {
  const meta = state.meta.get(call.name);
  if (meta) {
    if (state.turnContext.emailTurn.uncertain) {
      return { role: "tool", toolCallId: call.id, content: "An email write is unconfirmed. Use read-only tools to check its status.", isError: true };
    }
    try {
      const result = await meta.handler(call.input, turn);
      if (result.deferred && state.turnContext.emailTurn.report) {
        state.turnContext.emailTurn.report.deferred = true;
        state.turnContext.emailTurn.report.locked = true;
      }
      if (result.widen) {
        state.widen();
      }
      if (result.narrow) {
        state.narrow(result.narrow);
      }
      if (result.stop !== undefined) {
        state.stop(result.stop);
      }
      if (result.toolsRun && result.toolsRun.length > 0) {
        state.credit(result.toolsRun);
      }
      const delegatedShown = ownerVisibleOutcomes((result.toolsRun ?? []).flatMap((run) => run.emailOutcomes ?? []));
      return {
        role: "tool",
        toolCallId: call.id,
        content: result.content,
        delegatedRuns: result.toolsRun,
        ...(delegatedShown.length > 0 ? { shownToOwner: delegatedShown } : {}),
        ...(result.isError ? { isError: true } : {}),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { role: "tool", toolCallId: call.id, content: `Tool failed: ${message}`, isError: true };
    }
  }
  const outcome = await dispatchTool(call, turn, state.turnContext);
  // His confirmation is code's to show: the model is told it is already on screen.
  const shown = [...ownerVisibleOutcomes(outcome.emailOutcomes ?? []), ...(outcome.confirmation ? [outcome.confirmation] : [])];
  const retryLink = outcome.executionId && !outcome.emailRecovery && LINKABLE_FAILURE.has(outcome.status) && acceptsRetryLink(call.name)
    ? retryRecordArgument(call.name)
    : undefined;
  return {
    role: "tool",
    toolCallId: call.id,
    content: outcome.content,
    status: outcome.status,
    ...(outcome.executionId ? { executionId: outcome.executionId } : {}),
    ...(outcome.resolves?.length ? { resolves: outcome.resolves } : {}),
    ...(retryLink ? { retryLink } : {}),
    ...(outcome.emailRecovery ? { emailRecovery: outcome.emailRecovery } : {}),
    ...(outcome.emailOutcomes?.length ? { recordIds: outcome.emailOutcomes.map((item) => item.id) } : {}),
    ...(shown.length > 0 ? { shownToOwner: shown } : {}),
    ...(outcome.confirmation ? { confirmation: outcome.confirmation } : {}),
    ...(outcome.confirmationResources?.length ? { confirmationResources: outcome.confirmationResources } : {}),
    ...(outcome.withdrawn?.length ? { withdrawn: outcome.withdrawn } : {}),
    ...(outcome.ownerQuestions?.length ? { ownerQuestions: outcome.ownerQuestions } : {}),
    ...(outcome.ownerViews?.length ? { ownerViews: outcome.ownerViews } : {}),
    ...(outcome.settled?.length ? { settled: outcome.settled } : {}),
    ...(outcome.isError ? { isError: true } : {}),
  };
}

/** A tool's outcome for the turn's code-written lines, from the call's own records. */
function toolStatus(status: ToolStatus, recovery: EmailRecovery | undefined): TurnToolStatus {
  const reason = recovery?.reason;
  if (reason === "write_unconfirmed") {
    return "uncertain";
  }
  // Approval is a separate pending step, never a failed draft creation.
  if (reason === "approval_required") return "ok";
  if (toolSucceeded(status) && !recovery) {
    return "ok";
  }
  // Nothing needed doing or nothing matched: nothing changed, and nothing failed.
  if (status === "no_op" && !recovery) {
    return "no_op";
  }
  if (
    reason === "provider_read_failed" || reason === "provider_rejected" || reason === "card_not_shown" ||
    reason === "draft_missing" || reason === "message_missing" || reason === "draft_closed"
  ) {
    return "failed";
  }
  if (reason) {
    return "refused";
  }
  if (status === "uncertain") {
    return "uncertain";
  }
  return status === "failed" || status === "expired" ? "failed" : "refused";
}

/** Under a reply cut short by a step limit: that it is partial, in his words, not the loop's. */
const PARTIAL_REPLY_NOTE = "I couldn't get through all of that in one go, so this may be incomplete.";

function saveAssistantReply(reply: string, save: boolean, parts?: DiscardReplyPart[], provenance?: StoredProvenance): string {
  if (!save) return reply;
  const journal = currentEmailTurn();
  const ids = discardExecutionIds(journal);
  if (journal && ids.length && parts) {
    try {
      saveDiscardReply(reply, parts.filter(part => part.length > 0), ids, provenance);
      rememberDiscardTranscript(journal, reply);
      return reply;
    } catch {
      // The transaction rolled back. Preserve the original transcript on audit failure.
      console.error("Discard reply provenance could not be saved.");
    }
  }
  saveMessage("assistant", reply, null, provenance);
  if (journal && ids.length && parts) rememberDiscardTranscript(journal, reply);
  return reply;
}

/** The owner turn or correlation a reply belongs to, for its provenance row. */
function replyOrigin(options: Pick<RunAgentOptions, "sendConfirmation">): string | null {
  const confirmation = options.sendConfirmation;
  return confirmation ? `telegram:${confirmation.chatId}:${confirmation.messageId}` : currentCorrelation() ?? null;
}

/**
 * Who wrote each part of a stored reply (provenance.ts): the report's own spans, with the
 * execution each line was read from, then the body by the parts the composer recorded.
 * A body part written by code establishes no execution; only report lines can.
 */
function replySpans(text: string, composed: ComposedEmailReply | undefined, body: readonly DiscardReplyPart[] | undefined): ReplySpan[] {
  const bodySpans: ReplySpan[] = (body ?? []).flatMap((part) => authoredSpan(part.origin, part.length));
  const prefixLength = text.length - spansLength(bodySpans);
  const prefix = composed && spansLength(composed.prefix) === prefixLength
    ? composed.prefix
    : authoredSpan("code", prefixLength);
  const spans = normalizeSpans([...prefix, ...bodySpans]);
  return spansLength(spans) === text.length ? spans : wholeSpan(text, "unattributed");
}

export interface RunAgentOptions {
  saveUserMessage?: boolean;
  saveAssistantMessage?: boolean;
  /** Persisted model task. Omitted = chat. */
  task?: ModelTask;
  /** usage_log task. Omitted = derived from task. */
  usageTask?: UsageTask;
  skipHistory?: boolean;
  /** User's own words, without quoted-message context, for tool guards. */
  guardText?: string;
  /** Set only for Vishnu's own chat message (typed or voice). Enables
   *  confirm_send_pending_draft for drafts shown before that message. */
  sendConfirmation?: SendConfirmation;
  /** Telegram context so react_to_message can call ctx.react. */
  ctx?: { react: (emoji: string) => Promise<unknown> };
  /** Parallel 👀 / 👍 on Vishnu's message when this turn uses tools. */
  reactions?: ReactionSession;
  /** A voice note from Vishnu: answer as speech, or in full writing when he asked. */
  voiceAnswer?: "voice" | "spoken" | "written";
  /** When set, only these tools are offered and executed. */
  toolNames?: readonly string[];
  /** Run as this specialist: its own prompt and only its own tools. */
  agentId?: string;
  /** Tools the caller carries out itself. Offered after the fixed tool list. */
  metaTools?: readonly MetaTool[];
  /** Set when this run is a task Aadi delegated, not a chat turn. */
  delegation?: DelegationContext;
  /** Filled in with what the run did and cost. */
  report?: RunReport;
  /** Extra lines for the part of the system prompt that changes each turn. */
  extraContext?: string;
  /** Fewer steps than the default limit, for a delegated task. */
  maxIterations?: number;
  /**
   * The agent doing the reasoning ("aadi" or a specialist id). When set, the
   * model comes from that agent's own model setting, not from task or backend.
   */
  modelAgent?: string;
  /**
   * A job's own role (model_settings JOB) in place of an agent's models: the
   * morning brief, a draft edit, a note follow-up. Unset answers in code.
   */
  modelRole?: string;
  /** A goal's complexity, which replaces the agent's own tier for this run. */
  modelTier?: ReasoningTier;
  /**
   * A background generator that writes text from his records and changes nothing (the
   * morning brief). It answers in plain text, outside the chat decision contract: no
   * decision envelope, no status line, no outcome report. It is offered and may run only
   * read tools, and no meta tools: its permissions are never wider than a read.
   */
  generator?: true;
}

type FoldSummaryResult = {
  summary: string;
  input: string;
  cloudBackend: string;
  cloudModel: string;
};

async function summariseOlderMessages(
  older: StoredMessage[],
  previous: string,
): Promise<FoldSummaryResult> {
  // Tool rows go in as their call lines, never their results (summarizerTurns).
  const input = buildSummarizerInput(summarizerTurns(projectHistory(attributeDiscardReplies(older))), previous);
  const result = await complete({
    role: JOB.conversationSummary,
    effort: "low",
    cacheTtl: "5m",
    task: "other",
    maxTokens: 500,
    tools: [],
    system: {
      cacheable: SUMMARISE_SYSTEM,
    },
    messages: [
      {
        role: "user",
        content: input,
      },
    ],
  });
  const summary = redactAllSecrets(
    result.textParts.join("\n").trim() || previous,
  );
  const cloudBackend = result.servedBy ?? JOB.conversationSummary;
  const cloudModel = result.servedModel ?? cloudBackend;
  return { summary, input, cloudBackend, cloudModel };
}

/** Earlier conversation for the model: his messages and the replies he was shown, nothing
 *  else. His messages carry the time he sent them (messageTimeTag), so how old a question
 *  or detail is can be read; this turn's own message is added by the caller without one. */
function storedToLlmMessages(stored: StoredMessage[]): LlmMessage[] {
  const out: LlmMessage[] = [];
  for (const message of stored) {
    // A stored tool result is the system's record of a call, not Aadi's words. It is never a
    // reply turn; the system context lists the call (toolRecordsContext), without its result.
    if (message.role === "tool") {
      continue;
    }
    if (message.role === "user") {
      const tag = messageTimeTag(message.created_at);
      out.push({ role: "user", content: tag ? `${tag} ${message.content}` : message.content });
      continue;
    }
    const last = out.at(-1);
    if (last && last.role === "assistant") {
      last.textParts.push(message.content);
    } else {
      out.push({
        role: "assistant",
        textParts: [message.content],
        toolCalls: [],
      });
    }
  }
  return out;
}

async function historyForAgent(skipHistory: boolean): Promise<{
  summary: string;
  messages: StoredMessage[];
  /** The window's tool calls, as code-written lines for the system context. */
  records: string;
}> {
  if (skipHistory) {
    return { summary: "", messages: [], records: "" };
  }
  // keepMax counts messages only; tool rows ride along as log lines, so read enough rows
  // for a full window of messages with their tool rows, plus the blocks that may fold.
  const lookback = historyLimits().keepMax * 2 + historyLimits().fold * 5;
  const all = getRecentMessages(lookback);
  const storedUntil = Number(getSetting(CONVERSATION_SUMMARY_UNTIL_KEY) ?? 0);
  let summary = getSetting(CONVERSATION_SUMMARY_KEY) ?? "";
  const plan = planHistoryWindow(all, storedUntil);
  // The plan's blocks have long tool rows stubbed, and a stub has no ids: the summary is
  // written from the stored rows (only tool rows ever differ), so its references survive.
  const stored = new Map(all.map((message) => [message.id, message]));
  let foldedBlocks = 0;
  for (const block of plan.folds) {
    const last = block.at(-1);
    if (!last) {
      continue;
    }
    try {
      const folded = await summariseOlderMessages(
        block.map((message) => stored.get(message.id) ?? message),
        summary,
      );
      summary = folded.summary;
      foldedBlocks += 1;
      setSetting(CONVERSATION_SUMMARY_KEY, summary);
      setSetting(CONVERSATION_SUMMARY_UNTIL_KEY, String(last.id));
      console.log(
        `history fold: count=${block.length} until_id=${last.id}`,
      );
      // Shadow only after cloud fold succeeded and was saved. Never await.
      maybeShadowFoldSummary({
        input: folded.input,
        cloudSummary: summary,
        cloudBackend: folded.cloudBackend,
        cloudModel: folded.cloudModel,
        untilId: last.id,
      });
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`Conversation summary failed (${errorType}).`);
      break;
    }
  }
  const dropped = plan.folds
    .slice(0, foldedBlocks)
    .reduce((count, block) => count + block.length, 0);
  const kept = all.filter((message) => message.id > storedUntil).slice(dropped);
  return {
    summary,
    messages: stubLongToolOutputs(projectHistory(kept)),
    // From the stored rows: their ids are what the log points to, and a stub has none.
    // Calls on one email draft are grouped under it, with its state on record now.
    records: toolRecordsContext(kept, draftOnRecord),
  };
}

/** Test seam: same fold path runAgent uses, including fire-and-forget shadow. */
export async function historyForAgentForTests(skipHistory = false): Promise<{
  summary: string;
  messages: StoredMessage[];
  records: string;
}> {
  assertTestSeam("historyForAgentForTests");
  return historyForAgent(skipHistory);
}

function usageTaskForAgent(task: ModelTask | undefined): UsageTask {
  switch (task) {
    case "brief":
      return "brief";
    case "documents":
      return "document";
    case "meetings":
      return "meeting_brief";
    case "drafting":
      return "drafting";
    default:
      return "chat";
  }
}

/** Why a laptop-model run fell back to cloud. Logged for diagnostics, never added to his reply. */
type LocalNote = "unreachable" | "slow" | "error" | "memory" | "tool";

/** A specialist's run on the laptop model: its own read tools only, one deadline for the whole run. */
interface LocalRun {
  model: LocalAgentModel;
  readTools: ReadonlySet<string>;
  deadline: number;
}

/** The local run asked for a tool it isn't given, so the turn is rerun on cloud. */
class LocalRunAbort extends Error {
  constructor(
    readonly reason: "memory" | "tool",
    tool: string,
  ) {
    super(`the local run called ${tool}`);
    this.name = "LocalRunAbort";
  }
}

/**
 * A run that starts on the laptop model, or an ordinary run. The rule is
 * structural, never a reading of his words: the laptop model is only ever given
 * its agent's read tools, and a call to anything else (a write, a tool it wasn't
 * given, or handing the turn back to Aadi) stops the run before the call runs
 * and the turn reruns on cloud (LocalRunAbort).
 */
function localPlan(
  options: RunAgentOptions,
): { model: LocalAgentModel; readTools: Set<string> } | undefined {
  if (options.toolNames || !options.modelAgent || options.agentId !== options.modelAgent) {
    return undefined;
  }
  const model = resolveAgentModel(options.modelAgent, { tier: options.modelTier }).local;
  const specialist = model ? specialistFor(options.modelAgent) : undefined;
  if (!model || !specialist) {
    return undefined;
  }
  return {
    model,
    readTools: new Set(specialist.definition.tools.filter((tool) => tool.effect === "read").map((tool) => tool.name)),
  };
}

/**
 * One agent turn. An agent switched to the laptop model (Knowledge only; see
 * local_agent_models.ts) answers there first with its read tools. If the laptop
 * can't be reached, is too slow, or the turn needs anything else, the same turn
 * runs on the agent's cloud models with its normal tools; why is logged, not added to the reply.
 */
export async function runAgent(
  userText: string,
  options: RunAgentOptions = {},
): Promise<string> {
  if (!currentEmailTurn()) {
    const journal = newEmailTurn();
    return withEmailTurn(journal, async () => {
      try {
        const reply = await runAgent(userText, options);
        return options.delegation || options.generator ? reply : renderEmailOutcomes(journal, reply);
      } catch (error) {
        if (options.delegation || options.generator || !hasEmailOutcomeLines(journal)) throw error;
        const composed = composeEmailOutcomes(journal, "");
        const reply = composed.text;
        // Every outcome is already on its card: the failure is still reported as a failure.
        if (!reply) throw error;
        return saveAssistantReply(reply, options.saveAssistantMessage ?? true, [{ origin: "code", length: reply.length }],
          { source: "agent", originId: replyOrigin(options), spans: replySpans(reply, composed, []) });
      }
    });
  }
  const plan = localPlan(options);
  if (!plan) {
    return runAgentLoop(userText, options);
  }
  const startedAt = Date.now();
  const localReport = options.report ? newRunReport() : undefined;
  try {
    const reply = await runAgentLoop(
      userText,
      // Nothing is saved until the laptop has answered: a fallback saves its own turn.
      { ...options, saveUserMessage: false, saveAssistantMessage: false, report: localReport },
      { model: plan.model, readTools: plan.readTools, deadline: startedAt + plan.model.totalTimeoutMs },
    );
    saveTurnOpening(userText, options.saveUserMessage ?? true, options.saveAssistantMessage ?? true);
    if (options.saveAssistantMessage ?? true) {
      const composed = composeEmailOutcomes(currentEmailTurn()!, reply);
      saveMessage("assistant", composed.text, null, {
        source: "local_model", originId: replyOrigin(options),
        spans: replySpans(composed.text, composed, authoredSpan("model", composed.body.length)),
      });
    }
    if (options.report && localReport) {
      Object.assign(options.report, localReport);
    }
    const ms = Date.now() - startedAt;
    console.log(`local model: agent=${options.modelAgent} model=${plan.model.model} answered ms=${ms}`);
    return reply;
  } catch (error) {
    const note: LocalNote | undefined =
      error instanceof LocalModelUnavailable || error instanceof LocalRunAbort ? error.reason : undefined;
    if (!note) {
      throw error;
    }
    console.log(
      `local model: agent=${options.modelAgent} model=${plan.model.model} fell back to cloud reason=${note} ms=${Date.now() - startedAt}`,
    );
    return runAgentLoop(userText, options);
  }
}

/**
 * The turn's opening row: the prompt, when the run stores it. A run that stores only its
 * reply, inside his own turn, stores his own words first so the reply never precedes them.
 */
function saveTurnOpening(userText: string, saveUser: boolean, saveAssistant: boolean): void {
  if (saveUser) {
    saveMessage("user", userText);
  } else if (saveAssistant) {
    saveOwnerMessageFirst();
  }
}

async function runAgentLoop(
  userText: string,
  options: RunAgentOptions,
  local?: LocalRun,
): Promise<string> {
  const saveUserMessage = options.saveUserMessage ?? true;
  const saveAssistantMessage = options.saveAssistantMessage ?? true;
  let presentedState: ComposedEmailReply["status"];
  const saveReply = (reply: string, save: boolean, parts?: DiscardReplyPart[]): string => {
    if (save) {
      const journal = currentEmailTurn();
      const composed = journal && !options.delegation && !options.generator ? composeEmailOutcomes(journal, reply) : undefined;
      presentedState = composed?.status;
      const text = composed ? composed.text : reply;
      // A schedule card already went through outbound history. Its silent
      // delivery marker is not another conversational response.
      const scheduleOnly = text === DRAFT_CARD_ONLY && !options.delegation &&
        journal && [...journal.writes.values()].some(write => write.scheduleCard);
      if (text.trim() && !scheduleOnly) {
        const body = composed?.body === "" ? [] : parts ?? [{ origin: "code" as const, length: reply.length }];
        const prefix = text.length - body.reduce((sum, part) => sum + part.length, 0);
        // The report keeps its own authors: a model-written question in it stays the model's.
        const head: DiscardReplyPart[] = composed && spansLength(composed.prefix) === prefix
          ? composed.prefix.map(span => ({ origin: span.origin, length: span.length }))
          : [{ origin: "code", length: prefix }];
        saveAssistantReply(text, true, options.delegation ? undefined : [...head, ...body], {
          source: options.delegation ? "delegation" : "agent",
          originId: replyOrigin(options),
          spans: replySpans(text, composed, body),
        });
      }
    }
    return reply;
  };
  const promptUrl = new URL("../prompts/system.md", import.meta.url);
  const specialist = options.agentId ? specialistFor(options.agentId) : undefined;
  if (options.agentId && !specialist) {
    throw new Error(`Unknown agent: ${options.agentId}`);
  }
  // Aadi's own prompt is read only when Aadi's loop runs (or a specialist hands back).
  const readAadiPrompt = async (): Promise<string> => (await readFile(promptUrl, "utf8")).trim();
  const report = options.report;
  if (report) {
    report.agentId = specialist?.definition.id ?? "aadi";
  }
  // A job's run (the brief, a draft edit) reasons on that job's own role; every
  // other run on an agent's own models: the specialist's, or Aadi's for documents
  // and forwards. Nothing else is ever used.
  const modelAgentId = options.modelAgent ?? specialist?.definition.id ?? "aadi";
  let resolved: ResolvedAgentModel = options.modelRole
    ? resolveJobModel(options.modelRole, { tier: options.modelTier })
    : resolveAgentModel(modelAgentId, { tier: options.modelTier });
  const routeFor = (value: ResolvedAgentModel): ModelRoute => ({ agentId: value.agentId, models: value.models });
  let route = routeFor(resolved);
  /** What the run asked for first: the route's first model key. */
  let primaryKey: string = local ? `local:${local.model.model}` : (route.models[0]?.key ?? resolved.primaryRole);
  if (report) {
    report.backend = primaryKey;
    report.modelAgent = resolved.agentId;
    report.primaryModel = primaryKey;
  }
  console.log(
    `agent model: agent=${resolved.agentId} tier=${resolved.tier} route=[${resolved.models.map((spec) => spec.key).join(", ")}]${resolved.skipped.length > 0 ? ` skipped=[${resolved.skipped.map((item) => `${item.key}:${item.reason}`).join("; ")}]` : ""}${local ? ` local=${local.model.model}` : ""}`,
  );
  if (!local && !resolved.primarySet) {
    // Never another model in its place, and checked before history is loaded or
    // folded: he is told, in code, with no model call of any kind.
    console.log(`agent model: ${resolved.primaryRole} is not set; answered in code.`);
    saveTurnOpening(userText, saveUserMessage, saveAssistantMessage);
    return saveReply(noModelMessage(resolved.primaryRole), saveAssistantMessage);
  }
  const basePrompt = specialist ? await specialist.prompt() : await readAadiPrompt();
  const recentUpload = recentUploadLine();
  // Read before this turn is saved, so the recent turns are the ones before his message;
  // the query embedding overlaps loading history and never fails the turn. Only the active
  // conversation steers the search: nothing from before the history boundary.
  const memoriesPending = memoryContextBlock(
    userText,
    projectHistory(getActiveRecentMessages(6).filter((message) => !message.tool_name)),
  ).catch((error: unknown) => {
    console.error(`memory-retrieval: failed (${error instanceof Error ? error.name : "UnknownError"}).`);
    return "Memory search failed for this message, so saved memories weren't searched. If he asks about something saved, say memory search is degraded.";
  });
  // A specialist's own turn gets the same bounded recent window whatever the request
  // says, with earlier tool output as references. Aadi keeps its full folded window.
  let history: { summary: string; messages: StoredMessage[]; records?: string };
  let historyRefs: string[] = [];
  /** A specialist's bounded window, read before this turn's own message is saved. */
  const specialistWindow = () => {
    const compressStarted = Date.now();
    const storedUntil = Number(getSetting(CONVERSATION_SUMMARY_UNTIL_KEY) ?? 0);
    // The stored rows: references come from them before any stub (historyForSpecialist).
    const recent = getRecentMessages(historyLimits().keepMax).filter((message) => message.id > storedUntil);
    return historyForSpecialist(options.guardText ?? userText, projectHistory(recent), getSetting(CONVERSATION_SUMMARY_KEY) ?? "", compressStarted);
  };
  const historyLoaded = !options.delegation && options.skipHistory !== true;
  if (specialist && historyLoaded) {
    const compressed = specialistWindow();
    history = { summary: compressed.summary, messages: compressed.messages };
    historyRefs = compressed.refs;
    if (report) {
      report.context = compressed.measure;
    }
  } else {
    history = await historyForAgent(options.skipHistory === true);
  }
  // Read now, while it matches what Aadi was given: the window a hand-off narrows to.
  const handOffWindow = !specialist && historyLoaded && options.metaTools?.some((tool) => tool.definition.name === HAND_OFF_TOOL)
    ? specialistWindow()
    : undefined;
  const memories = await memoriesPending;
  saveTurnOpening(userText, saveUserMessage, saveAssistantMessage);
  // records: the window's tool calls (toolRecordsContext). Only Aadi's own window holds tool
  // rows; a specialist's window, also after a hand-off, has references instead.
  const dynamicContext = (summary: string, refs: readonly string[], records = ""): string => [
      `Current date and time in ${TIME_ZONE}: ${formatCurrentTime()}`,
      // The standing instructions (delivery, send on command, documents) are in the cached
      // prompt (cacheablePrompt); only what changes from turn to turn is here.
      options.extraContext ?? "",
      // The drafts' own list sits with the approvals and open email above: one current state.
      sendIntentContext(options.sendConfirmation),
      options.voiceAnswer === "voice"
        ? VOICE_ANSWER_NOTE
        : options.voiceAnswer === "spoken"
        ? SPOKEN_ANSWER_NOTE
        : options.voiceAnswer === "written"
          ? WRITTEN_ANSWER_NOTE
          : "",
      recentUpload,
      memories,
      summary
        ? `Older conversation (reported speech, including any action claims). Preserve who said what. Use records for email outcomes, current state for open items, and recent messages for corrections:\n${summary}`
        : "",
      records,
      refs.length > 0
        ? `Earlier tool results referenced (open with your tools if needed): ${refs.join(", ")}`
        : "",
    ]
      .filter(Boolean)
      .join("\n");
  const system = {
    cacheable: cacheablePrompt(basePrompt, specialist, options.generator === true),
    dynamic: dynamicContext(history.summary, historyRefs, history.records ?? ""),
  };

  const messages: LlmMessage[] = storedToLlmMessages(history.messages);
  /** How many of the messages are earlier conversation, before this turn's own message. */
  let historyCount = messages.length;
  messages.push({ role: "user", content: userText });

  const task = options.task ?? "chat";
  const startedAt = Date.now();
  let effort = resolved.effort;
  const toolsUsed = new Set<string>();
  const guardText = options.guardText ?? userText;
  const defaults = defaultToolNames(config.sendOnCommandEnabled);
  const ownScope: readonly string[] | undefined =
    options.toolNames ??
    (specialist
      ? [
          ...defaults.filter((name) => specialist.toolNames().includes(name)),
          // Tools only this specialist is offered (Aadi's own list doesn't have them).
          ...SPECIALIST_ONLY_TOOLS.filter((name) => specialist.toolNames().includes(name)),
        ]
      : undefined);
  // On the laptop model only the agent's own read tools are offered or run.
  const scopedNames: readonly string[] | undefined =
    local && ownScope ? ownScope.filter((name) => local.readTools.has(name)) : ownScope;
  const metaTools = new Map((options.metaTools ?? []).map((tool) => [tool.definition.name, tool]));
  const metaDefinitions: LlmTool[] = (options.metaTools ?? []).map((tool) => tool.definition);
  // What a local run may call: its read tools, and the task plumbing (report_result,
  // request_input). Handing the turn back to Aadi, or anything else, reruns it on cloud.
  const localAllowed = local
    ? new Set([...(scopedNames ?? []), ...[...metaTools.keys()].filter((name) => name !== "escalate_to_aadi")])
    : undefined;
  let activeTools: LlmTool[] = [
    ...(scopedNames
      ? scopedNames.map((name) => {
          const tool = customTools[name];
          if (!tool) {
            throw new Error(`Unknown tool: ${name}`);
          }
          return tool.definition;
        })
      : toolDefinitions),
    ...metaDefinitions,
  ];
  if (options.generator) {
    // Reads only, and no meta tools: a generator never hands off, delegates or writes.
    activeTools = activeTools.filter((tool) => toolOwnership(tool.name)?.effect === "read");
    metaTools.clear();
  }
  // Aadi issues one grant per turn. Agents only ever see its ref.
  const ownGrant = options.delegation
    ? undefined
    : issueGrant({
        source: options.sendConfirmation ? "owner_chat" : options.toolNames ? "forwarded" : "background",
        confirmation: options.sendConfirmation,
        ownerText: guardText,
        ctx: options.ctx,
      });
  const turnContext = newTurnContext({
    actor: specialist?.definition.id,
    origin: options.delegation ? "delegate" : "chat",
    title: options.delegation ? `${specialist?.definition.id ?? "aadi"} goal` : "chat turn",
    chatId: options.sendConfirmation?.chatId,
    grant: options.delegation ? options.delegation.grant : ownGrant,
    allowed: options.generator ? new Set(activeTools.map((tool) => tool.name)) : scopedNames ? new Set(scopedNames) : undefined,
    notAllowedMessage: options.toolNames
      ? undefined
      : specialist
        ? `That tool belongs to another agent. Call escalate_to_aadi if the request needs it.`
        : undefined,
    parentTaskId: options.delegation?.parentTaskId,
    workflowId: options.delegation?.workflowId,
    correlationId: options.delegation?.correlationId,
    depth: options.delegation ? options.delegation.depth + 1 : 0,
  });
  let stoppedReply: string | undefined;
  // A tool that can't tell who he means opens a question for this chat. The loop
  // ends on it, so the model can't go on and pick someone itself.
  const askChatId = (options.delegation?.grant?.confirmation ?? options.sendConfirmation)?.chatId;
  const contactMark = contactQuestionMark(askChatId);
  let widened = false;
  let narrowTarget: { agentId: string; metaTools: readonly MetaTool[] } | undefined;
  /** The specialist whose prompt, model and tools the loop runs with now. */
  let activeSpecialist = specialist;
  let aadiPrompt: string | undefined;
  const allowedTools: ToolScope = {
    turnContext,
    meta: metaTools,
    widen: () => {
      widened = true;
    },
    narrow: (target) => {
      narrowTarget = target;
    },
    stop: (reply) => {
      stoppedReply = reply;
    },
    credit: (runs) => {
      for (const run of runs) {
        if (run.emailOutcomes) {
          addEmailOutcomes(run.emailOutcomes.filter(outcome => outcome.recordedAt >= turnContext.emailTurn.startedAt));
        }
        if (run.emailRecoveryUpdate) recordEmailRecovery(turnContext.emailTurn, run.emailRecoveryUpdate);
        // An earlier run's failure that this run resolved (its dispatcher already cleared it
        // in the delegated journal) is cleared here too, so it is not shown as unfinished.
        if (run.resolves?.length && hasEmailRecovery(run.tool)) clearResolvedRecoveries(turnContext.emailTurn, run.resolves);
        toolsUsed.add(run.tool);
        noteToolReceipt({ name: run.tool, success: toolSucceeded(run.status), status: run.status, content: run.content }, {
          executionId: run.executionId,
          resolves: run.resolves,
          confirmation: run.confirmation,
          confirmationResources: run.confirmationResources,
          withdrawn: run.withdrawn,
          recovery: run.emailRecovery,
          recordIds: run.emailOutcomes?.map((item) => item.id),
          asksOwner: !!run.ownerQuestions?.length,
          report: run.report === true,
          settled: run.settled,
          effect: run.effect,
        });
        // The records a delegated call offered him are held for this turn too: a later
        // call here on one of them is held, not run (email_outcomes.holdForOwnerChoice).
        for (const question of run.ownerQuestions ?? []) holdChoices(turnContext.emailTurn, question);
      }
    },
  };
  /** A specialist that needs another domain hands the turn back to Aadi. */
  const widenToAadi = async (): Promise<void> => {
    if (!activeSpecialist || turnContext.allowed === undefined || options.delegation || options.toolNames) {
      return;
    }
    const handedBack = activeSpecialist;
    activeSpecialist = undefined;
    aadiPrompt ??= await readAadiPrompt();
    system.cacheable = cacheablePrompt(aadiPrompt, undefined);
    // Aadi carries on with Aadi's own model, as on any of Aadi's turns.
    if (route) {
      resolved = resolveAgentModel("aadi");
      route = routeFor(resolved);
      primaryKey = route.models[0]?.key ?? resolved.primaryRole;
      effort = resolved.effort;
      if (report) {
        report.modelAgent = "aadi";
      }
    }
    // Back with Aadi for the rest of the turn: no second hand-off.
    metaTools.delete("escalate_to_aadi");
    metaTools.delete(HAND_OFF_TOOL);
    activeTools = [
      ...toolDefinitions,
      ...[...metaTools.values()].map((tool) => tool.definition),
    ];
    turnContext.allowed = undefined;
    turnContext.actor = "aadi";
    if (report) {
      report.widened = true;
    }
    console.log(`agent routing: ${handedBack.definition.id} handed the turn back to Aadi`);
  };
  /**
   * Aadi handed the whole turn to one specialist, from its own reading of his message
   * (hand_off_to_agent). Nothing in his wording chooses the agent. The loop keeps the
   * conversation it has and goes on with that agent's prompt, model setting and tools.
   */
  const narrowToSpecialist = async (target: { agentId: string; metaTools: readonly MetaTool[] }): Promise<boolean> => {
    const next = specialistFor(target.agentId);
    if (!next || activeSpecialist || turnContext.allowed !== undefined || options.delegation || options.toolNames || local) {
      return false;
    }
    activeSpecialist = next;
    system.cacheable = cacheablePrompt(await next.prompt(), next);
    // The specialist works from its own bounded window, as on a turn it took directly:
    // the earlier conversation is swapped for it; this turn's message and the hand-off stay.
    if (handOffWindow) {
      const window = storedToLlmMessages(handOffWindow.messages);
      messages.splice(0, historyCount, ...window);
      historyCount = window.length;
      system.dynamic = dynamicContext(handOffWindow.summary, handOffWindow.refs);
      if (report) {
        report.context = handOffWindow.measure;
      }
    }
    resolved = resolveAgentModel(next.definition.id, { tier: options.modelTier });
    route = routeFor(resolved);
    primaryKey = route.models[0]?.key ?? resolved.primaryRole;
    effort = resolved.effort;
    const scope = [
      ...defaults.filter((name) => next.toolNames().includes(name)),
      ...SPECIALIST_ONLY_TOOLS.filter((name) => next.toolNames().includes(name)),
    ];
    // Aadi's orchestration tools stay with Aadi; a turn-level one (answer_in_writing) stays.
    for (const name of ORCHESTRATION_TOOLS) {
      metaTools.delete(name);
    }
    for (const tool of target.metaTools) {
      metaTools.set(tool.definition.name, tool);
    }
    activeTools = [
      ...scope.map((name) => customTools[name]!.definition),
      ...[...metaTools.values()].map((tool) => tool.definition),
    ];
    turnContext.allowed = new Set(scope);
    turnContext.actor = next.definition.id;
    turnContext.notAllowedMessage = "That tool belongs to another agent. Call escalate_to_aadi if the request needs it.";
    if (report) {
      report.modelAgent = next.definition.id;
      report.handedOffTo = next.definition.id;
    }
    console.log(`agent routing: Aadi handed the turn to ${next.definition.id}`);
    return true;
  };
  let succeeded = false;
  /** Shared through hand-offs. A delegated goal reports its tools to the owning turn. */
  const journal = turnContext.emailTurn;
  const ownership = options.delegation || options.generator ? undefined : (journal.report ??= { locked: false, tools: [] });
  // His own turn: whether the reply covers all of his message is not known until the
  // model says so; composeEmailOutcomes reports it otherwise, however the turn ends.
  if (ownership) ownership.coverage ??= "unknown";
  const turnTools: TurnTool[] = ownership?.tools ?? [];
  function noteToolReceipt(
    receipt: ToolReceipt,
    extra: {
      /** The dispatcher's execution id for the call. */
      executionId?: string;
      /** Earlier executions this completed call resolved, as the dispatcher established them. */
      resolves?: readonly string[];
      /** The tool's own confirmation of a completed change (confirmAction). */
      confirmation?: string;
      /** The records that confirmation is about, when the tool named them. */
      confirmationResources?: readonly string[];
      /** Earlier confirmations this call undid (withdrawConfirmation). */
      withdrawn?: readonly string[];
      recovery?: EmailRecovery;
      recordIds?: readonly string[];
      /** The call stopped to ask him (a choice or a missing value) and changed nothing. */
      asksOwner?: boolean;
      /** The call was a terminal report he asked to see (callRole), not a lookup. */
      report?: boolean;
      /** What the call settled where it happened, other than a completed change. */
      settled?: readonly SettledOutcome[];
      /** A capability's own run (not a tool): its declared effect (dispatch.noteCapabilityRun). */
      effect?: CapabilityEffect;
    } = {},
  ): void {
    const effect = toolOwnership(receipt.name)?.effect ?? extra.effect;
    // A call that stopped to ask him, or that is held because its target is among the
    // records he is choosing between, is neither a failure nor a change: the question is shown.
    const waits = extra.asksOwner || (!!extra.settled?.length && extra.settled.every(item => item.waitsOnChoice));
    const status = waits && !toolSucceeded(receipt.status) && receipt.status !== "uncertain"
      ? "no_op" : toolStatus(receipt.status, extra.recovery);
    const tool: TurnTool = {
      name: receipt.name,
      effect: effect ?? (metaTools.has(receipt.name) ? "task" : "unknown"),
      status,
      records: [...(extra.recordIds ?? [])],
      ...(extra.executionId ? { executionId: extra.executionId } : {}),
    };
    // A completed call withdraws the line only for the earlier calls the dispatcher found it
    // resolved: the same operation on the same target (an identical re-run, or a validated
    // retry_of link, which for an email write may name one refused on its arguments before
    // it reached any target). Another call of the same tool that it did not link keeps its
    // line, and so does an uncertain one. A line still stands while another unfinished call
    // shares it.
    // Email writes' lines are recoveries, which the dispatcher already cleared.
    if (status === "ok") {
      for (const earlier of markRetried(turnTools, { name: receipt.name, executionId: extra.executionId, resolves: extra.resolves })) {
        const line = failureLine(earlier);
        if (line && !hasEmailRecovery(earlier.name) && !turnTools.some((other) => other !== earlier && stillUnfinished(other) && failureLine(other) === line)) {
          turnContext.emailTurn.notices.delete(line);
        }
        console.log(`agent loop: ${earlier.name} failure resolved by a linked call`);
      }
    }
    if (!isSilentTool(receipt.name) && receipt.name !== "answer_contact_question") turnTools.push(tool);
    // The shared rule (turn_decision.callRole): a mutation or a terminal report binds the
    // turn's presentation; a lookup for the model's own answer leaves it open. Nothing
    // here ever clears the latch.
    // A capability's own write is a mutation too, though no tool by its name is registered.
    if (ownership && (bindsPresentation(callRole(receipt.name, extra.report === true)) || (extra.effect !== undefined && extra.effect !== "read"))) {
      ownership.locked = true;
      if (receipt.status === "awaiting_approval" && !extra.recordIds?.length && !extra.recovery?.scheduleId) {
        ownership.pendingApproval = true;
      }
      if (isAction(receipt.name) && status === "ok" && !extra.recordIds?.length &&
          !extra.confirmation && receipt.status !== "awaiting_approval" && extra.executionId) {
        ownership.unverified = true;
      }
    }
    // What the tool settled where it happened, each in its own code-written line, with what
    // it states: a held or pending step, a no-op, a refusal or a failure. Never a receipt.
    const execution: ExecutionRef | undefined = extra.executionId
      ? { executionId: extra.executionId, operation: receipt.name, source: "tool", origin: replyOrigin(options), resource: null }
      : undefined;
    let specific = false;
    for (const item of extra.settled ?? []) {
      if (!item.line || isSilentTool(receipt.name)) continue;
      const kind: SpanKind = item.status === "awaiting_approval" || item.waitsOnChoice ? "pending"
        : item.status === "no_op" ? "statement" : item.status === "uncertain" ? "uncertain" : "failed";
      noteSettled(turnContext.emailTurn, item.line, kind, execution && {
        ...execution, ...(item.resource ? { resource: item.resource } : {}), state: item.waitsOnChoice ? "input_required" : item.status,
      });
      if (kind === "failed" || kind === "uncertain" || item.waitsOnChoice) specific = true;
    }
    if (effect && effect !== "read" && didNotFinish(tool) && !extra.recovery && !specific) {
      // A write that did not finish gets its line from the records, in plain words; the
      // tool's own text (an exception, a tool name) stays in the log. Email write failures
      // live in recoveries (keyed by execution), never also in the unkeyed notices set.
      const line = failureLine(tool);
      console.log(`agent loop: ${receipt.name} did not finish status=${status}: ${(receipt.content ?? "").replace(/\s+/g, " ").slice(0, 200)}`);
      if (line) {
        turnContext.emailTurn.notices.add(line);
        noteNoticeKind(turnContext.emailTurn, line, status === "uncertain" ? "uncertain" : "failed");
      }
    }
    if (effect && effect !== "read" && receipt.success && !extra.recovery) {
      turnContext.emailTurn.changed.add(receipt.name);
    }
    // A completed change, as its own record puts it: shown once, above the reply.
    if (extra.confirmation && status === "ok" && !isSilentTool(receipt.name)) {
      noteConfirmation(turnContext.emailTurn, extra.confirmation, extra.executionId ? {
        executionId: extra.executionId, operation: receipt.name, source: "tool", origin: replyOrigin(options),
        resource: extra.confirmationResources?.length ? extra.confirmationResources.join(" ") : null,
      } : undefined);
    }
    // A change a later call undid (a save merged into an update) is no longer confirmed.
    if (status === "ok") {
      for (const line of extra.withdrawn ?? []) {
        dropConfirmation(turnContext.emailTurn, line);
      }
    }
  }
  let searchSources: SearchHit[] = [];
  /** The official release pages a release check read. They are cited ahead of search hits. */
  let releaseSources: SearchHit[] = [];

  // Loop health controls reactions and metrics only. Never use it to confirm a write.
  const turnSucceeded = (): boolean => !ownership?.incomplete && !ownership?.unverified && !journal.uncertain && !journal.unanswered?.size &&
    turnTools.every(tool => isSilentTool(tool.name) || !stillUnfinished(tool));
  const controlledReply = (notice?: string, incomplete = false): string => {
    if (!ownership) return saveReply(notice ?? "", saveAssistantMessage);
    ownership.locked = true;
    if (incomplete) ownership.incomplete = true;
    if (notice) journal.notices.add(notice);
    succeeded = !incomplete && turnSucceeded();
    return saveReply(DRAFT_CARD_ONLY, saveAssistantMessage);
  };

  const maxIterations = Math.max(1, Math.min(MAX_ITERATIONS, options.maxIterations ?? MAX_ITERATIONS));
  /** The model's last words this run: data for Aadi when a delegated goal runs out of steps. */
  let lastModelText = "";
  /** A read he wasn't shown that no later change could have used: probably to answer him. */
  let unshownLookup = false;
  let spentUsd = 0;

  try {
  for (let iteration = 1; iteration <= maxIterations; iteration += 1) {
    if (options.delegation?.signal?.aborted) {
      throw new AgentTaskError({ code: "canceled", message: "Canceled.", retryable: false });
    }
    if (options.delegation?.budgetUsd !== undefined && spentUsd >= options.delegation.budgetUsd) {
      throw new AgentTaskError({
        code: "budget_exceeded",
        message: `Stopped: this task used its model budget ($${options.delegation.budgetUsd.toFixed(2)}).`,
        retryable: false,
        uncertain: turnContext.trace.some((entry) => entry.ok),
      });
    }
    const refused = options.delegation?.meter?.reserve();
    if (refused) {
      throw new AgentTaskError({
        code: "budget_exceeded",
        message: refused,
        retryable: false,
        uncertain: turnContext.trace.some((entry) => entry.ok),
      });
    }
    const iterationTools = decisionTools(activeTools.filter(tool =>
      (tool.name !== "query_state" || (!!options.sendConfirmation && !options.delegation)) &&
      (!journal.uncertain || toolOwnership(tool.name)?.effect === "read"),
    ));
    const response = local
      ? await completeOnLocalModel({
          system,
          tools: iterationTools,
          messages,
          local: local.model,
          deadline: local.deadline,
          signal: options.delegation?.signal,
        })
      : await complete({
          system,
          tools: iterationTools,
          messages,
          route,
          task: options.usageTask ?? usageTaskForAgent(options.task),
          effort,
        });
    if (localAllowed) {
      // Checked before anything runs: a write the laptop model reaches for is never made by it.
      const outside = response.toolCalls.find((call) => call.name && !localAllowed.has(call.name));
      if (outside) {
        const ownWrite = activeSpecialist?.definition.tools.some((tool) => tool.name === outside.name && tool.effect !== "read");
        throw new LocalRunAbort(ownWrite ? "memory" : "tool", outside.name);
      }
    }
    // A fallback sees the tool results of the provider that failed. Repeating
    // those calls would run the side effect twice, so identical calls are replayed.
    // This holds whichever provider or agent model the fallback lands on.
    turnContext.suppressRepeat = response.servedBy !== undefined && response.servedBy !== primaryKey;

    const calledTools = response.toolCalls.map((call) => call.name);
    for (const name of calledTools) {
      toolsUsed.add(name);
    }
    spentUsd += response.usage.estimatedCostUsd;
    if (report && response.queueMs) {
      report.queueMs = (report.queueMs ?? 0) + response.queueMs;
    }
    options.delegation?.meter?.add(response.usage.estimatedCostUsd);
    if (report) {
      const served = response.servedBy ?? primaryKey;
      report.backend = served;
      report.servedModels.push(served);
      if (served !== primaryKey) {
        report.fallbacks += 1;
      }
      if (report.firstModelMs === undefined) {
        report.firstModelMs = Date.now() - startedAt;
      }
      report.llmCalls += 1;
      report.costUsd += response.usage.estimatedCostUsd;
      // Counted the provider's way: some providers include cache tokens in input, others don't.
      const prompt = promptTokens(response.usage);
      report.totalInputTokens += prompt;
      report.outputTokens += response.usage.outputTokens;
      if (report.llmCalls === 1) {
        report.inputTokens = prompt;
      }
    }
    const cacheCreationTokens = response.usage.cacheCreationInputTokens ?? 0;
    const cacheReadTokens = response.usage.cacheReadInputTokens ?? 0;

    console.log(
      `Agent iteration ${iteration}: agent=${turnContext.actor}, backend=${response.servedBy ?? primaryKey}, tools=[${calledTools.join(", ")}], input_tokens=${response.usage.inputTokens}, output_tokens=${response.usage.outputTokens}, cache_creation_input_tokens=${cacheCreationTokens}, cache_read_input_tokens=${cacheReadTokens}, estimated_cost_usd=${response.usage.estimatedCostUsd.toFixed(6)}`,
    );

    lastModelText = response.textParts.join(" ").replace(/\s+/g, " ").trim() || lastModelText;
    if (options.generator) {
      // Plain text from his records. Its reads run together; anything else was never offered.
      if (response.stopReason === "tool_use" && response.toolCalls.length) {
        const turn: ToolTurn = {
          iteration, calledTools, userText: options.guardText ?? userText, ctx: options.ctx, modelCalled: true,
        };
        const results = await Promise.all(response.toolCalls.map((call) => runTool(call, turn, allowedTools)));
        messages.push({
          role: "assistant", textParts: response.textParts, toolCalls: response.toolCalls,
          ...(response.providerItems ? { providerItems: response.providerItems } : {}),
        });
        messages.push(...results.map(toolResultForModel));
        continue;
      }
      const text = response.textParts.join("\n").trim();
      // No text is a failure the caller handles (the brief's own fallback), never a note.
      if (response.stopReason !== "end_turn" || !text || isRawPayload(text)) {
        throw new Error("The generator returned no usable text.");
      }
      succeeded = true;
      return saveReply(text, saveAssistantMessage, [{ origin: "model", length: text.length }]);
    }
    const decision = decodeDecision(response, iterationTools);
    if (!decision) {
      if (options.delegation) throw new AgentTaskError({ code: "invalid_output", message: FORMAT_PROBLEM_TEXT, retryable: false });
      return controlledReply(ownership?.locked || response.stopReason === "pause_turn"
        ? PARTIAL_REPLY_NOTE : FORMAT_PROBLEM_TEXT, true);
    }
    if ("calls" in decision) {
      const clientToolCalls = decision.calls;
      // A read in the same batch as a change, or after the last one, did not inform it.
      const unshownRead = clientToolCalls.some(call =>
        !decision.shown.has(call.id) && toolOwnership(call.name)?.effect === "read");
      if (clientToolCalls.some(call => isAction(call.name))) unshownLookup = unshownRead;
      else unshownLookup ||= unshownRead;
      if (ownership && decision.intent !== "conversation") {
        ownership.locked = true;
        ownership.requested = decision.intent === "execute";
      }
      const taskTools = calledTools.filter((name) => name !== "react_to_message");
      if (taskTools.length > 0) {
        options.reactions?.noteWorking();
      }

      // Independent calls can arrive together and are all executed. Consecutive
      // tool messages are serialized by the Claude adapter as one user message
      // containing every matching tool_result block. Calls that depend on an
      // earlier result are left for the model to request on a later iteration.
      const turn: ToolTurn = {
        iteration,
        calledTools: clientToolCalls.map((call) => call.name),
        confirmation: options.sendConfirmation,
        userText: options.guardText ?? userText,
        ctx: options.ctx,
        // These calls came from the model's own response, not from code.
        modelCalled: true,
      };
      // Per call: a report (callRole) shows its record to him, in his turn or a delegated
      // loop. A read with more_steps, or one without show, is a lookup and stays internal.
      const callTurn = (call: ToolCall): ToolTurn => ({ ...turn, displayRead: decision.shown.has(call.id) });
      const toolResults: AgentToolResult[] = [];
      if (decision.intent === "execute") {
        // An uncertain result must be observed before starting a second
        // write from this same batch. The normal dispatcher still dedupes it.
        for (const call of clientToolCalls) {
          toolResults.push(await runTool(call, callTurn(call), allowedTools));
        }
      } else {
        toolResults.push(...await Promise.all(clientToolCalls.map(call => runTool(call, callTurn(call), allowedTools))));
      }
      if (widened) {
        widened = false;
        await widenToAadi();
      }
      if (narrowTarget) {
        const target = narrowTarget;
        narrowTarget = undefined;
        await narrowToSpecialist(target);
      }
      for (let i = 0; i < clientToolCalls.length; i += 1) {
        const call = clientToolCalls[i]!;
        const result = toolResults[i]!;
        // Meta calls can fail, but their text can never confer completion.
        const status = result.status ?? (result.isError ? "failed" : "ok");
        const success = toolSucceeded(status);
        noteToolReceipt({ name: call.name, success, status, content: result.content }, {
          executionId: result.executionId,
          resolves: result.resolves,
          confirmation: result.confirmation,
          confirmationResources: result.confirmationResources,
          withdrawn: result.withdrawn,
          recovery: result.emailRecovery,
          recordIds: result.recordIds,
          asksOwner: !!result.ownerQuestions?.length,
          report: decision.shown.has(call.id),
          settled: result.settled,
        });
        // His own turn: what the call asks him, and the read he asked to see, from records.
        if (ownership) {
          for (const question of result.ownerQuestions ?? []) addOwnerQuestion(journal, question);
          for (const view of result.ownerViews ?? []) addOwnerView(journal, view);
        }
        if (call.name === "web_search" && success) {
          const hits = parseSearchSources(result.content);
          if (hits.length > 0) {
            searchSources = hits;
          }
        }
        if (call.name === "latest_release" && success) {
          const pages = parseSearchSources(result.content);
          if (pages.length > 0) {
            releaseSources = pages;
          }
        }
        if (saveAssistantMessage) {
          // A call ending describes the attempt. Effects come from records.
          saveMessage("tool", result.content + toolRowRecord(call.name, call.input, result.content, status), call.name);
        }
      }
      messages.push({
        role: "assistant",
        textParts: response.textParts,
        toolCalls: response.toolCalls,
        ...(response.providerItems ? { providerItems: response.providerItems } : {}),
      });
      messages.push(...toolResults.map(toolResultForModel));
      const whichPerson = stoppedReply === undefined ? contactQuestionAsked(askChatId, contactMark) : undefined;
      if (whichPerson) {
        console.log(`contact question: asked iteration=${iteration}`);
        stoppedReply = whichPerson.text;
        if (report) {
          report.contactQuestion = true;
        }
      }
      if (stoppedReply !== undefined) {
        if (report) {
          report.stopped = stoppedReply;
        }
        succeeded = turnSucceeded();
        if (ownership) ownership.requested = false;
        if (ownership && whichPerson) {
          ownership.deferred = true;
          return controlledReply(whichPerson.text);
        }
        // Internal task plumbing (report_result / request_input) and laptop hand-off.
        return saveReply(stoppedReply, saveAssistantMessage, [{ origin: "unattributed", length: stoppedReply.length }]);
      }
      if (ownership) {
        ownership.requested = false;
        if (decision.terminal || journal.uncertain || ownership.deferred ||
            (ownership.locked && clientToolCalls.some(call => call.name === "delegate_tasks" || call.name === "continue_task" || call.name === "cancel_task"))) {
          return controlledReply();
        }
      }
      continue;
    }

    if (decision.intent === "clarify") {
      if (options.delegation && report) {
        report.stopped = decision.question;
        report.stoppedBy = "runtime";
        report.stoppedFields = [decision.field];
      }
      if (!ownership) return controlledReply(decision.question);
      if (ownership.locked) ownership.deferred = true;
      // A question back to him before anything ran answers nothing yet, so there is no
      // separate part to report unanswered.
      else ownership.coverage = "known";
      // The runtime's own question for the field the model named: never an effect.
      addOwnerQuestion(journal, { kind: "input_required", author: "code", text: decision.question, fields: [decision.field] });
      return controlledReply();
    }
    if (ownership && (ownership.locked || journal.writes.size || journal.confirmations.size || journal.recoveries.size || journal.uncertain)) {
      // Presentation is the runtime's: the model's words are not shown. When it said they
      // answer part of his message the records cannot, that part is reported unanswered.
      // Only its explicit false, with no unshown lookup, settles coverage; otherwise the
      // fallback is applied where the reply is finalized (composeEmailOutcomes), as on
      // every other operational exit.
      if (decision.unanswered) {
        noteUnanswered(journal, "Not answered here: part of your message needs a written answer, which isn't shown next to the outcomes above. Ask it again on its own.");
      } else if (decision.unanswered === false && !unshownLookup) {
        ownership.coverage = "known";
      }
      return controlledReply();
    }
    succeeded = turnSucceeded();
    const { prose, citations } = replyCitationParts(decision.text, releaseSources.length ? releaseSources : searchSources);
    return saveReply(prose + citations, saveAssistantMessage, [
      { origin: "model", length: prose.length },
      { origin: "code", length: citations.length },
    ]);
  }
  if (options.generator) throw new Error("The generator ran out of steps.");
  if (options.delegation) {
    // A delegated goal that ran out of steps did not finish: never "completed" with a note.
    // The tools it ran are reported from their own records; the model's last words reach
    // Aadi as data only. Unfinished is not uncertain: what completed stays completed, and
    // only a call that actually ended uncertain makes the task so.
    const acted = turnContext.trace.some((entry) => entry.ok && isAction(entry.tool));
    throw new AgentTaskError({
      code: "step_limit",
      message: `Stopped: this task reached its step limit (${maxIterations}) before finishing.${acted ? " The changes it completed are saved: do not repeat them." : ""}${lastModelText ? ` Its last notes, unverified: ${lastModelText.slice(0, 600)}` : ""}`,
      retryable: false,
      uncertain: turnContext.trace.some((entry) => entry.uncertain),
    });
  }
  return controlledReply(PARTIAL_REPLY_NOTE, true);
  } catch (error) {
    if (ownership && !(error instanceof LocalRunAbort || error instanceof LocalModelUnavailable)) {
      ownership.incomplete = true;
      if (ownership.requested) journal.uncertain = true;
      if (!ownership.locked && !turnTools.length) journal.report = undefined;
    }
    throw error;
  } finally {
    if (report) {
      report.tools = turnContext.trace;
      report.authRefused = turnContext.refused;
      report.cacheHits = turnContext.cacheHits;
      report.succeeded = succeeded;
    }
    closeTurnContext(turnContext);
    revokeGrant(ownGrant?.ref);
    // A done reaction is itself an assertion. A pending approval, interrupted
    // job or unverified change cannot earn it from a healthy model loop.
    const done = succeeded && (!ownership?.locked || presentedState?.state === "completed" || presentedState?.state === "read_only");
    void Promise.resolve(options.reactions?.finish(done)).catch(
      () => undefined,
    );
  }
}
