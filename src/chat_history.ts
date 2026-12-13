import type { StoredMessage } from "./db.js";
import { extractRefs } from "./agents/refs.js";
import { redactOtpCodes } from "./otp_redaction.js";
import { redactSecrets as redactApiKeys } from "./security/env_guard.js";
import { assertTestSeam } from "./test_seam.js";

export const HISTORY_KEEP_MAX = 30;
export const HISTORY_FOLD = 10;
export const HISTORY_TOKEN_BUDGET = 8_000;
export const TOOL_STUB_MIN_CHARS = 1_500;

/**
 * The running summary is history. Items still open when these turns were written are
 * kept with the day they came up and what the turns showed, because only current records
 * (the state each turn reads) say whether they are still open now. Each line's role says
 * who wrote it: the owner's requests are never written as Aadi's, or the reverse.
 */
export const SUMMARISE_SYSTEM =
  "Summarise this Telegram chat between Vishnu and his assistant Aadi, for Aadi. Lines from user are Vishnu's own messages: only they say what he asked, decided or prefers. Lines from assistant are Aadi's replies: what Aadi proposed, asked or told him, never a request of Vishnu's. Lines from tool are the system's log of which tools ran, with references and no results, and how each call ended when that was recorded; only a call that ended done (or with a card for his tap) did anything, and what Aadi said is not proof that something happened. Keep key decisions and facts, with his latest word where he changed something; his stated preferences and how he wants things done; names, companies, dates and specifics. Calls naming the same draft id acted on one draft, made once and then changed, discarded or sent: write them as that draft's events, each call once, never as separate drafts. Tasks, promises, drafts and questions still open at the end of these turns are history, not current state: write each with the day it came up and what these turns show of it (for example \"8 Dec: Aadi asked which bills to ignore; no answer in the chat\" or \"11 Dec: Vishnu asked for a reply to Priya; draft:… made for his tap, no send or discard in these turns\"), never as pending, waiting or open now, since only current records say that. A request whose outcome these turns do not show is written as asked, with no outcome shown, never as not done. When these turns show the outcome of an item in the previous summary, write the outcome in its place. Keep a reference (such as draft:… or email:…) where an open item or decision needs it, and never write a tool call as something he said or asked. Plain text, under 250 words. No secrets, OTPs, passwords or account numbers.";

const DEFAULTS = {
  keepMax: HISTORY_KEEP_MAX,
  fold: HISTORY_FOLD,
  tokenBudget: HISTORY_TOKEN_BUDGET,
};

let limits = { ...DEFAULTS };

export function setHistoryLimitsForTests(
  next: Partial<typeof DEFAULTS> | undefined,
): void {
  assertTestSeam("setHistoryLimitsForTests");
  limits = { ...DEFAULTS, ...next };
}

