import {
  deleteAllLlmBackendFlags,
  deleteLlmBackendFlag,
  getLlmBackendFlag,
  listLlmBackendFlags,
  upsertLlmBackendFlag,
} from "./db.js";
import { assertTestSeam } from "./test_seam.js";
import { providerConfigured, type ModelSpec, type ProviderId } from "./models/registry.js";
import { circuitAllows } from "./models/circuit.js";

/**
 * Provider health for the models the roles are set to. A credit or auth
 * failure pauses that provider; nothing here picks a model. A role's fallback
 * is the model the owner set for it, never one chosen here.
 *
 * Only he can fix such a refusal, and nothing says when he has. So the pause is
 * short: when it is over, or after a restart, the first real request tries the
 * provider again while the others still leave it alone. An answer clears the
 * refusal at once; another refusal starts the pause again.
 */
export const RETRY_AFTER_MS = 15 * 60 * 1000;

/** A refusal older than this says nothing about now: nobody has asked that provider since. */
const REFUSAL_KEPT_MS = 24 * 60 * 60 * 1000;

/** When a provider that refused may be tried again. Kept in memory: a restart allows a try. */
const nextTry = new Map<string, number>();

export function isCreditOrAuthError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  // OpenAI says "401 Incorrect API key" and "insufficient_quota"; Moonshot and
  // DeepSeek say "Invalid Authentication" or "insufficient balance".
  return /credit balance is too low|insufficient.?credit|insufficient.?balance|insufficient.?quota|exceeded your current quota|\b40[12]\b|invalid api key|incorrect api key|authentication|unauthorized/i.test(
    text,
  );
}

export function shortBackendReason(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error))
    .replace(/\s+/g, " ")
    .trim();
  if (/credit balance is too low/i.test(text)) {
    return "credit too low";
  }
  const code = text.match(/\b(401|402|403|429)\b/);
  if (code) {
    return code[1]!;
  }
  return text.slice(0, 80);
}

export interface PausedProvider {
  provider: string;
  reason: string;
  /** Undefined when the next request may already try it. */
  nextTryAt?: number;
}

/** Providers whose last answer was a credit or auth refusal, within the last day. */
export function pausedProviders(now = Date.now()): PausedProvider[] {
  return listLlmBackendFlags().filter((row) => isRecent(row, now)).map((row) => {
    const at = nextTry.get(row.backend);
    return { provider: row.backend, reason: row.reason, ...(at !== undefined && at > now ? { nextTryAt: at } : {}) };
  });
}

function isRecent(row: { flagged_at: string }, now: number): boolean {
  return now - Date.parse(row.flagged_at) < REFUSAL_KEPT_MS;
}

/** A time today as he reads it, like "14:05". */
export function kolkataClock(at: number): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" }).format(at);
}

export function formatCreditHealthLine(now = Date.now()): string {
  const paused = pausedProviders(now);
  if (paused.length === 0) {
    return "llm credit: ok";
  }
  return `llm credit: ${paused
    .map(({ provider, reason, nextTryAt }) => `${provider} (${reason}; ${nextTryAt ? `tried again after ${kolkataClock(nextTryAt)}` : "tried again with the next request"})`)
    .join(", ")}`;
}

/** A credit or auth failure takes the whole provider out until its next try. */
export function flagProvider(provider: ProviderId, reason: string, now = Date.now()): void {
  const trimmed = reason.replace(/\s+/g, " ").trim().slice(0, 80);
  nextTry.set(provider, now + RETRY_AFTER_MS);
  upsertLlmBackendFlag(provider, trimmed, new Date(now).toISOString());
}

/** A request is about to go to this provider. If it refused lately, this one request is its try. */
export function noteProviderTry(provider: ProviderId, now = Date.now()): void {
  const row = getLlmBackendFlag(provider);
  if (row && isRecent(row, now)) nextTry.set(provider, now + RETRY_AFTER_MS);
}

/** The provider took a request: whatever it refused before is over. */
export function clearProviderFlag(provider: ProviderId): void {
  nextTry.delete(provider);
  if (getLlmBackendFlag(provider)) {
    deleteLlmBackendFlag(provider);
    console.log(`LLM: ${provider} takes requests again; its credit or auth pause is over.`);
  }
}

/**
 * A request failed for something other than credit or a key. Refusing what was asked (its size, its
 * form) means the account itself was accepted. A timeout, a rate limit or a server error says
 * nothing about it.
 */
export function noteOtherFailure(provider: ProviderId, error: unknown): void {
  if ([400, 404, 413, 422].includes(Number((error as { status?: unknown } | null)?.status))) {
    clearProviderFlag(provider);
  }
}

export function isProviderFlagged(provider: ProviderId, now = Date.now()): boolean {
  return (nextTry.get(provider) ?? 0) > now;
}

/** Has a key and is not flagged: worth trying. */
export function isModelUsable(spec: ModelSpec, now = Date.now()): boolean {
  return providerConfigured(spec.provider) && !isProviderFlagged(spec.provider, now);
}

/** Why a model can't be tried right now, or undefined when it can. */
export function modelUnavailableReason(spec: ModelSpec, now = Date.now()): string | undefined {
  if (!providerConfigured(spec.provider)) {
    return "no API key";
  }
  if (isProviderFlagged(spec.provider, now)) {
    const reason = getLlmBackendFlag(spec.provider)?.reason;
    return `paused after a credit or auth error${reason ? ` (${reason})` : ""}, tried again after ${kolkataClock(nextTry.get(spec.provider)!)}`;
  }
  // An open circuit whose cooldown is over starts its health probe here, so a
  // provider an agent routes around still gets tested and can come back.
  // The provider first: a model is only tested on its own when its provider is healthy.
  if (!circuitAllows(spec.provider, now) || !circuitAllows(`model:${spec.key}`, now)) {
    return "circuit open";
  }
  return undefined;
}

export function clearLlmBackendFlagsForTests(): void {
  assertTestSeam("clearLlmBackendFlagsForTests");
  nextTry.clear();
  deleteAllLlmBackendFlags();
}

export function unflagProviderForTests(provider: string): void {
  assertTestSeam("unflagProviderForTests");
  nextTry.delete(provider);
  deleteLlmBackendFlag(provider);
}
