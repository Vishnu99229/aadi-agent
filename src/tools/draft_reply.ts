import { sentEmailBoundary } from "../sent_email_reference.js";
import type { gmail_v1 } from "googleapis";
import type { LlmTool } from "../llm.js";
import {
  queueDraftApproval,
  sendCreatedDraftNow,
} from "../approvals.js";
import { parseGoogleAccountFilter } from "../google/auth.js";
import type { ToolTurn } from "./index.js";
import {
  createThreadReplyDraft,
  GmailMessageNotFoundError,
  resolveGmailMessage,
  signatureHtmlFor,
} from "../google/mail.js";
import { linkPublishedDraft } from "../action_context.js";
import { parseAddressList } from "../mail_helpers.js";
import { isSelfEmail } from "../mom_logic.js";
import { photoOnlyRecipients } from "../email_references.js";
import { composeGreeting, greetingField, headerIdentityNames, parseRecipientNameClaims, recipientNamesField, requestedGreetingField } from "../email_grounding.js";
import { emailProviderRead, EmailOperationError, noteEmailFailure, noteEmailNotice, noteEmailTarget } from "../email_outcomes.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "draft_reply",
  description:
    "Create a Gmail reply draft in the same thread and mailbox. Set send_immediately true only when Vishnu explicitly asked to send in this chat turn; that sends now with no approval card. If he asked to draft, omit send_immediately so sending needs Telegram approval.",
  inputSchema: {
    type: "object",
    properties: {
      email_id: {
        type: "string",
        description:
          "The Gmail message ID being replied to, usually obtained from search_emails.",
      },
      body: {
        type: "string",
        description:
          "The complete plain-text reply body, written as Vishnu. Do not add a sign-off or name; Gmail appends the signature.",
      },
      account: {
        type: "string",
        enum: ["personal", "work"],
        description:
          "Mailbox the original email is in. Use the account field from search_emails when present.",
      },
      to: {
        description:
          "Optional explicit recipients. One or more email addresses (strings) or RFC headers. Required when the original message's From is Vishnu himself (e.g. a thread Vishnu started); otherwise defaults to the original sender.",
        oneOf: [
          { type: "string" },
          { type: "array", items: { type: "string" } },
        ],
      },
      cc: {
        description:
          "Optional Cc recipients. One or more email addresses (strings) or RFC headers. Omit to send without any Cc.",
        oneOf: [
          { type: "string" },
          { type: "array", items: { type: "string" } },
        ],
      },
      send_immediately: {
        type: "boolean",
        description:
          "True only when Vishnu explicitly asked to send this reply in this chat turn. Omit or false when he asked to draft it first.",
      },
      recipient_names: recipientNamesField,
      greeting: {
        ...greetingField,
        description: `${greetingField.description} Always pass it (or "") rather than writing a greeting into body.`,
      },
      requested_greeting: requestedGreetingField,
    },
    required: ["email_id", "body"],
  },
};

function header(
  headers: gmail_v1.Schema$MessagePartHeader[] | undefined,
  name: string,
): string {
  return (
    headers?.find((item) => item.name?.toLowerCase() === name.toLowerCase())
      ?.value ?? ""
  );
}

function replySubject(subject: string): string {
  const normalized = subject.replace(/[\r\n]+/g, " ").trim() || "(no subject)";
  return /^re\s*:/i.test(normalized) ? normalized : `Re: ${normalized}`;
}

