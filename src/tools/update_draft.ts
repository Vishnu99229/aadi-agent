import type { LlmTool } from "../llm.js";
import { randomUUID } from "node:crypto";
import {
  draftChange,
  lockedScheduleForDraft,
  scheduleSyncNotice,
  syncBoundSchedules,
  syncDraftRecipient,
  tooLateText,
  type ScheduleSync,
} from "../action_context.js";
import { DRAFT_REPLACED, queueDraftApproval } from "../approvals.js";
import { noteDraftEditedThisTurn } from "./confirm_send_pending_draft.js";
import { accountBoundToDraft, emailDeliveryUnsettled, getPendingActionForDraft, latestDraftAction,
  recordedClosedEmail, setPendingActionThread, type GoogleAccountId,
} from "../db.js";
import {
  buildMimeMessage,
  GmailDraftNotFoundError,
  gmailClient,
  messageHeader as header,
  plainTextBody,
  resolveGmailDraft,
  signatureHtmlFor,
  stripSignature,
} from "../google/mail.js";
import { dropSelf, toAddressList } from "./draft_reply.js";
import { applyBodyEdits, revisableBody, type BodyEdit } from "../draft_body.js";
import type { ToolTurn } from "./index.js";
import { sameConversation } from "../subject_logic.js";
import { parseAddressList } from "../address_list.js";
import { composeGreeting, greetingField, greetingNames, parseRecipientNameClaims, recipientNamesField, requestedGreetingField, threadIdentityNames } from "../email_grounding.js";
import { photoOnlyRecipients } from "../email_references.js";
import {
  emailProviderRead, emailProviderWrite, EmailOperationError, noteEmailFailure, noteEmailNotice, noteEmailTarget,
  oneLine, outcomeRecipient, recordEmailOutcome,
} from "../email_outcomes.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "update_draft",
  description:
    "Revise an existing Gmail draft in place without sending it: replace its subject, To list, Cc list, plain-text body, or any combination. Pass every field his current message changes, and only those. His change is to the email, not to one field: when the subject states something he changes in the body (or the reverse), pass both, revised to agree. Every field you omit stays exactly as it is in Gmail. A revision is not a new email: keep its purpose and every fact in it (people, prices, quantities, dates, deadlines, product names, commitments, and whether something is confirmed or only proposed) unless he asked to change that now. The current Gmail body already carries every change that actually landed, including removals: keep them unless he reverses one in this message, and never restore wording from an earlier version. An earlier ask that was refused, withheld, cancelled or never written is not carried forward — only apply it if he repeats it now. To change part of the body, prefer body_edits with the smallest unique find passages from the current body so unrelated sentences stay byte-for-byte; use a whole body only when he asks to rewrite most of it. Code keeps every character outside those finds; the replace text is still yours to choose correctly. Refreshes the existing approval card and keeps the same draft id; the result's changed field lists what actually changed. If the draft belongs to a scheduled email, that email gets the same change; the result's scheduled_email field says what happened and must be passed on to Vishnu. Sending requires separate Telegram approval and is not available to this tool.",
  inputSchema: {
    type: "object",
    properties: {
      draft_id: {
        type: "string",
        description: "The Gmail draft ID returned by draft_reply or draft_new_email.",
      },
      subject: {
        type: "string",
        description: "Replacement subject. Pass it when his change alters something the subject states (for example a length or date he changed in the body), so subject and body agree; omit it to keep the current subject. A new subject alone does not change the body: omit body unless his change also affects it.",
      },
      to: {
        description:
          "Replacement To list: one or more email addresses or RFC headers. Replaces the whole To line. Omit to keep the current To.",
        oneOf: [
          { type: "string" },
          { type: "array", items: { type: "string" } },
        ],
      },
      body: {
        type: "string",
        description:
          "The complete replacement plain-text body, written as Vishnu, revised from the draft's whole current body: what read_draft returned, the active draft's body in context when it is marked complete, or the selected draft you were given. Pass that body's version as base_version. A partial preview is never the body: call read_draft first. A draft whose body read_draft cannot return whole (no body version) cannot have its body replaced here; only its subject, To or Cc can change. Omit body to keep the current body exactly, for example when only the subject, To or Cc change. When he asks for a shorter or differently worded body, cut or reword the current one: keep its purpose and every fact, and add no meeting, request, claim or commitment he did not ask for. Do not add a sign-off or name; Gmail appends the signature.",
      },
      body_edits: {
        type: "array",
        description:
          "A narrow change to the current body, instead of body: each item replaces one exact passage of the current body (find) with new text (replace, or an empty string to delete it). Everything outside those passages stays exactly as it is in Gmail. Use the smallest find that uniquely identifies what this message asks to change (a time, a duration, one sentence, one line) — do not select a whole paragraph when only one clause changes, and do not fold in other edits he asked for earlier unless he asks for them again now. Copy each find exactly from the current body; it must appear there once. Pass that body's version as base_version. Use body instead only when he asks to rewrite most of it.",
        items: {
          type: "object",
          properties: {
            find: { type: "string", description: "An exact passage of the current body, copied as it is." },
            replace: { type: "string", description: "Its replacement text; an empty string deletes the passage." },
          },
          required: ["find", "replace"],
        },
      },
      base_version: {
        type: "string",
        description:
          "Required with body or body_edits: the body version of the body you revised from, exactly as read_draft, the active draft record (body_version) or the selected draft gave it. The body is replaced only if Gmail still holds that version; if the draft changed since, nothing is written and you must read it again.",
      },
      cc: {
        description:
          "Replacement Cc list: one or more email addresses or RFC headers. Replaces the whole Cc line, so include any current Cc addresses (from read_draft) you want to keep. Pass an empty list to remove all Cc. Omit to keep the current Cc.",
        oneOf: [
          { type: "string" },
          { type: "array", items: { type: "string" } },
        ],
      },
      recipient_names: {
        ...recipientNamesField,
        description: `${recipientNamesField.description} Needed when To or Cc change and the greeting names someone, or when the greeting line itself changes to a new name.`,
      },
      requested_greeting: requestedGreetingField,
      greeting: {
        ...greetingField,
        description: `${greetingField.description} Only together with body, which is then the body without its greeting. Omit both to keep the greeting as it is.`,
      },
    },
    required: ["draft_id"],
  },
};

