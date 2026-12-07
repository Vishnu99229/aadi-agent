import {
  applyToSchedule,
  attendeesIn,
  contextScheduleForDraft,
  getPendingAction,
  lockedScheduleFor,
  lockedScheduleForDraft,
  savePendingAction,
  scheduleSyncNotice,
  tooLateText,
  type ScheduleSync,
} from "./action_context.js";
import { draftWriteInProgress, readDraftSnapshot } from "./approvals.js";
import { emailDeliveryUnsettled, getScheduledSend, reconcileClosedEmail, type ClosedEmailContext } from "./db.js";
import { groundGreeting, recipientGrounding } from "./email_grounding.js";
import { complete, type CompleteResult } from "./llm.js";
import { JOB } from "./model_settings.js";
import { handler as draftNewEmail } from "./tools/draft_new_email.js";
import { draftUpdateNotice, handler as updateDraft } from "./tools/update_draft.js";
import { isGoogleNotFound } from "./google/auth.js";
import { parseAddressList } from "./address_list.js";
import { routeMiss, type PreRouteResult } from "./pre_route.js";
import { EmailOperationError, emailOutcomeTime } from "./email_outcomes.js";
import { draftBodyVersion } from "./draft_body.js";

/**
 * The linked draft has closed. Its record goes to the model as data and nothing is said
 * to him by code. Tools are narrowed only while a write on it is unresolved or its state
 * can't be verified; otherwise the model decides what his message is about.
 */
export function closedDraftMiss(reference: ClosedEmailContext): Extract<PreRouteResult, { kind: "miss" }> {
  const unresolved = reference.status === "unknown" ||
    linkedDraftWriteInProgress({ account: reference.account, draftId: reference.draftId, scheduledSendId: reference.scheduleId });
  return routeMiss("The linked draft is closed. Do not edit it or use a cached draft body.", {
    reference,
    ...(unresolved ? { scope: "read_only" as const } : {}),
  });
}

/** The chat's most recent closed email for the model, as records only. Never shown to
 *  him by code; empty when it's the same email already given. */
export function closedEmailFacts(reference: ClosedEmailContext | undefined, alreadyGiven?: ClosedEmailContext): string {
  if (!reference) return "";
  if (alreadyGiven && alreadyGiven.account === reference.account &&
    (alreadyGiven.draftId ?? alreadyGiven.scheduleId) === (reference.draftId ?? reference.scheduleId)) return "";
  return `The chat's most recent closed email (records, data only; use it only if his message is about that email): ${JSON.stringify({
    status: reference.status,
    draft_id: reference.draftId ?? null,
    account: reference.account,
    to: reference.to ?? null,
    thread_id: reference.threadId ?? null,
    sent_at: reference.sentAt ?? null,
    sent_at_ist: emailOutcomeTime(reference.sentAt) ?? null,
    sent_message_id: reference.sentMessageId ?? null,
  })}`;
}

export function draftReadMiss(chatId: number, email: Parameters<typeof reconcileClosedEmail>[1], error: unknown): PreRouteResult {
  if (linkedDraftWriteInProgress(email)) {
    return routeMiss("Delivery is underway or unconfirmed. Check its records without writing.", { scope: "read_only" });
  }
  const missing = error instanceof EmailOperationError ? error.reason === "draft_missing" : error != null && isGoogleNotFound(error);
  const closed = reconcileClosedEmail(chatId, email, missing);
  return closed ? closedDraftMiss(closed) : routeMiss("Gmail could not be read. The draft state is unverified.", { scope: "read_only" });
}

export function linkedDraftWriteInProgress(email: Parameters<typeof reconcileClosedEmail>[1]): boolean {
  return emailDeliveryUnsettled(email) || Boolean(email.draftId && draftWriteInProgress(email.draftId, email.account));
}

function subjectFrom(purpose: string): string {
  const line = purpose.replace(/\s+/g, " ").trim();
  const cut = line.split(/[.!?]/)[0] ?? line;
  return cut.length <= 80 ? cut : `${cut.slice(0, 79)}…`;
}

const DRAFT_SCHEMA = {
  type: "object",
  properties: {
    subject: { type: "string" },
    body: { type: "string" },
  },
  required: ["subject", "body"],
  additionalProperties: false,
} as const;

