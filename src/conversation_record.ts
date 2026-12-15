import { AsyncLocalStorage } from "node:async_hooks";
import { GrammyError, type Context } from "grammy";
import { ACTIVE_BODY_LIMIT } from "./draft_body.js";
import { latestMessageId, markReplyUndelivered, saveMessage, shownDraftHeader, userMessageSavedAfter, type StoredProvenance } from "./db.js";
import { wholeSpan } from "./provenance.js";

/**
 * Recent conversation (memory layer 1): every owner turn he got an answer to is in
 * `messages`, whichever path answered it, so the next turn can read it whatever the
 * route. The model loop and direct answers save their own turn. A turn answered in code
 * before any model (a pre-route reply, a code-written question, a refusal) is saved here
 * when it ends: his words, then anything shown to him during it (a draft card), then the
 * replies Telegram accepted. A reply the model loop stored that Telegram then refused is
 * marked as unseen. Nothing here depends on memory_autosave.
 */
interface OwnerTurnRecord {
  since: number;
  ownerText: string;
  delivered: string[];
  /** Replies Telegram refused (failed) or may not have delivered (uncertain). */
  undelivered: UndeliveredReply[];
  shown: string[];
  finished: boolean;
}

interface UndeliveredReply { text: string; outcome: "failed" | "uncertain" }

const turns = new AsyncLocalStorage<OwnerTurnRecord>();

/** Each refused reply attempt, by the exact error it threw, so a resend of that same
 *  attempt (supersedeRefusedReply) settles that entry and no other. */
const refusedAttempts = new WeakMap<object, { record: OwnerTurnRecord; attempt: UndeliveredReply }>();

export function recordingOwnerTurn(): boolean {
  return turns.getStore()?.finished === false;
}

/** Runs one owner-typed turn (never forwarded text) and keeps its record. */
export async function recordOwnerTurn<T>(ctx: Context, ownerText: string, run: () => Promise<T>): Promise<T> {
  if (recordingOwnerTurn()) {
    return run();
  }
  const record: OwnerTurnRecord = { since: latestMessageId(), ownerText, delivered: [], undelivered: [], shown: [], finished: false };
  const original = ctx.reply;
  // Only what Telegram accepted is what he saw.
  ctx.reply = (async (...args: Parameters<Context["reply"]>) => {
    try {
      const sent = await original.apply(ctx, args);
      record.delivered.push(String(args[0]));
      return sent;
    } catch (error) {
      const attempt: UndeliveredReply = { text: String(args[0]), outcome: error instanceof GrammyError ? "failed" : "uncertain" };
      record.undelivered.push(attempt);
      if (typeof error === "object" && error !== null) refusedAttempts.set(error, { record, attempt });
      throw error;
    }
  }) as Context["reply"];
  try {
    return await turns.run(record, run);
  } finally {
    ctx.reply = original;
    finishTurn(record);
  }
}

/**
 * A reply attempt Telegram refused (`error` is what it threw) was sent again in its place,
 * as plain text (receipt_delivery.ts). The resend's own outcome now stands for it: recorded
 * as delivered, or as undelivered on its own, by the same ctx.reply wrapper. Only that one
 * attempt's entry is removed; any other failure, even of identical text, stays as it was.
 */
export function supersedeRefusedReply(error: unknown): void {
  if (typeof error !== "object" || error === null) return;
  const found = refusedAttempts.get(error);
  refusedAttempts.delete(error);
  if (!found || found.record.finished) return;
  const index = found.record.undelivered.indexOf(found.attempt);
  if (index >= 0) found.record.undelivered.splice(index, 1);
}

/** Text kept here was delivered or shown by other code; who wrote it is not known here. */
function unattributed(text: string, source: string): StoredProvenance {
  return { source, spans: wholeSpan(text, "unattributed") };
}

function finishTurn(record: OwnerTurnRecord): void {
  record.finished = true;
  if (userMessageSavedAfter(record.since)) {
    // The model loop or a direct answer recorded this turn and its reply.
    for (const text of record.shown) saveMessage("assistant", text, null, unattributed(text, "shown_to_owner"));
    for (const { text, outcome } of record.undelivered) markReplyUndelivered(text, outcome, record.since);
    return;
  }
  saveMessage("user", record.ownerText);
  for (const text of record.shown) saveMessage("assistant", text, null, unattributed(text, "shown_to_owner"));
  if (record.delivered.length > 0) {
    const delivered = record.delivered.join("\n\n");
    saveMessage("assistant", delivered, null, unattributed(delivered, "owner_turn"));
  }
}

/**
 * A run inside his turn that stores its reply but not its own prompt (the Edit button's
 * draft revision runs on an instruction built around his words): his own message is
 * stored first, with anything already shown to him, so the conversation keeps his words
 * ahead of the reply and finishTurn stores nothing twice.
 */
export function saveOwnerMessageFirst(): void {
  const record = turns.getStore();
  if (!record || record.finished || userMessageSavedAfter(record.since)) {
    return;
  }
  saveMessage("user", record.ownerText);
  for (const text of record.shown.splice(0)) saveMessage("assistant", text, null, unattributed(text, "shown_to_owner"));
}

/**
 * Something shown to him outside a plain reply, such as a draft card, is part of the
 * conversation. Within a turn answered in code it waits so his message comes first.
 */
export function recordShownToOwner(text: string): void {
  const record = turns.getStore();
  if (record && !record.finished && !userMessageSavedAfter(record.since)) {
    record.shown.push(text);
    return;
  }
  saveMessage("assistant", text, null, unattributed(text, "shown_to_owner"));
}

const CUT_BODY_MARK = "\n[the rest of this body is not recorded here]";

/** The draft card he was shown, as conversation: who, subject and the body he read. */
export function shownDraftText(draft: {
  draftId: string;
  account: string;
  to: string;
  cc?: string;
  subject: string;
  body: string;
}): string {
  const characters = Array.from(draft.body);
  const cut = characters.length > ACTIVE_BODY_LIMIT;
  return [
    `${shownDraftHeader(draft.draftId)} · ${draft.account} mailbox]`,
    `To: ${draft.to}`,
    `Cc: ${draft.cc?.trim() || "none"}`,
    `Subject: ${draft.subject}`,
    "",
    cut ? `${characters.slice(0, ACTIVE_BODY_LIMIT).join("")}${CUT_BODY_MARK}` : draft.body,
  ].join("\n");
}

/** A card recorded by shownDraftText, read back. `complete` is false when its body was cut. */
export interface ShownDraft {
  account: "work" | "personal";
  to: string;
  cc: string;
  subject: string;
  body: string;
  complete: boolean;
}

export function parseShownDraft(draftId: string, text: string): ShownDraft | undefined {
  const prefix = `${shownDraftHeader(draftId)} · `;
  if (!text.startsWith(prefix)) return undefined;
  const match = /^(work|personal) mailbox\]\nTo: (.*)\nCc: (.*)\nSubject: (.*)\n\n([\s\S]*)$/.exec(text.slice(prefix.length));
  if (!match) return undefined;
  const [, account, to, cc, subject, recorded] = match as unknown as [string, "work" | "personal", string, string, string, string];
  const complete = !recorded.endsWith(CUT_BODY_MARK);
  return {
    account, to, cc: cc === "none" ? "" : cc, subject,
    body: complete ? recorded : recorded.slice(0, -CUT_BODY_MARK.length),
    complete,
  };
}
