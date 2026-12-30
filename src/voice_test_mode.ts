import { config } from "./config.js";
import { getVoiceApproval } from "./db.js";

/**
 * What is known about an approval given while BotCompose's history can't show what he really heard.
 * It keeps the whole of an answer he talked over, so every such approval is recorded as one whose
 * playback was not verified, whatever it was for. Nothing here ever says that it was.
 *
 * Emails and calls to leads can be approved that way at any time. A new event only in a test
 * (VOICE_APPROVAL_TEST_UNTIL), with nobody invited: checked when it is proposed, and again right
 * before it is created.
 */
export const UNVERIFIED = { playback: "not verified" } as const;

export function voiceTestOpen(): boolean {
  return config.voiceCallerRestrictionConfirmed && config.voiceApprovalTestUntil !== undefined && Date.now() < config.voiceApprovalTestUntil;
}

function unverified(approvalId: number): boolean {
  const details = JSON.parse(getVoiceApproval(approvalId)?.details ?? "{}") as { playback?: unknown };
  return details.playback === UNVERIFIED.playback;
}

/** Why an event approved in the test can't be created now. Synchronous, for the last moment before
 *  the write. It has no attendees at all, not even his own addresses. */
export function eventOutsideTest(approvalId: number, attendees: readonly string[]): string | undefined {
  if (!unverified(approvalId)) return undefined;
  if (attendees.length > 0) return "in the test, nobody can be invited, not even you";
  return voiceTestOpen() ? undefined : "the test of approving events on calls has ended";
}