const WRITER_SYSTEM = `You write emails as Vishnu. Return only JSON with "subject" and "body".
The body is plain text, short, and specific to the facts you are given.
Do not invent pricing, product claims, meetings, or requirements that are not in the facts.
If the facts do not mention a previous discussion, do not say there was one.
Do not add a sign-off. Match the situation: follow-up, proposal, or a first note.
No filler such as "I hope this email finds you well" or "just following up" when the facts already say what to ask.
If RECIPIENT NAME says none, the first line must be the NEUTRAL GREETING. Never invent the recipient's name.`;

/**
 * A revision changes an email Vishnu already has; it is not a new composition. Used when
 * the facts carry the current draft, so the writer starts from it and keeps its meaning.
 */
const REVISER_SYSTEM = `You revise an email Vishnu already wrote. Return only JSON with "subject" and "body".
This is a revision, not a new email: start from the current body and change only what his instruction asks.
Keep the email's purpose and every fact in it: people, prices, quantities, dates, deadlines, product names, commitments, and whether something is confirmed or only proposed.
Never add a meeting, request, claim or commitment that is not in the current body or his instruction. A new subject line is not a reason to change what the body says.
Shorter means fewer words for the same message. If the current body is already as short as it can be, keep its wording.
Return the current subject unless his instruction gives a new one. Do not add a sign-off, and do not add a greeting the current body does not have.
If the body has a greeting and RECIPIENT NAME says none, that greeting must be the NEUTRAL GREETING. Never invent the recipient's name.`;

const FACTS_LIMIT = 6000;

/** Keep the start of the facts and the latest instruction. Room for a whole ordinary email;
 *  only a very long one is clipped in the middle. A revision is never clipped: see below. */
function boundedFacts(facts: string): string {
  if (facts.length <= FACTS_LIMIT) {
    return facts;
  }
  return `${facts.slice(0, 4800)}\n…\n${facts.slice(-1200)}`;
}

/**
 * A rewrite of an existing draft that could not see, or could not return, the whole body.
 * Nothing was written. The guarded update_draft path (read_draft, then a versioned body) can
 * still make the change.
 */
export class WholeDraftUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WholeDraftUnavailableError";
  }
}

/** What the model is told when the quick rewrite hands a long draft to it. */
const WHOLE_DRAFT_HANDOFF =
  "The open draft is too long for the quick rewrite, so nothing was changed. To change its body, call read_draft on it, revise from the whole body it returns, and pass its body version to update_draft as base_version.";

/** The Gmail draft as it is saved now: the source for any revision, whatever the chat remembers. */
async function savedDraft(email: { draftId?: string; account: "work" | "personal" }): Promise<
  { to: string; cc: string; subject: string; body: string } | undefined
> {
  if (!email.draftId) {
    return undefined;
  }
  return readDraftSnapshot(email.draftId, email.account);
}

function withCurrentDraft(notes: readonly string[], body: string): string[] {
  return [...notes.filter((note) => !note.startsWith("Current draft:")), `Current draft:\n${body}`];
}

/** One email-agent call. Exported so tests can see which model was asked. A revision uses
 *  the reviser's rules on the same model role; it is still one call. */
export async function composeWithEmailAgent(
  facts: string,
  grounding?: { ownWords: string; toEmail: string; knownName?: string },
  mode: "compose" | "revise" = "compose",
): Promise<{ subject: string; body: string; modelKey?: string }> {
  const ground = grounding?.toEmail.includes("@")
    ? recipientGrounding(grounding.ownWords, grounding.toEmail, grounding.knownName)
    : undefined;
  // A revision rewrites a body Vishnu already has. Clipping its middle would write an email
  // without that part, so a revision that does not fit whole is not attempted at all.
  if (mode === "revise" && facts.length > FACTS_LIMIT) {
    throw new WholeDraftUnavailableError("the current draft does not fit the writer whole");
  }
  const result: CompleteResult = await complete({
    system: { cacheable: mode === "revise" ? REVISER_SYSTEM : WRITER_SYSTEM },
    messages: [{
      role: "user",
      content: ground
        ? `RECIPIENT NAME: ${ground.allowedName ?? "none, use a neutral greeting"}\nNEUTRAL GREETING: ${ground.line}\n\n${boundedFacts(facts)}`
        : boundedFacts(facts),
    }],
    tools: [],
    jsonSchema: DRAFT_SCHEMA,
    maxTokens: 500,
    role: JOB.draftRevision,
    task: "drafting",
  });
  // The provider's own record that the writer ran out of room: whatever came back is cut.
  if (result.stopReason === "max_tokens") {
    throw new WholeDraftUnavailableError("the writer stopped at its length limit");
  }
  const raw = result.textParts.join("").trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "");
  const parsed = JSON.parse(raw) as { subject?: unknown; body?: unknown };
  const subject = typeof parsed.subject === "string" ? parsed.subject.trim() : "";
  const body = typeof parsed.body === "string" ? parsed.body.trim() : "";
  if (!subject || !body) {
    throw new Error("email agent returned an empty draft");
  }
  return {
    subject,
    body: ground ? groundGreeting(body, ground.allowedName, ground.line) : body,
    modelKey: result.servedBy,
  };
}

