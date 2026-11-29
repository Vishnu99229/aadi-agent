/**
 * Model recommendations can't turn an old model slot ("openai:fast") into a
 * model setting. Recommendations and run records from before Settings → Models
 * are cut off once at startup; a later recommendation is saved only through the
 * same check as the panel and set-model. All ids are fake; nothing is called.
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { db } from "../src/db.ts";
import { getRoleModel, modelSettingsLog, resetModelSettingsForTests, setRoleModel } from "../src/model_settings.ts";
import {
  computeRecommendations,
  decideRecommendation,
  expireLegacyRecommendations,
  listRecommendations,
} from "../src/models/evaluation.ts";

assert.equal(process.env.AADI_DB_PATH, ":memory:");

const originalLog = console.log;
console.log = () => undefined;
const failures: string[] = [];
let count = 0;

async function test(name: string, run: () => void | Promise<void>): Promise<void> {
  try { await run(); count++; originalLog(`PASS ${name}`); }
  catch (error) { failures.push(name); originalLog(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`); }
}

const insertRun = db.prepare(
  `INSERT INTO metric_agent_runs (created_at, agent_id, kind, primary_model, served_model, fallback, model_calls, input_tokens, output_tokens, cost_usd, latency_ms, tool_calls, tool_errors, outcome)
   VALUES (?, ?, 'goal', ?, ?, 0, 2, 900, 120, ?, ?, 2, 0, ?)`,
);
/** Runs for one agent and model: the first one failed, the rest completed. */
function runs(agentId: string, primary: string, served: string, n: number, cost: number, latencyMs: number): void {
  const now = new Date().toISOString();
  for (let index = 0; index < n; index += 1) {
    insertRun.run(now, agentId, primary, served, cost, latencyMs, index === 0 ? "failed" : "completed");
  }
}
/** Prepared on each use: the startup step rebuilds the table underneath. */
const insertRecommendation = {
  run: (createdAt: string, agentId: string, current: string, suggested: string, statsJson: string) =>
    db
      .prepare(
        `INSERT INTO model_recommendations (created_at, agent_id, current_model, suggested_model, reason, stats_json) VALUES (?, ?, ?, ?, 'test', ?)`,
      )
      .run(createdAt, agentId, current, suggested, statsJson),
};
const stats = JSON.stringify({ current: {}, candidate: {} });
function logCount(): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM model_settings_log").get() as { n: number }).n;
}

resetModelSettingsForTests({ seeded: true });
setRoleModel("agent.aadi.primary", "openai", "test-model-a", "test");

// The table as the phone has it: its status CHECK has no 'expired' yet, so the
// startup step must widen it (keeping every row) before it can expire anything.
db.exec(`
  DROP TABLE model_recommendations;
  CREATE TABLE model_recommendations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    current_model TEXT NOT NULL,
    suggested_model TEXT NOT NULL,
    reason TEXT NOT NULL,
    stats_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'rejected', 'superseded')),
    decided_at TEXT
  );
  CREATE INDEX idx_model_recommendations_status ON model_recommendations (status, agent_id);
`);
const insertDecided = db.prepare(
  `INSERT INTO model_recommendations (created_at, agent_id, current_model, suggested_model, reason, stats_json, status, decided_at)
   VALUES (?, 'email', 'anthropic:sonnet', 'gemini:flash', 'old', '{"current":{},"candidate":{}}', 'rejected', ?)`,
);
const decidedAt = new Date().toISOString();
const decidedId = Number(insertDecided.run(decidedAt, decidedAt).lastInsertRowid);

// From before this change: an open recommendation and run records that name old slots.
const legacyId = Number(
  insertRecommendation.run(new Date().toISOString(), "aadi", "openai:strong", "openai:fast", stats).lastInsertRowid,
);
runs("aadi", "openai:test-model-a", "openai:test-model-a", 25, 0.0018, 8200);
runs("aadi", "openai:test-model-a", "openai:fast", 20, 0.0007, 3100);
runs("aadi", "openai:test-model-a", "gemini:flash", 20, 0.0007, 3100);

