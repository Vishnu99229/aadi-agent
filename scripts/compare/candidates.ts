/**
 * The models to compare for each role, as decided on 27 December 2026, with what each costs in
 * dollars per million tokens. docs/MODEL_COMPARISON.md has where every id and price comes from.
 * The prices are for the comparison's own sums: Settings are neither read for them nor changed.
 */
export interface Price {
  /** Tokens the model reads for the first time, tokens reused from its provider's cache, tokens it writes. */
  input: number;
  cached: number;
  output: number;
  /** Writing to the cache, where that costs more than reading. */
  cacheWrite?: number;
  /** How many times the price is in DeepSeek's peak hours. */
  peak?: number;
}

export interface Candidate {
  /** provider:model id. */
  key: string;
  price: Price;
}

export type Role = "aadi" | "email" | "sales";

export interface Tokens {
  input: number;
  cached: number;
  output: number;
  cacheWrite?: number;
}

const DEEPSEEK_PRO: Candidate = { key: "deepseek:deepseek-v4-pro", price: { input: 0.66, cached: 0.022, output: 1.98, peak: 2 } };
const DEEPSEEK_FLASH: Candidate = { key: "deepseek:deepseek-flash", price: { input: 0.15, cached: 0.003, output: 0.6, peak: 2 } };
/** Google's price until the end of 2026, and from then on. */
const GEMINI_FLASH: Price = Date.now() < Date.parse("2027-01-01") ? { input: 0.75, cached: 0.075, output: 3.75 } : { input: 1.5, cached: 0.15, output: 7.5 };
// Written to the cache for an hour at 4, for five minutes at 2.5. The records don't say which.
const CLAUDE_SONNET: Candidate = { key: "anthropic:claude-sonnet-5-6", price: { input: 2, cached: 0.1, output: 10, cacheWrite: 4 } };

export const CANDIDATES: Record<Role, Candidate[]> = {
  aadi: [DEEPSEEK_PRO, DEEPSEEK_FLASH, CLAUDE_SONNET],
  email: [
    { key: "gemini:gemini-3.6-flash", price: GEMINI_FLASH },
    { key: "gemini:gemini-3.8-flash", price: GEMINI_FLASH },
    DEEPSEEK_FLASH,
  ],
  sales: [
    { key: "openai:gpt-5.5", price: { input: 5, cached: 0.5, output: 30 } },
    // New input is 2, or 2.5 where it is also written to the cache. Aadi's records count both as
    // new, so all of it is taken at 2.5.
    { key: "openai:gpt-6.2-sol", price: { input: 2.5, cached: 0.1, output: 10 } },
    CLAUDE_SONNET,
  ],
};

/** Tokens of one run, rounded up from what the same work took in production from 20 to 27 December. */
export const EXPECTED: Record<Role, Tokens> = {
  aadi: { input: 32_000, cached: 55_000, output: 400 },
  email: { input: 50_000, cached: 210_000, output: 4_000 },
  sales: { input: 25_000, cached: 40_000, output: 5_000 },
};

/** DeepSeek's dearer hours: 01:00-04:00 and 06:00-10:00 UTC, Monday to Friday. */
export function inPeak(at: Date): boolean {
  const hour = at.getUTCHours();
  return at.getUTCDay() % 6 !== 0 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
}

export function costUsd(price: Price, tokens: Tokens, at: Date): number {
  const times = price.peak && inPeak(at) ? price.peak : 1;
  return (times / 1e6) * (
    tokens.input * price.input +
    tokens.cached * price.cached +
    (tokens.cacheWrite ?? 0) * (price.cacheWrite ?? price.input) +
    tokens.output * price.output
  );
}
