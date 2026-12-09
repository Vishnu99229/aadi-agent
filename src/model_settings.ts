import { db, deleteSetting, getSetting, setSetting } from "./db.js";
import { assertTestSeam } from "./test_seam.js";

/**
 * Which model does what: the one source of truth. Every model Aadi calls comes
 * from a role here, set by Vishnu in Telegram (Settings → Models). The code holds
 * no model id and no default: a role that is not set is not used, and the code
 * says so instead of picking something else.
 */

export const AGENT_ROLE_IDS = ["aadi", "email", "calendar", "sales", "knowledge", "operations", "build"] as const;
export type AgentRoleId = (typeof AGENT_ROLE_IDS)[number];

export const AGENT_ROLE_LABELS: Record<AgentRoleId, string> = {
  aadi: "Aadi Orchestrator",
  email: "Email Agent",
  calendar: "Calendar Agent",
  sales: "Sales Agent",
  knowledge: "Knowledge Agent",
  operations: "Operations Agent",
  build: "Build Agent",
};

export const LLM_PROVIDERS = ["openai", "anthropic", "gemini", "deepseek", "kimi"] as const;
export type LlmProviderId = (typeof LLM_PROVIDERS)[number];
export type ModelProvider = LlmProviderId | "sarvam" | "ollama";
export const MODEL_PROVIDERS: readonly ModelProvider[] = [...LLM_PROVIDERS, "sarvam", "ollama"];

export const MODEL_PROVIDER_LABELS: Record<ModelProvider, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  gemini: "Gemini",
  deepseek: "DeepSeek",
  kimi: "Kimi",
  sarvam: "Sarvam",
  ollama: "Laptop (Ollama)",
};

export function isModelProvider(value: string): value is ModelProvider {
  return (MODEL_PROVIDERS as readonly string[]).includes(value);
}

export function isLlmProvider(value: string): value is LlmProviderId {
  return (LLM_PROVIDERS as readonly string[]).includes(value);
}

export interface ModelRoleDef {
  id: string;
  label: string;
  /** Jobs come first in Settings → Models, then the agents. */
  group: "jobs" | "agents";
  /** Providers that can serve this role. */
  providers: readonly ModelProvider[];
  /** What stops working while the role is empty. */
  empty: string;
}

export const VOICE_TTS_LANGS = ["en", "hi", "ml"] as const;
export type VoiceTtsLang = (typeof VOICE_TTS_LANGS)[number];
const TTS_LANG_LABELS: Record<VoiceTtsLang, string> = { en: "English", hi: "Hindi", ml: "Malayalam" };

export function agentPrimaryRole(agent: AgentRoleId): string {
  return `agent.${agent}.primary`;
}

export function agentFallbackRole(agent: AgentRoleId): string {
  return `agent.${agent}.fallback`;
}

export function voiceTtsRole(lang: VoiceTtsLang): string {
  return `voice.tts.${lang}`;
}

export const CHECKER_PRIMARY_ROLE = "checker.primary";
export const CHECKER_FALLBACK_ROLE = "checker.fallback";
export const WEB_SEARCH_ROLE = "web_search";
export const EMBEDDINGS_ROLE = "embeddings";
export const VOICE_STT_ROLE = "voice.stt";
export const LOCAL_ROLE = "local";

/** Every job outside the agents' own turns that calls a model, each with its own role. */
export const JOB = {
  conversationSummary: "conversation_summary",
  memoryAutosave: "memory_autosave",
  followupWriting: "followup_writing",
  followupAsk: "followup_ask",
  followupPitch: "followup_pitch",
  followupTimezone: "followup_timezone",
  commandEmail: "command_email",
  draftRevision: "draft_revision",
  notes: "notes",
  importantDates: "important_dates",
  jobPlanning: "job_planning",
  jobSteps: "job_steps",
  morningBrief: "morning_brief",
  documentAnalysis: "document_analysis",
  documentReading: "document_reading",
  photoReading: "photo_reading",
  contractReview: "contract_review",
  qaLearning: "qa_learning",
  billScan: "bill_scan",
  billFromDocument: "bill_from_document",
  meetingDetection: "meeting_detection",
  checkReply: "check_reply",
  promiseTracking: "promise_tracking",
  taskAudit: "task_audit",
  reactions: "reactions",
} as const;

