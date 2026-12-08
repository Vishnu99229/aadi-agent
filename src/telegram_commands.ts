import type { Api } from "grammy";

/**
 * Aadi has no slash commands: everything is asked for in plain words. Each start clears
 * any command menu an earlier version registered, in every scope it could have used and
 * in the owner's own chat, and registers none.
 */
export const COMMAND_SCOPES_TO_CLEAR = [
  { type: "default" },
  { type: "all_private_chats" },
  { type: "all_group_chats" },
  { type: "all_chat_administrators" },
] as const;

type CommandApi = Pick<Api, "deleteMyCommands">;

export async function clearBotCommandMenu(api: CommandApi, ownerChatId: number): Promise<number> {
  let cleared = 0;
  for (const scope of COMMAND_SCOPES_TO_CLEAR) {
    await api.deleteMyCommands({ scope });
    cleared += 1;
  }
  await api.deleteMyCommands({ scope: { type: "chat", chat_id: ownerChatId } });
  return cleared + 1;
}
