import type { LlmTool } from "../llm.js";
import type { ToolTurn } from "./index.js";
import { awaitingApproval, toolOutcome } from "../receipt.js";
import { ownerChat } from "../owner_chat.js";
import { ownerSurface, PANELS, type PanelName } from "../owner_panels.js";

/**
 * The tools that replaced the Telegram slash commands. Which one he wants, and with
 * what value, is the model's reading of his message; these only check structure:
 * his own chat turn, a known panel or setting, and the owner chat to post into.
 */
function ownChat(turn: ToolTurn) {
  if (turn.ownTurn !== true || turn.confirmation === undefined) {
    return undefined;
  }
  return ownerChat();
}

const NOT_HERE = "Not shown: this works only in Vishnu's own chat turn.";

export const showPanel = {
  definition: {
    type: "function",
    name: "show_panel",
    description:
      "Post one of Aadi's own panels or reports, with its buttons, when he asks to see one. Panels whose name says less than they hold: model_settings (which model each agent uses), outbox (scheduled emails and follow-up sequences), jobs (big jobs, builds and agent workflows), agent_recommendations (model suggestions he can accept), accounts (sales pipeline), greeting (what Aadi can do). After it, reply in one short line at most; the panel is already in the chat.",
    inputSchema: {
      type: "object",
      properties: {
        panel: { type: "string", enum: [...PANELS], description: "Which panel or report." },
      },
      required: ["panel"],
    },
  } satisfies Extract<LlmTool, { type: "function" }>,
  async handler(input: unknown, turn: ToolTurn): Promise<string> {
    const panel = String((input as { panel?: unknown }).panel ?? "") as PanelName;
    if (!(PANELS as readonly string[]).includes(panel)) {
      throw new Error(`panel must be one of: ${PANELS.join(", ")}.`);
    }
    const chat = ownChat(turn);
    const surface = ownerSurface();
    if (!chat || !surface) {
      return toolOutcome("refused", NOT_HERE);
    }
    await surface.panels[panel](chat);
    return `Shown in the chat: ${panel.replace(/_/g, " ")}. Don't repeat it.`;
  },
};

export const changeSetting = {
  definition: {
    type: "function",
    name: "change_setting",
    description:
      "Turn one of Aadi's chat settings on or off: voice_replies (spoken answers after his voice notes) or quick_keyboard (the Menu / Brief / Sequences / Tasks keyboard). Only when he asks for that change now. Agent models are chosen with buttons: show_panel model_settings.",
    inputSchema: {
      type: "object",
      properties: {
        setting: { type: "string", enum: ["voice_replies", "quick_keyboard"] },
        on: { type: "boolean" },
      },
      required: ["setting", "on"],
    },
  } satisfies Extract<LlmTool, { type: "function" }>,
  async handler(input: unknown, turn: ToolTurn): Promise<string> {
    const values = input as { setting?: unknown; on?: unknown };
    if (values.setting !== "voice_replies" && values.setting !== "quick_keyboard") {
      throw new Error("setting must be voice_replies or quick_keyboard.");
    }
    if (typeof values.on !== "boolean") {
      throw new Error("on must be true or false.");
    }
    const chat = ownChat(turn);
    const surface = ownerSurface();
    if (!chat || !surface) {
      return toolOutcome("refused", NOT_HERE);
    }
    if (values.setting === "voice_replies") {
      await surface.setVoiceReplies(chat, values.on);
    } else {
      await surface.setReplyKeyboard(chat, values.on);
    }
    // The setting's own write confirmed it (bot.ts), so a failed notice can't mark it failed.
    return `${values.setting.replace("_", " ")} turned ${values.on ? "on" : "off"}. Code confirms it to him.`;
  },
};

export const fileMeetingNotes = {
  definition: {
    type: "function",
    name: "file_meeting_notes",
    description:
      "File Vishnu's notes after a meeting he had (a wrap-up): saves them against the meeting and offers the follow-ups. Use it when he is giving you notes from a meeting that happened, not when he asks about a meeting, quotes one or forwards someone else's notes.",
    inputSchema: {
      type: "object",
      properties: {
        notes: { type: "string", description: "His notes, in full, as he gave them." },
      },
      required: ["notes"],
    },
  } satisfies Extract<LlmTool, { type: "function" }>,
  async handler(input: unknown, turn: ToolTurn): Promise<string> {
    const notes = String((input as { notes?: unknown }).notes ?? "").trim();
    if (!notes) {
      throw new Error("notes must be a non-empty string.");
    }
    const chat = ownChat(turn);
    const surface = ownerSurface();
    if (!chat || !surface) {
      return toolOutcome("refused", NOT_HERE);
    }
    // deliverWrapUp confirms the note at its write (notes.ts).
    await surface.fileMeetingNotes(chat, notes);
    return "Meeting notes filed; the wrap-up and its buttons are in the chat. Don't repeat it.";
  },
};

export const runMaintenance = {
  definition: {
    type: "function",
    name: "run_maintenance",
    description:
      "send_backup: send an encrypted database backup to this chat now. clear_conversation_history: show a confirm card that, on his tap, clears the saved conversation history (memories, tasks and records stay). Only when he asks for one of these.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["send_backup", "clear_conversation_history"] },
      },
      required: ["action"],
    },
  } satisfies Extract<LlmTool, { type: "function" }>,
  async handler(input: unknown, turn: ToolTurn): Promise<string> {
    const action = (input as { action?: unknown }).action;
    if (action !== "send_backup" && action !== "clear_conversation_history") {
      throw new Error("action must be send_backup or clear_conversation_history.");
    }
    const chat = ownChat(turn);
    const surface = ownerSurface();
    if (!chat || !surface) {
      return toolOutcome("refused", NOT_HERE);
    }
    if (action === "send_backup") {
      return surface.sendBackup(chat);
    }
    await surface.askClearHistory(chat);
    return awaitingApproval("A confirm card is in the chat. Nothing is cleared until he taps Clear. Stop here.",
      "Nothing cleared yet: tap Clear on the card to clear the conversation history.");
  },
};