const job = (id: string, label: string, empty: string, providers: readonly ModelProvider[] = LLM_PROVIDERS): ModelRoleDef => ({
  id,
  label,
  group: "jobs",
  providers,
  empty,
});

export const MODEL_ROLES: readonly ModelRoleDef[] = [
  job(CHECKER_PRIMARY_ROLE, "Reply checker, main", "replies go out marked Not double-checked"),
  job(CHECKER_FALLBACK_ROLE, "Reply checker, backup", "no second checker when the main one fails"),
  job(JOB.conversationSummary, "Conversation summary", "older chat isn't folded into the summary"),
  job(JOB.memoryAutosave, "Memory auto-save", "facts in your messages aren't saved on their own"),
  job(JOB.followupWriting, "Follow-up writing", "follow-up emails aren't written or sent"),
  job(JOB.followupAsk, "Follow-up: what was asked", "follow-up steps stop before writing"),
  job(JOB.followupPitch, "Follow-up: sales-pitch check", "threads aren't checked for a sales pitch"),
  job(JOB.followupTimezone, "Follow-up: prospect time zone", "time zones aren't guessed from a location"),
  job(JOB.commandEmail, "Command email writing", "emails you ask for can't be written"),
  job(JOB.draftRevision, "Draft revision", "drafts can't be written or revised from the chat"),
  job(JOB.notes, "Meeting notes", "notes aren't turned into minutes or a follow-up"),
  job(JOB.importantDates, "Important dates", "birthday and anniversary wishes aren't drafted"),
  job(JOB.jobPlanning, "Big-job planning", "big jobs can't start"),
  job(JOB.jobSteps, "Big-job steps", "big-job steps fail"),
  job(JOB.morningBrief, "Morning brief", "the brief says no model is set"),
  job(JOB.documentAnalysis, "Document classification", "uploads are kept but not classified or summarised"),
  job(JOB.documentReading, "Document reading", "scanned PDFs aren't transcribed"),
  job(JOB.photoReading, "Photo / OCR reading", "photos aren't read or answered"),
  job(JOB.contractReview, "Contract review", "contract review doesn't run"),
  job(JOB.qaLearning, "Q&A bank learning", "documents can't be added to the Q&A bank"),
  job(JOB.billScan, "Bill scan", "bill emails aren't found or tracked"),
  job(JOB.billFromDocument, "Bill from a document", "a bill can't be read from a document"),
  job(JOB.meetingDetection, "Meeting requests", "meeting requests in email aren't spotted or booked"),
  job(JOB.checkReply, "Reply check", "\"did they reply or confirm a time?\" can't read the reply"),
  job(JOB.promiseTracking, "Promise tracking", "promises in your sent mail aren't tracked"),
  job(JOB.taskAudit, "Task audit (Mon/Wed/Fri)", "the task audit is skipped"),
  job(JOB.reactions, "Emoji reactions", "no contextual emoji reactions"),
  job(WEB_SEARCH_ROLE, "Web search (Gemini)", "Gemini search is skipped; DeepSeek search still runs", ["gemini"]),
  job(EMBEDDINGS_ROLE, "Message and memory search", "past messages and saved memories aren't searched by meaning", ["gemini"]),
  job(VOICE_STT_ROLE, "Voice listening", "voice notes get the no-model reply", ["sarvam"]),
  ...VOICE_TTS_LANGS.map((lang) =>
    job(voiceTtsRole(lang), `Voice replies, ${TTS_LANG_LABELS[lang]}`, `${TTS_LANG_LABELS[lang]} voice notes get a text reply`, ["sarvam"]),
  ),
  job(LOCAL_ROLE, "Local model (laptop)", "Knowledge can't run on the laptop", ["ollama"]),
  ...AGENT_ROLE_IDS.flatMap((agent): ModelRoleDef[] => [
    {
      id: agentPrimaryRole(agent),
      label: `${AGENT_ROLE_LABELS[agent]}, main`,
      group: "agents",
      providers: LLM_PROVIDERS,
      empty: `${AGENT_ROLE_LABELS[agent]} answers "No model set"`,
    },
    {
      id: agentFallbackRole(agent),
      label: `${AGENT_ROLE_LABELS[agent]}, backup`,
      group: "agents",
      providers: LLM_PROVIDERS,
      empty: "no backup when the main model fails",
    },
  ]),
];

