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
 * Unresolved external writes. No check depends on when the stopped or current process
 * started, so a restart, --resume or --retry never hides a record. A row is excluded
 * only where the existing reconciliation has durably resolved it; nothing here deletes,
 * changes or retries anything.
 */
const WRITE_CHECKS = [
  {
    // Written only for a write still unresolved during a graceful shutdown (lifecycle.ts).
    // Nothing in Aadi reads it back or reconciles it, so every row blocks until the owner
    // has checked the calendar or Gmail and removed it by hand (docs/DEPLOY.md).
    table: "uncertain_external_writes",
    durable: true,
    sql: "SELECT id AS ref, kind || ' ' || target AS what, recorded_at AS at FROM uncertain_external_writes",
  },
  {
    // A stale claim is moved to 'failed' and the owner told it won't be resent
    // (scheduled_sends.ts runScheduledSendTick). A row still 'sending' has not been.
    table: "scheduled_sends",
    sql: "SELECT 'scheduled send ' || id AS ref, 'gmail send' AS what, claimed_at AS at FROM scheduled_sends WHERE status = 'sending'",
  },
  {
    // A stale step claim stops the sequence with stop_reason 'send_unconfirmed' and tells
    // the owner it won't be resent (sequence_rules.ts, sequence_runner.ts stopNotice); a
    // step found in Gmail becomes 'sent' (recoverSalesStepSent). Only that stop resolves a
    // step still 'sending'.
    table: "sales_sequence_steps",
    needs: ["sales_sequences"],
    sql: `SELECT 'sequence ' || s.sequence_id || ' step ' || s.step_no AS ref, 'gmail send' AS what, s.claimed_at AS at
          FROM sales_sequence_steps s
          WHERE s.status = 'sending' AND NOT EXISTS (
            SELECT 1 FROM sales_sequences q
            WHERE q.id = s.sequence_id AND q.status = 'stopped' AND q.stop_reason = 'send_unconfirmed')`,
    strictSql: "SELECT 'sequence ' || sequence_id || ' step ' || step_no AS ref, 'gmail send' AS what, claimed_at AS at FROM sales_sequence_steps WHERE status = 'sending'",
  },
  {
    // 'unconfirmed' is only ever set together with an "unknown, I won't try again, check
    // Sent/your calendar" answer, and the key blocks any retry (command_email.ts,
    // owner_meeting.ts markCommandSendUnconfirmed): resolved. 'sending' has no
    // reconciliation.
    table: "command_sends",
    sql: "SELECT 'command send ' || idem_key AS ref, 'gmail or calendar write' AS what, created_at AS at FROM command_sends WHERE status = 'sending'",
  },
  {
    // Written before a draft send and cleared once the delivery is recorded or Gmail
    // refused it (approvals.ts deliverGmailDraft, db.ts settleDraftDelivery). A row left
    // behind is resolved only if that draft's card was recorded as sent.
    table: "unconfirmed_draft_deliveries",
    needs: ["pending_actions"],
    sql: `SELECT 'draft ' || u.account || ':' || u.draft_id AS ref, 'gmail draft send' AS what, u.attempted_at AS at
          FROM unconfirmed_draft_deliveries u
          WHERE NOT EXISTS (
            SELECT 1 FROM pending_actions p
            WHERE p.draft_id = u.draft_id AND p.google_account = u.account AND p.status = 'sent')`,
    strictSql: "SELECT 'draft ' || account || ':' || draft_id AS ref, 'gmail draft send' AS what, attempted_at AS at FROM unconfirmed_draft_deliveries",
  },
];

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
  // heartbeat-line <file>: "<sha> <pid> <getUpdatesCompleted> <at> <startedAt>" ("-" when unknown).
  "heartbeat-line"(file) {
    const record = readJson(file);
    const field = (name) => {
      const value = record && typeof record === "object" ? record[name] : undefined;
      return value === undefined || value === null || value === "" ? "-" : String(value);
    };
    process.stdout.write(`${["sha", "pid", "getUpdatesCompleted", "at", "startedAt"].map(field).join(" ")}\n`);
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
  //   After Aadi has stopped: every unresolved external write (WRITE_CHECKS). Exit 1 if any.
  // check-writes <releaseDir> <db> before-stop <runningProcessStartIso|->
  //   While Aadi still runs, so a deploy refuses before stopping it: every durable
  //   record, plus claims older than the running process (so not its own work in flight).
  //   The full check still runs after the stop.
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
        // If a table the exclusion needs is missing, nothing is excluded.
        const base = (check.needs || []).every((name) => tableExists(db, name)) ? check.sql : (check.strictSql || check.sql);
        let rows;
        if (mode === "all" || check.durable) {
          rows = db.prepare(base).all();
        } else if (runningSince && runningSince !== "-") {
          rows = db.prepare(`SELECT * FROM (${base}) WHERE julianday(at) < julianday(?)`).all(runningSince);
        } else {
          rows = [];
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
