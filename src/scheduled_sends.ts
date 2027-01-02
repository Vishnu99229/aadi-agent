import { InlineKeyboard, type Context } from "grammy";
import { externalWritesOpen } from "./lifecycle.js";
import {
  commandApi,
  istSendTime,
  readThread,
  scheduledAcknowledged,
  scheduledSendVerdict,
  scheduledWhen,
  writeAndSend,
  type CommandRequest,
  type RecipientSlot,
} from "./command_email.js";
import { nameTokens, scheduledTargetWords } from "./command_logic.js";
import { resolveRecipient } from "./command_recipients.js";
import { config } from "./config.js";
import {
  claimDraftDelivery,
  claimScheduledSend,
  getScheduledSend,
  listSendingScheduledSends,
  releaseScheduledSendClaim,
  settleRejectedScheduledSend,
  holdScheduledSend,
  listDueScheduledSends,
  listOpenScheduledSends,
  listScheduledSendsWithClosedTask,
  listStaleScheduledSends,
  markTaskDone,
  recordScheduledSendSent,
  releaseHeldScheduledSend,
  retryScheduledSend,
  transitionScheduledSend,
  type ScheduledSendRecord,
  holdScheduledSendForConfirm,
  writeScheduledCopy,
} from "./db.js";
import { formatMailbox, formatMailboxList } from "./draft_recipients.js";
import type { ParsedMailbox } from "./mail_helpers.js";
import { loadFollowupSelfAddresses } from "./mail_helpers.js";
import { isNameFromAddress } from "./address_list.js";
import { getGoogleAccount } from "./google/auth.js";
import { gmailClient } from "./google/mail.js";
import { everyMs, type IntervalJob } from "./scheduler.js";
import { retireDraftApproval } from "./approvals.js";
import { allowInboundCommands } from "./security/owner_lock.js";
import { allowOwnerChatCancelScheduledSend } from "./security/send_approval.js";
import { recipientFingerprint } from "./security/send_decision.js";
import { cardRecipientsForMessage, recentSendWarningsForMessage } from "./db.js";
import { postConfirmCard, scheduleCardKey, type ConfirmCardSpec } from "./confirm_cards.js";
import type { ToolTurn } from "./tools/index.js";
import { noteEmailNotice, oneLine, recordEmailOutcome, scheduleLineKind, scheduleResultLine } from "./email_outcomes.js";
import { receiptText, textWithReceipt, wholeSpan, type ComposedText, type ExecutionRef } from "./provenance.js";
import { editPresented, present } from "./receipt_delivery.js";
import { NOT_SHOWN_TO_HIM, toolOutcome } from "./receipt.js";
import { applyToSchedule, getPendingAction, savePendingAction, scheduledEmailCopy, scheduleSyncNotice, unauthorizedScheduleChange } from "./action_context.js";
import { addressIn } from "./command_logic.js";

const TYPED_ADDRESS = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
import { sameConversation } from "./subject_logic.js";
import { composeGreeting, greetingNames, threadIdentityNames, type RecipientNameClaim } from "./email_grounding.js";
import { OWNER_NAME } from "./profile.js";

const TICK_INTERVAL_MS = 60 * 1000;
const TICK_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_FIRES_PER_TICK = 3;
const RETRY_AFTER_MS = 15 * 60 * 1000;
const STALE_CLAIM_MS = 30 * 60 * 1000;
const LATE_AFTER_MS = 10 * 60 * 1000;
const MAX_HOLD_BUTTONS = 8;
/** Corrections that land while a copy is being prepared. Past this, the next tick carries on. */
const MAX_PREPARE_RESTARTS = 3;
const IST_OFFSET_MS = 330 * 60 * 1000;

async function tell(text: string, keyboard?: InlineKeyboard): Promise<void> {
  try {
    await commandApi().sendMessage(
      config.ownerTelegramId,
      text,
      keyboard ? { reply_markup: keyboard } : {},
    );
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Scheduled send notice failed (${errorType})`);
  }
}

function requestOf(row: ScheduledSendRecord): CommandRequest {
  return JSON.parse(row.request) as CommandRequest;
}

function finalizedCopy(request: CommandRequest): { subject: string; body: string } | undefined {
  const saved = request as CommandRequest & { finalBody?: string; finalSubject?: string };
  if (typeof saved.finalBody !== "string" || !saved.finalBody.trim()) {
    return undefined;
  }
  return {
    subject: saved.finalSubject?.trim() || request.subject?.trim() || "Update",
    body: saved.finalBody,
  };
}

/** Whether a slot still points at the same person, or what to ask him. */
export type RecheckResult =
  | { ok: true }
  | { ok: false; slotIndex: number; options: ParsedMailbox[]; reason: string };

function sameAddresses(left: readonly ParsedMailbox[], right: readonly ParsedMailbox[]): boolean {
  const known = new Set(right.map((item) => item.email));
  return left.every((item) => known.has(item.email));
}

/** Looks each recipient up again. A choice he already made stands, unless a new
 *  address has appeared that he never saw. */
async function recheckRecipients(request: CommandRequest): Promise<RecheckResult> {
  const gmail = gmailClient(await getGoogleAccount(request.account));
  const selfAddresses = await loadFollowupSelfAddresses();
  const thread = request.threadId
    ? await readThread(gmail, request.threadId).catch(() => undefined)
    : undefined;
  const slots: RecipientSlot[] = [...request.to, ...request.cc];
  for (let slotIndex = 0; slotIndex < slots.length; slotIndex += 1) {
    const slot = slots[slotIndex]!;
    const stored = slot.mailbox!;
    const match = await resolveRecipient({
      gmail,
      query: slot.query,
      selfAddresses,
      threadMailboxes: thread?.mailboxes,
    });
    if (match.kind === "one" && match.mailbox.email === stored.email) {
      continue;
    }
    if (
      match.kind === "many" &&
      match.options.some((item) => item.email === stored.email) &&
      sameAddresses(match.options, slot.seen ?? [])
    ) {
      continue;
    }
    const found = match.kind === "one" ? [match.mailbox] : match.kind === "many" ? match.options : [];
    const options = [stored, ...found.filter((item) => item.email !== stored.email)];
    return {
      ok: false,
      slotIndex,
      options,
      reason:
        match.kind === "none"
          ? `I can't find "${slot.query}" any more`
          : match.kind === "one"
            ? `"${slot.query}" now points to a different address`
            : `"${slot.query}" now matches ${match.options.length} addresses`,
    };
  }
  return { ok: true };
}

