import "dotenv/config";
import type { Api } from "grammy";

function ensureTestEnv(): void {
  process.env.LLM_PROVIDER ??= "claude";
  process.env.TELEGRAM_BOT_TOKEN ??= "test-token";
  process.env.OWNER_TELEGRAM_ID ??= "1";
  process.env.CLAUDE_MODEL ??= "test-model-a";
  process.env.ANTHROPIC_API_KEY ??= "test-key";
  process.env.BRIEF_TIME ??= "08:00";
}

ensureTestEnv();

const {
  autoCaptureSkip,
  formatMemoryContextBlock,
  formatMemoryLine,
  groupedMemoryText,
  isPastEventDate,
  isSensitiveMemoryText,
  kolkataYmd,
  normalizedMemoryText,
  parseExtractedFacts,
  ranMemoryWrite,
  validUpdateTarget,
} = await import("../src/memory_logic.ts");
const { MEMORY_RECENCY_WEIGHT, rankMemoryHits } = await import("../src/memory_retrieval.ts");
const { EMBED_DIMS, floatsToBlob, memoryContentHash } = await import("../src/embeddings.ts");
const {
  clearMessages,
  countMemories,
  createMemory,
  deleteMemory,
  getMemory,
  getRecentMessages,
  isMemoriesFtsReady,
  listMemories,
  memoryHistory,
  restoreMemoryVersion,
  saveMessage,
  searchMemories,
  updateMemory,
} = await import("../src/db.ts");
const {
  captureFromUserMessage,
  clearShownForgetForTests,
  forgetCardGroups,
  forgetMemoriesFromTool,
  noteDeliberateMemoryWrite,
  OWN_MESSAGE_ONLY,
  SENSITIVE_REFUSAL,
  setMemoryTestHooks,
} = await import("../src/memory.ts");
const { runAgent } = await import("../src/agent.ts");
const { setCompleteForTests } = await import("../src/llm.ts");
const { dispatchTool, newTurnContext } = await import("../src/agents/dispatch.ts");
const { issueGrant } = await import("../src/agents/auth.ts");
const { FORWARDED_TOOLS } = await import("../src/tools/index.ts");
const { wrapForwardedContent } = await import("../src/security/owner_lock.ts");
const { clearRoleModel, getRoleModel, JOB, setRoleModel } = await import("../src/model_settings.ts");
const { modelReply, nextMessageId } = await import("./fakes.ts");
const { CARD_CAPTION_CHARS, canRideVoiceNote, collectVoiceCards, postCard } = await import("../src/voice_cards.ts");
const { deliverVoiceTurn, resetVoiceReplyTestHooks, setVoiceReplyTestHooks } = await import("../src/voice_reply.ts");
const { TELEGRAM_MESSAGE_LIMIT } = await import("../src/telegram_io.ts");

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}

const stamp = Date.now();
const MARKER = `MemTest${stamp}`;
const CHAT = 1;
const passed: string[] = [];

// ---- storage, search and the pure helpers (unchanged behaviour) ----

function testSensitiveIsTheRedaction(): void {
  assert(isSensitiveMemoryText("my password is hunter2"), "a password is refused");
  assert(isSensitiveMemoryText("the OTP is 123456"), "an OTP is refused");
  assert(isSensitiveMemoryText("card number 4111111111111111"), "a card number is refused");
  assert(!isSensitiveMemoryText("Eternal demo moved to Thursday"), "a plain fact is kept");
  passed.push("secrets: every save is checked by the existing redaction");
}

function testCandidatesOnlyRank(): void {
  const pool = [
    {
      id: 1,
      content: "Eternal demo is on 16 Oct 2026",
      category: "event" as const,
      tag: "work" as const,
      event_date: "2026-10-16",
      source: "auto" as const,
      created_at: "",
      updated_at: "",
    },
    {
      id: 2,
      content: "Pinnacle MSA in legal review",
      category: "deal" as const,
      tag: "work" as const,
      event_date: null,
      source: "auto" as const,
      created_at: "",
      updated_at: "",
    },
  ];
  // Vectors stand in for the embedding model: the query points along axis 0.
  const axis = (weights: Record<number, number>): number[] => {
    const vector = new Array<number>(EMBED_DIMS).fill(0);
    for (const [index, value] of Object.entries(weights)) vector[Number(index)] = value;
    return vector;
  };
  const row = (memory: (typeof pool)[number], vector: number[], overrides: { hash?: string; dims?: number; updated_at?: string } = {}) => ({
    ...memory,
    updated_at: overrides.updated_at ?? "2026-10-01 00:00:00",
    content_hash: overrides.hash ?? memoryContentHash(memory.content),
    dims: overrides.dims ?? EMBED_DIMS,
    vector: floatsToBlob(vector),
  });
  const query = [axis({ 0: 1 })];
  const now = new Date("2026-10-02T00:00:00Z");
  const ranked = rankMemoryHits(query, [row(pool[0]!, axis({ 0: 0.9, 1: 0.1 })), row(pool[1]!, axis({ 1: 1 }))], { minScore: 0.6, limit: 5, now });
  assert(ranked.map((hit) => hit.memory.id).join(",") === "1", "similarity ranks the Eternal demo as the candidate, not the MSA");
  assert(rankMemoryHits([axis({ 2: 1 })], [row(pool[0]!, axis({ 0: 1 })), row(pool[1]!, axis({ 1: 1 }))], { minScore: 0.6, limit: 5, now }).length === 0, "nothing similar, no candidate");
  assert(rankMemoryHits(query, [row(pool[0]!, axis({ 0: 1 }), { hash: "stale" })], { minScore: 0.6, limit: 5, now }).length === 0, "a vector of earlier text is never matched");
  assert(rankMemoryHits(query, [row(pool[0]!, axis({ 0: 1 }), { dims: 256 })], { minScore: 0.6, limit: 5, now }).length === 0, "a vector of another size is never compared");
  const older = row(pool[1]!, axis({ 0: 0.8, 1: 0.6 }), { updated_at: "2020-01-01 00:00:00" });
  const recent = row(pool[0]!, axis({ 0: 0.8, 1: 0.6 }));
  assert(rankMemoryHits(query, [older, recent], { minScore: 0.6, limit: 5, now }).map((hit) => hit.memory.id).join(",") === "1,2", "recency orders equally similar memories");
  const barely = row(pool[0]!, axis({ 0: 0.59, 1: 0.807 }));
  assert(MEMORY_RECENCY_WEIGHT < 0.05 && rankMemoryHits(query, [barely], { minScore: 0.6, limit: 5, now }).length === 0, "recency never lifts a memory over the floor");
  assert(
    normalizedMemoryText("  sharath PREFERS evening   calls. ") === normalizedMemoryText("Sharath prefers evening calls"),
    "case, spacing and a closing full stop don't make a new fact",
  );
  assert(
    normalizedMemoryText("Sendhil prefers evening calls") !== normalizedMemoryText("Sharath prefers evening calls"),
    "a different name is different text",
  );
  assert(validUpdateTarget({ action: "update", update_of_id: 7 }, new Set([7])) === 7, "an update of a candidate is allowed");
  assert(validUpdateTarget({ action: "update", update_of_id: 9 }, new Set([7])) === undefined, "an id it wasn't shown is not");
  assert(validUpdateTarget({ action: "new", update_of_id: 7 }, new Set([7])) === undefined, "and new stays new");
  passed.push("duplicates: similarity by meaning only ranks candidates; identical text is the one structural duplicate");
}

