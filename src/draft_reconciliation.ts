import { Api, InlineKeyboard, type Context } from "grammy";
import type { gmail_v1 } from "googleapis";
import { parseAddressList } from "./address_list.js";
import { config } from "./config.js";
import { db } from "./db.js";
import { draftClaimInProgress, draftTargetHash, emailOutcomeTime } from "./email_outcomes.js";
import { getGoogleAccount, type GoogleAccountId } from "./google/auth.js";
import { gmailClient } from "./google/mail.js";
import { awaitingApproval, declined, failedAction, noChange } from "./receipt.js";
import { installCaptionEditFallback, installOutgoingTextGuard } from "./telegram_io.js";
import { deliveryApi } from "./telegram_transport.js";
import { assertTestSeam } from "./test_seam.js";
import { holdForVoiceNote, postCard, type VoiceCard } from "./voice_cards.js";

/**
 * Owner-initiated reconciliation of draft writes whose outcome was never established
 * (draft_write_evidence rows left 'pending' by a crash or 'uncertain' by a lost response).
 *
 * Nothing here settles anything by itself. On his own message, the check reads what Gmail
 * shows for each unresolved write and posts one card per write with that evidence. Only
 * his tap on that card settles the row: 'completed' with the draft he picked, or
 * 'released' when he says nothing was saved. Every check and every decision is recorded
 * (draft_write_checks, draft_write_reconciliations). No row is expired, replayed or
 * released by code. A row this process is still attempting is never offered.
 */

interface UnresolvedWrite {
  id: string;
  account: string;
  operation: "created" | "updated";
  target_hash: string;
  draft_id: string | null;
  status: "pending" | "uncertain";
  observed_at: string;
}

/** What Gmail showed for one unresolved write: ids and times only, never a body or address. */
interface GmailEvidence {
  checked_at: string;
  attempted_at: string;
  operation: "created" | "updated";
  /** Drafts whose thread or recipients match the write's target (created). */
  matches?: Array<{ draft_id: string; saved_at: string | null; after_attempt: boolean }>;
  /** How many of the latest drafts were compared (created). */
  scanned?: number;
  /** The draft the update was for (updated). */
  draft?: { draft_id: string; exists: boolean; saved_at: string | null; after_attempt: boolean };
}

const MAX_CARDS = 5;
const SCANNED_DRAFTS = 25;
/** Clock slack between this machine and Gmail when comparing times. */
const SKEW_MS = 60_000;

let telegram: Api | undefined;

export function setDraftReconciliationTestApi(api: Api | undefined): void {
  assertTestSeam("setDraftReconciliationTestApi");
  telegram = api;
}

function reconciliationApi(): Api {
  if (!telegram) {
    telegram = deliveryApi(config.telegramBotToken);
    installCaptionEditFallback(telegram);
    installOutgoingTextGuard(telegram);
  }
  return telegram;
}

/** Unresolved writes he can settle: not one this process is attempting right now. */
export function unresolvedDraftWrites(account?: string): UnresolvedWrite[] {
  const rows = db.prepare(`SELECT id, account, operation, target_hash, draft_id, status, observed_at
    FROM draft_write_evidence WHERE status IN ('pending','uncertain') ${account ? "AND account = ?" : ""}
    ORDER BY observed_at`).all(...(account ? [account] : [])) as UnresolvedWrite[];
  return rows.filter(row => !draftClaimInProgress(row.id));
}

function sqliteTime(value: string): number {
  return new Date(value.includes("T") ? value : `${value.replace(" ", "T")}Z`).getTime();
}

