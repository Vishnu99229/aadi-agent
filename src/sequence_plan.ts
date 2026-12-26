import { parseAddressList } from "./address_list.js";
import type { SalesSequenceRecord, SalesSequenceStepRecord } from "./db.js";
import { domainInSet, domainOf, OWN_DOMAIN } from "./sequence_logic.js";

/**
 * What he asked a follow-up sequence to do: how many, how far apart, what each one says and
 * who is copied. Read from the tool's arguments, kept on the row, shown on the card. Pure:
 * no Gmail, no database, no model.
 */

export const FOLLOWUP_LIMIT = 6;
const DEFAULT_FOLLOWUPS = 3;
const GAP_LIMIT = 14;
const CTA_LIMIT = 100;
const OBJECTIVE_LIMIT = 300;
const BRIEF_LIMIT = 400;
const TEXT_LIMIT = 1500;
/** Everything he wrote for one sequence has to fit on its Start card (Telegram: 4096). */
const CARD_WORDING_LIMIT = 2600;

export type CcMode = "none" | "first" | "all";

export interface StepSetting {
  /** Days after the email before it. Null uses the sequence's own gap. */
  days: number | null;
  /** What it should say. It is written on the day. */
  brief: string | null;
  /** His exact wording, sent as it is. */
  text: string | null;
}

export interface SequenceSettings {
  followups: number;
  gapDays: number | null;
  cta: string | null;
  objective: string | null;
  cc: CcMode;
  /** The colleagues he named. Null means his team on the original email. */
  ccPeople: string[] | null;
  /** End them when a meeting is booked after they began. False only when he said to go on anyway. */
  stopOnMeeting: boolean;
  /** One per follow-up, in order. */
  steps: StepSetting[];
}

export interface SettingsInput {
  total_steps?: unknown;
  step_days?: unknown;
  cta?: unknown;
  objective?: unknown;
  cc?: unknown;
  cc_people?: unknown;
  /** The earlier form of cc, still held by draft cards saved before this. */
  cc_first_only?: unknown;
  stop_on_meeting?: unknown;
  steps?: unknown;
}

/** Only what he gave. An empty cta, objective or step content clears it. */
export interface SettingsChange {
  followups?: number;
  gapDays?: number;
  cta?: string | null;
  objective?: string | null;
  cc?: CcMode;
  ccPeople?: string[] | null;
  stopOnMeeting?: boolean;
  steps: Map<number, Partial<StepSetting>>;
  adjustments: string[];
}

const BLANK: StepSetting = { days: null, brief: null, text: null };

export function defaultSettings(): SequenceSettings {
  return {
    followups: DEFAULT_FOLLOWUPS, gapDays: null, cta: null, objective: null, cc: "first", ccPeople: null, stopOnMeeting: true,
    steps: Array.from({ length: DEFAULT_FOLLOWUPS }, () => ({ ...BLANK })),
  };
}

