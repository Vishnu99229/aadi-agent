import { getPresentedReferents, upsertPresentedReferents } from "./db.js";

const REFERENT_TTL_MS = 15 * 60 * 1000;

export type ReferentType =
  | "bill"
  | "task"
  | "reminder"
  | "contact"
  | "event"
  | "account"
  | "date";

export interface ReferentEntity {
  type: ReferentType;
  id: string;
  label: string;
  matchKey?: string;
  tag?: string;
}

export type PendingKind = "ignore_which" | "list" | "contact_which" | "meeting_time";

function fresh(updatedAt: string, now: Date): boolean {
  return now.getTime() - Date.parse(updatedAt) <= REFERENT_TTL_MS;
}

export function recordPresentedEntities(
  chatId: number,
  entities: readonly ReferentEntity[],
  pendingKind?: PendingKind,
  now = new Date(),
): void {
  if (entities.length === 0) {
    return;
  }
  upsertPresentedReferents({
    chatId,
    entitiesJson: JSON.stringify(entities),
    pendingKind: pendingKind ?? (entities.length === 1 ? "list" : "list"),
    updatedAt: now.toISOString(),
  });
}

export function lastPresentedEntities(
  chatId: number,
  now = new Date(),
): { entities: ReferentEntity[]; pendingKind: PendingKind | undefined } {
  const row = getPresentedReferents(chatId);
  if (!row || !fresh(row.updated_at, now)) {
    return { entities: [], pendingKind: undefined };
  }
  try {
    const parsed = JSON.parse(row.entities_json) as ReferentEntity[];
    const entities = Array.isArray(parsed) ? parsed.filter((item) => item && item.id && item.type) : [];
    const pendingKind = (row.pending_kind ?? undefined) as PendingKind | undefined;
    return { entities, pendingKind };
  } catch {
    return { entities: [], pendingKind: undefined };
  }
}

/** At most this many shown items go into a turn's context. */
const PRESENTED_CONTEXT_LIMIT = 20;

/**
 * The items a list tool last showed him (bills, tasks, reminders), as data for the next
 * turn, so "ignore them", "the second one" or "all three" are read by the model against
 * what was on screen. Tools take these as type:id and check them against this record.
 */
export function presentedItemsContext(chatId: number | undefined, now = new Date()): string {
  if (chatId === undefined) {
    return "";
  }
  const { entities } = lastPresentedEntities(chatId, now);
  if (entities.length === 0) {
    return "";
  }
  const shown = entities.slice(0, PRESENTED_CONTEXT_LIMIT);
  return [
    `Items a list tool last showed him, in order (state from the last ${Math.round(REFERENT_TTL_MS / 60_000)} minutes, not his words). Refer to them as type:id, e.g. in ignore_item's presented_items:`,
    ...shown.map((entity, index) => `${index + 1}. ${entity.type}:${entity.id} ${entity.label.slice(0, 100)}`),
    entities.length > shown.length ? `(and ${entities.length - shown.length} more)` : "",
  ].filter(Boolean).join("\n");
}

/** The shown items named by type:id, exactly; unknown references come back separately. */
export function presentedByRef(
  chatId: number | undefined,
  refs: readonly string[],
  now = new Date(),
): { found: ReferentEntity[]; unknown: string[] } {
  const { entities } = chatId === undefined ? { entities: [] as ReferentEntity[] } : lastPresentedEntities(chatId, now);
  const found: ReferentEntity[] = [];
  const unknown: string[] = [];
  for (const ref of refs) {
    const entity = entities.find((item) => `${item.type}:${item.id}` === ref.trim());
    if (entity) {
      if (!found.includes(entity)) found.push(entity);
    } else {
      unknown.push(ref);
    }
  }
  return { found, unknown };
}

function asBill(value: unknown): ReferentEntity | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const row = value as { id?: unknown; biller?: unknown };
  if (typeof row.id !== "number" || typeof row.biller !== "string") {
    return undefined;
  }
  return {
    type: "bill",
    id: String(row.id),
    label: row.biller,
    matchKey: row.biller,
    tag: "personal",
  };
}

function asTasks(content: string): ReferentEntity[] {
  const entities: ReferentEntity[] = [];
  for (const line of content.split("\n")) {
    const match = /^#(\d+)\s+\[([^\]]+)\]\s+\(([^)]+)\)\s+(?:\[ignored\]\s+)?(.+?)(?:\s+—|$)/.exec(
      line.trim(),
    );
    if (!match) {
      continue;
    }
    entities.push({
      type: "task",
      id: match[1]!,
      label: match[4]!.trim(),
      matchKey: match[4]!.trim(),
      tag: match[3],
    });
  }
  return entities;
}

/** Pulls the entities a list tool just showed (parsing the tool's own output format), so the next turn's context can list them. */
export function entitiesFromToolResult(tool: string, content: string): ReferentEntity[] {
  if (tool === "list_bills") {
    try {
      const { bills } = JSON.parse(content) as { bills?: unknown };
      if (!Array.isArray(bills)) {
        return [];
      }
      return bills.map(asBill).filter((item): item is ReferentEntity => item !== undefined);
    } catch {
      return [];
    }
  }
  if (tool === "list_tasks") {
    return asTasks(content);
  }
  if (tool === "list_reminders") {
    const entities: ReferentEntity[] = [];
    for (const line of content.split("\n")) {
      const match = /^#(\d+)\b[^\n]*$/.exec(line.trim());
      if (match) {
        entities.push({
          type: "reminder",
          id: match[1]!,
          label: line.trim(),
          matchKey: line.trim(),
        });
      }
    }
    return entities;
  }
  return [];
}

export function notePresentedFromTool(
  tool: string,
  content: string,
  chatId: number | undefined,
): void {
  if (chatId === undefined) {
    return;
  }
  const entities = entitiesFromToolResult(tool, content);
  if (entities.length === 0) {
    return;
  }
  recordPresentedEntities(chatId, entities, "list");
}