function gmailTime(internalDate: string | null | undefined): string | null {
  const ms = Number(internalDate);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

function header(message: gmail_v1.Schema$Message | undefined, name: string): string {
  return message?.payload?.headers?.find(item => (item.name ?? "").toLowerCase() === name)?.value ?? "";
}

/** The same target keys writeGmailDraft hashed: the thread id, or the sorted To addresses. */
function draftTargets(message: gmail_v1.Schema$Message | undefined): string[] {
  const keys: string[] = [];
  if (message?.threadId) keys.push(draftTargetHash(message.threadId));
  const to = header(message, "to");
  const recipients = parseAddressList(to).map(item => item.email.toLowerCase()).sort().join(",");
  if (recipients || to) keys.push(draftTargetHash(recipients || to));
  return keys;
}

/** Reads Gmail for one write. Throws when Gmail can't be read: no evidence, no card. */
async function gmailEvidence(row: UnresolvedWrite): Promise<GmailEvidence> {
  const account = await getGoogleAccount(row.account as GoogleAccountId);
  const gmail = gmailClient(account);
  const attempted = sqliteTime(row.observed_at);
  const after = (saved: string | null): boolean => saved !== null && new Date(saved).getTime() >= attempted - SKEW_MS;
  const base = { checked_at: new Date().toISOString(), attempted_at: new Date(attempted).toISOString(), operation: row.operation };
  if (row.operation === "updated" && row.draft_id) {
    try {
      const draft = await gmail.users.drafts.get({ userId: "me", id: row.draft_id, format: "metadata" });
      const saved = gmailTime(draft.data.message?.internalDate);
      return { ...base, draft: { draft_id: row.draft_id, exists: true, saved_at: saved, after_attempt: after(saved) } };
    } catch (error) {
      const status = Number((error as { code?: unknown; response?: { status?: unknown } })?.response?.status ?? (error as { code?: unknown })?.code);
      if (status === 404) return { ...base, draft: { draft_id: row.draft_id, exists: false, saved_at: null, after_attempt: false } };
      throw error;
    }
  }
  const listed = await gmail.users.drafts.list({ userId: "me", maxResults: SCANNED_DRAFTS });
  const matches: NonNullable<GmailEvidence["matches"]> = [];
  for (const item of listed.data.drafts ?? []) {
    if (!item.id) continue;
    const draft = await gmail.users.drafts.get({ userId: "me", id: item.id, format: "metadata" });
    if (!draftTargets(draft.data.message).includes(row.target_hash)) continue;
    const saved = gmailTime(draft.data.message?.internalDate);
    matches.push({ draft_id: item.id, saved_at: saved, after_attempt: after(saved) });
  }
  return { ...base, matches, scanned: listed.data.drafts?.length ?? 0 };
}

function ist(iso: string | null | undefined): string {
  return iso ? `${emailOutcomeTime(iso) ?? iso} IST` : "an unknown time";
}

function day(iso: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" }).format(new Date(iso));
}

/** The card: what was attempted, what Gmail shows, and his choices. Code's words only. */
function cardFor(checkId: number, row: UnresolvedWrite, evidence: GmailEvidence): { text: string; keyboard: InlineKeyboard } {
  const what = row.operation === "created" ? "draft creation" : "draft update";
  const lines = [
    `Unresolved ${what} · ${row.account} mailbox · attempted ${day(evidence.attempted_at)} at ${ist(evidence.attempted_at)}`,
    `What Gmail shows (checked ${ist(evidence.checked_at)}):`,
  ];
  const keyboard = new InlineKeyboard();
  if (evidence.draft) {
    const { exists, saved_at, after_attempt } = evidence.draft;
    lines.push(exists
      ? `- The draft exists. Gmail last saved it at ${ist(saved_at)}, ${after_attempt ? "after" : "before"} the attempt.`
      : "- The draft no longer exists in Gmail.");
    if (exists) keyboard.text("The update went through", `dwr:${checkId}:s:0`).row();
  } else {
    const matches = evidence.matches ?? [];
    if (matches.length === 0) {
      lines.push(`- No draft to this ${row.operation === "created" ? "thread or recipient" : "target"} among your ${evidence.scanned ?? 0} latest drafts.`);
    }
    matches.slice(0, 3).forEach((match, index) => {
      lines.push(`- Draft ${index + 1}: saved at ${ist(match.saved_at)}, ${match.after_attempt ? "after" : "before"} the attempt.`);
      keyboard.text(`Draft ${index + 1} is the one`, `dwr:${checkId}:s:${index}`).row();
    });
  }
  keyboard.text(row.operation === "created" ? "Nothing was saved" : "The update didn't land", `dwr:${checkId}:r`);
  lines.push("", "Nothing changes until you tap. Settling it lets me write to this draft or recipient again.");
  return { text: lines.join("\n"), keyboard };
}

/**
 * check_unresolved_draft_writes: his own message only (the dispatcher's own-turn mark).
 * Reads Gmail and posts a card per unresolved write. Settles nothing.
 */
export async function checkUnresolvedDraftWrites(
  input: { account?: string },
  turn: { ownTurn?: boolean; confirmation?: { chatId: number; messageId: number } },
): Promise<string> {
  if (turn.ownTurn !== true || !turn.confirmation) {
    return declined("Not checked: only Vishnu's own chat message can start this.",
      "Not checked: unresolved draft writes are checked only from your own message.");
  }
  const rows = unresolvedDraftWrites(input.account);
  if (rows.length === 0) {
    return noChange("No draft write is unresolved.", "No draft write is waiting to be settled.");
  }
  const chatId = turn.confirmation.chatId;
  let posted = 0;
  let unread = 0;
  for (const row of rows.slice(0, MAX_CARDS)) {
    let evidence: GmailEvidence;
    try {
      evidence = await gmailEvidence(row);
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`draft reconciliation: Gmail read failed (${errorType}) for ${row.id}.`);
      unread += 1;
      continue;
    }
    const checkId = Number(db.prepare(`INSERT INTO draft_write_checks (evidence_id, evidence_json) VALUES (?, ?)`)
      .run(row.id, JSON.stringify(evidence)).lastInsertRowid);
    const { text, keyboard } = cardFor(checkId, row, evidence);
    const card: VoiceCard = {
      text, caption: text, keyboard, wholeText: true,
      onPosted: (messageId) => {
        db.prepare("UPDATE draft_write_checks SET card_chat_id = ?, card_message_id = ? WHERE id = ?").run(chatId, messageId, checkId);
      },
    };
    if (holdForVoiceNote(card)) {
      posted += 1;
      continue;
    }
    try {
      await postCard(reconciliationApi(), chatId, card);
      posted += 1;
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`draft reconciliation: card failed (${errorType}) for ${row.id}.`);
    }
  }
  const more = rows.length > MAX_CARDS ? ` ${rows.length - MAX_CARDS} more remain; ask again after settling these.` : "";
  if (posted === 0) {
    return failedAction(`No card posted: Gmail couldn't be read or the card failed for every unresolved write (${unread} unread). Nothing was settled.`,
      "I couldn't check Gmail for the unresolved draft writes just now, so nothing was settled. Try again shortly.");
  }
  return awaitingApproval(
    `Posted ${posted} card(s) with what Gmail shows for each unresolved draft write. Nothing is settled until Vishnu taps.${more}`,
    `${posted === 1 ? "A card shows" : `${posted} cards show`} what Gmail has for ${posted === 1 ? "the unresolved draft write" : "each unresolved draft write"}. Nothing is settled until you tap.${unread ? ` I couldn't read Gmail for ${unread} of them.` : ""}${more}`,
  );
}

