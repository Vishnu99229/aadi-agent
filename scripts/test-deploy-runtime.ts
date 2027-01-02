/**
 * Release-deploy runtime checks (docs/DEPLOY.md), app side:
 * - graceful shutdown waits for an in-flight send and never exits mid-write;
 * - a write still unresolved at the cap is persisted as uncertain;
 * - once shutdown begins, no write starts outside the running turn, and from the
 *   ordinary-work deadline not even the running turn may start one;
 * - nothing can be admitted during the final drain, so nothing is in flight at exit;
 * - a failure to persist an uncertain write makes the shutdown not clean;
 * - an uncertain record left by an earlier process is never cleared by a later one;
 * - the Google client gate classifies by operation: a Calendar availability lookup (a
 *   read sent as POST) is never refused, tracked or recorded as uncertain, while a
 *   Calendar insert through the same gate still is;
 * - during shutdown a due scheduled send does not start;
 * - refreshed Google tokens: shutdown finishes a pending save before exit, the file is
 *   replaced atomically (0600, no temp left), the refresh token is kept and the other
 *   account's file is untouched; a saving process killed at any moment leaves a whole
 *   token file;
 * - the release check: every unresolved external write (a scheduled send, a sequence
 *   step, a command send, a tapped draft, a recorded Calendar write) is listed and
 *   refused by the next release's own claims, the check changes nothing, and a write the
 *   release could still repeat is named; built, dist/release_check.js exits 0 and 3 on
 *   copies of those databases;
 * - the app starts from dist/ with AADI_DATA_DIR, logs startup phase timings, and its
 *   heartbeat carries the running sha and says it reports at shutdown;
 * - the data folder is never inside a release;
 * - /build hands deploys to the Mac command and refuses a build with no merge commit.
 * Run with AADI_DB_PATH=:memory: (package.json test:deploy-runtime).
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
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
const googleAuth = await import("../src/google/auth.ts");
const { google } = await import("googleapis");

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
  check(report.uncertainNotPersisted.length === 0 && report.persistenceFailures.length === 0, "the record was written, so nothing is listed as unrecorded");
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

await section("after the ordinary-work deadline the running turn cannot start another write", async () => {
  // Codex P1 repro: the turn awaits its first write, yields once with setImmediate,
  // then starts a second write while shutdown is between its drain and exit.
  installStore();
  let firstSettledAt = 0;
  let exitAt = 0;
  let secondStarted = false;
  let secondError: unknown;
  const reports: ShutdownReport[] = [];
  let turn: Promise<void> = Promise.resolve();
  await new Promise<void>((resolveStarted) => {
    turn = lifecycle.runOwnerTurn(async () => {
      const first = lifecycle.trackExternalWrite({ kind: "gmail send", target: "first" }, async () => {
        await sleep(400);
        firstSettledAt = Date.now();
        return "one";
      });
      resolveStarted();
      await first;
      await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate));
      try {
        await lifecycle.trackExternalWrite({ kind: "google POST", target: "calendar second" }, async () => {
          secondStarted = true;
          await sleep(300);
          return "two";
        });
      } catch (error) {
        secondError = error;
      }
    });
  });
  const report = await lifecycle.gracefulShutdown(
    "SIGTERM",
    { ...quietHooks(() => { exitAt = Date.now(); }, reports), ordinaryWork: () => [turn] },
    100,
  );
  await turn;
  check(report.ordinaryWorkCapped && report.writeAdmissionClosedAt !== "", "the turn outlived the cap and write admission closed at the deadline");
  check(!secondStarted, "the turn's second write never started");
  check(secondError instanceof lifecycle.ExternalWritesClosedError && (secondError as { status: number }).status === 423,
    "it was refused with 423, a definite rejection, so its claim is released");
  check(report.writesRefusedAfterClose === 1, `the report counts the refusal (${report.writesRefusedAfterClose})`);
  check(report.writesInFlightAtExit === 0 && firstSettledAt > 0 && exitAt >= firstSettledAt, "exit came after the first write resolved, with nothing in flight");
  check(report.clean && db.listUncertainExternalWrites().length === 0, "the first write resolved, so its uncertain record was cleared and the shutdown is clean");
});

await section("no write can be admitted during the final drain", async () => {
  installStore();
  let exitAt = 0;
  let drainingSettledAt = 0;
  const reports: ShutdownReport[] = [];
  const started: string[] = [];
  const refused: unknown[] = [];
  const attempt = (target: string) => lifecycle
    .trackExternalWrite({ kind: "google POST", target }, async () => {
      started.push(target);
      return target;
    })
    .catch((error: unknown) => {
      refused.push(error);
      return undefined;
    });
  // Admitted while running; still in flight when shutdown starts.
  const background = lifecycle.trackExternalWrite({ kind: "gmail send", target: "background" }, async () => {
    await sleep(500);
    drainingSettledAt = Date.now();
    return "sent";
  });
  // Right after it settles, before shutdown's final check: a continuation tries again.
  const chained = background.then(() => attempt("chained after the last settle"));
  // Ordinary work is already done, so admission closes at once and the drain begins.
  const shutdown = lifecycle.gracefulShutdown("SIGTERM", quietHooks(() => { exitAt = Date.now(); }, reports), 1_000);
  await sleep(50);
  const fromTimer = attempt("from a timer during the drain");
  const fromTurn = lifecycle.runOwnerTurn(() => attempt("from a turn scope during the drain"));
  const report = await shutdown;
  await Promise.all([chained, fromTimer, fromTurn]);
  check(started.length === 0, `nothing started during the drain (${started.join(", ")})`);
  check(refused.length === 3 && refused.every((error) => error instanceof lifecycle.ExternalWritesClosedError), "all three were refused before being sent");
  check(report.writeAdmissionClosedAt !== "" && !report.ordinaryWorkCapped, "admission closed as soon as ordinary work had finished");
  check(report.writesRefusedAfterClose === 3, `the report counts every refusal (${report.writesRefusedAfterClose})`);
  check(report.writesInFlightAtExit === 0 && exitAt >= drainingSettledAt && drainingSettledAt > 0, "exit waited for the admitted write and nothing else was in flight");
});

await section("a failure to persist an uncertain write makes the shutdown not clean", async () => {
  const attempts: string[] = [];
  lifecycle.setUncertainWriteStore({
    record: (entry) => {
      attempts.push(entry.id);
      throw new Error("disk I/O error");
    },
    clear: () => undefined,
  });
  let exitAt = 0;
  let settledAt = 0;
  const reports: ShutdownReport[] = [];
  const unknown = lifecycle.trackExternalWrite({ kind: "google POST", target: "calendar insert" }, async () => {
    await sleep(500);
    settledAt = Date.now();
    throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
  }).then(() => "resolved", () => "failed");
  const resolved = lifecycle.trackExternalWrite({ kind: "gmail send", target: "resolved later" }, async () => {
    await sleep(300);
    return "sent";
  });
  const report = await lifecycle.gracefulShutdown("SIGTERM", quietHooks(() => { exitAt = Date.now(); }, reports), 100);
  check((await unknown) === "failed" && (await resolved) === "sent", "both writes ended on their own");
  check(exitAt >= settledAt && settledAt > 0 && report.writesInFlightAtExit === 0, "exit still waited for both writes; nothing was killed");
  check(attempts.length >= 2, `recording was attempted for both writes (${attempts.length})`);
  check(report.uncertainNotPersisted.length === 1 && report.uncertainNotPersisted[0]?.target === "calendar insert",
    "the write whose outcome stayed unknown is listed as NOT persisted");
  check(report.uncertainPersisted.length === 0, "it is not claimed as persisted");
  check(report.persistenceFailures.length === 2 && report.persistenceFailures.every((failure) => failure.operation === "record"),
    "each failed record is listed once, the resolved write's included");
  check(!report.clean, "the shutdown is not reported clean");
  check(db.listUncertainExternalWrites().length === 0, "nothing was written to the database");
});

await section("an uncertain record left by an earlier process survives this process", async () => {
  installStore();
  db.recordUncertainExternalWrite({
    id: "write:earlier-process-calendar",
    kind: "google POST",
    target: "www.googleapis.com/calendar/v3/calendars/primary/events",
    startedAt: "2026-12-01T10:00:00.000Z",
    releaseSha: "0".repeat(40),
  }, new Date("2026-12-01T10:00:31.000Z"));
  const reports: ShutdownReport[] = [];
  const report = await lifecycle.gracefulShutdown("SIGTERM", quietHooks(() => undefined, reports), 100);
  check(report.clean, "this process had nothing uncertain of its own");
  const left = db.listUncertainExternalWrites();
  check(left.length === 1 && left[0]?.id === "write:earlier-process-calendar", "the earlier process's Calendar record is still there for the deploy check and the owner");
  db.clearUncertainExternalWrite("write:earlier-process-calendar");
});

/** Under the write gate: every request reaches "Google", then fails with no answer. */
function droppedConnectionClient(sent: string[], onFail: () => void) {
  return googleAuth.trackClientWritesForTests({
    request: async (options: { method?: string; url?: string }) => {
      sent.push(`${options.method ?? "GET"} ${options.url ?? ""}`);
      await sleep(400);
      onFail();
      throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    },
  });
}

