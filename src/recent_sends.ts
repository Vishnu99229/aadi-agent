import { parseAddressList } from "./address_list.js";
import { recentSendsTo, type GoogleAccountId, type RecentSendAcknowledgements, type RecentSendRecord } from "./db.js";
import { RECENT_SEND_WINDOW_MS } from "./security/send_decision.js";
import { assertTestSeam } from "./test_seam.js";

let guardInTests = false;

/** Tests that send to one address many times a second turn the guard on only where
 *  they test it. Production (a real database) always has it on. */
export function setRecentSendGuardForTests(on: boolean): void {
  assertTestSeam("setRecentSendGuardForTests");
  guardInTests = on;
}

function guardOn(): boolean {
  return process.env.AADI_DB_PATH !== ":memory:" || guardInTests;
}

/** The To addresses of a header, lowercased. */
export function toAddresses(header: string | null | undefined): string[] {
  return [...new Set(parseAddressList(header ?? "").map((mailbox) => mailbox.email.toLowerCase()))];
}

/** A Gmail draft ID is only unique within its mailbox. */
export function draftRecentSendWarningKey(account: GoogleAccountId, draftId: string): string {
  return JSON.stringify(["draft", account, draftId]);
}

/**
 * Show a warning if any recent delivery was missing from the approval he acted on.
 * The warning records the full current set so a fresh approval can cover it.
 */
export function recentSendsFor(
  to: readonly string[],
  acknowledged: RecentSendAcknowledgements = new Map(),
  now = new Date(),
): RecentSendRecord[] {
  if (!guardOn()) return [];
  const since = new Date(now.getTime() - RECENT_SEND_WINDOW_MS).toISOString();
  return recentSendsTo(to, since).filter((send) => {
    const shown = acknowledged.get(send.email);
    return !shown || send.deliveryIds.some((id) => !shown.includes(id));
  });
}

/** Only edit a card in place if its Send button keeps the same warning evidence. */
export function sameRecentSendWarnings(warnings: readonly RecentSendRecord[], shown: RecentSendAcknowledgements): boolean {
  return warnings.length === shown.size && warnings.every((warning) => {
    const ids = shown.get(warning.email);
    return ids !== undefined && ids.length === warning.deliveryIds.length && warning.deliveryIds.every((id) => ids.includes(id));
  });
}
