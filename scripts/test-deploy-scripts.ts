/**
 * Release-deploy script checks (docs/DEPLOY.md), run against a temporary ~/aadi with a
 * fake app (writes a JSON heartbeat, exits on SIGTERM with a shutdown report), a fake
 * release check, a fake npm (records its environment, builds dist/) and a local repo.git:
 * - a second deploy is refused while the lock is held;
 * - a deploy killed mid-way leaves nothing held: the release Aadi ran starts again,
 *   --status names where it stopped, and the same command goes on from there;
 * - the supervisor refuses a second instance, starts nothing while a deploy holds
 *   stop.lock, does not count a deploy restart as a crash, and stops after CRASH_LIMIT;
 * - stop, backup, release check, switch, in that order; the build and the release check
 *   see no .env values, credential paths or data folder; the check opens a copy;
 * - before the switch a failure (a write in flight at exit, a release that would repeat
 *   an unresolved write, too little disk) changes nothing and Aadi runs on or starts again;
 * - after the switch a failure holds, never rolls back; the next deploy goes on, previous
 *   stays the last stable release, and rollback runs only with --yes;
 * - the rollback target is last_stable in deploy-state.json, written only when a release
 *   passes readiness and stability: consecutive failures, a failing retry, a supervisor
 *   restart and a deploy interrupted before or after the switch never replace it; a new
 *   stable release does (A stable, B fails, C fails: A; then C stable: A; then D stable:
 *   C); with no stable release on record nothing is guessed, so a failed release never
 *   becomes previous;
 * - an unresolved Calendar write recorded at a shutdown is kept, reported, never deleted,
 *   and blocks no deploy;
 * - a deploy starts the supervisor when none runs, and none of its locks reach it;
 * - the shutdown report blocks only a write in flight at exit, a missing report or
 *   another process's report;
 * - rollback is refused when the previous release does not support the schema;
 * - pruning keeps the active, previous and in-progress releases, and the last stable one;
 * - the migration from 7bc7704 never stops or signals the old Aadi: it refuses, touching
 *   nothing, until the owner's one-time pause; then it installs the boot script, copies
 *   every runtime file (refusing a checksum mismatch), moves the database (an older copy
 *   is set aside, never deleted), checks it with the release and requires stability; a
 *   failed start is held, and running it again finishes it;
 * - the Mac deploy refuses a commit that is not on origin/main, launches and follows the
 *   same absolute log on the phone (deploy and --migrate), extracts each command's tools
 *   into a folder of its own and deletes none, follows a running deploy's recorded log
 *   with that deploy's own scripts after a dropped session, and refuses a phone home it
 *   cannot pass literally; pruning removes only old tools folders nothing uses.
 * Linux only (flock, /proc, GNU mv -T), as on CI and the phone.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const PHONE = join(ROOT, "scripts/phone");
const fromRoot = createRequire(join(ROOT, "package.json"));
const Database = fromRoot("better-sqlite3") as typeof import("better-sqlite3");

if (process.platform !== "linux") {
  console.log("deploy scripts: skipped (needs Linux: flock, /proc and GNU coreutils, as on CI and the phone)");
  process.exit(0);
}

let failures = 0;
let passes = 0;
const cleanups: Array<() => void> = [];

function check(condition: unknown, message: string): void {
  if (condition) {
    passes += 1;
  } else {
    failures += 1;
    console.error(`FAIL: ${message}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function waitFor(what: string, test: () => boolean, timeoutMs = 20_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (test()) {
      return true;
    }
    await sleep(200);
  }
  console.error(`timed out waiting for: ${what}`);
  return false;
}

async function section(name: string, body: () => Promise<void> | void): Promise<void> {
  const selection = process.argv.slice(2);
  if (selection.length && !selection.some(part => name.includes(part))) return;
  console.log(`- ${name}`);
  try {
    await body();
  } catch (error) {
    failures += 1;
    console.error(`FAIL: ${name} threw ${error instanceof Error ? error.stack : String(error)}`);
  }
}

function sh(cwd: string, command: string, args: string[], env: NodeJS.ProcessEnv = process.env): string {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

function read(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function writeExecutable(path: string, text: string): void {
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}

const REAL_CP = sh(ROOT, "sh", ["-c", "command -v cp"]);

// The fake app: what supervise.sh starts as dist/index.js.
const FAKE_APP = `
const fs = require("fs");
const path = require("path");
const data = process.env.AADI_DATA_DIR;
const root = path.resolve(__dirname, "..");
const sha = fs.readFileSync(path.join(root, "RELEASE_SHA"), "utf8").trim();
const startedAt = new Date().toISOString();
const flag = (name) => fs.existsSync(path.join(data, name));
fs.appendFileSync(path.join(data, "fake-app-starts.log"), process.pid + " " + sha + "\\n");
if (flag("fake-crash")) process.exit(1);
if (flag("fake-exit-after-ms")) setTimeout(() => process.exit(1), Number(fs.readFileSync(path.join(data, "fake-exit-after-ms"), "utf8")));
let count = 0;
function beat() {
  count += 1;
  const file = path.join(data, ".aadi-heartbeat");
  fs.writeFileSync(file + ".tmp", JSON.stringify({ at: new Date().toISOString(), sha, pid: process.pid, startedAt, getUpdatesCompleted: count }));
  fs.renameSync(file + ".tmp", file);
}
beat();
const timer = setInterval(beat, 300);
process.on("SIGTERM", () => {
  clearInterval(timer);
  const unclean = flag("fake-unclean");
  // As lifecycle.ts does for a Calendar insert still unresolved at the shutdown cap.
  const persisted = [];
  if (flag("fake-uncertain-calendar")) {
    const Database = require("better-sqlite3");
    const db = new Database(path.join(data, "aadi.db"));
    db.exec("CREATE TABLE IF NOT EXISTS uncertain_external_writes (id TEXT PRIMARY KEY, kind TEXT NOT NULL, target TEXT NOT NULL, started_at TEXT NOT NULL, recorded_at TEXT NOT NULL, pid INTEGER NOT NULL, release_sha TEXT NOT NULL DEFAULT '')");
    const entry = { id: "write:calendar-" + process.pid, kind: "google POST", target: "www.googleapis.com/calendar/v3/calendars/primary/events", startedAt: new Date().toISOString() };
    db.prepare("INSERT INTO uncertain_external_writes VALUES (?, ?, ?, ?, ?, ?, ?)").run(entry.id, entry.kind, entry.target, entry.startedAt, new Date().toISOString(), process.pid, sha);
    db.close();
    persisted.push(entry);
  }
  fs.writeFileSync(path.join(data, "shutdown-report.json"), JSON.stringify({
    pid: process.pid, sha, writesInFlightAtExit: unclean ? 1 : 0, uncertainPersisted: persisted, uncertainNotPersisted: [],
    persistenceFailures: [], clean: !unclean && persisted.length === 0,
  }));
  setTimeout(() => process.exit(0), 200);
});
`;

// The release's dist/release_check.js for the fake app. It lists uncertain_external_writes;
// a fake_unprotected table stands for a write the release would repeat (exit 3), and a
// fake_slow_check table makes it take 8s. It records its environment in the release.
const FAKE_RELEASE_CHECK = `
const fs = require("fs");
const path = require("path");
fs.writeFileSync(path.join(__dirname, "..", ".release-check-env.txt"), Object.entries(process.env).map(([key, value]) => key + "=" + value).join("\\n"));
const Database = require("better-sqlite3");
const db = new Database(process.env.AADI_DB_PATH, { fileMustExist: true });
const has = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
if (has("fake_slow_check")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8000);
const writes = has("uncertain_external_writes")
  ? db.prepare("SELECT id FROM uncertain_external_writes").all().map((row) => ({ table: "uncertain_external_writes", ref: row.id, refusedBy: "kept as a record" }))
  : [];
const unprotected = has("fake_unprotected") ? [{ table: "scheduled_sends", ref: "scheduled send 9 (failed)", refusedBy: "" }] : [];
db.close();
console.log(JSON.stringify({ unresolved: writes.length + unprotected.length, byTable: {}, unprotected, writes: [...writes, ...unprotected] }));
process.exit(unprotected.length > 0 ? 3 : 0);
`;

interface Lab {
  dir: string;
  home: string;
  data: string;
  releases: string;
  bin: string;
  work: string;
  env: NodeJS.ProcessEnv;
  shas: string[];
}

/** A temporary phone: ~/aadi with repo.git holding three commits of a fake Aadi. */
function makeLab(): Lab {
  const dir = mkdtempSync(join(tmpdir(), "aadi-deploy-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "aadi");
  const data = join(home, "shared");
  const releases = join(home, "releases");
  const bin = join(dir, "bin");
  const work = join(dir, "work");
  for (const path of [home, data, releases, bin, work, join(work, "scripts")]) {
    mkdirSync(path, { recursive: true });
  }
  // Fake npm: records the environment it got and builds dist/index.js. It runs under
  // env -i, so it writes beside itself (the release being built), never to a path
  // passed in the environment.
  writeExecutable(join(bin, "npm"), `#!/bin/sh
case "$1" in
  ci) env > .npm-env-ci.txt; ln -s "${join(ROOT, "node_modules")}" node_modules ;;
  run) env > .npm-env-build.txt; mkdir -p dist && cp fake-app.js dist/index.js && cp fake-release-check.js dist/release_check.js ;;
esac
exit 0
`);
  writeFileSync(join(work, "fake-app.js"), FAKE_APP);
  writeFileSync(join(work, "fake-release-check.js"), FAKE_RELEASE_CHECK);
  // A release carries the phone scripts, as a real one does.
  mkdirSync(join(work, "scripts/phone"));
  for (const name of readdirSync(PHONE)) {
    copyFileSync(join(PHONE, name), join(work, "scripts/phone", name));
  }
  writeFileSync(join(work, "package-lock.json"), "{\"lockfileVersion\":3}\n");
  writeFileSync(join(work, "package.json"), `${JSON.stringify({ name: "fake-aadi", private: true, aadiRelease: { schemaVersion: 1, supportsSchemaVersions: [0, 1] } })}\n`);
  copyFileSync(join(ROOT, "scripts/write-version.sh"), join(work, "scripts/write-version.sh"));
  const git = (...args: string[]) => sh(work, "git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args]);
  git("init", "-q", "-b", "main");
  const shas: string[] = [];
  for (const marker of ["one", "two", "three"]) {
    writeFileSync(join(work, "marker.txt"), `${marker}\n`);
    git("add", "-A");
    git("commit", "-q", "-m", marker);
    shas.push(git("rev-parse", "HEAD"));
  }
  sh(dir, "git", ["init", "-q", "--bare", join(home, "repo.git")]);
  git("push", "-q", join(home, "repo.git"), "main");
  const sqlite = new Database(join(data, "aadi.db"));
  sqlite.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT); INSERT INTO notes (text) VALUES ('kept');");
  sqlite.pragma("user_version = 1");
  sqlite.close();
  writeFileSync(join(data, ".env"), "TELEGRAM_BOT_TOKEN=secret-from-env-file\n");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    AADI_HOME: home,
    SHUTDOWN_TIMEOUT_S: "2",
    EXIT_GRACE_S: "5",
    READY_TIMEOUT_S: "30",
    STABLE_WINDOW_S: "2",
    CRASH_LIMIT: "3",
    CRASH_WINDOW_S: "60",
    KEEP_RELEASES: "3",
    MIN_FREE_MB: "1",
    RESTART_DELAY_S: "1",
    POLL_S: "1",
    // These must never reach npm in the build.
    TELEGRAM_BOT_TOKEN: "leak-token-from-shell",
    AADI_DATA_DIR: data,
    GOOGLE_TOKEN_PATH: join(data, "google-token.json"),
  };
  return { dir, home, data, releases, bin, work, env, shas };
}

function run(lab: Lab, script: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}, timeoutMs = 120_000): { status: number | null; out: string } {
  const result = spawnSync("sh", [script, ...args], { env: { ...lab.env, ...extraEnv }, encoding: "utf8", timeout: timeoutMs });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

function deploy(lab: Lab, ...args: string[]): { status: number | null; out: string } {
  return run(lab, join(PHONE, "deploy.sh"), args);
}

function state(lab: Lab): Record<string, unknown> {
  const text = read(join(lab.home, "deploy-state.json"));
  return text ? JSON.parse(text) as Record<string, unknown> : {};
}

function startSupervisor(lab: Lab): ChildProcess {
  const child = spawn("sh", [join(PHONE, "supervise.sh")], { env: lab.env, stdio: "ignore" });
  cleanups.unshift(() => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
    }
  });
  return child;
}

