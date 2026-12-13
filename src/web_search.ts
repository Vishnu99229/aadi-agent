import { config, type WebSearchProvider } from "./config.js";
import { getSetting, setSetting } from "./db.js";
import { getRoleModel, WEB_SEARCH_ROLE } from "./model_settings.js";
import { assertTestSeam } from "./test_seam.js";

const TIME_ZONE = "Asia/Kolkata";
const SETTING_PREFIX = "web_search_count:";
const DEEPSEEK_SEARCH_URL = "https://api.deepseek.com/v1/tools/search";
const MAX_QUERY_CHARS = 128;
const RESULT_COUNT = 5;

export type SearchProviderName = WebSearchProvider;

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

export interface SearchAttempt {
  provider: SearchProviderName;
  status: "ok" | "empty" | "error" | "skipped";
  reason?: string;
}

export type SearchOutcome =
  | {
      ok: true;
      provider: SearchProviderName;
      hits: SearchHit[];
      answer?: string;
      attempts: SearchAttempt[];
    }
  | {
      ok: false;
      reason: "daily_cap" | "no_results";
      attempts: SearchAttempt[];
    };

export type SearchProviderFn = (query: string) => Promise<{
  hits: SearchHit[];
  answer?: string;
}>;

const providers: Record<SearchProviderName, SearchProviderFn> = {
  deepseek: searchDeepSeek,
  gemini: searchGemini,
};

let testProviders: Partial<Record<SearchProviderName, SearchProviderFn>> | undefined;
let skipProviders = new Set<SearchProviderName>();

export function setSearchProvidersForTests(
  overrides:
    | Partial<Record<SearchProviderName, SearchProviderFn>>
    | undefined,
): void {
  assertTestSeam("setSearchProvidersForTests");
  testProviders = overrides;
}

export function setSearchSkipProviders(
  names: readonly SearchProviderName[] | undefined,
): void {
  skipProviders = new Set(names ?? []);
}

export function kolkataDateKey(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function countKey(now: Date): string {
  return `${SETTING_PREFIX}${kolkataDateKey(now)}`;
}

export function searchCountToday(now = new Date()): number {
  const raw = getSetting(countKey(now));
  const value = Number(raw ?? "0");
  if (!Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.floor(value);
}

function bumpSearchCount(now: Date): number {
  const next = searchCountToday(now) + 1;
  setSetting(countKey(now), String(next));
  return next;
}

export function getSearchOrder(): SearchProviderName[] {
  const fromEnv = (process.env.WEB_SEARCH_ORDER?.trim() || "")
    .split(/[\s,]+/)
    .map((part) => part.trim().toLowerCase())
    .filter((part): part is SearchProviderName =>
      part === "deepseek" || part === "gemini",
    );
  const order =
    fromEnv.length > 0 ? fromEnv : [...config.webSearchOrder];
  const pinRaw =
    process.env.WEB_SEARCH_PROVIDER?.trim().toLowerCase() ||
    config.webSearchProvider;
  if (pinRaw === "deepseek" || pinRaw === "gemini") {
    return [pinRaw, ...order.filter((name) => name !== pinRaw)];
  }
  return order;
}

function clipQuery(query: string): string {
  return [...query.trim()].slice(0, MAX_QUERY_CHARS).join("").trim();
}

function logAttempt(attempt: SearchAttempt, hits = 0): void {
  const extra = attempt.reason ? ` reason=${attempt.reason}` : "";
  console.log(
    `web_search: provider=${attempt.provider} status=${attempt.status} hits=${hits}${extra}`,
  );
}

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
): Promise<{ status: number; json: unknown }> {
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let json: unknown = undefined;
  if (text) {
    try {
      json = JSON.parse(text) as unknown;
    } catch {
      json = undefined;
    }
  }
  return { status: response.status, json };
}

function errorCode(status: number, json: unknown): string {
  if (json && typeof json === "object") {
    const record = json as Record<string, unknown>;
    const nested =
      record.error && typeof record.error === "object"
        ? (record.error as Record<string, unknown>)
        : undefined;
    const code = nested?.code ?? nested?.type ?? record.code;
    if (typeof code === "string" && code.trim()) {
      return `${status}:${code.trim().slice(0, 40)}`;
    }
  }
  return String(status);
}

function asHits(
  rows: Array<{ title?: unknown; url?: unknown; snippet?: unknown }>,
): SearchHit[] {
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const url = typeof row.url === "string" ? row.url.trim() : "";
    if (!url || seen.has(url)) {
      continue;
    }
    seen.add(url);
    hits.push({
      title: typeof row.title === "string" && row.title.trim() ? row.title.trim() : url,
      url,
      snippet:
        typeof row.snippet === "string" ? row.snippet.trim().slice(0, 400) : "",
    });
  }
  return hits;
}

