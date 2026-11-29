import { InlineKeyboard, type Context } from "grammy";
import { config } from "./config.js";
import { listProviderModels, cachedProviderModels, providerHasKey, type CatalogKind } from "./model_catalog.js";
import {
  clearRoleModel,
  EMBEDDINGS_ROLE,
  getModelOptions,
  getRoleModel,
  hasModelPrice,
  isModelProvider,
  MODEL_PROVIDER_LABELS,
  MODEL_ROLES,
  roleDef,
  setModelEffort,
  setModelPrice,
  setRoleModel,
  type ModelEffort,
  type ModelProvider,
  type ModelRoleDef,
} from "./model_settings.js";
import { localModelOn, LOCAL_ALLOWED_AGENTS, toggleLocalModel } from "./models/local_agent_models.js";

/**
 * Settings → Models: pick a role, then a model from the provider's live list,
 * or type the exact id. Buttons and his own next message only; no model is
 * called, so it works when nothing is set. Owner chat only.
 */

const PAGE_SIZE = 8;
const TYPED_INPUT_MS = 10 * 60 * 1000;
const GROUPS: ReadonlyArray<{ id: ModelRoleDef["group"]; label: string }> = [
  { id: "agents", label: "Agents" },
  { id: "system", label: "Checker, background, documents, search" },
  { id: "voice", label: "Voice" },
  { id: "local", label: "Local model" },
];

type Pending =
  | { kind: "id"; chatId: number; role: string; provider: ModelProvider; expiresAt: number }
  | { kind: "price"; chatId: number; provider: ModelProvider; modelId: string; expiresAt: number };
let pending: Pending | undefined;

function ownerChat(ctx: Context): boolean {
  return ctx.chat?.id === config.ownerTelegramId;
}

function roleIndex(role: string): number {
  return MODEL_ROLES.findIndex((item) => item.id === role);
}

function roleAt(index: string | undefined): ModelRoleDef | undefined {
  const n = Number(index);
  return Number.isInteger(n) ? MODEL_ROLES[n] : undefined;
}

function current(role: string): string {
  const model = getRoleModel(role);
  return model ? `${MODEL_PROVIDER_LABELS[model.provider]} / ${model.modelId}` : "not set";
}

function catalogKind(role: string): CatalogKind {
  return role === EMBEDDINGS_ROLE ? "embedding" : "chat";
}

function rootView(): { text: string; keyboard: InlineKeyboard } {
  const lines = ["Models", "Every model Aadi uses is set here. A role with no model is not used.", ""];
  for (const role of MODEL_ROLES) {
    lines.push(`${role.label}: ${current(role.id)}`);
  }
  const keyboard = new InlineKeyboard();
  for (const group of GROUPS) {
    keyboard.text(group.label, `mset:g:${group.id}`).row();
  }
  return { text: lines.join("\n"), keyboard };
}

function groupView(group: string): { text: string; keyboard: InlineKeyboard } {
  const label = GROUPS.find((item) => item.id === group)?.label ?? "Models";
  const keyboard = new InlineKeyboard();
  for (const role of MODEL_ROLES.filter((item) => item.group === group)) {
    keyboard.text(role.label, `mset:r:${roleIndex(role.id)}`).row();
  }
  if (group === "local") {
    for (const agent of LOCAL_ALLOWED_AGENTS) {
      keyboard.text(`${agent} on the laptop: ${localModelOn(agent) ? "on" : "off"}`, `mset:l:${agent}`).row();
    }
  }
  keyboard.text("Back", "mset:home");
  return { text: `Models: ${label}\nPick a role.`, keyboard };
}

