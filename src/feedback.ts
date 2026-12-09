import { db } from "./db.js";
// metric_turns lives there; it must exist before the queries below.
import "./metrics.js";

/**
 * Retries as a quality signal for the agent and model that answered the previous
 * turn: the Retry button, a structured tap. His messages are not classified by
 * wording into corrections or complaints (that phrase list was removed), so the
 * correction and dissatisfaction kinds stay in the schema for older rows only.
 */
db.exec(`
  CREATE TABLE IF NOT EXISTS metric_feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    turn_id INTEGER,
    chat_id INTEGER,
    kind TEXT NOT NULL CHECK (kind IN ('correction', 'retry', 'dissatisfaction')),
    category TEXT NOT NULL,
    agent_id TEXT,
    model TEXT,
    route TEXT,
    tools_json TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX IF NOT EXISTS idx_metric_feedback_created ON metric_feedback (created_at);
`);

export type FeedbackKind = "correction" | "retry" | "dissatisfaction";
export type CorrectionCategory =
  | "wrong_person"
  | "wrong_item"
  | "tone"
  | "outdated"
  | "misunderstood"
  | "incorrect"
  | "retry"
  | "dissatisfied";

export interface FeedbackSignal {
  kind: FeedbackKind;
  category: CorrectionCategory;
}

const WINDOW_MS = 15 * 60 * 1000;

interface LastTurn {
  id: number;
  created_at: string;
  route: string;
  agents_json: string;
  models_json: string;
  tools_json: string;
}

function lastTurn(chatId: number, now: number): LastTurn | undefined {
  const row = db
    .prepare(
      `SELECT id, created_at, route, agents_json, models_json, tools_json FROM metric_turns WHERE chat_id = ? ORDER BY id DESC LIMIT 1`,
    )
    .get(chatId) as LastTurn | undefined;
  return row && now - Date.parse(row.created_at) <= WINDOW_MS ? row : undefined;
}

function first(json: string): string | null {
  try {
    const list = JSON.parse(json) as unknown[];
    return typeof list[0] === "string" ? list[0] : null;
  } catch {
    return null;
  }
}

/** Ties a signal to the previous turn's agent, model, route and tools. */
export function recordFeedback(chatId: number, signal: FeedbackSignal, now = Date.now()): boolean {
  const turn = lastTurn(chatId, now);
  if (!turn) {
    return false;
  }
  try {
    db.prepare(
      `INSERT INTO metric_feedback (created_at, turn_id, chat_id, kind, category, agent_id, model, route, tools_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      new Date(now).toISOString(),
      turn.id,
      chatId,
      signal.kind,
      signal.category,
      first(turn.agents_json),
      first(turn.models_json),
      turn.route,
      turn.tools_json ?? "[]",
    );
    console.log(`feedback: ${signal.kind} (${signal.category}) on turn ${turn.id} agent=${first(turn.agents_json)} model=${first(turn.models_json)}`);
    return true;
  } catch {
    return false;
  }
}

/** The Retry button on a failed answer. */
export function noteRetryTap(chatId: number, now = Date.now()): void {
  recordFeedback(chatId, { kind: "retry", category: "retry" }, now);
}
