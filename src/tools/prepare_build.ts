import type { LlmTool } from "../llm.js";
import type { ToolTurn } from "./index.js";
import { awaitingApproval, declined } from "../receipt.js";

/**
 * Writes up a code change as a build request and shows Vishnu the Start /
 * Cancel card. It never starts the Cursor agent: only his Start tap does, and
 * merging and deploying keep their own gates in builds.ts.
 */
export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "prepare_build",
  description:
    "Prepare a Cursor build request for a code change Vishnu asked for, and show him a card with Start and Cancel. Nothing starts until he taps Start. Only call it when, reading his message and the conversation, he wants a code change made; never to review, explain or check something, and not when he only mentions a build or a change.",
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
  if (turn.ownTurn !== true) {
    return declined("Not done: a build is prepared only from Vishnu's own chat turn.", "Not done: a build is prepared only from your own message.");
  }
  const { config } = await import("../config.js");
  const { isBuildConfigured } = await import("../build_logic.js");
  if (!isBuildConfigured(config.cursorApiKey, config.githubToken)) {
    return declined("Not done: builds aren't set up (CURSOR_API_KEY and GITHUB_TOKEN).", "Not done: builds aren't set up.");
  }
  const { prepareBuildCard } = await import("../builds.js");
  const prepared = await prepareBuildCard(request.slice(0, 4000));
  // The build row waits on his Start tap either way: that is what is on record.
  return awaitingApproval(prepared.posted
    ? `Prepared build #${prepared.buildId}. A card with Start and Cancel was sent to Vishnu. Nothing runs until he taps Start.`
    : `Prepared build #${prepared.buildId}, but the card couldn't be sent. It is listed with his jobs; nothing runs until he taps Start.`,
    prepared.posted
      ? `Nothing runs yet: build #${prepared.buildId} waits for your Start tap on the card.`
      : `Nothing runs yet: build #${prepared.buildId} is prepared, but its card couldn't be posted. It's listed with your jobs.`,
    { resource: `build:${prepared.buildId}` });
}
