import { createHash } from "node:crypto";
import type { Api } from "grammy";
import type { MetaTool, MetaToolResult } from "./agent.js";
import {
  cardsAwaitingApproval, createEventApprovedOnCall, draftTarget, eventApprovalTarget, readDraftForCall, readEventForCall,
  sendDraftApprovedOnCall, type SpokenOutcome,
} from "./approvals.js";
import { parseAddressList } from "./address_list.js";
import { config } from "./config.js";
import {
  claimVoiceApproval, claimedVoiceApprovals, closeVoiceApproval, createVoiceApproval, finishVoiceApproval, getLeadCall,
  getPendingAction, getVoiceApproval, latestVoiceApproval, voiceApprovalInDoubt, type VoiceApproval, type VoiceApprovalKind,
} from "./db.js";
import { currentEmailTurn, noteConfirmation, noteEmailNotice } from "./email_outcomes.js";
import {
  calendarTarget, deleteApprovedOnCall, moveApprovedOnCall, planDeleteForCall, planMoveForCall, spokenTime,
  type EventOnCall, type MoveOnCall,
} from "./owner_calendar.js";
import { SpokenApprovalError } from "./security/send_approval.js";
import { recentSendLine } from "./security/send_decision.js";
import { callRef } from "./telegram_inbox.js";
import { asOneChange, TurnStopped, turnStopped } from "./turn_stop.js";
import { leadCallForCall, leadTarget, placeLeadCallApprovedOnCall, requestLeadCall } from "./voice_calls.js";
import { answeredReadback, callerTurnCount, takenInHere, type VoiceCallTurn } from "./voice_session.js";
import { onlyHimself, TEST_MARK, testOver, voiceTestOpen } from "./voice_test_mode.js";

/**
 * His approval, given in words on a phone call, for one exact action.
 *
 * Two steps, always in two separate requests of the same call:
 *   propose_voice_action  works the action out from the live records, stores it (voice_approvals),
 *                         and ends the turn with a readback of all of it, written here.
 *   confirm_voice_action  carries out the stored action, never what the model describes.
 *
 * Whether what he said means yes is Aadi's to judge, as it is on Telegram. What that yes may set
 * off is not: code checks that the platform's transcript has the assistant saying all of the
 * readback and him speaking after it, that this very offer was delivered on this call before he
 * spoke, and that nothing it covers has changed. The stored row is then claimed before anything runs, so a repeated
 * delivery, a second yes, another call or a restart can't carry it out again.
 */

/**
 * Off until he has confirmed both what BotCompose sends and who can call, and without a transcript
 * of this call. "test": the call's history isn't confirmed to show what he heard, so only what
 * voice_test_mode.ts lets through can be approved, for as long as the test runs.
 */
function approvalMode(call: VoiceCallTurn): "confirmed" | "test" | undefined {
  if (!config.voiceCallerRestrictionConfirmed || call.transcript === undefined || call.readOnly) return undefined;
  if (config.voiceTranscriptConfirmed) return "confirmed";
  return call.live && voiceTestOpen() ? "test" : undefined;
}

interface Offer {
  kind: VoiceApprovalKind;
  target: string;
  details: unknown;
  fingerprint: string;
  readback: string;
  /** Everyone it reaches: who an email goes to, who is invited. */
  people?: string[];
}
type Planned = { ok: true; offer: Offer } | { ok: false; text: string };

/** What every readback ends with. He may well answer before it is finished, so it is no part of
 *  what the transcript has to show was read out. */
const QUESTION: Record<VoiceApprovalKind, string> = {
  send_email: "Should I send it?",
  create_event: "Should I create it?",
  move_event: "Should I move it?",
  delete_event: "Should I delete it?",
  lead_call: "Should I place the call?",
};
const actionRead = (offer: VoiceApproval): string => offer.readback.slice(0, -QUESTION[offer.kind].length);

