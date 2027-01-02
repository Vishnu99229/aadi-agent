import type { LlmTool } from "../llm.js";
import type { ToolTurn } from "./index.js";
import { OWNER_NAME } from "../profile.js";

/**
 * Writes up a code change as a build request and shows the owner the Start /
 * Cancel card. It never starts the Cursor agent: only his Start tap does, and
 * merging and deploying keep their own gates in builds.ts.
 */
export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "prepare_build",
  description:
    `Prepare a Cursor build request for a code change ${OWNER_NAME} asked for, and show him a card with Start and Cancel. Nothing starts until he taps Start. Never to review, explain or check something.`,
  inputSchema: {
    type: "object",
    properties: {
      request: {
        type: "string",
        description:
          "The build request for the Cursor agent: what to change, the affected files or components, the risks to watch, and how to test it.",
      },
    },
    required: ["request"],
  },
};

export async function handler(input: unknown, turn: ToolTurn): Promise<string> {
  const request = String((input as { request?: unknown } | undefined)?.request ?? "").trim();
  if (!request) {
    throw new Error("request must say what to change.");
  }
  // Whether his message asks for a code change is the model's reading. The hard gate is
  // structural: this only prepares a card, and nothing runs until his Start tap.
  if (turn.ownTurn !== true && turn.forOwner !== true) {
    return `Not done: a build is prepared only from ${OWNER_NAME}'s own message.`;
  }
  const { config } = await import("../config.js");
  const { isBuildConfigured } = await import("../build_logic.js");
  if (!isBuildConfigured(config.cursorApiKey, config.githubToken)) {
    return "Not done: builds aren't set up (CURSOR_API_KEY and GITHUB_TOKEN).";
  }
  const { prepareBuildCard } = await import("../builds.js");
  const prepared = await prepareBuildCard(request.slice(0, 4000));
  return prepared.posted
    ? `Prepared build #${prepared.buildId}. A card with Start and Cancel was sent to ${OWNER_NAME}. Nothing runs until he taps Start.`
    : `Prepared build #${prepared.buildId}, but the card couldn't be sent. It is listed with his jobs; nothing runs until he taps Start.`;
}
