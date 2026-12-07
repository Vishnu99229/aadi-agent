/**
 * Shared harness for the Phase 5 regressions: owner messages go through the real bot
 * middleware (bot.handleUpdate), with a fake Telegram API, a counting fake Gmail, counting
 * calendar hooks and a scripted model that records the context each call was given.
 * Nothing leaves the process.
 */
import type { gmail_v1 } from "googleapis";
import { bot } from "../src/bot.ts";
import { config } from "../src/config.ts";
import { setGoogleAccountForTests, type LoadedGoogleAccount } from "../src/google/auth.ts";
import { setGmailClientForTests } from "../src/google/mail.ts";
import { setCompleteForTests, setRouteModelCompleteForTests, type CompleteParams, type CompleteResult, type LlmMessage } from "../src/llm.ts";
import { setOwnerCalendarTestHooks } from "../src/owner_calendar.ts";
import { setApprovalsTestHooks } from "../src/approvals.ts";
import { modelReply, nextMessageId, TEST_SIGNATURE_HTML } from "./fakes.ts";

export const OWNER = config.ownerTelegramId;

let failures = 0;
export function check(condition: boolean, message: string): void {
  if (condition) {
    console.log(`  ok: ${message}`);
  } else {
    failures += 1;
    console.error(`  FAIL: ${message}`);
  }
}
export function failureCount(): number {
  return failures;
}

// ---------------------------------------------------------------- Telegram
export interface SentMessage { chatId: number; messageId: number; text: string; buttons: string[] }
export const sent: SentMessage[] = [];
let failSendsMatching: RegExp | undefined;
/** Telegram refuses every sendMessage whose text matches, until cleared. */
export function failSends(pattern: RegExp | undefined): void {
  failSendsMatching = pattern;
}
bot.api.config.use(async (_prev, method, payload) => {
  if (method === "getMe") {
    return { ok: true, result: { id: 999, is_bot: true, first_name: "Aadi", username: "aadi_test_bot" } } as never;
  }
  if (method === "sendMessage" && failSendsMatching?.test(String((payload as { text?: unknown }).text ?? ""))) {
    // Telegram refused it: nothing was delivered.
    return { ok: false, error_code: 400, description: "Bad Request: simulated delivery failure" } as never;
  }
  if (method === "sendMessage" || method === "editMessageText") {
    const body = payload as { chat_id: number; text: string; reply_markup?: { inline_keyboard?: Array<Array<{ text?: string; callback_data?: string }>> } };
    const messageId = nextMessageId();
    sent.push({
      chatId: Number(body.chat_id),
      messageId,
      text: body.text,
      buttons: (body.reply_markup?.inline_keyboard ?? []).flat().map((button) => button.callback_data ?? button.text ?? ""),
    });
    if (method === "sendMessage") {
      return { ok: true, result: { message_id: messageId, date: Math.floor(Date.now() / 1000), chat: { id: Number(body.chat_id), type: "private" }, text: body.text } } as never;
    }
  }
  return { ok: true, result: true } as never;
});
await bot.init();

// ---------------------------------------------------------------- Gmail
export interface GmailDraft { to: string; cc: string; subject: string; body: string; account: string }
export const gmailLog = {
  created: [] as string[],
  updated: [] as string[],
  deleted: [] as string[],
  sent: [] as string[],
  searches: 0,
  messageSends: 0,
};
export const gmailDrafts = new Map<string, GmailDraft>();
let draftSeq = 0;

