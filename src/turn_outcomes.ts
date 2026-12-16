/**
 * What a turn's tools did, as the dispatcher recorded it, and the lines code writes from
 * those records. A reply's words are never read here. Completed changes are confirmed by
 * the tools themselves (confirmAction, rendered from the turn journal); this module says,
 * in plain words, what did not finish. Tool names stay in the logs.
 */

/**
 * ok: done (or a card is waiting on his tap). no_op: nothing needed doing or nothing
 * matched, so nothing changed and nothing failed. failed / refused: it did not happen.
 * uncertain: it may or may not have happened outside.
 */
export type TurnToolStatus = "ok" | "no_op" | "failed" | "refused" | "uncertain";

/** Shared by direct dispatch, specialist handoffs and durable workflow reports.
 * Only the runtime sets these fields. A model decision can request an action
 * but cannot supply its state or clear a previous operational commitment. */
export interface TurnReport {
  locked: boolean;
  tools: TurnTool[];
  requested?: boolean;
  deferred?: boolean;
  incomplete?: boolean;
  pendingApproval?: boolean;
  partialRead?: boolean;
  unverified?: boolean;
  /**
   * Whether this reply to his message is known to cover every part of it. Set "unknown"
   * by the agent loop on his own turn; only the model's explicit verdict in its final
   * answer (or a question back to him) makes it "known". An operational reply finalized
   * while still unknown (a terminal tool exit, an uncertain write, an interrupted or
   * timed-out turn, a foreground delegation) carries the unanswered fallback notice
   * (email_outcomes.composeEmailOutcomes). Absent on reports that answer no message,
   * such as a late job notification.
   */
  coverage?: "unknown" | "known";
}

export type ExecutionState = "requested" | "pending" | "completed" | "failed" |
  "partially_completed" | "uncertain" | "read_only" | "no_action" |
  /** Waiting for his answer (a choice or a paused task's question), or his go-ahead. */
  "input_required" | "auth_required";

/** One tool this turn, from its dispatch record. */
export interface TurnTool {
  name: string;
  /** From the tool registry: read, draft, write, external; task for a hand-off; unknown otherwise. */
  effect: string;
  status: TurnToolStatus;
  /** Record ids the call's write left behind (email-journal outcomes). */
  records: string[];
  /** The dispatcher's execution id for the call, when it ran through the dispatcher. */
  executionId?: string;
  /**
   * The execution id of a later call that resolved this failed or refused one: the
   * dispatcher established that it completed the same operation on the same target (an
   * identical re-run, or a validated retry_of link, which for an email write may name one
   * refused on its arguments before it reached any target; see tool_executions). Never set
   * by tool name alone, and never on an uncertain call: it may have happened outside.
   */
  resolvedBy?: string;
}

/**
 * Tools whose effect is itself what he sees, so no line is ever written for them, done or
 * not: an emoji reaction lands on his own message.
 */
const SILENT_TOOLS: ReadonlySet<string> = new Set(["react_to_message"]);

export function isSilentTool(name: string): boolean {
  return SILENT_TOOLS.has(name);
}

/** Whether a tool can change anything. An effect not on record counts as a possible write. */
export function mayWrite(tool: Pick<TurnTool, "effect">): boolean {
  return tool.effect !== "read" && tool.effect !== "task";
}

/** Whether the call did not finish as asked. A no-op is not a failure. */
export function didNotFinish(tool: Pick<TurnTool, "status">): boolean {
  return tool.status === "failed" || tool.status === "refused" || tool.status === "uncertain";
}

/** Did not finish, and no later call of the turn resolved it (see TurnTool.resolvedBy). */
export function stillUnfinished(tool: Pick<TurnTool, "status" | "resolvedBy">): boolean {
  return didNotFinish(tool) && tool.resolvedBy === undefined;
}

/**
 * A call just completed, and the dispatcher resolved these earlier executions with it
 * (`resolves`: an identical re-run or a validated retry_of link, see tool_executions).
 * Marks exactly those earlier calls, of the same tool, that failed or were refused, and
 * returns them so their lines can be withdrawn. A call of the same tool that the
 * dispatcher did not link stays unfinished, and so does an uncertain one.
 */