const no = (text: string): Planned => ({ ok: false, text });
const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** One line to say. His own text (a subject, a body) is kept word for word. */
const flat = (text: string): string => text.replace(/\s*\n+\s*/g, (gap, at: number) => (/[.!?,:;]$/.test(text.slice(0, at)) ? " " : ". ")).replace(/\s+/g, " ").trim();
const sentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);
const listed = (items: readonly string[]): string => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);
const words = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

function people(header: string): string {
  return listed(parseAddressList(header).map(({ name, email }) => (name && name.toLowerCase() !== email.toLowerCase() ? `${name}, ${email}` : email)));
}

interface EmailDetails { actionId: number; draftId: string; recentSends: Array<{ email: string; deliveryIds: readonly string[] }> }
interface CreateDetails { actionId: number }
interface LeadDetails { leadCallId: number }

async function planEmail(draftId: string): Promise<Planned> {
  if (!draftId) return no("send_email needs the draft_id of an email draft that is waiting for his approval. Prepare the draft first.");
  const read = await readDraftForCall(draftId);
  if (!read.ok) return no(read.text);
  const { draft } = read;
  return {
    ok: true,
    offer: {
      kind: "send_email",
      target: draftTarget(draft.action.google_account, draftId),
      details: {
        actionId: draft.action.id, draftId,
        recentSends: draft.recentSends.map(({ email, deliveryIds }) => ({ email, deliveryIds })),
      } satisfies EmailDetails,
      fingerprint: draft.fingerprint,
      people: [draft.to, draft.cc, draft.bcc].flatMap((header) => parseAddressList(header).map(({ email }) => email)),
      readback: [
        `This email goes from your ${draft.action.google_account} mailbox to ${people(draft.to)}.`,
        draft.cc ? `Copied to ${people(draft.cc)}.` : "",
        draft.bcc ? `Blind copied to ${people(draft.bcc)}.` : "",
        draft.subject ? sentence(`The subject is ${flat(draft.subject)}`) : "It has no subject.",
        draft.body ? sentence(`It says: ${flat(draft.body)}`) : "It has no text.",
        draft.attachments.length > 0 ? sentence(`Attached: ${listed(draft.attachments)}`) : "",
        draft.recentSends.length > 0 ? recentSendLine(draft.recentSends).replace(" Send another?", "") : "",
        QUESTION.send_email,
      ].filter(Boolean).join(" "),
    },
  };
}

async function planCreate(actionId: number): Promise<Planned> {
  if (!Number.isSafeInteger(actionId)) return no("create_event needs the approval_id of a proposed event. Propose the event with propose_calendar_event first; the next request lists its approval_id.");
  const read = await readEventForCall(actionId);
  if (!read.ok) return no(read.text);
  const { event } = read;
  return {
    ok: true,
    offer: {
      kind: "create_event",
      target: eventApprovalTarget(actionId),
      details: { actionId } satisfies CreateDetails,
      fingerprint: event.fingerprint,
      people: event.attendees,
      readback: [
        sentence(`This creates ${flat(event.title)} in your ${event.action.google_account} calendar, from ${spokenTime(event.startIso)} to ${spokenTime(event.endIso)}`),
        event.attendees.length > 0 ? `${listed(event.attendees)} will be invited.` : "Nobody else is invited.",
        event.description ? sentence(`The description says: ${flat(event.description)}`) : "",
        QUESTION.create_event,
      ].filter(Boolean).join(" "),
    },
  };
}

function eventLine(event: EventOnCall): string {
  return `${flat(event.title)}, now ${event.end ? `from ${spokenTime(event.start)} to ${spokenTime(event.end)}` : `on ${spokenTime(event.start)}`}, in your ${event.accountId} calendar`;
}

function eventEffects(event: EventOnCall): string[] {
  return [
    event.repeats ? "It is one of a repeating series, and only that one changes." : "",
    event.attendeeCount > 0 ? `${event.attendeeCount === 1 ? "The other person invited" : `The ${event.attendeeCount} other people invited`} will be told by Google Calendar.` : "",
  ].filter(Boolean);
}

