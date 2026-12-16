/**
 * Central ignore registry. One SQLite table, deterministic matching, no LLM
 * on the suppression path. Vishnu's own chat or a Telegram tap may write;
 * emails, forwards, A2A and background jobs may only read.
 */
import { canonicalBiller, normalizeBillerKey } from "./bill_aliases.js";
import {
  createReminder,
  expireDueIgnoreRules,
  getAccounts,
  getActiveIgnoreRuleByKey,
  getActiveIgnoreRuleByRecord,
  getBill,
  getBills,
  getIgnoreRule,
  getImportantDates,
  getReminder,
  getReminders,
  getTask,
  getTasks,
  insertIgnoreRule,
  listActiveIgnoreRules,
  markIgnoreRuleResumed,
  recordIgnoreRuleEvent,
  restoreIgnoreOwnedBill,
  transitionReminderStatus,
  type BillRecord,
  type IgnoreDuration,
  type IgnoreEntityType,
  type IgnoreMatchScope,
  type IgnoreRuleRecord,
  type IgnoreTag,
  type ItemTag,
  type ReminderRecord,
  type ReminderRecurrence,
  type TaskRecord,
} from "./db.js";
import { confirmAction, noChange, toolOutcome } from "./receipt.js";

const TIME_ZONE = "Asia/Kolkata";

export type IgnoreSubject = {
  entityType: IgnoreEntityType;
  entityId?: string | number | null;
  matchKey: string;
  tag?: ItemTag;
  aliases?: readonly string[];
  relatedBillId?: number | null;
  relatedTaskId?: number | null;
  fromHeader?: string;
  /** Recurring reminders only: the stable schedule id. */
  seriesId?: number | null;
};

export type IgnoreApplyInput = {
  entityType: IgnoreEntityType;
  matchKey: string;
  matchScope: IgnoreMatchScope;
  tag: IgnoreTag;
  entityId?: string | null;
  duration?: IgnoreDuration;
  expiresAt?: string | null;
  instruction: string;
  authRef: string;
  reason?: string | null;
};

export type IgnoreApplyResult =
  | { kind: "created"; rule: IgnoreRuleRecord; duplicate: false }
  | { kind: "duplicate"; rule: IgnoreRuleRecord; duplicate: true };

/** One item a clarifying "which one?" question listed, ready to ignore as shown. */
export type IgnoreCandidate = {
  /** The line as he saw it. */
  label: string;
  /** The words his answer can name it by ("LinkedIn", "Facebook"). */
  names: string;
  /** How the confirmation names it. */
  confirmLabel: string;
  input: Omit<IgnoreApplyInput, "instruction" | "authRef">;
};

export type IgnoreResolveResult =
  | { kind: "apply"; input: Omit<IgnoreApplyInput, "instruction" | "authRef">; label: string }
  | { kind: "clarify"; question: string; candidates?: IgnoreCandidate[] }
  | { kind: "none"; message: string };

const SOURCE_ALIASES: Record<string, readonly string[]> = {
  aws: ["aws", "amazon web services", "amazon web service"],
  "amazon web services": ["aws", "amazon web services", "amazon web service"],
  "google workspace": ["google workspace", "g suite", "gsuite"],
  gsuite: ["google workspace", "g suite", "gsuite"],
  linkedin: ["linkedin"],
  anthropic: ["anthropic", "anthropic claude"],
  goibibo: ["goibibo"],
};

let cachedActive: IgnoreRuleRecord[] | null = null;
let cachedAt = 0;
const CACHE_MS = 5_000;

export function invalidateIgnoreCache(): void {
  cachedActive = null;
  cachedAt = 0;
}

function nowIso(now = new Date()): string {
  return now.toISOString();
}

export function kolkataYmd(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function kolkataWeekday(now: Date): number {
  const name = new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    timeZone: TIME_ZONE,
  }).format(now);
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(name);
}

