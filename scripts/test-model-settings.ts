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
  JOB,
  MODEL_ROLES,
  MODEL_SETTINGS_SEED_MARKER,
  modelSettingsLog,
  noModelMessage,
  NoModelError,
  OLD_AGENT_PICKER_SETTING,
  planEnvSeed,
  resetModelSettingsForTests,
  seedModelSettingsFromEnv,
  setRoleModel,
} from "../src/model_settings.ts";
import { handleModelSettingsCallback, handleTypedModelInput, sendModelSettingsPanel } from "../src/model_settings_panel.ts";
import { NOT_CHECKED_LABEL, NOTHING_CHANGED_TEXT, setReplyCheckerForTests } from "../src/reply_checker.ts";
import { clearMessages, CONVERSATION_SUMMARY_UNTIL_KEY, getSetting, saveMessage, setSetting } from "../src/db.ts";
import { setHistoryLimitsForTests } from "../src/chat_history.ts";
import { setModelFromCommand } from "../src/set_model.ts";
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
  const jobCount = MODEL_ROLES.filter((item) => item.group === "jobs").length;
  assert.match(home.shown.replies[0]!, new RegExp(`Jobs: 0 of ${jobCount} set\\nAgents: 0 of 14 set`), "Jobs come first, then Agents");
  assert.deepEqual(home.shown.buttons.map((button) => button.callback_data), ["mset:g:jobs", "mset:g:agents"]);
  const jobs = ownerCtx("mset:g:jobs");
  await handleModelSettingsCallback(jobs.ctx);
  assert.ok(jobs.shown.edits[0]!.length < 4096, "the Jobs section fits one Telegram message");
  for (const role of MODEL_ROLES.filter((item) => item.group === "jobs")) {
    assert.ok(jobs.shown.edits[0]!.includes(`• ${role.label}: empty — ${role.empty}`.slice(0, 109)), `${role.label} shows what stops working`);
  }
  assert.match(jobs.shown.edits[0]!, /• Reply checker, main: empty — replies go out marked Not double-checked/);
  const group = ownerCtx("mset:g:agents");
  await handleModelSettingsCallback(group.ctx);
  assert.match(group.shown.edits[0]!, /• Aadi Orchestrator, main: empty — /);
  assert.match(group.shown.edits[0]!, /• Aadi Orchestrator, backup: empty — /);
  assert.ok(group.shown.buttons.some((button) => button.callback_data === `mset:r:${aadiIndex}`));
  const role = ownerCtx(`mset:r:${aadiIndex}`);
  await handleModelSettingsCallback(role.ctx);
  assert.match(role.shown.edits[0]!, /Now: empty — /);
  assert.ok(role.shown.buttons.some((button) => button.callback_data === `mset:p:${aadiIndex}:anthropic:0`), "a provider whose key is set is offered");
  const provider = ownerCtx(`mset:p:${aadiIndex}:anthropic:0`);
  await handleModelSettingsCallback(provider.ctx);
  const pick = provider.shown.buttons.find((button) => button.text === "test-model-y");
  assert.ok(pick?.callback_data, "the live list is shown as buttons");
  assert.ok(provider.shown.buttons.some((button) => button.text === "Refresh") && provider.shown.buttons.some((button) => button.text === "Type an ID"));
  const saved = ownerCtx(pick!.callback_data!);
  await handleModelSettingsCallback(saved.ctx);
  assert.deepEqual(getRoleModel(AADI), { provider: "anthropic", modelId: "test-model-y" });
  assert.match(saved.shown.edits[0]!, /Saved: Aadi Orchestrator, main → Anthropic \/ test-model-y/);
  assert.match(saved.shown.edits[0]!, /Now: set: Anthropic \/ test-model-y/);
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
  assert.match(message.shown.replies[0]!, new RegExp(`Saved: Aadi Orchestrator, main → Anthropic / ${typed.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}`));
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
  assert.equal(reply, "No model set for Aadi Orchestrator, main. Open Settings → Models.");
  assert.equal(calls, 0, "no model call, and the fallback never stands in");
  clearRoleModel("agent.aadi.fallback", "test");
});

await test("every job is its own role; an empty one is a NoModelError, never another job's model", async () => {
  const jobIds = Object.values(JOB);
  assert.equal(new Set(jobIds).size, jobIds.length, "no two jobs share a role");
  for (const id of jobIds) {
    assert.equal(MODEL_ROLES.find((role) => role.id === id)?.group, "jobs", `${id} is listed under Jobs`);
  }
  assert.equal(MODEL_ROLES.some((role) => role.id === "background" || role.id === "documents"), false, "no catch-all role");
  setRoleModel(JOB.documentAnalysis, "anthropic", "test-model-a", "test");
  clearRoleModel(JOB.documentReading, "test");
  await assert.rejects(
    complete({ role: JOB.documentReading, system: { cacheable: "x" }, messages: [{ role: "user", content: "x" }], tools: [] }),
    (error: unknown) => error instanceof NoModelError && error.message === "No model set for Document reading. Open Settings → Models.",
  );
});

await test("a job that runs the agent loop uses its own role, never Aadi's", async () => {
  const keys: string[] = [];
  setCompleteForTests(async (params: CompleteParams) => {
    keys.push(params.route?.models[0]?.key ?? "none");
    return modelReply({ text: "ok" });
  });
  setRoleModel(AADI, "anthropic", "test-model-y", "test");
  clearRoleModel(JOB.morningBrief, "test");
  const unset = await runAgent("brief", { skipHistory: true, saveUserMessage: false, saveAssistantMessage: false, modelRole: JOB.morningBrief });
  assert.equal(unset, "No model set for Morning brief. Open Settings → Models.");
  assert.deepEqual(keys, [], "an empty job answers in code; Aadi's model doesn't stand in");
  setRoleModel(JOB.morningBrief, "openai", "test-model-b", "test");
  await runAgent("brief", { skipHistory: true, saveUserMessage: false, saveAssistantMessage: false, modelRole: JOB.morningBrief });
  assert.deepEqual(keys, ["openai:test-model-b"]);
});

