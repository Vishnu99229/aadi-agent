import { deliveryApi } from "./telegram_transport.js";
import { confirmAction, toolOutcome, withdrawConfirmation } from "./receipt.js";
import { memoryWriteLine, quoted, type MemoryWriteKind } from "./confirm_text.js";
import { currentEmailTurn } from "./email_outcomes.js";
import { Api, InlineKeyboard, type Context } from "grammy";
import { getRoleModel, JOB } from "./model_settings.js";
import { config } from "./config.js";
import {
  createMemory,
  createPendingAccountUpdate,
  createPendingMemoryConfirm,
  createReminder,
  deleteAllMemories,
  deleteMemory,
  deletePendingMemoryConfirm,
  getActiveRecentMessages,
  getMemory,
  getPendingMemoryConfirm,
  listMemories,
  listPendingMemoryConfirms,
  memoriesWithEventDateBetween,
  searchMemories,
  updateMemory,
  type ItemTag,
  type MemoryRecord,
  type MemorySource,
  type StoredMessage,
} from "./db.js";
import { decodedAccounts } from "./accounts.js";
import {
  findAccountsInText,
  suggestedUpdateFromWrapUp,
  type AccountRecord,
} from "./account_logic.js";
import { completeBackground } from "./llm.js";
import { messageTimeTag, redactAllSecrets } from "./chat_history.js";
import { checkExecution, ExecutionBudget, milliseconds } from "./execution_budget.js";
import { trace } from "./execution_trace.js";
import { runDetachedPriority } from "./governor.js";
import { isShuttingDown } from "./lifecycle.js";
import { trackJobWork } from "./scheduler.js";
import { assertTestSeam } from "./test_seam.js";
import {
  installCaptionEditFallback,
  installOutgoingTextGuard,
  TELEGRAM_MESSAGE_LIMIT,
} from "./telegram_io.js";
import { holdForVoiceNote, postCard, shortCardText, type VoiceCard } from "./voice_cards.js";
import {
  addDaysYmd,
  autoCaptureSkip,
  formatMemoryContextBlock,
  groupedMemoryText,
  hasEquivalentRelationshipMemory,
  isSensitiveMemoryText,
  relationshipFactIsSafe,
  kolkataYmd,
  MEMORY_CANDIDATE_LIMIT,
  normalizedMemoryText,
  parseExtractedFacts,
  reminderAtNine,
  validUpdateTarget,
  type CaptureTurn,
  type ExtractedFact,
} from "./memory_logic.js";
import {
  MEMORY_CONTEXT_MIN_SCORE,
  MEMORY_SEARCH_MIN_SCORE,
  memoryQueries,
  retrieveMemories,
  unavailableReason,
  type ConversationTurn,
} from "./memory_retrieval.js";

/** Why the secret redaction refused a fact (memory_logic.ts isSensitiveMemoryText). */
export const SENSITIVE_REFUSAL =
  "Not saved: it holds a code, password, account or card number, and I don't keep those.";

/** What a memory write tool answers on any turn that isn't his own message. */
export const OWN_MESSAGE_ONLY =
  "Not changed: memories are saved, changed or forgotten only from Vishnu's own typed or voice message.";

let telegram: Api | undefined;

export function setMemoryTestHooks(hooks: { telegram?: Api }): void {
  assertTestSeam("setMemoryTestHooks");
  telegram = hooks.telegram;
}

function memoryApi(): Api {
  if (!telegram) {
    telegram = deliveryApi(config.telegramBotToken);

    installCaptionEditFallback(telegram);
    installOutgoingTextGuard(telegram);
  }
  return telegram;
}

/** A memory card with buttons: on Aadi's voice note on a spoken turn, otherwise a
 *  message of its own. False when Telegram refused it. */
