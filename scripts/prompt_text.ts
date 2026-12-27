/**
 * The instructions as a model reads them (src/prompts.ts), for scripts that check what they
 * say: every tool switched on, whatever this environment's settings are.
 */
import { defaultToolNames } from "../src/agent.ts";
import { localSpecialists } from "../src/agents/index.ts";
import { promptFor } from "../src/prompts.ts";

const EVERY_TOOL = defaultToolNames(true, true, true);

export const aadiPromptText = (): Promise<string> => promptFor({ tools: EVERY_TOOL, changes: true });

export function agentPromptText(id: string, changes = true): Promise<string> {
  const agent = localSpecialists().find((entry) => entry.definition.id === id);
  if (!agent) throw new Error(`No agent is called ${id}.`);
  return agent.prompt(EVERY_TOOL.filter((name) => agent.toolNames().includes(name)), changes);
}