async function stopSupervisor(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) {
    return;
  }
  const exited = new Promise((resolveExit) => child.on("exit", resolveExit));
  child.kill("SIGTERM");
  await Promise.race([exited, sleep(15_000)]);
}

function heartbeat(lab: Lab): { sha?: string; pid?: number } {
  try {
    return JSON.parse(read(join(lab.data, ".aadi-heartbeat"))) as { sha?: string; pid?: number };
  } catch {
    return {};
  }
}

function appPid(lab: Lab): number | undefined {
  const match = /^pid=(\d+)$/m.exec(read(join(lab.data, "supervisor/app.pid")));
  return match ? Number(match[1]) : undefined;
}

function alive(pid: number | undefined): boolean {
  if (!pid) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function starts(lab: Lab): string[] {
  return read(join(lab.data, "fake-app-starts.log")).split("\n").filter(Boolean);
}

function pointsTo(link: string): string {
  try {
    return readlinkSync(link);
  } catch {
    return "";
  }
}

/** deploy-tool.cjs, as the phone scripts run it. */
function tool(lab: Lab, ...args: string[]): void {
  const result = spawnSync("node", [join(PHONE, "deploy-tool.cjs"), ...args], { env: lab.env, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`deploy-tool ${args[0]} failed: ${result.stdout}${result.stderr}`);
  }
}

/** The release the rollback target record names, and the previous link. */
function rollbackTarget(lab: Lab): { previous: string; lastStable: string } {
  const lastStable = state(lab).last_stable;
  return { previous: pointsTo(join(lab.home, "previous")), lastStable: typeof lastStable === "string" ? lastStable : "" };
}

/** Build releases/<sha> through the real deploy.sh, point current at it, start the supervisor.
 *  By default the first release is then on record as stable, as the migration leaves the
 *  phone, written with the same deploy-tool commands. */
async function runningLab(extraEnv: NodeJS.ProcessEnv = {}, options: { recordStable?: boolean } = {}): Promise<{ lab: Lab; supervisor: ChildProcess }> {
  const lab = makeLab();
  Object.assign(lab.env, extraEnv);
  const built = deploy(lab, "--build-only", lab.shas[0]!);
  check(built.status === 0, `--build-only builds the first release (${built.out.trim().split("\n").pop() ?? ""})`);
  symlinkSync(`releases/${lab.shas[0]}`, join(lab.home, "current"));
  const supervisor = startSupervisor(lab);
  await waitFor("first release running", () => heartbeat(lab).sha === lab.shas[0] && alive(appPid(lab)) && heartbeat(lab).pid === appPid(lab));
  if (options.recordStable !== false) {
    const file = join(lab.home, "deploy-state.json");
    tool(lab, "state-new", file, "migration", lab.shas[0]!);
    tool(lab, "state-set", file, "stable");
  }
  return { lab, supervisor };
}

function inOrder(text: string, parts: string[]): boolean {
  let at = -1;
  for (const part of parts) {
    const next = text.indexOf(part, at + 1);
    if (next < 0) {
      console.error(`  missing or out of order: ${part}`);
      return false;
    }
    at = next;
  }
  return true;
}

function dbExec(lab: Lab, sql: string): void {
  const handle = new Database(join(lab.data, "aadi.db"));
  try {
    handle.exec(sql);
  } finally {
    handle.close();
  }
}

function backupFiles(lab: Lab): string[] {
  const dir = join(lab.data, "backups");
  return existsSync(dir) ? readdirSync(dir) : [];
}

function lockFree(path: string): boolean {
  return spawnSync("flock", ["-n", path, "true"]).status === 0;
}

/** The files a process has open. */
function openFiles(pid: number | undefined): string[] {
  if (!pid) {
    return [];
  }
  try {
    return readdirSync(`/proc/${pid}/fd`).map((fd) => {
      try {
        return readlinkSync(`/proc/${pid}/fd/${fd}`);
      } catch {
        return "";
      }
    });
  } catch {
    return [];
  }
}

/**
 * A fake tmux in <dir>/tmux-bin, its state in <dir>/tmux. has-session answers for the
 * pane process; new-session really starts the command, detached from the caller's output,
 * as tmux would; kill-session hangs up the pane. A supervisor it starts is stopped at the
 * end of the run.
 */
function fakeTmux(dir: string, data: string): string {
  const bin = join(dir, "tmux-bin");
  const state = join(dir, "tmux");
  mkdirSync(bin, { recursive: true });
  mkdirSync(state, { recursive: true });
  writeExecutable(join(bin, "tmux"), `#!/bin/sh
dir="${state}"
echo "$*" >> "$dir/calls.log"
case "$1" in
  has-session) [ -f "$dir/pane" ] && kill -0 "$(cat "$dir/pane")" 2>/dev/null ;;
  kill-session) [ -f "$dir/pane" ] && kill -HUP "$(cat "$dir/pane")" 2>/dev/null; rm -f "$dir/pane"; exit 0 ;;
  new-session) for last; do :; done; sh -c "$last" > "$dir/session.log" 2>&1 < /dev/null & echo $! > "$dir/pane"; echo $! > "$dir/new-session.pid"; exit 0 ;;
  *) exit 0 ;;
esac
`);
  cleanups.unshift(() => {
    const supervisor = Number(read(join(data, "supervisor/supervisor.pid")).trim());
    if (supervisor && read(join(state, "new-session.pid"))) {
      try {
        process.kill(supervisor, "SIGTERM");
      } catch {
        // gone
      }
    }
  });
  return bin;
}

/** Stops a supervisor started through the fake tmux, and its Aadi, gracefully. */
async function stopStarted(lab: Lab): Promise<void> {
  const supervisor = Number(read(join(lab.data, "supervisor/supervisor.pid")).trim());
  const app = appPid(lab);
  try {
    process.kill(supervisor, "SIGTERM");
  } catch {
    // gone
  }
  await waitFor("the started supervisor and its Aadi gone", () => gone(supervisor) && gone(app));
}

// ---------------------------------------------------------------------------

await section("a second deploy is refused while the lock is held", async () => {
  const lab = makeLab();
  const holder = spawn("flock", [join(lab.home, "deploy.lock"), "sleep", "30"], { stdio: "ignore" });
  cleanups.unshift(() => holder.kill("SIGTERM"));
  await waitFor("lock held", () => spawnSync("flock", ["-n", join(lab.home, "deploy.lock"), "true"]).status !== 0, 5_000);
  const refused = deploy(lab, lab.shas[1]!);
  check(refused.status === 3 && refused.out.includes("Refused: another deploy holds"), `the second deploy is refused (${refused.status}): ${refused.out}`);
  check(!existsSync(join(lab.home, "deploy-state.json")), "the refused deploy wrote no state");
  holder.kill("SIGTERM");
});

await section("a deploy killed mid-way leaves nothing held; --status says where it stopped; the same command goes on", async () => {
  const { lab, supervisor } = await runningLab();
  const firstPid = appPid(lab);
  const targetBefore = rollbackTarget(lab);
  dbExec(lab, "CREATE TABLE fake_slow_check (id INTEGER)");
  // The phone kills every process of the deploy after the backup, during the release
  // check, while it holds the deploy lock and the stop lock.
  const interrupted = spawn("sh", [join(PHONE, "deploy.sh"), lab.shas[1]!], { env: lab.env, detached: true, stdio: "ignore" });
  cleanups.unshift(() => {
    try {
      process.kill(-interrupted.pid!, "SIGKILL");
    } catch {
      // gone
    }
  });
  const reached = await waitFor("the deploy backed up", () => state(lab).state === "backed-up", 60_000);
  check(reached && !alive(firstPid), "the deploy stopped Aadi and took the backup");
  process.kill(-interrupted.pid!, "SIGKILL");
  const restarted = await waitFor("the running release started again", () => alive(appPid(lab)) && appPid(lab) !== firstPid && heartbeat(lab).pid === appPid(lab));
  check(restarted && heartbeat(lab).sha === lab.shas[0], "with the deploy gone, the supervisor starts the release Aadi ran, unchanged");
  check(pointsTo(join(lab.home, "current")) === `releases/${lab.shas[0]}` && !existsSync(join(lab.data, "supervisor/hold")), "nothing was switched or held");
  check(lockFree(join(lab.home, "deploy.lock")) && lockFree(join(lab.data, "supervisor/stop.lock")), "both locks went with the deploy's processes");
  const targetAfter = rollbackTarget(lab);
  check(targetBefore.lastStable === lab.shas[0] && targetAfter.lastStable === targetBefore.lastStable && targetAfter.previous === targetBefore.previous,
    `interrupted before the switch: the rollback target is unchanged (${JSON.stringify(targetAfter)})`);
  const status = deploy(lab, "--status");
  check(status.status === 0 && status.out.includes("state:    backed-up") && status.out.includes(`sha:      ${lab.shas[1]}`) && status.out.includes("Deploy lock: free"),
    `--status names the stage, the sha and that no deploy runs: ${status.out}`);
  dbExec(lab, "DROP TABLE fake_slow_check");
  const again = deploy(lab, lab.shas[1]!);
  check(again.status === 0 && again.out.includes("The last deploy did not finish (state: backed-up); going on from what is on disk") &&
    again.out.includes(`Release ${lab.shas[1]} is already built; reusing it unchanged.`), `the same command goes on: ${again.out.split("\n").slice(-4).join(" | ")}`);
  check(state(lab).state === "stable" && heartbeat(lab).sha === lab.shas[1], "and ends stable on the new release");
  check(pointsTo(join(lab.home, "previous")) === `releases/${lab.shas[0]}` && rollbackTarget(lab).lastStable === lab.shas[1],
    `previous is the last stable release; the new one is now the last stable (${JSON.stringify(rollbackTarget(lab))})`);
  check(!backupFiles(lab).some((name) => name.startsWith(".release-check-")), "the interrupted check's copy was removed");
  await stopSupervisor(supervisor);
});

await section("the supervisor refuses a second instance and never starts a second app", async () => {
  const { lab, supervisor } = await runningLab();
  const second = spawnSync("sh", [join(PHONE, "supervise.sh")], { env: lab.env, encoding: "utf8", timeout: 15_000 });
  check(second.status === 3 && `${second.stdout}${second.stderr}`.includes("another supervisor holds"), "a second supervisor exits at once");
  await sleep(1_500);
  check(starts(lab).length === 1, `exactly one app was started (${starts(lab).length})`);
  await stopSupervisor(supervisor);
  check(!alive(appPid(lab)) && !existsSync(join(lab.data, "supervisor/app.pid")), "stopping the supervisor stops Aadi gracefully");
});

await section("a deploy: stop, backup, release check, switch; the restart is no crash; build and check see no secrets", async () => {
  const { lab, supervisor } = await runningLab();
  const firstPid = appPid(lab);
  const result = deploy(lab, lab.shas[1]!);
  check(result.status === 0, `the deploy succeeds (${result.status})`);
  if (result.status !== 0) {
    console.error(result.out);
  }
  const target = lab.shas[1]!;
  const after = state(lab);
  check(after.state === "stable" && after.sha === target, `deploy-state.json ends stable for the sha (${String(after.state)})`);
  const stages = after.stages as Record<string, string> | undefined;
  check(["started", "built", "quiesced", "backed-up", "switched", "ready", "stable"].every((name) => stages?.[name]), "every stage was recorded");
  check(typeof after.backup === "string" && existsSync(after.backup) && (after.backup as string).startsWith(join(lab.data, "backups")), "the backup path is recorded and the file is in shared/backups");
  check(pointsTo(join(lab.home, "current")) === `releases/${target}` && pointsTo(join(lab.home, "previous")) === `releases/${lab.shas[0]}`, "current and previous are switched");
  check(heartbeat(lab).sha === target && alive(appPid(lab)) && appPid(lab) !== firstPid, "the new release runs");
  check(inOrder(result.out, [
    `Aadi pid ${firstPid} exited`,
    `Stopped safely: {"pid":${firstPid},"writesInFlightAtExit":0`,
    "Backup verified (integrity ok)",
    "Release check: no unresolved external write",
    `current -> releases/${target} (previous -> ${lab.shas[0]})`,
    "Stop lock released",
    `Ready: pid ${appPid(lab)} runs ${target}`,
    "Stable:",
  ]), "the backup only after the stop, the release check after the backup, the switch after both");
  const supLog = read(join(lab.data, "logs/supervisor.log"));
  const stoppedAt = supLog.indexOf("(intentional: a deploy stopped it)");
  const waitingAt = supLog.indexOf("a deploy holds stop.lock", stoppedAt);
  const nextStart = /started Aadi pid \d+ from (\S+)/.exec(supLog.slice(Math.max(waitingAt, 0)))?.[1];
  check(stoppedAt > 0 && waitingAt > stoppedAt && nextStart === realpathSync(join(lab.releases, target)),
    `the supervisor started nothing until the switch, then the new release (${nextStart ?? "none"})`);
  check(!supLog.includes(": crash "), "the deploy restart is intentional, not a crash");
  check(starts(lab).length === 2, `two starts in all, one per release (${starts(lab).length})`);
  const backup = new Database(after.backup as string, { readonly: true });
  check((backup.prepare("SELECT text FROM notes").get() as { text: string }).text === "kept", "the backup holds the data");
  backup.close();
  check(backupFiles(lab).some((name) => name.startsWith(`shutdown-report-${firstPid}-`)), "the shutdown report is kept with the backups");
  check(!backupFiles(lab).some((name) => name.startsWith(".release-check-")), "the release check's copy is removed");
  check(read(join(lab.releases, target, "VERSION")).includes(`hash=${target.slice(0, 7)}`), "VERSION is written into the release");
  // The build environment: the first release ran npm ci, the second reused its
  // dependencies (same lock, Node and platform) by copying.
  check(result.out.includes("copying node_modules"), "matching dependencies are copied, not reinstalled");
  const secrets = ["TELEGRAM_BOT_TOKEN", "leak-token-from-shell", "secret-from-env-file", "AADI_DATA_DIR", "GOOGLE_TOKEN_PATH"];
  for (const file of [join(lab.releases, lab.shas[0]!, ".npm-env-ci.txt"), join(lab.releases, lab.shas[0]!, ".npm-env-build.txt"), join(lab.releases, target, ".npm-env-build.txt")]) {
    const env = read(file);
    check(env.length > 0, `npm ran and recorded its environment (${file})`);
    for (const secret of [...secrets, lab.data]) {
      check(!env.includes(secret), `the build environment holds no ${secret}`);
    }
  }
  // The release check: a copy of the database, nothing else from the data folder.
  const checkEnv = read(join(lab.releases, target, ".release-check-env.txt"));
  check(checkEnv.includes(`AADI_DB_PATH=${join(lab.data, "backups", ".release-check-")}`) && !checkEnv.includes(`=${join(lab.data, "aadi.db")}`),
    "the release check opened a copy in shared/backups, never the live database");
  for (const secret of secrets) {
    check(!checkEnv.includes(secret), `the release check's environment holds no ${secret}`);
  }
  for (const name of readdirSync(join(lab.releases, target))) {
    const path = join(lab.releases, target, name);
    if (lstatSync(path).isSymbolicLink()) {
      check(!readlinkSync(path).startsWith(lab.home), `the release links nothing into ~/aadi (${name})`);
    }
  }
  check(!existsSync(join(lab.releases, target, ".env")) && !existsSync(join(lab.releases, target, "aadi.db")), "no runtime file is inside the release");

  // A stop not shown safe (a write still in flight at exit): nothing is switched, nothing
  // is held, and the release Aadi ran starts again.
  writeFileSync(join(lab.data, "fake-unclean"), "1");
  const runningPid = appPid(lab);
  const failed = deploy(lab, lab.shas[2]!);
  rmSync(join(lab.data, "fake-unclean"));
  check(failed.status === 1 && failed.out.includes(`FAILED: Aadi pid ${runningPid} was not shown to have stopped safely`) && failed.out.includes('"writesInFlightAtExit":1'),
    `the deploy stops on a write in flight at exit: ${failed.out.split("\n").slice(-8).join(" | ")}`);
  check(failed.out.includes("Nothing was switched.") && failed.out.includes(`Retry: npm run deploy -- ${lab.shas[2]}`), "it says nothing was switched, and the retry is the same command");
  const failedState = state(lab);
  check(failedState.state === "failed" && String(failedState.reason).includes("stopped safely"), "deploy-state.json says failed with the reason");
  check(!existsSync(join(lab.data, "supervisor/hold")) && pointsTo(join(lab.home, "current")) === `releases/${target}`, "nothing was held or switched");
  const back = await waitFor("the running release started again", () => alive(appPid(lab)) && appPid(lab) !== runningPid && heartbeat(lab).pid === appPid(lab));
  check(back && heartbeat(lab).sha === target, "the supervisor starts the release Aadi ran again, unchanged");
  check(backupFiles(lab).filter((name) => name.endsWith(".db")).length === 1, "no backup was taken after a stop that was not shown safe");
  const status = deploy(lab, "--status");
  check(status.out.includes("state:    failed") && status.out.includes("Supervisor: running, not held") && status.out.includes("Aadi: running"), "--status reports the failure; Aadi runs");
  await stopSupervisor(supervisor);
});

await section("a release that does not stay up is held, never rolled back; the next deploy goes on; rollback is the owner's", async () => {
  const { lab, supervisor } = await runningLab({ CRASH_LIMIT: "20" });
  const [first, failing, fixed] = lab.shas as [string, string, string];
  writeFileSync(join(lab.data, "fake-exit-after-ms"), "3000");
  const failed = run(lab, join(PHONE, "deploy.sh"), [failing], { STABLE_WINDOW_S: "5" });
  check(failed.status === 1 && failed.out.includes("did not stay up for 5s"), `the deploy fails on stability: ${failed.out.split("\n").slice(-6).join(" | ")}`);
  check(failed.out.includes("npm run deploy -- --resume") && failed.out.includes("npm run deploy -- --rollback --yes") && failed.out.includes(`Retry: npm run deploy -- ${failing}`),
    "it says how to keep it, go back or retry");
  check(read(join(lab.data, "supervisor/hold")).includes(`deploy ${failing} failed`), "the supervisor is held");
  check(pointsTo(join(lab.home, "current")) === `releases/${failing}` && pointsTo(join(lab.home, "previous")) === `releases/${first}`, "nothing rolled back: current stays");
  const quiet = await waitFor("nothing running while held", () => !alive(appPid(lab)), 30_000);
  check(quiet && state(lab).state === "failed", "nothing restarts while held; the state says failed");
  check(rollbackTarget(lab).lastStable === first, "the failed release is not recorded as stable");
  rmSync(join(lab.data, "fake-exit-after-ms"));

  const next = deploy(lab, fixed);
  check(next.status === 0 && next.out.includes("The last deploy did not finish (state: failed)"), `the next deploy goes on from the failure: ${next.out.split("\n").slice(-4).join(" | ")}`);
  check(pointsTo(join(lab.home, "current")) === `releases/${fixed}` && pointsTo(join(lab.home, "previous")) === `releases/${first}`,
    `previous stays the last stable release, not the one that failed (${pointsTo(join(lab.home, "previous"))})`);
  check(!existsSync(join(lab.data, "supervisor/hold")) && heartbeat(lab).sha === fixed, "the hold is gone and the new release runs");
  check(rollbackTarget(lab).lastStable === fixed, "the release that reached stable is now the last stable one");

  const plan = deploy(lab, "--rollback");
  check(plan.status === 0 && plan.out.includes("Rollback plan (owner-authorized only)") && plan.out.includes("Nothing was done. To proceed: npm run deploy -- --rollback --yes"),
    `without --yes a rollback only prints its plan: ${plan.out}`);
  check(pointsTo(join(lab.home, "current")) === `releases/${fixed}` && heartbeat(lab).sha === fixed, "and changes nothing");
  const rolled = deploy(lab, "--rollback", "--yes");
  check(rolled.status === 0 && rolled.out.includes(`Rolled back: ${first} is running`), `with --yes it rolls back: ${rolled.out.split("\n").slice(-3).join(" | ")}`);
  check(pointsTo(join(lab.home, "current")) === `releases/${first}` && pointsTo(join(lab.home, "previous")) === `releases/${fixed}` && heartbeat(lab).sha === first,
    "the previous release runs; the one it left is now previous");
  check(state(lab).kind === "rollback" && state(lab).state === "stable", "the rollback ends stable");
  check(rollbackTarget(lab).lastStable === first, "and the release it returned to is the last stable one");
  await stopSupervisor(supervisor);
});

await section("consecutive failed deploys, a failing retry and a supervisor restart never replace the rollback target; a stable release does", async () => {
  const started = await runningLab({ CRASH_LIMIT: "20" });
  const lab = started.lab;
  let supervisor = started.supervisor;
  const [a, b, c] = lab.shas as [string, string, string];
  const failing = async (sha: string) => {
    const result = run(lab, join(PHONE, "deploy.sh"), [sha], { STABLE_WINDOW_S: "5" });
    await waitFor("nothing running while held", () => !alive(appPid(lab)), 30_000);
    return result;
  };
  const current = () => pointsTo(join(lab.home, "current"));
  writeFileSync(join(lab.data, "fake-exit-after-ms"), "3000");

  const bFails = await failing(b);
  check(bFails.status === 1 && state(lab).state === "failed" && current() === `releases/${b}`, `B fails after the switch: ${bFails.out.split("\n").slice(-3).join(" | ")}`);
  check(JSON.stringify(rollbackTarget(lab)) === JSON.stringify({ previous: `releases/${a}`, lastStable: a }), `A stable, B fails: the target is A (${JSON.stringify(rollbackTarget(lab))})`);

  const cFails = await failing(c);
  check(cFails.status === 1 && cFails.out.includes("The last deploy did not finish (state: failed)") && current() === `releases/${c}`, "C fails after B");
  check(JSON.stringify(rollbackTarget(lab)) === JSON.stringify({ previous: `releases/${a}`, lastStable: a }), `A stable, B fails, C fails: still A (${JSON.stringify(rollbackTarget(lab))})`);

  const bFailsAgain = await failing(b);
  check(bFailsAgain.status === 1 && bFailsAgain.out.includes(`Release ${b} is already built; reusing it unchanged.`), "a retry of B fails again");
  check(JSON.stringify(rollbackTarget(lab)) === JSON.stringify({ previous: `releases/${a}`, lastStable: a }), `a failing retry: still A (${JSON.stringify(rollbackTarget(lab))})`);

  await stopSupervisor(supervisor);
  supervisor = startSupervisor(lab);
  await sleep(1_500);
  check(JSON.stringify(rollbackTarget(lab)) === JSON.stringify({ previous: `releases/${a}`, lastStable: a }) && existsSync(join(lab.data, "supervisor/hold")),
    "a supervisor restart changes neither the target nor the hold");

  const plan = deploy(lab, "--rollback");
  check(plan.status === 0 && plan.out.includes(`point current at releases/${a} and start it`), `the owner's rollback would go to A: ${plan.out.split("\n").filter((line) => line.includes("point current")).join("")}`);

  rmSync(join(lab.data, "fake-exit-after-ms"));
  const cStable = deploy(lab, c);
  check(cStable.status === 0 && current() === `releases/${c}` && heartbeat(lab).sha === c, `C reaches stable: ${cStable.out.split("\n").slice(-2).join(" | ")}`);
  check(JSON.stringify(rollbackTarget(lab)) === JSON.stringify({ previous: `releases/${a}`, lastStable: c }), `A stable, B fails, C stable: previous is A, C is the last stable (${JSON.stringify(rollbackTarget(lab))})`);

  // D: B again, now working.
  const dStable = deploy(lab, b);
  check(dStable.status === 0 && current() === `releases/${b}` && heartbeat(lab).sha === b, "D reaches stable");
  check(JSON.stringify(rollbackTarget(lab)) === JSON.stringify({ previous: `releases/${c}`, lastStable: b }), `C stable, D stable: previous is C (${JSON.stringify(rollbackTarget(lab))})`);
  check(existsSync(join(lab.releases, c)) && existsSync(join(lab.releases, b)), "pruning kept current and previous");
  await stopSupervisor(supervisor);
});

await section("a deploy interrupted after the switch never becomes the rollback target", async () => {
  const { lab, supervisor } = await runningLab();
  const [a, b, c] = lab.shas as [string, string, string];
  // Killed while it waits for stability: B runs, switched but never proven stable.
  const interrupted = spawn("sh", [join(PHONE, "deploy.sh"), b], { env: { ...lab.env, STABLE_WINDOW_S: "120" }, detached: true, stdio: "ignore" });
  cleanups.unshift(() => {
    try {
      process.kill(-interrupted.pid!, "SIGKILL");
    } catch {
      // gone
    }
  });
  const reached = await waitFor("the deploy switched and B is ready", () => state(lab).state === "ready", 90_000);
  process.kill(-interrupted.pid!, "SIGKILL");
  check(reached && pointsTo(join(lab.home, "current")) === `releases/${b}`, "the deploy was killed after the switch, while B was being proven");
  check(JSON.stringify(rollbackTarget(lab)) === JSON.stringify({ previous: `releases/${a}`, lastStable: a }), `B, never proven stable, is not recorded (${JSON.stringify(rollbackTarget(lab))})`);
  const next = deploy(lab, c);
  check(next.status === 0 && next.out.includes("The last deploy did not finish (state: ready)"), `the next deploy goes on: ${next.out.split("\n").slice(-3).join(" | ")}`);
  check(JSON.stringify(rollbackTarget(lab)) === JSON.stringify({ previous: `releases/${a}`, lastStable: c }), `previous is A, never the unproven B (${JSON.stringify(rollbackTarget(lab))})`);
  await stopSupervisor(supervisor);
});

await section("with no stable release on record nothing is guessed: a failed release never becomes previous", async () => {
  const { lab, supervisor } = await runningLab({ CRASH_LIMIT: "20" }, { recordStable: false });
  const [, b, c] = lab.shas as [string, string, string];
  writeFileSync(join(lab.data, "fake-exit-after-ms"), "3000");
  const failed = run(lab, join(PHONE, "deploy.sh"), [b], { STABLE_WINDOW_S: "5" });
  check(failed.status === 1 && failed.out.includes("No release has reached stable on record; previous is left as it is (none)."), `B fails; previous is left alone: ${failed.out.split("\n").filter((line) => line.includes("previous")).join(" | ")}`);
  check(JSON.stringify(rollbackTarget(lab)) === JSON.stringify({ previous: "", lastStable: "" }), `nothing is recorded as stable (${JSON.stringify(rollbackTarget(lab))})`);
  await waitFor("nothing running while held", () => !alive(appPid(lab)), 30_000);
  rmSync(join(lab.data, "fake-exit-after-ms"));
  const next = deploy(lab, c);
  check(next.status === 0 && pointsTo(join(lab.home, "current")) === `releases/${c}`, "C deploys and reaches stable");
  check(JSON.stringify(rollbackTarget(lab)) === JSON.stringify({ previous: "", lastStable: c }), `the failed B is not made previous; C is the last stable (${JSON.stringify(rollbackTarget(lab))})`);
  await stopSupervisor(supervisor);
});

await section("an unresolved Calendar write recorded at a shutdown is kept, reported, never deleted, and blocks no deploy", async () => {
  const { lab, supervisor } = await runningLab();
  const dbPath = join(lab.data, "aadi.db");
  const records = () => {
    const handle = new Database(dbPath, { readonly: true });
    try {
      return handle.prepare("SELECT id FROM uncertain_external_writes").all() as Array<{ id: string }>;
    } finally {
      handle.close();
    }
  };
  // The shutdown for this deploy leaves a Calendar insert unresolved and records it.
  writeFileSync(join(lab.data, "fake-uncertain-calendar"), "1");
  const firstPid = appPid(lab);
  const first = deploy(lab, lab.shas[1]!);
  rmSync(join(lab.data, "fake-uncertain-calendar"));
  check(first.status === 0, `the deploy succeeds: ${first.out.split("\n").slice(-4).join(" | ")}`);
  check(first.out.includes(`Stopped safely: {"pid":${firstPid},"writesInFlightAtExit":0,"uncertainRecorded":1`), "the stop was safe: nothing in flight; one outcome recorded as unknown");
  check(first.out.includes("Release check: 1 unresolved external write(s), kept in the database and refused by this release (never retried)") && first.out.includes(`write:calendar-${firstPid}`),
    "the release check reports it by name");
  check(String(state(lab).unresolved_writes) === "1", "deploy-state.json records how many");
  check(records().length === 1, "the record is in the database");
  const archived = backupFiles(lab).find((name) => name.startsWith(`shutdown-report-${firstPid}-`));
  check(archived !== undefined && read(join(lab.data, "backups", archived)).includes(`write:calendar-${firstPid}`), "the shutdown report naming it is kept with the backups");
  // Later deploys go on with the record still there; nothing deletes it.
  const second = deploy(lab, lab.shas[2]!);
  check(second.status === 0 && second.out.includes("Release check: 1 unresolved external write(s)"), "the next deploy reports it again and goes on");
  check(records().length === 1 && records()[0]?.id === `write:calendar-${firstPid}`, "the record was never deleted");
  await stopSupervisor(supervisor);
});

await section("a release that would repeat an unresolved write is refused before the switch; the release Aadi ran starts again", async () => {
  const { lab, supervisor } = await runningLab();
  const firstPid = appPid(lab);
  dbExec(lab, "CREATE TABLE fake_unprotected (id INTEGER)");
  const refused = deploy(lab, lab.shas[1]!);
  check(refused.status === 1 && refused.out.includes(`release ${lab.shas[1]} would run an unresolved external write again`) && refused.out.includes("scheduled send 9 (failed)"),
    `refused, naming the write: ${refused.out.split("\n").slice(-6).join(" | ")}`);
  check(refused.out.includes("Nothing was switched.") && pointsTo(join(lab.home, "current")) === `releases/${lab.shas[0]}` && !existsSync(join(lab.data, "supervisor/hold")),
    "nothing was switched or held");
  const back = await waitFor("the running release started again", () => alive(appPid(lab)) && appPid(lab) !== firstPid && heartbeat(lab).pid === appPid(lab));
  check(back && heartbeat(lab).sha === lab.shas[0], "the release Aadi ran starts again, unchanged");
  check(state(lab).state === "failed" && String(state(lab).reason).includes("would run an unresolved external write again"), "the state says why");
  await stopSupervisor(supervisor);
});

await section("a deploy refuses without enough free space, before building or stopping anything", async () => {
  const { lab, supervisor } = await runningLab();
  const firstPid = appPid(lab);
  const refused = run(lab, join(PHONE, "deploy.sh"), [lab.shas[1]!], { MIN_FREE_MB: "1000000000" });
  check(refused.status === 1 && refused.out.includes("not enough free space") && refused.out.includes("Aadi was not stopped and still runs"),
    `refused: ${refused.out.split("\n").slice(-4).join(" | ")}`);
  check(!existsSync(join(lab.releases, lab.shas[1]!)) && appPid(lab) === firstPid && alive(firstPid), "nothing was built or stopped");
  await stopSupervisor(supervisor);
});

await section("a deploy starts the supervisor when none runs, and none of its locks reach it", async () => {
  const lab = makeLab();
  const built = deploy(lab, "--build-only", lab.shas[0]!);
  check(built.status === 0, "release built");
  symlinkSync(`releases/${lab.shas[0]}`, join(lab.home, "current"));
  const bin = fakeTmux(lab.dir, lab.data);
  // As after npm run phone:pause: no supervisor and no tmux session.
  const result = run(lab, join(PHONE, "deploy.sh"), [lab.shas[1]!], { PATH: `${bin}:${lab.env.PATH ?? ""}` });
  check(result.status === 0 && result.out.includes("The supervisor is not running; starting it in tmux session aadi"), `the deploy starts it: ${result.out.split("\n").slice(-4).join(" | ")}`);
  check(starts(lab).length === 1 && starts(lab)[0]?.endsWith(lab.shas[1]!), `only the new release was started (${starts(lab).join(", ")})`);
  const supervisorPid = Number(read(join(lab.data, "supervisor/supervisor.pid")).trim());
  const tmuxPid = Number(read(join(lab.dir, "tmux/new-session.pid")).trim());
  const locks = [join(lab.home, "deploy.lock"), join(lab.data, "supervisor/stop.lock")];
  for (const [who, pid] of [["the supervisor", supervisorPid], ["its tmux command", tmuxPid], ["Aadi", appPid(lab)]] as const) {
    check(!openFiles(pid).some((file) => locks.includes(file)), `${who} holds neither the deploy lock nor the stop lock`);
  }
  check(lockFree(join(lab.home, "deploy.lock")) && lockFree(join(lab.data, "supervisor/stop.lock")), "both locks are free once the deploy ends");
  await stopStarted(lab);
});

await section("the shutdown report blocks only a write in flight at exit, a missing report or another process's report", () => {
  const dir = mkdtempSync(join(tmpdir(), "aadi-report-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "shutdown-report.json");
  const verdict = (report?: Record<string, unknown>) => {
    rmSync(file, { force: true });
    if (report) {
      writeFileSync(file, JSON.stringify(report));
    }
    return spawnSync(process.execPath, [join(PHONE, "deploy-tool.cjs"), "shutdown-report", file, "4242"], { encoding: "utf8" });
  };
  const base = { pid: 4242, writesInFlightAtExit: 0, uncertainPersisted: [], uncertainNotPersisted: [], persistenceFailures: [] };
  check(verdict({ ...base, clean: true }).status === 0, "a clean report passes");
  const lost = { id: "write:x", kind: "google POST", target: "calendar", startedAt: "2026-12-03T00:00:00.000Z" };
  const history = verdict({ ...base, uncertainPersisted: [lost], uncertainNotPersisted: [lost], persistenceFailures: [{ ...lost, operation: "record" }], clean: false });
  check(history.status === 0 && history.stdout.includes('"uncertainRecorded":1,"uncertainNotRecorded":1,"recordFailures":1,"clean":false'),
    `unknown outcomes are reported, not blocking, when nothing was in flight at exit: ${history.stdout}`);
  check(verdict({ ...base, writesInFlightAtExit: 1, clean: false }).status === 1, "a write still in flight at exit is refused");
  check(verdict({ pid: 4242, clean: true }).status === 1, "a report that does not say what was in flight is refused");
  check(verdict({ ...base, pid: 1, clean: true }).status === 1, "another process's report is refused");
  check(verdict().status === 1, "no report is refused");
});

await section("the supervisor stops after CRASH_LIMIT crashes and says why", async () => {
  const lab = makeLab();
  const built = deploy(lab, "--build-only", lab.shas[0]!);
  check(built.status === 0, "release built");
  symlinkSync(`releases/${lab.shas[0]}`, join(lab.home, "current"));
  writeFileSync(join(lab.data, "fake-crash"), "1");
  const supervisor = startSupervisor(lab);
  const exited = await waitFor("supervisor stops", () => supervisor.exitCode !== null, 30_000);
  check(exited && supervisor.exitCode === 2, `the supervisor exits 2 (${String(supervisor.exitCode)})`);
  check(read(join(lab.data, "supervisor/stopped")).includes("3 crashes within 60s"), "shared/supervisor/stopped says why");
  check(starts(lab).length === 3, `it started Aadi exactly CRASH_LIMIT times (${starts(lab).length})`);
});

/** A release folder made by hand: built marker, fake app, node_modules for deploy-tool. */
function fakeRelease(lab: Lab, sha: string, supports: number[], mtime: Date): void {
  const dir = join(lab.releases, sha);
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fake-aadi", aadiRelease: { schemaVersion: Math.max(...supports), supportsSchemaVersions: supports } }));
  writeFileSync(join(dir, "dist/index.js"), FAKE_APP);
  writeFileSync(join(dir, "dist/release_check.js"), FAKE_RELEASE_CHECK);
  writeFileSync(join(dir, "RELEASE_SHA"), `${sha}\n`);
  writeFileSync(join(dir, ".aadi-release-built"), "");
  symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
  utimesSync(dir, mtime, mtime);
}

await section("rollback is refused when the previous release does not support the database schema", () => {
  const lab = makeLab();
  const oldSha = "a".repeat(40);
  const newSha = "b".repeat(40);
  fakeRelease(lab, oldSha, [0], new Date(Date.now() - 60_000));
  fakeRelease(lab, newSha, [0, 1], new Date());
  symlinkSync(`releases/${newSha}`, join(lab.home, "current"));
  symlinkSync(`releases/${oldSha}`, join(lab.home, "previous"));
  const refused = deploy(lab, "--rollback", "--yes");
  check(refused.status === 6 && refused.out.includes("the database is at schema version 1") && refused.out.includes("supports only [0]"), `rollback is refused: ${refused.out}`);
  check(pointsTo(join(lab.home, "current")) === `releases/${newSha}` && !existsSync(join(lab.data, "supervisor/hold")) && !existsSync(join(lab.home, "deploy-state.json")),
    "nothing was changed");
});

await section("pruning keeps the active, previous and in-progress releases", () => {
  const lab = makeLab();
  const names = ["1", "2", "3", "4", "5", "6"].map((digit) => digit.repeat(40));
  names.forEach((sha, index) => fakeRelease(lab, sha, [0, 1], new Date(Date.now() - (10 - index) * 60_000)));
  symlinkSync(`releases/${names[1]}`, join(lab.home, "current"));
  symlinkSync(`releases/${names[0]}`, join(lab.home, "previous"));
  const builder = spawn("sleep", ["60"], { stdio: "ignore" });
  cleanups.unshift(() => builder.kill("SIGTERM"));
  const inProgress = join(lab.releases, `.build-${"7".repeat(40)}-${builder.pid}`);
  const abandoned = join(lab.releases, `.build-${"8".repeat(40)}-999999`);
  mkdirSync(inProgress);
  mkdirSync(abandoned);
  mkdirSync(join(lab.data, "backups"), { recursive: true });
  writeFileSync(join(lab.data, "backups/.release-check-999999.db"), "left by an interrupted check");
  // Tools folders of other Mac commands: old and unused, old but still in use, new.
  const tools = (name: string) => join(lab.home, "deploy-tools", name);
  for (const name of ["old-unused", "old-in-use", "new-unused"]) {
    mkdirSync(join(tools(name), "scripts/phone"), { recursive: true });
  }
  const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
  utimesSync(tools("old-unused"), twoHoursAgo, twoHoursAgo);
  utimesSync(tools("old-in-use"), twoHoursAgo, twoHoursAgo);
  const user = spawn("sleep", ["60"], { cwd: tools("old-in-use"), stdio: "ignore" });
  cleanups.unshift(() => user.kill("SIGTERM"));
  const pruned = deploy(lab, "--prune");
  check(pruned.status === 0, "--prune succeeds");
  const left = readdirSync(lab.releases).sort();
  check(left.includes(names[1]!) && left.includes(names[0]!), "the active and previous releases are kept");
  check(left.includes(`.build-${"7".repeat(40)}-${builder.pid}`), "a release still being built is kept");
  check(left.includes(names[5]!) && !left.includes(names[2]!) && !left.includes(names[3]!) && !left.includes(names[4]!), `the newest other fills KEEP_RELEASES=3 and older ones go (${left.join(" ")})`);
  check(!existsSync(abandoned), "an abandoned build folder is removed");
  check(!existsSync(join(lab.data, "backups/.release-check-999999.db")), "a release-check copy left by an interrupted deploy is removed");
  check(!existsSync(tools("old-unused")), "an old tools folder nothing uses is removed");
  check(existsSync(tools("old-in-use")) && existsSync(tools("new-unused")), "a tools folder still in use, or new, is kept");
  user.kill("SIGTERM");
  builder.kill("SIGTERM");
});

await section("pruning never removes the last stable release on record", () => {
  const lab = makeLab();
  const names = ["1", "2", "3", "4", "5"].map((digit) => digit.repeat(40));
  names.forEach((sha, index) => fakeRelease(lab, sha, [0, 1], new Date(Date.now() - (10 - index) * 60_000)));
  symlinkSync(`releases/${names[4]}`, join(lab.home, "current"));
  symlinkSync(`releases/${names[3]}`, join(lab.home, "previous"));
  writeFileSync(join(lab.home, "deploy-state.json"), `${JSON.stringify({ kind: "deploy", sha: names[4], state: "failed", last_stable: names[0] })}\n`);
  const pruned = deploy(lab, "--prune");
  const left = readdirSync(lab.releases).sort();
  check(pruned.status === 0 && left.includes(names[0]!) && left.includes(names[3]!) && left.includes(names[4]!), `the oldest release, the last stable one, is kept with current and previous (${left.join(" ")})`);
  check(!left.includes(names[1]!) && !left.includes(names[2]!), "together they fill KEEP_RELEASES=3; the others go");
});

await section("the migration refuses on a token-file mismatch", () => {
  const lab = makeLab();
  const old = join(lab.dir, "aadi-agent");
  mkdirSync(old);
  const sqlite = new Database(join(old, "aadi.db"));
  sqlite.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY); INSERT INTO notes DEFAULT VALUES;");
  sqlite.close();
  writeFileSync(join(old, ".env"), "TELEGRAM_BOT_TOKEN=x\n");
  writeFileSync(join(old, "google-credentials.json"), "{\"installed\":{}}\n");
  writeFileSync(join(old, "google-token.json"), "{\"refresh_token\":\"r\"}\n");
  rmSync(join(lab.data, "aadi.db"));
  const sha = "c".repeat(40);
  fakeRelease(lab, sha, [0, 1], new Date());
  // The release-aware boot script is already installed, alone in its folder.
  mkdirSync(join(lab.releases, sha, "scripts"));
  copyFileSync(join(ROOT, "scripts/phone-boot.sh"), join(lab.releases, sha, "scripts/phone-boot.sh"));
  mkdirSync(join(lab.dir, "boot"));
  const boot = join(lab.dir, "boot/start-aadi.sh");
  copyFileSync(join(ROOT, "scripts/phone-boot.sh"), boot);
  const migrateBin = join(lab.dir, "migrate-bin");
  mkdirSync(migrateBin);
  // No old tmux session and no old process: nothing to stop.
  writeExecutable(join(migrateBin, "tmux"), "#!/bin/sh\ncase \"$1\" in has-session) exit 1 ;; esac\nexit 0\n");
  // cp that changes the token copy, as a disk error or a write during the copy would.
  writeExecutable(join(migrateBin, "cp"), `#!/bin/sh
"${REAL_CP}" "$@" || exit $?
for last; do :; done
case "$last" in
  */google-token.json.migrating) printf 'changed' >> "$last" ;;
esac
`);
  const before = ["aadi.db", ".env", "google-token.json"].map((name) => read(join(old, name)));
  const result = run(lab, join(PHONE, "migrate-to-releases.sh"), [sha], {
    PATH: `${migrateBin}:${lab.env.PATH ?? ""}`,
    AADI_OLD_DIR: old,
    AADI_BOOT_SCRIPT: boot,
  });
  check(result.status === 1 && result.out.includes("REFUSED: google-token.json differs"), `the migration is refused: ${result.out}`);
  check(result.out.includes("checksum mismatch for google-token.json"), "it names the checksum mismatch");
  check(!existsSync(join(lab.data, "aadi.db")) && !existsSync(join(lab.home, "current")), "no database was moved and nothing was started");
  check(["aadi.db", ".env", "google-token.json"].every((name, index) => read(join(old, name)) === before[index]), "the old folder is unchanged");
});

// The old layout's Aadi, run by the test as `cd ~/aadi-agent && while true; ...` would be.
// 7bc7704: a bare ISO heartbeat; SIGTERM stops its polling but nothing ends the process.
// A hang-up (npm run phone:pause closes tmux session aadi) ends it at once.
const OLD_LEGACY_APP = `
const fs = require("fs");
fs.appendFileSync("old-starts.log", process.pid + "\\n");
const beat = () => fs.writeFileSync(".aadi-heartbeat", new Date().toISOString());
beat();
const timer = setInterval(beat, 300);
process.once("SIGTERM", () => {
  clearInterval(timer);
  fs.appendFileSync("old-sigterm.log", process.pid + "\\n");
  setInterval(() => {}, 1000);
});
`;

interface MigrationLab {
  lab: Lab;
  old: string;
  sha: string;
  tmux: string;
  boot: string;
  env: NodeJS.ProcessEnv;
  loopPid?: number;
}

function procState(pid: number | undefined): string {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] ?? "";
  } catch {
    return "";
  }
}

