import type { LlmTool } from "../llm.js";
import { getDocument } from "../db.js";
import { toolOutcome } from "../receipt.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "read_document",
  description:
    "Read the whole stored text of an uploaded document by id.",
  inputSchema: {
    type: "object",
    properties: {
      id: {
        type: "number",
        description: "The numeric document id.",
      },
    },
    required: ["id"],
  },
};

export function handler(input: unknown): string {
  const values = input as { id?: unknown };
  if (
    typeof values.id !== "number" ||
    !Number.isSafeInteger(values.id) ||
    values.id <= 0
  ) {
    throw new Error("id must be a positive integer document id.");
  }
  const document = getDocument(values.id);
  if (!document) {
    throw new Error(`Document ${values.id} was not found or expired.`);
  }
  const text = document.extracted_text;
  if (!text.trim()) {
    return toolOutcome("failed", "No extracted text is stored for this document yet.");
  }
  // The document's own words, whatever they start with ("NOT FOR DISTRIBUTION").
  return toolOutcome("ok", text);
}
