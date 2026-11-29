/**
 * Settings → Models: the one source of truth for every model. No model id is
 * built in; a role with no model is never filled in with another one. All ids
 * here are fake, the model and Telegram are scripted, nothing reaches a provider.
 */
import assert from "node:assert/strict";
import type { Context } from "grammy";
import { runAgent } from "../src/agent.ts";
import { complete, setCompleteForTests, type CompleteParams } from "../src/llm.ts";
import { setModelCatalogForTests } from "../src/model_catalog.ts";
import {
  agentPrimaryRole,
  clearRoleModel,
  getModelOptions,
  getRoleModel,
  MODEL_ROLES,
  MODEL_SETTINGS_SEED_MARKER,
  modelSettingsLog,
  noModelMessage,
  NoModelError,
  planEnvSeed,
  resetModelSettingsForTests,
  seedModelSettingsFromEnv,
  setRoleModel,
} from "../src/model_settings.ts";
import { handleModelSettingsCallback, handleTypedModelInput, sendModelSettingsPanel } from "../src/model_settings_panel.ts";
import { NOT_CHECKED_LABEL, NOTHING_CHANGED_TEXT, setReplyCheckerForTests } from "../src/reply_checker.ts";
import { getSetting } from "../src/db.ts";
import { modelReply } from "./fakes.ts";

assert.equal(process.env.AADI_DB_PATH, ":memory:");

const originalLog = console.log;
console.log = () => undefined;
const failures: string[] = [];
let count = 0;

