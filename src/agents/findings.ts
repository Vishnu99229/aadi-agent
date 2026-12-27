import { accountsNamed, type AccountRecord } from "../account_logic.js";
import type { DependencyResult } from "./handle.js";
import { words } from "./owner_request.js";
import type { Finding, OtherNames } from "./protocol.js";
import { parseRef, sameSource, type ResourceRef } from "./refs.js";

/**
 * What code does with the findings agents report: each is kept once, tied to an earlier step's
 * findings on the same source, and its client recognised under another name. Names and sources
 * only. What a finding says, and whether it is right, is the agents' and Aadi's to judge.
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

/** The findings of earlier steps on this source, by their ids: this agent was given them. */
export function alreadyIn(ref: ResourceRef | undefined, earlier: Record<string, DependencyResult>): string[] {
  if (!ref) return [];
  return Object.values(earlier)
    .flatMap((step) => (Array.isArray(step.output?.findings) ? (step.output.findings as Finding[]) : []))
    .flatMap((finding) => (finding.id && finding.ref && sameSource(finding.ref, ref) ? [finding.id] : []));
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
