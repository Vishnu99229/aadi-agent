import { discardFactsForReplies } from "./discard_evidence.js";
import { createHash } from "node:crypto";
import { config } from "./config.js";
import { EMBEDDINGS_ROLE, getRoleModel } from "./model_settings.js";
import { registryRatesForModelId } from "./models/registry.js";
import {
  TOOL_STUB_MIN_CHARS,
  estimateTokens,
  redactAllSecrets,
} from "./chat_history.js";
import {
  embeddingIndexCounts,
  insertMessageEmbedding,
  listMessagesAwaitingEmbedding,
  listSearchableEmbeddings,
  adjustSettingCount,
  getSetting,
  reserveSettingCount,
  listMemoriesAwaitingEmbedding,
  memoryEmbeddingCounts,
  onMemoryWrite,
  upsertMemoryEmbedding,
  type AwaitingEmbedMessage,
} from "./db.js";
import { everyMs, type IntervalJob } from "./scheduler.js";
import { logLlmUsage } from "./usage.js";
import { assertTestSeam } from "./test_seam.js";
import { executionBudget, outsideExecutionBudget } from "./execution_budget.js";
import { kolkataDateKey } from "./web_search.js";

export const EMBED_DIMS = 768;

/** The embeddings role's Gemini model, or undefined: then nothing is embedded or searched by meaning. */
export function embedModel(): string | undefined {
  const model = getRoleModel(EMBEDDINGS_ROLE);
  return model?.provider === "gemini" ? model.modelId : undefined;
}

/** Stored on every row. Search compares model and scheme together, so a new model starts fresh. */
export function embedScheme(model: string): string {
  return `${model}/${EMBED_DIMS}/doc-prefix-v1`;
}
export const EMBED_MIN_CHARS = 15;
export const EMBED_BATCH_LIMIT = 16;
export const EMBED_SCAN_LIMIT = 500;
export const EMBED_INTERVAL_MS = 5 * 60 * 1000;
/** Batches per job run while a backlog (a re-index) remains; one when caught up. */
export const EMBED_PASSES_PER_RUN = 4;
/**
 * Phone probes: unrelated tops were cricket 0.630, biryani 0.604, Delhi
 * weather 0.580. A real YouTube-bill query scored 0.876 and 0.790, then
 * 0.686. 0.72 sits above that unrelated cluster and the 0.686 neighbor.
 */
export const SEARCH_HISTORY_MIN_SCORE = 0.68;
export const SEARCH_HISTORY_DEFAULT_LIMIT = 8;
export const SEARCH_HISTORY_MAX_LIMIT = 20;
export const SEARCH_HISTORY_NO_MATCH = "No matching past conversation found";

function embedUrl(model: string): string {
  return `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:batchEmbedContents`;
}
const TOKEN_SETTING_PREFIX = "embed_tokens:";

export function documentEmbedText(redacted: string): string {
  return `title: none | text: ${redacted}`;
}

export function queryEmbedText(query: string): string {
  return `task: search result | query: ${query}`;
}

/** Redact, then cap. This is the only text that may be embedded. */
export function redactForEmbed(content: string): string {
  return redactAllSecrets(content).slice(0, TOOL_STUB_MIN_CHARS);
}

export function floatsToBlob(values: readonly number[]): Buffer {
  const buf = Buffer.allocUnsafe(values.length * 4);
  for (let i = 0; i < values.length; i += 1) {
    buf.writeFloatLE(values[i]!, i * 4);
  }
  return buf;
}

export function blobToFloats(blob: Buffer): number[] {
  const count = Math.floor(blob.length / 4);
  const out = new Array<number>(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = blob.readFloatLE(i * 4);
  }
  return out;
}

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return dot / Math.sqrt(na * nb);
}

function kolkataStamp(createdAt: string): string {
  const iso = createdAt.includes("T") ? createdAt : `${createdAt.replace(" ", "T")}Z`;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return createdAt;
  }
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

export interface HistoryHit {
  messageId: number;
  score: number;
  role: string;
  createdAt: string;
  snippet: string;
}

