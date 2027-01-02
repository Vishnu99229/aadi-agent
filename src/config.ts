import "./env_load.js";
import {
  REQUIRED_ENV_VARS,
  failIfMissingEnv,
  requireOwnerTelegramId,
} from "./security/env_guard.js";
import { CUSTOMER, LOCAL_MODEL_URL, PARTNER_DOMAINS, REPOSITORY, SEQUENCES_POSSIBLE } from "./profile.js";

export type LlmProvider = "claude";

function readProvider(): LlmProvider {
  const value = process.env.LLM_PROVIDER?.trim() || "claude";
  if (value === "claude") {
    return value;
  }
  console.error('LLM_PROVIDER must be "claude".');
  process.exit(1);
}

const provider = readProvider();

failIfMissingEnv([...REQUIRED_ENV_VARS]);

const ownerTelegramId = requireOwnerTelegramId();

const briefTime = process.env.BRIEF_TIME!;
const briefTimeMatch = /^(\d{2}):(\d{2})$/.exec(briefTime);
const briefHour = Number(briefTimeMatch?.[1]);
const briefMinute = Number(briefTimeMatch?.[2]);
const billScanTime = process.env.BILL_SCAN_TIME?.trim() || "09:00";
const billScanTimeMatch = /^(\d{2}):(\d{2})$/.exec(billScanTime);
const billScanHour = Number(billScanTimeMatch?.[1]);
const billScanMinute = Number(billScanTimeMatch?.[2]);
const weeklyReviewTime = process.env.WEEKLY_REVIEW_TIME?.trim() || "19:00";
const weeklyReviewTimeMatch = /^(\d{2}):(\d{2})$/.exec(weeklyReviewTime);
const weeklyReviewHour = Number(weeklyReviewTimeMatch?.[1]);
const weeklyReviewMinute = Number(weeklyReviewTimeMatch?.[2]);
const preMeetingMinutes = (() => {
  const raw = (process.env.PRE_MEETING_MINUTES?.trim() || "15,10,5")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const parsed = raw.map((part) => Number(part));
  if (parsed.some((value) => !Number.isFinite(value) || value <= 0)) {
    console.error(
      "PRE_MEETING_MINUTES must be a comma-separated list of positive numbers, for example 15,10,5.",
    );
    process.exit(1);
  }
  const unique = Array.from(new Set(parsed)).sort((a, b) => b - a);
  if (unique.length === 0) {
    console.error("PRE_MEETING_MINUTES must contain at least one value.");
    process.exit(1);
  }
  return unique;
})();
const skipInternalRaw =
  process.env.SKIP_INTERNAL_RECURRING?.trim().toLowerCase() ?? "";
const skipInternalRecurring =
  skipInternalRaw !== "false" &&
  skipInternalRaw !== "0" &&
  skipInternalRaw !== "no";
const rawGoogleSheetId = process.env.GOOGLE_SHEET_ID?.trim();
const googleSheetId =
  rawGoogleSheetId && rawGoogleSheetId.toLowerCase() !== "none"
    ? rawGoogleSheetId
    : undefined;

if (
  !briefTimeMatch ||
  briefHour < 0 ||
  briefHour > 23 ||
  briefMinute < 0 ||
  briefMinute > 59
) {
  console.error("BRIEF_TIME must use 24-hour HH:MM format, for example 08:00.");
  process.exit(1);
}

if (
  !billScanTimeMatch ||
  billScanHour < 0 ||
  billScanHour > 23 ||
  billScanMinute < 0 ||
  billScanMinute > 59
) {
  console.error("BILL_SCAN_TIME must use 24-hour HH:MM format, for example 09:00.");
  process.exit(1);
}

if (
  !weeklyReviewTimeMatch ||
  weeklyReviewHour < 0 ||
  weeklyReviewHour > 23 ||
  weeklyReviewMinute < 0 ||
  weeklyReviewMinute > 59
) {
  console.error(
    "WEEKLY_REVIEW_TIME must use 24-hour HH:MM format, for example 19:00.",
  );
  process.exit(1);
}

function parseClock(raw: string, label: string): number {
  const match = /^(\d{2}):(\d{2})$/.exec(raw.trim());
  const hour = Number(match?.[1]);
  const minute = Number(match?.[2]);
  if (
    !match ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59
  ) {
    console.error(`${label} must use 24-hour HH:MM format, for example 10:00.`);
    process.exit(1);
  }
  return hour * 60 + minute;
}