export function roleDef(role: string): ModelRoleDef | undefined {
  return MODEL_ROLES.find((item) => item.id === role);
}

export function roleLabel(role: string): string {
  return roleDef(role)?.label ?? role;
}

/** The fixed reply when a role has no model. Never replaced by another model. */
export function noModelMessage(role: string): string {
  return `No model set for ${roleLabel(role)}. Open Settings → Models.`;
}

export class NoModelError extends Error {
  constructor(readonly role: string) {
    super(noModelMessage(role));
    this.name = "NoModelError";
  }
}

export interface RoleModel {
  provider: ModelProvider;
  modelId: string;
}

db.exec(`
  CREATE TABLE IF NOT EXISTS model_settings (
    role TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    model_id TEXT NOT NULL,
    source TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS model_settings_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    role TEXT NOT NULL,
    provider TEXT,
    model_id TEXT,
    source TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS model_options (
    provider TEXT NOT NULL,
    model_id TEXT NOT NULL,
    input_cost REAL,
    output_cost REAL,
    cache_read_cost REAL,
    cache_write_cost REAL,
    effort TEXT,
    PRIMARY KEY (provider, model_id)
  );
`);

export const MODEL_SETTINGS_SEED_MARKER = "model_settings_seeded_v1";
let seedChecked = false;

/** Seeds once from the old .env values, the first time any role is read. */
function ensureSeeded(): void {
  if (seedChecked) {
    return;
  }
  seedChecked = true;
  seedModelSettingsFromEnv();
}

export function getRoleModel(role: string): RoleModel | undefined {
  ensureSeeded();
  const row = db.prepare("SELECT provider, model_id FROM model_settings WHERE role = ?").get(role) as
    | { provider: string; model_id: string }
    | undefined;
  if (!row || !isModelProvider(row.provider) || !row.model_id) {
    return undefined;
  }
  const def = roleDef(role);
  if (def && !def.providers.includes(row.provider)) {
    return undefined;
  }
  return { provider: row.provider, modelId: row.model_id };
}

export function listRoleModels(): Map<string, RoleModel> {
  ensureSeeded();
  const out = new Map<string, RoleModel>();
  for (const def of MODEL_ROLES) {
    const model = getRoleModel(def.id);
    if (model) {
      out.set(def.id, model);
    }
  }
  return out;
}

function logChange(role: string, model: RoleModel | undefined, source: string): void {
  db.prepare("INSERT INTO model_settings_log (at, role, provider, model_id, source) VALUES (?, ?, ?, ?, ?)").run(
    new Date().toISOString(),
    role,
    model?.provider ?? null,
    model?.modelId ?? null,
    source,
  );
  console.log(
    `Model setting: ${role} = ${model ? `${model.provider}/${model.modelId}` : "(none)"} (${source})`,
  );
}

/** Saves the exact id, as given. Takes effect on the next call: nothing caches it. */
const MODEL_ID_MAX = 200;

/**
 * The one validation for every write of a role's model: Settings → Models, the
 * set-model script, an accepted recommendation and the first-start seed. It
 * checks the shape only (a known role, a provider that can serve it, one exact
 * id); it never maps or rewrites the id. Undefined when it may be saved.
 */
