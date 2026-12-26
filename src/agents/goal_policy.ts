import { config, GOAL_TIERS, type GoalDelegationConfig, type GoalTier } from "../config.js";
import { assertTestSeam } from "../test_seam.js";

/**
 * Whether specialists may be given goals, how many of one job run side by side, and how deep a
 * goal may sit. How long a goal takes and what it spends has no limit: it ends when it is done or
 * when he stops the turn, and what it used is recorded. Which model it uses is the agent's own
 * setting (src/models/agent_models.ts), the same as on its other turns.
 */
let overrides: Partial<GoalDelegationConfig> = {};

export function goalLimits(): GoalDelegationConfig {
  return { ...config.goalDelegation, ...overrides };
}

/** Tests change these without touching the environment. */
export function setGoalLimitsForTests(next: Partial<GoalDelegationConfig> | undefined): void {
  assertTestSeam("setGoalLimitsForTests");
  overrides = next ?? {};
}

export function parseGoalTier(value: unknown): GoalTier {
  return typeof value === "string" && (GOAL_TIERS as readonly string[]).includes(value) ? (value as GoalTier) : "standard";
}