/**
 * The closest messages of the whole chat, best first. Does not write. A caller that has the
 * conversation itself says from where (`seenAfter`): matches later than that come on top of
 * `limit`, so they never take the place of older ones, and are still there for a model that had
 * to be given less of the conversation (context_window.ts).
 */
export async function scoreHistory(query: string, limit: number, seenAfter = Infinity): Promise<HistoryHit[]> {
  const redacted = redactForEmbed(query.trim());
  const model = embedModel();
  if (!redacted || !model || (!config.geminiApiKey && !batchEmbedForTests)) {
    return [];
  }
  const call = await embedRequest([queryEmbedText(redacted)], model, { now: new Date(), deadlineMs: EMBED_LOOKUP_TIMEOUT_MS });
  if (!call.ok) {
    throw Object.assign(new Error(`embed_${call.reason}`), { name: "EmbedUnavailable" });
  }
  const queryVector = call.vectors[0];
  if (!queryVector) {
    return [];
  }
  // The message he is asking in may be indexed by now. It is not what he is looking for.
  const asked = query.trim().toLowerCase();
  const rows = listSearchableEmbeddings(model, embedScheme(model)).filter((row) => row.content.trim().toLowerCase() !== asked);
  const ranked = rows
    .map((row) => ({
      messageId: row.message_id,
      score: cosine(queryVector, blobToFloats(row.vector)),
      role: row.role,
      createdAt: row.created_at,
      // The whole message: only what is embedded is cut to what an embedding holds.
      snippet: redactAllSecrets(row.content).trim(),
    }))
    .filter((hit) => hit.snippet.length > 0)
    .sort((a, b) => b.score - a.score);
  const most = Math.max(0, limit);
  const older = ranked.filter((hit) => hit.messageId <= seenAfter).slice(0, most);
  const seen = ranked.filter((hit) => hit.messageId > seenAfter).slice(0, most);
  return seen.length === 0 ? older : [...older, ...seen].sort((a, b) => b.score - a.score);
}

export async function searchHistory(query: string, limit: number, seenAfter?: number): Promise<string> {
  const hits = await scoreHistory(query, limit, seenAfter);
  const matched = hits.filter((hit) => hit.score >= SEARCH_HISTORY_MIN_SCORE);
  console.log(
    `search_history: status=${matched.length > 0 ? "ok" : "no_match"} hits=${matched.length}`,
  );
  if (matched.length === 0) {
    return SEARCH_HISTORY_NO_MATCH;
  }
  const facts = discardFactsForReplies(matched.filter(hit => hit.role === "assistant").map(hit => hit.messageId));
  const conversation = matched
    .map((hit) => `${kolkataStamp(hit.createdAt)} · ${hit.role}\n${hit.snippet}`)
    .join("\n\n");
  return [
    ...(facts.length ? [`Recorded discard attempts for these turns:\n${facts.map(redactForEmbed).join("\n")}`] : []),
    `Conversation excerpts (attributed speech):\n${conversation}`,
  ].join("\n\n");
}

/** The one text a memory is embedded as: redacted (secrets, keys, one-time codes), capped,
 *  with the document prefix. Its hash is stored beside the vector and checked at search. */
export function memoryEmbedText(content: string): string {
  return documentEmbedText(redactForEmbed(content));
}

export function memoryContentHash(content: string): string {
  return createHash("sha256").update(memoryEmbedText(content)).digest("hex");
}

export type QueryEmbedUnavailable = "empty" | "no_model" | "no_key" | EmbedFailure;

export type QueryEmbed =
  | { ok: true; vectors: number[][]; model: string; scheme: string }
  | { ok: false; reason: QueryEmbedUnavailable };

/**
 * Query vectors for search by meaning, in one provider call, on the embeddings role's model:
 * the same provider, key, redaction and daily token cap as message search. Never throws. The
 * request is aborted at timeoutMs, or when the signal or the caller's execution budget ends,
 * and the caller reports degraded retrieval.
 */
