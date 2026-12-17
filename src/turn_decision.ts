import type { CompleteResult, LlmTool, ToolCall } from "./llm.js";
import type { JsonSchema } from "./agents/types.js";
import { toolOwnership } from "./agents/registry.js";
import { normalizeOptionalNulls, validateSchema } from "./agents/schema.js";
import { isRawPayload } from "./raw_text_guard.js";

const questions = {
  recipient: "Who should receive the email?",
  account: "Should I use your work or personal mailbox?",
  draft: "Which draft do you mean?",
  email: "Which email do you mean?",
  scope: "Do you mean drafts awaiting your approval in Aadi or all drafts in Gmail?",
  time: "What date and time should I use?",
  content: "What should the email say?",
  action: "What would you like me to do?",
  details: "Could you give me a little more detail?",
};

// Native function names discriminate operations, so no duplicate argument envelope
// and no second model call. Only terminal non-tool messages have a JSON wire format.
export const DECISION_FORMAT = [
  "Select intent on every step. execute = native action calls. query = query_state for email status or other registered reports. Use native lookups for context.",
  "Email mutations, read_draft, show_panel and query_state finish the turn, and code shows the record or outcome. Use more_steps:true when you read to reason, advise or edit: then you answer, or act, yourself. Code reports outcomes.",
  "After any action code reports the outcome first. Your final text is shown below that report, as notes, only when every action completed and nothing waits on him; otherwise it is not shown. Never restate or claim an outcome in it. When he also asked to see records a lookup with a show flag returns (his calendar, tasks), call it with show:true and code shows them.",
  'Without calls return ONLY {"intent":"conversation","text":"natural answer"} or {"intent":"clarify","field":"..."} (field: ' + Object.keys(questions).join(",") + "). After any action or shown record, the conversation object must also carry \"unanswered\": false only when what code shows covers every part of his message, true when any part needs your own words (a question, advice, an explanation, something you looked up).",
].join(" ");

/** Calls whose records code shows him (callRole "report"), by call id. */
type Shown = ReadonlySet<string>;

export type Decision =
  | { intent: "execute"; calls: ToolCall[]; terminal: boolean; shown: Shown }
  | { intent: "query"; calls: ToolCall[]; terminal: boolean; shown: Shown }
  | { intent: "conversation"; calls: ToolCall[]; terminal: false; shown: Shown }
  /** unanswered: whether its words answer part of his message that code reports cannot.
   *  When the words are withheld (the notes rule, email_outcomes.composeEmailOutcomes),
   *  only an explicit false leaves that unsaid; absent means not established. */
  | { intent: "conversation"; text: string; unanswered?: boolean }
  | { intent: "clarify"; question: string; field: string };

/** A registered tool that can change something and is reported to him (registry.ResultContract). */
export function isAction(name: string): boolean {
  const owner = toolOwnership(name);
  return !!owner && owner.effect !== "read" && owner.result !== "silent";
}

/** A read whose whole result is his own records, formatted by code (registry presents). */
export function presentsRecords(name: string): boolean {
  const owner = toolOwnership(name);
  return owner?.effect === "read" && !!owner.presents && !terminalOperation(name);
}

export function terminalOperation(name: string): boolean {
  return name === "read_draft" || name === "show_panel" || name === "query_state" || (toolOwnership(name)?.owner === "email" && isAction(name));
}

/**
 * What one call commits the turn's presentation to. The decoder, the agent loop's
 * receipts and delegated workflow reporting all apply this one rule.
 * - mutation: a registered action. The runtime reports its execution, including
 *   failed, refused, partial and uncertain outcomes.
 * - report: a terminal state query (no more_steps). The runtime renders its record.
 * - lookup: context for the model's own answer, such as a read before advice or an
 *   edit. Presentation stays open. A lookup never reopens a turn that is already bound.
 */
export type CallRole = "mutation" | "report" | "lookup";

export function callRole(name: string, shown: boolean): CallRole {
  if (isAction(name)) return "mutation";
  return shown && (terminalOperation(name) || presentsRecords(name)) ? "report" : "lookup";
}

/** Whether a call's role hands the turn's presentation to the runtime. */
export function bindsPresentation(role: CallRole): boolean {
  return role !== "lookup";
}

/** Presentation flags, never business arguments: stripped before dispatch and dedupe. */
const PRESENTATION_FLAGS = ["more_steps", "show"] as const;

/**
 * The optional prerequisite on every action (plan decision 3): the dispatcher refuses the
 * call unless each named execution completed or needed no change. A dependency not named
 * here is not protected, and calls in one batch cannot name each other.
 */