function plainOf(raw: string): string {
  const encoded = /Content-Type: text\/plain[^\r\n]*\r?\n(?:Content-Transfer-Encoding: base64\r?\n)?\r?\n([A-Za-z0-9+/=\r\n]+)/.exec(raw)?.[1];
  if (encoded && /Content-Transfer-Encoding: base64/i.test(raw)) {
    return Buffer.from(encoded.replace(/\s/g, ""), "base64").toString("utf8");
  }
  return raw.split(/\r?\n\r?\n/).slice(1).join("\n");
}
function header(raw: string, name: string): string {
  return new RegExp(`^${name}:\\s*(.*)$`, "im").exec(raw)?.[1]?.trim() ?? "";
}
function draftData(id: string) {
  const meta = gmailDrafts.get(id);
  if (!meta) {
    throw Object.assign(new Error("Requested entity was not found."), { code: 404 });
  }
  return {
    id,
    message: {
      id: `m-${id}`,
      threadId: `t-${id}`,
      payload: {
        mimeType: "text/plain",
        headers: [
          { name: "To", value: meta.to },
          { name: "Cc", value: meta.cc },
          { name: "Subject", value: meta.subject },
        ],
        body: { data: Buffer.from(meta.body, "utf8").toString("base64url") },
      },
    },
  };
}

function gmailFor(account: string): gmail_v1.Gmail {
  return {
    users: {
      drafts: {
        create: async ({ requestBody }: { requestBody: { message: { raw: string } } }) => {
          draftSeq += 1;
          const id = `draft-${draftSeq}`;
          const raw = Buffer.from(requestBody.message.raw, "base64url").toString("utf8");
          gmailDrafts.set(id, { to: header(raw, "To"), cc: header(raw, "Cc"), subject: header(raw, "Subject"), body: plainOf(raw), account });
          gmailLog.created.push(id);
          return { data: { id, message: { id: `m-${id}`, threadId: `t-${id}` } } };
        },
        update: async ({ id, requestBody }: { id: string; requestBody: { message: { raw: string } } }) => {
          if (!gmailDrafts.has(id)) {
            throw Object.assign(new Error("Requested entity was not found."), { code: 404 });
          }
          const raw = Buffer.from(requestBody.message.raw, "base64url").toString("utf8");
          gmailDrafts.set(id, { to: header(raw, "To"), cc: header(raw, "Cc"), subject: header(raw, "Subject"), body: plainOf(raw), account });
          gmailLog.updated.push(id);
          return { data: { id, message: { id: `m-${id}`, threadId: `t-${id}` } } };
        },
        get: async ({ id }: { id: string }) => ({ data: draftData(id) }),
        list: async () => ({ data: { drafts: [...gmailDrafts.keys()].map((id) => ({ id })) } }),
        delete: async ({ id }: { id: string }) => {
          gmailLog.deleted.push(id);
          gmailDrafts.delete(id);
          return { data: {} };
        },
        send: async ({ requestBody }: { requestBody: { id: string } }) => {
          gmailLog.sent.push(requestBody.id);
          return { data: { id: `sent-${requestBody.id}`, threadId: `t-${requestBody.id}` } };
        },
      },
      messages: {
        list: async () => {
          gmailLog.searches += 1;
          return { data: { messages: [] } };
        },
        get: async () => ({ data: { payload: { headers: [] } } }),
        send: async () => {
          gmailLog.messageSends += 1;
          return { data: { id: `msg-${gmailLog.messageSends}` } };
        },
      },
      threads: {
        list: async () => {
          gmailLog.searches += 1;
          return { data: { threads: [] } };
        },
      },
      settings: {
        sendAs: {
          list: async () => ({
            data: { sendAs: [{ sendAsEmail: `vishnu@${account}.example`, isDefault: true, signature: TEST_SIGNATURE_HTML }] },
          }),
        },
      },
    },
  } as unknown as gmail_v1.Gmail;
}

