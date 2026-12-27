import type { LlmMessage, LlmTool } from "./llm.js";

/**
 * Fits one request to the model that will answer it. Nothing is cut while everything fits, and
 * no part has a share set aside: the whole window is one space, used by whatever the turn needs.
 * When a request is larger than its model takes in, room is made in this order, and only as much
 * as is needed:
 *
 *   1. results of the turn's earlier tool calls go out of view, oldest first, what the agents
 *      reported last of all;
 *   2. a newest result too large to show whole is shown as a page;
 *   3. the oldest exchanges of the earlier conversation are left out;
 *
 * and never his request (or a specialist's task), the instructions, or the current state. The one
 * exception is what earlier steps of the job found, which is written into a specialist's task: when
 * the task would leave less than half the room to work in, those findings are shown as pages first.
 * What is taken out says so and how to read it again: the loop keeps everything whole (read_result).
 * The caller's own messages are never changed, so another model gets them fitted to its own size.
 */
type ToolMessage = Extract<LlmMessage, { role: "tool" }>;
type UserMessage = Extract<LlmMessage, { role: "user" }>;

export const READ_RESULT = "read_result";

/** Offered only on a request that shows a result in part or leaves one out. */
export const READ_RESULT_TOOL: LlmTool = {
  type: "function",
  name: READ_RESULT,
  description:
    "Read on in a tool result of this turn, or in an earlier step's findings, that is shown only in part, or see again a result that was taken out of view. It repeats nothing: it shows what is stored.",
  inputSchema: {
    type: "object",
    properties: {
      result_id: { type: "string", description: 'The result\'s id, from its note: "r3".' },
      from: { type: "integer", description: "The character to start from. Default 1." },
    },
    required: ["result_id"],
  },
};

/** Shorter results are not worth taking out: their note would be about as long. */
const WORTH_TAKING_OUT = 600;
const SMALLEST_PAGE = 2_000;
const CHARS_PER_TOKEN = 3.5;
/** Tools whose results are other agents' findings, the last to go out of view. */
const FINDINGS: ReadonlySet<string> = new Set(["delegate_tasks", "continue_task", "job_results"]);
const IMAGE_TOKENS = 1_600;

/** A rough count on the high side: other scripts take more tokens a letter than English does. */
export function roughTokens(text: string): number {
  let wide = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) > 0x7f) wide += 1;
  }
  return Math.ceil((text.length - wide) / CHARS_PER_TOKEN + wide);
}

function lastIndex(messages: readonly LlmMessage[], test: (message: LlmMessage) => boolean): number {
  let index = messages.length - 1;
  while (index >= 0 && !test(messages[index]!)) index -= 1;
  return index;
}

const counted = new WeakMap<LlmMessage, number>();

function messageTokens(message: LlmMessage): number {
  let tokens = counted.get(message);
  if (tokens === undefined) {
    if (message.role === "user") {
      tokens = typeof message.content === "string"
        ? roughTokens(message.content)
        : message.content.reduce((sum, part) =>
            sum + (part.type === "text" ? roughTokens(part.text) : part.type === "image" ? IMAGE_TOKENS : Math.ceil(part.data.length / 20)), 0);
    } else if (message.role === "tool") {
      tokens = roughTokens(message.content);
    } else {
      tokens = roughTokens(message.textParts.join("\n")) +
        message.toolCalls.reduce((sum, call) => sum + roughTokens(call.name) + roughTokens(JSON.stringify(call.input ?? {})), 0) +
        (message.providerItems ? Math.ceil(JSON.stringify(message.providerItems.items).length / 4) : 0);
    }
    tokens += 8;
    counted.set(message, tokens);
  }
  return tokens;
}

export function messagesTokens(messages: readonly LlmMessage[]): number {
  return messages.reduce((sum, message) => sum + messageTokens(message), 0);
}

