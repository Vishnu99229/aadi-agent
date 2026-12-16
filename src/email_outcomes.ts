import { stillUnfinished, type TurnReport, type ExecutionState } from "./turn_outcomes.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { db, getScheduledSend, latestDraftAction, type ScheduledSendRecord } from "./db.js";
import { parseAddressList } from "./address_list.js";
import { DRAFT_CARD_ONLY } from "./draft_confirm.js";
import { currentCorrelation } from "./execution_trace.js";
import { currentExecutionScope, normalizeSpans, type ExecutionRef, type ReplySpan, type SpanKind } from "./provenance.js";
import {
  recoveryNoticesForOwner,
  type EmailRecovery, type EmailRecoveryUpdate,
} from "./email_recovery.js";
import { isRawPayload } from "./raw_text_guard.js";

/**
 * Which Gmail draft one outcome line is about, and what happened to it. Presentation
 * reads this, never the line's words, to give each draft one announcement.
 */
export interface DraftOutcomeRef {
  draftId: string;
  account?: "work" | "personal";
  /** created / updated: the Gmail write. card_posted / card_updated: Telegram confirmed its approval card. */
  event: "created" | "updated" | "card_posted" | "card_updated";
}

export interface EmailOutcome {
  id: string;
  line: string;
  recordedAt: number;
  /** Set when the line is about one Gmail draft. */
  draft?: DraftOutcomeRef;
  /** A schedule's effect and its Telegram acknowledgement share this row. */
  scheduleId?: number;
  scheduleCard?: "held" | "scheduled";
  /** The execution that recorded this outcome, stamped where it was recorded. */
  execution?: ExecutionRef;
  /** A card Telegram accepted that waits for his tap: what it asks for has not happened. */
  card?: true;
}

/**
 * Structured execution identity for email writes. Shared by dispatch recording
 * and retry_of validation. Not presentation text and not provider evidence.
 */
export interface EmailExecutionTarget {
  tool: string;
  /** Original selectors, including names that the tool could not resolve. */
  requestedTo?: string[];
  requestedCc?: string[];
  resolved?: Omit<EmailExecutionFacts, "to" | "cc" | "bcc"> & {
    to: string[];
    cc: string[];
    bcc?: string[];
  };
}

/** Taken from the write tool after its normal recipient and mailbox resolution. */
export interface EmailExecutionFacts {
  account: "work" | "personal";
  /** Live address headers or addresses already resolved by the handler. */
  to: string | readonly string[];
  cc: string | readonly string[];
  bcc?: string;
  draft_id?: string;
  email_id?: string;
  /** Null means the write explicitly starts a new conversation. */
  thread_id?: string | null;
  subject?: string;
  intent?: string;
  send_at?: string;
}

/** @deprecated Alias of EmailExecutionTarget. */
export type EmailExecutionRecord = EmailExecutionTarget;

export interface EmailTurnOutcomes {
  report?: TurnReport;
  startedAt: number;
  writes: Map<string, EmailOutcome>;
  notices: Set<string>;
  recoveries: Map<EmailRecoveryUpdate["operation"], EmailRecovery>;
  recoveryUpdates: WeakSet<EmailRecoveryUpdate>;
  /** Turn-wide execution identities allocated by dispatch (not provider call ids). */
  executions: Map<string, EmailExecutionTarget>;
  uncertain: boolean;
  inFlight: number;
  /** Tools that changed something this turn (any write that went through). */
  changed: Set<string>;
  /** Plain-word confirmations of changes this turn's tools completed, from their own
   *  records (confirmAction). Rendered once above the reply, like the email lines. */
  confirmations: Set<string>;
  /** The execution each confirmation came from (noteConfirmation). */
  confirmationRefs?: Map<string, ExecutionRef>;
  /** What a notice states, when the code that added it knows (noteNoticeKind). */
  noticeKinds?: Map<string, SpanKind>;
  /** What the owner must answer before work can go on (askOwner). Never a receipt. */
  questions?: Map<string, OwnerQuestion>;
  /** Verified reads the owner asked to see (showOwnerView). Never a receipt. */
  views?: Map<string, DraftReadView>;
  onLateOutcome?: (outcome: EmailOutcome) => void;
}

export interface EmailToolObservation {
  writes: EmailOutcome[];
  failure?: EmailOperationError;
  recoveryTool?: string;
  target?: EmailExecutionFacts;
  /** What the owner must answer before this operation can go on (askOwner). */
  questions?: OwnerQuestion[];
  /** A verified read the owner asked to see (showOwnerView). */
  views?: DraftReadView[];
}

/** One candidate the owner can pick, rendered from an actual record. */
export interface OwnerChoice {
  label: string;
  /** The record it names (scheduled_send:<id>, sales_sequence:<id>, a task ref). Never shown. */
  ref?: string;
}

