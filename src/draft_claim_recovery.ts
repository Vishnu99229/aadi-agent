/**
 * Bounded recovery after the reply check finds an unsupported claim (Phase 5 routing and
 * execution corrections): the reply says a draft was created or changed, and no tool did it.
 * Without recovery the model may only rewrite its reply from reads. With it, the same retry
 * (no extra model call) may also make one draft change, when his message asks for it.
 *
 * Code parses no meaning from his words and grants nothing on wording. What it reads is
 * records and the checker's structured output (unsupported_claims, an enum list).
 *  - deterministic, when (draftClaimRecovery): only after an "unsupported_claim" verdict
 *    whose claim kinds are all draft claims (draft_created / draft_changed). A claim of a
 *    send, or of anything else, is corrected from reads only, so an unrelated claim can't
 *    open a draft write. Only on his own chat turn (isOwnChatTurn). A hidden failure
 *    ("hides_failure") is reported, never covered by a new write. If anything this turn
 *    failed, was refused or is uncertain, or a draft or external write was already
 *    attempted, or an email write is in flight or unconfirmed, the reply is corrected from
 *    reads only.
 *  - deterministic, which write: update_draft only for a draft_changed claim, only on the
 *    email open in this chat when the recovery began, and never on an email that is or is
 *    bound to a scheduled send (emailIsScheduled): a scheduled email can't be silently
 *    changed and then go out at its time. draft_new_email only for a draft_created claim,
 *    whether or not any email is open, and only with the structured evidence the tool already
 *    checks against his current words (new_email_intent with action "draft", or
 *    recreate_discarded_draft).
 *  - deterministic, how many (admitRecoveryCall, at the execution boundary in dispatchTool,
 *    for the rest of the turn): reads, plus one draft write attempt. Never send_immediately
 *    (checked on the call's own arguments), and never any other write, send, discard or meta
 *    tool. The first update_draft or draft_new_email attempt takes the one slot, admitted or
 *    refused, including calls made in parallel and on later iterations.
 *  - model-dependent, documented limits: whether his whole current message asks for that
 *    draft change now, and is not a question, a read-only request, a negation, a condition, a
 *    hypothetical, or someone else's words he quotes or forwards, is the model's reading on
 *    that retry; and the claim kinds are the checker model's reading of the reply. A
 *    misreading is bounded, not prevented: at most one draft write, never on a scheduled
 *    email, with its own Send card, and nothing is sent. A hard guarantee would need his
 *    explicit confirmation first.
 * The reply check still checks the corrected reply, and a second failure is withheld.
 */
import { toolOwnership } from "./agents/registry.js";
import type { CheckVerdict, CheckedTool, ClaimKind } from "./reply_checker.js";

/** The draft writes a recovery may make: revise the open email, or create a new draft. */
export const RECOVERY_WRITE_TOOLS: ReadonlySet<string> = new Set(["update_draft", "draft_new_email"]);

export type DraftClaimRecovery =
  | { kind: "none"; reason: string }
  /** update: the open email's draft id that may be changed; create: a new draft may be made. */
  | { kind: "draft_once"; updateDraftId?: string; allowCreate: boolean };

const DRAFT_CLAIMS: ReadonlySet<ClaimKind> = new Set(["draft_created", "draft_changed"]);