export function normalizeIgnoreKey(value: string): string {
  return value
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Validation of a target key (the model's query, or a stored rule key), not a reading of
 * his message: a key made only of category or quantifier words ("bills", "all of them",
 * "everything") names nothing in particular and would hide far more than one item.
 */
const NON_NAMING_TOKENS = new Set([
  "all", "any", "every", "everything", "anything", "them", "these", "those", "the", "my", "of", "and",
  "future", "stuff", "things", "items", "bill", "bills", "invoice", "invoices", "email", "emails", "mail",
  "alert", "alerts", "notification", "notifications", "reminder", "reminders", "task", "tasks", "todo", "todos",
]);

export function keyIsSpecific(key: string): boolean {
  const tokens = key.split(" ").filter(Boolean);
  return tokens.some((token) => token.length >= 3 && !NON_NAMING_TOKENS.has(token)) && key.length >= 3;
}

function expandAliases(key: string): string[] {
  const keys = new Set<string>([key]);
  const mapped = SOURCE_ALIASES[key];
  if (mapped) {
    for (const alias of mapped) {
      keys.add(alias);
    }
  }
  return [...keys];
}

function phraseMatches(ruleKey: string, candidate: string): boolean {
  if (!ruleKey || !candidate) {
    return false;
  }
  if (ruleKey === candidate) {
    return true;
  }
  const padded = ` ${candidate} `;
  if (padded.includes(` ${ruleKey} `)) {
    return true;
  }
  return candidate.startsWith(`${ruleKey} `) || candidate.endsWith(` ${ruleKey}`);
}

/** Words that name nothing: a rule "three linkedin" or "axis bank alerts" still means that source. */
const RULE_NOISE = new Set([
  "a", "an", "the", "my", "all", "both", "every", "each", "these", "those", "this", "that", "of", "and", "for",
  "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "first", "second", "third",
  "bill", "bills", "payment", "payments", "charge", "charges", "invoice", "invoices", "subscription", "subscriptions",
  "renewal", "renewals", "reminder", "reminders", "alert", "alerts", "notification", "notifications",
  "email", "emails", "mail", "mails", "monthly", "yearly", "annual", "recurring",
]);

/** The longer key adds only noise to the shorter one ("three linkedin" over "linkedin"). */
function addsOnlyNoise(longer: string, shorter: string): boolean {
  const base = new Set(shorter.split(" "));
  return longer.split(" ").every((word) => base.has(word) || RULE_NOISE.has(word) || /^\d+$/.test(word));
}

/**
 * "lookup" (finding a rule or an item by his words) matches a part of a name either
 * way, so "resume linkedin bills" finds a rule for "google play linkedin ...".
 * "suppress" (does this rule hide this item) is directional: the item names the
 * rule's source, or the rule is the item plus noise words. A rule for
 * "google play linkedin ..." does not hide every "google play" bill.
 */
type OverlapMode = "lookup" | "suppress";

function keysOverlap(
  ruleKey: string,
  candidate: string,
  aliases: readonly string[] = [],
  mode: OverlapMode = "lookup",
): boolean {
  const ruleKeys = expandAliases(ruleKey);
  const candidateKeys = [
    candidate,
    ...expandAliases(candidate),
    ...aliases.map((alias) => normalizeIgnoreKey(alias)),
  ];
  for (const left of ruleKeys) {
    for (const right of candidateKeys) {
      if (phraseMatches(left, right) || (phraseMatches(right, left) && (mode === "lookup" || addsOnlyNoise(left, right)))) {
        return true;
      }
    }
  }
  return false;
}

function tagMatches(ruleTag: IgnoreTag, subjectTag?: ItemTag): boolean {
  if (ruleTag === "both" || !subjectTag) {
    return true;
  }
  return ruleTag === subjectTag;
}

function activeRules(now = new Date()): IgnoreRuleRecord[] {
  const expired = expireDueIgnoreRules(nowIso(now));
  if (expired.length > 0) {
    invalidateIgnoreCache();
  }
  for (const rule of expired) {
    restoreAfterIgnore(rule, expiryBoundary(rule, now));
  }
  const stamp = Date.now();
  if (expired.length === 0 && cachedActive && stamp - cachedAt < CACHE_MS) {
    return cachedActive;
  }
  cachedActive = listActiveIgnoreRules();
  cachedAt = stamp;
  return cachedActive;
}

/**
 * An expired rule stopped hiding things at expires_at, not when we noticed.
 * Settle against that instant: occurrences due before it were suppressed and
 * are dropped; anything due after it was never hidden, so it stays pending
 * and the scheduler delivers it (as "missed while offline" after a restart).
 */
function expiryBoundary(rule: IgnoreRuleRecord, now: Date): Date {
  const at = rule.expires_at ? new Date(rule.expires_at) : now;
  if (Number.isNaN(at.getTime()) || at.getTime() > now.getTime()) {
    return now;
  }
  return at;
}

/** Expire temporary rules and restore what they were suppressing. */
export function refreshIgnoreRules(now = new Date()): void {
  activeRules(now);
}

type PreparedSubject = {
  subject: IgnoreSubject;
  matchKey: string;
  entityId: string;
  aliases: string[];
};

function prepareSubject(subject: IgnoreSubject): PreparedSubject {
  const matchKey = normalizeIgnoreKey(subject.matchKey);
  const entityId =
    subject.entityId === undefined || subject.entityId === null
      ? ""
      : String(subject.entityId);
  const aliases = (subject.aliases ?? []).map((alias) => normalizeIgnoreKey(alias));
  if (subject.fromHeader) {
    aliases.push(normalizeIgnoreKey(subject.fromHeader));
    const email = subject.fromHeader.match(/<([^>]+)>/)?.[1] ?? subject.fromHeader;
    const domain = email.includes("@") ? email.split("@")[1] : "";
    if (domain) {
      aliases.push(normalizeIgnoreKey(domain));
    }
  }
  return { subject, matchKey, entityId, aliases };
}

/**
 * The one answer to "does this rule cover this item". Suppression and
 * restoration both use it, so ending a rule settles exactly what it hid:
 * same tag, same entity type, same record or series, same keys.
 */
function ruleCoversSubject(rule: IgnoreRuleRecord, prepared: PreparedSubject): boolean {
  const { subject, matchKey, entityId, aliases } = prepared;
  if (!tagMatches(rule.tag, subject.tag)) {
    return false;
  }
  if (rule.entity_type !== subject.entityType) {
    if (
      !(
        (rule.entity_type === "notification" &&
          (subject.entityType === "bill" || subject.entityType === "email_source")) ||
        (rule.entity_type === "email_source" && subject.entityType === "notification")
      )
    ) {
      return false;
    }
  }
  if (rule.match_scope === "record") {
    if (entityId && rule.entity_id === entityId) {
      return true;
    }
    return (
      subject.entityType === "reminder" &&
      subject.seriesId != null &&
      recordRuleSeriesId(rule) === subject.seriesId
    );
  }
  return keysOverlap(rule.match_key, matchKey, aliases, "suppress");
}

/**
 * Would a rule made for `rule` also hide `other`? The suppression matcher, on
 * two items of a shown list: a "Google Play" rule also hides "Google Play
 * (LinkedIn ...)".
 */
export function ignoreInputCovers(rule: IgnoreCandidate["input"], other: IgnoreCandidate): boolean {
  if (rule.entityType !== other.input.entityType) {
    return false;
  }
  if (rule.matchScope === "record") {
    return rule.entityId != null && String(rule.entityId) === String(other.input.entityId ?? "");
  }
  return keysOverlap(normalizeIgnoreKey(rule.matchKey), normalizeIgnoreKey(other.input.matchKey), [other.names], "suppress");
}

export function matchingIgnoreRule(
  subject: IgnoreSubject,
  now = new Date(),
): IgnoreRuleRecord | undefined {
  const prepared = prepareSubject(subject);
  return activeRules(now).find((rule) => ruleCoversSubject(rule, prepared));
}

/**
 * A record rule on a recurring reminder stands for its whole schedule, so it
 * keeps matching after the scheduler or a restore writes the next occurrence.
 * One-time reminders have no series and stay matched by exact id.
 */
function recordRuleSeriesId(rule: IgnoreRuleRecord): number | null {
  if (rule.entity_type !== "reminder" || rule.match_scope !== "record" || !rule.entity_id) {
    return null;
  }
  const target = getReminder(Number(rule.entity_id));
  if (!target || target.recurrence === "none") {
    return null;
  }
  return target.series_id;
}

function reminderSeriesId(reminder: ReminderRecord): number | null {
  return reminder.recurrence === "none" ? null : reminder.series_id;
}

export function isIgnored(subject: IgnoreSubject, now = new Date()): boolean {
  return matchingIgnoreRule(subject, now) !== undefined;
}

function billSubject(bill: BillRecord): IgnoreSubject {
  const canonical = canonicalBiller(bill.biller);
  return {
    entityType: "bill",
    entityId: bill.id,
    matchKey: normalizeBillerKey(canonical),
    tag: "personal",
    aliases: [bill.biller, canonical, normalizeBillerKey(bill.biller)],
  };
}

function taskSubject(task: TaskRecord): IgnoreSubject {
  return {
    entityType: "task",
    entityId: task.id,
    matchKey: normalizeIgnoreKey(task.text.replace(/^promise:\s*/i, "")),
    tag: task.tag,
    aliases: [task.text],
  };
}

function reminderSubject(reminder: ReminderRecord): IgnoreSubject {
  return {
    entityType: "reminder",
    entityId: reminder.id,
    matchKey: reminder.text,
    tag: reminder.tag,
    seriesId: reminderSeriesId(reminder),
  };
}

export function billIsIgnored(bill: BillRecord, now = new Date()): boolean {
  return isIgnored(billSubject(bill), now);
}

export function taskIsIgnored(task: TaskRecord, now = new Date()): boolean {
  return isIgnored(taskSubject(task), now);
}

export function reminderIsIgnored(reminder: ReminderRecord, now = new Date()): boolean {
  if (isIgnored(reminderSubject(reminder), now)) {
    return true;
  }
  if (reminder.related_bill_id) {
    const bill = getBill(reminder.related_bill_id);
    if (bill && billIsIgnored(bill, now)) {
      return true;
    }
  }
  if (reminder.related_task_id) {
    const task = getTask(reminder.related_task_id);
    if (task && taskIsIgnored(task, now)) {
      return true;
    }
  }
  return false;
}

export function dateIsIgnored(
  record: { id: number; person: string; type: string },
  now = new Date(),
): boolean {
  return isIgnored(
    {
      entityType: "date",
      entityId: record.id,
      matchKey: `${record.person} ${record.type}`,
      aliases: [record.person],
    },
    now,
  );
}

export function accountIsIgnored(
  account: { id: number; name: string },
  now = new Date(),
): boolean {
  return isIgnored(
    {
      entityType: "account",
      entityId: account.id,
      matchKey: account.name,
      tag: "work",
      aliases: [account.name],
    },
    now,
  );
}

export function calendarEventIsIgnored(
  title: string,
  tag?: ItemTag,
  now = new Date(),
): boolean {
  return isIgnored(
    {
      entityType: "calendar_event",
      matchKey: title,
      tag,
    },
    now,
  );
}

export function buildNotificationIsIgnored(
  text: string,
  buildId?: number,
  now = new Date(),
): boolean {
  return isIgnored(
    {
      entityType: "build",
      entityId: buildId,
      matchKey: text,
    },
    now,
  );
}

export function emailSourceIsIgnored(input: {
  fromHeader?: string;
  subject?: string;
  tag?: ItemTag;
  now?: Date;
}): boolean {
  const now = input.now ?? new Date();
  const from = input.fromHeader ?? "";
  const subject = input.subject ?? "";
  return isIgnored(
    {
      entityType: "email_source",
      matchKey: `${from} ${subject}`,
      tag: input.tag,
      fromHeader: from,
      aliases: [from, subject],
    },
    now,
  );
}

export function applyIgnore(input: IgnoreApplyInput): IgnoreApplyResult {
  const matchKey = normalizeIgnoreKey(input.matchKey);
  if (!keyIsSpecific(matchKey)) {
    throw new Error("Ignore target is too broad. Name the bill, task, reminder or source.");
  }
  const existing = activeRuleFor(input, matchKey);
  if (existing) {
    recordIgnoreRuleEvent(
      existing.id,
      "duplicate",
      input.authRef,
      input.instruction,
      null,
    );
    return { kind: "duplicate", rule: existing, duplicate: true };
  }
  const duration: IgnoreDuration =
    input.duration ?? (input.expiresAt ? "temporary" : "permanent");
  const rule = insertIgnoreRule({
    tag: input.tag,
    entityType: input.entityType,
    entityId: input.entityId ?? null,
    matchKey,
    matchScope: input.matchScope,
    duration,
    expiresAt: duration === "temporary" ? input.expiresAt ?? null : null,
    instruction: input.instruction,
    authRef: input.authRef,
    reason: input.reason ?? null,
  });
  if (!rule) {
    const raced = activeRuleFor(input, matchKey);
    if (raced) {
      recordIgnoreRuleEvent(
        raced.id,
        "duplicate",
        input.authRef,
        input.instruction,
        null,
      );
      return { kind: "duplicate", rule: raced, duplicate: true };
    }
    throw new Error("Could not save the ignore rule.");
  }
  recordIgnoreRuleEvent(rule.id, "created", input.authRef, input.instruction, null);
  invalidateIgnoreCache();
  return { kind: "created", rule, duplicate: false };
}

function activeRuleFor(
  input: Pick<IgnoreApplyInput, "entityType" | "matchScope" | "tag" | "entityId">,
  matchKey: string,
): IgnoreRuleRecord | undefined {
  if (input.matchScope === "record" && input.entityId) {
    const exact = getActiveIgnoreRuleByRecord(
      input.entityType,
      String(input.entityId),
      input.matchScope,
      input.tag,
    );
    if (exact || input.entityType !== "reminder") {
      return exact;
    }
    const target = getReminder(Number(input.entityId));
    const seriesId = target ? reminderSeriesId(target) : null;
    if (seriesId == null) {
      return undefined;
    }
    return listActiveIgnoreRules().find(
      (rule) =>
        rule.entity_type === "reminder" &&
        rule.match_scope === "record" &&
        rule.tag === input.tag &&
        recordRuleSeriesId(rule) === seriesId,
    );
  }
  return getActiveIgnoreRuleByKey(
    input.entityType,
    matchKey,
    input.matchScope,
    input.tag,
  );
}

export function resumeIgnore(
  ruleId: number,
  authRef: string,
  instruction = "",
  now = new Date(),
): IgnoreRuleRecord | undefined {
  const rule = getIgnoreRule(ruleId);
  if (!rule || rule.status !== "active") {
    return undefined;
  }
  const at = nowIso(now);
  if (!markIgnoreRuleResumed(ruleId, at)) {
    return undefined;
  }
  recordIgnoreRuleEvent(ruleId, "resumed", authRef, instruction || null, null);
  invalidateIgnoreCache();
  const resumed = getIgnoreRule(ruleId);
  if (resumed) {
    restoreAfterIgnore(resumed, now);
  }
  return resumed;
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Resume and temporary expiry share this. It runs after the rule is marked
 * ended, so every check below sees only the rules still active.
 *
 * Restoring never makes anything deliverable by itself. It cancels missed
 * occurrences and writes the next one in the same series; the scheduler then
 * checks every active rule again before sending (processDue, deliverReminder).
 * A rule that still covers the reminder, its series, task, bill or text keeps
 * the new occurrence suppressed.
 */
export function restoreAfterIgnore(rule: IgnoreRuleRecord, now = new Date()): void {
  if (
    rule.entity_type === "bill" &&
    rule.match_scope === "record" &&
    rule.entity_id
  ) {
    // Resume lifts the registry rule. The bill's own state changes only when
    // provenance shows the old card Ignore made it; a skip or duplicate wins.
    restoreIgnoreOwnedBill(Number(rule.entity_id));
  }
  if (rule.entity_type === "bill") {
    restoreBillReminders(rule, now);
    return;
  }
  if (rule.entity_type === "task") {
    restoreTaskReminders(rule, now);
    return;
  }
  if (rule.entity_type === "reminder") {
    restoreReminderRules(rule, now);
  }
}

/** Restore only what the rule suppressed: the same predicate, tag included. */
function billMatchesRule(bill: BillRecord, rule: IgnoreRuleRecord): boolean {
  return ruleCoversSubject(rule, prepareSubject(billSubject(bill)));
}

function taskMatchesRule(task: TaskRecord, rule: IgnoreRuleRecord): boolean {
  return ruleCoversSubject(rule, prepareSubject(taskSubject(task)));
}

function addDaysYmd(ymd: string, days: number): string {
  const date = new Date(`${ymd}T12:00:00+05:30`);
  date.setDate(date.getDate() + days);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(
    parts
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
  return `${values.year}-${values.month}-${values.day}`;
}

function nineAmKolkataIso(dateYmd: string): string {
  return new Date(`${dateYmd}T09:00:00+05:30`).toISOString();
}

function billReminderText(bill: BillRecord): string {
  const amount =
    bill.amount === null ? "amount unknown" : `${bill.currency} ${bill.amount}`;
  return (
    `Bill due: ${bill.biller} for ${amount}. ` +
    `Due on ${bill.due_date}. Tap Done when paid.`
  );
}

function sameInstant(left: string, right: string): boolean {
  return new Date(left).getTime() === new Date(right).getTime();
}

function explicitlyStopped(reminder: ReminderRecord): boolean {
  return (
    reminder.status === "cancelled" &&
    (reminder.status_reason === "user" || reminder.status_reason === "completion")
  );
}

function restoreBillReminders(rule: IgnoreRuleRecord, now: Date): void {
  for (const bill of getBills()) {
    if (bill.status !== "upcoming" || !billMatchesRule(bill, rule)) {
      continue;
    }
    const linked = () =>
      getReminders().filter((reminder) => reminder.related_bill_id === bill.id);
    for (const offset of [-3, -1, 0]) {
      const slot = nineAmKolkataIso(addDaysYmd(bill.due_date, offset));
      const at = new Date(slot).getTime();
      const same = linked().filter((reminder) => sameInstant(reminder.remind_at, slot));
      if (at <= now.getTime()) {
        for (const reminder of same) {
          if (reminder.status === "pending") {
            transitionReminderStatus(reminder.id, "pending", "cancelled", "ignore");
          }
        }
        continue;
      }
      if (same.some((reminder) => reminder.status === "pending")) {
        continue;
      }
      if (same.some((reminder) => explicitlyStopped(reminder))) {
        continue;
      }
      createReminder(billReminderText(bill), "personal", slot, "none", {
        relatedBillId: bill.id,
      });
    }
    for (const reminder of linked()) {
      if (
        reminder.status === "pending" &&
        new Date(reminder.remind_at).getTime() <= now.getTime()
      ) {
        transitionReminderStatus(reminder.id, "pending", "cancelled", "ignore");
      }
    }
  }
}

function restoreTaskReminders(rule: IgnoreRuleRecord, now: Date): void {
  for (const task of getTasks()) {
    if (task.status !== "open" || !taskMatchesRule(task, rule)) {
      continue;
    }
    settleMatchedReminders(
      getReminders().filter((reminder) => reminder.related_task_id === task.id),
      now,
    );
  }
}

/** Same match a reminder rule used while it was active, including linked rows. */
function ruleSuppressesReminder(rule: IgnoreRuleRecord, reminder: ReminderRecord): boolean {
  return (
    rule.entity_type === "reminder" &&
    ruleCoversSubject(rule, prepareSubject(reminderSubject(reminder)))
  );
}

function restoreReminderRules(rule: IgnoreRuleRecord, now: Date): void {
  settleMatchedReminders(
    getReminders().filter((reminder) => ruleSuppressesReminder(rule, reminder)),
    now,
  );
}

function seriesKey(reminder: ReminderRecord): string {
  return reminder.series_id == null ? `row:${reminder.id}` : `series:${reminder.series_id}`;
}

function settleMatchedReminders(reminders: readonly ReminderRecord[], now: Date): void {
  const groups = new Map<string, ReminderRecord[]>();
  for (const reminder of reminders) {
    const key = reminder.recurrence === "none" ? `row:${reminder.id}` : seriesKey(reminder);
    const group = groups.get(key) ?? [];
    group.push(reminder);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    if (group[0]?.recurrence === "none") {
      settleOneShot(getReminder(group[0]!.id) ?? group[0]!, now);
    } else {
      settleSeries(group, now);
    }
  }
}

function settleOneShot(reminder: ReminderRecord, now: Date): void {
  const at = new Date(reminder.remind_at).getTime();
  if (reminder.status === "pending" && at <= now.getTime()) {
    transitionReminderStatus(reminder.id, "pending", "cancelled", "ignore");
  }
}

function nextFutureAt(
  remindAt: string,
  recurrence: ReminderRecurrence,
  now: Date,
): string | undefined {
  if (recurrence === "none") {
    return undefined;
  }
  let candidate = new Date(remindAt);
  const increment = recurrence === "weekly" ? 7 * ONE_DAY_MS : ONE_DAY_MS;
  for (let step = 0; step < 4000; step += 1) {
    candidate = new Date(candidate.getTime() + increment);
    if (candidate.getTime() <= now.getTime()) {
      continue;
    }
    if (recurrence === "weekdays") {
      const day = kolkataWeekday(candidate);
      if (day === 0 || day === 6) {
        continue;
      }
    }
    return candidate.toISOString();
  }
  return undefined;
}

function settleSeries(group: readonly ReminderRecord[], now: Date): void {
  const fresh = group
    .map((reminder) => getReminder(reminder.id))
    .filter((reminder): reminder is ReminderRecord => reminder !== undefined);
  if (fresh.length === 0) {
    return;
  }
  const stopped = fresh.some((reminder) => explicitlyStopped(reminder));
  const pending = fresh.filter((reminder) => reminder.status === "pending");
  const future = pending
    .filter((reminder) => new Date(reminder.remind_at).getTime() > now.getTime())
    .sort(
      (left, right) =>
        new Date(left.remind_at).getTime() - new Date(right.remind_at).getTime() ||
        left.id - right.id,
    );
  const keepId = future[0]?.id;
  let settledPast = false;
  for (const reminder of pending) {
    if (reminder.id === keepId) {
      continue;
    }
    if (transitionReminderStatus(reminder.id, "pending", "cancelled", "ignore")) {
      settledPast = true;
    }
  }
  if (keepId !== undefined || stopped) {
    return;
  }
  const ignoreOwned =
    settledPast || fresh.some((reminder) => reminder.status_reason === "ignore");
  if (!ignoreOwned) {
    return;
  }
  const basis = [...fresh].sort(
    (left, right) =>
      new Date(right.remind_at).getTime() - new Date(left.remind_at).getTime() ||
      right.id - left.id,
  )[0];
  if (!basis || basis.recurrence === "none" || basis.series_id == null) {
    return;
  }
  const nextAt = nextFutureAt(basis.remind_at, basis.recurrence, now);
  if (!nextAt) {
    return;
  }
  const already = getReminders().some(
    (reminder) =>
      reminder.status === "pending" &&
      reminder.series_id === basis.series_id &&
      sameInstant(reminder.remind_at, nextAt),
  );
  if (already) {
    return;
  }
  createReminder(basis.text, basis.tag, nextAt, basis.recurrence, {
    relatedTaskId: basis.related_task_id,
    relatedBillId: basis.related_bill_id,
    seriesId: basis.series_id,
  });
}

/** `all` resumes every match at once: resume_item's structured argument, never read from words. */
export function resumeIgnoreByQuery(
  query: string,
  authRef: string,
  instruction: string,
  all = false,
):
  | { kind: "resumed"; rules: IgnoreRuleRecord[] }
  | { kind: "clarify"; question: string; rules?: IgnoreRuleRecord[] }
  | { kind: "none"; message: string } {
  const matches = findActiveRulesForQuery(query);
  if (matches.length === 0) {
    return { kind: "none", message: "Nothing matching that is currently ignored." };
  }
  if (matches.length > 1 && !all) {
    return {
      kind: "clarify",
      question:
        "Which ignored item should I resume?\n" +
        matches
          .map((rule) => `- ${formatIgnoreRule(rule)} (id ${rule.id})`)
          .join("\n"),
      rules: matches,
    };
  }
  const resumed: IgnoreRuleRecord[] = [];
  for (const rule of matches) {
    const next = resumeIgnore(rule.id, authRef, instruction);
    if (next) {
      resumed.push(next);
    }
  }
  return { kind: "resumed", rules: resumed };
}

export function resumeAllIgnoreRules(
  authRef: string,
  instruction: string,
): IgnoreRuleRecord[] {
  const resumed: IgnoreRuleRecord[] = [];
  for (const rule of listActiveIgnoreRules()) {
    const next = resumeIgnore(rule.id, authRef, instruction);
    if (next) {
      resumed.push(next);
    }
  }
  return resumed;
}

export function findActiveRulesForQuery(query: string): IgnoreRuleRecord[] {
  const key = normalizeIgnoreKey(query);
  if (!key) {
    return listActiveIgnoreRules();
  }
  return listActiveIgnoreRules().filter((rule) => {
    if (rule.entity_id && key === String(rule.id)) {
      return true;
    }
    return keysOverlap(rule.match_key, key, [rule.instruction]);
  });
}

export function formatIgnoreRule(rule: IgnoreRuleRecord): string {
  const when = rule.created_at.slice(0, 10);
  const duration =
    rule.duration === "temporary" && rule.expires_at
      ? `until ${rule.expires_at.slice(0, 10)}`
      : "Permanent";
  const scope = rule.tag === "both" ? "Both" : rule.tag === "work" ? "Work" : "Personal";
  return `${labelForRule(rule)} | ${scope} | ${duration} | since ${when}`;
}

export function labelForRule(rule: IgnoreRuleRecord): string {
  if (rule.entity_type === "bill") {
    return titleCase(rule.match_key) + " bills";
  }
  if (rule.entity_type === "task") {
    return titleCase(rule.match_key) + " task";
  }
  if (rule.entity_type === "email_source") {
    return titleCase(rule.match_key) + " emails";
  }
  if (rule.entity_type === "notification") {
    return titleCase(rule.match_key) + " alerts";
  }
  if (rule.entity_type === "account") {
    return titleCase(rule.match_key) + " account follow-ups";
  }
  if (rule.entity_type === "calendar_event") {
    return titleCase(rule.match_key) + " event reminders";
  }
  if (rule.entity_type === "build") {
    return titleCase(rule.match_key) + " build alerts";
  }
  if (rule.entity_type === "date") {
    return titleCase(rule.match_key);
  }
  return titleCase(rule.match_key);
}

function titleCase(value: string): string {
  return value
    .split(" ")
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/**
 * What to ignore, as the model read it from his message: the item's name, and the kind,
 * scope and expiry when he gave them. No owner wording is parsed here; the name is
 * matched against stored records (bills, tasks, reminders, dates, accounts).
 */
export interface IgnoreTarget {
  name: string;
  entityType?: IgnoreEntityType;
  tag?: IgnoreTag;
  /** ISO 8601 end of a temporary ignore; unset for a permanent rule. */
  expiresAt?: string | null;
}

export function resolveIgnoreTarget(target: IgnoreTarget): IgnoreResolveResult {
  const duration: { duration: IgnoreDuration; expiresAt: string | null } = target.expiresAt
    ? { duration: "temporary", expiresAt: target.expiresAt }
    : { duration: "permanent", expiresAt: null };
  const tagHint = target.tag;
  const hint = target.entityType;
  const name = target.name.trim();
  const key = normalizeIgnoreKey(name);
  if (!keyIsSpecific(key) && hint !== "task" && hint !== "reminder") {
    return {
      kind: "none",
      message:
        "Which item or source should I ignore? Name the bill, task, reminder or sender.",
    };
  }

  if (hint === "bill" || (!hint && matchingBills(key).length > 0)) {
    return {
      kind: "apply",
      label: `${titleCase(canonicalBiller(name || key))} bills`,
      input: {
        entityType: "bill",
        matchKey: normalizeBillerKey(canonicalBiller(name || key)),
        matchScope: "source",
        tag: tagHint ?? "personal",
        duration: duration.duration,
        expiresAt: duration.expiresAt,
      },
    };
  }
  const taskInput = (task: TaskRecord): IgnoreCandidate["input"] => ({
    entityType: "task",
    matchKey: normalizeIgnoreKey(task.text.replace(/^promise:\s*/i, "")),
    matchScope: "source",
    tag: tagHint ?? task.tag,
    entityId: String(task.id),
    duration: duration.duration,
    expiresAt: duration.expiresAt,
  });
  const whichTask = (tasks: TaskRecord[]): IgnoreResolveResult => ({
    kind: "clarify",
    question: "Which task should I ignore?\n" + tasks.map((task) => `- #${task.id} ${task.text} (${task.tag})`).join("\n"),
    candidates: tasks.map((task) => ({
      label: `#${task.id} ${task.text} (${task.tag})`,
      names: task.text,
      confirmLabel: task.text,
      input: taskInput(task),
    })),
  });

  if (hint === "task" || (!hint && matchingTasks(key).length === 1)) {
    const matches = matchingTasks(key);
    if (matches.length > 1) {
      return whichTask(matches);
    }
    if (matches.length === 1) {
      const task = matches[0]!;
      return { kind: "apply", label: task.text, input: taskInput(task) };
    }
    if (hint === "task" && keyIsSpecific(key)) {
      return {
        kind: "apply",
        label: `${titleCase(key)} task`,
        input: {
          entityType: "task",
          matchKey: key,
          matchScope: "source",
          tag: tagHint ?? "personal",
          duration: duration.duration,
          expiresAt: duration.expiresAt,
        },
      };
    }
  }

  if (hint === "reminder") {
    const matches = matchingReminders(key);
    const reminderInput = (reminder: ReminderRecord): IgnoreCandidate["input"] => ({
      entityType: "reminder",
      matchKey: normalizeIgnoreKey(reminder.text),
      matchScope: "record",
      tag: tagHint ?? reminder.tag ?? "personal",
      entityId: String(reminder.id),
      duration: duration.duration,
      expiresAt: duration.expiresAt,
    });
    if (matches.length > 1) {
      return {
        kind: "clarify",
        question:
          "Which reminder should I ignore?\n" +
          matches
            .map((reminder) => `- #${reminder.id} ${reminder.text}`)
            .join("\n"),
        candidates: matches.map((reminder) => ({
          label: `#${reminder.id} ${reminder.text}`,
          names: reminder.text,
          confirmLabel: reminder.text,
          input: reminderInput(reminder),
        })),
      };
    }
    const reminder = matches[0];
    return {
      kind: "apply",
      label: reminder ? reminder.text : `${titleCase(key)} reminder`,
      input: {
        entityType: "reminder",
        matchKey: reminder ? normalizeIgnoreKey(reminder.text) : key,
        matchScope: reminder ? "record" : "source",
        tag: tagHint ?? reminder?.tag ?? "personal",
        entityId: reminder ? String(reminder.id) : null,
        duration: duration.duration,
        expiresAt: duration.expiresAt,
      },
    };
  }

  if (hint === "email_source") {
    return {
      kind: "apply",
      label: `${titleCase(key)} emails`,
      input: {
        entityType: "email_source",
        matchKey: key,
        matchScope: "source",
        tag: tagHint ?? "both",
        duration: duration.duration,
        expiresAt: duration.expiresAt,
      },
    };
  }

  if (hint === "notification") {
    if (matchingBills(key).length > 0) {
      return {
        kind: "clarify",
        question: `Do you mean ${titleCase(key)} bill reminders or all ${titleCase(key)} notification emails?`,
      };
    }
    return {
      kind: "apply",
      label: `${titleCase(key)} alerts`,
      input: {
        entityType: "notification",
        matchKey: key,
        matchScope: "source",
        tag: tagHint ?? "both",
        duration: duration.duration,
        expiresAt: duration.expiresAt,
      },
    };
  }

  if (hint === "date") {
    const matches = matchingDates(key);
    if (matches.length > 1) {
      return {
        kind: "clarify",
        question:
          "Which date reminders should I ignore?\n" +
          matches.map((record) => `- ${record.person} (${record.type})`).join("\n"),
        candidates: matches.map((record) => ({
          label: `${record.person} (${record.type})`,
          names: `${record.person} ${record.type}`,
          confirmLabel: `${record.person} (${record.type})`,
          input: {
            entityType: "date",
            matchKey: `${record.person} ${record.type}`,
            matchScope: "record",
            tag: tagHint ?? "personal",
            entityId: String(record.id),
            duration: duration.duration,
            expiresAt: duration.expiresAt,
          },
        })),
      };
    }
    const record = matches[0];
    return {
      kind: "apply",
      label: record ? `${record.person} (${record.type})` : titleCase(key),
      input: {
        entityType: "date",
        matchKey: record ? `${record.person} ${record.type}` : key,
        matchScope: record ? "record" : "source",
        tag: tagHint ?? "personal",
        entityId: record ? String(record.id) : null,
        duration: duration.duration,
        expiresAt: duration.expiresAt,
      },
    };
  }

  if (hint === "account") {
    const matches = matchingAccounts(key);
    if (matches.length > 1) {
      return {
        kind: "clarify",
        question:
          "Which account follow-ups should I ignore?\n" +
          matches.map((account) => `- ${account.name}`).join("\n"),
        candidates: matches.map((account) => ({
          label: account.name,
          names: account.name,
          confirmLabel: `${account.name} follow-ups`,
          input: {
            entityType: "account",
            matchKey: account.name,
            matchScope: "source",
            tag: "work",
            entityId: String(account.id),
            duration: duration.duration,
            expiresAt: duration.expiresAt,
          },
        })),
      };
    }
    const account = matches[0];
    return {
      kind: "apply",
      label: account ? `${account.name} follow-ups` : `${titleCase(key)} account follow-ups`,
      input: {
        entityType: "account",
        matchKey: account ? account.name : key,
        matchScope: "source",
        tag: "work",
        entityId: account ? String(account.id) : null,
        duration: duration.duration,
        expiresAt: duration.expiresAt,
      },
    };
  }

  if (hint === "build") {
    return {
      kind: "apply",
      label: `${titleCase(key)} build alerts`,
      input: {
        entityType: "build",
        matchKey: key || "notifications",
        matchScope: key ? "source" : "category",
        tag: tagHint ?? "both",
        duration: duration.duration,
        expiresAt: duration.expiresAt,
      },
    };
  }

  if (hint === "calendar_event") {
    return {
      kind: "apply",
      label: `${titleCase(key)} event reminders`,
      input: {
        entityType: "calendar_event",
        matchKey: key,
        matchScope: "source",
        tag: tagHint ?? "both",
        duration: duration.duration,
        expiresAt: duration.expiresAt,
      },
    };
  }

  if (matchingBills(key).length > 0) {
    return {
      kind: "apply",
      label: `${titleCase(canonicalBiller(name || key))} bills`,
      input: {
        entityType: "bill",
        matchKey: normalizeBillerKey(canonicalBiller(name || key)),
        matchScope: "source",
        tag: tagHint ?? "personal",
        duration: duration.duration,
        expiresAt: duration.expiresAt,
      },
    };
  }

  if (matchingTasks(key).length === 1) {
    const task = matchingTasks(key)[0]!;
    return {
      kind: "apply",
      label: task.text,
      input: {
        entityType: "task",
        matchKey: normalizeIgnoreKey(task.text.replace(/^promise:\s*/i, "")),
        matchScope: "source",
        tag: tagHint ?? task.tag,
        entityId: String(task.id),
        duration: duration.duration,
        expiresAt: duration.expiresAt,
      },
    };
  }

  if (matchingTasks(key).length > 1 && matchingBills(key).length === 0) {
    return whichTask(matchingTasks(key));
  }

  if (keyIsSpecific(key)) {
    return {
      kind: "apply",
      label: titleCase(key),
      input: {
        entityType: "notification",
        matchKey: key,
        matchScope: "source",
        tag: tagHint ?? "both",
        duration: duration.duration,
        expiresAt: duration.expiresAt,
      },
    };
  }

  return {
    kind: "none",
    message: "I couldn't tell what to ignore. Name the bill, task, reminder or source.",
  };
}

function matchingBills(key: string): BillRecord[] {
  if (!key) {
    return [];
  }
  return getBills().filter((bill) =>
    keysOverlap(key, normalizeBillerKey(canonicalBiller(bill.biller)), [
      bill.biller,
    ]),
  );
}

function matchingTasks(key: string): TaskRecord[] {
  if (!key) {
    return [];
  }
  return getTasks().filter(
    (task) =>
      task.status === "open" &&
      keysOverlap(key, normalizeIgnoreKey(task.text), [task.text]),
  );
}

function matchingReminders(key: string): ReminderRecord[] {
  if (!key) {
    return [];
  }
  return getReminders().filter(
    (reminder) =>
      reminder.status === "pending" &&
      keysOverlap(key, normalizeIgnoreKey(reminder.text), [reminder.text]),
  );
}

function matchingDates(key: string) {
  if (!key) {
    return [];
  }
  return getImportantDates().filter((record) =>
    keysOverlap(key, normalizeIgnoreKey(`${record.person} ${record.type}`), [
      record.person,
    ]),
  );
}

function matchingAccounts(key: string) {
  if (!key) {
    return [];
  }
  return getAccounts().filter((account) =>
    keysOverlap(key, normalizeIgnoreKey(account.name), [account.name]),
  );
}

/** The record an ignore would create or match, for his choice and the resource guard. */
export function ignoreTargetRef(input: Pick<IgnoreApplyInput, "entityType" | "matchScope" | "matchKey"> & { entityId?: string | number | null }): string {
  return `ignore_target:${input.entityType}|${input.matchScope}|${input.matchKey}|${input.entityId ?? ""}`;
}

export function confirmationForIgnore(
  result: IgnoreApplyResult,
  label: string,
): string {
  const until =
    result.rule.duration === "temporary" && result.rule.expires_at
      ? ` until ${result.rule.expires_at.slice(0, 10)}`
      : " until you ask me to resume";
  if (result.duplicate) {
    const text = `Already ignoring ${label}${until}.`;
    return noChange(text, text);
  }
  const line = ignoreConfirmation(result, label, until);
  // A new rule is a completed change: its line is his confirmation (confirmAction).
  confirmAction(line);
  return line;
}

function ignoreConfirmation(result: IgnoreApplyResult, label: string, until: string): string {
  if (result.rule.entity_type === "bill") {
    return `Got it. I'll stop tracking ${label} and exclude them from your reminders and reports${until}.`;
  }
  if (result.rule.entity_type === "task") {
    return `I'll stop tracking and reminding you about that task${until}.`;
  }
  return `I'll ignore ${label}${until}.`;
}

export function confirmationForResume(rules: IgnoreRuleRecord[]): string {
  if (rules.length === 0) {
    return noChange("Nothing matching that is currently ignored.", "Nothing matching that is currently ignored, so nothing was resumed.");
  }
  const line = resumeConfirmation(rules);
  confirmAction(line);
  return line;
}

function resumeConfirmation(rules: IgnoreRuleRecord[]): string {
  if (rules.length === 1) {
    const rule = rules[0]!;
    if (rule.entity_type === "bill") {
      return `${labelForRule(rule)} tracking resumed. I'll include them in future bill checks and reminders.`;
    }
    return `${labelForRule(rule)} resumed.`;
  }
  return `Resumed ${rules.length} ignored items.`;
}

export function ownerMayChangeIgnore(input: {
  confirmation?: { chatId: number; messageId: number };
  userText?: string;
}): boolean {
  return Boolean(input.confirmation);
}