/** The schedule's current To and Cc, as a card shows them. */
function peopleOf(request: CommandRequest): { to: string; cc: string } {
  const mailboxes = (slots: readonly RecipientSlot[]) => slots.flatMap((slot) => (slot.mailbox ? [slot.mailbox] : []));
  return { to: formatMailboxList(mailboxes(request.to)), cc: formatMailboxList(mailboxes(request.cc)) };
}

/** A card whose buttons confirm who it goes to, through the one card builder. */
async function tellCard(spec: ConfirmCardSpec): Promise<void> {
  try {
    await postConfirmCard(spec, { api: commandApi() });
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Scheduled sends: card not posted (${errorType})`);
  }
}

/** Everyone a scheduled email would go to now (To and Cc), lowercased. */
function recipientsOf(request: CommandRequest): string[] {
  return [...new Set([...request.to, ...request.cc].flatMap((slot) => (slot.mailbox ? [slot.mailbox.email.toLowerCase()] : [])))];
}

/** False when the row changed or ended while its recipients were being checked. */
async function hold(row: ScheduledSendRecord, request: CommandRequest, check: Extract<RecheckResult, { ok: false }>): Promise<boolean> {
  const slots = [...request.to, ...request.cc];
  slots[check.slotIndex]!.options = check.options;
  if (!holdScheduledSend(row.id, JSON.stringify(request), row.request)) {
    return false;
  }
  console.log(`Scheduled send ${row.id}: status -> held`);
  await tellCard({
    kind: "schedule_pick",
    scheduleId: row.id,
    slotIndex: check.slotIndex,
    options: check.options.slice(0, MAX_HOLD_BUTTONS),
    headline: `Held, not sent: ${row.item_text}\n${check.reason}. Who should it go to?`,
  });
  return true;
}

/** A newer saved version of a row still waiting to go, or nothing. */
function newerVersion(prepared: ScheduledSendRecord): ScheduledSendRecord | undefined {
  const latest = getScheduledSend(prepared.id);
  return latest && latest.status === "scheduled" && latest.request !== prepared.request ? latest : undefined;
}

function isDue(row: ScheduledSendRecord, now: Date): boolean {
  return new Date(row.send_at).getTime() <= now.getTime();
}

/** Writes it fresh, then sends. The claim sits right before Gmail and names the exact
 *  version this copy was prepared from, so a cancel by any route up to that moment stops
 *  it, and a correction saved meanwhile throws this copy away for one built from the new
 *  version. */
export async function fireScheduledSend(due: ScheduledSendRecord, now: Date, restarts = 0): Promise<void> {
  const row = getScheduledSend(due.id);
  if (!row || row.status !== "scheduled") {
    return;
  }
  // He can move it after it was found due, or while a copy was being prepared: it then waits
  // for its new time like any other.
  if (!isDue(row, now)) {
    console.log(`Scheduled send ${row.id}: not due yet, it was moved to ${row.send_at}`);
    return;
  }
  const request = requestOf(row);
  const check = await recheckRecipients(request);
  if (!check.ok) {
    if (!(await hold(row, request, check))) {
      await prepareAgain(row, now, restarts);
    }
    return;
  }
  // Only people he confirmed when he scheduled it, or known now, receive it. A new
  // address waits on his Confirm instead of going out.
  const verdict = await scheduledSendVerdict(request);
  if (verdict.action !== "send") {
    if (newerVersion(row)) {
      // Moved or changed during the check: the version checked is not the one that stands.
      await prepareAgain(row, now, restarts);
      return;
    }
    if (holdScheduledSendForConfirm(row.id)) {
      const newAddresses = verdict.action === "card" ? verdict.newAddresses : [];
      // Aadi emailed someone on its To within the last 30 minutes: he confirms another.
      const recentSends = verdict.action === "card" ? verdict.recentSends ?? [] : [];
      console.log(`Scheduled send ${row.id}: status -> held for confirm${recentSends.length > 0 ? " (recent send)" : ""}`);
      await tellCard({
        kind: "schedule_confirm",
        scheduleId: row.id,
        ...peopleOf(request),
        headline: newAddresses.length > 0 || recentSends.length === 0
          ? `Held, not sent: ${row.item_text}\nNew address: ${newAddresses.join(", ") || "unconfirmed"}. Tap Confirm to send it.`
          : `Held, not sent: ${row.item_text}\nTap Confirm to send it.`,
        recentSends,
      });
    }
    return;
  }
  const late = now.getTime() - new Date(row.send_at).getTime() > LATE_AFTER_MS;
  const snapshot = finalizedCopy(request);
  // This attempt's claim, if it takes one: when, and what the row was before.
  const claimedAt = now.toISOString();
  const claim: { from?: "scheduled" | "held" } = {};
  const outcome = await writeAndSend(
    snapshot
      ? request
      : {
          ...request,
          instruction: `${request.instruction}\n(He asked for this earlier, to go out now. Reflect anything that has changed since.)`,
        },
    `sched:${row.id}`,
    { chatId: row.confirm_chat, messageId: row.confirm_message },
    now,
    {
      beforeSend: () => {
        if (request.draftId) {
          const draft = claimDraftDelivery(request.draftId, request.account, claimedAt, {
            scheduleId: row.id,
            request: row.request,
          });
          claim.from = draft.state === "claimed" ? draft.from : undefined;
        } else {
          claim.from = claimScheduledSend(row.id, claimedAt, row.request) ? "scheduled" : undefined;
        }
        return claim.from !== undefined;
      },
      note: late ? `This went out late: it was due ${scheduledWhen(row.send_at)}.` : undefined,
      prepared: snapshot,
      explicitSubject: request.subjectEdited ? request.finalSubject || request.subject : undefined,
      verdict,
      // Rechecked right before Gmail: a send to them since this verdict holds it.
      acknowledged: scheduledAcknowledged(request),
      holdOnRecentSend: true,
    },
  );
  if ((outcome.result === "recent_send" || outcome.result === "write_failed" || outcome.result === "not_sent") && newerVersion(row)) {
    // Stopped before the claim, and he has moved or changed it since: use the new version.
    await prepareAgain(row, now, restarts);
    return;
  }
  if (outcome.result === "recent_send") {
    // Someone on To was emailed while this was being prepared: he confirms another.
    if (holdScheduledSendForConfirm(row.id)) {
      console.log(`Scheduled send ${row.id}: status -> held for confirm (recent send at delivery)`);
      await tellCard({
        kind: "schedule_confirm",
        scheduleId: row.id,
        ...peopleOf(request),
        headline: `Held, not sent: ${row.item_text}\nTap Confirm to send it.`,
        recentSends: outcome.recentSends ?? [],
      });
    }
    return;
  }
  if (outcome.result === "postponed") {
    // Shutdown began and the gate refused it before Gmail: nothing went out. Not a
    // failure: its claim is undone as it was, keeping its time, request and retry state,
    // so the next process sends it once. Nothing to tell him.
    if (claim.from && releaseScheduledSendClaim(row.id, claimedAt, claim.from)) {
      console.log(`Scheduled send ${row.id}: postponed, Aadi is restarting; nothing was sent, status -> ${claim.from}`);
    } else {
      // Not released: the claim stays, and the stale-claim check reports it as unconfirmed.
      console.error(`Scheduled send ${row.id}: postponed, but its claim could not be released`);
    }
    return;
  }
  if (outcome.result === "rejected") {
    // Gmail answered and refused it: nothing went out. Failed and unclaimed in one
    // statement, for this attempt's claim only, so nothing is left unresolved. Never
    // retried by itself; he is told, and the task stays as his reminder.
    if (claim.from && settleRejectedScheduledSend(row.id, claimedAt)) {
      console.log(`Scheduled send ${row.id}: status -> failed (Gmail refused it)`);
    } else {
      console.error(`Scheduled send ${row.id}: Gmail refused it, but its claim could not be settled`);
    }
    await tell(`${row.item_text}\n${outcome.text}\nIt's still on your task list.`);
    return;
  }
  if (outcome.result === "sent") {
    recordScheduledSendSent(row.id, outcome.messageId ?? null);
    markTaskDone(row.task_id);
    if (request.draftId) {
      await retireDraftApproval(request.draftId, request.account);
    }
    console.log(`Scheduled send ${row.id}: status -> sent`);
    return;
  }
  if (outcome.result === "cancelled") {
    await prepareAgain(row, now, restarts);
    return;
  }
  if (outcome.result === "write_failed") {
    const failures = retryScheduledSend(row.id, new Date(now.getTime() + RETRY_AFTER_MS).toISOString());
    console.log(`Scheduled send ${row.id}: writer failed, retrying`);
    if (failures === 1) {
      await tell(`Not sent yet: ${row.item_text}\nI couldn't write it (Claude didn't answer). I'll keep trying every 15 minutes, and you can still cancel it.`);
    }
    return;
  }
  if (outcome.result === "recipient_unconfirmed") {
    // This version was blocked before it could claim the schedule. A newer
    // version or another worker's claim belongs to its own delivery attempt.
    const current = getScheduledSend(row.id);
    if (current?.status !== "scheduled" || current.request !== row.request) return;
  }
  transitionScheduledSend(row.id, ["scheduled", "sending"], "failed");
  console.log(`Scheduled send ${row.id}: status -> failed`);
  await tell(`${row.item_text}\n${outcome.text}\nIt's still on your task list.`);
}

