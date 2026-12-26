import type { LlmTool } from "../llm.js";
import { findAccountByName, formatAccountListLine } from "../account_logic.js";
import { buildAccountStatus, decodedAccounts } from "../accounts.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "account_status",
  description:
    "Status of one Epicode deal from work mail, work calendar meetings and notes, read now. It names a source that couldn't be read: what happened there is unknown, not nothing. Does not change stage or next step.",
  inputSchema: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: "Account name, alias, or domain.",
      },
    },
    required: ["name"],
  },
};

export async function handler(input: unknown): Promise<string> {
  const values = input as { name?: unknown };
  if (typeof values.name !== "string" || !values.name.trim()) {
    throw new Error("name must be a non-empty account name.");
  }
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
  return buildAccountStatus(matches[0]!);
}