function connectionError(error: unknown): boolean {
  const record = error as { code?: unknown; message?: unknown } | null;
  return !(error instanceof lifecycle.ExternalWritesClosedError) &&
    (record?.code === "ECONNRESET" || String(record?.message ?? "").includes("socket hang up"));
}

await section("a failed Calendar availability lookup during shutdown creates no uncertain write record", async () => {
  installStore();
  const sent: string[] = [];
  let failedAt = 0;
  const calendar = google.calendar({ version: "v3", auth: droppedConnectionClient(sent, () => { failedAt = Date.now(); }) as never });
  const lookup = () => calendar.freebusy
    .query({ requestBody: { timeMin: "2026-12-03T09:00:00Z", timeMax: "2026-12-03T17:00:00Z", items: [{ id: "primary" }] } })
    .then(() => undefined, (error: unknown) => error);
  check(!googleAuth.googleRequestWrites("POST", "https://www.googleapis.com/calendar/v3/freeBusy"), "freebusy.query is classified as a read");
  // One lookup in flight when shutdown begins and still failing past the cap; one started
  // after shutdown began, outside any turn (where a write is refused).
  const before = lookup();
  await sleep(20);
  let exitAt = 0;
  const reports: ShutdownReport[] = [];
  const shutdown = lifecycle.gracefulShutdown("SIGTERM", quietHooks(() => { exitAt = Date.now(); }, reports), 100);
  const during = lookup();
  const report = await shutdown;
  const errors = await Promise.all([before, during]);
  check(sent.length === 2 && sent.every((line) => line === "POST https://www.googleapis.com/calendar/v3/freeBusy"),
    `both lookups reached Google as the POST googleapis builds (${sent.join(", ")})`);
  check(errors.every(connectionError), "both failed on the connection; neither was refused as a write");
  check(report.writesInFlightAtExit === 0 && report.uncertainPersisted.length === 0 && report.uncertainNotPersisted.length === 0 &&
    report.persistenceFailures.length === 0 && report.writesRefusedAfterClose === 0 && report.clean,
    "the shutdown report lists no write and is clean");
  check(exitAt > 0 && failedAt > exitAt, "shutdown did not wait for the lookups: they are not writes");
  check(db.listUncertainExternalWrites().length === 0, "no uncertain external-write record was created");
});

