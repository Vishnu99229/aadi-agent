import type { LlmTool } from "../llm.js";
import { getBills, type BillRecord, type BillStatus, type BillStatusReason } from "../db.js";
import { billIgnoreRules, refreshIgnoreRules } from "../ignore.js";

const TIME_ZONE = "Asia/Kolkata";

/** The one category a bill is in now. A paid bill is paid even when a rule covers its biller. */
const CATEGORIES = ["overdue", "upcoming", "paid", "ignored"] as const;
export type BillCategory = (typeof CATEGORIES)[number];

const FILTERS = ["overview", "all", "upcoming", "overdue", "paid", "paid_this_month", "ignored"] as const;
export type BillFilter = (typeof FILTERS)[number];

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "list_bills",
  description:
    "List tracked bills. effective_status is the one category each bill is in now: overdue (unpaid, due before today), upcoming (unpaid, due today or later), paid, or ignored. Paid wins over an ignore rule. stored_status is only what is on record: a bill hidden by an ignore rule keeps upcoming there, which is normal. counts always covers every tracked bill, whatever the filter. When he asks about more than one category, or for everything, one overview call returns every bill once.",
  inputSchema: {
    type: "object",
    properties: {
      filter: {
        type: "string",
        enum: [...FILTERS],
        description:
          "Which bills to list. overview: every bill, ignored ones included, grouped by effective_status. all (the default), upcoming and overdue leave out unpaid bills hidden by an ignore rule. ignored: every bill whose effective_status is ignored.",
      },
      include_ignored: {
        type: "boolean",
        description:
          "Include bills hidden by an ignore rule in upcoming/overdue/all. Default false.",
      },
    },
    required: [],
  },
};

export interface ListedBill {
  id: number;
  biller: string;
  amount: number | null;
  currency: string;
  due_date: string;
  effective_status: BillCategory;
  stored_status: BillStatus;
  /** Why the stored status changed, when that was recorded. */
  stored_reason?: BillStatusReason;
  /** The active rules covering this bill, by id in ignore_rules. */
  ignore_rule_ids?: number[];
}

export interface BillIgnoreRule {
  id: number;
  name: string;
  covers: "this bill only" | "every bill matching the name";
  until?: string;
}

export interface BillList {
  today: string;
  filter: BillFilter;
  counts: Record<BillCategory | "total", number>;
  listed: number;
  bills: ListedBill[];
  ignore_rules?: BillIgnoreRule[];
}

function todayYmd(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function categoryOf(bill: BillRecord, hiddenByRule: boolean, today: string): BillCategory {
  if (bill.status === "paid") {
    return "paid";
  }
  if (bill.status === "ignored" || hiddenByRule) {
    return "ignored";
  }
  return bill.due_date < today ? "overdue" : "upcoming";
}

/** The bills a filter asks for, each with its category, and the counts over every bill. */
export function billList(filter: BillFilter, includeIgnored = false): BillList {
  // Expire and restore before the snapshot; restoring can change bill rows.
  const now = new Date();
  refreshIgnoreRules(now);
  const today = todayYmd(now);
  const month = today.slice(0, 7);
  const entries = getBills().map((bill) => {
    const rules = billIgnoreRules(bill, now);
    return { bill, rules, category: categoryOf(bill, rules.length > 0, today) };
  });

  const counts = { overdue: 0, upcoming: 0, paid: 0, ignored: 0, total: entries.length };
  for (const entry of entries) {
    counts[entry.category] += 1;
  }

  const chosen = entries.filter(({ bill, rules, category }) => {
    switch (filter) {
      case "overview":
        return true;
      case "paid":
      case "ignored":
        return category === filter;
      case "paid_this_month":
        return category === "paid" && bill.created_at.startsWith(month);
      default:
        break;
    }
    if (!includeIgnored && rules.length > 0 && category !== "paid") {
      return false;
    }
    return filter === "all" ||
      (bill.status === "upcoming" && (bill.due_date < today ? "overdue" : "upcoming") === filter);
  });
  if (filter === "overview") {
    // The sort is stable, so each category keeps its due-date order.
    chosen.sort((left, right) => CATEGORIES.indexOf(left.category) - CATEGORIES.indexOf(right.category));
  }

  const rules = new Map(chosen.flatMap((entry) => entry.rules).map((rule) => [rule.id, rule]));
  return {
    today,
    filter,
    counts,
    listed: chosen.length,
    bills: chosen.map(({ bill, rules: covering, category }) => ({
      id: bill.id,
      biller: bill.biller,
      amount: bill.amount,
      currency: bill.currency,
      due_date: bill.due_date,
      effective_status: category,
      stored_status: bill.status,
      ...(bill.status_reason ? { stored_reason: bill.status_reason } : {}),
      ...(covering.length > 0 ? { ignore_rule_ids: covering.map((rule) => rule.id) } : {}),
    })),
    ...(rules.size > 0
      ? {
          ignore_rules: [...rules.values()].map((rule) => ({
            id: rule.id,
            name: rule.match_key,
            covers: rule.match_scope === "record" ? "this bill only" as const : "every bill matching the name" as const,
            ...(rule.expires_at ? { until: rule.expires_at } : {}),
          })),
        }
      : {}),
  };
}

export function handler(input: unknown): string {
  const values = input as { filter?: unknown; include_ignored?: unknown };
  const filter = FILTERS.find((name) => name === (values.filter ?? "all"));
  if (!filter) {
    throw new Error(`filter must be one of: ${FILTERS.join(", ")}.`);
  }
  return JSON.stringify(billList(filter, values.include_ignored === true));
}
