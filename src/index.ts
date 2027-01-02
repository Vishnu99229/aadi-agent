import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { progress } from "./runtime_progress.js";
import { TelegramRuntime } from "./telegram_runtime.js";
import { startTrace, trace } from "./execution_trace.js";
import { bot, refreshReplyKeyboardOnce } from "./bot.js";
import { installOutboundHistory } from "./outbound.js";
import { setAfterDraftSend } from "./approvals.js";
import { recoveryTick } from "./agents/engine.js";
import { localSpecialists } from "./agents/index.js";
import type { Stoppable } from "./agents/specialist.js";
import { logGoogleAccounts, pendingTokenSaves } from "./google/auth.js";
import { registerWeeklyBackup } from "./backup.js";
import { applyPendingDeployResult } from "./builds.js";
import { config } from "./config.js";
import { db, clearUncertainExternalWrite, reconcileCommandClaims, reconcileLeadCalls, recordUncertainExternalWrite } from "./db.js";
import { noteGetUpdatesCompleted, writeHeartbeat } from "./heartbeat.js";
import { gracefulShutdown, isShuttingDown, setUncertainWriteStore, writeShutdownReport } from "./lifecycle.js";
import { onMeetingDraftSent } from "./meeting_book.js";
import { settleInterruptedVoiceApprovals } from "./voice_approvals.js";
import { showLeadCallOutcome } from "./voice_calls.js";
import { voiceRequestHandler } from "./voice_turn.js";
import { runMwfAudit } from "./mwf_audit.js";
import { appRoot, dataDir, isReleaseFolder, releaseSha } from "./paths.js";
import { activeJobWork, everyMs, registerMwfAuditJob } from "./scheduler.js";
import { logStartup } from "./startup_timing.js";
import { OWNER_TOOLS_OFFERED } from "./customer_mode.js";

// The database opened (and migrated) while the modules above loaded.
const stopTrace = startTrace(db);
logStartup("db");
logStartup("modules");
console.log(`Release ${releaseSha() || "unknown"}; data folder ${dataDir()}.`);
setUncertainWriteStore({ admit: recordUncertainExternalWrite, record: recordUncertainExternalWrite, clear: clearUncertainExternalWrite });

// The heartbeat says which commit is running and that Telegram polling works: it is
// rewritten after each completed getUpdates (at most every few seconds) and after jobs.
const HEARTBEAT_MIN_GAP_MS = 5_000;
let lastPollHeartbeatAt = 0;
function pollCommitted(): void {
  if (noteGetUpdatesCompleted() === 1) logStartup("first_get_updates");
  const now = Date.now();
  if (now - lastPollHeartbeatAt < HEARTBEAT_MIN_GAP_MS) return;
  lastPollHeartbeatAt = now;
  try {
    writeHeartbeat();
  } catch { trace("heartbeat.failed"); }
}

installOutboundHistory(bot.api);
setAfterDraftSend(onMeetingDraftSent);

// Before any job or turn starts, nothing of this process is in flight. A command still
// 'sending', or a card command whose card was never saved, was cut off when the last
// process stopped: Gmail (or Calendar) may or may not have the email, event or draft. It
// becomes 'unconfirmed' and he is told; nothing is ever sent or made again. Claims with
// cards are brought in line with them (an older release may have moved them).
for (const claim of reconcileCommandClaims("startup")) {
  console.log(`Command send: claim ${claim.key.slice(0, 8)} -> ${claim.status} reason=startup`);
  // Only a call the stop cut off: anything else was reported when its attempt ended.
  if (!claim.cutOff) continue;
  const account = claim.account === "personal" ? "personal" : "work";
  // An email command's claim always records its To header; a calendar command's never
  // does. A card command records none: its card was never made.
  const notice = claim.cutOff === "draft"
    ? `Aadi stopped while preparing the draft for a Send card in your ${account} mailbox. ` +
      "Nothing was sent. Gmail may or may not have the draft, and I won't make another for that request. Check your Drafts."
    : claim.to
      ? `Aadi stopped while sending an email to ${claim.to} from your ${account} mailbox. ` +
        "I can't confirm it went out, and I won't resend it. Check your Sent mail."
      : `Aadi stopped while creating an event in your ${account} calendar. ` +
        "I can't confirm it was created, and I won't try again. Check your calendar.";
  void bot.api.sendMessage(config.ownerTelegramId, notice).catch((error: unknown) => {
    console.error(`Command send: interrupted-send notice failed (${error instanceof Error ? error.name : "UnknownError"})`);
  });
}

// A call to a lead that the stop cut off may have rung: it becomes unconfirmed and is never
// placed again by itself. Its card shows that, and the model has it on his next message.
for (const call of reconcileLeadCalls(new Date().toISOString())) {
  console.log(`Lead call ${call.id}: status -> ${call.status} at startup`);
  void showLeadCallOutcome(bot.api, call);
}

// What he approved on a phone call and the stop cut off: settled from the action's own record,
// or unconfirmed. Never carried out again. After the lead calls above, whose records it reads.
for (const notice of settleInterruptedVoiceApprovals()) {
  void bot.api.sendMessage(config.ownerTelegramId, notice).catch((error: unknown) => {
    console.error(`Voice approval: interrupted notice failed (${error instanceof Error ? error.name : "UnknownError"})`);
  });
}

