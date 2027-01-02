import type { LlmTool } from "../llm.js";
import { forgetMemoriesFromTool, offerForgetEverything, ownMessage, OWN_MESSAGE_ONLY } from "../memory.js";
import type { ToolTurn } from "./index.js";
import { OWNER_NAME } from "../profile.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "forget_memory",
  description:
    `Forget memories ${OWNER_NAME} asks you to forget. Pass the ids of the memories he means (from context or search_memory). One clearly matching id is deleted. When several memories could be what he means, pass all of them: he gets a card with a Forget button for each and nothing is deleted. When he answers a list you just showed him ("both", "1 and 3"), pass the ids he chose from that list: those are deleted. With everything: true he confirms on a card before anything is deleted.`,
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
  const message = ownMessage(turn);
  if (!message) {
    return OWN_MESSAGE_ONLY;
  }
  const values = input as { memory_ids?: unknown; everything?: unknown };
  const { chatId } = message;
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