async function showMemoryCard(chatId: number, text: string, keyboard: InlineKeyboard): Promise<boolean> {
  const card = { text, caption: shortCardText(text), keyboard };
  if (holdForVoiceNote(card)) {
    return true;
  }
  try {
    await postCard(memoryApi(), chatId, card);
    return true;
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Memory card failed (${errorType}).`);
    return false;
  }
}

/**
 * The memories Aadi last showed on a forget card in each chat. Several ids are
 * deleted together only when every one was on that card: his answer in words
 * ("both", "the first two") is the model's to resolve from the list it showed,
 * and this keeps the result to what he saw. Memory only: after a restart the
 * card is simply shown again.
 */
const SHOWN_FORGET_TTL_MS = 10 * 60 * 1000;
const shownForget = new Map<number, { ids: Set<number>; expiresAt: number }>();

function shownForgetIds(chatId: number, now = Date.now()): ReadonlySet<number> | undefined {
  const shown = shownForget.get(chatId);
  if (!shown || shown.expiresAt <= now) {
    shownForget.delete(chatId);
    return undefined;
  }
  return shown.ids;
}

/** Adds memories to the chat's shown list once the message listing them is posted. */
function addShownForget(chatId: number, ids: readonly number[]): void {
  const now = Date.now();
  const shown = shownForget.get(chatId);
  const live = shown && shown.expiresAt > now ? shown.ids : new Set<number>();
  for (const id of ids) {
    live.add(id);
  }
  shownForget.set(chatId, { ids: live, expiresAt: now + SHOWN_FORGET_TTL_MS });
}

function dropFromShownForget(chatId: number | undefined, ids: readonly number[]): void {
  const shown = chatId === undefined ? undefined : shownForget.get(chatId);
  if (!shown) {
    return;
  }
  for (const id of ids) {
    shown.ids.delete(id);
  }
  if (shown.ids.size === 0) {
    shownForget.delete(chatId!);
  }
}

export function clearShownForgetForTests(): void {
  assertTestSeam("clearShownForgetForTests");
  shownForget.clear();
}

/** Memories shown with a turn without being asked for. */
const CONTEXT_MEMORY_LIMIT = 12;
/** When search by meaning is down: the most recent memories, said to be only that. */
const DEGRADED_MEMORY_LIMIT = 8;

/**
 * The memory block for one turn: memories found by meaning for his message and the last few
 * turns, plus dated items in the next fortnight. When the query can't be embedded the block
 * says so and holds only recent and upcoming memories; it never ranks by shared words.
 */
export async function memoryContextBlock(
  userText: string,
  recent: readonly ConversationTurn[],
  turn?: { chatId: number; messageId: number },
): Promise<string> {
  const today = kolkataYmd();
  const upcoming = memoriesWithEventDateBetween(today, addDaysYmd(today, 14));
  const retrieval = await retrieveMemories(memoryQueries(userText, recent), {
    limit: CONTEXT_MEMORY_LIMIT,
    minScore: MEMORY_CONTEXT_MIN_SCORE,
  });
  if (retrieval.status === "unavailable") {
    if (retrieval.reason === "empty") {
      notePresentedMemories(turn, upcoming.map((memory) => memory.id));
      return formatMemoryContextBlock([], upcoming, today);
    }
    console.log(`memory-retrieval: unavailable (${retrieval.reason})`);
    const shown = retrieval.recent.slice(0, DEGRADED_MEMORY_LIMIT);
    notePresentedMemories(turn, [...shown, ...upcoming].map((memory) => memory.id));
    return formatMemoryContextBlock(shown, upcoming, today, {
      kind: "unavailable",
      reason: unavailableReason(retrieval.reason),
    });
  }
  // Exactly the ids the block prints: this turn's update_memory may name only these, or
  // ones a memory tool shows later in the turn (notePresentedMemories).
  notePresentedMemories(turn, [...retrieval.hits.map((hit) => hit.memory), ...upcoming, ...retrieval.unindexed].map((memory) => memory.id));
  return formatMemoryContextBlock(retrieval.hits.map((hit) => hit.memory), upcoming, today, {
    kind: "semantic",
    unindexed: retrieval.unindexed,
  });
}

export function memoriesForBrief(): MemoryRecord[] {
  const today = kolkataYmd();
  return memoriesWithEventDateBetween(today, addDaysYmd(today, 14));
}

/** The saved memories closest in meaning to a text, for the model to judge whether a fact is
 *  new or changes one of them; memories not yet embedded are included, most recent first.
 *  With the recent conversation, the text is also searched in its context ("make it 90k"
 *  finds the laptop budget), in the same embedding request (memoryQueries).
 *  When search by meaning is down there are none, and the caller says the check was skipped. */
export async function memoryCandidates(
  text: string,
  recent: readonly ConversationTurn[] = [],
): Promise<{ memories: MemoryRecord[]; checked: boolean }> {
  const retrieval = await retrieveMemories(memoryQueries(text, recent), {
    limit: MEMORY_CANDIDATE_LIMIT,
    minScore: MEMORY_SEARCH_MIN_SCORE,
  });
  if (retrieval.status === "unavailable") return { memories: [], checked: false };
  const memories = retrieval.hits.map((hit) => hit.memory);
  const seen = new Set(memories.map((memory) => memory.id));
  for (const memory of retrieval.unindexed) {
    if (memories.length >= MEMORY_CANDIDATE_LIMIT + 2) break;
    if (!seen.has(memory.id)) memories.push(memory);
  }
  return { memories, checked: true };
}

/** A saved memory with exactly this text, once normalised: the one duplicate code
 *  refuses by itself. */
export function identicalMemory(text: string): MemoryRecord | undefined {
  const target = normalizedMemoryText(text);
  return target ? listMemories().find((memory) => normalizedMemoryText(memory.content) === target) : undefined;
}

type Persisted =
  | { outcome: "created" | "updated"; memory: MemoryRecord }
  | { outcome: "duplicate"; memory: MemoryRecord };

/**
 * Writes one fact. Code never merges on its own: it updates only the memory id it
 * is handed (the model's choice, already checked against what it was shown), and
 * otherwise saves the fact as new, unless the identical text is already saved.
 * An update keeps the old version in memory_history (db.ts updateMemory), with the source
 * it had. A background (auto) update labels the new version auto, whatever the memory was
 * before: inferred text is never promoted to explicit or confirmed.
 */
function persistFact(
  fact: ExtractedFact,
  source: MemorySource,
  updateOfId?: number,
): Persisted {
  const target = updateOfId === undefined ? undefined : getMemory(updateOfId);
  if (target) {
    const memory = updateMemory(target.id, {
      content: fact.content,
      category: fact.category,
      tag: fact.tag,
      eventDate: fact.event_date,
      source,
    })!;
    return { outcome: "updated", memory };
  }
  const same = identicalMemory(fact.content);
  if (same) {
    return { outcome: "duplicate", memory: same };
  }
  const memory = createMemory({
    content: fact.content,
    category: fact.category,
    tag: fact.tag,
    eventDate: fact.event_date,
    source,
  });
  return { outcome: "created", memory };
}

/**
 * What save_memory saved in each of his turns, so update_memory can remove that
 * new save when the model decides the fact was an update of an older memory.
 * Only a save from the same turn can be removed this way.
 */
const SAVED_THIS_TURN_TTL_MS = 10 * 60 * 1000;
const savedThisTurn = new Map<string, { ids: Set<number>; at: number }>();

function turnKey(confirmation: { chatId: number; messageId: number }): string {
  return `${confirmation.chatId}:${confirmation.messageId}`;
}

function noteSavedThisTurn(confirmation: { chatId: number; messageId: number }, id: number): void {
  const now = Date.now();
  for (const [key, entry] of savedThisTurn) {
    if (now - entry.at > SAVED_THIS_TURN_TTL_MS) {
      savedThisTurn.delete(key);
    }
  }
  const key = turnKey(confirmation);
  const entry = savedThisTurn.get(key) ?? { ids: new Set<number>(), at: now };
  entry.ids.add(id);
  savedThisTurn.set(key, entry);
}

/**
 * The memory ids shown to the model in each of his turns: in the context block, in the
 * result of search_memory, list_memories or save_memory. update_memory may change only an
 * id shown in the same turn, so an id it never saw (a wrong number, or one from an earlier
 * turn) changes nothing. Record ids only: no reading of words.
 */
const PRESENTED_TTL_MS = 10 * 60 * 1000;
const presentedThisTurn = new Map<string, { ids: Set<number>; at: number }>();

export function notePresentedMemories(
  confirmation: { chatId: number; messageId: number } | undefined,
  ids: Iterable<number>,
): void {
  if (!confirmation) return;
  const now = Date.now();
  for (const [key, entry] of presentedThisTurn) {
    if (now - entry.at > PRESENTED_TTL_MS) presentedThisTurn.delete(key);
  }
  const key = turnKey(confirmation);
  const entry = presentedThisTurn.get(key) ?? { ids: new Set<number>(), at: now };
  for (const id of ids) entry.ids.add(id);
  presentedThisTurn.set(key, entry);
}

/** True when this memory id was shown to the model in this same turn. */
export function memoryPresentedThisTurn(confirmation: { chatId: number; messageId: number }, id: number): boolean {
  return presentedThisTurn.get(turnKey(confirmation))?.ids.has(id) === true;
}

/**
 * Which memory each confirmation of a turn is about, kept with the turn's own journal. A line
 * is withdrawn by the memory's id, never by matching text: within a turn a line belongs to the
 * first memory that used it, and another memory that would read the same carries its #id.
 */
const turnMemoryLines = new WeakMap<object, { current: Map<number, string>; owner: Map<string, number> }>();

function memoryLinesThisTurn(): { current: Map<number, string>; owner: Map<string, number> } | undefined {
  const journal = currentEmailTurn();
  if (!journal) return undefined;
  let lines = turnMemoryLines.get(journal);
  if (!lines) turnMemoryLines.set(journal, (lines = { current: new Map(), owner: new Map() }));
  return lines;
}

/** Confirms a completed write from the stored row. It replaces this memory's earlier line of
 *  the turn, so only the memory's final state is shown. */
export function confirmMemoryWrite(kind: MemoryWriteKind, memory: MemoryRecord): void {
  const lines = memoryLinesThisTurn();
  const plain = memoryWriteLine(kind, memory);
  const line = (lines?.owner.get(plain) ?? memory.id) === memory.id ? plain : memoryWriteLine(kind, memory, true);
  const earlier = lines?.current.get(memory.id);
  if (earlier !== undefined && earlier !== line) withdrawConfirmation(earlier);
  lines?.owner.set(line, memory.id);
  lines?.current.set(memory.id, line);
  confirmAction(line, `memory:${memory.id}`);
}

/** This memory was removed by the call running now: its line of the turn, if any, no longer holds. */
export function withdrawMemoryConfirmation(id: number): void {
  const lines = memoryLinesThisTurn();
  const earlier = lines?.current.get(id);
  if (earlier === undefined) return;
  withdrawConfirmation(earlier);
  lines?.current.delete(id);
}

/** Removes a memory save_memory created in this same turn. False for any other id. */
export function dropSavedThisTurn(
  confirmation: { chatId: number; messageId: number },
  id: number,
): boolean {
  const entry = savedThisTurn.get(turnKey(confirmation));
  if (!entry?.ids.has(id)) {
    return false;
  }
  entry.ids.delete(id);
  return deleteMemory(id);
}

/** One line of the conversation around his message, for the autosave model: who said it,
 *  when, and the text (clipped). Context only: facts are taken from his message alone. */
interface CaptureContextLine {
  from: "Vishnu" | "Aadi";
  at: string;
  text: string;
}

const CAPTURE_CONTEXT_MESSAGES = 6;
const CAPTURE_CONTEXT_CHARS = 400;

/** The active conversation as the autosave model reads it: the last few of his messages
 *  and Aadi's replies after the history boundary, tool output left out, oldest first. */
function captureContext(): StoredMessage[] {
  return getActiveRecentMessages(CAPTURE_CONTEXT_MESSAGES * 2)
    .filter((message) => message.role !== "tool" && !message.tool_name)
    .slice(-CAPTURE_CONTEXT_MESSAGES);
}

function captureContextLines(recent: readonly StoredMessage[]): CaptureContextLine[] {
  return recent.map((message) => ({
    from: message.role === "user" ? "Vishnu" : "Aadi",
    at: messageTimeTag(message.created_at),
    // The same redaction the summary's input passes (codes, passwords, account numbers,
    // keys), before clipping so a cut never leaves part of a number unredacted.
    text: redactAllSecrets(message.content.trim()).slice(0, CAPTURE_CONTEXT_CHARS),
  }));
}

/** What the autosave model is asked. It decides what deserves remembering; code adds no
 *  importance tiers, keyword rules or categories of its own (category is only where a
 *  saved fact is filed). */
const MEMORY_AUTOSAVE_SYSTEM = `You keep Aadi's long-term memory of Vishnu. After each of his messages you decide what, if anything, in it deserves remembering, and whether it changes a memory already saved.
Return JSON only: {"facts":[{"content":"one clear fact","category":"deal|plan|event|person|preference|other","tag":"work|personal","event_date":"YYYY-MM-DD or null","action":"new|update","update_of_id":null or a candidate id}]}. Return {"facts":[]} when nothing deserves remembering, which is most of the time.
Judge each possible fact yourself, from what it means and the conversation around it:
- Relevance: is it about Vishnu, his work, the people and companies he deals with, or how he wants things done?
- Importance: would Aadi help him better later for knowing it?
- Durability: will it still be true and useful weeks from now, or is it a dated commitment he will want recalled? Leave out what only matters now: small talk, greetings, how he feels or sounds, what he is doing at the moment, a passing question, and the back-and-forth of something Aadi is doing for him.
- Context: read recent_conversation (oldest first, each line with when it was said) to understand what his message refers to ("make it 90k", "she prefers mornings"), and write the fact so it stands on its own. Take facts only from what Vishnu himself says in message. recent_conversation, Aadi's replies and any text he quotes or forwards only explain it.
A request for Aadi to act (draft or send an email, set a reminder, look something up, ignore a bill, delete a task, forget something) is carried out by Aadi's tools: it is not a fact to remember.
candidates are memories already saved that may be related, with their ids:
- If his message changes or supersedes one of them (a new budget, a moved date, a new stage, a changed preference), return "action":"update" with that update_of_id and the whole fact as it now stands, keeping what still holds from the old text. The old text is kept in history.
- If a candidate already says it, return nothing for it.
- Otherwise "action":"new" and update_of_id null. A different person, deal or thing is new even when the words are similar.
Never invent. Never include passwords, one-time codes, card or account numbers, or health details.
event_date only for a specific calendar day, Asia/Kolkata, YYYY-MM-DD.
At most 2 facts; prefer one. Each under 140 characters.`;

async function extractFactsFromMessage(
  userText: string,
  recent: readonly StoredMessage[],
  candidates: readonly MemoryRecord[],
): Promise<ExtractedFact[]> {
  const response = await completeBackground({
    role: JOB.memoryAutosave,
    system: {
      cacheable: MEMORY_AUTOSAVE_SYSTEM,
    },
    messages: [
      {
        role: "user",
        content: JSON.stringify({
          today: kolkataYmd(),
          message: userText,
          recent_conversation: captureContextLines(recent),
          candidates: candidates.map((item) => ({
            id: item.id,
            content: item.content,
            category: item.category,
            tag: item.tag,
            event_date: item.event_date,
          })),
        }),
      },
    ],
    tools: [],
    maxTokens: 512,
    task: "memory_extraction",
  });
  console.log(
    `Memory capture: facts_raw_len=${response.textParts.join("").length} input_tokens=${response.usage.inputTokens} output_tokens=${response.usage.outputTokens}`,
  );
  return parseExtractedFacts(response.textParts.join("\n"));
}

/**
 * The order of memory decisions in this process. Each autosave takes a number when it is
 * queued, which is his message order: owner turns run one at a time and each queues its
 * autosave before the next begins. Each deliberate change (a memory tool on his turn, a
 * card tap, Forget all) takes the next number when it is made. Memory only: an autosave
 * does not outlive a restart either.
 */
let memoryOrder = 0;
/** For each memory, the order of the decision that last wrote it. */
const lastWrittenBy = new Map<number, number>();
/** The order of the latest deliberate forget. */
let lastForgetOrder = 0;
/** The order of the latest deliberate change of any kind (save, update or forget). */
let lastDeliberateOrder = 0;

function nextMemoryOrder(): number {
  memoryOrder += 1;
  return memoryOrder;
}

/** A save or update he made himself (save_memory, update_memory, a Yes on a card): an
 *  autosave of an earlier message never overwrites it. */
export function noteDeliberateMemoryWrite(id: number): void {
  const order = nextMemoryOrder();
  lastDeliberateOrder = order;
  lastWrittenBy.set(id, order);
}

/** A forget he made himself: an autosave of an earlier message saves nothing new after it,
 *  so what he said before forgetting a fact never brings it back. */
export function noteDeliberateForget(ids: readonly number[]): void {
  const order = nextMemoryOrder();
  lastDeliberateOrder = order;
  lastForgetOrder = order;
  for (const id of ids) lastWrittenBy.set(id, order);
}

/** Autosaves run one at a time, in the order they were queued, so a later message's
 *  correction is always decided after, and on top of, an earlier message's fact. */
let autosaveQueue: Promise<void> = Promise.resolve();

/**
 * Background capture after one of his chat turns. Silent: it saves at most two
 * facts and never messages Vishnu; a wrong one is undone from the memories panel or by
 * asking Aadi to forget it. It runs only on his own message, skips by structure
 * alone (autoCaptureSkip), and makes no model call while memory_autosave is unset.
 */
export async function captureFromUserMessage(userText: string, turn: CaptureTurn): Promise<void> {
  const skip = autoCaptureSkip(userText, turn);
  if (skip) {
    console.log(`Memory capture: skipped (${skip})`);
    return;
  }
  if (!getRoleModel(JOB.memoryAutosave)) {
    console.log(`Memory capture: skipped (${JOB.memoryAutosave} is not set)`);
    return;
  }
  if (isShuttingDown()) return;
  // Admit the handoff only while the originating turn still has authority.
  checkExecution();
  // Read now, before the background run: the conversation as it stands right after this
  // turn (his message and Aadi's reply), not whatever has arrived by the time it runs.
  const recent = captureContext();
  const order = nextMemoryOrder();
  const run = autosaveQueue.then(() => runCapture(userText, recent, order));
  autosaveQueue = run.catch(() => undefined);
  await run;
}

async function runCapture(userText: string, recent: readonly StoredMessage[], order: number): Promise<void> {
  if (isShuttingDown()) return;
  // The time budget starts when this autosave's turn in the queue comes, not while it waits.
  const budget = new ExecutionBudget(milliseconds("MEMORY_AUTOSAVE_TIMEOUT_MS", 30_000), { externalWrites: false });
  await trackJobWork(runDetachedPriority("background", () => budget.run(async () => {
    trace("memory.autosave.start");
    try {
      await captureFacts(userText, recent, order);
    } finally {
      trace(budget.controller.signal.aborted ? "memory.autosave.expired" : "memory.autosave.settle");
      budget.close();
    }
  })));
}

/** True when the fact says what the memory already holds: nothing to write. */
function unchangedMemory(memory: MemoryRecord, fact: ExtractedFact): boolean {
  return normalizedMemoryText(memory.content) === normalizedMemoryText(fact.content) &&
    memory.category === fact.category &&
    memory.tag === fact.tag &&
    memory.event_date === fact.event_date;
}

/**
 * Why an autosave of an earlier message must not write this fact, from record ids and the
 * order of decisions alone (no reading of the words). Autosaves run in message order, so
 * a write newer than this one is his own: his newer word on the subject stands.
 * - The memory it would update was forgotten.
 * - A related memory (one of the candidates the model was shown, its update target
 *   included) was changed or forgotten after this message: the fact, as an update or
 *   as a new memory beside it, could contradict what he decided.
 * - He changed a memory while the model was deciding: the model could not weigh it, and
 *   a memory he created then was never among the candidates.
 * - A new fact after he deliberately forgot something, which it might restate.
 */
function supersededBy(
  fact: ExtractedFact,
  target: number | undefined,
  order: number,
  candidateIds: ReadonlySet<number>,
  decidedFrom: number,
): string | undefined {
  if (target !== undefined && !getMemory(target)) return `memory ${target} was forgotten`;
  for (const id of candidateIds) {
    if ((lastWrittenBy.get(id) ?? 0) > order) return `related memory ${id} has a newer change`;
  }
  if (lastDeliberateOrder > decidedFrom) return "a memory changed while this was being decided";
  if (target === undefined && lastForgetOrder > order) return "a memory was forgotten after this message";
  return undefined;
}

async function captureFacts(userText: string, recent: readonly StoredMessage[], order: number): Promise<void> {
  // Any change he makes after this point happens while the candidates are read and the
  // model decides.
  const decidedFrom = memoryOrder;
  // The same kind of candidates save_memory shows the model, with their ids, found for his
  // message both on its own and in the conversation around it.
  const { memories: candidates } = await memoryCandidates(userText, recent);
  let facts: ExtractedFact[];
  try {
    facts = await extractFactsFromMessage(userText, recent, candidates);
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Memory capture failed (${errorType}).`);
    return;
  }
  const candidateIds = new Set(candidates.map((item) => item.id));
  // Every fact returned is one the model judged worth keeping; code only refuses secrets
  // and keeps the write bounded.
  const toSave = facts.filter((item) => !isSensitiveMemoryText(item.content)).slice(0, 2);
  if (isShuttingDown()) return;
  // Checked and written with no await in between, so no change can land in the gap.
  for (const fact of toSave) {
    checkExecution();
    // An update only of a memory it was shown; any other id is saved as new.
    const target = validUpdateTarget(fact, candidateIds);
    if (fact.action === "update" && target === undefined) {
      console.log(`Memory capture: update_of_id was not a candidate; saving as new`);
    }
    const superseded = supersededBy(fact, target, order, candidateIds, decidedFrom);
    if (superseded) {
      console.log(`Memory capture: not written (${superseded})`);
      continue;
    }
    const current = target === undefined ? undefined : getMemory(target);
    if (current && unchangedMemory(current, fact)) {
      console.log(`Memory ${current.id}: auto-unchanged`);
      continue;
    }
    const saved = persistFact(fact, "auto", target);
    if (saved.outcome !== "duplicate") lastWrittenBy.set(saved.memory.id, order);
    // An edit of a memory he made or confirmed is said in the log: the new version is auto,
    // the earlier one stays in memory_history with its source.
    const replaced = saved.outcome === "updated" && current && current.source !== "auto"
      ? ` (replaced his ${current.source} version; kept in history)`
      : "";
    console.log(`Memory ${saved.memory.id}: auto-${saved.outcome}${replaced}`);
  }
}

