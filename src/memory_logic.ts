import { redactAllSecrets } from "./chat_history.js";
import type {
  ItemTag,
  MemoryCategory,
  MemoryRecord,
  MemorySource,
} from "./db.js";

const TIME_ZONE = "Asia/Kolkata";

const CATEGORIES = new Set<MemoryCategory>([
  "deal",
  "plan",
  "event",
  "person",
  "preference",
  "other",
]);

const UPDATE_STOPWORDS = new Set([
  "that",
  "this",
  "with",
  "from",
  "have",
  "will",
  "been",
  "were",
  "they",
  "them",
  "then",
  "than",
  "also",
  "just",
  "into",
  "over",
  "after",
  "before",
  "about",
  "there",
  "their",
  "would",
  "could",
  "should",
  "meeting",
  "moved",
  "going",
  "today",
  "tomorrow",
  "next",
  "week",
  "month",
]);

export interface ExtractedFact {
  content: string;
  category: MemoryCategory;
  tag: ItemTag;
  event_date: string | null;
  weight: "important" | "unsure" | "trivial";
  update_of_id: number | null;
}

export function isMemoryCategory(value: string): value is MemoryCategory {
  return CATEGORIES.has(value as MemoryCategory);
}

/** The one secret check for every memory save: the existing redaction (one-time
 *  codes, a password with its value, account and card numbers, API keys). A fact the
 *  redaction would change holds a secret, so it is refused, never stored redacted. */
export function isSensitiveMemoryText(text: string): boolean {
  return redactAllSecrets(text) !== text;
}

const PHONE_RE = /(?:\+?\d[\d\s().-]{7,}\d)/;
const ADDRESS_RE =
  /\b(street|road|avenue|lane|pincode|pin code|zip code|signature)\b/i;

/** A relationship fact may name a person, role, company, and thread topic.
 *  It must not carry an email body, a phone number, a postal address, or a signature. */
export function relationshipFactIsSafe(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 180) {
    return false;
  }
  if (isSensitiveMemoryText(trimmed)) {
    return false;
  }
  if (trimmed.includes("@") || PHONE_RE.test(trimmed) || ADDRESS_RE.test(trimmed)) {
    return false;
  }
  return true;
}

export function hasEquivalentRelationshipMemory(
  fact: { name: string; company: string },
  memories: ReadonlyArray<{ content: string }>,
): boolean {
  const name = fact.name.trim().toLowerCase();
  const company = fact.company.trim().toLowerCase();
  if (!name) {
    return false;
  }
  return memories.some((memory) => {
    const text = memory.content.toLowerCase();
    if (!text.includes(name)) {
      return false;
    }
    if (!company || company === "personal") {
      return true;
    }
    return text.includes(company);
  });
}