/**
 * His tap on a reconciliation card (dwr:<check>:s:<match> or dwr:<check>:r). Owner-only by
 * the bot's middleware. Settles the row from the evidence that card showed, once, only if
 * it is still unresolved and not being attempted, and records the decision.
 */
export async function handleDraftReconciliationCallback(ctx: Context): Promise<void> {
  await ctx.answerCallbackQuery().catch(() => undefined);
  const match = /^dwr:(\d+):(?:s:(\d)|(r))$/.exec(ctx.callbackQuery?.data ?? "");
  const messageId = ctx.callbackQuery?.message?.message_id;
  const check = match ? db.prepare("SELECT id, evidence_id, evidence_json, card_chat_id, card_message_id FROM draft_write_checks WHERE id = ?")
    .get(Number(match[1])) as { id: number; evidence_id: string; evidence_json: string; card_chat_id: number | null; card_message_id: number | null } | undefined : undefined;
  let text: string;
  if (!match || !check || !ctx.from || (check.card_message_id !== null && check.card_message_id !== messageId)) {
    text = "That card is out of date. Ask me to check unresolved draft writes again.";
  } else {
    const evidence = JSON.parse(check.evidence_json) as GmailEvidence;
    const release = match[3] === "r";
    const picked = release ? undefined : evidence.draft?.exists ? evidence.draft.draft_id : evidence.matches?.[Number(match[2])]?.draft_id;
    text = db.transaction((): string => {
      const row = db.prepare("SELECT status FROM draft_write_evidence WHERE id = ?").get(check.evidence_id) as { status: string } | undefined;
      if (!row || (row.status !== "pending" && row.status !== "uncertain")) return "Already settled earlier. Nothing changed.";
      if (draftClaimInProgress(check.evidence_id)) return "That write is being attempted right now. Nothing changed.";
      if (!release && !picked) return "That choice no longer matches what Gmail showed. Nothing changed.";
      const decision = release ? "released" : "completed";
      const settled = db.prepare(`UPDATE draft_write_evidence SET status = ?, draft_id = coalesce(?, draft_id), observed_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status IN ('pending','uncertain')`).run(decision, picked ?? null, check.evidence_id);
      if (settled.changes !== 1) return "Already settled earlier. Nothing changed.";
      db.prepare(`INSERT INTO draft_write_reconciliations
        (evidence_id, previous_status, decision, draft_id, evidence_json, card_chat_id, card_message_id, decided_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(check.evidence_id, row.status, decision, picked ?? null, check.evidence_json,
          ctx.chat?.id ?? check.card_chat_id, messageId ?? check.card_message_id, ctx.from!.id);
      console.log(`draft reconciliation: ${check.evidence_id} ${row.status} -> ${decision} by owner`);
      return release
        ? "Settled: recorded that nothing was saved. I can write to this draft or recipient again."
        : "Settled: recorded the draft as saved. I can write to this draft or recipient again.";
    }).immediate();
  }
  await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => undefined);
  await ctx.reply(text).catch(() => undefined);
}