/** The copy just prepared is stale or was refused. Nothing was sent, so start again from
 *  the version he saved last; a cancelled or held row stays as it is. */
async function prepareAgain(prepared: ScheduledSendRecord, now: Date, restarts: number): Promise<void> {
  const latest = newerVersion(prepared);
  if (!latest) {
    return;
  }
  if (restarts >= MAX_PREPARE_RESTARTS) {
    console.log(`Scheduled send ${prepared.id}: still changing, next check picks it up`);
    return;
  }
  console.log(`Scheduled send ${prepared.id}: changed while preparing, using the latest version`);
  await fireScheduledSend(latest, now, restarts + 1);
}

/** One minute's work: closed tasks cancel, stuck sends are reported and never resent,
 *  then whatever is due goes out. Due rows wait for the phone if it was off. */
export async function runScheduledSendTick(now = new Date()): Promise<void> {
  if (!config.sendOnCommandEnabled) {
    return;
  }
  for (const row of listScheduledSendsWithClosedTask()) {
    if (transitionScheduledSend(row.id, ["scheduled", "held"], "cancelled")) {
      console.log(`Scheduled send ${row.id}: status -> cancelled reason=task_closed`);
      await tell(`Cancelled, nothing was sent: ${row.item_text}\nIts task was closed.`);
    }
  }
  const cutoff = new Date(now.getTime() - STALE_CLAIM_MS).toISOString();
  for (const row of listStaleScheduledSends(cutoff)) {
    if (transitionScheduledSend(row.id, ["sending"], "failed")) {
      console.log(`Scheduled send ${row.id}: status -> failed reason=unconfirmed`);
      await tell(`I can't confirm this went out, and I won't resend it. Check your Sent mail: ${row.item_text}`);
    }
  }
  for (const row of listDueScheduledSends(now.toISOString(), MAX_FIRES_PER_TICK)) {
    // Shutdown has begun: a due send is not started (no claim, nothing sent); the
    // next process picks it up.
    if (!externalWritesOpen()) {
      console.log(`Scheduled send ${row.id}: not started, Aadi is restarting`);
      break;
    }
    try {
      await fireScheduledSend(row, now);
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`Scheduled send ${row.id}: fire failed (${errorType})`);
      if (getScheduledSend(row.id)?.status === "scheduled") {
        retryScheduledSend(row.id, new Date(now.getTime() + RETRY_AFTER_MS).toISOString());
      }
    }
  }
}