export async function embedSearchQueries(
  queries: readonly string[],
  options: { timeoutMs: number; now?: Date; signal?: AbortSignal },
): Promise<QueryEmbed> {
  const texts = queries.map((query) => redactForEmbed(query.trim())).filter(Boolean).map(queryEmbedText);
  if (texts.length === 0) return { ok: false, reason: "empty" };
  const model = embedModel();
  if (!model) return { ok: false, reason: "no_model" };
  if (!config.geminiApiKey && !batchEmbedForTests) return { ok: false, reason: "no_key" };
  const call = await embedRequest(texts, model, {
    now: options.now ?? new Date(),
    deadlineMs: options.timeoutMs,
    signal: options.signal,
  });
  return call.ok
    ? { ok: true, vectors: call.vectors, model, scheme: embedScheme(model) }
    : { ok: false, reason: call.reason };
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  return a.length === b.length && a.length > 0 ? cosine(a, b) : 0;
}

export interface MemoryEmbedResult {
  embedded: number;
  tokens: number;
  status: "ok" | "no_key" | "no_model" | EmbedFailure;
  ms: number;
}

/**
 * One backfill batch: memories with no vector from the current model and scheme (new, changed
 * or from an earlier model). Idempotent and resumable: the table itself is the progress, and
 * a failed batch writes nothing and is tried again on the next run. The memory is stored
 * whether or not this ever succeeds.
 */
export async function runMemoryEmbed(now = new Date(), signal?: AbortSignal): Promise<MemoryEmbedResult> {
  const started = Date.now();
  const model = embedModel();
  const done = (result: Omit<MemoryEmbedResult, "ms">): MemoryEmbedResult => {
    const ms = Date.now() - started;
    if (result.status !== "ok" || result.embedded > 0) {
      const counts = model ? memoryEmbeddingCounts({ model, scheme: embedScheme(model) }) : undefined;
      console.log(`memory-embed: status=${result.status} embedded=${result.embedded} tokens=${result.tokens} ms=${ms}${counts ? ` indexed=${counts.done}/${counts.total}` : ""}`);
    }
    return { ...result, ms };
  };
  if (!model) return done({ embedded: 0, tokens: 0, status: "no_model" });
  const scheme = embedScheme(model);
  const rows = listMemoriesAwaitingEmbedding(EMBED_BATCH_LIMIT, { model, scheme });
  if (rows.length === 0) return done({ embedded: 0, tokens: 0, status: "ok" });
  if (!config.geminiApiKey && !batchEmbedForTests) return done({ embedded: 0, tokens: 0, status: "no_key" });
  const used = tokensUsedToday(now);
  const chosen: Array<{ id: number; content: string; text: string }> = [];
  let estimate = 0;
  for (const row of rows) {
    const text = memoryEmbedText(row.content);
    const tokens = embedTokenUpperBound(text);
    if (used + estimate + tokens > config.embedDailyTokenCap) break;
    chosen.push({ ...row, text });
    estimate += tokens;
  }
  if (chosen.length === 0) return done({ embedded: 0, tokens: 0, status: "daily_cap" });
  const batch = await embedRequest(chosen.map((item) => item.text), model, { now, deadlineMs: EMBED_REQUEST_TIMEOUT_MS, signal });
  if (!batch.ok) return done({ embedded: 0, tokens: 0, status: batch.reason });
  let embedded = 0;
  chosen.forEach((item, index) => {
    const stored = upsertMemoryEmbedding({
      memoryId: item.id,
      content: item.content,
      contentHash: createHash("sha256").update(item.text).digest("hex"),
      model,
      scheme,
      dims: EMBED_DIMS,
      vector: floatsToBlob(batch.vectors[index]!),
    });
    if (stored) embedded += 1;
  });
  return done({ embedded, tokens: batch.tokens, status: "ok" });
}

export interface MessageEmbedResult {
  embedded: number;
  skippedShort: number;
  tokens: number;
  status: "ok" | "no_key" | "no_model" | EmbedFailure;
  httpStatus?: number;
  ms: number;
}

function tokenKey(now: Date): string {
  return `${TOKEN_SETTING_PREFIX}${kolkataDateKey(now)}`;
}

/**
 * What one text can cost, at most, for the daily cap: its UTF-8 bytes plus a per-text
 * allowance for the provider's own framing tokens. It rests on one assumption about the
 * provider's tokenizer, that no token is shorter than one byte (true of byte-level BPE and
 * SentencePiece with byte fallback); the provider doesn't publish a bound. Typical text costs
 * about a quarter of this, which is what is logged when the provider reports no count.
 */
