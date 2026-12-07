// A Telegram sent receipt is a reference to one delivered Gmail object. A tool
// argument cannot turn it into permission to compose or release another email.
import { lastEmailReference } from "./action_context.js";
import { parseAddressList } from "./address_list.js";
import { namedInOwnWords } from "./command_logic.js";
import { config } from "./config.js";
import { commandSendForTelegramMessage } from "./db.js";
import { repliedDraftForTurn, repliedMessageForTurn } from "./email_references.js";
import { EmailOperationError, noteEmailFailure } from "./email_outcomes.js";
import { checkExecution, waitForRead } from "./execution_budget.js";
import { resolvePersonFromFacts } from "./recipient_facts.js";
import type { ToolTurn } from "./tools/index.js";

interface OwnerMessage { chatId: number; messageId: number }
type CompositionTurn = Pick<ToolTurn, "confirmation" | "userText" | "modelCalled">;
type NewEmailAction = "draft" | "send";
type RecipientCandidates = readonly (readonly string[])[];

const alreadySent = "That email has already been sent. Ask for a fresh instruction naming the recipient and what the new email should say.";

export const newEmailIntentField = {
  type: "object",
  description: "Evidence for a separate new email. Include it when a recipient was on the most recent email shown in context as sent (status sent, not discarded). Use it only when the current owner message independently requests a new composition and names its recipients in his own words. Read the owner's meaning. A request to act on an existing email, a mention of a person, or text from history, a quote or a tool is insufficient. Not for recreating a discarded draft: pass recreate_discarded_draft for that.",
  properties: {
    action: { type: "string", enum: ["draft", "send"], description: "Whether the owner requested a draft or a delivery, including a scheduled delivery." },
    request: { type: "string", description: "An exact excerpt of the current owner's words expressing the independent request, including the recipients and what he wants communicated." },
    to: { type: "array", items: { type: "string" }, description: "One recipient mention per To entry, in the same order, as spoken or typed in that excerpt. Keep first names or other wording the owner used. Do not expand them with names or addresses from records." },
    cc: { type: "array", items: { type: "string" }, description: "The equivalent owner mentions for any explicit Cc entries." },
  },
  required: ["action", "request", "to"],
} as const;
export function repliedToSentEmail(turn: OwnerMessage | undefined): boolean {
  if (!turn || turn.chatId !== config.ownerTelegramId) return false;
  const id = repliedMessageForTurn(turn.chatId, turn.messageId);
  return id !== undefined && (repliedDraftForTurn(turn.chatId, turn.messageId)?.status === "sent" ||
    commandSendForTelegramMessage(id)?.status === "sent");
}

export function sentEmailBoundary(turn: { confirmation?: OwnerMessage }): string | undefined {
  if (repliedToSentEmail(turn.confirmation)) return `Not done: ${alreadySent}`;
}

/** Why new_email_intent evidence does not hold up as his current words for these recipients. */
export type NewEmailIntentProblem =
  /** Not his own current turn, another action, an excerpt that is not his words, or a count mismatch. */
  | { kind: "unsupported" }
  /** A recipient mention that is not in his excerpt. */
  | { kind: "not_in_excerpt"; mention: string }
  /** A mention that resolves to several contacts the call did not offer as a choice. */
  | { kind: "ambiguous"; mention: string }
  /** A mention that resolves to someone other than the call's recipient. */
  | { kind: "mismatch" };

/**
 * Checks new_email_intent evidence on its own: from his own chat, in a model call of this turn,
 * for this action, an excerpt of his current words that names each recipient, each of whom the
 * resolver binds to the call's address. Undefined when it holds up. Whether the evidence is
 * required at all is the caller's decision (newEmailBoundary for an ordinary new email).
 */
