import type { LlmTool } from "../llm.js";
import { describeContact, displayQuery } from "../contact_logic.js";
import { askWhichContact } from "../contact_questions.js";
import { resolveContact } from "../contacts.js";
import type { ToolTurn } from "./index.js";
import { noteShownPeople } from "../conversation_people.js";
import { OWNER_NAME } from "../profile.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "resolve_contact",
  description:
    `Find who ${OWNER_NAME} means by a person's name, first name or full name, in known contacts, Gmail correspondence, calendar attendees and account records. One match comes back with their address and company. If several people match, or nobody does, ${OWNER_NAME} is asked and the turn ends: never choose for him. It does not approve sending to anyone.`,
  inputSchema: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: `The person as ${OWNER_NAME} said it, e.g. "Rahul", "Rahul Sharma" or "Rahul from Acme".`,
      },
    },
    required: ["name"],
  },
};

export async function handler(input: unknown, turn?: ToolTurn): Promise<string> {
  const name = (input as { name?: unknown }).name;
  if (typeof name !== "string" || !name.trim()) {
    throw new Error(`name must be the person's name as ${OWNER_NAME} said it.`);
  }
  // Declared a read, so the lookup saves no contact.
  const resolution = await resolveContact(name, { remember: false });
  if (resolution.kind === "one") {
    noteShownPeople(turn, resolution.contact.emails.map((email) => ({ email, name: resolution.contact.name })), "contact", name.trim().toLowerCase());
    const seen = resolution.contact.sources.length > 0 ? ` Seen in: ${resolution.contact.sources.join(", ")}.` : "";
    return `One match for "${displayQuery(name)}": ${describeContact(resolution.contact)}.${seen}`;
  }
  if (resolution.kind === "none" && resolution.company) {
    return `"${displayQuery(name)}" is a company on ${OWNER_NAME}'s accounts (${resolution.company}), not one person. Search by the company name or its domain instead.`;
  }
  return askWhichContact(turn ?? {}, name, resolution);
}
