import { db, getSetting, setSetting } from "../db.js";
import { runCostUnknown } from "../metrics.js";
import "../feedback.js";
import { agentFallbackRole, agentPrimaryRole, roleModelProblem, setRoleModel } from "../model_settings.js";
import {
  AGENT_MODEL_LABELS,
  getAgentModelSetting,
  isModelAgentId,
  MODEL_AGENT_IDS,
  settingLabel,
  type ModelAgentId,
} from "./agent_models.js";

/**
 * Continuous evaluation from real use: every agent and model pair, measured
 * from the turns and goal runs it actually served, plus the owner's corrections,
 * retries and dissatisfaction.
 *
 * It never changes an agent's model. It writes recommendations, and a model
 * changes only when the owner taps Accept on one in Telegram.
 */
const RECOMMENDATIONS_COLUMNS = `
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    current_model TEXT NOT NULL,
    suggested_model TEXT NOT NULL,
    reason TEXT NOT NULL,
    stats_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'rejected', 'superseded', 'expired')),
    decided_at TEXT`;
db.exec(`
  CREATE TABLE IF NOT EXISTS model_recommendations (${RECOMMENDATIONS_COLUMNS}
  );
  CREATE INDEX IF NOT EXISTS idx_model_recommendations_status ON model_recommendations (status, agent_id);
`);

/** Older tables: rebuilt once so the status CHECK allows 'expired', keeping every row and id. */
function allowExpiredStatus(): void {
  db.transaction(() => {
    const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'model_recommendations'").get() as
      | { sql: string }
      | undefined;
    if (!schema || schema.sql.includes("'expired'")) {
      return;
    }
    const columns = "id, created_at, agent_id, current_model, suggested_model, reason, stats_json, status, decided_at";
    db.exec(`
      CREATE TABLE model_recommendations_replacement (${RECOMMENDATIONS_COLUMNS}
      );
      INSERT INTO model_recommendations_replacement (${columns}) SELECT ${columns} FROM model_recommendations;
      DROP TABLE model_recommendations;
      ALTER TABLE model_recommendations_replacement RENAME TO model_recommendations;
      CREATE INDEX IF NOT EXISTS idx_model_recommendations_status ON model_recommendations (status, agent_id);
    `);
  }).immediate();
}

const KEY_CUTOVER_SETTING = "model_recommendations_cutover_v1";

/** Where the old model slots end: rows up to these ids were written before Settings → Models. */
export interface KeyCutover {
  at: string;
  lastRunId: number;
  lastRecommendationId: number;
  expired: number;
}

function readKeyCutover(): KeyCutover | undefined {
  try {
    const parsed = JSON.parse(getSetting(KEY_CUTOVER_SETTING) ?? "null") as Partial<KeyCutover> | null;
    if (
      parsed &&
      typeof parsed.at === "string" &&
      Number.isInteger(parsed.lastRunId) &&
      Number.isInteger(parsed.lastRecommendationId) &&
      Number.isInteger(parsed.expired)
    ) {
      return parsed as KeyCutover;
    }
  } catch {
    // Unreadable: treated as not done, and done now.
  }
  return undefined;
}

/**
 * The one-time step at the first start with Settings → Models. Recommendations
 * and run records from before it name old model slots (provider:slot-name), which
 * have the same provider:name shape as an exact id, so where a row sits, not
 * its text, tells them apart. Every open recommendation from before is marked
 * expired (kept, not deleted) and the count is logged; only runs recorded after
 * this point are ever measured. Later starts change nothing.
 */
