import { historyLimits } from "../chat_history.js";
import {
  CONVERSATION_SUMMARY_KEY,
  CONVERSATION_SUMMARY_UNTIL_KEY,
  executionEvidenceFor,
  getRecentMessages,
  getSetting,
  memoryDeletionCount,
  type StoredMessage,
} from "../db.js";
import { memoryContextBlock } from "../memory.js";
import { withoutStoredCodes } from "../reply_context.js";
import { historyForSpecialist, type SpecialistHistory } from "./context.js";

/**
 * What the agents of a job he asked for are told besides each one's own goal. It is kept with
 * each goal, apart from the step's input, so nothing of it can travel to an agent outside Aadi.
 * The conversation and the memories are not copied here: they are read again for every run
 * (sharedContext), so a memory he had forgotten in between stays forgotten.
 */
export interface JobBrief {
  /** His message, complete, with the message he replied to. */
  request: string;
  /** Why Aadi is handing this over. */
  reason?: string;
  /** What he wants to come out of it. */
  objective?: string;
  /** What Aadi already knows, found or concluded about it. */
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
}

/** As many stored rows as Aadi's own window reads: tool rows sit between the messages. */
function recentRows(): StoredMessage[] {
  const { keepMax, fold } = historyLimits();
  return getRecentMessages(keepMax * 2 + fold * 5);
}

/** The row of the message this turn answers: the newest of his, once the turn has stored it. */
export function currentMessageRow(): number | undefined {
  return recentRows().filter((message) => message.role === "user").at(-1)?.id;
}

/** The stored conversation after the last clearing or folding, up to a message when one is given. */
function conversationRows(before = Infinity): StoredMessage[] {
  const storedUntil = Number(getSetting(CONVERSATION_SUMMARY_UNTIL_KEY) ?? 0);
  return withoutStoredCodes(
    recentRows().filter((message) => message.id > storedUntil && message.id < before),
  );
}

/** A specialist's bounded window of the conversation (historyForSpecialist), read as it is now. */
export function conversationWindow(request: string, before?: number): SpecialistHistory {
  const startedAt = Date.now();
  // The stored rows: references come from them before any stub (historyForSpecialist).
  const recent = conversationRows(before);
  return historyForSpecialist(request, recent, getSetting(CONVERSATION_SUMMARY_KEY) ?? "", startedAt,
    executionEvidenceFor(recent.map((message) => message.id)));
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
  return { memories, history: conversationWindow(brief.request, options.resumed ? undefined : brief.messageId) };
}
