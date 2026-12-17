/**
 * Execution provenance for assistant replies (Stage 1: deterministic execution integrity).
 *
 * A reply is a sequence of spans. Each span says who wrote it and, for code-written text,
 * what it establishes about an execution. Only a code-written span backed by a verified
 * record is a receipt, and only a receipt is ever shown with Telegram's blockquote
 * formatting. Model-written text is always plain: no parse mode is ever sent, and a
 * blockquote entity that this module did not create is removed before it reaches Telegram.
 *
 * Pure: no database, no Telegram client. Persistence and historical attribution are in db.ts.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { MessageEntity } from "grammy/types";

export const PROVENANCE_VERSION = 1;

/** Who wrote the span. */
export type SpanOrigin = "model" | "code" | "unattributed";

/**
 * What the span is.
 * - receipt: code-written, backed by a verified record of a completed effect.
 * - pending / failed / partial / uncertain: code-written execution states that are not a success.
 * - statement: code-written text that establishes no execution outcome (notices, fixed
 *   messages, citations, separators).
 * - conversation: the model's own words.
 * - unattributed: authorship was not established where this text was stored.
 */
export type SpanKind =
  | "receipt" | "pending" | "failed" | "partial" | "uncertain"
  | "statement" | "conversation" | "unattributed";

/** The execution a code-written execution span was read from. */
export interface ExecutionRef {
  /** The dispatcher's execution id, or the Phase 1 discard execution id. Null when the
   *  code path that recorded the effect has no execution id of its own. */
  executionId: string | null;
  /** The tool or callback operation that ran. */
  operation: string;
  /** The record the outcome is about (a provider or database identifier), when known. */
  resource: string | null;
  source: "tool" | "callback" | "worker" | "turn";
  /** The owner turn (telegram:<chat>:<message>), correlation or callback query the
   *  execution belongs to. */
  origin: string | null;
  /** The record state the span was read from, when the span reports a state. */
  state?: string;
  /** For a tap: the card it resolves (telegram:<chat>:<message>), which links the tap's
   *  record to the record of the call that posted the card (outcome_records.ts). */
  card?: string;
}

export interface ReplySpan {
  origin: SpanOrigin;
  kind: SpanKind;
  /** UTF-16 code units, in display order. */
  length: number;
  execution?: ExecutionRef;
}

export interface ComposedText {
  /** A runtime-owned first line. Its emphasis does not grant receipt status. */
  statusLength?: number;
  text: string;
  spans: ReplySpan[];
}

/** A span is a receipt only when code wrote it from a verified, linked record. */
export function isReceiptSpan(span: ReplySpan): boolean {
  return span.kind === "receipt" && span.origin === "code" && span.execution !== undefined &&
    (span.execution.executionId !== null || span.execution.resource !== null);
}

export function spansLength(spans: readonly ReplySpan[]): number {
  return spans.reduce((sum, span) => sum + span.length, 0);
}

/** `length` units by one author, with no execution claim. */
export function authoredSpan(origin: SpanOrigin, length: number): ReplySpan[] {
  const kind: SpanKind = origin === "model" ? "conversation" : origin === "code" ? "statement" : "unattributed";
  return length > 0 ? [{ origin, kind, length }] : [];
}

/** Whole text by one author, with no execution claim. */
export function wholeSpan(text: string, origin: SpanOrigin): ReplySpan[] {
  return authoredSpan(origin, text.length);
}

/** Drops empty spans and joins neighbours that carry identical attribution. */
export function normalizeSpans(spans: readonly ReplySpan[]): ReplySpan[] {
  const out: ReplySpan[] = [];
  for (const span of spans) {
    if (span.length <= 0) continue;
    const last = out.at(-1);
    if (last && !last.execution && !span.execution && last.origin === span.origin && last.kind === span.kind) {
      last.length += span.length;
      continue;
    }
    out.push({ ...span });
  }
  return out;
}

/** A receipt that covers the whole of a code-written text (a card status, a late outcome). */
export function receiptText(text: string, execution: ExecutionRef): ComposedText {
  return { text, spans: text.length ? [{ origin: "code", kind: "receipt", length: text.length, execution }] : [] };
}

/** Code-written text with one receipt span inside it, at [start, start + length). */
export function textWithReceipt(text: string, start: number, length: number, execution: ExecutionRef): ComposedText {
  const end = Math.min(text.length, start + length);
  return {
    text,
    spans: normalizeSpans([
      { origin: "code", kind: "statement", length: start },
      { origin: "code", kind: "receipt", length: end - start, execution },
      { origin: "code", kind: "statement", length: text.length - end },
    ]),
  };
}

/** The verified executions a composed text presents, once each, in display order. */
export function receiptsOf(composed: ComposedText): ExecutionRef[] {
  const out: ExecutionRef[] = [];
  for (const span of composed.spans) if (isReceiptSpan(span)) out.push(span.execution!);
  return out;
}