export function roleModelProblem(role: string, provider: string, modelId: string): string | undefined {
  const def = roleDef(role);
  if (!def) {
    return `Unknown model role: ${role}.`;
  }
  if (!isModelProvider(provider) || !def.providers.includes(provider)) {
    return `${MODEL_PROVIDER_LABELS[provider as ModelProvider] ?? (provider || "No provider")} can't serve ${def.label}.`;
  }
  if (!modelId) {
    return "A model id is required.";
  }
  if (modelId !== modelId.trim()) {
    return "A model id can't start or end with a space.";
  }
  for (let index = 0; index < modelId.length; index += 1) {
    const code = modelId.charCodeAt(index);
    if (code < 32 || code === 127) {
      return "A model id is one line, with no control characters.";
    }
  }
  if (modelId.length > MODEL_ID_MAX) {
    return `A model id is at most ${MODEL_ID_MAX} characters.`;
  }
  return undefined;
}

export function setRoleModel(role: string, provider: string, modelId: string, source: string): RoleModel {
  const problem = roleModelProblem(role, provider, modelId);
  if (problem || !isModelProvider(provider)) {
    throw new Error(problem ?? `Unknown provider: ${provider}.`);
  }
  db.prepare(`
    INSERT INTO model_settings (role, provider, model_id, source, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(role) DO UPDATE SET provider = excluded.provider, model_id = excluded.model_id,
      source = excluded.source, updated_at = excluded.updated_at
  `).run(role, provider, modelId, source, new Date().toISOString());
  const model = { provider, modelId };
  logChange(role, model, source);
  return model;
}

export function clearRoleModel(role: string, source: string): void {
  if (!roleDef(role)) {
    throw new Error(`Unknown model role: ${role}`);
  }
  db.prepare("DELETE FROM model_settings WHERE role = ?").run(role);
  logChange(role, undefined, source);
}

export function modelSettingsLog(limit = 20): Array<{ at: string; role: string; provider: string | null; model_id: string | null; source: string }> {
  return db.prepare("SELECT at, role, provider, model_id, source FROM model_settings_log ORDER BY id DESC LIMIT ?").all(limit) as Array<{
    at: string; role: string; provider: string | null; model_id: string | null; source: string;
  }>;
}

// ---------------------------------------------------------------- price and effort per model (optional)

export type ModelEffort = "low" | "medium" | "high";

export interface ModelOptions {
  /** USD per million tokens. Unset means the cost is unknown, not zero. */
  inputCost?: number;
  outputCost?: number;
  cacheReadCost?: number;
  cacheWriteCost?: number;
  effort?: ModelEffort;
}

interface OptionsRow {
  input_cost: number | null;
  output_cost: number | null;
  cache_read_cost: number | null;
  cache_write_cost: number | null;
  effort: string | null;
}

function toOptions(row: OptionsRow | undefined): ModelOptions {
  if (!row) {
    return {};
  }
  const effort = row.effort === "low" || row.effort === "medium" || row.effort === "high" ? row.effort : undefined;
  return {
    ...(row.input_cost !== null ? { inputCost: row.input_cost } : {}),
    ...(row.output_cost !== null ? { outputCost: row.output_cost } : {}),
    ...(row.cache_read_cost !== null ? { cacheReadCost: row.cache_read_cost } : {}),
    ...(row.cache_write_cost !== null ? { cacheWriteCost: row.cache_write_cost } : {}),
    ...(effort ? { effort } : {}),
  };
}

export function getModelOptions(provider: string, modelId: string): ModelOptions {
  return toOptions(
    db.prepare("SELECT input_cost, output_cost, cache_read_cost, cache_write_cost, effort FROM model_options WHERE provider = ? AND model_id = ?")
      .get(provider, modelId) as OptionsRow | undefined,
  );
}

/** By model id alone, for usage rows that only recorded the id. */
export function getModelOptionsById(modelId: string): ModelOptions {
  return toOptions(
    db.prepare("SELECT input_cost, output_cost, cache_read_cost, cache_write_cost, effort FROM model_options WHERE model_id = ? ORDER BY provider LIMIT 1")
      .get(modelId) as OptionsRow | undefined,
  );
}

