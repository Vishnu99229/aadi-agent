// Manual bill-scan run: real Gmail + background LLM, in-memory DB, no Telegram sends.
// Usage: npm run bill-scan:manual [-- <start, ISO time>]
// With a start it reads the mail since then, as a catch-up would. Prints the messages it would send.
import type { Api } from "grammy";

// Checked before anything that opens the database is imported.
if (process.env.AADI_DB_PATH?.trim() !== ":memory:") {
  throw new Error("This needs AADI_DB_PATH=:memory:, as npm run bill-scan:manual sets it.");
}
const start = process.argv[2];
if (start && !Number.isFinite(Date.parse(start))) {
  throw new Error("The start must be an ISO time, such as 2026-01-31T03:30:00Z.");
}

const { BILL_SCAN_FROM_KEY, runBillScan } = await import("../src/bills.ts");
const { setSetting } = await import("../src/db.ts");
if (start) {
  setSetting(BILL_SCAN_FROM_KEY, new Date(start).toISOString());
}

let sent = 0;
const fakeApi = {
  async sendMessage(_chat: unknown, text: string) {
    console.log(`[fake telegram] would send:\n${text}\n`);
    sent += 1;
    return { message_id: sent };
  },
} as unknown as Api;

try {
  await runBillScan(fakeApi);
  console.log("Manual bill scan: ok");
} catch (error) {
  console.error("Manual bill scan: failed");
  console.error(error);
  process.exitCode = 1;
}