/**
 * Turns a finished pending draft into one Gmail draft and its approval card.
 * A later note updates that same draft. This never sends.
 */
function revisionMode(text: string): "add" | "shorten" | "reword" | "replace" {
  if (/\b(?:shorter|brief|concise)\b/i.test(text)) {
    return "shorten";
  }
  if (/\b(?:wording|reword|rephrase|formal|tone|polish)\b/i.test(text)) {
    return "reword";
  }
  if (
    /\b(?:also|as well|add|mention|include)\b/i.test(text) &&
    !/\b(?:instead|change|actually|make that|correct)\b/i.test(text)
  ) {
    return "add";
  }
  return "replace";
}

function savedBody(email: { notes: string[]; purpose?: string; scheduledSendId?: number }): string {
  if (email.scheduledSendId) {
    const row = getScheduledSend(email.scheduledSendId);
    if (row) {
      try {
        const request = JSON.parse(row.request) as { finalBody?: string; instruction?: string };
        if (request.finalBody?.trim()) {
          return request.finalBody;
        }
        if (request.instruction?.trim()) {
          return request.instruction;
        }
      } catch {
        // The row stays as it is. The draft notes are the fallback.
      }
    }
  }
  const note = [...email.notes].reverse().find((item) => item.startsWith("Current draft:"));
  if (note) {
    return note.replace(/^Current draft:\n?/, "");
  }
  return email.purpose ?? "";
}

/**
 * Rewrites the open draft from Vishnu's correction and stores that text as the
 * scheduled copy. The Gmail draft is written first; update_draft refuses it if the
 * scheduled email is already going out, so nothing changes and he is told. A schedule
 * write that fails afterwards cancels the send instead of leaving the old wording queued.
 */
export async function reviseLinkedDraft(
  chatId: number,
  instruction: string,
  now = new Date(),
  options: { subject?: string } = {},
): Promise<string> {
  const result = await tryReviseLinkedDraft(chatId, instruction, now, options);
  return result.kind === "miss" ? result.notice ?? result.note : result.text;
}