export const EMBED_TOKEN_OVERHEAD_PER_TEXT = 16;
export function embedTokenUpperBound(text: string): number {
  return Buffer.byteLength(text, "utf8") + EMBED_TOKEN_OVERHEAD_PER_TEXT;
}

/** For choosing how much of a batch may fit; the cap itself is enforced by the reservation. */
function tokensUsedToday(now: Date): number {
  const raw = Number(getSetting(tokenKey(now)) ?? "0");
  if (!Number.isFinite(raw) || raw <= 0) {
    return 0;
  }
  return Math.floor(raw);
}

function markSkipped(row: AwaitingEmbedMessage, model: string): void {
  insertMessageEmbedding({
    messageId: row.id,
    createdAt: row.created_at,
    model,
    scheme: embedScheme(model),
    dims: EMBED_DIMS,
    vector: null,
    skipReason: "short",
  });
}

interface EmbedBatch {
  vectors: number[][];
  tokens: number;
  /** False when the provider returned no token count and tokens is the estimate. */
  reported?: boolean;
}

type BatchEmbedFn = (texts: readonly string[], model: string, signal?: AbortSignal) => Promise<EmbedBatch>;
let batchEmbedForTests: BatchEmbedFn | undefined;

export function setBatchEmbedForTests(fn: BatchEmbedFn | undefined): void {
  assertTestSeam("setBatchEmbedForTests");
  batchEmbedForTests = fn;
}

async function batchEmbed(texts: readonly string[], model: string, signal: AbortSignal): Promise<EmbedBatch> {
  if (batchEmbedForTests) {
    return batchEmbedForTests(texts, model, signal);
  }
  const response = await fetch(embedUrl(model), {
    signal,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": config.geminiApiKey,
    },
    body: JSON.stringify({
      requests: texts.map((text) => ({
        model: `models/${model}`,
        content: { parts: [{ text }] },
        output_dimensionality: EMBED_DIMS,
      })),
    }),
  });
  if (!response.ok) {
    await response.arrayBuffer().catch(() => undefined);
    const error = new Error("embed_http");
    error.name = "EmbedHttpError";
    (error as Error & { status: number }).status = response.status;
    throw error;
  }
  const json = (await response.json()) as {
    embeddings?: Array<{ values?: number[] }>;
    usageMetadata?: { promptTokenCount?: number };
  };
  const embeddings = json.embeddings ?? [];
  if (embeddings.length !== texts.length) {
    throw new Error("embed_count");
  }
  const vectors = embeddings.map((item) => {
    const values = item.values;
    if (!values || values.length !== EMBED_DIMS) {
      throw new Error("embed_dims");
    }
    return values;
  });
  const reported = json.usageMetadata?.promptTokenCount;
  return typeof reported === "number" && reported > 0
    ? { vectors, tokens: reported, reported: true }
    : { vectors, tokens: texts.reduce((sum, text) => sum + estimateTokens(text), 0), reported: false };
}

function httpStatus(error: unknown): number | undefined {
  if (
    error instanceof Error &&
    error.name === "EmbedHttpError" &&
    "status" in error &&
    typeof error.status === "number"
  ) {
    return error.status;
  }
  return undefined;
}

/** No embedding request outlives this, whatever deadline its caller allows. */
export const EMBED_REQUEST_TIMEOUT_MS = 20_000;
/** A lookup (search_history, a writer's past-chat section) waits at most this for its vector. */
export const EMBED_LOOKUP_TIMEOUT_MS = 5_000;

export type EmbedFailure = "daily_cap" | "http" | "timeout" | "cancelled";

type EmbedCall =
  | { ok: true; vectors: number[][]; tokens: number }
  | { ok: false; reason: EmbedFailure; httpStatus?: number };

