/**
 * Spoken replies for non-forwarded owner voice notes.
 * Every answer is one voice note, captioned with Aadi's own words. Buttons from
 * cards made during the turn ride on it (voice_cards.ts).
 * Text goes only when he asks for it in writing, or when the voice fails.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GrammyError, InputFile, type Api, type InlineKeyboard } from "grammy";
import type { MessageEntity } from "grammy/types";
import { config } from "./config.js";
import { getSetting, setSetting } from "./db.js";
import { getRoleModel, NoModelError, voiceTtsRole } from "./model_settings.js";
import { assertTestSeam } from "./test_seam.js";
import { logLlmUsage } from "./usage.js";
import { canRideVoiceNote, type VoiceCard } from "./voice_cards.js";
import { emailProviderWrite, EmailOperationError, noteEmailFailure } from "./email_outcomes.js";
import { recordReceiptPresentation } from "./db.js";
import type { Presentation } from "./receipt_delivery.js";

export const VOICE_REPLIES_SETTING = "voice_replies";
/** Telegram Bot API caption limit for sendVoice / sendPhoto / etc. */
export const TELEGRAM_CAPTION_LIMIT = 1024;
/** Spoken answers are cut at a sentence here, well inside Sarvam's 2,500. */
export const SPEECH_CHAR_CAP = 1800;
export const WRITING_OFFER = "Want me to send that in writing?";

const SARVAM_TTS_URL = "https://api.sarvam.ai/text-to-speech";
const TTS_PACE = 1.0;

export type VoiceReplyLang = "en" | "hi" | "ml";

/** A voice, without its model: the model is the language's text-to-speech role. */
export interface VoicePersona {
  speaker: string;
  language_code: string;
  pace: number;
}

/** Named constants — Stage A confirmed. */
export const VOICE_PERSONAS: Record<VoiceReplyLang, VoicePersona> = {
  en: {
    speaker: "sanchita_en_companion",
    language_code: "en-IN",
    pace: TTS_PACE,
  },
  hi: {
    speaker: "shubh_hi_customer",
    language_code: "hi-IN",
    pace: TTS_PACE,
  },
  ml: {
    speaker: "shubh",
    language_code: "ml-IN",
    pace: TTS_PACE,
  },
};

type TtsFetch = typeof fetch;
type SendVoiceFn = (
  api: Api,
  chatId: number,
  audioPath: string,
  caption?: string,
  keyboard?: InlineKeyboard,
  captionEntities?: MessageEntity[],
) => Promise<number | undefined>;

const realSendVoice: SendVoiceFn = async (api, chatId, audioPath, caption, keyboard, captionEntities) => {
  const message = await api.sendVoice(chatId, new InputFile(audioPath), {
    ...(caption ? { caption } : {}),
    ...(caption && captionEntities?.length ? { caption_entities: captionEntities } : {}),
    ...(keyboard ? { reply_markup: keyboard } : {}),
  });
  return message.message_id;
};

let ttsFetch: TtsFetch = fetch;
let sendVoiceFn: SendVoiceFn = realSendVoice;

export function setVoiceReplyTestHooks(hooks: {
  fetch?: TtsFetch;
  sendVoice?: SendVoiceFn;
}): void {
  assertTestSeam("setVoiceReplyTestHooks");
  if (hooks.fetch) {
    ttsFetch = hooks.fetch;
  }
  if (hooks.sendVoice) {
    sendVoiceFn = hooks.sendVoice;
  }
}

export function resetVoiceReplyTestHooks(): void {
  assertTestSeam("resetVoiceReplyTestHooks");
  ttsFetch = fetch;
  sendVoiceFn = realSendVoice;
}

export function voiceRepliesEnvEnabled(): boolean {
  return config.voiceRepliesEnabled;
}

/** Setting overrides env when set to on/off; otherwise env default. */
export function voiceRepliesEnabled(): boolean {
  const setting = getSetting(VOICE_REPLIES_SETTING);
  if (setting === "on") {
    return true;
  }
  if (setting === "off") {
    return false;
  }
  return voiceRepliesEnvEnabled();
}

