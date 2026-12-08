/**
 * Bounded recovery after a reply check finds an unsupported claim about a draft
 * write that never ran (Phase 5 routing/execution investigation, 8 Dec 2026).
 *
 * Distinguishes, from records only:
 *  - no draft write attempted → may recover once through a tool that can draft;
 *  - missing authorization → no recovery (read-only rewrite only);
 *  - terminal refusal / failed / uncertain / successful write → no draft recovery.
 *
 * Never unlocks send/external tools. Never weakens the reply checker itself.
 */
import { activeEditableEmail, getPendingAction } from "./action_context.js";
import { commandIntents } from "./command_intent.js";
import { routingHints } from "./agents/registry.js";
import { toolOwnership } from "./agents/registry.js";
import type { CheckedTool } from "./reply_checker.js";

const DRAFT_TOOLS = new Set(["draft_new_email", "update_draft", "draft_reply", "draft_mom"]);

/** A write this turn that could satisfy a draft create/revise claim. */
export function draftWriteAttempted(tools: readonly CheckedTool[]): boolean {
  return tools.some((tool) => {
    if (!DRAFT_TOOLS.has(tool.name)) return false;
    // Any dispatch counts as an attempt: ok, refused, failed or uncertain.
    return true;
  });
}

export function draftWriteSucceeded(tools: readonly CheckedTool[]): boolean {
  return tools.some((tool) => DRAFT_TOOLS.has(tool.name) && tool.status === "ok");
}

export function draftWriteUncertain(tools: readonly CheckedTool[]): boolean {
  return tools.some((tool) => DRAFT_TOOLS.has(tool.name) && tool.status === "uncertain");
}

export function draftWriteRefusedOrFailed(tools: readonly CheckedTool[]): boolean {
  return tools.some(
    (tool) => DRAFT_TOOLS.has(tool.name) && (tool.status === "refused" || tool.status === "failed"),
  );
}

/**
 * His current words authorize creating or revising a draft (records + intents already
 * used for routing — no new keyword catalogues). An active pending email is the
 * operational object for a revise that never said the word "draft".
 */
export function ownerAuthorizesDraftOperation(ownerText: string, chatId: number | undefined): boolean {
  const text = ownerText.trim();
  if (!text) return false;
  const intents = commandIntents(text);
  if (intents.includes("draft")) return true;
  // Email-domain wording already scored by the email specialist's routing patterns.
  const emailDomain = routingHints("email")?.patterns.some((pattern) => pattern.test(text)) === true;
  if (emailDomain && /\b(?:draft|compose|write|prepare|change|edit|update|revise|rewrite|create)\b/i.test(text)) {
    return true;
  }
  const pending = chatId !== undefined ? activeEditableEmail(getPendingAction(chatId)) : undefined;
  if (!pending?.draftId) return false;
  // Live draft is the object: a calendar *command* (book/move/remove event) keeps calendar.
  if (intents.includes("calendar")) return false;
  return /\b(?:change|edit|update|revise|remove|rewrite|shorten|tweak|duration|sentence|paragraph|subject|body)\b/i.test(text)
    || /\b(?:do not send|don't send|without sending)\b/i.test(text);
}

export type DraftClaimRecovery =
  | { kind: "none"; reason: string }
  | { kind: "draft_once"; reason: string };

/**
 * Whether an unsupported_claim check may unlock one draft-tool recovery (not sends).
 */
export function draftClaimRecovery(input: {
  ownerText: string;
  chatId: number | undefined;
  tools: readonly CheckedTool[];
  uncertainTurn: boolean;
}): DraftClaimRecovery {
  if (input.uncertainTurn) {
    return { kind: "none", reason: "uncertain external execution" };
  }
  if (draftWriteSucceeded(input.tools)) {
    return { kind: "none", reason: "draft write already succeeded" };
  }
  if (draftWriteUncertain(input.tools)) {
    return { kind: "none", reason: "draft write unconfirmed" };
  }
  if (draftWriteRefusedOrFailed(input.tools)) {
    return { kind: "none", reason: "draft write already attempted and refused or failed" };
  }
  if (draftWriteAttempted(input.tools)) {
    return { kind: "none", reason: "draft write already attempted" };
  }
  if (!ownerAuthorizesDraftOperation(input.ownerText, input.chatId)) {
    return { kind: "none", reason: "current instruction does not authorize a draft operation" };
  }
  return { kind: "draft_once", reason: "authorized draft operation with no write attempted" };
}

/** Draft-effect tools plus reads; never external/send. Used only for the one recovery retry. */
export function isDraftRecoveryTool(name: string): boolean {
  if (DRAFT_TOOLS.has(name)) return true;
  return toolOwnership(name)?.effect === "read";
}

/** The agent offers a draft write tool (email or Aadi after widen). */
export function agentCanDraft(allowed: ReadonlySet<string> | undefined): boolean {
  if (allowed === undefined) return true; // Aadi: full tool set
  return [...DRAFT_TOOLS].some((name) => allowed.has(name));
}