function parseClockRange(
  raw: string,
  fallback: string,
  label: string,
): { startMinutes: number; endMinutes: number } {
  const value = raw.trim() || fallback;
  const match = /^(\d{2}:\d{2})-(\d{2}:\d{2})$/.exec(value);
  if (!match) {
    console.error(`${label} must use HH:MM-HH:MM, for example ${fallback}.`);
    process.exit(1);
  }
  const startMinutes = parseClock(match[1]!, label);
  const endMinutes = parseClock(match[2]!, label);
  if (endMinutes <= startMinutes) {
    console.error(`${label} end must be after start.`);
    process.exit(1);
  }
  return { startMinutes, endMinutes };
}

function parsePositiveNumber(raw: string | undefined, fallback: number, label: string): number {
  const value = Number(raw?.trim() || String(fallback));
  if (!Number.isFinite(value) || value <= 0) {
    console.error(`${label} must be a positive number.`);
    process.exit(1);
  }
  return value;
}

function parseNonNegativeNumber(
  raw: string | undefined,
  fallback: number,
  label: string,
): number {
  const value = Number(raw?.trim() || String(fallback));
  if (!Number.isFinite(value) || value < 0) {
    console.error(`${label} must be a non-negative number.`);
    process.exit(1);
  }
  return value;
}

/** Comma-separated CRM lead ids. One bad entry empties the whole list: nobody is called on a
 *  list that may not say what was meant. */
function parseLeadIds(raw: string | undefined): ReadonlySet<string> {
  const ids = (raw ?? "").split(",").map((id) => id.trim());
  return new Set(ids.every((id) => /^\d{10,30}$/.test(id)) ? ids : []);
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  const value = raw?.trim().toLowerCase();
  if (!value) {
    return fallback;
  }
  if (value === "true" || value === "1" || value === "yes") {
    return true;
  }
  if (value === "false" || value === "0" || value === "no") {
    return false;
  }
  return fallback;
}

const meetingHours = parseClockRange(
  process.env.MEETING_HOURS ?? "",
  "10:00-18:30",
  "MEETING_HOURS",
);
const meetingBreak = parseClockRange(
  process.env.MEETING_BREAK ?? "",
  "13:00-14:00",
  "MEETING_BREAK",
);
const meetingBufferMinutes = parseNonNegativeNumber(
  process.env.MEETING_BUFFER_MINUTES,
  15,
  "MEETING_BUFFER_MINUTES",
);
const meetingDefaultMinutes = parsePositiveNumber(
  process.env.MEETING_DEFAULT_MINUTES,
  30,
  "MEETING_DEFAULT_MINUTES",
);
const meetingSlotsToOffer = parsePositiveNumber(
  process.env.MEETING_SLOTS_TO_OFFER,
  3,
  "MEETING_SLOTS_TO_OFFER",
);
const meetingMinNoticeHours = parseNonNegativeNumber(
  process.env.MEETING_MIN_NOTICE_HOURS,
  4,
  "MEETING_MIN_NOTICE_HOURS",
);
const meetingHorizonDays = parsePositiveNumber(
  process.env.MEETING_HORIZON_DAYS,
  7,
  "MEETING_HORIZON_DAYS",
);
const autoBookDelayMinutes = parseNonNegativeNumber(
  process.env.AUTO_BOOK_DELAY_MINUTES,
  10,
  "AUTO_BOOK_DELAY_MINUTES",
);
const autoBookDailyCap = parsePositiveNumber(
  process.env.AUTO_BOOK_DAILY_CAP,
  5,
  "AUTO_BOOK_DAILY_CAP",
);
const autoBookMinConfidence = Number(
  process.env.AUTO_BOOK_MIN_CONFIDENCE?.trim() || "0.85",
);
if (
  !Number.isFinite(autoBookMinConfidence) ||
  autoBookMinConfidence < 0 ||
  autoBookMinConfidence > 1
) {
  console.error("AUTO_BOOK_MIN_CONFIDENCE must be between 0 and 1.");
  process.exit(1);
}
const meetingTimezone =
  process.env.MEETING_TIMEZONE?.trim() || "Asia/Kolkata";