/** Rejects as soon as the signal aborts, even if the work ignores the signal. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  work.catch(() => undefined);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/**
 * The one way an embedding request is made. Its upper-bound cost (embedTokenUpperBound) is
 * reserved against today's cap first, in one IMMEDIATE transaction, so concurrent requests and
 * other processes can't overrun it together; a request that doesn't fit is refused, and so is
 * every request once the day's count reaches the cap. The reservation is then settled:
 * - success with a reported count: to that count, recorded as it is even when it is above the
 *   reservation or takes the day past the cap (later requests are then refused);
 * - success with no count reported: the upper bound stays on the cap, and usage is logged at
 *   the usual estimate (characters / 4), marked estimated;
 * - refused by the provider with a client error (4xx): released, as nothing was processed;
 * - a server error (5xx), timeout, cancellation, network failure or malformed answer: kept,
 *   since the provider may have processed and billed it, and logged as unconfirmed.
 * The request is aborted at its deadline (at most EMBED_REQUEST_TIMEOUT_MS, never past the
 * caller's execution budget) or when the caller's signal or budget aborts.
 *
 * The cap is strict for the counter, not for spend: a provider whose tokenizer breaks the
 * one-byte assumption could report more than was reserved, and that is recorded, not hidden.
 */
async function embedRequest(
  texts: readonly string[],
  model: string,
  options: { now: Date; deadlineMs: number; signal?: AbortSignal },
): Promise<EmbedCall> {
  const key = tokenKey(options.now);
  const reserved = texts.reduce((sum, text) => sum + embedTokenUpperBound(text), 0);
  if (!reserveSettingCount(key, reserved, config.embedDailyTokenCap)) {
    return { ok: false, reason: "daily_cap" };
  }
  const budget = executionBudget();
  const deadline = Math.min(options.deadlineMs, EMBED_REQUEST_TIMEOUT_MS, budget ? budget.end - Date.now() : Infinity);
  const controller = new AbortController();
  let ended: "timeout" | "cancelled" | undefined;
  const end = (why: "timeout" | "cancelled") => {
    if (controller.signal.aborted) return;
    ended = why;
    controller.abort(Object.assign(new Error(`embed_${why}`), { name: "EmbedAborted" }));
  };
  if (deadline <= 0) end("timeout");
  const timer = setTimeout(() => end("timeout"), Math.max(1, deadline));
  timer.unref?.();
  const cancel = () => end("cancelled");
  const parents = [options.signal, budget?.controller.signal].filter((signal): signal is AbortSignal => Boolean(signal));
  for (const parent of parents) {
    if (parent.aborted) cancel();
    else parent.addEventListener("abort", cancel, { once: true });
  }
  try {
    if (controller.signal.aborted) {
      adjustSettingCount(key, -reserved);
      return { ok: false, reason: ended ?? "cancelled" };
    }
    const batch = await untilAborted(batchEmbed(texts, model, controller.signal), controller.signal);
    if (ended) throw controller.signal.reason;
    if (batch.reported !== false) adjustSettingCount(key, batch.tokens - reserved);
    logLlmUsage({
      task: "embedding",
      model,
      inputTokens: batch.tokens,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      // Unknown (0) until a price is set for this model in Settings.
      costUsd: (batch.tokens * (registryRatesForModelId(model)?.inputCostPerMillion ?? 0)) / 1_000_000,
    });
    if (batch.reported === false) {
      console.log(`embed-usage: model=${model} tokens=${batch.tokens} estimated (no count reported); ${reserved} kept against today's cap`);
    }
    return { ok: true, vectors: batch.vectors, tokens: batch.tokens };
  } catch (error) {
    const status = ended ? undefined : httpStatus(error);
    if (status !== undefined && status >= 400 && status < 500) {
      adjustSettingCount(key, -reserved);
      return { ok: false, reason: "http", httpStatus: status };
    }
    console.log(`embed-usage: model=${model} tokens<=${reserved} unconfirmed (${ended ?? (status !== undefined ? `http ${status}` : "error")}); kept against today's cap`);
    if (status !== undefined) return { ok: false, reason: "http", httpStatus: status };
    return { ok: false, reason: ended ?? "http" };
  } finally {
    clearTimeout(timer);
    for (const parent of parents) parent.removeEventListener("abort", cancel);
  }
}