/** Exited, even if its parent has not collected it yet. */
function gone(pid: number | undefined): boolean {
  return !alive(pid) || procState(pid) === "Z";
}

function oldStarts(m: MigrationLab): number[] {
  return read(join(m.old, "old-starts.log")).split("\n").filter(Boolean).map(Number);
}

// The boot script 7bc7704 uses: the old loop.
const OLD_BOOT = "cd ~/aadi-agent && while true; do npm start; sleep 5; done\n";

/** A phone still on ~/aadi-agent, releases/<sha> built, a fake tmux; the old Aadi running in its loop if asked. */
function migrationLab(oldRunning: boolean, extraEnv: NodeJS.ProcessEnv = {}): MigrationLab {
  const lab = makeLab();
  const old = join(lab.dir, "aadi-agent");
  mkdirSync(old);
  const sqlite = new Database(join(old, "aadi.db"));
  sqlite.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT); INSERT INTO notes (text) VALUES ('old');");
  sqlite.pragma("user_version = 1");
  sqlite.close();
  writeFileSync(join(old, ".env"), "TELEGRAM_BOT_TOKEN=x\n");
  writeFileSync(join(old, "google-token.json"), "{\"refresh_token\":\"r\"}\n");
  rmSync(join(lab.data, "aadi.db"));
  const sha = "d".repeat(40);
  fakeRelease(lab, sha, [0, 1], new Date());
  // A built release carries the phone scripts and the boot script.
  mkdirSync(join(lab.releases, sha, "scripts"));
  symlinkSync(PHONE, join(lab.releases, sha, "scripts/phone"));
  copyFileSync(join(ROOT, "scripts/write-version.sh"), join(lab.releases, sha, "scripts/write-version.sh"));
  copyFileSync(join(ROOT, "scripts/phone-boot.sh"), join(lab.releases, sha, "scripts/phone-boot.sh"));
  const boot = join(lab.dir, "boot/start-aadi.sh");
  mkdirSync(join(lab.dir, "boot"));
  writeFileSync(boot, OLD_BOOT);
  const bin = fakeTmux(lab.dir, lab.data);
  const m: MigrationLab = {
    lab, old, sha, tmux: join(lab.dir, "tmux"), boot,
    env: { PATH: `${bin}:${lab.env.PATH ?? ""}`, AADI_OLD_DIR: old, AADI_BOOT_SCRIPT: boot, ...extraEnv },
  };
  if (oldRunning) {
    writeFileSync(join(old, "old-app.js"), OLD_LEGACY_APP);
    const loop = spawn("sh", ["-c", "while true; do node old-app.js; sleep 1; done"], { cwd: old, detached: true, stdio: "ignore" });
    m.loopPid = loop.pid;
    writeFileSync(join(m.tmux, "pane"), `${loop.pid}\n`);
    cleanups.unshift(() => {
      for (const signal of ["SIGCONT", "SIGKILL"] as const) {
        try {
          process.kill(-loop.pid!, signal);
        } catch {
          // gone
        }
      }
    });
  }
  return m;
}