/**
 * The verified executions whose receipt spans are shown whole in text.slice(0, length):
 * a receipt cut off by a caption limit is not named, nor is one past it. Trailing
 * whitespace of a span does not count as content.
 */
export function receiptsWithin(composed: ComposedText, length: number): ExecutionRef[] {
  const out: ExecutionRef[] = [];
  let offset = 0;
  for (const span of composed.spans) {
    const start = offset;
    offset += span.length;
    if (!isReceiptSpan(span)) continue;
    let end = offset;
    while (end > start && isSpace(composed.text.charCodeAt(end - 1))) end -= 1;
    if (end <= length) out.push(span.execution!);
  }
  return out;
}

// ---- Execution scope -----------------------------------------------------------------

const scope = new AsyncLocalStorage<ExecutionRef>();

/** Runs a dispatched call (or a callback's execution) with its identity available to the
 *  code that records its effects. */
export function withExecutionScope<T>(ref: ExecutionRef, fn: () => T): T {
  return scope.run(ref, fn);
}

export function currentExecutionScope(): ExecutionRef | undefined {
  return scope.getStore();
}

// ---- Telegram formatting -------------------------------------------------------------

/** Entity types reserved for receipts. */
const RESERVED = new Set<string>(["blockquote", "expandable_blockquote"]);

/** Entity arrays this module produced from receipt spans. Nothing else may carry a
 *  reserved entity to Telegram (sanitizeReceiptFormatting). */
const approved = new WeakSet<object>();

function approve(entities: MessageEntity[]): MessageEntity[] {
  approved.add(entities);
  return entities;
}

function isSpace(code: number): boolean {
  return code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09;
}

/**
 * Blockquote entities for the receipt spans of a composed text: one per run of receipts
 * separated only by single line breaks. Offsets and lengths are UTF-16 code units, as
 * Telegram counts them. Edge whitespace is left outside the quote.
 */
export function receiptEntities(composed: ComposedText): MessageEntity[] {
  const { text } = composed;
  if (spansLength(composed.spans) !== text.length) return approve([]);
  const blocks: Array<{ start: number; end: number }> = [];
  let offset = 0;
  for (const span of composed.spans) {
    const start = offset;
    offset += span.length;
    if (!isReceiptSpan(span)) continue;
    const last = blocks.at(-1);
    const gap = last ? text.slice(last.end, start) : undefined;
    if (last && (gap === "" || gap === "\n")) {
      last.end = offset;
    } else {
      blocks.push({ start, end: offset });
    }
  }
  const entities: MessageEntity[] = [];
  const first = composed.spans[0];
  if (composed.statusLength && first?.origin === "code" && !isReceiptSpan(first) && composed.statusLength <= first.length) {
    entities.push({ type: "bold", offset: 0, length: composed.statusLength });
  }
  for (const block of blocks) {
    let { start, end } = block;
    while (start < end && isSpace(text.charCodeAt(start))) start += 1;
    while (end > start && isSpace(text.charCodeAt(end - 1))) end -= 1;
    if (end > start) entities.push({ type: "blockquote", offset: start, length: end - start });
  }
  return approve(entities);
}

/** The entities that fall inside [start, end), rebased to start. A cut entity keeps its part. */
export function entitiesInRange(entities: readonly MessageEntity[], start: number, end: number): MessageEntity[] {
  const out: MessageEntity[] = [];
  for (const entity of entities) {
    const from = Math.max(start, entity.offset);
    const to = Math.min(end, entity.offset + entity.length);
    if (to > from) out.push({ ...entity, offset: from - start, length: to - from });
  }
  return approve(out);
}

/** Re-approves entities this process wrote to its own database (a queued reply), after
 *  checking they lie inside the text they were stored with. Anything else is dropped. */
export function restoreReceiptEntities(value: unknown, text: string): MessageEntity[] {
  if (!Array.isArray(value)) return approve([]);
  const out: MessageEntity[] = [];
  for (const item of value) {
    const entity = item as { type?: unknown; offset?: unknown; length?: unknown };
    if (entity?.type !== "blockquote" && entity?.type !== "bold") continue;
    const offset = Number(entity.offset);
    const length = Number(entity.length);
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length <= 0 || offset + length > text.length) continue;
    out.push({ type: entity.type, offset, length });
  }
  return approve(out);
}

const ORIGINS = new Set<string>(["model", "code", "unattributed"]);
const KINDS = new Set<string>(["receipt", "pending", "failed", "partial", "uncertain", "statement", "conversation", "unattributed"]);
const SOURCES = new Set<string>(["tool", "callback", "worker", "turn"]);

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

/** An execution reference this process wrote to its own database, read back as stored,
 *  or undefined when it is not one. */