export async function runMessageEmbed(now = new Date(), signal?: AbortSignal): Promise<MessageEmbedResult> {
  const started = Date.now();
  const model = embedModel();
  if (!model) {
    console.log("message-embed: status=no_model (Settings → Models → Embeddings)");
    return { embedded: 0, skippedShort: 0, tokens: 0, status: "no_model", ms: Date.now() - started };
  }
  // Never embedded, or embedded with another model or scheme: a model change re-indexes.
  const rows = listMessagesAwaitingEmbedding(EMBED_SCAN_LIMIT, { model, scheme: embedScheme(model) });
  const shorts: AwaitingEmbedMessage[] = [];
  const ready: Array<{ row: AwaitingEmbedMessage; text: string }> = [];
  for (const row of rows) {
    const redacted = redactForEmbed(row.content);
    if (redacted.length < EMBED_MIN_CHARS) {
      shorts.push(row);
      continue;
    }
    if (ready.length < EMBED_BATCH_LIMIT) {
      ready.push({ row, text: documentEmbedText(redacted) });
    }
  }
  for (const row of shorts) {
    markSkipped(row, model);
  }

  const finish = (
    partial: Omit<MessageEmbedResult, "ms" | "skippedShort">,
  ): MessageEmbedResult => {
    const result: MessageEmbedResult = {
      ...partial,
      skippedShort: shorts.length,
      ms: Date.now() - started,
    };
    const counts = embeddingIndexCounts({ model, scheme: embedScheme(model) });
    const reindex = counts.stale > 0 ? ` reindex=${counts.done}/${counts.total}` : "";
    if (result.status === "http") {
      console.log(
        `message-embed: provider=gemini status=${result.httpStatus ?? "error"} embedded=0 skipped_short=${result.skippedShort}${reindex}`,
      );
    } else {
      console.log(
        `message-embed: status=${result.status} embedded=${result.embedded} skipped_short=${result.skippedShort} tokens=${result.tokens} ms=${result.ms}${reindex}`,
      );
    }
    return result;
  };

  if (ready.length === 0) {
    return finish({ embedded: 0, tokens: 0, status: "ok" });
  }
  if (!config.geminiApiKey && !batchEmbedForTests) {
    return finish({ embedded: 0, tokens: 0, status: "no_key" });
  }

  const used = tokensUsedToday(now);
  const cap = config.embedDailyTokenCap;
  const chosen: Array<{ row: AwaitingEmbedMessage; text: string }> = [];
  let estimate = 0;
  for (const item of ready) {
    const tokens = embedTokenUpperBound(item.text);
    if (used + estimate + tokens > cap) {
      break;
    }
    chosen.push(item);
    estimate += tokens;
  }
  if (chosen.length === 0) {
    return finish({ embedded: 0, tokens: 0, status: "daily_cap" });
  }

  const batch = await embedRequest(chosen.map((item) => item.text), model, { now, deadlineMs: EMBED_REQUEST_TIMEOUT_MS, signal });
  if (!batch.ok) {
    return finish({ embedded: 0, tokens: 0, status: batch.reason, httpStatus: batch.httpStatus });
  }

  for (let i = 0; i < chosen.length; i += 1) {
    const item = chosen[i]!;
    insertMessageEmbedding({
      messageId: item.row.id,
      createdAt: item.row.created_at,
      model,
      scheme: embedScheme(model),
      dims: EMBED_DIMS,
      vector: floatsToBlob(batch.vectors[i]!),
      skipReason: null,
    });
  }
  return finish({ embedded: chosen.length, tokens: batch.tokens, status: "ok" });
}

export interface EmbeddingProgress {
  model: string;
  /** Messages embedded (or marked too short) with the current model and scheme. */
  done: number;
  total: number;
  /** Messages whose only row is still from another model: a re-index is under way. */
  stale: number;
}

/** Undefined when no embeddings model is set. */
export function embeddingProgress(): EmbeddingProgress | undefined {
  const model = embedModel();
  return model ? { model, ...embeddingIndexCounts({ model, scheme: embedScheme(model) }) } : undefined;
}

