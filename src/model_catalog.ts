import { config } from "./config.js";
import { isLlmProvider, type ModelProvider } from "./model_settings.js";
import { notePublishedLimits } from "./models/limits.js";
import { providerConfigured } from "./models/registry.js";
import { assertTestSeam } from "./test_seam.js";

/**
 * The models each provider offers, fetched live from the provider whose key is
 * present, for the Settings → Models picker. Nothing here is a model id: every
 * id shown comes from the provider's own list, and the list is cached until he
 * taps Refresh or it is six hours old.
 */

const CACHE_MS = 6 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;

export type CatalogKind = "chat" | "embedding";

export interface CatalogResult {
  models: string[];
  /** Bumped on every fetch, so a tapped button can't pick from an older list. */
  generation: number;
  fetchedAt: number;
  error?: string;
}

type Fetcher = (provider: ModelProvider, kind: CatalogKind) => Promise<string[]>;
let fetcherForTests: Fetcher | undefined;
const cache = new Map<string, CatalogResult>();
let generation = 0;

export function setModelCatalogForTests(fetcher: Fetcher | undefined): void {
  assertTestSeam("setModelCatalogForTests");
  fetcherForTests = fetcher;
  cache.clear();
}

/** Whether this provider can be listed and called: its key (or the laptop URL) is set. */
export function providerHasKey(provider: ModelProvider): boolean {
  if (isLlmProvider(provider)) {
    return providerConfigured(provider);
  }
  if (provider === "sarvam") {
    return config.sarvamApiKey !== "";
  }
  return config.localModelUrl.trim() !== "";
}

async function getJson(url: string, headers: Record<string, string>): Promise<unknown> {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) {
    await response.arrayBuffer().catch(() => undefined);
    throw new Error(`HTTP ${response.status}`);
  }
  return response.json();
}

function idsFrom(list: unknown, field: string, strip = ""): string[] {
  if (!Array.isArray(list)) {
    return [];
  }
  return list.flatMap((item) => {
    const value = (item as Record<string, unknown> | null)?.[field];
    if (typeof value !== "string" || !value) {
      return [];
    }
    return [strip && value.startsWith(strip) ? value.slice(strip.length) : value];
  });
}

/** Notes the context sizes a provider's list carries (models/limits.ts). */
function noteSizes(provider: ModelProvider, list: unknown, fields: { id: string; context: string; output: string; strip?: string }): void {
  const models = (Array.isArray(list) ? list : []) as Array<Record<string, unknown> | null>;
  notePublishedLimits(provider, models.flatMap((item) => {
    const id = item?.[fields.id];
    return typeof id === "string"
      ? [{ id: fields.strip && id.startsWith(fields.strip) ? id.slice(fields.strip.length) : id, context: item![fields.context], output: item![fields.output] }]
      : [];
  }));
}

async function fetchProvider(provider: ModelProvider, kind: CatalogKind): Promise<string[]> {
  switch (provider) {
    case "openai": {
      const base = process.env.OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1";
      const json = (await getJson(`${base}/models`, { Authorization: `Bearer ${process.env.OPENAI_API_KEY?.trim() ?? ""}` })) as { data?: unknown };
      return idsFrom(json.data, "id");
    }
    case "anthropic": {
      const base = process.env.ANTHROPIC_BASE_URL?.trim() || "https://api.anthropic.com";
      const json = (await getJson(`${base}/v1/models?limit=100`, {
        "x-api-key": config.anthropicApiKey,
        "anthropic-version": "2023-06-01",
      })) as { data?: unknown };
      noteSizes(provider, json.data, { id: "id", context: "max_input_tokens", output: "max_tokens" });
      return idsFrom(json.data, "id");
    }
    case "gemini": {
      const json = (await getJson("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", {
        "x-goog-api-key": config.geminiApiKey,
      })) as { models?: unknown };
      noteSizes(provider, json.models, { id: "name", context: "inputTokenLimit", output: "outputTokenLimit", strip: "models/" });
      const wanted = kind === "embedding" ? "embedContent" : "generateContent";
      const models = Array.isArray(json.models) ? json.models : [];
      return idsFrom(
        models.filter((item) => {
          const methods = (item as { supportedGenerationMethods?: unknown }).supportedGenerationMethods;
          return Array.isArray(methods) && methods.includes(wanted);
        }),
        "name",
        "models/",
      );
    }
    case "deepseek": {
      const base = process.env.DEEPSEEK_BASE_URL?.trim() || "https://api.deepseek.com";
      const json = (await getJson(`${base}/models`, { Authorization: `Bearer ${config.deepseekApiKey}` })) as { data?: unknown };
      return idsFrom(json.data, "id");
    }
    case "kimi": {
      const base = process.env.KIMI_BASE_URL?.trim() || "https://api.moonshot.ai/v1";
      const key = process.env.KIMI_API_KEY?.trim() || process.env.MOONSHOT_API_KEY?.trim() || "";
      const json = (await getJson(`${base}/models`, { Authorization: `Bearer ${key}` })) as { data?: unknown };
      noteSizes(provider, json.data, { id: "id", context: "context_length", output: "max_output_tokens" });
      return idsFrom(json.data, "id");
    }
    case "ollama": {
      const base = config.localModelUrl.trim().replace(/\/$/, "");
      const json = (await getJson(`${base}/api/tags`, {})) as { models?: unknown };
      return idsFrom(json.models, "name");
    }
    case "sarvam":
      // Sarvam has no model list: its ids are typed in.
      return [];
  }
}

/** The provider's list, from cache unless refresh is asked or it is stale. Never throws. */
export async function listProviderModels(
  provider: ModelProvider,
  kind: CatalogKind,
  options: { refresh?: boolean; now?: number } = {},
): Promise<CatalogResult> {
  const key = `${provider}:${kind}`;
  const now = options.now ?? Date.now();
  const cached = cache.get(key);
  if (cached && !options.refresh && now - cached.fetchedAt < CACHE_MS) {
    return cached;
  }
  generation += 1;
  let result: CatalogResult;
  try {
    const models = await (fetcherForTests ?? fetchProvider)(provider, kind);
    result = { models: [...new Set(models)].sort(), generation, fetchedAt: now };
  } catch (error) {
    result = { models: [], generation, fetchedAt: now, error: error instanceof Error ? error.message.slice(0, 80) : "failed" };
  }
  cache.set(key, result);
  return result;
}

/** The cached list a button was drawn from, if it is still the same one. */
export function cachedProviderModels(provider: ModelProvider, kind: CatalogKind, wantedGeneration: number): string[] | undefined {
  const cached = cache.get(`${provider}:${kind}`);
  return cached && cached.generation === wantedGeneration ? cached.models : undefined;
}
