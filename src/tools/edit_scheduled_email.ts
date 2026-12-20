import type { LlmTool } from "../llm.js";
import { config } from "../config.js";
import { editScheduledSendFromTool } from "../scheduled_sends.js";
import { greetingField, parseRecipientNameClaims, recipientNamesField, requestedGreetingField } from "../email_grounding.js";
import type { ToolTurn } from "./index.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "edit_scheduled_email",
  description:
    "Change an email that is scheduled to send later: move it to another day or time (send_on, send_time), or change its subject, body or recipients. To move one, pass only the new time: the same scheduled email keeps its words, its people and his approval, so never cancel and schedule it again for that. The words and recipients of one scheduled from a Gmail draft change with update_draft on that draft; its time changes here. Call it only when, reading his message and the conversation, he wants that email changed now: not when he asks about it, says not to, or quotes or forwards someone else's words. Pass only what he changes: subject; body as the complete finished email (it replaces any earlier instruction and goes out as written, so keep every fact he did not ask to change); to or cc as the addresses he typed in this message. Omit target for the scheduled email open in this chat; otherwise pass its person, company or subject. Nothing is sent now, and a new address is held for his Confirm at send time.",
  inputSchema: {
    type: "object",
    properties: {
      target: { type: "string", description: "The person, company or subject of the scheduled email; omit for the one open in this chat." },
      send_on: { type: "string", description: "The new day, as YYYY-MM-DD in IST. Omit to keep the day it has." },
      send_time: { type: "string", description: "The new time, as HH:MM in IST (24-hour). Omit to keep the time it has." },
      subject: { type: "string", description: "The new subject, exactly." },
      body: { type: "string", description: "The complete new body, as it should go out." },
      to: { type: "array", items: { type: "string" }, description: "Replacement To addresses, each typed by him in this message." },
      cc: { type: "array", items: { type: "string" }, description: "Replacement Cc addresses, each typed by him in this message; [] clears Cc." },
      recipient_names: {
        ...recipientNamesField,
        description: `${recipientNamesField.description} Needed when To or Cc change and the greeting names someone, or when the body's greeting names someone new.`,
      },
      requested_greeting: requestedGreetingField,
      greeting: {
        ...greetingField,
        description: `${greetingField.description} Only together with body, which is then the body without its greeting. Omit both to keep the greeting as it is.`,
      },
    },
    required: [],
  },
};

const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;

export async function handler(input: unknown, turn: ToolTurn): Promise<string> {
  if (!config.sendOnCommandEnabled) {
    return "Not changed: send-on-command is switched off, so there are no scheduled emails to change.";
  }
  if (!turn.confirmation) {
    return "Not changed: only Vishnu's own message can change a scheduled email.";
  }
  const values = (input ?? {}) as Record<string, unknown>;
  return editScheduledSendFromTool(
    {
      target: typeof values.target === "string" ? values.target : undefined,
      sendOn: typeof values.send_on === "string" ? values.send_on : undefined,
      sendTime: typeof values.send_time === "string" ? values.send_time : undefined,
      subject: typeof values.subject === "string" ? values.subject : undefined,
      body: typeof values.body === "string" ? values.body : undefined,
      to: strings(values.to),
      cc: strings(values.cc),
      recipientNames: parseRecipientNameClaims(values.recipient_names),
      requestedGreeting: typeof values.requested_greeting === "string" ? values.requested_greeting : undefined,
      greeting: typeof values.greeting === "string" ? values.greeting : undefined,
    },
    turn,
  );
}