/**
 * Something the owner must answer before work can go on, carried as data and rendered
 * by the runtime. It is never evidence of an effect: a turn with only questions has
 * changed nothing, and a question never becomes a receipt.
 * - choice: several records match; nothing was changed.
 * - no_match: no record matched; the open candidates are listed; nothing was changed.
 * - input_required: a paused task needs his answer.
 * - auth_required: a paused task needs his go-ahead.
 */
export interface OwnerQuestion {
  kind: "choice" | "no_match" | "input_required" | "auth_required";
  text: string;
  /** code: fixed wording or record fields. model: a validated question a model wrote. */
  author: "code" | "model";
  choices?: OwnerChoice[];
  /** Named fields his answer fills (input_required). */
  fields?: string[];
  /** Validated references the question is about (input_required). Never shown. */
  refs?: string[];
  /** The durable task waiting on his answer. */
  taskId?: string;
  /** The operation that asked (a tool or agent.capability). */
  operation?: string;
}

/** A Gmail draft read the owner asked to see, from the provider read itself. */
export interface DraftReadView {
  kind: "draft";
  /** read: the draft was read. none_waiting: no draft awaits approval in Aadi. */
  status: "read" | "none_waiting";
  account?: "work" | "personal";
  /** The mailbox's display label. */
  mailbox?: string;
  draftId?: string;
  to?: string;
  cc?: string;
  subject?: string;
  body?: string;
  truncated?: boolean;
}

function questionKey(question: OwnerQuestion): string {
  return [question.kind, question.taskId ?? "", question.operation ?? "", question.text,
    ...(question.choices ?? []).map(choice => choice.ref ?? choice.label)].join("\u0000");
}

function viewKey(view: DraftReadView): string {
  return view.status === "read" ? `draft:${view.account ?? ""}:${view.draftId ?? ""}` : "draft:none_waiting";
}

/** Records a question for the owner: on the running tool call when there is one (the
 *  caller that owns presentation decides), else on the turn's journal. */
export function askOwner(question: OwnerQuestion): void {
  const observation = operations.getStore();
  if (observation) {
    (observation.questions ??= []).push(question);
    return;
  }
  const journal = currentEmailTurn();
  if (journal) addOwnerQuestion(journal, question);
}

/** Records a verified read for the owner, like askOwner. */
export function showOwnerView(view: DraftReadView): void {
  const observation = operations.getStore();
  if (observation) {
    (observation.views ??= []).push(view);
    return;
  }
  const journal = currentEmailTurn();
  if (journal) addOwnerView(journal, view);
}

export function addOwnerQuestion(journal: EmailTurnOutcomes, question: OwnerQuestion): void {
  const questions = journal.questions ??= new Map();
  const key = questionKey(question);
  if (!questions.has(key)) questions.set(key, question);
}

export function addOwnerView(journal: EmailTurnOutcomes, view: DraftReadView): void {
  const views = journal.views ??= new Map();
  const key = viewKey(view);
  if (!views.has(key)) views.set(key, view);
}

export function hasOwnerView(journal: EmailTurnOutcomes | undefined, view: DraftReadView): boolean {
  return journal?.views?.has(viewKey(view)) === true;
}

export function hasOwnerQuestion(journal: EmailTurnOutcomes | undefined, question: OwnerQuestion): boolean {
  return journal?.questions?.has(questionKey(question)) === true;
}

const QUESTION_LIMIT = 500;

/** A model-written question the owner may read: one bounded, non-empty, non-payload
 *  text. Validation only: it never decides what happens next. */
export function validOwnerQuestion(text: unknown): string | undefined {
  if (typeof text !== "string") return undefined;
  const clean = text.replace(/\r\n?/g, "\n").trim();
  return clean && clean.length <= QUESTION_LIMIT && !isRawPayload(clean) ? clean : undefined;
}

const turns = new AsyncLocalStorage<EmailTurnOutcomes>();
const operations = new AsyncLocalStorage<EmailToolObservation>();
const providerWrites = new AsyncLocalStorage<boolean>();

export function currentEmailTurn(): EmailTurnOutcomes | undefined {
  return turns.getStore();
}

export function newEmailTurn(): EmailTurnOutcomes {
  return {
    startedAt: Date.now(),
    writes: new Map(),
    notices: new Set(),
    recoveries: new Map(),
    recoveryUpdates: new WeakSet(),
    executions: new Map(),
    uncertain: false,
    inFlight: 0,
    changed: new Set(),
    confirmations: new Set(),
  };
}

export function withEmailTurn<T>(journal: EmailTurnOutcomes, work: () => T): T {
  return turns.run(journal, work);
}

export function observeEmailTool<T>(observation: EmailToolObservation, work: () => T): T {
  return operations.run(observation, work);
}

