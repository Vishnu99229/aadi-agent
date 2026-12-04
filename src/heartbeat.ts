import { progress } from "./runtime_progress.js";
import { closeSync, fsyncSync, openSync, renameSync, writeSync } from "node:fs";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dataDir, releaseSha } from "./paths.js";
import { startupMarks } from "./startup_timing.js";

export const HEARTBEAT_FILE = ".aadi-heartbeat";
export const DEPLOY_RESULT_FILE = ".aadi-deploy-result.json";

/** What the heartbeat says: the deploy reads it to know which commit is running and polling. */
export interface Heartbeat {
  at: string;
  sha: string;
  pid: number;
  startedAt: string;
  getUpdatesCompleted: number;
  lastGetUpdatesAt: string | null;
  startup: Record<string, number>;
  progress?: typeof progress;
  /** This process drains its external writes on SIGTERM, SIGINT or SIGHUP and writes
   *  shutdown-report.json before it exits (lifecycle.ts). The one-time migration stops
   *  an old-layout process only when its own heartbeat says this. */
  shutdownReport: true;
}

const processStartedAt = new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString();
let getUpdatesCompleted = 0;
let lastGetUpdatesAt: string | null = null;

/** Counts one completed Telegram getUpdates call (the deploy waits for at least one). */
export function noteGetUpdatesCompleted(now = new Date()): number {
  getUpdatesCompleted += 1;
  lastGetUpdatesAt = now.toISOString();
  return getUpdatesCompleted;
}

export function heartbeatPath(dir = dataDir()): string {
  return join(dir, HEARTBEAT_FILE);
}

export function deployResultPath(dir = dataDir()): string {
  return join(dir, DEPLOY_RESULT_FILE);
}

export function currentHeartbeat(now = new Date()): Heartbeat {
  return {
    at: now.toISOString(),
    sha: releaseSha(),
    pid: process.pid,
    startedAt: processStartedAt,
    getUpdatesCompleted,
    lastGetUpdatesAt,
    startup: startupMarks(),
    progress: { ...progress },
    shutdownReport: true,
  };
}

/** Atomic and durable: a reader never sees half a heartbeat. */
export function writeDurableFile(path: string, text: string): void {
  const temp = `${path}.${process.pid}.tmp`;
  const fd = openSync(temp, "w", 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
}

export function writeHeartbeat(dir = dataDir()): void {
  writeDurableFile(heartbeatPath(dir), `${JSON.stringify(currentHeartbeat())}\n`);
}

/** The heartbeat's time and commit. Older heartbeats held only an ISO time. */
export function parseHeartbeat(text: string): { at: string; sha?: string } | undefined {
  const trimmed = text.trim();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Partial<Heartbeat>;
      return typeof parsed.at === "string" ? { at: parsed.at, sha: typeof parsed.sha === "string" ? parsed.sha : undefined } : undefined;
    } catch {
      return undefined;
    }
  }
  return { at: trimmed };
}

export interface DeployResultFile {
  buildId: number;
  status: "deployed" | "rolled_back" | "failed";
  error?: string;
}

export async function writeDeployResult(
  result: DeployResultFile,
  dir = dataDir(),
): Promise<void> {
  await writeFile(deployResultPath(dir), JSON.stringify(result), "utf8");
}

export async function readDeployResult(
  dir = dataDir(),
): Promise<DeployResultFile | undefined> {
  try {
    const raw = await readFile(deployResultPath(dir), "utf8");
    const parsed = JSON.parse(raw) as DeployResultFile;
    if (!Number.isSafeInteger(parsed.buildId) || parsed.buildId <= 0) {
      return undefined;
    }
    if (
      parsed.status !== "deployed" &&
      parsed.status !== "rolled_back" &&
      parsed.status !== "failed"
    ) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

export async function clearDeployResult(dir = dataDir()): Promise<void> {
  await unlink(deployResultPath(dir)).catch(() => undefined);
}