function cancelRow(row: ScheduledSendRecord, onCancelled?: () => void): boolean {
  if (!transitionScheduledSend(row.id, ["scheduled", "held"], "cancelled")) {
    return false;
  }
  onCancelled?.();
  markTaskDone(row.task_id);
  console.log(`Scheduled send ${row.id}: status -> cancelled`);
  return true;
}

/** One open schedule in a list, saying so when it only waits for his tap. */
function openLine(row: ScheduledSendRecord): string {
  return `${row.item_text}${row.status === "held" ? " (held, waiting on you)" : ""}`;
}

function matchesTarget(row: ScheduledSendRecord, words: readonly string[]): boolean {
  const request = requestOf(row);
  const known = new Set(
    nameTokens(
      [
        row.item_text,
        ...[...request.to, ...request.cc].flatMap((slot) => [
          slot.query,
          slot.mailbox?.name ?? "",
          (slot.mailbox?.email ?? "").replace("@", " "),
        ]),
      ].join(" "),
    ),
  );
  return words.length > 0 && words.every((word) => known.has(word));
}

/** Cancels a scheduled send the model read he means: by target, or every one with `all`. */
export function cancelScheduledSendFromTool(
  target: string,
  turn: Pick<ToolTurn, "confirmation" | "userText" | "scheduledChanges">,
  all = false,
): string {
  allowOwnerChatCancelScheduledSend(turn.confirmation);
  const rows = listOpenScheduledSends();
  const list = (items: readonly ScheduledSendRecord[]) => items.map((row) => `- ${row.item_text}`).join("\n");
  const listOpen = (items: readonly ScheduledSendRecord[]) => items.map((row) => `- ${openLine(row)}`).join("\n");
  const everything = all;
  const words = scheduledTargetWords(target);
  const matched = everything ? rows : rows.filter((row) => matchesTarget(row, words));
  const inProgress = everything ? listSendingScheduledSends() : [];
  if (matched.length === 0) {
    // One he means may already be claimed for delivery: say so rather than "no match".
    const claimed = everything ? inProgress : listSendingScheduledSends().filter((row) => matchesTarget(row, words));
    if (claimed.length > 0) {
      return tooLateToCancel(claimed[0]!);
    }
    noteEmailNotice(rows.length === 0 ? "No scheduled emails were open to cancel." : "I couldn't match a schedule to cancel.");
    return toolOutcome("no_op", rows.length === 0
      ? "Nothing cancelled: there are no scheduled emails."
      : `Nothing cancelled: no scheduled email matches "${target}". Scheduled:\n${listOpen(rows)}`);
  }
  if (matched.length > 1 && !everything) {
    return toolOutcome("refused", `Nothing cancelled yet: "${target}" matches more than one. Ask ${OWNER_NAME} which:\n${listOpen(matched)}`);
  }
  const unauthorized = unauthorizedScheduleChange(matched, turn);
  if (unauthorized) return toolOutcome("refused", `Nothing cancelled: ${unauthorized}`);
  const cancelled: ScheduledSendRecord[] = [];
  const missed = inProgress.map(scheduleResultLine);
  for (const row of matched) {
    // Retain the change if cleanup or a later cancellation fails.
    // Recorded for the turn's evidence, not shown: the model tells him.
    if (cancelRow(row, () => {
      recordEmailOutcome(`cancel_schedule:${row.id}`, `Cancelled: ${oneLine(row.item_text)}`, undefined, row.id, { shown: false });
    })) {
      cancelled.push(row);
    } else {
      missed.push(scheduleResultLine(getScheduledSend(row.id)));
    }
  }
  if (cancelled.length > 0) {
    const partial = missed.length ? `Other requests I couldn't cancel:\n${missed.join("\n")}` : "";
    if (partial) noteEmailNotice(partial);
    return toolOutcome("ok", [`Cancelled:\n${list(cancelled)}`, partial, NOT_SHOWN_TO_HIM].filter(Boolean).join("\n"));
  }
  if (matched.length === 1 && !inProgress.length) return tooLateToCancel(matched[0]!);
  const line = `Nothing cancelled.\n${missed.join("\n")}`;
  noteEmailNotice(line);
  return toolOutcome("no_op", line);
}

/**
 * His change to a scheduled email: its send time, or the words and people of one scheduled
 * with no Gmail draft (one bound to a draft changes those through update_draft, so the draft
 * and the scheduled copy stay one email). What to change is the model's reading of his
 * message; code decides which email (the one this chat is on, or a unique target match),
 * refuses an address he did not type in this message, and copies the change in one write,
 * or reports it as too late. A new address is still held for his Confirm at send time, and
 * a new time never confirms anything. Nothing is sent here.
 */
export async function editScheduledSendFromTool(
  input: ScheduledEditInput,
  turn: Pick<ToolTurn, "confirmation" | "userText" | "scheduledChanges">,
): Promise<string> {
  const effects: ScheduledEditEffects = {};
  const result = await runScheduledEdit(input, turn, effects);
  // Its Confirm card said the old time: show him one that says the new time.
  if (effects.movedWhileHeld !== undefined) await showHeldTime(effects.movedWhileHeld);
  return result;
}

interface ScheduledEditEffects {
  /** The job whose time moved while it waits for his tap. */
  movedWhileHeld?: number;
}

