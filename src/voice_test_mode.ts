import { config } from "./config.js";
import { connectedMailboxes } from "./contacts.js";
import { getVoiceApproval } from "./db.js";

/**
 * The test of approvals on a call, while BotCompose's history can't show what he really heard
 * (VOICE_APPROVAL_TEST_UNTIL). It says nothing about that history: every approval given in it is
 * recorded as one whose playback was not verified, and it covers only what does no harm if he
 * approved it by mistake: an email to his own mailboxes, an event with nobody invited, and a call
 * to a lead on the test list, which is the only kind there is (voice_calls.ts).
 *
 * The limits are checked when an action is proposed, and again by what carries it out, right
 * before it does.
 */
export function voiceTestOpen(): boolean {
  return config.voiceCallerRestrictionConfirmed && config.voiceApprovalTestUntil !== undefined && Date.now() < config.voiceApprovalTestUntil;
}

/** In the details of an approval given in the test. */
export const TEST_MARK = { playback: "not verified" } as const;

function givenInTest(approvalId: number): boolean {
  const details = JSON.parse(getVoiceApproval(approvalId)?.details ?? "{}") as { playback?: unknown };
  return details.playback === TEST_MARK.playback;
}

const TEST_OVER = "the test of approvals on calls has ended";

/** Why an approval from the test can't be used now. Synchronous, for the last moment before a write. */
export function testOver(approvalId: number): string | undefined {
  return givenInTest(approvalId) && !voiceTestOpen() ? TEST_OVER : undefined;
}

/** Whether an email goes to Vishnu alone, at mailboxes connected here. */
export async function onlyHimself(recipients: readonly string[]): Promise<boolean> {
  const own = await connectedMailboxes();
  return recipients.length > 0 && recipients.every((email) => own.has(email.trim().toLowerCase()));
}

/** The same for an email about to go out: who it goes to now, then the time, last. */
export async function emailOutsideTest(approvalId: number, recipients: readonly string[]): Promise<string | undefined> {
  if (givenInTest(approvalId) && !await onlyHimself(recipients)) return "in the test, only you can be on it";
  return testOver(approvalId);
}

/** And for an event about to be made. It has no attendees at all, not even his own addresses. */
export function eventOutsideTest(approvalId: number, attendees: readonly string[]): string | undefined {
  if (givenInTest(approvalId) && attendees.length > 0) return "in the test, nobody can be invited, not even you";
  return testOver(approvalId);
}
