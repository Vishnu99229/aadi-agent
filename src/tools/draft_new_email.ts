import { newEmailBoundary, newEmailIntentField, newEmailIntentProblem, sentEmailBoundary } from "../sent_email_reference.js";
import { recreateDiscardedDraftField, recreationBoundary, recreationCallText, recreationEvidenceRefusal, type BoundRecreation } from "../draft_recreation.js";
import type { LlmTool } from "../llm.js";
import {
  queueDraftApproval,
  sendCreatedDraftNow,
} from "../approvals.js";
import { decodedAccounts } from "../accounts.js";
import {
  formatMailboxList,
  splitDraftRecipients,
} from "../draft_recipients.js";
import { parseAddressList } from "../address_list.js";
import { getGoogleAccount } from "../google/auth.js";
import { createNewEmailDraft, signatureHtmlFor, signaturePlainText } from "../google/mail.js";
import { linkPublishedDraft } from "../action_context.js";
import { photoRecipientForNewEmail } from "../email_references.js";
import { dropSelf, toAddressList } from "./draft_reply.js";
import type { ToolTurn } from "./index.js";
import { emailProviderRead, EmailOperationError, noteEmailFailure, noteEmailNotice, noteEmailTarget } from "../email_outcomes.js";
import { composeGreeting, greetingField, parseRecipientNameClaims, recipientNamesField, requestedGreetingField } from "../email_grounding.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "draft_new_email",
  description:
    "Create a new standalone Gmail draft (not a reply to any thread). Set send_immediately true only when Vishnu explicitly asked to send in this chat turn; that sends now with no approval card. If he asked to draft, omit send_immediately so he gets Send / Edit / Discard. Default recipients: external (non-epicode.in) in To, epicode.in colleagues in Cc. If more than one external company is present, put the prospect (matched account or the person Vishnu named) in To and other externals in Cc. Pass cc yourself when you already split them; otherwise the tool splits a mixed To list using the subject as the hint. To recreate a draft he discarded, pass recreate_discarded_draft: the new draft always waits for his Send tap. Every call is a separate new draft with its own card: it never replaces, changes or closes another draft, even one to the same people. To change an existing draft (one created earlier in this turn included), call update_draft on its draft_id instead. Replace an earlier draft only when he asks for that: create this one, then discard that one with discard_pending_draft by its draft_id.",
  inputSchema: {
    type: "object",
    properties: {
      new_email_intent: newEmailIntentField,
      recreate_discarded_draft: recreateDiscardedDraftField,
      photo_address: { type: "string", description: "Exact photo address from this turn, if used. Also pass it as the sole To address." },
      to: {
        type: "string",
        description:
          "Recipient email address(es), comma-separated. Use addresses Vishnu gave or that you found in his mail; never guess one. A name is not an address: for a person he named, find the address first (resolve_contact or search_emails) and ask him if that finds none or several.",
      },
      cc: {
        description:
          "Optional Cc list. One or more email addresses or RFC headers. When omitted, mixed To addresses are split using the default To/Cc rule.",
        oneOf: [
          { type: "string" },
          { type: "array", items: { type: "string" } },
        ],
      },
      subject: {
        type: "string",
        description: "Subject line.",
      },
      body: {
        type: "string",
        description:
          "The complete plain-text body, written as Vishnu. Do not add a sign-off or name; Gmail appends the signature.",
      },
      account: {
        type: "string",
        enum: ["work", "personal"],
        description:
          "Mailbox to send from. Defaults to work (Epicode); use personal for a personal email.",
      },
      send_immediately: {
        type: "boolean",
        description:
          "True only when Vishnu explicitly asked to send this email in this chat turn (for example 'send an email to X' or 'email X saying Y'). Omit or false when he asked to draft it first.",
      },
      recipient_names: recipientNamesField,
      greeting: {
        ...greetingField,
        description: `${greetingField.description} Always pass it (or "") rather than writing a greeting into body. A recreation (recreate_discarded_draft) splits the card's text the same way: its greeting line here ("" when it has none), the rest of its body in body. The new draft is the card's text exactly, greeting included.`,
      },
      requested_greeting: requestedGreetingField,
    },
    required: ["to", "subject", "body"],
  },
};