/** A Confirm card with the time a held email now has. It confirms exactly what the last one did. */
async function showHeldTime(id: number): Promise<void> {
  const row = getScheduledSend(id);
  if (row?.status !== "held") return;
  const request = requestOf(row);
  // Waiting for him to pick an address: that card asks only who, and still stands.
  if ([...request.to, ...request.cc].some((slot) => slot.options)) return;
  await tellCard({
    kind: "schedule_confirm",
    scheduleId: id,
    ...peopleOf(request),
    headline: `Not sent, waiting on your Confirm: ${row.item_text}\nTap Confirm to schedule for ${scheduledWhen(row.send_at)}.`,
  });
}

async function runScheduledEdit(
  input: ScheduledEditInput,
  turn: Pick<ToolTurn, "confirmation" | "userText" | "scheduledChanges">,
  effects: ScheduledEditEffects,
): Promise<string> {
  const first = editScheduledSend(input, turn, effects);
  if (typeof first === "string") return first;
  // The greeting check needs the reply's thread: read once, in that email's own mailbox,
  // then the edit is decided again from the current rows, so nothing is written before it.
  let names = new Map<string, string[]>();
  try {
    names = await threadIdentityNames(gmailClient(await getGoogleAccount(first.account)), first.threadId);
  } catch (error) {
    console.log(`edit_scheduled_email: thread names unavailable (${error instanceof Error ? error.name : "UnknownError"})`);
  }
  const second = editScheduledSend(input, turn, effects, names);
  return typeof second === "string" ? second : toolOutcome("failed", "Nothing changed: the scheduled email could not be checked. Try again.");
}

interface ScheduledEditInput {
  target?: string;
  /** The new day (YYYY-MM-DD) and time (HH:MM) in IST; the one left out stays as it is. */
  sendOn?: string;
  sendTime?: string;
  subject?: string;
  body?: string;
  to?: readonly string[];
  cc?: readonly string[];
  recipientNames?: readonly RecipientNameClaim[];
  /** The greeting he dictated in this message, copied exactly. */
  requestedGreeting?: string;
  /** The greeting line on its own, with body as the email after it; "" for none. */
  greeting?: string;
}

