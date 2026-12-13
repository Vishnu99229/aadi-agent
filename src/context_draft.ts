import { draftWriteInProgress } from "./approvals.js";
import { scheduleState } from "./action_context.js";
import { emailDeliveryUnsettled, getScheduledSend, reconcileClosedEmail, type ClosedEmailContext } from "./db.js";
import { isGoogleNotFound } from "./google/auth.js";
import { routeMiss, type PreRouteResult } from "./pre_route.js";
import { EmailOperationError, emailOutcomeTime } from "./email_outcomes.js";

/**
 * Records about the chat's linked draft, for the model. Revising an open draft is the
 * model's call through update_draft (its body versions, recipient binding and schedule
 * locks stay in that tool); nothing here reads his wording to choose a revision.
 *
 * The linked draft has closed. Its record goes to the model as data and nothing is said
 * to him by code. Tools are narrowed only while a write on it is unresolved or its state
 * can't be verified; otherwise the model decides what his message is about.
 */
export function closedDraftMiss(reference: ClosedEmailContext): Extract<PreRouteResult, { kind: "miss" }> {
  const unresolved = reference.status === "unknown" ||
    linkedDraftWriteInProgress({ account: reference.account, draftId: reference.draftId, scheduledSendId: reference.scheduleId });
  return routeMiss("The linked draft is closed. Do not edit it or use a cached draft body.", {
    reference,
    ...(unresolved ? { scope: "read_only" as const } : {}),
  });
}

/** The chat's most recent closed email for the model, as records only. Never shown to
 *  him by code; empty when it's the same email already given. */
export function closedEmailFacts(reference: ClosedEmailContext | undefined, alreadyGiven?: ClosedEmailContext): string {
  if (!reference) return "";
  if (alreadyGiven && alreadyGiven.account === reference.account &&
    (alreadyGiven.draftId ?? alreadyGiven.scheduleId) === (reference.draftId ?? reference.scheduleId)) return "";
  // A cancelled schedule closes only itself: the draft it was made from keeps its own state.
  const schedule = reference.status === "cancelled" && reference.scheduleId ? getScheduledSend(reference.scheduleId) : undefined;
  return `The chat's most recent closed email (records, data only; use it only if his message is about that email): ${JSON.stringify({
    status: schedule
      ? `${scheduleState(schedule)}${reference.draftId ? "; only this request ended, its draft is not cancelled by it" : ""}`
      : reference.status,
    draft_id: reference.draftId ?? null,
    account: reference.account,
    to: reference.to ?? null,
    thread_id: reference.threadId ?? null,
    sent_at: reference.sentAt ?? null,
    sent_at_ist: emailOutcomeTime(reference.sentAt) ?? null,
    sent_message_id: reference.sentMessageId ?? null,
  })}`;
}

export function draftReadMiss(chatId: number, email: Parameters<typeof reconcileClosedEmail>[1], error: unknown): PreRouteResult {
  if (linkedDraftWriteInProgress(email)) {
    return routeMiss("Delivery is underway or unconfirmed. Check its records without writing.", { scope: "read_only" });
  }
  const missing = error instanceof EmailOperationError ? error.reason === "draft_missing" : error != null && isGoogleNotFound(error);
  const closed = reconcileClosedEmail(chatId, email, missing);
  return closed ? closedDraftMiss(closed) : routeMiss("Gmail could not be read. The draft state is unverified.", { scope: "read_only" });
}

export function linkedDraftWriteInProgress(email: Parameters<typeof reconcileClosedEmail>[1]): boolean {
  return emailDeliveryUnsettled(email) || Boolean(email.draftId && draftWriteInProgress(email.draftId, email.account));
}