export async function handler(input: unknown, turn: ToolTurn): Promise<string> {
  const values = (input ?? {}) as {
    to?: unknown;
    cc?: unknown;
    subject?: unknown;
    body?: unknown;
    account?: unknown;
    send_immediately?: unknown;
    photo_address?: unknown;
    new_email_intent?: unknown;
    recreate_discarded_draft?: unknown;
    recipient_names?: unknown;
    requested_greeting?: unknown;
    greeting?: unknown;
  };
  const closed = sentEmailBoundary(turn);
  if (closed) return closed;
  if (typeof values.to !== "string" || !values.to.trim()) {
    throw new Error("to must be a non-empty email address.");
  }
  const selectedTo = values.to.trim();
  const copyHeaders = toAddressList(values.cc);
  // A recreation is bound to the discarded card it names before anything else runs. It is
  // a draft whatever else the call asks for: it never sends.
  let recreation: BoundRecreation | undefined;
  if (values.recreate_discarded_draft !== undefined) {
    const bound = recreationBoundary(turn, values.recreate_discarded_draft, {
      to: selectedTo, cc: values.cc === undefined ? undefined : copyHeaders,
      subject: values.subject,
      body: recreationCallText(values.greeting, values.body),
      account: values.account === "personal" ? "personal" : "work",
    });
    if ("refused" in bound) return bound.refused;
    recreation = bound.bound;
  }
  const recipients = {
    to: parseAddressList(selectedTo).map(({ email }) => [email]),
    cc: copyHeaders.flatMap(parseAddressList).map(({ email }) => [email]),
  };
  if (recreation) {
    // Two authorization paths, kept apart. A bound recreation is authorized by his whole
    // current message and identified by the card he was shown, so it needs no new_email_intent
    // and the sent-email recipient rule does not apply to it. Evidence passed anyway must hold
    // up on its own (always as a draft): conflicting or invented evidence stops it, terminally.
    if (values.new_email_intent !== undefined) {
      const problem = await newEmailIntentProblem(turn, "draft", values.new_email_intent, recipients);
      if (problem) return recreationEvidenceRefusal(problem, { account: recreation.card.account, to: selectedTo });
    }
  } else {
    const composition = await newEmailBoundary(turn, values.send_immediately === true ? "send" : "draft", values.new_email_intent, recipients);
    if (composition) return composition;
  }
  const photo = await photoRecipientForNewEmail(
    turn, parseAddressList(selectedTo), copyHeaders.flatMap(parseAddressList), values.photo_address,
  );
  if (photo.error) return `Not drafted: ${photo.error}`;
  if (typeof values.subject !== "string" || !values.subject.trim()) {
    throw new Error("subject must be a non-empty string.");
  }
  if (typeof values.body !== "string" || !values.body.trim()) {
    throw new Error("body must be a non-empty plain-text email.");
  }
  if (parseAddressList(selectedTo).length === 0) {
    throw new Error(
      "to has no email address. Find the address with search_emails or ask Vishnu.",
    );
  }

  // A bound recreation uses the card's own recipients, subject and body: what he was shown.
  const subject = recreation ? recreation.card.subject.trim() : values.subject.trim();
  let body = recreation ? recreation.card.body : values.body;
  let toHeader = dropSelf(recreation ? recreation.card.to : selectedTo);
  let ccHeader = "";
  if (recreation) {
    ccHeader = recreation.card.cc ? dropSelf(recreation.card.cc) : "";
  } else if (values.cc !== undefined) {
    ccHeader = dropSelf(toAddressList(values.cc).join(", "));
  } else if (!photo.recipient) {
    const split = splitDraftRecipients(
      parseAddressList(toHeader),
      `${subject}\n${body}`,
      decodedAccounts(),
    );
    toHeader = formatMailboxList(split.to);
    ccHeader = formatMailboxList(split.cc);
  }
  if (!toHeader) {
    throw new Error("to has no remaining recipient after dropping Vishnu's own addresses.");
  }
  // A recreation is the card he was shown, exactly; any other new email greets only
  // recipients verified for these addresses.
  let greetingNote = "";
  if (!recreation) {
    const grounded = composeGreeting(typeof values.greeting === "string" ? values.greeting : undefined, body, {
      to: parseAddressList(toHeader).map((box) => box.email),
      cc: parseAddressList(ccHeader).map((box) => box.email),
      ownWords: turn.userText ?? "",
      claims: parseRecipientNameClaims(values.recipient_names),
      ...(typeof values.requested_greeting === "string" ? { requestedGreeting: values.requested_greeting } : {}),
    }, "replace");
    if (!grounded.ok) throw new Error(grounded.refusal);
    body = grounded.body;
    greetingNote = grounded.note ?? "";
    noteEmailNotice(greetingNote);
  }

  const mailbox = values.account === "personal" ? "personal" : "work";
  const sendImmediately = values.send_immediately === true && !photo.recipient && !recreation;
  const { account, signatureHtml } = await emailProviderRead(
    async () => {
      const account = await getGoogleAccount(mailbox);
      noteEmailTarget("draft_new_email", {
        account: account.id, to: toHeader, cc: ccHeader, subject,
        thread_id: null, intent: "draft",
      });
      return { account, signatureHtml: await signatureHtmlFor(account) };
    }, "I couldn't read the mailbox settings. No draft write was attempted.", { account: mailbox, recipient: toHeader },
  );
  const { draftId } = await createNewEmailDraft({
    account,
    to: [toHeader],
    cc: ccHeader ? [ccHeader] : undefined,
    subject,
    body,
    signatureHtml,
  });

  let cardNote = "";
  const signature = signaturePlainText(signatureHtml);
  if (sendImmediately) {
    const sent = await sendCreatedDraftNow({
      draftId,
      googleAccount: account.id,
      target: { tool: "draft_new_email" },
      confirmation: turn.confirmation,
      ownTurn: turn.ownTurn === true,
      userText: turn.userText,
    });
    if (!sent.ok && sent.reason === "card") {
      cardNote = sent.message;
    }
    if (sent.ok) {
      return `Sent to ${toHeader}.`;
    }
    if (sent.reason === "unconfirmed") {
      return noteEmailFailure(new EmailOperationError(sent.message, "write_unconfirmed", { draftId, account: account.id, recipient: toHeader }));
    }
  }

  await queueDraftApproval({
    draftId,
    threadId: null,
    to: toHeader,
    cc: ccHeader || undefined,
    subject,
    body,
    googleAccount: account.id,
    ...(signature ? { signature } : {}),
  });
  if (turn.confirmation) {
    linkPublishedDraft({
      chatId: turn.confirmation.chatId,
      draftId,
      to: toHeader,
      cc: ccHeader,
      subject,
      body,
      account: account.id,
    });
  }

  return [
    `${cardNote ? `${cardNote} ` : ""}Draft created for ${toHeader} (${account.tag}). Waiting for your Send tap. draft_id: ${draftId}`,
    recreation
      ? `Recreated from discarded draft ${recreation.draftId} as a new draft with its own Send card. The discarded draft and its approval stay closed.${values.send_immediately === true ? " It was not sent: a recreated draft always waits for his Send tap." : ""}`
      : "",
    greetingNote,
  ].filter(Boolean).join("\n");
}