async function test(name: string, run: () => void | Promise<void>): Promise<void> {
  try { await run(); count++; originalLog(`PASS ${name}`); }
  catch (error) { failures.push(name); originalLog(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`); }
  finally { setCompleteForTests(undefined); setReplyCheckerForTests(undefined); setModelCatalogForTests(undefined); }
}

/** A Telegram context in the owner's chat that records what the panel shows. */
function ownerCtx(data?: string) {
  const shown: { edits: string[]; replies: string[]; buttons: Array<{ text: string; callback_data?: string }> } = { edits: [], replies: [], buttons: [] };
  type Markup = { reply_markup?: { inline_keyboard: Array<Array<{ text: string; callback_data?: string }>> } };
  const ctx = {
    chat: { id: 1 },
    ...(data ? { callbackQuery: { data } } : {}),
    answerCallbackQuery: async () => true,
    editMessageText: async (text: string, options?: Markup) => {
      shown.edits.push(text);
      shown.buttons = options?.reply_markup?.inline_keyboard.flat() ?? [];
      return true;
    },
    reply: async (text: string, options?: Markup) => {
      shown.replies.push(text);
      if (options?.reply_markup) shown.buttons = options.reply_markup.inline_keyboard.flat();
      return {};
    },
  } as unknown as Context;
  return { ctx, shown };
}

const AADI = agentPrimaryRole("aadi");
const aadiIndex = MODEL_ROLES.findIndex((role) => role.id === AADI);

await test("with no role set, the panel still opens and works, with no model call", async () => {
  resetModelSettingsForTests({ seeded: true });
  let calls = 0;
  setCompleteForTests(async () => { calls += 1; return modelReply({ text: "should not be asked" }); });
  setModelCatalogForTests(async (provider) => (provider === "anthropic" ? ["test-model-x", "test-model-y"] : []));
  const home = ownerCtx();
  await sendModelSettingsPanel(home.ctx);
  assert.match(home.shown.replies[0]!, /Aadi Orchestrator, primary: not set/);
  assert.ok(home.shown.buttons.some((button) => button.callback_data === "mset:g:agents"));
  const group = ownerCtx("mset:g:agents");
  await handleModelSettingsCallback(group.ctx);
  assert.ok(group.shown.buttons.some((button) => button.callback_data === `mset:r:${aadiIndex}`));
  const role = ownerCtx(`mset:r:${aadiIndex}`);
  await handleModelSettingsCallback(role.ctx);
  assert.match(role.shown.edits[0]!, /Now: not set/);
  assert.ok(role.shown.buttons.some((button) => button.callback_data === `mset:p:${aadiIndex}:anthropic:0`), "a provider whose key is set is offered");
  const provider = ownerCtx(`mset:p:${aadiIndex}:anthropic:0`);
  await handleModelSettingsCallback(provider.ctx);
  const pick = provider.shown.buttons.find((button) => button.text === "test-model-y");
  assert.ok(pick?.callback_data, "the live list is shown as buttons");
  assert.ok(provider.shown.buttons.some((button) => button.text === "Refresh") && provider.shown.buttons.some((button) => button.text === "Type an ID"));
  const saved = ownerCtx(pick!.callback_data!);
  await handleModelSettingsCallback(saved.ctx);
  assert.deepEqual(getRoleModel(AADI), { provider: "anthropic", modelId: "test-model-y" });
  assert.match(saved.shown.edits[0]!, /Saved: Aadi Orchestrator, primary → Anthropic \/ test-model-y/);
  assert.equal(modelSettingsLog(1)[0]?.model_id, "test-model-y", "the change is logged");
  assert.equal(calls, 0, "the panel never calls a model");
});

await test("a button from another chat changes nothing", async () => {
  const before = getRoleModel(AADI);
  const stranger = { chat: { id: 999 }, callbackQuery: { data: `mset:x:${aadiIndex}` }, answerCallbackQuery: async () => true } as unknown as Context;
  await handleModelSettingsCallback(stranger);
  assert.deepEqual(getRoleModel(AADI), before);
});

await test("picking a model changes the very next turn's model, with no restart", async () => {
  const keys: string[] = [];
  setCompleteForTests(async (params: CompleteParams) => {
    keys.push(params.route?.models[0]?.key ?? "none");
    return modelReply({ text: "ok" });
  });
  setRoleModel(AADI, "anthropic", "test-model-y", "test");
  await runAgent("hello", { skipHistory: true, saveUserMessage: false, saveAssistantMessage: false });
  setRoleModel(AADI, "openai", "test-model-z", "test");
  await runAgent("hello again", { skipHistory: true, saveUserMessage: false, saveAssistantMessage: false });
  assert.deepEqual(keys, ["anthropic:test-model-y", "openai:test-model-z"]);
});

await test("a typed id is saved exactly as sent", async () => {
  const typed = "Test-Model_9.z:beta/v2@2099";
  const tap = ownerCtx(`mset:t:${aadiIndex}:anthropic`);
  await handleModelSettingsCallback(tap.ctx);
  assert.match(tap.shown.replies[0]!, /Send the exact Anthropic model id/);
  const message = ownerCtx();
  assert.equal(await handleTypedModelInput(message.ctx, typed), true);
  assert.deepEqual(getRoleModel(AADI), { provider: "anthropic", modelId: typed });
  assert.match(message.shown.replies[0]!, new RegExp(`Saved: Aadi Orchestrator, primary → Anthropic / ${typed.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}`));
  assert.equal(await handleTypedModelInput(ownerCtx().ctx, "a later message"), false, "only the one next message is read");
});

await test("a typed price is saved for the model; without one, cost is unknown", async () => {
  setRoleModel(AADI, "anthropic", "test-model-y", "test");
  assert.deepEqual(getModelOptions("anthropic", "test-model-y"), {});
  await handleModelSettingsCallback(ownerCtx(`mset:c:${aadiIndex}`).ctx);
  assert.equal(await handleTypedModelInput(ownerCtx().ctx, "1.5 7"), true);
  assert.deepEqual(getModelOptions("anthropic", "test-model-y"), { inputCost: 1.5, outputCost: 7 });
  await handleModelSettingsCallback(ownerCtx(`mset:e:${aadiIndex}:high`).ctx);
  assert.equal(getModelOptions("anthropic", "test-model-y").effort, "high");
});

await test("an agent with no primary model answers in code, with no model call", async () => {
  let calls = 0;
  setCompleteForTests(async () => { calls += 1; return modelReply({ text: "should not run" }); });
  clearRoleModel(AADI, "test");
  setRoleModel("agent.aadi.fallback", "openai", "test-model-z", "test");
  const reply = await runAgent("what's on today?", { skipHistory: true, saveUserMessage: false, saveAssistantMessage: false });
  assert.equal(reply, noModelMessage(AADI));
  assert.equal(reply, "No model set for Aadi Orchestrator, primary. Open Settings → Models.");
  assert.equal(calls, 0, "no model call, and the fallback never stands in");
  clearRoleModel("agent.aadi.fallback", "test");
});

await test("a system role with no model is a NoModelError, never another model", async () => {
  clearRoleModel("documents", "test");
  await assert.rejects(
    complete({ role: "documents", system: { cacheable: "x" }, messages: [{ role: "user", content: "x" }], tools: [] }),
    (error: unknown) => error instanceof NoModelError && error.message === "No model set for Documents. Open Settings → Models.",
  );
});

await test("with no checker model, the reply goes out under \"Not double-checked:\"", async () => {
  setRoleModel(AADI, "anthropic", "test-model-y", "test");
  clearRoleModel("checker.primary", "test");
  setRoleModel("checker.fallback", "gemini", "test-model-a", "test");
  const checkerCalls: string[] = [];
  setCompleteForTests(async (params: CompleteParams) => {
    if (params.task === "reply_check") {
      checkerCalls.push(params.route?.models[0]?.key ?? "none");
      return modelReply({ text: '{"verdict":"ok","issues":[]}' });
    }
    return modelReply({ text: "Here is the answer." });
  });
  setReplyCheckerForTests("model");
  const reply = await runAgent("a question", {
    skipHistory: true, saveUserMessage: false, saveAssistantMessage: false,
    sendConfirmation: { chatId: 1, messageId: 7001 },
  });
  assert.equal(reply, `${NOTHING_CHANGED_TEXT}\n\n${NOT_CHECKED_LABEL}\nHere is the answer.`);
  assert.deepEqual(checkerCalls, [], "the checker's fallback never stands in for an unset primary");
});

await test(".env seeds the roles once, on the first start only", () => {
  const env = {
    CLAUDE_MODEL: "test-model-a",
    BACKGROUND_MODEL: "test-model-b",
    KIMI_MODEL: "test-model-k",
    AGENT_MODELS: "aadi=anthropic:sonnet>anthropic:haiku,knowledge=kimi:main,email=openai:strong>gemini:flash,sales=auto",
    LOCAL_MODEL_NAME: "test-local-model",
    LLM_INPUT_COST_PER_MILLION: "2",
    LLM_OUTPUT_COST_PER_MILLION: "10",
  };
  const plan = planEnvSeed(env);
  assert.deepEqual(plan.roles.map((entry) => `${entry.role}=${entry.provider}/${entry.modelId}`).sort(), [
    "agent.aadi.fallback=anthropic/test-model-b",
    "agent.aadi.primary=anthropic/test-model-a",
    "agent.knowledge.primary=kimi/test-model-k",
    "background=anthropic/test-model-b",
    "local=ollama/test-local-model",
  ], "only roles whose model id .env itself holds; a slot with no id in .env, and auto, seed nothing");
  assert.deepEqual(plan.prices.map((price) => `${price.provider}/${price.modelId}:${price.inputCost}/${price.outputCost}`), ["anthropic/test-model-a:2/10"]);

  resetModelSettingsForTests({ seeded: false });
  const first = seedModelSettingsFromEnv(env);
  assert.equal(first.already, false);
  assert.deepEqual(getRoleModel(AADI), { provider: "anthropic", modelId: "test-model-a" });
  assert.ok(getSetting(MODEL_SETTINGS_SEED_MARKER));
  assert.deepEqual(getModelOptions("anthropic", "test-model-a"), { inputCost: 2, outputCost: 10 });

  setRoleModel(AADI, "openai", "test-model-z", "telegram");
  const second = seedModelSettingsFromEnv({ ...env, CLAUDE_MODEL: "test-model-changed", GEMINI_MODEL: "test-model-g" });
  assert.equal(second.already, true);
  assert.deepEqual(second.roles, []);
  assert.deepEqual(getRoleModel(AADI), { provider: "openai", modelId: "test-model-z" }, "his Telegram choice stands; .env is not read again");
  assert.equal(getRoleModel("web_search"), undefined, "a model added to .env later is ignored");
});

console.log = originalLog;
originalLog(`Model settings: ${count} passed, ${failures.length} failed.`);
if (failures.length) process.exitCode = 1;
