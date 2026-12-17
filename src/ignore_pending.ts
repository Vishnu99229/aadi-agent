import { declined } from "./receipt.js";
import { deleteSetting, getSetting, setSetting } from "./db.js";
import {
  applyIgnore,
  confirmationForIgnore,
  ignoreInputCovers,
  type IgnoreCandidate,
} from "./ignore.js";

/**
 * Aadi's own latest "which one should I ignore?" question, and the exact list it
 * showed. It reaches the model as state on his next turn (pendingIgnoreContext); the
 * model reads whether and how his message answers it and passes the chosen numbers to
 * ignore_item, which checks them against this list. The question binds once: his next
 * turn uses it up whatever it says, unless that turn asked again, and it expires.
 */
export const PENDING_IGNORE_TTL_MS = 30 * 60_000;

interface PendingIgnoreQuestion {
  askedAt: number;
  expiresAt: number;
  /** His words that led to the question, kept for the rule's audit trail. */
  instruction: string;
  candidates: IgnoreCandidate[];
}

const key = (chatId: number) => `ignore_pending_question:${chatId}`;

/** Saves the question Aadi is about to ask. A newer question replaces an older one. */
export function savePendingIgnoreQuestion(chatId: number, instruction: string, candidates: IgnoreCandidate[], now = Date.now()): void {
  if (candidates.length < 2) {
    return;
  }
  storePending(chatId, { askedAt: now, expiresAt: now + PENDING_IGNORE_TTL_MS, instruction, candidates });
}

function storePending(chatId: number, pending: PendingIgnoreQuestion): void {
  setSetting(key(chatId), JSON.stringify(pending));
}

export function clearPendingIgnoreQuestion(chatId: number): void {
  deleteSetting(key(chatId));
}

/** The open question, or undefined when there is none or it has expired (then it is cleared). */
export function pendingIgnoreQuestion(chatId: number, now = Date.now()): PendingIgnoreQuestion | undefined {
  const raw = getSetting(key(chatId));
  if (!raw) {
    return undefined;
  }
  try {
    const pending = JSON.parse(raw) as PendingIgnoreQuestion;
    if (!Array.isArray(pending.candidates) || !(pending.expiresAt > now)) {
      clearPendingIgnoreQuestion(chatId);
      return undefined;
    }
    return pending;
  } catch {
    clearPendingIgnoreQuestion(chatId);
    return undefined;
  }
}

/**
 * The open question as data for Aadi's next turn: what it asked and the numbered list
 * it showed. Whether his message answers it, and which items he chose, is the model's
 * reading; ignore_item then takes the numbers, checked against this stored list.
 */
export function pendingIgnoreContext(chatId: number | undefined, now = Date.now()): string {
  if (chatId === undefined) {
    return "";
  }
  const pending = pendingIgnoreQuestion(chatId, now);
  if (!pending) {
    return "";
  }
  return [
    "Your open question from the previous turn (state, not his words): which of these to ignore. It is used up after this message. If his message answers it, call ignore_item with candidate_numbers (and excluded_numbers for any he left out); if it is about something else, or he says not to, change nothing.",
    ...pending.candidates.map((candidate, index) => `${index + 1}. ${candidate.label}`),
  ].join("\n");
}

/** When the question was asked, to tell after a turn whether the turn asked a new one. */
export function pendingIgnoreAskedAt(chatId: number | undefined, now = Date.now()): number | undefined {
  return chatId === undefined ? undefined : pendingIgnoreQuestion(chatId, now)?.askedAt;
}

/**
 * Binds the question to one message, as before: after his turn, a question that turn
 * did not ask again is cleared, whether or not the turn answered it.
 */
export function settlePendingIgnoreQuestion(chatId: number | undefined, askedBefore: number | undefined): void {
  if (chatId === undefined || askedBefore === undefined) {
    return;
  }
  if (pendingIgnoreAskedAt(chatId) === askedBefore) {
    clearPendingIgnoreQuestion(chatId);
  }
}

