// Pending-draft integrity check (PR #71), read-only. docs/DEPLOY.md runs it before a deploy
// and again once the new release is stable.
//
// It opens Aadi's database read-only (query_only as well), so it changes nothing, takes no
// lock and is safe while Aadi runs. It reports:
// - the email-draft cards (`send_draft` rows of `pending_actions`) by status;
// - every pending draft;
// - the integrity findings below.
//
// Run it from a release folder, so better-sqlite3 resolves from that release:
//   cd ~/aadi/current && node - < pending-draft-check.cjs            (piped from the Mac)
//   node ~/aadi/current/scripts/pending-draft-check.cjs              (a release that has it)
// AADI_DB_PATH overrides the database path (default ~/aadi/shared/aadi.db).
//
// Exit 0: no integrity violation. Exit 2: at least one violation (listed). Anything else:
// the database could not be opened or read. Same-people groups and legacy superseded rows
// are reported for the owner's decision; they are not violations, and nothing is modified.
"use strict";
const path = require("node:path");
const Database = require("better-sqlite3");

const DB_PATH = process.env.AADI_DB_PATH || path.join(process.env.HOME || "", "aadi/shared/aadi.db");
const STALE_MS = 3 * 60 * 60 * 1000; // src/approvals.ts DRAFT_STALE_MS
const OPEN_SCHEDULE = ["held", "scheduled", "sending"];

const db = new Database(DB_PATH, { readonly: true, fileMustExist: true });
db.pragma("query_only = ON");

/** The same parsing as src/address_list.ts: an address in angle brackets wins over a display name. */
function addresses(header) {
  const found = new Set();
  const pattern = /(?:"([^"]+)"|([^,<>]+?))?\s*<([^>]+)>|([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})/gi;
  let match;
  while ((match = pattern.exec(header || "")) !== null) {
    const email = (match[3] || match[4] || "").trim().toLowerCase();
    if (email.includes("@")) found.add(email);
  }
  return [...found];
}

/** pending_actions timestamps are SQLite UTC ("YYYY-MM-DD HH:MM:SS") or ISO. */
function ms(value) {
  if (!value) return NaN;
  return Date.parse(value.includes("T") ? value : `${value.replace(" ", "T")}Z`);
}

const statusCounts = db.prepare(
  "SELECT status, COUNT(*) AS n FROM pending_actions WHERE type = 'send_draft' GROUP BY status ORDER BY status",
).all();

const pending = db.prepare(`
  SELECT id, google_account AS account, draft_id, COALESCE(live_to_header, to_header) AS to_header, cc_header, subject,
         telegram_message_id AS card, command_key, created_at, updated_at
    FROM pending_actions WHERE type = 'send_draft' AND status = 'pending' ORDER BY id`).all();

const now = Date.now();
const drafts = pending.map((row) => ({
  ...row,
  to: addresses(row.to_header),
  stale: now - ms(row.updated_at || row.created_at) > STALE_MS,
}));

const openSchedules = db.prepare(`
  SELECT id, status, json_extract(request, '$.draftId') AS draft_id, json_extract(request, '$.account') AS account, send_at
    FROM scheduled_sends
   WHERE status IN (${OPEN_SCHEDULE.map(() => "?").join(", ")}) AND json_extract(request, '$.draftId') IS NOT NULL`).all(...OPEN_SCHEDULE);

// Violations: states the code never creates.
const duplicatePending = db.prepare(`
  SELECT google_account AS account, draft_id, COUNT(*) AS rows, GROUP_CONCAT(id) AS ids
    FROM pending_actions WHERE type = 'send_draft' AND status = 'pending' AND draft_id IS NOT NULL
   GROUP BY google_account, draft_id HAVING COUNT(*) > 1`).all();
const pendingWithoutDraft = drafts.filter((row) => !row.draft_id).map((row) => row.id);
const closedWithOpenSchedule = openSchedules.flatMap((schedule) => {
  const latest = db.prepare(`
    SELECT id, status FROM pending_actions
     WHERE type = 'send_draft' AND draft_id = ? AND google_account = COALESCE(?, google_account)
     ORDER BY id DESC LIMIT 1`).get(schedule.draft_id, schedule.account);
  return latest && (latest.status === "superseded" || latest.status === "discarded")
    ? [{ schedule: schedule.id, schedule_status: schedule.status, send_at: schedule.send_at, draft_id: schedule.draft_id, card: latest.id, card_status: latest.status }]
    : [];
});

// For the owner: pending drafts that share a To address (in any mailbox). The old rule kept
// one of them; now each has its own card, and a text "send" of one waits for his tap.
const byAddress = new Map();
for (const row of drafts) {
  for (const email of row.to) byAddress.set(email, [...(byAddress.get(email) || []), row.id]);
}
const samePeople = [...byAddress.entries()]
  .filter(([, ids]) => ids.length > 1)
  .map(([email, ids]) => ({ address: email, pending_ids: ids }));

const legacySuperseded = db.prepare(`
  SELECT id, google_account AS account, draft_id, subject, updated_at
    FROM pending_actions WHERE type = 'send_draft' AND status = 'superseded' ORDER BY id`).all();

const violations = {
  duplicate_pending_rows_for_one_draft: duplicatePending,
  pending_rows_without_draft_id: pendingWithoutDraft,
  closed_draft_with_open_schedule: closedWithOpenSchedule,
};
const violationCount = Object.values(violations).reduce((sum, list) => sum + list.length, 0);

const report = {
  database: DB_PATH,
  checked_at: new Date().toISOString(),
  send_draft_status_counts: Object.fromEntries(statusCounts.map((row) => [row.status, row.n])),
  pending_drafts: drafts.map((row) => ({
    id: row.id, account: row.account, draft_id: row.draft_id, to: row.to_header, cc: row.cc_header || "",
    subject: row.subject, card: row.card, command: Boolean(row.command_key), created_at: row.created_at,
    updated_at: row.updated_at, stale: row.stale,
    open_schedules: openSchedules.filter((schedule) => schedule.draft_id === row.draft_id &&
      (!schedule.account || schedule.account === row.account)).map((schedule) => schedule.id),
  })),
  pending_without_card: drafts.filter((row) => row.card == null).map((row) => row.id),
  same_people_pending_groups: samePeople,
  legacy_superseded_rows: legacySuperseded,
  violations,
  result: violationCount === 0 ? "OK" : `ATTENTION: ${violationCount} violation(s)`,
};

console.log(JSON.stringify(report, null, 2));
db.close();
process.exit(violationCount === 0 ? 0 : 2);