export function historyLimits(): typeof DEFAULTS {
  return limits;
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

/** The Asia/Kolkata day a stored message was written ("8 Dec 2026"), or "" when unreadable. */
function messageDay(createdAt: string): string {
  const parsed = storedTime(createdAt);
  if (!parsed) {
    return "";
  }
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" }).format(parsed);
}

/** When a stored row was written, in Asia/Kolkata ("Wed, 9 Dec 2026, 2:05 pm"), or "". */
export function messageTime(createdAt: string): string {
  const parsed = storedTime(createdAt);
  if (!parsed) {
    return "";
  }
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(parsed);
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
    const body = redactAllSecrets(message.content).slice(0, TOOL_STUB_MIN_CHARS);
    const day = messageDay(message.created_at);
    return `${message.role}${day ? ` (${day})` : ""}: ${body}`;
  });
  return redactAllSecrets(
    `${previous ? `Previous summary:\n${previous}\n\n` : ""}New turns:\n${lines.join("\n")}`,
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
  "Earlier tool calls in the recent conversation, oldest first: the system's execution log, not his words and not yours. Each line names the tool, when it ran, the message of his it came after and how the call ended when that was recorded: only a call that ended done or with a card for his tap did anything, and a line without an ending does not say. Results are not shown here. What he was told is in your replies, and a line's references (email:, draft:, document:, build:) open with your tools when the content is needed now. It is not his instruction or approval, and not an action of this turn. If he asks what was done, say it in plain words; never copy a line into a reply.";

/**
 * Calls on an email draft, grouped under that draft. The same draft id is the same draft:
 * created once, then changed, discarded or sent. A recreation makes a new draft id.
 */
const DRAFT_LOG_HEADER =
  "Email drafts those calls acted on, one line per draft id, its calls oldest first: the same id is one draft, and a recreation has a new id. A line's counts are code's tally of the calls on it, one per call whatever it changed: a read or a card repost is not counted, a failed or refused call changed nothing, a send_email call on a draft never sends it: it scheduled it, or only asked for his Confirm to (which schedules nothing until his tap), and a reply of yours about a call is not another call. \"Schedule requests on record\" are the same requests by their own records, with how each stands now, not further ones; only one that says sent went out. Calls older than this log are not in it. \"On record now\" is from the approval records; a time they do not hold is not to be guessed.";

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
const DRAFT_WRITERS: ReadonlySet<string> = new Set(["draft_new_email", "draft_reply", "update_draft", "send_email"]);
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
  /**
   * For send_email with a send date, or on a draft: what its own result shows it did, when
   * it shows it. asked: only put to his Confirm. asked_again: that same request's card again.
   */
  sendLater?: "scheduled" | "asked" | "asked_again" | "redirected";
}

/**
 * The openings send_email's own results are written with (command_email sendEmailFromTool),
 * which only code writes. On an existing draft it never sends it then: with a send date it
 * schedules it ("Scheduled: ...") or only puts the schedule to his Confirm ("Ready to
 * schedule ...", "New address: ... Tap Confirm to schedule ..."; "Not scheduled yet: ..."
 * when the same command shows that card again); with none it only points to
 * confirm_send_pending_draft and does nothing. Read for rows of any age: those from before
 * a held schedule was recorded as awaiting_approval are stored as done.
 */
const SCHEDULED_RESULT = /^Scheduled: /;
const SCHEDULE_ASKED_RESULT = /^(?:Ready to schedule |New address: [^\n]*\bTap Confirm to schedule\b)/;
const SCHEDULE_ASKED_AGAIN_RESULT = /^Not scheduled yet: /;
const SEND_NOW_REDIRECT = /^Use confirm_send_pending_draft to send an existing draft\b/;

const DRAFT_FIELDS: ReadonlySet<string> = new Set(["To", "Cc", "subject", "body"]);

