/**
 * B06: command claims through a release upgrade, a rollback and a restart, on a real
 * database file opened by each release the way the phone opens it.
 *
 * Covered:
 * - the migration widens command_sends' status CHECK and keeps every row, id and key;
 * - it reclassifies a claim an older release left in 'sending' only from its card's own
 *   record: a discarded card's command becomes not_sent, a pending card's awaits
 *   approval, a sent card's is sent. Anything whose email may have gone out (a delivery
 *   attempt unresolved, a direct send with no card) is left exactly as it was;
 * - the migration runs once: opening the database again changes nothing;
 * - an older release still works on the migrated table (rollback): its claim, its
 *   "sent" update and its release-check query, and every key stays taken;
 * - Aadi's startup reconciliation: a direct send still 'sending' was cut off by the
 *   restart, so it becomes unconfirmed and is reported for a notice (never retried);
 *   claims an older release wrote meanwhile are brought in line with their cards;
 *   a second start changes nothing and reports nothing;
 * - the release check stops reporting closed or waiting cards as unresolved writes and
 *   keeps reporting every genuinely uncertain one.
 * Nothing leaves the machine.
 */
import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failures = 0;
function check(condition: boolean, message: string): void {
  if (condition) {
    console.log(`  ok: ${message}`);
  } else {
    failures += 1;
    console.error(`  FAIL: ${message}`);
  }
}

const dir = mkdtempSync(join(tmpdir(), "aadi-claims-"));
const file = join(dir, "aadi.db");

/** One release process on the file: migrations on open, then the mode's work. */
function release(mode: "open" | "startup" | "check"): { moved: Array<{ key: string; from: string; status: string; to: string | null; cutOff?: "send" | "draft" }>; unresolved: string[]; log: string } {
  const out = execFileSync(process.execPath, ["--import", "tsx", "scripts/fixtures/command-claims-db.ts", mode], {
    env: { ...process.env, AADI_DB_PATH: file, DOTENV_CONFIG_PATH: "scripts/fixtures/test.env" },
    encoding: "utf8",
  });
  const lines = out.trim().split("\n");
  return { ...JSON.parse(lines.at(-1)!), log: out };
}

function open(): Database.Database {
  return new Database(file, { fileMustExist: true });
}

function statusOf(key: string): string | undefined {
  const handle = open();
  try {
    return (handle.prepare("SELECT status FROM command_sends WHERE idem_key = ?").get(key) as { status: string } | undefined)?.status;
  } finally {
    handle.close();
  }
}

