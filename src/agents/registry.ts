import type { AgentHandle } from "./handle.js";
import {
  CORE_OWNER,
  type AgentId,
  type CapabilityDescriptor,
  type CapabilityEffect,
  type RetryPolicy,
} from "./types.js";

/**
 * The one place that knows which agents exist, what each can do and which agent
 * owns each tool. Aadi reads what each agent can do from here when it decides,
 * from the meaning of his message, whether to hand work to one; adding an agent
 * is a registration, not a change to the orchestrator.
 */
/**
 * How a tool that can change anything states its result. Required for every such tool, so
 * a new one cannot fall through to a result inferred from its text:
 * - stated: the tool states each outcome where it happens, with the shared helpers
 *   (receipt.ts confirmAction, completed, noChange, declined, failedAction,
 *   unconfirmedAction, awaitingApproval; email_outcomes.ts askOwner). Returning normally
 *   without a statement is uncertain, never success.
 * - email_journal: an email provider write; the email journal records its writes, cards and
 *   recoveries (email_outcomes.ts), and it may state outcomes like a stated tool.
 * - silent: not an action he is reported (a reaction, a recorded answer to a question).
 */
export type ResultContract = "stated" | "email_journal" | "silent";

/** A registered tool, as its owner declares it. A tool that can change anything says how
 *  it states its result; a read may name the records it presents (turn_decision.callRole). */
export type ToolDeclaration =
  | { name: string; effect: "read"; retry: RetryPolicy; remoteExposed?: boolean; presents?: string }
  | { name: string; effect: Exclude<CapabilityEffect, "read">; retry: RetryPolicy; result: ResultContract };

export interface ToolOwnership {
  owner: AgentId;
  effect: CapabilityEffect;
  retry: RetryPolicy;
  /** A read with nothing private in it, which another agent may ask for. */
  remoteExposed?: boolean;
  /** For a tool that can change anything: how it states its result. */
  result?: ResultContract;
  /**
   * For a read whose whole result is the owner's own records, formatted by code (never a
   * model's or a web page's words): what they are, as he reads it ("your calendar").
   * Such a read can be shown to him as a record section beside reported changes.
   */
  presents?: string;
}

interface Registration {
  handle: AgentHandle;
}

const agents = new Map<AgentId, Registration>();
const toolOwners = new Map<string, ToolOwnership>();

/** Tools that belong to no single domain. Any agent may be given them. */
const CORE_TOOLS: readonly ToolDeclaration[] = [
  { name: "get_current_time", effect: "read", retry: "safe", presents: "the current time" },
  { name: "react_to_message", effect: "write", retry: "never", result: "silent" },
  // Who Vishnu means by a name: the same lookup for every agent that works with people.
  { name: "resolve_contact", effect: "read", retry: "safe" },
  { name: "list_ignored", effect: "read", retry: "safe", presents: "what you've ignored" },
  { name: "ignore_item", effect: "write", retry: "never", result: "stated" },
  { name: "resume_item", effect: "write", retry: "never", result: "stated" },
  // Aadi's own chat surface, in place of the slash commands (owner_surface_tools.ts).
  { name: "show_panel", effect: "read", retry: "never" },
  { name: "change_setting", effect: "write", retry: "never", result: "stated" },
  { name: "manage_big_job", effect: "write", retry: "never", result: "stated" },
  { name: "file_meeting_notes", effect: "write", retry: "never", result: "stated" },
  { name: "run_maintenance", effect: "write", retry: "never", result: "stated" },
  // His answer to a contact question, recorded for the next turn: not an action he is reported.
  { name: "answer_contact_question", effect: "write", retry: "never", result: "silent" },
  { name: "propose_meeting_slots", effect: "draft", retry: "never", result: "stated" },
];

function ownershipOf(owner: AgentId, tool: ToolDeclaration): ToolOwnership {
  return tool.effect === "read"
    ? { owner, effect: tool.effect, retry: tool.retry, remoteExposed: tool.remoteExposed === true, ...(tool.presents ? { presents: tool.presents } : {}) }
    : { owner, effect: tool.effect, retry: tool.retry, result: tool.result };
}

for (const tool of CORE_TOOLS) {
  toolOwners.set(tool.name, ownershipOf(CORE_OWNER, tool));
}

export function isCoreTool(name: string): boolean {
  return toolOwners.get(name)?.owner === CORE_OWNER;
}

export function registerAgent(
  handle: AgentHandle,
  options: {
    /** The tools this agent owns. Each tool has exactly one owner. */
    ownedTools?: readonly ToolDeclaration[];
  } = {},
): void {
  const id = handle.manifest.id;
  if (id === CORE_OWNER) {
    throw new Error(`"${CORE_OWNER}" is the orchestrator and can't be registered as an agent.`);
  }
  if (agents.has(id)) {
    throw new Error(`Agent ${id} is already registered.`);
  }
  for (const tool of options.ownedTools ?? []) {
    const existing = toolOwners.get(tool.name);
    if (existing) {
      throw new Error(`Tool ${tool.name} is owned by ${existing.owner}; ${id} can't also own it.`);
    }
    toolOwners.set(tool.name, ownershipOf(id, tool));
  }
  agents.set(id, { handle });
}

export function unregisterAgent(id: AgentId): void {
  agents.delete(id);
  for (const [name, ownership] of toolOwners) {
    if (ownership.owner === id) {
      toolOwners.delete(name);
    }
  }
}

export function getAgent(id: AgentId): AgentHandle | undefined {
  return agents.get(id)?.handle;
}

export function listAgents(): AgentHandle[] {
  return [...agents.values()].map((entry) => entry.handle);
}

export function listAgentIds(): AgentId[] {
  return [...agents.keys()];
}

export function toolOwnership(tool: string): ToolOwnership | undefined {
  return toolOwners.get(tool);
}

export function ownedTools(id: AgentId): string[] {
  return [...toolOwners.entries()]
    .filter(([, ownership]) => ownership.owner === id)
    .map(([name]) => name);
}

export function allToolOwnership(): Array<{ tool: string } & ToolOwnership> {
  return [...toolOwners.entries()].map(([tool, ownership]) => ({ tool, ...ownership }));
}

export function findCapability(
  agentId: AgentId,
  capability: string,
): CapabilityDescriptor | undefined {
  return agents
    .get(agentId)
    ?.handle.getCapabilities()
    .find((item) => item.name === capability);
}

/** Every agent that offers a capability by this name. */
export function agentsWithCapability(capability: string): AgentId[] {
  return [...agents.entries()]
    .filter(([, entry]) => entry.handle.getCapabilities().some((item) => item.name === capability))
    .map(([id]) => id);
}
