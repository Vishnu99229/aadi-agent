import type { LlmTool } from "../llm.js";
import {
  applyIgnore,
  confirmationForIgnore,
  ownerMayChangeIgnore,
  resolveIgnoreTarget,
  ignoreTargetRef,
  type IgnoreTarget,
} from "../ignore.js";
import { presentedByRef, type ReferentEntity } from "../referents.js";
import { chooseFromPendingIgnore, savePendingIgnoreQuestion } from "../ignore_pending.js";
import type { ToolTurn } from "./index.js";
import { declined, toolOutcome } from "../receipt.js";
import { askOwner, holdForOwnerChoice } from "../email_outcomes.js";

const ENTITY_TYPES = [
  "bill",
  "task",
  "reminder",
  "date",
  "email_source",
  "account",
  "notification",
  "build",
  "calendar_event",
] as const;

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "ignore_item",
  description:
    "Stop tracking a bill source, task, reminder, email alert, account follow-up, calendar notification or build alert until Vishnu asks to resume. Does not mark bills paid, complete tasks, delete emails or remove CRM accounts. Call it only when, reading his message and the conversation, he wants something ignored now: not when he says not to, asks what would happen, or quotes or forwards someone else's words. Name the target one way: query (its name), candidate_numbers (answering your open which-one question), or presented_items (items a list tool just showed him). Default is permanent; pass expires_at only when he gave a duration. If several things could match, ask which.",
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "The item's or source's name only, e.g. 'LinkedIn', 'electricity bill', 'AWS'.",
      },
      entity_type: {
        type: "string",
        enum: [...ENTITY_TYPES],
        description: "The kind of thing he means, when the conversation shows it. Omit when unclear.",
      },
      expires_at: {
        type: ["string", "null"],
        description: "ISO 8601 end of a temporary ignore he asked for (e.g. end of today, until Monday). Omit for a permanent rule.",
      },
      tag: {
        type: "string",
        enum: ["work", "personal", "both"],
        description: "Work or personal scope, when he said. Default follows the item, or personal for bills.",
      },
      candidate_numbers: {
        type: "array",
        items: { type: "integer" },
        description: "When his message answers your open which-to-ignore question: the numbers he chose from that list (all of them when he chose all).",
      },
      excluded_numbers: {
        type: "array",
        items: { type: "integer" },
        description: "With candidate_numbers: the numbers he explicitly left out.",
      },
      presented_items: {
        type: "array",
        items: { type: "string" },
        description: "type:id of the items he means from the list a tool last showed him, e.g. ['bill:12','bill:14'].",
      },
    },
    required: [],
  },
};

function numbers(value: unknown): number[] {
  return Array.isArray(value) ? value.filter((item): item is number => typeof item === "number") : [];
}

/** A temporary ignore's end, from the model's structured argument. */
function expiryOf(value: unknown, now = Date.now()): string | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(ms) || ms <= now) {
    throw new Error("expires_at must be an ISO 8601 time in the future.");
  }
  return new Date(ms).toISOString();
}