/** The edit itself, or the thread it must read first when the greeting check needs names. */
function editScheduledSend(
  input: ScheduledEditInput,
  turn: Pick<ToolTurn, "confirmation" | "userText" | "scheduledChanges">,
  effects: ScheduledEditEffects,
  threadNames?: Map<string, string[]>,
): string | { account: CommandRequest["account"]; threadId: string } {
  allowOwnerChatCancelScheduledSend(turn.confirmation);
  const chatId = turn.confirmation!.chatId;
  let subject = input.subject?.trim() || undefined;
  let body = input.body?.trim() ? input.body : undefined;
  let { greeting, to: wantedTo, cc: wantedCc } = input;
  const moving = Boolean(input.sendOn?.trim() || input.sendTime?.trim());
  if (!moving && !subject && !body && !input.to?.length && !input.cc) {
    return toolOutcome("refused", "Nothing changed: give send_on or send_time, subject, body, to or cc.");
  }
  if (input.greeting !== undefined && !body) {
    return toolOutcome("refused", "Nothing changed: pass greeting together with body (the body without its greeting).");
  }
  const rows = listOpenScheduledSends();
  const list = (items: readonly ScheduledSendRecord[]) => items.map((row) => `- ${openLine(row)}`).join("\n");
  const linked = getPendingAction(chatId)?.email?.scheduledSendId;
  const words = scheduledTargetWords(input.target ?? "");
  const matched = words.length > 0 ? rows.filter((row) => matchesTarget(row, words)) : rows.filter((row) => row.id === linked);
  if (matched.length === 0) {
    const claimed = listSendingScheduledSends().filter((row) => (words.length > 0 ? matchesTarget(row, words) : row.id === linked));
    if (claimed.length > 0) {
      return toolOutcome("failed", `Too late: that scheduled email is already being sent with the previous version, so I didn't change anything. (${claimed[0]!.item_text})`);
    }
    return toolOutcome("no_op", rows.length === 0
      ? "Nothing changed: there are no scheduled emails."
      : `Nothing changed: no scheduled email ${words.length > 0 ? `matches "${input.target}"` : "is open in this chat"}. Scheduled:\n${list(rows)}`);
  }
  if (matched.length > 1) {
    return toolOutcome("refused", `Nothing changed yet: "${input.target}" matches more than one. Ask ${OWNER_NAME} which:\n${list(matched)}`);
  }
  const row = matched[0]!;
  const unauthorized = unauthorizedScheduleChange([row], turn);
  if (unauthorized) return toolOutcome("refused", `Nothing changed: ${unauthorized}`);
  const request = requestOf(row) as CommandRequest & { draftId?: string };
  const emails = (slots: readonly RecipientSlot[] | undefined) => (slots ?? []).flatMap((slot) => slot.mailbox?.email ? [slot.mailbox.email.toLowerCase()] : []);
  const same = (left: readonly string[], right: readonly string[]) => [...left].sort().join(",") === [...right].sort().join(",");
  let time: { sendAt: string; when: string } | undefined;
  if (moving) {
    const current = new Date(new Date(row.send_at).getTime() + IST_OFFSET_MS).toISOString();
    const at = istSendTime(input.sendOn?.trim() || current.slice(0, 10), input.sendTime?.trim() || current.slice(11, 16), new Date());
    if (typeof at === "object") {
      return toolOutcome("refused", `Nothing changed: ${at.refused}`);
    }
    if (at !== row.send_at) time = { sendAt: at, when: scheduledWhen(at) };
    // A field passed back as it already is, because he wants it kept, is not a change.
    const spaced = (text: string) => text.replace(/\s+/g, " ").trim();
    if (subject === request.subject) subject = undefined;
    if (body && spaced(`${greeting ?? ""} ${body}`) === spaced(request.finalBody || request.instruction)) {
      body = undefined;
      greeting = undefined;
    }
    if (wantedTo && same(wantedTo.map((value) => addressIn(value) ?? value), emails(request.to))) wantedTo = undefined;
    if (wantedCc && same(wantedCc.map((value) => addressIn(value) ?? value), emails(request.cc))) wantedCc = undefined;
    if (!subject && !body && !wantedTo && !wantedCc) {
      return time
        ? moveScheduledSend(row, time, chatId, effects)
        : toolOutcome("no_op", `Nothing changed: it was already set for that time. (${openLine(row)})`);
    }
  }
  if (request.draftId) {
    return toolOutcome("refused", `Nothing changed: this scheduled email is Gmail draft ${request.draftId}. Change its words or recipients with update_draft on that draft, and the scheduled copy follows.${moving ? " To move its time, call this again with only send_on or send_time." : ""}`);
  }
  if (body && scheduledEmailCopy(row.id)?.complete === false) {
    return toolOutcome("refused", "Nothing changed: this scheduled email is too long to rewrite whole here without losing part of it. Its time, subject and recipients can still change; its body can't be changed in chat.");
  }
  // Provenance, not wording: a recipient is an address he typed in this message, exactly.
  const own = new Set([...(turn.userText ?? "").matchAll(TYPED_ADDRESS)].map((match) => match[0].toLowerCase()));
  const people = (values: readonly string[] | undefined): { name: string; email: string }[] | string | undefined => {
    if (values === undefined) return undefined;
    const out: { name: string; email: string }[] = [];
    for (const value of values) {
      const email = addressIn(value);
      if (!email || !own.has(email)) {
        return `Nothing changed: ${value} is not an address ${OWNER_NAME} typed in this message. Ask him for it.`;
      }
      out.push({ name: email, email });
    }
    return out;
  };
  const to = people(wantedTo);
  const cc = people(wantedCc);
  if (typeof to === "string") return toolOutcome("refused", to);
  if (typeof cc === "string") return toolOutcome("refused", cc);
  if (to && to.length === 0) return toolOutcome("refused", "Nothing changed: a scheduled email needs at least one recipient.");
  // A finished copy goes out as written, so its greeting is checked here, when what it
  // depends on changes: the recipients, or the greeting itself.
  const saved = request as CommandRequest & { finalBody?: unknown };
  const previous = typeof saved.finalBody === "string" ? saved.finalBody : "";
  const finished = body ?? previous;
  if (finished) {
    const beforeTo = emails(request.to);
    const beforeCc = emails(request.cc);
    const nextTo = to ? to.map((person) => person.email) : beforeTo;
    const nextCc = cc ? cc.map((person) => person.email) : beforeCc;
    const recipientsChanged = !same(beforeTo, nextTo) || !same(beforeCc, nextCc);
    const firstLine = (text: string) => text.split(/\r?\n/).find((line) => line.trim())?.trim() ?? "";
    if (greeting !== undefined || recipientsChanged || firstLine(finished) !== firstLine(previous)) {
      if (request.threadId && !threadNames) {
        return { account: request.account, threadId: request.threadId };
      }
      // As in the writer: a slot name that only repeats its address is left to the reading.
      const slotClaims = [...(request.to ?? []), ...(request.cc ?? [])].flatMap((slot) =>
        slot.mailbox?.email && slot.mailbox.name && !slot.mailbox.name.includes("@") && !isNameFromAddress(slot.mailbox.name, slot.mailbox.email)
          ? [{ email: slot.mailbox.email.toLowerCase(), name: slot.mailbox.name }]
          : []);
      const composed = composeGreeting(greeting, finished, {
        to: nextTo,
        cc: nextCc,
        ownWords: `${request.ownWords ?? ""}\n${turn.userText ?? ""}`,
        claims: [...(input.recipientNames ?? []), ...(request.recipientNameClaims ?? []), ...slotClaims],
        ...(threadNames ? { headerNames: threadNames } : {}),
        keptNames: recipientsChanged ? [] : greetingNames(previous),
        ...(input.requestedGreeting?.trim() ? { requestedGreeting: input.requestedGreeting.trim() } : {}),
      }, "refuse");
      if (!composed.ok) return toolOutcome("refused", composed.refusal);
      if (body !== undefined) body = composed.body;
    }
  }
  const sync = applyToSchedule(row.id, {
    subject,
    body,
    ...(to ? { to } : {}),
    ...(cc ? { cc } : {}),
    ...(time ? { time } : {}),
    ...(input.recipientNames && input.recipientNames.length > 0 ? { recipientNameClaims: input.recipientNames } : {}),
  });
  if (sync.kind !== "synced") {
    return toolOutcome(sync.kind === "none" ? "no_op" : "failed", scheduleSyncNotice(sync) || "Nothing changed: that scheduled email has already gone out or ended.");
  }
  // Keep this chat's open email in step, so the next follow-up reads the current version.
  const pending = getPendingAction(chatId);
  if (pending?.email?.scheduledSendId === row.id) {
    savePendingAction(chatId, {
      ...pending,
      email: {
        ...pending.email,
        subject: subject ?? pending.email.subject,
        ...(time ? { sendAt: time.sendAt } : {}),
        ...(to ? { to: to.map((person) => ({ query: person.email, name: person.email, email: person.email, resolved: true })) } : {}),
      },
    });
  }
  const after = getScheduledSend(row.id) ?? row;
  if (time && after.status === "held") effects.movedWhileHeld = row.id;
  const changed = [time ? `time ${time.when}` : "", subject ? `subject "${subject}"` : "", body ? "body" : "", to ? `To ${to.map((person) => person.email).join(", ")}` : "", cc ? "Cc" : ""].filter(Boolean).join(", ");
  // A reply whose subject no longer matches its thread goes out as a new conversation.
  const thread = request as CommandRequest & { threadSubject?: unknown };
  const leaves = subject !== undefined && typeof thread.threadId === "string" && typeof thread.threadSubject === "string" && !sameConversation(subject, thread.threadSubject);
  const updated = `Updated the scheduled email (${changed}). ${after.status === "held" ? "It still waits for your Confirm and won't go out before you tap it" : time ? `It now goes out ${time.when}` : "It still goes out at the scheduled time"}; nothing was sent now.${leaves ? " It will go out as a new conversation, not as a reply in the original thread." : ""} (${after.item_text})`;
  return toolOutcome("ok", `${updated} ${NOT_SHOWN_TO_HIM}`);
}

