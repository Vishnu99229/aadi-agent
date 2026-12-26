import {
  clearMessages,
  db,
  getRecentMessages,
  insertMessageEmbedding,
  listMessagesAwaitingEmbedding,
  listSearchableEmbeddings,
  saveMessage,
} from "../src/db.ts";
import {
  blobToFloats,
  EMBED_DIMS,
  embeddingProgress,
  embeddingProgressLine,
  embedScheme,
  SEARCH_HISTORY_NO_MATCH,
  documentEmbedText,
  floatsToBlob,
  runMessageEmbed,
  scoreHistory,
  searchHistory,
  setBatchEmbedForTests,
} from "../src/embeddings.ts";

import { clearRoleModel, setRoleModel } from "../src/model_settings.ts";

// The embeddings role, as Settings → Models would hold it (a fake id).
const EMBED_MODEL = "test-embed-model";
const EMBED_SCHEME = embedScheme(EMBED_MODEL);
setRoleModel("embeddings", "gemini", EMBED_MODEL, "test");

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}

function axis(index: number): number[] {
  const values = new Array<number>(EMBED_DIMS).fill(0);
  values[index] = 1;
  return values;
}

function latestId(): number {
  const row = getRecentMessages(1).at(-1);
  if (!row) {
    throw new Error("expected a message");
  }
  return row.id;
}

async function testRedactedEmbedAndSkippedTools(): Promise<void> {
  clearMessages();
  const seen: string[] = [];
  setBatchEmbedForTests(async (texts) => {
    seen.push(...texts);
    return {
      vectors: texts.map(() => axis(0)),
      tokens: texts.length,
    };
  });
  const body =
    "password hunter2 and the meeting stays on Tuesday for the pricing review";
  saveMessage("user", body);
  saveMessage("tool", `secret tool body ${"z".repeat(80)}`, "read_email");
  const result = await runMessageEmbed();
  assert(result.embedded === 1, `embedded ${result.embedded}`);
  assert(seen.length === 1, `embed calls ${seen.length}`);
  assert(!seen[0]!.includes("hunter2"), "raw password reached the embedder");
  assert(!seen[0]!.includes("secret tool body"), "tool row was embedded");
  assert(
    seen[0] === documentEmbedText(body.replace("hunter2", "[redacted]")),
    `embed text was ${seen[0]}`,
  );
}

async function testSearchRedactsAndIgnoresOtherModels(): Promise<void> {
  clearMessages();
  saveMessage(
    "assistant",
    "password hunter2 was the example in that old pricing thread about Tuesday",
  );
  const keptId = latestId();
  saveMessage(
    "assistant",
    "other-model-marker should not appear in search results at all",
  );
  const otherId = latestId();
  insertMessageEmbedding({
    messageId: keptId,
    createdAt: "2026-10-01 12:00:00",
    model: EMBED_MODEL,
    scheme: EMBED_SCHEME,
    dims: EMBED_DIMS,
    vector: floatsToBlob(axis(0)),
    skipReason: null,
  });
  insertMessageEmbedding({
    messageId: otherId,
    createdAt: "2026-10-01 12:00:00",
    model: "test-embed-old",
    scheme: "test-embed-old/768/other",
    dims: EMBED_DIMS,
    vector: floatsToBlob(axis(0)),
    skipReason: null,
  });
  setBatchEmbedForTests(async () => ({ vectors: [axis(0)], tokens: 1 }));
  const output = await searchHistory("what did we decide about Tuesday pricing", 5);
  assert(!output.includes("hunter2"), "search snippet still contains the password");
  assert(output.includes("[redacted]"), "search snippet was not redacted");
  assert(!output.includes("other-model-marker"), "other model row was returned");
}

/** A caller without the conversation finds what was just said; for one that has it, that never displaces older chat. */
async function testNewestMessages(): Promise<void> {
  clearMessages();
  const ids = ["the older pricing decision was made on a Monday", "the newer pricing decision moved it to Tuesday"].map((text, index) => {
    saveMessage("user", text);
    const messageId = latestId();
    insertMessageEmbedding({
      messageId, createdAt: `2026-10-0${index + 1} 12:00:00`, model: EMBED_MODEL, scheme: EMBED_SCHEME, dims: EMBED_DIMS,
      vector: floatsToBlob(axis(0)), skipReason: null,
    });
    return messageId;
  });
  setBatchEmbedForTests(async () => ({ vectors: [axis(0)], tokens: 1 }));
  const all = await scoreHistory("pricing decision", 5);
  assert(all.length === 2, `the newest messages are searched as well (${all.length})`);
  const inWindow = await scoreHistory("pricing decision", 1, ids[0]);
  assert(ids.every((id) => inWindow.some((hit) => hit.messageId === id)), "one already in the window comes on top of the limit");
}

