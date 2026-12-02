import { createHash } from "node:crypto";

/** The most of a draft body the chat context carries. A longer body is shown only in part. */
export const ACTIVE_BODY_LIMIT = 4000;

/**
 * What the chat context can show of a draft body, counted in characters: the whole body, or
 * only its start. update_draft uses the same measure on the body Gmail holds.
 */
export function draftBodyPreview(body: string): { text: string; complete: boolean; characters: number } {
  const characters = Array.from(body);
  return characters.length > ACTIVE_BODY_LIMIT
    ? { text: characters.slice(0, ACTIVE_BODY_LIMIT).join(""), complete: false, characters: characters.length }
    : { text: body, complete: true, characters: characters.length };
}

/**
 * The version of one draft's body: a digest of its mailbox, its draft id and the whole
 * plain-text body (signature removed, line endings and outer whitespace normalized). Code
 * hands it out only beside a complete body (read_draft, the active draft record, the
 * selected-draft prompt, a code rewrite's own Gmail read), and update_draft replaces a body
 * only when it equals the version of the body Gmail holds now. A partial view, another draft,
 * another mailbox or a body changed since all give a different version.
 */
export function draftBodyVersion(account: string, draftId: string, body: string): string {
  const normalized = body.replace(/\r\n?/g, "\n").trim();
  const digest = createHash("sha256").update(`${account}\n${draftId}\n${normalized}`, "utf8").digest("hex");
  return `bv-${digest.slice(0, 16)}`;
}