async function planMove(input: { event_title?: unknown; date?: unknown; new_start?: unknown; new_end?: unknown }): Promise<Planned> {
  if (!config.sendOnCommandEnabled) return no("Moving events is switched off.");
  const plan = await planMoveForCall({
    eventTitle: words(input.event_title), date: words(input.date) || undefined, newStart: words(input.new_start), newEnd: words(input.new_end) || undefined,
  });
  if (!plan.ok) return no(plan.text);
  const { move } = plan;
  return {
    ok: true,
    offer: {
      kind: "move_event",
      target: calendarTarget(move.event),
      details: move satisfies MoveOnCall,
      fingerprint: digest(move),
      readback: [
        `This moves ${eventLine(move.event)}. The new time is from ${spokenTime(move.startIso)} to ${spokenTime(move.endIso)}.`,
        ...eventEffects(move.event),
        QUESTION.move_event,
      ].join(" "),
    },
  };
}

async function planDelete(input: { event_title?: unknown; date?: unknown }): Promise<Planned> {
  const plan = await planDeleteForCall({ eventTitle: words(input.event_title), date: words(input.date) || undefined });
  if (!plan.ok) return no(plan.text);
  return {
    ok: true,
    offer: {
      kind: "delete_event",
      target: calendarTarget(plan.event),
      details: plan.event satisfies EventOnCall,
      fingerprint: digest(plan.event),
      readback: [`This deletes ${eventLine(plan.event)}.`, ...eventEffects(plan.event), QUESTION.delete_event].join(" "),
    },
  };
}

function leadOffer(id: number): Planned {
  const waiting = leadCallForCall(id);
  if (!waiting) return no("That call is no longer waiting for his approval.");
  return {
    ok: true,
    offer: {
      kind: "lead_call",
      target: leadTarget(waiting.call.lead_id),
      details: { leadCallId: id } satisfies LeadDetails,
      fingerprint: digest([id, waiting.readback]),
      readback: `${flat(waiting.readback)} ${QUESTION.lead_call}`,
    },
  };
}

function plan(kind: unknown, input: Record<string, unknown>, call: VoiceCallTurn, api: Api, turn: Parameters<MetaTool["handler"]>[1]): Promise<Planned> {
  switch (kind) {
    case "send_email": return planEmail(words(input.draft_id));
    case "create_event": return planCreate(Number(input.approval_id));
    case "move_event": return planMove(input);
    case "delete_event": return planDelete(input);
    case "lead_call": return planLeadCall(input, call, api, turn);
    default: return Promise.resolve(no("kind must be send_email, create_event, move_event, delete_event or lead_call."));
  }
}

async function planLeadCall(input: Record<string, unknown>, call: VoiceCallTurn, api: Api, turn: Parameters<MetaTool["handler"]>[1]): Promise<Planned> {
  const leadId = words(input.lead_id);
  if (!/^\d{1,30}$/.test(leadId)) return no("lead_call needs the lead_id find_crm_leads returned in this turn.");
  let id: number | undefined;
  // The same request as on Telegram, card included: his yes here and a tap there use up one record.
  const text = await requestLeadCall({ leadId, again: input.again === true }, turn, {
    api, asked: { chatId: config.ownerTelegramId, messageId: call.updateId }, onCard: (made) => { id = made; },
  });
  return id === undefined ? no(text) : leadOffer(id);
}

/** What the test lets through: an email to himself, an event with no attendees at all, and a call to
 *  a test lead, which requestLeadCall has checked. Moves and deletions never get this far. */
async function testRefusal(offer: Offer): Promise<string | undefined> {
  if (offer.kind === "lead_call") return undefined;
  const people = offer.people ?? [];
  return (offer.kind === "send_email" ? await onlyHimself(people) : people.length === 0)
    ? undefined
    : `During the test, ${offer.kind === "send_email" ? "only an email to his own connected mailboxes" : "only an event with no attendees, not even his own addresses,"} can be approved on a call. It waits on its card in Telegram, where he can approve it: tell him so.`;
}

