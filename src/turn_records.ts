import type { ExecutionRecord } from "./agents/dispatch.js";
import { toolOwnership } from "./agents/registry.js";
import {
  addEmailOutcomes, addOwnerQuestion, addOwnerView, dropConfirmation, holdChoices, noteConfirmation, noteNoticeKind, noteSettled,
  withEmailTurn, type EmailTurnOutcomes,
} from "./email_outcomes.js";
import { clearResolvedRecoveries, hasEmailRecovery, recordEmailRecovery } from "./email_recovery.js";
import type { ExecutionRef, SpanKind } from "./provenance.js";
import { completedLines, completedResources, satisfied } from "./receipt.js";
import { bindsPresentation, callRole } from "./turn_decision.js";
import { failureLine, isSilentTool, markRetried, stillUnfinished, type TurnTool } from "./turn_outcomes.js";

/** Where a record is being reported, and what is already known there. */
export interface RecordTarget {
  /** The calls reported so far in this loop or report, in order. */
  tools: TurnTool[];
  /** This journal is presented to him (his own turn, or a job's report): what a call asks
   *  him and the records he asked to see are added to it. */
  presents?: boolean;
  /** The provenance origin of the lines this record adds. */
  origin: string | null;
  /** The call was a terminal report he asked to see (callRole), not a lookup. */
  report: boolean;
  /**
   * A delegated job's record: its job may have run on a journal of its own, so its email
   * writes, recovery and notes are copied here, and the choices it offered are held. Its
   * questions and views are reported with its step (orchestrator.workflowReport).
   */
  delegated?: boolean;
  /** A journal already presented to him (a late job's foreground turn): nothing it showed
   *  is shown again. */
  shown?: EmailTurnOutcomes;
  /** Only a job's email writes recorded from this time on are this turn's. */
  since?: number;
  /** A meta tool (delegate_tasks, continue_task, ...): not an execution, so not listed. */
  meta?: boolean;
}

/**
 * A record of a read he did not ask to see (turn_decision.callRole "lookup"): context for the
 * model's own answer, not part of what code reports. A capability's own write (no tool by
 * its name) is never one.
 */
export function recordIsLookup(record: Pick<ExecutionRecord, "operation" | "effect">, report: boolean): boolean {
  const effect = record.effect ?? toolOwnership(record.operation)?.effect;
  return !bindsPresentation(callRole(record.operation, report)) && (!!toolOwnership(record.operation) || effect === "read");
}

/**
 * Reports one execution record into a turn's journal: the one route for a call this loop
 * dispatched, a delegated job's record in the foreground, and a job's record delivered
 * late. Its status is the record's; its lines are the ones its code wrote. Nothing here
 * reads content for a status.
 */
