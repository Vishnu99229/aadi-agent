import { InlineKeyboard, type Api, type Context } from "grammy";
import { config } from "./config.js";
import {
  approveSalesSequenceWording,
  changeActiveSalesSequence,
  getSalesSequence,
  listOpenSalesSequences,
  listSalesSequenceSteps,
  pauseSalesSequence,
  resumeSalesSequence,
  salesSequenceStepCap,
  type SalesSequenceRecord,
  type SalesSequenceStepRecord,
  type SalesStepPlan,
} from "./db.js";
import { requireWritableEmailTurn } from "./email_outcomes.js";
import { NOT_SHOWN_TO_HIM, toolOutcome } from "./receipt.js";
import { allowOwnerChatChangeSequence, allowOwnTurnSequenceEnrollment } from "./security/send_approval.js";
import { prospectDisplay } from "./sequence_logic.js";
import {
  applyChange, ccForFollowup, describeCc, describeMeetingRule, describeSettings, followupCount, gapOf, planFacts, planJson, readSettings,
  settingsOf, teamOf, type SequenceSettings, type SettingsInput,
} from "./sequence_plan.js";
import { matchSequencesForStop } from "./sequence_rules.js";
import { followupInFlight, inFlightNote, nextSendLabel, recordSequenceChange, sequenceList } from "./sequence_runner.js";
import { postSequenceCard, reofferSequence } from "./sequences.js";
import type { ToolTurn } from "./tools/index.js";
import { OWNER_NAME } from "./profile.js";

/**
 * His changes to a sequence that exists: other settings, a pause, a resume. Ending one is
 * stop_sequence. Follow-ups that have gone out are never touched.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const LEAD = "Nothing changed";

export interface ChangeArguments extends SettingsInput {
  target?: unknown;
  action?: unknown;
}

type ChangeTurn = Pick<ToolTurn, "confirmation" | "ownTurn" | "modelCalled" | "userText">;

function label(row: SalesSequenceRecord): string {
  return prospectDisplay(row.prospect_name, row.prospect_email);
}

export async function changeSequenceFromTool(values: ChangeArguments, turn: ChangeTurn, api?: Api): Promise<string> {
  allowOwnerChatChangeSequence(turn.confirmation);
  const { action } = values;
  if (action !== "change" && action !== "pause" && action !== "resume") {
    return toolOutcome("refused", `${LEAD}: action must be change, pause or resume.`);
  }
  const rows = listOpenSalesSequences();
  if (rows.length === 0) {
    return toolOutcome("no_op", `${LEAD}: there are no open follow-up sequences.`);
  }
  const target = typeof values.target === "string" ? values.target : "";
  const match = matchSequencesForStop(rows, target);
  if (match.kind === "none") {
    return toolOutcome("no_op", `${LEAD}: no open sequence matches "${target}". Open sequences:\n${sequenceList(rows)}`);
  }
  if (match.kind === "ambiguous" || (action === "change" && match.rows.length > 1)) {
    return toolOutcome("refused", `${LEAD} yet: "${target}" matches more than one sequence. Ask ${OWNER_NAME} which:\n${sequenceList(match.rows)}`);
  }
  requireWritableEmailTurn();
  // A pause only holds emails back. The other two let them out, so they take his own turn.
  if (action === "pause") return pause(match.rows);
  allowOwnTurnSequenceEnrollment(turn);
  return action === "resume" ? resume(match.rows, api) : change(match.rows[0]!, values, turn, api);
}

function pause(rows: readonly SalesSequenceRecord[]): string {
  const at = new Date().toISOString();
  // Read before the pause: an email already taken for sending goes out regardless.
  const sending = new Set(rows.filter(followupInFlight).map((row) => row.id));
  const paused = rows.filter((row) => pauseSalesSequence(row.id, at));
  const inFlight = paused.filter((row) => sending.has(row.id));
  const other = rows.filter((row) => !paused.includes(row));
  for (const row of paused) {
    recordSequenceChange(row, `paused:${at}`,
      `Paused follow-ups to ${label(row)}.${sending.has(row.id) ? " One was already being sent and may have gone out." : ""}`);
  }
  const waiting = other.filter((row) => row.status === "proposed");
  const already = other.filter((row) => row.status !== "proposed");
  return toolOutcome(paused.length > 0 ? "ok" : "no_op", [
    paused.length > 0
      ? `Paused. ${inFlight.length > 0 ? "Apart from what is already on its way, no" : "No"} follow-up goes out until he resumes, and a reply still ends it:\n${sequenceList(paused)}`
      : "Nothing paused.",
    inFlightNote(inFlight, "paused"),
    already.length > 0 ? `Already paused or ended:\n${sequenceList(already)}` : "",
    waiting.length > 0 ? `Not begun, so there is nothing to pause (stop_sequence cancels it):\n${sequenceList(waiting)}` : "",
    paused.length > 0 ? NOT_SHOWN_TO_HIM : "",
  ].filter(Boolean).join("\n"));
}

async function resume(rows: readonly SalesSequenceRecord[], api?: Api): Promise<string> {
  const now = new Date();
  const resumed: SalesSequenceRecord[] = [];
  const cards: string[] = [];
  const left: SalesSequenceRecord[] = [];
  for (const row of rows) {
    if (row.status === "active" && planFacts(row).unapproved) {
      cards.push(await offerWording(row, api));
    } else if (resumeSalesSequence(row.id, now.toISOString())) {
      recordSequenceChange(row, `resumed:${now.toISOString()}`, `Resumed follow-ups to ${label(row)}.`);
      resumed.push(getSalesSequence(row.id)!);
    } else {
      left.push(row);
    }
  }
  const status = resumed.length > 0 ? "ok" : cards.length > 0 ? "awaiting_approval" : "no_op";
  return toolOutcome(status, [
    resumed.length > 0
      ? `Resumed from where they were:\n${resumed.map((row) => `- ${label(row)}: ${nextSendLabel(row, now)}`).join("\n")}`
      : "",
    ...cards,
    left.length > 0 ? `Not paused, so nothing to resume:\n${sequenceList(left)}` : "",
    resumed.length > 0 ? NOT_SHOWN_TO_HIM : "",
  ].filter(Boolean).join("\n"));
}

/** Follow-ups Aadi has already dealt with: the next one is this plus one. */
function doneCount(row: SalesSequenceRecord): number {
  return row.current_step - row.manual_followups - 1;
}