/** What the action's records say now, in the form its offer was made from. */
async function fingerprintNow(offer: VoiceApproval): Promise<string | undefined> {
  const details = JSON.parse(offer.details) as unknown;
  switch (offer.kind) {
    case "send_email": {
      const now = await readDraftForCall((details as EmailDetails).draftId);
      return now.ok ? now.draft.fingerprint : undefined;
    }
    case "create_event": {
      const now = await readEventForCall((details as CreateDetails).actionId);
      return now.ok ? now.event.fingerprint : undefined;
    }
    case "lead_call": {
      const now = leadOffer((details as LeadDetails).leadCallId);
      return now.ok ? now.offer.fingerprint : undefined;
    }
    default:
      // Google itself refuses the change when the event is no longer the version read out (If-Match).
      return digest(details);
  }
}

function carryOut(offer: VoiceApproval, api: Api): Promise<SpokenOutcome> {
  const details = JSON.parse(offer.details) as unknown;
  switch (offer.kind) {
    case "send_email": {
      const { draftId, recentSends } = details as EmailDetails;
      return sendDraftApprovedOnCall({
        approvalId: offer.id, draftId, fingerprint: offer.fingerprint,
        acknowledged: new Map(recentSends.map(({ email, deliveryIds }) => [email, deliveryIds])),
      });
    }
    case "create_event":
      return createEventApprovedOnCall({ approvalId: offer.id, actionId: (details as CreateDetails).actionId, fingerprint: offer.fingerprint });
    case "move_event":
      return moveApprovedOnCall(offer.id, details as MoveOnCall);
    case "delete_event":
      return deleteApprovedOnCall(offer.id, details as EventOnCall);
    case "lead_call":
      return placeLeadCallApprovedOnCall(offer.id, (details as LeadDetails).leadCallId, api);
  }
}

const refused = (content: string): MetaToolResult => ({ content: `Nothing was done. ${content}`, isError: true });