export const AFTER_ARGUMENT = {
  type: "array",
  items: { type: "string" },
  description: "Execution ids (each action's result gives its own) of earlier actions in this request that must have completed for this one to run. If any did not, this is not run and nothing changes. Calls in the same batch cannot name each other; a dependency you do not name here is not checked.",
} as const;

export function decisionTools(tools: LlmTool[]): LlmTool[] {
  return tools.map(tool => {
    const flag = terminalOperation(tool.name) ? "more_steps" : presentsRecords(tool.name) ? "show" : undefined;
    const properties = {
      ...tool.inputSchema.properties,
      ...(flag ? { [flag]: { type: "boolean" } } : {}),
      ...(tool.type === "function" && isAction(tool.name) ? { after: AFTER_ARGUMENT } : {}),
    };
    return flag || (tool.type === "function" && isAction(tool.name)) ? { ...tool, inputSchema: { ...tool.inputSchema, properties } } : tool;
  });
}

export function validArguments(input: unknown, schema: JsonSchema): boolean {
  return !!input && typeof input === "object" && !Array.isArray(input) &&
    validateSchema(normalizeOptionalNulls(input, schema), schema, "input", true).length === 0;
}

const exclusive = new Set(["hand_off_to_agent", "escalate_to_aadi", "report_result", "request_input", "delegate_tasks", "continue_task", "cancel_task"]);

// Validate the whole batch before exposing even the first write to dispatch.
export function decodeDecision(response: CompleteResult, offered: readonly LlmTool[]): Decision | undefined {
  const calls = response.toolCalls;
  if (response.stopReason === "tool_use" && calls.length) {
    // Control transfers cannot run alongside an independent mutation.
    if (calls.length > 1 && calls.some(c => exclusive.has(c.name))) return;
    const ids = new Set<string>();
    let terminal = false;
    let more = false;
    const requests: ToolCall[] = [];
    const flagged = new Set<string>();
    for (const call of calls) {
      const tool = offered.find(t => t.type === "function" && t.name === call.name);
      if (call.execution !== "client" || typeof call.id !== "string" || !call.id.trim() || ids.has(call.id) || tool?.type !== "function") return;
      // An optional argument sent as null is an absent one (schema.normalizeOptionalNulls).
      const schema = tool.inputSchema as JsonSchema;
      const input = isPlainObject(call.input) ? normalizeOptionalNulls(call.input, schema) : call.input;
      if (!validArguments(input, schema)) return;
      ids.add(call.id);
      const values = input as Record<string, unknown>;
      if (terminalOperation(call.name)) {
        terminal = true;
        more ||= values.more_steps === true;
      } else if (presentsRecords(call.name) && values.show === true) {
        flagged.add(call.id);
      }
      // These flags control the existing loop and presentation. They are never business
      // arguments, part of the dedupe key, or a way to regain ownership of the reply.
      const business = { ...values };
      for (const flag of PRESENTATION_FLAGS) delete business[flag];
      requests.push({ ...call, input: business });
    }
    // Context reads, including a report tool called with more_steps (a read to
    // reason, advise or edit), do not request a state report. They can precede a
    // later action, query or natural answer. A record read flagged show is shown as
    // its records, beside any changes; it does not by itself finish the turn.
    const final = terminal && !more;
    const shown = new Set(calls.filter(call => terminalOperation(call.name) ? final : flagged.has(call.id)).map(call => call.id));
    const roles = calls.map(call => callRole(call.name, shown.has(call.id)));
    if (roles.includes("mutation")) return { intent: "execute", calls: requests, terminal: final, shown };
    if (roles.includes("report")) return { intent: "query", calls: requests, terminal: final, shown };
    return { intent: "conversation", calls: requests, terminal: false, shown };
  }
  if (response.stopReason !== "end_turn" || calls.length) return;
  let value: unknown;
  try { value = JSON.parse(response.textParts.join("\n")); } catch { return; }
  if (!isPlainObject(value)) return;
  const { intent, text, field, unanswered } = value;
  const keys = Object.keys(value).length;
  if (intent === "conversation" && typeof text === "string" && text.trim() && !isRawPayload(text) &&
      (keys === 2 || (keys === 3 && typeof unanswered === "boolean"))) {
    return { intent, text: text.trim(), ...(typeof unanswered === "boolean" ? { unanswered } : {}) };
  }
  if (keys === 2 && intent === "clarify" && typeof field === "string" && Object.hasOwn(questions, field)) {
    return { intent, question: questions[field as keyof typeof questions], field };
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
