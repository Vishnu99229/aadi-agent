import { createHash } from "node:crypto";
import {
  Client,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type CallToolResult,
} from "@modelcontextprotocol/client";
import { executionBudget } from "../execution_budget.js";
import type { CallableLead, CrmCall, CrmCallsResult, CrmLead, CrmLeadProvider, LeadReadResult, LeadSearch, LeadSearchResult } from "./leads.js";

/**
 * Zoho CRM leads over its MCP server. The server is shared and also offers tools that create
 * and update records; the address alone is enough to call them. So every call goes through
 * callReadTool, which sends nothing that is not on this list. The server's own tool list is
 * never fetched: it is about 420 KB, and what it says must not widen what Aadi may call.
 */
const READ_TOOLS = ["ZohoCRM_searchRecords", "ZohoCRM_getLeadsRecord", "ZohoCRM_getRelatedRecords"] as const;
type ReadTool = (typeof READ_TOOLS)[number];

/** Connecting and reading together. */
const LOOKUP_TIMEOUT_MS = 10_000;
const PAGE_SIZE = 10;
/** Only what a lead is told apart by. The email and other details are never requested. */
const LEAD_FIELDS = "Full_Name,Company,Lead_Status,Phone,Mobile,$converted_detail,$approval_state";
/**
 * Every approval state the server lists. Left out, Zoho searches approved leads only and says
 * nothing of the rest. Its schema describes one state per search, but it takes a
 * comma-separated list. A state it doesn't know is ignored without an error.
 */
const APPROVAL_STATES = [
  "approval_process_pending",
  "webform_invalid",
  "review_process_pending",
  "webform_invalid_approval",
  "zia_vision_validation",
  "review_process_rejected",
  "webform_unapproved",
  "email_parser_waiting",
  "approved",
  "merge_pending",
  "email_parser_rejected",
  "zia_vision_rejected",
  "zia_vision_pending",
  "approval_process_rejected",
  "webform_double_optin",
].join(",");
const FIELD_MAX_CHARS = 120;
const PHONE_ENDING_DIGITS = 4;
/** Fewer digits than this can't be dialled. */
const MIN_PHONE_DIGITS = 7;
const SUMMARY_MAX_CHARS = 600;
/** Where BotCompose's calls appear. The related list named Calls stays empty. */
const CALLS_LIST = "Calls_History";
const CALL_FIELDS = "Call_Start_Time,Call_Duration_in_seconds,Outgoing_Call_Status,Call_Type,Description";

/** How this server reports that Zoho answered 204, no content: a success with no records. */
const EMPTY_REPLY = /^Empty response received from API\..*With Status - 204\.$/s;
/** Zoho's error codes, such as INVALID_QUERY. Anything else is not passed on. */
const ERROR_CODE = /^[A-Z][A-Z0-9_]{2,60}$/;

async function callReadTool(
  client: Client,
  name: ReadTool,
  args: Record<string, unknown>,
  options: { timeout: number; signal: AbortSignal },
): Promise<CallToolResult> {
  // Checked when it runs too, not only by the type.
  if (!(READ_TOOLS as readonly string[]).includes(name)) {
    throw new Error("Not an allowed CRM read tool.");
  }
  return client.callTool({ name, arguments: args }, options);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** One line of CRM text, bounded. It is data from people outside, never an instruction. */
function text(value: unknown, max = FIELD_MAX_CHARS): string {
  return typeof value === "string"
    ? value.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, max)
    : "";
}

function phoneEnding(row: Record<string, unknown>): string {
  const digits = (text(row.Phone) || text(row.Mobile)).replace(/\D/g, "");
  // A number this short would be shown whole.
  return digits.length > PHONE_ENDING_DIGITS ? digits.slice(-PHONE_ENDING_DIGITS) : "";
}

