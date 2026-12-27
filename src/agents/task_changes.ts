import { getCheckpoint, setCheckpoint, TASK_CHANGES, toolCallsOf, type TaskRecord } from "./store.js";
import { toolOwnership } from "./registry.js";
import { changesNothing } from "./task_scope.js";

/**
 * Whether a step's own run may have changed something, kept as it happens. A step is only ever
 * given again when it is proven that it changed nothing, so a record that is missing, was cut
 * short or could not be written is never read as "nothing happened":
 *
 *   none      proven: it ran to its end and started no change
 *   recorded  it started changes, each on record with how it ended
 *   unsure    anything else, and what stands while it runs, so a crash leaves it so
 */
export type TaskChanges = "none" | "recorded" | "unsure";

const running = new Map<string, TaskChanges>();

function stored(taskId: string): TaskChanges {
  const value = getCheckpoint<unknown>(taskId, TASK_CHANGES);
  return value === "none" || value === "recorded" ? value : "unsure";
}

/** Before a step does anything. It starts from what its runs before a pause left. */
export function openTaskChanges(taskId: string, attempt: number): void {
  const before = attempt <= 1 ? "none" : stored(taskId);
  // Not on record as open, it doesn't start: a crash would leave the earlier word standing.
  setCheckpoint(taskId, TASK_CHANGES, "unsure" satisfies TaskChanges);
  running.set(taskId, before);
}

/** A change is about to start in this step, or its outcome can't be told (recorded false). Said
 *  before the change, never after, and never taken back. */
export function noteTaskChange(taskId: string | undefined, recorded: boolean): void {
  const now = taskId === undefined ? undefined : running.get(taskId);
  if (now === undefined) return;
  running.set(taskId!, recorded && now !== "unsure" ? "recorded" : "unsure");
}

/** Once the step's run is over. When this can't be written, "unsure" stands. */
export function closeTaskChanges(taskId: string): void {
  const now = running.get(taskId);
  if (now === undefined) return;
  running.delete(taskId);
  try {
    setCheckpoint(taskId, TASK_CHANGES, now);
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`agent task: record of its changes failed (${errorType}).`);
  }
}

/** What is known of the step's changes so far, for the step itself. */
export function taskChanges(taskId: string): TaskChanges {
  return running.get(taskId) ?? stored(taskId);
}

/** Whether it is proven that a step changed nothing: it never started, or its word at its end and
 *  its calls' records both say so. One still running, given up on or not, proves nothing yet. A
 *  reaction doesn't count as a change. */
export function changedNothing(task: Pick<TaskRecord, "task_id" | "attempts">): boolean {
  if (toolCallsOf(task.task_id).some(({ tool }) => !changesNothing(tool, toolOwnership(tool)?.effect ?? "external"))) {
    return false;
  }
  return task.attempts === 0 || stored(task.task_id) === "none";
}
