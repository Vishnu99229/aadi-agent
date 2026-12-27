import { getSetting, setSetting } from "../db.js";
import { inTestRun } from "../test_seam.js";
import type { ProviderId } from "./registry.js";

/**
 * How much a model can take in and write in one request. The size comes, in this order, from
 * MODEL_CONTEXT_TOKENS (set by hand, per model), from the provider's own model list where it
 * publishes sizes (model_catalog.ts), and from what the provider said when it refused a request
 * as too long. No size is guessed: a model with none known is sent the request as it is.
 */
export interface ModelLimits {
  /** Everything in one request: what is read plus what is written. */
  contextTokens?: number;
  /** The longest answer it can write. */
  outputTokens?: number;
}

interface StoredLimits extends ModelLimits {
  /** Taken from a refusal, so a size the provider publishes replaces it. */
  learned?: true;
}

const SETTING = "model_limits";
/** Providers whose model list carries sizes. */
const PUBLISHERS: ReadonlySet<string> = new Set<ProviderId>(["anthropic", "gemini", "kimi"]);
const ASK_AGAIN_MS = 6 * 60 * 60 * 1000;
const askedAt = new Map<string, number>();

function stored(): Record<string, StoredLimits> {
  try {
    const value = JSON.parse(getSetting(SETTING) ?? "{}") as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, StoredLimits>) : {};
  } catch {
    return {};
  }
}

/** "openai:some-model=400000, deepseek:other=128000": the last "=" separates, since ids hold ":". */
function setByHand(key: string): number | undefined {
  for (const entry of (process.env.MODEL_CONTEXT_TOKENS ?? "").split(",")) {
    const at = entry.lastIndexOf("=");
    const tokens = Number(entry.slice(at + 1).trim());
    if (at > 0 && entry.slice(0, at).trim() === key && Number.isSafeInteger(tokens) && tokens > 0) {
      return tokens;
    }
  }
  return undefined;
}

/** What is known of a model ("provider:modelId"). Never waits: a size being looked up is used next time. */
export function limitsFor(key: string): ModelLimits {
  const known = stored()[key];
  const provider = key.slice(0, key.indexOf(":"));
  if ((!known || known.learned) && PUBLISHERS.has(provider)) {
    askProvider(provider as ProviderId);
  }
  const contextTokens = setByHand(key) ?? known?.contextTokens;
  return {
    ...(contextTokens ? { contextTokens } : {}),
    ...(known?.outputTokens ? { outputTokens: known.outputTokens } : {}),
  };
}

function askProvider(provider: ProviderId): void {
  if (inTestRun() || Date.now() - (askedAt.get(provider) ?? 0) < ASK_AGAIN_MS) {
    return;
  }
  askedAt.set(provider, Date.now());
  // The same list the model picker shows. It notes the sizes as it is read.
  void import("../model_catalog.js")
    .then(({ listProviderModels }) => listProviderModels(provider, "chat"))
    .catch(() => undefined);
}

function whole(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** The sizes in a provider's own model list. */
export function notePublishedLimits(provider: string, models: ReadonlyArray<{ id: string; context?: unknown; output?: unknown }>): void {
  const all = stored();
  let changed = false;
  for (const model of models) {
    const contextTokens = whole(model.context);
    const key = `${provider}:${model.id}`;
    // One learned from a refusal stands where the list names none.
    const outputTokens = whole(model.output) ?? all[key]?.outputTokens;
    if (contextTokens && (all[key]?.contextTokens !== contextTokens || all[key]?.outputTokens !== outputTokens)) {
      all[key] = { contextTokens, ...(outputTokens ? { outputTokens } : {}) };
      changed = true;
    }
  }
  if (changed) setSetting(SETTING, JSON.stringify(all));
}

/** A size taken from a refusal. One that was published or set by hand stands. */
export function learnContextLimit(key: string, contextTokens: number): void {
  const all = stored();
  const known = all[key];
  if (known && !known.learned) {
    return;
  }
  all[key] = { ...known, contextTokens: Math.floor(contextTokens), learned: true };
  setSetting(SETTING, JSON.stringify(all));
  console.log(`model limits: ${key} takes about ${Math.floor(contextTokens)} tokens, from the provider's refusal`);
}

/** The longest answer a model takes a request for, from its refusal of a longer one. */
export function learnOutputLimit(key: string, outputTokens: number): void {
  const all = stored();
  const known = all[key];
  all[key] = { ...known, outputTokens: Math.floor(outputTokens), ...(known && !known.learned ? {} : { learned: true as const }) };
  setSetting(SETTING, JSON.stringify(all));
  console.log(`model limits: ${key} writes at most about ${Math.floor(outputTokens)} tokens at once, from the provider's refusal`);
}

const OUTPUT_LIMIT = /max_(?:output_|completion_)?tokens/i;
const OVER_LIMIT = /too (?:large|high|big)|at most|maximum|exceed|greater|less than|range|>/i;

/**
 * When the provider refused the request for the length of answer it asked for: the length to ask
 * for instead, as the refusal names it, or half. Undefined for any other error, and once the
 * request asks for no more than `least`.
 */
export function outputRefused(error: unknown, asked: number, least: number): number | undefined {
  const { status, message } = (error ?? {}) as { status?: unknown; message?: unknown };
  if (asked <= least || ![400, 422].includes(Number(status)) || !OUTPUT_LIMIT.test(String(message ?? "")) || !OVER_LIMIT.test(String(message))) return undefined;
  const named = (String(message).match(/\d[\d,]*/g) ?? [])
    .map((value) => Number(value.replace(/,/g, "")))
    .filter((value) => value >= least && value < asked);
  return named.length > 0 ? Math.max(...named) : Math.max(least, Math.floor(asked / 2));
}

const TOO_LONG =
  /context[ _]length|context window|context limit|maximum context|prompt is too long|input token count|exceeded model token limit|request_too_large/i;

/** The provider refused the request because it holds more than the model can take in. */
export function isTooLong(error: unknown): boolean {
  const { status, code, message } = (error ?? {}) as { status?: unknown; code?: unknown; message?: unknown };
  return [400, 413, 422].includes(Number(status)) && TOO_LONG.test(`${String(code ?? "")} ${String(message ?? "")}`);
}

const LIMIT_SAID = [
  /maximum context length is ([\d,]+)/i,
  /> ([\d,]+) maximum/i,
  /exceed context limit: [\d,]+ \+ [\d,]+ > ([\d,]+)/i,
  /tokens allowed \(([\d,]+)\)/i,
  /token limit:? ([\d,]+)/i,
];
const SIZE_SAID = [
  /too long: ([\d,]+) tokens/i,
  /requested ([\d,]+) tokens/i,
  /resulted in ([\d,]+) tokens/i,
  /input token count \(([\d,]+)\)/i,
];

function said(message: string, patterns: readonly RegExp[]): number | undefined {
  for (const pattern of patterns) {
    const value = Number(message.match(pattern)?.[1]?.replace(/,/g, ""));
    if (Number.isSafeInteger(value) && value > 0) return value;
  }
  return undefined;
}

/** The model's limit and the request's size, where the refusal names them. */
export function sizesIn(error: unknown): { limit?: number; size?: number } {
  const message = String((error as { message?: unknown } | null)?.message ?? "");
  const limit = said(message, LIMIT_SAID);
  const size = said(message, SIZE_SAID);
  return { ...(limit ? { limit } : {}), ...(size ? { size } : {}) };
}
