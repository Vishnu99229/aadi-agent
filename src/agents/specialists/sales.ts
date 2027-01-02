import type { SpecialistDefinition } from "../specialist.js";
import { COMPANY } from "../../profile.js";
import { OWNER_TOOLS_OFFERED } from "../../customer_mode.js";

/**
 * The Sales Agent: the company's accounts and sales records, the CRM and calls to its leads. It
 * decides which accounts need attention, and can read the work mail behind them. Research into
 * his inbox, drafts and sending are the Email Agent's.
 */
export const salesAgent: SpecialistDefinition = {
  id: "sales",
  name: "Sales Agent",
  description:
    `Keeps the ${COMPANY} accounts and sales records: stage, next step, who is waiting on whom, account status and sales facts${OWNER_TOOLS_OFFERED ? ", and, where switched on, the CRM leads and the calls to them" : ""}. Decides which accounts need a follow-up.`,
  version: "1.0.0",
  promptFile: "sales.md",
  area: "sales",
  readsIn: ["email"],
  tools: [
    { name: "account_status", effect: "read", retry: "safe" },
    { name: "list_accounts", effect: "read", retry: "safe" },
    { name: "list_sales_facts", effect: "read", retry: "safe" },
    // Offered only while CRM_LEADS_ENABLED is on (defaultToolNames).
    { name: "find_crm_leads", effect: "read", retry: "safe" },
    // Offered only while VOICE_CALLS_ENABLED is on as well. The first posts a card; his tap calls.
    { name: "request_lead_call", effect: "external", retry: "never" },
    { name: "lead_call_status", effect: "read", retry: "safe" },
    { name: "add_account", effect: "write", retry: "never" },
    { name: "update_account", effect: "write", retry: "never" },
    { name: "remove_account", effect: "write", retry: "never" },
    { name: "add_sales_fact", effect: "write", retry: "never" },
    { name: "remove_sales_fact", effect: "write", retry: "never" },
  ],
  // The company's deals are in the work mailbox; his personal mail is not this agent's to read.
  mailbox: "work",
  sharedTools: [
    "search_emails",
    "read_email",
    "get_current_time",
    "react_to_message",
    "resolve_contact",
    "list_ignored",
    "ignore_item",
    "resume_item",
  ],
  capabilities: [
    {
      name: "pipeline",
      description: "Every tracked account on one line each, most stale first: stage, who is waiting on whom, next step, when something last happened with it and the next meeting.",
      kind: "workflow",
      effect: "read",
      retry: "safe",
      usesLlm: false,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      examples: ["Show my accounts.", "How does the pipeline look?"],
      handler: async () => {
        const { formatAccountsList } = await import("../../accounts.js");
        return { text: await formatAccountsList() };
      },
    },
    {
      name: "accounts_needing_followup",
      description:
        `A plain check, without judgment: of the accounts where ${COMPANY} is waiting on the other side, which had no work mail, meeting or note for a while, as things are now. Returns each one's stage, next step, days of silence and next meeting, and apart from them the recently active ones and the ones that couldn't be checked. When who deserves a follow-up has to be weighed, give this agent a goal instead: it looks into the accounts and says why.`,
      kind: "workflow",
      effect: "read",
      retry: "safe",
      usesLlm: false,
      inputSchema: {
        type: "object",
        properties: {
          quiet_days: { type: "integer", description: "Days without activity that count as quiet for this request. 5 when he doesn't say and nothing suggests another." },
        },
        additionalProperties: false,
      },
      outputSchema: {
        type: "object",
        properties: { accounts: { type: "array", items: { type: "object" } } },
        required: ["accounts"],
      },
      handler: async (input) => {
        const { decodedAccounts } = await import("../../accounts.js");
        const { accountActivity } = await import("../../account_activity.js");
        const { accountSilence, activityLabel } = await import("../../account_logic.js");
        const { accountIsIgnored } = await import("../../ignore.js");
        const quietDays = typeof input.quiet_days === "number" && input.quiet_days > 0 ? input.quiet_days : 5;
        const waiting = decodedAccounts().filter((account) => account.waiting_on === "them" && !accountIsIgnored(account));
        if (waiting.length === 0) {
          return { text: "No account is waiting on a reply.", output: { accounts: [] } };
        }
        // Read now, from his mail, calendar and notes: nothing saved says when they were last in touch.
        const activity = await accountActivity(waiting);
        const now = Date.now();
        const checked = waiting.map((account) => {
          const found = activity.get(account.id)!;
          const silence = accountSilence(found, quietDays, now);
          const meeting = found.upcoming[0];
          return {
            state: silence.state,
            days: "days" in silence ? silence.days : Number.MAX_VALUE,
            facts: {
              name: account.name,
              stage: account.stage,
              next_step: account.next_step,
              ...(account.next_step_due ? { next_step_due: account.next_step_due } : {}),
              ...(silence.state === "quiet" ? { silent_days: silence.days } : {}),
              last_activity: activityLabel({ ...found, upcoming: [] }),
              ...(meeting ? { next_meeting: `${meeting.date} (${meeting.text})` } : {}),
            },
          };
        });
        checked.sort((left, right) => right.days - left.days);
        const inState = (...states: string[]) => checked.filter((item) => states.includes(item.state)).map((item) => item.facts);
        // Every waiting account is in one of these. A meeting ahead is a fact about it, not a
        // reason to leave it out; only silence that couldn't be established is kept apart.
        const quiet = inState("quiet", "none");
        const active = inState("active");
        const unchecked = inState("unknown");
        const line = (account: (typeof quiet)[number], what: string): string =>
          `${account.name} (${account.stage || "no stage"}): ${[what, account.last_activity, account.next_meeting ? `next meeting ${account.next_meeting}` : ""].filter(Boolean).join(", ")}`;
        return {
          text: [
            ...quiet.map((account) => line(account, account.silent_days === undefined ? "" : `quiet ${account.silent_days} days`)),
            ...active.map((account) => line(account, `active in the last ${quietDays} days`)),
            ...unchecked.map((account) => line(account, "can't tell whether it is quiet")),
          ].join("\n"),
          output: {
            accounts: quiet,
            ...(active.length > 0 ? { recently_active: active } : {}),
            ...(unchecked.length > 0 ? { unchecked } : {}),
          },
        };
      },
    },
  ],
  jobs: async (api) => {
    if (!OWNER_TOOLS_OFFERED) return [];
    const { everyMs } = await import("../../scheduler.js");
    const { showMissingCheckCards } = await import("../../voice_calls.js");
    // Unsettled calls whose card isn't in the chat yet: right after a start, then each minute.
    return [everyMs("lead-call-check-card", 60_000, () => showMissingCheckCards(api), { runImmediately: true })];
  },
};
