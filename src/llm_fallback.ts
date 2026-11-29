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
 * failure pauses that provider for six hours; nothing here picks a model. A
 * role's fallback is the model Vishnu set for it, never one chosen here.
 */
export const CREDIT_FLAG_MS = 6 * 60 * 60 * 1000;

const memory = new Map<string, { reason: string; flaggedAt: number }>();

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

function isFlagged(key: string, now = Date.now()): boolean {
  const mem = memory.get(key);
  if (mem) {
    if (now - mem.flaggedAt < CREDIT_FLAG_MS) {
      return true;
    }
    memory.delete(key);
  }
  const row = getLlmBackendFlag(key);
  if (!row) {
    return false;
  }
  const flaggedAt = Date.parse(row.flagged_at);
  if (!Number.isFinite(flaggedAt) || now - flaggedAt >= CREDIT_FLAG_MS) {
    return false;
  }
  memory.set(key, { reason: row.reason, flaggedAt });
  return true;
}

export function listActiveCreditFlags(
  now = Date.now(),
): Array<{ backend: string; reason: string; flaggedAt: number }> {
  const out: Array<{ backend: string; reason: string; flaggedAt: number }> = [];
  for (const row of listLlmBackendFlags()) {
    const flaggedAt = Date.parse(row.flagged_at);
    if (!Number.isFinite(flaggedAt) || now - flaggedAt >= CREDIT_FLAG_MS) {
      continue;
    }
    out.push({ backend: row.backend, reason: row.reason, flaggedAt });
  }
  return out;
}

export function formatCreditHealthLine(now = Date.now()): string {
  const flags = listActiveCreditFlags(now);
  if (flags.length === 0) {
    return "llm credit: ok";
  }
  return `llm credit: ${flags
    .map((flag) => `${flag.backend} (${flag.reason})`)
    .join(", ")}`;
}

/** A credit or auth failure takes the whole provider out for six hours. */
export function flagProvider(provider: ProviderId, reason: string, now = Date.now()): void {
  const trimmed = reason.replace(/\s+/g, " ").trim().slice(0, 80);
  memory.set(provider, { reason: trimmed, flaggedAt: now });
  upsertLlmBackendFlag(provider, trimmed, new Date(now).toISOString());
}

export function isProviderFlagged(provider: ProviderId, now = Date.now()): boolean {
  return isFlagged(provider, now);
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
    return "paused after a credit or auth error";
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
  memory.clear();
  deleteAllLlmBackendFlags();
}

export function unflagProviderForTests(provider: string): void {
  assertTestSeam("unflagProviderForTests");
  memory.delete(provider);
  deleteLlmBackendFlag(provider);
}