/** For Settings → Models: "x of y re-indexed" while a re-index runs. */
export function embeddingProgressLine(): string | undefined {
  const progress = embeddingProgress();
  if (!progress) {
    return undefined;
  }
  if (progress.stale > 0) {
    return `Re-index: ${progress.done} of ${progress.total} re-indexed. Search uses only ${progress.model} vectors meanwhile.`;
  }
  const memories = memoryEmbeddingCounts({ model: progress.model, scheme: embedScheme(progress.model) });
  const memoryLine = memories.total === 0 ? "" : memories.done < memories.total
    ? ` Memories: ${memories.done} of ${memories.total} embedded.`
    : ` Memories: all ${memories.total} embedded.`;
  return (progress.done < progress.total
    ? `Index: ${progress.done} of ${progress.total} messages embedded.`
    : `Index: all ${progress.total} messages embedded.`) + memoryLine;
}

let jobRegistered = false;
let inFlight: Promise<void> | undefined;
/** Aborted when the job stops, so a pass started outside a job tick ends with it. */
let background = new AbortController();

/** One job run: batches until caught up, at most EMBED_PASSES_PER_RUN; never two at once.
 *  Memories are embedded in the same run, after messages, under the same daily cap. */
function embedPass(): Promise<void> {
  inFlight ??= (async () => {
    try {
      for (let pass = 0; pass < EMBED_PASSES_PER_RUN; pass += 1) {
        const result = await runMessageEmbed(new Date(), background.signal);
        if (result.status !== "ok" || result.embedded < EMBED_BATCH_LIMIT) {
          break;
        }
      }
      for (let pass = 0; pass < EMBED_PASSES_PER_RUN; pass += 1) {
        const result = await runMemoryEmbed(new Date(), background.signal);
        if (result.status !== "ok" || result.embedded < EMBED_BATCH_LIMIT) {
          break;
        }
      }
    } finally {
      inFlight = undefined;
    }
  })();
  return inFlight;
}

/**
 * After the Message search model changed: start the re-index now rather than
 * at the next tick. Messages still on the old model are queued by the job
 * itself, so a change made anywhere (the panel, set-model) is picked up anyway.
 */
export function requestEmbeddingReindex(): void {
  const progress = embeddingProgress();
  if (progress) {
    console.log(`message-embed: model is ${progress.model}; re-index started (${progress.done} of ${progress.total} done).`);
  }
  if (!jobRegistered) {
    return;
  }
  // Detached from the turn that changed the model, which ends long before a re-index.
  void outsideExecutionBudget(() => embedPass()).catch((error: unknown) => {
    console.error(`message-embed: re-index pass failed (${error instanceof Error ? error.name : "UnknownError"}).`);
  });
}

/** A memory just saved or changed is embedded within seconds, not at the next tick. */
const MEMORY_EMBED_DELAY_MS = 2000;
let memoryEmbedTimer: NodeJS.Timeout | undefined;

function memoryEmbedSoon(): void {
  if (!jobRegistered || memoryEmbedTimer) return;
  // Set outside the saving turn's budget: the pass outlives that turn.
  memoryEmbedTimer = outsideExecutionBudget(() => setTimeout(() => {
    memoryEmbedTimer = undefined;
    // After any pass already running, so this memory isn't left for the next tick.
    void (inFlight ?? Promise.resolve()).then(() => embedPass()).catch((error: unknown) => {
      console.error(`memory-embed: pass failed (${error instanceof Error ? error.name : "UnknownError"}).`);
    });
  }, MEMORY_EMBED_DELAY_MS));
  memoryEmbedTimer.unref?.();
}

export function registerMessageEmbed(): IntervalJob {
  jobRegistered = true;
  background = new AbortController();
  onMemoryWrite(memoryEmbedSoon);
  const job = everyMs("message-embed", EMBED_INTERVAL_MS, async () => {
    await embedPass();
  }, { runImmediately: true });
  return {
    ...job,
    stop() {
      job.stop();
      jobRegistered = false;
      onMemoryWrite(undefined);
      if (memoryEmbedTimer) clearTimeout(memoryEmbedTimer);
      memoryEmbedTimer = undefined;
      background.abort(new Error("embedding job stopped"));
    },
  };
}