export function voiceApprovalTools(api: Api): MetaTool[] {
  return [
    {
      definition: {
        type: "function",
        name: "propose_voice_action",
        description:
          "On this phone call, ask Vishnu to approve one action that is ready: sending an email draft that waits for his approval, creating a proposed event, moving or deleting a calendar event, or an automated call to a CRM lead. Use it when he wants that action done, also when he asked for it to be done right away. It does nothing yet: code reads all of it out to him with the question, and that ends your turn. Prepare the email or the event first with your usual tools, and for a lead run find_crm_leads in this same turn, narrow enough to return only that lead. After any change to what was read out, propose it again. One action at a time; a new proposal replaces the one before.",
        inputSchema: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["send_email", "create_event", "move_event", "delete_event", "lead_call"] },
            draft_id: { type: "string", description: "send_email: the draft's id." },
            approval_id: { type: "integer", description: "create_event: the proposed event's approval_id, from your context." },
            event_title: { type: "string", description: "move_event, delete_event: the title of the event he means." },
            date: { type: "string", description: "move_event, delete_event: the day it is on now, YYYY-MM-DD, when he gave it." },
            new_start: { type: "string", description: "move_event: the new start, ISO 8601 with +05:30." },
            new_end: { type: "string", description: "move_event: the new end, only when he gave one. Otherwise its length is kept." },
            lead_id: { type: "string", description: "lead_call: the id find_crm_leads returned in this turn." },
            again: { type: "boolean", description: "lead_call: true only when his own words ask for another call to a lead that was just called." },
            say_first: { type: "string", description: "Said before the readback, only when he also asked something else: the answer to that, in one or two spoken sentences. Never about this action." },
          },
          required: ["kind"],
        },
      },
      handler: async (raw, turn) => {
        const { voice: call } = turn;
        const mode = call && approvalMode(call);
        if (!call || !mode) return refused("Actions can't be approved on this call. What is prepared waits on Telegram.");
        if (turn.noChanges) return refused("He asked for nothing to be changed.");
        const input = (raw ?? {}) as Record<string, unknown>;
        if (mode === "test" && (input.kind === "move_event" || input.kind === "delete_event")) {
          return refused("Moving and deleting events can't be approved on a call during the test. He can ask for it on Telegram.");
        }
        const planned = await plan(input.kind, input, call, api, turn);
        if (!planned.ok) return refused(planned.text);
        const { offer } = planned;
        const outside = mode === "test" ? await testRefusal(offer) : undefined;
        if (outside) return refused(outside);
        if (voiceApprovalInDoubt(offer.target)) {
          return refused("He already approved this on a call, and whether it went through isn't confirmed. Look at the current records and tell him; never do it again from here.");
        }
        const id = createVoiceApproval({
          call_uuid: call.callUuid,
          kind: offer.kind,
          target: offer.target,
          details: JSON.stringify(mode === "test" ? { ...(offer.details as object), ...TEST_MARK } : offer.details),
          fingerprint: offer.fingerprint,
          readback: offer.readback,
          proposed_by: call.identity,
          caller_turns: callerTurnCount(call.transcript ?? []),
        });
        console.log(`Voice approval ${id}: prepared kind=${offer.kind} call=${callRef(call.callUuid)}${mode === "test" ? " test=true playback=not_verified" : ""}`);
        const first = words(input.say_first);
        return { content: "This is read out to him now.", stop: first ? `${first}\n\n${offer.readback}` : offer.readback };
      },
    },
    {
      definition: {
        type: "function",
        name: "confirm_voice_action",
        description:
          "Carry out the action that was read out to Vishnu on this phone call, once what he says now approves it. Judge that as you would on Telegram, from his own words in the call transcript and what they answer: any natural yes to it counts, and no particular phrase is needed. A question, a change he wants, a yes to something else, or a readback that the transcript shows he didn't hear is not approval. BotCompose's paraphrase alone never is. Code carries out exactly what was read out, once, and tells him how it ended.",
        inputSchema: {
          type: "object",
          properties: { offer_id: { type: "integer", description: "The offer's id, from your context." } },
          required: ["offer_id"],
        },
      },
      handler: (raw, turn) => confirm(Number((raw as { offer_id?: unknown } | null)?.offer_id), turn, api),
    },
  ];
}

async function confirm(id: number, turn: Parameters<MetaTool["handler"]>[1], api: Api): Promise<MetaToolResult> {
  const { voice: call } = turn;
  const mode = call && approvalMode(call);
  if (!call || !mode || !call.transcript) return refused("Actions can't be approved on this call. What is prepared waits on Telegram.");
  if (turn.noChanges) return refused("He asked for nothing to be changed.");
  const offer = Number.isSafeInteger(id) ? getVoiceApproval(id) : undefined;
  if (!offer || offer.call_uuid !== call.callUuid) return refused("Nothing with that offer_id was read out on this call.");
  if (offer.status === "prepared" || offer.proposed_by === call.identity) {
    return refused("It hasn't been read out to him yet, so he can't have approved it. Propose it again.");
  }
  if (offer.status !== "offered") return refused(`That offer can't be used: ${offerState(offer)}`);
  // A request left over from before a restart is not a yes he is giving now.
  if (!takenInHere(call.identity)) return refused("This request came in before a restart. Read the action out again.");
  if (offer.offered_at === null || call.receivedAt <= offer.offered_at || !answeredReadback(call.transcript, offer.caller_turns, actionRead(offer))) {
    console.log(`Voice approval ${offer.id}: refused, the transcript doesn't show the whole readback and then an answer`);
    return refused("The call's transcript doesn't show all of it being read out and him answering after that: it may have been shortened, reworded or cut off. Propose it again so that he hears it. If that has already been tried on this call, tell him he can approve it or ask for it on Telegram.");
  }
  if (await fingerprintNow(offer) !== offer.fingerprint) {
    closeVoiceApproval(offer.id, "changed after it was read out");
    return refused("It changed after it was read out, or is no longer waiting. Check its current state, and propose it again if he still wants it.");
  }
  const over = testOver(offer.id);
  if (over) return refused(`It can't be approved here any more: ${over}. It waits on Telegram.`);
  // He spoke again while this was being checked: what he says now decides, and the offer stands.
  if (turnStopped()) return refused("He spoke again, or stopped it, before it started.");
  if (!claimVoiceApproval(offer.id, { callUuid: call.callUuid, identity: call.identity, receivedAt: call.receivedAt, fingerprint: offer.fingerprint })) {
    return refused("Its approval was already used, or the same action is under way.");
  }
  console.log(`Voice approval ${offer.id}: claimed kind=${offer.kind} call=${callRef(call.callUuid)}${mode === "test" ? " test=true playback=not_verified" : ""}`);
  let outcome: SpokenOutcome;
  try {
    // Once it has begun to write, all of it is finished and recorded, whatever he says meanwhile.
    outcome = await asOneChange(async () => {
      const ended = await carryOut(offer, api);
      return ended.status === "failed" && turnStopped() ? { status: "failed", text: STOPPED_FIRST } : ended;
    });
  } catch (error) {
    console.error(`Voice approval ${offer.id}: failed (${error instanceof Error ? error.name : "UnknownError"})`);
    outcome = error instanceof SpokenApprovalError
      ? { status: "failed", text: "That wasn't done: the approval didn't match the action." }
      : error instanceof TurnStopped
      ? { status: "failed", text: STOPPED_FIRST }
      : { status: "unconfirmed", text: `Something went wrong while I was doing that, so ${UNKNOWN[offer.kind]}` };
  }
  finishVoiceApproval(offer.id, outcome.status, outcome.text);
  console.log(`Voice approval ${offer.id}: ${outcome.status}`);
  return told(outcome, offer);
}

