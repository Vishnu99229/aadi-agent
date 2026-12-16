import type { LlmTool } from "../llm.js";
import { confirmAction, declined, failedAction, noChange } from "../receipt.js";
import { askOwner, holdForOwnerChoice } from "../email_outcomes.js";
import { dateLabel } from "../confirm_text.js";
import {
  getImportantDate,
  getImportantDates,
  removeImportantDate,
} from "../db.js";
import { matchesDateQuery } from "./list_dates.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "remove_date",
  description:
    'Remove a saved important date by query (e.g. "Amma birthday") or id. If several match, nothing is deleted.',
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "number", description: "Numeric id from list_dates." },
      query: {
        type: "string",
        description:
          'Person or description, e.g. "Amma birthday" or "14 March".',
      },
    },
    required: [],
  },
};

function formatDate(record: {
  id: number;
  month_day: string;
  person: string;
  type: string;
  relation: string;
}): string {
  return `#${record.id} ${record.month_day} — ${record.person} (${record.type})${record.relation ? `, ${record.relation}` : ""}`;
}

export function handler(input: unknown): string {
  const values = input as { id?: unknown; query?: unknown };
  const all = getImportantDates();

  // An explicit id is the only target: an invalid or unknown id fails, never falls back to
  // the query (the call's record id is what its retry linkage relies on).
  if (values.id !== undefined && values.id !== null) {
    if (typeof values.id !== "number" || !Number.isSafeInteger(values.id) || values.id <= 0) {
      throw new Error("id must be a positive integer from list_dates.");
    }
    const record = getImportantDate(values.id);
    if (!record) {
      return failedAction(JSON.stringify({
        removed: false,
        reason: "not_found",
        found: all.map(formatDate),
      }), "Not removed: that date isn't on record.");
    }
    const held = holdForOwnerChoice(`important_date:${record.id}`, dateLabel(record));
    if (held) return held;
    removeImportantDate(values.id);
    console.log(`Important date ${values.id}: removed`);
    confirmAction(`Removed: ${dateLabel(record)}.`);
    return JSON.stringify({ id: values.id, removed: true });
  }

  const query = typeof values.query === "string" ? values.query.trim() : "";
  if (!query) {
    throw new Error('Provide query (e.g. "Amma birthday") or a numeric id.');
  }

  const matches = all.filter((record) => matchesDateQuery(record, query));
  if (matches.length === 0) {
    askOwner({
      kind: "no_match", author: "code", operation: "remove_date",
      text: all.length ? "No saved date matched, so nothing was removed. Saved dates:" : "No saved date matched, so nothing was removed.",
      choices: all.slice(0, 15).map((record) => ({ label: formatDate(record), ref: `important_date:${record.id}` })),
    });
    return noChange(JSON.stringify({
      removed: false,
      reason: "not_found",
      query,
      found: all.map(formatDate),
    }));
  }
  const first = matches[0]!;
  const sameEvent = matches.every(
    (record) =>
      record.person.toLowerCase() === first.person.toLowerCase() &&
      record.type === first.type &&
      record.month_day === first.month_day,
  );
  if (matches.length > 1 && !sameEvent) {
    askOwner({
      kind: "choice", author: "code", operation: "remove_date",
      text: "More than one saved date matched, so nothing was removed. Which one do you mean?",
      choices: matches.map((record) => ({ label: formatDate(record), ref: `important_date:${record.id}` })),
    });
    return declined(JSON.stringify({
      removed: false,
      reason: "ambiguous",
      query,
      found: matches.map(formatDate),
      hint: "Vishnu is shown these to choose from; do not pick one.",
    }));
  }
  for (const record of matches) {
    const held = holdForOwnerChoice(`important_date:${record.id}`, dateLabel(record));
    if (held) return held;
  }
  const ids = matches.map((record) => record.id);
  for (const id of ids) {
    removeImportantDate(id);
    console.log(`Important date ${id}: removed`);
  }
  confirmAction(`Removed: ${dateLabel(first)}.`);
  return JSON.stringify({
    id: first.id,
    ids,
    person: first.person,
    month_day: first.month_day,
    type: first.type,
    removed: true,
  });
}