export function buildRelationshipFact(input: {
  name: string;
  company: string;
  senderType: string;
  subject: string;
}): string {
  const phrase =
    input.senderType === "existing_customer_or_partner"
      ? "an existing partner"
      : input.senderType === "prospect_enquiry"
        ? "a prospect"
        : `a ${input.senderType.replaceAll("_", " ")}`;
  const topic = input.subject
    .replace(/^(?:re|fwd|fw)\s*:\s*/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  const company = input.company.trim();
  const who =
    company && company.toLowerCase() !== "personal"
      ? `${input.name.trim()} at ${company}`
      : input.name.trim();
  return `${who} is ${phrase}. Thread topic: ${topic}.`;
}

/** Below this many characters ("ok", "thanks", "send it") there is no fact to keep. */
export const AUTO_CAPTURE_MIN_CHARS = 12;

/** Every memory tool. A turn that ran one already had the model decide what to keep. */
export const MEMORY_TOOLS: readonly string[] = [
  "save_memory",
  "search_memory",
  "forget_memory",
  "update_memory",
  "list_memories",
];

/** True when this turn's dispatcher record shows any memory tool, whatever its result. */
export function ranMemoryTool(trace: ReadonlyArray<{ tool: string }>): boolean {
  return trace.some((entry) => MEMORY_TOOLS.includes(entry.tool));
}

export interface CaptureTurn {
  /** His own typed or voice message: not a forward, a Retry tap, a document, an
   *  email, another agent or a background job. */
  ownMessage: boolean;
  /** A memory tool ran on this turn. */
  memoryToolRan: boolean;
}

export type CaptureSkip = "not_own_message" | "slash_command" | "short" | "memory_tool_ran";

/** Why auto-capture leaves a message alone, from structure only: whose message it
 *  is, its shape and what already ran. Nothing here reads the words. */
export function autoCaptureSkip(text: string, turn: CaptureTurn): CaptureSkip | undefined {
  if (!turn.ownMessage) {
    return "not_own_message";
  }
  const trimmed = text.trim();
  if (trimmed.startsWith("/")) {
    return "slash_command";
  }
  if (trimmed.length < AUTO_CAPTURE_MIN_CHARS) {
    return "short";
  }
  if (turn.memoryToolRan) {
    return "memory_tool_ran";
  }
  return undefined;
}

export function kolkataYmd(date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

export function addDaysYmd(ymd: string, days: number): string {
  const [year, month, day] = ymd.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function formatEventDate(ymd: string): string {
  const [year, month, day] = ymd.split("-").map(Number);
  const date = new Date(Date.UTC(year, (month ?? 1) - 1, day ?? 1));
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "UTC",
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(date);
}

export function isPastEventDate(ymd: string | null, today = kolkataYmd()): boolean {
  if (!ymd) {
    return false;
  }
  return ymd < today;
}

function significantTokens(text: string): Set<string> {
  return new Set(
    (text.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []).filter(
      (token) => !UPDATE_STOPWORDS.has(token),
    ),
  );
}

export function scoreMemoryUpdate(
  existing: Pick<MemoryRecord, "content" | "category">,
  incoming: Pick<ExtractedFact, "content" | "category">,
): number {
  const left = significantTokens(existing.content);
  const right = significantTokens(incoming.content);
  if (left.size === 0 || right.size === 0) {
    return 0;
  }
  let overlap = 0;
  for (const token of left) {
    if (right.has(token)) {
      overlap += 1;
    }
  }
  if (overlap === 0) {
    return 0;
  }
  const union = new Set([...left, ...right]).size;
  let score = overlap / union;
  if (existing.category === incoming.category) {
    score += 0.15;
  }
  return score;
}

export function findMemoryToUpdate(
  existing: MemoryRecord[],
  incoming: Pick<ExtractedFact, "content" | "category" | "update_of_id">,
): MemoryRecord | undefined {
  if (incoming.update_of_id) {
    const named = existing.find((item) => item.id === incoming.update_of_id);
    if (named) {
      return named;
    }
  }
  let best: MemoryRecord | undefined;
  let bestScore = 0;
  for (const item of existing) {
    const score = scoreMemoryUpdate(item, incoming);
    if (score > bestScore) {
      best = item;
      bestScore = score;
    }
  }
  return bestScore >= 0.35 ? best : undefined;
}

export function confirmationLine(
  kind: "Noted" | "Updated",
  content: string,
  tag: ItemTag,
): string {
  const preview = content.length > 140 ? `${content.slice(0, 137)}...` : content;
  return `${kind}: ${preview} (${tag})`;
}

export function formatMemoryLine(
  memory: MemoryRecord,
  today = kolkataYmd(),
): string {
  const past =
    isPastEventDate(memory.event_date, today) ? " [past]" : "";
  const date = memory.event_date
    ? ` — ${formatEventDate(memory.event_date)}`
    : "";
  return `#${memory.id} [${memory.category}, ${memory.tag}]${past} ${memory.content}${date}`;
}

export function formatMemoryContextBlock(
  relevant: MemoryRecord[],
  upcoming: MemoryRecord[],
  today = kolkataYmd(),
): string {
  const byId = new Map<number, MemoryRecord>();
  for (const item of [...relevant, ...upcoming]) {
    byId.set(item.id, item);
  }
  const rows = [...byId.values()];
  if (rows.length === 0) {
    return "";
  }
  const upcomingIds = new Set(upcoming.map((item) => item.id));
  const lines = rows.map((item) => {
    const when = upcomingIds.has(item.id) && !isPastEventDate(item.event_date, today)
      ? " upcoming"
      : "";
    return formatMemoryLine(item, today) + when;
  });
  return `Long-term memories (use these; dated items marked [past] are not upcoming):\n${lines.join("\n")}`;
}

export function groupedMemoryText(
  memories: MemoryRecord[],
  today = kolkataYmd(),
): string {
  if (memories.length === 0) {
    return "No memories saved.";
  }
  const order: MemoryCategory[] = [
    "deal",
    "plan",
    "event",
    "person",
    "preference",
    "other",
  ];
  const groups: string[] = [];
  for (const category of order) {
    const items = memories.filter((item) => item.category === category);
    if (items.length === 0) {
      continue;
    }
    groups.push(
      category.toUpperCase(),
      ...items.map((item) => formatMemoryLine(item, today)),
    );
  }
  return groups.join("\n");
}

export function reminderAtNine(eventDate: string): string {
  return `${eventDate}T09:00:00+05:30`;
}

export function looksLikeDatedEvent(fact: Pick<ExtractedFact, "category" | "event_date">): boolean {
  return Boolean(fact.event_date) && (fact.category === "event" || fact.category === "plan" || fact.category === "deal");
}

export function parseExtractedFacts(raw: string): ExtractedFact[] {
  const start = raw.indexOf("[");
  const end = raw.lastIndexOf("]");
  if (start < 0 || end <= start) {
    const objectStart = raw.indexOf("{");
    const objectEnd = raw.lastIndexOf("}");
    if (objectStart < 0 || objectEnd <= objectStart) {
      return [];
    }
    const parsed = JSON.parse(raw.slice(objectStart, objectEnd + 1)) as {
      facts?: unknown;
    };
    return normalizeFacts(parsed.facts);
  }
  return normalizeFacts(JSON.parse(raw.slice(start, end + 1)));
}

function normalizeFacts(value: unknown): ExtractedFact[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const facts: ExtractedFact[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const entry = item as Record<string, unknown>;
    if (typeof entry.content !== "string" || !entry.content.trim()) {
      continue;
    }
    const category = isMemoryCategory(String(entry.category ?? ""))
      ? (entry.category as MemoryCategory)
      : "other";
    const tag: ItemTag = entry.tag === "personal" ? "personal" : "work";
    const weight =
      entry.weight === "important" || entry.weight === "unsure"
        ? entry.weight
        : "trivial";
    const eventDate =
      typeof entry.event_date === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(entry.event_date)
        ? entry.event_date
        : null;
    const updateOfId =
      typeof entry.update_of_id === "number" &&
      Number.isSafeInteger(entry.update_of_id)
        ? entry.update_of_id
        : null;
    facts.push({
      content: entry.content.trim(),
      category,
      tag,
      event_date: eventDate,
      weight,
      update_of_id: updateOfId,
    });
  }
  return facts;
}

export type { MemoryCategory, MemorySource };