/** A stop reaches an approved action only before its write begins. */
const STOPPED_FIRST = "That wasn't done: it was stopped before it started.";

/** The outcome is code's to say, above whatever Aadi adds. A sent email already has its line. */
function told(outcome: SpokenOutcome, offer: VoiceApproval): MetaToolResult {
  const journal = currentEmailTurn();
  if (journal && outcome.status !== "failed") journal.changed.add("confirm_voice_action");
  const saidBySend = outcome.status === "done" && offer.kind === "send_email";
  if (journal && outcome.status === "done" && !saidBySend) noteConfirmation(journal, outcome.text);
  if (outcome.status !== "done") noteEmailNotice(outcome.text);
  return {
    content: `${outcome.text} Code tells him this first, before your answer. Don't repeat it: add only what else he asked for or needs to know, in a sentence, or that you're done.${outcome.status === "unconfirmed" ? " Never try it again." : ""}`,
    isError: outcome.status !== "done",
  };
}

const UNKNOWN: Record<VoiceApprovalKind, string> = {
  send_email: "I can't confirm the email went out. Check your Sent mail.",
  create_event: "I can't confirm the event was created. Check your calendar.",
  move_event: "I can't confirm the event was moved. Check your calendar.",
  delete_event: "I can't confirm the event was deleted. Check your calendar.",
  lead_call: "I can't confirm whether the call was placed.",
};

function offerState(offer: VoiceApproval): string {
  switch (offer.status) {
    case "prepared": return "it was worked out but not read out to him, so it isn't approved and nothing was done.";
    case "offered": return "it was read out and waits for his answer.";
    case "claimed": return "he approved it and it is being carried out.";
    case "done": return `he approved it and it was done. ${offer.outcome ?? ""}`.trim();
    case "failed": return `he approved it, but it wasn't done. ${offer.outcome ?? ""}`.trim();
    case "unconfirmed": return `he approved it, and whether it happened isn't confirmed. ${offer.outcome ?? ""} Never do it again from here.`;
    case "closed": return `it is closed (${offer.outcome ?? "no longer open"}) and nothing was done.`;
  }
}