export function handler(input: unknown, turn: ToolTurn): string {
  if (!ownerMayChangeIgnore(turn)) {
    return declined("Ignore preferences can only be changed from Vishnu's own chat or voice message.", "Not changed: ignore settings change only from your own message.");
  }
  const values = input as {
    query?: unknown;
    entity_type?: unknown;
    expires_at?: unknown;
    tag?: unknown;
    candidate_numbers?: unknown;
    excluded_numbers?: unknown;
    presented_items?: unknown;
  };
  const query = typeof values.query === "string" ? values.query.trim() : "";
  const instruction = (turn.userText?.trim() || query || "ignore").slice(0, 500);
  const authRef = authRefFor(turn);
  const expiresAt = expiryOf(values.expires_at);
  const chatId = turn.confirmation?.chatId;

  const chosenNumbers = numbers(values.candidate_numbers);
  if (chosenNumbers.length > 0) {
    if (chatId === undefined) {
      return toolOutcome("refused", "There is no open question in this chat. Nothing changed.");
    }
    return chooseFromPendingIgnore(chatId, chosenNumbers, numbers(values.excluded_numbers), expiresAt, authRef);
  }

  const presented = Array.isArray(values.presented_items)
    ? values.presented_items.filter((item): item is string => typeof item === "string" && item.trim() !== "")
    : [];
  if (presented.length > 0) {
    const { found, unknown } = presentedByRef(chatId, presented);
    if (unknown.length > 0 || found.length === 0) {
      return toolOutcome(
        "refused",
        `Nothing changed: ${unknown.join(", ") || "those items"} ${unknown.length === 1 ? "is" : "are"} not on the list he was last shown. Use query instead.`,
      );
    }
    return applyPresentedIgnores(found, instruction, authRef, expiresAt);
  }

  if (!query) {
    throw new Error("Give query, candidate_numbers or presented_items.");
  }
  const target: IgnoreTarget = { name: query, expiresAt };
  if (typeof values.entity_type === "string" && (ENTITY_TYPES as readonly string[]).includes(values.entity_type)) {
    target.entityType = values.entity_type as IgnoreTarget["entityType"];
  }
  if (values.tag === "work" || values.tag === "personal" || values.tag === "both") {
    target.tag = values.tag;
  }
  const resolved = resolveIgnoreTarget(target);
  if (resolved.kind === "clarify") {
    // A "which one?" list is remembered as shown, so his next message can answer it.
    if (resolved.candidates && chatId !== undefined) {
      savePendingIgnoreQuestion(chatId, instruction, resolved.candidates);
    }
    // His to answer, from the records (or code's fixed question): nothing is ignored yet.
    askOwner(resolved.candidates
      ? { kind: "choice", author: "code", operation: "ignore_item", text: "More than one item matched, so nothing was ignored. Which one?",
          choices: resolved.candidates.map((candidate) => ({ label: candidate.label, ref: ignoreTargetRef(candidate.input) })) }
      : { kind: "input_required", author: "code", operation: "ignore_item", text: `Nothing ignored yet. ${resolved.question}` });
    return declined(resolved.question);
  }
  if (resolved.kind === "none") {
    return declined(resolved.message, resolved.message);
  }
  const held = holdForOwnerChoice(ignoreTargetRef(resolved.input), resolved.label);
  if (held) return held;
  const result = applyIgnore({ ...resolved.input, instruction, authRef });
  console.log(
    `Ignore rule ${result.rule.id}: ${result.duplicate ? "duplicate" : "created"} ` +
      `${result.rule.entity_type}/${result.rule.match_key}`,
  );
  return confirmationForIgnore(result, resolved.label);
}

function authRefFor(turn: ToolTurn): string {
  const confirmation = turn.confirmation;
  if (!confirmation) {
    return "owner_chat";
  }
  return `owner_chat:${confirmation.chatId}:${confirmation.messageId}`;
}

function applyPresentedIgnores(
  entities: readonly ReferentEntity[],
  instruction: string,
  authRef: string,
  expiresAt: string | null,
): string {
  const lines: string[] = [];
  for (const entity of entities) {
    const entityType =
      entity.type === "event"
        ? "calendar_event"
        : entity.type === "contact"
          ? undefined
          : entity.type;
    if (!entityType) {
      continue;
    }
    const result = applyIgnore({
      entityType,
      matchKey: `${entity.matchKey ?? entity.label} ${entity.id}`,
      matchScope: "record",
      tag: entity.tag === "work" ? "work" : "personal",
      entityId: entity.id,
      duration: expiresAt ? "temporary" : "permanent",
      expiresAt,
      instruction: instruction || entity.label,
      authRef,
    });
    console.log(
      `Ignore rule ${result.rule.id}: ${result.duplicate ? "duplicate" : "created"} ` +
        `${result.rule.entity_type}/${result.rule.match_key}`,
    );
    lines.push(confirmationForIgnore(result, entity.label));
  }
  if (lines.length === 0) {
    return toolOutcome("refused", "Which item or source should I ignore? Name the bill, task, reminder or sender.");
  }
  return lines.join("\n");
}
