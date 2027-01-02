import { NOTES_KEY } from "./profile.js";
export type WaitingOn = "me" | "them" | "nobody";
export type AccountRelationship = "partner" | "end_client";

export interface AccountFields {
  name: string;
  aliases: string[];
  email_domains: string[];
  relationship: AccountRelationship;
  via_partner_id: number | null;
  people: string[];
  stage: string;
  next_step: string;
  next_step_due: string | null;
  waiting_on: WaitingOn;
}

export interface AccountRecord extends AccountFields {
  id: number;
  created_at: string;
}

export function decodeAccount(row: {
  id: number;
  name: string;
  aliases: string;
  email_domains: string;
  relationship?: AccountRelationship | string | null;
  via_partner_id?: number | null;
  people?: string;
  stage: string;
  next_step: string;
  next_step_due: string | null;
  waiting_on: WaitingOn;
  created_at: string;
}): AccountRecord {
  const relationship =
    row.relationship === "end_client" ? "end_client" : "partner";
  return {
    id: row.id,
    name: row.name,
    aliases: parseJsonList(row.aliases),
    email_domains: parseJsonList(row.email_domains).map(normalizeDomain),
    relationship,
    via_partner_id: row.via_partner_id ?? null,
    people: parseJsonList(row.people ?? "[]"),
    stage: row.stage,
    next_step: row.next_step,
    next_step_due: row.next_step_due,
    waiting_on: row.waiting_on,
    created_at: row.created_at,
  };
}

export interface InteractionLine {
  kind: "email sent" | "email received" | "meeting" | "note";
  date: string;
  dateMs: number;
  text: string;
}

/** What his work mail, work calendar and notes show about an account now (account_activity.ts). */
export interface AccountActivity {
  /** The last thing that happened, whenever that was. */
  last?: InteractionLine;
  /** Everything that happened in the time asked about, newest first. */
  interactions: InteractionLine[];
  /** The meetings ahead with them on his calendar, soonest first. */
  upcoming: InteractionLine[];
  /** Sources that weren't read to the end. What else they hold is unknown, which is not the same as nothing. */
  unchecked: string[];
}

export interface OpenItemLine {
  kind: "sequence" | "task" | "promised";
  text: string;
}

/** The deal stages a wrap-up may suggest. The notes model picks one; code only checks it is on this list. */
export const DEAL_STAGES = ["discussion", "proposal", "negotiation", "on hold", "won", "lost"] as const;
export type DealStage = (typeof DEAL_STAGES)[number];

export function parseDealStage(value: unknown): DealStage | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const stage = value.trim().toLowerCase();
  return (DEAL_STAGES as readonly string[]).includes(stage) ? (stage as DealStage) : undefined;
}

export function parseWaitingOn(value: unknown): WaitingOn {
  if (value === "me" || value === "them" || value === "nobody") {
    return value;
  }
  throw new Error('waiting_on must be "me", "them", or "nobody".');
}

export function parseRelationship(value: unknown): AccountRelationship {
  if (value === "partner" || value === "end_client") {
    return value;
  }
  throw new Error('relationship must be "partner" or "end_client".');
}

/**
 * The relationship and stage the model read from his message, checked structurally: a
 * sales prospect is an end client at stage Prospect, never a partner, so stage "Prospect"
 * forces end_client. Nothing here reads his wording.
 */
export function accountRelationshipAndStage(
  given: { relationship?: unknown; stage?: unknown } = {},
): { relationship: AccountRelationship; stage: string; prospect: boolean } {
  const stage = typeof given.stage === "string" ? given.stage.trim() : "";
  const prospect = /^prospect$/i.test(stage);
  const relationship: AccountRelationship = prospect
    ? "end_client"
    : given.relationship === "end_client" || given.relationship === "partner"
      ? given.relationship
      : "partner";
  return { relationship, stage: prospect ? "Prospect" : stage, prospect };
}

export function parseStringList(value: unknown): string[] {
  if (value === undefined || value === null || value === "") {
    return [];
  }
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (typeof value !== "string") {
    throw new Error("aliases and email_domains must be a string or string array.");
  }
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function normalizeDomain(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^@/, "")
    .replace(/^https?:\/\//, "")
    .split("/")[0] ?? "";
}

export function parseJsonList(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean);
  } catch {
    return raw
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
}

