import type { ExecutionEvidence, StoredMessage, StoredProvenance } from "./db.js";
import { extractRefs } from "./agents/refs.js";
import { redactOtpCodes } from "./otp_redaction.js";
import { redactSecrets as redactApiKeys } from "./security/env_guard.js";
import { isReceiptSpan, type ReplySpan } from "./provenance.js";
import { assertTestSeam } from "./test_seam.js";
import { OWNER_NAME } from "./profile.js";

/** Rows that go into the running summary at a time, once the window needs the room. */
export const HISTORY_FOLD = 10;
export const TOOL_STUB_MIN_CHARS = 1_500;

/**
 * The running summary is history. Items still open when these turns were written are
 * kept with the day they came up and what the turns showed, because only current records
 * (the state each turn reads) say whether they are still open now. Each line's role says
 * who wrote it: the owner's requests are never written as Aadi's, or the reverse.
 */
export const SUMMARISE_SYSTEM =
  `Summarise this Telegram chat between ${OWNER_NAME} and his assistant Aadi, for Aadi. Lines from user are ${OWNER_NAME}'s own messages: only they say what he asked, decided or prefers. Assistant lines are speech. Preserve who proposed, requested or claimed what, including in the previous summary. Email sends, schedules, cancellations and discards are reported speech here, even across folds. Keep the speaker, uncertainty and references; their actual outcomes come separately from records. Lines from tool are the system's log of which tools ran, with references and no results, and how each call ended when that was recorded; a call or card alone proves no delivery or change. An assistant line marked [no tool ran] is confirmed to be words only: keep what it discussed, advised or asked, and write any action it reports as Aadi's claim that no call carried out. A reply with neither that mark nor a tool line before it has no execution record either way: do not infer one. Each line carries the day it was written: a word such as today, tomorrow or last night counts from that day, so write the date it means. Keep key decisions and facts, with his latest word where he changed something; his stated preferences and how he wants things done; names, companies, dates and specifics. Group attempts by mailbox and draft id. Do not turn a request, card or claim into an outcome. Tasks, promises, drafts and questions still open at the end of these turns are history, not current state: write each with the day it came up and what these turns show of it (for example "8 Dec: Aadi asked which bills to ignore; no answer in the chat" or "11 Dec: ${OWNER_NAME} asked for a reply to Priya; draft:… made for his tap, no send or discard in these turns"), never as pending, waiting or open now, since only current records say that. A request whose outcome these turns do not show is written as asked, with no outcome shown, never as not done. Update older items with later reports, keeping the speaker and any uncertainty. Keep a reference (such as draft:… or email:…) where an open item or decision needs it, and never write a tool call as something he said or asked. Plain text, about 250 words, and longer only where a decision, preference, fact or open item would otherwise be lost. No secrets, OTPs, passwords or account numbers.`;

const DEFAULTS = {
  /** No limit of its own: what the model has room for decides (planHistoryWindow). */
  keepMax: Infinity,
  fold: HISTORY_FOLD,
  tokenBudget: Infinity,
};

let limits = { ...DEFAULTS };

export function setHistoryLimitsForTests(
  next: Partial<typeof DEFAULTS> | undefined,
): void {
  assertTestSeam("setHistoryLimitsForTests");
  limits = { ...DEFAULTS, ...next };
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function redactSecrets(text: string): string {
  // One-time codes next to a code word (otp_redaction.ts is the one place they are recognised).
  return redactOtpCodes(text)
    .replace(/\b(password|passwd|passcode)\b[:\s=]*\S+/gi, "$1 [redacted]")
    .replace(/\b(account(?:\s+number)?|a\/c|acct)[:\s#.-]*\d{6,}\b/gi, "$1 [redacted]")
    .replace(/\b(?:\d[ -]*){12,19}\b/g, "[redacted]");
}

// PII first, then API keys. PII rules anchor on labels (password/otp/account);
// Bearer greedily eats the next token, so running it first would swallow
// "password" in "Bearer password hunter2" and leave the value bare.
export function redactAllSecrets(text: string): string {
  return redactApiKeys(redactSecrets(text));
}

/** When a stored message was written: SQLite's UTC "YYYY-MM-DD HH:MM:SS", or an ISO time. */
function storedTime(createdAt: string): Date | undefined {
  const parsed = new Date(createdAt.includes("T") ? createdAt : `${createdAt.replace(" ", "T")}Z`);
  return Number.isFinite(parsed.getTime()) ? parsed : undefined;
}

// Made once: making one costs far more than using it, and a window's times are written several times a turn.
const DAY = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });
const DAY_AND_TIME = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kolkata",
  weekday: "short",
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});
const TIME = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit", hour12: true });

/** The Asia/Kolkata day a stored message was written ("8 Dec 2026"), or "" when unreadable. */
function messageDay(createdAt: string): string {
  const parsed = storedTime(createdAt);
  if (!parsed) {
    return "";
  }
  return DAY.format(parsed);
}

/** When a stored row was written, in Asia/Kolkata ("Wed, 9 Dec 2026, 2:05 pm"), or "". */
export function messageTime(createdAt: string): string {
  const parsed = storedTime(createdAt);
  if (!parsed) {
    return "";
  }
  return DAY_AND_TIME.format(parsed);
}

/**
 * When he sent an earlier message, as the tag it carries in the model's history
 * ("[Wed, 9 Dec 2026, 2:05 pm]"), or "" when the stored time is unreadable. Only his
 * messages carry it: the model writes Aadi's turns and would copy a tag there into its
 * replies. Taken from the stored time, so the history reads the same on every turn.
 */
export function messageTimeTag(createdAt: string): string {
  const when = messageTime(createdAt);
  return when ? `[${when}]` : "";
}

