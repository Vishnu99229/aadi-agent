import type { LlmTool } from "../llm.js";
import { forgetMemoriesFromTool, offerForgetEverything, OWN_MESSAGE_ONLY } from "../memory.js";
import { declined } from "../receipt.js";
import type { ToolTurn } from "./index.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "forget_memory",
  description:
    "Forget memories Vishnu asks you to forget, in his own message, in whatever words he uses. Pass the ids of the memories he means (from context or search_memory). One clearly matching id is deleted. When several memories could be what he means, pass all of them: he gets a card with a Forget button for each and nothing is deleted. When he answers a list you just showed him (\"both\", \"the first two\", \"1 and 3\"), pass the ids from that list: those are deleted. For everything, pass everything: true; he confirms on a card before anything is deleted.",
  inputSchema: {
    type: "object",
    properties: {
      memory_ids: {
        type: "array",
        items: { type: "integer" },
        description: "Ids of the memories to forget (the #id on each memory line).",
      },
      everything: {
        type: "boolean",
        description: "True only when he asks to forget all memories.",
      },
    },
    required: [],
  },
};

export async function handler(input: unknown, turn: ToolTurn): Promise<string> {
  // Set by the dispatcher from the turn's grant, never by a caller: his own chat turn only.
  if (turn.ownTurn !== true || !turn.confirmation) {
    return declined(OWN_MESSAGE_ONLY, OWN_MESSAGE_ONLY);
  }
  const values = input as { memory_ids?: unknown; everything?: unknown };
  const chatId = turn.confirmation.chatId;
  if (values.everything === true) {
    return offerForgetEverything(chatId);
  }
  if (!Array.isArray(values.memory_ids) || values.memory_ids.length === 0) {
    throw new Error("Pass memory_ids, or everything: true.");
  }
  if (!values.memory_ids.every((id) => typeof id === "number" && Number.isSafeInteger(id) && id > 0)) {
    throw new Error("memory_ids must be positive integer ids.");
  }
  return forgetMemoriesFromTool({ memoryIds: values.memory_ids as number[], chatId });
}