function isWhole(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function clamp(value: number, limit: number): number {
  return Math.max(1, Math.min(limit, value));
}

/** The tool's arguments, checked. A string is why not, for the model to put right. Numbers
 *  outside the limits are brought inside them and reported; his wording is never cut. */
export function readSettings(values: SettingsInput, lead: string, options: { numbered?: boolean } = {}): SettingsChange | string {
  const adjustments: string[] = [];
  const change: SettingsChange = { steps: new Map(), adjustments };
  if (values.cc_first_only !== undefined && typeof values.cc_first_only !== "boolean") {
    return `${lead}: preview and cc_first_only must be true or false.`;
  }
  if (values.total_steps !== undefined) {
    if (!isWhole(values.total_steps)) return `${lead}: total_steps must be a whole number.`;
    change.followups = clamp(values.total_steps, FOLLOWUP_LIMIT);
    if (change.followups !== values.total_steps) {
      adjustments.push(`Adjusted ${values.total_steps} requested follow-ups to ${change.followups} (allowed: 1–${FOLLOWUP_LIMIT}).`);
    }
  }
  if (values.step_days !== undefined) {
    if (!isWhole(values.step_days)) return `${lead}: step_days must be a whole number.`;
    change.gapDays = clamp(values.step_days, GAP_LIMIT);
    if (change.gapDays !== values.step_days) {
      adjustments.push(`Adjusted the interval from ${values.step_days} to ${change.gapDays} days (allowed: 1–${GAP_LIMIT}).`);
    }
  }
  if (values.cta !== undefined) {
    if (typeof values.cta !== "string") return `${lead}: provide the call to action as text.`;
    const cta = values.cta.trim();
    if (cta.length > CTA_LIMIT) adjustments.push(`Shortened the call to action to ${CTA_LIMIT} characters.`);
    change.cta = cta.slice(0, CTA_LIMIT) || null;
  }
  if (values.objective !== undefined) {
    if (typeof values.objective !== "string") return `${lead}: provide the objective as text.`;
    const objective = values.objective.replace(/\s+/g, " ").trim();
    if (objective.length > OBJECTIVE_LIMIT) return `${lead}: the objective is over ${OBJECTIVE_LIMIT} characters. Give it in one or two sentences.`;
    change.objective = objective || null;
  }
  if (values.cc !== undefined) {
    if (values.cc !== "none" && values.cc !== "first" && values.cc !== "all") return `${lead}: cc must be none, first or all.`;
    change.cc = values.cc;
  } else if (values.cc_first_only !== undefined) {
    change.cc = values.cc_first_only ? "first" : "all";
  }
  if (values.cc_people !== undefined) {
    const given = Array.isArray(values.cc_people) ? values.cc_people.join(", ") : values.cc_people;
    if (typeof given !== "string") return `${lead}: cc_people must be email addresses.`;
    const people = [...new Set(parseAddressList(given).map(({ email }) => email))];
    if (given.trim() && people.length === 0) return `${lead}: cc_people must be exact email addresses, not names.`;
    const outside = people.filter((email) => !domainInSet(domainOf(email), new Set([OWN_DOMAIN])));
    if (outside.length > 0) {
      return `${lead}: only ${OWN_DOMAIN} colleagues can be copied on automatic follow-ups, and ${outside.join(", ")} ${outside.length === 1 ? "isn't one" : "aren't"}.`;
    }
    change.ccPeople = people.length > 0 ? people : null;
  }
  if (values.stop_on_meeting !== undefined) {
    if (typeof values.stop_on_meeting !== "boolean") return `${lead}: stop_on_meeting must be true or false.`;
    change.stopOnMeeting = values.stop_on_meeting;
  }
  if (values.steps !== undefined) {
    if (!Array.isArray(values.steps) || values.steps.length === 0 || values.steps.length > FOLLOWUP_LIMIT) {
      return `${lead}: steps must list 1 to ${FOLLOWUP_LIMIT} follow-ups.`;
    }
    for (const [index, item] of values.steps.entries()) {
      if (typeof item !== "object" || item === null) return `${lead}: each entry in steps must describe one follow-up.`;
      const { number, days, brief, text } = item as { number?: unknown; days?: unknown; brief?: unknown; text?: unknown };
      const at = options.numbered ? number : index + 1;
      if (!isWhole(at) || at < 1 || at > FOLLOWUP_LIMIT) return `${lead}: say which follow-up each entry in steps is, from 1 to ${FOLLOWUP_LIMIT}.`;
      if (change.steps.has(at)) return `${lead}: follow-up ${at} is listed twice.`;
      const step: Partial<StepSetting> = {};
      if (days !== undefined) {
        if (!isWhole(days)) return `${lead}: follow-up ${at}'s days must be a whole number.`;
        step.days = clamp(days, GAP_LIMIT);
        if (step.days !== days) adjustments.push(`Adjusted follow-up ${at}'s interval from ${days} to ${step.days} days (allowed: 1–${GAP_LIMIT}).`);
      }
      if ((brief !== undefined && typeof brief !== "string") || (text !== undefined && typeof text !== "string")) {
        return `${lead}: follow-up ${at}'s brief and text must be text.`;
      }
      const wanted = typeof brief === "string" ? brief.replace(/\s+/g, " ").trim() : undefined;
      const exact = typeof text === "string" ? text.replace(/\r\n?/g, "\n").trim() : undefined;
      if (wanted && exact) return `${lead}: follow-up ${at} has both a brief and exact text. Pass text only when he dictated the wording, otherwise brief.`;
      if (wanted && wanted.length > BRIEF_LIMIT) return `${lead}: follow-up ${at}'s brief is over ${BRIEF_LIMIT} characters.`;
      if (exact && exact.length > TEXT_LIMIT) return `${lead}: follow-up ${at}'s wording is over ${TEXT_LIMIT} characters.`;
      // Either kind of content replaces the other; an empty one returns it to the default.
      if (wanted !== undefined || exact !== undefined) {
        step.brief = wanted || null;
        step.text = exact || null;
      }
      change.steps.set(at, step);
    }
  }
  return change;
}

/** His changes over the settings they start from. A string is why they don't fit. */
export function applyChange(from: SequenceSettings, change: SettingsChange, lead: string): SequenceSettings | string {
  const followups = change.followups ?? Math.max(from.followups, ...change.steps.keys());
  const beyond = [...change.steps.keys()].find((number) => number > followups);
  if (beyond !== undefined) return `${lead}: follow-up ${beyond} is listed, but the sequence would have ${followups}.`;
  const steps = Array.from({ length: followups }, (_, index): StepSetting => {
    const kept = from.steps[index] ?? BLANK;
    return { ...kept, ...(change.gapDays !== undefined ? { days: null } : {}), ...change.steps.get(index + 1) };
  });
  const wording = steps.reduce((total, step) => total + (step.text ?? step.brief ?? "").length, 0);
  if (wording > CARD_WORDING_LIMIT) {
    return `${lead}: the follow-ups' content is ${wording} characters in all, and one card can show ${CARD_WORDING_LIMIT}. Use fewer or shorter texts.`;
  }
  return settled({
    followups,
    gapDays: change.gapDays ?? from.gapDays,
    cta: change.cta === undefined ? from.cta : change.cta,
    objective: change.objective === undefined ? from.objective : change.objective,
    // Naming people without saying when copies them on the first follow-up, as by default.
    cc: change.cc ?? (change.ccPeople && from.cc === "none" ? "first" : from.cc),
    ccPeople: change.ccPeople === undefined ? from.ccPeople : change.ccPeople,
    stopOnMeeting: change.stopOnMeeting ?? from.stopOnMeeting,
    steps,
  });
}

/** Equal gaps are the sequence's own gap, so "3 days each" reads the same however he said it. */
function settled(settings: SequenceSettings): SequenceSettings {
  const [first, ...rest] = settings.steps.map((step) => step.days);
  if (first == null || rest.some((days) => days !== first)) return settings;
  return { ...settings, gapDays: first, steps: settings.steps.map((step) => ({ ...step, days: null })) };
}

/** The settings for a new sequence, from what he gave and the defaults. */
export function startSettings(change: SettingsChange, lead: string): SequenceSettings | string {
  if (change.followups !== undefined && change.steps.size > change.followups) {
    return `${lead}: ${change.steps.size} follow-ups are listed, but total_steps is ${change.followups}.`;
  }
  const base = defaultSettings();
  return applyChange(base, { ...change, followups: change.followups ?? (change.steps.size || base.followups) }, lead);
}

/** Whether a release from before campaigns would carry these out differently. */
export function needsThisRelease(settings: SequenceSettings): boolean {
  return settings.objective !== null || settings.cc === "none" || settings.ccPeople !== null || !settings.stopOnMeeting ||
    settings.steps.some((step) => step.days !== null || step.brief !== null || step.text !== null);
}

export function hasFixedWording(settings: SequenceSettings): boolean {
  return settings.steps.some((step) => step.text !== null);
}

/** What the row records besides the settings themselves. */
export interface PlanFacts {
  /** His team on the original email, as it was when the sequence started. */
  team?: string[];
  /** Outsiders copied on that email, whom the follow-ups leave out. */
  leftOut?: string[];
  /** New exact wording is on a card and waits for his tap. */
  unapproved?: boolean;
}

interface StoredPlan extends PlanFacts {
  cc: CcMode;
  people: string[] | null;
  /** Kept only when he said to go on after a meeting is booked. */
  throughMeetings?: true;
  steps: StepSetting[];
}

export function planJson(settings: SequenceSettings, facts: PlanFacts = {}): string {
  const stored: StoredPlan = {
    cc: settings.cc, people: settings.ccPeople, ...(settings.stopOnMeeting ? {} : { throughMeetings: true as const }),
    steps: settings.steps, ...facts,
  };
  return JSON.stringify(stored);
}

function storedPlan(row: Pick<SalesSequenceRecord, "plan">): StoredPlan | undefined {
  return row.plan ? JSON.parse(row.plan) as StoredPlan : undefined;
}

export function planFacts(row: Pick<SalesSequenceRecord, "plan">): PlanFacts {
  const { team, leftOut, unapproved } = storedPlan(row) ?? {};
  return { ...(team ? { team } : {}), ...(leftOut ? { leftOut } : {}), ...(unapproved ? { unapproved } : {}) };
}

/** The same settings in the shape the tool takes, so a request kept for later is read again
 *  by the same rules. */
export function settingsInput(settings: SequenceSettings): SettingsInput {
  const steps = settings.steps.map(({ days, brief, text }) => ({
    ...(days === null ? {} : { days }), ...(brief === null ? {} : { brief }), ...(text === null ? {} : { text }),
  }));
  return {
    total_steps: settings.followups,
    ...(settings.gapDays === null ? {} : { step_days: settings.gapDays }),
    ...(settings.cta === null ? {} : { cta: settings.cta }),
    ...(settings.objective === null ? {} : { objective: settings.objective }),
    cc: settings.cc,
    cc_first_only: settings.cc !== "all",
    ...(settings.ccPeople ? { cc_people: settings.ccPeople } : {}),
    ...(settings.stopOnMeeting ? {} : { stop_on_meeting: false }),
    ...(steps.some((step) => Object.keys(step).length > 0) ? { steps } : {}),
  };
}

/** The first `count` follow-ups only. */
export function limitFollowups(settings: SequenceSettings, count: number): SequenceSettings {
  return count >= settings.followups ? settings : { ...settings, followups: count, steps: settings.steps.slice(0, count) };
}

type SettingsRow = Pick<SalesSequenceRecord,
  "total_steps" | "manual_followups" | "step_days" | "cta" | "objective" | "cc_first_only" | "plan">;

/** The settings a row holds. Once it runs, its step rows say what each follow-up is. */
export function settingsOf(row: SettingsRow, stepRows: readonly SalesSequenceStepRecord[] = []): SequenceSettings {
  const followups = Math.max(1, row.total_steps - row.manual_followups);
  const plan = storedPlan(row);
  const byNumber = new Map(stepRows.map((step) => [step.step_no - row.manual_followups, step]));
  return {
    followups,
    gapDays: row.step_days,
    cta: row.cta,
    objective: row.objective,
    cc: plan?.cc ?? (row.cc_first_only === 0 ? "all" : "first"),
    ccPeople: plan?.people ?? null,
    stopOnMeeting: plan?.throughMeetings !== true,
    steps: Array.from({ length: followups }, (_, index): StepSetting => {
      const live = byNumber.get(index + 1);
      if (live) return { days: live.gap_days, brief: live.brief, text: live.fixed_text };
      return plan?.steps[index] ?? { ...BLANK };
    }),
  };
}

/** His team on the original email: recorded at the start, else whoever a step still copies. */
export function teamOf(row: Pick<SalesSequenceRecord, "plan">, stepRows: readonly SalesSequenceStepRecord[]): string[] {
  return storedPlan(row)?.team ?? [...new Set(stepRows.flatMap((step) => parseAddressList(step.cc ?? "").map(({ email }) => email)))];
}

/** Who follow-up `number` copies. */
export function ccForFollowup(settings: SequenceSettings, number: number, team: readonly string[]): string[] {
  if (settings.cc === "none" || (settings.cc === "first" && number !== 1)) return [];
  return [...(settings.ccPeople ?? team)];
}

export function gapOf(settings: SequenceSettings, number: number, fallback: number): number {
  return settings.steps[number - 1]?.days ?? settings.gapDays ?? fallback;
}

function days(count: number): string {
  return `${count} day${count === 1 ? "" : "s"}`;
}

function ask(settings: SequenceSettings): string {
  return `CTA: ${settings.cta ?? "same ask as your email"}`;
}

/** What will go out, in full, after a count such as "3 follow-ups": on the Start card, and
 *  in the tool's result. */
export function describeSettings(count: string, settings: SequenceSettings, fallbackGap: number): string {
  const goal = settings.objective ? `Objective: ${settings.objective}` : "";
  if (settings.steps.every((step) => step.days === null && !step.brief && !step.text)) {
    return [`${count}, every ${days(settings.gapDays ?? fallbackGap)}, ${ask(settings)}`, goal].filter(Boolean).join(". ");
  }
  const lines = settings.steps.map((step, index) => {
    const when = `${days(gapOf(settings, index + 1, fallbackGap))} ${index === 0 ? "after your email" : "later"}`;
    if (step.text) return `${index + 1}. ${when}, exactly this:\n${step.text}`;
    return `${index + 1}. ${when}${step.brief ? `, about: ${step.brief}` : ""}`;
  });
  return [`${count}:`, ...lines, ask(settings), goal].filter(Boolean).join("\n");
}

export function followupCount(count: number, more = false): string {
  return `${count} ${more ? "more " : ""}follow-up${count === 1 ? "" : "s"}`;
}

/** Said only when it differs from the rule: they end once a meeting is booked. */
export function describeMeetingRule(settings: SequenceSettings): string {
  return settings.stopOnMeeting ? "" : "They go on even if a meeting is booked.";
}

export function describeCc(settings: SequenceSettings): string {
  if (settings.cc === "none") return "Cc: nobody";
  if (settings.ccPeople) return `Cc: ${settings.ccPeople.join(", ")} on ${settings.cc === "all" ? "each follow-up" : "the first follow-up only"}`;
  return settings.cc === "all" ? "Cc: eligible teammates on each follow-up" : "Cc: first follow-up only";
}