async function searchDeepSeek(query: string): Promise<{
  hits: SearchHit[];
  answer?: string;
}> {
  if (!config.deepseekApiKey) {
    throw new Error("skipped:no_key");
  }
  const { status, json } = await postJson(
    DEEPSEEK_SEARCH_URL,
    {
      Authorization: `Bearer ${config.deepseekApiKey}`,
      "Content-Type": "application/json",
    },
    {
      query,
      count: RESULT_COUNT,
      need_content: false,
    },
    15_000,
  );
  if (status !== 200) {
    throw new Error(errorCode(status, json));
  }
  const results =
    json && typeof json === "object" && Array.isArray((json as { results?: unknown }).results)
      ? ((json as { results: Array<Record<string, unknown>> }).results)
      : [];
  return {
    hits: asHits(
      results.map((row) => ({
        title: row.title,
        url: row.url,
        snippet: row.summary ?? row.snippet,
      })),
    ),
  };
}

/** The web search role's Gemini model, or undefined when it is not set. */
function webSearchModel(): string | undefined {
  const model = getRoleModel(WEB_SEARCH_ROLE);
  return model?.provider === "gemini" ? model.modelId : undefined;
}

function geminiGenerateUrl(model: string): string {
  return `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
}

async function searchGemini(query: string): Promise<{
  hits: SearchHit[];
  answer?: string;
}> {
  if (!config.geminiApiKey) {
    throw new Error("skipped:no_key");
  }
  const model = webSearchModel();
  if (!model) {
    // Never another model: Gemini search only runs on the model he set for web search.
    throw new Error("skipped:no_model");
  }
  const payload = {
    contents: [
      {
        role: "user",
        parts: [
          {
            text: `Search the public web for this query. Answer in a few short sentences and cite sources:\n${query}`,
          },
        ],
      },
    ],
    tools: [{ google_search: {} }],
  };
  let status = 0;
  let json: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await postJson(
      geminiGenerateUrl(model),
      {
        "x-goog-api-key": config.geminiApiKey,
        "Content-Type": "application/json",
      },
      payload,
      30_000,
    );
    status = response.status;
    json = response.json;
    if (status === 200) {
      break;
    }
    if ((status === 429 || status === 503) && attempt === 0) {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      continue;
    }
    throw new Error(errorCode(status, json));
  }
  if (status !== 200) {
    throw new Error(errorCode(status, json));
  }
  const candidate = (
    json as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string }> };
        groundingMetadata?: {
          webSearchQueries?: string[];
          groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
        };
      }>;
    }
  ).candidates?.[0];
  const chunks = candidate?.groundingMetadata?.groundingChunks ?? [];
  const hits = asHits(
    chunks.map((chunk) => ({
      title: chunk.web?.title,
      url: chunk.web?.uri,
      snippet: "",
    })),
  );
  const answer = candidate?.content?.parts
    ?.map((part) => part.text ?? "")
    .join("\n")
    .trim();
  const searched = hits.length > 0 || (candidate?.groundingMetadata?.webSearchQueries?.length ?? 0) > 0;
  if (!searched) {
    return { hits: [] };
  }
  return { hits, answer: answer || undefined };
}


async function runProvider(
  name: SearchProviderName,
  query: string,
): Promise<{ hits: SearchHit[]; answer?: string }> {
  const override = testProviders?.[name];
  const fn = override ?? providers[name];
  return fn(query);
}

export async function searchWeb(
  query: string,
  options: {
    skipProviders?: readonly SearchProviderName[];
    now?: Date;
    dailyCap?: number;
  } = {},
): Promise<SearchOutcome> {
  const clipped = clipQuery(query);
  const now = options.now ?? new Date();
  const cap = options.dailyCap ?? config.webSearchDailyCap;
  const attempts: SearchAttempt[] = [];
  if (!clipped) {
    return { ok: false, reason: "no_results", attempts };
  }
  if (searchCountToday(now) >= cap) {
    console.log(`web_search: status=daily_cap count=${searchCountToday(now)} cap=${cap}`);
    return { ok: false, reason: "daily_cap", attempts };
  }
  bumpSearchCount(now);

  const skipped = new Set([...skipProviders, ...(options.skipProviders ?? [])]);
  for (const provider of getSearchOrder()) {
    if (skipped.has(provider)) {
      const attempt: SearchAttempt = {
        provider,
        status: "skipped",
        reason: "forced",
      };
      attempts.push(attempt);
      logAttempt(attempt);
      continue;
    }
    try {
      const result = await runProvider(provider, clipped);
      if (result.hits.length === 0 && !result.answer) {
        const attempt: SearchAttempt = { provider, status: "empty" };
        attempts.push(attempt);
        logAttempt(attempt);
        continue;
      }
      const attempt: SearchAttempt = { provider, status: "ok" };
      attempts.push(attempt);
      logAttempt(attempt, result.hits.length);
      return {
        ok: true,
        provider,
        hits: result.hits,
        answer: result.answer,
        attempts,
      };
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      const skippedCall = text.startsWith("skipped:");
      const attempt: SearchAttempt = {
        provider,
        status: skippedCall ? "skipped" : "error",
        reason: text.replace(/^skipped:/, "").slice(0, 40),
      };
      attempts.push(attempt);
      logAttempt(attempt);
    }
  }
  return { ok: false, reason: "no_results", attempts };
}

function sourcesMarker(hits: SearchHit[]): string {
  if (hits.length === 0) {
    return "";
  }
  const lines = hits.map((hit) => `${hit.title} | ${hit.url}`);
  return `---sources---\n${lines.join("\n")}\n---end---`;
}

export function parseSearchSources(content: string): SearchHit[] {
  const match = content.match(/---sources---\n([\s\S]*?)\n---end---/);
  if (!match?.[1]) {
    return [];
  }
  return asHits(
    match[1]
      .split("\n")
      .map((line) => {
        const sep = line.lastIndexOf(" | ");
        if (sep < 0) {
          return { title: line.trim(), url: line.trim() };
        }
        return {
          title: line.slice(0, sep).trim(),
          url: line.slice(sep + 3).trim(),
        };
      }),
  );
}

/** A URL as a reply and the results are compared by: trailing punctuation and slash dropped. */
function urlKey(url: string): string {
  return url.trim().replace(/[)\].,;:!?'"*_>]+$/, "").replace(/\/+$/, "");
}

export function formatReplyCitations(hits: SearchHit[]): string {
  // One line per source, even when two results differ only by a trailing slash.
  const seen = new Set<string>();
  const unique = hits.filter((hit) => {
    const key = urlKey(hit.url);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (unique.length === 0) {
    return "";
  }
  const lines = unique.map((hit) => `- ${hit.title} — ${hit.url}`);
  return `Sources:\n${lines.join("\n")}`;
}

/** A line that is only a heading for a source list ("Sources:", "**Sources**", "## Source"). */
const SOURCE_LIST_HEADING = /^\s*(?:#{1,6}\s*)?(?:\*\*|__)?\s*sources?\s*:?\s*(?:\*\*|__)?\s*:?\s*$/i;
const LINE_URLS = /https?:\/\/[^\s<>()[\]]+/g;
/** A Markdown list entry: a bullet (-, *, +, •) or a number ("1.", "2)", "[3]"), then its text. */
const LIST_ENTRY = /^(?:[-*+•]|\d{1,3}[.)]|\[\d{1,3}\])\s+\S/;
/** A source line with no list marker: only a link, or a title, " | " and a link. Never a sentence. */
const BARE_SOURCE_LINE =
  /^(?:\S.*?\s\|\s+)?(?:<https?:\/\/[^\s>]+>|\[[^\]]*\]\(https?:\/\/[^\s)]+\)|https?:\/\/\S+)\s*$/;

/**
 * The reply without a source list of its own, when every entry of that list names only
 * sources the search returned: the last heading line, then list entries, each linking one
 * or more of those URLs. Code's list replaces it, so a reply never carries two. The list
 * ends at the first line that is not an entry: that line and all after it stay exactly as
 * written. Anything unclear keeps the whole reply as written: an entry with no URL or with
 * a URL the search did not return, or any indented line in the list (a nested entry, or
 * one that may continue the entry above it).
 */
function withoutOwnSourceList(reply: string, hits: readonly SearchHit[]): string {
  const returned = new Set(hits.map((hit) => urlKey(hit.url)));
  const lines = reply.trimEnd().split("\n");
  let heading = lines.length - 1;
  while (heading >= 0 && !SOURCE_LIST_HEADING.test(lines[heading]!)) {
    heading -= 1;
  }
  if (heading < 0) {
    return reply;
  }
  let entries = 0;
  let rest = lines.length;
  for (let at = heading + 1; at < lines.length; at += 1) {
    const line = lines[at]!;
    if (!line.trim()) {
      continue;
    }
    if (/^\s/.test(line)) {
      return reply;
    }
    if (!LIST_ENTRY.test(line) && !BARE_SOURCE_LINE.test(line)) {
      rest = at;
      break;
    }
    const urls = line.match(LINE_URLS) ?? [];
    if (urls.length === 0 || !urls.every((url) => returned.has(urlKey(url)))) {
      return reply;
    }
    entries += 1;
  }
  if (entries === 0) {
    return reply;
  }
  const before = lines.slice(0, heading).join("\n").trimEnd();
  const after = lines.slice(rest).join("\n");
  return [before, after].filter((part) => part).join("\n\n");
}

/**
 * Code always lists the sources the search tool returned, under the reply: one list, from
 * the results, never from the reply's words. A list the model wrote anyway, naming only
 * those same sources, gives way to it (withoutOwnSourceList).
 */
export function withSearchCitations(reply: string, hits: SearchHit[]): string {
  const parts = replyCitationParts(reply, hits);
  return parts.prose + parts.citations;
}

export function replyCitationParts(reply: string, hits: SearchHit[]): { prose: string; citations: string } {
  const block = formatReplyCitations(hits);
  return block ? { prose: withoutOwnSourceList(reply, hits).trim(), citations: `\n\n${block}` }
    : { prose: reply, citations: "" };
}

export function formatSearchToolResult(outcome: SearchOutcome): string {
  if (!outcome.ok) {
    if (outcome.reason === "daily_cap") {
      return `Not searched: reached today's search limit (${config.webSearchDailyCap}).`;
    }
    const detail = outcome.attempts
      .map((attempt) => `${attempt.provider}:${attempt.status}${attempt.reason ? `:${attempt.reason}` : ""}`)
      .join("; ");
    return `Not searched: no provider returned results${detail ? ` (${detail})` : ""}.`;
  }
  const lines: string[] = [`Search ok via ${outcome.provider}.`];
  if (outcome.answer) {
    lines.push("", outcome.answer.trim());
  }
  if (outcome.hits.length > 0) {
    lines.push("", "Results:");
    outcome.hits.forEach((hit, index) => {
      lines.push(`${index + 1}. ${hit.title}`, `URL: ${hit.url}`);
      if (hit.snippet) {
        lines.push(`Summary: ${hit.snippet}`);
      }
    });
    lines.push("", sourcesMarker(outcome.hits));
  }
  lines.push(
    "",
    "Aadi lists these sources (title and URL) under your reply, so don't write a source list of your own; a link inside a sentence is fine. Do not invent sources. If the results do not answer the question, say so.",
  );
  return lines.join("\n");
}