export function hasModelPrice(options: ModelOptions): boolean {
  return options.inputCost !== undefined && options.outputCost !== undefined;
}

function upsertOptions(provider: string, modelId: string, change: Partial<Record<keyof OptionsRow, number | string | null>>): void {
  db.prepare("INSERT OR IGNORE INTO model_options (provider, model_id) VALUES (?, ?)").run(provider, modelId);
  for (const [column, value] of Object.entries(change)) {
    db.prepare(`UPDATE model_options SET ${column} = ? WHERE provider = ? AND model_id = ?`).run(value, provider, modelId);
  }
}

export function setModelPrice(
  provider: string,
  modelId: string,
  price: { inputCost: number; outputCost: number; cacheReadCost?: number; cacheWriteCost?: number },
  source = "telegram",
): void {
  upsertOptions(provider, modelId, {
    input_cost: price.inputCost,
    output_cost: price.outputCost,
    cache_read_cost: price.cacheReadCost ?? null,
    cache_write_cost: price.cacheWriteCost ?? null,
  });
  console.log(`Model price: ${provider}/${modelId} in=${price.inputCost} out=${price.outputCost} (${source})`);
}

export function setModelEffort(provider: string, modelId: string, effort: ModelEffort | undefined): void {
  upsertOptions(provider, modelId, { effort: effort ?? null });
  console.log(`Model effort: ${provider}/${modelId} = ${effort ?? "(provider default)"}`);
}

// ---------------------------------------------------------------- one-time seed from the old .env

/**
 * The old .env named models through slots. Read once, on first start, so the
 * roles Vishnu already set keep their model; after that .env model values are
 * ignored. Slot names are only the old format's keys, never a default.
 */
const OLD_SLOT_ENV: Record<string, { provider: LlmProviderId; env: string; pricePrefix: string }> = {
  "openai:strong": { provider: "openai", env: "OPENAI_MODEL_STRONG", pricePrefix: "OPENAI_STRONG" },
  "openai:fast": { provider: "openai", env: "OPENAI_MODEL_FAST", pricePrefix: "OPENAI_FAST" },
  "anthropic:opus": { provider: "anthropic", env: "CLAUDE_OPUS_MODEL", pricePrefix: "CLAUDE_OPUS" },
  "anthropic:sonnet": { provider: "anthropic", env: "CLAUDE_MODEL", pricePrefix: "LLM" },
  "anthropic:haiku": { provider: "anthropic", env: "BACKGROUND_MODEL", pricePrefix: "BACKGROUND" },
  "gemini:flash": { provider: "gemini", env: "GEMINI_MODEL", pricePrefix: "GEMINI" },
  "gemini:pro": { provider: "gemini", env: "GEMINI_PRO_MODEL", pricePrefix: "GEMINI_PRO" },
  "deepseek:flash": { provider: "deepseek", env: "DEEPSEEK_MODEL", pricePrefix: "DEEPSEEK" },
  "deepseek:reasoner": { provider: "deepseek", env: "DEEPSEEK_REASONER_MODEL", pricePrefix: "DEEPSEEK" },
  "kimi:main": { provider: "kimi", env: "KIMI_MODEL", pricePrefix: "KIMI" },
};

export interface SeedEntry {
  role: string;
  provider: ModelProvider;
  modelId: string;
  /** The .env names the value came from (never the values). */
  from: string[];
}

export interface PriceSeed {
  provider: ModelProvider;
  modelId: string;
  inputCost: number;
  outputCost: number;
  cacheReadCost?: number;
  cacheWriteCost?: number;
  from: string[];
}

type Env = Record<string, string | undefined>;

