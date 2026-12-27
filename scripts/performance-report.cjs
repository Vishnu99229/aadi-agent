#!/usr/bin/env node
/**
 * What Aadi's turns and the agents' runs took and cost, from the records Aadi already keeps
 * (metric_turns, metric_agent_runs, usage_log). It opens the database read-only, calls no model
 * and prints counts, times and model ids only, never a message.
 *
 *   node scripts/performance-report.cjs [aadi.db] [--since 2026-12-20] [--until 2026-12-27] [--prices prices.json]
 *   node scripts/performance-report.cjs [aadi.db] --turn 661 [--prices prices.json]
 *
 * On the phone, from the laptop, with nothing copied there:
 *   ssh <phone> 'cd ~/aadi/current && node - --since 2026-12-20' < scripts/performance-report.cjs
 *
 * --prices takes a file, or the same JSON as text. It holds dollars per million tokens for this
 * report only; Settings are neither read for it nor changed:
 *   { "<model id>": { "input": 0.66, "cached": 0.022, "output": 1.98, "peak": 2 } }
 * peak is how many times the price is in DeepSeek's peak hours. A model with no price here has
 * the cost that was recorded with its calls, or an unknown one.
 *
 * Tokens: "new" were read by the model for the first time, "reused" came from its provider's
 * cache, "written" are the model's own, thinking included.
 */
const { readFileSync } = require("node:fs");
const { homedir } = require("node:os");
const { join } = require("node:path");
const Database = require("better-sqlite3");

const args = process.argv.slice(2);
const option = (name) => {
  const at = args.indexOf(`--${name}`);
  return at < 0 ? undefined : args.splice(at, 2)[1];
};
const since = new Date(option("since") ?? Date.now() - 7 * 86_400_000).toISOString();
const until = new Date(option("until") ?? Date.now()).toISOString();
const turnId = option("turn");
const given = option("prices");
const prices = !given ? {} : JSON.parse(given.trim().startsWith("{") ? given : readFileSync(given, "utf8"));
const path = args[0] ?? process.env.AADI_DB_PATH ?? join(homedir(), "aadi/shared/aadi.db");
const db = new Database(path, { readonly: true, fileMustExist: true });

const sum = (rows, value) => rows.reduce((total, row) => total + value(row), 0);
const quantile = (values, share) => {
  const sorted = values.filter((value) => value !== null && value !== undefined).sort((a, b) => a - b);
  return sorted.length === 0 ? undefined : sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))];
};
const seconds = (ms) => (ms === undefined ? "-" : (ms / 1000).toFixed(1));
const whole = (value) => Math.round(value).toLocaleString("en-US");
const earlier = (iso, ms) => new Date(Date.parse(iso) - ms).toISOString();
const groups = (rows, key) => {
  const out = new Map();
  for (const row of rows) out.set(key(row), [...(out.get(key(row)) ?? []), row]);
  return [...out].sort(([a], [b]) => (a < b ? -1 : 1));
};

/** DeepSeek's dearer hours: 01:00-04:00 and 06:00-10:00 UTC, Monday to Friday. */
function inPeak(iso) {
  const date = new Date(iso);
  const hour = date.getUTCHours();
  return date.getUTCDay() % 6 !== 0 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
}

/** Dollars, or undefined when nothing says what the call cost. */
function costOf(call) {
  const price = prices[call.model];
  if (!price) return call.cost_usd > 0 ? call.cost_usd : undefined;
  const times = price.peak && inPeak(call.timestamp) ? price.peak : 1;
  return (times / 1e6) * (
    call.input_tokens * price.input +
    call.cache_write_tokens * (price.write ?? price.input) +
    call.cache_read_tokens * (price.cached ?? price.input) +
    call.output_tokens * price.output
  );
}

function money(calls, per = 1) {
  const costs = calls.map(costOf);
  const known = costs.filter((cost) => cost !== undefined);
  if (known.length === 0) return "unknown";
  const total = `$${(sum(known, (cost) => cost) / per).toFixed(4)}`;
  return known.length === costs.length ? total : `${total} and ${costs.length - known.length} calls of unknown cost`;
}

const fresh = (call) => call.input_tokens + call.cache_write_tokens;
const share = (calls) => {
  const all = sum(calls, (call) => fresh(call) + call.cache_read_tokens);
  return all === 0 ? "-" : `${Math.round((100 * sum(calls, (call) => call.cache_read_tokens)) / all)}%`;
};

function table(title, head, rows) {
  console.log(`\n${title}`);
  if (rows.length === 0) return console.log("  none in this period");
  const lines = [head, ...rows].map((line) => line.map(String));
  const widths = head.map((_, column) => Math.max(...lines.map((line) => line[column].length)));
  for (const line of lines) console.log(`  ${line.map((cell, column) => (column === 0 ? cell.padEnd(widths[column]) : cell.padStart(widths[column]))).join("  ")}`);
}

const loadCalls = db.prepare("SELECT * FROM usage_log WHERE timestamp >= ? AND timestamp <= ? ORDER BY timestamp, id");
/** The calls of Aadi's and the agents' loops that ended in this time. Side jobs log another task. */
const loopCalls = (calls, from, to) => calls.filter((call) => call.task === "chat" && call.timestamp >= from && call.timestamp <= to);

