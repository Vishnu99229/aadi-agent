// Real governor and circuit breakers, isolated database, synthetic provider.
import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { test } from "node:test";
import { ExecutionBudget, ExecutionExpired } from "../src/execution_budget.ts";
import { acquire, governorSnapshot } from "../src/governor.ts";
import { complete, governedCallForTests, setRouteModelCompleteForTests } from "../src/llm.ts";
import { circuitHealth, circuitState, resetCircuitsForTests } from "../src/models/circuit.ts";
import { specFor } from "../src/models/registry.ts";
import { modelReply } from "./fakes.ts";

const provider = "local";
const model = "local:fixture";
const answer = () => modelReply({ text: "ok" });
const snapshot = (pool: string) => governorSnapshot().pools.find(item => item.name === pool);
const health = () => circuitHealth().find(item => item.key === provider);
function assertReleased() {
  for (const name of ["model:local", "cpu"]) {
    assert.equal(snapshot(name)?.active, 0);
    assert.equal(snapshot(name)?.queued, 0);
  }
}
function assertBreakers(expected: "OPEN" | "CLOSED") {
  assert.equal(circuitState(provider), expected);
  assert.equal(circuitState(`model:${model}`), expected);
}

test("CPU contention is charged to the queue and genuine slow service opens both circuits", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  resetCircuitsForTests({ slowMs: 45_000 });
  for (let i = 0; i < 3; i++) {
    const cpu = await acquire("cpu");
    const call = governedCallForTests(provider, model, async () => {
      now += 7;
      return answer();
    });
    try {
      await nextTurn();
      assert.equal(snapshot("cpu")?.queued, 1);
      now += 50_000;
    } finally { cpu.release(); }
    assert.equal((await call).queueMs, 50_000);
  }
  assert.equal(health()?.avgMs, 7);
  assertBreakers("CLOSED");
  assertReleased();

  resetCircuitsForTests({ slowMs: 45_000 });
  for (let i = 0; i < 3; i++) {
    await governedCallForTests(provider, model, async () => { now += 50_000; return answer(); });
  }
  assertBreakers("OPEN");
});

test("expiry before service, after a late result and during transport abort contributes zero samples", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  resetCircuitsForTests({ consecutiveFailures: 1, minSamples: 1 });
  for (const phase of ["cpu", "late result", "SDK abort"]) {
    const budget = new ExecutionBudget(1000);
    const held = phase === "cpu" ? await acquire("cpu") : undefined;
    let calls = 0;
    try {
      const result = budget.run(() => governedCallForTests(provider, model, async () => {
        calls++;
        if (phase === "SDK abort") {
          budget.expire();
          throw new DOMException("Request was aborted", "AbortError");
        }
        now = budget.end;
        return answer();
      }));
      const rejected = assert.rejects(result, ExecutionExpired);
      if (held) {
        await nextTurn();
        assert.equal(snapshot("cpu")?.queued, 1);
        budget.expire();
      }
      await rejected;
      assert.equal(calls, held ? 0 : 1);
    } finally { budget.close(); held?.release(); }
    assertReleased();
    assert.equal(health()?.calls ?? 0, 0);
    assertBreakers("CLOSED");
  }
});

test("an independent transport timeout and a definite HTTP failure still count", async () => {
  resetCircuitsForTests({ consecutiveFailures: 2 });
  const budget = new ExecutionBudget(60_000);
  try {
    await assert.rejects(budget.run(() => governedCallForTests(provider, model, async () => {
      throw new DOMException("Transport aborted", "AbortError");
    })), { name: "AbortError" });
    assert.equal(health()?.timeouts, 1);

    await assert.rejects(budget.run(() => governedCallForTests(provider, model, async () => {
      budget.expire();
      throw Object.assign(new Error("Service unavailable"), { status: 503 });
    })), ExecutionExpired);
    assert.equal(health()?.serverErrors, 1);
    assertBreakers("OPEN");
    assertReleased();
  } finally { budget.close(); }
});

test("a cancelled routed request cannot consume its fallback", async () => {
  resetCircuitsForTests({ consecutiveFailures: 1 });
  const budget = new ExecutionBudget(60_000);
  const first = specFor("anthropic", "first");
  const attempted: string[] = [];
  setRouteModelCompleteForTests(async spec => {
    attempted.push(spec.key);
    budget.expire();
    throw new Error("Request aborted by client");
  });
  try {
    await assert.rejects(budget.run(() => complete({
      system: { cacheable: "fixture" }, messages: [], tools: [],
      route: { agentId: "fixture", models: [first, specFor("anthropic", "fallback")] },
    })), ExecutionExpired);
    await nextTurn();
    assert.deepEqual(attempted, [first.key]);
    assert.equal(circuitState(first.provider), "CLOSED");
    assert.equal(circuitState(`model:${first.key}`), "CLOSED");
    assert.equal(snapshot("model:anthropic")?.active, 0);
  } finally { budget.close(); setRouteModelCompleteForTests(undefined); }
});
