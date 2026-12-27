/** What the comparison's scripts share: the switch for paid runs, reading arguments, and keeping what they write out of git. */
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

/**
 * Why no paid run starts, whatever amount is approved. It goes back to undefined when what a run cost
 * comes from the candidate's own record (finding 8 in docs/MODEL_COMPARISON.md, deferred on
 * 27 December 2026).
 */
export const PAID_RUNS_OFF: string | undefined =
  "Nothing was run. Paid comparisons are switched off, whatever amount is approved: what a run costs can go to the wrong model. See finding 8 in docs/MODEL_COMPARISON.md.";

/** What a comparison has no use for. A value here, an empty one too, wins over the copied .env. */
export const TAKEN_AWAY = {
  TELEGRAM_BOT_TOKEN: "comparison",
  VOICE_CALLS_ENABLED: "false", VOICE_CALL_URL: "",
  CRM_LEADS_ENABLED: "false", ZOHO_MCP_URL: "",
  CURSOR_API_KEY: "", GITHUB_TOKEN: "", AUTO_DEPLOY: "false",
  A2A_SERVER_ENABLED: "false", A2A_REMOTE_AGENTS: "",
  // The laptop model would answer in a candidate's place.
  LOCAL_MODEL_ENABLED: "false", AGENT_GOAL_AGENT_BACKENDS: "",
};

export function flag(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? undefined : process.argv[at + 1];
}

export function path(value: string | undefined): string | undefined {
  return value && resolve(value.replace(/^~(?=\/)/, homedir()));
}

export function stop(message: string): never {
  console.log(message);
  process.exit(1);
}

/** Stops when git would take this file in: it is to hold his mail or chat. Its folder has to exist. */
export function keepOutOfGit(file: string): void {
  // 1: in a repository that would take it. 0 is ignored, 128 is no repository.
  if (spawnSync("git", ["-C", dirname(file), "check-ignore", "-q", file]).status === 1) {
    stop(`Nothing was done. ${file} could be committed: choose a place under local/ or outside the repository.`);
  }
}