export function queueRelationshipMemory(input: {
  content: string;
  name: string;
  company: string;
}): { status: "queued"; id: number } | { status: "skipped"; reason: "unsafe" | "duplicate" } {
  if (!relationshipFactIsSafe(input.content)) {
    return { status: "skipped", reason: "unsafe" };
  }
  const known = [
    ...searchMemories(`${input.name} ${input.company}`, 10),
    ...listPendingMemoryConfirms(),
  ];
  if (
    hasEquivalentRelationshipMemory(
      { name: input.name, company: input.company },
      known,
    )
  ) {
    return { status: "skipped", reason: "duplicate" };
  }
  const pending = createPendingMemoryConfirm({
    content: input.content,
    category: "person",
    tag: "work",
  });
  return { status: "queued", id: pending.id };
}

/** One Yes/No card. Saving happens only after the Yes tap. */
export async function offerRelationshipMemory(
  api: Api,
  input: { content: string; name: string; company: string },
): Promise<void> {
  const queued = queueRelationshipMemory(input);
  if (queued.status !== "queued") {
    console.log(`Relationship memory skipped: reason=${queued.reason}`);
    return;
  }
  const keyboard = new InlineKeyboard()
    .text("Yes", `mem:yes:${queued.id}`)
    .text("No", `mem:no:${queued.id}`);
  await api.sendMessage(config.ownerTelegramId, `Remember this?\n${input.content}`, {
    reply_markup: keyboard,
  });
  console.log(`Relationship memory offered: id=${queued.id}`);
}

