import type { LlmTool } from "../llm.js";
import { draftMomForNote, draftMomForQuery } from "../mom.js";
import { OWNER_NAME } from "../profile.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "draft_mom",
  description:
    `Draft a new minutes-of-meeting email from work mail to the meeting's attendees (excluding ${OWNER_NAME}). Not a reply. It waits for his approval.`,
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description:
          'Name, company, or meeting title, for example "Acme" or "Acme pricing".',
      },
      note_id: {
        type: "number",
        description: "Optional numeric note id when already known.",
      },
    },
    required: [],
  },
};

export async function handler(input: unknown): Promise<string> {
  const values = input as { query?: unknown; note_id?: unknown };
  if (
    typeof values.note_id === "number" &&
    Number.isSafeInteger(values.note_id) &&
    values.note_id > 0
  ) {
    return draftMomForNote(
      values.note_id,
      typeof values.query === "string" ? values.query : undefined,
    );
  }
  if (typeof values.query === "string" && values.query.trim()) {
    return draftMomForQuery(values.query.trim());
  }
  throw new Error(
    'Pass query (who the call was with) or note_id, for example query "Acme".',
  );
}
