import { recordTap, reportTap, tapExecution } from "./outcome_records.js";
import { InlineKeyboard, type Api, type Context } from "grammy";
import { everyMs, type IntervalJob } from "./scheduler.js";
import { config } from "./config.js";
import {
  createAttachmentAlert,
  expireOldPendingAttachmentAlerts,
  getAttachmentAlert,
  transitionAttachmentAlert,
} from "./db.js";
import { ingestDocumentBytes } from "./documents.js";
import {
  attachmentAlertLabel,
  detectDocumentKind,
  looksLikeReviewAttachment,
} from "./document_types.js";
import { loadGoogleAccounts } from "./google/auth.js";
import { gmailClient } from "./google/mail.js";
import {
  collectAttachmentParts,
  downloadGmailAttachment,
  messageHeader,
  senderDisplay,
} from "./gmail_attachments.js";
import { isSelfEmail } from "./mom_logic.js";

const TIME_ZONE = "Asia/Kolkata";
// Only look at mail from the last 24 hours. Older mail that never got
// a Review/Ignore tap gets flipped to 'ignored' by the age sweep below.
const LOOKBACK = "in:inbox has:attachment newer_than:1d";
const AUTO_IGNORE_AFTER_HOURS = 48;

function alertKeyboard(alertId: number): InlineKeyboard {
  return new InlineKeyboard()
    .text("Review", `att:review:${alertId}`)
    .text("Ignore", `att:ignore:${alertId}`);
}

function fromEmail(fromHeader: string): string {
  const match = fromHeader.match(/<([^>]+)>/);
  return (match?.[1] ?? fromHeader).trim().toLowerCase();
}

export async function runAttachmentAlertScan(api: Api): Promise<number> {
  const accounts = await loadGoogleAccounts();
  const work = accounts.find((account) => account.id === "work");
  if (!work) {
    return 0;
  }
  // Age sweep first so old pending rows don't come back to haunt us.
  const expired = expireOldPendingAttachmentAlerts(AUTO_IGNORE_AFTER_HOURS);
  if (expired > 0) {
    console.log(
      `Attachment alerts: auto-ignored ${expired} row(s) older than ${AUTO_IGNORE_AFTER_HOURS}h.`,
    );
  }
  const gmail = gmailClient(work);
  const listed = await gmail.users.messages.list({
    userId: "me",
    q: LOOKBACK,
    maxResults: 25,
  });
  let sent = 0;
  for (const item of listed.data.messages ?? []) {
    if (!item.id) {
      continue;
    }
    const response = await gmail.users.messages.get({
      userId: "me",
      id: item.id,
      format: "full",
    });
    const message = response.data;
    const from = messageHeader(message, "From");
    if (isSelfEmail(fromEmail(from))) {
      continue;
    }
    const subject = messageHeader(message, "Subject");
    const sender = senderDisplay(from);
    const attachments = collectAttachmentParts(message.payload);
    for (const attachment of attachments) {
      if (
        !looksLikeReviewAttachment({
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          subject,
        })
      ) {
        continue;
      }
      const guessed = attachmentAlertLabel(
        detectDocumentKind(attachment.filename, subject),
        attachment.filename,
        subject,
      );
      // INSERT OR IGNORE is the sole gatekeeper. UNIQUE on
      // (google_account, message_id, file_name) catches duplicates even
      // when Gmail returns a different attachmentId for the same file
      // across scans. On a hit, createAttachmentAlert returns undefined;
      // we MUST continue without touching Telegram.
      const row = createAttachmentAlert({
        messageId: message.id!,
        googleAccount: "work",
        attachmentId: attachment.id,
        fileName: attachment.filename,
        mimeType: attachment.mimeType,
        sender,
        subject,
        guessedType: guessed,
      });
      if (!row) {
        console.log(
          "Skipping duplicate attachment alert for: " + attachment.filename,
        );
        continue;
      }
      const text = `${guessed} from ${sender}: ${attachment.filename}`;
      await api.sendMessage(config.ownerTelegramId, text, {
        reply_markup: alertKeyboard(row.id),
      });
      console.log(
        `Attachment alert ${row.id}: message_id=${message.id} type=${guessed}`,
      );
      sent += 1;
    }
  }
  return sent;
}

export async function handleAttachmentAlertCallback(
  ctx: Context,
  operation: "review" | "ignore",
  alertId: number,
): Promise<void> {
  const alert = getAttachmentAlert(alertId);
  if (!alert) {
    await ctx.answerCallbackQuery({
      text: "That alert is no longer available.",
      show_alert: true,
    });
    return;
  }
  const resource = `attachment_alert:${alertId}`;
  if (alert.status !== "pending") {
    recordTap(tapExecution(ctx, `attachment_${operation}`, resource, "unchanged"), { state: "unchanged", line: `Already ${alert.status}.` });
    await ctx.answerCallbackQuery(`Already ${alert.status}.`);
    return;
  }

  if (operation === "ignore") {
    await ctx.answerCallbackQuery();
    await reportTap(ctx, "attachment_ignore", transitionAttachmentAlert(alertId, "pending", "ignored")
      ? { state: "completed", line: `Ignored: ${alert.file_name}.`, resource }
      : { state: "unchanged", line: "Another tap already handled this attachment, so nothing changed.", resource });
    return;
  }

  await ctx.answerCallbackQuery("Reviewing…");
  try {
    const accounts = await loadGoogleAccounts();
    const work = accounts.find((account) => account.id === "work");
    if (!work) {
      throw new Error("Work Google account is not connected.");
    }
    const gmail = gmailClient(work);
    const response = await gmail.users.messages.get({
      userId: "me",
      id: alert.message_id,
      format: "full",
    });
    const attachments = collectAttachmentParts(response.data.payload);
    const chosen =
      attachments.find((item) => item.id === alert.attachment_id) ??
      attachments.find(
        (item) => item.filename.toLowerCase() === alert.file_name.toLowerCase(),
      );
    if (!chosen) {
      throw new Error("That attachment is no longer on the email.");
    }
    const bytes = await downloadGmailAttachment(
      { account: work, message: response.data },
      chosen,
    );
    const result = await ingestDocumentBytes({
      fileName: alert.file_name,
      mimeType: alert.mime_type,
      bytes,
      tag: "work",
      hint: alert.subject,
    });
    const reviewed = transitionAttachmentAlert(alertId, "pending", "reviewed");
    await reportTap(ctx, "attachment_review", reviewed
      ? { state: "completed", line: `Reviewed: ${alert.file_name}. Saved as document #${result.documentId}.`, resource }
      : { state: "completed", line: `Saved ${alert.file_name} as document #${result.documentId}. Another tap had already closed this alert.`, resource });
    const characters = Array.from(result.reply);
    const limit = 4000;
    for (let offset = 0; offset < characters.length; offset += limit) {
      await ctx.reply(characters.slice(offset, offset + limit).join(""));
    }
    console.log(
      `Attachment alert ${alertId}: reviewed document_id=${result.documentId}`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Attachment alert ${alertId}: review failed (${message})`);
    await reportTap(ctx, "attachment_review", { state: "failed", line: `Not reviewed: ${message}`, resource }, { keepButtons: true });
  }
}

export function registerAttachmentAlertScan(api: Api): IntervalJob {
  const task = everyMs(
    "attachment-alerts",
    10 * 60 * 1000,
    async () => {
      await runAttachmentAlertScan(api);
    },
    { runImmediately: true },
  );
  console.log(`Work attachment alerts every 10 minutes (${TIME_ZONE}).`);
  return task;
}
