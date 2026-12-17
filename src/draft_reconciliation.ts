import { reportTap } from "./outcome_records.js";
import type { OutcomeState } from "./receipt.js";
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
 *
 * A candidate is only ever "possible": timing and target fit, nothing proves it. A draft
 * the evidence rules out is not offered, a cut-short search says so, and only the newest
 * check of a write can settle it.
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
  /** Drafts that fit the write's target and were saved after the attempt (created). */
  matches?: Array<{ draft_id: string; saved_at: string | null; after_attempt: boolean }>;
  /** How many drafts were compared (created). */
  scanned?: number;
  /** Same target but saved before the attempt or under another subject: not offered. */
  ruledOut?: number;
  /** Not every draft was read, so finding nothing proves less. */
  incomplete?: boolean;
  /** The draft the update was for (updated). */
  draft?: { draft_id: string; exists: boolean; saved_at: string | null; after_attempt: boolean };
}

const MAX_CARDS = 5;
const SHOWN_CANDIDATES = 3;
const PAGE_DRAFTS = 25;
const PAGES_PER_WRITE = 2;
/** Draft reads for one check, across every card, and when it stops reading. */
const READS_PER_CHECK = 40;
const READ_WINDOW_MS = 30_000;
const GMAIL_READ = { timeout: 8_000, retry: false } as const;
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

interface WriteLabel { recipient: string | null; subject: string | null }

/** Shown on the card and not stored with the evidence. */
interface DraftDisplay { to: string; subject: string }

interface ReadBudget { reads: number; until: number }

function writeLabel(id: string): WriteLabel {
  return db.prepare("SELECT recipient, subject FROM draft_write_labels WHERE evidence_id = ?").get(id) as WriteLabel | undefined
    ?? { recipient: null, subject: null };
}

/** A header as he would read it; "" when it can't be decoded here. */
function readable(value: string): string {
  const decoded = value.replace(/=\?utf-8\?b\?([^?]*)\?=\s*/gi, (_, data: string) => Buffer.from(data, "base64").toString("utf8"));
  return decoded.includes("=?") ? "" : decoded.replace(/\s+/g, " ").trim().slice(0, 80);
}

function displayOf(message: gmail_v1.Schema$Message | undefined): DraftDisplay {
  return { to: readable(header(message, "to")), subject: readable(header(message, "subject")) };
}

/** Reads Gmail for one write. Throws when Gmail can't be read: no evidence, no card. */
async function gmailEvidence(row: UnresolvedWrite, label: WriteLabel, budget: ReadBudget):
  Promise<{ evidence: GmailEvidence; shown: Map<string, DraftDisplay> }> {
  const shown = new Map<string, DraftDisplay>();
  const account = await getGoogleAccount(row.account as GoogleAccountId);
  const gmail = gmailClient(account);
  const attempted = sqliteTime(row.observed_at);
  const after = (saved: string | null): boolean => saved !== null && new Date(saved).getTime() >= attempted - SKEW_MS;
  const base = { checked_at: new Date().toISOString(), attempted_at: new Date(attempted).toISOString(), operation: row.operation };
  if (row.operation === "updated" && row.draft_id) {
    try {
      budget.reads -= 1;
      const draft = await gmail.users.drafts.get({ userId: "me", id: row.draft_id, format: "metadata" }, GMAIL_READ);
      const saved = gmailTime(draft.data.message?.internalDate);
      shown.set(row.draft_id, displayOf(draft.data.message));
      return { evidence: { ...base, draft: { draft_id: row.draft_id, exists: true, saved_at: saved, after_attempt: after(saved) } }, shown };
    } catch (error) {
      const status = Number((error as { code?: unknown; response?: { status?: unknown } })?.response?.status ?? (error as { code?: unknown })?.code);
      if (status === 404) return { evidence: { ...base, draft: { draft_id: row.draft_id, exists: false, saved_at: null, after_attempt: false } }, shown };
      throw error;
    }
  }
  // Searching by recipient reaches past the latest page; the target hash still decides.
  const q = label.recipient ? label.recipient.split(", ").map(address => `to:${address}`).join(" ") : undefined;
  const matches: NonNullable<GmailEvidence["matches"]> = [];
  let scanned = 0;
  let ruledOut = 0;
  let incomplete = false;
  let pageToken: string | undefined;
  for (let page = 0; page < PAGES_PER_WRITE; page += 1) {
    const listed = await gmail.users.drafts.list({ userId: "me", maxResults: PAGE_DRAFTS, q, pageToken }, GMAIL_READ);
    for (const item of listed.data.drafts ?? []) {
      if (!item.id) continue;
      if (budget.reads <= 0 || Date.now() > budget.until) {
        incomplete = true;
        break;
      }
      budget.reads -= 1;
      const draft = await gmail.users.drafts.get({ userId: "me", id: item.id, format: "metadata" }, GMAIL_READ);
      scanned += 1;
      if (!draftTargets(draft.data.message).includes(row.target_hash)) continue;
      const saved = gmailTime(draft.data.message?.internalDate);
      const display = displayOf(draft.data.message);
      const otherSubject = Boolean(label.subject && display.subject) && label.subject!.toLowerCase() !== display.subject.toLowerCase();
      if (!after(saved) || otherSubject) {
        ruledOut += 1;
        continue;
      }
      shown.set(item.id, display);
      matches.push({ draft_id: item.id, saved_at: saved, after_attempt: true });
    }
    pageToken = listed.data.nextPageToken ?? undefined;
    if (incomplete || !pageToken) break;
  }
  return { evidence: { ...base, matches, scanned, ruledOut, incomplete: incomplete || Boolean(pageToken) }, shown };
}