function migrate(m: MigrationLab): { status: number | null; out: string } {
  return run(m.lab, join(PHONE, "migrate-to-releases.sh"), [m.sha], m.env, 180_000);
}

function nothingMoved(m: MigrationLab): boolean {
  return !existsSync(join(m.lab.data, "aadi.db")) && !existsSync(join(m.lab.home, "current")) && !existsSync(join(m.old, "MOVED-TO-RELEASE-LAYOUT.txt"));
}

/** The owner's one-time step: npm run phone:pause closes tmux session aadi, which hangs up the old loop and its Aadi. */
async function ownerPause(m: MigrationLab): Promise<void> {
  const oldApp = oldStarts(m)[0];
  process.kill(-m.loopPid!, "SIGHUP");
  rmSync(join(m.tmux, "pane"), { force: true });
  await waitFor("the old Aadi gone", () => gone(oldApp) && gone(m.loopPid));
}

await section("the migration never stops or signals the old Aadi (7bc7704): it refuses, touching nothing, and names the owner's one step", async () => {
  const m = migrationLab(true);
  await waitFor("the old Aadi running", () => oldStarts(m).length === 1 && read(join(m.old, ".aadi-heartbeat")) !== "");
  const oldApp = oldStarts(m)[0];
  const result = migrate(m);
  check(result.status === 1 && result.out.includes("REFUSED: the old Aadi is still running") && result.out.includes("npm run phone:pause") && result.out.includes("7bc7704"),
    `the migration refuses and names the one owner step: ${result.out.split("\n").slice(-3).join(" | ")}`);
  check(result.out.includes("The old Aadi was not touched"), "it says the old Aadi was not touched");
  check(!existsSync(join(m.old, "old-sigterm.log")) && alive(oldApp), "no signal was sent; the old Aadi still runs");
  check(alive(m.loopPid) && procState(m.loopPid) !== "T", "its restart loop runs and was not paused");
  check(!read(join(m.tmux, "calls.log")).includes("kill-session") && !read(join(m.tmux, "calls.log")).includes("new-session"), "the old tmux session was not closed and nothing was started");
  check(nothingMoved(m) && read(m.boot) === OLD_BOOT, "nothing was moved, and the boot script is unchanged");
  check(state(m.lab).kind === "migration" && state(m.lab).state === "failed" && String(state(m.lab).reason).includes("phone:pause"), "--status shows why it stopped");
});