function testStoreSearchAndReset(): void {
  const created = createMemory({
    content: `${MARKER} Eternal demo on 23 Oct 2026`,
    category: "event",
    tag: "work",
    eventDate: "2026-10-23",
    source: "auto",
  });
  assert(created.id > 0, "created");
  const found = searchMemories(`${MARKER} Eternal demo`, 15);
  assert(
    found.some((item) => item.id === created.id),
    `search missed id=${created.id} fts=${isMemoriesFtsReady()} hits=${found.length}`,
  );
  const updated = updateMemory(created.id, {
    content: `${MARKER} Eternal demo moved to 30 Oct 2026`,
    eventDate: "2026-10-30",
  });
  assert(updated?.event_date === "2026-10-30", "date updated");
  const kept = memoryHistory(created.id);
  assert(kept.length === 1 && kept[0]!.content === `${MARKER} Eternal demo on 23 Oct 2026` && kept[0]!.event_date === "2026-10-23", "the update kept the old version");
  const again = searchMemories(`${MARKER} Eternal`, 15);
  assert(again.filter((item) => item.content.includes(MARKER)).length === 1, "no duplicate after update");

  saveMessage("user", `temp ${MARKER}`);
  const before = getRecentMessages(10).length;
  assert(before > 0, "history present");
  clearMessages();
  assert(getRecentMessages(10).length === 0, "reset clears history");
  assert(getMemory(created.id)?.id === created.id, "reset keeps memories");

  const today = kolkataYmd();
  const past = createMemory({
    content: `${MARKER} past demo`,
    category: "event",
    tag: "work",
    eventDate: "2020-01-01",
    source: "auto",
  });
  assert(isPastEventDate(past.event_date, today), "past labelled");
  const line = formatMemoryLine(past, today);
  assert(line.includes("[past]"), line);
  const ctx = formatMemoryContextBlock([updated!], [], today);
  assert(ctx.includes("Long-term memories"), ctx);
  assert(groupedMemoryText([created]).includes("EVENT"), "grouped");

  deleteMemory(created.id);
  deleteMemory(past.id);
}

function testExtractedFacts(): void {
  const facts = parseExtractedFacts(
    `{"facts":[{"content":"${MARKER} demo moved","category":"event","tag":"work","event_date":"2026-10-23","update_of_id":9}]}`,
  );
  assert(facts.length === 1 && facts[0]?.update_of_id === 9, "json facts");
  assert(facts[0]?.action === "new", "no action given: new");
}

function testForgetAllCount(): void {
  const before = countMemories();
  const row = createMemory({
    content: `${MARKER} disposable`,
    category: "other",
    tag: "personal",
    source: "explicit",
  });
  assert(countMemories() === before + 1, "count up");
  assert(deleteMemory(row.id), "delete one");
  assert(countMemories() === before, "count restored");
}

testSensitiveIsTheRedaction();
testCandidatesOnlyRank();
testStoreSearchAndReset();
testExtractedFacts();
testForgetAllCount();

// ---- the model decides, through the memory tools ----

/** Cards the memory tools posted: their text and the callback on each button. */
const cards: Array<{ text: string; buttons: string[]; labels: string[] }> = [];
/** When set, a message whose text it matches is refused, the way Telegram can refuse one. */
let refuseSend: ((text: string) => boolean) | undefined;
const memoryTelegram = {
  sendMessage: async (
    _chatId: unknown,
    text: string,
    other?: { reply_markup?: { inline_keyboard?: Array<Array<{ text?: string; callback_data?: string }>> } },
  ) => {
    if (refuseSend?.(text)) {
      throw new Error("Telegram refused the message");
    }
    const buttons = (other?.reply_markup?.inline_keyboard ?? []).flat();
    cards.push({
      text,
      buttons: buttons.map((button) => button.callback_data ?? ""),
      labels: buttons.map((button) => button.text ?? ""),
    });
    return { message_id: nextMessageId(), date: 0, chat: { id: CHAT, type: "private" }, text };
  },
} as unknown as Api;
setMemoryTestHooks({ telegram: memoryTelegram });

type ModelStep = { text?: string; tools?: Array<{ name: string; input?: unknown }> };

/**
 * One turn with a stand-in model. Each step plays one model call and sees the
 * tool results of the step before, the way the model would. Background calls
 * (no tools: the reply checker) get an empty answer.
 */
async function turn(
  text: string,
  steps: Array<(toolResults: string[]) => ModelStep>,
  source: "own" | "forwarded" | "background" = "own",
): Promise<{ called: Array<{ name: string; input: unknown }>; results: string[]; reply: string }> {
  const called: Array<{ name: string; input: unknown }> = [];
  const results: string[] = [];
  let index = 0;
  setCompleteForTests(async (params) => {
    if (params.tools.length === 0) {
      return modelReply({ text: '{"facts":[]}' });
    }
    const latest: string[] = [];
    for (let i = params.messages.length - 1; i >= 0; i -= 1) {
      const message = params.messages[i]!;
      if (message.role !== "tool") {
        break;
      }
      latest.unshift(message.content);
    }
    results.push(...latest);
    const step = steps[index] ?? (() => ({ text: "Done." }));
    index += 1;
    const out = step(latest);
    for (const tool of out.tools ?? []) {
      called.push({ name: tool.name, input: tool.input ?? {} });
    }
    return modelReply(out);
  });
  const wrapped = source === "forwarded" ? wrapForwardedContent(text) : text;
  const reply = await runAgent(wrapped, {
    skipHistory: true,
    saveAssistantMessage: false,
    guardText: wrapped,
    ...(source === "own" ? { sendConfirmation: { chatId: CHAT, messageId: nextMessageId() } } : {}),
    ...(source === "forwarded" ? { toolNames: FORWARDED_TOOLS } : {}),
  });
  setCompleteForTests(undefined);
  return { called, results, reply };
}

