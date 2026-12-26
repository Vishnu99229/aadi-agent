import { InlineKeyboard, type Context } from "grammy";
import {
  createPendingAccountUpdate,
  deletePendingAccountUpdate,
  getAccount,
  getAccounts,
  getPendingAccountUpdate,
  getTasks,
  listActiveSalesSequences,
  updateAccount,
  type AccountRecord as AccountRow,
} from "./db.js";
import { accountActivity, matchingNotes, NEWEST_ONLY, WHOLE_HISTORY, type Timeframe } from "./account_activity.js";
import {
  accountMatchesEmail,
  accountMatchesText,
  byStaleness,
  decodeAccount,
  endClientsOf,
  findAccountsInText,
  formatAccountListLine,
  formatAccountStatus,
  istDate,
  partnerFor,
  suggestedUpdateFromWrapUp,
  type AccountRecord,
  type OpenItemLine,
  type WrapUpBits,
} from "./account_logic.js";
import { noteIncompleteRead } from "./receipt.js";

export function decodedAccounts(): AccountRecord[] {
  return getAccounts().map(decodeAccount);
}

export function decodedAccount(id: number): AccountRecord | undefined {
  const row = getAccount(id);
  return row ? decodeAccount(row) : undefined;
}

function openItemsFor(account: AccountRecord): OpenItemLine[] {
  const items: OpenItemLine[] = [];
  for (const sequence of listActiveSalesSequences()) {
    if (
      accountMatchesEmail(account, sequence.prospect_email) ||
      accountMatchesText(account, `${sequence.prospect_company} ${sequence.prospect_email}`)
    ) {
      const who = sequence.prospect_name.trim() || sequence.prospect_email;
      items.push({
        kind: "sequence",
        text: `${who} <${sequence.prospect_email}>, step ${sequence.current_step} of ${sequence.total_steps} ('${sequence.subject}')`,
      });
    }
  }
  for (const task of getTasks()) {
    if (task.status !== "open") {
      continue;
    }
    if (accountMatchesText(account, task.text)) {
      items.push({ kind: "task", text: task.text });
    }
  }
  for (const note of matchingNotes(account)) {
    if (!note.pending_action_items) {
      continue;
    }
    try {
      const pending = JSON.parse(note.pending_action_items) as Array<{
        text?: string;
        owner?: string;
      }>;
      for (const item of pending) {
        if (item.owner === "other" && item.text?.trim()) {
          items.push({ kind: "promised", text: item.text.trim() });
        }
      }
    } catch {
      // ignore malformed note JSON
    }
  }
  return items;
}

/** Every account with when something last happened with it, most stale first. */
export async function formatAccountsList(): Promise<string> {
  const accounts = decodedAccounts();
  if (accounts.length === 0) {
    return "No accounts tracked yet.";
  }
  const activity = await accountActivity(accounts);
  if ([...activity.values()].some((item) => item.unchecked.length > 0)) {
    noteIncompleteRead();
  }
  return [...accounts]
    .sort((left, right) => byStaleness(activity.get(left.id)!, activity.get(right.id)!))
    .map((account) =>
      formatAccountListLine(account, partnerFor(account, accounts)?.name, activity.get(account.id)),
    )
    .join("\n");
}

/** Where an account stands and all that happened with it in the timeframe, from his mail, calendar
 *  and notes. It only reads: the saved account is never changed. */
export async function buildAccountStatus(account: AccountRecord, frame: Timeframe = WHOLE_HISTORY): Promise<string> {
  const all = decodedAccounts();
  const endClients = endClientsOf(account, all);
  const activity = await accountActivity([account, ...endClients], (item) => (item.id === account.id ? frame : NEWEST_ONLY));
  if ([...activity.values()].some((item) => item.unchecked.length > 0)) {
    noteIncompleteRead();
  }
  return formatAccountStatus({
    account: decodedAccount(account.id) ?? account,
    activity: activity.get(account.id)!,
    openItems: openItemsFor(account),
    viaPartnerName: partnerFor(account, all)?.name,
    linkedEndClients: endClients.map((item) => ({ account: item, activity: activity.get(item.id)! })),
    since: Number.isFinite(frame.since) ? istDate(frame.since) : undefined,
    until: frame.until === undefined ? undefined : istDate(frame.until - 1),
  });
}

function updateLabel(name: string, suggestion: { stage: string; next_step: string }): string {
  const detail = suggestion.next_step.trim() || suggestion.stage.trim() || "update";
  const label = `Update ${name}: ${detail}`;
  return label.length <= 64 ? label : `${label.slice(0, 61)}...`;
}

export async function offerAccountUpdateAfterWrapUp(
  ctx: Context,
  wrapUp: WrapUpBits,
): Promise<void> {
  const haystack = `${wrapUp.title} ${wrapUp.people} ${wrapUp.content}`;
  const matches = findAccountsInText(decodedAccounts(), haystack) as AccountRecord[];
  for (const account of matches) {
    const suggestion = suggestedUpdateFromWrapUp(account, wrapUp);
    if (!suggestion) {
      continue;
    }
    const pending = createPendingAccountUpdate({
      accountId: account.id,
      suggestedStage: suggestion.stage,
      suggestedNextStep: suggestion.next_step,
      suggestedWaitingOn: suggestion.waiting_on,
    });
    await ctx.reply(`Update ${account.name}?`, {
      reply_markup: new InlineKeyboard()
        .text(
          updateLabel(account.name, suggestion),
          `acct:yes:${pending.id}`,
        )
        .row()
        .text("No change", `acct:no:${pending.id}`),
    });
  }
}

export async function handleAccountUpdateCallback(
  ctx: Context,
  apply: boolean,
  pendingId: number,
): Promise<void> {
  await ctx.answerCallbackQuery();
  const pending = getPendingAccountUpdate(pendingId);
  if (!pending) {
    await ctx.reply("That account update is no longer available.");
    return;
  }
  deletePendingAccountUpdate(pendingId);
  await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } });
  if (!apply) {
    await ctx.reply("No change.");
    return;
  }
  const updated = updateAccount(pending.account_id, {
    stage: pending.suggested_stage,
    nextStep: pending.suggested_next_step,
    waitingOn: pending.suggested_waiting_on,
  });
  if (!updated) {
    await ctx.reply("That account is gone.");
    return;
  }
  console.log(`Account ${updated.id}: stage/next_step updated from wrap-up confirm`);
  await ctx.reply(
    `Updated ${updated.name}: ${updated.stage || "no stage"} / ${updated.next_step || "no next step"} (waiting on ${updated.waiting_on}).`,
  );
}

export function rowToDecoded(row: AccountRow): AccountRecord {
  return decodeAccount(row);
}
