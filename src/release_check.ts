import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  claimCommandSend,
  claimDraftDelivery,
  claimLeadCall,
  claimSalesStepSending,
  claimScheduledSend,
  db,
  listDueScheduledSends,
  listUncertainExternalWrites,
} from "./db.js";

/**
 * Historical uncertainty, checked by the release about to run on it (docs/DEPLOY.md).
 *
 * A deploy, a rollback and the migration run this with the release they are about to
 * start, on a throwaway copy of the stopped Aadi's database:
 *   AADI_DB_PATH=<copy> node <release>/dist/release_check.js
 * Opening the copy runs that release's own schema check and migrations. Every external
 * write whose outcome is unknown is then listed, and the release's own claim functions,
 * the ones its senders take before Gmail, are asked whether each one could run again.
 * Every answer is rolled back on its own, so no answer hides another and the check
 * changes nothing.
 *
 * Unresolved writes do not stop a deploy: they stay in the database, are reported, and
 * are never retried. A deploy stops only when this release would run one again, or when
 * it cannot open the database at all.
 * Exit 0: every unresolved write is kept and refused. Exit 3: at least one is not.
 * Anything else: the database could not be opened or read.
 */

export interface UnresolvedWrite {
  table: string;
  ref: string;
  at: string | null;
  /** What stops this release from doing it again. Empty: nothing does. */
  refusedBy: string;
}

export interface ReleaseCheck {
  unresolved: UnresolvedWrite[];
  /** Unresolved writes this release would run again. */
  unprotected: UnresolvedWrite[];
}

export const UNPROTECTED_EXIT = 3;

const FAR_FUTURE = "9999-12-31T23:59:59.999Z";

class RollBack extends Error {}

/** Runs fn in a transaction (a savepoint when nested) that is always rolled back: each
 *  answer is taken on the state as found, and nothing is changed. */
function probe<T>(fn: () => T): T {
  let value: T | undefined;
  try {
    db.transaction(() => {
      value = fn();
      throw new RollBack();
    })();
  } catch (error) {
    if (!(error instanceof RollBack)) {
      throw error;
    }
  }
  return value as T;
}

function draftOf(request: string): { draftId: string; account: string } | undefined {
  try {
    const parsed = JSON.parse(request) as { draftId?: unknown; account?: unknown };
    return typeof parsed.draftId === "string" && typeof parsed.account === "string"
      ? { draftId: parsed.draftId, account: parsed.account }
      : undefined;
  } catch {
    return undefined;
  }
}

