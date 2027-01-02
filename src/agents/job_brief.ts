import { addedDuringWork, messageTime } from "../chat_history.js";
import {
  CONVERSATION_SUMMARY_KEY,
  CONVERSATION_SUMMARY_UNTIL_KEY,
  executionEvidenceFor,
  getMessagesAfter,
  getSetting,
  memoryDeletionCount,
  type StoredMessage,
} from "../db.js";
import { memoryContextBlock } from "../memory.js";
import { withoutStoredCodes } from "../reply_context.js";
import { EARLIER_SUMMARY, historyForSpecialist, type EarlierReplies, type SpecialistHistory } from "./context.js";
import { extractRefs, inMailbox, parseRef } from "./refs.js";
import type { Mailbox } from "./registry.js";
import { OWNER_NAME } from "../profile.js";

/** Where something Aadi tells its agents comes from. */
export const FACT_SOURCES = ["his_words", "memory", "record", "read_now", "personal_mail", "agent_result"] as const;

/** One thing the agents can't find themselves, with where it comes from. */
export interface BriefFact {
  fact: string;
  from?: (typeof FACT_SOURCES)[number];
  ref?: string;
  said_by?: string;
  date?: string;
}

/**
 * What the agents of a job he asked for are told besides each one's own goal: his request, what
 * it is for, and facts with their sources. Never what Aadi concluded or answered before, so an
 * agent that is to find out or judge does that itself. It is kept with each goal, apart from the
 * step's input, so nothing of it can travel to an agent outside Aadi. The conversation and the
 * memories are not copied here: they are read again for every run (sharedContext), so a memory
 * he had forgotten in between stays forgotten.
 */
export interface JobBrief {
  /** His message, complete, with the message he replied to and what he added on a call since. */
  request: string;
  /** Why Aadi is handing this over. */
  reason?: string;
  /** What he wants to come out of it. */
  objective?: string;
  facts?: BriefFact[];
  /** How this goal sees what Aadi answered before. None on record: whole, as before this field. */
  replies?: EarlierReplies;
  /** From a task that was waiting when briefs still had it. Nothing writes it any more. */
  background?: string;
  /** What the other steps of the job are doing. */
  others: Array<{ key: string; agent: string; does: string }>;
  chatId?: number;
  /** His message's row: the conversation the job starts from is what came before it. */
  messageId?: number;
}

/** What a goal reads besides its task: the same for every agent of the job. */
export interface SharedContext {
  memories: string;
  history: SpecialistHistory;
  /** Its newest part, for a goal that runs on the laptop model. */
  newest: () => SpecialistHistory;
}

/** What the laptop model is given of the conversation: about 4,000 tokens, what its default window holds. */
export const LOCAL_WINDOW_CHARS = 16_000;

/** The conversation Aadi itself has word for word: every row since the running summary. */
function recentRows(): StoredMessage[] {
  return getMessagesAfter(Number(getSetting(CONVERSATION_SUMMARY_UNTIL_KEY) ?? 0));
}

/** The row of the message this turn answers: the newest of his, once the turn has stored it. What
 *  he added on a call while it ran belongs to the same turn. */
export function currentMessageRow(): number | undefined {
  return recentRows().filter((message) => message.role === "user" && !addedDuringWork(message)).at(-1)?.id;
}

/** The stored conversation after the last clearing or folding, up to a message when one is given. */
function conversationRows(before = Infinity): StoredMessage[] {
  return withoutStoredCodes(recentRows().filter((message) => message.id < before));
}

/** The conversation as a specialist reads it (historyForSpecialist), as it is now. */
export function conversationWindow(request: string, before?: number, maxChars?: number, replies?: EarlierReplies): SpecialistHistory {
  const startedAt = Date.now();
  // The stored rows: references come from them before any stub (historyForSpecialist).
  const recent = conversationRows(before);
  return historyForSpecialist(request, recent, getSetting(CONVERSATION_SUMMARY_KEY) ?? "", startedAt,
    executionEvidenceFor(recent.map((message) => message.id)), maxChars, replies);
}

