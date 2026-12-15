/**
 * Telegram delivery of composed text with its receipt formatting (provenance.ts).
 *
 * - Only receipt spans become blockquote entities. Everything else is plain text.
 * - A part Telegram definitely refused with entities (an HTTP 400 answer: nothing was
 *   shown) is sent once more without them. A plain fallback never presents anything as a
 *   receipt. An uncertain delivery is never resent, exactly as before.
 * - Delivery never repeats an execution: it only shows what the records already hold.
 * - What was shown with receipt formatting is recorded (receipt_presentations).
 */
import { GrammyError } from "grammy";
import type { Message, MessageEntity } from "grammy/types";
import { supersedeRefusedReply } from "./conversation_record.js";
import { recordReceiptPresentation } from "./db.js";
import {
  entitiesInRange, receiptEntities, receiptsOf, receiptsWithin, sliceSpans, spansLength, withPresentation,
  type ComposedText, type ExecutionRef,
} from "./provenance.js";
import { observingCaptionEdit, splitForTelegramSpans, type AcceptedCaptionEdit } from "./telegram_io.js";

export interface Presentation extends ComposedText {
  entities: MessageEntity[];
  receipts: ExecutionRef[];
}

export interface PresentationMeta {
  surface: "message" | "edit" | "caption" | "caption_edit";
  chatId?: number | string | null;
  messageId?: number | null;
  messageRowId?: number | null;
  originId?: string | null;
}

export function present(composed: ComposedText): Presentation {
  return { ...composed, entities: receiptEntities(composed), receipts: receiptsOf(composed) };
}

/** Telegram answered and refused the request: nothing was shown, so a plain resend is safe. */
function definitelyRefused(error: unknown): boolean {
  return error instanceof GrammyError && error.error_code === 400;
}

/** An edit Telegram refused because the message already reads exactly so. */
function alreadyShown(error: unknown): boolean {
  return error instanceof GrammyError && /message is not modified/i.test(error.description);
}

function messageIdOf(result: unknown): number | null {
  const id = (result as Partial<Message> | undefined)?.message_id;
  return typeof id === "number" ? id : null;
}

function record(meta: PresentationMeta, text: string, entities: readonly MessageEntity[], receipts: readonly ExecutionRef[],
  formatting: "formatted" | "plain_fallback", messageId: number | null): void {
  if (!receipts.length) return;
  recordReceiptPresentation({
    surface: meta.surface, chatId: meta.chatId, telegramMessageId: messageId ?? meta.messageId ?? null,
    messageRowId: meta.messageRowId, originId: meta.originId, text, entities, receipts, formatting,
  });
}

/**
 * Sends the text in Telegram-sized parts, each with the receipt entities inside it, the
 * same parts splitForTelegram makes. Returns the Telegram message ids, in order.
 */
export async function sendPresented(
  send: (text: string, entities: MessageEntity[] | undefined, last: boolean) => Promise<unknown>,
  presentation: Presentation,
  meta: PresentationMeta,
): Promise<Array<number | null>> {
  const ids: Array<number | null> = [];
  const parts = splitForTelegramSpans(presentation.text);
  for (const [index, { start, end }] of parts.entries()) {
    const last = index === parts.length - 1;
    const text = presentation.text.slice(start, end);
    const entities = entitiesInRange(presentation.entities, start, end);
    const part: ComposedText = { text, spans: sliceSpans(presentation.spans, start, end) };
    const receipts = receiptsOf(part);
    ids.push(await withPresentation(part, async () => {
      if (!entities.length) return messageIdOf(await send(text, undefined, last));
      try {
        const id = messageIdOf(await send(text, entities, last));
        record(meta, text, entities, receipts, "formatted", id);
        return id;
      } catch (error) {
        if (!definitelyRefused(error)) throw error;
        console.error("Receipt formatting refused by Telegram; sent as plain text.");
        let sent: unknown;
        try {
          sent = await send(text, undefined, last);
        } finally {
          // This resend stands in for the refused attempt in the owner turn's record.
          supersedeRefusedReply(error);
        }
        const id = messageIdOf(sent);
        record(meta, text, [], receipts, "plain_fallback", id);
        return id;
      }
    }));
  }
  return ids;
}

/**
 * Records an accepted edit as Telegram shows it. A card on a voice note was edited as its
 * caption (installCaptionEditFallback), cut to the caption limit: that caption, its
 * clipped entities and only the receipts shown whole in it are recorded, as caption_edit.
 */
function recordEdit(meta: PresentationMeta, presentation: Presentation, entities: readonly MessageEntity[],
  formatting: "formatted" | "plain_fallback", caption: AcceptedCaptionEdit | undefined): void {
  if (!caption) {
    record(meta, presentation.text, entities, presentation.receipts, formatting, null);
    return;
  }
  // The caption is a prefix of the text asked for; receipts are read from its own spans.
  const shown = caption.caption === presentation.text.slice(0, caption.caption.length) &&
    spansLength(presentation.spans) === presentation.text.length;
  record({ ...meta, surface: "caption_edit" }, caption.caption, formatting === "formatted" ? caption.entities : [],
    shown ? receiptsWithin(presentation, caption.caption.length) : [], formatting, null);
}

/** Edits a message (a card) to the text, with its receipt entities when it has any. */
export async function editPresented(
  edit: (text: string, entities?: MessageEntity[]) => Promise<unknown>,
  presentation: Presentation,
  meta: PresentationMeta,
): Promise<void> {
  const { text, entities } = presentation;
  if (!entities.length) {
    await edit(text);
    return;
  }
  try {
    const caption = await observingCaptionEdit(() => edit(text, entities));
    recordEdit(meta, presentation, entities, "formatted", caption);
  } catch (error) {
    if (alreadyShown(error)) return;
    if (!definitelyRefused(error)) throw error;
    console.error("Receipt formatting refused by Telegram; card edited as plain text.");
    const caption = await observingCaptionEdit(() => edit(text));
    recordEdit(meta, presentation, [], "plain_fallback", caption);
  }
}
