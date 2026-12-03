#!/usr/bin/env node
"use strict";
// Helpers for scripts/phone/*.sh: durable JSON state, heartbeat reads and SQLite work.
// SQLite opens through better-sqlite3 from a release folder's node_modules (passed in),
// never from the running release's working copy, and never writes the live database
// except through the backup API into a new file.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { createRequire } = require("node:module");

function fail(message, code = 1) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function writeDurable(file, text) {
  const temp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(temp, "w", 0o600);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
  try {
    const dir = fs.openSync(path.dirname(file), "r");
    fs.fsyncSync(dir);
    fs.closeSync(dir);
  } catch {
    // directory fsync is best effort
  }
}

function pairs(args) {
  const out = {};
  for (const arg of args) {
    const at = arg.indexOf("=");
    if (at > 0) {
      out[arg.slice(0, at)] = arg.slice(at + 1);
    }
  }
  return out;
}

function sqlite(releaseDir) {
  try {
    return createRequire(path.join(releaseDir, "package.json"))("better-sqlite3");
  } catch (error) {
    fail(`better-sqlite3 is not available in ${releaseDir}/node_modules (${error && error.message ? error.message.split("\n")[0] : "unknown"}).`);
  }
}

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function tableCounts(db) {
  const counts = {};
  for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
    counts[row.name] = db.prepare(`SELECT COUNT(*) AS n FROM "${row.name.replace(/"/g, '""')}"`).get().n;
  }
  return counts;
}

/**
 * Unresolved external writes: every row whose provider outcome (sent, created, or
 * rejected) is unknown. Telling the owner and refusing to retry does not settle an
 * outcome, so no row is excluded for that. A row passes only in a state that records
 * the outcome itself: sent with Gmail's id, released after a definite rejection, or
 * never claimed. No check depends on when a process started, so a restart, --resume or
 * --retry never hides a row. Nothing here deletes, changes or retries anything.
 *
 * Each query also says whether the row could be a claim the running process holds for
 * a write in flight right now (live = 1): only those wait for the check after the stop.
 */
const WRITE_CHECKS = [
  {
    // Written only for a write still unresolved during a graceful shutdown (lifecycle.ts).
    // Nothing in Aadi reads it back or reconciles it.
    table: "uncertain_external_writes",
    sql: "SELECT id AS ref, kind || ' ' || target AS what, recorded_at AS at, 0 AS live FROM uncertain_external_writes",
  },
  {
    // 'sending': claimed, outcome unknown. 'failed' with a claim: a stale claim moved
    // there with "I can't confirm this went out", a failure whose outcome is unknown, or
    // a row from before definite rejections were settled; Aadi itself treats all of them
    // as unconfirmed (db.ts emailDeliveryUnsettled, claimDraftDelivery). 'failed' without
    // a claim delivered nothing: it never reached Gmail, or Gmail answered and refused it
    // (db.ts settleRejectedScheduledSend clears the claim in the same statement).
    table: "scheduled_sends",
    sql: `SELECT 'scheduled send ' || id || ' (' || status || ')' AS ref, 'gmail send' AS what, claimed_at AS at,
            status = 'sending' AS live
          FROM scheduled_sends
          WHERE status = 'sending' OR (status = 'failed' AND claimed_at IS NOT NULL)`,
  },
  {
    // A definite rejection releases the claim back to 'planned'; Gmail evidence moves it
    // to 'sent' with the message id (recoverSalesStepSent). Stopping the sequence as
    // send_unconfirmed leaves the step 'sending': its outcome is still unknown.
    table: "sales_sequence_steps",
    sql: "SELECT 'sequence ' || sequence_id || ' step ' || step_no AS ref, 'gmail send' AS what, claimed_at AS at, 1 AS live FROM sales_sequence_steps WHERE status = 'sending'",
  },
  {
    // 'unconfirmed' is set when Gmail or Calendar did not answer (markCommandSendUnconfirmed):
    // the owner is told and the key blocks a retry, but the outcome is unknown. A definite
    // rejection deletes the claim; success records 'sent'.
    table: "command_sends",
    sql: "SELECT 'command send ' || idem_key || ' (' || status || ')' AS ref, 'gmail or calendar write' AS what, created_at AS at, status = 'sending' AS live FROM command_sends WHERE status IN ('sending', 'unconfirmed')",
  },
  {
    // Written before a draft send; cleared on a definite rejection (approvals.ts
    // deliverGmailDraft) or in the same transaction that records the delivery
    // (db.ts settleDraftDelivery). A row still here is an attempt with no recorded outcome.
    table: "unconfirmed_draft_deliveries",
    sql: "SELECT 'draft ' || account || ':' || draft_id AS ref, 'gmail draft send' AS what, attempted_at AS at, 1 AS live FROM unconfirmed_draft_deliveries",
  },
];