await section("after the owner's pause the migration moves everything, starts the release and requires stability", async () => {
  const m = migrationLab(true, { STABLE_WINDOW_S: "3" });
  await waitFor("the old Aadi running", () => oldStarts(m).length === 1 && read(join(m.old, ".aadi-heartbeat")) !== "");
  await ownerPause(m);
  // A copy from an earlier attempt, of an older state of the old database.
  const stale = new Database(join(m.lab.data, "aadi.db"));
  stale.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT); INSERT INTO notes (text) VALUES ('stale');");
  stale.close();
  const oldFiles = ["aadi.db", ".env", "google-token.json"].map((name) => readFileSync(join(m.old, name)));
  const result = migrate(m);
  check(result.status === 0 && result.out.includes("Migrated:"), `the migration completes: ${result.out.split("\n").slice(-4).join(" | ")}`);
  check(inOrder(result.out, [
    "No old Aadi process runs", "Installed the release-aware boot script", "copied .env", "copied google-token.json",
    "Moving the database with the SQLite backup API", "Release check: no unresolved external write",
    "The supervisor is not running; starting it in tmux session aadi", "Ready: pid", "Stable:", "Migrated:",
  ]), "boot script, files, database, release check, start, ready, stable: in that order");
  const moved = new Database(join(m.lab.data, "aadi.db"), { readonly: true });
  check((moved.prepare("SELECT text FROM notes").get() as { text: string }).text === "old", "the live database is the old one's data");
  moved.close();
  const aside = readdirSync(m.lab.data).find((name) => name.startsWith("aadi.db.unused-"));
  const asideDb = aside ? new Database(join(m.lab.data, aside), { readonly: true }) : undefined;
  check(asideDb !== undefined && (asideDb.prepare("SELECT text FROM notes").get() as { text: string }).text === "stale", "the earlier copy was set aside, not deleted");
  asideDb?.close();
  check(["aadi.db", ".env", "google-token.json"].every((name, index) => readFileSync(join(m.old, name)).equals(oldFiles[index]!)), "the old folder's files are unchanged");
  check(read(join(m.lab.data, ".env")) === read(join(m.old, ".env")) && read(join(m.lab.data, "google-token.json")) === read(join(m.old, "google-token.json")), "credentials were copied exactly");
  const bootBackups = join(m.lab.dir, "boot-backups");
  const keptBoot = existsSync(bootBackups) ? readdirSync(bootBackups).map((dir) => join(bootBackups, dir, "start-aadi.sh")).find((path) => existsSync(path)) : undefined;
  check(read(m.boot) === read(join(ROOT, "scripts/phone-boot.sh")) && keptBoot !== undefined && read(keptBoot) === OLD_BOOT
    && readdirSync(join(m.lab.dir, "boot")).join(",") === "start-aadi.sh",
    "the release-aware boot script is installed; the old one is kept outside the boot folder, which holds nothing else");
  check(existsSync(join(m.old, "MOVED-TO-RELEASE-LAYOUT.txt")) && !existsSync(join(m.old, "old-sigterm.log")) && oldStarts(m).length === 1,
    "the old folder says where Aadi went; the old Aadi was never signalled or started again");
  check(!read(join(m.lab.releases, m.sha, ".release-check-env.txt")).includes("TELEGRAM_BOT_TOKEN"), "the release check saw no credentials");
  const stages = (state(m.lab).stages ?? {}) as Record<string, string>;
  check(state(m.lab).kind === "migration" && state(m.lab).state === "stable" && Date.parse(stages.stable ?? "") - Date.parse(stages.ready ?? "") >= 2_000,
    `stable only after the stability window (${stages.ready} -> ${stages.stable})`);
  check(heartbeat(m.lab).sha === m.sha && alive(appPid(m.lab)), "the release runs");
  const again = migrate(m);
  check(again.status === 0 && again.out.includes("Already migrated"), "running it again changes nothing");
  await stopStarted(m.lab);
});

