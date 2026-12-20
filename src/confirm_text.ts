/**
 * Small helpers for the plain-word confirmations tools record after a write
 * (confirmAction in receipt.ts). Each confirmation is built from the record the write
 * produced, never from the model's reply.
 */

/** A stored time as he reads it, in Asia/Kolkata: "Tue, 10 Dec, 5:00 pm". */
export function confirmWhen(iso: string | null | undefined): string | undefined {
  if (!iso) return undefined;
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return undefined;
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(at);
}

/** A stored text, quoted and kept short for one line. */
export function quoted(text: string | null | undefined, max = 80): string {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return `"${clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean}"`;
}

/** " (work)" or " (personal)" for a tagged record, as other confirmations put it. */
export function tagNote(tag: string | null | undefined): string {
  return tag ? ` (${tag})` : "";
}

/** "Amma's birthday on 12 Mar", from a stored important date. */
export function dateLabel(record: { person: string; type: string; month_day: string }): string {
  const [month, day] = record.month_day.split("-").map(Number);
  const when = month && day
    ? new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(Date.UTC(2000, month - 1, day)))
    : record.month_day;
  const kind = record.type === "other" ? "date" : record.type;
  return `${record.person}'s ${kind} on ${when}`;
}

/** A long memory is cut only well past one sentence, so the part that changed stays visible. */
const MEMORY_TEXT_MAX = 300;

/**
 * What a completed memory write did: a new row, a changed fact, or (the fact already read this
 * way) a memory the background step had kept, now his own request.
 */
export type MemoryWriteKind = "Saved to memory" | "Memory updated" | "Confirmed in memory";

/**
 * 'Saved to memory (work): "Ravi prefers calls after 2 pm".' from a stored memory, with its
 * date when it has one ("(work, 5 Jan 2027)"). withId adds its #id, for a memory whose line
 * would otherwise read the same as another memory's in the same reply.
 */
export function memoryWriteLine(
  kind: MemoryWriteKind,
  memory: { id: number; content: string; tag: string; event_date: string | null },
  withId = false,
): string {
  const day = memory.event_date ? new Date(`${memory.event_date}T00:00:00Z`) : undefined;
  const when = day && Number.isFinite(day.getTime())
    ? new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(day)
    : memory.event_date;
  const about = [memory.tag, when, withId ? `#${memory.id}` : undefined].filter(Boolean).join(", ");
  return `${kind} (${about}): ${quoted(memory.content, MEMORY_TEXT_MAX)}.`;
}
