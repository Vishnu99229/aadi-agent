import "dotenv/config";

function ensureTestEnv(): void {
  process.env.LLM_PROVIDER ??= "claude";
  process.env.TELEGRAM_BOT_TOKEN ??= "test-token";
  process.env.OWNER_TELEGRAM_ID ??= "1";
  process.env.ANTHROPIC_API_KEY ??= "test-key";
  process.env.BRIEF_TIME ??= "08:00";
}

ensureTestEnv();

const { deleteUsageLogsByTimestamp, insertUsageLog } = await import(
  "../src/db.ts"
);
const {
  costWindows,
  estimateLlmCostUsd,
  formatCostReport,
  isDeepSeekOffPeak,
  msUntilDeepSeekOffPeak,
  ratesForModel,
} = await import("../src/usage.ts");
const { setModelPrice } = await import("../src/model_settings.ts");

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}

// No price set: the cost is unknown, never guessed from the model id.
assert(ratesForModel("test-model-a") === undefined, "no price set: no rates");
assert(
  estimateLlmCostUsd({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, "test-model-a") === 0,
  "no price set: the estimate is 0 (unknown)",
);

// A price set in Settings → Models is the only price.
setModelPrice("anthropic", "test-model-a", { inputCost: 2, outputCost: 10, cacheReadCost: 0.1, cacheWriteCost: 2.5 }, "test");
const priced = ratesForModel("test-model-a");
assert(priced?.inputCostPerMillion === 2 && priced.outputCostPerMillion === 10, "the set price is used");
assert(priced?.cacheReadCostPerMillion === 0.1 && priced.cacheCreationCostPerMillion === 2.5, "with its cache prices");
const uncached = estimateLlmCostUsd({ inputTokens: 1_000_000, outputTokens: 0 }, "test-model-a");
assert(Math.abs(uncached - 2) < 1e-9, `1M input at $2 is $2, got ${uncached}`);
const cached = estimateLlmCostUsd(
  { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 1_000_000, inputIncludesCacheTokens: true },
  "test-model-a",
);
assert(Math.abs(cached - 0.1) < 1e-9, `1M cache read at $0.10 is $0.10, got ${cached}`);

const peakTue = new Date("2026-10-20T03:00:00.000Z");
const offPeakTue = new Date("2026-10-20T05:00:00.000Z");
const saturday = new Date("2026-10-17T03:00:00.000Z");
assert(!isDeepSeekOffPeak(peakTue), "weekday 03:00 UTC is DeepSeek peak");
assert(isDeepSeekOffPeak(offPeakTue), "weekday 05:00 UTC is DeepSeek off-peak");
assert(isDeepSeekOffPeak(saturday), "weekend is DeepSeek off-peak");
assert(msUntilDeepSeekOffPeak(offPeakTue) === 0, "off-peak delay is 0");
assert(
  msUntilDeepSeekOffPeak(peakTue) === 60 * 60 * 1000,
  "peak 03:00 UTC waits until 04:00 UTC",
);

const deepseekOff = ratesForModel("deepseek-flash", 1_000, offPeakTue);
assert(deepseekOff.inputCostPerMillion === 0.15, "deepseek off-peak input");
assert(deepseekOff.outputCostPerMillion === 0.6, "deepseek off-peak output");
assert(deepseekOff.cacheReadCostPerMillion === 0.003, "deepseek cache hit");
const deepseekPeak = ratesForModel("deepseek-flash", 1_000, peakTue);
assert(deepseekPeak.inputCostPerMillion === 0.3, "deepseek peak input is 2x");
assert(deepseekPeak.outputCostPerMillion === 1.2, "deepseek peak output is 2x");
const deepseekAlias = ratesForModel("deepseek", 1_000, offPeakTue);
assert(
  deepseekAlias.inputCostPerMillion === deepseekOff.inputCostPerMillion,
  "deepseek alias uses Flash rates",
);
assert(
  Math.abs(
    estimateLlmCostUsd(
      { inputTokens: 1_000_000, outputTokens: 0, inputIncludesCacheTokens: true },
      "deepseek",
    ) -
      estimateLlmCostUsd(
        { inputTokens: 1_000_000, outputTokens: 0, inputIncludesCacheTokens: true },
        "deepseek-flash",
      ),
  ) < 1e-9,
  "deepseek and deepseek-flash cost the same",
);

const sonnet = ratesForModel("test-model-a", 8_000);
assert(sonnet.inputCostPerMillion === 2, "sonnet input");
assert(sonnet.cacheCreation1hCostPerMillion === 4, "sonnet 1h write");
assert(sonnet.cacheReadCostPerMillion === 0.1, "sonnet cache read 5%");

const uncached = estimateLlmCostUsd(
  { inputTokens: 1_000_000, outputTokens: 0 },
  "test-model-a",
);
assert(Math.abs(uncached - 2) < 1e-9, `sonnet 1M input is $2, got ${uncached}`);

const cached = estimateLlmCostUsd(
  {
    inputTokens: 0,
    outputTokens: 0,
    cacheWriteTokens: 0,
    cacheReadTokens: 1_000_000,
  },
  "test-model-a",
);
assert(Math.abs(cached - 0.1) < 1e-9, `sonnet 1M cache read is $0.10, got ${cached}`);

const now = new Date("2026-10-15T12:00:00+05:30");
const windows = costWindows(now);
assert(windows[0]?.label === "Today", "today window");
assert(windows[0]?.fromIso.startsWith("2026-10-14T18:30:00"), windows[0]?.fromIso ?? "");
assert(windows[2]?.fromIso.startsWith("2026-09-30T18:30:00"), "month starts 1 Oct IST");

const stamps = [
  "2026-10-15T06:00:00.000Z",
  "2026-10-15T07:00:00.000Z",
  "2026-10-10T06:00:00.000Z",
];
try {
  insertUsageLog({
    timestamp: stamps[0]!,
    task: "chat",
    model: "test-model-a",
    input_tokens: 900,
    cache_write_tokens: 100,
    cache_read_tokens: 4000,
    output_tokens: 200,
    cost_usd: 0.0123,
  });
  insertUsageLog({
    timestamp: stamps[1]!,
    task: "chat",
    model: "test-model-b",
    input_tokens: 200,
    cache_write_tokens: 0,
    cache_read_tokens: 800,
    output_tokens: 80,
    cost_usd: 0.001,
  });
  insertUsageLog({
    timestamp: stamps[2]!,
    task: "brief",
    model: "test-model-a",
    input_tokens: 5000,
    cache_write_tokens: 2000,
    cache_read_tokens: 0,
    output_tokens: 800,
    cost_usd: 0.04,
  });

  const report = formatCostReport(now);
  assert(report.includes("Today"), "report today");
  assert(report.includes("test-model-a: 1 calls, $"), `a priced model shows its cost (${report})`);
  assert(report.includes("test-model-b: 1 calls, 1080 tokens, cost not set"), `an unpriced model shows tokens only (${report})`);
  assert(report.includes("cache hit"), "cache hit rate");
  assert(report.includes("Last 7 days"), "seven days");
  assert(report.includes("This month"), "month");
} finally {
  for (const stamp of stamps) {
    deleteUsageLogsByTimestamp(stamp);
  }
}


console.log("Usage and cost checks passed.");
