import { sendEmailFromTool } from "../command_email.js";
import { newEmailIntentField } from "../sent_email_reference.js";
import { recipientNamesField, requestedGreetingField } from "../email_grounding.js";
import type { LlmTool } from "../llm.js";
import type { ToolTurn } from "./index.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "send_email",
  description:
    "Write an email and request its delivery (the send decision may need a Send card). Use ONLY when his message, typed or spoken in any language, tells you to send an email or reply to someone. It writes the email and checks who it goes to against this chat's records: pass each person's name or address as you saw it (his message, or an email, event or contact a tool showed in this chat), never a pronoun, and what the email should say, never a body you wrote (exact_body is only for a body he dictated). A photo's address from context goes in both photo_address and to, and gets a Send card. An existing draft is delivered with confirm_send_pending_draft; for \"draft\", \"write\" or \"prepare\" use draft_new_email or draft_reply. If it says to ask Vishnu, ask him; never pick an address yourself.",
  inputSchema: {
    type: "object",
    properties: {
      new_email_intent: newEmailIntentField,
      photo_address: { type: "string", description: "Exact email address read from the photo linked to this turn." },
      to: {
        type: "array",
        items: { type: "string" },
        description: "Who to send to: each person's name, name and company, or address, as in his message or what a tool showed in this chat. Never \"him\" or \"her\".",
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
        description: "Mailbox to send from. Defaults to work (Epicode).",
      },
      send_on: {
        type: "string",
        description: "To send later, the day as YYYY-MM-DD in IST, when he said \"on Monday\" or a date. Omit to send now.",
      },
      send_time: {
        type: "string",
        description: "With send_on, the time as HH:MM in IST, if he gave one. Defaults to 10:00.",
      },
      subject: {
        type: "string",
        description: "With send_on on a new email, a short subject: the email's subject, also shown on his task list.",
      },
      exact_body: {
        type: "string",
        description:
          "With send_on, when he gave the body itself, word for word, rather than describing what to say: that text copied exactly as he wrote it in this message (or in the one that asked for this email, when only its recipient was missing), with its greeting and sign-off if he gave them and without quote marks around it. It goes out exactly so; otherwise the body is written from instruction on the day. Pass instruction too, and subject on a new email.",
      },
      draft_id: {
        type: "string",
        description:
          "With send_on, when he schedules an existing Gmail draft (\"send this draft on Monday\"): the draft_id of the draft he means, in the same mailbox and addressed to the people in to and cc. It goes out as the draft reads, later edits included. Omit it for a separate email, even to the same person.",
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