/** A time zone name as Intl names it, or undefined when it isn't one. */
function timeZoneName(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) {
    return undefined;
  }
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/** The zone a sequence uses for a prospect when nothing places them: SEQUENCE_FALLBACK_TIMEZONE,
 *  else his own MEETING_TIMEZONE, else IST. A value that is not a time zone is passed over with
 *  one log line; it never stops Aadi. */
export function sequenceFallbackZone(
  fallback: string | undefined,
  meeting: string | undefined,
  log: (line: string) => void = console.error,
): string {
  const named = timeZoneName(fallback);
  if (named) {
    return named;
  }
  if (fallback?.trim()) {
    log("SEQUENCE_FALLBACK_TIMEZONE is not a time zone name; using MEETING_TIMEZONE instead.");
  }
  const own = timeZoneName(meeting);
  if (own) {
    return own;
  }
  if (meeting?.trim()) {
    log("MEETING_TIMEZONE is not a time zone name; sequences fall back to Asia/Kolkata.");
  }
  return "Asia/Kolkata";
}
const sequenceFallbackTimezone = sequenceFallbackZone(
  process.env.SEQUENCE_FALLBACK_TIMEZONE,
  meetingTimezone,
);
const meetingHoldsOnPropose = parseBool(
  process.env.MEETING_HOLDS_ON_PROPOSE,
  false,
);
// A customer's Aadi books and writes to people by itself only once AUTO_BOOK=true was chosen for them.
const autoBook = parseBool(process.env.AUTO_BOOK, CUSTOMER === undefined);
const meetingModeRaw = (process.env.MEETING_MODE?.trim().toLowerCase() || "auto");
if (meetingModeRaw !== "auto" && meetingModeRaw !== "assist") {
  console.error("MEETING_MODE must be auto or assist.");
  process.exit(1);
}
const askBeforeBooking = CUSTOMER !== undefined && !autoBook;
const meetingMode = askBeforeBooking ? "assist" : meetingModeRaw as "auto" | "assist";
const autoSendDailyCap = parsePositiveNumber(
  process.env.AUTO_SEND_DAILY_CAP,
  15,
  "AUTO_SEND_DAILY_CAP",
);
const meetingTestSenders = (process.env.MEETING_TEST_SENDERS ?? "")
  .split(",")
  .map((item) => item.trim().toLowerCase())
  .filter(Boolean);
const contextAfterHistoryModels: ReadonlySet<string> = new Set(
  (process.env.CONTEXT_AFTER_HISTORY_MODELS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean),
);
const sendOnCommandEnabled =
  process.env.SEND_ON_COMMAND_ENABLED?.trim().toLowerCase() === "true";
const sequencesEnabled = SEQUENCES_POSSIBLE && process.env.SEQUENCES_ENABLED?.trim().toLowerCase() === "true";
const sequenceDetectionEnabled =
  process.env.SEQUENCE_DETECTION_ENABLED?.trim().toLowerCase() === "true";
const sequenceStepDays = parsePositiveNumber(
  process.env.SEQUENCE_STEP_DAYS,
  2,
  "SEQUENCE_STEP_DAYS",
);
const sequencePitchMinConfidence = parsePositiveNumber(
  process.env.SEQUENCE_PITCH_MIN_CONFIDENCE,
  0.75,
  "SEQUENCE_PITCH_MIN_CONFIDENCE",
);
const sequenceDailySendCap = parsePositiveNumber(
  process.env.SEQUENCE_DAILY_SEND_CAP,
  15,
  "SEQUENCE_DAILY_SEND_CAP",
);
const sequenceMinSpacingMinutes = parsePositiveNumber(
  process.env.SEQUENCE_MIN_SPACING_MINUTES,
  3,
  "SEQUENCE_MIN_SPACING_MINUTES",
);
const selfEmailAddresses = (process.env.SELF_EMAIL_ADDRESSES ?? "")
  .split(",")
  .map((item) => item.trim().toLowerCase())
  .filter((item) => item.includes("@"));
const partnerDomains = (
  process.env.PARTNER_DOMAINS?.trim()
    ? process.env.PARTNER_DOMAINS
    : PARTNER_DOMAINS.join(",")
)
  .split(",")
  .map((item) => item.trim().toLowerCase())
  .filter((item) => item.includes("."));