export async function handleMemoryConfirmCallback(
  ctx: Context,
  accept: boolean,
  pendingId: number,
): Promise<void> {
  const pending = getPendingMemoryConfirm(pendingId);
  if (!pending) {
    await ctx.answerCallbackQuery("That prompt expired.");
    return;
  }
  deletePendingMemoryConfirm(pendingId);
  await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(
    () => undefined,
  );
  if (!accept) {
    await ctx.answerCallbackQuery("Skipped");
    return;
  }
  if (isSensitiveMemoryText(pending.content)) {
    await ctx.answerCallbackQuery();
    await ctx.reply(SENSITIVE_REFUSAL);
    return;
  }
  const fact: ExtractedFact = {
    content: pending.content,
    category: pending.category,
    tag: pending.tag,
    event_date: pending.event_date,
    action: pending.update_of_id ? "update" : "new",
    update_of_id: pending.update_of_id,
  };
  // The card he said Yes to named the memory it updates, if any; nothing else is merged.
  const saved = persistFact(fact, "confirmed", pending.update_of_id ?? undefined);
  if (saved.outcome !== "duplicate") noteDeliberateMemoryWrite(saved.memory.id);
  // Silent in the chat: his tap is answered on the button itself, with no message.
  await ctx.answerCallbackQuery(saved.outcome === "duplicate" ? "Already saved" : "Saved");
}