async function testNoMatch(): Promise<void> {
  clearMessages();
  saveMessage("user", "This old note is about a completely different topic entirely");
  const keptId = latestId();
  insertMessageEmbedding({
    messageId: keptId,
    createdAt: "2026-09-01 00:00:00",
    model: EMBED_MODEL,
    scheme: EMBED_SCHEME,
    dims: EMBED_DIMS,
    vector: floatsToBlob(axis(0)),
    skipReason: null,
  });
  setBatchEmbedForTests(async () => ({ vectors: [axis(1)], tokens: 1 }));
  const output = await searchHistory("biryani recipe from last month please", 5);
  assert(output === SEARCH_HISTORY_NO_MATCH, `no-match text was ${output}`);
}

/** A new Message search model re-indexes: old rows are queued, re-embedded in a batch and replaced. */
async function testModelChangeReindex(): Promise<void> {
  clearMessages();
  setRoleModel("embeddings", "gemini", EMBED_MODEL, "test");
  const NEW_MODEL = "test-embed-model-b";
  const NEW_SCHEME = embedScheme(NEW_MODEL);
  const seen: Array<{ model: string; count: number }> = [];
  setBatchEmbedForTests(async (texts, model) => {
    seen.push({ model, count: texts.length });
    return { vectors: texts.map(() => axis(model === NEW_MODEL ? 1 : 0)), tokens: texts.length };
  });
  saveMessage("user", "the pricing review moved to Tuesday afternoon for everyone");
  saveMessage("assistant", "Noted, the pricing review is now on Tuesday afternoon");
  saveMessage("user", "and the vendor contract renewal is due next Friday");
  saveMessage("user", "ok");
  const ids = getRecentMessages(10).map((row) => row.id);
  type Row = { message_id: number; model: string; scheme: string; vector: Buffer | null; skip_reason: string | null };
  const rows = (): Row[] =>
    db.prepare("SELECT message_id, model, scheme, vector, skip_reason FROM message_embeddings ORDER BY message_id").all() as Row[];

  const first = await runMessageEmbed();
  assert(first.embedded === 3 && first.skippedShort === 1, `first index ${first.embedded}/${first.skippedShort}`);
  assert(rows().length === 4 && rows().every((row) => row.model === EMBED_MODEL), "indexed on the first model");

  setRoleModel("embeddings", "gemini", NEW_MODEL, "test");
  const queued = listMessagesAwaitingEmbedding(10, { model: NEW_MODEL, scheme: NEW_SCHEME }).map((row) => row.id);
  assert(queued.length === 4 && ids.every((id) => queued.includes(id)), `every old-model message is queued again (${queued.join(",")})`);
  const started = embeddingProgress();
  assert(started?.stale === 4 && started.done === 0 && started.total === 4, `progress at the start ${JSON.stringify(started)}`);
  assert(
    embeddingProgressLine() === `Re-index: 0 of 4 re-indexed. Search uses only ${NEW_MODEL} vectors meanwhile.`,
    `progress line ${embeddingProgressLine()}`,
  );
  assert(listSearchableEmbeddings(NEW_MODEL, NEW_SCHEME).length === 0, "search uses no old-model vectors meanwhile");

  seen.length = 0;
  const second = await runMessageEmbed();
  assert(second.embedded === 3 && second.skippedShort === 1, `re-index ${second.embedded}/${second.skippedShort}`);
  assert(seen.length === 1 && seen[0]!.model === NEW_MODEL && seen[0]!.count === 3, `one batch on the new model ${JSON.stringify(seen)}`);
  const after = rows();
  assert(after.length === 4, `old rows replaced, not added to (${after.length})`);
  assert(after.every((row) => row.model === NEW_MODEL && row.scheme === NEW_SCHEME), "every row is now the new model's");
  const vectors = after.filter((row) => row.vector !== null);
  assert(vectors.length === 3 && vectors.every((row) => blobToFloats(row.vector!)[1] === 1), "with the new model's vectors");
  assert(after.filter((row) => row.skip_reason === "short").length === 1, "the short one is marked again, for the new model");
  assert(listSearchableEmbeddings(NEW_MODEL, NEW_SCHEME).length === 3, "search finds the re-indexed messages");
  assert(listMessagesAwaitingEmbedding(10, { model: NEW_MODEL, scheme: NEW_SCHEME }).length === 0, "nothing is left to re-index");
  const finished = embeddingProgress();
  assert(finished?.stale === 0 && finished.done === 4 && finished.total === 4, `progress at the end ${JSON.stringify(finished)}`);
  assert(embeddingProgressLine() === "Index: all 4 messages embedded.", `final line ${embeddingProgressLine()}`);
  setRoleModel("embeddings", "gemini", EMBED_MODEL, "test");
}

async function main(): Promise<void> {
  try {
    await testRedactedEmbedAndSkippedTools();
    await testSearchRedactsAndIgnoresOtherModels();
    await testNewestMessages();
    await testNoMatch();
    await testModelChangeReindex();
    console.log("test-message-embeddings: ok");
  } finally {
    setBatchEmbedForTests(undefined);
  }
}

await main();

// No embeddings model set: nothing is embedded, and search by meaning finds nothing.
clearRoleModel("embeddings", "test");
{
  const unset = await runMessageEmbed();
  assert(unset.status === "no_model" && unset.embedded === 0, `no embeddings model: the job does nothing (${unset.status})`);
}