export function buildSummarizerInput(
  older: StoredMessage[],
  previous: string,
): string {
  const lines = older.map((message) => {
    const body = redactAllSecrets(message.content);
    const day = messageDay(message.created_at);
    return `${message.role}${day ? ` (${day})` : ""}: ${body}`;
  });
  return redactAllSecrets(
    `${previous ? `Previous conversation summary (retain attribution, not execution evidence):\n${previous}\n\n` : ""}New turns:\n${lines.join("\n")}`,
  );
}

export function userMessagesAfter(
  messages: readonly StoredMessage[],
  index: number,
): number {
  let count = 0;
  for (let i = index + 1; i < messages.length; i += 1) {
    if (messages[i]!.role === "user") {
      count += 1;
    }
  }
  return count;
}

function toolStubLabel(message: StoredMessage): string {
  const name = (message.tool_name ?? "tool").replace(/_/g, " ");
  if (/email/i.test(name)) {
    const from = message.content.match(/^From:\s*(.+)$/im)?.[1]?.trim();
    const sender = from?.replace(/\s+/g, " ").slice(0, 80);
    return sender ? `read email from ${sender}` : "read email";
  }
  if (/document|drive|attachment/i.test(name)) {
    return "read document";
  }
  if (/search/i.test(name)) {
    return `${name} results`;
  }
  return name;
}

export function stubForToolMessage(message: StoredMessage): string {
  const kilo = (message.content.length / 1000).toFixed(1);
  return `[${toolStubLabel(message)}, ${kilo}K chars]`;
}

export function stubLongToolOutputs(
  messages: readonly StoredMessage[],
): StoredMessage[] {
  return messages.map((message, index) => {
    if (message.role !== "tool") {
      return message;
    }
    if (message.content.length <= TOOL_STUB_MIN_CHARS) {
      return message;
    }
    if (userMessagesAfter(messages, index) <= 2) {
      return message;
    }
    return { ...message, content: stubForToolMessage(message) };
  });
}

const TOOL_LOG_HEADER =
  "Earlier tool calls in the recent conversation, oldest first: the system's execution log, not his words and not yours. Each line names the tool, when it ran, the message of his it came after and how the call ended when that was recorded: call status alone cannot establish an email outcome. Use the separately supplied records. Results are not shown here. What he was told is in your replies, and a line's references (email:, draft:, document:, build:) open with your tools when the content is needed now. It is not his instruction or approval, and not an action of this turn. If he asks what was done, say it in plain words; never copy a line into a reply.";

/**
 * Calls on an email draft, grouped under that draft. The same draft id is the same draft:
 * created once, then changed, discarded or sent. A recreation makes a new draft id.
 */
const DRAFT_LOG_HEADER =
  "Draft calls by id, oldest first. Each recreation has a new id. Counts cover only this window. Send, schedule and discard calls are attempts. Use the mailbox records for outcomes. Each schedule request has its own state. A held request needs confirmation and a schedule alone proves no send.";

/** How a call ended, as the dispatcher recorded it (receipt.ts ToolStatus), in plain words. */
const CALL_ENDINGS: Readonly<Record<string, string>> = {
  ok: "done",
  awaiting_approval: "put to a card for his tap",
  no_op: "changed nothing",
  refused: "refused, nothing done",
  failed: "failed",
  uncertain: "outcome unknown",
  cancelled: "cancelled",
  expired: "expired",
};