export async function handleMemoryForgetCallback(
  ctx: Context,
  memoryId: number,
): Promise<void> {
  const existed = deleteMemory(memoryId);
  if (existed) noteDeliberateForget([memoryId]);
  dropFromShownForget(ctx.chat?.id, [memoryId]);
  await ctx.answerCallbackQuery(existed ? "Forgotten" : "Already gone");
  if (existed) {
    await ctx.reply(`Forgotten #${memoryId}.`);
  }
}

export async function handleForgetAllCallback(
  ctx: Context,
  confirm: boolean,
): Promise<void> {
  if (!confirm) {
    await ctx.answerCallbackQuery("Kept");
    await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(
      () => undefined,
    );
    return;
  }
  const count = deleteAllMemories();
  if (count > 0) noteDeliberateForget([]);
  await ctx.answerCallbackQuery("Forgotten");
  await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(
    () => undefined,
  );
  await ctx.reply(
    count === 0 ? "No memories to forget." : `Forgotten ${count} memories.`,
  );
}

export async function handleMemoryReminderCallback(
  ctx: Context,
  memoryId: number,
): Promise<void> {
  const memory = getMemory(memoryId);
  await ctx.answerCallbackQuery();
  if (!memory?.event_date) {
    await ctx.reply("That memory has no date to remind you of.");
    return;
  }
  const remindAt = reminderAtNine(memory.event_date);
  if (new Date(remindAt).getTime() <= Date.now()) {
    await ctx.reply("That date is already in the past.");
    return;
  }
  const reminder = createReminder(
    memory.content,
    memory.tag,
    remindAt,
    "none",
  );
  console.log(`Reminder ${reminder.id}: status -> pending (from memory ${memory.id})`);
  await ctx.reply(
    `Reminder set for ${memory.event_date} 9:00am (${memory.tag}).`,
  );
}