await section("the migration fails, held and without rollback, when the new Aadi does not stay up; run again, it finishes", async () => {
  const m = migrationLab(false, { STABLE_WINDOW_S: "6", CRASH_LIMIT: "20" });
  writeFileSync(join(m.lab.data, "fake-exit-after-ms"), "4000");
  const result = migrate(m);
  check(result.status === 1 && result.out.includes("No old Aadi process runs") && result.out.includes("did not stay up for 6s"),
    `the migration fails on stability: ${result.out.split("\n").slice(-4).join(" | ")}`);
  check(state(m.lab).state === "failed" && existsSync(join(m.lab.data, "supervisor/hold")), "the state is failed and the supervisor is held");
  check(pointsTo(join(m.lab.home, "current")) === `releases/${m.sha}` && !existsSync(join(m.old, "old-starts.log")), "nothing rolled back: current stays, the old Aadi was not started");
  rmSync(join(m.lab.data, "fake-exit-after-ms"));
  await waitFor("nothing running while held", () => !alive(appPid(m.lab)), 30_000);
  const again = migrate(m);
  check(again.status === 0 && again.out.includes("was switched but not proven ready; starting and checking it again") && again.out.includes("Migrated:"),
    `run again, it finishes: ${again.out.split("\n").slice(-4).join(" | ")}`);
  check(!again.out.includes("Moving the database") && state(m.lab).state === "stable" && !existsSync(join(m.lab.data, "supervisor/hold")), "without moving the database again; stable, not held");
  await stopStarted(m.lab);
});