export const WEB_SEARCH_PROVIDERS = ["deepseek", "gemini"] as const;
export type WebSearchProvider = (typeof WEB_SEARCH_PROVIDERS)[number];
const DEFAULT_WEB_SEARCH_ORDER: WebSearchProvider[] = [
  "deepseek",
  "gemini",
];

function isWebSearchProvider(value: string): value is WebSearchProvider {
  return (WEB_SEARCH_PROVIDERS as readonly string[]).includes(value);
}

function parseWebSearchOrder(
  raw: string | undefined,
  fallback: WebSearchProvider[],
): WebSearchProvider[] {
  if (!raw?.trim()) {
    return [...fallback];
  }
  const parsed = raw
    .split(/[\s,]+/)
    .map((part) => part.trim().toLowerCase())
    .filter(isWebSearchProvider);
  if (parsed.length === 0) {
    console.error(
      'WEB_SEARCH_ORDER must be a comma-separated list of deepseek, gemini.',
    );
    process.exit(1);
  }
  return parsed;
}

function parseWebSearchProvider(
  raw: string | undefined,
): WebSearchProvider | undefined {
  const value = raw?.trim().toLowerCase() ?? "";
  if (!value) {
    return undefined;
  }
  if (!isWebSearchProvider(value)) {
    console.error(
      'WEB_SEARCH_PROVIDER must be deepseek or gemini when set.',
    );
    process.exit(1);
  }
  return value;
}

const webSearchOrder = parseWebSearchOrder(
  process.env.WEB_SEARCH_ORDER,
  DEFAULT_WEB_SEARCH_ORDER,
);
const webSearchProvider = parseWebSearchProvider(
  process.env.WEB_SEARCH_PROVIDER,
);
const webSearchDailyCap = parsePositiveNumber(
  process.env.WEB_SEARCH_DAILY_CAP,
  100,
  "WEB_SEARCH_DAILY_CAP",
);
const embedDailyTokenCap = parsePositiveNumber(
  process.env.EMBED_DAILY_TOKEN_CAP,
  200_000,
  "EMBED_DAILY_TOKEN_CAP",
);

export interface ModelCostRates {
  inputCostPerMillion: number;
  outputCostPerMillion: number;
  cacheCreationCostPerMillion: number;
  /** 1-hour cache writes. */
  cacheCreation1hCostPerMillion: number;
  cacheReadCostPerMillion: number;
}

export type AgentRouting = "off" | "full";

/**
 * Whether the specialist agents may be given chat work. Aadi's own loop handles every
 * chat turn either way; nothing routes a turn by its wording.
 * off  = never (tools still run through their owners);
 * full = when he asks for the agents in his own message, Aadi may start a job for them
 *        (delegate_tasks). Code checks the request is in that message.
 * The former "fast" value (direct answers by phrase) no longer exists and reads as off.
 */
function readAgentRouting(): AgentRouting {
  const raw = process.env.AGENT_ROUTING?.trim().toLowerCase();
  return raw === "off" || raw === "fast" ? "off" : "full";
}

export type GoalTier = "light" | "standard" | "deep";
export const GOAL_TIERS: readonly GoalTier[] = ["light", "standard", "deep"];

export interface GoalDelegationConfig {
  /** Off: delegate_tasks still runs named capabilities, but no specialist gets a goal loop. */
  enabled: boolean;
  /** Goal loops of one workflow running at the same time. */
  maxConcurrent: number;
  /** Deepest task depth a goal may run at. Aadi's own plan is depth 1. */
  maxDepth: number;
}

function readPositive(name: string, fallback: number, options: { integer?: boolean; max?: number } = {}): number {
  const raw = process.env[name]?.trim();
  if (!raw) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0 || (options.integer && !Number.isInteger(value))) {
    throw new Error(`${name} must be a positive ${options.integer ? "whole number" : "number"}.`);
  }
  return options.max !== undefined ? Math.min(value, options.max) : value;
}

function readGoalDelegation(): GoalDelegationConfig {
  return {
    enabled: parseBool(process.env.AGENT_GOAL_DELEGATION, false),
    maxConcurrent: readPositive("AGENT_GOAL_MAX_CONCURRENT", 2, { integer: true, max: 3 }),
    maxDepth: readPositive("AGENT_GOAL_MAX_DEPTH", 1, { integer: true, max: 2 }),
  };
}