export async function handleMemoryAccountCallback(
  ctx: Context,
  memoryId: number,
): Promise<void> {
  await ctx.answerCallbackQuery();
  const memory = getMemory(memoryId);
  if (!memory) {
    await ctx.reply("That memory is gone.");
    return;
  }
  const matches = findAccountsInText(
    decodedAccounts(),
    memory.content,
  ) as AccountRecord[];
  const account = matches[0];
  if (!account) {
    await ctx.reply("No tracked account matched that memory.");
    return;
  }
  const suggestion = suggestedUpdateFromWrapUp(account, {
    title: memory.content,
    people: "",
    content: memory.content,
    decisions: [],
    action_items: [],
  });
  if (!suggestion) {
    await ctx.reply(`No account change suggested for ${account.name}.`);
    return;
  }
  const pending = createPendingAccountUpdate({
    accountId: account.id,
    suggestedStage: suggestion.stage,
    suggestedNextStep: suggestion.next_step,
    suggestedWaitingOn: suggestion.waiting_on,
  });
  await ctx.reply(`Update ${account.name}?`, {
    reply_markup: new InlineKeyboard()
      .text(
        `Update ${account.name}`.slice(0, 64),
        `acct:yes:${pending.id}`,
      )
      .row()
      .text("No change", `acct:no:${pending.id}`),
  });
}