function ist(iso: string | null | undefined): string {
  return iso ? `${emailOutcomeTime(iso) ?? iso} IST` : "an unknown time";
}

function day(iso: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" }).format(new Date(iso));
}

/** The card: what was attempted, what Gmail shows, and his choices. Code's words only. */
function cardFor(checkId: number, row: UnresolvedWrite, evidence: GmailEvidence, label: WriteLabel, shown: Map<string, DraftDisplay>):
  { text: string; keyboard: InlineKeyboard } {
  const what = row.operation === "created" ? "draft creation" : "draft update";
  const live = row.draft_id ? shown.get(row.draft_id) : undefined;
  const to = label.recipient ?? live?.to;
  const subject = label.subject ?? live?.subject;
  const lines = [
    `Unresolved ${what} · ${row.account} mailbox · attempted ${day(evidence.attempted_at)} at ${ist(evidence.attempted_at)}`,
    to || subject ? `To: ${to || "not recorded"} · Subject: ${subject || "not recorded"}` : "Its recipient and subject weren't recorded.",
    ...(row.draft_id ? [`Draft id: ${row.draft_id}`] : []),
    `What Gmail shows (checked ${ist(evidence.checked_at)}):`,
  ];
  const keyboard = new InlineKeyboard();
  if (evidence.draft) {
    const { exists, saved_at, after_attempt } = evidence.draft;
    lines.push(!exists
      ? "- The draft no longer exists in Gmail, so I can't tell whether the update landed."
      : after_attempt
        ? `- The draft was last saved at ${ist(saved_at)}, after the attempt. That fits, but doesn't prove this update saved it.`
        : `- The draft was last saved at ${ist(saved_at)}, before the attempt, so the update doesn't appear to have landed.`);
    if (exists && after_attempt) keyboard.text("Treat the update as saved", `dwr:${checkId}:s:0`).row();
  } else {
    const matches = evidence.matches ?? [];
    matches.slice(0, SHOWN_CANDIDATES).forEach((match, index) => {
      const display = shown.get(match.draft_id);
      lines.push(`- Possible draft ${index + 1}: to ${display?.to || "unknown"}, "${display?.subject || "no readable subject"}", saved ${ist(match.saved_at)} (${match.draft_id}).`);
      keyboard.text(`Use possible draft ${index + 1}`, `dwr:${checkId}:s:${index}`).row();
    });
    if (matches.length > 0) lines.push("A possible match shares the recipient or thread and was saved after the attempt. That is not proof.");
    else lines.push(`- I found no matching draft in the ${evidence.scanned ?? 0} I read. That isn't proof that nothing was saved.`);
    if (matches.length > SHOWN_CANDIDATES) lines.push(`- ${matches.length - SHOWN_CANDIDATES} more possible drafts aren't shown. Check Gmail.`);
    if (evidence.ruledOut) lines.push(`- Not offered: ${evidence.ruledOut} with the same target, saved before the attempt or under another subject.`);
    if (evidence.incomplete) lines.push("- The search was cut short: there are drafts I didn't read.");
  }
  keyboard.text(row.operation === "created" ? "I checked: nothing was saved" : "I checked: the update didn't land", `dwr:${checkId}:r`);
  lines.push("", "Nothing changes until you tap. Check Gmail if unsure: clearing this lets me write again, which can duplicate a draft that was saved.");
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
  let reached = 0;
  const budget: ReadBudget = { reads: READS_PER_CHECK, until: Date.now() + READ_WINDOW_MS };
  for (const row of rows.slice(0, MAX_CARDS)) {
    if (budget.reads <= 0 || Date.now() > budget.until) break;
    reached += 1;
    const label = writeLabel(row.id);
    let evidence: GmailEvidence;
    let shown: Map<string, DraftDisplay>;
    try {
      ({ evidence, shown } = await gmailEvidence(row, label, budget));
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`draft reconciliation: Gmail read failed (${errorType}) for ${row.id}.`);
      unread += 1;
      continue;
    }
    const checkId = Number(db.prepare(`INSERT INTO draft_write_checks (evidence_id, evidence_json) VALUES (?, ?)`)
      .run(row.id, JSON.stringify(evidence)).lastInsertRowid);
    const { text, keyboard } = cardFor(checkId, row, evidence, label, shown);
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
      // A check he never saw must not retire the card he can still see.
      db.prepare("DELETE FROM draft_write_checks WHERE id = ?").run(checkId);
    }
  }
  const more = rows.length > reached ? ` ${rows.length - reached} more remain; ask again after settling these.` : "";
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
 * no newer check replaced it and the write is still unresolved and not being attempted,
 * and records the decision.
 */
