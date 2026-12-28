import { attachInboxTurn, noteTurnFailure } from "./telegram_inbox.js";
import { TurnStopped, turnStopped, type GmailQuota } from "./turn_stop.js";
import { InlineKeyboard } from "grammy";
import { turnMayHaveChanged, type EmailTurnOutcomes } from "./email_outcomes.js";
import { LlmChainError } from "./llm.js";
import { formatKolkataTime } from "./meeting_logic.js";
import { NoModelError } from "./model_settings.js";
import type { CallOutcome } from "./models/circuit.js";
import { PROVIDER_LABELS, type ProviderId } from "./models/registry.js";
import { FORMAT_PROBLEM_TEXT } from "./raw_text_guard.js";
import {
  beginChatTurn as insertChatTurn,
  countChatTurnsToday as countTurns,
  finishChatTurn as updateChatTurn,
  getChatTurnForwarded as readForwarded,
  getChatTurnRetryText as readRetryText,
  setChatTurnForwarded as writeForwarded,
  setChatTurnRetryText as writeRetryText,
  type ChatTurnOutcome,
} from "./db.js";

export interface TurnGate {
  id: number;
}

export type FailureClass = "rate limit" | "credit" | "timeout" | "server error" | "request rejected" | "internal error";

/** Why a turn failed, as fixed data. A provider's own response body never gets here. */
export type TurnFailureCause =
  /** He pressed Stop, and the reply that should say where it got to couldn't be written. */
  | { kind: "stopped" }
  | { kind: "empty" }
  | { kind: "no_model"; message: string }
  | { kind: "error"; provider?: string; reason: FailureClass };

/**
 * Retry safety, in his words, from the turn's execution records (turnMayHaveChanged):
 * nothing went through, or part of it may have.
 */
export const SAFE_TO_RETRY = "It's safe to try again.";
export const CHECK_BEFORE_RETRY = "Part of it may already have gone through, so please check before trying again.";

function failureClass(outcome: CallOutcome): FailureClass {
  switch (outcome) {
    case "rate_limit":
      return "rate limit";
    case "auth":
      return "credit";
    case "timeout":
      return "timeout";
    case "server":
      return "server error";
    default:
      return "request rejected";
  }
}

function providerName(provider: string): string {
  return provider in PROVIDER_LABELS ? PROVIDER_LABELS[provider as ProviderId] : provider === "local" ? "The laptop model" : provider;
}

/** The provider and reason class of a failed turn, from the structured chain error. */
export function failureCause(error: unknown): TurnFailureCause {
  if (error instanceof NoModelError) {
    return { kind: "no_model", message: error.message };
  }
  if (error instanceof LlmChainError) {
    const first = error.failures[0];
    return first
      ? { kind: "error", provider: providerName(first.provider), reason: failureClass(first.outcome) }
      : { kind: "error", reason: "server error" };
  }
  return { kind: "error", reason: "internal error" };
}

/** What went wrong, said plainly. Provider names and failure classes stay in the log
 *  (turnFailureDetail), except where he has to act: a provider refusing on credit or key. */
function plainFailure(cause: Exclude<TurnFailureCause, { kind: "no_model" }>): string {
  if (cause.kind === "stopped") {
    return "Stopped, as you asked.";
  }
  if (cause.kind === "error" && cause.reason === "timeout") {
    return "Sorry, that took too long and I couldn't finish it.";
  }
  if (cause.kind === "empty") {
    return "Sorry, I couldn't put an answer together for that.";
  }
  if (cause.reason === "rate limit") {
    return "Sorry, I couldn't finish that because the service I rely on is busy right now.";
  }
  if (cause.reason === "credit") {
    return `Sorry, I couldn't finish that because ${cause.provider ?? "the AI service I use"} turned the request down; its credit or key may need attention.`;
  }
  return "Sorry, I ran into a problem and couldn't finish that.";
}

/**
 * A fixed message: what failed, in plain words, and whether trying again is safe. Never
 * raw provider text. `changed` comes from the turn's execution records, never its words.
 */
export function formatTurnFailure(cause: TurnFailureCause, changed = false): string {
  if (cause.kind === "no_model") {
    // Never another model: which role to set, in code. Trying again won't help until it is set.
    return changed ? `${cause.message} ${CHECK_BEFORE_RETRY}` : cause.message;
  }
  return `${plainFailure(cause)} ${changed ? CHECK_BEFORE_RETRY : SAFE_TO_RETRY}`;
}