/** What a request takes up besides its messages: the instructions, the current state and the tools. */
export function fixedTokens(params: { system: { cacheable: string; dynamic?: string }; tools: readonly LlmTool[] }): number {
  return roughTokens(params.system.cacheable) + roughTokens(params.system.dynamic ?? "") +
    params.tools.reduce((sum, tool) => sum + roughTokens(tool.name + tool.description + JSON.stringify(tool.inputSchema)), 0);
}

/** The tool each result answers: call ids repeat across steps on some providers, so by step. */
function toolOf(messages: readonly LlmMessage[]): Map<LlmMessage, string> {
  const out = new Map<LlmMessage, string>();
  let names = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "assistant") {
      names = new Map(message.toolCalls.map((call) => [call.id, call.name]));
    } else if (message.role === "tool") {
      out.set(message, names.get(message.toolCallId) ?? "");
    }
  }
  return out;
}

function outOfView(message: ToolMessage): ToolMessage {
  const again = message.ref ? ` To see it again, call ${READ_RESULT} with result_id "${message.ref}"${(message.from ?? 1) > 1 ? ` and from ${message.from}` : ""}.` : "";
  return { ...message, content: `[Taken out of view to make room: this result had ${message.content.length} characters.${again}]` };
}

/** The text's first `chars` characters, ending at a line where one is near, with how to read on. */
function pageOf(text: string, chars: number, ref: string | undefined, from: number, staying: boolean): string {
  const line = text.lastIndexOf("\n", chars);
  let end = line > chars * 0.8 ? line : chars;
  const before = text.charCodeAt(end - 1);
  if (before >= 0xd800 && before <= 0xdbff) end -= 1;
  const last = from + end - 1;
  const total = from + text.length - 1;
  const more = ref
    ? ` To read on, call ${READ_RESULT} with result_id "${ref}" and from ${last + 1}.${staying ? "" : " Note what you need as you go: this page may be taken out of view later."}`
    : " The rest is not shown.";
  return `${text.slice(0, end)}\n[Shown: characters ${from} to ${last} of ${total}.${more}]`;
}

function page(message: ToolMessage, chars: number): ToolMessage {
  return { ...message, content: pageOf(message.content, chars, message.ref, message.from ?? 1, false) };
}

/** Whether something in these messages can be read on in, or seen again, with read_result. */
export function canReadOn(messages: readonly LlmMessage[]): boolean {
  return messages.some((message) => (message.role === "tool" && message.ref !== undefined) || (message.role === "user" && (message.findings?.length ?? 0) > 0));
}

/** An agent's task with each earlier step's findings shown up to so many characters. */
function taskShowing(task: UserMessage, shown: ReadonlyMap<string, number>): UserMessage {
  let rest = task.content as string;
  let content = "";
  for (const { ref, text } of task.findings ?? []) {
    const at = rest.indexOf(text);
    if (at < 0) continue;
    const chars = shown.get(ref) ?? text.length;
    content += rest.slice(0, at) + (chars < text.length ? pageOf(text, chars, ref, 1, true) : text);
    rest = rest.slice(at + text.length);
  }
  return { ...task, content: content + rest };
}

export interface FittedMessages {
  messages: LlmMessage[];
  /** Something was taken out or shown as a page. */
  fitted: boolean;
}

/**
 * How much of the earlier conversation Aadi's request carries word for word, in tokens. Everything,
 * while there is room for it beside what the turn itself reads and needs, and while it is the
 * smaller part of the request: past that, old chat would be most of what the model reads on every
 * step, slowing each answer for something a summary and the chat search give as well.
 */
export function historyRoom(contextTokens: number | undefined, reads: number, writes: number): number {
  return Math.max(0, Math.min(reads, contextTokens === undefined ? Infinity : contextTokens - reads - writes));
}

/** The chat before this run's request, and the request with all that follows it. With no request marked, all of it is the second part. */
export function splitAtRequest(messages: LlmMessage[]): [earlier: LlmMessage[], current: LlmMessage[]] {
  const at = Math.max(0, messages.findIndex((message) => message.role === "user" && message.request === true));
  return [messages.slice(0, at), messages.slice(at)];
}

