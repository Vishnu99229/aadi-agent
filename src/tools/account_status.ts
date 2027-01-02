import type { LlmTool } from "../llm.js";
import { findAccountByName, formatAccountListLine } from "../account_logic.js";
import type { Timeframe } from "../account_activity.js";
import { buildAccountStatus, decodedAccounts } from "../accounts.js";
import { COMPANY } from "../profile.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "account_status",
  description:
    `Status of one ${COMPANY} deal from work mail, work calendar meetings and notes, read now: every email thread, meeting and note in the timeframe you give, the last one before it when it holds none, all meetings ahead, and what is open. It names a source that couldn't be fully read: what else happened there is unknown, not nothing.`,
  inputSchema: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: "Account name, alias, or domain.",
      },
      since: {
        type: "string",
        description:
          "First day to cover, YYYY-MM-DD (India). Choose it from what the request is about: the period he names, or as far back as the question needs. Leave it out only when the whole history matters, which can take long for an account with years of mail.",
      },
      until: {
        type: "string",
        description: "Last day to cover, YYYY-MM-DD. Only for a request about a period that ends; it can be in the future, for meetings ahead.",
      },
    },
    required: ["name"],
  },
};

const DAY_MS = 86_400_000;

/** The start of a day in India. */
function dayStart(name: string, value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  const at = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T00:00:00+05:30`) : Number.NaN;
  if (Number.isNaN(at)) {
    throw new Error(`${name} must be a day as YYYY-MM-DD.`);
  }
  return at;
}

function timeframe(values: { since?: unknown; until?: unknown }): Timeframe {
  const since = dayStart("since", values.since) ?? -Infinity;
  const lastDay = dayStart("until", values.until);
  if (lastDay !== undefined && lastDay < since) {
    throw new Error("until can't be before since.");
  }
  return { since, ...(lastDay === undefined ? {} : { until: lastDay + DAY_MS }) };
}

export async function handler(input: unknown): Promise<string> {
  const values = input as { name?: unknown; since?: unknown; until?: unknown };
  if (typeof values.name !== "string" || !values.name.trim()) {
    throw new Error("name must be a non-empty account name.");
  }
  const frame = timeframe(values);
  const matches = findAccountByName(decodedAccounts(), values.name.trim());
  if (matches.length === 0) {
    const listed = decodedAccounts().map((account) =>
      formatAccountListLine(account),
    );
    return listed.length
      ? `No matching account.\n${listed.join("\n")}`
      : "No accounts tracked yet.";
  }
  if (matches.length > 1) {
    return `Several accounts match. Which one?\n${matches.map((account) => formatAccountListLine(account)).join("\n")}`;
  }
  return buildAccountStatus(matches[0]!, frame);
}
