import type { LlmTool } from "../llm.js";
import { isMemoryCategory } from "../memory_logic.js";
import { ownMessage, OWN_MESSAGE_ONLY, saveMemoryFromTool } from "../memory.js";
import type { ToolTurn } from "./index.js";
import { OWNER_NAME } from "../profile.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "save_memory",
  description:
    `Save one long-term fact ${OWNER_NAME} asks you, in his own message, to remember, note or keep in mind. It is saved as new and never merged by itself: the result lists the closest saved memories with their ids, and if one is this same fact, changed, you call update_memory for it. The identical text already saved is not saved twice. A fact holding a code, password, account or card number is refused.`,
  inputSchema: {
    type: "object",
    properties: {
      fact: {
        type: "string",
        description: "The fact as one short, clear sentence.",
      },
      category: {
        type: "string",
        enum: ["deal", "plan", "event", "person", "preference", "other"],
        description:
          `deal: a deal and where it stands. plan: something planned. event: a dated meeting, demo or deadline. person: who someone is or how they like to work. preference: how ${OWNER_NAME} likes things done. other: anything else.`,
      },
      tag: {
        type: "string",
        enum: ["work", "personal"],
        description: "Work or personal. Work when unsure.",
      },
      event_date: {
        type: "string",
        description: "YYYY-MM-DD in Asia/Kolkata when the fact is about a specific day.",
      },
    },
    required: ["fact", "category"],
  },
};

export async function handler(input: unknown, turn: ToolTurn): Promise<string> {
  const message = ownMessage(turn);
  if (!message) {
    return OWN_MESSAGE_ONLY;
  }
  const values = input as {
    fact?: unknown;
    category?: unknown;
    tag?: unknown;
    event_date?: unknown;
  };
  if (typeof values.fact !== "string" || !values.fact.trim()) {
    throw new Error("fact must be a non-empty sentence.");
  }
  if (typeof values.category !== "string" || !isMemoryCategory(values.category)) {
    throw new Error("category must be deal, plan, event, person, preference, or other.");
  }
  if (values.tag !== undefined && values.tag !== "work" && values.tag !== "personal") {
    throw new Error('tag must be "work" or "personal".');
  }
  let eventDate: string | null = null;
  if (values.event_date !== undefined && values.event_date !== null && values.event_date !== "") {
    if (
      typeof values.event_date !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(values.event_date)
    ) {
      throw new Error("event_date must be YYYY-MM-DD.");
    }
    eventDate = values.event_date;
  }
  return saveMemoryFromTool({
    content: values.fact,
    category: values.category,
    tag: values.tag === "personal" ? "personal" : "work",
    eventDate,
    confirmation: message,
  });
}
