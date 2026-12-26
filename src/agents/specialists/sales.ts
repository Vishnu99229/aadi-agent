import type { SpecialistDefinition } from "../specialist.js";

/**
 * The Sales Agent: the Epicode deal records. It decides which accounts need
 * attention. It never sends email: follow-ups go to the Email Agent.
 */
export const salesAgent: SpecialistDefinition = {
  id: "sales",
  name: "Sales Agent",
  description:
    "Keeps the Epicode accounts: stage, next step, who is waiting on whom, account status and sales facts. Decides which accounts need a follow-up.",
  version: "1.0.0",
  promptFile: "sales.md",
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
  sharedTools: [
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
      description: "Every tracked account on one line each, most stale first: stage and when something last happened with it.",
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
        "The accounts where Epicode is waiting on the other side and nothing has happened for a while, from his work mail, work calendar and notes as they are now. Returns each account's name, stage and days of silence, and names apart the ones that couldn't be checked.",
      kind: "workflow",
      effect: "read",
      retry: "safe",
      usesLlm: false,
      inputSchema: {
        type: "object",
        properties: {
          quiet_days: { type: "integer", description: "Days without activity that count as quiet. Defaults to 5." },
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
          return {
            state: silence.state,
            name: account.name,
            stage: account.stage,
            next_step: account.next_step,
            silent_days: silence.state === "quiet" ? silence.days : undefined,
            last_activity: activityLabel(found),
            next_meeting: found.nextMeeting?.date,
          };
        });
        const silent = checked
          .filter((account) => account.state === "quiet" || account.state === "none")
          .sort((left, right) => (right.silent_days ?? 9999) - (left.silent_days ?? 9999));
        // A meeting already booked with them is the follow-up; an account that couldn't be
        // checked is not a quiet one. Neither goes to the step that offers follow-ups.
        const quiet = silent.filter((account) => !account.next_meeting).map(({ state: _state, next_meeting: _next, ...account }) => account);
        const booked = silent.filter((account) => account.next_meeting).map(({ name, next_meeting }) => ({ name, next_meeting }));
        const unchecked = checked.filter((account) => account.state === "unknown").map(({ name, last_activity }) => ({ name, last_activity }));
        const lines = [
          ...quiet.map((account) =>
            `${account.name} (${account.stage || "no stage"}): ${
              account.silent_days === undefined ? "no email, meeting or note found" : `quiet ${account.silent_days} days, ${account.last_activity}`
            }`),
          ...booked.map((account) => `${account.name}: quiet, but a meeting is booked for ${account.next_meeting}, so not counted.`),
          ...unchecked.map((account) => `${account.name}: can't tell whether it is quiet, ${account.last_activity}.`),
        ];
        return {
          text: lines.length > 0 ? lines.join("\n") : `Every account waiting on a reply had activity in the last ${quietDays} days.`,
          output: { accounts: quiet, ...(booked.length > 0 ? { booked } : {}), ...(unchecked.length > 0 ? { unchecked } : {}) },
        };
      },
    },
  ],
  jobs: async (api) => {
    const { everyMs } = await import("../../scheduler.js");
    const { showMissingCheckCards } = await import("../../voice_calls.js");
    // Unsettled calls whose card isn't in the chat yet: right after a start, then each minute.
    return [everyMs("lead-call-check-card", 60_000, () => showMissingCheckCards(api), { runImmediately: true })];
  },
};
