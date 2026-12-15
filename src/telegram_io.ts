import { AsyncLocalStorage } from "node:async_hooks";
import { GrammyError, type Api } from "grammy";
import type { MessageEntity } from "grammy/types";
import { assertSendableText } from "./raw_text_guard.js";
import { clipEntities, isApprovedEntities, sanitizeReceiptFormatting } from "./provenance.js";

const GUARDED = new WeakSet<Api>();

/**
 * The one check every outgoing Telegram text passes: a message text or caption
 * that is raw data (JSON or a tool call written as text) is never sent. Installed
 * on every Api client the bot uses.
 */
export function installOutgoingTextGuard(api: Api): void {
  if (GUARDED.has(api)) {
    return;
  }
  GUARDED.add(api);
  api.config.use(async (prev, method, payload, signal) => {
    const fields = payload as { text?: unknown; caption?: unknown } | undefined;
    for (const value of [fields?.text, fields?.caption]) {
      if (typeof value === "string") {
        assertSendableText(value, method);
      }
    }
    // Receipt formatting is reserved (provenance.ts): no parse mode, and no blockquote
    // entity that the receipt formatter did not produce.
    sanitizeReceiptFormatting(payload as Record<string, unknown> | undefined, method);
    return prev(method, payload, signal);
  });
}

export const TELEGRAM_MESSAGE_LIMIT = 4000;

/** Telegram's limit counts UTF-16 code units, so emoji count double. Splits on
 *  a line break when one falls in the back half of the chunk, and never cuts a
 *  surrogate pair. */
export function splitForTelegram(
  text: string,
  limit = TELEGRAM_MESSAGE_LIMIT,
): string[] {
  return splitForTelegramSpans(text, limit).map(({ start, end }) => text.slice(start, end));
}

/** Where splitForTelegram cuts, as [start, end) offsets into the original text, so
 *  entity offsets can follow each chunk. */
export function splitForTelegramSpans(
  text: string,
  limit = TELEGRAM_MESSAGE_LIMIT,
): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  let position = 0;
  while (text.length - position > limit) {
    const rest = text.slice(position);
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < limit / 2) {
      cut = limit;
    }
    const before = rest.charCodeAt(cut - 1);
    if (before >= 0xd800 && before <= 0xdbff) {
      cut -= 1;
    }
    spans.push({ start: position, end: position + cut });
    position += cut;
    if (text.charCodeAt(position) === 0x0a) position += 1;
  }
  if (position < text.length) {
    spans.push({ start: position, end: text.length });
  }
  return spans;
}

/** grammY network errors wrap a fetch error whose message is the request URL,
 *  and that URL contains the bot token. */
export function redactBotToken(text: string): string {
  return text.replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot<redacted>");
}

export function safeErrorText(error: unknown): string {
  const text =
    error instanceof Error
      ? (error.stack ?? `${error.name}: ${error.message}`)
      : String(error);
  return redactBotToken(text);
}

/** The caption Telegram accepted in place of a text edit, with its entities as sent. */
export interface AcceptedCaptionEdit {
  caption: string;
  entities: MessageEntity[];
}

const captionEdits = new AsyncLocalStorage<{ accepted?: AcceptedCaptionEdit }>();

/**
 * Runs one message edit and reports what Telegram accepted when the edit went as a
 * caption (installCaptionEditFallback): the caption is cut to Telegram's limit, so the
 * caller records that, not the text it asked for. Undefined when no caption edit was
 * accepted (a text edit, or a failure).
 */
export async function observingCaptionEdit(edit: () => Promise<unknown>): Promise<AcceptedCaptionEdit | undefined> {
  const observed: { accepted?: AcceptedCaptionEdit } = {};
  await captionEdits.run(observed, edit);
  return observed.accepted;
}

/** A card can live on a voice note, which has a caption, not text. When a tap edits
 *  such a message as text, Telegram refuses, so the edit is retried as a caption
 *  edit with the same buttons. */
export function installCaptionEditFallback(api: Api): void {
  api.config.use(async (prev, method, payload, signal) => {
    try {
      return await prev(method, payload, signal);
    } catch (error) {
      if (
        method !== "editMessageText" ||
        !(error instanceof GrammyError) ||
        !/no text in the message to edit/i.test(error.description)
      ) {
        throw error;
      }
      const edit = payload as {
        chat_id?: number | string;
        message_id?: number;
        inline_message_id?: string;
        text?: string;
        entities?: unknown;
        reply_markup?: unknown;
      };
      const text = String(edit.text ?? "");
      // Telegram's caption limit, in UTF-16 units; a surrogate pair is never cut in half.
      let limit = Math.min(text.length, 1024);
      const before = text.charCodeAt(limit - 1);
      if (limit < text.length && before >= 0xd800 && before <= 0xdbff) limit -= 1;
      const caption = text.slice(0, limit);
      // Receipt formatting already passed the outgoing guard on the text edit; it follows
      // the caption only as far as the caption goes.
      const entities = isApprovedEntities(edit.entities) ? clipEntities(edit.entities, caption.length) : [];
      const accepted = await prev(
        "editMessageCaption" as typeof method,
        {
          ...(edit.chat_id !== undefined ? { chat_id: edit.chat_id } : {}),
          ...(edit.message_id !== undefined ? { message_id: edit.message_id } : {}),
          ...(edit.inline_message_id !== undefined ? { inline_message_id: edit.inline_message_id } : {}),
          caption,
          ...(entities.length ? { caption_entities: entities } : {}),
          ...(edit.reply_markup !== undefined ? { reply_markup: edit.reply_markup } : {}),
        } as typeof payload,
        signal,
      );
      // Only once Telegram accepted it: the edit that asked for it records this caption.
      const observer = captionEdits.getStore();
      if (observer) observer.accepted = { caption, entities };
      return accepted;
    }
  });
}
