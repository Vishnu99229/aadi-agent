/**
 * Retrieval of saved memories by meaning. SQLite stays the store: each memory's vector sits in
 * memory_embeddings beside the model and scheme that made it and a hash of the exact text that
 * was embedded, and similarity is computed here. There is no word-overlap fallback: when the
 * query can't be embedded, callers get "unavailable" with the most recent memories and must
 * say that retrieval is degraded.
 *
 * Thresholds are starting points, not calibrated on memories: message search on the same model
 * scores related text near 0.70 and above and unrelated text 0.58–0.63. Memories are single
 * sentences and score a little lower than long messages for the same topic, so the floors sit
 * just under the message-search floor. Tune from live use.
 */
import {
  blobToFloats,
  cosineSimilarity,
  EMBED_DIMS,
  embedSearchQueries,
  memoryContentHash,
  type QueryEmbedUnavailable,
} from "./embeddings.js";
import {
  listRecentMemories,
  listSearchableMemories,
  listUnindexedMemories,
  type MemoryRecord,
  type SearchableMemory,
} from "./db.js";
import { OWNER_NAME } from "./profile.js";

/** Shown to Aadi each turn without being asked for: a stricter floor. */
export const MEMORY_CONTEXT_MIN_SCORE = 0.65;
/** When Aadi searches, or code looks for a fact a new one may update: a looser floor. */
export const MEMORY_SEARCH_MIN_SCORE = 0.6;
/** Recency only reorders similar matches: at most this much is added, never enough to pass a floor. */
export const MEMORY_RECENCY_WEIGHT = 0.03;
const RECENCY_HALF_LIFE_DAYS = 60;
/** Vectors compared per query, newest first: about 3 KB each, so about 15 MB at the cap. */
export const MEMORY_SCAN_LIMIT = 5000;
/** A turn waits at most this long for its query vectors; the request is aborted then. */
export const MEMORY_QUERY_TIMEOUT_MS = 7_000;
const UNINDEXED_SHOWN = 5;

export interface MemoryHit {
  memory: MemoryRecord;
  similarity: number;
  score: number;
}

export type MemoryRetrieval =
  | { status: "ok"; hits: MemoryHit[]; unindexed: MemoryRecord[] }
  | { status: "unavailable"; reason: QueryEmbedUnavailable; recent: MemoryRecord[] };

const UNAVAILABLE_REASON: Record<QueryEmbedUnavailable, string> = {
  empty: "nothing to search for",
  no_model: "no Message and memory search model is set",
  no_key: "the search model's key is missing",
  daily_cap: "today's embedding limit is used up",
  http: "the search model didn't answer",
  timeout: "the search model was too slow",
  cancelled: "the request was cancelled",
};

export function unavailableReason(reason: QueryEmbedUnavailable): string {
  return UNAVAILABLE_REASON[reason];
}

function recencyBonus(updatedAt: string, now: Date): number {
  const stamp = Date.parse(`${updatedAt.replace(" ", "T")}Z`);
  if (!Number.isFinite(stamp)) return 0;
  const days = Math.max(0, (now.getTime() - stamp) / 86_400_000);
  return MEMORY_RECENCY_WEIGHT * 0.5 ** (days / RECENCY_HALF_LIFE_DAYS);
}

/**
 * Rank stored vectors against query vectors. A row counts only when its vector was made from
 * the memory's current text (the hash) at the expected size; each memory takes its best
 * similarity across the queries. The floor applies to similarity alone.
 */
export function rankMemoryHits(
  queries: readonly (readonly number[])[],
  rows: readonly SearchableMemory[],
  options: { minScore: number; limit: number; now?: Date },
): MemoryHit[] {
  const now = options.now ?? new Date();
  const hits: MemoryHit[] = [];
  for (const row of rows) {
    if (row.dims !== EMBED_DIMS || row.vector.length !== EMBED_DIMS * 4) continue;
    if (row.content_hash !== memoryContentHash(row.content)) continue;
    const vector = blobToFloats(row.vector);
    let similarity = 0;
    for (const query of queries) {
      similarity = Math.max(similarity, cosineSimilarity(query, vector));
    }
    if (similarity < options.minScore) continue;
    const { content_hash: _hash, dims: _dims, vector: _vector, ...memory } = row;
    hits.push({ memory, similarity, score: similarity + recencyBonus(row.updated_at, now) });
  }
  return hits
    .sort((left, right) => right.score - left.score || right.memory.id - left.memory.id)
    .slice(0, options.limit);
}

/** Memories for a set of queries, best first; never throws, never ranks by words. */
export async function retrieveMemories(
  queries: readonly string[],
  options: { limit: number; minScore: number; now?: Date; timeoutMs?: number; signal?: AbortSignal },
): Promise<MemoryRetrieval> {
  const embedded = await embedSearchQueries(queries, {
    timeoutMs: options.timeoutMs ?? MEMORY_QUERY_TIMEOUT_MS,
    now: options.now,
    signal: options.signal,
  });
  if (!embedded.ok) {
    return { status: "unavailable", reason: embedded.reason, recent: listRecentMemories(options.limit) };
  }
  const current = { model: embedded.model, scheme: embedded.scheme };
  const rows = listSearchableMemories(current.model, current.scheme, MEMORY_SCAN_LIMIT);
  return {
    status: "ok",
    hits: rankMemoryHits(embedded.vectors, rows, options),
    unindexed: listUnindexedMemories(current, UNINDEXED_SHOWN),
  };
}

export interface ConversationTurn {
  role: string;
  content: string;
}

/**
 * The queries for one turn: his message alone, and his message after the last few turns, so
 * a reference ("there", "him", "that deal") is searched with what it refers to. No words are
 * picked out; the model resolves nothing here.
 */
export function memoryQueries(userText: string, recent: readonly ConversationTurn[]): string[] {
  const message = userText.trim();
  if (!message) return [];
  const context = recent
    .filter((turn) => (turn.role === "user" || turn.role === "assistant") && turn.content.trim())
    .slice(-4)
    .map((turn) => `${turn.role === "user" ? OWNER_NAME : "Aadi"}: ${turn.content.trim().slice(0, 400)}`);
  return context.length === 0 ? [message] : [message, `${context.join("\n")}\n${OWNER_NAME}: ${message}`];
}

/** Memory lines for a writer prompt: semantic matches, or a plain statement that none were searched. */
export async function memoryLinesFor(query: string, limit: number, clip: number): Promise<string> {
  const retrieval = await retrieveMemories(memoryQueries(query, []), { limit, minScore: MEMORY_CONTEXT_MIN_SCORE });
  if (retrieval.status === "unavailable") {
    return `(not searched: ${unavailableReason(retrieval.reason)})`;
  }
  return retrieval.hits.length === 0
    ? "(none)"
    : retrieval.hits.map((hit) => `- ${hit.memory.content.slice(0, clip)}`).join("\n");
}
