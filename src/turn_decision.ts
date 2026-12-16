import type { CompleteResult, LlmTool, ToolCall } from "./llm.js";
import type { JsonSchema } from "./agents/types.js";
import { toolOwnership } from "./agents/registry.js";
import { validateSchema } from "./agents/schema.js";
import { isRawPayload } from "./raw_text_guard.js";
import { isSilentTool } from "./turn_outcomes.js";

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
  'Without calls return ONLY {"intent":"conversation","text":"natural answer"} or {"intent":"clarify","field":"..."} (field: ' + Object.keys(questions).join(",") + ").",
].join(" ");

export type Decision =
  | { intent: "execute"; calls: ToolCall[]; terminal: boolean }
  | { intent: "query"; calls: ToolCall[]; terminal: boolean }
  | { intent: "conversation"; calls: ToolCall[]; terminal: false }
  | { intent: "conversation"; text: string }
  | { intent: "clarify"; question: string; field: string };

export function isAction(name: string): boolean {
  const owner = toolOwnership(name);
  return !!owner && owner.effect !== "read" && !isSilentTool(name) && name !== "answer_contact_question";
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

export function callRole(name: string, terminal: boolean): CallRole {
  if (isAction(name)) return "mutation";
  return terminal && terminalOperation(name) ? "report" : "lookup";
}

/** Whether a call's role hands the turn's presentation to the runtime. */
export function bindsPresentation(role: CallRole): boolean {
  return role !== "lookup";
}

export function decisionTools(tools: LlmTool[]): LlmTool[] {
  return tools.map(tool => terminalOperation(tool.name) ? {
    ...tool, inputSchema: {
      ...tool.inputSchema, properties: { ...tool.inputSchema.properties, more_steps: { type: "boolean" } },
    },
  } : tool);
}

export function validArguments(input: unknown, schema: JsonSchema): boolean {
  return !!input && typeof input === "object" && !Array.isArray(input) &&
    validateSchema(input, schema, "input", true).length === 0;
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
    for (const call of calls) {
      const tool = offered.find(t => t.type === "function" && t.name === call.name);
      if (call.execution !== "client" || typeof call.id !== "string" || !call.id.trim() || ids.has(call.id) || tool?.type !== "function" ||
          !validArguments(call.input, tool.inputSchema as JsonSchema)) return;
      ids.add(call.id);
      if (terminalOperation(call.name)) {
        terminal = true;
        more ||= (call.input as { more_steps?: boolean }).more_steps === true;
      }
    }
    const requests = calls.map(call => {
      if (!terminalOperation(call.name)) return call;
      // This flag controls the existing loop. It is never a business argument,
      // part of the dedupe key, or a way to regain ownership of the reply.
      const { more_steps, ...input } = call.input as Record<string, unknown>;
      return { ...call, input };
    });
    // Context reads, including a report tool called with more_steps (a read to
    // reason, advise or edit), do not request a state report. They can precede a
    // later action, query or natural answer.
    const final = terminal && !more;
    const roles = calls.map(call => callRole(call.name, final));
    if (roles.includes("mutation")) return { intent: "execute", calls: requests, terminal: final };
    if (roles.includes("report")) return { intent: "query", calls: requests, terminal: true };
    return { intent: "conversation", calls: requests, terminal: false };
  }
  if (response.stopReason !== "end_turn" || calls.length) return;
  let value: unknown;
  try { value = JSON.parse(response.textParts.join("\n")); } catch { return; }
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 2) return;
  const { intent, text, field } = value as Record<string, unknown>;
  if (intent === "conversation" && typeof text === "string" && text.trim() && !isRawPayload(text)) {
    return { intent, text: text.trim() };
  }
  if (intent === "clarify" && typeof field === "string" && Object.hasOwn(questions, field)) {
    return { intent, question: questions[field as keyof typeof questions], field };
  }
}
