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
import type { CrmLead, CrmLeadProvider, LeadSearch, LeadSearchResult } from "./leads.js";

/**
 * Zoho CRM leads over its MCP server. The server is shared and also offers tools that create
 * and update records; the address alone is enough to call them. So every call goes through
 * callReadTool, which sends nothing that is not on this list. The server's own tool list is
 * never fetched: it is about 420 KB, and what it says must not widen what Aadi may call.
 */
const READ_TOOLS = ["ZohoCRM_searchRecords"] as const;
type ReadTool = (typeof READ_TOOLS)[number];

/** Connecting and searching together. */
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
function text(value: unknown): string {
  return typeof value === "string"
    ? value.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, FIELD_MAX_CHARS)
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

/** Reads a reply by its structure. Only the two known shapes of an empty result are "none". */
function readReply(result: CallToolResult): LeadSearchResult {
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
  const leads = body.data.map(leadFrom).filter((lead): lead is CrmLead => lead !== undefined);
  if (leads.length === 0) {
    return { kind: "failed", reason: "unexpected_reply" };
  }
  return {
    kind: "found",
    leads,
    coverage: more === true ? "more" : more === false && leads.length === body.data.length ? "complete" : "partial",
  };
}

/** Why a request failed, from the error's type and code. Its message is never read or kept:
 *  it may hold the server's address. */
function failure(error: unknown, timedOut: boolean): LeadSearchResult {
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

export function zohoLeadProvider(rawUrl: string): CrmLeadProvider {
  return {
    name: "zoho",
    async searchLeads(search: LeadSearch, page: number): Promise<LeadSearchResult> {
      const url = serverUrl(rawUrl);
      if (!url) {
        return { kind: "failed", reason: "not_configured" };
      }
      const deadline = Date.now() + LOOKUP_TIMEOUT_MS;
      const turn = executionBudget()?.controller.signal;
      const limit = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
      const signal = turn ? AbortSignal.any([turn, limit]) : limit;
      // Read off the clock as well: timers can fire seconds late on the phone.
      const options = () => ({ timeout: Math.max(1, deadline - Date.now()), signal });
      const client = new Client({ name: "aadi", version: "1.0.0" });
      try {
        await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { redirect: "error" } }), options());
        if (signal.aborted || Date.now() >= deadline) {
          return { kind: "failed", reason: "timeout" };
        }
        const result = await callReadTool(
          client,
          "ZohoCRM_searchRecords",
          {
            path_variables: { module: "Leads" },
            query_params: {
              // Zoho runs one of these per search and ignores the rest.
              [search.by === "text" ? "word" : search.by]: search.value,
              fields: LEAD_FIELDS,
              // Its default leaves converted leads out, which would read as "no such lead".
              converted: "both",
              approval_state: APPROVAL_STATES,
              page,
              per_page: PAGE_SIZE,
            },
          },
          options(),
        );
        // A reply can beat a late timer after the phone has slept: the clock decides.
        if (signal.aborted || Date.now() >= deadline) {
          return { kind: "failed", reason: "timeout" };
        }
        return readReply(result);
      } catch (error) {
        return failure(error, signal.aborted || Date.now() >= deadline);
      } finally {
        await client.close().catch(() => undefined);
      }
    },
  };
}