export interface RemoteAgentConfig {
  id: string;
  url: string;
  /** Read from A2A_REMOTE_<ID>_TOKEN. Never logged. */
  token: string;
}

/**
 * A2A_REMOTE_AGENTS is a comma-separated allowlist of "id=url". Only these
 * endpoints are ever contacted, and only over loopback or https.
 */
function readRemoteAgents(): RemoteAgentConfig[] {
  const out: RemoteAgentConfig[] = [];
  for (const entry of (process.env.A2A_REMOTE_AGENTS ?? "").split(",")) {
    const [rawId, ...rest] = entry.trim().split("=");
    const id = rawId?.trim().toLowerCase() ?? "";
    const url = rest.join("=").trim();
    if (!id || !url) {
      continue;
    }
    if (!/^[a-z][a-z0-9_-]{0,30}$/.test(id)) {
      throw new Error(`A2A_REMOTE_AGENTS: "${id}" is not a valid agent id.`);
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`A2A_REMOTE_AGENTS: the URL for "${id}" is not valid.`);
    }
    const loopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
      throw new Error(`A2A_REMOTE_AGENTS: "${id}" must use https, or http on loopback.`);
    }
    const token = process.env[`A2A_REMOTE_${id.toUpperCase().replace(/-/g, "_")}_TOKEN`]?.trim() ?? "";
    out.push({ id, url: url.replace(/\/+$/, ""), token });
  }
  return out;
}

function readA2aPort(): number {
  const port = Number(process.env.A2A_SERVER_PORT ?? "41241");
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error("A2A_SERVER_PORT must be a port number between 1024 and 65535.");
  }
  return port;
}

/** A bad value never stops Aadi: voice is an extra, and Telegram has to start without it. */
function readVoiceNumber(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (Number.isInteger(value) && value >= min && value <= max) return value;
  console.error(`${name} must be a whole number from ${min} to ${max}; using ${fallback}.`);
  return fallback;
}

const VOICE_TEST_MAX_MS = 24 * 60 * 60_000;

/** When the test of creating events on a call ends. Anything unreadable, or more than a day away, is no test at all. */
function readVoiceTestEnd(name: string): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  const until = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(raw) ? Date.parse(raw) : Number.NaN;
  if (Number.isFinite(until) && until - Date.now() <= VOICE_TEST_MAX_MS) return until;
  console.error(`${name} must be a date and time with its offset, at most 24 hours away; ignoring it.`);
  return undefined;
}

export interface A2aServerClient {
  /** Who is calling, for the log and for scoping its tasks. */
  id: string;
  /** Read from A2A_CLIENT_<ID>_TOKEN (or A2A_SERVER_TOKEN for "default"). Never logged. */
  token: string;
}

/**
 * Each agent that may call Aadi has its own bearer credential:
 * A2A_SERVER_CLIENTS=vm,laptop with A2A_CLIENT_VM_TOKEN and A2A_CLIENT_LAPTOP_TOKEN.
 * A2A_SERVER_TOKEN on its own still works, as the client "default".
 */
function readA2aClients(): A2aServerClient[] {
  const out: A2aServerClient[] = [];
  for (const raw of (process.env.A2A_SERVER_CLIENTS ?? "").split(",")) {
    const id = raw.trim().toLowerCase();
    if (!id) {
      continue;
    }
    if (!/^[a-z][a-z0-9_-]{0,30}$/.test(id)) {
      throw new Error(`A2A_SERVER_CLIENTS: "${id}" is not a valid client id.`);
    }
    const token = process.env[`A2A_CLIENT_${id.toUpperCase().replace(/-/g, "_")}_TOKEN`]?.trim() ?? "";
    if (token.length < 24) {
      throw new Error(`A2A_CLIENT_${id.toUpperCase().replace(/-/g, "_")}_TOKEN must be at least 24 characters.`);
    }
    out.push({ id, token });
  }
  const shared = process.env.A2A_SERVER_TOKEN?.trim() ?? "";
  if (shared && !out.some((client) => client.id === "default")) {
    out.push({ id: "default", token: shared });
  }
  if (new Set(out.map((client) => client.token)).size !== out.length) {
    throw new Error("Each A2A client needs its own token.");
  }
  return out;
}

