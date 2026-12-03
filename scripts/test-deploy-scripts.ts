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
 * - rollback is refused when the previous release does not support the schema;
 * - pruning keeps the active, previous and in-progress releases;
 * - the migration refuses on a token-file mismatch;
 * - the Mac deploy refuses a commit that is not on origin/main.
 * Linux only (flock, /proc, GNU mv -T), as on CI and the phone.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  rmSync, symlinkSync, utimesSync, writeFileSync,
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
  fs.writeFileSync(path.join(data, "shutdown-report.json"), JSON.stringify({
    pid: process.pid, sha, writesInFlightAtExit: unclean ? 1 : 0, uncertainPersisted: [], clean: !unclean,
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
    "No external write in flight or uncertain",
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
  writeExecutable(join(migrateBin, "tmux"), "#!/bin/sh\nexit 0\n");
  writeExecutable(join(migrateBin, "pgrep"), "#!/bin/sh\nexit 1\n");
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

for (const cleanup of cleanups) {
  try {
    cleanup();
  } catch {
    // best effort
  }
}
console.log(`deploy scripts: ${passes} passed, ${failures} failed`);
process.exit(failures > 0 ? 1 : 0);
