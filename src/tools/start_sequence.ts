import type { LlmTool } from "../llm.js";
import { startSequenceFromTool, type SequenceArguments } from "../sequences.js";
import type { ToolTurn } from "./index.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "start_sequence",
  description:
    "Set up automatic follow-ups when he asks for them, on an email he has sent or on one that is still a draft. Use his whole message to choose one person and the settings. It never sends the email itself: for new outreach create or send that first, then call this with source draft or current_send. For the exact email he replied to in Telegram, use replied_email. Otherwise use prospect. A thread they have answered before can be used again: only a reply to his latest email counts. Pass the exact address when he gave one (a partner needs it), and never try or suggest someone he didn't name. Partners and exact wording always wait on a Start card. Call this for every new request, even one refused earlier: the answer can change. For a sequence that already exists, use change_sequence.",
  inputSchema: {
    type: "object",
    properties: {
      prospect: { type: "string", description: "The name, company, or address the owner selected. Required when source is prospect." },
      source: { type: "string", enum: ["prospect", "current_send", "replied_email", "draft"], description: "Which email to follow up on. Defaults to prospect: his latest sent email to that person. draft is his unsent draft to that person." },
      draft_id: { type: "string", description: "With source draft, the exact draft, when you know it." },
      preview: { type: "boolean", description: "True for a Start card first: his request is tentative or he asks to see it." },
      total_steps: { type: "integer", description: "Number of additional follow-ups, excluding the original and any already sent. 1–6, defaults to 3." },
      step_days: { type: "integer", description: "Days between follow-ups, 1–14. Defaults to the configured interval." },
      objective: { type: "string", description: "What the campaign should achieve, in his words, when he said." },
      cta: { type: "string", description: "Requested call to action, up to 100 characters. Omit to use the original email's ask." },
      cc: { type: "string", enum: ["none", "first", "all"], description: "Which follow-ups copy his teammates. Defaults to first." },
      cc_people: { type: "array", items: { type: "string" }, description: "Exact addresses of the colleagues to copy. Omit for the teammates on the original email." },
      stop_on_meeting: { type: "boolean", description: "False only when he said to keep going even if they book a meeting. Otherwise the follow-ups end once a meeting with that person is put on his calendar after they began; one booked before that, offered times and event cards he has not approved never end them." },
      steps: {
        type: "array",
        description: "Only when follow-ups differ from each other: one entry per follow-up, in order.",
        items: {
          type: "object",
          properties: {
            days: { type: "integer", description: "Days after the email before it. 1–14." },
            brief: { type: "string", description: "What this one should be about; it is written on the day." },
            text: { type: "string", description: "Only when he dictated the wording: the exact body, sent as it is." },
          },
        },
      },
    },
  },
};

export async function handler(input: unknown, turn: ToolTurn): Promise<string> {
  const values = (input ?? {}) as SequenceArguments;
  return startSequenceFromTool(typeof values.prospect === "string" ? values.prospect : "", turn, undefined, values);
}