export function toAddressList(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

export function dropSelf(header: string): string {
  const kept = parseAddressList(header).filter(
    (item) => !isSelfEmail(item.email),
  );
  return kept
    .map((item) =>
      item.name && !item.name.includes("@") && item.name.toLowerCase() !== item.email
        ? `${item.name} <${item.email}>`
        : item.email,
    )
    .join(", ");
}

export async function handler(input: unknown, turn: ToolTurn): Promise<string> {
  const values = (input ?? {}) as {
    email_id?: unknown;
    body?: unknown;
    account?: unknown;
    to?: unknown;
    cc?: unknown;
    send_immediately?: unknown;
    recipient_names?: unknown;
    requested_greeting?: unknown;
    greeting?: unknown;
  };
  const closed = sentEmailBoundary(turn);
  if (closed) return closed;
  if (typeof values.email_id !== "string" || !values.email_id.trim()) {
    throw new Error("email_id must be a non-empty Gmail message ID.");
  }
  if (typeof values.body !== "string" || !values.body.trim()) {
    throw new Error("body must be a non-empty plain-text reply.");
  }

  const emailId = values.email_id.trim();
  const mailbox = parseGoogleAccountFilter(values.account);
  const { account, message: original } = await emailProviderRead(() => resolveGmailMessage(
    emailId, mailbox,
    "metadata",
    ["From", "To", "Cc", "Subject", "Message-ID", "References"],
  ).catch(error => {
    if (error instanceof GmailMessageNotFoundError) throw new EmailOperationError(
      "That message ID isn't in Gmail. Find the original email before drafting a reply.", "message_missing",
      { account: mailbox },
    );
    throw error;
  }), "I couldn't read the original email. No reply draft was created.", { account: mailbox, messageId: emailId });
  const headers = original.payload?.headers;
  const threadId = original.threadId;
  const from = header(headers, "From");
  const messageId = header(headers, "Message-ID");
  const senders = parseAddressList(from);

  if (!threadId || !from || !messageId) {
    throw new EmailOperationError(
      "The original email is missing threading or sender metadata.",
      "message_missing", { account: account.id, threadId: threadId ?? undefined },
    );
  }

  const explicitTo = toAddressList(values.to).join(", ");
  const explicitCc = toAddressList(values.cc).join(", ");
  const threadPeople = [from, header(headers, "To"), header(headers, "Cc")].flatMap(parseAddressList);
  if ((await photoOnlyRecipients(turn, [explicitTo, explicitCc].flatMap(parseAddressList), { threadPeople })).size > 0) {
    return "Not drafted: a photo address is available only for a new email with a Send card.";
  }
  const fromIsSelf = senders.every((item) =>
    isSelfEmail(item.email),
  );

  // Pick recipients: prefer the agent's explicit `to`; otherwise reply to the
  // original sender. If the original is Vishnu-to-Vishnu and the agent did
  // not supply `to`, there's no safe default — refuse rather than send to
  // self or let Gmail quietly address the owner.
  let to = dropSelf(explicitTo || from);
  if (!to && fromIsSelf) {
    throw new Error(
      "draft_reply: original From is the owner; agent must pass an explicit `to`.",
    );
  }
  if (!to) {
    throw new Error(
      "draft_reply: no external recipient after dropping self from the chosen To.",
    );
  }
  const cc = dropSelf(explicitCc);
  // The replied-to message's own headers name its people: records, not anyone's reading.
  const headerNames = headerIdentityNames([{ from, to: header(headers, "To"), cc: header(headers, "Cc") }]);
  const grounded = composeGreeting(typeof values.greeting === "string" ? values.greeting : undefined, values.body, {
    to: parseAddressList(to).map((box) => box.email),
    cc: parseAddressList(cc).map((box) => box.email),
    ownWords: turn.userText ?? "",
    claims: parseRecipientNameClaims(values.recipient_names),
    headerNames,
    ...(typeof values.requested_greeting === "string" ? { requestedGreeting: values.requested_greeting } : {}),
  }, "replace");
  if (!grounded.ok) throw new Error(grounded.refusal);
  const body = grounded.body;
  if (grounded.note) noteEmailNotice(grounded.note);

  const subject = replySubject(header(headers, "Subject"));
  const sendImmediately = values.send_immediately === true;
  noteEmailTarget("draft_reply", {
    account: account.id, to, cc, email_id: emailId, thread_id: threadId, subject,
    intent: "draft",
  });
  const signatureHtml = await emailProviderRead(() => signatureHtmlFor(account),
    "I couldn't read the mailbox signature. No reply draft was created.", { account: account.id, messageId: emailId, threadId, recipient: to });
  const { draftId } = await createThreadReplyDraft({
    account,
    threadId,
    to,
    cc: cc || undefined,
    subject,
    inReplyTo: messageId,
    references: header(headers, "References"),
    body,
    signatureHtml,
  });

  let cardNote = "";
  if (sendImmediately) {
    const sent = await sendCreatedDraftNow({
      draftId,
      googleAccount: account.id,
      target: { tool: "draft_reply", emailId },
      confirmation: turn.confirmation,
      ownTurn: turn.ownTurn === true,
      userText: turn.userText,
    });
    if (sent.ok) {
      return [`Sent to ${to}.`, sent.replacementNotice].filter(Boolean).join("\n");
    }
    if (sent.reason === "unconfirmed") {
      return noteEmailFailure(new EmailOperationError(sent.message, "write_unconfirmed", { draftId, account: account.id, recipient: to, threadId, messageId: emailId }));
    }
    if (sent.reason === "card") {
      cardNote = sent.message;
    }
  }

  let replacementNotice = "";
  await queueDraftApproval({
    draftId,
    threadId,
    to,
    cc: cc || undefined,
    subject,
    body,
    googleAccount: account.id,
    extraLines: cc ? [`Cc: ${cc}`] : undefined,
  }, { onReplaced: (notice) => { replacementNotice = notice; } });
  if (turn.confirmation) {
    linkPublishedDraft({
      chatId: turn.confirmation.chatId,
      draftId,
      to,
      cc,
      subject,
      body,
      account: account.id,
    });
  }

  return JSON.stringify({
    draft_id: draftId,
    account: account.id,
    tag: account.tag,
    to,
    cc: cc || null,
    ...(cardNote ? { not_sent: cardNote } : {}),
    ...(replacementNotice ? { replacement_notice: replacementNotice } : {}),
    ...(grounded.note ? { greeting: grounded.note } : {}),
  });
}