/** https, or http on loopback (an SSH tunnel). */
function checkA2aUrl(label: string, raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${label}: "${raw}" is not a valid URL.`);
  }
  const loopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new Error(`${label} must use https, or http on loopback.`);
  }
  return raw.replace(/\/+$/, "");
}

function readA2aUrl(name: string): string | undefined {
  const raw = process.env[name]?.trim();
  return raw ? checkA2aUrl(name, raw) : undefined;
}

/** Push callbacks go only to these origins. Empty: push notifications are not offered. */
function readPushOrigins(): string[] {
  return (process.env.A2A_PUSH_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => new URL(checkA2aUrl("A2A_PUSH_ALLOWED_ORIGINS", item)).origin);
}

const a2aServerEnabled = !CUSTOMER && parseBool(process.env.A2A_SERVER_ENABLED, false);
const a2aServerClients = readA2aClients();
const a2aServerToken = process.env.A2A_SERVER_TOKEN?.trim() ?? "";
if (a2aServerEnabled && (a2aServerClients.length === 0 || a2aServerClients.some((client) => client.token.length < 24))) {
  throw new Error(
    "A2A_SERVER_ENABLED needs a client credential of at least 24 characters (A2A_SERVER_CLIENTS with A2A_CLIENT_<ID>_TOKEN, or A2A_SERVER_TOKEN).",
  );
}

export const config = {
  agentRouting: readAgentRouting(),
  goalDelegation: readGoalDelegation(),
  /** The A2A endpoint is off unless switched on, and only ever listens on loopback. */
  a2aServerEnabled,
  a2aServerPort: readA2aPort(),
  a2aServerToken,
  a2aServerClients,
  /** The address other agents reach Aadi on (Tailscale or a tunnel). The server still binds loopback. */
  a2aPublicUrl: readA2aUrl("A2A_PUBLIC_URL"),
  a2aPushAllowedOrigins: readPushOrigins(),
  /** Where a remote agent can push updates for Aadi's own long tasks. Unset: no push requested. */
  a2aPushCallbackUrl: readA2aUrl("A2A_PUSH_CALLBACK_URL"),
  a2aRemoteAgents: CUSTOMER ? [] : readRemoteAgents(),
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN!,
  ownerTelegramId,
  googleSheetId,
  briefTime,
  briefHour,
  briefMinute,
  billScanTime,
  billScanHour,
  billScanMinute,
  weeklyReviewTime,
  weeklyReviewHour,
  weeklyReviewMinute,
  preMeetingMinutes,
  skipInternalRecurring,
  llmProvider: provider,
  anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? "",
  // No model ids here: every model is a role in Settings → Models (model_settings.ts).
  geminiApiKey: process.env.GEMINI_API_KEY?.trim() ?? "",
  deepseekApiKey: process.env.DEEPSEEK_API_KEY?.trim() ?? "",
  sarvamApiKey: process.env.SARVAM_API_KEY?.trim() ?? "",
  /** Default for spoken replies after owner voice notes; change_setting voice_replies overrides. */
  voiceRepliesEnabled: parseBool(process.env.VOICE_REPLIES_ENABLED, false),
  /** Shadow-only Ollama fold summaries, on the local role's model. Never used for replies or tools. */
  localModelEnabled: !CUSTOMER && parseBool(process.env.LOCAL_MODEL_ENABLED, false),
  /**
   * Models that get what changes from turn to turn after the earlier chat instead of before it
   * (toOpenRouterMessages in llm.ts). None by default: whether it lets a model reuse more of a
   * request depends on where its provider puts the tools (docs/PROMPT_CACHING.md).
   */
  contextAfterHistoryModels,
  /** Earlier turns keep their real memory-tool calls in Aadi's history (tool_history.ts). Off by default. */
  compactToolHistoryEnabled: parseBool(process.env.COMPACT_TOOL_HISTORY_ENABLED, false),
  /** Empty for a customer, whatever their .env says: no model there is offered or called. */
  localModelUrl: CUSTOMER ? "" : process.env.LOCAL_MODEL_URL?.trim() || LOCAL_MODEL_URL,
  /** Read-only lead lookup in the company CRM (crm/leads.ts). Off by default. */
  crmLeadsEnabled: !CUSTOMER && parseBool(process.env.CRM_LEADS_ENABLED, false),
  /** The Zoho MCP server's address. It is a credential: whoever holds it can use the server. */
  zohoMcpUrl: process.env.ZOHO_MCP_URL?.trim() ?? "",
  /** Calls to CRM leads, each on his tap (voice_calls.ts). Off by default; needs crmLeadsEnabled. */
  voiceCallsEnabled: !CUSTOMER && parseBool(process.env.VOICE_CALLS_ENABLED, false),
  /** Where a call is started. It asks for no authentication, so treat it as a credential. */
  voiceCallUrl: process.env.VOICE_CALL_URL?.trim() ?? "",
  /** The only leads that may be called. */
  voiceCallTestLeadIds: parseLeadIds(process.env.VOICE_CALL_TEST_LEAD_IDS),
  /** The owner's own calls to Aadi through BotCompose (voice_webhook.ts, docs/VOICE_ASK.md). Off by default. */
  voiceAskEnabled: !CUSTOMER && parseBool(process.env.VOICE_ASK_ENABLED, false),
  /** The bearer token BotCompose sends. It is a credential: whoever holds it can speak as a call. */
  voiceAskToken: process.env.VOICE_ASK_TOKEN?.trim() ?? "",
  voiceAskPort: readVoiceNumber("VOICE_ASK_PORT", 41242, 1024, 65535),
  /** How long a caller is kept waiting before the short acknowledgement. */
  voiceAskWindowMs: readVoiceNumber("VOICE_ASK_WINDOW_MS", 8_000, 1_000, 120_000),
  /** Set only once BotCompose is confirmed to answer calls from his number alone. Until then no
   *  request is run: nothing private is said and nothing is done. */
  voiceCallerRestrictionConfirmed: parseBool(process.env.VOICE_CALLER_RESTRICTION_CONFIRMED, false),
  /** Set only once BotCompose's own history of a call is confirmed to show what was actually
   *  played to him, cut where he interrupted. Until then only a live call can approve anything:
   *  emails, calls to leads, and what the test below allows (voice_test_mode.ts). */
  voiceTranscriptConfirmed: parseBool(process.env.VOICE_TRANSCRIPT_CONFIRMED, false),
  /** Until then (epoch ms), an event with nobody invited can be approved on a live call without
   *  that confirmation. Undefined: no test. */
  voiceApprovalTestUntil: readVoiceTestEnd("VOICE_APPROVAL_TEST_UNTIL"),
  backupPassword: process.env.BACKUP_PASSWORD?.trim() ?? "",
  googleVisionApiKey: process.env.GOOGLE_VISION_API_KEY?.trim() ?? "",
  /** Builds change Aadi itself, so only the Aadi with a repository of its own has them. */
  cursorApiKey: (REPOSITORY && process.env.CURSOR_API_KEY?.trim()) || "",
  githubToken: (REPOSITORY && process.env.GITHUB_TOKEN?.trim()) || "",
  githubOwner: REPOSITORY?.owner ?? "",
  githubRepo: REPOSITORY?.name ?? "",
  cursorApiBase: "https://api.cursor.com",
  autoDeploy: REPOSITORY !== undefined && ["true", "1", "yes"].includes(
    (process.env.AUTO_DEPLOY?.trim().toLowerCase() ?? ""),
  ),
  meetingTimezone,
  meetingHours,
  meetingBreak,
  meetingBufferMinutes,
  meetingDefaultMinutes,
  meetingSlotsToOffer,
  meetingMinNoticeHours,
  meetingHorizonDays,
  meetingHoldsOnPropose,
  autoBook,
  /** Nothing is booked without a tap, and the tap sends the calendar invite alone. */
  askBeforeBooking,
  /** A new meeting asked for in the chat leaves a Create Event card, as emails leave a Send card. */
  askBeforeInviting: CUSTOMER !== undefined && !sendOnCommandEnabled,
  meetingMode,
  autoBookDelayMinutes,
  autoBookDailyCap,
  autoSendDailyCap,
  sendOnCommandEnabled,
  sequencesEnabled,
  sequenceDetectionEnabled,
  sequenceStepDays,
  sequenceFallbackTimezone,
  sequencePitchMinConfidence,
  sequenceDailySendCap,
  sequenceMinSpacingMinutes,
  autoBookMinConfidence,
  meetingTestSenders,
  selfEmailAddresses,
  partnerDomains,
  webSearchOrder,
  webSearchProvider,
  webSearchDailyCap,
  embedDailyTokenCap,
} as const;
