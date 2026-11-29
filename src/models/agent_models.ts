import {
  AGENT_ROLE_IDS,
  AGENT_ROLE_LABELS,
  agentFallbackRole,
  agentPrimaryRole,
  clearRoleModel,
  getRoleModel,
  isLlmProvider,
  resetModelSettingsForTests,
  seedModelSettingsFromEnv,
  setRoleModel,
  type AgentRoleId,
} from "../model_settings.js";
import { modelUnavailableReason } from "../llm_fallback.js";
import type { EffortLevel } from "../usage.js";
import { localModelForAgent, type LocalAgentModel } from "./local_agent_models.js";
import { getModel, modelLabel, specFor, type ModelSpec } from "./registry.js";

/**
 * Which model each agent thinks with: its primary and fallback roles in
 * Settings → Models, and nothing else. Every path where an agent reasons asks
 * here: Aadi's own turns, a specialist's one-domain turn, a delegated goal, a
 * resumed goal. A primary that is not set is never filled in with another model.
 *
 * A model is a setting of the agent, not its identity: changing it changes
 * nothing about the agent's prompt, tools or permissions.
 */
export const MODEL_AGENT_IDS = AGENT_ROLE_IDS;
export type ModelAgentId = AgentRoleId;
export const AGENT_MODEL_LABELS = AGENT_ROLE_LABELS;

export const REASONING_TIERS = ["light", "standard", "deep"] as const;
export type ReasoningTier = (typeof REASONING_TIERS)[number];

/** Never produced any more: kept so older stored recommendations still compare. */
export const AUTO = "auto";

/** How hard each agent thinks by default. Effort only, never which model. */
const DEFAULT_TIERS: Record<ModelAgentId, ReasoningTier> = {
  aadi: "light",
  email: "light",
  calendar: "light",
  sales: "standard",
  knowledge: "standard",
  operations: "light",
  build: "standard",
};

export interface AgentModelSetting {
  /** provider:modelId, or undefined when the primary role is not set. */
  primary: string | undefined;
  /** The fallback role's model, when set. */
  fallbacks: string[];
  tier: ReasoningTier;
}

export function isModelAgentId(value: string): value is ModelAgentId {
  return (MODEL_AGENT_IDS as readonly string[]).includes(value);
}

export function isReasoningTier(value: unknown): value is ReasoningTier {
  return typeof value === "string" && (REASONING_TIERS as readonly string[]).includes(value);
}

function roleKey(role: string): string | undefined {
  const model = getRoleModel(role);
  return model && isLlmProvider(model.provider) ? `${model.provider}:${model.modelId}` : undefined;
}

function agentOf(agentId: string): ModelAgentId {
  return isModelAgentId(agentId) ? agentId : "aadi";
}

export function getAgentModelSetting(agentId: string): AgentModelSetting {
  const id = agentOf(agentId);
  const fallback = roleKey(agentFallbackRole(id));
  return {
    primary: roleKey(agentPrimaryRole(id)),
    fallbacks: fallback ? [fallback] : [],
    tier: DEFAULT_TIERS[id],
  };
}

export function getAllAgentModelSettings(): Record<ModelAgentId, AgentModelSetting> {
  return Object.fromEntries(MODEL_AGENT_IDS.map((id) => [id, getAgentModelSetting(id)])) as Record<
    ModelAgentId,
    AgentModelSetting
  >;
}

function saveKey(role: string, key: string | undefined, source: string): void {
  if (!key) {
    clearRoleModel(role, source);
    return;
  }
  const spec = getModel(key);
  if (!spec) {
    throw new Error(`Unknown model ${key}.`);
  }
  setRoleModel(role, spec.provider, spec.modelId, source);
}

/** Writes the agent's roles (used when he accepts a recommendation). */
export function setAgentModelSetting(
  agentId: ModelAgentId,
  change: { primary?: string; fallbacks?: string[] },
  source = "recommendation",
): AgentModelSetting {
  if (change.primary !== undefined) {
    saveKey(agentPrimaryRole(agentId), change.primary, source);
  }
  if (change.fallbacks !== undefined) {
    const current = getAgentModelSetting(agentId).primary;
    saveKey(agentFallbackRole(agentId), change.fallbacks.find((key) => key !== current), source);
  }
  return getAgentModelSetting(agentId);
}

/** Tests: every role back to what .env seeds on a first start. */
export function resetAgentModelSettings(): void {
  resetModelSettingsForTests({ seeded: false });
  seedModelSettingsFromEnv();
}

export function effortForTier(tier: ReasoningTier): EffortLevel {
  return tier === "deep" ? "high" : tier === "standard" ? "medium" : "low";
}

export interface ModelNeeds {
  vision?: boolean;
  pdf?: boolean;
  tools?: boolean;
  structuredOutput?: boolean;
}

