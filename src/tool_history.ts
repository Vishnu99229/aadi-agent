import { estimateTokens, recordedTurns, redactAllSecrets } from "./chat_history.js";
import { toolOwnership } from "./agents/registry.js";
import type { ExecutionEvidence, StoredMessage, StoredToolArguments } from "./db.js";
import type { LlmMessage, ToolCall } from "./llm.js";

/**
 * Compact historical tool records (COMPACT_TOOL_HISTORY_ENABLED, off by default).
 *
 * Earlier turns reach the model as his message and the reply, so a request a tool carried out
 * and one a reply only claimed to have carried out read the same. With this on, a finished turn
 * whose calls are all on record keeps them: the tool names and the arguments exactly as the
 * model gave them, and how each call ended. Never a tool's output, and never an argument that
 * was not stored when the call ran. A turn with anything missing stays as it was: plain text.
 *
 * These are history, not evidence for this turn and not his approval. The execution log in the
 * system context (turnRecordsContext) is unchanged and is still the record of what happened.
 */

/** The most the calls may add to one request, all earlier turns together. */
export const EARLIER_CALLS_MAX_TOKENS = 1_000;

/** Longer arguments are not stored. They are never shortened: a cut argument is not the call. */
const ARGUMENTS_MAX_CHARS = 400;

/**
 * The call's arguments as they may be stored and shown later, or undefined when this call is
 * not recorded: a tool that drafts, sends, books or discards (its arguments hold email text or
 * recipients, and it is not an example to repeat), arguments that did not parse, a link to
 * another execution, long text, an email address, or anything the secret redaction would change.
 */
export function recordableArguments(tool: string, input: unknown): string | undefined {
  const effect = toolOwnership(tool)?.effect;
  if (effect !== "read" && effect !== "write") return undefined;
  if (!input || typeof input !== "object" || Array.isArray(input) || "retry_of" in input) return undefined;
  const text = JSON.stringify(input);
  if (text.length > ARGUMENTS_MAX_CHARS || text.includes("@") || redactAllSecrets(text) !== text) return undefined;
  return text;
}

/** A cautious count: the JSON wrapper is included, and text outside ASCII is a token a character. */
function estimatedTokens(messages: readonly LlmMessage[]): number {
  const wire = JSON.stringify(messages);
  const ascii = wire.replace(/[^\x00-\x7f]/g, "");
  return estimateTokens(ascii) + (wire.length - ascii.length);
}

export interface EarlierCalls {
  /** The call and result messages of a turn, by the row id of his message they follow. */
  byMessage: ReadonlyMap<number, readonly LlmMessage[]>;
  /** For the log: counts only. */
  turns: number;
  calls: number;
  tokens: number;
}

export const NO_EARLIER_CALLS: EarlierCalls = { byMessage: new Map(), turns: 0, calls: 0, tokens: 0 };

/**
 * The calls of the window's earlier turns, newest turns first within the budget, each turn whole
 * or not at all. Calls the model asked for together stay together, in the order it gave them.
 * Pass the stored rows, not stubbed ones, and the tools this turn offers.
 */
export function earlierCalls(
  messages: readonly StoredMessage[],
  evidence: ExecutionEvidence,
  stored: ReadonlyMap<number, StoredToolArguments>,
  offered: ReadonlySet<string>,
): EarlierCalls {
  const byMessage = new Map<number, readonly LlmMessage[]>();
  let calls = 0;
  let tokens = 0;
  for (const turn of recordedTurns(messages, evidence).reverse()) {
    const rendered = renderTurn(turn.calls, stored, offered);
    if (!rendered) continue;
    const cost = estimatedTokens(rendered);
    if (tokens + cost > EARLIER_CALLS_MAX_TOKENS) continue;
    byMessage.set(turn.messageId, rendered);
    calls += turn.calls.length;
    tokens += cost;
  }
  return { byMessage, turns: byMessage.size, calls, tokens };
}

/** One turn's calls as messages, or undefined when any of them can't be shown as it was made. */
function renderTurn(
  calls: ReturnType<typeof recordedTurns>[number]["calls"],
  stored: ReadonlyMap<number, StoredToolArguments>,
  offered: ReadonlySet<string>,
): LlmMessage[] | undefined {
  const steps: Array<{ step: number; calls: ToolCall[]; results: LlmMessage[] }> = [];
  for (const { messageId, tool, outcome } of calls) {
    const record = stored.get(messageId);
    if (!record || !offered.has(tool)) return undefined;
    let input: unknown;
    try {
      input = JSON.parse(record.argumentsJson);
    } catch {
      return undefined;
    }
    // Checked again with the rules as they are now, not only as they were when it was stored.
    if (recordableArguments(tool, input) !== record.argumentsJson) return undefined;
    // The call's own row id: unique, and the same on the call and its result.
    const id = `earlier_${messageId}`;
    if (steps.at(-1)?.step !== record.step) steps.push({ step: record.step, calls: [], results: [] });
    const step = steps.at(-1)!;
    step.calls.push({ id, name: tool, input, execution: "client" });
    step.results.push({ role: "tool", toolCallId: id, content: `Recorded outcome: ${outcome}. Earlier turn; the result is not kept here.`, earlier: true });
  }
  return steps.flatMap((step): LlmMessage[] => [{ role: "assistant", textParts: [], toolCalls: step.calls, earlier: true }, ...step.results]);
}
