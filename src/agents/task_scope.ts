import { AsyncLocalStorage } from "node:async_hooks";
import { GOAL_CAPABILITY, type CapabilityDescriptor, type CapabilityEffect } from "./types.js";

/**
 * What one delegated task may change. A task can always read; besides that it may use only the
 * actions named for it, by exact name, when it was planned: a drafting tool named for it is no
 * permission to touch the calendar. The names are stored with the task (store.ts) and put in
 * force by the engine around every run of it, so a pause, a retry or a restart brings back the
 * same limit, and a task with none on record can only read. The dispatcher checks the limit in
 * force on every call, whichever loop, capability or tool made it (dispatchTool).
 *
 * This only narrows. The grant (auth.ts) and each tool's own gates and cards still apply.
 */
export interface TaskScope {
  readonly actions: ReadonlySet<string>;
}

const running = new AsyncLocalStorage<TaskScope>();

/** The limit in force here, or undefined outside a delegated task. */
export function currentTaskScope(): TaskScope | undefined {
  return running.getStore();
}

/** Of the actions asked for, the ones the task this is started from has itself. */
export function narrowedActions(actions: readonly string[] = []): string[] {
  const outer = running.getStore();
  return [...new Set(actions)].filter((name) => !outer || outer.actions.has(name));
}

/** Runs a task under its limit. Inside another task it can only be narrower. */
export function withTaskScope<T>(actions: readonly string[], work: () => T): T {
  return running.run({ actions: new Set(narrowedActions(actions)) }, work);
}

/** Whether the task running here, if any, may run this tool. */
export function taskMayRun(tool: string, effect: CapabilityEffect): boolean {
  const scope = running.getStore();
  return !scope || effect === "read" || scope.actions.has(tool);
}

/** What the model is told about a tool its task was not given. */
export function notGivenMessage(actions: Iterable<string>): string {
  const given = [...actions];
  return given.length === 0
    ? "Not done: this task is read-only. Report what you found, and name anything that should be changed as a next step for Aadi."
    : `Not done: besides reading, this task was only given ${given.join(", ")}. Report what you did and found, and name anything else that should be changed as a next step for Aadi.`;
}

/** One of Aadi's own agents working out a goal. A remote agent's skill of that name is a call outside Aadi. */
export function isOwnGoal(capability: Pick<CapabilityDescriptor, "name" | "effect">): boolean {
  return capability.name === GOAL_CAPABILITY && capability.effect !== "external";
}

/**
 * The actions in force while a step runs, from the ones stored with it: a goal's own list, or
 * for a fixed capability the tools it declares (uses). Undefined when the step changes
 * something and was not itself given: it must not start.
 */
export function actionsInForce(
  capability: Pick<CapabilityDescriptor, "name" | "effect" | "uses">,
  stored: readonly string[],
): string[] | undefined {
  if (isOwnGoal(capability)) return [...stored];
  if (capability.effect === "read") return [];
  return stored.includes(capability.name) ? [capability.name, ...(capability.uses ?? [])] : undefined;
}
