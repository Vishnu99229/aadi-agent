/**
 * What a turn's tools did, as the dispatcher recorded it, and the lines code writes from
 * those records. A reply's words are never read here: confirmations and failures that
 * no other code-written line shows (the email journal's lines, cards and notices) come
 * from these records, never from a model's claim.
 */

export type TurnToolStatus = "ok" | "failed" | "refused" | "uncertain";

/** One tool this turn, from its dispatch record. */
export interface TurnTool {
  name: string;
  /** From the tool registry: read, draft, write, external; task for a hand-off; unknown otherwise. */
  effect: string;
  status: TurnToolStatus;
  /** Record ids the call's write left behind (email-journal outcomes). */
  records: string[];
}

function toolWords(name: string): string {
  return name.split("_").join(" ");
}

/** Whether a tool can change anything. An effect not on record counts as a possible write. */
export function mayWrite(tool: TurnTool): boolean {
  return tool.effect !== "read" && tool.effect !== "task";
}

/** A line for each tool that did not finish as asked: failed, refused or uncertain. */
export function failureLines(tools: readonly TurnTool[]): string[] {
  const lines: string[] = [];
  for (const tool of tools) {
    if (tool.status === "ok") {
      continue;
    }
    const what = toolWords(tool.name);
    const line =
      tool.status === "uncertain"
        ? `I can't confirm this went through yet, so please check before trying again: ${what}.`
        : `I couldn't get this done: ${what}.`;
    if (!lines.includes(line)) {
      lines.push(line);
    }
  }
  return lines;
}

/** A line for each write that went through and has no code-written outcome line of its own. */
export function changeLines(tools: readonly TurnTool[], hasOwnLine: (tool: TurnTool) => boolean): string[] {
  const lines: string[] = [];
  for (const tool of tools) {
    const writes = tool.effect === "draft" || tool.effect === "write" || tool.effect === "external";
    if (!writes || tool.status !== "ok" || hasOwnLine(tool)) {
      continue;
    }
    const line = `Done: ${toolWords(tool.name)}.`;
    if (!lines.includes(line)) {
      lines.push(line);
    }
  }
  return lines;
}