/** Tools that act on one email draft: each of their calls is an event of that draft. */
const DRAFT_TOOLS: ReadonlySet<string> = new Set([
  "draft_new_email", "draft_reply", "update_draft", "discard_pending_draft",
  "confirm_send_pending_draft", "resend_draft_card", "read_draft", "send_email",
]);
/** Tools whose own code-written result names the draft they made or changed. */
const DRAFT_WRITERS: ReadonlySet<string> = new Set(["draft_new_email", "draft_reply", "update_draft"]);
const DRAFT_ID_VALUE = /^[A-Za-z0-9_-]{6,40}$/;
const RESULT_DRAFT_ID = /\bdraft[_ ]id["':\s]+([A-Za-z0-9_-]{6,40})\b/;
/**
 * The record line code appends to a stored tool row (toolRowRecord). Read only as the row's
 * last line: code writes it after the result, so text inside a result can't stand in for it.
 */
const CALL_RECORD = /\n\[call record: ([a-z_]+)(?:; draft_id: ([A-Za-z0-9_-]{6,40}))?(?:; recreated_from: ([A-Za-z0-9_-]{6,40}))?\]$/;

/**
 * The line code appends to a tool row it stores: how the call ended, from the dispatcher's
 * own status, and the email draft it acted on. The draft is the id the tool's own result
 * reports for a tool that makes or changes one, else the draft_id it was called with; a
 * recreation also names the discarded draft it came from. Identifiers only: no argument
 * text, no result text.
 */
export function toolRowRecord(tool: string, input: unknown, content: string, status: string): string {
  const values = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const named = typeof values.draft_id === "string" && DRAFT_ID_VALUE.test(values.draft_id.trim()) ? values.draft_id.trim() : "";
  // A refused or failed write made nothing: its draft is the one it was called with, if any.
  const reported = DRAFT_WRITERS.has(tool) && status !== "refused" && status !== "failed"
    ? RESULT_DRAFT_ID.exec(content)?.[1] ?? ""
    : "";
  const draftId = DRAFT_TOOLS.has(tool) ? reported || named : "";
  const recreation = tool === "draft_new_email" && values.recreate_discarded_draft && typeof values.recreate_discarded_draft === "object"
    ? (values.recreate_discarded_draft as { draft_id?: unknown }).draft_id
    : undefined;
  const from = typeof recreation === "string" && DRAFT_ID_VALUE.test(recreation.trim()) ? recreation.trim() : "";
  // Every ToolStatus is listed; anything else is recorded as unknown, never as a success.
  const ending = status in CALL_ENDINGS ? status : "uncertain";
  return `\n[call record: ${ending}${draftId ? `; draft_id: ${draftId}` : ""}${from ? `; recreated_from: ${from}` : ""}]`;
}

/** What the approval records hold about one draft now, for its line in the log. */
export interface DraftOnRecord {
  /** Its mailbox, recipient and subject, as the record holds them. */
  label: string;
  /** When its first approval card was made, or "". */
  firstCard: string;
  /** Waiting for his tap, or its final outcome. */
  now: string;
  /** Its latest card's status (pending_actions). */
  status: string;
  /** Every schedule asked for from it: how many, and the latest ones as they stand now. */
  schedules?: { total: number; latest: readonly string[] };
}

/** One stored tool row, as code reads it: never its result text. */
interface CallEntry {
  messageId: number;
  tool: string;
  createdAt: string;
  /** The time tag of the message of his it came after, or "". */
  after: string;
  /** How it ended, when recorded (rows from before the record line have none). */
  ending?: string;
  refs: string[];
  /** The email draft it acted on, when known. */
  draftId?: string;
  recreatedFrom?: string;
  /** For update_draft: the fields its own result says changed. */
  changed: string[];
  /** For update_draft: whether its result held a changed list at all. */
  changedKnown: boolean;
}

const DRAFT_FIELDS: ReadonlySet<string> = new Set(["To", "Cc", "subject", "body"]);

/**
 * What was read in a tool row, kept for as long as that row object is: every list made of one
 * window goes over the same rows, and results are long. Read again if the row's text changed.
 */
const readRows = new WeakMap<StoredMessage, { content: string; entry: Omit<CallEntry, "after"> }>();

function callEntry(message: StoredMessage, after: string): CallEntry {
  let read = readRows.get(message);
  if (read?.content !== message.content) {
    read = { content: message.content, entry: readRow(message) };
    readRows.set(message, read);
  }
  return { ...read.entry, after };
}

function readRow(message: StoredMessage): Omit<CallEntry, "after"> {
  const tool = (message.tool_name ?? "tool").replace(/[^\w.-]/g, "");
  const record = CALL_RECORD.exec(message.content);
  const result = record ? message.content.slice(0, record.index) : message.content;
  const refs = extractRefs(message.content);
  // A row with a record line: only the record says which draft (a refused write names none,
  // whatever its text mentions). A row stored before it: a draft tool's own result names its
  // draft, except a discard's, a send's or a card's, which stay unattributed, not guessed.
  const draftId = record
    ? record[2]
    : DRAFT_WRITERS.has(tool) ? RESULT_DRAFT_ID.exec(result)?.[1] : undefined;
  const recreatedFrom = record
    ? record[3]
    : tool === "draft_new_email" ? /^Recreated from discarded draft ([A-Za-z0-9_-]{6,40}) as a new draft/m.exec(result)?.[1] : undefined;
  let changed: string[] = [];
  let changedKnown = false;
  if (tool === "update_draft") {
    try {
      const parsed = JSON.parse(result) as { changed?: unknown };
      changedKnown = Array.isArray(parsed.changed);
      changed = Array.isArray(parsed.changed) ? parsed.changed.filter((field): field is string => typeof field === "string" && DRAFT_FIELDS.has(field)) : [];
    } catch {
      changed = [];
    }
  }
  return {
    messageId: message.id,
    tool,
    createdAt: message.created_at,
    ending: record?.[1] && record[1] in CALL_ENDINGS ? record[1] : undefined,
    refs,
    ...(draftId && DRAFT_TOOLS.has(tool) ? { draftId } : {}),
    ...(recreatedFrom ? { recreatedFrom } : {}),
    changed,
    changedKnown,
  };
}

function callEntries(messages: readonly StoredMessage[]): Array<{ message: StoredMessage; entry?: CallEntry }> {
  let after = "";
  return messages.map((message) => {
    if (message.role === "user") {
      after = messageTimeTag(message.created_at);
      return { message };
    }
    return message.role === "tool" ? { message, entry: callEntry(message, after) } : { message };
  });
}

// These tools can return ok after a redirect, card or partial change. Older
// rows lack effect identifiers. Never recover a delivery from their text.
const EMAIL_ATTEMPTS = new Set(["send_email", "confirm_send_pending_draft", "cancel_scheduled_send", "discard_pending_draft"]);

function endingWords(entry: CallEntry): string {
  // It only says that the job came back: how each agent ended is in the job's own records (turnItems).
  if (DELEGATING.has(entry.tool) && entry.ending === "ok") return "call finished";
  if (EMAIL_ATTEMPTS.has(entry.tool)) {
    if (entry.ending === "awaiting_approval") return "awaiting approval at this step";
    if (entry.ending === "refused") return "call refused";
    if (entry.ending === "failed") return "call failed; effects unknown";
    if (entry.ending === "uncertain") return "outcome uncertain";
    if (entry.ending === "no_op") return "no change by this call";
    if (entry.ending === "cancelled" || entry.ending === "expired") return `call ${entry.ending}`;
    return "attempt; see records for outcome";
  }
  return entry.ending ? CALL_ENDINGS[entry.ending]! : "";
}

function callLine(entry: CallEntry): string {
  const ending = endingWords(entry);
  const ran = messageTime(entry.createdAt);
  return [
    entry.tool,
    ran ? `, ran ${ran}` : "",
    entry.after ? `, after his message ${entry.after}` : "",
    ending ? `: ${ending}` : "",
    entry.refs.length > 0 ? `; references: ${entry.refs.join(", ")}` : "",
  ].join("");
}

/** The clock time of a stored row ("7:45 pm"), or its full time when the day differs. */
function eventTime(createdAt: string, previous: string | undefined): string {
  const day = messageDay(createdAt);
  if (previous !== undefined && day && day === messageDay(previous)) {
    const parsed = storedTime(createdAt);
    return parsed
      ? TIME.format(parsed)
      : "";
  }
  return messageTime(createdAt);
}

function draftEvent(entry: CallEntry, previous: string | undefined): string {
  const what = entry.tool === "draft_new_email"
    ? entry.recreatedFrom ? `draft_new_email recreated it from discarded draft ${entry.recreatedFrom}` : "draft_new_email made it"
    : entry.tool === "draft_reply"
      ? "draft_reply made it as a reply"
      : entry.tool === "update_draft" && entry.changed.length > 0
        ? `update_draft changed ${entry.changed.join(", ")}`
        : entry.tool;
  const when = eventTime(entry.createdAt, previous);
  const ending = endingWords(entry);
  return `${when ? `${when} ` : ""}${what}${ending ? ` (${ending})` : ""}`;
}

/** The order a draft's counts are written in, and their words. */
const TALLY_ORDER = ["made", "changed", "changed nothing", "email attempts", "failed or refused", "outcome not recorded"] as const;
type TallyKind = (typeof TALLY_ORDER)[number];

/**
 * What one call on a draft counts as, from how it ended (its record line), never from any
 * reply: a read or a card repost is no operation; a call that failed, was refused, was
 * cancelled or expired did nothing; a call with no recorded ending, or an unknown one, is
 * unresolved and never a success. One successful update is one change, whatever fields it
 * touched.
 */
function tallyKind(entry: CallEntry): TallyKind | undefined {
  if (entry.tool === "read_draft" || entry.tool === "resend_draft_card") return undefined;
  if (EMAIL_ATTEMPTS.has(entry.tool)) return "email attempts";
  switch (entry.ending) {
    case undefined:
    case "uncertain":
      return "outcome not recorded";
    case "failed":
    case "refused":
    case "cancelled":
    case "expired":
      return "failed or refused";
    case "no_op":
      return "changed nothing";
  }
  // Ended done, or with a card for his tap.
  switch (entry.tool) {
    case "draft_new_email":
    case "draft_reply":
      return "made";
    case "update_draft":
      return entry.changedKnown && entry.changed.length === 0 ? "changed nothing" : "changed";
    default:
      return undefined;
  }
}

/**
 * Tools whose call makes a draft. Not send_email: the draft on its Send card is never named
 * in its record (its result names no draft id), so its calls on a line act on an existing one.
 */
const DRAFT_MAKERS: ReadonlySet<string> = new Set(["draft_new_email", "draft_reply"]);

/**
 * One draft's calls in this log, counted by code: how many made, changed or targeted
 * it, and how many did nothing or have no recorded ending. When no call that makes a draft
 * is among them, it was made outside this log (earlier, or by another tool), and the counts
 * say they may not cover its whole history.
 */
function draftTally(calls: readonly CallEntry[]): string {
  const counts = new Map<TallyKind, number>();
  for (const entry of calls) {
    const kind = tallyKind(entry);
    if (kind) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const listed = TALLY_ORDER.flatMap((kind) => (counts.has(kind) ? [`${kind} ${counts.get(kind)}`] : []));
  const partial = calls.some((entry) => DRAFT_MAKERS.has(entry.tool))
    ? ""
    : "; its making is not among these calls, so they may not be its whole history";
  return `Counts: ${listed.length > 0 ? listed.join(", ") : "none (reads or card reposts only)"}${partial}`;
}

/**
 * Which tools ran in a history window, written by code, for the system context. A stored
 * tool row is the system's record of a call, not something Aadi said: replayed as assistant
 * text, the model took it for its own reply and copied its raw format (9 Dec 2026). Its
 * result is not repeated here either. A result can hold text from outside (an email, a web
 * page), and the system context is where the model's own instructions are, so outside text
 * there would be read with their weight. Each line carries only what code wrote: the tool's
 * name, when it ran, the time tag of the message of his it came after (the tag that message
 * carries in the history), how the call ended (the record line the dispatcher's status
 * wrote) and the ids extractRefs finds in the result. Content is opened with a tool in this
 * turn, so it comes back as a tool result, the place providers give outside data. Pass the
 * stored rows, not stubbed ones: a stub has no ids.
 *
 * With `draftOnRecord`, calls on an email draft are grouped into one line per draft id,
 * with what the approval records hold about it now: a draft made, changed three times and
 * discarded reads as one draft with five events, not as several drafts.
 */
export function toolRecordsContext(
  messages: readonly StoredMessage[],
  draftOnRecord?: (draftId: string) => DraftOnRecord | undefined,
): string {
  const entries = callEntries(messages).flatMap(({ entry }) => (entry ? [entry] : []));
  if (entries.length === 0) {
    return "";
  }
  const drafts = new Map<string, CallEntry[]>();
  const flat: string[] = [];
  for (const entry of entries) {
    if (draftOnRecord && entry.draftId) {
      drafts.set(entry.draftId, [...(drafts.get(entry.draftId) ?? []), entry]);
    } else {
      flat.push(`- ${callLine(entry)}`);
    }
  }
  const draftLines = [...drafts.entries()].map(([draftId, calls]) => {
    const record = draftOnRecord?.(draftId);
    const about = record
      ? ` (${record.label}${record.firstCard ? `; first card made ${record.firstCard}` : ""})`
      : "";
    const events = calls.map((entry, index) => draftEvent(entry, index > 0 ? calls[index - 1]!.createdAt : undefined));
    const now = record?.now ?? "no unique approval record identified";
    const asked = record?.schedules;
    const schedules = asked?.total
      ? ` Schedule requests on record: ${asked.total}${asked.total > asked.latest.length ? `, latest ${asked.latest.length}` : ""}: ${asked.latest.join("; ")}.`
      : "";
    return `- draft ${draftId}${about}: ${events.join("; ")}. ${draftTally(calls)}. On record now: ${now}.${schedules}`;
  });
  return [
    ...(flat.length > 0 || draftLines.length === 0 ? [TOOL_LOG_HEADER, ...flat] : [TOOL_LOG_HEADER]),
    ...(draftLines.length > 0 ? [DRAFT_LOG_HEADER, ...draftLines] : []),
  ].join("\n");
}

/** One message of his with what followed it, up to his next. */
interface Turn {
  /** The row id of his message. */
  messageId: number;
  tag: string;
  calls: CallEntry[];
  replies: StoredMessage[];
}

/** What he says on a call is kept with this before it. `during`: said while Aadi worked on what he said before. */
export function spokenTag(call: string, during = false): string {
  return `[By phone, call ${call}${during ? DURING_WORK : ""}]`;
}
const DURING_WORK = ", while you were working";
const SAID_DURING_WORK = new RegExp(`^\\[By phone, call [0-9a-f]{12}${DURING_WORK}\\] `);
/** Words of his that a turn took in while it ran: they are part of that turn, not a new one. */
export function addedDuringWork(message: Pick<StoredMessage, "role" | "content">): boolean {
  return message.role === "user" && SAID_DURING_WORK.test(message.content);
}

/** Rows Aadi sent unprompted: they can follow a turn without being part of it. */
const UNPROMPTED: ReadonlySet<string> = new Set(["outbound", "brief", "lead_call"]);

/** Rows before the window's first message of his belong to a turn it does not hold: left out. */
function turnsOf(messages: readonly StoredMessage[], evidence: ExecutionEvidence): Turn[] {
  const turns: Turn[] = [];
  for (const { message, entry } of callEntries(messages)) {
    // Words one turn took in and answered with the rest belong to that turn, as its calls and its reply do.
    if (turns.length > 0 && addedDuringWork(message)) continue;
    if (message.role === "user") turns.push({ messageId: message.id, tag: messageTimeTag(message.created_at), calls: [], replies: [] });
    else if (entry) turns.at(-1)?.calls.push(entry);
    else if (!UNPROMPTED.has(evidence.replies.get(message.id)?.source ?? "")) turns.at(-1)?.replies.push(message);
  }
  return turns;
}

/** How an execution that did not complete is put. A pending one waits in the current records. */
const UNFINISHED_SPANS: Readonly<Record<string, string>> = { failed: "failed", partial: "partly done", uncertain: "outcome uncertain" };

/** A reply span that states how an execution ended. */
type OutcomeSpan = ReplySpan & { execution: NonNullable<ReplySpan["execution"]> };

function outcomeSpans(stored: StoredProvenance | undefined): OutcomeSpan[] {
  return (stored?.spans ?? []).filter((span): span is OutcomeSpan =>
    span.execution !== undefined && (isReceiptSpan(span) || span.kind in UNFINISHED_SPANS));
}

function outcomeWords(spans: readonly OutcomeSpan[]): string {
  return [...new Set(spans.map(({ kind, execution }) => kind === "receipt"
    ? `verified${execution.state ? ` (${execution.state.replace(/[^\w ]/g, "")})` : ""}`
    : UNFINISHED_SPANS[kind]!))].join(", ");
}

/**
 * Confirmed: the loop counted no tool call in the turn when it stored the reply, and no tool
 * row or recorded execution says otherwise. Missing evidence never counts as this: a reply
 * from before the count was stored, one answered in code, or one whose record can't be read.
 */
function confirmedNoCalls(turn: Turn, evidence: ExecutionEvidence): boolean {
  return turn.calls.length === 0 && turn.replies.length > 0 && turn.replies.every((message) => {
    const stored = evidence.replies.get(message.id);
    return stored?.toolCalls === 0 && stored.spans.every((span) => !span.execution && (span.kind === "conversation" || span.kind === "statement"));
  });
}

/** What is known of a turn with no call or outcome to list. */
function withoutItems(turn: Turn, evidence: ExecutionEvidence): string {
  if (confirmedNoCalls(turn, evidence)) return "no tool ran";
  return turn.replies.some((message) => (evidence.replies.get(message.id)?.toolCalls ?? 0) > 0)
    ? "a call ran, which one is not recorded"
    : "not recorded";
}

/** Calls that run other agents' tools: an outcome in their turn may belong to that work. */
const DELEGATING: ReadonlySet<string> = new Set(["delegate_tasks", "continue_task"]);

/** How an agent's step of a job stands (agents/types.ts TaskState), in plain words. */
const STEP_STATES: Readonly<Record<string, string>> = {
  completed: "done",
  failed: "failed",
  rejected: "refused",
  canceled: "stopped",
  "input-required": "waiting for his answer",
  "auth-required": "waiting for his approval",
  submitted: "not finished",
  working: "not finished",
};

/**
 * The outcomes of one call: those that carry its execution id. For a tool row stored before ids
 * were kept, a receipt is matched by name only when nothing else fits: the turn's one call of
 * that tool, which ended ok, no delegated work, and one execution of it. A failure is never
 * matched by name: without the id it stays an outcome of its own (turnItems).
 */
function outcomesOf(entry: CallEntry, turn: Turn, outcomes: readonly OutcomeSpan[], evidence: ExecutionEvidence): OutcomeSpan[] {
  const executionId = evidence.calls.get(entry.messageId);
  if (executionId !== undefined) {
    return executionId === null ? [] : outcomes.filter(({ execution }) => execution.executionId === executionId);
  }
  const same = outcomes.filter(({ execution }) => execution.operation === entry.tool);
  const first = same[0];
  const oneExecution = first !== undefined && (same.length === 1 ||
    (first.execution.executionId !== null && same.every(({ execution }) => execution.executionId === first.execution.executionId)));
  const onlyCall = turn.calls.every((call) => call === entry || (call.tool !== entry.tool && !DELEGATING.has(call.tool)));
  const receiptsOnly = entry.ending === "ok" && same.every(({ kind }) => kind === "receipt");
  return oneExecution && onlyCall && receiptsOnly ? same : [];
}

/** The turn's calls, one per execution: a duplicate that joined a running call shares its id. */
function distinctCalls(turn: Turn, evidence: ExecutionEvidence): CallEntry[] {
  const seen = new Set<string>();
  return turn.calls.filter(({ messageId }) => {
    const executionId = evidence.calls.get(messageId);
    if (!executionId) return true;
    if (seen.has(executionId)) return false;
    seen.add(executionId);
    return true;
  });
}

/** A finished call with no execution of its own, of a tool that ran elsewhere in the turn: the
 *  dispatcher answered it from that run or a cached read. */
function ranNothingNew(entry: CallEntry, turn: Turn, evidence: ExecutionEvidence): boolean {
  return entry.ending === "ok" && evidence.calls.get(entry.messageId) === null &&
    turn.calls.some(({ tool, messageId }) => tool === entry.tool && typeof evidence.calls.get(messageId) === "string");
}

/**
 * What ran in one turn. An outcome no call can be shown to own (delegated work, or calls that
 * can't be told apart) is listed on its own, one entry per execution: never given to one of
 * several calls, and a failure never dropped because a call of the same tool also failed.
 * A job of the agents is listed by what its own records say of each agent, in place of its call.
 */
function turnItems(turn: Turn, evidence: ExecutionEvidence): string[] {
  const outcomes = turn.replies.flatMap((message) => outcomeSpans(evidence.replies.get(message.id)));
  const unclaimed = new Set(outcomes);
  const steps = evidence.jobs?.get(turn.messageId) ?? [];
  const calls = distinctCalls(turn, evidence).filter(({ tool, ending }) => steps.length === 0 || tool !== "delegate_tasks" || ending !== "ok");
  const items = calls.map((entry) => {
    const own = outcomesOf(entry, turn, outcomes, evidence);
    for (const span of own) unclaimed.delete(span);
    const ending = endingWords(entry);
    const finished = entry.ending === undefined || entry.ending === "ok";
    // A call that did not finish says so itself, beside any part of it that is on record.
    const words = own.some(({ kind }) => kind === "receipt")
      ? [outcomeWords(own), finished || own.some(({ kind }) => kind !== "receipt") ? "" : ending].filter(Boolean).join(", ")
      : ranNothingNew(entry, turn, evidence) ? "no new execution" : (finished && outcomeWords(own)) || ending || "ending not recorded";
    return `${entry.tool}${entry.draftId ? ` draft:${entry.draftId}` : ""}: ${words}`;
  });
  if (steps.length > 0) {
    items.push(`delegate_tasks: ${steps.map(({ agent, state }) => `${agent.replace(/[^\w.-]/g, "")} ${STEP_STATES[state] ?? "outcome unknown"}`).join(", ")}`);
  }
  const left = new Map<string, OutcomeSpan[]>();
  for (const span of unclaimed) {
    const { executionId, operation } = span.execution;
    const key = executionId === null ? `unidentified ${left.size}` : `${executionId} ${operation}`;
    left.set(key, [...(left.get(key) ?? []), span]);
  }
  for (const spans of left.values()) {
    const { executionId, operation } = spans[0]!.execution;
    const same = turn.calls.filter(({ tool }) => tool === operation);
    // With every id on record, none of those calls is the one; otherwise it can't be said.
    const known = executionId !== null && same.every(({ messageId }) => evidence.calls.has(messageId));
    const which = same.length === 0 ? "" : known ? " (a different call)" : " (which call is not recorded)";
    items.push(`${operation.replace(/[^\w.-]/g, "")}${which}: ${outcomeWords(spans)}`);
  }
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
  return [...counts].map(([item, count]) => (count > 1 ? `${item} x${count}` : item));
}

/** How a call ended when nothing about it is left open. */
const SETTLED: ReadonlySet<string> = new Set(["ok", "no_op", "refused", "failed", "cancelled", "expired"]);

/** A turn whose calls are all on record, in the order they were made, each with how it ended. */
export interface RecordedTurn {
  messageId: number;
  calls: Array<{ messageId: number; tool: string; outcome: string }>;
}

/**
 * The window's turns with nothing missing or in doubt about their calls: one finished reply,
 * which counted exactly the calls that are stored; an execution of its own for every call; a
 * recorded ending for each; and no outcome that belongs to none of them. Any other turn is left
 * out whole. The outcome is in the words of turnRecordsContext, from the same records.
 */
export function recordedTurns(messages: readonly StoredMessage[], evidence: ExecutionEvidence): RecordedTurn[] {
  return turnsOf(messages, evidence).flatMap((turn): RecordedTurn[] => {
    const answers = turn.replies.flatMap((message) => evidence.replies.get(message.id) ?? []).filter(({ source }) => source === "agent");
    const executions = new Set(turn.calls.flatMap(({ messageId }) => evidence.calls.get(messageId) ?? []));
    if (turn.calls.length === 0 || answers.length !== 1 || answers[0]!.toolCalls !== turn.calls.length || executions.size !== turn.calls.length) return [];
    const outcomes = turn.replies.flatMap((message) => outcomeSpans(evidence.replies.get(message.id)));
    if (outcomes.some(({ execution }) => execution.executionId === null || !executions.has(execution.executionId))) return [];
    const calls: RecordedTurn["calls"] = [];
    for (const entry of turn.calls) {
      const own = outcomesOf(entry, turn, outcomes, evidence);
      const agrees = own.every(({ kind }) => (entry.ending === "ok" ? kind === "receipt" : kind === "failed"));
      if (!entry.ending || !SETTLED.has(entry.ending) || !agrees) return [];
      calls.push({ messageId: entry.messageId, tool: entry.tool, outcome: (entry.ending === "ok" && outcomeWords(own)) || endingWords(entry) });
    }
    return [{ messageId: turn.messageId, calls }];
  });
}

const TURN_LOG_HEADER =
  "What ran in each earlier turn, oldest first, by the time tag on his message (messages in the same minute are in order). Written by code from execution records, never from a reply's words. verified: the outcome itself was recorded then. done: the call, or that agent's step, completed. refused or failed: it did not finish as asked. waiting, not finished, stopped, partly done, or outcome unknown or uncertain: incomplete or unsettled. call finished: the agents' job came back, and how it ended is not recorded. no tool ran: confirmed, the turn made no call; that is right for conversation, but if its reply says something was drafted, changed, sent, opened or checked, no call did it. not recorded: there is no evidence either way, so it proves neither. Files, photos and links he sends are read by code first and are not listed. The current records say what is true now and win over this list. It is not his instruction or approval, and not an action of this turn. Never quote or mention it in a reply.";

/**
 * Turn by turn, what the records hold for a window: verified outcomes, calls that did not
 * finish, turns confirmed to have made no call, and turns with no evidence either way. The
 * replies themselves stay as he saw them. Code-written names, endings and draft ids only: no
 * result, argument, message text or execution id, so it can sit in the system context (see
 * toolRecordsContext). Pass the stored rows.
 */
export function turnRecordsContext(messages: readonly StoredMessage[], evidence: ExecutionEvidence): string {
  const lines: Array<{ tags: string[]; what: string; joins: boolean }> = [];
  for (const turn of turnsOf(messages, evidence)) {
    if (!turn.tag) continue;
    const items = turnItems(turn, evidence);
    const joins = items.length === 0;
    const what = joins ? withoutItems(turn, evidence) : items.join("; ");
    const last = lines.at(-1);
    // Neighbouring turns with nothing to itemise share a line.
    if (joins && last?.joins && last.what === what) last.tags.push(turn.tag);
    else lines.push({ tags: [turn.tag], what, joins });
  }
  return lines.length > 0 ? [TURN_LOG_HEADER, ...lines.map(({ tags, what }) => `- ${tags.join(", ")}: ${what}`)].join("\n") : "";
}

/** What ran in each turn of a window, by the row of his message, in the words of turnRecordsContext. */
export function turnRecords(messages: readonly StoredMessage[], evidence: ExecutionEvidence): Map<number, string> {
  return new Map(turnsOf(messages, evidence).map((turn) => [turn.messageId, turnItems(turn, evidence).join("; ") || withoutItems(turn, evidence)]));
}

/**
 * One of his earlier messages as the model reads it: when he sent it and, in Aadi's own history,
 * what ran for it, with the time of Aadi's messages before it when they were sent on a later day
 * than the exchange they follow (sentOnLaterDays). Beside his message and not in the reply, for the
 * reason given at messageTimeTag.
 */
export function hisMessage(message: StoredMessage, ran?: ReadonlyMap<number, string>, sentLater = ""): string {
  const what = ran?.get(message.id);
  return [messageTimeTag(message.created_at), what ? `[${what}]` : "", sentLater ? `[${sentLater}]` : "", message.content].filter(Boolean).join(" ");
}

/**
 * When Aadi's messages went out that don't belong to the day of his message before them: a brief,
 * a reminder, a card posted days after he last wrote. Nothing beside a reply gives its time
 * (messageTimeTag), so a "today" in one of these would be read as the day of his message. The
 * times are given on his next message, by its id, and for those he has not written after yet in
 * `sinceHisLast`. They are the last of Aadi's messages before that point, oldest first.
 */
export function sentOnLaterDays(messages: readonly StoredMessage[]): { before: Map<number, string>; sinceHisLast: string } {
  const before = new Map<number, string>();
  let day = "";
  let later: string[] = [];
  const said = (): string =>
    later.length === 0 ? ""
      : later.length === 1 ? `Aadi's last message before this was sent ${later[0]}`
        : `Aadi's last ${later.length} messages before this were sent ${later.join("; ")}`;
  for (const message of messages) {
    if (message.role === "tool") continue;
    if (message.role === "user") {
      if (later.length > 0) before.set(message.id, said());
      later = [];
      day = messageDay(message.created_at);
    } else if (messageDay(message.created_at) !== day) {
      const when = messageTime(message.created_at);
      if (when) later.push(when);
    }
  }
  return { before, sinceHisLast: said() };
}

/** Where each reply in a window came from, as counts and message ids. See historyAttribution. */
export interface HistoryAttribution {
  turns: number;
  /** Turns with a recorded call or outcome. */
  ran: number;
  /** Turns confirmed to have made no call: ordinary conversation included. */
  noCall: number;
  /** Turns with no evidence either way. */
  notRecorded: number;
  /** The replies of the noCall turns, by message id. Whether one claims an action is not judged here. */
  noCallReplyIds: number[];
}

/**
 * What the model's history window is made of, for the log: counts and stored message ids from
 * the same records as turnRecordsContext. No message text, tool input or result is read or returned.
 */
export function historyAttribution(messages: readonly StoredMessage[], evidence: ExecutionEvidence): HistoryAttribution {
  const out: HistoryAttribution = { turns: 0, ran: 0, noCall: 0, notRecorded: 0, noCallReplyIds: [] };
  for (const turn of turnsOf(messages, evidence)) {
    out.turns += 1;
    if (confirmedNoCalls(turn, evidence)) {
      out.noCall += 1;
      out.noCallReplyIds.push(...turn.replies.map((message) => message.id));
    } else if (turnItems(turn, evidence).length > 0 || turn.replies.some((message) => (evidence.replies.get(message.id)?.toolCalls ?? 0) > 0)) {
      out.ran += 1;
    } else {
      out.notRecorded += 1;
    }
  }
  return out;
}

/**
 * The rows with each tool row's content replaced by its call line: the tool, when it ran,
 * the time tag of the message of his it came after, how it ended when recorded, and the
 * references (ids extractRefs finds) in its result. Written by code; no text of the result.
 */
function withToolCallLines(messages: readonly StoredMessage[]): StoredMessage[] {
  return callEntries(messages).map(({ message, entry }) => (entry ? { ...message, content: callLine(entry) } : message));
}

/**
 * The turns a conversation summary is written from. His messages and the replies he was
 * shown stay as stored, with the confirmations written above a reply and the draft cards
 * he saw. A tool row becomes its call line, with references and no result: the summary
 * goes into the system context on every later turn, so a raw result (an email, a web
 * page) folded into it would reach Aadi as if it were part of the conversation. Pass the
 * stored rows, not stubbed ones: a stub has no ids. A reply confirmed to have made no call is
 * marked, so its claims are not summarised as outcomes. A verified outcome is not marked: a
 * summary ages, and only the current records say what still holds.
 */
export function summarizerTurns(messages: readonly StoredMessage[], evidence?: ExecutionEvidence): StoredMessage[] {
  const rows = withToolCallLines(messages);
  if (!evidence) return rows;
  const wordsOnly = new Set(turnsOf(messages, evidence)
    .filter((turn) => confirmedNoCalls(turn, evidence))
    .flatMap((turn) => turn.replies.map((message) => message.id)));
  return rows.map((message) => (wordsOnly.has(message.id) ? { ...message, content: `[no tool ran] ${message.content}` } : message));
}

export function historyTokenCount(messages: readonly StoredMessage[]): number {
  return estimateTokens(messages.map((message) => message.content).join("\n"));
}

/**
 * What a history window costs the model, as it is rendered: his messages with the tags
 * each carries (hisMessage), the replies he was shown, and each tool row as its line in the tool log
 * (toolRecordsContext), under the log's header. A tool row's result is never sent, so its
 * length is not counted. With `evidence`, the turn record sent beside them (turnRecordsContext)
 * is counted too. Pass the stored rows: a call line's references come from them.
 */
export function renderedHistoryTokens(messages: readonly StoredMessage[], evidence?: ExecutionEvidence): number {
  const ran = evidence && turnRecords(messages, evidence);
  const later = sentOnLaterDays(messages).before;
  const lines = withToolCallLines(messages).map((message) => {
    if (message.role === "user") {
      return hisMessage(message, ran, later.get(message.id));
    }
    return message.role === "tool" ? `- ${message.content}` : message.content;
  });
  const header = messages.some((message) => message.role === "tool") ? TOOL_LOG_HEADER : "";
  const records = evidence ? turnRecordsContext(messages, evidence) : "";
  return estimateTokens([header, ...lines, records].filter(Boolean).join("\n"));
}

/** The rows the model reads as messages: his and the replies. Tool rows are log lines. */
function conversationRows(messages: readonly StoredMessage[]): number {
  return messages.filter((message) => message.role !== "tool").length;
}

export interface HistoryPlan {
  folds: StoredMessage[][];
  keep: StoredMessage[];
}

/**
 * Where a fold block that would end before row `end` ends instead: before his next message,
 * so a request of his is never folded while the calls and reply that answered it stay in
 * the window (the summary would then call a finished request open). A block only grows, by
 * at most `fold` rows, so folds never come more often; when no message of his starts within
 * that, or only the last row is left, it ends where it would have.
 */
function turnEnd(rows: readonly StoredMessage[], start: number, end: number, fold: number): number {
  for (let at = end; at < rows.length && at - start <= fold * 2; at += 1) {
    if (rows[at]!.role === "user") return at;
  }
  return end;
}

/**
 * Which of the oldest rows fold into the summary so the window fits in `room` tokens, as it is
 * rendered (renderedHistoryTokens). With no room given, nothing folds. Folds go oldest first,
 * `fold` rows at a time, each ending before a message of his (turnEnd) so a turn is folded whole.
 * The returned rows have long old tool output stubbed, as before.
 */
export function planHistoryWindow(
  messages: readonly StoredMessage[],
  untilId = 0,
  evidence?: ExecutionEvidence,
  room = Infinity,
): HistoryPlan {
  const { keepMax, fold } = limits;
  const tokenBudget = Math.min(limits.tokenBudget, room);
  const stored = messages.filter((message) => message.id > untilId);
  const stubbed = stubLongToolOutputs(stored);
  let start = 0;
  const folds: StoredMessage[][] = [];
  while (
    conversationRows(stored.slice(start)) > keepMax ||
    renderedHistoryTokens(stored.slice(start), evidence) > tokenBudget
  ) {
    const take = Math.min(fold, Math.max(0, stored.length - start - 1));
    if (take <= 0) {
      break;
    }
    const end = turnEnd(stored, start, start + take, fold);
    folds.push(stubbed.slice(start, end));
    start = end;
  }
  return { folds, keep: stubbed.slice(start) };
}