export function setVoiceRepliesEnabled(on: boolean): void {
  setSetting(VOICE_REPLIES_SETTING, on ? "on" : "off");
}

/** Language of the inbound transcript (Malayalam / Hindi scripts; else English). */
export function detectVoiceLanguage(text: string): VoiceReplyLang {
  if (/[\u0D00-\u0D7F]/.test(text)) {
    return "ml";
  }
  if (/[\u0900-\u097F]/.test(text)) {
    return "hi";
  }
  return "en";
}

/** Strip markdown, links, and bare URLs before TTS. */
export function stripForSpeech(text: string): string {
  let out = text.replace(/\r\n/g, "\n");
  out = out.replace(/```[\s\S]*?```/g, " ");
  out = out.replace(/`([^`]+)`/g, "$1");
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/gi, "$1");
  out = out.replace(/https?:\/\/\S+/gi, " ");
  out = out.replace(/www\.\S+/gi, " ");
  out = out.replace(/^#{1,6}\s+/gm, "");
  out = out.replace(/(\*\*|__)(.*?)\1/g, "$2");
  out = out.replace(/(\*|_)(.*?)\1/g, "$2");
  out = out.replace(/~~(.*?)~~/g, "$1");
  out = out.replace(/[ \t]+\n/g, "\n");
  out = out.replace(/\n{3,}/g, "\n\n");
  out = out.replace(/[ \t]{2,}/g, " ");
  return out.trim();
}

/** What Aadi says aloud: no markdown, links or list markers, and cut at a sentence
 *  with an offer of the written version when it runs long. */
export function speechText(reply: string): string {
  const out = stripForSpeech(reply)
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, "")
    .trim();
  if (out.length <= SPEECH_CHAR_CAP) {
    return out;
  }
  const cut = out.slice(0, SPEECH_CHAR_CAP);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "), cut.lastIndexOf("! "));
  const kept = end > SPEECH_CHAR_CAP / 2 ? cut.slice(0, end + 1) : cut;
  return `${kept.trim()} ${WRITING_OFFER}`;
}

/** Aadi's words, then the short text any buttons need. The buttons' text always
 *  fits; Aadi's words are cut if they must be. */
export function voiceCaption(spoken: string, cardCaptions: readonly string[]): string {
  const cards = cardCaptions.filter((item) => item.trim()).join("\n\n");
  if (!cards) {
    return spoken.length <= TELEGRAM_CAPTION_LIMIT
      ? spoken
      : `${spoken.slice(0, TELEGRAM_CAPTION_LIMIT - 1)}…`;
  }
  const room = TELEGRAM_CAPTION_LIMIT - cards.length - 2;
  if (room < 2) {
    return cards.slice(0, TELEGRAM_CAPTION_LIMIT);
  }
  const said = spoken.length <= room ? spoken : `${spoken.slice(0, room - 1)}…`;
  return `${said}\n\n${cards}`;
}

/**
 * A caption that leads with the turn's code-written report, its receipts formatted, then
 * Aadi's words (cut to fit), then the text the buttons need. The report and the buttons'
 * text are never cut: undefined when they do not fit together, and the report then goes
 * as a message of its own. The spoken words are not affected.
 */
export function receiptCaption(
  head: Presentation,
  spoken: string,
  cardCaptions: readonly string[],
): { text: string; entities: MessageEntity[] } | undefined {
  const cards = cardCaptions.filter((item) => item.trim()).join("\n\n");
  const fixed = head.text.length + (cards ? cards.length + 2 : 0);
  if (!head.text || fixed > TELEGRAM_CAPTION_LIMIT) return undefined;
  const room = TELEGRAM_CAPTION_LIMIT - fixed - 2;
  const said = !spoken || room < 2 ? "" : spoken.length <= room ? spoken : `${spoken.slice(0, room - 1)}…`;
  // The report starts the caption, so its entity offsets hold as they are.
  return { text: [head.text, said, cards].filter(Boolean).join("\n\n"), entities: head.entities };
}

interface SarvamTtsResponse {
  audios?: unknown;
  request_id?: unknown;
}

/** The language's text-to-speech role, or undefined: then the reply goes as text. */
export function ttsModel(lang: VoiceReplyLang): string | undefined {
  const model = getRoleModel(voiceTtsRole(lang));
  return model?.provider === "sarvam" ? model.modelId : undefined;
}

export async function synthesizeSpeech(
  text: string,
  lang: VoiceReplyLang,
): Promise<{ audio: Buffer; model: string }> {
  const persona = VOICE_PERSONAS[lang];
  const model = ttsModel(lang);
  if (!model) {
    throw new NoModelError(voiceTtsRole(lang));
  }
  const response = await ttsFetch(SARVAM_TTS_URL, {
    method: "POST",
    headers: {
      "api-subscription-key": config.sarvamApiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      text,
      model,
      speaker: persona.speaker,
      language_code: persona.language_code,
      pace: persona.pace,
      speech_sample_rate: 24000,
      output_audio_codec: "mp3",
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    throw new Error(`Sarvam TTS HTTP ${response.status}`);
  }
  const json = (await response.json()) as SarvamTtsResponse;
  const parts = Array.isArray(json.audios)
    ? json.audios.filter((part): part is string => typeof part === "string")
    : [];
  if (parts.length === 0) {
    throw new Error(`Sarvam TTS empty audios status=${response.status}`);
  }
  return {
    audio: Buffer.from(parts.join(""), "base64"),
    model,
  };
}

/** Synthesize and send the voice note. Its message id, or undefined if it didn't go. */
export async function sendSpokenReply(input: {
  api: Api;
  chatId: number;
  spoken: string;
  caption: string;
  /** Receipt formatting for the caption (receiptCaption), with what it presents. */
  captionReceipt?: { entities: MessageEntity[]; receipts: Presentation["receipts"] };
  keyboard?: InlineKeyboard;
  sourceText: string;
  emailCard?: VoiceCard["emailCard"];
}): Promise<number | undefined> {
  if (!input.spoken.trim()) {
    return undefined;
  }
  if (ttsFetch === fetch && !config.sarvamApiKey) {
    console.error("Voice reply skipped: Sarvam TTS status=no_key");
    return undefined;
  }
  const lang = detectVoiceLanguage(input.sourceText);
  if (!ttsModel(lang)) {
    // No voice model for this language: the reply goes as text, never on another model.
    console.log(`Voice reply skipped: no model set for ${voiceTtsRole(lang)}.`);
    return undefined;
  }
  const tempDirectory = await mkdtemp(join(tmpdir(), "aadi-tts-"));
  const audioPath = join(tempDirectory, "reply.mp3");
  try {
    const { audio, model } = await synthesizeSpeech(input.spoken, lang);
    await writeFile(audioPath, audio);
    const formatted = input.caption && input.captionReceipt?.entities.length ? input.captionReceipt : undefined;
    const record = (messageId: number | undefined, formatting: "formatted" | "plain_fallback") => {
      if (formatted) recordReceiptPresentation({
        surface: "caption", chatId: input.chatId, telegramMessageId: messageId ?? null, text: input.caption,
        entities: formatting === "formatted" ? formatted.entities : [], receipts: formatted.receipts, formatting,
      });
    };
    const post = async () => {
      if (!formatted) return sendVoiceFn(input.api, input.chatId, audioPath, input.caption || undefined, input.keyboard);
      try {
        const id = await sendVoiceFn(input.api, input.chatId, audioPath, input.caption, input.keyboard, formatted.entities);
        record(id, "formatted");
        return id;
      } catch (error) {
        // Telegram answered and refused it, so nothing was posted: the same voice note
        // once more, its caption plain. The audio is not synthesized again.
        if (!(error instanceof GrammyError) || error.error_code !== 400) throw error;
        console.error("Caption receipt formatting refused by Telegram; sent as plain caption.");
        const id = await sendVoiceFn(input.api, input.chatId, audioPath, input.caption, input.keyboard);
        record(id, "plain_fallback");
        return id;
      }
    };
    const messageId = input.emailCard ? await emailProviderWrite(post, {
      rejected: "Telegram rejected the voice card.",
      unconfirmed: "Telegram didn't confirm the voice card. Check Telegram before posting another.",
      evidence: input.emailCard,
      reportRejection: false,
    }) : await post();
    if (input.emailCard && messageId === undefined) {
      const error = new EmailOperationError("Telegram didn't return a message ID for the voice card. Check Telegram before posting another.", "write_unconfirmed", input.emailCard);
      noteEmailFailure(error);
      throw error;
    }
    logLlmUsage({
      task: "tts",
      model,
      inputTokens: input.spoken.length,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    });
    console.log(
      `Voice reply sent: lang=${lang} model=${model} chars=${input.spoken.length} bytes=${audio.length}`,
    );
    return messageId ?? 0;
  } catch (error) {
    if (error instanceof EmailOperationError && error.reason === "write_unconfirmed") throw error;
    const status =
      error instanceof Error
        ? error.message.replace(/\s+/g, " ").slice(0, 120)
        : "UnknownError";
    console.error(`Voice reply failed: provider=sarvam status=${status}`);
    return undefined;
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/**
 * A spoken turn's answer: one voice note, captioned with Aadi's words, carrying the
 * first card's buttons and the short text they need. Any other button cards follow
 * as messages of their own. If the voice can't be made, the text and the cards go
 * as text, so he's never left with nothing. History is the caller's job.
 */
export async function deliverVoiceTurn(input: {
  api: Api;
  chatId: number;
  replyText: string;
  sourceText: string;
  /** The turn's code-written report, with receipt formatting, and the reply body after it.
   *  Only when the report holds a receipt: the caption then carries it. */
  receipt?: { head: Presentation; body: string };
  cards?: VoiceCard[];
  sendText: (text: string, presentation?: Presentation) => Promise<void>;
  postCard: (card: VoiceCard) => Promise<void>;
}): Promise<{ sentVoice: boolean; sentText: boolean }> {
  const cards = input.cards ?? [];
  const withButtons = cards.filter((card) => card.keyboard);
  // The card whose buttons ride on the voice note comes first, so its caption (which
  // names everyone those buttons confirm) is never the part a long caption loses. A
  // whole-text card too long for a caption never rides: it and the cards after it go
  // as messages of their own, in order.
  const first = withButtons[0];
  const rider = first && canRideVoiceNote(first) ? first : undefined;
  const ownMessages = withButtons.filter((card) => card !== rider);
  const onVoice = [...(rider ? [rider] : []), ...cards.filter((card) => !card.keyboard)];
  const emailCard = onVoice.find(card => card.emailCard)?.emailCard;
  const spoken = speechText(input.replyText);
  const cardCaptions = onVoice.map((card) => card.caption);
  // With receipts, the caption is built from the report as composed (never located in the
  // spoken text); Aadi's words in it are the body's. What is spoken does not change.
  const said = input.receipt ? speechText(input.receipt.body) : spoken;
  const withReceipt = input.receipt ? receiptCaption(input.receipt.head, said, cardCaptions) : undefined;
  const messageId = spoken
    ? await sendSpokenReply({
        api: input.api,
        chatId: input.chatId,
        spoken,
        caption: withReceipt?.text ?? voiceCaption(said, cardCaptions),
        ...(withReceipt && input.receipt ? { captionReceipt: { entities: withReceipt.entities, receipts: input.receipt.head.receipts } } : {}),
        keyboard: rider?.keyboard,
        sourceText: input.sourceText,
        emailCard,
      })
    : undefined;
  if (messageId !== undefined) {
    for (const card of onVoice) {
      card.posted = true;
      card.onPosted?.(messageId);
    }
    if (input.receipt && !withReceipt) {
      // Too long for the caption beside the buttons' text: the report as its own message.
      // The voice note is already out, so a failure here never resends it as text.
      try {
        await input.sendText(input.receipt.head.text, input.receipt.head);
      } catch (error) {
        console.error(`Voice receipt message failed (${error instanceof Error ? error.name : "UnknownError"}).`);
      }
    }
    for (const card of ownMessages) {
      await input.postCard(card);
    }
    return { sentVoice: true, sentText: false };
  }
  // Never silence: the full text, then every card as it would have been.
  await input.sendText(input.replyText);
  for (const card of cards) {
    await input.postCard(card);
  }
  return { sentVoice: false, sentText: true };
}
