import { config } from "../config.js";

/**
 * Lead lookup in the company CRM, whichever CRM that is. Read-only: this interface has no
 * way to change a record. Aadi's own Epicode accounts (accounts.ts) are separate records and
 * are never read or written here.
 *
 * A provider says which of three things happened, and they are never merged: it found leads
 * (and whether that is all of them), it searched and found none, or the search failed and
 * nothing is known.
 */
export interface CrmLead {
  id: string;
  name: string;
  company: string;
  status: string;
  /** The last digits only: enough to tell two leads apart, never the number. */
  phoneEnding: string;
  /** Already turned into a contact, account or deal in the CRM. */
  converted: boolean;
  /** "approved", or the CRM's own word for another state, known here or not. Empty when the
   *  CRM didn't give one, which is not the same as either. */
  approval: string;
}

/** One kind of search at a time. */
export type LeadSearch =
  /** Whole words of the name, the company or both ("" leaves one out), in those fields only. */
  | { by: "identity"; name: string; company: string }
  /** Every word must match, part of a word is enough, and any field of the lead counts: one
   *  lead's email can hold another lead's name. */
  | { by: "text"; value: string }
  | { by: "email"; value: string }
  | { by: "phone"; value: string };

export type LeadSearchFailure =
  | "not_configured"
  | "unauthorized"
  | "timeout"
  | "unavailable"
  /** The CRM answered that it won't run this search. */
  | "rejected"
  /** An answer this code can't read. It is never taken for "no match". */
  | "unexpected_reply";

export type LeadSearchResult =
  | {
      kind: "found";
      leads: CrmLead[];
      /** complete: the CRM returned no more for this search. more: later pages have others. partial: part of
       *  the reply could not be read, or the CRM didn't say whether there are others. */
      coverage: "complete" | "more" | "partial";
    }
  /** The search returned nothing. That does not prove the lead is not in the CRM. */
  | { kind: "none" }
  /** code: the CRM's own error code or an HTTP status, never its message. */
  | { kind: "failed"; reason: LeadSearchFailure; code?: string };

type Failed = Extract<LeadSearchResult, { kind: "failed" }>;

/** One lead as it is now, read by id: what a call card shows and what is compared again
 *  just before dialling. */
export interface CallableLead {
  id: string;
  name: string;
  company: string;
  /** Last digits of its Phone field. Empty when it holds no usable number. */
  phoneEnding: string;
  /** Changes when any of the lead's numbers does. The numbers themselves are not in it. */
  numberKey: string;
}

export type LeadReadResult = { kind: "lead"; lead: CallableLead } | { kind: "none" } | Failed;

/** A call the CRM lists under a lead. Nothing in it says who or what placed the call. */
export interface CrmCall {
  startedAt: string;
  outbound: boolean;
  durationSeconds?: number;
  /** The CRM's own word. It has been seen to say Completed for calls nobody answered. */
  status: string;
  summary: string;
}

/** complete: every call the CRM lists was read. Otherwise some may be missing here. */
export type CrmCallsResult = { kind: "calls"; calls: CrmCall[]; complete: boolean } | { kind: "none" } | Failed;

export interface CrmLeadProvider {
  readonly name: string;
  // None of these throws for a CRM or network problem: they return `failed`.
  searchLeads(search: LeadSearch, page: number): Promise<LeadSearchResult>;
  readLead(id: string): Promise<LeadReadResult>;
  /** Newest first. */
  listCalls(leadId: string): Promise<CrmCallsResult>;
}

/** The configured CRM. Loaded on first use, so nothing of it runs while lookup is off. */
async function provider(): Promise<CrmLeadProvider> {
  const { zohoLeadProvider } = await import("./zoho_mcp.js");
  return zohoLeadProvider(config.zohoMcpUrl);
}

/** Logs the outcome and counts only: never the search, a lead, or an error's text. */
export async function searchCrmLeads(search: LeadSearch, page: number): Promise<LeadSearchResult> {
  const crm = await provider();
  const startedAt = Date.now();
  const result = await crm.searchLeads(search, page);
  const detail =
    result.kind === "found"
      ? ` count=${result.leads.length} coverage=${result.coverage}`
      : result.kind === "failed"
        ? ` reason=${result.reason}${result.code ? ` code=${result.code}` : ""}`
        : "";
  console.log(`crm leads: provider=${crm.name} by=${search.by} page=${page} outcome=${result.kind}${detail} ms=${Date.now() - startedAt}`);
  return result;
}

/** One lead by id, read live. Logs the outcome only, never which lead. */
export async function readCrmLead(id: string): Promise<LeadReadResult> {
  return logged("read lead", (crm) => crm.readLead(id));
}

/** The calls the CRM lists under a lead, read live. */
export async function listCrmCalls(leadId: string): Promise<CrmCallsResult> {
  return logged("list calls", (crm) => crm.listCalls(leadId));
}

async function logged<T extends { kind: string } | Failed>(what: string, read: (crm: CrmLeadProvider) => Promise<T>): Promise<T> {
  const crm = await provider();
  const startedAt = Date.now();
  const result = await read(crm);
  const detail = "reason" in result ? ` reason=${result.reason}${result.code ? ` code=${result.code}` : ""}` : "";
  console.log(`crm leads: provider=${crm.name} ${what} outcome=${result.kind}${detail} ms=${Date.now() - startedAt}`);
  return result;
}

/** His message a search ran for: the only turn in which its answer can lead to a call. */
export interface OwnerMessage {
  chatId: number;
  messageId: number;
}

const REMEMBERED_TURNS = 20;
const onlyMatches = new Map<string, Set<string>>();

/** A search in this turn returned this lead and no other. In memory only: after a restart
 *  the search has to be run again. */
export function noteOnlyMatch(turn: OwnerMessage, leadId: string): void {
  const key = `${turn.chatId}:${turn.messageId}`;
  const leads = onlyMatches.get(key) ?? new Set<string>();
  leads.add(leadId);
  onlyMatches.set(key, leads);
  if (onlyMatches.size > REMEMBERED_TURNS) {
    onlyMatches.delete(onlyMatches.keys().next().value!);
  }
}

export function wasOnlyMatch(turn: OwnerMessage, leadId: string): boolean {
  return onlyMatches.get(`${turn.chatId}:${turn.messageId}`)?.has(leadId) === true;
}