export function expireLegacyRecommendations(now = Date.now()): KeyCutover & { already: boolean } {
  const stored = readKeyCutover();
  if (stored) {
    return { ...stored, already: true };
  }
  allowExpiredStatus();
  const cutover = db.transaction((): KeyCutover => {
    const at = new Date(now).toISOString();
    const lastRunId = (db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM metric_agent_runs").get() as { id: number }).id;
    const lastRecommendationId = (db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM model_recommendations").get() as { id: number }).id;
    const expired = db
      .prepare("UPDATE model_recommendations SET status = 'expired', decided_at = ? WHERE status = 'open' AND id <= ?")
      .run(at, lastRecommendationId).changes;
    const value: KeyCutover = { at, lastRunId, lastRecommendationId, expired };
    setSetting(KEY_CUTOVER_SETTING, JSON.stringify(value));
    return value;
  }).immediate();
  console.log(
    `Model recommendations: ${cutover.expired} open from before Settings → Models marked expired; runs up to #${cutover.lastRunId} are no longer measured.`,
  );
  return { ...cutover, already: false };
}

/** The cutover, made now if startup hasn't (a run recorded meanwhile is then simply not measured). */
function keyCutover(): KeyCutover {
  return readKeyCutover() ?? expireLegacyRecommendations();
}

/** A recorded "provider:exact-id" key, split at the first ":". */
function splitKey(key: string): { provider: string; modelId: string } {
  const at = key.indexOf(":");
  return at > 0 ? { provider: key.slice(0, at), modelId: key.slice(at + 1) } : { provider: "", modelId: key };
}

/** Why this recorded key can't be this role's model, by the same check as the panel and set-model. */
function keyProblem(role: string, key: string): string | undefined {
  const { provider, modelId } = splitKey(key);
  return roleModelProblem(role, provider, modelId);
}

const DAY_MS = 24 * 60 * 60 * 1000;

function envNumber(name: string, fallback: number): number {
  const value = Number(process.env[name]?.trim() || fallback);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export interface PairStats {
  agentId: string;
  model: string;
  requests: number;
  goalRuns: number;
  runs: number;
  successRate: number;
  corrections: number;
  retries: number;
  dissatisfaction: number;
  correctionRate: number;
  toolErrors: number;
  toolCalls: number;
  providerErrors: number;
  fallbackRate: number;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  inputTokens: number;
  outputTokens: number;
  avgCostUsd: number;
  totalCostUsd: number;
  /** Some of its runs were on a model with no price set, so the costs above are not the whole of it. */
  costUnknown?: true;
  avgModelCalls: number;
  workflowCompletionRate: number | undefined;
  authRequired: number;
  uncertain: number;
}

function percentile(sorted: number[], fraction: number): number {
  return sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))]!;
}

/**
 * Every agent and model pair with at least one model run in the window. With
 * afterRunId, only runs recorded after that id (the Settings → Models cutover).
 */