export async function newEmailIntentProblem(
  turn: CompositionTurn,
  action: NewEmailAction,
  intent: unknown,
  recipients: { to: RecipientCandidates; cc: RecipientCandidates },
  now = new Date(),
): Promise<NewEmailIntentProblem | undefined> {
  const receipt = turn.confirmation;
  const evidence = intent as { action?: unknown; request?: unknown; to?: unknown; cc?: unknown } | null | undefined;
  const quote = evidence?.request;
  const ownerText = turn.userText ?? "";
  // The confirmation and words come from the owner grant. Downstream tools
  // still enforce their own send admission, including the own-turn requirement.
  if (!receipt || receipt.chatId !== config.ownerTelegramId || turn.modelCalled !== true ||
      evidence?.action !== action || typeof quote !== "string" || !quote.trim() || !ownerText.includes(quote)) return { kind: "unsupported" };
  const context = { ...receipt, ownerText, now, excludeClosedEmail: true };
  for (const role of ["to", "cc"] as const) {
    const mentions = role === "cc" ? evidence.cc ?? [] : evidence.to;
    const targets = recipients[role];
    if (!Array.isArray(mentions) || mentions.length !== targets.length) return { kind: "unsupported" };
    for (const [index, mention] of mentions.entries()) {
      if (typeof mention !== "string") return { kind: "unsupported" };
      if (!quote.includes(mention) || !namedInOwnWords(mention, quote)) return { kind: "not_in_excerpt", mention };
      checkExecution();
      const resolved = await waitForRead(resolvePersonFromFacts(mention, context));
      checkExecution();
      const actual = new Set(targets[index]);
      if (resolved.kind === "many") {
        // A send can keep an existing address-choice card, provided it offers
        // exactly the independently resolved choices and has selected nobody.
        if (actual.size === resolved.options.length && resolved.options.every(({ email }) => actual.has(email))) continue;
        return { kind: "ambiguous", mention };
      }
      if (resolved.kind !== "one" || actual.size !== 1 || !actual.has(resolved.mailbox.email)) return { kind: "mismatch" };
    }
  }
  return undefined;
}

/**
 * An ordinary new email (not a bound recreation of a discarded draft). The model supplies
 * meaning and source evidence; only the resolver can bind it to a mailbox. A recipient on the
 * most recent sent email needs that evidence, and evidence passed anyway must hold up.
 */
export async function newEmailBoundary(
  turn: CompositionTurn,
  action: NewEmailAction,
  intent: unknown,
  recipients: { to: RecipientCandidates; cc: RecipientCandidates },
  now = new Date(),
): Promise<string | undefined> {
  const receipt = turn.confirmation;
  if (!receipt || receipt.chatId !== config.ownerTelegramId) return;
  const closed = lastEmailReference(receipt.chatId, now);
  const previous = closed?.status === "sent" && repliedMessageForTurn(receipt.chatId, receipt.messageId) === undefined
    ? new Set(parseAddressList(closed.to ?? "").map(person => person.email)) : new Set<string>();
  const overlaps = [...recipients.to, ...recipients.cc].some(group => group.some(email => previous.has(email)));
  if (!overlaps && intent === undefined) return;

  const prefix = action === "draft" ? "Not drafted:" : "Not sent:";
  const denied = overlaps ? `${prefix} ${alreadySent}` : `${prefix} Ask for a current instruction for this email.`;
  const problem = await newEmailIntentProblem(turn, action, intent, recipients, now);
  switch (problem?.kind) {
    case undefined:
      return;
    case "unsupported":
      return denied;
    case "not_in_excerpt":
      // Still refused: a mention that is not in his excerpt is not evidence from him. The
      // reason stays an explicit terminal refusal, whatever the wording of the hint.
      return overlaps ? denied : noteEmailFailure(new EmailOperationError(
        `${denied} "${problem.mention}" is not in the excerpt of his current words, so it is not evidence from him. To recreate a discarded draft, pass recreate_discarded_draft instead of new_email_intent.`,
        "refused", {},
      ));
    case "ambiguous":
      return `${prefix} "${problem.mention}" matches more than one contact. Ask which address to use before continuing.`;
    case "mismatch":
      return `${prefix} The recipient does not match the current owner's instruction. Ask which address to use.`;
  }
}
