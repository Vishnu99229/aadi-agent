// A Telegram sent receipt is a reference to one delivered Gmail object. A tool
// argument cannot turn it into permission to compose or release another email.
import { lastEmailReference } from "./action_context.js";
import { parseAddressList } from "./address_list.js";
import { namedInOwnWords } from "./command_logic.js";
import { config } from "./config.js";
import { commandSendForTelegramMessage } from "./db.js";
import { repliedDraftForTurn, repliedMessageForTurn } from "./email_references.js";

interface OwnerMessage { chatId: number; messageId: number }
export function repliedToSentEmail(turn: OwnerMessage | undefined): boolean {
  if (!turn || turn.chatId !== config.ownerTelegramId) return false;
  const id = repliedMessageForTurn(turn.chatId, turn.messageId);
  return id !== undefined && (repliedDraftForTurn(turn.chatId, turn.messageId)?.status === "sent" ||
    commandSendForTelegramMessage(id)?.status === "sent");
}

export function sentEmailBoundary(
  turn: { confirmation?: OwnerMessage; userText?: string },
  to?: unknown,
): string | undefined {
  const receipt = turn.confirmation;
  if (!receipt || receipt.chatId !== config.ownerTelegramId) return;
  const clarify = "That email has already been sent. To request another email, send a fresh instruction naming its recipient and what you want to send.";
  if (repliedToSentEmail(receipt)) return clarify;
  if (repliedMessageForTurn(receipt.chatId, receipt.messageId) !== undefined) return;
  const closed = lastEmailReference(receipt.chatId);
  if (closed?.status !== "sent" || !closed.to) return;
  const previous = parseAddressList(closed.to);
  const proposed = Array.isArray(to) ? to : [to];
  for (const candidate of proposed) {
    if (typeof candidate !== "string") continue;
    for (const person of previous) {
      const targetsPerson = parseAddressList(candidate).some(p => p.email === person.email) ||
        (person.name && candidate.trim().toLowerCase() === person.name.toLowerCase());
      if (targetsPerson && !namedInOwnWords(person.email, turn.userText ?? "") &&
          !(person.name && namedInOwnWords(person.name, turn.userText ?? ""))) return clarify;
    }
  }
}
