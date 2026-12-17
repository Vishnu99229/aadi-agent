import type { LlmTool } from "../llm.js";
import {
  createBill,
  searchUpcomingBills,
  transitionBillStatus,
  type BillRecord,
} from "../db.js";
import {
  applyIgnore,
  confirmationForIgnore,
  ownerMayChangeIgnore,
} from "../ignore.js";
import { canonicalBiller, normalizeBillerKey } from "../bill_aliases.js";
import type { IgnoreCandidate } from "../ignore.js";
import {
  ignoreCandidates,
  ignoreChosen,
  savePendingIgnoreQuestion,
} from "../ignore_pending.js";
import { addOneMonthYmd } from "../bill_cycle.js";
import type { ToolTurn } from "./index.js";
import { confirmAction, declined, noChange } from "../receipt.js";
import { askOwner, holdForOwnerChoice, type OwnerChoice } from "../email_outcomes.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "ignore_bill",
  description:
    "Stop tracking a biller. Default is permanent: existing and future matching bills stay stored but drop out of reminders, briefs and weekly reviews until he asks to resume. Does not mark the bill paid. Call it only when, reading his message and the conversation, he wants it done now: not when he says not to, asks what would happen, or quotes or forwards someone else's words. Set skip_cycle only when he means just this month or this cycle.",
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description:
          "A biller name or fragment to match case-insensitively (e.g. 'linkedin', 'youtube premium').",
      },
      skip_cycle: {
        type: "boolean",
        description:
          "True only when he means to skip this month or this cycle, not to ignore the biller going forward.",
      },
      all_matches: {
        type: "boolean",
        description: "True when he means every biller the query matches.",
      },
      bill_ids: {
        type: "array",
        items: { type: "number" },
        description: "Ids from a list you showed him, when he picked some of them: those billers are ignored in one go.",
      },
      excluded_bill_ids: {
        type: "array",
        items: { type: "number" },
        description: "With bill_ids: ids of matches he explicitly left out.",
      },
    },
    required: ["query"],
  },
};

export { addOneMonthYmd };

function formatMatchList(bills: BillRecord[]): string {
  return bills
    .map((b) => {
      const amount = b.amount == null ? "" : ` ${b.currency} ${b.amount}`;
      return `- ${b.biller}${amount}, due ${b.due_date} (id ${b.id})`;
    })
    .join("\n");
}

/** The bills he can choose between, from their records. */
function billChoices(bills: BillRecord[]): OwnerChoice[] {
  return bills.map((bill) => ({
    label: `${bill.biller}${bill.amount == null ? "" : ` ${bill.currency} ${bill.amount}`}, due ${bill.due_date} (id ${bill.id})`,
    ref: `bill:${bill.id}`,
  }));
}

/** A shown bill, ready to ignore by its biller. */
function billCandidate(bill: BillRecord): IgnoreCandidate {
  const amount = bill.amount == null ? "" : ` ${bill.currency} ${bill.amount}`;
  return {
    label: `${bill.biller}${amount}, due ${bill.due_date} (id ${bill.id})`,
    names: bill.biller,
    confirmLabel: `${canonicalBiller(bill.biller)} bills`,
    input: { entityType: "bill", matchKey: normalizeBillerKey(canonicalBiller(bill.biller)), matchScope: "source", tag: "personal" },
  };
}