export async function tryReviseLinkedDraft(
  chatId: number,
  instruction: string,
  now = new Date(),
  options: { subject?: string } = {},
): Promise<PreRouteResult> {
  const pending = getPendingAction(chatId, now);
  const email = pending?.email;
  if (!pending || !email) {
    return routeMiss("There is no open email to change.");
  }
  const closed = reconcileClosedEmail(chatId, email);
  if (closed) return closedDraftMiss(closed);
  const locked = lockedScheduleFor(email) ?? (email.draftId ? lockedScheduleForDraft(email.draftId, email.account) : undefined);
  if (locked) {
    return routeMiss(tooLateText(locked), { scope: "read_only" });
  }
  if (linkedDraftWriteInProgress(email)) {
    return routeMiss("Delivery is underway or unconfirmed. Check its records without writing.", { scope: "read_only" });
  }
  // The saved Gmail draft is the email being revised. The chat's copy may be older.
  let live: Awaited<ReturnType<typeof savedDraft>>;
  try {
    live = await savedDraft(email);
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Contextual revision could not read the draft (${errorType}).`);
    return draftReadMiss(chatId, email, error);
  }
  const current = live?.body.trim() ? live.body : savedBody(email);
  const currentSubject = live?.subject.trim() || email.subject;
  const mode = revisionMode(instruction);
  const rule =
    mode === "add"
      ? "Add the new fact. Keep every fact that is still true."
      : mode === "shorten"
        ? "Make the email shorter. Keep every requirement, commercial detail, name and date in the current body; cut only wording."
        : mode === "reword"
          ? "Change only the wording and tone as he asks. Keep every fact, requirement, name and date in the current body."
          : "Replace the fact he corrected. The old value must not remain as if it were still true. Do not invent pricing, channels, or dates that he did not state.";
  const newSubject = options.subject?.trim();
  let written: { subject: string; body: string };
  try {
    written = await composeWithEmailAgent(
      [
        `Current subject: ${currentSubject || "(none)"}`,
        // The new subject is settled already; it is not what the email is about now.
        newSubject ? `New subject (already set, not a reason to change the body): ${newSubject}` : "",
        `Current body:\n${current || "(empty)"}`,
        `Vishnu's correction:\n${instruction}`,
        rule,
        "Keep the same recipient. Do not add a sign-off.",
      ].filter(Boolean).join("\n\n"),
      {
        ownWords: instruction,
        toEmail: live?.to.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i)?.[0] ?? email.to[0]?.email ?? "",
        knownName: live?.to.split("<")[0]?.replace(/"/g, "").trim() || email.to[0]?.name,
      },
      "revise",
    );
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Contextual revision failed (${errorType}).`);
    if (error instanceof WholeDraftUnavailableError) {
      // Nothing was written. A Gmail draft can still be changed through read_draft and a
      // versioned update_draft; an email held only as a schedule cannot be read whole that way.
      return email.draftId
        ? routeMiss(WHOLE_DRAFT_HANDOFF)
        : routeMiss("The email is too long to rewrite here without losing part of it, so nothing was changed.", { scope: "read_only" });
    }
    return routeMiss("The draft revision writer failed before any write. The existing wording is still in place.", { scope: "read_only" });
  }
  const subject = newSubject || currentSubject?.trim() || written.subject;
  const notes = withCurrentDraft(email.notes, written.body);
  const notices: string[] = [];
  if (email.draftId) {
    const closed = reconcileClosedEmail(chatId, email);
    if (closed) return closedDraftMiss(closed);
    if (linkedDraftWriteInProgress(email)) {
      return routeMiss("Delivery is underway or unconfirmed. Check its records without writing.", { scope: "read_only" });
    }
    let result: string;
    try {
      // No To or Cc: a body rewrite keeps exactly the people the draft has now. It was
      // revised from the body read above, so it is written only if Gmail still holds that one.
      result = await updateDraft({
        draft_id: email.draftId,
        subject,
        body: written.body,
        ...(live ? { base_version: draftBodyVersion(email.account, email.draftId, live.body) } : {}),
      });
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`Contextual draft update failed (${errorType}).`);
      if (error instanceof EmailOperationError && error.reason === "body_not_read") {
        return routeMiss(error.message, { scope: "read_only" });
      }
      if (error != null && isGoogleNotFound(error)) return draftReadMiss(chatId, email, error);
      return routeMiss("The Gmail draft update did not return a confirmed result. Verify it by reading; do not retry a write.", { scope: "read_only" });
    }
    const notice = draftUpdateNotice(result);
    if (notice && !result.startsWith("{")) {
      // Refused before Gmail: the email was claimed while this was being written.
      const closed = reconcileClosedEmail(chatId, email);
      return closed ? closedDraftMiss(closed) : routeMiss(notice, { scope: "read_only" });
    }
    if (notice) {
      notices.push(notice);
    }
  }
  // A schedule this chat links to the email, bound to the draft or not.
  const scheduleId = contextScheduleForDraft(email);
  let sync: ScheduleSync = { kind: "none" };
  if (scheduleId) {
    sync = applyToSchedule(scheduleId, { subject, body: written.body });
    if (sync.kind === "too_late" && !email.draftId) {
      // Nothing else was written, so nothing changed at all.
      return routeMiss(tooLateText(sync), { scope: "read_only" });
    }
    const notice = scheduleSyncNotice(sync);
    if (notice && !notices.includes(notice)) {
      notices.push(notice);
    }
  }
  const keepSchedule = sync.kind === "synced" || (sync.kind === "none" && !email.scheduledSendId);
  const people = live?.to.trim() ? { to: attendeesIn(live.to), cc: attendeesIn(live.cc) } : {};
  const updated = { ...email, ...people, subject, notes };
  savePendingAction(
    chatId,
    {
      ...pending,
      email: keepSchedule ? updated : { ...updated, scheduledSendId: undefined, sendAt: undefined },
    },
    now,
  );
  const lead = email.draftId ? "Updated the draft." : "Updated the scheduled email.";
  if (notices.length > 0) {
    return { kind: "handled", text: `${lead} ${notices.join(" ")}` };
  }
  return { kind: "handled", text: sync.kind === "synced" && email.draftId ? `${lead} The scheduled copy matches it.` : lead };
}

export async function publishReadyDraft(
  chatId: number,
  now = new Date(),
): Promise<{ posted: boolean; draftId?: string; notice?: string; recovery?: PreRouteResult }> {
  const pending = getPendingAction(chatId, now);
  const email = pending?.email;
  if (!pending || pending.status !== "open" || !email || email.to.length === 0 || !email.purpose) {
    return { posted: false, recovery: routeMiss("The open email does not have enough information to publish a draft.") };
  }
  if (linkedDraftWriteInProgress(email)) {
    return { posted: false, recovery: routeMiss("The open email has an unresolved write. Check its status without writing.", { scope: "read_only" }) };
  }
  const to = email.to.map((item) => item.email).join(", ");
  const name = email.to[0]?.name || "there";
  // An existing draft is revised from what Gmail holds now, not from the chat's older copy.
  let live: Awaited<ReturnType<typeof savedDraft>>;
  try {
    live = await savedDraft(email);
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Contextual draft could not read the draft (${errorType}).`);
    return { posted: false, recovery: draftReadMiss(chatId, email, error) };
  }
  const notes = live?.body.trim() ? withCurrentDraft(email.notes, live.body) : email.notes;
  const facts = [
    `Recipient: ${name} <${email.to[0]?.email}>`,
    `Vishnu's instruction: ${email.purpose}`,
    notes.length ? `Notes:\n${notes.join("\n")}` : "",
    "Write the email. The To line is already chosen. Do not name a different recipient.",
  ].filter(Boolean).join("\n\n");
  const turn = {
    iteration: 1,
    calledTools: [] as string[],
    confirmation: { chatId, messageId: pending.confirmMessage },
    userText: "Draft the email. Do not send it.",
  };
  try {
    const written = await composeWithEmailAgent(
      email.draftId ? `${facts}\n\nRevise the email. Keep the same intent.` : facts,
      { ownWords: pending.ownerWords, toEmail: email.to[0]?.email ?? "" },
      email.draftId ? "revise" : "compose",
    );
    const body = written.body;
    if (email.draftId) {
      // Revised from the body read above: written only if Gmail still holds that one.
      const result = await updateDraft({
        draft_id: email.draftId, to, body,
        ...(live ? { base_version: draftBodyVersion(email.account, email.draftId, live.body) } : {}),
      });
      const refused = draftUpdateNotice(result);
      if (refused && !result.startsWith("{")) {
        return { posted: true, draftId: email.draftId, notice: refused };
      }
      // The rewritten body is now the scheduled copy too, so the old wording can't go out.
      const scheduleId = contextScheduleForDraft(email);
      const sync: ScheduleSync = scheduleId
        ? applyToSchedule(scheduleId, { body })
        : { kind: "none" };
      const notice = [refused, scheduleSyncNotice(sync)].filter(Boolean).filter((item, index, all) => all.indexOf(item) === index).join(" ");
      const kept = sync.kind === "synced" || sync.kind === "none" ? email : { ...email, scheduledSendId: undefined, sendAt: undefined };
      savePendingAction(chatId, { ...pending, email: { ...kept, notes: withCurrentDraft(email.notes, body) } }, now);
      return { posted: true, draftId: email.draftId, notice: notice || undefined };
    }
    const subject = written.subject || email.subject || subjectFrom(email.purpose);
    const created = await draftNewEmail(
      { to, subject, body, account: email.account, send_immediately: false },
      turn,
    );
    const draftId = /draft_id:\s*(\S+)/.exec(created)?.[1];
    if (!draftId) {
      return { posted: false };
    }
    // The new draft is the email from here on: his facts and people as before, plus the
    // draft exactly as written. A schedule stays only if it was made from this draft.
    const linked = getPendingAction(chatId, now)?.email;
    const ownSchedule = linked?.draftId === draftId ? linked.scheduledSendId : undefined;
    savePendingAction(
      chatId,
      {
        ...pending,
        email: {
          ...email,
          draftId,
          subject,
          notes: withCurrentDraft(email.notes, body),
          scheduledSendId: ownSchedule,
          sendAt: ownSchedule ? linked?.sendAt : undefined,
        },
      },
      now,
    );
    return { posted: true, draftId };
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Contextual draft failed (${errorType}).`);
    // Neither of these wrote anything: the draft could not be rewritten whole, or it
    // changed in Gmail after it was read.
    if (error instanceof WholeDraftUnavailableError && email.draftId) {
      return { posted: false, recovery: routeMiss(WHOLE_DRAFT_HANDOFF) };
    }
    if (error instanceof EmailOperationError && error.reason === "body_not_read") {
      return { posted: false, recovery: routeMiss(error.message, { scope: "read_only" }) };
    }
    return { posted: false, recovery: routeMiss("Draft publication did not produce a confirmed result. Check Gmail before any new write.", { scope: "read_only" }) };
  }
}
