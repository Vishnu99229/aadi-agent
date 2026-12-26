import type { LlmTool } from "../llm.js";
import { confirmAction, toolOutcome } from "../receipt.js";
import { quoted } from "../confirm_text.js";
import { getTask, getTasks, markTaskDone, type TaskRecord } from "../db.js";
import { openSchedulesForTask, unauthorizedScheduleChange } from "../action_context.js";
import type { ToolTurn } from "./index.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "delete_task",
  description:
    "Delete or dismiss a task so it stops appearing in list_tasks. Pass either its numeric id or a text fragment; with an id, only that task is touched. Use this when Vishnu says to delete, drop or remove a task. Do not use this for ignore — call ignore_item instead so the task stays stored.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "number", description: "Task id from list_tasks. When given, only this task is used, and an unknown id fails." },
      query: {
        type: "string",
        description:
          "Text fragment matched case-insensitively against the task text. Use when the id isn't known.",
      },
    },
    required: [],
  },
};

function findByQuery(query: string) {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  return getTasks().filter(
    (task) =>
      task.status === "open" &&
      task.text.toLowerCase().includes(needle),
  );
}

export function handler(input: unknown, turn?: ToolTurn): string {
  const values = input as { id?: unknown; query?: unknown };

  // An explicit id is the only target: an invalid or unknown id fails, never falls back to
  // the query (the call's record id is what its retry linkage relies on).
  if (values.id !== undefined && values.id !== null) {
    if (typeof values.id !== "number" || !Number.isSafeInteger(values.id) || values.id <= 0) {
      throw new Error("id must be a positive integer task id from list_tasks.");
    }
    const task = getTask(values.id);
    if (!task) {
      throw new Error(`Task ${values.id} was not found. Use list_tasks to see what's there.`);
    }
    return dismissTask(task, turn);
  }

  const hasQuery = typeof values.query === "string" && values.query.trim();
  if (!hasQuery) {
    throw new Error("Provide either id (task id) or query (text fragment).");
  }
  const matches = findByQuery(values.query as string);
  if (matches.length === 0) {
    throw new Error(
      `No open task found matching "${values.query}". Use list_tasks to see what's there.`,
    );
  }
  if (matches.length > 1) {
    return JSON.stringify({
      ambiguous: true,
      matches: matches.map((t) => ({
        id: t.id,
        text: t.text,
        tag: t.tag,
        due_at: t.due_at,
        status: t.status,
      })),
    });
  }
  return dismissTask(matches[0]!, turn);
}

function dismissTask(task: TaskRecord, turn: ToolTurn | undefined): string {
  if (task.status === "done") {
    return JSON.stringify({
      id: task.id,
      tag: task.tag,
      status: "done",
      already_done: true,
    });
  }

  const unauthorized = unauthorizedScheduleChange(openSchedulesForTask(task.id), turn);
  if (unauthorized) {
    return toolOutcome("refused", `Not removed: ${unauthorized}`);
  }
  if (!markTaskDone(task.id)) {
    throw new Error(`Task ${task.id} could not be dismissed.`);
  }

  console.log(`Task ${task.id}: status -> done (deleted)`);
  confirmAction(`Removed from your tasks: ${quoted(task.text)}.`);
  return JSON.stringify({ id: task.id, tag: task.tag, status: "done" });
}