/**
 * Moves one scheduled email to a new time and nothing else: the same job, words, people and
 * confirmations, still scheduled or still waiting for his tap. A move that can't land leaves
 * it as it was, unlike a change of words, which cancels rather than send the older copy.
 * No line is shown to him for a move, or for any edit: the model tells him in its own words.
 * What ran is in the call's own record (its result, status and execution id) and the log.
 */
function moveScheduledSend(
  row: ScheduledSendRecord,
  time: { sendAt: string; when: string },
  chatId: number,
  effects: ScheduledEditEffects,
): string {
  const result = writeScheduledCopy(row.id, { time });
  const after = getScheduledSend(row.id);
  if (!result.ok || !after) {
    return toolOutcome("failed", !result.ok && result.status === "task_closed"
      ? `Nothing changed: its task is closed, so it won't go out. (${row.item_text})`
      : `Nothing changed: its time couldn't be moved. ${scheduleResultLine(after)}`);
  }
  console.log(`Scheduled send ${row.id}: moved from ${row.send_at} to ${after.send_at}, status ${after.status}`);
  const pending = getPendingAction(chatId);
  if (pending?.email?.scheduledSendId === row.id) {
    savePendingAction(chatId, { ...pending, email: { ...pending.email, sendAt: after.send_at } });
  }
  const held = after.status === "held";
  if (held) effects.movedWhileHeld = row.id;
  return toolOutcome("ok",
    `Moved scheduled email #${row.id} from ${scheduledWhen(row.send_at)} to ${time.when}. Its recipients, subject and body are unchanged${held ? ", and it still waits for his Confirm" : ""}. (${after.item_text}) ${NOT_SHOWN_TO_HIM}`);
}

/** Why a cancel changed nothing, from the row's status now: it lost the race to delivery. */
function tooLateToCancel(row: ScheduledSendRecord): string {
  const current = getScheduledSend(row.id);
  const line = `No cancellation made. ${scheduleResultLine(current)}`;
  const failed = current?.status === "sending" || current?.status === "sent";
  // The dispatcher already reports a failed cancellation. Add only the
  // record's state in that case.
  noteEmailNotice(failed ? scheduleResultLine(current) : line);
  return toolOutcome(failed ? "failed" : "no_op", line);
}

export function scheduledSendsPanel(): { text: string; keyboard?: InlineKeyboard } {
  const rows = listOpenScheduledSends();
  if (rows.length === 0) {
    return { text: "No scheduled emails." };
  }
  const keyboard = new InlineKeyboard();
  rows.forEach((row, index) => {
    keyboard.text(`Cancel ${index + 1}`, `cmdsend:cancelsched:${row.id}`).row();
  });
  const lines = rows.map(
    (row, index) => `${index + 1}. ${openLine(row)}`,
  );
  const off = config.sendOnCommandEnabled
    ? ""
    : "\n\nSending is switched off (SEND_ON_COMMAND_ENABLED), so nothing goes out until it's on.";
  return { text: `Scheduled emails:\n${lines.join("\n")}${off}`, keyboard };
}

export async function handleScheduledSendsCommand(ctx: Context): Promise<void> {
  if (!allowInboundCommands(ctx.message)) {
    await ctx.reply("A forwarded message can't do that.");
    return;
  }
  const panel = scheduledSendsPanel();
  await ctx.reply(panel.text, panel.keyboard ? { reply_markup: panel.keyboard } : {});
}

/** The Cancel button, and the buttons on a held send. */
/** This tap's change to one schedule row, when the conditional update made it. */
function tapReceipt(ctx: Context, operation: string, id: number, state: string): ExecutionRef {
  const tap = ctx.callbackQuery?.id;
  return { executionId: null, operation, resource: `scheduled_send:${id}`, source: "callback", origin: tap ? `callback:${tap}` : null, state };
}

/** Edits the tapped card. A receipt span is formatted (receipt_delivery.ts); the rest is plain. */
async function editTappedCard(ctx: Context, composed: ComposedText, keyboard: InlineKeyboard | undefined): Promise<void> {
  const message = ctx.callbackQuery?.message;
  await editPresented(
    (text, entities) => ctx.editMessageText(text, { reply_markup: keyboard, ...(entities ? { entities } : {}) }),
    present(composed),
    { surface: "edit", chatId: message?.chat.id ?? null, messageId: message?.message_id ?? null, originId: ctx.callbackQuery?.id ? `callback:${ctx.callbackQuery.id}` : null },
  );
}