await section("through the same gate a Calendar insert is still a write: refused once shutdown begins, recorded as uncertain at the cap", async () => {
  installStore();
  const sent: string[] = [];
  const calendar = google.calendar({ version: "v3", auth: droppedConnectionClient(sent, () => undefined) as never });
  const insert = () => calendar.events
    .insert({ calendarId: "primary", requestBody: { summary: "Shutdown test" } })
    .then(() => undefined, (error: unknown) => error);
  const target = "www.googleapis.com/calendar/v3/calendars/primary/events";
  check(googleAuth.googleRequestWrites("POST", `https://${target}`) && googleAuth.googleRequestWrites("PATCH", `https://${target}/x`) &&
    googleAuth.googleRequestWrites("DELETE", `https://${target}/x`) && googleAuth.googleRequestWrites("POST", "https://gmail.googleapis.com/gmail/v1/users/me/drafts/send"),
    "event insert, patch, delete and a Gmail draft send are writes");
  const before = insert();
  await sleep(20);
  const reports: ShutdownReport[] = [];
  const shutdown = lifecycle.gracefulShutdown("SIGTERM", quietHooks(() => undefined, reports), 100);
  const during = insert();
  const report = await shutdown;
  const [beforeError, duringError] = await Promise.all([before, during]);
  check(sent.length === 1 && sent[0] === `POST https://${target}`, `only the insert started before shutdown reached Google (${sent.join(", ")})`);
  check(duringError instanceof lifecycle.ExternalWritesClosedError, "the insert started during shutdown was refused before it was sent");
  check(connectionError(beforeError), "the one in flight failed with no answer");
  check(report.uncertainPersisted.length === 1 && report.uncertainPersisted[0]?.target === target && !report.clean,
    "it was recorded as uncertain at the cap and the shutdown is not clean");
  const left = db.listUncertainExternalWrites();
  check(left.length === 1 && left[0]?.target === target, "the uncertain record stays in the database");
  for (const row of left) {
    db.clearUncertainExternalWrite(row.id);
  }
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

// Copies of the database for the built dist/release_check.js below.
let keptDatabase: Buffer | undefined;
let repeatableDatabase: Buffer | undefined;

await section("the release check: every unresolved write is kept and refused, and the check changes nothing", async () => {
  const { checkUnresolvedWrites } = await import("../src/release_check.ts");
  const handle = db.db;
  const at = "2026-12-03T10:00:00.000Z";
  const schedule = (key: string, request: string) => db.createScheduledSend({
    key,
    sendAt: "2026-12-03T09:00:00.000Z",
    itemText: `Send email to Test — ${key}`,
    tag: "work",
    request,
    confirmChat: 1,
    confirmMessage: 1,
  })!;
  // A draft-bound scheduled send claimed with no outcome (Aadi stopped mid-send).
  const draftRequest = JSON.stringify({ draftId: "draft-release-check", account: "work" });
  const sending = schedule("release-check-sending", draftRequest);
  check(db.claimScheduledSend(sending.id, at, draftRequest), "a draft-bound scheduled send is claimed");
  // One whose outcome stayed unknown: failed, its claim kept.
  const plainRequest = JSON.stringify({ to: [], cc: [], instruction: "release check" });
  const failed = schedule("release-check-failed", plainRequest);
  check(db.claimScheduledSend(failed.id, at, plainRequest), "a second scheduled send is claimed");
  handle.prepare("UPDATE scheduled_sends SET status = 'failed' WHERE id = ?").run(failed.id);
  // A sequence step claimed with no outcome.
  const sequenceId = Number(handle.prepare(
    `INSERT INTO sales_sequences (thread_id, prospect_email, prospect_domain, prospect_key, original_message_id, original_sent_at, status)
     VALUES ('thread-release-check', 'p@prospect.example', 'prospect.example', 'p@prospect.example', 'msg-release-check', ?, 'active')`,
  ).run(at).lastInsertRowid);
  handle.prepare("INSERT INTO sales_sequence_steps (sequence_id, step_no) VALUES (?, 1)").run(sequenceId);
  check(db.claimSalesStepSending(sequenceId, 1, at, 0), "a sequence step is claimed");
  // Command sends: one in flight when Aadi stopped, one Gmail never confirmed.
  check(db.claimCommandSend({ key: "release-check-command-sending", account: "work", threadId: null }), "a command send is claimed");
  check(db.claimCommandSend({ key: "release-check-command-unconfirmed", account: "work", threadId: "thread-release-check" }), "another command send is claimed");
  handle.prepare("UPDATE command_sends SET status = 'unconfirmed' WHERE idem_key = ?").run("release-check-command-unconfirmed");
  // A tapped draft Gmail never confirmed, and a Calendar insert recorded at the cap.
  db.recordUnconfirmedDraftDelivery("draft-release-check-tapped", "work");
  db.recordUncertainExternalWrite({
    id: "write:release-check-calendar",
    kind: "google POST",
    target: "www.googleapis.com/calendar/v3/calendars/primary/events",
    startedAt: at,
    releaseSha: "0".repeat(40),
  }, new Date(at));

  const tables = ["tasks", "scheduled_sends", "sales_sequences", "sales_sequence_steps", "command_sends", "unconfirmed_draft_deliveries", "uncertain_external_writes"];
  const snapshot = () => JSON.stringify(tables.map((table) => handle.prepare(`SELECT * FROM ${table}`).all()));
  const before = snapshot();
  const first = checkUnresolvedWrites(new Date(at));
  const again = checkUnresolvedWrites(new Date(at));
  check(snapshot() === before, "the check changes nothing in the database");
  check(JSON.stringify(first) === JSON.stringify(again), "and gives the same answer every time");
  for (const ref of [
    `scheduled send ${sending.id} (sending)`,
    `scheduled send ${failed.id} (failed)`,
    `sequence ${sequenceId} step 1`,
    "command send release-check-command-sending (sending)",
    "command send release-check-command-unconfirmed (unconfirmed)",
    "draft work:draft-release-check-tapped",
    "write:release-check-calendar google POST www.googleapis.com/calendar/v3/calendars/primary/events",
  ]) {
    const found = first.unresolved.find((write) => write.ref === ref);
    check(found !== undefined && found.refusedBy !== "", `${ref}: listed, and refused by the release (${found?.refusedBy ?? "not listed"})`);
  }
  check(first.unprotected.length === 0, `no unresolved write could run again: ${JSON.stringify(first.unprotected)}`);
  keptDatabase = handle.serialize();

  // A write the release could repeat: a draft whose unresolved delivery has a second,
  // still open schedule. The check names it (the deploy stops), and changes nothing.
  const twiceRequest = JSON.stringify({ draftId: "draft-release-check-twice", account: "work" });
  const unresolved = schedule("release-check-twice-first", twiceRequest);
  check(db.claimScheduledSend(unresolved.id, at, twiceRequest), "a draft-bound scheduled send is claimed");
  handle.prepare("UPDATE scheduled_sends SET status = 'failed' WHERE id = ?").run(unresolved.id);
  const open = schedule("release-check-twice-second", twiceRequest);
  const caught = checkUnresolvedWrites(new Date(at));
  check(caught.unprotected.length === 1 && caught.unprotected[0]?.ref === `scheduled send ${unresolved.id} (failed)`,
    `a draft another schedule could still deliver is named: ${JSON.stringify(caught.unprotected)}`);
  check(db.getScheduledSend(open.id)?.status === "scheduled" && db.getScheduledSend(open.id)?.claimed_at === null, "and that schedule is left as it was");
  repeatableDatabase = handle.serialize();
  handle.prepare("UPDATE scheduled_sends SET status = 'cancelled' WHERE id = ?").run(open.id);
});

interface SavedTokens {
  access_token?: string;
  refresh_token?: string;
}

function readTokens(path: string): SavedTokens | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as SavedTokens;
  } catch {
    return undefined;
  }
}

