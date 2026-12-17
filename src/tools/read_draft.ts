import type { LlmTool } from "../llm.js";
import type { ToolTurn } from "./index.js";
import { showOwnerView } from "../email_outcomes.js";
import { cardsAwaitingApproval } from "../approvals.js";
import { headerPeople, noteShownPeople } from "../conversation_people.js";
import { COMPLETE_BODY_LIMIT, revisableBody } from "../draft_body.js";
import { getPendingActionForDraft } from "../db.js";
import {
  messageHeader,
  plainTextBody,
  resolveGmailDraft,
  stripSignature,
} from "../google/mail.js";

/** The longest body read_draft returns whole. A longer one comes back cut and marked [truncated].
 *  The same limit update_draft keeps for any body replacement (COMPLETE_BODY_LIMIT). */
export const DRAFT_READ_LIMIT = COMPLETE_BODY_LIMIT;

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "read_draft",
  description:
    "Read a Gmail draft's exact plain-text body plus its To, Cc and Subject, to show it to Vishnu in chat or to revise its body with update_draft. A whole body comes with its body version: pass it to update_draft as base_version with the revised body or body_edits. Call it with the draft_id first whenever you have seen only part of the body or have no body version. Omit draft_id to read the latest draft waiting for his approval. Read-only; never sends.",
  inputSchema: {
    type: "object",
    properties: {
      draft_id: {
        type: "string",
        description:
          "Gmail draft ID returned by draft_reply, draft_mom or update_draft. Omit for the latest pending draft.",
      },
    },
    required: [],
  },
};

export async function handler(input: unknown, turn?: ToolTurn): Promise<string> {
  const values = (input ?? {}) as { draft_id?: unknown };
  let draftId =
    typeof values.draft_id === "string" ? values.draft_id.trim() : "";
  if (!draftId) {
    const latest = cardsAwaitingApproval().find(card => card.type === "send_draft");
    if (!latest || latest.type !== "send_draft" || !latest.draft_id) {
      const empty = "No draft is waiting for approval in Aadi.";
      // Captured with the call; presentation shows it for a read he asked to see.
      showOwnerView({ kind: "draft", status: "none_waiting" });
      return empty;
    }
    draftId = latest.draft_id;
  }

  const pending = getPendingActionForDraft(draftId);
  const { account, draft } = await resolveGmailDraft(
    draftId,
    pending?.google_account,
  );
  const payload = draft.message?.payload;
  const headers = payload?.headers;
  const { body: text, signed } = stripSignature(
    payload ? plainTextBody(payload).trim() : "",
  );
  const source = revisableBody(account.id, draftId, text);
  const body = source.whole ? source.text : `${source.text}\n[truncated]`;

  noteShownPeople(turn, headerPeople(messageHeader(headers, "To"), messageHeader(headers, "Cc")), "draft", draftId);
  // Captured with the call, whatever it is for. Presentation shows it only for a read he
  // asked to see; a read for reasoning or editing stays the model's.
  {
    showOwnerView({
      kind: "draft",
      status: "read",
      account: account.id,
      mailbox: account.label,
      draftId,
      to: messageHeader(headers, "To"),
      cc: messageHeader(headers, "Cc"),
      subject: messageHeader(headers, "Subject"),
      body: source.text,
      truncated: !source.whole,
    });
  }
  return [
    `Draft ID: ${draftId}`,
    `Account: ${account.label}`,
    `To: ${messageHeader(headers, "To")}`,
    `Cc: ${messageHeader(headers, "Cc") || "(none)"}`,
    `Subject: ${messageHeader(headers, "Subject")}`,
    `Signature: ${signed ? "included" : "none"}`,
    // Only a whole body is versioned: a cut one can never be the source of a new body.
    source.whole
      ? `Body version: ${source.version}`
      : "Body version: none (the body is cut off here, so it cannot be revised in chat)",
    "",
    body || "(No plain-text body found.)",
  ].join("\n");
}
