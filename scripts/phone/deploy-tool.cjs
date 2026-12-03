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

function tableCounts(db) {
  const counts = {};
  for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
    counts[row.name] = db.prepare(`SELECT COUNT(*) AS n FROM "${row.name.replace(/"/g, '""')}"`).get().n;
  }
  return counts;
}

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

const STATES = ["started", "built", "quiesced", "backed-up", "switched", "ready", "stable", "failed"];

const commands = {
  // state-new <file> <kind> <sha> [key=value...]: a new deploy record (state "started").
  // last_stable is the one record of the rollback target: the last release that passed
  // readiness and stability (state-set stable writes it). Every new attempt carries it
  // unchanged, so a failed, interrupted or unfinished attempt never replaces it. A record
  // written before last_stable named its own release takes its sha when it reached stable.
  "state-new"(file, kind, sha, ...rest) {
    const at = new Date().toISOString();
    const before = readJson(file) || {};
    const lastStable = before.state === "stable" ? before.sha : before.last_stable;
    const record = { kind, sha, state: "started", stages: { started: at }, ...(lastStable ? { last_stable: lastStable } : {}), ...pairs(rest), updated_at: at };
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
    // Only a release that passed readiness and stability is written as stable: it is now
    // the last stable release, the target a later deploy makes previous.
    if (state === "stable" && record.sha) {
      record.last_stable = record.sha;
    }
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
    for (const key of ["replaced", "last_stable", "backup", "unresolved_writes", "reason", "log", "release"]) {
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
  // heartbeat-line <file>: "<sha> <pid> <getUpdatesCompleted> <at>" ("-" when unknown).
  "heartbeat-line"(file) {
    const record = readJson(file);
    const field = (name) => {
      const value = record && typeof record === "object" ? record[name] : undefined;
      return value === undefined || value === null || value === "" ? "-" : String(value);
    };
    process.stdout.write(`${["sha", "pid", "getUpdatesCompleted", "at"].map(field).join(" ")}\n`);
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
  // old-aadi <dir> <selfPid>: every live process running in dir or naming a path in it (the
  // migration: the old layout and its restart loop; the deploy: a tools folder still in
  // use), one "<pid> (<state>) <args>" per line. The calling script's own process tree is
  // never counted. Zombies are not processes.
  "old-aadi"(oldDir, selfPid) {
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
    // The restart loop's shell runs in oldDir once it has changed into it, as npm and node do.
    const given = String(oldDir).endsWith("/") ? String(oldDir).slice(0, -1) : String(oldDir);
    const inOld = (proc) => proc.cwd === old || proc.cwd.startsWith(`${old}/`) || proc.args.includes(`${old}/`) || proc.args.includes(`${given}/`);
    const found = [...all.values()].filter((proc) => !self.has(proc.pid) && inOld(proc));
    process.stdout.write(found.map((proc) => `${proc.pid} (${proc.state}) ${proc.args.slice(0, 120) || "?"}\n`).join(""));
  },
  // shutdown-report <file> <pid>: exit 0 when this PID's report shows it drained and had
  // no external write in flight at exit: the only thing a stop must prove. Writes whose
  // outcome stayed unknown are history, not a reason to refuse: they are counted here,
  // the full report is kept with the backups, and the release check reports them.
  "shutdown-report"(file, pid) {
    const report = readJson(file);
    if (!report) {
      fail(`No shutdown report at ${file}.`);
    }
    if (String(report.pid) !== String(pid)) {
      fail(`The shutdown report is for pid ${report.pid}, not ${pid}.`);
    }
    const count = (list) => (Array.isArray(list) ? list.length : 0);
    const summary = {
      pid: report.pid,
      writesInFlightAtExit: report.writesInFlightAtExit,
      uncertainRecorded: count(report.uncertainPersisted),
      uncertainNotRecorded: count(report.uncertainNotPersisted),
      recordFailures: count(report.persistenceFailures),
      clean: report.clean === true,
    };
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    if (report.writesInFlightAtExit !== 0) {
      process.exit(1);
    }
  },
  // copy-db <releaseDir> <src> <dest>: the migration's DB move. Backup API copy,
  // integrity_check, and the same row count in every table, or exit 1. A process that
  // stopped mid-transaction (the old Aadi cannot drain) can leave a hot journal: SQLite's
  // own recovery runs first, as the old Aadi's next start would, restoring the last
  // committed state.
  async "copy-db"(releaseDir, src, dest) {
    if (fs.existsSync(dest)) {
      fail(`Refusing to overwrite ${dest}.`);
    }
    const Database = sqlite(releaseDir);
    if (fs.existsSync(`${src}-journal`)) {
      const recover = new Database(src, { fileMustExist: true, timeout: 10000 });
      try {
        recover.prepare("SELECT COUNT(*) AS n FROM sqlite_master").get();
      } finally {
        recover.close();
      }
    }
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
};

const [command, ...args] = process.argv.slice(2);
const run = commands[command];
if (!run) {
  fail(`Usage: deploy-tool.cjs <${Object.keys(commands).join("|")}> ...`, 64);
}
Promise.resolve(run(...args)).catch((error) => fail(error && error.message ? error.message : String(error)));