// Each agent starts the scheduled work it owns. Aadi keeps only what belongs to
// no domain: the backup, the audit and the recovery scan for delegated tasks.
const jobs: Stoppable[] = [];
let a2aServer: { close: () => unknown } | undefined;
let voiceWebhook: { close: () => unknown } | undefined;
const telegram = new TelegramRuntime(bot, config.ownerTelegramId, () => shutdown("SIGTERM"), pollCommitted, voiceRequestHandler(bot.api));
process.on("SIGUSR2", () => telegram.reconnect());
// A supervisor from PR #57 survives the release switch and cannot start a
// monitor itself. Give its new child the same out-of-process observer.
if (isReleaseFolder() && process.env.AADI_HOME && !process.env.AADI_SUPERVISED_HEALTH) {
  const log = openSync(join(dataDir(), "logs/supervisor.log"), "a");
  try {
    const monitor = spawn(process.execPath, [join(appRoot(), "scripts/phone/watch-health.cjs"), dataDir(), String(process.pid)], {
      stdio: ["ignore", log, log], env: {},
    });
    monitor.on("error", () => console.error("Supervisor health monitor failed to start."));
    process.once("exit", () => monitor.kill("SIGTERM"));
    monitor.unref();
  } finally { closeSync(log); }
}
let previousTick = Date.now();
const pulse = setInterval(() => {
  const now = Date.now();
  progress.eventLoopLagMs = Math.max(0, now - previousTick - 15_000);
  previousTick = now;
  try {
    progress.oldestQueuedAt = (db.prepare("SELECT received FROM telegram_inbox WHERE state='queued' ORDER BY seq LIMIT 1").get() as { received: number } | undefined)?.received ?? 0;
    trace("process.lag", progress.eventLoopLagMs);
    writeHeartbeat();
  } catch { trace("heartbeat.failed"); }
}, 15_000);
pulse.unref();
let polling: Promise<void> = Promise.resolve();

// Graceful shutdown (docs/DEPLOY.md): no new turns, jobs or external writes; the
// current turn may finish; ordinary work is capped at SHUTDOWN_TIMEOUT_S; an external
// write in flight is always waited for; then a report and exit 0. A hangup (the tmux
// pane closing) is handled the same way rather than killing Aadi mid-write. Installed
// before any job starts, so a signal during startup takes the same path.
function shutdown(signal: NodeJS.Signals): void {
  void gracefulShutdown(signal, {
    stopJobs: () => {
      clearInterval(pulse);
      for (const job of jobs) {
        job.stop();
      }
      a2aServer?.close();
      voiceWebhook?.close();
    },
    stopIntake: () => telegram.stop(),
    ordinaryWork: () => [polling, ...telegram.work(), ...activeJobWork()],
    report: writeShutdownReport,
    exit: (code) => { stopTrace(); process.exit(code); },
    localWrites: pendingTokenSaves,
  });
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => shutdown(signal));
}

for (const agent of localSpecialists()) {
  const started = (await agent.definition.jobs?.(bot.api)) ?? [];
  jobs.push(...started);
  console.log(`Agent ${agent.definition.id}: ${started.length} scheduled job(s) started.`);
}
jobs.push(registerWeeklyBackup(bot.api));
jobs.push(registerMwfAuditJob(() => runMwfAudit(bot.api)));
jobs.push(
  everyMs(
    "agent-recovery",
    60_000,
    async () => {
      await recoveryTick();
      // A remote agent that was down at startup gets picked up here. The A2A
      // library is only loaded when an agent is configured.
      if (config.a2aRemoteAgents.length > 0) {
        const { registerRemoteAgents } = await import("./agents/a2a/remote.js");
        await registerRemoteAgents();
      }
    },
    { runImmediately: true, jobTimeoutMs: 5 * 60 * 1000 },
  ),
);
a2aServer = config.a2aServerEnabled
  ? await (await import("./agents/a2a/server.js")).startA2aServer()
  : undefined;
if (OWNER_TOOLS_OFFERED) await applyPendingDeployResult();

await logGoogleAccounts();
logStartup("google_auth");
{
  const { initMetrics } = await import("./metrics.js");
  const { agentModelSummary } = await import("./models/agent_models.js");
  const { seedModelSettingsFromEnv } = await import("./model_settings.js");
  // Seeds from .env on the very first start only, and logs which roles; a no-op after.
  seedModelSettingsFromEnv();
  // Once: recommendations from before Settings → Models are marked expired (logged
  // with a count), and only runs recorded from here on are measured.
  const { expireLegacyRecommendations } = await import("./models/evaluation.js");
  try {
    expireLegacyRecommendations();
  } catch (error) {
    // Never stops the bot: recommendations retry the step when next asked for.
    console.error(`Model recommendations cutover failed (${error instanceof Error ? error.name : "UnknownError"}).`);
  }
  console.log(`Measurements counting since ${initMetrics()}.`);
  console.log(`Agent models: ${agentModelSummary().join(" ")}`);
}
if (isShuttingDown()) {
  console.log("Shutdown began during startup; Telegram polling was not started.");
}
polling = isShuttingDown() ? Promise.resolve() : telegram.start(async () => {
    logStartup("telegram_init");
    try {
      const { clearBotCommandMenu } = await import("./telegram_commands.js");
      const scopes = await clearBotCommandMenu(bot.api, config.ownerTelegramId);
      const { clearLeftProgress } = await import("./turn_progress.js");
      await clearLeftProgress(bot.api);
      console.log(`Telegram commands: none registered; cleared ${scopes} scopes.`);
      if (await refreshReplyKeyboardOnce(bot.api)) {
        console.log("Reply keyboard refreshed: Sequences replaces Waiting on.");
      }
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`Telegram command clearing or keyboard refresh failed (${errorType}); it will retry next start.`);
    }
    console.log("Aadi is running with Telegram long polling.");
    writeHeartbeat();
  });
// After polling has taken stock of the queue the last process left (recoverInbox runs first in
// start), so that a request from a call is never counted among what was cut off.
if (config.voiceAskEnabled && !isShuttingDown()) {
  voiceWebhook = (await import("./voice_webhook.js")).startVoiceWebhook(() => telegram.notify());
}