/** Sent before the reply of a turn whose email work Gmail's quota ended. */
export function gmailQuotaNotice({ retryAt }: GmailQuota): string {
  return `Gmail's quota has been reached, so I stopped going through your mail before I was done. Please try again ${
    // Shown to the minute, so never earlier than Gmail said.
    retryAt ? `after ${formatKolkataTime(new Date(Math.ceil(retryAt / 60_000) * 60_000).toISOString())}, the time Gmail gave` : "later"}.`;
}

/** In place of a reply that was raw data: he is asked to ask again only when nothing changed. */
export function garbledReplyNotice(changed: boolean): string {
  return changed ? `Sorry, my answer came out garbled. ${CHECK_BEFORE_RETRY}` : FORMAT_PROBLEM_TEXT;
}

/** The technical detail of a failed turn, for the log only. */
export function turnFailureDetail(cause: TurnFailureCause): string {
  switch (cause.kind) {
    case "stopped":
      return "stopped by his tap";
    case "empty":
      return "the model returned an empty reply";
    case "no_model":
      return "no model set";
    default:
      return cause.provider ? `${cause.provider}: ${cause.reason}` : cause.reason;
  }
}

export function retryKeyboard(turnId: number): InlineKeyboard {
  return new InlineKeyboard().text("Retry", `retry:${turnId}`);
}

/** The answer to a Retry tap that can't be run: it was used, or its turn can't be shown unchanged. */
export const RETRY_CLOSED_TEXT =
  "I can't run that again from this button, because I can't rule out that part of it already went through. Please check, then ask me again if you still need it.";

const MAX_RETRY_OFFERS = 50;
/** The failed turns that can be run again, each with its live execution record. */
const retryOffers = new Map<number, EmailTurnOutcomes>();

/** Keeps a failed turn's record for its Retry button. False, and no button, when it may have changed something. */
export function offerRetry(turnId: number, journal: EmailTurnOutcomes): boolean {
  if (turnMayHaveChanged(journal)) return false;
  if (retryOffers.size >= MAX_RETRY_OFFERS) retryOffers.delete(retryOffers.keys().next().value!);
  retryOffers.set(turnId, journal);
  return true;
}

/**
 * Whether a Retry tap may run its turn again. Works once. The record is read again at the
 * tap, so a change that finished after the button was shown closes it. A button with no
 * record here (already used, or from before a restart) can't be shown safe, so it is closed.
 */
export function takeRetry(turnId: number): boolean {
  const journal = retryOffers.get(turnId);
  retryOffers.delete(turnId);
  return journal !== undefined && !turnMayHaveChanged(journal);
}

export function beginTurn(): TurnGate {
  const id = insertChatTurn();
  attachInboxTurn(id);
  return { id };
}

export function attachRetryText(gate: TurnGate, text: string): void {
  writeRetryText(gate.id, text);
}

export function retryTextFor(turnId: number): string | undefined {
  return readRetryText(turnId);
}

export function markTurnForwarded(gate: TurnGate, forwarded: boolean): void {
  writeForwarded(gate.id, forwarded);
}

export function turnWasForwarded(turnId: number): boolean {
  return readForwarded(turnId);
}

export function closeTurn(
  gate: TurnGate,
  outcome: ChatTurnOutcome,
  startedAt: number,
  error?: string,
): void {
  const durationMs = Math.max(0, Date.now() - startedAt);
  if (outcome !== "ok") noteTurnFailure();
  updateChatTurn(gate.id, {
    outcome,
    durationMs,
    error,
  });
  console.log(
    `turn id=${gate.id} duration_ms=${durationMs} outcome=${outcome}`,
  );
}

export function countChatTurnsToday(now = new Date()): {
  failed: number;
  timeout: number;
} {
  return countTurns(now);
}

export function formatTurnsHealthLine(now = new Date()): string {
  const counts = countChatTurnsToday(now);
  return `turns today: ${counts.failed} failed, ${counts.timeout} timed out`;
}

/** The turn's reply, or why there is none. It takes as long as the work does. */
export async function settleChatWork(
  work: () => Promise<string>,
): Promise<
  | { status: "ok"; reply: string }
  | { status: "stopped" }
  | { status: "empty" }
  | { status: "failed"; reason: string; cause: TurnFailureCause }
> {
  try {
    const reply = await work();
    return reply.trim() ? { status: "ok", reply } : { status: "empty" };
  } catch (error) {
    if (error instanceof TurnStopped || turnStopped()) return { status: "stopped" };
    // The reason is kept for the turn log only; Telegram gets formatTurnFailure(cause).
    const reason =
      error instanceof Error && error.message.trim()
        ? error.message.replace(/\s+/g, " ").trim().slice(0, 180)
        : "unknown error";
    return { status: "failed", reason, cause: failureCause(error) };
  }
}
