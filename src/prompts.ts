import { readFile } from "node:fs/promises";
import { tools as customTools } from "./tools/index.js";
import { fillPrompt } from "./profile.js";
import { config } from "./config.js";
import { ONE_MAILBOX, OWNER_TOOLS_OFFERED } from "./customer_mode.js";

/**
 * What a model is told before anything about the turn, put together from prompts/. Each rule
 * stands in one file: core.md is read by Aadi and every agent, areas/ holds what reading and
 * changing take in each area, system.md is Aadi's own part and agents/ the agents'
 * (docs/PROMPT_RULES_MAP.md). The text depends on the release, its settings, the profile (profile.ts) and what the reader
 * is offered, never on the turn, so it stays word for word the same and providers can reuse it.
 */
const PROMPTS = new URL("../prompts/", import.meta.url);

export const AREAS = ["email", "calendar", "sales", "knowledge", "operations", "build"] as const;
export type Area = (typeof AREAS)[number];

export interface PromptReader {
  /** The agent's own file under prompts/agents/ and its areas. Absent for Aadi, who works in all of them. */
  agent?: {
    file: string;
    /** The area it owns. */
    area?: Area;
    /** Areas it only looks things up in. */
    readsIn?: readonly Area[];
  };
  /** The tools it is offered. */
  tools: readonly string[];
  /** False in a job that changes nothing: it is told only how to read. */
  changes: boolean;
}

const OPEN = "<!-- if ";
const CLOSE = "<!-- end -->";

/** What a block can depend on besides its reader. Fixed for the process. */
const MODES: Readonly<Record<string, boolean>> = {
  "one-mailbox": ONE_MAILBOX,
  "owner-tools": OWNER_TOOLS_OFFERED,
  "ask-before-booking": config.askBeforeBooking,
  "ask-before-inviting": config.askBeforeInviting,
};

/** Whether a block is for this reader: "aadi", "agent", "changes", a mode, or a tool it is offered. */
function applies(condition: string, reader: PromptReader, file: string): boolean {
  return condition.split(" and ").every((part) => {
    const negated = part.startsWith("not ");
    const name = negated ? part.slice(4) : part;
    if (name === "aadi" || name === "agent") return ((name === "agent") === (reader.agent !== undefined)) !== negated;
    if (name === "changes") return reader.changes !== negated;
    if (Object.hasOwn(MODES, name)) return MODES[name] !== negated;
    if (!customTools[name]) throw new Error(`prompts/${file}: no tool or reader is called "${name}".`);
    return reader.tools.includes(name) !== negated;
  });
}

/** One file as this reader gets it: a block between "<!-- if ... -->" and "<!-- end -->" only when it applies. */
function forReader(text: string, file: string, reader: PromptReader): string {
  const out: string[] = [];
  let block: boolean | undefined;
  for (const line of text.split("\n")) {
    if (line.startsWith(OPEN)) {
      if (block !== undefined) throw new Error(`prompts/${file}: a block starts inside another.`);
      block = applies(line.slice(OPEN.length, line.lastIndexOf(" -->")), reader, file);
    } else if (line.trim() === CLOSE) {
      if (block === undefined) throw new Error(`prompts/${file}: a block ends that never started.`);
      block = undefined;
    } else if (block !== false) {
      out.push(line);
    }
  }
  if (block !== undefined) throw new Error(`prompts/${file}: a block is never closed.`);
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function filesFor({ agent, changes }: PromptReader): string[] {
  const reading = (area: Area): string => `areas/${area}.read.md`;
  const changing = (area: Area): string => `areas/${area}.change.md`;
  if (!agent) {
    return ["system.md", "core.md", ...AREAS.filter((area) => area !== "build" || OWNER_TOOLS_OFFERED).flatMap((area) => [reading(area), changing(area)])];
  }
  return [
    "agents/_role.md",
    "core.md",
    ...(agent.area ? [reading(agent.area), ...(changes ? [changing(agent.area)] : [])] : []),
    ...(agent.readsIn ?? []).map(reading),
    `agents/${agent.file}`,
  ];
}

/** Read once: a release's files never change while it runs. */
const composed = new Map<string, Promise<string>>();

export function promptFor(reader: PromptReader): Promise<string> {
  const key = JSON.stringify([reader.agent ?? null, reader.changes, reader.tools]);
  const known = composed.get(key);
  if (known) return known;
  const text = Promise.all(
    filesFor(reader).map(async (file) => fillPrompt(forReader(await readFile(new URL(file, PROMPTS), "utf8"), file, reader), file)),
  ).then((parts) => parts.filter(Boolean).join("\n\n"));
  composed.set(key, text);
  text.catch(() => composed.delete(key));
  return text;
}