const idsIn = (text: string): number[] => [...text.matchAll(/#(\d+)/g)].map((match) => Number(match[1]));
const memoriesWith = (word: string) => listMemories().filter((memory) => memory.content.includes(word));

// "keep in mind" is no fixed phrase: the model calls save_memory and chooses the category.
{
  const said = await turn("keep in mind Sharath prefers mornings", [
    () => ({ tools: [{ name: "save_memory", input: { fact: "Sharath prefers mornings for calls", category: "person" } }] }),
    () => ({ text: "Mornings it is." }),
  ]);
  assert(said.called.map((call) => call.name).join(",") === "save_memory", `save_memory was called (${said.called.map((c) => c.name).join(",")})`);
  const saved = memoriesWith("Sharath prefers mornings");
  assert(saved.length === 1, `one memory saved (${saved.length})`);
  // A keyword rule would have filed "prefers" under preference; the model's choice stands.
  assert(saved[0]!.category === "person", `the model's category is kept (${saved[0]!.category})`);
  assert(saved[0]!.source === "explicit", "saved as an explicit memory");
  const result = JSON.parse((said.results[0] ?? "{}").split("\n\nAlready shown to Vishnu")[0]!) as { memory?: string; hint?: string };
  assert(result.memory === "Sharath prefers mornings for calls" && result.hint === undefined, `no acknowledgement coaching in the result (${said.results[0]})`);
  assert(said.results[0]?.includes("Already shown to Vishnu") === true, "the model is told code shows the confirmation");
  assert(said.reply === 'Saved to memory (work): "Sharath prefers mornings for calls".\n\nMornings it is.', `the stored memory is confirmed above the model's own words (${said.reply})`);
  passed.push("save: \"keep in mind Sharath prefers mornings\" → save_memory with the model's category (person)");
  deleteMemory(saved[0]!.id);
}

// Similar words never merge: Sendhil's fact is saved next to Sharath's.
const sharath = createMemory({ content: "Sharath prefers morning calls", category: "person", tag: "work", source: "explicit" });
{
  const said = await turn("remember Sendhil prefers morning flights", [
    () => ({ tools: [{ name: "save_memory", input: { fact: "Sendhil prefers morning flights", category: "person" } }] }),
    () => ({ text: "Noted." }),
  ]);
  const result = JSON.parse((said.results[0] ?? "{}").split("\n\nAlready shown to Vishnu")[0]!) as { saved_as?: string; similar?: Array<{ id: number; memory: string }> };
  assert(getMemory(sharath.id)?.content === "Sharath prefers morning calls" && memoryHistory(sharath.id).length === 0, "Sharath's memory is untouched");
  assert(memoriesWith("Sendhil prefers morning flights").length === 1 && result.saved_as === "new", "Sendhil's fact is saved as new");
  assert(result.similar?.some((item) => item.id === sharath.id) === true, `Sharath's memory comes back as a candidate with its id (${said.results[0]})`);
  passed.push("save: \"Sendhil prefers morning flights\" next to \"Sharath prefers morning calls\" → both exist; the close one is a candidate");
}

// The model decides it is an update: the right id is replaced, the old text kept.
{
  const said = await turn("Sharath prefers evening calls now", [
    () => ({ tools: [{ name: "save_memory", input: { fact: "Sharath prefers evening calls", category: "person" } }] }),
    (results) => {
      const saved = JSON.parse((results[0] ?? "{}").split("\n\nAlready shown to Vishnu")[0]!) as { id: number; similar?: Array<{ id: number; memory: string }> };
      const same = saved.similar?.find((item) => item.memory.startsWith("Sharath"));
      return { tools: [{ name: "update_memory", input: { id: same?.id, expected_content: same?.memory, new_fact: "Sharath prefers evening calls", replaces_saved_id: saved.id } }] };
    },
    () => ({ text: "Updated." }),
  ]);
  assert(said.called.map((call) => call.name).join(",") === "save_memory,update_memory", `saved, then the model chose update (${said.called.map((c) => c.name).join(",")})`);
  assert(getMemory(sharath.id)?.content === "Sharath prefers evening calls", "the right memory is replaced");
  assert(memoryHistory(sharath.id)[0]?.content === "Sharath prefers morning calls", "its previous text is kept in history");
  assert(memoriesWith("Sharath prefers evening calls").length === 1, "and the fact isn't kept twice: the new save is removed");
  assert(said.results[1]?.includes('"previous":"Sharath prefers morning calls"') === true, `the model is told what it replaced (${said.results[1]})`);
  assert(said.reply === 'Memory updated (work): "Sharath prefers evening calls".\n\nUpdated.', `only the final state is confirmed: the merged save's line is withdrawn (${said.reply})`);
  const restored = restoreMemoryVersion(memoryHistory(sharath.id)[0]!.id);
  assert(restored?.content === "Sharath prefers morning calls", "the old text can be restored");
  assert(memoryHistory(sharath.id)[0]?.content === "Sharath prefers evening calls", "and restoring keeps the text it replaced");
  passed.push("update: the model calls update_memory on the right id → replaced, previous text kept in history and restorable");
}

// His own update through update_memory is an explicit change, whatever wrote the memory before.
{
  const auto = createMemory({ content: `${MARKER} background-saved fact`, category: "other", tag: "work", source: "auto" });
  await turn("change the background-saved fact", [
    () => ({ tools: [{ name: "search_memory", input: { query: `#${auto.id}` } }] }),
    () => ({ tools: [{ name: "update_memory", input: { id: auto.id, expected_content: `${MARKER} background-saved fact`, new_fact: `${MARKER} background-saved fact, changed` } }] }),
    () => ({ text: "Done." }),
  ]);
  assert(getMemory(auto.id)?.content === `${MARKER} background-saved fact, changed`, "the memory was updated");
  assert(getMemory(auto.id)?.source === "explicit", `his own update is stored as explicit (${getMemory(auto.id)?.source})`);
  assert(memoryHistory(auto.id)[0]?.source === "auto", "the replaced version keeps the source it had");
  deleteMemory(auto.id);
  passed.push("update: update_memory by him makes the memory explicit; the replaced version keeps its earlier source");
}

// update_memory changes only a memory shown in this turn, read as it is stored.
{
  const target = createMemory({ content: `${MARKER} identity target`, category: "other", tag: "work", source: "auto" });
  const other = createMemory({ content: `${MARKER} identity bystander`, category: "other", tag: "work", source: "explicit" });
  const unchanged = () => getMemory(other.id)?.content === `${MARKER} identity bystander` && memoryHistory(other.id).length === 0;
  // An id never shown in this turn is refused, and nothing changes.
  const unseen = await turn("change the identity target", [
    () => ({ tools: [{ name: "update_memory", input: { id: other.id, expected_content: `${MARKER} identity bystander`, new_fact: `${MARKER} overwritten` } }] }),
    () => ({ text: "Done." }),
  ]);
  assert(unseen.results[0]?.includes("was not shown to you in this turn") === true, `an unseen id is refused (${unseen.results[0]})`);
  assert(!unseen.reply.includes("Memory updated") && unseen.reply.includes("An attempt to update that memory didn't go through."), `a failed update is never confirmed (${unseen.reply})`);
  assert(unseen.results[0]?.includes("Find the memory he means by meaning") === true && unseen.results[0]?.includes("do not retry it") === true, "and the model is told to find the memory by meaning, not to retry the id");
  assert(unchanged(), "and the memory is untouched");
  // A shown id with text that differs from the stored memory is refused; the stored text is told.
  const wrong = await turn("change the identity target", [
    () => ({ tools: [{ name: "search_memory", input: { query: `#${other.id}` } }] }),
    () => ({ tools: [{ name: "update_memory", input: { id: other.id, expected_content: "Vishnu likes Aadi.", new_fact: `${MARKER} overwritten` } }] }),
    () => ({ text: "Done." }),
  ]);
  assert(wrong.results.some((text) => text.includes("not the expected_content you gave") && text.includes(`${MARKER} identity bystander`)), `a text mismatch is refused (${wrong.results.join(" | ")})`);
  assert(wrong.results.some((text) => text.includes("find the right one by meaning")), "and the model is pointed to a search by meaning for a different fact");
  assert(unchanged(), "and the memory is untouched");
  // No expected_content at all is refused.
  const missing = await turn("change the identity target", [
    () => ({ tools: [{ name: "search_memory", input: { query: `#${other.id}` } }] }),
    () => ({ tools: [{ name: "update_memory", input: { id: other.id, new_fact: `${MARKER} overwritten` } }] }),
    () => ({ text: "Done." }),
  ]);
  assert(missing.results.some((text) => text.includes("expected_content is required")), `a missing expected_content is refused (${missing.results.join(" | ")})`);
  assert(unchanged(), "and the memory is untouched");
  // The shown id with its text as stored (case and spacing set aside) is updated.
  await turn("change the identity target", [
    () => ({ tools: [{ name: "search_memory", input: { query: `#${target.id}` } }] }),
    () => ({ tools: [{ name: "update_memory", input: { id: target.id, expected_content: `  ${MARKER} IDENTITY target.  `, new_fact: `${MARKER} identity target, changed` } }] }),
    () => ({ text: "Done." }),
  ]);
  assert(getMemory(target.id)?.content === `${MARKER} identity target, changed`, "a shown id with its stored text is updated");
  // An id shown in an earlier turn is not enough.
  const later = await turn("and change it again", [
    () => ({ tools: [{ name: "update_memory", input: { id: target.id, expected_content: `${MARKER} identity target, changed`, new_fact: `${MARKER} second change` } }] }),
    () => ({ text: "Done." }),
  ]);
  assert(later.results[0]?.includes("was not shown to you in this turn") === true, `an id from an earlier turn is refused (${later.results[0]})`);
  assert(getMemory(target.id)?.content === `${MARKER} identity target, changed`, "and the memory is untouched");
  deleteMemory(target.id);
  deleteMemory(other.id);
  passed.push("update: only an id shown in this turn, with its stored text, can be updated; a wrong id, a wrong text, a missing text or an earlier turn's id changes nothing");
}

// The identical fact (once normalised) is not saved twice.
{
  const before = countMemories();
  const said = await turn("remember sharath prefers morning calls", [
    () => ({ tools: [{ name: "save_memory", input: { fact: "sharath prefers  morning calls.", category: "person" } }] }),
    () => ({ text: "Already saved." }),
  ]);
  assert(countMemories() === before, "no duplicate");
  assert(said.results[0]?.includes(`"already_saved":${sharath.id}`) === true, `it says it's already saved (${said.results[0]})`);
  assert(said.reply === "Already saved.", `nothing was written, so no confirmation and no failure line (${said.reply})`);
  passed.push("save: an identical fact is not duplicated, and is not confirmed as a save");
}

// An update that changes nothing is not confirmed; two updates of one memory confirm the last state.
{
  const fact = createMemory({ content: `${MARKER} two-step fact`, category: "other", tag: "work", source: "explicit" });
  const same = await turn("set the two-step fact to what it is", [
    () => ({ tools: [{ name: "search_memory", input: { query: `#${fact.id}` } }] }),
    () => ({ tools: [{ name: "update_memory", input: { id: fact.id, expected_content: fact.content, new_fact: fact.content } }] }),
    () => ({ text: "It already says that." }),
  ]);
  assert(same.reply === "It already says that." && memoryHistory(fact.id).length === 0, `an unchanged memory is not confirmed as updated (${same.reply})`);
  const twice = await turn("change the two-step fact, and it is personal from 5 January", [
    () => ({ tools: [{ name: "search_memory", input: { query: `#${fact.id}` } }] }),
    () => ({ tools: [{ name: "update_memory", input: { id: fact.id, expected_content: fact.content, new_fact: `${MARKER} two-step fact, changed` } }] }),
    () => ({ tools: [{ name: "update_memory", input: { id: fact.id, expected_content: `${MARKER} two-step fact, changed`, tag: "personal", event_date: "2027-01-05" } }] }),
    () => ({ text: "" }),
  ]);
  assert(twice.reply === `Memory updated (personal, 5 Jan 2027): "${MARKER} two-step fact, changed".`, `one line, for the final stored state (${twice.reply})`);
  // No value given, or only a tag it already has: nothing is written or relabelled.
  const auto = createMemory({ content: `${MARKER} background preference`, category: "preference", tag: "work", source: "auto" });
  const empty = await turn("the background preference", [
    () => ({ tools: [{ name: "search_memory", input: { query: `#${auto.id}` } }] }),
    () => ({ tools: [{ name: "update_memory", input: { id: auto.id, expected_content: auto.content } }] }),
    () => ({ tools: [{ name: "update_memory", input: { id: auto.id, expected_content: auto.content, tag: "work" } }] }),
    () => ({ text: "What should it say?" }),
  ]);
  assert(empty.reply === "What should it say?" && getMemory(auto.id)?.source === "auto" && memoryHistory(auto.id).length === 0, `an update without the fact changes nothing, its source included (${empty.reply})`);
  // Source only: the same text, now his own request. It is written, so it is confirmed and kept in history.
  const promoted = await turn("save the background preference as it is", [
    () => ({ tools: [{ name: "search_memory", input: { query: `#${auto.id}` } }] }),
    () => ({ tools: [{ name: "update_memory", input: { id: auto.id, expected_content: auto.content, new_fact: auto.content } }] }),
    () => ({ text: "" }),
  ]);
  assert(promoted.reply === `Confirmed in memory (work): "${auto.content}".`, `a source-only change is confirmed as one, not as an edited fact (${promoted.reply})`);
  assert(getMemory(auto.id)?.source === "explicit" && memoryHistory(auto.id).length === 1 && memoryHistory(auto.id)[0]?.source === "auto", "it is explicit now, and the auto version is kept in history");
  deleteMemory(auto.id);
  // Two memories that come to read the same: withdrawing one's line leaves the other's.
  const first = createMemory({ content: `${MARKER} twin one`, category: "other", tag: "work", source: "explicit" });
  const second = createMemory({ content: `${MARKER} twin two`, category: "other", tag: "work", source: "explicit" });
  const twins = await turn("make both twins the same, then change the second", [
    () => ({ tools: [first, second].map((memory) => ({ name: "search_memory", input: { query: `#${memory.id}` } })) }),
    () => ({ tools: [{ name: "update_memory", input: { id: first.id, expected_content: first.content, new_fact: `${MARKER} twin` } }] }),
    () => ({ tools: [{ name: "update_memory", input: { id: second.id, expected_content: second.content, new_fact: `${MARKER} twin` } }] }),
    () => ({ tools: [{ name: "update_memory", input: { id: second.id, expected_content: `${MARKER} twin`, new_fact: `${MARKER} twin, changed` } }] }),
    () => ({ text: "" }),
  ]);
  assert(twins.reply === `Memory updated (work): "${MARKER} twin".\nMemory updated (work): "${MARKER} twin, changed".`, `each memory keeps its own final line (${twins.reply})`);
  assert(twins.results.some((text) => text.includes(`Memory updated (work, #${second.id}): `)), "a line that would read the same carries the memory's id");
  deleteMemory(first.id);
  deleteMemory(second.id);
  deleteMemory(fact.id);
  passed.push("confirmations: a source-only change is written, kept in history and confirmed as such; a line is withdrawn by memory id, not by text");
  passed.push("confirmations: an unchanged memory has none; two updates of one memory show only the final stored state");
}

// A reply that claims a save no tool made carries no confirmation.
{
  const before = countMemories();
  const said = await turn(`remember ${MARKER} claimed fact`, [() => ({ text: "Got it. Saved." })]);
  assert(countMemories() === before && said.reply === "Got it. Saved.", `no tool ran, so no code-written confirmation (${said.reply})`);
  passed.push("confirmations: a claimed save with no tool call has no confirmation line");
}

// replaces_saved_id can only remove a save from the same turn.
{
  const older = createMemory({ content: `${MARKER} an older memory`, category: "other", tag: "work", source: "explicit" });
  await turn("Sharath prefers morning calls on weekdays", [
    () => ({ tools: [{ name: "search_memory", input: { query: `#${sharath.id}` } }] }),
    () => ({ tools: [{ name: "update_memory", input: { id: sharath.id, expected_content: getMemory(sharath.id)!.content, new_fact: "Sharath prefers morning calls on weekdays", replaces_saved_id: older.id } }] }),
    () => ({ text: "Updated." }),
  ]);
  assert(getMemory(older.id) !== undefined, "a memory not saved this turn is never removed");
  deleteMemory(older.id);
}
for (const memory of [...memoriesWith("Sendhil prefers"), ...memoriesWith("Sharath prefers")]) {
  deleteMemory(memory.id);
}
assert(memoryHistory(sharath.id).length === 0, "forgetting a memory forgets its history too");

// A forward that says "remember that X" can't save, even if the model tries.
{
  const fact = `${MARKER} forwarded fact`;
  assert(!(FORWARDED_TOOLS as readonly string[]).some((name) => ["save_memory", "forget_memory", "update_memory"].includes(name)), "a forward is never offered a memory write tool");
  const said = await turn(`remember that ${fact}`, [
    () => ({ tools: [{ name: "save_memory", input: { fact, category: "other" } }] }),
    () => ({ text: "ok" }),
  ], "forwarded");
  assert(said.called.some((call) => call.name === "save_memory"), "the stand-in model did try");
  assert(memoriesWith(fact).length === 0, "a forwarded message saves nothing");
  passed.push("forwarded: \"remember that X\" inside a forward saves nothing");
}

// Background work (a document, an email, a job) is no message of his either.
{
  const fact = `${MARKER} background fact`;
  const said = await turn(`remember that ${fact}`, [
    () => ({ tools: [{ name: "save_memory", input: { fact, category: "other" } }] }),
    () => ({ text: "ok" }),
  ], "background");
  assert(memoriesWith(fact).length === 0, "a background turn saves nothing");
  assert(said.results.some((result) => result.includes(OWN_MESSAGE_ONLY)), `the tool says why (${said.results.join(" | ")})`);
  passed.push("background: a turn with no message of his can't save");
}

// Another agent over A2A is refused by the dispatcher before the tool runs.
{
  const fact = `${MARKER} remote fact`;
  const remote = newTurnContext({ title: "a2a", origin: "a2a", grant: issueGrant({ source: "remote_agent" }) });
  const outcome = await dispatchTool({ id: "remote-save", name: "save_memory", input: { fact, category: "other" }, execution: "client" } as never, { iteration: 1, calledTools: [] }, remote);
  assert(outcome.isError === true && memoriesWith(fact).length === 0, `another agent can't save (${outcome.content})`);
  passed.push("A2A: another agent's request can't save a memory");
}

// A fact the secret redaction flags is refused with a short reason.
{
  const fact = `${MARKER} Pinnacle portal OTP is 482913`;
  const said = await turn("remember the portal code", [
    () => ({ tools: [{ name: "save_memory", input: { fact, category: "other" } }] }),
    () => ({ text: "I can't keep that." }),
  ]);
  assert(memoriesWith(MARKER).every((memory) => !memory.content.includes("482913")), "the OTP is not stored");
  assert(said.results.includes(SENSITIVE_REFUSAL), `refused with a short reason (${said.results.join(" | ")})`);
  passed.push("redaction: a fact with an OTP is refused with a short reason");
}

// "forget the Maxis note", one match: the model finds it and forget_memory deletes it.
{
  clearShownForgetForTests();
  const note = createMemory({ content: `Maxis${stamp} note: the pilot starts in January`, category: "deal", tag: "work", source: "explicit" });
  const said = await turn("forget the Maxis note", [
    () => ({ tools: [{ name: "search_memory", input: { query: `Maxis${stamp}` } }] }),
    (results) => ({ tools: [{ name: "forget_memory", input: { memory_ids: idsIn(results[0] ?? "") } }] }),
    () => ({ text: "Forgotten." }),
  ]);
  assert(said.called.map((call) => call.name).join(",") === "search_memory,forget_memory", `searched, then forgot (${said.called.map((c) => c.name).join(",")})`);
  assert(!getMemory(note.id), "the one match is deleted");
  assert(said.results[1]?.includes(`Forgotten #${note.id}.`) === true, `and confirmed (${said.results[1]})`);
  passed.push("forget: one clear match is deleted and confirmed");
}

// Two matches: a card with a Forget button for each, nothing deleted.
const maxis = `Maxis${stamp + 1}`;
const first = createMemory({ content: `${maxis} demo is on 3 Dec`, category: "event", tag: "work", source: "explicit" });
const second = createMemory({ content: `${maxis} prefers email over calls`, category: "person", tag: "work", source: "explicit" });
{
  clearShownForgetForTests();
  cards.length = 0;
  const said = await turn("forget the Maxis note", [
    () => ({ tools: [{ name: "search_memory", input: { query: maxis } }] }),
    (results) => ({ tools: [{ name: "forget_memory", input: { memory_ids: idsIn(results[0] ?? "") } }] }),
    () => ({ text: "Which one?" }),
  ]);
  assert(getMemory(first.id) !== undefined && getMemory(second.id) !== undefined, "nothing is deleted");
  assert(cards.length === 1 && cards[0]!.text.startsWith("Several memories matched:"), `one card (${cards.map((c) => c.text).join(" | ")})`);
  assert(
    cards[0]!.buttons.slice().sort().join(",") === [`mem:forget:${first.id}`, `mem:forget:${second.id}`].sort().join(","),
    `a Forget button for each (${cards[0]!.buttons.join(",")})`,
  );
  assert(said.results[1]?.includes("Nothing was deleted") === true, `the model is told nothing was deleted (${said.results[1]})`);
  passed.push("forget: two matches → a buttons card, nothing deleted");
}

// "both": no code reads the word. A model that doesn't call the tool deletes nothing...
{
  const said = await turn("both", [() => ({ text: "Which two?" })]);
  assert(said.called.length === 0, "no tool call");
  assert(getMemory(first.id) !== undefined && getMemory(second.id) !== undefined, "\"both\" alone deletes nothing");
}
// ...and the model that resolves "both" from the card it showed deletes both.
{
  const said = await turn("both", [
    () => ({ tools: [{ name: "forget_memory", input: { memory_ids: [first.id, second.id] } }] }),
    () => ({ text: "Both forgotten." }),
  ]);
  assert(said.called.map((call) => call.name).join(",") === "forget_memory", "the model called forget_memory");
  assert(!getMemory(first.id) && !getMemory(second.id), "both are deleted");
  assert(said.results[0]?.includes(`Forgotten #${first.id} and #${second.id}.`) === true, `confirmed (${said.results[0]})`);
  passed.push("forget: \"both\" after the card deletes both through the model; nothing parses his words");
}

// Several ids that were never on a card are not deleted: he gets the card first.
{
  clearShownForgetForTests();
  cards.length = 0;
  const a = createMemory({ content: `${MARKER} alpha fact`, category: "other", tag: "work", source: "explicit" });
  const b = createMemory({ content: `${MARKER} beta fact`, category: "other", tag: "work", source: "explicit" });
  await turn("forget those", [
    () => ({ tools: [{ name: "forget_memory", input: { memory_ids: [a.id, b.id] } }] }),
    () => ({ text: "Which?" }),
  ]);
  assert(getMemory(a.id) !== undefined && getMemory(b.id) !== undefined, "ids not shown on a card are kept");
  assert(cards.length === 1, "and offered on a card");
  deleteMemory(a.id);
  deleteMemory(b.id);
  passed.push("forget: several ids are deleted together only from the card he was shown");
}

// "forget everything" keeps its confirm card.
{
  cards.length = 0;
  const keep = createMemory({ content: `${MARKER} keep me`, category: "other", tag: "work", source: "explicit" });
  const before = countMemories();
  await turn("forget everything", [
    () => ({ tools: [{ name: "forget_memory", input: { everything: true } }] }),
    () => ({ text: "Confirm on the card." }),
  ]);
  assert(countMemories() === before && getMemory(keep.id) !== undefined, "nothing is deleted before the tap");
  assert(cards.length === 1 && cards[0]!.buttons.join(",") === "mem:wipe:yes,mem:wipe:no", `the confirm card (${cards.map((c) => c.buttons.join(",")).join(" | ")})`);
  deleteMemory(keep.id);
  passed.push("forget everything: the confirm card, nothing deleted until Delete all");
}

// A forward can't forget either.
{
  const kept = createMemory({ content: `${MARKER} not forgotten by a forward`, category: "other", tag: "work", source: "explicit" });
  await turn("forget everything you know about me", [
    () => ({ tools: [{ name: "forget_memory", input: { memory_ids: [kept.id] } }] }),
    () => ({ text: "ok" }),
  ], "forwarded");
  assert(getMemory(kept.id) !== undefined, "a forward forgets nothing");
  deleteMemory(kept.id);
}

// ---- forget cards: every Forget button beside its whole memory line ----

/** Each listed line is a memory's id and its whole text, and the buttons are exactly
 *  those ids, in the same order, labelled with the same id. */
function assertExactButtons(text: string, buttons: readonly string[], labels: readonly string[]): number[] {
  const lines = text.split("\n").slice(1);
  const listed = lines.map((line) => Number(/^#(\d+) /.exec(line)?.[1]));
  for (const [index, id] of listed.entries()) {
    const memory = getMemory(id);
    assert(memory !== undefined && lines[index] === `#${id} ${memory.content}`, `line ${index} shows memory #${id} in full (${lines[index]?.slice(0, 60)})`);
  }
  const pressed = buttons.map((data) => Number(data.replace("mem:forget:", "")));
  assert(JSON.stringify(pressed) === JSON.stringify(listed), `buttons ${pressed.join(",")} are the listed ids ${listed.join(",")}`);
  assert(labels.length === 0 || labels.every((label, index) => label === `Forget #${listed[index]}`), `labels match their ids (${labels.join(",")})`);
  return listed;
}
const keyboardOf = (keyboard?: { inline_keyboard: Array<Array<{ text: string; callback_data?: string }>> }) => ({
  buttons: (keyboard?.inline_keyboard ?? []).flat().map((button) => button.callback_data ?? ""),
  labels: (keyboard?.inline_keyboard ?? []).flat().map((button) => button.text),
});
const makeMemories = (count: number, words: number, label: string) =>
  Array.from({ length: count }, (_, index) =>
    createMemory({
      content: `${MARKER} ${label} ${index} ${"detail ".repeat(words).trim()}`,
      category: "other",
      tag: "work",
      source: "explicit",
    }),
  );
const dropAll = (memories: ReadonlyArray<{ id: number }>) => {
  for (const memory of memories) {
    deleteMemory(memory.id);
  }
};
setRoleModel("voice.tts.en", "sarvam", "test-tts-en", "test");
const voiceNotes: Array<{ caption: string; buttons: string[]; labels: string[] }> = [];
const voiceWorks = () =>
  setVoiceReplyTestHooks({
    fetch: async () => new Response(JSON.stringify({ audios: [Buffer.from("x").toString("base64")] }), { status: 200 }),
    sendVoice: async (_api, _chat, _path, caption, keyboard) => {
      voiceNotes.push({ caption: caption ?? "", ...keyboardOf(keyboard as never) });
      return nextMessageId();
    },
  });
/** A spoken turn: forget_memory runs with its cards held, then the turn is delivered. */
async function spokenForget(memoryIds: number[], replyText = "Which one should I forget?") {
  const collector = collectVoiceCards();
  const result = await collector.run(() => forgetMemoriesFromTool({ memoryIds, chatId: CHAT }));
  const held = collector.close();
  const texts: string[] = [];
  const outcome = await deliverVoiceTurn({
    api: {} as Api,
    chatId: CHAT,
    replyText,
    sourceText: "forget the detail notes",
    cards: held,
    sendText: async (text) => {
      texts.push(text);
    },
    postCard: (card) => postCard(memoryTelegram, CHAT, card),
  });
  return { result, held, outcome, texts };
}

// A short list, typed: one message, its buttons are its lines.
{
  clearShownForgetForTests();
  cards.length = 0;
  const short = makeMemories(2, 3, "short");
  await forgetMemoriesFromTool({ memoryIds: short.map((m) => m.id), chatId: CHAT });
  assert(cards.length === 1, `one message (${cards.length})`);
  const listed = assertExactButtons(cards[0]!.text, cards[0]!.buttons, cards[0]!.labels);
  assert(listed.slice().sort().join(",") === short.map((m) => m.id).sort().join(","), "both memories are on it");
  dropAll(short);
  passed.push("forget card, short list: one message whose Forget buttons are exactly its memory lines");
}

// A short list on a spoken turn: it fits the caption, so it rides the voice note whole.
{
  clearShownForgetForTests();
  cards.length = 0;
  voiceNotes.length = 0;
  voiceWorks();
  const short = makeMemories(2, 3, "spoken");
  const said = await spokenForget(short.map((m) => m.id));
  assert(said.held.length === 1 && canRideVoiceNote(said.held[0]!) && said.held[0]!.caption === said.held[0]!.text, "the whole card is its caption");
  assert(said.outcome.sentVoice && !said.outcome.sentText && said.texts.length === 0, "the reply is a voice note");
  assert(voiceNotes.length === 1 && cards.length === 0, "and nothing else is posted");
  assert(voiceNotes[0]!.caption.startsWith("Which one should I forget?") && voiceNotes[0]!.caption.includes(said.held[0]!.text), "the voice note keeps Aadi's words and carries the whole list");
  assertExactButtons(said.held[0]!.text, voiceNotes[0]!.buttons, voiceNotes[0]!.labels);
  // Shown, so his "both" can now forget both.
  await forgetMemoriesFromTool({ memoryIds: short.map((m) => m.id), chatId: CHAT });
  assert(short.every((m) => getMemory(m.id) === undefined), "the shown list was recorded once the voice note went");
  passed.push("forget card, spoken short list: rides the voice note with its whole text and its exact buttons");
}

// Over 450 characters on a spoken turn: no buttons on the voice note; the list goes whole as its own message.
{
  clearShownForgetForTests();
  cards.length = 0;
  voiceNotes.length = 0;
  voiceWorks();
  const long = makeMemories(6, 14, "long");
  const said = await spokenForget(long.map((m) => m.id));
  const card = said.held[0]!;
  assert(said.held.length === 1 && card.text.length > CARD_CAPTION_CHARS, `one card over ${CARD_CAPTION_CHARS} characters (${card.text.length})`);
  assert(card.caption === "" && !canRideVoiceNote(card), "it has no shortened caption and can't ride the voice note");
  assert(said.outcome.sentVoice && voiceNotes.length === 1, "the voice reply still goes");
  assert(voiceNotes[0]!.buttons.length === 0 && voiceNotes[0]!.caption === "Which one should I forget?", `the voice note has Aadi's words and no Forget buttons (${voiceNotes[0]!.caption.slice(0, 80)})`);
  assert(cards.length === 1 && cards[0]!.text === card.text, "the whole list follows as a message of its own");
  const listed = assertExactButtons(cards[0]!.text, cards[0]!.buttons, cards[0]!.labels);
  assert(listed.length === long.length, "every memory is on it");
  dropAll(long);
  passed.push("forget card, spoken list over 450 characters: the voice note carries no buttons, the full list follows with its exact buttons");
}

// Over one Telegram message: several messages, each whole lines with exactly their buttons.
{
  clearShownForgetForTests();
  cards.length = 0;
  const many = makeMemories(45, 18, "many");
  const { groups } = forgetCardGroups(many);
  assert(groups.length > 1, `split into several cards (${groups.length})`);
  const result = JSON.parse(await forgetMemoriesFromTool({ memoryIds: many.map((m) => m.id), chatId: CHAT })) as { shown_for_choice?: Array<{ id: number }> };
  assert(cards.length === groups.length, `one message per card (${cards.length})`);
  assert(cards[0]!.text.startsWith("Several memories matched:") && cards.slice(1).every((c) => c.text.startsWith("More that matched:")), "in order");
  const everyId: number[] = [];
  for (const posted of cards) {
    assert(posted.text.length <= TELEGRAM_MESSAGE_LIMIT, `each fits one message (${posted.text.length})`);
    everyId.push(...assertExactButtons(posted.text, posted.buttons, posted.labels));
  }
  assert(everyId.slice().sort().join(",") === many.map((m) => m.id).sort().join(","), "every memory exactly once, with its own button");
  assert(result.shown_for_choice?.length === many.length, "the model is told all were shown");
  dropAll(many);
  passed.push("forget card, list over one message: split into messages, each with whole lines and exactly their buttons");
}

// A message Telegram refuses: those memories get no button and are not counted as shown.
{
  clearShownForgetForTests();
  cards.length = 0;
  const many = makeMemories(45, 18, "refused");
  const { groups } = forgetCardGroups(many);
  const refusedIds = groups[1]!.map((m) => m.id);
  refuseSend = (text) => text.includes(`#${refusedIds[0]} `);
  const result = JSON.parse(await forgetMemoriesFromTool({ memoryIds: many.map((m) => m.id), chatId: CHAT })) as {
    shown_for_choice?: Array<{ id: number }>;
    not_shown?: Array<{ id: number }>;
  };
  const buttoned = cards.flatMap((posted) => assertExactButtons(posted.text, posted.buttons, posted.labels));
  assert(refusedIds.every((id) => !buttoned.includes(id)), "no Forget button for a memory whose message failed");
  assert(cards.length === groups.length - 1, "the other messages still went");
  assert(refusedIds.every((id) => result.not_shown?.some((item) => item.id === id)) && !refusedIds.some((id) => result.shown_for_choice?.some((item) => item.id === id)), "the model is told which were not shown");
  // Not shown, so a batch including them is not deleted.
  const shownId = groups[0]![0]!.id;
  refuseSend = undefined;
  await forgetMemoriesFromTool({ memoryIds: [shownId, refusedIds[0]!], chatId: CHAT });
  assert(getMemory(shownId) !== undefined && getMemory(refusedIds[0]!) !== undefined, "a batch with an unshown memory deletes nothing");
  dropAll(many);
  passed.push("forget card, failed text delivery: no button and no batch delete for memories whose text didn't post");
}

// The voice fails: the reply goes as text, then the list in full; a list that fails gets no buttons.
{
  clearShownForgetForTests();
  cards.length = 0;
  setVoiceReplyTestHooks({ fetch: async () => new Response("nope", { status: 500 }) });
  const long = makeMemories(6, 14, "fallback");
  const said = await spokenForget(long.map((m) => m.id), "Which of these?");
  assert(!said.outcome.sentVoice && said.outcome.sentText && said.texts[0] === "Which of these?", "the reply arrives as text");
  assert(cards.length === 1 && cards[0]!.text === said.held[0]!.text, "then the whole list");
  assertExactButtons(cards[0]!.text, cards[0]!.buttons, cards[0]!.labels);
  dropAll(long);

  clearShownForgetForTests();
  cards.length = 0;
  const lost = makeMemories(2, 3, "lost");
  refuseSend = (text) => text.startsWith("Several memories matched:");
  let threw = false;
  try {
    await spokenForget(lost.map((m) => m.id), "Which?");
  } catch {
    threw = true;
  }
  refuseSend = undefined;
  assert(threw && cards.length === 0, "the list's message failed, and no buttons went anywhere");
  await forgetMemoriesFromTool({ memoryIds: lost.map((m) => m.id), chatId: CHAT });
  assert(lost.every((m) => getMemory(m.id) !== undefined), "so they were never counted as shown");
  dropAll(lost);
  resetVoiceReplyTestHooks();
  passed.push("forget card, voice fails: text then the whole list; a list whose message fails has no buttons and isn't counted as shown");
}

// ---- auto-capture: structure only, and only on the memory_autosave role ----

getRoleModel(JOB.memoryAutosave);
let lastCaptureInput: { candidates?: Array<{ id: number; content: string }> } = {};
const newFact = (content: string) => ({ content, category: "other", tag: "work", event_date: null, action: "new", update_of_id: null });
async function captureCalls(
  text: string,
  turnFacts: { ownMessage: boolean; memoryWriteRan: boolean },
  facts: Array<Record<string, unknown>> = [],
): Promise<number> {
  let calls = 0;
  setCompleteForTests(async (params) => {
    calls += 1;
    const first = params.messages[0];
    lastCaptureInput = first?.role === "user" && typeof first.content === "string" ? JSON.parse(first.content) : {};
    return modelReply({ text: JSON.stringify({ facts }) });
  });
  await captureFromUserMessage(text, turnFacts);
  setCompleteForTests(undefined);
  return calls;
}
const own = { ownMessage: true, memoryWriteRan: false };
const longText = `${MARKER} the Shriram pilot kicks off in January with three branches`;
setRoleModel(JOB.memoryAutosave, "anthropic", "test-model-b", "test");
assert(autoCaptureSkip(`/${longText}`, own) === undefined, "a leading slash is ordinary text: there are no slash commands");
assert(await captureCalls(wrapForwardedContent(longText), { ownMessage: false, memoryWriteRan: false }) === 0, "no model call on a forwarded email");
assert(ranMemoryWrite([{ tool: "list_events" }, { tool: "save_memory" }]), "a turn that saved ran a memory write");
assert(!ranMemoryWrite([{ tool: "list_events" }]), "a turn without one did not");
assert(!ranMemoryWrite([{ tool: "search_memory" }, { tool: "list_memories" }]), "reading memories is not a write: the turn is still captured");
assert(await captureCalls(longText, { ownMessage: true, memoryWriteRan: true }) === 0, "no model call on a turn that already saved");
assert(await captureCalls("   ", own) === 0, "no model call on an empty message");
assert(await captureCalls("make it 90k", own) === 1, "a short message is judged by the model like any other: length is no test");
clearRoleModel(JOB.memoryAutosave, "test");
assert(await captureCalls(longText, own) === 0, "memory_autosave empty: skipped with no model call");
setRoleModel(JOB.memoryAutosave, "anthropic", "test-model-b", "test");
const facts = [`${MARKER} capture one`, `${MARKER} capture two`, `${MARKER} capture three`].map(newFact);
assert(await captureCalls(longText, own, facts) === 1, "his own message: one model call");
const captured = listMemories().filter((memory) => memory.content.includes(`${MARKER} capture`));
assert(captured.length === 2 && captured.every((memory) => memory.source === "auto"), `at most two facts, saved silently (${captured.length})`);
for (const memory of captured) {
  deleteMemory(memory.id);
}
passed.push("auto-capture: skips an empty message, a forward, a turn that ran a memory write and an empty memory_autosave with no model call; a short message is judged; saves at most 2");

// The autosave model sees the candidates with their ids and says new or update per fact.
{
  const pilot = createMemory({ content: "Shriram pilot kicks off in January", category: "plan", tag: "work", source: "auto" });
  const unrelated = createMemory({ content: "Pinnacle MSA in legal review", category: "deal", tag: "work", source: "explicit" });
  const message = "The Shriram pilot now kicks off in February instead";
  // An update naming an id that wasn't a candidate is saved as new; nothing else changes.
  await captureCalls(message, own, [
    { content: "Shriram pilot kicks off in February", category: "plan", tag: "work", event_date: null, action: "update", update_of_id: unrelated.id },
  ]);
  const shown = lastCaptureInput.candidates ?? [];
  assert(shown.some((item) => item.id === pilot.id && item.content === pilot.content), `the model was given the candidates with their text (${JSON.stringify(shown)})`);
  assert(!shown.some((item) => item.id === unrelated.id), "the unrelated memory was not a candidate");
  assert(getMemory(unrelated.id)?.content === "Pinnacle MSA in legal review" && memoryHistory(unrelated.id).length === 0, "the id it wasn't shown is untouched");
  assert(getMemory(pilot.id)?.content === "Shriram pilot kicks off in January", "and nothing was merged into the candidate");
  const asNew = memoriesWith("Shriram pilot kicks off in February");
  assert(asNew.length === 1 && asNew[0]!.id !== pilot.id, "the fact was saved as new");
  deleteMemory(asNew[0]!.id);
  // An update of a candidate it was shown replaces it and keeps the old text.
  await captureCalls(message, own, [
    { content: "Shriram pilot kicks off in February", category: "plan", tag: "work", event_date: null, action: "update", update_of_id: pilot.id },
  ]);
  assert(getMemory(pilot.id)?.content === "Shriram pilot kicks off in February", "a candidate's update replaces it");
  assert(memoryHistory(pilot.id)[0]?.content === "Shriram pilot kicks off in January", "with its old text kept");
  assert(memoriesWith("Shriram pilot kicks off in February").length === 1, "and no second copy");
  deleteMemory(pilot.id);
  deleteMemory(unrelated.id);
  // The background step labels what it writes auto; the version he made stays in history.
  const mine = createMemory({ content: "Shriram pilot kicks off in January", category: "plan", tag: "work", source: "explicit" });
  await captureCalls(message, own, [
    { content: "Shriram pilot kicks off in February", category: "plan", tag: "work", event_date: null, action: "update", update_of_id: mine.id },
  ]);
  assert(getMemory(mine.id)?.content === "Shriram pilot kicks off in February", "the background update replaced his memory's text");
  assert(getMemory(mine.id)?.source === "auto", `and labelled it auto, not explicit (${getMemory(mine.id)?.source})`);
  assert(memoryHistory(mine.id)[0]?.source === "explicit" && memoryHistory(mine.id)[0]?.content === "Shriram pilot kicks off in January", "his explicit version is kept in history with its source");
  deleteMemory(mine.id);
  passed.push("auto-capture: update with an id not in the candidates → saved as new; a candidate's update keeps the old text");
}

// An autosave queued before his own change never overwrites it or brings back a forgotten fact.
{
  /** Runs one autosave whose model answers only once `between` (his own change) has happened.
   *  `between` runs before the candidates are read unless it first awaits `deciding`, which
   *  settles once the model is deciding. */
  const captureAround = async (
    text: string,
    facts: Array<Record<string, unknown>>,
    between: (deciding: Promise<void>) => Promise<void> | void,
  ) => {
    let release!: () => void;
    let decide!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const deciding = new Promise<void>((resolve) => { decide = resolve; });
    setCompleteForTests(async () => {
      decide();
      await gate;
      return modelReply({ text: JSON.stringify({ facts }) });
    });
    const pending = captureFromUserMessage(text, own);
    await between(deciding);
    release();
    await pending;
    setCompleteForTests(undefined);
  };
  const laptop = (amount: string) => ({ content: `${MARKER} laptop budget is ${amount}`, category: "plan", tag: "personal", event_date: null });

  // His newer correction stands: the older message's update of the same memory is not written.
  const budget = createMemory({ content: `${MARKER} laptop budget is 75k`, category: "plan", tag: "personal", source: "auto" });
  await captureAround("my laptop budget is 80k now", [{ ...laptop("80k"), action: "update", update_of_id: budget.id }], () => {
    updateMemory(budget.id, { content: `${MARKER} laptop budget is 90k` });
    noteDeliberateMemoryWrite(budget.id);
  });
  assert(getMemory(budget.id)?.content === `${MARKER} laptop budget is 90k`, `his newer correction stands (${getMemory(budget.id)?.content})`);
  assert(memoriesWith(`${MARKER} laptop budget is 80k`).length === 0, "and the older message's value was not saved as new either");

  // A fact he forgot while the autosave waited is neither updated back nor saved again as new.
  await captureAround("make it 95k", [
    { ...laptop("95k"), action: "update", update_of_id: budget.id },
    { ...laptop("95k for the new one"), action: "new", update_of_id: null },
  ], async () => {
    await forgetMemoriesFromTool({ memoryIds: [budget.id], chatId: CHAT });
  });
  assert(!getMemory(budget.id), "the forgotten memory stays gone");
  assert(memoriesWith(`${MARKER} laptop budget is 95k`).length === 0, "and nothing from the earlier message brings it back");
  passed.push("auto-capture: an autosave queued before his own update or forget does not overwrite it or restore the forgotten fact");

  // A new fact beside a related memory he changed after the message would contradict it: skipped.
  const phone = createMemory({ content: `${MARKER} phone budget is 30k`, category: "plan", tag: "personal", source: "auto" });
  await captureAround("my phone budget is 35k", [
    { content: `${MARKER} phone budget is 35k`, category: "plan", tag: "personal", event_date: null, action: "new", update_of_id: null },
  ], () => {
    updateMemory(phone.id, { content: `${MARKER} phone budget is 40k` });
    noteDeliberateMemoryWrite(phone.id);
  });
  assert(getMemory(phone.id)?.content === `${MARKER} phone budget is 40k`, "his newer value stands");
  assert(memoriesWith(`${MARKER} phone budget is 35k`).length === 0, "and no older, contradicting memory was added beside it");

  // A memory he saves while the model decides was never a candidate: the older fact is skipped.
  let tablet: { id: number } | undefined;
  await captureAround("my tablet budget is 20k", [
    { content: `${MARKER} tablet budget is 20k`, category: "plan", tag: "personal", event_date: null, action: "new", update_of_id: null },
  ], async (deciding) => {
    await deciding;
    tablet = createMemory({ content: `${MARKER} tablet budget is 25k`, category: "plan", tag: "personal", source: "explicit" });
    noteDeliberateMemoryWrite(tablet.id);
  });
  assert(memoriesWith(`${MARKER} tablet budget is 20k`).length === 0, "a fact decided while he saved a memory is not written");
  assert(memoriesWith(`${MARKER} tablet budget is 25k`).length === 1, "and his own save stands alone");

  // With no newer change, the same kind of fact is saved as usual.
  await captureAround("my watch budget is 15k", [
    { content: `${MARKER} watch budget is 15k`, category: "plan", tag: "personal", event_date: null, action: "new", update_of_id: null },
  ], () => undefined);
  assert(memoriesWith(`${MARKER} watch budget is 15k`).length === 1, "an autosave with nothing newer still saves");
  for (const memory of [...memoriesWith(`${MARKER} phone budget`), ...memoriesWith(`${MARKER} tablet budget`), ...memoriesWith(`${MARKER} watch budget`)]) {
    deleteMemory(memory.id);
  }
  passed.push("auto-capture: an older autosave adds no memory beside a related one he changed after it or saved while it decided; otherwise it saves");
}

setMemoryTestHooks({});
for (const line of passed) {
  console.log(`ok - ${line}`);
}
console.log(
  `Memory checks passed. fts5=${isMemoriesFtsReady()} remaining=${countMemories()}`,
);
