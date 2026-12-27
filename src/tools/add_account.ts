import type { LlmTool } from "../llm.js";
import { confirmAction, toolOutcome } from "../receipt.js";
import { createAccount } from "../db.js";
import {
  accountRelationshipAndStage,
  accountsNamed,
  findAccountByName,
  parseStringList,
  parseWaitingOn,
  type WaitingOn,
} from "../account_logic.js";
import { decodedAccounts } from "../accounts.js";
import type { ToolTurn } from "./index.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "add_account",
  description:
    "Add an Epicode deal. End clients need via_partner. aliases/email_domains match mail. Only when Vishnu asked or confirmed. Stage/next step stay empty unless he gave them. When the name is already an account's name or other name, nothing is added and that account is returned.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Account or deal name." },
      separate_deal: {
        type: "boolean",
        description:
          "True only when Vishnu wants a separate record although this name already belongs to an account, such as a second, different deal with the same client. Give it a name that tells the two apart.",
      },
      aliases: {
        type: "string",
        description:
          "Optional comma-separated names used to match email and notes (company names, not partner contacts on an end client).",
      },
      email_domains: {
        type: "string",
        description:
          "Optional comma-separated email domains that belong to this account only.",
      },
      people: {
        type: "string",
        description:
          "Optional comma-separated people involved, for display only. Not used for matching.",
      },
      relationship: {
        type: "string",
        enum: ["partner", "end_client"],
        description:
          "partner = a channel partner. end_client = a customer, including a sales prospect (stage Prospect). A prospect is never a partner. via_partner is only needed when he names the partner.",
      },
      via_partner: {
        type: "string",
        description:
          "Partner account name when relationship is end_client, e.g. Pinnacle Teleservices.",
      },
      stage: { type: "string", description: "Optional free-text stage." },
      next_step: { type: "string" },
      next_step_due: {
        type: ["string", "null"],
        description: "Optional ISO 8601 datetime with offset, or null.",
      },
      waiting_on: {
        type: "string",
        enum: ["me", "them", "nobody"],
      },
    },
    required: ["name"],
  },
};

function parseDue(value: unknown): string | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  if (typeof value !== "string" || !/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new Error(
      "next_step_due must be an ISO 8601 datetime with a timezone offset or null.",
    );
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error("next_step_due must be a valid ISO 8601 datetime.");
  }
  return date.toISOString();
}

export function handler(input: unknown, turn?: ToolTurn): string {
  const values = input as {
    name?: unknown;
    separate_deal?: unknown;
    aliases?: unknown;
    email_domains?: unknown;
    people?: unknown;
    relationship?: unknown;
    via_partner?: unknown;
    stage?: unknown;
    next_step?: unknown;
    next_step_due?: unknown;
    waiting_on?: unknown;
  };
  if (typeof values.name !== "string" || !values.name.trim()) {
    throw new Error("name must be a non-empty account name.");
  }
  const existing = values.separate_deal === true ? [] : accountsNamed(decodedAccounts(), values.name);
  if (existing.length > 0) {
    return toolOutcome("no_op", JSON.stringify({
      added: false,
      reason: "This name already belongs to an account, so nothing was added.",
      existing: existing.map((account) => ({
        id: account.id,
        name: account.name,
        other_names: account.aliases,
        relationship: account.relationship,
        stage: account.stage,
        next_step: account.next_step,
      })),
      guidance: "Tell him which account it is. To change that one, use update_account. If he wants a separate deal beside it, call again with separate_deal true.",
    }));
  }
  const waitingOn: WaitingOn =
    values.waiting_on === undefined || values.waiting_on === ""
      ? "nobody"
      : parseWaitingOn(values.waiting_on);
  const fromWords = accountRelationshipAndStage({
    relationship: values.relationship,
    stage: values.stage,
  });
  const relationship = fromWords.relationship;
  const stage = fromWords.stage;
  let viaPartnerId: number | null = null;
  if (relationship === "end_client" && typeof values.via_partner === "string" && values.via_partner.trim()) {
    const matches = findAccountByName(
      decodedAccounts(),
      values.via_partner.trim(),
    ).filter((item) => item.relationship === "partner");
    if (matches.length === 0) {
      throw new Error(
        `No partner account matching "${values.via_partner.trim()}". Add the partner first.`,
      );
    }
    if (matches.length > 1) {
      throw new Error(
        `Several partners match "${values.via_partner.trim()}": ${matches
          .map((item) => `#${item.id} ${item.name}`)
          .join(", ")}`,
      );
    }
    viaPartnerId = matches[0]!.id;
  }
  const account = createAccount({
    name: values.name.trim(),
    aliases: JSON.stringify(parseStringList(values.aliases)),
    emailDomains: JSON.stringify(parseStringList(values.email_domains)),
    people: JSON.stringify(parseStringList(values.people)),
    relationship,
    viaPartnerId,
    stage,
    nextStep: typeof values.next_step === "string" ? values.next_step.trim() : "",
    nextStepDue: parseDue(values.next_step_due),
    waitingOn,
  });
  console.log(`Account ${account.id}: created`);
  confirmAction(`Account added: ${account.name}.`);
  return JSON.stringify({
    id: account.id,
    name: account.name,
    relationship: account.relationship,
    via_partner_id: account.via_partner_id,
    stage: account.stage,
    waiting_on: account.waiting_on,
  });
}