export function addEmailOutcomes(outcomes: readonly EmailOutcome[]): void {
  const journal = currentEmailTurn();
  if (!journal) return;
  for (const outcome of outcomes) {
    if (journal.writes.has(outcome.id)) continue;
    journal.writes.set(outcome.id, outcome);
    journal.onLateOutcome?.(outcome);
  }
}

/**
 * The execution an outcome recorded now belongs to: the dispatched call or callback
 * running it (provenance.ts withExecutionScope), with the outcome's own identifier as the
 * resource. Outside one, the turn it ran in, with no execution id.
 */
function executionForOutcome(resource: string): ExecutionRef {
  const scope = currentExecutionScope();
  if (scope) return { ...scope, resource };
  return { executionId: null, operation: resource.split(":")[0] || "unrecorded", resource, source: "turn", origin: currentCorrelation() ?? null };
}

export function recordEmailOutcome(id: string, line: string, draft?: DraftOutcomeRef, scheduleId?: number): void {
  const outcome: EmailOutcome = {
    id, line, recordedAt: Date.now(), ...(scheduleId !== undefined ? { scheduleId } : {}), ...(draft ? { draft } : {}),
    execution: executionForOutcome(id),
  };
  operations.getStore()?.writes.push(outcome);
  addEmailOutcomes([outcome]);
}

export function noteEmailNotice(message: string, kind?: SpanKind): void {
  const journal = currentEmailTurn();
  if (!journal || !message.trim()) return;
  journal.notices.add(message);
  if (kind) noteNoticeKind(journal, message, kind);
}

/** Records what a notice states, for provenance only. Its words are unchanged. */
export function noteNoticeKind(journal: EmailTurnOutcomes, message: string, kind: SpanKind): void {
  (journal.noticeKinds ??= new Map()).set(message, kind);
}

/** A tool's own confirmation of a completed change, with the execution it came from. */
export function noteConfirmation(journal: EmailTurnOutcomes, line: string, execution?: ExecutionRef): void {
  journal.confirmations.add(line);
  if (execution) (journal.confirmationRefs ??= new Map()).set(line, execution);
}

/** A confirmation a later call undid. */
export function dropConfirmation(journal: EmailTurnOutcomes, line: string): void {
  journal.confirmations.delete(line);
  journal.confirmationRefs?.delete(line);
}

export function noteEmailTarget(tool: string, target: EmailExecutionFacts): void {
  const observation = operations.getStore();
  if (observation?.recoveryTool === tool) observation.target = target;
}

/** Voice cards are acknowledged after the model has finished its turn. */
export function emailCardAcknowledgement(
  key: string,
  line: string,
  draft?: DraftOutcomeRef,
  schedule?: { id: number; status: "held" | "scheduled" },
): (messageId: number) => void {
  const journal = currentEmailTurn();
  const observation = operations.getStore();
  // A voice card is acknowledged after its call has returned: keep the call's identity now.
  const scope = currentExecutionScope();
  return (messageId) => {
    const id = `card:${messageId}:${key}`;
    const outcome: EmailOutcome = {
      id, line, recordedAt: Date.now(),
      ...(draft ? { draft } : {}),
      ...(schedule ? { scheduleId: schedule.id, scheduleCard: schedule.status } : {}),
      execution: scope ? { ...scope, resource: id } : executionForOutcome(id),
      card: true,
    };
    observation?.writes.push(outcome);
    if (journal) withEmailTurn(journal, () => addEmailOutcomes([outcome]));
  };
}

/** Code-written lines for this turn: deliveries, cards, notices and recoveries. */
export function hasEmailOutcomeLines(journal: EmailTurnOutcomes): boolean {
  return !!journal.report || journal.writes.size > 0 || journal.confirmations.size > 0 || journal.notices.size > 0 ||
    journal.recoveries.size > 0 || !!journal.questions?.size || !!journal.views?.size;
}

/** Something this turn may have changed: a recorded write, a write tool that went through, or one still in doubt. */
export function turnMayHaveChanged(journal: EmailTurnOutcomes): boolean {
  return journal.writes.size > 0 || journal.changed.size > 0 || journal.uncertain || journal.inFlight > 0;
}

function sameDraft(left: DraftOutcomeRef, right: DraftOutcomeRef): boolean {
  return left.draftId === right.draftId &&
    (left.account === undefined || right.account === undefined || left.account === right.account);
}

/**
 * A confirmed approval card shows the whole draft, so it is the draft's announcement:
 * no line repeats it. Read from the outcome's own record, never from its words.
 */
export function outcomeShownByCard(outcome: EmailOutcome): boolean {
  return outcome.draft?.event === "card_posted" || outcome.scheduleCard !== undefined;
}

