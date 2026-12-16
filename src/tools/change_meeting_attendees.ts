import { declined } from "../receipt.js";
import { askOwner } from "../email_outcomes.js";
import { resolveCommandAttendee } from "../command_email.js";
import type { LlmTool } from "../llm.js";
import { changeMeetingAttendees, type AttendeeEdit } from "../owner_calendar.js";
import type { ToolTurn } from "./index.js";

const ADDRESS = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;

/**
 * A guest address the model passes is invited only when it is evidence he gave: in his
 * own words, one of his confirmed contacts, or resolved earlier on this workflow (the
 * same rule as add_calendar_attendee). An address from a photo, an email or the model
 * itself is refused, never invited.
 */
async function verifiedGuest(
  who: string,
  context: { chatId: number; messageId: number; ownerText: string },
): Promise<{ who: string } | { refused: string }> {
  const typed = who.match(ADDRESS) ?? [];
  if (typed.length === 0) {
    // A name: resolved later, only from addresses he supplied in this chat.
    return { who };
  }
  if (typed.length > 1) {
    return { refused: "Not changed: pass one guest at a time." };
  }
  const resolved = await resolveCommandAttendee(typed[0]!, context);
  if ("refused" in resolved) {
    return { refused: resolved.refused.replace(/^Not added:/, "Not changed:") };
  }
  return { who: resolved.email };
}

/**
 * Adds, removes or replaces a guest on one meeting, when Vishnu asked for that in his own
 * message (F02). The model decides that his words are an attendee change and which person
 * and meeting they name; this tool binds the meeting (named by title or day, or else the
 * one the chat is working on now), resolves the person only from an address he typed or
 * gave in this chat, patches the guest list with the notification policy and checks that
 * Google echoed it back.
 */
export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "change_meeting_attendees",
  description:
    "Add, remove or replace a guest on an existing meeting when Vishnu asks for that guest change in this message. Use it only when his request is about a meeting's guests; \"add X\" during an email draft is about the email (update_draft), and anything unclear is a question to him, not a call. Pass the person as he wrote them. Pass meeting with the title or day he used; leave it out only when the chat is working on one meeting right now. The tool picks the meeting, never an older remembered one unless he named it; several matches come back as a question. Set notify from what he asked: none when he wants it done quietly, external_only for guests outside Google Calendar only, all to tell everyone; otherwise default (a new guest is invited). Report the result as returned: never say a guest was changed unless it returned \"Updated <meeting>\".",
  inputSchema: {
    type: "object",
    properties: {
      operation: {
        type: "string",
        enum: ["add", "remove", "replace"],
        description: "add a guest, remove a guest, or replace one guest with another.",
      },
      person: {
        type: "string",
        description: "The guest to add or remove, or the one being replaced: a name or address as he wrote it.",
      },
      replacement: {
        type: "string",
        description: "For replace only: who takes their place, as he wrote it.",
      },
      meeting: {
        type: "string",
        description: "The meeting's title and/or day as he named it, for example \"Acme sync on Friday\". Omit when he did not name one.",
      },
      calendar: {
        type: "string",
        enum: ["work", "personal"],
        description: "Only when he named the calendar.",
      },
      notify: {
        type: "string",
        enum: ["default", "all", "external_only", "none"],
        description: "Who Google should notify, from what he asked. default when he said nothing about it.",
      },
    },
    required: ["operation", "person"],
  },
};

function editFrom(values: Record<string, unknown>): AttendeeEdit | string {
  const person = typeof values.person === "string" ? values.person.trim() : "";
  if (!person) {
    return "Not changed: pass the person as he named them.";
  }
  if (values.operation === "add") {
    return { op: "add", name: person };
  }
  if (values.operation === "remove") {
    return { op: "remove", name: person };
  }
  if (values.operation === "replace") {
    const replacement = typeof values.replacement === "string" ? values.replacement.trim() : "";
    return replacement
      ? { op: "replace", from: person, to: replacement }
      : "Not changed: a replace needs the replacement as he named them.";
  }
  return "Not changed: operation must be add, remove or replace.";
}

export async function handler(input: unknown, turn: ToolTurn): Promise<string> {
  if (!turn.confirmation) {
    return declined("Not changed: only Vishnu's own chat message can change a meeting's guests.", "Not changed: only your own message can change a meeting's guests.");
  }
  const values = (input ?? {}) as Record<string, unknown>;
  let edit = editFrom(values);
  if (typeof edit === "string") {
    return declined(edit);
  }
  const context = { chatId: turn.confirmation.chatId, messageId: turn.confirmation.messageId, ownerText: turn.userText ?? "" };
  // Only the person being invited needs evidence; someone removed is matched on the guest list.
  if (edit.op === "add") {
    const guest = await verifiedGuest(edit.name, context);
    if ("refused" in guest) return declined(guest.refused);
    edit = { ...edit, name: guest.who };
  } else if (edit.op === "replace") {
    const guest = await verifiedGuest(edit.to, context);
    if ("refused" in guest) return declined(guest.refused);
    edit = { ...edit, to: guest.who };
  }
  const result = await changeMeetingAttendees({
    chatId: turn.confirmation.chatId,
    edit,
    meeting: typeof values.meeting === "string" ? values.meeting : undefined,
    notify: values.notify === "all" || values.notify === "external_only" || values.notify === "none" ? values.notify : "default",
    accountId: values.calendar === "work" || values.calendar === "personal" ? values.calendar : undefined,
    confirmation: turn.confirmation,
    ownerText: turn.userText ?? "",
  });
  // Each stop is stated where it happened: the change itself confirms (confirmAction) or
  // states its no-op in owner_calendar.ts; these are the stops before it.
  switch (result.kind) {
    case "handled":
      return result.text;
    case "miss":
      return declined(result.note, result.note);
    case "clarification":
      askOwner({ kind: "input_required", author: "code", operation: "change_meeting_attendees", fields: ["meeting"],
        text: `Not changed yet: ${result.text}` });
      return declined(`Not changed yet. Vishnu is asked: ${result.text}`);
    case "refusal": {
      const text = result.text.startsWith("Not ") ? result.text : `Not changed: ${result.text}`;
      return declined(text, text);
    }
  }
}