export function accountNeedles(account: AccountFields): string[] {
  const needles = [
    account.name,
    ...account.aliases,
    ...account.email_domains.map(normalizeDomain),
  ]
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length >= 3);
  return [...new Set(needles)];
}

export function accountNameNeedles(account: AccountFields): string[] {
  return [...new Set(
    [account.name, ...account.aliases]
      .map((item) => item.trim().toLowerCase())
      .filter((item) => item.length >= 3 && !item.includes("@")),
  )];
}

export function namesMatchText(account: AccountFields, haystack: string): boolean {
  const lower = haystack.toLowerCase();
  return accountNameNeedles(account).some((needle) => lower.includes(needle));
}

export function extractEmailAddresses(header: string): string[] {
  return [...header.matchAll(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi)].map(
    (match) => match[0]!.toLowerCase(),
  );
}

export function accountMatchesText(
  account: AccountFields,
  haystack: string,
): boolean {
  const lower = haystack.toLowerCase();
  return accountNeedles(account).some((needle) => lower.includes(needle));
}

export function accountMatchesEmail(
  account: AccountFields,
  email: string,
): boolean {
  const addresses = extractEmailAddresses(email);
  const domains =
    addresses.length > 0
      ? addresses.map((address) => address.slice(address.lastIndexOf("@") + 1))
      : [
          email.includes("@")
            ? email.toLowerCase().slice(email.lastIndexOf("@") + 1)
            : "",
        ];
  return account.email_domains.some((item) => {
    const wanted = normalizeDomain(item);
    return (
      wanted !== "" &&
      domains.some((domain) => domain === wanted || domain.endsWith(`.${wanted}`))
    );
  });
}

function headerInvolvesAccount(
  account: AccountFields,
  from: string,
  to: string,
): boolean {
  return (
    accountMatchesEmail(account, from) ||
    accountMatchesEmail(account, to) ||
    namesMatchText(account, `${from} ${to}`)
  );
}

/** Aliases that are one person's address, for an account whose people write from a shared domain. */
function addressAliases(account: AccountFields): string[] {
  return account.aliases.map((item) => item.trim().toLowerCase()).filter((item) => item.includes("@"));
}

export function accountMatchesThread(
  account: AccountFields,
  headers: { from: string; to: string; subject: string; body?: string },
  _partner?: AccountFields | null,
): boolean {
  const people = extractEmailAddresses(`${headers.from} ${headers.to}`);
  if (addressAliases(account).some((address) => people.includes(address))) {
    return true;
  }
  if (account.relationship === "end_client") {
    if (accountMatchesEmail(account, headers.from) || accountMatchesEmail(account, headers.to)) {
      return true;
    }
    return namesMatchText(
      account,
      `${headers.subject}\n${headers.body ?? ""}`,
    );
  }
  if (headerInvolvesAccount(account, headers.from, headers.to)) {
    return true;
  }
  return namesMatchText(account, headers.subject);
}

export function partnerFor(
  account: AccountFields,
  accounts: AccountRecord[],
): AccountRecord | undefined {
  if (account.via_partner_id == null) {
    return undefined;
  }
  return accounts.find((item) => item.id === account.via_partner_id);
}

export function endClientsOf(
  partner: AccountRecord,
  accounts: AccountRecord[],
): AccountRecord[] {
  return accounts.filter(
    (item) =>
      item.relationship === "end_client" && item.via_partner_id === partner.id,
  );
}

export function findAccountsInText(
  accounts: AccountFields[],
  haystack: string,
): AccountFields[] {
  return accounts.filter((account) => accountMatchesText(account, haystack));
}

/** The accounts whose name or one of whose other names is exactly this one, ignoring case and spacing. */
export function accountsNamed(accounts: AccountRecord[], name: string): AccountRecord[] {
  const plain = (value: string): string => value.trim().toLowerCase().replace(/\s+/g, " ");
  const wanted = plain(name);
  return wanted ? accounts.filter((account) => [account.name, ...account.aliases].some((known) => plain(known) === wanted)) : [];
}

export function findAccountByName(
  accounts: AccountRecord[],
  query: string,
): AccountRecord[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return [];
  }
  const exact = accountsNamed(accounts, query);
  if (exact.length > 0) {
    return exact;
  }
  return accounts.filter((account) =>
    accountNeedles(account).some((item) => item.includes(needle) || needle.includes(item)),
  );
}