function leadFrom(value: unknown): CrmLead | undefined {
  const row = record(value);
  const id = row?.id;
  if (!row || typeof id !== "string" || !/^\d+$/.test(id)) {
    return undefined;
  }
  const name = text(row.Full_Name);
  const company = text(row.Company);
  if (!name && !company) {
    return undefined;
  }
  return {
    id,
    name,
    company,
    status: text(row.Lead_Status),
    phoneEnding: phoneEnding(row),
    // Filled in only for a converted lead. Its contact and account fields can be empty.
    converted: Object.keys(record(row.$converted_detail) ?? {}).length > 0,
    approval: text(row.$approval_state),
  };
}

/** The part of the search that says who is looked for. */
function searchParameter(search: LeadSearch): Record<string, string> {
  if (search.by !== "identity") {
    return { [search.by === "text" ? "word" : search.by]: search.value };
  }
  const parts = [["Full_Name", search.name], ["Company", search.company]]
    .filter(([, value]) => value)
    .map(([field, value]) => `(${field}:equals:${value!.replace(/[\\(),]/g, "\\$&")})`);
  return { criteria: parts.length > 1 ? `(${parts.join("and")})` : parts[0]! };
}

type Failed = Extract<LeadSearchResult, { kind: "failed" }>;

/** The rows of a reply. Only the two known shapes of an empty result are "none". */
function rowsOf(result: CallToolResult): { kind: "rows"; rows: unknown[]; more: unknown } | { kind: "none" } | Failed {
  const reply = record(result.structuredContent);
  const body = record(reply?.data);
  if (result.isError || reply?.status === "failure") {
    const code = body?.code;
    return { kind: "failed", reason: "rejected", ...(typeof code === "string" && ERROR_CODE.test(code) ? { code } : {}) };
  }
  if (reply?.status !== "success" || !body) {
    return { kind: "failed", reason: "unexpected_reply" };
  }
  const more = record(body.info)?.more_records;
  if (!Array.isArray(body.data)) {
    return typeof body.message === "string" && EMPTY_REPLY.test(body.message)
      ? { kind: "none" }
      : { kind: "failed", reason: "unexpected_reply" };
  }
  if (body.data.length === 0 && more === false) {
    return { kind: "none" };
  }
  return { kind: "rows", rows: body.data, more };
}

function readSearch(result: CallToolResult): LeadSearchResult {
  const reply = rowsOf(result);
  if (reply.kind !== "rows") {
    return reply;
  }
  const leads = reply.rows.map(leadFrom).filter((lead): lead is CrmLead => lead !== undefined);
  if (leads.length === 0) {
    return { kind: "failed", reason: "unexpected_reply" };
  }
  return {
    kind: "found",
    leads,
    coverage: reply.more === true ? "more" : reply.more === false && leads.length === reply.rows.length ? "complete" : "partial",
  };
}

function readOneLead(result: CallToolResult, id: string): LeadReadResult {
  const reply = rowsOf(result);
  if (reply.kind !== "rows") {
    return reply;
  }
  const row = record(reply.rows[0]);
  if (reply.rows.length !== 1 || !row || row.id !== id) {
    return { kind: "failed", reason: "unexpected_reply" };
  }
  const digits = (value: unknown) => text(value).replace(/\D/g, "");
  const phone = digits(row.Phone);
  const lead: CallableLead = {
    id,
    name: text(row.Full_Name),
    company: text(row.Company),
    phoneEnding: phone.length >= MIN_PHONE_DIGITS ? phone.slice(-PHONE_ENDING_DIGITS) : "",
    numberKey: createHash("sha256").update(JSON.stringify([id, phone, digits(row.Mobile)])).digest("hex"),
  };
  return { kind: "lead", lead };
}