/** The messages a goal's conversation ends before: his message of this job, or none for a goal
 *  that goes on after his answer. */
function windowEnd(brief: JobBrief, resumed: boolean): number | undefined {
  return resumed ? undefined : brief.messageId;
}

/**
 * One of Aadi's earlier replies that a goal sees only as a line, opened: the reply whole, when it
 * was given, and where what its turn had looked up can be opened. Only replies of the conversation
 * this goal has; the summary of what came before it opens the same way. Undefined when there is none.
 */
export function openEarlierReply(brief: JobBrief, resumed: boolean, which: string, mailbox?: Mailbox): string | undefined {
  const summary = (getSetting(CONVERSATION_SUMMARY_KEY) ?? "").trim();
  if (which === EARLIER_SUMMARY) {
    return summary ? `What was said before the messages you see, as summed up then. It reports speech, by ${OWNER_NAME} and by Aadi, and proves nothing by itself:\n${summary}` : undefined;
  }
  const rows = conversationRows(windowEnd(brief, resumed));
  const at = rows.findIndex((message) => message.role === "assistant" && String(message.id) === which);
  if (at < 0) return undefined;
  const asked = rows.slice(0, at).map((message) => message.role).lastIndexOf("user");
  const refs = new Set(rows.slice(asked + 1, at).filter((message) => message.role === "tool").flatMap((message) => extractRefs(message.content)));
  const open = [...refs].filter((ref) => {
    const parsed = parseRef(ref);
    return !parsed || inMailbox(parsed, mailbox);
  });
  return [
    `What Aadi told ${OWNER_NAME} then (${messageTime(rows[at]!.created_at) || "time not recorded"}). It is what was said, not evidence:`,
    rows[at]!.content,
    ...(open.length > 0 ? [`Its turn had looked at: ${open.join(", ")}`] : []),
  ].join("\n");
}

export const MEMORY_SEARCH_FAILED =
  "Memory search failed for this message, so saved memories weren't searched. If he asks about something saved, say memory search is degraded.";

const KEPT_BLOCKS = 20;
const memoryBlocks = new Map<string, Promise<string>>();

/** The memories that bear on his message, searched once for all the agents of a job. Searched
 *  again once a memory is deleted, and when the job goes on under a later message of his. */
function memoriesFor(workflowId: string, brief: JobBrief, turn: { chatId: number; messageId: number } | undefined): Promise<string> {
  const key = `${workflowId}:${turn?.messageId ?? ""}:${memoryDeletionCount()}`;
  let block = memoryBlocks.get(key);
  if (!block) {
    const recent = conversationRows(brief.messageId).filter((message) => !message.tool_name).slice(-6);
    block = memoryContextBlock(brief.request, recent, turn).catch((error: unknown) => {
      memoryBlocks.delete(key);
      console.error(`memory-retrieval: failed (${error instanceof Error ? error.name : "UnknownError"}).`);
      return MEMORY_SEARCH_FAILED;
    });
    if (memoryBlocks.size >= KEPT_BLOCKS) {
      memoryBlocks.delete(memoryBlocks.keys().next().value!);
    }
    memoryBlocks.set(key, block);
  }
  return block;
}

/**
 * The conversation, the summary of what came before it, what ran in it and the memories that
 * bear on his message, for one goal of the job. A goal that goes on after his answer also gets
 * what was said since.
 */
export async function sharedContext(
  workflowId: string,
  brief: JobBrief,
  options: { turn?: { chatId: number; messageId: number }; resumed: boolean },
): Promise<SharedContext> {
  const memories = await memoriesFor(workflowId, brief, options.turn);
  const before = windowEnd(brief, options.resumed);
  return {
    memories,
    history: conversationWindow(brief.request, before, undefined, brief.replies),
    newest: () => conversationWindow(brief.request, before, LOCAL_WINDOW_CHARS, brief.replies),
  };
}