export function pairStats(fromIso: string, toIso: string, options: { afterRunId?: number } = {}): PairStats[] {
  const runs = db
    .prepare(
      `SELECT r.agent_id, r.served_model, r.kind, r.outcome, r.error_code, r.latency_ms, r.cost_usd, r.model_calls,
              r.input_tokens, r.output_tokens, r.tool_calls, r.tool_errors, r.fallback,
              COALESCE(t.auth_required, 0) AS auth_required, COALESCE(t.uncertain, 0) AS uncertain
       FROM metric_agent_runs r LEFT JOIN metric_turns t ON t.id = r.turn_id AND r.kind = 'turn'
       WHERE r.created_at >= ? AND r.created_at < ? AND r.kind IN ('turn', 'goal') AND r.served_model IS NOT NULL AND r.id > ?`,
    )
    .all(fromIso, toIso, options.afterRunId ?? 0) as Array<{
    agent_id: string;
    served_model: string;
    kind: string;
    outcome: string;
    error_code: string | null;
    latency_ms: number;
    cost_usd: number;
    model_calls: number;
    input_tokens: number;
    output_tokens: number;
    tool_calls: number;
    tool_errors: number;
    fallback: number;
    auth_required: number;
    uncertain: number;
  }>;
  const feedback = db
    .prepare(`SELECT agent_id, model, kind FROM metric_feedback WHERE created_at >= ? AND created_at < ?`)
    .all(fromIso, toIso) as Array<{ agent_id: string | null; model: string | null; kind: string }>;
  const groups = new Map<string, typeof runs>();
  for (const run of runs) {
    const key = `${run.agent_id}|${run.served_model}`;
    groups.set(key, [...(groups.get(key) ?? []), run]);
  }
  return [...groups.entries()].map(([key, rows]) => {
    const [agentId, model] = key.split("|") as [string, string];
    const latencies = rows.map((row) => row.latency_ms).sort((left, right) => left - right);
    const ok = rows.filter((row) => row.outcome === "completed").length;
    const goals = rows.filter((row) => row.kind === "goal");
    const mine = feedback.filter((item) => item.agent_id === agentId && item.model === model);
    const corrections = mine.filter((item) => item.kind === "correction").length;
    return {
      agentId,
      model,
      requests: rows.filter((row) => row.kind === "turn").length,
      goalRuns: goals.length,
      runs: rows.length,
      successRate: ok / rows.length,
      corrections,
      retries: mine.filter((item) => item.kind === "retry").length,
      dissatisfaction: mine.filter((item) => item.kind === "dissatisfaction").length,
      correctionRate: mine.length / rows.length,
      toolErrors: rows.reduce((sum, row) => sum + row.tool_errors, 0),
      toolCalls: rows.reduce((sum, row) => sum + row.tool_calls, 0),
      providerErrors: rows.filter((row) => row.outcome !== "completed" && (row.error_code === "failed" || row.error_code === "transient")).length,
      fallbackRate: rows.filter((row) => row.fallback > 0).length / rows.length,
      avgLatencyMs: latencies.reduce((sum, value) => sum + value, 0) / latencies.length,
      p50LatencyMs: percentile(latencies, 0.5),
      p95LatencyMs: percentile(latencies, 0.95),
      inputTokens: rows.reduce((sum, row) => sum + row.input_tokens, 0),
      outputTokens: rows.reduce((sum, row) => sum + row.output_tokens, 0),
      avgCostUsd: rows.reduce((sum, row) => sum + row.cost_usd, 0) / rows.length,
      ...(rows.some((row) => runCostUnknown(row)) ? { costUnknown: true as const } : {}),
      totalCostUsd: rows.reduce((sum, row) => sum + row.cost_usd, 0),
      avgModelCalls: rows.reduce((sum, row) => sum + row.model_calls, 0) / rows.length,
      workflowCompletionRate: goals.length ? goals.filter((row) => row.outcome === "completed").length / goals.length : undefined,
      authRequired: rows.reduce((sum, row) => sum + row.auth_required, 0),
      uncertain: rows.reduce((sum, row) => sum + row.uncertain, 0),
    };
  });
}

export interface Recommendation {
  id: number;
  agentId: string;
  currentModel: string;
  suggestedModel: string;
  reason: string;
  current: PairStats;
  candidate: PairStats;
  status: string;
}

/** Success, with corrections counted against it: an answer he had to correct didn't really succeed. */
function quality(stats: PairStats): number {
  return stats.successRate - stats.correctionRate;
}

function judge(current: PairStats, candidate: PairStats): string | undefined {
  const qualityGap = quality(candidate) - quality(current);
  const faster = current.avgLatencyMs > 0 ? 1 - candidate.avgLatencyMs / current.avgLatencyMs : 0;
  // A model with no price set is not a cheap one: what it costs isn't known.
  const cheaper = current.avgCostUsd > 0 && !current.costUnknown && !candidate.costUnknown ? 1 - candidate.avgCostUsd / current.avgCostUsd : 0;
  if (qualityGap >= 0.05) {
    return "it succeeded more often with fewer corrections";
  }
  if (qualityGap >= -0.02 && (faster >= 0.3 || cheaper >= 0.3)) {
    const gains = [faster >= 0.3 ? "faster" : "", cheaper >= 0.3 ? "cheaper" : ""].filter(Boolean).join(" and ");
    return `it was ${gains} with about the same success; consider it if speed or cost matters more than a small quality difference`;
  }
  if (current.fallbackRate >= 0.3 && quality(candidate) >= quality(current) - 0.02) {
    return "the current primary often needed its fallback";
  }
  return undefined;
}

/**
 * Compares each agent's current model with the other models that served that
 * same agent in the window (as a fallback, or under an earlier setting), each
 * with enough runs to mean something. Writes new open recommendations; never
 * changes a setting. Only runs recorded after the Settings → Models cutover
 * count, and only keys that pass the panel's own check: an old slot name in an
 * old row never becomes a suggestion.
 */