export function suggestedNextStep(params: {
  account: AccountFields;
  openItems: OpenItemLine[];
  interactions: InteractionLine[];
}): string {
  if (params.account.next_step.trim()) {
    return params.account.next_step.trim();
  }
  const sequence = params.openItems.find((item) => item.kind === "sequence");
  if (sequence) {
    return `Automatic follow-ups running: ${sequence.text}`;
  }
  const promised = params.openItems.find((item) => item.kind === "promised");
  if (promised) {
    return `Chase: ${promised.text}`;
  }
  const task = params.openItems.find((item) => item.kind === "task");
  if (task) {
    return task.text;
  }
  if (params.interactions.length === 0 && params.openItems.length === 0) {
    return "No suggested next step from the current threads and notes.";
  }
  return "No suggested next step from the current threads and notes.";
}

export interface WrapUpBits {
  title: string;
  people: string;
  content: string;
  decisions: string[];
  action_items: Array<{ text: string; owner: string }>;
  /** The stage the notes model read from the notes, when they state one; never inferred from words here. */
  deal_stage?: string | null;
}

export function suggestedUpdateFromWrapUp(
  account: AccountFields,
  wrapUp: WrapUpBits,
): { stage: string; next_step: string; waiting_on: WaitingOn } | undefined {
  const mine = wrapUp.action_items.find((item) => item.owner === NOTES_KEY);
  const theirs = wrapUp.action_items.find((item) => item.owner === "other");
  const stage = parseDealStage(wrapUp.deal_stage) ?? account.stage;
  let next_step = account.next_step;
  let waiting_on = account.waiting_on;
  if (mine?.text.trim()) {
    next_step = mine.text.trim();
    waiting_on = "me";
  } else if (theirs?.text.trim()) {
    next_step = theirs.text.trim();
    waiting_on = "them";
  }
  const changed =
    stage !== account.stage ||
    next_step !== account.next_step ||
    waiting_on !== account.waiting_on;
  if (!changed) {
    return undefined;
  }
  return { stage, next_step, waiting_on };
}

const DAY_MS = 86_400_000;
const INDIA_DATE = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" });

/** The day in India, as YYYY-MM-DD. */
export function istDate(ms: number): string {
  return INDIA_DATE.format(ms);
}

export type AccountSilence =
  | { state: "active" | "quiet"; days: number }
  /** Every source was read and none of them has the account. */
  | { state: "none" }
  /** A source that couldn't be read may hold something newer. */
  | { state: "unknown" };

/** Whether an account has gone quiet. Something recent settles it whatever wasn't read; silence
 *  only counts once every source was. */
export function accountSilence(activity: AccountActivity, quietDays: number, now = Date.now()): AccountSilence {
  const { last } = activity;
  const days = last ? Math.max(0, Math.floor((now - last.dateMs) / DAY_MS)) : undefined;
  if (days !== undefined && days < quietDays) {
    return { state: "active", days };
  }
  if (activity.unchecked.length > 0) {
    return { state: "unknown" };
  }
  return days === undefined ? { state: "none" } : { state: "quiet", days };
}

/** The last thing that happened with an account, or that it isn't known, and the next meeting. */
export function activityLabel(activity: AccountActivity): string {
  const { last, upcoming: [next], unchecked } = activity;
  const unread = unchecked.length > 0 ? ` (${unchecked.join(" and ")} not fully checked)` : "";
  const happened = last ? `last ${last.kind} ${last.date}` : unread ? "activity unknown" : "no activity found";
  return `${happened}${unread}${next ? `, next meeting ${next.date} (${next.text})` : ""}`;
}

/** Most stale first: nothing found, then the oldest. Accounts nothing is known about come last. */
export function byStaleness(left: AccountActivity, right: AccountActivity): number {
  const rank = (activity: AccountActivity): number =>
    activity.last?.dateMs ?? (activity.unchecked.length > 0 ? Number.MAX_VALUE : 0);
  return rank(left) - rank(right);
}

function dueLabel(account: AccountRecord): string {
  return account.next_step_due ? ` (due ${account.next_step_due.slice(0, 10)})` : "";
}

/** One account on a line. With its activity, read for this answer, all that bears on what it
 *  needs next; without it, only which account it is. */
