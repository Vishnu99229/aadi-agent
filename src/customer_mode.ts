import { createHash } from "node:crypto";
import { CUSTOMER } from "./profile.js";

/**
 * What differs in a customer's Aadi (docs/CUSTOMER_PROFILE.md). In the owner's own every value
 * here leaves things as they are.
 */

/** Builds, model settings, costs and the providers' state are the owner's to see and change. */
export const OWNER_TOOLS_OFFERED = CUSTOMER === undefined;

/** A customer connects one Google account, the one their profile calls work. */
export const ONE_MAILBOX = CUSTOMER !== undefined;

/** A text for two mailboxes, or the one for a single mailbox. */
export function byMailboxes(two: string, one: string): string {
  return ONE_MAILBOX ? one : two;
}

const SPREAD_MS = 5 * 60_000;

/**
 * How much later than its time a job runs. Many customers' processes share a server, and one
 * restart starts them together: without this they would all ask Google and the models at the
 * same moment. It is fixed per customer and job, and shorter than the job's interval.
 */
export function jobOffsetMs(job: string, intervalMs = SPREAD_MS, customer = CUSTOMER): number {
  if (customer === undefined) return 0;
  const number = createHash("sha256").update(`${customer}:${job}`).digest().readUInt32BE(0);
  return number % Math.max(1, Math.min(SPREAD_MS, intervalMs));
}