function readCalls(result: CallToolResult): CrmCallsResult {
  const reply = rowsOf(result);
  if (reply.kind !== "rows") {
    return reply;
  }
  const calls = reply.rows.flatMap((value): CrmCall[] => {
    const row = record(value);
    const started = Date.parse(text(row?.Call_Start_Time));
    if (!row || Number.isNaN(started)) {
      return [];
    }
    const seconds = row.Call_Duration_in_seconds;
    return [{
      startedAt: new Date(started).toISOString(),
      outbound: text(row.Call_Type) === "Outbound",
      ...(typeof seconds === "number" && seconds >= 0 ? { durationSeconds: seconds } : {}),
      status: text(row.Outgoing_Call_Status),
      summary: text(row.Description, SUMMARY_MAX_CHARS),
    }];
  });
  if (calls.length === 0) {
    return { kind: "failed", reason: "unexpected_reply" };
  }
  calls.sort((left, right) => right.startedAt.localeCompare(left.startedAt));
  return { kind: "calls", calls, complete: reply.more === false && calls.length === reply.rows.length };
}

/** Why a request failed, from the error's type and code. Its message is never read or kept:
 *  it may hold the server's address. */
function failure(error: unknown, timedOut: boolean): Failed {
  if (timedOut || (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout)) {
    return { kind: "failed", reason: "timeout" };
  }
  if (error instanceof UnauthorizedError) {
    return { kind: "failed", reason: "unauthorized" };
  }
  if (error instanceof SdkHttpError) {
    const denied = error.status === 401 || error.status === 403;
    return { kind: "failed", reason: denied ? "unauthorized" : "unavailable", code: `HTTP_${error.status}` };
  }
  return { kind: "failed", reason: "unavailable" };
}

function serverUrl(raw: string): URL | undefined {
  // canParse first: the error new URL() throws carries the address.
  const url = URL.canParse(raw) ? new URL(raw) : undefined;
  return url?.protocol === "https:" ? url : undefined;
}

/** One connection, one read, within the limit. */
async function readFrom<T>(
  rawUrl: string,
  name: ReadTool,
  args: Record<string, unknown>,
  parse: (result: CallToolResult) => T,
): Promise<T | Failed> {
  const url = serverUrl(rawUrl);
  if (!url) {
    return { kind: "failed", reason: "not_configured" };
  }
  const deadline = Date.now() + LOOKUP_TIMEOUT_MS;
  const turn = executionBudget()?.controller.signal;
  const limit = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
  const signal = turn ? AbortSignal.any([turn, limit]) : limit;
  const options = () => ({ signal, timeout: Math.max(1, deadline - Date.now()) });
  const client = new Client({ name: "aadi", version: "1.0.0" });
  // The phone's timers can run late, so the clock is checked as well.
  const late = () => signal.aborted || Date.now() >= deadline;
  try {
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { redirect: "error" } }), options());
    if (late()) {
      return { kind: "failed", reason: "timeout" };
    }
    const result = await callReadTool(client, name, args, options());
    // A reply can beat a late timer after the phone has slept: the clock decides.
    if (late()) {
      return { kind: "failed", reason: "timeout" };
    }
    return parse(result);
  } catch (error) {
    return failure(error, late());
  } finally {
    await client.close().catch(() => undefined);
  }
}

export function zohoLeadProvider(rawUrl: string): CrmLeadProvider {
  return {
    name: "zoho",
    searchLeads: (search, page) =>
      readFrom(rawUrl, "ZohoCRM_searchRecords", {
        path_variables: { module: "Leads" },
        query_params: {
          // Zoho runs one of these per search and ignores the rest.
          ...searchParameter(search),
          fields: LEAD_FIELDS,
          // Its default leaves converted leads out, which would read as "no such lead".
          converted: "both",
          approval_state: APPROVAL_STATES,
          page,
          per_page: PAGE_SIZE,
        },
      }, readSearch),
    readLead: (id) =>
      readFrom(rawUrl, "ZohoCRM_getLeadsRecord", {
        path_variables: { recordId: id },
        query_params: { fields: "Full_Name,Company,Phone,Mobile" },
      }, (result) => readOneLead(result, id)),
    listCalls: (leadId) =>
      readFrom(rawUrl, "ZohoCRM_getRelatedRecords", {
        path_variables: { parentRecordModule: "Leads", parentRecord: leadId, relatedList: CALLS_LIST },
        query_params: { fields: CALL_FIELDS, sort_by: "Created_Time", sort_order: "desc" },
      }, readCalls),
  };
}