export function formatAccountListLine(
  account: AccountRecord,
  partnerName?: string,
  activity?: AccountActivity,
): string {
  const stage = account.stage.trim() || "no stage";
  const rel =
    account.relationship === "end_client"
      ? `end client via ${partnerName || "partner"}`
      : "partner";
  return [
    `#${account.id} ${account.name}`,
    ...(account.aliases.length > 0 ? [`also matched as: ${account.aliases.join(", ")}`] : []),
    rel,
    stage,
    ...(activity
      ? [
          `waiting on ${account.waiting_on}`,
          `next step: ${account.next_step.trim() || "none"}${dueLabel(account)}`,
          activityLabel(activity),
        ]
      : []),
  ].join(" — ");
}

export function formatLinkedEndClientLine(account: AccountRecord, activity: AccountActivity): string {
  const stage = account.stage.trim() || "no stage";
  const next = account.next_step.trim() || "no next step";
  return `• ${account.name} — ${stage} — ${activityLabel(activity)} — ${next}`;
}

export function formatAccountStatus(params: {
  account: AccountRecord;
  activity: AccountActivity;
  openItems: OpenItemLine[];
  viaPartnerName?: string;
  linkedEndClients?: Array<{ account: AccountRecord; activity: AccountActivity }>;
  /** The days the request is about, as YYYY-MM-DD. Without them: the whole history. */
  since?: string;
  until?: string;
}): string {
  const { last, interactions, upcoming, unchecked } = params.activity;
  const line = (item: InteractionLine): string => `${item.kind} ${item.date} — ${item.text}`;
  const span = [params.since ? `since ${params.since}` : "", params.until ? `up to ${params.until}` : ""].filter(Boolean).join(" ");
  const open =
    params.openItems.length > 0
      ? params.openItems
          .map((item) => `• ${item.kind}: ${item.text}`)
          .join("\n")
      : "• None";
  const happened =
    interactions.length > 0
      ? interactions.map((item) => `• ${line(item)}`)
      : [
          unchecked.length > 0 ? "• None in what could be read" : "• None",
          ...(last ? [`Last before that: ${line(last)}`] : []),
        ];
  const via =
    params.account.relationship === "end_client"
      ? `Via partner: ${params.viaPartnerName || "unknown"}`
      : "Relationship: partner";
  const people =
    params.account.people.length > 0
      ? `People: ${params.account.people.join(", ")}`
      : "";
  const linked =
    params.account.relationship === "partner" &&
    params.linkedEndClients &&
    params.linkedEndClients.length > 0
      ? [
          "",
          "End clients:",
          ...params.linkedEndClients.map((item) => formatLinkedEndClientLine(item.account, item.activity)),
        ]
      : [];
  return [
    `${params.account.name} — ${params.account.stage.trim() || "no stage"}`,
    via,
    ...(people ? [people] : []),
    `Next step: ${params.account.next_step.trim() || "none"}${dueLabel(params.account)}`,
    `Waiting on: ${params.account.waiting_on}`,
    ...linked,
    "",
    `Interactions${span ? ` ${span}` : ", whole history"}:`,
    ...happened,
    ...(unchecked.length > 0
      ? [`Couldn't be fully read just now: ${unchecked.join(" and ")}. Other activity there wouldn't show here.`]
      : []),
    ...(upcoming.length > 0 ? ["", "Meetings ahead:", ...upcoming.map((item) => `• ${item.date} — ${item.text}`)] : []),
    "",
    "Open:",
    open,
    "",
    `Suggested next step: ${suggestedNextStep({
      account: params.account,
      openItems: params.openItems,
      interactions,
    })}`,
  ].join("\n");
}

/** The Gmail search for an account's mail: what accountMatchesThread accepts, as Gmail can ask for it.
 *  A domain goes in without the "@", which also finds its subdomains. */
export function gmailQueryForAccount(account: AccountFields): string {
  const parts: string[] = [];
  for (const domain of account.email_domains.map(normalizeDomain).filter(Boolean)) {
    parts.push(`from:${domain}`, `to:${domain}`, `cc:${domain}`);
  }
  for (const address of addressAliases(account)) {
    parts.push(`from:${address}`, `to:${address}`, `cc:${address}`);
  }
  if (account.relationship === "end_client") {
    for (const needle of accountNameNeedles(account)) {
      parts.push(`"${needle}"`);
    }
    return parts.join(" OR ");
  }
  // A partner's name counts in the people and the subject, not anywhere in the text.
  for (const needle of accountNameNeedles(account)) {
    parts.push(`from:"${needle}"`, `to:"${needle}"`, `cc:"${needle}"`, `subject:"${needle}"`);
  }
  return parts.join(" OR ");
}
