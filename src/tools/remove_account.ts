import type { LlmTool } from "../llm.js";
import { confirmAction, declined, failedAction, noChange } from "../receipt.js";
import { askOwner, holdForOwnerChoice } from "../email_outcomes.js";
import type { AccountRecord } from "../account_logic.js";
import { getAccount, removeAccount } from "../db.js";
import { findAccountByName, formatAccountListLine } from "../account_logic.js";
import { decodedAccounts } from "../accounts.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "remove_account",
  description:
    "Remove a tracked Epicode account. Prefer a name query; numeric id from list_accounts also works. If several match, nothing is deleted and the matches are returned.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "number" },
      name: { type: "string" },
    },
    required: [],
  },
};

function accountChoices(accounts: readonly AccountRecord[]) {
  return accounts.map((account) => ({ label: formatAccountListLine(account), ref: `account:${account.id}` }));
}

export function handler(input: unknown): string {
  const values = input as { id?: unknown; name?: unknown };

  // An explicit id is the only target: an invalid or unknown id fails, never falls back to
  // the name (the call's record id is what its retry linkage relies on).
  if (values.id !== undefined && values.id !== null) {
    if (typeof values.id !== "number" || !Number.isSafeInteger(values.id) || values.id <= 0) {
      throw new Error("id must be a positive integer account id.");
    }
    const existing = getAccount(values.id);
    if (!existing) {
      return failedAction(JSON.stringify({
        removed: false,
        reason: "not_found",
        found: decodedAccounts().map((account) => formatAccountListLine(account)),
      }), "Not removed: that account isn't on record.");
    }
    const held = holdForOwnerChoice(`account:${existing.id}`, existing.name);
    if (held) return held;
    removeAccount(values.id);
    console.log(`Account ${values.id}: removed`);
    confirmAction(`Account removed: ${existing.name}.`);
    return JSON.stringify({ id: values.id, removed: true });
  }

  const query = typeof values.name === "string" ? values.name.trim() : "";
  if (!query) {
    throw new Error("Provide name or a numeric id.");
  }
  const matches = findAccountByName(decodedAccounts(), query);
  if (matches.length === 0) {
    return noChange(JSON.stringify({
      removed: false,
      reason: "not_found",
      query,
      found: decodedAccounts().map((account) => formatAccountListLine(account)),
    }), `Nothing removed: no account matches "${query}".`);
  }
  if (matches.length > 1) {
    askOwner({
      kind: "choice", author: "code", operation: "remove_account",
      text: "More than one account matched, so nothing was removed. Which one do you mean?",
      choices: accountChoices(matches),
    });
    return declined(JSON.stringify({
      removed: false,
      reason: "ambiguous",
      query,
      found: matches.map((account) => formatAccountListLine(account)),
      hint: "Vishnu is shown these to choose from; do not pick one.",
    }));
  }
  const held = holdForOwnerChoice(`account:${matches[0]!.id}`, matches[0]!.name);
  if (held) return held;
  const id = matches[0]!.id;
  removeAccount(id);
  console.log(`Account ${id}: removed`);
  confirmAction(`Account removed: ${matches[0]!.name}.`);
  return JSON.stringify({ id, name: matches[0]!.name, removed: true });
}