export function computeRecommendations(now = Date.now()): Recommendation[] {
  const minRuns = envNumber("RECOMMEND_MIN_RUNS", 5);
  const days = envNumber("RECOMMEND_WINDOW_DAYS", 7);
  const fromIso = new Date(now - days * DAY_MS).toISOString();
  const toIso = new Date(now + 1).toISOString();
  const stats = pairStats(fromIso, toIso, { afterRunId: keyCutover().lastRunId });
  for (const agentId of MODEL_AGENT_IDS) {
    const setting = getAgentModelSetting(agentId);
    if (!setting.primary || keyProblem(agentPrimaryRole(agentId), setting.primary)) {
      continue;
    }
    const current = stats.find((item) => item.agentId === agentId && item.model === setting.primary);
    if (!current || current.runs < minRuns) {
      continue;
    }
    const candidates = stats
      .filter(
        (item) =>
          item.agentId === agentId &&
          item.model !== setting.primary &&
          item.runs >= minRuns &&
          keyProblem(agentPrimaryRole(agentId), item.model) === undefined,
      )
      .map((candidate) => ({ candidate, reason: judge(current, candidate) }))
      .filter((item): item is { candidate: PairStats; reason: string } => item.reason !== undefined)
      .sort((left, right) => quality(right.candidate) - quality(left.candidate) || left.candidate.avgCostUsd - right.candidate.avgCostUsd);
    const best = candidates[0];
    if (!best) {
      continue;
    }
    const recentRejection = db
      .prepare(
        `SELECT 1 FROM model_recommendations WHERE agent_id = ? AND suggested_model = ? AND status = 'rejected' AND decided_at >= ?`,
      )
      .get(agentId, best.candidate.model, fromIso);
    const open = db
      .prepare(`SELECT id FROM model_recommendations WHERE agent_id = ? AND status = 'open'`)
      .get(agentId) as { id: number } | undefined;
    if (recentRejection) {
      continue;
    }
    const statsJson = JSON.stringify({ current, candidate: best.candidate });
    if (open) {
      db.prepare(
        `UPDATE model_recommendations SET current_model = ?, suggested_model = ?, reason = ?, stats_json = ?, created_at = ? WHERE id = ?`,
      ).run(setting.primary, best.candidate.model, best.reason, statsJson, new Date(now).toISOString(), open.id);
    } else {
      db.prepare(
        `INSERT INTO model_recommendations (created_at, agent_id, current_model, suggested_model, reason, stats_json) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(new Date(now).toISOString(), agentId, setting.primary, best.candidate.model, best.reason, statsJson);
    }
  }
  return listRecommendations("open");
}

export function listRecommendations(status?: string): Recommendation[] {
  const rows = db
    .prepare(`SELECT * FROM model_recommendations ${status ? "WHERE status = ?" : ""} ORDER BY id`)
    .all(...(status ? [status] : [])) as Array<{
    id: number;
    agent_id: string;
    current_model: string;
    suggested_model: string;
    reason: string;
    stats_json: string;
    status: string;
  }>;
  return rows.map((row) => {
    const parsed = JSON.parse(row.stats_json) as { current: PairStats; candidate: PairStats };
    return {
      id: row.id,
      agentId: row.agent_id,
      currentModel: row.current_model,
      suggestedModel: row.suggested_model,
      reason: row.reason,
      current: parsed.current,
      candidate: parsed.candidate,
      status: row.status,
    };
  });
}

/**
 * The owner's tap. Accept makes the suggested model the agent's main model and
 * keeps the old one as its backup, saved only through setRoleModel after the
 * same check as the panel and set-model: if either id fails it, nothing changes
 * and he is told why. A recommendation from before the Settings → Models
 * cutover has expired and can't be accepted. Reject keeps the setting and
 * doesn't suggest the same thing again for the window.
 */
export function decideRecommendation(id: number, accept: boolean, now = Date.now()): { ok: boolean; message: string } {
  const row = listRecommendations().find((item) => item.id === id);
  if (!row) {
    return { ok: false, message: "That recommendation is no longer open." };
  }
  if (row.status === "expired" || row.id <= keyCutover().lastRecommendationId) {
    return { ok: false, message: "That recommendation is from before Settings → Models and has expired. Nothing was changed." };
  }
  if (row.status !== "open") {
    return { ok: false, message: "That recommendation is no longer open." };
  }
  if (!isModelAgentId(row.agentId)) {
    return { ok: false, message: "Unknown agent." };
  }
  const agentId = row.agentId as ModelAgentId;
  const label = AGENT_MODEL_LABELS[agentId];
  const decidedAt = new Date(now).toISOString();
  if (!accept) {
    db.prepare(`UPDATE model_recommendations SET status = 'rejected', decided_at = ? WHERE id = ? AND status = 'open'`).run(decidedAt, id);
    return { ok: true, message: `Kept ${label} on ${settingLabel(row.currentModel)}.` };
  }
  const mainRole = agentPrimaryRole(agentId);
  const backupRole = agentFallbackRole(agentId);
  const keepBackup = row.currentModel !== row.suggestedModel;
  const problem =
    keyProblem(mainRole, row.suggestedModel) ?? (keepBackup ? keyProblem(backupRole, row.currentModel) : undefined);
  if (problem) {
    return { ok: false, message: `Not saved: ${problem} Nothing was changed.` };
  }
  const main = splitKey(row.suggestedModel);
  const backup = splitKey(row.currentModel);
  const saved = db.transaction((): boolean => {
    const claimed = db
      .prepare(`UPDATE model_recommendations SET status = 'accepted', decided_at = ? WHERE id = ? AND status = 'open'`)
      .run(decidedAt, id).changes;
    if (claimed !== 1) {
      return false;
    }
    setRoleModel(mainRole, main.provider, main.modelId, "recommendation");
    if (keepBackup) {
      setRoleModel(backupRole, backup.provider, backup.modelId, "recommendation");
    }
    return true;
  }).immediate();
  if (!saved) {
    return { ok: false, message: "That recommendation is no longer open." };
  }
  return {
    ok: true,
    message: `${label} now uses ${settingLabel(row.suggestedModel)}${keepBackup ? `, with ${settingLabel(row.currentModel)} as its backup` : ""}.`,
  };
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

function money(value: number): string {
  return `$${value.toFixed(value >= 0.01 ? 3 : 4)}`;
}

function block(title: string, stats: PairStats): string[] {
  return [
    title,
    `Success: ${Math.round(stats.successRate * 100)}% over ${stats.runs} run(s) · corrections ${stats.corrections}, retries ${stats.retries}`,
    `Average latency: ${seconds(stats.avgLatencyMs)} (p95 ${seconds(stats.p95LatencyMs)}) · average cost: ${stats.costUnknown ? "unknown" : money(stats.avgCostUsd)}`,
  ];
}

/** The text for the agent recommendations panel. Buttons are added by the bot, one pair per recommendation. */
export function formatRecommendations(recommendations: Recommendation[]): string {
  if (recommendations.length === 0) {
    return `Model recommendations\n\nNone right now. A recommendation needs at least ${envNumber("RECOMMEND_MIN_RUNS", 5)} runs of the current model and of an alternative on the same agent in the last ${envNumber("RECOMMEND_WINDOW_DAYS", 7)} days. Nothing is ever changed without your tap.`;
  }
  const lines = ["Model recommendations (nothing changes unless you tap Accept)"];
  for (const item of recommendations) {
    const label = isModelAgentId(item.agentId) ? AGENT_MODEL_LABELS[item.agentId] : item.agentId;
    lines.push(
      "",
      label,
      ...block(`Current: ${settingLabel(item.currentModel)}`, item.current),
      ...block(`${settingLabel(item.suggestedModel)} on the same agent:`, item.candidate),
      `Recommendation: consider ${settingLabel(item.suggestedModel)} for the ${label}: ${item.reason}.`,
    );
  }
  return lines.join("\n");
}