export function restoreExecutionRef(value: unknown): ExecutionRef | undefined {
  const ref = value as Partial<Record<keyof ExecutionRef, unknown>> | null;
  if (typeof ref !== "object" || ref === null) return undefined;
  if (!nullableString(ref.executionId) || typeof ref.operation !== "string" || !nullableString(ref.resource) ||
    typeof ref.source !== "string" || !SOURCES.has(ref.source) || !nullableString(ref.origin) ||
    (ref.state !== undefined && typeof ref.state !== "string") ||
    (ref.card !== undefined && typeof ref.card !== "string")) return undefined;
  return {
    executionId: ref.executionId, operation: ref.operation, resource: ref.resource,
    source: ref.source as ExecutionRef["source"], origin: ref.origin,
    ...(ref.state !== undefined ? { state: ref.state as string } : {}),
    ...(ref.card !== undefined ? { card: ref.card as string } : {}),
  };
}

/** Spans this process wrote to its own database with a queued reply, read back only when
 *  every one is well formed and together they cover exactly `text`. Otherwise none. */
export function restoreSpans(value: unknown, text: string): ReplySpan[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: ReplySpan[] = [];
  for (const item of value) {
    const span = item as Partial<Record<keyof ReplySpan, unknown>> | null;
    if (typeof span !== "object" || span === null) return undefined;
    if (typeof span.origin !== "string" || !ORIGINS.has(span.origin) || typeof span.kind !== "string" || !KINDS.has(span.kind)) return undefined;
    if (typeof span.length !== "number" || !Number.isSafeInteger(span.length) || span.length < 0) return undefined;
    const execution = span.execution === undefined ? undefined : restoreExecutionRef(span.execution);
    if (span.execution !== undefined && !execution) return undefined;
    out.push({ origin: span.origin as SpanOrigin, kind: span.kind as SpanKind, length: span.length, ...(execution ? { execution } : {}) });
  }
  return spansLength(out) === text.length ? out : undefined;
}

/**
 * The one boundary every outgoing Telegram payload passes (installed with the outgoing
 * text guard). No parse mode is ever sent, so model text is never interpreted as Markdown
 * or HTML, and a reserved entity reaches Telegram only from receiptEntities.
 */
export function sanitizeReceiptFormatting(payload: Record<string, unknown> | undefined, method: string): void {
  if (!payload) return;
  if ("parse_mode" in payload) {
    console.error(`Receipt formatting guard: parse_mode removed from ${method}.`);
    delete payload.parse_mode;
  }
  for (const key of ["entities", "caption_entities"] as const) {
    const value = payload[key];
    if (!Array.isArray(value) || approved.has(value)) continue;
    if (!value.some((entity) => RESERVED.has((entity as { type?: string })?.type ?? ""))) continue;
    console.error(`Receipt formatting guard: unapproved receipt formatting removed from ${method}.`);
    const kept = value.filter((entity) => !RESERVED.has((entity as { type?: string })?.type ?? ""));
    if (kept.length) payload[key] = kept;
    else delete payload[key];
  }
}

/** For a caption: the approved entities clipped to the caption's length. */
export function clipEntities(entities: readonly MessageEntity[], length: number): MessageEntity[] {
  return entitiesInRange(entities, 0, length);
}

export function isApprovedEntities(value: unknown): value is MessageEntity[] {
  return Array.isArray(value) && approved.has(value);
}

/** The spans of text.slice(start, end). */
export function sliceSpans(spans: readonly ReplySpan[], start: number, end: number): ReplySpan[] {
  const out: ReplySpan[] = [];
  let offset = 0;
  for (const span of spans) {
    const from = Math.max(start, offset);
    const to = Math.min(end, offset + span.length);
    if (to > from) out.push({ ...span, length: to - from });
    offset += span.length;
  }
  return out;
}

// ---- What is being delivered right now ------------------------------------------------

const presenting = new AsyncLocalStorage<ComposedText>();

/** Runs one Telegram send of exactly `composed.text`, so the outbound history can store it
 *  with its spans instead of as unattributed text. */
export function withPresentation<T>(composed: ComposedText, fn: () => T): T {
  return presenting.run(composed, fn);
}

/** Spans for `text` when it is (after trimming) the text being delivered now. */
export function presentedSpans(text: string): ReplySpan[] | undefined {
  const composed = presenting.getStore();
  if (!composed || spansLength(composed.spans) !== composed.text.length) return undefined;
  const trimmed = text.trim();
  const lead = composed.text.length - composed.text.trimStart().length;
  if (composed.text.trim() !== trimmed) return undefined;
  return sliceSpans(composed.spans, lead, lead + trimmed.length);
}

/**
 * A card edit keeps the text before it as it was: the receipt quotes Telegram returns for
 * that part of the bot's own message stay quoted. Only the receipt formatter can have put
 * them there (sanitizeReceiptFormatting), so carrying them forward introduces none.
 */
export function withEarlierReceipts(earlier: unknown, prefixLength: number, entities: readonly MessageEntity[]): MessageEntity[] {
  const kept = Array.isArray(earlier)
    ? earlier.filter((entity: MessageEntity) => entity?.type === "blockquote" && entity.offset + entity.length <= prefixLength)
      .map((entity: MessageEntity) => ({ type: "blockquote" as const, offset: entity.offset, length: entity.length }))
    : [];
  return approve([...kept, ...entities]);
}
