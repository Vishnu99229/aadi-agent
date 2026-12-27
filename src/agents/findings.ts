import { accountsNamed, type AccountRecord } from "../account_logic.js";
import type { DependencyResult } from "./handle.js";
import type { BriefFact } from "./job_brief.js";
import { words } from "./owner_request.js";
import type { Finding, OtherNames } from "./protocol.js";
import { parseRef, sameSource, type ResourceRef } from "./refs.js";
import { QUOTE_FOUND, SOURCE_OPENED } from "./research.js";

/**
 * What code does with the findings agents report: each is kept once, tied to an earlier step's
 * findings on the same source, and its client recognised under another name. Then all of a job's
 * are listed by client and matter. Names, sources and order only: what a finding says, and whether
 * it is right, is the agents' and Aadi's to judge.
 */

function sameText(a: string, b: string): boolean {
  return words(a).join(" ") === words(b).join(" ");
}

/** Adds a finding to a report. One that already says this from the same source is completed instead,
 *  with what the later one gives, so nothing stands in a report twice. */
export function addFinding(into: Finding[], finding: Finding): void {
  const at = into.findIndex((other) => sameText(other.statement, finding.statement) &&
    (!other.ref || !finding.ref || sameSource(other.ref, finding.ref)));
  if (at < 0) {
    into.push(finding);
    return;
  }
  const { quote_check: checked, ...before } = into[at]!;
  // A quote checked before the task paused stays checked only while it is the same quote.
  const same = finding.quote === undefined || finding.quote === before.quote;
  into[at] = { ...before, ...finding, ...(checked && same ? { quote_check: checked } : {}) };
}

/** Where this agent had been given this source: an earlier step's findings, by their numbers, or
 *  Aadi's own brief. What it reports from there is no independent find. */
export function alreadyIn(ref: ResourceRef | undefined, earlier: Record<string, DependencyResult>, facts: readonly BriefFact[] = []): string[] {
  if (!ref) return [];
  return [
    ...Object.values(earlier)
      .flatMap((step) => (Array.isArray(step.output?.findings) ? (step.output.findings as Finding[]) : []))
      .flatMap((finding) => (finding.id && finding.ref && sameSource(finding.ref, ref) ? [finding.id] : [])),
    ...(facts.some((fact) => fact.ref && sameSource(fact.ref, ref)) ? ["Aadi's brief"] : []),
  ];
}

/** A finding as a model reads it. Most checks find nothing wrong, so one is told only where it does. */
export function findingView({ source_check: source, quote_check: quote, ...finding }: Finding): Finding {
  return {
    ...finding,
    ...(source && source !== SOURCE_OPENED ? { source_check: source } : {}),
    ...(quote && quote !== QUOTE_FOUND ? { quote_check: quote } : {}),
  };
}

/** What was looked at, with how many of the report's quotes stand in the sources they name. */
export function coverageText(line: string, findings: readonly Finding[] = []): string {
  const quoted = findings.filter(({ quote }) => quote);
  const found = quoted.filter(({ quote_check: check }) => check === QUOTE_FOUND).length;
  return quoted.length > 0 ? `${line}; quotes that stand in the source they name: ${found} of ${quoted.length}` : line;
}

/** A client name as it may stand in his accounts: whole, or as either part of "Name (Other name)" and "Name / Other". */
function accountSpellings(name: string): string[] {
  return [name, ...name.split(/[()/]/)].map((part) => part.trim()).filter(Boolean);
}

/** His one account with this name or other name. None when it fits no account, or more than one. */
export function accountNamed(name: string | undefined, accounts: readonly AccountRecord[]): AccountRecord | undefined {
  if (!name) return undefined;
  const found = new Map(accountSpellings(name).flatMap((spelling) => accountsNamed([...accounts], spelling)).map((account) => [account.id, account]));
  return found.size === 1 ? [...found.values()][0] : undefined;
}

/** One client of a job: its account and every name it has in the reports, and its findings' numbers. */
interface Client {
  account?: AccountRecord;
  names: Map<string, string>;
  matters: Map<string, { name: string; ids: string[] }>;
  /** Findings that name no matter. */
  other: string[];
}

/**
 * All of a job's findings by client, one line for each: its names, then the numbers of what was
 * found on each of its matters, whichever agent found it. Two names are one client when his
 * accounts say so, or when an agent reports them as the same and his accounts don't keep them
 * apart. Nothing is written to the accounts, and no two matters are ever joined.
 */
export function clientLines(
  reports: ReadonlyArray<{ findings?: readonly Finding[]; otherNames?: readonly OtherNames[] }>,
  accounts: readonly AccountRecord[],
): string[] {
  const clients: Client[] = [];
  const clientOf = (name: string): Client => {
    const key = words(name).join(" ");
    const account = accountNamed(name, accounts);
    let client = clients.find((item) => item.names.has(key) || (account !== undefined && item.account?.id === account.id));
    if (!client) {
      client = { ...(account ? { account } : {}), names: new Map(), matters: new Map(), other: [] };
      clients.push(client);
    }
    if (!client.names.has(key)) client.names.set(key, name.trim());
    return client;
  };
  for (const { client, names } of reports.flatMap(({ otherNames = [] }) => otherNames)) {
    for (const name of names) {
      const [one, two] = [clientOf(client), clientOf(name)];
      if (one === two || (one.account && two.account)) continue;
      one.account ??= two.account;
      for (const [key, spelled] of two.names) one.names.set(key, spelled);
      clients.splice(clients.indexOf(two), 1);
    }
  }
  for (const { id, client: name, matter } of reports.flatMap(({ findings = [] }) => findings)) {
    if (!id || !name) continue;
    const client = clientOf(name);
    if (!matter) {
      client.other.push(id);
      continue;
    }
    const key = words(matter).join(" ");
    const about = client.matters.get(key) ?? { name: matter, ids: [] };
    about.ids.push(id);
    client.matters.set(key, about);
  }
  return clients.flatMap(({ account, names, matters, other }) => {
    const [first = ""] = names.values();
    const main = account?.name ?? first;
    const others = [...names.values()].filter((name) => name.toLowerCase() !== main.toLowerCase());
    const found = [
      ...[...matters.values()].map(({ name, ids }) => `${name}: ${ids.join(", ")}`),
      ...(other.length > 0 ? [`${matters.size > 0 ? "no matter named: " : ""}${other.join(", ")}`] : []),
    ];
    return found.length > 0 ? [`${main}${others.length > 0 ? ` (also ${others.join(", ")})` : ""}: ${found.join("; ")}`] : [];
  });
}

/** Other names of a client as an agent gave them. */
export function otherNamesFrom(value: unknown): OtherNames[] {
  return (Array.isArray(value) ? value : []).flatMap((item): OtherNames[] => {
    const { client, names, ref } = (item ?? {}) as { client?: unknown; names?: unknown; ref?: unknown };
    const given: unknown[] = Array.isArray(names) ? names : [names];
    const others = given.filter((name): name is string => typeof name === "string" && name.trim() !== "").map((name) => name.trim());
    return typeof client === "string" && client.trim() && others.length > 0
      ? [{ client: client.trim(), names: others, ...(typeof ref === "string" && parseRef(ref) ? { ref } : {}) }]
      : [];
  });
}