await section("the Mac deploy refuses a commit that is not on origin/main", () => {
  const lab = makeLab();
  const mac = join(lab.dir, "mac");
  const origin = join(lab.dir, "origin.git");
  mkdirSync(join(mac, "scripts"), { recursive: true });
  copyFileSync(join(ROOT, "scripts/deploy.sh"), join(mac, "scripts/deploy.sh"));
  copyFileSync(join(ROOT, "scripts/phone-host.sh"), join(mac, "scripts/phone-host.sh"));
  const git = (...args: string[]) => sh(mac, "git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args]);
  sh(lab.dir, "git", ["init", "-q", "--bare", origin]);
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "main");
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "main");
  git("checkout", "-q", "-b", "side");
  writeFileSync(join(mac, "side.txt"), "x\n");
  git("add", "-A");
  git("commit", "-q", "-m", "side");
  const sideSha = git("rev-parse", "HEAD");
  const sshBin = join(lab.dir, "ssh-bin");
  mkdirSync(sshBin);
  writeExecutable(join(sshBin, "ssh"), `#!/bin/sh\necho "ssh $*" >> "${join(lab.dir, "ssh-calls.log")}"\nexit 1\n`);
  const env = { ...process.env, PATH: `${sshBin}:${process.env.PATH ?? ""}` };
  const side = spawnSync("sh", [join(mac, "scripts/deploy.sh"), sideSha], { cwd: mac, env, encoding: "utf8" });
  check(side.status === 65 && side.stdout.includes("is not on origin/main"), `an unmerged commit is refused: ${side.stdout}${side.stderr}`);
  const branch = spawnSync("sh", [join(mac, "scripts/deploy.sh"), "main"], { cwd: mac, env, encoding: "utf8" });
  check(branch.status === 64 && branch.stdout.includes("not a branch or tag"), "a branch name is refused");
  const calls = read(join(lab.dir, "ssh-calls.log"));
  check(!calls.includes("git-receive-pack") && !calls.includes("nohup"), "nothing was pushed or started");
});