function roleView(role: ModelRoleDef, note = ""): { text: string; keyboard: InlineKeyboard } {
  const model = getRoleModel(role.id);
  const lines = [`${role.label}`, `Now: ${current(role.id)}`];
  const keyboard = new InlineKeyboard();
  const index = roleIndex(role.id);
  const usable = role.providers.filter(providerHasKey);
  for (const provider of usable) {
    keyboard.text(MODEL_PROVIDER_LABELS[provider], `mset:p:${index}:${provider}:0`).row();
  }
  if (usable.length === 0) {
    lines.push(`No key is set for ${role.providers.map((item) => MODEL_PROVIDER_LABELS[item]).join(" or ")}.`);
  }
  if (model) {
    const options = getModelOptions(model.provider, model.modelId);
    lines.push(
      `Price: ${hasModelPrice(options) ? `$${options.inputCost} in, $${options.outputCost} out per million tokens` : "not set (usage shows tokens only)"}`,
      `Effort: ${options.effort ?? "provider default"}`,
    );
    keyboard
      .text("Set price", `mset:c:${index}`)
      .row()
      .text("Effort: default", `mset:e:${index}:default`)
      .text("low", `mset:e:${index}:low`)
      .text("medium", `mset:e:${index}:medium`)
      .text("high", `mset:e:${index}:high`)
      .row()
      .text("Remove model", `mset:x:${index}`)
      .row();
  }
  keyboard.text("Back", `mset:g:${role.group}`);
  if (note) {
    lines.push("", note);
  }
  return { text: lines.join("\n"), keyboard };
}

async function providerView(
  role: ModelRoleDef,
  provider: ModelProvider,
  page: number,
  refresh: boolean,
): Promise<{ text: string; keyboard: InlineKeyboard }> {
  const index = roleIndex(role.id);
  const result = await listProviderModels(provider, catalogKind(role.id), { refresh });
  const pages = Math.max(1, Math.ceil(result.models.length / PAGE_SIZE));
  const at = Math.min(Math.max(0, page), pages - 1);
  const lines = [`${role.label}: ${MODEL_PROVIDER_LABELS[provider]}`, `Now: ${current(role.id)}`];
  if (result.error) {
    lines.push(`Couldn't list ${MODEL_PROVIDER_LABELS[provider]} models (${result.error}). Type the id instead.`);
  } else if (result.models.length === 0) {
    lines.push(`${MODEL_PROVIDER_LABELS[provider]} lists no models here. Type the exact id.`);
  } else {
    lines.push(`${result.models.length} models from ${MODEL_PROVIDER_LABELS[provider]}, page ${at + 1} of ${pages}.`);
  }
  const keyboard = new InlineKeyboard();
  result.models.slice(at * PAGE_SIZE, at * PAGE_SIZE + PAGE_SIZE).forEach((modelId, offset) => {
    keyboard.text(modelId.slice(0, 60), `mset:s:${index}:${provider}:${result.generation}:${at * PAGE_SIZE + offset}`).row();
  });
  if (pages > 1) {
    if (at > 0) {
      keyboard.text("Previous", `mset:p:${index}:${provider}:${at - 1}`);
    }
    if (at < pages - 1) {
      keyboard.text("Next", `mset:p:${index}:${provider}:${at + 1}`);
    }
    keyboard.row();
  }
  keyboard
    .text("Refresh", `mset:f:${index}:${provider}`)
    .text("Type an ID", `mset:t:${index}:${provider}`)
    .row()
    .text("Back", `mset:r:${index}`);
  return { text: lines.join("\n"), keyboard };
}

function savedText(role: ModelRoleDef, provider: ModelProvider, modelId: string): string {
  return `Saved: ${role.label} → ${MODEL_PROVIDER_LABELS[provider]} / ${modelId}. It applies from the next call.`;
}

async function show(ctx: Context, view: { text: string; keyboard: InlineKeyboard }, edit: boolean): Promise<void> {
  if (edit) {
    try {
      await ctx.editMessageText(view.text, { reply_markup: view.keyboard });
      return;
    } catch {
      // An unchanged or old message: send it fresh instead.
    }
  }
  await ctx.reply(view.text, { reply_markup: view.keyboard });
}

export async function sendModelSettingsPanel(ctx: Context): Promise<void> {
  if (!ownerChat(ctx)) {
    return;
  }
  await show(ctx, rootView(), false);
}

