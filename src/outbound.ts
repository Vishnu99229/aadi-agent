import { deliveringRecordedDiscard } from "./discard_evidence.js";
import type { Api } from "grammy";
import { config } from "./config.js";
import { getRecentMessages, saveMessage } from "./db.js";
import { currentCorrelation } from "./execution_trace.js";
import { presentedSpans, wholeSpan } from "./provenance.js";

export function shouldStoreOutbound(
  previousAssistant: string | undefined,
  text: string,
): boolean {
  const trimmed = text.trim();
  if (!trimmed) {
    return false;
  }
  return previousAssistant !== trimmed;
}

export function storeOutboundText(text: string): void {
  if (deliveringRecordedDiscard()) return;
  const recent = getRecentMessages(1);
  const previous =
    recent.at(-1)?.role === "assistant" ? recent.at(-1)!.content : undefined;
  if (!shouldStoreOutbound(previous, text)) {
    return;
  }
  const stored = text.trim();
  // Exact spans when this is the composed text being delivered now; otherwise who wrote
  // it was not established here.
  saveMessage("assistant", stored, null, {
    source: "outbound", originId: currentCorrelation() ?? null,
    spans: presentedSpans(text) ?? wholeSpan(stored, "unattributed"),
  });
}

function ownerChat(chatId: number | string): boolean {
  return String(chatId) === String(config.ownerTelegramId);
}

export function installOutboundHistory(api: Api): void {
  const sendMessage = api.sendMessage.bind(api);
  api.sendMessage = (async (...args: Parameters<Api["sendMessage"]>) => {
    const result = await sendMessage(...args);
    const text = args[1];
    if (ownerChat(args[0]) && typeof text === "string") {
      storeOutboundText(text);
    }
    return result;
  }) as Api["sendMessage"];

  const sendDocument = api.sendDocument.bind(api);
  api.sendDocument = (async (...args: Parameters<Api["sendDocument"]>) => {
    const result = await sendDocument(...args);
    const extra = args[2] as { caption?: string } | undefined;
    if (ownerChat(args[0]) && extra?.caption) {
      storeOutboundText(extra.caption);
    }
    return result;
  }) as Api["sendDocument"];
}