/** When the email before the next follow-up went out. */
function lastEmailAt(row: SalesSequenceRecord, steps: readonly SalesSequenceStepRecord[]): number {
  const sent = steps.flatMap((step) => step.sent_at ? [new Date(step.sent_at).getTime()] : []);
  return sent.length > 0 ? Math.max(...sent) : new Date(row.baseline_at ?? row.original_sent_at).getTime();
}

async function change(row: SalesSequenceRecord, values: ChangeArguments, turn: ChangeTurn, api?: Api): Promise<string> {
  const read = readSettings(values, LEAD, { numbered: true });
  if (typeof read === "string") return toolOutcome("refused", read);
  const { adjustments, steps: changed, ...rest } = read;
  if (changed.size === 0 && Object.keys(rest).length === 0) {
    return toolOutcome("refused", `${LEAD}: say what to change, such as total_steps, step_days, cta, objective, cc, stop_on_meeting or steps.`);
  }
  const running = row.status === "active";
  const done = running ? doneCount(row) : 0;
  const past = [...changed.keys()].filter((number) => number <= done);
  if (past.length > 0) {
    return toolOutcome("refused", `${LEAD}: follow-up ${past.join(", ")} has already gone out. The next one is ${done + 1}.`);
  }
  if (read.followups !== undefined && read.followups <= done) {
    return toolOutcome("refused", `${LEAD}: ${done} of them have already gone out, and total_steps counts those. To end the sequence, use stop_sequence.`);
  }
  // Someone to copy, named after the first follow-up went out, means the ones still to come.
  if (read.ccPeople && read.cc === undefined && done > 0) read.cc = "all";
  const stepRows = running ? listSalesSequenceSteps(row.id) : [];
  const before = settingsOf(row, stepRows);
  const next = applyChange(before, read, LEAD);
  if (typeof next === "string") return toolOutcome("refused", next);
  const cap = salesSequenceStepCap();
  if (row.manual_followups + next.followups > cap) {
    return toolOutcome("refused", `${LEAD}: this thread can have ${cap - row.manual_followups} automatic follow-ups at most.`);
  }
  if (!running) {
    return [await reofferSequence(row, next, turn, api), ...adjustments].join(" ");
  }

  const team = teamOf(row, stepRows);
  const steps = new Map<number, SalesStepPlan>();
  for (let number = done + 1; number <= next.followups; number += 1) {
    const { days, brief, text } = next.steps[number - 1]!;
    steps.set(row.manual_followups + number, { gapDays: days, brief, text, cc: ccForFollowup(next, number, team) });
  }
  const now = new Date();
  const gap = gapOf(next, done + 1, config.sequenceStepDays);
  const moved = gap !== gapOf(before, done + 1, config.sequenceStepDays);
  // Exact wording waits for his eyes on it, as it does on a Start card.
  const newWording = [...changed.values()].some((step) => step.text);
  const facts = planFacts(row);
  const unapproved = newWording || (facts.unapproved === true && [...steps.values()].some((step) => step.text !== null));
  const applied = changeActiveSalesSequence(row.id, {
    revision: row.revision,
    steps,
    stepDays: next.gapDays,
    cta: next.cta,
    objective: next.objective,
    ccFirstOnly: next.cc !== "all",
    plan: planJson(next, { team, ...(facts.leftOut ? { leftOut: facts.leftOut } : {}), ...(unapproved ? { unapproved } : {}) }),
    ...(moved ? { dueAt: new Date(Math.max(now.getTime(), lastEmailAt(row, stepRows) + gap * DAY_MS)).toISOString() } : {}),
    ...(unapproved ? { pausedAt: now.toISOString() } : {}),
  });
  if (!applied) {
    return toolOutcome("refused", `${LEAD}: a follow-up to ${label(row)} is going out right now, or the sequence has just changed. Try again in a minute.`);
  }
  const fresh = getSalesSequence(row.id)!;
  console.log(`Sequence ${row.id}: changed by owner revision=${fresh.revision}`);
  recordSequenceChange(fresh, "changed", `Changed follow-ups to ${label(fresh)}.`);
  if (unapproved) {
    return toolOutcome("awaiting_approval", [await offerWording(fresh, api), ...adjustments].join(" "));
  }
  return toolOutcome("ok", [
    `Changed follow-ups to ${label(fresh)}. Now: ${describeRunning(next, done)} Next: ${nextSendLabel(fresh, now)}.`,
    ...adjustments,
    NOT_SHOWN_TO_HIM,
  ].join(" "));
}