const accounts: Record<string, LoadedGoogleAccount> = {
  work: { id: "work", tag: "work", label: "work", client: {} } as unknown as LoadedGoogleAccount,
  personal: { id: "personal", tag: "personal", label: "personal", client: {} } as unknown as LoadedGoogleAccount,
};
setGoogleAccountForTests((id) => accounts[id]);
/** A Gmail method the fake lacks names itself, instead of failing as an opaque rejection. */
function reportMissing<T extends object>(target: T, path: string): T {
  return new Proxy(target, {
    get(object, key) {
      const value = (object as Record<PropertyKey, unknown>)[key];
      if (value === undefined && typeof key === "string" && key !== "then" && key !== "toJSON") {
        console.error(`fake gmail: missing ${path}.${key}`);
      }
      return value && typeof value === "object" ? reportMissing(value as object, `${path}.${String(key)}`) : value;
    },
  });
}
setGmailClientForTests((account) => reportMissing(gmailFor(account.id), "gmail"));
// Approval cards and draft discards use their own Telegram and Gmail clients: both go to
// the same fakes, so no card or delete can reach the network.
setApprovalsTestHooks({ telegram: bot.api, gmailFor: (account) => reportMissing(gmailFor(account), "gmail") });

// ---------------------------------------------------------------- Calendar
export const calendarLog = {
  patches: [] as Array<{ eventId: string; attendees: string[]; sendUpdates: string }>,
};
export const calendarGuests = new Map<string, string[]>();
setOwnerCalendarTestHooks({
  getAttendees: async (event) => (calendarGuests.get(event.eventId) ?? []).map((email) => ({ email })),
  patch: async ({ event, attendees, sendUpdates }) => {
    const emails = attendees.map((person) => (person.email ?? "").toLowerCase()).filter(Boolean);
    calendarLog.patches.push({ eventId: event.eventId, attendees: emails, sendUpdates });
    calendarGuests.set(event.eventId, emails);
  },
  list: async () => [],
});

// ---------------------------------------------------------------- scripted model
/** One recorded main-loop model call: what the model was given. */
export interface ModelCall {
  /** The latest owner text in the call's message list. */
  userText: string;
  /** The dynamic system block (time, approvals, history notes, memories). */
  dynamic: string;
  /** Every earlier message the call carried, in order, flattened to "role: text". */
  history: string[];
  tools: string[];
  /** First line of the agent prompt: which agent ran. */
  agent: string;
}
export const modelCalls: ModelCall[] = [];
export type Step = { text?: string; tools?: Array<{ name: string; input?: unknown }> };
/** Decides the first step of a main-loop call from the owner's text and the call. */
export let decide: (userText: string, call: ModelCall) => Step = () => ({ text: "Nothing scripted." });
export function setDecide(next: (userText: string, call: ModelCall) => Step): void {
  decide = next;
}
/** What a follow-up step (after tool results) says. Default: the tool results, verbatim. */
export let afterTools: (results: string[], call: ModelCall) => Step = (results) => ({ text: results.join("\n") });
export function setAfterTools(next: (results: string[], call: ModelCall) => Step): void {
  afterTools = next;
}

function flatten(message: LlmMessage): string {
  if (message.role === "user") {
    return `user: ${typeof message.content === "string" ? message.content : message.content.map((part) => ("text" in part ? part.text : "")).join(" ")}`;
  }
  if (message.role === "assistant") {
    return `assistant: ${message.textParts.join(" ")}${message.toolCalls.length > 0 ? ` [tools: ${message.toolCalls.map((call) => call.name).join(",")}]` : ""}`;
  }
  return `${message.role}: ${"content" in message ? String((message as { content: unknown }).content) : ""}`;
}