export function markRetried(
  tools: readonly TurnTool[],
  completed: { name: string; executionId?: string; resolves?: readonly string[] },
): TurnTool[] {
  const marked: TurnTool[] = [];
  if (!completed.executionId || !completed.resolves?.length) return marked;
  for (const tool of tools) {
    if (tool.executionId === undefined || !completed.resolves.includes(tool.executionId)) continue;
    if (tool.name !== completed.name || tool.resolvedBy !== undefined) continue;
    if (tool.status !== "failed" && tool.status !== "refused") continue;
    tool.resolvedBy = completed.executionId;
    marked.push(tool);
  }
  return marked;
}

/**
 * The action each write tool takes, in his words, for a line about it. Registry data keyed
 * by tool name, never read from any text. A tool not listed is named generically.
 */
const ACTION_WORDS: Readonly<Record<string, string>> = {
  add_account: "add the account",
  update_account: "update the account",
  remove_account: "remove the account",
  add_sales_fact: "save the sales fact",
  remove_sales_fact: "remove the sales fact",
  start_sequence: "start the sequence",
  stop_sequence: "stop the sequence",
  set_sequence_timezone: "set the sequence time zone",
  prepare_build: "prepare the build",
  draft_reply: "draft the reply",
  draft_new_email: "draft the email",
  update_draft: "update the draft",
  draft_mom: "draft the minutes",
  resend_draft_card: "show the draft card again",
  confirm_send_pending_draft: "send the email",
  discard_pending_draft: "discard the draft",
  send_email: "send the email",
  cancel_scheduled_send: "cancel the scheduled email",
  edit_scheduled_email: "change the scheduled email",
  propose_calendar_event: "prepare the calendar event",
  create_event: "create the calendar event",
  create_meeting: "set up the meeting",
  book_meeting: "book the meeting",
  move_event: "move the event",
  delete_calendar_event: "delete the event",
  add_calendar_attendee: "add the attendee",
  change_meeting_attendees: "change the attendees",
  learn_qa_bank: "learn from the document",
  save_memory: "save that",
  update_memory: "update that memory",
  forget_memory: "forget that",
  add_task: "add the task",
  complete_task: "complete the task",
  delete_task: "delete the task",
  set_reminder: "set the reminder",
  cancel_reminder: "cancel the reminder",
  add_date: "save the date",
  remove_date: "remove the date",
  mark_bill_paid: "mark the bill paid",
  ignore_bill: "stop tracking the bill",
  ignore_item: "stop tracking that",
  resume_item: "start tracking that again",
  change_setting: "change the setting",
  manage_big_job: "update the job",
  file_meeting_notes: "file the meeting notes",
  run_maintenance: "run the maintenance step",
  answer_contact_question: "save the contact details",
  propose_meeting_slots: "suggest meeting times",
};

/**
 * The line for one tool call that did not finish, or none (a silent tool, or one that
 * finished). It describes that attempt only, never the whole request: another call in the
 * same turn may still have done what he asked, and this line has to stay true beside it.
 * The failure itself is never hidden; only a dispatcher link withdraws it (markRetried).
 */
export function failureLine(tool: Pick<TurnTool, "name" | "effect" | "status">): string | undefined {
  if (isSilentTool(tool.name) || !didNotFinish(tool)) {
    return undefined;
  }
  if (!mayWrite(tool)) {
    return "I couldn't look something up just now, so part of this may be missing.";
  }
  const action = ACTION_WORDS[tool.name];
  if (tool.status === "uncertain") {
    return action
      ? `I can't confirm an attempt to ${action} went through, so please check before trying again.`
      : "I can't confirm a change I tried went through, so please check before trying again.";
  }
  if (tool.status === "refused") {
    // A rule stopped it or it needs his answer first (code can't tell which without reading
    // words): that attempt changed nothing, said so it fits a refusal and a question alike.
    return action ? `An attempt to ${action} stopped before it changed anything.` : "A change I tried stopped before it changed anything.";
  }
  return action ? `An attempt to ${action} didn't go through.` : "A change I tried didn't go through.";
}

/** A line for each tool that did not finish (and was not resolved), each said once. */
export function failureLines(tools: readonly TurnTool[]): string[] {
  const lines: string[] = [];
  for (const tool of tools) {
    if (tool.resolvedBy !== undefined) continue;
    const line = failureLine(tool);
    if (line && !lines.includes(line)) {
      lines.push(line);
    }
  }
  return lines;
}
