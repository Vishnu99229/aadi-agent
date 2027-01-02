import type { LlmTool } from "../llm.js";
import { answerContactQuestion } from "../contact_questions.js";
import type { ToolTurn } from "./index.js";
import { toolOutcome } from "../receipt.js";
import { OWNER_NAME } from "../profile.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "answer_contact_question",
  description:
    `Answer your own open question about which person ${OWNER_NAME} meant (it is in the context), when his message answers it. Give one of: option (the number on the list), email (an address he typed in this message), name (a fuller name or company he gave), or drop (he said to leave it). Then carry out his earlier request for that person, unless his message now asks for something else.`,
  inputSchema: {
    type: "object",
    properties: {
      option: { type: "integer", description: "The number of the option he chose." },
      email: { type: "string", description: "An address he typed in this message." },
      name: { type: "string", description: "A fuller name or company he gave." },
      drop: { type: "boolean", description: "True when he said to leave it." },
    },
    required: [],
  },
};

export async function handler(input: unknown, turn: ToolTurn): Promise<string> {
  const chatId = turn.confirmation?.chatId;
  if (chatId === undefined || turn.ownTurn !== true) {
    return toolOutcome("refused", `Only ${OWNER_NAME}'s own message can answer a question about who he meant.`);
  }
  const values = input as { option?: unknown; email?: unknown; name?: unknown; drop?: unknown };
  const answer = await answerContactQuestion(
    chatId,
    {
      option: typeof values.option === "number" ? values.option : undefined,
      email: typeof values.email === "string" ? values.email : undefined,
      name: typeof values.name === "string" ? values.name : undefined,
      drop: values.drop === true,
    },
    turn.userText ?? "",
  );
  if (answer.kind === "resume") {
    return `${answer.note}\nHis earlier request: ${JSON.stringify(answer.request)}`;
  }
  if (answer.kind === "reply") {
    // A question asked again is a new open question: the loop ends the turn on it and
    // posts it with its buttons (contactQuestionAsked), as for the first time it was asked.
    return answer.text;
  }
  return toolOutcome("no_op", "Nothing to answer.");
}