export async function handleScheduledSendCallback(ctx: Context): Promise<void> {
  await ctx.answerCallbackQuery().catch(() => undefined);
  const data = ctx.callbackQuery?.data ?? "";
  const cancel = /^cmdsend:cancelsched:(\d+)$/.exec(data);
  if (cancel) {
    const row = getScheduledSend(Number(cancel[1]));
    const cancelled = row ? cancelRow(row) : false;
    const after = scheduledSendsPanel();
    const heading = cancelled
      ? `Cancelled: ${row!.item_text}`
      : `No change. ${scheduleResultLine(row && getScheduledSend(row.id))}`;
    const text = after.keyboard ? `${heading}\n\n${after.text}` : heading;
    // Only this tap's own conditional cancellation is a receipt; "No change" is not.
    const composed = cancelled
      ? textWithReceipt(text, 0, heading.length, tapReceipt(ctx, "cancel_scheduled_send", row!.id, "cancelled"))
      : { text, spans: wholeSpan(text, "code") };
    await editTappedCard(ctx, composed, after.keyboard ?? undefined).catch(() => undefined);
    return;
  }
  // Confirm on a held send to a new address: his tap confirms the people that card
  // showed, once, and only while the schedule still goes to exactly them.
  const confirm = /^cmdsend:confirmsched:(\d+)(?::([0-9a-f]{12}))?$/.exec(data);
  if (confirm) {
    const held = getScheduledSend(Number(confirm[1]));
    if (!held || held.status !== "held") {
      await ctx.editMessageText(scheduleResultLine(held), { reply_markup: undefined }).catch(() => undefined);
      return;
    }
    const request = requestOf(held);
    const everyone = recipientsOf(request);
    // Who the tapped card message showed (when it was recorded): the tap can't confirm more.
    const tapped = ctx.callbackQuery?.message?.message_id;
    const shownThere = tapped === undefined ? new Set<string>() : cardRecipientsForMessage(scheduleCardKey(held.id), tapped);
    const beyondCard = shownThere.size > 0 && everyone.some((email) => !shownThere.has(email));
    if (!confirm[2] || confirm[2] !== recipientFingerprint(everyone) || beyondCard) {
      // The people changed after that card: nothing is confirmed. A fresh card shows who now.
      console.log(`Scheduled send ${held.id}: confirm refused, recipients changed since the card`);
      await ctx
        .editMessageText("Held: the recipients changed. This tap didn't confirm the new recipients.", { reply_markup: undefined })
        .catch(() => undefined);
      const verdict = await scheduledSendVerdict(request);
      const newAddresses = verdict.action === "card" ? verdict.newAddresses : [];
      await tellCard({
        kind: "schedule_confirm",
        scheduleId: held.id,
        ...peopleOf(request),
        headline: `Held, not sent: ${held.item_text}\nIt now goes to ${everyone.join(", ")}.${newAddresses.length > 0 ? ` New address: ${newAddresses.join(", ")}.` : ""} Tap Confirm to send it to them.`,
        recentSends: verdict.action === "card" ? verdict.recentSends ?? [] : [],
      });
      return;
    }
    request.confirmedRecipients = [...new Set([...(request.confirmedRecipients ?? []), ...everyone])];
    // Use the tapped card's receipt IDs for the addresses it warned about.
    const warned = tapped === undefined ? [] : [...recentSendWarningsForMessage(scheduleCardKey(held.id), tapped)];
    request.recentSendDeliveryIdsConfirmed = Object.fromEntries(new Map([...scheduledAcknowledged(request), ...warned]));
    delete request.recentSendsConfirmed;
    request.everScheduled = true;
    if (!releaseHeldScheduledSend(held.id, JSON.stringify(request), held.request)) {
      await ctx.editMessageText(`This tap made no change. ${scheduleResultLine(getScheduledSend(held.id))}`, { reply_markup: undefined }).catch(() => undefined);
      return;
    }
    console.log(`Scheduled send ${held.id}: status -> scheduled (confirmed)`);
    // The row as it is now, after this tap released it: a receipt only for a settled state.
    const now = getScheduledSend(held.id);
    const line = scheduleResultLine(now);
    await editTappedCard(ctx, scheduleLineKind(now) === "receipt" && now
      ? receiptText(line, tapReceipt(ctx, "confirm_scheduled_send", held.id, now.status))
      : { text: line, spans: wholeSpan(line, "code") }, undefined).catch(() => undefined);
    // Already due (it was held at send time): send it now.
    if (new Date(held.send_at).getTime() <= Date.now()) {
      try {
        await fireScheduledSend(getScheduledSend(held.id)!, new Date());
      } catch (error) {
        const errorType = error instanceof Error ? error.name : "UnknownError";
        console.error(`Scheduled send ${held.id}: fire after confirm failed (${errorType})`);
      }
    }
    return;
  }
  const pick = /^cmdsend:hold:(\d+):(\d+):(\d+)$/.exec(data);
  const row = pick ? getScheduledSend(Number(pick[1])) : undefined;
  if (!pick || !row || row.status !== "held") {
    await ctx.editMessageText("That's already been handled.", { reply_markup: undefined }).catch(() => undefined);
    return;
  }
  const request = requestOf(row);
  const slot = [...request.to, ...request.cc][Number(pick[2])];
  const picked = slot?.options?.[Number(pick[3])];
  if (!slot || !picked) {
    await ctx.editMessageText("That's already been handled.", { reply_markup: undefined }).catch(() => undefined);
    return;
  }
  slot.mailbox = picked;
  slot.seen = slot.options;
  delete slot.options;
  request.everScheduled = true;
  // One tap wins: a double tap finds it no longer held.
  if (!releaseHeldScheduledSend(row.id, JSON.stringify(request))) {
    await ctx.editMessageText("That's already been handled.", { reply_markup: undefined }).catch(() => undefined);
    return;
  }
  const released = getScheduledSend(row.id)!;
  if (!isDue(released, new Date())) {
    // He moved it while it waited for this choice: it goes out at its new time, not now.
    await ctx.editMessageText(`Picked ${formatMailbox(picked)}.\n${scheduleResultLine(released)}`, { reply_markup: undefined }).catch(() => undefined);
    return;
  }
  await ctx.editMessageText(`Picked ${formatMailbox(picked)}.`, { reply_markup: undefined }).catch(() => undefined);
  try {
    await fireScheduledSend(released, new Date());
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Scheduled send ${row.id}: fire after tap failed (${errorType})`);
    await ctx.reply(scheduleResultLine(getScheduledSend(row.id)));
  }
}

export function registerScheduledSends(): IntervalJob | undefined {
  if (!config.sendOnCommandEnabled) {
    console.log("Scheduled sends off (SEND_ON_COMMAND_ENABLED).");
    return undefined;
  }
  const job = everyMs("scheduled-send", TICK_INTERVAL_MS, () => runScheduledSendTick(), {
    jobTimeoutMs: TICK_TIMEOUT_MS,
  });
  console.log("Scheduled sends checked every minute.");
  return job;
}