/**
 * The outcome lines Vishnu reads: one announcement per operation.
 * - A draft whose approval card Telegram confirmed this turn is announced by that card,
 *   so its "created" line and the card line are left out.
 * - A revision keeps its one "updated" line (the edited card may be far above); the card
 *   line for it is left out.
 * - A draft with no confirmed card keeps its "created" line, so a failed card never hides
 *   that the draft exists. Deliveries, schedules and anything without a draft record are
 *   shown as recorded. The journal itself keeps every outcome.
 */
export function presentedOutcomeLines(outcomes: Iterable<EmailOutcome>): string[] {
  return presentedOutcomes(outcomes).map((outcome) => outcome.line);
}

/** presentedOutcomeLines, keeping the outcome each line was first recorded as. */
function presentedOutcomes(outcomes: Iterable<EmailOutcome>): EmailOutcome[] {
  const all = [...outcomes];
  const refs = all.flatMap((outcome) => (outcome.draft ? [outcome.draft] : []));
  const has = (draft: DraftOutcomeRef, events: readonly DraftOutcomeRef["event"][]): boolean =>
    refs.some((other) => events.includes(other.event) && sameDraft(draft, other));
  const lines: EmailOutcome[] = [];
  const seen = new Set<string>();
  for (const outcome of all) {
    const draft = outcome.draft;
    if (outcomeShownByCard(outcome)) continue;
    if (draft) {
      if (draft.event === "created" && has(draft, ["card_posted"])) continue;
      if (draft.event === "card_updated" && has(draft, ["created", "updated"])) continue;
    }
    if (seen.has(outcome.line)) continue;
    seen.add(outcome.line);
    lines.push(outcome);
  }
  return lines;
}

/**
 * What Vishnu already sees for these outcomes, said for the model: a confirmed card as
 * the card, anything else as its line. Successful outcomes only; failures stay the
 * model's to explain.
 */
export function ownerVisibleOutcomes(outcomes: readonly EmailOutcome[]): string[] {
  const cards = outcomes.flatMap((outcome) => outcomeShownByCard(outcome) && outcome.draft
    ? [`the approval card for draft_id=${outcome.draft.draftId} (it shows the To, Cc, subject and body, and waits for his Send tap)`]
    : []);
  const scheduleCards = outcomes.filter(outcome => outcome.scheduleCard).map(outcome => outcome.line);
  return [...new Set([...cards, ...scheduleCards, ...presentedOutcomeLines(outcomes)])];
}

/** What a schedule row's line establishes. Only a settled state is a receipt: held is
 *  waiting for him, sending and a claimed failure are unknown, a missing row is unknown. */
export function scheduleLineKind(row: ScheduledSendRecord | undefined): SpanKind {
  if (!row) return "uncertain";
  switch (row.status) {
    case "sent":
      return row.sent_message_id && row.sent_message_id !== "unknown" ? "receipt" : "uncertain";
    case "scheduled":
    case "cancelled":
      return "receipt";
    case "held":
      return "pending";
    case "sending":
      return "uncertain";
    case "failed":
      return row.claimed_at ? "uncertain" : "failed";
  }
}

/** A schedule can change while a reply is being composed. A held or
 * claimed row never establishes delivery, even after a Confirm tap. */
export function scheduleResultLine(row: ScheduledSendRecord | undefined): string {
  if (!row) return "I couldn't confirm the current state of that email request.";
  const item = oneLine(row.item_text);
  switch (row.status) {
    case "scheduled": return `Scheduled: ${item}`;
    case "held": return `Held for your confirmation: ${item}`;
    case "sending": return `Sending is in progress. Delivery is still unconfirmed: ${item}`;
    case "sent": return scheduleLineKind(row) === "receipt" ? `Sent: ${item}` : `Delivery unverified: ${item}`;
    case "cancelled": return `Cancelled: ${item}`;
    case "failed": return row.claimed_at
      ? `I can't confirm whether this went out. Check Sent mail: ${item}`
      : `Sending failed: ${item}`;
  }
}

/** One line of the report above a reply, with what it establishes. Code writes every
 *  line except a validated model-written question, which stays the model's. */
interface OutcomeLine {
  text: string;
  kind: SpanKind;
  execution?: ExecutionRef;
  origin?: "code" | "model";
}

const QUESTION_LEADS: Readonly<Record<OwnerQuestion["kind"], string>> = {
  choice: "",
  no_match: "",
  input_required: "A task is waiting for your answer:",
  auth_required: "A task is waiting for your go-ahead:",
};

/** A question as report lines: a model-written question keeps its author and is led by
 *  a code line tying it to its task; the candidates come from records. */
