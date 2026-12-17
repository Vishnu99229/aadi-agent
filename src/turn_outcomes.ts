/**
 * What a turn's tools did, as the dispatcher recorded it, and the lines code writes from
 * those records. A reply's words are never read here. Completed changes are confirmed by
 * the tools themselves (confirmAction, rendered from the turn journal); this module says,
 * in plain words, what did not finish. Tool names stay in the logs.
 */

import { didNotFinish, resolvable, satisfied, type ExecutionStatus } from "./receipt.js";

/**
 * A turn's report: the calls reported into it, from their records, and what the turn itself
 * establishes. Only the runtime sets these fields; nothing here decides what is shown; the
 * composer derives that from the records (email_outcomes.composeEmailOutcomes).
 */
export interface TurnReport {
  tools: TurnTool[];
  /** An action batch is running: if the turn is cut short now, a write may have happened. */
  requested?: boolean;
  /**
   * The turn stopped before the model finished his request (a timeout, an error, a format
   * problem, a step limit), in code's words: reported as an outcome that did not finish.
   */
  unfinished?: string;
  /**
   * Nothing he asked for needs words the report cannot carry: the model's final answer said
   * what code shows covers his whole message, or he was asked a question before anything
   * ran. Unset, a turn whose model words are not shown says so (UNANSWERED_NOTICE).
   */
  covered?: true;
}

export type ExecutionState = "pending" | "completed" | "failed" |
  "partially_completed" | "uncertain" | "read_only" | "no_action" |
  /** Waiting for his answer (a choice or a paused task's question), or his go-ahead. */
  "input_required" | "auth_required";

/** One tool this turn, from its dispatch record. */
export interface TurnTool {
  name: string;
  /** From the tool registry: read, draft, write, external; task for a hand-off; unknown otherwise. */
  effect: string;
  /** combine() over the call's outcomes (receipt.ts). */
  status: ExecutionStatus;
  /** Record ids the call's write left behind (email-journal outcomes). */
  records: string[];
  /** The dispatcher's execution id for the call, when it ran through the dispatcher. */
  executionId?: string;
  /**
   * A read he did not ask to see (turn_decision.callRole "lookup"): context for the model.
   * In a turn with other calls it is listed but left out of the turn's status.
   */
  lookup?: true;
  /**
   * The execution id of a later call that resolved this failed or refused one: the
   * dispatcher established that it completed the same operation on the same target (an
   * identical re-run, or a validated retry_of link, which for an email write may name one
   * refused on its arguments before it reached any target; see tool_executions). Never set
   * by tool name alone, and never on an uncertain call: it may have happened outside.
   */
  resolvedBy?: string;
  /**
   * It stopped to ask him (a choice, a missing value) or is held because its target is
   * among the records he is choosing between: declined, but nothing failed; the question
   * is shown instead of a failure line.
   */
  waitsOnOwner?: true;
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

/** Did not finish as asked, and no later call of the turn resolved it (see TurnTool.resolvedBy). */
export function stillUnfinished(tool: Pick<TurnTool, "status" | "resolvedBy">): boolean {
  return didNotFinish(tool.status) && tool.resolvedBy === undefined;
}

/** What a record carries for resolution: its identity and the dispatcher's `resolves` link. */
interface LinkedRecord {
  executionId?: string;
  /** For a record rebuilt from stored evidence, or answered from another call: the
   *  execution it stands for. */
  reusedFrom?: string;
  operation: string;
  status: ExecutionStatus;
  resolves?: readonly string[];
}

/**
 * The records, in order, that a later record explicitly resolved: an earlier failed or
 * declined execution of the same operation whose identity a later satisfied record names
 * in `resolves` (the dispatcher's validated link: an identical re-run or a validated
 * retry_of). The record-list counterpart of markRetried. Never by the operation's name
 * alone; an uncertain or partial record, or one no later record names, is never resolved.
 */
export function resolvedRecords<T extends LinkedRecord>(records: readonly T[]): Set<T> {
  const resolved = new Set<T>();
  records.forEach((later, index) => {
    if (!satisfied(later.status) || !later.resolves?.length) return;
    for (const earlier of records.slice(0, index)) {
      const identity = earlier.executionId ?? earlier.reusedFrom;
      if (identity === undefined || !later.resolves.includes(identity)) continue;
      if (earlier.operation === later.operation && resolvable(earlier.status)) resolved.add(earlier);
    }
  });
  return resolved;
}

/**
 * A call just completed, and the dispatcher resolved these earlier executions with it
 * (`resolves`: an identical re-run or a validated retry_of link, see tool_executions).
 * Marks exactly those earlier calls, of the same tool, that failed or were declined, and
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
    if (!resolvable(tool.status)) continue;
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
  if (isSilentTool(tool.name) || !didNotFinish(tool.status)) {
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
  if (tool.status === "declined") {
    // A rule stopped it, nothing matched or it needs his answer first: that attempt changed
    // nothing, said so it fits a refusal and a question alike.
    return action ? `An attempt to ${action} stopped before it changed anything.` : "A change I tried stopped before it changed anything.";
  }
  if (tool.status === "partial") {
    return action ? `An attempt to ${action} only partly went through.` : "A change I tried only partly went through.";
  }
  return action ? `An attempt to ${action} didn't go through.` : "A change I tried didn't go through.";
}