function bodyEditsFrom(value: unknown): BodyEdit[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) throw new Error("body_edits must be a non-empty list of {find, replace}.");
  return value.map((item) => {
    const edit = item as { find?: unknown; replace?: unknown } | null;
    if (typeof edit?.find !== "string" || !edit.find.trim() || typeof edit.replace !== "string") {
      throw new Error("Each body_edits item needs a non-empty find (an exact passage of the current body) and a replace string.");
    }
    return { find: edit.find, replace: edit.replace };
  });
}

function safeHeader(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function unavailableDraft(draftId: string, account: GoogleAccountId): string | undefined {
  const linked = { account, draftId };
  const locked = lockedScheduleForDraft(draftId, account);
  const closed = recordedClosedEmail(linked);
  if (locked) return noteEmailFailure(new EmailOperationError(tooLateText(locked),
    locked.sent ? "draft_closed" : "write_unconfirmed", linked));
  if (closed?.status === "superseded") return DRAFT_REPLACED;
  if (closed?.status === "sent" || closed?.status === "discarded") {
    return noteEmailFailure(new EmailOperationError(
      closed.status === "sent" ? "That draft was already sent. Use its thread for a new reply." : "That draft was discarded.",
      "draft_closed", linked,
    ));
  }
  if (emailDeliveryUnsettled(linked)) return noteEmailFailure(
    new EmailOperationError("Delivery for this draft is unconfirmed. Check Sent mail before changing it.", "write_unconfirmed", linked),
  );
  return undefined;
}

type DraftField = "To" | "Cc" | "subject" | "body";

function addressSet(header: string): string {
  return [...new Set(parseAddressList(header).map(({ email }) => email))].sort().join(",");
}

/** Which fields a write actually changed, compared field by field with what Gmail held. */
export function changedFields(
  before: { to: string; cc: string; subject: string; body: string },
  after: { to: string; cc: string; subject: string; body: string },
): DraftField[] {
  const changed: DraftField[] = [];
  if (addressSet(before.to) !== addressSet(after.to)) changed.push("To");
  if (addressSet(before.cc) !== addressSet(after.cc)) changed.push("Cc");
  if (safeHeader(before.subject) !== safeHeader(after.subject)) changed.push("subject");
  if (before.body.trim() !== after.body.trim()) changed.push("body");
  return changed;
}

export async function handler(input: unknown, turn?: ToolTurn): Promise<string> {
  const values = (input ?? {}) as {
    draft_id?: unknown;
    body?: unknown;
    cc?: unknown;
    to?: unknown;
    subject?: unknown;
    base_version?: unknown;
    body_edits?: unknown;
    recipient_names?: unknown;
    requested_greeting?: unknown;
    greeting?: unknown;
  };
  if (typeof values.draft_id !== "string" || !values.draft_id.trim()) {
    throw new Error("draft_id must be a non-empty Gmail draft ID.");
  }
  if (
    values.body !== undefined &&
    (typeof values.body !== "string" || !values.body.trim())
  ) {
    throw new Error("body must be a non-empty plain-text reply when given.");
  }
  const bodyEdits = bodyEditsFrom(values.body_edits);
  if (bodyEdits && values.body !== undefined) {
    throw new Error("Pass body or body_edits, not both.");
  }
  const greeting = typeof values.greeting === "string" ? values.greeting : undefined;
  if (greeting !== undefined && typeof values.body !== "string") {
    throw new Error("Pass greeting together with body (the body without its greeting).");
  }
  if (
    values.body === undefined &&
    bodyEdits === undefined &&
    values.cc === undefined &&
    values.to === undefined &&
    (typeof values.subject !== "string" || !values.subject.trim())
  ) {
    throw new Error("Pass body, to, cc, subject, or a combination.");
  }

  const changedRecipients = [...toAddressList(values.to), ...toAddressList(values.cc)].flatMap(parseAddressList);
  if ((await photoOnlyRecipients(turn ?? {}, changedRecipients)).size > 0) {
    return "Not updated: a photo address is available only for a new email with a Send card.";
  }
  const draftId = values.draft_id.trim();
  if (latestDraftAction(draftId)?.status === "superseded") return DRAFT_REPLACED;
  const hintedAccount = latestDraftAction(draftId)?.google_account ?? accountBoundToDraft(draftId);
  // The email this draft was scheduled as may already be going out, or gone. Its history
  // stays as sent: say so before reading or changing the draft.
  if (hintedAccount) {
    const unavailable = unavailableDraft(draftId, hintedAccount);
    if (unavailable) return unavailable;
  }
  const { account, draft: existing } = await emailProviderRead(
    () => resolveGmailDraft(draftId, hintedAccount).catch(error => {
      if (error instanceof GmailDraftNotFoundError) throw new EmailOperationError(
        "That draft is missing from Gmail. No edit was attempted.", "draft_missing", { draftId, account: hintedAccount },
      );
      throw error;
    }), "I couldn't read the Gmail draft. No edit was attempted.", { draftId, account: hintedAccount },
  );
  const unavailable = unavailableDraft(draftId, account.id);
  if (unavailable) return unavailable;
  const gmail = gmailClient(account);
  const message = existing.message;
  const headers = message?.payload?.headers;
  const threadId = message?.threadId;

  const to =
    values.to === undefined
      ? header(headers, "To")
      : dropSelf(toAddressList(values.to).join(", "));
  const subject = typeof values.subject === "string" && values.subject.trim()
    ? safeHeader(values.subject)
    : header(headers, "Subject");
  if (!message || !threadId || !to) {
    throw new Error("The Gmail draft is missing its recipient metadata.");
  }

  const current = stripSignature(plainTextBody(message.payload ?? {}).trim());
  // Narrow edits apply to the body Gmail holds now. A failure is reported after the version
  // check below, and nothing is written.
  const applied = bodyEdits ? applyBodyEdits(current.body, bodyEdits) : undefined;
  const edited = applied?.ok && !applied.body.trim()
    ? { ok: false as const, message: "Those edits would leave the body empty, so nothing was changed." }
    : applied;
  const content =
    typeof values.body === "string"
      ? stripSignature(values.body).body
      : edited?.ok ? edited.body : current.body;
  if (!content.trim()) {
    throw new Error("The draft has no plain-text body to keep; pass body.");
  }
  const cc =
    values.cc === undefined
      ? header(headers, "Cc")
      : dropSelf(toAddressList(values.cc).join(", "));
  // The greeting is checked only when what it depends on changes: the recipients, or the
  // greeting itself. A greeting he or an earlier check settled stays as it is through
  // unrelated edits, and code never rewrites it here: an unverified one is refused (below,
  // once the write target is recorded). Only then is the reply's thread read, in this
  // draft's own mailbox, for the names its headers give these exact addresses.
  const firstLine = (text: string) => text.split(/\r?\n/).find((line) => line.trim())?.trim() ?? "";
  const recipientsChanged = addressSet(header(headers, "To")) !== addressSet(to) || addressSet(header(headers, "Cc")) !== addressSet(cc);
  let body = content;
  let greetingRefused: string | undefined;
  if (greeting !== undefined || recipientsChanged || firstLine(content) !== firstLine(current.body)) {
    let headerNames: Map<string, string[]> | undefined;
    if (header(headers, "In-Reply-To")) {
      try {
        headerNames = await threadIdentityNames(gmail, threadId);
      } catch (error) {
        console.log(`update_draft: thread names unavailable (${error instanceof Error ? error.name : "UnknownError"})`);
      }
    }
    const composed = composeGreeting(greeting, content, {
      to: parseAddressList(to).map((box) => box.email),
      cc: parseAddressList(cc).map((box) => box.email),
      ownWords: turn?.userText ?? "",
      claims: parseRecipientNameClaims(values.recipient_names),
      ...(headerNames ? { headerNames } : {}),
      keptNames: recipientsChanged ? [] : greetingNames(current.body),
      ...(typeof values.requested_greeting === "string" ? { requestedGreeting: values.requested_greeting } : {}),
    }, "refuse");
    if (composed.ok) body = composed.body;
    else greetingRefused = composed.refusal;
  }
  const bcc = header(headers, "Bcc");

  // A reply whose subject he changes can't stay in its thread: Gmail keeps a reply there
  // only while the subject matches. It becomes a new conversation, with no thread id and
  // no reply headers, and the card says so.
  const replying = Boolean(header(headers, "In-Reply-To"));
  const leavesThread =
    replying &&
    typeof values.subject === "string" &&
    values.subject.trim() !== "" &&
    !sameConversation(subject, header(headers, "Subject"));

  // Keep the signature only on drafts Aadi signed; scheduling drafts stay
  // plain text.
  const raw = buildMimeMessage(
    [
      ["To", to],
      ["Cc", cc],
      ["Bcc", bcc],
      ["Subject", subject],
      ["In-Reply-To", leavesThread ? "" : header(headers, "In-Reply-To")],
      ["References", leavesThread ? "" : header(headers, "References")],
    ],
    body,
    current.signed ? await emailProviderRead(() => signatureHtmlFor(account),
      "I couldn't read the mailbox signature. No edit was attempted.", { draftId, account: account.id, recipient: to }) : "",
  );
  const beforeWrite = unavailableDraft(draftId, account.id);
  if (beforeWrite) return beforeWrite;
  const writeThreadId = leavesThread ? null : threadId;
  noteEmailTarget("update_draft", {
    account: account.id, draft_id: draftId, thread_id: writeThreadId, to, cc, bcc, subject,
  });
  // A replacement body is only as whole and as current as the body it was revised from.
  // Two separate requirements, both checked after the write target is recorded and before
  // anything is written:
  // 1. Length, for every body replacement whoever asks: the body Gmail holds must be within
  //    COMPLETE_BODY_LIMIT, the most any path shows or revises whole. A body version does not
  //    lift this: it proves a copy was whole and current, not that a longer body can be
  //    written back whole. Subject, To and Cc changes carry no body and are not affected.
  // 2. Version: a model-written body, and any body that carries a version, is written only
  //    if that version is the one Gmail holds now. Code hands a version out only beside a
  //    whole body, and it names this mailbox, this draft and that exact text: never a partial
  //    view, another draft or mailbox, or a copy older than his own edits in Gmail.
  const baseVersion = typeof values.base_version === "string" && values.base_version.trim()
    ? values.base_version.trim()
    : undefined;
  if (typeof values.body === "string" || bodyEdits) {
    const source = revisableBody(account.id, draftId, current.body);
    const evidence = { draftId, account: account.id, recipient: to };
    if (!source.whole) {
      throw new EmailOperationError(
        "This draft is too long for me to rewrite in chat without losing part of it, so its body was not changed. I can still change its subject or recipients; edit the body in Gmail.",
        "refused", evidence,
      );
    }
    if ((turn?.modelCalled || baseVersion !== undefined || bodyEdits) && baseVersion !== source.version) {
      throw new EmailOperationError(
        baseVersion === undefined
          ? "I hadn't read this whole draft yet, so its body was not changed."
          : "The draft changed since I read it, so its body was not changed.",
        "body_not_read", evidence,
      );
    }
    if (edited && !edited.ok) throw new EmailOperationError(edited.message, "body_not_read", evidence);
  }
  if (greetingRefused) throw new EmailOperationError(greetingRefused, "refused", { draftId, account: account.id, recipient: to });
  const result = await emailProviderWrite(() => gmail.users.drafts.update({
    userId: "me",
    id: draftId,
    requestBody: {
      id: draftId,
      message: {
        ...(writeThreadId ? { threadId: writeThreadId } : {}),
        raw: Buffer.from(raw, "utf8").toString("base64url"),
      },
    },
  }, { retry: false }), {
    rejected: "Gmail rejected the draft edit. Read the draft to check its current wording.",
    unconfirmed: "Gmail didn't confirm the edit. Read the draft to see what was saved before making another change.",
    evidence: { draftId, account: account.id, recipient: to, threadId },
  });

  const savedDraftId = result.data.id ?? draftId;
  const changed = changedFields(
    { to: header(headers, "To"), cc: header(headers, "Cc"), subject: header(headers, "Subject"), body: current.body },
    { to, cc, subject, body },
  );
  recordEmailOutcome(`draft:update:${account.id}:${savedDraftId}:${randomUUID()}`,
    `Updated the draft to ${outcomeRecipient(to)} on '${oneLine(subject)}'${changed.length > 0 ? ` (${changed.join(", ")} changed)` : " (nothing in it changed)"}.`,
    { draftId: savedDraftId, account: account.id, event: "updated" });
  const draftThread = leavesThread ? result.data.message?.threadId ?? threadId : threadId;
  if (leavesThread) {
    // Gmail now has it as a new conversation (no thread, no reply headers): from this
    // moment its card is a new email too, so the delivery check doesn't want reply headers.
    const card = getPendingActionForDraft(savedDraftId);
    if (card) {
      setPendingActionThread(card.id, null);
    }
  }
  const conversationNote = leavesThread
    ? "New subject: this will go out as a new conversation, not as a reply in the original thread."
    : "";
  // The scheduled email this draft belongs to gets the same recipients, subject and body,
  // whether the edit came from chat, an Edit tap, or a contextual rewrite.
  let sync: ScheduleSync = { kind: "none" };
  if (
    values.to !== undefined ||
    values.cc !== undefined ||
    typeof values.body === "string" ||
    bodyEdits !== undefined ||
    typeof values.subject === "string"
  ) {
    const fields = {
      to: safeHeader(to),
      cc: values.cc === undefined ? undefined : safeHeader(cc),
      subject: safeHeader(subject),
      body: typeof values.body === "string" || bodyEdits ? body : undefined,
    };
    sync = turn?.confirmation
      ? syncDraftRecipient({ chatId: turn.confirmation.chatId, draftId: savedDraftId, ...fields, account: account.id })
      : syncBoundSchedules(savedDraftId, account.id, draftChange(fields));
  }
  const scheduleNote =
    sync.kind === "synced" ? "The scheduled email was updated to match this draft." : scheduleSyncNotice(sync);
  noteEmailNotice(scheduleNote);
  noteEmailNotice(conversationNote);
  await queueDraftApproval({
    draftId: savedDraftId,
    threadId: draftThread,
    to: safeHeader(to),
    cc: cc ? safeHeader(cc) : undefined,
    subject: safeHeader(subject),
    body,
    googleAccount: account.id,
    extraLines: [
      ...(cc ? [`Cc: ${safeHeader(cc)}`] : []),
      ...(conversationNote ? [conversationNote] : []),
      ...(scheduleNote ? [scheduleNote] : []),
    ],
  });
  // His own edit this turn: a "send it" in the same message may now confirm this draft.
  noteDraftEditedThisTurn(turn?.confirmation, savedDraftId);

  return JSON.stringify({
    draft_id: savedDraftId,
    account: account.id,
    tag: account.tag,
    to: safeHeader(to),
    cc: cc ? safeHeader(cc) : null,
    subject: safeHeader(subject),
    changed,
    ...(leavesThread ? { new_conversation: conversationNote } : {}),
    ...(sync.kind === "none" ? {} : { schedule: sync.kind, scheduled_email: scheduleNote }),
  });
}
