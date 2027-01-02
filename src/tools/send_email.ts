import { sendEmailFromTool } from "../command_email.js";
import { newEmailIntentField } from "../sent_email_reference.js";
import { recipientNamesField, requestedGreetingField } from "../email_grounding.js";
import type { LlmTool } from "../llm.js";
import type { ToolTurn } from "./index.js";
import { COMPANY, OWNER_NAME } from "../profile.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "send_email",
  description:
    `Write an email or a reply and request its delivery (some wait for his tap on a Send card). Use ONLY when his message, typed or spoken in any language, tells you to send one. It writes the email and finds who it goes to: pass people as you saw them (in his message, or in what a tool showed in this chat), never a pronoun, and what the email should say, never a body you wrote. A photo's address from context goes in both photo_address and to. An existing draft is delivered with confirm_send_pending_draft; for a draft use draft_new_email or draft_reply. If it says to ask ${OWNER_NAME}, ask him; never pick an address yourself.`,
  inputSchema: {
    type: "object",
    properties: {
      new_email_intent: newEmailIntentField,
      photo_address: { type: "string", description: "Exact email address read from the photo linked to this turn." },
      to: {
        type: "array",
        items: { type: "string" },
        description: "Who to send to: each person's name, name and company, or address.",
      },
      cc: {
        type: "array",
        items: { type: "string" },
        description: "Only people he asked to copy, by name or address. Never add anyone else.",
      },
      instruction: {
        type: "string",
        description: "What the email should say, from what he told you.",
      },
      recipient_names: recipientNamesField,
      requested_greeting: requestedGreetingField,
      thread_id: {
        type: "string",
        description: "The Gmail thread (from search_emails) when he wants a reply or a follow-up; omit for a new email.",
      },
      account: {
        type: "string",
        enum: ["work", "personal"],
        description: `Mailbox to send from. Defaults to work (${COMPANY}).`,
      },
      send_on: {
        type: "string",
        description: "To send later: the day as YYYY-MM-DD in IST. Omit to send now.",
      },
      send_time: {
        type: "string",
        description: "With send_on: the time as HH:MM in IST, if he gave one. Defaults to 10:00.",
      },
      subject: {
        type: "string",
        description: "With send_on on a new email: a short subject, also shown on his task list.",
      },
      exact_body: {
        type: "string",
        description:
          "With send_on, when he gave the body itself, word for word, rather than describing what to say: that text copied exactly as he wrote it in this message (or in the one that asked for this email, when only its recipient was missing), greeting and sign-off included if he gave them, without quote marks around it. It goes out exactly so; otherwise the body is written from instruction on the day. Pass instruction too.",
      },
      draft_id: {
        type: "string",
        description:
          "With send_on, when he schedules an existing Gmail draft: its draft_id, in the same mailbox and addressed to the people in to and cc. It goes out as the draft reads then, later edits included. Omit it for a separate email, even to the same person.",
      },
      attachment_requested: {
        type: "boolean",
        description: "True when he asked to attach or send a file, such as a deck or PDF.",
      },
    },
    required: ["to", "instruction"],
  },
};

export function handler(input: unknown, turn: ToolTurn): Promise<string> {
  return sendEmailFromTool(input, turn);
}
