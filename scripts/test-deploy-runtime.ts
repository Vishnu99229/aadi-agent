/**
 * Release-deploy runtime checks (docs/DEPLOY.md), app side:
 * - graceful shutdown waits for an in-flight send and never exits mid-write;
 * - a write still unresolved at the cap is persisted as uncertain;
 * - once shutdown begins, no write starts outside the running turn;
 * - during shutdown a due scheduled send does not start;
 * - the app starts from dist/ with AADI_DATA_DIR, logs startup phase timings, and its
 *   heartbeat carries the running sha;
 * - the data folder is never inside a release;
 * - /build hands deploys to the Mac command and refuses a build with no merge commit.
 * Run with AADI_DB_PATH=:memory: (package.json test:deploy-runtime).
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ShutdownHooks, ShutdownReport } from "../src/lifecycle.ts";

const ROOT = resolve(import.meta.dirname, "..");
const DATA = mkdtempSync(join(tmpdir(), "aadi-runtime-"));
process.env.AADI_DATA_DIR = DATA;

const lifecycle = await import("../src/lifecycle.ts");
const db = await import("../src/db.ts");
const paths = await import("../src/paths.ts");
const heartbeat = await import("../src/heartbeat.ts");
const { runScheduledSendTick } = await import("../src/scheduled_sends.ts");
const { buildDeployStep } = await import("../src/build_logic.ts");

let failures = 0;
let passes = 0;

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

async function section(name: string, body: () => Promise<void> | void): Promise<void> {
  console.log(`- ${name}`);
  try {
    await body();
  } catch (error) {
    failures += 1;
    console.error(`FAIL: ${name} threw ${error instanceof Error ? error.stack : String(error)}`);
  } finally {
    lifecycle.setLifecyclePhaseForTests("running");
  }
}

interface StoreCall {
  kind: "record" | "clear";
  id: string;
  at: number;
}

function installStore(): StoreCall[] {
  const calls: StoreCall[] = [];
  lifecycle.setUncertainWriteStore({
    record: (entry) => {
      calls.push({ kind: "record", id: entry.id, at: Date.now() });
      db.recordUncertainExternalWrite(entry);
    },
    clear: (id) => {
      calls.push({ kind: "clear", id, at: Date.now() });
      db.clearUncertainExternalWrite(id);
    },
  });
  return calls;
}

function quietHooks(onExit: () => void, reports: ShutdownReport[]): ShutdownHooks {
  return {
    stopIntake: () => undefined,
    stopJobs: () => undefined,
    ordinaryWork: () => [],
    report: (report) => reports.push(report),
    exit: onExit,
  };
}

await section("shutdown waits for an in-flight send and never exits mid-write", async () => {
  const calls = installStore();
  let settledAt = 0;
  let exitAt = 0;
  const reports: ShutdownReport[] = [];
  const send = lifecycle.trackExternalWrite({ kind: "gmail send", target: "test message" }, async () => {
    await sleep(600);
    settledAt = Date.now();
    return "sent-id";
  });
  check(lifecycle.inFlightExternalWrites() === 1, "the send is tracked as in flight");
  const report = await lifecycle.gracefulShutdown("SIGTERM", quietHooks(() => { exitAt = Date.now(); }, reports), 100);
  check((await send) === "sent-id", "the send completes and its caller gets the result");
  check(settledAt > 0 && exitAt >= settledAt, "exit happens only after the send resolved");
  check(report.writesInFlightAtExit === 0, "no write in flight at exit");
  check(calls.some((call) => call.kind === "record") && calls.some((call) => call.kind === "clear"),
    "unresolved at the cap it was recorded as uncertain, then cleared once it resolved");
  check(report.clean && report.uncertainPersisted.length === 0, "the report is clean once the send resolved");
  check(db.listUncertainExternalWrites().length === 0, "no uncertain record is left for a resolved send");
  check(reports.length === 1, "one report is written");
});

await section("a write unresolved at the cap is persisted as uncertain", async () => {
  const calls = installStore();
  let settledAt = 0;
  let exitAt = 0;
  const reports: ShutdownReport[] = [];
  const send = lifecycle.trackExternalWrite({ kind: "gmail send", target: "slow message" }, async () => {
    await sleep(700);
    settledAt = Date.now();
    throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
  });
  const shutdown = lifecycle.gracefulShutdown("SIGTERM", quietHooks(() => { exitAt = Date.now(); }, reports), 100);
  await sleep(350);
  const persisted = db.listUncertainExternalWrites();
  check(persisted.length === 1 && persisted[0]?.kind === "gmail send" && persisted[0]?.target === "slow message",
    "at the cap, while the send is still in flight, it is already in the database as uncertain");
  check(exitAt === 0, "shutdown has not exited while the send is in flight");
  const outcome = await send.then(() => "resolved", () => "failed");
  const report = await shutdown;
  check(outcome === "failed", "the send ended without a known result");
  check(exitAt >= settledAt && settledAt > 0, "exit waited for the send to end");
  check(report.uncertainPersisted.length === 1 && !report.clean, "the report names the uncertain write and is not clean");
  check(db.listUncertainExternalWrites().length === 1, "the uncertain record stays for reconciliation");
  check(calls.filter((call) => call.kind === "record").length === 1, "it is recorded once");
  const shutdownState = JSON.parse(readFileSync(join(DATA, lifecycle.SHUTDOWN_STATE_FILE), "utf8")) as { inFlightWrites: number; pid: number };
  check(shutdownState.pid === process.pid && shutdownState.inFlightWrites === 0, "shutdown-state.json is in the data folder and shows no write in flight at the end");
  for (const row of db.listUncertainExternalWrites()) {
    db.clearUncertainExternalWrite(row.id);
  }
});

await section("once shutdown begins, only the running turn may still write", async () => {
  installStore();
  lifecycle.setLifecyclePhaseForTests("draining");
  let started = false;
  const refused = await lifecycle
    .trackExternalWrite({ kind: "calendar insert", target: "job write" }, async () => {
      started = true;
      return "x";
    })
    .then(() => undefined, (error: unknown) => error);
  check(refused instanceof lifecycle.ExternalWritesClosedError && (refused as { status: number }).status === 423,
    "a write outside a turn is refused with 423 (a definite rejection, so claims are released)");
  check(!started, "the refused write never started");

  let lateError: unknown;
  const insideTurn = await lifecycle.runOwnerTurn(async () => {
    setTimeout(() => {
      void lifecycle
        .trackExternalWrite({ kind: "gmail send", target: "detached" }, async () => "late")
        .catch((error: unknown) => {
          lateError = error;
        });
    }, 50);
    return lifecycle.trackExternalWrite({ kind: "gmail send", target: "turn reply" }, async () => "sent");
  });
  check(insideTurn === "sent", "the turn that is running may finish its own send");
  await sleep(150);
  check(lateError instanceof lifecycle.ExternalWritesClosedError, "work left behind by the turn cannot write after the turn returned");
});

await section("during shutdown a due scheduled send does not start", async () => {
  const created = db.createScheduledSend({
    key: "deploy-runtime-due",
    sendAt: new Date(Date.now() - 60_000).toISOString(),
    itemText: "Send email to Test — Deploy check",
    tag: "work",
    request: JSON.stringify({ to: [], cc: [], instruction: "x" }),
    confirmChat: 1,
    confirmMessage: 1,
  });
  check(created?.status === "scheduled", "a due scheduled send exists");
  const logs: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  lifecycle.setLifecyclePhaseForTests("draining");
  try {
    await runScheduledSendTick(new Date());
  } finally {
    console.log = original;
  }
  const after = created ? db.getScheduledSend(created.id) : undefined;
  check(after?.status === "scheduled" && after.claimed_at === null, "it was not claimed and nothing was sent");
  check(logs.some((line) => line.includes(`Scheduled send ${created?.id}: not started, Aadi is restarting`)), "the skip is logged");
});

await section("the data folder never lives inside a release", () => {
  const release = "/home/u/aadi/releases/0123456789abcdef0123456789abcdef01234567";
  let missing: unknown;
  try {
    paths.dataDir({}, release);
  } catch (error) {
    missing = error;
  }
  check(missing instanceof Error && missing.message.includes("AADI_DATA_DIR is not set"), "a release without AADI_DATA_DIR refuses to start");
  let inside: unknown;
  try {
    paths.dataDir({ AADI_DATA_DIR: `${release}/data` }, release);
  } catch (error) {
    inside = error;
  }
  check(inside instanceof Error && inside.message.includes("inside the release folder"), "a data folder inside the release is refused");
  check(paths.dataDir({ AADI_DATA_DIR: "/home/u/aadi/shared" }, release) === "/home/u/aadi/shared", "a data folder outside the release is used");
  check(paths.defaultDbPath({ AADI_DATA_DIR: "/home/u/aadi/shared" }) === "/home/u/aadi/shared/aadi.db", "the database lives in the data folder");
});

await section("the heartbeat carries the running sha", () => {
  heartbeat.writeHeartbeat(DATA);
  const beat = JSON.parse(readFileSync(heartbeat.heartbeatPath(DATA), "utf8")) as { sha: string; pid: number; at: string };
  check(beat.sha === paths.releaseSha() && /^[0-9a-f]{40}$/.test(beat.sha), "the heartbeat sha is the checkout's commit");
  check(beat.pid === process.pid && heartbeat.parseHeartbeat(readFileSync(heartbeat.heartbeatPath(DATA), "utf8"))?.at === beat.at,
    "the heartbeat names this process and still parses for /health");
});

await section("/build hands deploys to the Mac and refuses a commit not on origin/main", () => {
  const none = buildDeployStep({ id: 7, merge_sha: null });
  check(none.action === "refuse", "a build with no merge commit is refused");
  const branchy = buildDeployStep({ id: 7, merge_sha: "feature/x" });
  check(branchy.action === "refuse", "a branch name is refused");
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const merged = buildDeployStep({ id: 7, merge_sha: sha });
  check(merged.action === "deploy_from_mac" && merged.command === `npm run deploy -- ${sha}`,
    "a merged build is handed to the Mac deploy, which checks origin/main and uses the phone deploy lock");
  const source = readFileSync(join(ROOT, "src/builds.ts"), "utf8");
  check(!source.includes("phone-self-deploy") && !source.includes("node:child_process"), "builds.ts starts no phone deploy itself");
  check(!existsSync(join(ROOT, "scripts/phone-self-deploy.sh")) && !existsSync(join(ROOT, "deploy.sh")), "the old self-deploy and rsync deploy are gone");
});

// ------------------------------------------------------------ the built app

type FakeTelegram = { url: string; calls: string[]; close: () => Promise<void> };

async function fakeTelegram(): Promise<FakeTelegram> {
  const calls: string[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const method = (request.url ?? "").split("/").pop() ?? "";
    calls.push(method);
    request.resume();
    const reply = (result: unknown) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true, result }));
    };
    if (method === "getMe") {
      reply({ id: 42, is_bot: true, first_name: "Test", username: "test_bot", can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false });
    } else if (method === "getUpdates") {
      setTimeout(() => reply([]), 300);
    } else if (method.startsWith("send") || method.startsWith("edit")) {
      reply({ message_id: 1, date: Math.floor(Date.now() / 1000), chat: { id: 1, type: "private" }, text: "" });
    } else {
      reply(true);
    }
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise((resolveClose) => {
      server.closeAllConnections();
      server.close(() => resolveClose());
    }),
  };
}

await section("the app starts from dist/ with AADI_DATA_DIR, logs startup timings and reports its sha", async () => {
  const built = spawnSync(process.execPath, ["scripts/build.mjs"], { cwd: ROOT, encoding: "utf8" });
  check(built.status === 0, `npm run build succeeds (${built.stderr.trim().split("\n").pop() ?? ""})`);
  check(existsSync(join(ROOT, "dist/index.js")), "dist/index.js exists");
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();
  const appData = mkdtempSync(join(tmpdir(), "aadi-dist-"));
  const telegram = await fakeTelegram();
  const child = spawn(process.execPath, [join(ROOT, "dist/index.js")], {
    cwd: appData,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? appData,
      AADI_DATA_DIR: appData,
      AADI_DB_PATH: ":memory:",
      DOTENV_CONFIG_PATH: join(ROOT, "scripts/fixtures/test.env"),
      AADI_TEST_TELEGRAM_API_ROOT: telegram.url,
      SHUTDOWN_TIMEOUT_S: "3",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  const exited = new Promise<number | null>((resolveExit) => child.on("exit", (code) => resolveExit(code)));
  try {
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline && !output.includes("Startup timing: first_get_updates")) {
      if (child.exitCode !== null) {
        break;
      }
      await sleep(200);
    }
    for (const phase of ["db", "google_auth", "telegram_init", "first_get_updates"]) {
      check(new RegExp(`Startup timing: ${phase} at \\+\\d+ ms`).test(output), `startup phase ${phase} is logged with its time`);
    }
    check(output.includes(`Release ${head}; data folder ${appData}.`), "startup names the release sha and the data folder");
    const beatPath = join(appData, ".aadi-heartbeat");
    const beatDeadline = Date.now() + 15_000;
    while (Date.now() < beatDeadline && !existsSync(beatPath)) {
      await sleep(200);
    }
    const beat = existsSync(beatPath) ? JSON.parse(readFileSync(beatPath, "utf8")) as { sha: string; pid: number; getUpdatesCompleted: number } : undefined;
    check(beat?.sha === head, `the heartbeat carries the running sha (${beat?.sha ?? "none"} vs ${head})`);
    check(beat?.pid === child.pid && (beat?.getUpdatesCompleted ?? 0) >= 1, "the heartbeat names the process and counts completed getUpdates");
    check(!existsSync(join(ROOT, "dist/.aadi-heartbeat")) && !existsSync(join(ROOT, "dist/aadi.db")), "nothing runtime is written into the build");

    child.kill("SIGTERM");
    const code = await Promise.race([exited, sleep(45_000).then(() => "timeout" as const)]);
    check(code === 0, `SIGTERM ends in a graceful exit 0 (got ${String(code)})`);
    const reportPath = join(appData, lifecycle.SHUTDOWN_REPORT_FILE);
    const report = existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, "utf8")) as ShutdownReport : undefined;
    check(report?.pid === child.pid && report?.writesInFlightAtExit === 0 && report?.clean === true, "the shutdown report is clean and in the data folder");
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await Promise.race([exited, sleep(10_000)]);
    }
    await telegram.close();
    if (failures > 0) {
      console.error(output.split("\n").slice(-60).join("\n"));
    }
    rmSync(appData, { recursive: true, force: true });
  }
});

rmSync(DATA, { recursive: true, force: true });
console.log(`deploy runtime: ${passes} passed, ${failures} failed`);
process.exit(failures > 0 ? 1 : 0);
