import { AsyncLocalStorage } from "node:async_hooks";
import { isSilentTool } from "../turn_outcomes.js";
import { GOAL_CAPABILITY, type CapabilityDescriptor, type CapabilityEffect } from "./types.js";

/**
 * What the owner himself fixed for a job, and nothing else. An agent otherwise chooses its own
 * tools and acts in its domain, under the grant and each tool's own checks and cards.
 */
export interface TaskRules {
  /** He asked for nothing to be changed: only reading runs, anywhere in the job. */
  noChanges: boolean;
  /** Scheduled emails, by id, he authorized the job to change. They go out without another
   *  tap, so a step may change no other one. */
  scheduledChanges: readonly number[];
}

export const NO_RULES: TaskRules = { noChanges: false, scheduledChanges: [] };

/** The rules around whatever runs inside a job's step: its own loop, a fixed capability, or work
 *  one of its tools starts. Read from the step's record at each check, so they hold through a
 *  pause, a retry and a restart, and a limit he adds later reaches a step already running. */
const running = new AsyncLocalStorage<() => TaskRules>();

/** The rules in force here, or undefined outside a job. */
export function currentTaskRules(): TaskRules | undefined {
  return running.getStore()?.();
}

/** The rules for work started from here: never looser than the ones already in force. */
export function rulesWithin(rules: TaskRules, outer = currentTaskRules()): TaskRules {
  return outer
    ? {
        noChanges: outer.noChanges || rules.noChanges,
        scheduledChanges: rules.scheduledChanges.filter((id) => outer.scheduledChanges.includes(id)),
      }
    : rules;
}

export function withTaskRules<T>(rules: () => TaskRules, work: () => T): T {
  const outer = running.getStore();
  return running.run(outer ? () => rulesWithin(rules(), outer()) : rules, work);
}

/** Whether a tool leaves everything as it is. A reaction on his message is not a change. */
export function changesNothing(tool: string, effect: CapabilityEffect): boolean {
  return effect === "read" || isSilentTool(tool);
}

/** One of Aadi's own agents working out a goal. A remote agent's skill of that name is a call outside Aadi. */
export function isOwnGoal(capability: Pick<CapabilityDescriptor, "name" | "effect">): boolean {
  return capability.name === GOAL_CAPABILITY && capability.effect !== "external";
}

/** Whether a step can be kept to reading: it only reads, or it is a goal, whose tools are held to it. */
export function canOnlyRead(capability: Pick<CapabilityDescriptor, "name" | "effect">): boolean {
  return capability.effect === "read" || isOwnGoal(capability);
}

/** What the model is told when it reaches for a change in read-only mode. Aadi chose that mode
 *  (no_changes), so it isn't put to the owner's words. */
export const NO_CHANGES_MESSAGE =
  "Not done: Aadi set this to read only (no_changes), so nothing can be changed here. Say what you found, and name anything that should be changed.";
