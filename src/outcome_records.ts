/**
 * One route for the outcome of work that runs outside the dispatcher (plan step 7): a
 * button tap or a background sender.
 *
 * Neither runs a model or the dispatcher, so its code states the outcome here as any
 * execution does: its state (receipt.ts), his line, and the record it changed. The outcome
 * is recorded (db.outcome_records). A tap's outcome is linked to the card it resolves (the
 * tapped message, which is how the card's own record names it) and shown on that card
 * through receipt delivery: a completed change as the card's receipt, anything else as a
 * plain statement of its state, never as a receipt. A line is the code's, never read back.
 */
import type { Context } from "grammy";
import type { InlineKeyboardMarkup } from "grammy/types";
import { recordSideOutcome } from "./db.js";
import { normalizeSpans, textWithReceipt, type ComposedText, type ExecutionRef, type SpanKind } from "./provenance.js";
import type { OutcomeState } from "./receipt.js";
import { editPresented, present, sendPresented } from "./receipt_delivery.js";

export interface TapOutcome {
  state: OutcomeState;
  /** His line for what the tap did, code-written. */
  line: string;
  /** The record it changed or found (bill:12, task:4, reminder:9, scheduled_send:3). */
  resource?: string;
}

/** How each state is shown: only a completed change is a receipt. */
const SPAN_KIND: Readonly<Record<OutcomeState, SpanKind>> = {
  completed: "receipt",
  unchanged: "statement",
  pending_approval: "pending",
  declined: "statement",
  failed: "failed",
  uncertain: "uncertain",
};

/** The card a tap resolves: the message he tapped. */
export function tappedCard(ctx: Context): string | null {
  const message = ctx.callbackQuery?.message;
  return message ? `telegram:${message.chat.id}:${message.message_id}` : null;
}

/** This tap's execution: the callback, the record it is about, and the card it resolves. */
export function tapExecution(ctx: Context, operation: string, resource: string | null, state?: string): ExecutionRef {
  const id = ctx.callbackQuery?.id;
  const card = tappedCard(ctx);
  return {
    executionId: null, operation, resource, source: "callback", origin: id ? `callback:${id}` : null,
    ...(state ? { state } : {}), ...(card ? { card } : {}),
  };
}

/** Records a tap's outcome, linked to its card. Never throws. */
export function recordTap(execution: ExecutionRef, outcome: Pick<TapOutcome, "state" | "line">): void {
  recordSideOutcome({
    source: "callback", operation: execution.operation, status: outcome.state, resource: execution.resource,
    card: execution.card ?? null, originId: execution.origin, line: outcome.line,
  });
}

/** Records a background sender's outcome for one row, in the same terms as a tap. Never throws. */
export function recordWorker(operation: string, outcome: TapOutcome): void {
  recordSideOutcome({
    source: "worker", operation, status: outcome.state, resource: outcome.resource ?? null,
    card: null, originId: null, line: outcome.line,
  });
}

/** The card's text kept above, the tap's line below it. */
export function tapText(execution: ExecutionRef, outcome: TapOutcome, keep?: string): ComposedText {
  const prefix = keep ? `${keep}\n\n` : "";
  const text = `${prefix}${outcome.line}`;
  if (outcome.state === "completed") return textWithReceipt(text, prefix.length, outcome.line.length, execution);
  return {
    text,
    spans: normalizeSpans([
      { origin: "code", kind: "statement", length: prefix.length },
      { origin: "code", kind: SPAN_KIND[outcome.state], length: outcome.line.length },
    ]),
  };
}

function cardText(ctx: Context): string | undefined {
  const message = ctx.callbackQuery?.message;
  return message && "text" in message && typeof message.text === "string" ? message.text : undefined;
}

/**
 * States a tap's outcome: recorded, linked to its card, and shown on the card below its
 * text with its buttons removed (or the ones given). When the card can't be edited (gone,
 * too old, a photo), his line comes as a reply instead.
 */
export async function reportTap(
  ctx: Context,
  operation: string,
  outcome: TapOutcome,
  options: { keyboard?: InlineKeyboardMarkup; keepButtons?: true } = {},
): Promise<void> {
  const execution = tapExecution(ctx, operation, outcome.resource ?? null, outcome.state);
  recordTap(execution, outcome);
  const message = ctx.callbackQuery?.message;
  // Buttons stay when the tap changed nothing he can't try again (keepButtons).
  const markup: InlineKeyboardMarkup = options.keepButtons
    ? message?.reply_markup ?? { inline_keyboard: [] }
    : options.keyboard ?? { inline_keyboard: [] };
  const chatId = message?.chat.id ?? null;
  const keep = cardText(ctx);
  try {
    if (keep === undefined) throw new Error("The card has no text to keep.");
    await editPresented(
      (text, entities) => ctx.editMessageText(text, { reply_markup: markup, ...(entities ? { entities } : {}) }),
      present(tapText(execution, outcome, keep)),
      { surface: "edit", chatId, messageId: message?.message_id ?? null, originId: execution.origin },
    );
  } catch (error) {
    console.log(`tap ${operation}: card not edited (${error instanceof Error ? error.name : "UnknownError"}); replying`);
    if (!options.keepButtons) await ctx.editMessageReplyMarkup({ reply_markup: markup }).catch(() => undefined);
    await sendPresented(
      (text, entities) => ctx.reply(text, entities ? { entities } : {}),
      present(tapText(execution, outcome)),
      { surface: "message", chatId, originId: execution.origin },
    ).catch(() => undefined);
  }
}
