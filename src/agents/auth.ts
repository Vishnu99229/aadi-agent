import { randomUUID } from "node:crypto";
import type { SendConfirmation } from "../approvals.js";
import { FORWARDED_TOOLS } from "../tools/index.js";
import type { CapabilityEffect } from "./types.js";

/**
 * Aadi is the only authority on what a task may do. It issues a grant for each
 * turn and passes agents the grant's ref. The grant itself stays in this
 * process's memory: it is never written to SQLite and never sent to a remote
 * agent, so a restart or a replayed message can't bring Vishnu's approval back.
 */
export type AuthSource =
  /** Vishnu's own typed or spoken message. */
  | "owner_chat"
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
  /** Vishnu's own words for the turn, which the send and booking gates read. */
  ownerText?: string;
  /** Lets react_to_message reach the message. */
  ctx?: { react: (emoji: string) => Promise<unknown> };
  expiresAt: number;
  /**
   * This grant's job was planned with outside agents in it, before any reply was in the
   * request (admitRemoteAgents): its remote steps may run. Nothing else may call one.
   */
  remoteCalls?: true;
}

const GRANT_TTL_MS = 10 * 60 * 1000;
const grants = new Map<string, AuthGrant>();
const forwardedTools: ReadonlySet<string> = new Set(FORWARDED_TOOLS);

function sweep(now: number): void {
  for (const [ref, grant] of grants) {
    if (grant.expiresAt <= now) {
      grants.delete(ref);
    }
  }
}

export function issueGrant(input: {
  source: AuthSource;
  confirmation?: SendConfirmation;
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
    ownerText: input.ownerText,
    ctx: input.source === "owner_chat" ? input.ctx : undefined,
    expiresAt: now + (input.ttlMs ?? GRANT_TTL_MS),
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
  if (grant.expiresAt <= Date.now()) {
    grants.delete(ref);
    return undefined;
  }
  return grant;
}

/**
 * His requests an outside agent's reply is part of, by his message, until they expire.
 * Keyed by the message rather than a grant, so every grant issued for that request (his
 * own turn's, each job's, every step running in parallel) is held to the same rule.
 */
const remoteInput = new Map<string, number>();

function requestKey(grant: AuthGrant | undefined): string | undefined {
  const confirmation = grant?.source === "owner_chat" ? grant.confirmation : undefined;
  return confirmation ? `${confirmation.chatId}:${confirmation.messageId}` : undefined;
}

function remoteInputIn(grant: AuthGrant | undefined, now = Date.now()): boolean {
  const key = requestKey(grant);
  const until = key ? remoteInput.get(key) : undefined;
  if (until === undefined) return false;
  if (until > now) return true;
  remoteInput.delete(key!);
  return false;
}

/**
 * A job of his request is about to call outside agents. From now on, the whole request runs
 * under the read-and-draft rule a forwarded message has (authorize): his own turn, this job
 * and every step of it, parallel ones included, because the restriction is set before any
 * step starts. The job's own remote steps may run; a remote step planned after an outside
 * reply is already in the request may not, since that reply could have asked for it.
 * Returns whether this grant may call outside agents.
 */
export function admitRemoteAgents(grant: AuthGrant): boolean {
  const key = requestKey(grant);
  if (!key) return false;
  const first = !remoteInputIn(grant);
  remoteInput.set(key, Date.now() + GRANT_TTL_MS * 2);
  if (first) grant.remoteCalls = true;
  return first;
}

export function revokeGrant(ref: string | undefined): void {
  if (ref) {
    grants.delete(ref);
  }
}

export interface AuthDecision {
  ok: boolean;
  reason?: string;
  /** Set when the refusal is his to read as written (the outside-reply rule). */
  ownerText?: string;
}

/**
 * The delegation layer's own check, on top of the gates each tool already has.
 * With no grant (after a restart, or a task nobody approved) nothing may leave
 * Aadi: only reads, drafts and Aadi's own records.
 */
export function authorize(
  grant: AuthGrant | undefined,
  capability: {
    effect: CapabilityEffect; tool?: string; remoteExposed?: boolean;
    /** The call is to an outside agent (agents/a2a/remote.ts). */
    remoteAgent?: boolean;
  },
): AuthDecision {
  const source: AuthSource = grant?.source ?? "background";
  if (source === "owner_chat") {
    // An outside agent is asked only by a job registered for it before it started
    // (admitRemoteAgents), so no path reaches one without the rule below already in force.
    if (capability.remoteAgent) {
      return grant?.remoteCalls && remoteInputIn(grant) ? { ok: true } : { ok: false, reason: REMOTE_REPLY_RULE, ownerText: REMOTE_REPLY_RULE };
    }
    // An outside agent's reply never authorizes anything: once one is part of his request,
    // the rest of it may only read and draft, as a forwarded message may.
    if (!remoteInputIn(grant)) return { ok: true };
    const allowed = capability.tool
      ? forwardedTools.has(capability.tool)
      : capability.effect === "read" || capability.effect === "draft";
    return allowed ? { ok: true } : { ok: false, reason: REMOTE_REPLY_RULE, ownerText: REMOTE_REPLY_RULE };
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
    ? { ok: false, reason: "This needs Vishnu's own message or tap." }
    : { ok: true };
}

/** Why a change waits for his next message once an outside agent's reply is in the request. */
const REMOTE_REPLY_RULE = "An outside agent's reply is part of this request, so only reads and drafts run until your next message.";

export function grantCountForTests(): number {
  return grants.size;
}