await section("shutdown finishes a pending Google token save before exit; one account's save never touches the other's", async () => {
  writeFileSync(join(DATA, "google-credentials.json"), JSON.stringify({ installed: { client_id: "test-client", client_secret: "test-secret", redirect_uris: ["http://localhost"] } }));
  const personalPath = join(DATA, "google-token.json");
  const workPath = join(DATA, "google-token-work.json");
  // Large enough that reading and rewriting it takes several turns of the event loop.
  const padding = "x".repeat(4_000_000);
  writeFileSync(personalPath, JSON.stringify({ access_token: "personal-old", refresh_token: "personal-refresh", id_token: padding }));
  writeFileSync(workPath, JSON.stringify({ access_token: "work-old", refresh_token: "work-refresh" }));
  const workBefore = readFileSync(workPath, "utf8");
  const personal = await googleAuth.createGoogleClient(personalPath, readTokens(personalPath) ?? {});
  await googleAuth.createGoogleClient(workPath, readTokens(workPath) ?? {});
  const inodeBefore = statSync(personalPath).ino;
  // Google refreshes the personal access token as shutdown begins; it does not send the
  // refresh token again.
  personal.emit("tokens", { access_token: "personal-new", expiry_date: 1 });
  check(googleAuth.pendingTokenSaves().length === 1, "the token save is pending");
  let atExit: SavedTokens | undefined;
  let pendingAtExit = -1;
  const reports: ShutdownReport[] = [];
  const hooks: ShutdownHooks = {
    ...quietHooks(() => {
      atExit = readTokens(personalPath);
      pendingAtExit = googleAuth.pendingTokenSaves().length;
    }, reports),
    localWrites: googleAuth.pendingTokenSaves,
  };
  const report = await lifecycle.gracefulShutdown("SIGTERM", hooks, 2_000);
  check(atExit?.access_token === "personal-new" && pendingAtExit === 0, `the refreshed token was saved before exit (at exit: ${atExit?.access_token ?? "unreadable"}, pending ${pendingAtExit})`);
  check(atExit?.refresh_token === "personal-refresh", "the refresh token is kept");
  check(report.clean && report.writesInFlightAtExit === 0, "a token save is no external write: the report stays clean");
  check(statSync(personalPath).ino !== inodeBefore && (statSync(personalPath).mode & 0o777) === 0o600, "the file was replaced whole (rename), not rewritten in place, and stays 0600");
  check(!readdirSync(DATA).some((name) => name.startsWith("google-token") && name.endsWith(".tmp")), "no temporary file is left");
  check(readFileSync(workPath, "utf8") === workBefore, "the work account's token file is untouched");
});