/** Every "mset:" button. */
export async function handleModelSettingsCallback(ctx: Context): Promise<void> {
  const data = ctx.callbackQuery?.data ?? "";
  if (!ownerChat(ctx)) {
    await ctx.answerCallbackQuery().catch(() => undefined);
    return;
  }
  const [, action, a, b, c, d] = data.split(":");
  const role = roleAt(a);
  await ctx.answerCallbackQuery().catch(() => undefined);
  if (action === "home") {
    await show(ctx, rootView(), true);
    return;
  }
  if (action === "g" && a) {
    await show(ctx, groupView(a), true);
    return;
  }
  if (action === "l" && a) {
    const result = toggleLocalModel(a);
    if ("refused" in result) {
      await ctx.reply(result.refused);
    }
    await show(ctx, groupView("local"), true);
    return;
  }
  if (!role) {
    await show(ctx, rootView(), true);
    return;
  }
  if (action === "r") {
    await show(ctx, roleView(role), true);
    return;
  }
  if ((action === "p" || action === "f") && b && isModelProvider(b) && role.providers.includes(b)) {
    await show(ctx, await providerView(role, b, action === "f" ? 0 : Number(c ?? 0), action === "f"), true);
    return;
  }
  if (action === "s" && b && isModelProvider(b) && role.providers.includes(b)) {
    const models = cachedProviderModels(b, catalogKind(role.id), Number(c));
    const modelId = models?.[Number(d)];
    if (!modelId) {
      await show(ctx, await providerView(role, b, 0, false), true);
      await ctx.reply("That list changed. Pick again.");
      return;
    }
    setRoleModel(role.id, b, modelId, "telegram");
    await show(ctx, roleView(role, savedText(role, b, modelId)), true);
    return;
  }
  if (action === "t" && b && isModelProvider(b) && role.providers.includes(b) && ctx.chat) {
    pending = { kind: "id", chatId: ctx.chat.id, role: role.id, provider: b, expiresAt: Date.now() + TYPED_INPUT_MS };
    await ctx.reply(`Send the exact ${MODEL_PROVIDER_LABELS[b]} model id for ${role.label} as your next message. It is saved exactly as you send it.`);
    return;
  }
  if (action === "x") {
    clearRoleModel(role.id, "telegram");
    await show(ctx, roleView(role, `Removed: ${role.label} has no model now and is not used.`), true);
    return;
  }
  const model = getRoleModel(role.id);
  if (action === "e" && model && (b === "default" || b === "low" || b === "medium" || b === "high")) {
    setModelEffort(model.provider, model.modelId, b === "default" ? undefined : (b as ModelEffort));
    await show(ctx, roleView(role, `Effort for ${model.modelId}: ${b === "default" ? "provider default" : b}.`), true);
    return;
  }
  if (action === "c" && model && ctx.chat) {
    pending = { kind: "price", chatId: ctx.chat.id, provider: model.provider, modelId: model.modelId, expiresAt: Date.now() + TYPED_INPUT_MS };
    await ctx.reply(
      `Send the price for ${model.modelId} in USD per million tokens as your next message: input output, and optionally cache-read cache-write. For example: 1.25 10`,
    );
    return;
  }
  await show(ctx, roleView(role), true);
}

/**
 * His next message after "Type an ID" or "Set price" is that value, whole.
 * Nothing else is read from it. True when it was consumed.
 */
export async function handleTypedModelInput(ctx: Context, text: string): Promise<boolean> {
  const waiting = pending;
  if (!waiting || !ctx.chat || ctx.chat.id !== waiting.chatId || !ownerChat(ctx)) {
    return false;
  }
  pending = undefined;
  if (Date.now() > waiting.expiresAt) {
    return false;
  }
  if (waiting.kind === "id") {
    const role = roleDef(waiting.role);
    const modelId = text.trim();
    if (!role || !modelId) {
      await ctx.reply("Nothing was saved: the id was empty.");
      return true;
    }
    setRoleModel(role.id, waiting.provider, modelId, "telegram");
    await ctx.reply(savedText(role, waiting.provider, modelId), { reply_markup: roleView(role).keyboard });
    return true;
  }
  const numbers = text.trim().split(/\s+/).map(Number);
  if (numbers.length < 2 || numbers.length > 4 || numbers.some((value) => !Number.isFinite(value) || value < 0)) {
    await ctx.reply("Nothing was saved: send two to four numbers, input then output (then cache-read and cache-write).");
    return true;
  }
  setModelPrice(waiting.provider, waiting.modelId, {
    inputCost: numbers[0]!,
    outputCost: numbers[1]!,
    ...(numbers[2] !== undefined ? { cacheReadCost: numbers[2] } : {}),
    ...(numbers[3] !== undefined ? { cacheWriteCost: numbers[3] } : {}),
  });
  await ctx.reply(`Saved price for ${waiting.modelId}: $${numbers[0]} in, $${numbers[1]} out per million tokens.`);
  return true;
}

/** Tests: whether a typed value is being waited for. */
export function pendingModelInputForTests(): Pending | undefined {
  return pending;
}