/**
 * A Mac checkout (scripts/deploy.sh and the phone scripts, committed on origin/main) and
 * a fake phone: ssh runs the remote command with sh -c as OpenSSH does, with HOME set to
 * the phone's home, and logs it.
 */
function macLab(phoneHomeName = "phone-home"): { mac: string; phoneHome: string; calls: string; sha: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(join(tmpdir(), "aadi-mac-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const mac = join(dir, "mac");
  const origin = join(dir, "origin.git");
  const phoneHome = join(dir, phoneHomeName);
  const calls = join(dir, "ssh-calls.log");
  mkdirSync(join(mac, "scripts/phone"), { recursive: true });
  mkdirSync(phoneHome);
  copyFileSync(join(ROOT, "scripts/deploy.sh"), join(mac, "scripts/deploy.sh"));
  copyFileSync(join(ROOT, "scripts/phone-host.sh"), join(mac, "scripts/phone-host.sh"));
  for (const name of readdirSync(PHONE)) {
    copyFileSync(join(PHONE, name), join(mac, "scripts/phone", name));
  }
  const git = (...args: string[]) => sh(mac, "git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args]);
  sh(dir, "git", ["init", "-q", "--bare", origin]);
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "main");
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "main");
  const sshBin = join(dir, "ssh-bin");
  mkdirSync(sshBin);
  writeExecutable(join(sshBin, "ssh"), `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    -p|-o|-l|-i|-F) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
shift
printf '%s\\n' "$*" >> "${calls}"
unset AADI_HOME AADI_DATA_DIR
HOME="${phoneHome}" exec sh -c "$*"
`);
  return { mac, phoneHome, calls, sha: git("rev-parse", "HEAD"), env: { ...process.env, PATH: `${sshBin}:${process.env.PATH ?? ""}` } };
}

function macDeploy(m: { mac: string; env: NodeJS.ProcessEnv }, ...args: string[]): { status: number | null; out: string } {
  const result = spawnSync("sh", [join(m.mac, "scripts/deploy.sh"), ...args], { cwd: m.mac, env: m.env, encoding: "utf8", timeout: 120_000 });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

await section("the Mac deploy launches and follows the same absolute log on the phone", () => {
  const m = macLab();
  const result = macDeploy(m, m.sha);
  const calls = read(m.calls);
  const launch = calls.split("\n").find((line) => line.includes(" nohup ")) ?? "";
  const follow = calls.split("\n").find((line) => line.includes(" --follow ")) ?? "";
  const launched = /DEPLOY_LOG='([^']+)'/.exec(launch)?.[1] ?? "";
  const followed = /--follow '([^']+)'/.exec(follow)?.[1] ?? "";
  check(launched.startsWith(join(m.phoneHome, "aadi/shared/logs/deploy-")) && launched.endsWith(".log"),
    `the launch records the phone's absolute log path (${launched || launch})`);
  check(followed === launched && !calls.includes("$HOME/aadi/shared/logs"), `--follow is given exactly that path, nothing left for quoting to break (${follow})`);
  check(launch.includes(`> '${launched}'`), "the deploy's output goes to that same file");
  check(read(launched).includes("Refused: this phone is not on the release layout yet"), "the phone deploy wrote its output there");
  check(result.out.includes("Refused: this phone is not on the release layout yet") && !result.out.includes("wrote nothing"),
    `the follow printed the deploy's own output: ${result.out.split("\n").slice(-6).join(" | ")}`);
  check(result.status === 1, "the Mac command reports the deploy's failure");
});

await section("each Mac command extracts into a tools folder of its own and deletes none", () => {
  const m = macLab();
  macDeploy(m, m.sha);
  macDeploy(m, m.sha);
  const lines = read(m.calls).split("\n");
  const launches = lines.filter((line) => line.includes(" nohup "));
  const folders = launches.map((line) => /; mkdir '([^']+)'; git /.exec(line)?.[1] ?? "");
  check(launches.length === 2 && folders.every((folder) => folder.startsWith(join(m.phoneHome, "aadi/deploy-tools/"))) && folders[0] !== folders[1],
    `two commands, two distinct folders (${folders.join(", ")})`);
  check(folders.every((folder) => existsSync(join(folder, "scripts/phone/deploy.sh"))), "the first command's tools are still there after the second");
  check(!read(m.calls).includes("rm -rf"), "no command deletes tools");
  check(folders.every((folder, index) => launches[index]!.includes(`nohup sh '${folder}/scripts/phone/deploy.sh'`) &&
    lines.some((line) => line.startsWith(`sh '${folder}/scripts/phone/deploy.sh' --follow `))), "each command runs and follows its own copy");
});

await section("the Mac migration launches the commit's own migration script and follows its log", () => {
  const m = macLab();
  const result = macDeploy(m, "--migrate", m.sha);
  const calls = read(m.calls);
  const launch = calls.split("\n").find((line) => line.includes(" nohup ")) ?? "";
  const launched = /DEPLOY_LOG='([^']+)'/.exec(launch)?.[1] ?? "";
  check(launch.includes(`/scripts/phone/migrate-to-releases.sh' ${m.sha}`), `the launch runs migrate-to-releases.sh for the sha (${launch})`);
  // This phone has no old folder, so its migration refuses; the Mac shows that output.
  check(read(launched).includes("REFUSED:") && result.out.includes("REFUSED:"), `the migration's own output was followed: ${result.out.split("\n").slice(-6).join(" | ")}`);
  check(result.status === 1, "the Mac command reports that nothing was migrated");
});

await section("after a dropped SSH session the Mac deploy follows the running deploy's recorded log", async () => {
  const m = macLab();
  const aadi = join(m.phoneHome, "aadi");
  const release = join(aadi, "releases", m.sha);
  mkdirSync(join(aadi, "shared/logs"), { recursive: true });
  mkdirSync(join(release, "scripts"), { recursive: true });
  symlinkSync(PHONE, join(release, "scripts/phone"));
  symlinkSync(`releases/${m.sha}`, join(aadi, "current"));
  // What the phone recorded when that deploy started: the absolute log path it writes to.
  const log = join(aadi, "shared/logs", `deploy-${m.sha.slice(0, 7)}-20261203T000000Z.log`);
  writeFileSync(log, "2026-12-03T00:00:00Z Deploying, started before the session dropped\n");
  // ...and the scripts it runs from: its own tools folder.
  const tools = join(aadi, "deploy-tools", "20261203T000000Z-running");
  mkdirSync(join(tools, "scripts"), { recursive: true });
  symlinkSync(PHONE, join(tools, "scripts/phone"));
  writeFileSync(join(aadi, "deploy-state.json"), JSON.stringify({ kind: "deploy", sha: m.sha, state: "stable", stages: {}, log, tools: join(tools, "scripts/phone") }));
  // The running deploy holds the lock for a few more seconds.
  const holder = spawn("flock", [join(aadi, "deploy.lock"), "sleep", "4"], { stdio: "ignore" });
  cleanups.unshift(() => holder.kill("SIGTERM"));
  await waitFor("the deploy lock held", () => existsSync(join(aadi, "deploy.lock")));
  await sleep(300);
  const result = macDeploy(m, m.sha);
  const calls = read(m.calls);
  check(result.out.includes(`A deploy is running on the phone; following ${log}`) && result.out.includes("started before the session dropped"),
    `it follows the recorded log: ${result.out.split("\n").slice(-6).join(" | ")}`);
  check(calls.includes(`--follow '${log}' ${m.sha}`), "the recorded path is passed literally");
  check(calls.includes(`d=${join(tools, "scripts/phone")}/deploy.sh;`), "it follows with the running invocation's own scripts");
  check(!calls.includes("nohup") && !calls.includes("git-receive-pack"), "nothing was pushed or started again");
  check(result.status === 0, "it reports the deploy's result once the lock is free");
});

await section("the Mac deploy refuses a phone home it cannot pass literally, before pushing or starting anything", () => {
  const m = macLab("phone home");
  const result = macDeploy(m, m.sha);
  const calls = read(m.calls);
  check(result.status === 1 && result.out.includes("is not a plain absolute path. Nothing was pushed or started."), `refused: ${result.out.split("\n").slice(-3).join(" | ")}`);
  check(!calls.includes("git-receive-pack") && !calls.includes("nohup") && !calls.includes("--follow"), "nothing was pushed, started or followed");
});

for (const cleanup of cleanups) {
  try {
    cleanup();
  } catch {
    // best effort
  }
}
console.log(`deploy scripts: ${passes} passed, ${failures} failed`);
process.exit(failures > 0 || passes === 0 ? 1 : 0);