export function handler(input: unknown, turn: ToolTurn = { iteration: 1, calledTools: [] }): string {
  try {
    const values = input as { query?: unknown; skip_cycle?: unknown; all_matches?: unknown; bill_ids?: unknown; excluded_bill_ids?: unknown };
    if (typeof values.query !== "string" || !values.query.trim()) {
      throw new Error("query must be a non-empty string.");
    }
    const query = values.query.trim();
    const userText = turn.userText?.trim() ?? "";
    if (!ownerMayChangeIgnore(turn)) {
      const text = "Ignore preferences can only be changed from Vishnu's own chat or voice message.";
      return declined(text, `Not changed: ${text.charAt(0).toLowerCase()}${text.slice(1)}`);
    }
    // Whether he wants it at all, and for one cycle or for good, is the model's reading
    // of his message, passed as skip_cycle; nothing here reads his wording.
    if (values.skip_cycle === true) {
      return skipCurrentCycle(query);
    }
    const idsOf = (value: unknown) => Array.isArray(value) ? value.filter((id): id is number => typeof id === "number") : [];
    const ids = idsOf(values.bill_ids);
    const excludedIds = idsOf(values.excluded_bill_ids);
    const matches = searchUpcomingBills(query);
    if (matches.length > 1) {
      const billers = new Set(matches.map((bill) => normalizeBillerKey(canonicalBiller(bill.biller))));
      if (billers.size > 1) {
        const authRef = turn.confirmation
          ? `owner_chat:${turn.confirmation.chatId}:${turn.confirmation.messageId}`
          : "owner_chat";
        const shown = matches.map(billCandidate);
        const remember = () => {
          if (turn.confirmation) {
            savePendingIgnoreQuestion(turn.confirmation.chatId, userText || query, shown);
          }
        };
        // Exactly these bills; if a rule for one would also hide another match, ask instead.
        const choose = (chosen: IgnoreCandidate[], excluded: IgnoreCandidate[] = []): string => {
          const result = ignoreChosen(chosen, shown, userText || query, authRef, excluded);
          if (!result.applied) {
            remember();
          }
          return result.text;
        };
        if (ids.length > 0) {
          const picked = matches.filter((bill) => ids.includes(bill.id));
          if (picked.length === 0) {
            remember();
            askOwner({ kind: "choice", author: "code", operation: "ignore_bill", choices: billChoices(matches),
              text: "Those bills aren't among the matches, so nothing was ignored. Which one should I ignore?" });
            return declined(`None of those ids is in the matching bills. Which one should I ignore?\n${formatMatchList(matches)}`);
          }
          return choose(
            picked.map(billCandidate),
            matches.filter((bill) => excludedIds.includes(bill.id)).map(billCandidate),
          );
        }
        // Every matching biller at once, when the model read that he meant all of them.
        if (values.all_matches === true) {
          return ignoreCandidates(shown, userText || query, authRef, matches.length);
        }
        // Ask, and remember exactly what was shown: his next message answers it.
        remember();
        askOwner({ kind: "choice", author: "code", operation: "ignore_bill", choices: billChoices(matches),
          text: `${matches.length} bills matched, so nothing was ignored. Which one should I ignore?` });
        return declined(
          `Found ${matches.length} matching bills — which one should I ignore?\n` +
          formatMatchList(matches),
        );
      }
    }
    if (matches[0]) {
      const held = holdForOwnerChoice(`bill:${matches[0].id}`, matches[0].biller);
      if (held) return held;
    }
    const source = matches[0]?.biller ?? query;
    const result = applyIgnore({
      entityType: "bill",
      matchKey: normalizeBillerKey(canonicalBiller(source)),
      matchScope: "source",
      tag: "personal",
      instruction: userText || query,
      authRef: turn.confirmation
        ? `owner_chat:${turn.confirmation.chatId}:${turn.confirmation.messageId}`
        : "owner_chat",
    });
    console.log(
      `Ignore rule ${result.rule.id}: ${result.duplicate ? "duplicate" : "created"} bill/${result.rule.match_key}`,
    );
    return confirmationForIgnore(result, `${canonicalBiller(source)} bills`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`ignore_bill handler failed: ${message}`);
    if (error instanceof Error && error.stack) {
      console.error(error.stack);
    }
    throw error;
  }
}

function skipCurrentCycle(query: string): string {
  const matches = searchUpcomingBills(query);
  if (matches.length === 0) {
    return declined("No active bills found matching that description.", "Nothing skipped: no active bill matches that.");
  }
  if (matches.length > 1) {
    askOwner({ kind: "choice", author: "code", operation: "ignore_bill", choices: billChoices(matches),
      text: `${matches.length} bills matched, so nothing was skipped. Which one should I skip?` });
    return declined(
      `Found ${matches.length} matching bills — which one should I skip?\n` +
      formatMatchList(matches),
    );
  }
  const bill = matches[0]!;
  const held = holdForOwnerChoice(`bill:${bill.id}`, bill.biller);
  if (held) return held;
  if (!transitionBillStatus(bill.id, "upcoming", "ignored", "skip_cycle")) {
    throw new Error(`Bill ${bill.id} could not be skipped.`);
  }
  console.log(`Bill ${bill.id}: status -> ignored (skip cycle)`);
  const nextDue = addOneMonthYmd(bill.due_date);
  const nextBill = createBill(
    bill.biller,
    bill.amount,
    bill.currency,
    nextDue,
    bill.thread_id,
    bill.source_text,
    null,
  );
  if (!nextBill) {
    console.log(
      `Bill ${bill.id}: next-cycle row for ${bill.biller} on ${nextDue} already exists; skip only.`,
    );
    const line =
      `Skipped ${bill.biller} for this month. It is not marked paid; ` +
      `the next cycle (${nextDue}) is already tracked.`;
    confirmAction(line);
    return line;
  }
  console.log(
    `Bill ${bill.id}: next cycle created as bill ${nextBill.id} due ${nextDue}.`,
  );
  const line =
    `Skipped ${bill.biller} for this month. ` +
    `It will appear again on ${nextDue}. ` +
    `This does not mark it as paid.`;
  confirmAction(line);
  return line;
}
