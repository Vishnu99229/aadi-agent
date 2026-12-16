import { cardsAwaitingApproval } from "../approvals.js";
import { config } from "../config.js";
import { db, listOpenScheduledSends, listSendingScheduledSends, unconfirmedDraftDelivery } from "../db.js";
import { currentEmailTurn, oneLine, RECORDS_VIEW_LIMIT, scheduleResultLine, showOwnerView } from "../email_outcomes.js";
import { accountsForFilter, type GoogleAccountId } from "../google/auth.js";
import { gmailClient } from "../google/mail.js";
import type { LlmTool } from "../llm.js";
import { completed, declined, failedAction } from "../receipt.js";
import type { ToolTurn } from "./index.js";

const views = ["approval_drafts", "gmail_drafts", "pending_approvals", "scheduled_emails", "completed_actions", "sent_emails", "unresolved_writes"] as const;
type Query = { view: typeof views[number]; account?: GoogleAccountId };
type Snapshot = { lines: string[]; failed?: boolean; partial?: boolean };

export const definition: LlmTool = {
  type: "function",
  name: "query_state",
  description: "Report actual email records. Pending drafts = approval_drafts. gmail_drafts lists live Gmail IDs. pending_approvals includes event cards, sequence proposals and held schedules. completed_actions and sent_emails show recent recorded effects.",
  inputSchema: {
    type: "object",
    properties: { view: { type: "string", enum: [...views] }, account: { type: "string", enum: ["work", "personal"] } },
    required: ["view"],
    additionalProperties: false,
  },
};

const limit = 20;
function page(title: string, items: string[]): string {
  const count = items.length > limit ? `first ${limit} of ${items.length}` : String(items.length);
  return [`${title} (${count})`, ...items.slice(0, limit).map(s => `• ${oneLine(s)}`)].join("\n");
}

function approvals(query: Query): Snapshot {
  const cards = cardsAwaitingApproval().filter(card => !query.account || card.google_account === query.account);
  const lines = [page("Drafts awaiting your approval in Aadi", cards
    .filter(c => c.type === "send_draft")
    .map(c => {
      const uncertain = c.draft_id && unconfirmedDraftDelivery(c.draft_id, c.google_account);
      return `${c.google_account} · ${c.to_header || "Recipient unavailable"} · ${c.subject || "(no subject)"}` +
        (uncertain ? " · Send unconfirmed. Do not resend." : "");
    }))];
  if (query.view === "pending_approvals") {
    if (query.account !== "personal") {
      const proposals = db.prepare(`SELECT prospect_email, subject FROM sales_sequences
        WHERE status='proposed' AND card_message_id IS NOT NULL ORDER BY id DESC`).all() as
        Array<{ prospect_email: string; subject: string }>;
      lines.push(page("Work follow-ups awaiting Start", proposals.map(p => `${p.prospect_email} · ${p.subject}`)));
    }
    lines.push(page("Event cards awaiting approval", cards.filter(c => c.type === "create_event")
      .map(c => `${c.event_title} · ${c.event_start}`)));
  }
  return { lines };
}

function schedules(query: Query): string {
  const heldOnly = query.view === "pending_approvals";
  const rows = [...listOpenScheduledSends(), ...(heldOnly ? [] : listSendingScheduledSends())]
    .filter(row => !heldOnly || row.status === "held")
    .filter(row => !query.account || JSON.parse(row.request).account === query.account);
  return page(heldOnly ? "Schedules awaiting confirmation" : "Open email schedules", rows.map(scheduleResultLine));
}

async function gmailDrafts(account?: GoogleAccountId): Promise<Snapshot> {
  const accounts = await accountsForFilter(account);
  if (!accounts.length) throw new Error("No mailbox available");
  const lines: string[] = [];
  let errors = 0;
  for (const mailbox of accounts) {
    const ids: string[] = [];
    try {
      // The listing API returns IDs, not headers. No per-draft fetches.
      let token: string | undefined;
      const seen = new Set<string>();
      do {
        const result = await gmailClient(mailbox).users.drafts.list({
          userId: "me", maxResults: limit + 1, pageToken: token, fields: "drafts(id),nextPageToken",
        });
        for (const draft of result.data.drafts ?? []) {
          if (!draft.id) throw new Error("Missing draft identity");
          ids.push(draft.id);
        }
        token = result.data.nextPageToken ?? undefined;
        if (token && seen.has(token)) throw new Error("Incomplete Gmail listing");
        if (token) seen.add(token);
      } while (token && ids.length <= limit);
      const count = ids.length > limit ? `first ${limit}, more available` : String(ids.length);
      lines.push([`Gmail drafts · ${mailbox.label} (${count})`, ...ids.slice(0, limit).map(id => `• ${id}`)].join("\n"));
    } catch {
      errors++;
      lines.push(`I couldn't check Gmail drafts in ${mailbox.label}.`);
    }
  }
  return { lines, failed: errors === accounts.length, partial: errors > 0 && errors < accounts.length };
}