function fits(spec: ModelSpec, needs: ModelNeeds): boolean {
  return (
    (!needs.tools || spec.supportsTools) &&
    (!needs.vision || spec.supportsVision) &&
    (!needs.pdf || spec.supportsPdf) &&
    (!needs.structuredOutput || spec.supportsStructuredOutput)
  );
}

export interface ResolvedAgentModel {
  agentId: string;
  /** The primary role, named so an unset one can be reported. */
  primaryRole: string;
  /** False when the primary role has no model: the run answers in code, with no model call. */
  primarySet: boolean;
  tier: ReasoningTier;
  /** The tier's effort; a model's own effort setting wins over it when the call is made. */
  effort: EffortLevel;
  /** What the roles are set to, in order. */
  requested: string[];
  /** The models to try, in order. Usable when resolved; the call checks again. */
  models: ModelSpec[];
  /** Set but not tried, and why. */
  skipped: Array<{ key: string; reason: string }>;
  /**
   * The laptop model to try before the cloud models above. Only an agent that is
   * allowed one (Knowledge) and switched it on gets this. Text-only, so a run
   * that needs vision or PDFs stays on cloud.
   */
  local?: LocalAgentModel;
}

/**
 * The canonical answer to "which model does this agent reason with right now".
 * A tier passed in (a goal's complexity) replaces the agent's own tier for this
 * one run; it sets the effort, never the model.
 */
export function resolveAgentModel(
  agentId: string,
  options: { tier?: ReasoningTier; needs?: ModelNeeds } = {},
): ResolvedAgentModel {
  const id = agentOf(agentId);
  const tier = options.tier ?? DEFAULT_TIERS[id];
  const needs: ModelNeeds = { tools: true, ...options.needs };
  const primaryRole = agentPrimaryRole(id);
  const requested: string[] = [];
  const models: ModelSpec[] = [];
  const skipped: Array<{ key: string; reason: string }> = [];
  const primary = getRoleModel(primaryRole);
  const fallback = getRoleModel(agentFallbackRole(id));
  for (const model of primary ? [primary, fallback] : []) {
    if (!model || !isLlmProvider(model.provider)) {
      continue;
    }
    const spec = specFor(model.provider, model.modelId);
    if (requested.includes(spec.key)) {
      continue;
    }
    requested.push(spec.key);
    const unavailable = modelUnavailableReason(spec);
    if (unavailable) {
      skipped.push({ key: spec.key, reason: unavailable });
      continue;
    }
    if (!fits(spec, needs)) {
      skipped.push({ key: spec.key, reason: "can't do what this run needs" });
      continue;
    }
    models.push(spec);
  }
  const local = needs.vision || needs.pdf || needs.structuredOutput ? undefined : localModelForAgent(id);
  return {
    agentId: id,
    primaryRole,
    primarySet: primary !== undefined && isLlmProvider(primary.provider),
    tier,
    effort: effortForTier(tier),
    requested,
    models,
    skipped,
    ...(local ? { local } : {}),
  };
}

/**
 * A job that runs the agent loop (the morning brief, a draft edit) on its own
 * role's model, never an agent's. An unset role answers in code, like an unset agent.
 */
export function resolveJobModel(
  role: string,
  options: { tier?: ReasoningTier; needs?: ModelNeeds } = {},
): ResolvedAgentModel {
  const tier = options.tier ?? "light";
  const needs: ModelNeeds = { tools: true, ...options.needs };
  const requested: string[] = [];
  const models: ModelSpec[] = [];
  const skipped: Array<{ key: string; reason: string }> = [];
  const model = getRoleModel(role);
  let primarySet = false;
  if (model && isLlmProvider(model.provider)) {
    primarySet = true;
    const spec = specFor(model.provider, model.modelId);
    requested.push(spec.key);
    const unavailable = modelUnavailableReason(spec);
    if (unavailable) {
      skipped.push({ key: spec.key, reason: unavailable });
    } else if (!fits(spec, needs)) {
      skipped.push({ key: spec.key, reason: "can't do what this run needs" });
    } else {
      models.push(spec);
    }
  }
  return { agentId: role, primaryRole: role, primarySet, tier, effort: effortForTier(tier), requested, models, skipped };
}

/** "OpenAI / <model id>", or "not set". */
export function settingLabel(key: string | undefined): string {
  if (!key) {
    return "not set";
  }
  return key === AUTO ? "Auto" : modelLabel(getModel(key));
}

export function fallbackLabel(setting: AgentModelSetting): string {
  return setting.fallbacks.length === 0 ? "none" : setting.fallbacks.map(settingLabel).join(", then ");
}

/** One line per agent for logs and /health: what its roles are set to. */
export function agentModelSummary(): string[] {
  return MODEL_AGENT_IDS.map((id) => {
    const setting = getAgentModelSetting(id);
    return `${id}=${setting.primary ?? "(not set)"}>${setting.fallbacks.join(">") || "none"}@${setting.tier}`;
  });
}
