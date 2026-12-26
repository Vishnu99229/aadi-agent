// Fitting a request to its model (src/context_window.ts). Pure: no model, no database.
import assert from "node:assert/strict";
import { canReadOn, fitMessages, messagesTokens } from "../src/context_window.ts";
import type { LlmMessage } from "../src/llm.ts";

const lines = (name: string, chars: number): string => {
  let text = "";
  for (let index = 1; text.length < chars; index += 1) text += `${name} line ${index}: something that was found.\n`;
  return text.trim();
};
const call = (id: string, name = "read_document"): LlmMessage =>
  ({ role: "assistant", textParts: [], toolCalls: [{ id, name, input: { id }, execution: "client" }] });
const result = (id: string, content: string): LlmMessage => ({ role: "tool", toolCallId: id, content, ref: id });
const request: LlmMessage = { role: "user", content: "Compare the two documents.", request: true };

{
  const messages = [request, call("r1"), result("r1", lines("First", 4_000))];
  const fit = fitMessages(messages, 50_000);
  assert(!fit.fitted && fit.messages === messages, "nothing is touched while everything fits");
}
{
  const room = 20_000;
  const messages = [request, call("r1"), result("r1", lines("First", 60_000)), call("r2"), result("r2", lines("Second", 30_000))];
  const fit = fitMessages(messages, room);
  assert(fit.fitted && messagesTokens(fit.messages) <= room, "the request fits its model");
  assert.equal(fit.messages[0], request, "his request is never touched");
  assert.match((fit.messages[2] as { content: string }).content, /Taken out of view.*result_id "r1"/, "the older result goes first, with how to see it again");
  assert.equal((fit.messages[4] as { content: string }).content, (messages[4] as { content: string }).content, "the newest stays whole when that is enough");
}
{
  // What an earlier step found stands in the agent's task, and can be longer than its model takes in.
  const room = 25_000;
  const found = lines("Finding", 200_000);
  const task: LlmMessage = {
    role: "user", request: true, findings: [{ ref: "step1", text: found }],
    content: `Task from Aadi: judge what was found.\n<step name="research">\n${found}\n</step>\nReport what is missing.`,
  };
  const fit = fitMessages([task], room);
  const shown = (fit.messages[0] as { content: string }).content;
  assert(fit.fitted && messagesTokens(fit.messages) <= room, `a dependent step can run on a small model (${messagesTokens(fit.messages)} tokens)`);
  assert(shown.startsWith("Task from Aadi: judge what was found.") && shown.endsWith("</step>\nReport what is missing."), "the task itself stays whole");
  assert.match(shown, /Finding line 1:[\s\S]*result_id "step1" and from \d+/, "the findings are a page that can be read on");
  assert(canReadOn(fit.messages), "so read_result is offered");
  assert(fitMessages([task], 200_000).messages[0] === task, "with room for them, the findings are whole");

  const read = fitMessages([task, call("a", "read_result"), { role: "tool", toolCallId: "a", content: found.slice(40_000), ref: "step1", from: 40_001 }], room);
  assert(messagesTokens(read.messages) <= room, "and still fits while they are read on");
  assert.match((read.messages[2] as { content: string }).content, /Shown: characters 40001 to \d+ of/, "the next page says where it stands");
}
console.log("Context window checks passed.");