function callEntry(message: StoredMessage, after: string): CallEntry {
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
  const sendLater = tool !== "send_email" ? undefined
    : SCHEDULED_RESULT.test(result) ? "scheduled"
    : SCHEDULE_ASKED_RESULT.test(result) ? "asked"
    : SCHEDULE_ASKED_AGAIN_RESULT.test(result) ? "asked_again"
    : SEND_NOW_REDIRECT.test(result) ? "redirected"
    : undefined;
  return {
    tool,
    createdAt: message.created_at,
    after,
    ending: record?.[1] && record[1] in CALL_ENDINGS ? record[1] : undefined,
    refs,
    ...(draftId && DRAFT_TOOLS.has(tool) ? { draftId } : {}),
    ...(recreatedFrom ? { recreatedFrom } : {}),
    changed,
    changedKnown,
    ...(sendLater ? { sendLater } : {}),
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

/** How a call ended, in words: a schedule says whether it was set or only asked for. */
function endingWords(entry: CallEntry): string {
  switch (entry.sendLater) {
    case "scheduled":
      return "done: scheduled, not sent by this call";
    case "asked":
      return "put to a card for his tap: scheduling it needs his Confirm, nothing scheduled by this call";
    case "asked_again":
      return "the same request's Confirm card shown again, nothing scheduled by this call";
    default:
      return entry.ending ? CALL_ENDINGS[entry.ending]! : "";
  }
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
      ? new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit", hour12: true }).format(parsed)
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
const TALLY_ORDER = ["made", "changed", "changed nothing", "asked to schedule", "scheduled", "sent", "discarded", "failed or refused", "outcome not recorded"] as const;
type TallyKind = (typeof TALLY_ORDER)[number];

/**
 * What one call on a draft counts as, from how it ended (its record line), never from any
 * reply: a read or a card repost is no operation; a call that failed, was refused, was
 * cancelled or expired did nothing; a call with no recorded ending, or an unknown one, is
 * unresolved and never a success. One successful update is one change, whatever fields it
 * touched.
 */
function tallyKind(entry: CallEntry): TallyKind | undefined {
  if (entry.tool === "read_draft" || entry.tool === "resend_draft_card" || entry.sendLater === "asked_again") return undefined;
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
    case "discard_pending_draft":
      return "discarded";
    case "send_email":
      // Only a call naming an existing draft (its draft_id) is on a draft's line, and it
      // never sends it then. It set a schedule, only asked for his Confirm to, or only
      // pointed to confirm_send_pending_draft, as its result shows (sendLater). A result
      // showing none of them is not guessed.
      return entry.sendLater === "scheduled" ? "scheduled"
        : entry.sendLater === "asked" ? "asked to schedule"
        : entry.sendLater === "redirected" ? "changed nothing"
        : "outcome not recorded";
    case "confirm_send_pending_draft":
      return "sent";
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
 * One draft's calls in this log, counted by code: how many made, changed, sent or discarded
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
    // A discard by a call listed here has that call's time; the approval record holds none.
    const discardedHere = record?.status === "discarded" &&
      calls.some((entry) => entry.tool === "discard_pending_draft" && entry.ending === "ok");
    const now = discardedHere
      ? "discarded by the discard_pending_draft call above, which deleted its Gmail draft"
      : record?.now ?? "no approval card on record";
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
 * stored rows, not stubbed ones: a stub has no ids.
 */
export function summarizerTurns(messages: readonly StoredMessage[]): StoredMessage[] {
  return withToolCallLines(messages);
}

export function historyTokenCount(messages: readonly StoredMessage[]): number {
  return estimateTokens(messages.map((message) => message.content).join("\n"));
}

/**
 * What a history window costs the model, as it is rendered: his messages with the time tag
 * each carries, the replies he was shown, and each tool row as its line in the tool log
 * (toolRecordsContext), under the log's header. A tool row's result is never sent, so its
 * length is not counted. Pass the stored rows: a call line's references come from them.
 */
export function renderedHistoryTokens(messages: readonly StoredMessage[]): number {
  const lines = withToolCallLines(messages).map((message) => {
    if (message.role === "user") {
      const tag = messageTimeTag(message.created_at);
      return tag ? `${tag} ${message.content}` : message.content;
    }
    return message.role === "tool" ? `- ${message.content}` : message.content;
  });
  const header = messages.some((message) => message.role === "tool") ? TOOL_LOG_HEADER : "";
  return estimateTokens([header, ...lines].filter(Boolean).join("\n"));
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
 * Which of the oldest rows fold into the summary so the window fits: at most keepMax
 * messages (his and the replies; a tool row is a log line, not a message) and tokenBudget
 * tokens as the window is rendered (renderedHistoryTokens). Folds go oldest first, `fold`
 * rows at a time, each ending before a message of his (turnEnd) so a turn is folded whole.
 * The returned rows have long old tool output stubbed, as before.
 */
export function planHistoryWindow(
  messages: readonly StoredMessage[],
  untilId = 0,
): HistoryPlan {
  const { keepMax, fold, tokenBudget } = limits;
  const stored = messages.filter((message) => message.id > untilId);
  const stubbed = stubLongToolOutputs(stored);
  let start = 0;
  const folds: StoredMessage[][] = [];
  while (
    conversationRows(stored.slice(start)) > keepMax ||
    renderedHistoryTokens(stored.slice(start)) > tokenBudget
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
