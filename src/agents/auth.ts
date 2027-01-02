import { randomUUID } from "node:crypto";
import type { SendConfirmation } from "../approvals.js";
import { FORWARDED_TOOLS } from "../tools/index.js";
import type { VoiceCallTurn } from "../voice_session.js";
import type { CapabilityEffect } from "./types.js";
import { OWNER_NAME } from "../profile.js";

/**
 * Aadi is the only authority on what a task may do. It issues a grant for each
 * turn and passes agents the grant's ref. The grant itself stays in this
 * process's memory: it is never written to SQLite and never sent to a remote
 * agent, so a restart or a replayed message can't bring the owner's approval back.
 */
export type AuthSource =
  /** The owner's own typed or spoken message. */
  | "owner_chat"
  /** A phone call to Aadi (voice_turn.ts). It reads and prepares; what it approves goes through voice_approvals.ts. */
  | "voice_call"
  /** Something he forwarded or pasted: content, not an instruction. */
  | "forwarded"
  /** Aadi's own scheduled work. */
  | "background"
  /** A request that arrived from another agent over A2A. */
  | "remote_agent";

export interface AuthGrant {
  ref: string;
  source: AuthSource;
  /** Present only for owner_chat: the message that is the approval. */
  confirmation?: SendConfirmation;
  /** Present only for voice_call: the request being answered. */
  voice?: VoiceCallTurn;
  /** The owner's own words for the turn, which the send and booking gates read. */
  ownerText?: string;
  /** Lets react_to_message reach the message. */
  ctx?: { react: (emoji: string) => Promise<unknown> };
  /** Only for a grant issued with a limit of its own. */
  expiresAt?: number;
}

const grants = new Map<string, AuthGrant>();
const forwardedTools: ReadonlySet<string> = new Set(FORWARDED_TOOLS);
/** Besides reading, all a phone call may run: each one only makes or edits something that waits for his approval. */
const voiceCallTools: ReadonlySet<string> = new Set(["draft_mom", "draft_reply", "draft_new_email", "update_draft", "propose_calendar_event"]);
/** And on a call Aadi answers directly (voice_llm.ts), where each thing he says is his own message:
 *  his memories. A call to a lead is read out and approved there (voice_approvals.ts), not on a card. */
const liveCallTools: ReadonlySet<string> = new Set([...voiceCallTools, "save_memory", "update_memory", "forget_memory"]);

function sweep(now: number): void {
  for (const [ref, grant] of grants) {
    if (grant.expiresAt !== undefined && grant.expiresAt <= now) {
      grants.delete(ref);
    }
  }
}

/**
 * A grant holds for the request it was issued for, however long that takes: whoever issues it
 * revokes it when the request ends (revokeGrant), so it never covers anything after. What a tool
 * needs besides it, such as his tap on a card, is the tool's own check and is not changed by it.
 */
export function issueGrant(input: {
  source: AuthSource;
  confirmation?: SendConfirmation;
  voice?: VoiceCallTurn;
  ownerText?: string;
  ctx?: AuthGrant["ctx"];
  ttlMs?: number;
}): AuthGrant {
  const now = Date.now();
  sweep(now);
  const grant: AuthGrant = {
    ref: `auth_${randomUUID()}`,
    source: input.source,
    // A confirmation only ever rides on his own message.
    confirmation: input.source === "owner_chat" ? input.confirmation : undefined,
    ...(input.source === "voice_call" && input.voice ? { voice: input.voice } : {}),
    ownerText: input.ownerText,
    ctx: input.source === "owner_chat" ? input.ctx : undefined,
    ...(input.ttlMs ? { expiresAt: now + input.ttlMs } : {}),
  };
  grants.set(grant.ref, grant);
  return grant;
}

export function resolveGrant(ref: string | undefined): AuthGrant | undefined {
  if (!ref) {
    return undefined;
  }
  const grant = grants.get(ref);
  if (!grant) {
    return undefined;
  }
  if (grant.expiresAt !== undefined && grant.expiresAt <= Date.now()) {
    grants.delete(ref);
    return undefined;
  }
  return grant;
}

export function revokeGrant(ref: string | undefined): void {
  if (ref) {
    grants.delete(ref);
  }
}

export interface AuthDecision {
  ok: boolean;
  reason?: string;
}

/**
 * The delegation layer's own check, on top of the gates each tool already has.
 * With no grant (after a restart, or a task nobody approved) nothing may leave
 * Aadi: only reads, drafts and Aadi's own records.
 */
export function authorize(
  grant: AuthGrant | undefined,
  capability: { effect: CapabilityEffect; tool?: string; remoteExposed?: boolean },
): AuthDecision {
  const source: AuthSource = grant?.source ?? "background";
  if (source === "owner_chat") {
    return { ok: true };
  }
  if (source === "voice_call") {
    if (grant?.voice?.readOnly && capability.effect !== "read") {
      return { ok: false, reason: "BotCompose sent neither a transcript nor an id with this request, so it could run twice. It can only look things up. He can ask for the rest on Telegram." };
    }
    const live = grant?.voice?.live === true;
    const allowed = capability.effect === "read" ||
      (capability.tool ? (live ? liveCallTools : voiceCallTools).has(capability.tool) : capability.effect === "draft");
    return allowed
      ? { ok: true }
      : { ok: false, reason: `on a phone call you can only read, look things up, ${live ? "keep his memories, " : ""}and prepare emails and event proposals. Sending an email, a call to a lead and any other action you have a propose_voice_action for go through that; anything else he has to ask for or tap on Telegram.` };
  }
  if (source === "forwarded") {
    const allowed = capability.tool
      ? forwardedTools.has(capability.tool)
      : capability.effect === "read" || capability.effect === "draft";
    return allowed
      ? { ok: true }
      : { ok: false, reason: "A forwarded message can only read and draft." };
  }
  if (source === "remote_agent") {
    return capability.remoteExposed === true && capability.effect === "read"
      ? { ok: true }
      : { ok: false, reason: "This capability isn't open to other agents." };
  }
  return capability.effect === "external"
    ? { ok: false, reason: `This needs ${OWNER_NAME}'s own message or tap.` }
    : { ok: true };
}

export function grantCountForTests(): number {
  return grants.size;
}