async function scripted(params: CompleteParams): Promise<CompleteResult> {
  if (params.tools.length === 0) {
    // Background calls: memory capture, the reply checker, summaries.
    if (params.jsonSchema && JSON.stringify(params.jsonSchema).includes("verdict")) {
      return modelReply({ text: '{"verdict":"ok"}' });
    }
    return modelReply({ text: '{"facts":[]}' });
  }
  const messages = params.messages;
  const last = messages.at(-1);
  const lastUserIndex = messages.map((message) => message.role).lastIndexOf("user");
  const userMessage = messages[lastUserIndex];
  const call: ModelCall = {
    userText: userMessage && userMessage.role === "user" && typeof userMessage.content === "string" ? userMessage.content : "",
    dynamic: params.system.dynamic ?? "",
    history: messages.slice(0, Math.max(0, lastUserIndex)).map(flatten),
    tools: params.tools.map((tool) => ("name" in tool ? String(tool.name) : "")),
    agent: (params.system.cacheable ?? "").split("\n").find((line) => line.trim())?.slice(0, 80) ?? "",
  };
  if (last?.role === "tool") {
    const results: string[] = [];
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]!;
      if (message.role !== "tool") break;
      results.unshift(String((message as { content: unknown }).content));
    }
    return modelReply(afterTools(results, call));
  }
  modelCalls.push(call);
  return modelReply(decide(call.userText, call));
}
setCompleteForTests(scripted);
setRouteModelCompleteForTests(async (_spec, params) => scripted(params));

// ---------------------------------------------------------------- delivery
interface Update {
  update_id: number;
  message: {
    message_id: number;
    date: number;
    chat: { id: number; type: "private"; first_name: string };
    from: { id: number; is_bot: false; first_name: string };
    text: string;
    forward_origin?: { type: "user"; date: number; sender_user: { id: number; is_bot: false; first_name: string } };
    reply_to_message?: { message_id: number; date: number; chat: { id: number; type: "private"; first_name: string }; from: { id: number; is_bot: true; first_name: string }; text: string };
  };
}

export function textUpdate(text: string, options: { forwarded?: boolean; fromId?: number; replyTo?: number } = {}): Update {
  const messageId = nextMessageId();
  const fromId = options.fromId ?? OWNER;
  return {
    update_id: messageId,
    message: {
      message_id: messageId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: fromId, type: "private", first_name: "Vishnu" },
      from: { id: fromId, is_bot: false, first_name: "Vishnu" },
      text,
      ...(options.forwarded ? { forward_origin: { type: "user" as const, date: Math.floor(Date.now() / 1000), sender_user: { id: 42, is_bot: false as const, first_name: "Ravi" } } } : {}),
      // A reply to one of Aadi's own messages (for example an approval card), by its Telegram id.
      ...(options.replyTo !== undefined ? { reply_to_message: {
        message_id: options.replyTo, date: Math.floor(Date.now() / 1000),
        chat: { id: fromId, type: "private" as const, first_name: "Vishnu" },
        from: { id: 999, is_bot: true as const, first_name: "Aadi" }, text: "card",
      } } : {}),
    },
  };
}

export interface Delivered { error?: string; replies: SentMessage[]; modelCalls: ModelCall[] }

/** Delivers one owner message as polling would and waits for background work to settle. */
export async function say(text: string, options: { forwarded?: boolean; fromId?: number; replyTo?: number } = {}): Promise<Delivered> {
  const before = sent.length;
  const callsBefore = modelCalls.length;
  const update = textUpdate(text, options);
  let error: string | undefined;
  try {
    await bot.handleUpdate(update as never);
  } catch (caught) {
    const inner = (caught as { error?: unknown }).error ?? caught;
    error = inner instanceof Error ? `${inner.name}: ${inner.message}` : String(inner);
  }
  await new Promise((resolve) => setTimeout(resolve, 60));
  return { error, replies: sent.slice(before).filter((entry) => entry.chatId === update.message.chat.id), modelCalls: modelCalls.slice(callsBefore) };
}

export function counts(): { created: number; updated: number; deleted: number; sent: number; patches: number } {
  return {
    created: gmailLog.created.length,
    updated: gmailLog.updated.length,
    deleted: gmailLog.deleted.length,
    sent: gmailLog.sent.length + gmailLog.messageSends,
    patches: calendarLog.patches.length,
  };
}

export function finish(name: string): never {
  const failed = failureCount();
  console.log(failed === 0 ? `${name}: all checks passed` : `${name}: ${failed} check(s) FAILED`);
  process.exit(failed === 0 ? 0 : 1);
}
