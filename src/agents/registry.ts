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
export interface ToolOwnership {
  owner: AgentId;
  effect: CapabilityEffect;
  retry: RetryPolicy;
  /** A read with nothing private in it, which another agent may ask for. */
  remoteExposed?: boolean;
  /** A read that saves the file among his documents when Aadi runs it. In a job's step it does so only when asked. */
  keepsCopy?: boolean;
}

/** One of his two mailboxes, which an agent can be held to. */
export type Mailbox = "work" | "personal";

interface Registration {
  handle: AgentHandle;
  mailbox?: Mailbox;
}

const agents = new Map<AgentId, Registration>();
const toolOwners = new Map<string, ToolOwnership>();

/** Tools that belong to no single domain. Any agent may be given them. */
const CORE_TOOLS: Record<string, { effect: CapabilityEffect; retry: RetryPolicy }> = {
  get_current_time: { effect: "read", retry: "safe" },
  react_to_message: { effect: "write", retry: "never" },
  // Who the owner means by a name: the same lookup for every agent that works with people.
  resolve_contact: { effect: "read", retry: "safe" },
  list_ignored: { effect: "read", retry: "safe" },
  ignore_item: { effect: "write", retry: "never" },
  resume_item: { effect: "write", retry: "never" },
  // Aadi's own chat surface, in place of the slash commands (owner_surface_tools.ts).
  show_panel: { effect: "read", retry: "never" },
  change_setting: { effect: "write", retry: "never" },
  manage_big_job: { effect: "write", retry: "never" },
  file_meeting_notes: { effect: "write", retry: "never" },
  run_maintenance: { effect: "write", retry: "never" },
  answer_contact_question: { effect: "write", retry: "never" },
  propose_meeting_slots: { effect: "draft", retry: "never" },
};

for (const [name, detail] of Object.entries(CORE_TOOLS)) {
  toolOwners.set(name, { owner: CORE_OWNER, ...detail });
}

export function isCoreTool(name: string): boolean {
  return toolOwners.get(name)?.owner === CORE_OWNER;
}

export function registerAgent(
  handle: AgentHandle,
  options: {
    /** The tools this agent owns. Each tool has exactly one owner. */
    ownedTools?: ReadonlyArray<{ name: string; effect: CapabilityEffect; retry: RetryPolicy; remoteExposed?: boolean; keepsCopy?: boolean }>;
    /** The only mailbox this agent may read, whatever a call of it asks for. */
    mailbox?: Mailbox;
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
    toolOwners.set(tool.name, {
      owner: id,
      effect: tool.effect,
      retry: tool.retry,
      remoteExposed: tool.remoteExposed === true && tool.effect === "read",
      ...(tool.keepsCopy ? { keepsCopy: true } : {}),
    });
  }
  agents.set(id, { handle, mailbox: options.mailbox });
}

/** The one mailbox an agent is held to, or undefined: Aadi and most agents may use both. */
export function mailboxLimit(id: AgentId): Mailbox | undefined {
  return agents.get(id)?.mailbox;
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

/** Whether a tool is declared a read. A tool nobody owns isn't. */
export function onlyReads(tool: string): boolean {
  return toolOwners.get(tool)?.effect === "read";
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