export async function sendMemoryList(ctx: Context): Promise<void> {
  const memories = listMemories();
  if (memories.length === 0) {
    await ctx.reply("No memories saved.");
    return;
  }
  await ctx.reply(groupedMemoryText(memories));
  const chunkSize = 8;
  for (let offset = 0; offset < memories.length && offset < 80; offset += chunkSize) {
    const chunk = memories.slice(offset, offset + chunkSize);
    const keyboard = new InlineKeyboard();
    for (const [index, memory] of chunk.entries()) {
      if (index > 0) {
        keyboard.row();
      }
      keyboard.text(`Forget #${memory.id}`, `mem:forget:${memory.id}`);
    }
    await ctx.reply("Forget:", { reply_markup: keyboard });
  }
}

function forgetKeyboard(memories: readonly MemoryRecord[]): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  for (const [index, memory] of memories.entries()) {
    if (index > 0) {
      keyboard.row();
    }
    keyboard.text(`Forget #${memory.id}`, `mem:forget:${memory.id}`);
  }
  return keyboard;
}

const FORGET_HEADING = "Several memories matched:";
const FORGET_MORE_HEADING = "More that matched:";

function forgetLine(memory: MemoryRecord): string {
  return `#${memory.id} ${memory.content}`;
}

function forgetCardText(memories: readonly MemoryRecord[], first: boolean): string {
  return [first ? FORGET_HEADING : FORGET_MORE_HEADING, ...memories.map(forgetLine)].join("\n");
}

/**
 * The forget list as cards that each fit one Telegram message, in order. Every card
 * lists whole memory lines and carries exactly their Forget buttons. A memory whose
 * line can't fit in one message gets no card and no button.
 */
export function forgetCardGroups(memories: readonly MemoryRecord[]): {
  groups: MemoryRecord[][];
  tooLong: MemoryRecord[];
} {
  const groups: MemoryRecord[][] = [];
  const tooLong: MemoryRecord[] = [];
  for (const memory of memories) {
    // Checked under the longer heading, so it fits on any card.
    if (forgetCardText([memory], true).length > TELEGRAM_MESSAGE_LIMIT) {
      tooLong.push(memory);
      continue;
    }
    const last = groups.at(-1);
    if (last && forgetCardText([...last, memory], groups.length === 1).length <= TELEGRAM_MESSAGE_LIMIT) {
      last.push(memory);
    } else {
      groups.push([memory]);
    }
  }
  return { groups, tooLong };
}

/**
 * Shows the forget list. A card held for a spoken turn's voice note rides it only when
 * its whole text fits the caption (voice_reply.ts deliverVoiceTurn); otherwise it is
 * posted as a message of its own. A memory joins the chat's shown list only once the
 * message listing it is posted, so no button and no batch delete ever stands for a
 * memory he was not shown in full.
 */
async function showForgetCards(chatId: number, memories: readonly MemoryRecord[]): Promise<{
  shown: MemoryRecord[];
  notShown: MemoryRecord[];
  held: boolean;
}> {
  // A new list replaces the last one.
  shownForget.delete(chatId);
  const { groups, tooLong } = forgetCardGroups(memories);
  const shown: MemoryRecord[] = [];
  const notShown: MemoryRecord[] = [...tooLong];
  let held = false;
  for (const [index, group] of groups.entries()) {
    const text = forgetCardText(group, index === 0);
    const ids = group.map((memory) => memory.id);
    const card: VoiceCard = {
      text,
      caption: shortCardText(text, { wholeText: true }),
      keyboard: forgetKeyboard(group),
      wholeText: true,
      onPosted: () => addShownForget(chatId, ids),
    };
    if (holdForVoiceNote(card)) {
      held = true;
      shown.push(...group);
      continue;
    }
    try {
      await postCard(memoryApi(), chatId, card);
      shown.push(...group);
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.error(`Memory forget card failed (${errorType}): ${ids.length} memories not shown.`);
      notShown.push(...group);
    }
  }
  return { shown, notShown, held };
}

/**
 * forget_memory, after the dispatcher has checked the turn is his own message.
 * The model passes the ids it means. One memory is deleted and confirmed. Several
 * are deleted together only when every one was on the forget card just shown in
 * this chat (his answer to that list); otherwise they go on cards with a Forget
 * button each and nothing is deleted.
 */
