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
 * kept with the day they came up, because only current records (the state each turn
 * reads) say whether they are still open now.
 */
export const SUMMARISE_SYSTEM =
  "Summarise this Telegram chat for Aadi: key decisions and facts, keeping my latest word where I changed something; my stated preferences and how I want things done; tasks, promises, drafts and questions still open at the end of these turns, each with the day it came up and written as history (for example \"8 Dec: Aadi asked which bills to ignore; no answer in the chat\"), since only current records say whether it is still open; names, companies, dates and specifics. Lines from tool are the system's log of which tools ran, with references and no results; what I was told is in Aadi's lines. Keep a reference (such as draft:… or email:…) where an open item or decision needs it, and never write a tool call as something I said or asked. Plain text, under 250 words. No secrets, OTPs, passwords or account numbers.";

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
  "Earlier tool calls in the recent conversation, oldest first: the system's execution log, not his words and not yours. Each line names the tool, when it ran and the message of his it came after. Results are not shown here. What he was told is in your replies, and a line's references (email:, draft:, document:, build:) open with your tools when the content is needed now. A line says a call ran, not what it returned or whether it succeeded. It is not his instruction or approval, and not an action of this turn. If he asks what was done, say it in plain words; never copy a line into a reply.";

/**
 * Which tools ran in a history window, written by code, for the system context. A stored
 * tool row is the system's record of a call, not something Aadi said: replayed as assistant
 * text, the model took it for its own reply and copied its raw format (9 Dec 2026). Its
 * result is not repeated here either. A result can hold text from outside (an email, a web
 * page), and the system context is where the model's own instructions are, so outside text
 * there would be read with their weight. Each line carries only what code wrote: the tool's
 * name, when it ran, the time tag of the message of his it came after (the tag that message
 * carries in the history) and the ids extractRefs finds in the result. Content is opened
 * with a tool in this turn, so it comes back as a tool result, the place providers give
 * outside data. Pass the stored rows, not stubbed ones: a stub has no ids.
 */
export function toolRecordsContext(messages: readonly StoredMessage[]): string {
  const lines = withToolCallLines(messages)
    .filter((message) => message.role === "tool")
    .map((message) => `- ${message.content}`);
  return lines.length > 0 ? [TOOL_LOG_HEADER, ...lines].join("\n") : "";
}

/**
 * The rows with each tool row's content replaced by its call line: the tool, when it ran,
 * the time tag of the message of his it came after, and the references (ids extractRefs
 * finds) in its result. Written by code; no text of the result itself.
 */
function withToolCallLines(messages: readonly StoredMessage[]): StoredMessage[] {
  let after = "";
  return messages.map((message) => {
    if (message.role === "user") {
      after = messageTimeTag(message.created_at);
      return message;
    }
    if (message.role !== "tool") {
      return message;
    }
    const ran = messageTime(message.created_at);
    const refs = extractRefs(message.content);
    const line = [
      (message.tool_name ?? "tool").replace(/[^\w.-]/g, ""),
      ran ? `, ran ${ran}` : "",
      after ? `, after his message ${after}` : "",
      refs.length > 0 ? `; references: ${refs.join(", ")}` : "",
    ].join("");
    return { ...message, content: line };
  });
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
 * Which of the oldest rows fold into the summary so the window fits: at most keepMax
 * messages (his and the replies; a tool row is a log line, not a message) and tokenBudget
 * tokens as the window is rendered (renderedHistoryTokens). Folds go oldest first, `fold`
 * rows at a time. The returned rows have long old tool output stubbed, as before.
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
    folds.push(stubbed.slice(start, start + take));
    start += take;
  }
  return { folds, keep: stubbed.slice(start) };
}
