import type { LlmTool } from "../llm.js";
import { searchDriveFiles } from "../google/drive.js";
import { COMPANY, OWNER_NAME } from "../profile.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "search_drive",
  description:
    `Search ${OWNER_NAME}'s Google Drive by filename (case-insensitive). Returns up to 5 files with their webViewLink, to open with read_drive_file.`,
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description:
          `Keywords that should appear in the filename, for example '${COMPANY} RFP'.`,
      },
    },
    required: ["query"],
  },
};

export async function handler(input: unknown): Promise<string> {
  const values = input as { query?: unknown };
  if (typeof values.query !== "string" || !values.query.trim()) {
    throw new Error("query must be a non-empty string.");
  }
  const hits = await searchDriveFiles(values.query.trim(), 5);
  if (hits.length === 0) {
    return JSON.stringify({ matches: [] });
  }
  return JSON.stringify({
    matches: hits.map((hit) => ({
      id: hit.id,
      name: hit.name,
      mime_type: hit.mimeType,
      web_view_link: hit.webViewLink,
      modified_time: hit.modifiedTime,
    })),
  });
}
