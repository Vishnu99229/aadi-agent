import { config, type ModelCostRates } from "../config.js";
import {
  getModelOptions,
  getModelOptionsById,
  hasModelPrice,
  isLlmProvider,
  listRoleModels,
  LLM_PROVIDERS,
  type ModelEffort,
  type ModelOptions,
} from "../model_settings.js";

/**
 * What a model can do and what it costs, for the model a role is set to.
 * No model is listed here: every model comes from Settings → Models
 * (model_settings.ts). What a model can do is known per provider, never from
 * its id.
 */
export const PROVIDERS = LLM_PROVIDERS;
export type ProviderId = (typeof PROVIDERS)[number];

export const PROVIDER_LABELS: Record<ProviderId, string> = {
  openai: "OpenAI",
  anthropic: "Claude",
  gemini: "Gemini",
  deepseek: "DeepSeek",
  kimi: "Kimi",
};

/** Where each provider's key lives. Keys stay in the environment, never in SQLite. */
export const PROVIDER_KEY_ENV: Record<ProviderId, string> = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  gemini: "GEMINI_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  kimi: "KIMI_API_KEY",
};

export interface ModelSpec {
  /** provider:modelId. */
  key: string;
  provider: ProviderId;
  /** The exact id sent to the provider's API, as Vishnu set it. */
  modelId: string;
  displayName: string;
  supportsTools: boolean;
  supportsStructuredOutput: boolean;
  supportsVision: boolean;
  supportsPdf: boolean;
  supportsReasoning: boolean;
  /** Takes a forced tool call (tool_choice). */
  forcesTools: boolean;
  contextTokens?: number;
  /** Zero when no price is set; see costKnown. */
  cost: ModelCostRates;
  /** A price is set for this model in Settings. Without one, usage shows tokens only. */
  costKnown: boolean;
  /** Effort set for this model, if any. */
  effort?: ModelEffort;
}

type Capabilities = Pick<
  ModelSpec,
  "supportsTools" | "supportsStructuredOutput" | "supportsVision" | "supportsPdf" | "supportsReasoning" | "forcesTools"
>;

/** What each provider's API takes, the same for every model it serves. */
const PROVIDER_CAPABILITIES: Record<ProviderId, Capabilities> = {
  openai: { supportsTools: true, supportsStructuredOutput: true, supportsVision: true, supportsPdf: true, supportsReasoning: true, forcesTools: true },
  anthropic: { supportsTools: true, supportsStructuredOutput: true, supportsVision: true, supportsPdf: true, supportsReasoning: true, forcesTools: false },
  // PDFs only reach Gemini rendered as images (see toOpenAiUserContent).
  gemini: { supportsTools: true, supportsStructuredOutput: false, supportsVision: true, supportsPdf: false, supportsReasoning: true, forcesTools: true },
  deepseek: { supportsTools: true, supportsStructuredOutput: true, supportsVision: false, supportsPdf: false, supportsReasoning: false, forcesTools: true },
  // Kimi's OpenAI-compatible API does not take a forced tool_choice.
  kimi: { supportsTools: true, supportsStructuredOutput: false, supportsVision: false, supportsPdf: false, supportsReasoning: false, forcesTools: false },
};

const ZERO_RATES: ModelCostRates = {
  inputCostPerMillion: 0,
  outputCostPerMillion: 0,
  cacheCreationCostPerMillion: 0,
  cacheCreation1hCostPerMillion: 0,
  cacheReadCostPerMillion: 0,
};

/** A price set in Settings, as the cost rates usage reads. */
export function ratesFromOptions(options: ModelOptions): ModelCostRates | undefined {
  if (!hasModelPrice(options)) {
    return undefined;
  }
  const input = options.inputCost ?? 0;
  const write = options.cacheWriteCost ?? 0;
  return {
    inputCostPerMillion: input,
    outputCostPerMillion: options.outputCost ?? 0,
    cacheCreationCostPerMillion: write,
    cacheCreation1hCostPerMillion: write,
    cacheReadCostPerMillion: options.cacheReadCost ?? 0,
  };
}

export function modelKey(provider: string, modelId: string): string {
  return `${provider}:${modelId}`;
}

/** The spec for this exact model, from its provider and its optional settings. */
export function specFor(provider: ProviderId, modelId: string): ModelSpec {
  const options = getModelOptions(provider, modelId);
  const rates = ratesFromOptions(options);
  return {
    key: modelKey(provider, modelId),
    provider,
    modelId,
    displayName: modelId,
    ...PROVIDER_CAPABILITIES[provider],
    cost: rates ?? ZERO_RATES,
    costKnown: rates !== undefined,
    ...(options.effort ? { effort: options.effort } : {}),
  };
}

/** "provider:modelId" back to its spec. The id may itself contain ":". */
export function getModel(key: string): ModelSpec | undefined {
  const at = key.indexOf(":");
  if (at <= 0) {
    return undefined;
  }
  const provider = key.slice(0, at);
  const modelId = key.slice(at + 1);
  return isLlmProvider(provider) && modelId ? specFor(provider, modelId) : undefined;
}

/** Every cloud model some role is set to right now. */
export function listModels(): ModelSpec[] {
  const seen = new Map<string, ModelSpec>();
  for (const model of listRoleModels().values()) {
    if (isLlmProvider(model.provider)) {
      const spec = specFor(model.provider, model.modelId);
      seen.set(spec.key, spec);
    }
  }
  return [...seen.values()];
}

export function providerApiKey(provider: ProviderId): string {
  if (provider === "kimi") {
    return process.env.KIMI_API_KEY?.trim() || process.env.MOONSHOT_API_KEY?.trim() || "";
  }
  if (provider === "anthropic") {
    return config.anthropicApiKey;
  }
  if (provider === "gemini") {
    return config.geminiApiKey;
  }
  if (provider === "deepseek") {
    return config.deepseekApiKey;
  }
  return process.env[PROVIDER_KEY_ENV[provider]]?.trim() ?? "";
}

/** The key is in the environment. Says nothing about credit or outages. */
export function providerConfigured(provider: ProviderId): boolean {
  return providerApiKey(provider) !== "";
}

/** Set models whose provider has a key, optionally for one provider. */
export function availableModels(provider?: ProviderId): ModelSpec[] {
  return listModels().filter(
    (spec) => providerConfigured(spec.provider) && (provider === undefined || spec.provider === provider),
  );
}

/** "Claude / <model id>", or "not set". */
export function modelLabel(spec: ModelSpec | undefined): string {
  if (!spec) {
    return "not set";
  }
  return `${PROVIDER_LABELS[spec.provider]} / ${spec.displayName}`;
}

/** Cost rates for a model id that has a price set in Settings. */
export function registryRatesForModelId(modelId: string): ModelCostRates | undefined {
  return ratesFromOptions(getModelOptionsById(modelId));
}