/** Every live process this user can see, from /proc: pid, parent, state, arguments, folder. */
function listProcesses() {
  if (!fs.existsSync("/proc/self/stat")) {
    fail("No /proc here, so the old Aadi's processes cannot be listed.", 2);
  }
  const all = new Map();
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) {
      continue;
    }
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, "utf8");
      const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      let args = "";
      let cwd = "";
      try {
        args = fs.readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").filter(Boolean).join(" ");
      } catch {
        // not readable
      }
      try {
        cwd = fs.readlinkSync(`/proc/${name}/cwd`);
      } catch {
        // another user's process
      }
      all.set(Number(name), { pid: Number(name), state: rest[0], ppid: Number(rest[1]), args, cwd });
    } catch {
      // gone while listing
    }
  }
  return all;
}

function descendants(all, root) {
  const found = new Set();
  const queue = [root];
  while (queue.length > 0) {
    const parent = queue.shift();
    for (const proc of all.values()) {
      if (proc.ppid === parent && !found.has(proc.pid)) {
        found.add(proc.pid);
        queue.push(proc.pid);
      }
    }
  }
  return found;
}

const STATES = ["started", "built", "quiesced", "backed-up", "switched", "starting", "ready", "stable", "failed"];

const commands = {
  // state-new <file> <kind> <sha> [key=value...]: a new deploy record (state "started").
  "state-new"(file, kind, sha, ...rest) {
    const at = new Date().toISOString();
    const record = { kind, sha, state: "started", stages: { started: at }, ...pairs(rest), updated_at: at };
    writeDurable(file, `${JSON.stringify(record, null, 2)}\n`);
  },
  // state-set <file> <state> [key=value...]
  "state-set"(file, state, ...rest) {
    if (!STATES.includes(state)) {
      fail(`unknown deploy state ${state}`);
    }
    const record = readJson(file) || {};
    const at = new Date().toISOString();
    record.state = state;
    record.stages = { ...(record.stages || {}), [state]: at };
    Object.assign(record, pairs(rest));
    record.updated_at = at;
    writeDurable(file, `${JSON.stringify(record, null, 2)}\n`);
  },
  // state-merge <file> [key=value...]: adds fields without changing the stage.
  "state-merge"(file, ...rest) {
    const record = readJson(file) || {};
    Object.assign(record, pairs(rest));
    record.updated_at = new Date().toISOString();
    writeDurable(file, `${JSON.stringify(record, null, 2)}\n`);
  },
  "state-get"(file, key) {
    const record = readJson(file);
    const value = record ? record[key] : undefined;
    if (value !== undefined && value !== null) {
      process.stdout.write(typeof value === "string" ? `${value}\n` : `${JSON.stringify(value)}\n`);
    }
  },
  "state-print"(file) {
    const record = readJson(file);
    if (!record) {
      process.stdout.write(fs.existsSync(file) ? `deploy-state.json is unreadable: ${file}\n` : "No deploy recorded yet.\n");
      return;
    }
    const lines = [
      `kind:     ${record.kind || "deploy"}`,
      `sha:      ${record.sha || "?"}`,
      `state:    ${record.state || "?"}`,
      `updated:  ${record.updated_at || "?"}`,
    ];
    for (const key of ["previous", "backup", "reason", "log", "release"]) {
      if (record[key]) {
        lines.push(`${(key + ":").padEnd(10)}${record[key]}`);
      }
    }
    if (record.stages) {
      lines.push("stages:");
      for (const name of STATES) {
        if (record.stages[name]) {
          lines.push(`  ${name.padEnd(10)} ${record.stages[name]}`);
        }
      }
    }
    if (record.recovery) {
      lines.push("recovery:", ...String(record.recovery).split("\\n").map((line) => `  ${line}`));
    }
    process.stdout.write(`${lines.join("\n")}\n`);
  },
  // heartbeat <file> <field>: one field of the JSON heartbeat ("" if absent).
  heartbeat(file, field) {
    const record = readJson(file);
    const value = record && typeof record === "object" ? record[field] : undefined;
    process.stdout.write(value === undefined || value === null ? "\n" : `${typeof value === "object" ? JSON.stringify(value) : value}\n`);
  },
  // heartbeat-line <file>: "<sha> <pid> <getUpdatesCompleted> <at> <startedAt> <shutdownReport>" ("-" when unknown).
  "heartbeat-line"(file) {
    const record = readJson(file);
    const field = (name) => {
      const value = record && typeof record === "object" ? record[name] : undefined;
      return value === undefined || value === null || value === "" ? "-" : String(value);
    };
    process.stdout.write(`${["sha", "pid", "getUpdatesCompleted", "at", "startedAt", "shutdownReport"].map(field).join(" ")}\n`);
  },
  // release-schema <releaseDir>: "<schemaVersion> <supported,...>" from package.json.
  "release-schema"(releaseDir) {
    const pkg = readJson(path.join(releaseDir, "package.json"));
    const declared = pkg && pkg.aadiRelease;
    if (
      !declared || !Number.isSafeInteger(declared.schemaVersion) || !Array.isArray(declared.supportsSchemaVersions) ||
      !declared.supportsSchemaVersions.every(Number.isSafeInteger)
    ) {
      fail(`${releaseDir}/package.json declares no aadiRelease schema versions.`, 2);
    }
    process.stdout.write(`${declared.schemaVersion} ${declared.supportsSchemaVersions.join(",")}\n`);
  },
  // db-version <releaseDir> <db>: SQLite user_version, read-only.
  "db-version"(releaseDir, dbFile) {
    if (!fs.existsSync(dbFile)) {
      fail(`No database at ${dbFile}.`);
    }
    const Database = sqlite(releaseDir);
    const db = new Database(dbFile, { readonly: true, fileMustExist: true, timeout: 5000 });
    try {
      process.stdout.write(`${db.pragma("user_version", { simple: true })}\n`);
    } finally {
      db.close();
    }
  },
  // backup <releaseDir> <db> <dest>: SQLite backup API into a new file, then
  // integrity_check on the copy. Prints "<dest> <bytes> <sha256>".
  async backup(releaseDir, dbFile, dest) {
    if (!fs.existsSync(dbFile)) {
      fail(`No database at ${dbFile}.`);
    }
    if (fs.existsSync(dest)) {
      fail(`Refusing to overwrite ${dest}.`);
    }
    const Database = sqlite(releaseDir);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const source = new Database(dbFile, { readonly: true, fileMustExist: true, timeout: 10000 });
    try {
      await source.backup(dest);
    } finally {
      source.close();
    }
    const copy = new Database(dest, { readonly: true, fileMustExist: true });
    let result;
    try {
      result = copy.pragma("integrity_check", { simple: true });
    } finally {
      copy.close();
    }
    if (result !== "ok") {
      fail(`Backup integrity_check failed on ${dest}: ${result}`);
    }
    fs.chmodSync(dest, 0o600);
    process.stdout.write(`${dest} ${fs.statSync(dest).size} ${sha256File(dest)}\n`);
  },
  // check-writes <releaseDir> <db> all
  //   When no Aadi process runs: every unresolved external write (WRITE_CHECKS). Exit 1 if any.
  // check-writes <releaseDir> <db> before-stop <runningProcessStartIso|->
  //   While Aadi still runs, so a deploy refuses before stopping it: every unresolved row
  //   except a live claim the running process may hold for a write in flight (a live row
  //   claimed since it started; every live row when its start is unknown, "-").
  //   The full check runs again after the stop.
  "check-writes"(releaseDir, dbFile, mode = "all", runningSince = "-") {
    if (mode !== "all" && mode !== "before-stop") {
      fail(`check-writes: unknown mode ${mode}`, 64);
    }
    const Database = sqlite(releaseDir);
    const db = new Database(dbFile, { readonly: true, fileMustExist: true, timeout: 5000 });
    const found = {};
    try {
      for (const check of WRITE_CHECKS) {
        if (!tableExists(db, check.table)) {
          continue;
        }
        const base = check.sql;
        let rows;
        if (mode === "all") {
          rows = db.prepare(base).all();
        } else if (runningSince && runningSince !== "-") {
          rows = db.prepare(`SELECT * FROM (${base}) WHERE live = 0 OR at IS NULL OR julianday(at) < julianday(?)`).all(runningSince);
        } else {
          rows = db.prepare(`SELECT * FROM (${base}) WHERE live = 0`).all();
        }
        if (rows.length > 0) {
          found[check.table] = { count: rows.length, rows: rows.slice(0, 10) };
        }
      }
    } finally {
      db.close();
    }
    process.stdout.write(`${JSON.stringify(found)}\n`);
    process.exit(Object.keys(found).length > 0 ? 1 : 0);
  },
  // old-aadi <oldDir> <selfPid> <loopPid|->: the old layout's processes (the migration).
  //   loop <pid|->      the tmux pane process, if it is alive and runs from oldDir
  //   family <pid...>   every live process under that loop except an idle sleep
  //   outside <pid...>  node/npm/tsx processes running from oldDir that are not under it
  //   text <...>        the same, readable
  // The calling script's own process tree is never counted. Zombies are not processes.
  "old-aadi"(oldDir, selfPid, loopPid = "-") {
    let old;
    try {
      old = fs.realpathSync(oldDir);
    } catch {
      fail(`${oldDir} does not exist.`, 2);
    }
    const all = listProcesses();
    for (const [pid, proc] of all) {
      if (proc.state === "Z") {
        all.delete(pid);
      }
    }
    const self = descendants(all, Number(selfPid));
    for (let pid = Number(selfPid); pid > 1 && all.has(pid) && !self.has(pid); pid = all.get(pid).ppid) {
      self.add(pid);
    }
    const inOld = (proc) => proc.cwd === old || proc.cwd.startsWith(`${old}/`) || proc.args.includes(`${old}/`);
    const looksLikeAadi = (proc) => {
      const first = path.basename(proc.args.split(" ")[0] || "");
      return ["node", "npm", "npx", "tsx"].includes(first) || /\bnpm start\b|\bindex\.(ts|js)\b/.test(proc.args);
    };
    const loop = loopPid !== "-" && all.has(Number(loopPid)) ? all.get(Number(loopPid)) : undefined;
    const loopOk = loop && inOld(loop) ? loop : undefined;
    const under = loopOk ? descendants(all, loopOk.pid) : new Set();
    const family = [...under].map((pid) => all.get(pid))
      .filter((proc) => proc && !self.has(proc.pid) && path.basename(proc.args.split(" ")[0] || "") !== "sleep");
    const outside = [...all.values()]
      .filter((proc) => !self.has(proc.pid) && !under.has(proc.pid) && proc !== loopOk && inOld(proc) && looksLikeAadi(proc));
    const describe = (proc) => `${proc.pid} (${proc.state}) ${proc.args.slice(0, 120) || "?"}`;
    process.stdout.write([
      `loop ${loopOk ? loopOk.pid : loop ? "elsewhere" : "-"}`,
      `family ${family.map((proc) => proc.pid).join(" ")}`,
      `outside ${outside.map((proc) => proc.pid).join(" ")}`,
      `text ${[...family.map(describe), ...outside.map((proc) => `${describe(proc)} [outside tmux aadi]`)].join("; ") || "none"}`,
    ].join("\n") + "\n");
  },
  // shutdown-report <file> <pid>: exit 0 only for this PID's report saying clean, with
  // nothing in flight, nothing uncertain and no record that failed to be written.
  "shutdown-report"(file, pid) {
    const report = readJson(file);
    if (!report) {
      fail(`No shutdown report at ${file}.`);
    }
    if (String(report.pid) !== String(pid)) {
      fail(`The shutdown report is for pid ${report.pid}, not ${pid}.`);
    }
    process.stdout.write(`${JSON.stringify(report)}\n`);
    if (
      report.clean !== true ||
      report.writesInFlightAtExit !== 0 ||
      (report.uncertainPersisted || []).length > 0 ||
      (report.uncertainNotPersisted || []).length > 0 ||
      (report.persistenceFailures || []).length > 0
    ) {
      process.exit(1);
    }
  },
  // copy-db <releaseDir> <src> <dest>: the migration's DB move. Backup API copy,
  // integrity_check, and the same row count in every table, or exit 1.
  async "copy-db"(releaseDir, src, dest) {
    if (fs.existsSync(dest)) {
      fail(`Refusing to overwrite ${dest}.`);
    }
    const Database = sqlite(releaseDir);
    const source = new Database(src, { readonly: true, fileMustExist: true, timeout: 10000 });
    let before;
    try {
      before = tableCounts(source);
      await source.backup(dest);
    } finally {
      source.close();
    }
    const copy = new Database(dest, { readonly: true, fileMustExist: true });
    let after;
    let integrity;
    try {
      integrity = copy.pragma("integrity_check", { simple: true });
      after = tableCounts(copy);
    } finally {
      copy.close();
    }
    const mismatched = Object.keys({ ...before, ...after }).filter((name) => before[name] !== after[name]);
    process.stdout.write(`${JSON.stringify({ integrity, tables: Object.keys(before).length, mismatched })}\n`);
    if (integrity !== "ok" || mismatched.length > 0) {
      process.exit(1);
    }
    fs.chmodSync(dest, 0o600);
  },
  // sha256 <file>
  sha256(file) {
    process.stdout.write(`${sha256File(file)}\n`);
  },
};

const [command, ...args] = process.argv.slice(2);
const run = commands[command];
if (!run) {
  fail(`Usage: deploy-tool.cjs <${Object.keys(commands).join("|")}> ...`, 64);
}
Promise.resolve(run(...args)).catch((error) => fail(error && error.message ? error.message : String(error)));