function questionLines(question: OwnerQuestion): OutcomeLine[] {
  const task: ExecutionRef | undefined = question.taskId
    ? { executionId: null, operation: question.operation ?? "task", resource: `task:${question.taskId}`, source: "worker", origin: null, state: question.kind }
    : undefined;
  const lines: OutcomeLine[] = [];
  if (question.author === "model") {
    lines.push({ text: QUESTION_LEADS[question.kind] || "Your answer is needed:", kind: "pending", ...(task ? { execution: task } : {}) });
    lines.push({ text: question.text, kind: "conversation", origin: "model" });
  } else {
    // Nothing matched: a list of what is open, not a pending step.
    lines.push({ text: question.text, kind: question.kind === "no_match" ? "statement" : "pending", ...(task ? { execution: task } : {}) });
  }
  for (const [index, choice] of (question.choices ?? []).entries()) {
    lines.push({ text: `${question.kind === "no_match" ? "-" : `${index + 1}.`} ${oneLine(choice.label)}`, kind: "statement" });
  }
  return lines;
}

/** A verified draft read, as he asked to see it. Content, never an approval. */
function viewLines(view: DraftReadView): OutcomeLine[] {
  if (view.status === "none_waiting") return [{ text: "No draft is waiting for approval in Aadi.", kind: "statement" }];
  return [{
    kind: "statement",
    text: [
      `Gmail draft${view.mailbox ? ` · ${oneLine(view.mailbox)}` : ""}`,
      `To · ${oneLine(view.to ?? "") || "(none)"}`,
      `Cc · ${oneLine(view.cc ?? "") || "(none)"}`,
      `Subject · ${oneLine(view.subject ?? "") || "(none)"}`,
      "",
      view.body || "(No plain-text body found.)",
      ...(view.truncated ? ["", "(Only the start of this draft is shown: the body is longer.)"] : []),
    ].join("\n"),
  }];
}

/** A reply with the turn's recorded outcomes above it, and who wrote each part. */
export interface ComposedEmailReply {
  /** Separate from receipt spans and from the conversational body. */
  status?: { state: ExecutionState; length: number };
  text: string;
  /** The code-written report (empty when there is none). */
  report: string;
  /** The reply's own text as it appears after the report ("" for the card-only marker). */
  body: string;
  /** Spans for text.slice(0, bodyStart): the report and its separator. */
  prefix: ReplySpan[];
  bodyStart: number;
}

function recoveryKind(journal: EmailTurnOutcomes, operation: string, recovery: EmailRecovery): SpanKind {
  if (recovery.read_only || recovery.reason === "write_unconfirmed") return "uncertain";
  if (recovery.reason === "approval_required") return "pending";
  // The same execution also has a recorded effect (Gmail accepted a send before a later step failed).
  for (const write of journal.writes.values()) {
    if (!write.card && write.execution?.executionId === operation) return "partial";
  }
  return "failed";
}

