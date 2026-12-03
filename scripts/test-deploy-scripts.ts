/**
 * Release-deploy script checks (docs/DEPLOY.md), run against a temporary ~/aadi with a
 * fake app (writes a JSON heartbeat, exits on SIGTERM with a shutdown report), a fake
 * npm (records its environment, builds dist/index.js) and a local repo.git:
 * - a second deploy is refused while the lock is held; --status reports an interrupted
 *   deploy and a new deploy refuses to start over it;
 * - the supervisor refuses a second instance, stays held during quiesce -> backup ->
 *   switch, does not count a deploy restart as a crash, and stops after CRASH_LIMIT;
 * - the backup happens only after the quiesce; a failure after the shutdown leaves the
 *   state "failed" and nothing restarts;
 * - the build environment holds no .env values, credential paths or data folder;
 * - an unresolved Calendar write recorded at a shutdown keeps blocking deploys across a
 *   restart, after --resume and on --retry, and is never deleted;
 * - check-writes blocks every unknown provider outcome, whatever the owner was told and
 *   however old; a shutdown report that is not clean is refused even with nothing in flight;
 * - rollback is refused when the previous release does not support the schema;
 * - pruning keeps the active, previous and in-progress releases;
 * - the migration refuses on a token-file mismatch;
 * - the migration never stops old code that cannot show its writes finished (7bc7704),
 *   never takes elapsed time as proof, never kills, closes the old tmux session only
 *   after a clean stop, and requires STABLE_WINDOW_S of stability like a deploy;
 * - the Mac deploy refuses a commit that is not on origin/main;
 * - the Mac deploy launches and follows the same absolute log on the phone, follows a
 *   running deploy's recorded log after a dropped session, and refuses a phone home it
 *   cannot pass literally.
 * Linux only (flock, /proc, GNU mv -T), as on CI and the phone.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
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
  run) env > .npm-env-build.txt; mkdir -p dist && cp fake-app.js dist/index.js ;;
esac
exit 0
`);
  writeFileSync(join(work, "fake-app.js"), FAKE_APP);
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

/** Build releases/<sha> through the real deploy.sh, point current at it, start the supervisor. */
async function runningLab(): Promise<{ lab: Lab; supervisor: ChildProcess }> {
  const lab = makeLab();
  const built = deploy(lab, "--build-only", lab.shas[0]!);
  check(built.status === 0, `--build-only builds the first release (${built.out.trim().split("\n").pop() ?? ""})`);
  symlinkSync(`releases/${lab.shas[0]}`, join(lab.home, "current"));
  const supervisor = startSupervisor(lab);
  await waitFor("first release running", () => heartbeat(lab).sha === lab.shas[0] && alive(appPid(lab)) && heartbeat(lab).pid === appPid(lab));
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

await section("--status reports an interrupted deploy, and a new deploy will not start over it", async () => {
  const lab = makeLab();
  mkdirSync(join(lab.releases, lab.shas[0]!), { recursive: true });
  symlinkSync(`releases/${lab.shas[0]}`, join(lab.home, "current"));
  const sleeper = spawn("sleep", ["60"], { stdio: "ignore" });
  cleanups.unshift(() => sleeper.kill("SIGTERM"));
  mkdirSync(join(lab.data, "supervisor"), { recursive: true });
  writeFileSync(join(lab.data, "supervisor/supervisor.pid"), `${sleeper.pid}\n`);
  const interrupted = {
    kind: "deploy", sha: lab.shas[1], state: "quiesced", previous: lab.shas[0],
    stages: { started: "2026-12-03T05:00:00.000Z", built: "2026-12-03T05:01:00.000Z", quiesced: "2026-12-03T05:02:00.000Z" },
    updated_at: "2026-12-03T05:02:00.000Z",
  };
  writeFileSync(join(lab.home, "deploy-state.json"), JSON.stringify(interrupted));
  const status = deploy(lab, "--status");
  check(status.status === 0, "--status succeeds");
  check(status.out.includes("state:    quiesced") && status.out.includes(`sha:      ${lab.shas[1]}`), `--status names the stage and sha: ${status.out}`);
  check(status.out.includes("quiesced   2026-12-03T05:02:00.000Z") && status.out.includes("Deploy lock: free"), "--status shows the stage times and that no deploy is running");
  const before = read(join(lab.home, "deploy-state.json"));
  const refused = deploy(lab, lab.shas[2]!);
  check(refused.status === 4 && refused.out.includes("the last deploy is not finished (state: quiesced)"), `a new deploy refuses to start over it: ${refused.out}`);
  check(read(join(lab.home, "deploy-state.json")) === before, "the interrupted state is left exactly as it was");
  sleeper.kill("SIGTERM");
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

await section("a deploy: held through quiesce, backup and switch; the restart is no crash; build env is clean", async () => {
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
  check(["started", "built", "quiesced", "backed-up", "switched", "starting", "ready", "stable"].every((name) => stages?.[name]), "every stage was recorded");
  check(typeof after.backup === "string" && existsSync(after.backup) && (after.backup as string).startsWith(join(lab.data, "backups")), "the backup path is recorded and the file is in shared/backups");
  check(pointsTo(join(lab.home, "current")) === `releases/${target}` && pointsTo(join(lab.home, "previous")) === `releases/${lab.shas[0]}`, "current and previous are switched");
  check(heartbeat(lab).sha === target && alive(appPid(lab)) && appPid(lab) !== firstPid, "the new release runs");
  check(inOrder(result.out, [
    "Supervisor held",
    `Aadi pid ${firstPid} exited`,
    "No external write in flight or unresolved",
    "Backup verified (integrity ok)",
    `current -> releases/${target}`,
    "Hold released",
    `Ready: pid ${appPid(lab)} runs ${target}`,
    "Stable:",
  ]), "the backup happens only after the quiesce; the switch only after the backup");
  const supLog = read(join(lab.data, "logs/supervisor.log"));
  const heldAt = supLog.indexOf("held: deploy");
  const releasedAt = supLog.indexOf("hold released", heldAt);
  check(heldAt > 0 && releasedAt > heldAt && !supLog.slice(heldAt, releasedAt).includes("started Aadi"), "the supervisor started nothing while held");
  check(supLog.includes(`intentional: deploy ${target}`) && !supLog.includes(": crash "), "the deploy restart is intentional, not a crash");
  check(starts(lab).length === 2, `two starts in all, one per release (${starts(lab).length})`);
  const backup = new Database(after.backup as string, { readonly: true });
  check((backup.prepare("SELECT text FROM notes").get() as { text: string }).text === "kept", "the backup holds the data");
  backup.close();
  check(read(join(lab.releases, target, "VERSION")).includes(`hash=${target.slice(0, 7)}`), "VERSION is written into the release");
  // The build environment: the first release ran npm ci, the second reused its
  // dependencies (same lock, Node and platform) by copying.
  check(result.out.includes("copying node_modules"), "matching dependencies are copied, not reinstalled");
  for (const file of [join(lab.releases, lab.shas[0]!, ".npm-env-ci.txt"), join(lab.releases, lab.shas[0]!, ".npm-env-build.txt"), join(lab.releases, target, ".npm-env-build.txt")]) {
    const env = read(file);
    check(env.length > 0, `npm ran and recorded its environment (${file})`);
    for (const secret of ["TELEGRAM_BOT_TOKEN", "leak-token-from-shell", "secret-from-env-file", "AADI_DATA_DIR", "GOOGLE_TOKEN_PATH", lab.data]) {
      check(!env.includes(secret), `the build environment holds no ${secret}`);
    }
  }
  for (const name of readdirSync(join(lab.releases, target))) {
    const path = join(lab.releases, target, name);
    if (lstatSync(path).isSymbolicLink()) {
      check(!readlinkSync(path).startsWith(lab.home), `the release links nothing into ~/aadi (${name})`);
    }
  }
  check(!existsSync(join(lab.releases, target, ".env")) && !existsSync(join(lab.releases, target, "aadi.db")), "no runtime file is inside the release");

  // A failure after the shutdown: the next deploy finds an unclean shutdown.
  writeFileSync(join(lab.data, "fake-unclean"), "1");
  const runningPid = appPid(lab);
  const failed = deploy(lab, lab.shas[2]!);
  check(failed.status === 1 && failed.out.includes("FAILED: the shutdown was not clean"), `the deploy stops on an unclean shutdown: ${failed.out.split("\n").slice(-8).join(" | ")}`);
  check(failed.out.includes("Recovery:") && failed.out.includes("--resume") && failed.out.includes(`${lab.shas[2]} --retry`), "it prints how to start the previous release and how to retry");
  const failedState = state(lab);
  check(failedState.state === "failed" && String(failedState.reason).includes("not clean"), "deploy-state.json says failed with the reason");
  check(read(join(lab.data, "supervisor/hold")).includes(`deploy ${lab.shas[2]} failed`), "the supervisor stays held");
  check(pointsTo(join(lab.home, "current")) === `releases/${target}`, "current was not switched");
  const startsAfterStop = starts(lab).length;
  await sleep(4_000);
  check(!alive(runningPid) && appPid(lab) === undefined && starts(lab).length === startsAfterStop, "nothing restarted after the failure");
  check(!existsSync(join(lab.data, "backups")) || readdirSync(join(lab.data, "backups")).length === 1, "no backup was taken after an unclean shutdown");
  const status = deploy(lab, "--status");
  check(status.out.includes("state:    failed") && status.out.includes("Supervisor: held") && status.out.includes("Aadi: not running"), "--status reports the failure and the hold");
  await stopSupervisor(supervisor);
});

await section("an unresolved Calendar write keeps blocking deploys across a restart, --resume and --retry", async () => {
  const { lab, supervisor } = await runningLab();
  const target = lab.shas[1]!;
  const dbPath = join(lab.data, "aadi.db");
  // 1. The shutdown for a deploy leaves a Calendar insert unresolved and records it.
  writeFileSync(join(lab.data, "fake-uncertain-calendar"), "1");
  const first = deploy(lab, target);
  check(first.status === 1 && first.out.includes("FAILED: the shutdown was not clean"), `the deploy stops on the uncertain write: ${first.out.split("\n").slice(-6).join(" | ")}`);
  rmSync(join(lab.data, "fake-uncertain-calendar"));
  const recorded = (() => {
    const handle = new Database(dbPath, { readonly: true });
    try {
      return handle.prepare("SELECT id, recorded_at FROM uncertain_external_writes").all() as Array<{ id: string; recorded_at: string }>;
    } finally {
      handle.close();
    }
  })();
  check(recorded.length === 1, "the uncertain Calendar write is in the database");
  // 2. The documented recovery: --resume starts a new process on the old release.
  const resumed = deploy(lab, "--resume");
  check(resumed.status === 0, "--resume releases the hold");
  await waitFor("a new process", () => alive(appPid(lab)) && heartbeat(lab).pid === appPid(lab) && heartbeat(lab).sha === lab.shas[0]);
  const restartedPid = appPid(lab);
  const beat = JSON.parse(read(join(lab.data, ".aadi-heartbeat"))) as { startedAt: string };
  check(Date.parse(beat.startedAt) > Date.parse(recorded[0]?.recorded_at ?? ""), "the new process started after the record was written");
  // 3. A retry refuses before stopping anything.
  const retry = deploy(lab, target, "--retry");
  check(retry.status === 1 && retry.out.includes("FAILED (Aadi untouched): external writes are unresolved") && retry.out.includes("uncertain_external_writes") && retry.out.includes("calendar"),
    `--retry is refused while the record remains: ${retry.out.split("\n").slice(-4).join(" | ")}`);
  check(appPid(lab) === restartedPid && alive(restartedPid) && !existsSync(join(lab.data, "supervisor/hold")), "Aadi was not stopped or held");
  check(pointsTo(join(lab.home, "current")) === `releases/${lab.shas[0]}` && state(lab).state === "failed", "nothing was switched; the state says failed");
  // 4. The check itself, after the stop, ignores when any process started.
  const direct = spawnSync(process.execPath, [join(PHONE, "deploy-tool.cjs"), "check-writes", join(lab.releases, lab.shas[0]!), dbPath, "all"], { encoding: "utf8" });
  check(direct.status === 1 && direct.stdout.includes(recorded[0]?.id ?? "missing"), "check-writes all names the record");
  const again = new Database(dbPath, { readonly: true });
  check((again.prepare("SELECT COUNT(*) AS n FROM uncertain_external_writes").get() as { n: number }).n === 1, "the record was never deleted");
  again.close();
  await stopSupervisor(supervisor);
});

await section("check-writes blocks every unknown provider outcome, however old and whatever the owner was told", () => {
  const dir = mkdtempSync(join(tmpdir(), "aadi-writes-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "aadi.db");
  const handle = new Database(dbPath);
  handle.exec(`
    CREATE TABLE scheduled_sends (id INTEGER PRIMARY KEY, status TEXT, claimed_at TEXT);
    CREATE TABLE sales_sequences (id INTEGER PRIMARY KEY, status TEXT, stop_reason TEXT);
    CREATE TABLE sales_sequence_steps (sequence_id INTEGER, step_no INTEGER, status TEXT, claimed_at TEXT);
    CREATE TABLE command_sends (idem_key TEXT, status TEXT, created_at TEXT);
    CREATE TABLE pending_actions (draft_id TEXT, google_account TEXT, status TEXT, sent_message_id TEXT);
    CREATE TABLE unconfirmed_draft_deliveries (account TEXT, draft_id TEXT, attempted_at TEXT);
    -- Outcome unknown: a live claim, a stale claim the owner was told about ('failed' with a claim).
    -- Outcome recorded: sent, never claimed, or released.
    INSERT INTO scheduled_sends VALUES (1, 'sending', '2020-01-01T00:00:00.000Z'), (2, 'failed', '2020-01-01T00:00:00.000Z'),
      (3, 'failed', NULL), (4, 'sent', '2020-01-01T00:00:00.000Z'), (5, 'cancelled', NULL);
    INSERT INTO sales_sequences VALUES (1, 'stopped', 'send_unconfirmed'), (2, 'active', NULL);
    INSERT INTO sales_sequence_steps VALUES (1, 2, 'sending', '2020-01-01T00:00:00.000Z'), (2, 1, 'sending', '2030-01-01T00:00:00.000Z'),
      (2, 2, 'planned', NULL), (1, 1, 'sent', '2020-01-01T00:00:00.000Z');
    INSERT INTO command_sends VALUES ('old-unconfirmed', 'unconfirmed', '2020-01-01 00:00:00'), ('old-sending', 'sending', '2020-01-01 00:00:00'),
      ('running-process', 'sending', '2030-01-01 00:00:00'), ('done', 'sent', '2020-01-01 00:00:00');
    INSERT INTO pending_actions VALUES ('d-sent', 'personal', 'sent', 'gmail-id-1');
    INSERT INTO unconfirmed_draft_deliveries VALUES ('personal', 'd-sent', '2020-01-01 00:00:00'), ('work', 'd-unknown', '2020-01-01 00:00:00');
  `);
  handle.close();
  const tool = (...args: string[]) => spawnSync(process.execPath, [join(PHONE, "deploy-tool.cjs"), ...args], { encoding: "utf8" });
  type Found = Record<string, { count: number; rows: Array<{ ref: string }> }>;
  const refs = (found: Found, table: string) => (found[table]?.rows ?? []).map((row) => row.ref).sort();
  const all = tool("check-writes", ROOT, dbPath, "all");
  const found = JSON.parse(all.stdout || "{}") as Found;
  check(all.status === 1, "unknown outcomes block");
  check(JSON.stringify(refs(found, "scheduled_sends")) === JSON.stringify(["scheduled send 1 (sending)", "scheduled send 2 (failed)"]),
    `a claimed scheduled send blocks while 'sending' and after a stale claim is moved to 'failed'; never-claimed, sent and cancelled ones pass (${refs(found, "scheduled_sends").join(", ")})`);
  check(JSON.stringify(refs(found, "sales_sequence_steps")) === JSON.stringify(["sequence 1 step 2", "sequence 2 step 1"]),
    "a 'sending' step blocks even though its sequence was stopped as send_unconfirmed and the owner told");
  check(JSON.stringify(refs(found, "command_sends")) === JSON.stringify(["command send old-sending (sending)", "command send old-unconfirmed (unconfirmed)", "command send running-process (sending)"]),
    "'sending' and 'unconfirmed' command sends block (being told and never retried settles nothing); 'sent' passes");
  check(JSON.stringify(refs(found, "unconfirmed_draft_deliveries")) === JSON.stringify(["draft personal:d-sent", "draft work:d-unknown"]),
    "every leftover draft delivery attempt blocks, even beside a card recorded as sent");
  const before = tool("check-writes", ROOT, dbPath, "before-stop", "2026-12-03T00:00:00.000Z");
  const early = JSON.parse(before.stdout || "{}") as Found;
  check(before.status === 1 && JSON.stringify(refs(early, "command_sends")) === JSON.stringify(["command send old-sending (sending)", "command send old-unconfirmed (unconfirmed)"]),
    "before the stop only the running process's own live claims wait; old claims and settled unknowns already block");
  check(refs(early, "sales_sequence_steps").join() === "sequence 1 step 2" && refs(early, "scheduled_sends").length === 2, "the same holds for steps and scheduled sends");
  const unknownStart = JSON.parse(tool("check-writes", ROOT, dbPath, "before-stop", "-").stdout || "{}") as Found;
  check(refs(unknownStart, "command_sends").join() === "command send old-unconfirmed (unconfirmed)" && refs(unknownStart, "scheduled_sends").join() === "scheduled send 2 (failed)",
    "with the running process's start unknown, settled unknowns still block before the stop");
  const clean = new Database(dbPath);
  clean.exec(`DELETE FROM scheduled_sends WHERE id IN (1, 2); DELETE FROM sales_sequence_steps WHERE status = 'sending';
    DELETE FROM command_sends WHERE status != 'sent'; DELETE FROM unconfirmed_draft_deliveries;`);
  clean.close();
  check(tool("check-writes", ROOT, dbPath, "all").status === 0, "only recorded outcomes left: nothing blocks");
});

await section("a shutdown report that is not clean is refused even with nothing in flight", () => {
  const dir = mkdtempSync(join(tmpdir(), "aadi-report-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "shutdown-report.json");
  const verdict = (report: Record<string, unknown>) => {
    writeFileSync(file, JSON.stringify(report));
    return spawnSync(process.execPath, [join(PHONE, "deploy-tool.cjs"), "shutdown-report", file, "4242"], { encoding: "utf8" }).status;
  };
  const base = { pid: 4242, writesInFlightAtExit: 0, uncertainPersisted: [], uncertainNotPersisted: [], persistenceFailures: [] };
  check(verdict({ ...base, clean: true }) === 0, "a clean report passes");
  const lost = { id: "write:x", kind: "google POST", target: "calendar", startedAt: "2026-12-03T00:00:00.000Z" };
  check(verdict({ ...base, uncertainNotPersisted: [lost], persistenceFailures: [{ ...lost, operation: "record" }], clean: false }) === 1,
    "an uncertain write that could not be recorded is refused");
  check(verdict({ ...base, persistenceFailures: [{ ...lost, operation: "clear" }], clean: false }) === 1, "a record that could not be cleared is refused");
  check(verdict({ ...base }) === 1, "a report that does not say clean is refused");
  check(verdict({ ...base, pid: 1, clean: true }) === 1, "another process's report is refused");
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
  const pruned = deploy(lab, "--prune");
  check(pruned.status === 0, "--prune succeeds");
  const left = readdirSync(lab.releases).sort();
  check(left.includes(names[1]!) && left.includes(names[0]!), "the active and previous releases are kept");
  check(left.includes(`.build-${"7".repeat(40)}-${builder.pid}`), "a release still being built is kept");
  check(left.includes(names[5]!) && !left.includes(names[2]!) && !left.includes(names[3]!) && !left.includes(names[4]!), `the newest other fills KEEP_RELEASES=3 and older ones go (${left.join(" ")})`);
  check(!existsSync(abandoned), "an abandoned build folder is removed");
  builder.kill("SIGTERM");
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
  const boot = join(lab.dir, "start-aadi.sh");
  writeFileSync(boot, "sh $HOME/aadi/current/scripts/phone/supervise.sh\n");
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
  const result = run(lab, join(PHONE, "migrate-to-releases.sh"), ["cutover", sha], {
    PATH: `${migrateBin}:${lab.env.PATH ?? ""}`,
    AADI_OLD_DIR: old,
    AADI_BOOT_SCRIPT: boot,
  });
  check(result.status === 1 && result.out.includes("REFUSED: google-token.json differs"), `the cutover is refused: ${result.out}`);
  check(result.out.includes("checksum mismatch for google-token.json"), "it names the checksum mismatch");
  check(!existsSync(join(lab.data, "aadi.db")) && !existsSync(join(lab.home, "current")), "no database was moved and nothing was started");
  check(["aadi.db", ".env", "google-token.json"].every((name, index) => read(join(old, name)) === before[index]), "the old folder is unchanged");
});

// The old layout's Aadi, run by the test as `cd ~/aadi-agent && while true; ...` would be.
// 7bc7704: a bare ISO heartbeat; SIGTERM stops its polling but nothing ends the process.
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

// Newer code in the old folder: says in its heartbeat that it drains and reports, and on
// SIGTERM drains (old-drain-ms), writes shutdown-report.json and exits; old-unclean makes
// the report not clean; old-never-exits keeps it draining.
const OLD_CAPABLE_APP = `
const fs = require("fs");
const flag = (name) => fs.existsSync(name);
fs.appendFileSync("old-starts.log", process.pid + "\\n");
const startedAt = new Date().toISOString();
let count = 0;
const beat = () => {
  count += 1;
  fs.writeFileSync(".aadi-heartbeat.tmp", JSON.stringify({ at: new Date().toISOString(), sha: "", pid: process.pid, startedAt, getUpdatesCompleted: count, shutdownReport: true }));
  fs.renameSync(".aadi-heartbeat.tmp", ".aadi-heartbeat");
};
beat();
const timer = setInterval(beat, 300);
process.on("SIGTERM", () => {
  clearInterval(timer);
  fs.appendFileSync("old-sigterm.log", process.pid + "\\n");
  const draining = setInterval(() => {}, 1000);
  if (flag("old-never-exits")) return;
  const drainMs = flag("old-drain-ms") ? Number(fs.readFileSync("old-drain-ms", "utf8")) : 0;
  setTimeout(() => {
    const unclean = flag("old-unclean");
    const lost = { id: "write:old", kind: "google POST", target: "calendar", startedAt };
    fs.writeFileSync("shutdown-report.json", JSON.stringify({
      pid: process.pid, writesInFlightAtExit: 0, uncertainPersisted: [],
      uncertainNotPersisted: unclean ? [lost] : [], persistenceFailures: unclean ? [{ ...lost, operation: "record" }] : [],
      clean: !unclean,
    }));
    fs.appendFileSync("old-exits.log", process.pid + " " + Date.now() + "\\n");
    clearInterval(draining);
    process.exit(0);
  }, drainMs);
});
`;

interface MigrationLab {
  lab: Lab;
  old: string;
  sha: string;
  tmux: string;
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

/** A phone still on ~/aadi-agent, with releases/<sha> prepared and a fake tmux. */
function migrationLab(app?: "legacy" | "capable", extraEnv: NodeJS.ProcessEnv = {}): MigrationLab {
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
  // A built release carries the phone scripts.
  mkdirSync(join(lab.releases, sha, "scripts"));
  symlinkSync(PHONE, join(lab.releases, sha, "scripts/phone"));
  copyFileSync(join(ROOT, "scripts/write-version.sh"), join(lab.releases, sha, "scripts/write-version.sh"));
  const boot = join(lab.dir, "start-aadi.sh");
  writeFileSync(boot, "sh $HOME/aadi/current/scripts/phone/supervise.sh\n");
  const tmux = join(lab.dir, "tmux");
  const fakeBin = join(lab.dir, "migrate-bin");
  mkdirSync(tmux);
  mkdirSync(fakeBin);
  // tmux: the pane file holds session aadi's pane process. new-session really starts the
  // command, detached from the caller's output, as tmux would.
  writeExecutable(join(fakeBin, "tmux"), `#!/bin/sh
dir="${tmux}"
echo "$*" >> "$dir/calls.log"
case "$1" in
  has-session) [ -f "$dir/pane" ] && kill -0 "$(cat "$dir/pane")" 2>/dev/null ;;
  list-panes) cat "$dir/pane" 2>/dev/null ;;
  kill-session) [ -f "$dir/pane" ] && kill -HUP "$(cat "$dir/pane")" 2>/dev/null; rm -f "$dir/pane"; exit 0 ;;
  new-session) for last; do :; done; sh -c "$last" > "$dir/session.log" 2>&1 < /dev/null & echo $! > "$dir/pane"; echo $! > "$dir/new-session.pid"; exit 0 ;;
  *) exit 0 ;;
esac
`);
  cleanups.unshift(() => {
    const supervisor = Number(read(join(tmux, "new-session.pid")).trim());
    if (supervisor) {
      try {
        process.kill(supervisor, "SIGTERM");
      } catch {
        // gone
      }
    }
  });
  const m: MigrationLab = {
    lab, old, sha, tmux,
    env: { PATH: `${fakeBin}:${lab.env.PATH ?? ""}`, AADI_OLD_DIR: old, AADI_BOOT_SCRIPT: boot, EXIT_GRACE_S: "4", ...extraEnv },
  };
  if (app) {
    writeFileSync(join(old, "old-app.js"), app === "legacy" ? OLD_LEGACY_APP : OLD_CAPABLE_APP);
    const loop = spawn("sh", ["-c", "while true; do node old-app.js; sleep 1; done"], { cwd: old, detached: true, stdio: "ignore" });
    m.loopPid = loop.pid;
    writeFileSync(join(tmux, "pane"), `${loop.pid}\n`);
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
  return run(m.lab, join(PHONE, "migrate-to-releases.sh"), ["cutover", m.sha], m.env, 180_000);
}

function nothingMoved(m: MigrationLab): boolean {
  return !existsSync(join(m.lab.data, "aadi.db")) && !existsSync(join(m.lab.home, "current")) && !existsSync(join(m.old, "MOVED-TO-RELEASE-LAYOUT.txt"));
}

await section("the migration never stops old code that cannot show its writes finished (7bc7704), and touches nothing", async () => {
  const m = migrationLab("legacy");
  await waitFor("the old Aadi running", () => oldStarts(m).length === 1 && read(join(m.old, ".aadi-heartbeat")) !== "");
  const oldApp = oldStarts(m)[0];
  const result = migrate(m);
  check(result.status === 1 && result.out.includes("REFUSED: the old Aadi") && result.out.includes("cannot show that its external writes have finished") && result.out.includes("7bc7704"),
    `the cutover refuses and names the blocker: ${result.out.split("\n").slice(-3).join(" | ")}`);
  check(result.out.includes("The old Aadi was not touched and runs as before. Nothing was moved."), "it says nothing was touched");
  check(!existsSync(join(m.old, "old-sigterm.log")) && alive(oldApp), "no SIGTERM was sent; the old Aadi still runs");
  check(alive(m.loopPid) && procState(m.loopPid) !== "T", "its restart loop runs and was not paused");
  check(!read(join(m.tmux, "calls.log")).includes("kill-session") && !existsSync(join(m.lab.data, "supervisor/old-aadi-stop")), "the old tmux session was not closed; no stop was recorded");
  check(nothingMoved(m), "nothing was moved or started");
});

await section("the migration waits for the old Aadi's own exit and clean report, then requires stability", async () => {
  const m = migrationLab("capable", { STABLE_WINDOW_S: "3" });
  writeFileSync(join(m.old, "old-drain-ms"), "3000");
  await waitFor("the old Aadi running", () => oldStarts(m).length === 1 && read(join(m.old, ".aadi-heartbeat")).includes("shutdownReport"));
  const oldApp = oldStarts(m)[0];
  const result = migrate(m);
  check(result.status === 0 && result.out.includes("Migrated:"), `the cutover completes: ${result.out.split("\n").slice(-4).join(" | ")}`);
  check(inOrder(result.out, [
    "Paused the old restart loop", `Graceful stop of the old Aadi (pid ${oldApp})`, `The old Aadi (pid ${oldApp}) exited on its own`,
    `Clean shutdown report for pid ${oldApp}`, "No external write in flight or unresolved in the old database", "The old Aadi is stopped",
    "Moving the database with the SQLite backup API", "Ready: pid", "Waiting 3s for stability", "Migrated:",
  ]), "pause, signal, own exit, clean report, write check, close, move, ready, stable: in that order");
  const exitedAt = Number(read(join(m.old, "old-exits.log")).trim().split(" ")[1]);
  check(exitedAt > 0 && statSync(join(m.old, "MOVED-TO-RELEASE-LAYOUT.txt")).mtimeMs >= exitedAt, "the database moved only after the old Aadi had exited");
  check(oldStarts(m).length === 1 && gone(m.loopPid), "the paused loop never restarted it, and ended only afterwards");
  const calls = read(join(m.tmux, "calls.log"));
  check(calls.indexOf("kill-session") > 0 && calls.indexOf("kill-session") < calls.indexOf("new-session"), "the old tmux session closed only after the clean stop, before the new one started");
  check(read(join(m.lab.data, "supervisor/old-aadi-stop")).includes(`pid=${oldApp}`), "the stop was recorded before the signal");
  const stages = (state(m.lab).stages ?? {}) as Record<string, string>;
  check(state(m.lab).state === "stable" && Date.parse(stages.stable ?? "") - Date.parse(stages.ready ?? "") >= 2_000,
    `stable only after the stability window (${stages.ready} -> ${stages.stable})`);
});

await section("the migration refuses an unclean old shutdown, keeps the old loop paused and says how to resume it", async () => {
  const m = migrationLab("capable");
  writeFileSync(join(m.old, "old-unclean"), "1");
  await waitFor("the old Aadi running", () => oldStarts(m).length === 1 && read(join(m.old, ".aadi-heartbeat")).includes("shutdownReport"));
  const result = migrate(m);
  check(result.status === 1 && result.out.includes("REFUSED: the old Aadi's shutdown was not shown clean"), `refused: ${result.out.split("\n").slice(-5).join(" | ")}`);
  check(result.out.includes(`kill -CONT ${m.loopPid}`) && procState(m.loopPid) === "T", "the loop stays paused and the output says how to resume it");
  check(!read(join(m.tmux, "calls.log")).includes("kill-session") && nothingMoved(m), "the old session was not closed and nothing was moved");
  process.kill(m.loopPid!, "SIGCONT");
  await waitFor("the old Aadi started again", () => oldStarts(m).length === 2);
  check(oldStarts(m).length === 2, "resuming the loop starts the old Aadi again unchanged");
});

await section("the migration never takes elapsed time as proof: an old Aadi still draining is never killed and nothing moves", async () => {
  const m = migrationLab("capable", { SHUTDOWN_TIMEOUT_S: "2", EXIT_GRACE_S: "4" });
  writeFileSync(join(m.old, "old-never-exits"), "1");
  await waitFor("the old Aadi running", () => oldStarts(m).length === 1 && read(join(m.old, ".aadi-heartbeat")).includes("shutdownReport"));
  const oldApp = oldStarts(m)[0];
  const result = migrate(m);
  check(result.status === 1 && result.out.includes(`the old Aadi (pid ${oldApp}) has not exited after 6s`), `refused: ${result.out.split("\n").slice(-5).join(" | ")}`);
  check(existsSync(join(m.old, "old-sigterm.log")) && alive(oldApp), "it was asked to stop and is still draining: never killed");
  check(procState(m.loopPid) === "T" && !read(join(m.tmux, "calls.log")).includes("kill-session"), "the loop is paused, not ended; the session is open");
  check(nothingMoved(m), "nothing was moved or started");
});

await section("the migration fails, held and without rollback, when the new Aadi does not stay up for the stability window", async () => {
  const m = migrationLab(undefined, { STABLE_WINDOW_S: "6" });
  writeFileSync(join(m.lab.data, "fake-exit-after-ms"), "4000");
  const result = migrate(m);
  check(result.status === 1 && result.out.includes("The old Aadi is not running; nothing to stop") && result.out.includes("did not stay up for 6s"),
    `the cutover fails on stability: ${result.out.split("\n").slice(-4).join(" | ")}`);
  check(state(m.lab).state === "failed" && existsSync(join(m.lab.data, "supervisor/hold")), "the state is failed and the supervisor is held");
  check(pointsTo(join(m.lab.home, "current")) === `releases/${m.sha}` && !existsSync(join(m.old, "old-starts.log")), "nothing rolled back: current stays, the old Aadi was not started");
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
  writeFileSync(join(aadi, "deploy-state.json"), JSON.stringify({ kind: "deploy", sha: m.sha, state: "stable", stages: {}, log }));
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
process.exit(failures > 0 ? 1 : 0);
