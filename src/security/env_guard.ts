const SECRET_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  { name: "cursor", pattern: /crsr_[A-Za-z0-9_-]+/g },
  { name: "bearer", pattern: /Bearer\s+\S+/gi },
  { name: "github", pattern: /ghp_[A-Za-z0-9]+/g },
  { name: "github_oauth", pattern: /gho_[A-Za-z0-9]+/g },
  { name: "github_app", pattern: /ghs_[A-Za-z0-9]+/g },
  { name: "github_pat", pattern: /github_pat_[A-Za-z0-9_]+/g },
  { name: "anthropic", pattern: /sk-ant-[A-Za-z0-9_-]+/g },
  // Tight on purpose: 32 hex after sk- only. Do not widen to
  // sk-[A-Za-z0-9_-]{20,} — that false-positives on benign strings.
  { name: "deepseek", pattern: /sk-[a-f0-9]{32}/gi },
  // The address is the credential (ZOHO_MCP_URL), so all of it goes.
  { name: "zoho_mcp", pattern: /https?:\/\/[^\s"'<>]*zohomcp\.[^\s"'<>]+/gi },
];

/** Settings whose exact value is a secret with no recognisable shape. */
const SECRET_ENV_VALUES = ["VOICE_CALL_URL", "VOICE_ASK_TOKEN"] as const;

export const REQUIRED_ENV_VARS = [
  "TELEGRAM_BOT_TOKEN",
  "OWNER_TELEGRAM_ID",
  "BRIEF_TIME",
  "ANTHROPIC_API_KEY",
] as const;

export function envValue(name: string): string {
  return process.env[name]?.trim() ?? "";
}

export function missingRequiredEnv(names: readonly string[]): string[] {
  return names.filter((name) => envValue(name) === "");
}

export function failIfMissingEnv(names: readonly string[]): void {
  const missing = missingRequiredEnv(names);
  if (missing.length === 0) {
    return;
  }
  console.error(
    `Missing required environment variables: ${missing.join(", ")}. Copy .env.example to .env and fill in each value.`,
  );
  process.exit(1);
}

export function parseOwnerTelegramId(raw: string): number | undefined {
  const ownerTelegramId = Number(raw.trim());
  if (!Number.isSafeInteger(ownerTelegramId) || ownerTelegramId <= 0) {
    return undefined;
  }
  return ownerTelegramId;
}

export function requireOwnerTelegramId(): number {
  const parsed = parseOwnerTelegramId(envValue("OWNER_TELEGRAM_ID"));
  if (parsed === undefined) {
    console.error(
      "OWNER_TELEGRAM_ID must be a positive integer. Update it in your .env file.",
    );
    process.exit(1);
  }
  return parsed;
}

export function redactSecrets(text: string): string {
  let cleaned = text;
  for (const item of SECRET_PATTERNS) {
    cleaned = cleaned.replace(item.pattern, "[redacted]");
  }
  for (const name of SECRET_ENV_VALUES) {
    const value = envValue(name);
    if (value.length >= 12) {
      cleaned = cleaned.replaceAll(value, "[redacted]");
    }
  }
  return cleaned;
}