// Unresolved rows include in-flight attempts. Never infer a failed write
// from a missing success row, and never submit a second write to check.
function unresolved(query: Query): Snapshot {
  const rows = db.prepare(`
    WITH attempts(account, action, target, observed) AS (
      SELECT account, CASE operation WHEN 'created' THEN 'draft creation' ELSE 'draft update' END, draft_id, observed_at FROM draft_write_evidence WHERE status IN ('pending','uncertain')
      UNION ALL SELECT account, 'draft send', draft_id, attempted_at FROM unconfirmed_draft_deliveries
      UNION ALL SELECT account, 'draft deletion', draft_id, created_at FROM draft_discard_evidence WHERE gmail_delete='uncertain'
      UNION ALL SELECT account, 'email command', to_header, created_at FROM command_sends
        WHERE status IN ('sending','unconfirmed') AND to_header IS NOT NULL
      UNION ALL SELECT json_extract(request,'$.account'), 'scheduled send', item_text, claimed_at FROM scheduled_sends
        WHERE status='sending' OR (status='failed' AND claimed_at IS NOT NULL)
    )
    SELECT * FROM attempts WHERE (? IS NULL OR account=?) ORDER BY julianday(observed) DESC`)
    .all(query.account ?? null, query.account ?? null) as Array<{ account: string; action: string; target: string | null; observed: string }>;
  return { lines: [page("In-flight or unresolved draft, command and schedule records",
    rows.map(r => [r.account, r.action, r.target, r.observed].filter(Boolean).join(" · ")))] };
}

// A send can settle both a schedule and an approval/command. Collapse only by
// mailbox + provider message identity. Neither task completion nor prose qualifies.
function history(query: Query): Snapshot {
  // Calendar commands share command_sends. Only direct mail has a To header.
  // Commands that became approval cards are covered by pending_actions.
  const rows = db.prepare(`
    WITH sends(account, ref, at_time, recipient) AS (
      SELECT google_account, sent_message_id, sent_at, coalesce(live_to_header,to_header) FROM pending_actions
        WHERE status='sent' AND type='send_draft'
      UNION ALL SELECT account, sent_message_id, sent_at, to_header FROM command_sends WHERE status='sent' AND to_header IS NOT NULL
      UNION ALL SELECT json_extract(request,'$.account'), sent_message_id, sent_at, NULL FROM scheduled_sends WHERE status='sent'
      UNION ALL SELECT 'work', st.sent_message_id, st.sent_at, s.prospect_email FROM sales_sequence_steps st
        JOIN sales_sequences s ON s.id=st.sequence_id WHERE st.status='sent'
      UNION ALL SELECT 'work', message_id, created_at, NULL FROM meeting_auto_sends
    ), effects(account, action, ref, at_time) AS (
      SELECT account, 'Sent', coalesce(max(recipient),ref), max(at_time) FROM sends
        WHERE length(trim(ref))>0 AND ref <> 'unknown' AND at_time IS NOT NULL GROUP BY account, ref
      UNION ALL SELECT account, 'Draft ' || operation, draft_id, observed_at FROM draft_write_evidence WHERE status='completed'
      UNION ALL SELECT account, 'Draft deleted', draft_id, created_at FROM draft_discard_evidence WHERE gmail_delete='confirmed'
    )
    SELECT account, action, ref, datetime(at_time) AS at_time FROM effects WHERE account IN ('personal','work') AND (? IS NULL OR account=?) AND (?=0 OR action='Sent')
      ORDER BY julianday(at_time) DESC LIMIT ?`)
    .all(query.account ?? null, query.account ?? null, Number(query.view === "sent_emails"), limit + 1) as
      Array<{ account: string; action: string; ref: string; at_time: string }>;
  const title = query.view === "sent_emails" ? "Recorded sends" : "Recorded sends and draft changes";
  return { lines: [`${title} · ${rows.length > limit ? "latest 20" : rows.length}`,
    ...rows.slice(0, limit).map(r => `• ${r.at_time} UTC · ${r.account} · ${r.action} · ${oneLine(r.ref)}`)] };
}

export async function handler(input: unknown, turn: ToolTurn): Promise<string> {
  if (!turn.ownTurn || turn.confirmation?.chatId !== config.ownerTelegramId) {
    return declined("Only available in the owner's chat.");
  }
  const query = input as Query;
  let snapshot: Snapshot;
  try {
    switch (query.view) {
      case "gmail_drafts": snapshot = await gmailDrafts(query.account); break;
      case "approval_drafts": snapshot = approvals(query); break;
      case "pending_approvals":
        snapshot = approvals(query);
        snapshot.lines.push(schedules(query));
        break;
      case "scheduled_emails": snapshot = { lines: [schedules(query)] }; break;
      case "unresolved_writes": snapshot = unresolved(query); break;
      case "completed_actions":
      case "sent_emails": snapshot = history(query); break;
      default: return declined("Unknown records view.");
    }
  } catch {
    snapshot = { failed: true, lines: ["I couldn't check the requested records."] };
  }
  const text = [query.account ? `Mailbox · ${query.account}` : "", ...snapshot.lines].filter(Boolean).join("\n");
  // Only this renderer can contribute the state report. A dispatcher error,
  // the model's terminal text and prior assistant messages cannot supply rows. The view is
  // captured with the call; a lookup (more_steps) is context for the model's own answer and
  // presentation does not render it.
  showOwnerView({
    kind: "records", operation: "query_state", title: "your email records",
    text: text.length > RECORDS_VIEW_LIMIT ? text.slice(0, RECORDS_VIEW_LIMIT) : text,
    ...(text.length > RECORDS_VIEW_LIMIT ? { truncated: true } : {}),
  });
  if (turn.displayRead) {
    const report = currentEmailTurn()?.report;
    if (report && snapshot.partial) report.partialRead = true;
  }
  // A view that could not be read failed; one read only in part is some of each (partial).
  if (snapshot.partial) completed(text);
  return snapshot.failed || snapshot.partial ? failedAction(text) : text;
}
