import type Database from "better-sqlite3";

/** The settings row that says whose database this is. The owner's own has none. */
const CUSTOMER_KEY = "customer_id";

/**
 * Checked before any migration runs: a customer's Aadi only ever opens that customer's database,
 * and the owner's never opens a customer's. A new, empty database becomes the customer's here.
 * The owner's database is only read.
 */
export function assertDatabaseOwner(handle: Database.Database, customerId: string | undefined): void {
  const tables = new Set(
    handle.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[],
  );
  const held = tables.has("settings")
    ? (handle.prepare("SELECT value FROM settings WHERE key = ?").pluck().get(CUSTOMER_KEY) as string | undefined)
    : undefined;
  if (customerId === undefined) {
    if (held !== undefined) throw new Error("This database belongs to a customer, and AADI_CUSTOMER_ID is not set. Nothing was changed.");
    return;
  }
  if (held === customerId) return;
  if (held !== undefined || tables.size > 0) {
    throw new Error(`This database is not customer ${customerId}'s. Nothing was changed.`);
  }
  handle.transaction(() => {
    handle.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    handle.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(CUSTOMER_KEY, customerId);
  })();
}