/** These messages in at most about `room` tokens, as far as that can be done without losing his request. */
export function fitMessages(messages: LlmMessage[], room: number): FittedMessages {
  let total = messagesTokens(messages);
  if (total <= room) {
    return { messages, fitted: false };
  }
  const out = [...messages];
  const replace = (index: number, next: LlmMessage): void => {
    total += messageTokens(next) - messageTokens(out[index]!);
    out[index] = next;
  };
  const marked = out.findIndex((message) => message.role === "user" && message.request === true);
  const request = marked >= 0 ? marked : lastIndex(out, (message) => message.role === "user");

  // An agent's task: what earlier steps found, as pages, the longest first.
  const task = out[request];
  const findings = task?.role === "user" && typeof task.content === "string" ? task.findings ?? [] : [];
  const shown = new Map(findings.map(({ ref, text }) => [ref, text.length]));
  const pageFindings = (over: () => number): void => {
    for (const { ref } of [...findings].sort((a, b) => b.text.length - a.text.length)) {
      if (over() <= 0) return;
      const now = shown.get(ref)!;
      const target = Math.max(SMALLEST_PAGE, Math.floor(now - over() * CHARS_PER_TOKEN - 400));
      if (target >= now - 400) continue;
      shown.set(ref, target);
      replace(request, taskShowing(task as UserMessage, shown));
    }
  };
  pageFindings(() => messageTokens(out[request]!) - room / 2);
  if (total <= room) {
    return { messages: out, fitted: true };
  }

  // The results of the latest step, which the model has not read yet.
  const newestEnd = lastIndex(out, (message) => message.role === "tool");
  let newest = newestEnd;
  while (newest > request + 1 && out[newest - 1]!.role === "tool") newest -= 1;

  // 1. Older results. A little more room than needed, so the next step doesn't start over.
  const tools = toolOf(messages);
  const older = out.flatMap((message, index) =>
    message.role === "tool" && index > request && index < newest && message.content.length > WORTH_TAKING_OUT ? [index] : []);
  const byWorth = [
    ...older.filter((index) => !FINDINGS.has(tools.get(messages[index]!) ?? "")),
    ...older.filter((index) => FINDINGS.has(tools.get(messages[index]!) ?? "")),
  ];
  for (const index of byWorth) {
    if (total <= room * 0.85) break;
    replace(index, outOfView(out[index] as ToolMessage));
  }

  // 2 and 4. The latest results as pages, the largest first, none cut below `least` characters.
  const batch = newestEnd > request ? Array.from({ length: newestEnd - newest + 1 }, (_, offset) => newest + offset) : [];
  const pageDown = (least: number): void => {
    for (const index of [...batch].sort((a, b) => (messages[b] as ToolMessage).content.length - (messages[a] as ToolMessage).content.length)) {
      if (total <= room) return;
      const whole = messages[index] as ToolMessage;
      const shown = (out[index] as ToolMessage).content.length;
      const target = Math.max(least, Math.floor(shown - (total - room) * CHARS_PER_TOKEN - 400));
      if (target < shown - 400) replace(index, page(whole, target));
    }
  };
  pageDown(Math.max(SMALLEST_PAGE, Math.floor((room * CHARS_PER_TOKEN) / 4 / Math.max(1, batch.length))));

  // 3. The oldest exchanges before his request: a message of his with all that answered it.
  let from = 0;
  while (total > room && from < request) {
    do {
      total -= messageTokens(out[from]!);
      from += 1;
    } while (from < request && out[from]!.role !== "user");
  }
  pageDown(SMALLEST_PAGE);
  pageFindings(() => total - room);
  const kept = from > 0
    ? [{ role: "user" as const, content: "[The oldest messages of this conversation are left out here to make room. Search the chat history if one matters.]" }, ...out.slice(from)]
    : out;
  return { messages: kept, fitted: true };
}