export function reportRecord(journal: EmailTurnOutcomes, record: ExecutionRecord, at: RecordTarget): void {
  const name = record.operation;
  const { status, outcomes } = record;
  const shown = at.shown;
  if (!at.meta) (journal.records ??= []).push(record);
  if (at.delegated) {
    // Copied from the job's own journal: writes recorded in this turn (or not shown in its
    // foreground turn), its recovery and its notes.
    const writes = (record.emailOutcomes ?? []).filter(outcome =>
      !shown?.writes.has(outcome.id) && (at.since === undefined || outcome.recordedAt >= at.since));
    if (writes.length) withEmailTurn(journal, () => addEmailOutcomes(writes));
    if (record.emailRecoveryUpdate) recordEmailRecovery(journal, record.emailRecoveryUpdate);
    for (const note of record.notes ?? []) {
      if (shown?.notices.has(note.text)) continue;
      journal.notices.add(note.text);
      if (note.kind) noteNoticeKind(journal, note.text, note.kind);
    }
    // An earlier run's failure that this run resolved (its dispatcher already cleared it in
    // the job's journal) is cleared here too, so it is not shown as unfinished.
    if (record.resolves?.length && hasEmailRecovery(name)) clearResolvedRecoveries(journal, record.resolves);
  }
  // An uncertain write blocks every later write this turn, wherever it ran.
  if (status === "uncertain") journal.uncertain = true;
  const effect = record.effect ?? toolOwnership(name)?.effect ?? (at.meta ? "task" : undefined);
  const recordIds = record.emailOutcomes?.map(item => item.id) ?? [];
  // A call that stopped to ask him, or that is held because its target is among the
  // records he is choosing between, changed nothing and failed nothing: the question is shown.
  const stated = outcomes.filter(item => !item.gate);
  const waits = (!!record.ownerQuestions?.length || (stated.length > 0 && stated.every(item => item.waitsOnChoice))) && status === "declined";
  // A meta call (a hand-off, a delegation) is not an execution: like a lookup, it is listed
  // but neither binds the report nor counts beside the calls that do.
  const lookup = at.meta || recordIsLookup(record, at.report);
  const tool: TurnTool = {
    name,
    effect: effect ?? "unknown",
    status,
    records: recordIds,
    ...(record.executionId ? { executionId: record.executionId } : {}),
    ...(waits ? { waitsOnOwner: true as const } : {}),
    ...(lookup ? { lookup: true as const } : {}),
  };
  // A call that left its record as asked resolves only the earlier calls the dispatcher
  // found it resolved: the same operation on the same target (an identical re-run, or a
  // validated retry_of link). Their failure lines go, unless another unfinished call shares
  // one, and so do the lines they stated themselves. Email writes' lines are recoveries,
  // which the dispatcher already cleared.
  if (satisfied(status)) {
    for (const earlier of markRetried(at.tools, { name, executionId: record.executionId, resolves: record.resolves })) {
      const line = failureLine(earlier);
      if (line && !hasEmailRecovery(earlier.name) && !at.tools.some(other => other !== earlier && stillUnfinished(other) && failureLine(other) === line)) {
        journal.notices.delete(line);
      }
      console.log(`agent loop: ${earlier.name} failure resolved by a linked call`);
    }
    for (const [line, settled] of journal.settled ?? []) {
      if (settled.execution?.executionId && record.resolves?.includes(settled.execution.executionId)) journal.settled!.delete(line);
    }
  }
  if (!isSilentTool(name) && name !== "answer_contact_question") at.tools.push(tool);
  const confirmation = completedLines(outcomes);
  // What the call stated other than a completed change, each in its own code-written line:
  // a held or pending step, a no-op, a refusal or a failure. Never a receipt.
  const execution: ExecutionRef | undefined = record.executionId
    ? { executionId: record.executionId, operation: name, source: "tool", origin: at.origin, resource: null }
    : undefined;
  let specific = false;
  for (const item of outcomes) {
    if (item.state === "completed" || !item.line || isSilentTool(name)) continue;
    const kind: SpanKind = item.state === "pending_approval" || item.waitsOnChoice ? "pending"
      : item.state === "unchanged" ? "statement" : item.state === "uncertain" ? "uncertain" : "failed";
    if (kind === "failed" || kind === "uncertain" || item.waitsOnChoice) specific = true;
    if (shown?.settled?.has(item.line)) continue;
    noteSettled(journal, item.line, kind, execution && {
      ...execution, ...(item.resource ? { resource: item.resource } : {}), state: item.waitsOnChoice ? "input_required" : item.state,
    });
  }
  if (effect && effect !== "read" && stillUnfinished(tool) && !waits && !record.emailRecovery && !specific) {
    // A write that did not finish gets its line from the records, in plain words; the
    // tool's own text (an exception, a tool name) stays in the log. Email write failures
    // live in recoveries (keyed by execution), never also in the unkeyed notices set.
    const line = failureLine(tool);
    console.log(`agent loop: ${name} did not finish status=${status}: ${record.content.replace(/\s+/g, " ").slice(0, 200)}`);
    if (line && !shown?.notices.has(line)) {
      journal.notices.add(line);
      noteNoticeKind(journal, line, status === "uncertain" ? "uncertain" : status === "partial" ? "partial" : "failed");
    }
  }
  if (effect && effect !== "read" && (status === "completed" || status === "partial") && !record.emailRecovery) {
    journal.changed.add(name);
  }
  // A completed change, as its own record puts it: shown once, above the reply.
  if (confirmation && !isSilentTool(name) && !shown?.confirmations.has(confirmation)) {
    const resources = completedResources(outcomes);
    noteConfirmation(journal, confirmation, execution && { ...execution, resource: resources.length ? resources.join(" ") : null });
  }
  // A change a later call undid (a save merged into an update) is no longer confirmed.
  if (satisfied(status)) {
    for (const line of record.withdrawn ?? []) dropConfirmation(journal, line);
  }
  if (at.delegated) {
    // The records a delegated call offered him are held for this turn too: a later call
    // here on one of them is held, not run (email_outcomes.holdForOwnerChoice).
    for (const question of record.ownerQuestions ?? []) holdChoices(journal, question);
  } else if (at.presents) {
    // His own turn: what the call asks him, and the read he asked to see, from records.
    for (const question of record.ownerQuestions ?? []) addOwnerQuestion(journal, question);
    if (at.report) for (const view of record.ownerViews ?? []) addOwnerView(journal, view);
  }
}