function describeRunning(settings: SequenceSettings, done: number): string {
  const count = `${followupCount(settings.followups)}${done > 0 ? ` in all, ${done} already sent` : ""}`;
  const plan = describeSettings(count, settings, config.sequenceStepDays);
  return [`${plan}${plan.includes("\n") ? "\n" : ". "}${describeCc(settings)}.`, describeMeetingRule(settings)].filter(Boolean).join(" ");
}

/** Shows new exact wording for a running sequence, which stays paused until he approves it. */
async function offerWording(row: SalesSequenceRecord, api?: Api): Promise<string> {
  const settings = settingsOf(row, listSalesSequenceSteps(row.id));
  const text = [
    `New wording for your follow-ups to ${label(row)}. They are paused until you approve it.`,
    describeRunning(settings, doneCount(row)),
    "Exact wording goes out as shown, with the opt-out line and your signature added.",
  ].join("\n\n");
  const keyboard = new InlineKeyboard()
    .text("Approve and continue", `seq:approve:${row.id}:${row.revision}`)
    .text("Stop follow-ups", `seq:stop:${row.id}`);
  const posted = await postSequenceCard(row, { text, keyboard, name: "approval card" }, api);
  return posted === "posted"
    ? `The new wording for ${label(row)} is on a card. The follow-ups are paused, and carry on once he taps Approve and continue.`
    : `The new wording for ${label(row)} is saved and the follow-ups are paused, but I couldn't confirm the card he approves it on. Resuming the sequence posts it again.`;
}

export async function handleSequenceWordingCallback(ctx: Context): Promise<void> {
  await ctx.answerCallbackQuery().catch(() => undefined);
  const match = /^seq:approve:(\d+):(\d+)$/.exec(ctx.callbackQuery?.data ?? "");
  const row = match ? getSalesSequence(Number(match[1])) : undefined;
  const { unapproved, ...facts } = row ? planFacts(row) : {};
  const approved = row !== undefined && unapproved === true && approveSalesSequenceWording(
    row.id, Number(match![2]), planJson(settingsOf(row, listSalesSequenceSteps(row.id)), facts), new Date().toISOString(),
  );
  if (!approved) {
    await ctx.editMessageReplyMarkup().catch(() => undefined);
    if (row?.status === "active" && unapproved) await ctx.reply("This card is out of date: approve the newest one.");
    return;
  }
  console.log(`Sequence ${row.id}: new wording approved`);
  const text = `Approved. Follow-ups to ${label(row)} carry on: ${nextSendLabel(getSalesSequence(row.id)!, new Date())}.`;
  await ctx.editMessageText(text, { reply_markup: undefined }).catch(async () => {
    await ctx.reply(text);
  });
}
