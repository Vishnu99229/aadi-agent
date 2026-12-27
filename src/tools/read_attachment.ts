import type { LlmTool } from "../llm.js";
import { ingestDocumentBytes, readFileOnce, readsOnce } from "../documents.js";
import { parseGoogleAccountFilter } from "../google/auth.js";
import { resolveGmailMessage } from "../google/mail.js";
import {
  attachmentTooLarge,
  collectAttachmentParts,
  downloadGmailAttachment,
  matchAttachment,
  MAX_ATTACHMENT_BYTES,
  messageHeader,
} from "../gmail_attachments.js";
import { toolOutcome } from "../receipt.js";
import { redactEmailCodes } from "../otp_redaction.js";
import type { ToolTurn } from "./index.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "read_attachment",
  description:
    "Read one Gmail attachment (PDF, DOCX, XLSX, image). Its text is stored 7 days for read_document. Skips files over 25 MB.",
  inputSchema: {
    type: "object",
    properties: {
      email_id: {
        type: "string",
        description: "The Gmail message ID from search_emails.",
      },
      attachment: {
        type: "string",
        description:
          "Attachment id or filename from list_attachments.",
      },
      account: {
        type: "string",
        enum: ["personal", "work"],
        description:
          "The mailbox the email is in.",
      },
    },
    required: ["email_id", "attachment"],
  },
};

/** In a job's step: the text comes back, and the file is saved only when the step asks for it. */
export const taskDefinition: Extract<LlmTool, { type: "function" }> = {
  ...definition,
  description:
    "Read one Gmail attachment (PDF, DOCX, XLSX, image). All of its text comes back here and the file is not saved, so there is no document id. Skips files over 25 MB.",
  inputSchema: {
    ...definition.inputSchema,
    properties: {
      ...definition.inputSchema.properties,
      keep: {
        type: "boolean",
        description: "True only when the task needs the file saved among his documents, for example for the Q&A bank. It then gets a document id.",
      },
    },
  },
};

export async function handler(input: unknown, turn?: ToolTurn): Promise<string> {
  const values = input as {
    email_id?: unknown;
    attachment?: unknown;
    account?: unknown;
  };
  if (typeof values.email_id !== "string" || !values.email_id.trim()) {
    throw new Error("email_id must be a non-empty Gmail message ID.");
  }
  if (typeof values.attachment !== "string" || !values.attachment.trim()) {
    throw new Error("attachment must be an attachment id or filename.");
  }

  const resolved = await resolveGmailMessage(
    values.email_id.trim(),
    parseGoogleAccountFilter(values.account),
    "full",
  );
  const attachments = collectAttachmentParts(resolved.message.payload);
  const matched = matchAttachment(attachments, values.attachment.trim());
  if (matched.length === 0) {
    throw new Error("No attachment on that email matched.");
  }
  if (matched.length > 1) {
    return toolOutcome("refused", JSON.stringify({
      error: "Multiple attachments matched. Pass the exact attachment id.",
      attachments: matched.map((item) => ({
        attachment: item.id,
        filename: item.filename,
      })),
    }));
  }
  const chosen = matched[0]!;
  if (attachmentTooLarge(chosen.size)) {
    return toolOutcome("refused", "That attachment is over 25 MB, so I skipped it.");
  }

  const bytes = await downloadGmailAttachment(resolved, chosen);
  console.log(
    `read_attachment: message_id=${resolved.message.id} size=${bytes.byteLength} account=${resolved.account.id}`,
  );
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
    return toolOutcome("refused", "That attachment is over 25 MB, so I skipped it.");
  }

  if (readsOnce(turn, input)) {
    // The file's own words, whatever they start with, so the status is given here.
    return toolOutcome("ok", await readFileOnce({
      fileName: chosen.filename,
      account: resolved.account.id,
      mimeType: chosen.mimeType,
      bytes,
    }));
  }

  const subject = redactEmailCodes(messageHeader(resolved.message, "Subject"));
  const result = await ingestDocumentBytes({
    fileName: chosen.filename,
    mimeType: chosen.mimeType,
    bytes,
    tag: resolved.account.tag,
    hint: subject,
  });
  // A job's step names its sources, so it is told here too which mailbox the email is in.
  return turn?.delegated
    ? JSON.stringify({
        account: resolved.account.id,
        file_name: chosen.filename,
        saved: true,
        document_id: result.documentId,
        summary: result.reply,
      })
    : result.reply;
}
