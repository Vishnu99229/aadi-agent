import { neverConnected } from "./telegram_transport.js";
import { GrammyError } from "grammy";
import { db } from "./db.js";
import { checkExecution } from "./execution_budget.js";

// Scheduled notices may be revisited by every scan. Remember the acknowledgement
// before applying it to the domain row. An interrupted attempt requires review.
export async function postScheduledNotice(key: string, post: () => Promise<{ message_id: number }>): Promise<{ message_id: number } | undefined> {
  checkExecution();
  const acquired = db.prepare(`INSERT INTO telegram_notices(identity) VALUES (?)
    ON CONFLICT(identity) DO UPDATE SET retry_at=NULL WHERE retry_at<=? AND message_id IS NULL`).run(key, Date.now()).changes;
  if (!acquired) {
    const row = db.prepare("SELECT message_id FROM telegram_notices WHERE identity=?").get(key) as { message_id: number | null };
    return row.message_id === null ? undefined : { message_id: row.message_id };
  }
  try {
    const result = await post();
    db.prepare("UPDATE telegram_notices SET message_id=? WHERE identity=?").run(result.message_id, key);
    return result;
  } catch (error) {
    if (neverConnected(error) || (error instanceof GrammyError && error.error_code === 429)) {
      const delay = error instanceof GrammyError ? (error.parameters.retry_after ?? 1) * 1000 : 1000;
      db.prepare("UPDATE telegram_notices SET retry_at=? WHERE identity=? AND message_id IS NULL").run(Date.now() + delay, key);
    }
    throw error;
  }
}