/** Whether a failed reply check may offer the one draft-only recovery. From records only. */
export function draftClaimRecovery(input: {
  verdict: CheckVerdict;
  /** The checker's structured claim kinds for this verdict. */
  claims: readonly ClaimKind[];
  /** isOwnChatTurn for this loop's turn context and confirmation. */
  ownTurn: boolean;
  /** This turn's tools as the reply checker saw them. */
  tools: readonly CheckedTool[];
  /** An email write is in flight or unconfirmed this turn. */
  emailUnsettled: boolean;
  /** The email open in this chat (activeEditableEmail, from records), if any. */
  openEmail?: { draftId?: string; scheduled: boolean };
}): DraftClaimRecovery {
  if (input.verdict !== "unsupported_claim") {
    return { kind: "none", reason: `verdict ${input.verdict} is corrected, not recovered` };
  }
  if (input.claims.length === 0) {
    return { kind: "none", reason: "the checker named no claim kind" };
  }
  if (input.claims.some((claim) => !DRAFT_CLAIMS.has(claim))) {
    return { kind: "none", reason: `a claim that is not a draft claim (${input.claims.join(", ")})` };
  }
  if (!input.ownTurn) {
    return { kind: "none", reason: "not his own chat turn" };
  }
  if (input.emailUnsettled) {
    return { kind: "none", reason: "an email write is in flight or unconfirmed" };
  }
  if (input.tools.some((tool) => tool.status !== "ok")) {
    return { kind: "none", reason: "a tool this turn did not finish" };
  }
  if (input.tools.some((tool) => tool.effect === "draft" || tool.effect === "external" || tool.effect === "unknown")) {
    return { kind: "none", reason: "a draft or external write already ran this turn" };
  }
  const open = input.openEmail;
  const updateDraftId = input.claims.includes("draft_changed") && open?.draftId && !open.scheduled
    ? open.draftId
    : undefined;
  const allowCreate = input.claims.includes("draft_created");
  if (!updateDraftId && !allowCreate) {
    return {
      kind: "none",
      reason: open?.scheduled ? "the open email is scheduled to send" : "no email is open in this chat to change",
    };
  }
  return { kind: "draft_once", ...(updateDraftId ? { updateDraftId } : {}), allowCreate };
}

/** What the model is offered on the recovery retry: reads and the two draft writes. */
export function isDraftRecoveryTool(name: string): boolean {
  return RECOVERY_WRITE_TOOLS.has(name) || toolOwnership(name)?.effect === "read";
}

/** The agent can make a recovery write without handing the turn to Aadi. */
export function agentCanDraft(allowed: ReadonlySet<string> | undefined): boolean {
  if (allowed === undefined) return true; // Aadi: every tool
  return [...RECOVERY_WRITE_TOOLS].every((name) => allowed.has(name));
}

/** The execution boundary for one recovery, kept on the turn context for the rest of the turn. */
export interface DraftRecoveryBoundary {
  /** The email open in this chat when the recovery began, unscheduled, and only for a
   *  draft_changed claim: the only one update_draft may change. */
  readonly openDraftId?: string;
  /** A draft_created claim: draft_new_email may make the one write. */
  readonly allowCreate: boolean;
  /** Set by the first draft write attempt. Every later write is refused. */
  used: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Checked by dispatchTool before anything runs, while a recovery boundary is set. Undefined
 * admits the call; a string is the refusal. Synchronous, so of several calls arriving
 * together only the first write takes the slot.
 */
export function admitRecoveryCall(
  boundary: DraftRecoveryBoundary,
  call: { name: string; effect: string | undefined; input: unknown },
): string | undefined {
  if (call.effect === "read") {
    return undefined;
  }
  if (!RECOVERY_WRITE_TOOLS.has(call.name)) {
    return "Not done: while this reply is corrected, only reads and one draft change (update_draft or draft_new_email) can run. Nothing else is written or sent.";
  }
  if (boundary.used) {
    return "Not done: this correction allows one draft change, and it was already attempted. Answer from its result.";
  }
  boundary.used = true;
  const input = isRecord(call.input) ? call.input : {};
  const send = input.send_immediately;
  if (send !== undefined && send !== null && send !== false) {
    return "Not done: a correction never sends, so send_immediately is not allowed. Nothing was drafted or sent.";
  }
  if (call.name === "update_draft") {
    const draftId = typeof input.draft_id === "string" ? input.draft_id.trim() : "";
    if (!boundary.openDraftId) {
      return "Not done: this correction cannot change a draft (none open that can change, or the open one is scheduled to send).";
    }
    if (draftId !== boundary.openDraftId) {
      return `Not done: this correction can change only the email open in this chat (draft ${boundary.openDraftId}).`;
    }
    return undefined;
  }
  if (!boundary.allowCreate) {
    return "Not done: this correction cannot create a new draft; the reply did not claim one.";
  }
  const intent = input.new_email_intent;
  const recreation = input.recreate_discarded_draft;
  if (recreation === undefined && !(isRecord(intent) && intent.action === "draft")) {
    return "Not done: in this correction a new draft needs new_email_intent (action \"draft\", an exact excerpt of his current words naming each recipient) or recreate_discarded_draft. Nothing was drafted.";
  }
  return undefined;
}
