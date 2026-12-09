import { AsyncLocalStorage } from "node:async_hooks";
import type { Context } from "grammy";
import { assertTestSeam } from "./test_seam.js";

/**
 * The Telegram chat of the owner turn being answered now. Aadi's own panels and
 * reports (show_panel, change_setting and the other tools that replaced the slash
 * commands) post into it with their buttons. Set by bot.ts around one of his own
 * turns only: a forward, a background job, a delegated goal or an A2A call has none,
 * and those tools refuse there.
 */
const store = new AsyncLocalStorage<Context>();

export function withOwnerChat<T>(ctx: Context, work: () => Promise<T>): Promise<T> {
  return store.run(ctx, work);
}

export function ownerChat(): Context | undefined {
  return store.getStore();
}

/** Tests run a tool inside a stand-in chat. */
export function withOwnerChatForTests<T>(ctx: Context, work: () => Promise<T>): Promise<T> {
  assertTestSeam("withOwnerChatForTests");
  return store.run(ctx, work);
}