await test("an old recommendation is marked expired once at startup, kept, and can't be accepted", () => {
  const first = expireLegacyRecommendations();
  assert.equal(first.already, false);
  assert.equal(first.expired, 1, "the one open recommendation from before is counted");
  const row = listRecommendations().find((item) => item.id === legacyId);
  assert.equal(row?.status, "expired", "marked expired, not deleted");
  assert.equal(row?.suggestedModel, "openai:fast");
  const kept = listRecommendations().find((item) => item.id === decidedId);
  assert.equal(kept?.status, "rejected", "a decided one is kept as it was through the table rebuild");
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'model_recommendations'").get() as { sql: string };
  assert.ok(schema.sql.includes("'expired'"), "the status CHECK now allows expired");
  assert.ok(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_model_recommendations_status'").get(),
    "and its index is back",
  );
  const before = { model: getRoleModel("agent.aadi.primary"), backup: getRoleModel("agent.aadi.fallback"), log: logCount() };
  const accepted = decideRecommendation(legacyId, true);
  assert.equal(accepted.ok, false);
  assert.match(accepted.message, /expired\. Nothing was changed\./);
  assert.deepEqual(
    { model: getRoleModel("agent.aadi.primary"), backup: getRoleModel("agent.aadi.fallback"), log: logCount() },
    before,
    "no role and no log line changed",
  );
  // Even put back to open by hand, a row from before the cutover can't be accepted.
  db.prepare("UPDATE model_recommendations SET status = 'open' WHERE id = ?").run(legacyId);
  assert.equal(decideRecommendation(legacyId, true).ok, false);
  assert.deepEqual(getRoleModel("agent.aadi.primary"), { provider: "openai", modelId: "test-model-a" });
  db.prepare("UPDATE model_recommendations SET status = 'expired' WHERE id = ?").run(legacyId);
  const second = expireLegacyRecommendations();
  assert.equal(second.already, true, "a later start changes nothing");
  assert.equal(second.lastRecommendationId, first.lastRecommendationId);
});

await test("old run records produce no recommendation", () => {
  const recs = computeRecommendations();
  assert.deepEqual(recs.filter((item) => item.agentId === "aadi"), [], "old slot names, and old rows of any key, are never measured");
  assert.ok(!listRecommendations().some((item) => item.suggestedModel === "openai:fast" && item.status === "open"));
});

await test("after the cutover, a key that fails the panel's check is not measured either", () => {
  setRoleModel("agent.operations.primary", "deepseek", "test-model-a", "test");
  runs("operations", "deepseek:test-model-a", "deepseek:test-model-a", 25, 0.0018, 8200);
  runs("operations", "deepseek:test-model-a", "sarvam:test-model-a", 20, 0.0007, 3100);
  runs("operations", "deepseek:test-model-a", "no-provider-key", 20, 0.0007, 3100);
  assert.deepEqual(computeRecommendations().filter((item) => item.agentId === "operations"), []);
});

await test("a new valid recommendation, when accepted, saves the exact id", () => {
  setRoleModel("agent.knowledge.primary", "kimi", "test-model-a", "test");
  const exact = "test-model-exact_1.5:beta/v2";
  runs("knowledge", "kimi:test-model-a", "kimi:test-model-a", 25, 0.0018, 8200);
  runs("knowledge", "kimi:test-model-a", `gemini:${exact}`, 20, 0.0007, 3100);
  const rec = computeRecommendations().find((item) => item.agentId === "knowledge");
  assert.ok(rec, "Gemini is recommended for Knowledge");
  assert.equal(rec.suggestedModel, `gemini:${exact}`);
  assert.deepEqual(getRoleModel("agent.knowledge.primary"), { provider: "kimi", modelId: "test-model-a" }, "computing changes nothing");
  const accepted = decideRecommendation(rec.id, true);
  assert.ok(accepted.ok, accepted.message);
  assert.deepEqual(getRoleModel("agent.knowledge.primary"), { provider: "gemini", modelId: exact }, "the exact id, split only at the provider");
  assert.deepEqual(getRoleModel("agent.knowledge.fallback"), { provider: "kimi", modelId: "test-model-a" }, "the old model is kept as the backup");
  assert.equal(modelSettingsLog(2).every((row) => row.source === "recommendation"), true, "logged like any other change");
  assert.equal(listRecommendations().find((item) => item.id === rec.id)?.status, "accepted");
  assert.equal(decideRecommendation(rec.id, true).ok, false, "it can't be accepted twice");
});

await test("an id that fails validation is refused, says why, and changes nothing", () => {
  setRoleModel("agent.sales.primary", "anthropic", "test-model-a", "test");
  const at = new Date().toISOString();
  const cases: Array<[string, RegExp]> = [
    ["sarvam:test-model-a", /Sarvam can't serve Sales Agent, main\./],
    ["gemini: test-model-a", /can't start or end with a space/],
    ["anthropic:", /A model id is required/],
    ["gemini:test-model\nnext-line", /one line, with no control characters/],
  ];
  for (const [suggested, why] of cases) {
    const id = Number(insertRecommendation.run(at, "sales", "anthropic:test-model-a", suggested, stats).lastInsertRowid);
    const before = { model: getRoleModel("agent.sales.primary"), backup: getRoleModel("agent.sales.fallback"), log: logCount() };
    const result = decideRecommendation(id, true);
    assert.equal(result.ok, false, suggested);
    assert.match(result.message, why);
    assert.match(result.message, /Nothing was changed\./);
    assert.deepEqual(
      { model: getRoleModel("agent.sales.primary"), backup: getRoleModel("agent.sales.fallback"), log: logCount() },
      before,
      `${JSON.stringify(suggested)} changed nothing`,
    );
    assert.equal(listRecommendations().find((item) => item.id === id)?.status, "open", "the recommendation stays as it was");
  }
});

console.log = originalLog;
originalLog(`Model recommendations: ${count} passed, ${failures.length} failed.`);
if (failures.length) process.exitCode = 1;