/** The numbers the model read from his answer, checked against the stored list. */
export function chooseFromPendingIgnore(
  chatId: number,
  numbers: readonly number[],
  excludedNumbers: readonly number[],
  expiresAt: string | null,
  authRef: string,
  now = Date.now(),
): string {
  const pending = pendingIgnoreQuestion(chatId, now);
  if (!pending) {
    return declined("There is no open question about what to ignore. Nothing changed. Use query, or presented_items.");
  }
  const size = pending.candidates.length;
  const valid = (value: number) => Number.isInteger(value) && value >= 1 && value <= size;
  if (![...numbers, ...excludedNumbers].every(valid) || numbers.some((value) => excludedNumbers.includes(value))) {
    return declined(`Nothing changed: the numbers must be from 1 to ${size} on the list you showed, and none both chosen and left out.`);
  }
  const withExpiry = (candidate: IgnoreCandidate): IgnoreCandidate => expiresAt
    ? { ...candidate, input: { ...candidate.input, duration: "temporary", expiresAt } }
    : candidate;
  const chosen = [...new Set(numbers)].map((value) => withExpiry(pending.candidates[value - 1]!));
  const excluded = [...new Set(excludedNumbers)].map((value) => pending.candidates[value - 1]!);
  const result = ignoreChosen(chosen, pending.candidates, pending.instruction, authRef, excluded);
  if (result.applied) {
    clearPendingIgnoreQuestion(chatId);
  } else {
    // Nothing changed: the same list is asked about again, for his next message.
    savePendingIgnoreQuestion(chatId, pending.instruction, pending.candidates, now);
  }
  return result.text;
}

/** The rule an item is ignored by: several bills of one biller share one. */
function ruleOf(candidate: IgnoreCandidate): string {
  const input = candidate.input;
  return `${input.entityType}|${input.matchScope}|${input.matchKey}|${input.entityId ?? ""}`;
}

/**
 * Shown items he didn't pick that a rule for one he did would also hide: an item
 * with a different rule (a "Google Play" rule hides "Google Play (LinkedIn ...)"),
 * or one he explicitly left out. Another bill of a picked biller is not spill:
 * ignoring is by biller, and it is the same rule.
 */
export function spillover(
  chosen: readonly IgnoreCandidate[],
  shown: readonly IgnoreCandidate[],
  excluded: readonly IgnoreCandidate[] = [],
): IgnoreCandidate[] {
  const picked = new Set(chosen.map(ruleOf));
  const leftOut = new Set(excluded.map((item) => item.label));
  return shown.filter(
    (other) =>
      !chosen.some((item) => item.label === other.label) &&
      (leftOut.has(other.label) || !picked.has(ruleOf(other))) &&
      chosen.some((item) => ignoreInputCovers(item.input, other)),
  );
}

/**
 * Ignores exactly the chosen shown items. When a rule for one of them would also
 * hide an item he didn't pick (a "Google Play" rule hides "Google Play (LinkedIn
 * ...)" too), nothing changes and it says why.
 */
export function ignoreChosen(
  chosen: readonly IgnoreCandidate[],
  shown: readonly IgnoreCandidate[],
  instruction: string,
  authRef: string,
  excluded: readonly IgnoreCandidate[] = [],
): { text: string; applied: boolean } {
  const spill = spillover(chosen, shown, excluded);
  if (spill.length > 0) {
    const wide = [...new Set(chosen.filter((item) => spill.some((other) => ignoreInputCovers(item.input, other))).map((item) => item.confirmLabel))];
    const listed = spill.map((other) => `- ${other.label}`).join("\n");
    return {
      applied: false,
      // Stated where it stopped: nothing changed, and why, from the shown records.
      text: declined(
        `Ignoring ${wide.join(" and ")} would also hide ${spill.length === 1 ? "this one" : `these ${spill.length}`} on the list:\n` +
        `${listed}\nNothing changed. He can choose all ${shown.length}, or others.`,
        `Nothing ignored: ignoring ${wide.join(" and ")} would also hide ${spill.length === 1 ? "this one" : `these ${spill.length}`} on the list:\n${listed}\nChoose all ${shown.length}, or others.`,
      ),
    };
  }
  return { applied: true, text: ignoreCandidates(chosen, instruction, authRef, shown.length) };
}

/** Ignores each chosen item once (several bills of one biller are one rule) and says what changed. */
export function ignoreCandidates(chosen: readonly IgnoreCandidate[], instruction: string, authRef: string, shownCount = chosen.length): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const candidate of chosen) {
    const rule = ruleOf(candidate);
    if (seen.has(rule)) {
      continue;
    }
    seen.add(rule);
    const result = applyIgnore({ ...candidate.input, instruction: instruction.slice(0, 500), authRef });
    console.log(`Ignore rule ${result.rule.id}: ${result.duplicate ? "duplicate" : "created"} ${result.rule.entity_type}/${result.rule.match_key}`);
    lines.push(confirmationForIgnore(result, candidate.confirmLabel));
  }
  return lines.length === 1 ? lines[0]! : `Ignoring ${chosen.length} of the ${shownCount} shown:\n${lines.map((line) => `- ${line}`).join("\n")}`;
}