/** The report lines renderEmailOutcomes has always produced, in the same order. */
function outcomeLines(journal: EmailTurnOutcomes): OutcomeLine[] {
  const writes = [...journal.writes.values()];
  const ordinary = writes.filter(write => write.scheduleId === undefined);
  // A later step can send or discard a draft whose card appeared earlier.
  // Never present that earlier card as a current pending approval.
  const visible = journal.report ? ordinary.filter(write => {
    if (!write.card || !write.draft) return true;
    const { draftId, account } = write.draft;
    try {
      const action = latestDraftAction(draftId, account);
      return action?.status === "pending" && !!action.telegram_message_id;
    } catch {
      journal.report!.incomplete = true;
      journal.notices.add("I couldn't verify the current approval card.");
      return false;
    }
  }) : presentedOutcomes(ordinary);
  const lines: OutcomeLine[] = visible.map(outcome => ({
    text: outcome.line, kind: outcome.card ? "pending" : "receipt", execution: outcome.execution,
  }));
  const schedules = new Set<number>();
  const cards = new Map(writes.flatMap(write =>
    write.scheduleId !== undefined && write.scheduleCard ? [[write.scheduleId, write.scheduleCard] as const] : []));
  const recoveries: Array<{ operation: string; recovery: EmailRecovery }> = [];
  // A request can be confirmed or cancelled during composition. Read the
  // exact row once per rendering. An acknowledged card displaying that
  // state is already the confirmation. A queued voice card is not.
  function presentSchedule(id: number, operation?: string): void {
    if (schedules.has(id)) return;
    schedules.add(id);
    const resource = `scheduled_send:${id}`;
    // A successful cancellation is terminal and already attested by the
    // conditional update. No lookup per row when cancelling a batch.
    const cancellation = journal.writes.get(`cancel_schedule:${id}`);
    if (cancellation) {
      lines.push({ text: cancellation.line, kind: "receipt", execution: cancellation.execution && { ...cancellation.execution, resource, state: "cancelled" } });
      return;
    }
    let row: ScheduledSendRecord | undefined;
    try {
      row = getScheduledSend(id);
    } catch {
      console.error("Unable to read the schedule for an email reply.");
    }
    if (!journal.report && row && cards.get(id) === row.status) return;
    const source = writes.find(write => write.scheduleId === id && !write.card)?.execution ??
      writes.find(write => write.scheduleId === id)?.execution;
    const execution: ExecutionRef = source
      ? { ...source, resource, ...(row ? { state: row.status } : {}) }
      : { executionId: operation ?? null, operation: "schedule", resource, source: "tool", origin: null, ...(row ? { state: row.status } : {}) };
    lines.push({ text: scheduleResultLine(row), kind: scheduleLineKind(row), execution });
  }
  for (const write of writes) {
    if (write.scheduleId !== undefined) presentSchedule(write.scheduleId);
  }
  for (const [operation, recovery] of journal.recoveries.entries()) {
    if (recovery.scheduleId !== undefined) {
      presentSchedule(recovery.scheduleId, operation);
      // The current row replaces the earlier request to tap Confirm.
      // An independent failure posting the card must still be shown.
      if (recovery.reason === "approval_required" || recovery.reason === "already_handled") continue;
    }
    recoveries.push({ operation, recovery });
  }
  for (const confirmation of journal.confirmations) {
    // A completed change in the tool's own words. Without the execution it came from it
    // is still code-written, but not a linked receipt.
    const execution = journal.confirmationRefs?.get(confirmation);
    lines.push({ text: confirmation, kind: execution ? "receipt" : "statement", ...(execution ? { execution } : {}) });
  }
  // A draft approval can also be reported by its owner-facing recovery.
  // Preserve separate recoveries, even when two attempts have identical text.
  const seenNotices = new Set(recoveries
    .filter(({ recovery }) => recovery.state.tool === "confirm_send_pending_draft")
    .map(({ recovery }) => recovery.userMessage));
  for (const notice of journal.notices) {
    if (seenNotices.has(notice)) continue;
    seenNotices.add(notice);
    lines.push({ text: notice, kind: journal.noticeKinds?.get(notice) ?? "statement" });
  }
  // Each unresolved operation failure is emitted once, even when messages match.
  const notices = recoveryNoticesForOwner(recoveries.map(({ recovery }) => recovery));
  notices.forEach((text, index) => {
    const { operation, recovery } = recoveries[index]!;
    const tool = typeof recovery.state.tool === "string" ? recovery.state.tool : "email";
    lines.push({
      text,
      kind: recoveryKind(journal, operation, recovery),
      execution: {
        executionId: operation, operation: tool, source: "tool", origin: null,
        resource: recovery.scheduleId !== undefined ? `scheduled_send:${recovery.scheduleId}` : null,
      },
    });
  });
  // Reads he asked to see, then what he must answer: content and questions, not effects.
  for (const view of journal.views?.values() ?? []) lines.push(...viewLines(view));
  for (const question of journal.questions?.values() ?? []) lines.push(...questionLines(question));
  return lines;
}

/** A tool ending normally (including a legacy string result) never mints a receipt.
 * Keep independent outcomes below this summary, including simultaneous failures. */
function statusLine(journal: EmailTurnOutcomes, lines: OutcomeLine[]): OutcomeLine & { state: ExecutionState } {
  const report = journal.report!;
  const tools = report.tools;
  const has = (kind: SpanKind) => lines.some(line => line.kind === kind);
  const completed = has("receipt");
  const uncertain = report.unverified || journal.uncertain || journal.inFlight > 0 || has("uncertain") ||
    tools.some(t => t.status === "uncertain");
  const questions = [...journal.questions?.values() ?? []];
  const asks = questions.some(question => question.kind === "choice" || question.kind === "input_required");
  const approval = questions.some(question => question.kind === "auth_required");
  const pending = report.pendingApproval || report.deferred || has("pending");
  const failed = report.incomplete || has("failed") || has("partial") ||
    tools.some(t => stillUnfinished(t) && journal.recoveries.get(t.executionId ?? "")?.reason !== "approval_required");
  // The banner is code-authored. Only the individual linked lines are receipts.
  if (uncertain) return { state: "uncertain", kind: "uncertain", text: completed ? "⚠ Partly completed. An outcome is uncertain." : "⚠ Outcome uncertain." };
  if (failed) return completed || has("partial") || report.partialRead
    ? { state: "partially_completed", kind: "partial", text: "◐ Partly completed." }
    : { state: "failed", kind: "failed", text: "⚠ Request failed or incomplete." };
  // A question is never a result: it says what he must supply, not what happened.
  if (asks) return { state: "input_required", kind: "pending", text: completed ? "◷ Changes recorded. Waiting for your answer." : "◷ Waiting for your answer." };
  if (approval) return { state: "auth_required", kind: "pending", text: completed ? "◷ Changes recorded. Waiting for your go-ahead." : "◷ Waiting for your go-ahead." };
  if (pending) return { state: "pending", kind: "pending", text: completed ? "◷ Changes recorded. Further action pending." : "◷ Pending." };
  if (completed) return { state: "completed", kind: "statement", text: "✓ Verified changes below." };
  if (report.requested) return { state: "requested", kind: "pending", text: "◷ Action requested. No result yet." };
  if (tools.some(t => t.effect !== "read" && t.effect !== "task" && t.status === "ok")) {
    return { state: "uncertain", kind: "uncertain", text: "⚠ No change verified." };
  }
  if (tools.some(t => t.effect === "read") || journal.views?.size) {
    return { state: "read_only", kind: "statement", text: "ℹ Records checked. No changes made." };
  }
  return { state: "no_action", kind: "statement", text: "ℹ No action performed this turn." };
}