function envValue(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function priceFromEnv(env: Env, prefix: string): Omit<PriceSeed, "provider" | "modelId" | "from"> & { names: string[] } | undefined {
  const read = (suffix: string): number | undefined => {
    const raw = envValue(env, `${prefix}_${suffix}`);
    const value = raw === undefined ? NaN : Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  };
  const inputCost = read("INPUT_COST_PER_MILLION");
  const outputCost = read("OUTPUT_COST_PER_MILLION");
  if (inputCost === undefined || outputCost === undefined) {
    return undefined;
  }
  const cacheReadCost = read("CACHE_READ_COST_PER_MILLION");
  const cacheWriteCost = read("CACHE_CREATION_COST_PER_MILLION");
  const names = ["INPUT_COST_PER_MILLION", "OUTPUT_COST_PER_MILLION", "CACHE_READ_COST_PER_MILLION", "CACHE_CREATION_COST_PER_MILLION"]
    .filter((suffix) => envValue(env, `${prefix}_${suffix}`) !== undefined)
    .map((suffix) => `${prefix}_${suffix}`);
  return {
    inputCost,
    outputCost,
    ...(cacheReadCost !== undefined ? { cacheReadCost } : {}),
    ...(cacheWriteCost !== undefined ? { cacheWriteCost } : {}),
    names,
  };
}

/** A slot from the old format, resolved only when .env itself holds its model id. */
function slotModel(env: Env, slot: string): { provider: LlmProviderId; modelId: string; env: string; pricePrefix: string } | undefined {
  const old = OLD_SLOT_ENV[slot.trim()];
  if (!old) {
    return undefined;
  }
  const modelId = envValue(env, old.env);
  return modelId ? { provider: old.provider, modelId, env: old.env, pricePrefix: old.pricePrefix } : undefined;
}

/** What the first start would seed, from .env alone. Pure: reads only the given env. */
/** Where the old Telegram agent picker kept its slot choices (read once, for the seed). */
export const OLD_AGENT_PICKER_SETTING = "agent_models_v1";

/** The old picker's stored choices: per agent, a primary slot and a list of fallback slots. */
export type OldAgentPicks = Partial<Record<string, { primary?: unknown; fallbacks?: unknown }>>;

function readOldAgentPicks(): OldAgentPicks {
  try {
    const parsed: unknown = JSON.parse(getSetting(OLD_AGENT_PICKER_SETTING) ?? "{}");
    return parsed && typeof parsed === "object" ? (parsed as OldAgentPicks) : {};
  } catch {
    return {};
  }
}

/**
 * What the first start would seed. Per agent the old Telegram pick wins over
 * AGENT_MODELS, as it did before; either way a slot is seeded only when .env
 * holds that slot's model id ("auto" and unset slots stay empty).
 */
export function planEnvSeed(env: Env, picks: OldAgentPicks = {}): { roles: SeedEntry[]; prices: PriceSeed[] } {
  const roles: SeedEntry[] = [];
  const prices = new Map<string, PriceSeed>();
  const used: Array<{ provider: LlmProviderId; modelId: string; pricePrefix: string }> = [];
  const add = (role: string, provider: ModelProvider, modelId: string, from: string[]): void => {
    if (!roles.some((entry) => entry.role === role)) {
      roles.push({ role, provider, modelId, from });
    }
  };
  const chains = new Map<AgentRoleId, { chain: string[]; from: string }>();
  for (const entry of (envValue(env, "AGENT_MODELS") ?? "").split(",")) {
    const [rawAgent, rawSetting] = entry.split("=").map((part) => part?.trim() ?? "");
    if (!rawAgent || !rawSetting || !(AGENT_ROLE_IDS as readonly string[]).includes(rawAgent)) {
      continue;
    }
    chains.set(rawAgent as AgentRoleId, {
      chain: rawSetting.split("@")[0]!.split(">").map((part) => part.trim()),
      from: "AGENT_MODELS",
    });
  }
  for (const agent of AGENT_ROLE_IDS) {
    const pick = picks[agent];
    if (pick && typeof pick === "object") {
      const primary = typeof pick.primary === "string" ? pick.primary : "";
      const fallbacks = Array.isArray(pick.fallbacks) ? pick.fallbacks.filter((key): key is string => typeof key === "string") : [];
      chains.set(agent, { chain: [primary, ...fallbacks], from: "Telegram picker" });
    }
  }
  for (const [agent, { chain, from }] of chains) {
    const primary = chain[0] ? slotModel(env, chain[0]) : undefined;
    if (primary) {
      add(agentPrimaryRole(agent), primary.provider, primary.modelId, [from, primary.env]);
      used.push(primary);
    }
    const fallback = chain[1] ? slotModel(env, chain[1]) : undefined;
    if (fallback) {
      add(agentFallbackRole(agent), fallback.provider, fallback.modelId, [from, fallback.env]);
      used.push(fallback);
    }
  }
  const checker = envValue(env, "CHECKER_MODEL");
  const checkerModel = checker ? slotModel(env, checker) : undefined;
  if (checkerModel) {
    add(CHECKER_PRIMARY_ROLE, checkerModel.provider, checkerModel.modelId, ["CHECKER_MODEL", checkerModel.env]);
    used.push(checkerModel);
  }
  const search = slotModel(env, "gemini:flash");
  if (search) {
    add(WEB_SEARCH_ROLE, search.provider, search.modelId, [search.env]);
    used.push(search);
  }
  const local = envValue(env, "LOCAL_MODEL_NAME");
  if (local) {
    add(LOCAL_ROLE, "ollama", local, ["LOCAL_MODEL_NAME"]);
  }
  for (const model of used) {
    const key = `${model.provider}/${model.modelId}`;
    const price = prices.has(key) ? undefined : priceFromEnv(env, model.pricePrefix);
    if (price) {
      const { names, ...rest } = price;
      prices.set(key, { provider: model.provider, modelId: model.modelId, ...rest, from: names });
    }
  }
  return { roles, prices: [...prices.values()] };
}

/**
 * The first start only: seeds the roles .env already set, then marks it done so
 * .env model values are never read again. Later starts change nothing.
 */
export function seedModelSettingsFromEnv(env: Env = process.env): { already: boolean; roles: SeedEntry[]; prices: PriceSeed[] } {
  seedChecked = true;
  if (getSetting(MODEL_SETTINGS_SEED_MARKER)) {
    return { already: true, roles: [], prices: [] };
  }
  const plan = planEnvSeed(env, readOldAgentPicks());
  const existing = new Set(
    (db.prepare("SELECT role FROM model_settings").all() as Array<{ role: string }>).map((row) => row.role),
  );
  const roles = plan.roles.filter((entry) => {
    if (existing.has(entry.role)) {
      return false;
    }
    const problem = roleModelProblem(entry.role, entry.provider, entry.modelId);
    if (problem) {
      console.log(`Model settings: not seeding ${entry.role} from ${entry.from.join(" + ")}: ${problem}`);
    }
    return problem === undefined;
  });
  for (const entry of roles) {
    setRoleModel(entry.role, entry.provider, entry.modelId, "env_seed");
  }
  for (const price of plan.prices) {
    if (hasModelPrice(getModelOptions(price.provider, price.modelId))) {
      continue;
    }
    setModelPrice(price.provider, price.modelId, price, "env_seed");
  }
  setSetting(MODEL_SETTINGS_SEED_MARKER, new Date().toISOString());
  console.log(
    `Model settings: first start seeded ${roles.length} role(s) from .env${roles.length > 0 ? `: ${roles.map((entry) => `${entry.role} (${entry.from.join("+")})`).join(", ")}` : ""}.`,
  );
  return { already: false, roles, prices: plan.prices };
}

/** Tests: an empty table, seeded or not as asked. */
export function resetModelSettingsForTests(options: { seeded: boolean }): void {
  assertTestSeam("resetModelSettingsForTests");
  db.exec("DELETE FROM model_settings; DELETE FROM model_settings_log; DELETE FROM model_options;");
  if (options.seeded) {
    setSetting(MODEL_SETTINGS_SEED_MARKER, "test");
    seedChecked = true;
  } else {
    deleteSetting(MODEL_SETTINGS_SEED_MARKER);
    seedChecked = false;
  }
}
