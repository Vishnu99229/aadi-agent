import { isFromOwnerMessage } from "./owner_request.js";
import { delegableAction, findCapability, getAgent } from "./registry.js";
import { LocalSpecialist } from "./specialist.js";
import { isOwnGoal } from "./task_scope.js";

/** A goal is one piece of work. One that needs more changes than this is several steps, or Aadi's own. */
const MAX_GOAL_ACTIONS = 3;

/** The changes a goal of this agent can be given. An agent outside Aadi has none: it is asked, not given tools. */
export function goalActionsOf(agentId: string): string[] {
  const agent = getAgent(agentId);
  return agent instanceof LocalSpecialist ? agent.goalActions() : [];
}

/**
 * What a planned step may change, from the actions named for it. The model reads what he asked
 * for and names each action; code holds the step to exactly those names. For each it checks:
 *
 * - the words given for it are in the message he just sent. That shows they are his and nothing
 *   more: they never decide what may run, and quoting them adds no action;
 * - the step can be given it: for a fixed capability only itself, and for a goal only what its
 *   agent may do in one (delegableAction), never sending, booking, cancelling or deleting.
 *
 * With none named the step can only read, and one that is itself a change is refused.
 */
export function stepActions(
  step: { key: string; agentId: string; capability: string; allow: unknown },
  ownerText: string | undefined,
): { actions: string[]; problems: string[] } {
  const found = findCapability(step.agentId, step.capability);
  if (!found) return { actions: [], problems: [] };
  const where = `Step "${step.key}" (${step.agentId}.${step.capability})`;
  const isGoal = isOwnGoal(found);
  if (!isGoal && found.effect === "read") return { actions: [], problems: [] };
  if (found.kind === "tool" && !delegableAction(step.capability)) {
    return { actions: [], problems: [`${where} can't be done through an agent. If he asked for it, do it with your own tool.`] };
  }
  const possible = isGoal ? goalActionsOf(step.agentId) : [step.capability];
  const problems: string[] = [];
  const actions = new Set<string>();
  for (const entry of Array.isArray(step.allow) ? step.allow : []) {
    const { action, his_words: hisWords } = (entry ?? {}) as { action?: unknown; his_words?: unknown };
    const name = typeof action === "string" ? action.trim() : "";
    if (!possible.includes(name)) {
      problems.push(
        `${where} can't be given "${name}". ${possible.length > 0 ? `It can be given: ${possible.join(", ")}.` : "It can only read."} Do anything else he asked for with your own tools.`,
      );
    } else if (!isFromOwnerMessage(hisWords, ownerText)) {
      problems.push(`${where}: his_words for ${name} aren't in Vishnu's current message. Copy the words in which he asked for it exactly, or leave it out.`);
    } else {
      actions.add(name);
    }
  }
  if (actions.size > MAX_GOAL_ACTIONS) {
    problems.push(`${where} is given ${actions.size} actions; ${MAX_GOAL_ACTIONS} is the most for one step.`);
  }
  if (problems.length === 0 && !isGoal && actions.size === 0) {
    problems.push(`${where} changes something. Give it in allow, with his words asking for it, or leave the step out.`);
  }
  return { actions: [...actions], problems };
}
