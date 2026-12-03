/**
 * Regression: an incoming Telegram text message runs end to end through the real bot
 * middleware, in order: the shutdown gate, the tracked turn (lifecycle), the owner check,
 * routing, the model and the reply.
 *
 * The PR #54 hotfix: bot.ts imported two different functions named runOwnerTurn (the
 * lifecycle turn wrapper and the orchestrator's model turn). The build kept only the
 * orchestrator's, so the first middleware called it with no options and every message
 * threw before routing, with no reply. The wrapper is now imported as runTrackedTurn.
 *
 * Covered:
 * - two owner messages in a row each reach the model and get their reply;
 * - the reply is sent inside a tracked turn (during a shutdown, only a tracked turn may
 *   still write), and code outside a turn is not tracked;
 * - while shutting down, a message starts no turn and is not consumed: the same update,
 *   delivered again after the restart, is answered;
 * - a message from anyone but the owner reaches nothing.
 * A scripted model and a fake Telegram API; nothing leaves the process.
 */
import { bot } from "../src/bot.ts";
import { config } from "../src/config.ts";
import { externalWritesOpen, setLifecyclePhaseForTests } from "../src/lifecycle.ts";
import { setCompleteForTests, setRouteModelCompleteForTests, type CompleteParams, type CompleteResult } from "../src/llm.ts";
import { modelReply, nextMessageId } from "./fakes.ts";

let failures = 0;
function check(condition: boolean, message: string): void {
  if (condition) {
    console.log(`  ok: ${message}`);
  } else {
    failures += 1;
    console.error(`  FAIL: ${message}`);
  }
}

/** Whether the code running now belongs to a tracked turn: during a shutdown only such
 *  code may still start an external write. Synchronous, so nothing runs in between. */
function inTrackedTurn(): boolean {
  setLifecyclePhaseForTests("draining");
  try {
    return externalWritesOpen();
  } finally {
    setLifecyclePhaseForTests("running");
  }
}

// ---------------------------------------------------------------- fake Telegram
const OWNER = config.ownerTelegramId;
const sent: Array<{ chatId: number; text: string; tracked: boolean }> = [];
bot.api.config.use(async (_prev, method, payload) => {
  if (method === "getMe") {
    return { ok: true, result: { id: 999, is_bot: true, first_name: "Aadi", username: "aadi_test_bot" } } as never;
  }
  if (method === "sendMessage" || method === "editMessageText") {
    const { chat_id: chatId, text } = payload as { chat_id: number; text: string };
    sent.push({ chatId: Number(chatId), text, tracked: inTrackedTurn() });
    if (method === "sendMessage") {
      return {
        ok: true,
        result: { message_id: nextMessageId(), date: Math.floor(Date.now() / 1000), chat: { id: Number(chatId), type: "private" }, text },
      } as never;
    }
  }
  return { ok: true, result: true } as never;
});
await bot.init();

// ---------------------------------------------------------------- scripted model
// Every route (Aadi or a specialist) answers with the next scripted reply.
let modelTurns = 0;
const scripted: string[] = [];
async function scriptedModel(params: CompleteParams): Promise<CompleteResult> {
  if (params.tools.length === 0) {
    return modelReply({ text: '{"facts":[]}' });
  }
  modelTurns += 1;
  return modelReply({ text: scripted.shift() ?? "Nothing scripted." });
}
setCompleteForTests(scriptedModel);
setRouteModelCompleteForTests(async (_spec, params) => scriptedModel(params));

interface Update {
  update_id: number;
  message: {
    message_id: number;
    date: number;
    chat: { id: number; type: "private"; first_name: string };
    from: { id: number; is_bot: false; first_name: string };
    text: string;
  };
}

function textUpdate(text: string, fromId = OWNER): Update {
  const messageId = nextMessageId();
  return {
    update_id: messageId,
    message: {
      message_id: messageId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: fromId, type: "private", first_name: "Vishnu" },
      from: { id: fromId, is_bot: false, first_name: "Vishnu" },
      text,
    },
  };
}

/** Delivers one update as polling would; a thrown error is the bug this test covers. */
async function deliver(update: Update): Promise<{ error?: string; replies: string[] }> {
  const before = sent.length;
  let error: string | undefined;
  try {
    await bot.handleUpdate(update as never);
  } catch (caught) {
    const inner = (caught as { error?: unknown }).error ?? caught;
    error = inner instanceof Error ? `${inner.name}: ${inner.message}` : String(inner);
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  return { error, replies: sent.slice(before).filter((entry) => entry.chatId === update.message.chat.id).map((entry) => entry.text) };
}

console.log("- two owner messages in a row each get their reply, inside a tracked turn");
{
  for (const [index, reply] of ["First scripted reply.", "Second scripted reply."].entries()) {
    scripted.push(reply);
    const turnsBefore = modelTurns;
    const sentBefore = sent.length;
    const result = await deliver(textUpdate(`Tell me something interesting, part ${index + 1}.`));
    check(result.error === undefined, `message ${index + 1} is handled without an error (${result.error ?? "none"})`);
    check(modelTurns === turnsBefore + 1, `message ${index + 1} reaches the model (${modelTurns - turnsBefore} call(s))`);
    const delivered = sent.slice(sentBefore).find((entry) => entry.chatId === OWNER && entry.text.includes(reply));
    check(delivered !== undefined, `message ${index + 1} gets its reply (${JSON.stringify(result.replies)})`);
    check(delivered?.tracked === true, `message ${index + 1}'s reply is sent inside a tracked turn`);
  }
  check(!inTrackedTurn(), "code outside a turn is not tracked");
}

console.log("- while shutting down, a message starts no turn and is not consumed");
{
  const update = textUpdate("Tell me something interesting, during the shutdown.");
  const turnsBefore = modelTurns;
  setLifecyclePhaseForTests("draining");
  let gated: { error?: string; replies: string[] };
  try {
    gated = await deliver(update);
  } finally {
    setLifecyclePhaseForTests("running");
  }
  check(gated.error === undefined && modelTurns === turnsBefore && gated.replies.length === 0, "no turn, no reply, no error");
  scripted.push("Answered after the restart.");
  const redelivered = await deliver(update);
  check(redelivered.error === undefined && modelTurns === turnsBefore + 1 && redelivered.replies.some((text) => text.includes("Answered after the restart.")),
    `the same update delivered again is answered (${JSON.stringify(redelivered.replies)})`);
}

console.log("- a message from anyone but the owner reaches nothing");
{
  const stranger = OWNER + 1;
  const turnsBefore = modelTurns;
  const result = await deliver(textUpdate("Tell me something interesting, from a stranger.", stranger));
  check(result.error === undefined && modelTurns === turnsBefore && result.replies.length === 0, "no turn, no reply, no error");
}

setCompleteForTests(undefined);
setRouteModelCompleteForTests(undefined);
if (failures > 0) {
  console.error(`${failures} Telegram turn check(s) failed.`);
  process.exit(1);
}
console.log("Telegram turn checks passed.");
process.exit(0);