/** The latch applies again at presentation, including timeouts and delegated turns. */
export function composeEmailOutcomes(journal: EmailTurnOutcomes, reply: string): ComposedEmailReply {
  const unchanged: ComposedEmailReply = { text: reply, report: "", body: reply, prefix: [], bodyStart: 0 };
  if (!hasEmailOutcomeLines(journal)) return unchanged;
  const lines = outcomeLines(journal);
  const banner = journal.report ? statusLine(journal, lines) : undefined;
  if (banner) lines.unshift(banner);
  if (lines.length === 0) return unchanged;
  const report = lines.map((line) => line.text).join("\n");
  // The card-only marker means the model had nothing to add: the report is the reply.
  const controlled = journal.report && (journal.report.locked || journal.writes.size || journal.confirmations.size || journal.recoveries.size || journal.uncertain);
  const body = controlled || reply === "" || reply === DRAFT_CARD_ONLY ? "" : reply;
  const spans: ReplySpan[] = [];
  lines.forEach((line, index) => {
    if (index > 0) spans.push({ origin: "code", kind: "statement", length: 1 });
    spans.push({ origin: line.origin ?? "code", kind: line.kind, length: line.text.length, ...(line.execution ? { execution: line.execution } : {}) });
  });
  if (body) spans.push({ origin: "code", kind: "statement", length: 2 });
  return {
    text: body ? `${report}\n\n${body}` : report,
    report,
    ...(banner ? { status: { state: banner.state, length: banner.text.length } } : {}),
    body,
    prefix: normalizeSpans(spans),
    bodyStart: body ? report.length + 2 : report.length,
  };
}

/** Text-only surfaces follow the same runtime ownership rule as Telegram. */
export function renderEmailOutcomes(journal: EmailTurnOutcomes, reply: string): string {
  return composeEmailOutcomes(journal, reply).text;
}

export function emailOutcomeTime(timestamp?: string | null): string | undefined {
  if (!timestamp) return undefined;
  const parsed = new Date(timestamp.includes("T") ? timestamp : `${timestamp.replace(" ", "T")}Z`);
  if (!Number.isFinite(parsed.getTime())) return undefined;
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(parsed);
}

export function outcomeRecipient(header: string): string {
  return parseAddressList(header).map(({ name, email }) => name ? `${oneLine(name)} <${email}>` : email).join(", ") || "the recipient";
}

export function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

export function sentOutcomeLine(to: string, sentAt?: string | null, subject?: string | null): string {
  const time = emailOutcomeTime(sentAt);
  return `Sent to ${outcomeRecipient(to)}${time ? ` at ${time} IST` : ""}${subject ? ` on '${oneLine(subject)}'` : ""}.`;
}

export type EmailFailureReason =
  | "input_needed" | "choice_required" | "not_authorized" | "refused" | "excluded"
  | "approval_required" | "already_handled" | "provider_read_failed" | "provider_rejected"
  | "write_unconfirmed" | "draft_closed" | "draft_missing" | "message_missing" | "card_not_shown"
  /** A draft body was to be replaced before its whole current body had been read. Nothing was written. */
  | "body_not_read";

export class EmailOperationError extends Error {
  constructor(
    message: string,
    readonly reason: EmailFailureReason,
    readonly evidence: {
      account?: "work" | "personal";
      draftId?: string;
      threadId?: string;
      recipient?: string;
      messageId?: string;
      sequenceId?: number;
      scheduleId?: number;
      choiceId?: number;
      lookup?: "sent" | "drafts";
    } = {},
    /** What Vishnu reads when `message` is written for the model; the tool result keeps
     *  `message`. Unset: he reads `message` as written. */
    readonly ownerText?: string,
  ) {
    super(message);
    this.name = "EmailOperationError";
  }
}

export function noteEmailFailure(failure: EmailOperationError): string {
  const observation = operations.getStore();
  if (observation?.failure?.reason === "write_unconfirmed") return failure.message;
  if (observation) observation.failure = failure;
  const journal = currentEmailTurn();
  if (journal && failure.reason === "write_unconfirmed") {
    journal.uncertain = true;
    if (!observation?.recoveryTool) {
      journal.notices.add(failure.message);
      noteNoticeKind(journal, failure.message, "uncertain");
    }
  }
  return failure.message;
}