try {
  console.log("- a database an older release wrote");
  release("open");
  const handle = open();
  // command_sends as every release before this one created it.
  const current = (handle.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'command_sends'").get() as { sql: string }).sql;
  const legacy = current.replace(", 'awaiting_approval', 'not_sent'", "");
  check(legacy !== current && !legacy.includes("not_sent"), "the legacy CHECK has only sending, sent and unconfirmed");
  handle.exec(`
    ${legacy.replace(/^CREATE TABLE\s+command_sends/i, "CREATE TABLE command_sends_legacy")};
    DROP TABLE command_sends;
    ALTER TABLE command_sends_legacy RENAME TO command_sends;
  `);
  const card = handle.prepare(
    `INSERT INTO pending_actions (type, draft_id, google_account, status, telegram_message_id, command_key, to_header, subject, sent_message_id, sent_at)
     VALUES ('send_draft', ?, 'personal', ?, ?, ?, ?, 'Hello', ?, ?)`,
  );
  const claim = handle.prepare("INSERT INTO command_sends (idem_key, status, account, thread_id, to_header) VALUES (?, ?, 'personal', NULL, ?)");
  // Older releases claimed a card's command in 'sending' and never settled it unless sent.
  card.run("d-discarded", "discarded", 101, "msg:1:101:a@x.test", "a@x.test", null, null);
  claim.run("msg:1:101:a@x.test", "sending", null);
  card.run("d-pending", "pending", 102, "msg:1:102:b@x.test", "b@x.test", null, null);
  claim.run("msg:1:102:b@x.test", "sending", null);
  card.run("d-sent", "sent", 103, "msg:1:103:c@x.test", "c@x.test", "m-sent", "2026-12-01 10:00:00");
  claim.run("msg:1:103:c@x.test", "sending", null);
  // A discarded card whose tap reached Gmail with no answer: it may have gone out.
  card.run("d-tapped", "discarded", 104, "msg:1:104:d@x.test", "d@x.test", null, null);
  claim.run("msg:1:104:d@x.test", "sending", null);
  handle.prepare("INSERT INTO unconfirmed_draft_deliveries (account, draft_id) VALUES ('personal', 'd-tapped')").run();
  // A replaced card whose schedule was sending it.
  card.run("d-scheduled", "superseded", 105, "msg:1:105:e@x.test", "e@x.test", null, null);
  claim.run("msg:1:105:e@x.test", "sending", null);
  const task = handle.prepare("INSERT INTO tasks (text, tag) VALUES ('Email e', 'personal')").run().lastInsertRowid;
  handle.prepare(
    `INSERT INTO scheduled_sends (idem_key, status, send_at, task_id, item_text, request, confirm_chat, confirm_message, claimed_at)
     VALUES ('sched-e', 'sending', '2026-12-01T10:00:00Z', ?, 'Email e', ?, 1, 105, '2026-12-01T10:00:00Z')`,
  ).run(task, JSON.stringify({ draftId: "d-scheduled", account: "personal" }));
  // A direct send cut off mid-call, an unconfirmed one and a sent one: no cards.
  claim.run("msg:1:106:f@x.test", "sending", "f@x.test");
  claim.run("msg:1:107:g@x.test", "unconfirmed", "g@x.test");
  claim.run("msg:1:108:h@x.test", "sent", "h@x.test");
  const before = handle.prepare("SELECT id, idem_key FROM command_sends ORDER BY id").all() as Array<{ id: number; idem_key: string }>;
  handle.close();

  console.log("- this release opens it: the migration");
  const first = release("open");
  check(first.log.includes("command_sends: approval states added; 3 claim(s) reclassified"), `the migration ran once and reclassified 3 (${first.log.trim().split("\n")[0]})`);
  const migrated = open();
  const after = migrated.prepare("SELECT id, idem_key FROM command_sends ORDER BY id").all() as Array<{ id: number; idem_key: string }>;
  const schema = (migrated.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'command_sends'").get() as { sql: string }).sql;
  migrated.close();
  check(JSON.stringify(after) === JSON.stringify(before), "every row, id and key is kept");
  check(schema.includes("'awaiting_approval'") && schema.includes("'not_sent'"), "the CHECK has the approval states");
  check(statusOf("msg:1:101:a@x.test") === "not_sent", `a discarded card's command is not_sent: ${statusOf("msg:1:101:a@x.test")}`);
  check(statusOf("msg:1:102:b@x.test") === "awaiting_approval", `a pending card's command awaits approval: ${statusOf("msg:1:102:b@x.test")}`);
  check(statusOf("msg:1:103:c@x.test") === "sent", `a sent card's command is sent: ${statusOf("msg:1:103:c@x.test")}`);
  const sentRow = (() => {
    const db = open();
    try {
      return db.prepare("SELECT sent_message_id, sent_at FROM command_sends WHERE idem_key = 'msg:1:103:c@x.test'").get() as { sent_message_id: string; sent_at: string };
    } finally {
      db.close();
    }
  })();
  check(sentRow.sent_message_id === "m-sent" && sentRow.sent_at === "2026-12-01 10:00:00", "with the card's own delivery record");
  for (const key of ["msg:1:104:d@x.test", "msg:1:105:e@x.test", "msg:1:106:f@x.test"]) {
    check(statusOf(key) === "sending", `left as it was, its email may have gone out: ${key} ${statusOf(key)}`);
  }
  check(statusOf("msg:1:107:g@x.test") === "unconfirmed" && statusOf("msg:1:108:h@x.test") === "sent", "unconfirmed and sent claims are untouched");

  console.log("- opened again: nothing changes");
  const second = release("open");
  check(!second.log.includes("approval states added"), "the migration does not run twice");
  check(statusOf("msg:1:101:a@x.test") === "not_sent" && statusOf("msg:1:106:f@x.test") === "sending", "and no claim moves");

  // This release's own claim for a card command, cut off while Gmail made its draft.
  {
    const db = open();
    db.prepare("INSERT INTO command_sends (idem_key, status, account, thread_id) VALUES ('msg:1:110:j@x.test', 'awaiting_approval', 'work', NULL)").run();
    db.close();
  }

  console.log("- the release check");
  const checked = release("check");
  const reported = (key: string) => checked.unresolved.some((ref) => ref.includes(key));
  check(!reported("msg:1:101:") && !reported("msg:1:102:") && !reported("msg:1:103:"), `closed, waiting and sent cards are not unresolved writes: ${JSON.stringify(checked.unresolved)}`);
  check(["msg:1:104:", "msg:1:105:", "msg:1:106:", "msg:1:107:"].every(reported), "every genuinely uncertain one is still reported");
  check(reported("msg:1:110:"), "and a card command whose draft creation was cut off (no card), since Gmail may have the draft");

  console.log("- an older release runs on the migrated table (rollback)");
  const old = open();
  const oldClaim = old.prepare("INSERT OR IGNORE INTO command_sends (idem_key, status, account, thread_id, to_header) VALUES (?, 'sending', ?, ?, ?)");
  check(oldClaim.run("msg:1:101:a@x.test", "personal", null, null).changes === 0, "a settled command's key still can't be taken again");
  check(oldClaim.run("msg:1:102:b@x.test", "personal", null, null).changes === 0, "nor a waiting one's");
  // The older release posts a card for a new command and the card is discarded: its
  // claim stays 'sending', as before.
  old.prepare(
    `INSERT INTO pending_actions (type, draft_id, google_account, status, telegram_message_id, command_key, to_header)
     VALUES ('send_draft', 'd-old', 'personal', 'discarded', 109, 'msg:1:109:i@x.test', 'i@x.test')`,
  ).run();
  check(oldClaim.run("msg:1:109:i@x.test", "personal", null, null).changes === 1, "its own claim still works");
  // The older release sends the waiting card: its "sent" update only knows 'sending'.
  old.prepare("UPDATE pending_actions SET status = 'sent', sent_message_id = 'm-b', sent_at = '2026-12-04 09:00:00' WHERE draft_id = 'd-pending'").run();
  check(old.prepare("UPDATE command_sends SET status = 'sent', sent_message_id = ?, sent_at = CURRENT_TIMESTAMP WHERE idem_key = ? AND status = 'sending'")
    .run("m-b", "msg:1:102:b@x.test").changes === 0, "its sent update leaves a waiting claim as it was");
  const oldCheck = old.prepare("SELECT idem_key FROM command_sends WHERE status IN ('sending', 'unconfirmed')").all() as Array<{ idem_key: string }>;
  check(!oldCheck.some((row) => row.idem_key === "msg:1:101:a@x.test" || row.idem_key === "msg:1:102:b@x.test"), "its release-check query reads the migrated rows");
  old.close();

  console.log("- Aadi starts: the startup reconciliation");
  const started = release("startup");
  const movedTo = (key: string) => started.moved.find((item) => item.key === key)?.status;
  check(statusOf("msg:1:109:i@x.test") === "not_sent" && movedTo("msg:1:109:i@x.test") === "not_sent", "the older release's discarded card's command is not_sent");
  check(statusOf("msg:1:102:b@x.test") === "sent", `the card the older release sent records its command as sent: ${statusOf("msg:1:102:b@x.test")}`);
  check(statusOf("msg:1:106:f@x.test") === "unconfirmed", `a direct send cut off by the restart is unconfirmed: ${statusOf("msg:1:106:f@x.test")}`);
  check(statusOf("msg:1:104:d@x.test") === "unconfirmed" && statusOf("msg:1:105:e@x.test") === "unconfirmed",
    "a card whose delivery attempt is unresolved makes its command unconfirmed");
  check(statusOf("msg:1:110:j@x.test") === "unconfirmed", `a card command whose card was never saved is unconfirmed: ${statusOf("msg:1:110:j@x.test")}`);
  const notices = started.moved.filter((item) => item.cutOff);
  const send = notices.find((item) => item.key === "msg:1:106:f@x.test");
  const draft = notices.find((item) => item.key === "msg:1:110:j@x.test");
  check(notices.length === 2 && send?.cutOff === "send" && send.to === "f@x.test" && draft?.cutOff === "draft",
    `only what the stop cut off is reported for his notice: the direct send with its recipient, and the draft (a card's tap was reported when it ended): ${JSON.stringify(notices)}`);
  check(statusOf("msg:1:107:g@x.test") === "unconfirmed" && statusOf("msg:1:108:h@x.test") === "sent", "settled claims are untouched");
  const again = release("startup");
  check(again.moved.length === 0, `a second start changes nothing and reports nothing: ${JSON.stringify(again.moved)}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`${failures} command claim check(s) failed.`);
  process.exit(1);
}
console.log("Command claim checks passed.");
process.exit(0);
