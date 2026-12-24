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
  /** Words from the name or company. Every word must match; part of a word is enough. */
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

export interface CrmLeadProvider {
  readonly name: string;
  /** Never throws for a CRM or network problem: it returns `failed`. */
  searchLeads(search: LeadSearch, page: number): Promise<LeadSearchResult>;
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