/** The state of approvals on this call, from their records, for Aadi's context. */
export function voiceApprovalContext(call: VoiceCallTurn): string {
  if (call.readOnly) {
    return "This request can only look things up: BotCompose sent neither a transcript nor an id with it, so a repeat of it couldn't be told apart. Nothing can be prepared, changed or approved here. If he wants that, say he can ask for it on Telegram.";
  }
  const mode = approvalMode(call);
  if (!mode && call.live) {
    return "Approvals on this call: not available. You can look things up, keep his memories, prepare emails and event proposals, and put a Call card for a lead on Telegram with request_lead_call. What needs his approval waits on its card there. Don't ask him to approve anything on this call, and don't say that you did it.";
  }
  if (!mode) {
    return "Approvals on this call: not available. You can look things up and prepare emails and event proposals; they wait on their cards in Telegram, where he approves them. Don't ask him to approve anything on this call, and don't say that you did it.";
  }
  const offer = latestVoiceApproval(call.callUuid);
  const events = cardsAwaitingApproval().filter((action) => action.type === "create_event").slice(0, 5)
    .map((action) => `approval_id ${action.id}: ${JSON.stringify(action.event_title ?? "")}, ${action.event_start ?? ""}`);
  return [
    "Approvals on this call: available. To send, create, move, delete or place a call, use propose_voice_action, which reads it out to him; when he then agrees, confirm_voice_action does it. Nothing else approves anything here.",
    mode === "test"
      ? "This is a test with limits set in code: on this call he can approve only an email to his own mailboxes, a new event with no attendees at all (not even his own addresses), or a call to a lead on the test list. Anything else you prepare waits on its card in Telegram; say so. For a lead use propose_voice_action alone, not request_lead_call too: it makes the card itself."
      : "",
    offer
      ? `The last action proposed on this call is offer_id ${offer.id} (${offer.kind}): ${offerState(offer)} Its readback, as data: ${JSON.stringify(offer.readback)}`
      : "Nothing has been read out for approval on this call yet, so nothing he says now approves an action.",
    events.length > 0 ? `Proposed events waiting for approval: ${events.join("; ")}.` : "",
  ].filter(Boolean).join("\n");
}

/**
 * Approvals the last process had taken but not finished. The action's own record says how it
 * ended where it has one; otherwise it stays unconfirmed. Nothing is carried out again.
 * Runs after the lead calls' own reconciliation (index.ts).
 */
export function settleInterruptedVoiceApprovals(): string[] {
  return claimedVoiceApprovals().map((offer) => {
    const status = recordedOutcome(offer);
    const text = status === "done"
      ? { send_email: "The email was sent.", create_event: "The event was created.", move_event: "", delete_event: "", lead_call: "The call was started." }[offer.kind]
      : status === "failed" ? "It wasn't done." : `I restarted while I was doing it, so ${UNKNOWN[offer.kind]}`;
    finishVoiceApproval(offer.id, status, text);
    console.log(`Voice approval ${offer.id}: ${status} at startup`);
    return `About what you approved on the phone (${WHAT[offer.kind]}): ${text}${status === "unconfirmed" ? " I won't try it again by myself." : ""}`;
  });
}

const WHAT: Record<VoiceApprovalKind, string> = {
  send_email: "sending an email", create_event: "creating an event", move_event: "moving an event",
  delete_event: "deleting an event", lead_call: "a call to a lead",
};

function recordedOutcome(offer: VoiceApproval): "done" | "failed" | "unconfirmed" {
  const details = JSON.parse(offer.details) as Partial<EmailDetails & LeadDetails>;
  if (offer.kind === "send_email" || offer.kind === "create_event") {
    const status = details.actionId === undefined ? undefined : getPendingAction(details.actionId)?.status;
    return status === "sent" || status === "created" ? "done" : "unconfirmed";
  }
  if (offer.kind === "lead_call") {
    const call = details.leadCallId === undefined ? undefined : getLeadCall(details.leadCallId);
    if (call?.status === "initiated") return "done";
    // Never taken, or stopped before anything was asked of the calling service.
    if (call?.status === "failed" || (call?.status === "awaiting_approval" && call.approved_at === null)) return "failed";
  }
  return "unconfirmed";
}
