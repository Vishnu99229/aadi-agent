import type { LlmTool } from "../llm.js";
import type { ToolTurn } from "./index.js";
import { toolOutcome } from "../receipt.js";
import { ownerChat } from "../owner_chat.js";
import { changeBigJob, startBigJob } from "../job_worker.js";
import { OWNER_NAME } from "../profile.js";

/**
 * Big multi-step jobs: start one, or cancel or continue one. Whether his message asks
 * for a big job at all is the model's reading; the planner model writes the steps.
 */
export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "manage_big_job",
  description:
    "start: run a long multi-step job in the background (read a long document, answer every question in it, extract, summarise, draft, create tasks) and report progress in the chat. Use it when his request needs several such steps over a document or many items, not for one email, one answer or one lookup. cancel / continue: stop a running job, or continue a paused one, by job_id (from show_panel jobs) or the only active job.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["start", "cancel", "continue"] },
      request: { type: "string", description: "For start: the whole job, in his words and with what the conversation says it is about." },
      use_recent_upload: { type: "boolean", description: "For start: true when the job is about the document he just uploaded." },
      job_id: { type: "integer", description: "For cancel or continue." },
    },
    required: ["action"],
  },
};

export async function handler(input: unknown, turn: ToolTurn): Promise<string> {
  const values = input as { action?: unknown; request?: unknown; use_recent_upload?: unknown; job_id?: unknown };
  if (turn.ownTurn !== true || turn.confirmation === undefined) {
    return toolOutcome("refused", `Big jobs are started or changed only from ${OWNER_NAME}'s own chat turn.`);
  }
  if (values.action === "cancel" || values.action === "continue") {
    const jobId = typeof values.job_id === "number" && Number.isInteger(values.job_id) ? values.job_id : undefined;
    return changeBigJob(values.action, jobId);
  }
  if (values.action !== "start") {
    throw new Error("action must be start, cancel or continue.");
  }
  const request = typeof values.request === "string" ? values.request.trim() : "";
  const chat = ownerChat();
  if (!request || !chat) {
    return toolOutcome("refused", "Not started: give the request, from his own chat turn.");
  }
  // The job runs on his words for this turn plus the model's statement of the job.
  const ownerText = [turn.userText?.trim(), request].filter(Boolean).join("\n\n");
  return startBigJob({
    ownerText,
    chatId: turn.confirmation.chatId,
    api: chat.api,
    useRecentUpload: values.use_recent_upload === true,
  });
}