await section("a token save killed at any moment leaves a whole token file that keeps its refresh token", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aadi-token-kill-"));
  const tokenPath = join(dir, "google-token.json");
  writeFileSync(tokenPath, JSON.stringify({ access_token: "start", refresh_token: "kept-refresh" }));
  // A separate process saving refreshed tokens in a loop, killed with SIGKILL: as the
  // phone ending a process with no warning, whatever the save is doing at that moment.
  const saver = join(dir, "save-loop.mts");
  writeFileSync(saver, `
import { saveGoogleTokens } from ${JSON.stringify(pathToFileURL(join(ROOT, "src/google/auth.ts")).href)};
const padding = "x".repeat(4_000_000);
for (let i = 0; i < 500; i += 1) {
  await saveGoogleTokens({ access_token: "access-" + i, id_token: padding }, process.argv[2]);
  process.stdout.write("saved " + i + "\\n");
}
`);
  try {
    for (const delayMs of [0, 7, 23, 61, 150]) {
      const child = spawn(process.execPath, ["--import", "tsx", saver, tokenPath], {
        cwd: ROOT,
        env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? dir, AADI_DATA_DIR: dir, AADI_PROFILE_FILE: join(ROOT, "scripts/fixtures/profile.json") },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
      const exited = new Promise((resolveExit) => child.on("exit", resolveExit));
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline && !out.includes("saved 2\n") && child.exitCode === null) {
        await sleep(10);
      }
      await sleep(delayMs);
      child.kill("SIGKILL");
      await exited;
      const saved = readTokens(tokenPath);
      check(out.includes("saved 2\n") && saved?.refresh_token === "kept-refresh" && (saved.access_token ?? "").startsWith("access-"),
        `killed ${delayMs} ms after its third save, the token file is whole and keeps the refresh token (${saved?.access_token ?? "unreadable"})`);
    }
    await googleAuth.saveGoogleTokens({ access_token: "after" }, tokenPath);
    const after = readTokens(tokenPath);
    check(after?.access_token === "after" && after.refresh_token === "kept-refresh", "the next save after an interrupted one works and keeps the refresh token");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
  const beat = JSON.parse(readFileSync(heartbeat.heartbeatPath(DATA), "utf8")) as { sha: string; pid: number; at: string; shutdownReport?: unknown };
  check(beat.sha === paths.releaseSha() && /^[0-9a-f]{40}$/.test(beat.sha), "the heartbeat sha is the checkout's commit");
  check(beat.shutdownReport === true, "the heartbeat says this process drains writes and reports at shutdown (the migration relies on it)");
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
  // The deploy runs the release's check on a copy of the database, with no .env.
  for (const [name, image, status, named] of [["kept", keptDatabase, 0, 0], ["repeatable", repeatableDatabase, 3, 1]] as const) {
    const dir = mkdtempSync(join(tmpdir(), "aadi-release-check-"));
    try {
      if (!image) {
        check(false, `the ${name} database was saved by the release check section`);
        continue;
      }
      const copy = join(dir, "aadi.db");
      writeFileSync(copy, image);
      const run = spawnSync(process.execPath, [join(ROOT, "dist/release_check.js")], {
        cwd: dir,
        env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? dir, AADI_DB_PATH: copy, AADI_PROFILE_FILE: join(ROOT, "scripts/fixtures/profile.json") },
        encoding: "utf8",
      });
      const result = JSON.parse(run.stdout.trim().split("\n")[0] || "{}") as { unresolved?: number; unprotected?: unknown[] };
      check(run.status === status && (result.unresolved ?? 0) >= 7 && result.unprotected?.length === named,
        `dist/release_check.js on the ${name} copy exits ${status} (got ${String(run.status)}: ${run.stdout.trim()} ${run.stderr.trim()})`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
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