function collect(nowIso: string): UnresolvedWrite[] {
  const found: UnresolvedWrite[] = [];

  // Written only by a graceful shutdown, for a write still unresolved at its cap. A
  // record, never a job: nothing in Aadi reads it to run anything.
  for (const row of listUncertainExternalWrites()) {
    found.push({
      table: "uncertain_external_writes",
      ref: `${row.id} ${row.kind} ${row.target}`,
      at: row.recorded_at,
      refusedBy: "kept as a record; nothing in Aadi runs a recorded write",
    });
  }

  // 'sending': claimed, outcome unknown. 'failed' with its claim kept: the outcome stayed
  // unknown. Picked up only from 'scheduled', and claimed only from 'scheduled' or 'held'.
  // A draft-bound one is also asked as his tap would ask, for any route to that draft: no
  // other schedule and no tap may deliver it while its first delivery is unresolved.
  const due = new Set(listDueScheduledSends(FAR_FUTURE, Number.MAX_SAFE_INTEGER).map((row) => row.id));
  const schedules = db
    .prepare("SELECT id, status, claimed_at, request FROM scheduled_sends WHERE status = 'sending' OR (status = 'failed' AND claimed_at IS NOT NULL)")
    .all() as Array<{ id: number; status: string; claimed_at: string | null; request: string }>;
  for (const row of schedules) {
    const draft = draftOf(row.request);
    const draftState = draft === undefined ? undefined : probe(() => claimDraftDelivery(draft.draftId, draft.account, nowIso).state);
    const reruns = due.has(row.id) ||
      probe(() => claimScheduledSend(row.id, nowIso, row.request)) ||
      draftState === "claimed" || draftState === "none";
    found.push({
      table: "scheduled_sends",
      ref: `scheduled send ${row.id} (${row.status})`,
      at: row.claimed_at,
      refusedBy: reruns ? "" : "never due again, and its claim cannot be taken again",
    });
  }

  // A step is claimed only from 'planned'; one left 'sending' is never picked up again.
  const steps = db
    .prepare(`SELECT s.sequence_id, s.step_no, s.claimed_at, COALESCE(q.revision, 0) AS revision
      FROM sales_sequence_steps s LEFT JOIN sales_sequences q ON q.id = s.sequence_id WHERE s.status = 'sending'`)
    .all() as Array<{ sequence_id: number; step_no: number; claimed_at: string | null; revision: number }>;
  for (const row of steps) {
    found.push({
      table: "sales_sequence_steps",
      ref: `sequence ${row.sequence_id} step ${row.step_no}`,
      at: row.claimed_at,
      // With the sequence's own revision, as a send would pass it: still refused.
      refusedBy: probe(() => claimSalesStepSending(row.sequence_id, row.step_no, nowIso, row.revision)) ? "" : "its step claim cannot be taken again",
    });
  }

  // The command's unique key is taken before Gmail or Calendar; it stays taken. A card
  // command's claim with no card yet: the stop cut off its draft's creation, so Gmail may
  // have the draft (Aadi marks it unconfirmed when it next starts).
  const commands = db
    .prepare(`SELECT idem_key, status, account, thread_id, created_at FROM command_sends c
      WHERE status IN ('sending', 'unconfirmed')
         OR (status = 'awaiting_approval' AND NOT EXISTS (SELECT 1 FROM pending_actions p WHERE p.command_key = c.idem_key))`)
    .all() as Array<{ idem_key: string; status: string; account: string; thread_id: string | null; created_at: string }>;
  for (const row of commands) {
    const reruns = probe(() => claimCommandSend({ key: row.idem_key, account: row.account, threadId: row.thread_id }));
    found.push({
      table: "command_sends",
      ref: `command send ${row.idem_key} (${row.status})`,
      at: row.created_at,
      refusedBy: reruns ? "" : "its command key cannot be taken again",
    });
  }

  // Written before a draft send. Every way that draft can go out (his tap, the
  // scheduled worker) takes claimDraftDelivery first, which refuses while this is here.
  const drafts = db
    .prepare("SELECT account, draft_id, attempted_at FROM unconfirmed_draft_deliveries")
    .all() as Array<{ account: string; draft_id: string; attempted_at: string }>;
  for (const row of drafts) {
    const state = probe(() => claimDraftDelivery(row.draft_id, row.account, nowIso).state);
    found.push({
      table: "unconfirmed_draft_deliveries",
      ref: `draft ${row.account}:${row.draft_id}`,
      at: row.attempted_at,
      refusedBy: state === "claimed" || state === "none" ? "" : `the draft's delivery claim answers ${state}`,
    });
  }

  // The calling service returns no id, so an attempt without a clear answer stays open. The
  // claim is taken only by an approved card that has not called yet, never by such a row.
  const calls = db
    .prepare("SELECT id, status, requested_at FROM lead_calls WHERE status IN ('requested', 'unconfirmed')")
    .all() as Array<{ id: number; status: string; requested_at: string | null }>;
  for (const row of calls) {
    found.push({
      table: "lead_calls",
      ref: `lead call ${row.id} (${row.status})`,
      at: row.requested_at,
      refusedBy: probe(() => claimLeadCall(row.id, nowIso)) === "claimed" ? "" : "its claim cannot be taken again; no other call to that lead can start until he reports whether it rang",
    });
  }
  return found;
}

/** Every unresolved external write, and whether this release would run any again. Changes nothing. */
export function checkUnresolvedWrites(now: Date = new Date()): ReleaseCheck {
  const unresolved = probe(() => collect(now.toISOString()));
  return { unresolved, unprotected: unresolved.filter((write) => !write.refusedBy) };
}

function runningAsScript(): boolean {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]!) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (runningAsScript()) {
  const result = checkUnresolvedWrites();
  const byTable: Record<string, number> = {};
  for (const write of result.unresolved) {
    byTable[write.table] = (byTable[write.table] ?? 0) + 1;
  }
  process.stdout.write(`${JSON.stringify({ unresolved: result.unresolved.length, byTable, unprotected: result.unprotected, writes: result.unresolved.slice(0, 20) })}\n`);
  process.exit(result.unprotected.length > 0 ? UNPROTECTED_EXIT : 0);
}