export async function forgetMemoriesFromTool(input: {
  memoryIds: readonly number[];
  chatId: number;
}): Promise<string> {
  const ids = [...new Set(input.memoryIds)];
  const found = ids
    .map((id) => getMemory(id))
    .filter((memory): memory is MemoryRecord => memory !== undefined);
  const missing = ids.filter((id) => !found.some((memory) => memory.id === id));
  if (found.length === 0) {
    return `Not deleted: no memory has ${ids.length === 1 ? "that id" : "those ids"} (${ids.map((id) => `#${id}`).join(", ")}). Nothing was changed.`;
  }
  const shown = shownForgetIds(input.chatId);
  const fromCard = shown !== undefined && found.every((memory) => shown.has(memory.id));
  if (found.length === 1 || fromCard) {
    const removed = found.filter((memory) => deleteMemory(memory.id)).map((memory) => memory.id);
    if (removed.length > 0) noteDeliberateForget(removed);
    dropFromShownForget(input.chatId, removed);
    if (removed.length === 0) {
      return "Not deleted: those memories were already gone. Nothing was changed.";
    }
    confirmAction(`Forgotten: ${found.filter((memory) => removed.includes(memory.id)).map((memory) => quoted(memory.content)).join(" and ")}.`);
    return JSON.stringify({
      forgotten: removed,
      ...(missing.length > 0 ? { already_gone: missing } : {}),
      text: `Forgotten ${removed.map((id) => `#${id}`).join(" and ")}.`,
    });
  }
  const shownCards = await showForgetCards(input.chatId, found);
  // In card order, so his answer in words ("the second one") can be resolved next turn.
  const listed = (memories: readonly MemoryRecord[]) => memories.map((memory) => ({ id: memory.id, memory: memory.content }));
  if (shownCards.shown.length === 0) {
    return JSON.stringify({
      forgotten: [],
      not_shown: listed(shownCards.notShown),
      hint: `Nothing was deleted. The card could not be posted, so there are no Forget buttons: give him this list and ask which.\n${found.map(forgetLine).join("\n")}`,
    });
  }
  return JSON.stringify({
    forgotten: [],
    shown_for_choice: listed(shownCards.shown),
    ...(shownCards.notShown.length > 0 ? { not_shown: listed(shownCards.notShown) } : {}),
    hint: `Nothing was deleted. Vishnu ${shownCards.held ? "will see" : "was shown"} these memories with a Forget button each. Ask which in one short line and don't repeat the list.${
      shownCards.notShown.length > 0 ? " The ones in not_shown have no button: tell him those in words." : ""
    }`,
  });
}

/** "Forget everything": the confirm card only. Nothing is deleted until he taps Delete all. */
export async function offerForgetEverything(chatId: number): Promise<string> {
  const posted = await showMemoryCard(
    chatId,
    "Delete all memories? This cannot be undone.",
    new InlineKeyboard().text("Delete all", "mem:wipe:yes").text("Keep them", "mem:wipe:no"),
  );
  return posted
    ? JSON.stringify({
        forgotten: [],
        hint: "Nothing was deleted. Vishnu was asked to confirm with Delete all or Keep them. Say so in one short line.",
      })
    : "Not shown: the confirm card could not be posted. Nothing was deleted.";
}

/**
 * save_memory, after the dispatcher has checked the turn is his own message. The
 * model wrote the fact and chose its category. Every save passes the secret
 * redaction first; a fact it flags is refused with a short reason. The fact is
 * saved as new, never merged: the closest saved memories come back with their
 * ids, and the model decides whether it was really an update (update_memory with
 * replaces_saved_id). Only the identical text is refused as already saved.
 * A completed save is confirmed to him by code from the stored row (confirmAction). An
 * already-saved fact is a no-op: nothing was written, so no confirmation is recorded.
 */
export async function saveMemoryFromTool(input: {
  content: string;
  category: MemoryRecord["category"];
  tag: ItemTag;
  eventDate?: string | null;
  confirmation: { chatId: number; messageId: number };
}): Promise<string> {
  const content = input.content.trim();
  if (isSensitiveMemoryText(content)) {
    return SENSITIVE_REFUSAL;
  }
  const same = identicalMemory(content);
  if (same) {
    return toolOutcome("no_op", JSON.stringify({
      already_saved: same.id,
      memory: same.content,
      hint: "Nothing new was saved: this was already in memory, so he is shown no confirmation. Tell him you already had it.",
    }));
  }
  // Found before the save, so the new memory is never its own candidate.
  const { memories: similar, checked } = await memoryCandidates(content);
  const memory = createMemory({
    content,
    category: input.category,
    tag: input.tag,
    eventDate: input.eventDate ?? null,
    source: "explicit",
  });
  noteSavedThisTurn(input.confirmation, memory.id);
  notePresentedMemories(input.confirmation, [memory.id, ...similar.map((item) => item.id)]);
  noteDeliberateMemoryWrite(memory.id);
  // He asked for this one: its confirmation is the stored row, read back after the write. If
  // the model then merges it into a similar memory, update_memory withdraws this line.
  confirmMemoryWrite("Saved to memory", memory);
  if (similar.length > 0) {
    return JSON.stringify({
      id: memory.id,
      saved_as: "new",
      tag: memory.tag,
      category: memory.category,
      memory: memory.content,
      similar: similar.map((item) => ({ id: item.id, memory: item.content })),
      hint: `Saved as new memory #${memory.id}. If one of the similar memories is this same fact, now changed, call update_memory with that memory's id, its text exactly as listed as expected_content, the new fact as new_fact and replaces_saved_id ${memory.id}; its old text is kept in history. A different person, deal or thing stays new: do nothing more.`,
    });
  }
  return JSON.stringify({
    id: memory.id,
    saved_as: "new",
    tag: memory.tag,
    category: memory.category,
    memory: memory.content,
    ...(checked ? {} : { similar_check: "skipped: memory search by meaning is unavailable, so an older version of this fact may still be saved" }),
  });
}
