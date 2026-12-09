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
 * The longest draft body that is ever revised whole, on every path: read_draft returns it
 * whole, the Edit tap shows it whole, and update_draft replaces a body only while the draft
 * Gmail holds is within it. A longer body is shown cut, with no body version, and its body is
 * never replaced in chat: a model asked to reproduce it in one call can drop or elide part of
 * it, and a body version proves only that a copy was whole and current, not that it can be
 * written back whole. Its subject, To and Cc can still change. ACTIVE_BODY_LIMIT is below it.
 */
export const COMPLETE_BODY_LIMIT = 8000;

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

/** One draft body as the source of a revision: whole with its body version, or cut with none. */
export type RevisableBody =
  | { whole: true; text: string; characters: number; version: string }
  | { whole: false; text: string; characters: number };

/**
 * The one complete-body rule, counted in characters as draftBodyPreview counts them. Every
 * path that hands a draft body to the model for a revision (read_draft, the Edit tap) and the
 * write that checks it (update_draft) use this, so a body version never sits beside a body
 * that is too long to revise whole, and a version alone never makes such a body writable.
 */
export function revisableBody(account: string, draftId: string, body: string): RevisableBody {
  const characters = Array.from(body);
  return characters.length <= COMPLETE_BODY_LIMIT
    ? { whole: true, text: body, characters: characters.length, version: draftBodyVersion(account, draftId, body) }
    : { whole: false, text: characters.slice(0, COMPLETE_BODY_LIMIT).join(""), characters: characters.length };
}

/** One narrow change to a draft body: an exact passage of it, and what replaces it. */
export interface BodyEdit {
  find: string;
  replace: string;
}

/**
 * Applies narrow changes to one draft body (Phase 5 investigation B). Each `find` must be an
 * exact passage of this body that occurs in it once; the passages may not overlap. Every
 * character outside the selected passages is kept as it is, so the rest of the body (including
 * what earlier revisions removed or changed) stays as Gmail holds it, and no line nobody asked
 * about is dropped. What this does not guarantee (model-dependent): how wide a `find` the model
 * chooses, and the wording of `replace` — including reintroducing text an earlier revision
 * removed, or applying an earlier ask that never landed. Prompts tell it to keep finds narrow
 * and to ignore refused/cancelled asks unless he repeats them; code does not parse that meaning.
 * A passage copied from an older version, or reworded, is not in the body: then nothing is
 * changed. Line endings are normalized as draftBodyVersion normalizes them.
 */
export function applyBodyEdits(
  body: string,
  edits: readonly BodyEdit[],
): { ok: true; body: string } | { ok: false; message: string } {
  const lines = (text: string) => text.replace(/\r\n?/g, "\n");
  const text = lines(body);
  const spans: Array<{ start: number; end: number; replace: string }> = [];
  for (const [index, edit] of edits.entries()) {
    const find = lines(edit.find);
    const label = edits.length > 1 ? `Edit ${index + 1}: its passage` : "The passage to change";
    const at = text.indexOf(find);
    if (at < 0) {
      return { ok: false, message: `${label} is not in the draft's current body, so nothing was changed. Copy it exactly from the current body.` };
    }
    if (text.indexOf(find, at + 1) >= 0) {
      return { ok: false, message: `${label} appears more than once in the body, so nothing was changed. Include enough of the words around it to make it unique.` };
    }
    spans.push({ start: at, end: at + find.length, replace: lines(edit.replace) });
  }
  spans.sort((left, right) => left.start - right.start);
  if (spans.some((span, index) => index > 0 && span.start < spans[index - 1]!.end)) {
    return { ok: false, message: "Two edits overlap in the body, so nothing was changed. Combine them into one edit." };
  }
  let result = "";
  let cursor = 0;
  for (const span of spans) {
    result += text.slice(cursor, span.start) + span.replace;
    cursor = span.end;
  }
  return { ok: true, body: result + text.slice(cursor) };
}
