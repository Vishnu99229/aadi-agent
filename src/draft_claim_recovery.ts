/**
 * Bounded recovery after the reply check finds an unsupported claim (Phase 5 routing and
 * execution corrections): the reply says a draft was created or changed, and no tool did it.
 * Without recovery the model may only rewrite its reply from reads. With it, the same retry
 * (no extra model call) may also make one draft change, when his message asks for it.
 *
 * Authorization has a deterministic part and a model-dependent part, as for a recreated
 * draft (draft_recreation.ts). Code parses no meaning from his words and grants nothing on
 * wording: no keyword, no command pattern.
 *  - deterministic, when (draftClaimRecovery): only after an "unsupported_claim" verdict, on
 *    his own chat turn (the owner_chat grant with his confirmation, at the top level of a chat
 *    turn: isOwnChatTurn), while an email he can still change is open in this chat (records:
 *    the operational object a claimed draft change is about). With no email open, the reply is
 *    corrected from reads only, exactly as before. A forwarded, background, delegated or
 *    remote turn never recovers. A hidden failure ("hides_failure") is reported, never covered
 *    by a new write. If anything this turn failed, was refused or is uncertain, or a draft or
 *    external write was already attempted, or an email write is in flight or unconfirmed, the
 *    claim may be about that call, so the reply is corrected from reads only.
 *  - deterministic, what (admitRecoveryCall, at the execution boundary in dispatchTool, for
 *    the rest of the turn): reads, plus one draft write attempt. update_draft only on the
 *    email that was open in this chat when the recovery began; draft_new_email only with the
 *    structured evidence the tool already checks against his current words (new_email_intent
 *    with action "draft", or recreate_discarded_draft). Never send_immediately (checked on the
 *    call's own arguments), and never any other write, send, discard or meta tool: those are
 *    refused outright. The first update_draft or draft_new_email attempt takes the one slot,
 *    admitted or refused, including calls made in parallel and on later iterations.
 *  - model-dependent: whether his whole current message asks for that draft change now, and
 *    is not a question, a read-only request, a negation, a condition, a hypothetical, or
 *    someone else's words he quotes or forwards, is the model's reading on that retry. A
 *    misreading is bounded, not prevented: at most one draft write, with its own Send card,
 *    and nothing is sent. A hard guarantee would need his explicit confirmation first.
 * The reply check still checks the corrected reply, and a second failure is withheld.
 */
import { toolOwnership } from "./agents/registry.js";
import type { CheckVerdict, CheckedTool } from "./reply_checker.js";

/** The draft writes a recovery may make: revise the open email, or create a new draft. */
export const RECOVERY_WRITE_TOOLS: ReadonlySet<string> = new Set(["update_draft", "draft_new_email"]);

export type DraftClaimRecovery =
  | { kind: "none"; reason: string }
  | { kind: "draft_once" };

/** Whether a failed reply check may offer the one draft-only recovery. From records only. */
export function draftClaimRecovery(input: {
  verdict: CheckVerdict;
  /** isOwnChatTurn for this loop's turn context and confirmation. */
  ownTurn: boolean;
  /** This turn's tools as the reply checker saw them. */
  tools: readonly CheckedTool[];
  /** An email write is in flight or unconfirmed this turn. */
  emailUnsettled: boolean;
  /** An email he can still change is open in this chat (activeEditableEmail, from records). */
  emailOpen: boolean;
}): DraftClaimRecovery {
  if (input.verdict !== "unsupported_claim") {
    return { kind: "none", reason: `verdict ${input.verdict} is corrected, not recovered` };
  }
  if (!input.ownTurn) {
    return { kind: "none", reason: "not his own chat turn" };
  }
  if (!input.emailOpen) {
    return { kind: "none", reason: "no email is open in this chat" };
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
  return { kind: "draft_once" };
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
  /** The email open in this chat when the recovery began: the only one update_draft may change. */
  readonly openDraftId?: string;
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
      return "Not done: no email is open in this chat, so this correction cannot change a draft.";
    }
    if (draftId !== boundary.openDraftId) {
      return `Not done: this correction can change only the email open in this chat (draft ${boundary.openDraftId}).`;
    }
    return undefined;
  }
  const intent = input.new_email_intent;
  const recreation = input.recreate_discarded_draft;
  if (recreation === undefined && !(isRecord(intent) && intent.action === "draft")) {
    return "Not done: in this correction a new draft needs new_email_intent (action \"draft\", an exact excerpt of his current words naming each recipient) or recreate_discarded_draft. Nothing was drafted.";
  }
  return undefined;
}