export function definitelyRejectedWrite(error: unknown): boolean {
  const response = error as { error_code?: unknown; code?: unknown; status?: unknown; response?: { status?: unknown } } | null;
  const status = Number(response?.response?.status ?? response?.error_code ?? response?.status ?? response?.code);
  return status >= 400 && status < 500 && status !== 408 && status !== 409;
}

export function emailProviderWriteInProgress(): boolean {
  return providerWrites.getStore() === true;
}

export function requireWritableEmailTurn(): void {
  if (currentEmailTurn()?.uncertain) {
    throw new EmailOperationError("An email write is unconfirmed. Use read-only tools to check its status.", "write_unconfirmed");
  }
}

export async function emailProviderRead<T>(
  operation: () => Promise<T>, message: string, evidence: EmailOperationError["evidence"] = {},
): Promise<T> {
  try {
    return await operation();
  } catch (cause) {
    if (cause instanceof EmailOperationError) throw cause;
    throw new EmailOperationError(message, "provider_read_failed", evidence);
  }
}

/** Wrap only the provider write, after local validation and provider reads. */
export async function trackEmailProviderWrite<T>(operation: () => Promise<T>): Promise<T> {
  requireWritableEmailTurn();
  const journal = currentEmailTurn();
  if (journal) journal.inFlight += 1;
  try {
    return await providerWrites.run(true, operation);
  } finally {
    if (journal) journal.inFlight -= 1;
  }
}

/** Acknowledge draft writes only after both the provider and SQLite accept them.
 * The partial unique index closes the restart window before a provider response.
 * No body, address or provider payload is copied to the evidence table. */
export async function writeGmailDraft<T extends { data: { id?: string | null } }>(
  operation: () => Promise<T>,
  input: {
    rejected: string;
    unconfirmed: string;
    evidence: EmailOperationError["evidence"] & { account: string; recipient: string };
  },
): Promise<T & { data: { id: string } }> {
  requireWritableEmailTurn();
  const { account, draftId, threadId, recipient } = input.evidence;
  const target = draftId ?? threadId ?? (parseAddressList(recipient).map(r => r.email.toLowerCase()).sort().join(",") || recipient);
  const hash = createHash("sha256").update(target).digest("hex");
  const id = randomUUID();
  const claimed = db.prepare(`INSERT INTO draft_write_evidence
    (id, execution_id, account, operation, target_hash, draft_id, status)
    VALUES (?, ?, ?, ?, ?, ?, 'pending') ON CONFLICT DO NOTHING`)
    .run(id, currentExecutionScope()?.executionId ?? null, account, draftId ? "updated" : "created", hash, draftId ?? null);
  const unknown = (message: string): EmailOperationError => {
    const error = new EmailOperationError(message, "write_unconfirmed", input.evidence);
    noteEmailFailure(error);
    return error;
  };
  if (!claimed.changes) throw unknown("An earlier draft write is unresolved. I did not repeat it. Check Gmail.");
  try {
    const result = await emailProviderWrite(operation, input);
    const savedId = result.data.id;
    if (!savedId?.trim() || (draftId && savedId !== draftId)) throw unknown(input.unconfirmed);
    const saved = db.prepare(`UPDATE draft_write_evidence SET status='completed', draft_id=?, observed_at=CURRENT_TIMESTAMP
      WHERE id=? AND status='pending'`).run(savedId, id);
    if (saved.changes !== 1) throw unknown(input.unconfirmed);
    return { ...result, data: { ...result.data, id: savedId } };
  } catch (cause) {
    const rejected = cause instanceof EmailOperationError && cause.reason === "provider_rejected";
    try {
      db.prepare("UPDATE draft_write_evidence SET status=?, observed_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'")
        .run(rejected ? "failed" : "uncertain", id);
    } catch {
      // The original pending claim remains blocking even when settlement fails.
    }
    if (cause instanceof EmailOperationError) throw cause;
    throw unknown("I couldn't verify the saved draft. Check Gmail before making another change.");
  }
}

export async function emailProviderWrite<T>(operation: () => Promise<T>, input: {
  rejected: string;
  unconfirmed: string;
  evidence?: EmailOperationError["evidence"];
  reportRejection?: boolean;
}): Promise<T> {
  try {
    return await trackEmailProviderWrite(operation);
  } catch (cause) {
    if (cause instanceof EmailOperationError) throw cause;
    const rejected = definitelyRejectedWrite(cause);
    const error = new EmailOperationError(
      rejected ? input.rejected : input.unconfirmed,
      rejected ? "provider_rejected" : "write_unconfirmed",
      input.evidence,
    );
    if (!rejected || input.reportRejection !== false) noteEmailFailure(error);
    throw error;
  }
}
