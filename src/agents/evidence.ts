import { db } from "../db.js";
import type { ExecutionStatus, OutcomeState } from "../receipt.js";
import type { ExecutionRecord } from "./dispatch.js";

/**
 * An execution's evidence, kept in its own agent_tasks row (result_json.evidence) so a
 * record outlives the process that made it. Stored: identity, status, each outcome's state,
 * its code-written line (bounded) and resource id, question text and choice labels, the
 * executions it resolved, and when. Never stored: tool content, model text, record views,
 * draft or message bodies, search results, provider payloads or grants. Once the report
 * carrying it has been delivered, lines and question text are cleared and only statuses
 * and ids remain. Finished workflows, with their rows, go after 14 days
 * (store.pruneFinishedWorkflows).
 */
export interface StoredEvidence {
  executionId?: string;
  operation: string;
  agent?: string;
  effect?: string;
  /** Under whose authority it ran: the grant's source, never the grant. */
  authority?: string;
  /** What it answered: the owner's message or the correlation it ran under. */
  origin?: string | null;
  status: ExecutionStatus;
  outcomes: Array<{ state: OutcomeState; line?: string; resource?: string; gate?: true }>;
  questions?: Array<{ text?: string; choices?: string[] }>;
  resolves?: string[];
  reusedFrom?: string;
  at: string;
  /** Its report was delivered: lines and question text are cleared. */
  delivered?: true;
}

/** The longest code-written line kept in stored evidence. */
const LINE_LIMIT = 300;

function bounded(text: string): string {
  return text.length > LINE_LIMIT ? `${text.slice(0, LINE_LIMIT - 1)}…` : text;
}

/** What is stored for a record: never its content, views or payloads. */
export function evidenceOf(record: ExecutionRecord): StoredEvidence {
  return {
    ...(record.executionId ? { executionId: record.executionId } : {}),
    operation: record.operation,
    ...(record.agent ? { agent: record.agent } : {}),
    ...(record.effect ? { effect: record.effect } : {}),
    ...(record.authority ? { authority: record.authority } : {}),
    ...(record.origin !== undefined ? { origin: record.origin } : {}),
    status: record.status,
    outcomes: record.outcomes.map(item => ({
      state: item.state,
      ...(item.line ? { line: bounded(item.line) } : {}),
      ...(item.resource ? { resource: item.resource } : {}),
      ...(item.gate ? { gate: true as const } : {}),
    })),
    ...(record.ownerQuestions?.length ? {
      questions: record.ownerQuestions.map(question => ({
        text: bounded(question.text),
        ...(question.choices?.length ? { choices: question.choices.map(choice => bounded(choice.label)) } : {}),
      })),
    } : {}),
    ...(record.resolves?.length ? { resolves: [...record.resolves] } : {}),
    ...(record.reusedFrom ? { reusedFrom: record.reusedFrom } : {}),
    at: new Date().toISOString(),
  };
}

function storedEvidence(resultJson: string | null): StoredEvidence | undefined {
  if (!resultJson) return undefined;
  try {
    const evidence = (JSON.parse(resultJson) as { evidence?: StoredEvidence }).evidence;
    return evidence && typeof evidence.operation === "string" && Array.isArray(evidence.outcomes) ? evidence : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The records a finished step left in storage: the executions recorded under it, oldest
 * first. Rebuilt from evidence alone, so they carry no content and no view, and they name
 * the execution they came from instead of claiming one of their own.
 */
export function storedRecords(taskId: string): ExecutionRecord[] {
  const rows = db.prepare(`SELECT task_id, result_json FROM agent_tasks
    WHERE parent_task_id = ? AND inline = 1 AND finished_at IS NOT NULL ORDER BY created_at ASC, rowid ASC`)
    .all(taskId) as Array<{ task_id: string; result_json: string | null }>;
  return rows.flatMap((row): ExecutionRecord[] => {
    const evidence = storedEvidence(row.result_json);
    if (!evidence) return [];
    return [{
      operation: evidence.operation,
      ...(evidence.agent ? { agent: evidence.agent } : {}),
      ...(evidence.effect ? { effect: evidence.effect as ExecutionRecord["effect"] } : {}),
      ...(evidence.origin !== undefined ? { origin: evidence.origin } : {}),
      status: evidence.status,
      outcomes: evidence.outcomes.map(item => ({ ...item })),
      content: "",
      ...(evidence.resolves?.length ? { resolves: evidence.resolves } : {}),
      ...(evidence.executionId ? { reusedFrom: evidence.executionId } : {}),
      storedAs: row.task_id,
      taskId,
    }];
  });
}

/**
 * The report carrying these records was delivered: their stored lines and question text
 * are cleared, leaving statuses and ids. A row already cleared, or with no evidence, is
 * left alone. Losing this update loses nothing he needs: the prune removes the row later.
 */
export function evidenceDelivered(records: readonly Pick<ExecutionRecord, "storedAs">[]): void {
  const rows = [...new Set(records.flatMap(record => record.storedAs ? [record.storedAs] : []))];
  if (rows.length === 0) return;
  try {
    const read = db.prepare(`SELECT result_json FROM agent_tasks WHERE task_id = ?`);
    const write = db.prepare(`UPDATE agent_tasks SET result_json = ? WHERE task_id = ?`);
    db.transaction(() => {
      for (const row of rows) {
        const found = read.get(row) as { result_json: string | null } | undefined;
        if (!found?.result_json) continue;
        const result = JSON.parse(found.result_json) as { evidence?: StoredEvidence } & Record<string, unknown>;
        const evidence = result.evidence;
        if (!evidence || evidence.delivered) continue;
        result.evidence = {
          ...evidence,
          outcomes: evidence.outcomes.map(({ line: _line, ...item }) => item),
          ...(evidence.questions ? { questions: evidence.questions.map(() => ({})) } : {}),
          delivered: true,
        };
        write.run(JSON.stringify(result), row);
      }
    })();
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`execution evidence: delivery not recorded (${errorType}).`);
  }
}