export async function handleDraftReconciliationCallback(ctx: Context): Promise<void> {
  await ctx.answerCallbackQuery().catch(() => undefined);
  const match = /^dwr:(\d+):(?:s:(\d)|(r))$/.exec(ctx.callbackQuery?.data ?? "");
  const messageId = ctx.callbackQuery?.message?.message_id;
  const check = match ? db.prepare("SELECT id, evidence_id, evidence_json, card_chat_id, card_message_id FROM draft_write_checks WHERE id = ?")
    .get(Number(match[1])) as { id: number; evidence_id: string; evidence_json: string; card_chat_id: number | null; card_message_id: number | null } | undefined : undefined;
  let text: string;
  let state: OutcomeState = "declined";
  if (!match || !check || !ctx.from || (check.card_message_id !== null && check.card_message_id !== messageId)) {
    text = "That card is out of date. Ask me to check unresolved draft writes again.";
  } else {
    const evidence = JSON.parse(check.evidence_json) as GmailEvidence;
    const release = match[3] === "r";
    // Only a candidate saved after the attempt can be what the attempt produced.
    const candidate = evidence.draft ? (evidence.draft.exists ? evidence.draft : undefined) : evidence.matches?.[Number(match[2])];
    const picked = release || !candidate?.after_attempt ? undefined : candidate.draft_id;
    text = db.transaction((): string => {
      const row = db.prepare("SELECT status FROM draft_write_evidence WHERE id = ?").get(check.evidence_id) as { status: string } | undefined;
      if (!row || (row.status !== "pending" && row.status !== "uncertain")) return "Already settled earlier. Nothing changed.";
      if (db.prepare("SELECT 1 FROM draft_write_checks WHERE evidence_id = ? AND id > ? LIMIT 1").get(check.evidence_id, check.id)) {
        return "A newer check replaced that card. Use the latest one, or ask me to check again.";
      }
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
      db.prepare("DELETE FROM draft_write_labels WHERE evidence_id = ?").run(check.evidence_id);
      console.log(`draft reconciliation: ${check.evidence_id} ${row.status} -> ${decision} by owner`);
      // The only path that changes a record; every other return changed nothing.
      state = "completed";
      return release
        ? "Settled on your check: recorded that nothing was saved. I can write to this draft or recipient again."
        : "Settled on your choice: recorded that draft as the result. I can write to this draft or recipient again.";
    }).immediate();
  }
  await reportTap(ctx, "settle_draft_write", { state, line: text, resource: check ? `draft_write:${check.evidence_id}` : undefined });
}