function oneTurn(id) {
  const turn = db.prepare("SELECT * FROM metric_turns WHERE id = ?").get(id);
  if (!turn) return console.log(`No turn ${id}.`);
  const from = earlier(turn.created_at, turn.total_ms);
  const calls = loopCalls(loadCalls.all(from, turn.created_at), from, turn.created_at);
  const runs = db.prepare("SELECT * FROM metric_agent_runs WHERE turn_id = ? ORDER BY id").all(id);
  console.log(`Turn ${id}: ${seconds(turn.total_ms)} s, ${turn.model_calls} model calls, ${turn.tool_calls} tool calls, ${money(calls)}`);
  table("Who worked", ["agent", "model", "seconds", "calls", "tools", "outcome"], runs.map((run) =>
    [run.agent_id, run.served_model ?? "-", seconds(run.latency_ms), run.model_calls, run.tool_calls, run.outcome]));
  table("Model calls, by when they ended", ["second", "model", "new", "reused", "written", "cost"], calls.map((call) =>
    [seconds(Date.parse(call.timestamp) - Date.parse(from)), call.model, whole(fresh(call)), whole(call.cache_read_tokens), whole(call.output_tokens), money([call])]));
}

function period() {
  // A day more, for what was asked before the period's first turn.
  const calls = loadCalls.all(earlier(since, 86_400_000), until);
  const turns = db.prepare("SELECT * FROM metric_turns WHERE created_at >= ? AND created_at <= ? ORDER BY id").all(since, until)
    .map((turn) => ({ ...turn, calls: loopCalls(calls, earlier(turn.created_at, turn.total_ms), turn.created_at) }))
    .filter((turn) => turn.calls.length > 0);
  console.log(`${since.slice(0, 16)} to ${until.slice(0, 16)} UTC, ${turns.length} turns that asked a model`);

  const kind = (turn) => (turn.path === "delegated" ? "with the agents" : turn.tool_calls > 0 ? "with tools" : "chat only");
  table("Turns, per turn on average, by Aadi's model", ["", "turns", "median s", "90% within s", "first call s", "calls", "new", "reused", "written", "cost"],
    groups(turns, (turn) => `${turn.calls[0].model}, ${kind(turn)}`).map(([name, rows]) => {
      const all = rows.flatMap((turn) => turn.calls);
      return [name, rows.length, seconds(quantile(rows.map((turn) => turn.total_ms), 0.5)), seconds(quantile(rows.map((turn) => turn.total_ms), 0.9)),
        seconds(quantile(rows.map((turn) => turn.first_model_ms), 0.5)), (all.length / rows.length).toFixed(1), whole(sum(all, fresh) / rows.length),
        whole(sum(all, (call) => call.cache_read_tokens) / rows.length), whole(sum(all, (call) => call.output_tokens) / rows.length), money(all, rows.length)];
    }));

  const pause = (turn) => {
    const [first] = turn.calls;
    const before = calls.filter((call) => call.task === "chat" && call.model === first.model && call.timestamp < first.timestamp).at(-1);
    const minutes = before ? (Date.parse(first.timestamp) - Date.parse(before.timestamp)) / 60_000 : Infinity;
    return minutes < 2 ? "1 under 2 min" : minutes < 10 ? "2 2 to 10 min" : minutes < 60 ? "3 10 to 60 min" : "4 over an hour";
  };
  table("A turn's first request, by the pause before it", ["", "turns", "new", "reused", "share reused"],
    groups(turns, (turn) => `${turn.calls[0].model}, ${pause(turn)}`).map(([name, rows]) => {
      const first = rows.map((turn) => turn.calls[0]);
      return [name.replace(/, \d /, ", "), rows.length, whole(sum(first, fresh) / rows.length), whole(sum(first, (call) => call.cache_read_tokens) / rows.length), share(first)];
    }));

  const runs = db.prepare("SELECT * FROM metric_agent_runs WHERE kind = 'goal' AND model_calls > 0 AND created_at >= ? AND created_at <= ? ORDER BY id").all(since, until)
    .map((run) => {
      const own = loopCalls(calls, earlier(run.created_at, run.latency_ms), run.created_at).filter((call) => `${run.served_model}`.endsWith(`:${call.model}`));
      // Two agents on one model at the same time can't be told apart here: such a run counts for its time only.
      return { ...run, calls: own.length === run.model_calls ? own : [] };
    });
  table("The agents' work in his jobs, per run on average", ["", "runs", "median s", "90% within s", "calls", "new", "reused", "written", "cost"],
    groups(runs, (run) => `${run.agent_id}, ${run.served_model}`).map(([name, rows]) => {
      const told = rows.filter((run) => run.calls.length > 0);
      const all = told.flatMap((run) => run.calls);
      const per = (value) => (told.length === 0 ? "-" : whole(sum(all, value) / told.length));
      return [name, rows.length, seconds(quantile(rows.map((run) => run.latency_ms), 0.5)), seconds(quantile(rows.map((run) => run.latency_ms), 0.9)),
        (sum(rows, (run) => run.model_calls) / rows.length).toFixed(1), per(fresh), per((call) => call.cache_read_tokens), per((call) => call.output_tokens),
        told.length === 0 ? "-" : money(all, told.length)];
    }));

  table("Every model call, side jobs included", ["", "calls", "new", "reused", "share reused", "written", "cost"],
    groups(calls.filter((call) => call.timestamp >= since), (call) => call.model).map(([name, rows]) =>
      [name, rows.length, whole(sum(rows, fresh)), whole(sum(rows, (call) => call.cache_read_tokens)), share(rows), whole(sum(rows, (call) => call.output_tokens)), money(rows)]));
}

if (turnId) oneTurn(Number(turnId));
else period();