await test("scripts/set-model.ts saves an exact id through the same validated, logged write", async () => {
  setModelCatalogForTests(async (provider) =>
    provider === "openai" ? ["test-model-q", "test-model-s"] : provider === "anthropic" ? ["test-model-r", "test-model-s"] : [],
  );
  const named = await setModelFromCommand("agent.email.fallback", " test-model-q ", { provider: "gemini" });
  assert.ok(named.ok, named.text);
  assert.deepEqual(getRoleModel("agent.email.fallback"), { provider: "gemini", modelId: "test-model-q" });
  assert.equal(named.text, "Saved: Email Agent, backup → Gemini / test-model-q. It applies from the next call.");
  assert.deepEqual(
    { role: modelSettingsLog(1)[0]?.role, model: modelSettingsLog(1)[0]?.model_id, source: modelSettingsLog(1)[0]?.source },
    { role: "agent.email.fallback", model: "test-model-q", source: "set-model" },
    "logged like a panel change",
  );
  const found = await setModelFromCommand("agent.sales.primary", "test-model-q");
  assert.ok(found.ok && found.provider === "openai", "the one provider whose live list has the id");
  const ambiguous = await setModelFromCommand("agent.sales.primary", "test-model-s");
  assert.equal(ambiguous.ok, false, "two providers list it: nothing is guessed");
  const missing = await setModelFromCommand("agent.sales.primary", "test-model-none");
  assert.equal(missing.ok, false, "no list has it and no provider was named");
  assert.deepEqual(getRoleModel("agent.sales.primary"), { provider: "openai", modelId: "test-model-q" }, "a refused call changes nothing");
  const single = await setModelFromCommand("voice.stt", "test-stt-model");
  assert.ok(single.ok && single.provider === "sarvam", "a role with one provider needs no flag");
  assert.equal((await setModelFromCommand("voice.stt", "test-stt-model", { provider: "openai" })).ok, false, "a provider the role can't use is refused");
  assert.equal((await setModelFromCommand("background", "test-model-a")).ok, false, "an unknown role is refused");
  assert.equal(Object.keys(JOB).length > 0 && (await setModelFromCommand(JOB.notes, "test-model-a", { provider: "anthropic" })).ok, true);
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

await test("an unset agent answers in code before its history is folded: no model call of any kind", async () => {
  const calls: string[] = [];
  setCompleteForTests(async (params: CompleteParams) => {
    calls.push(params.role ?? params.route?.agentId ?? "?");
    return modelReply({ text: "A short summary." });
  });
  setHistoryLimitsForTests({ keepMax: 4, fold: 2 });
  try {
    clearMessages();
    for (let index = 0; index < 12; index += 1) {
      saveMessage(index % 2 === 0 ? "user" : "assistant", `older message ${index} about the pricing review`);
    }
    setRoleModel(JOB.conversationSummary, "anthropic", "test-model-b", "test");
    clearRoleModel(AADI, "test");
    const until = getSetting(CONVERSATION_SUMMARY_UNTIL_KEY);
    const reply = await runAgent("what did we decide?", { saveUserMessage: false, saveAssistantMessage: false });
    assert.equal(reply, noModelMessage(AADI));
    assert.deepEqual(calls, [], "no summary, checker or agent call");
    assert.equal(getSetting(CONVERSATION_SUMMARY_UNTIL_KEY), until, "the long history was not folded");
    // The same history with Aadi set is folded first, so the check above means something.
    setRoleModel(AADI, "anthropic", "test-model-y", "test");
    await runAgent("what did we decide?", { saveUserMessage: false, saveAssistantMessage: false });
    assert.ok(calls.includes(JOB.conversationSummary), `with Aadi set, the fold calls the summary model (${calls.join(", ")})`);
  } finally {
    setHistoryLimitsForTests(undefined);
    clearMessages();
  }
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
    "local=ollama/test-local-model",
  ], "only roles whose model id .env itself holds; a slot with no id in .env, and auto, seed nothing; no job is seeded");
  // The old Telegram picks win per agent, as they did; a picked slot with no id in .env seeds nothing.
  const picks = {
    knowledge: { primary: "deepseek:reasoner", fallbacks: "auto" },
    email: { primary: "anthropic:sonnet", fallbacks: ["gemini:flash"] },
  };
  assert.deepEqual(planEnvSeed(env, picks).roles.map((entry) => `${entry.role}=${entry.provider}/${entry.modelId}`).sort(), [
    "agent.aadi.fallback=anthropic/test-model-b",
    "agent.aadi.primary=anthropic/test-model-a",
    "agent.email.primary=anthropic/test-model-a",
    "local=ollama/test-local-model",
  ]);
  assert.deepEqual(plan.prices.map((price) => `${price.provider}/${price.modelId}:${price.inputCost}/${price.outputCost}`), ["anthropic/test-model-a:2/10"]);

  resetModelSettingsForTests({ seeded: false });
  setSetting(OLD_AGENT_PICKER_SETTING, JSON.stringify(picks));
  const first = seedModelSettingsFromEnv(env);
  assert.equal(first.already, false);
  assert.deepEqual(getRoleModel(AADI), { provider: "anthropic", modelId: "test-model-a" });
  assert.equal(getRoleModel("agent.knowledge.primary"), undefined, "his Telegram pick, not AGENT_MODELS, decides");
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
