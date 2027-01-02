import { whichQuestion, type Contact } from "../../contact_logic.js";
import { addressIn } from "../../command_logic.js";
import { resolveForSearch } from "../../contacts.js";
import { buttonRows, extractFields } from "../helpers.js";
import { JOB } from "../../model_settings.js";
import { senderCheck } from "../../gmail_query.js";
import type { SearchedName, SearchScope } from "../../tools/search_emails.js";
import type { CapabilityContext, SpecialistDefinition, Stoppable } from "../specialist.js";
import { AgentTaskError, InputRequiredSignal } from "../types.js";
import { OWNER_NAME } from "../../profile.js";

interface FoundEmail {
  id?: string;
  account?: string;
  from?: string;
  subject?: string;
  date?: string;
  snippet?: string;
}

/** What a search came back with. `search` is missing only from a bare list. */
interface MailSearch {
  emails: Array<FoundEmail & { id: string }>;
  search?: SearchScope;
}

/**
 * A search_emails result, or undefined when it is not one: a refusal, a question, a failure
 * written as text, or records that can't be read. Only a real list, empty or not, says
 * anything about whether mail exists.
 */
function parseSearch(raw: string): MailSearch | undefined {
  try {
    const parsed = JSON.parse(raw) as { search?: SearchScope; emails?: unknown } | null;
    const list = Array.isArray(parsed) ? (parsed as unknown[]) : parsed?.emails;
    if (!Array.isArray(list)) {
      return undefined;
    }
    const emails = (list as Array<FoundEmail | null>).filter(
      (email): email is FoundEmail & { id: string } => typeof email?.id === "string" && email.id !== "",
    );
    if (list.length > 0 && emails.length === 0) {
      return undefined;
    }
    return { emails, ...(!Array.isArray(parsed) && parsed?.search ? { search: parsed.search } : {}) };
  } catch {
    return undefined;
  }
}

/** The scope in words, so "no reply" is never read as more than what was searched. */
function scopeText(scope: SearchScope): string {
  const names = (scope.names ?? []).flatMap((item) =>
    item.searched_as === "one_contact"
      ? [`"${item.name}" was taken as ${item.contact ? `${item.contact}, ` : ""}${(item.addresses ?? []).join(", ")} only`]
      : item.closest_contact
        ? [`no contact is called "${item.name}"; the closest, not searched, is ${item.closest_contact}`]
        : [],
  );
  const where = scope.mailboxes.length > 0 ? ` in ${scope.mailboxes.join(" and ")} mail` : "";
  return `Searched ${scope.gmail_query}${where}.${names.length > 0 ? ` Note: ${names.join("; ")}.` : ""}`;
}

const WHO_CHECKPOINT = "who_options";

/**
 * Whose mail a name means, as a Gmail from: value. One person becomes their
 * address. Several people by that name is the owner's call: the task pauses with
 * the choices and resumes with his choice, which Aadi passes as structured fields
 * (option, the number on the list, or email, an address he typed). It never takes
 * the first found, and nothing reads his reply's wording here. `narrowed` records that the
 * name became one contact, which the address-only query can no longer say.
 */
async function senderFor(person: string, ctx: CapabilityContext): Promise<{ from: string; narrowed?: SearchedName }> {
  const asContact = (contact: Contact): { from: string; narrowed?: SearchedName } => ({
    from: contact.emails.join(" OR "),
    ...(addressIn(person)
      ? {}
      : {
          narrowed: {
            name: person,
            searched_as: "one_contact",
            ...(contact.name ? { contact: contact.name } : {}),
            addresses: contact.emails,
          },
        }),
  });
  const offered = ctx.checkpoint.get<Contact[]>(WHO_CHECKPOINT);
  if (offered && offered.length > 0 && ctx.resume) {
    const option = ctx.resume.input.option;
    const picked = typeof option === "number" && Number.isInteger(option) ? offered[option - 1] : undefined;
    if (picked) {
      return asContact(picked);
    }
    const email = typeof ctx.resume.input.email === "string" ? addressIn(ctx.resume.input.email) : undefined;
    if (email) {
      return asContact({ name: "", emails: [email], sources: [] });
    }
    throw new InputRequiredSignal({ question: whichQuestion(person, offered), from: "user", fields: WHO_FIELDS });
  }
  const resolution = await resolveForSearch(person);
  if (resolution.kind === "one") {
    return asContact(resolution.contact);
  }
  if (resolution.kind === "many") {
    ctx.checkpoint.set(WHO_CHECKPOINT, resolution.options);
    throw new InputRequiredSignal({ question: numberedWhich(person, resolution.options), from: "user", fields: WHO_FIELDS });
  }
  // Nobody known by that name, or no one person it stands for: search for it as written.
  return { from: person };
}

/** The fields Aadi fills from his answer: the option's number, or an address he typed. */
const WHO_FIELDS = ["option", "email"];

function numberedWhich(person: string, options: readonly Contact[]): string {
  return `${whichQuestion(person, options)}\n(Options are numbered from 1 in the order shown.)`;
}

/**
 * The Email Agent: mail search and reading, the commercial research that rests on it, drafts,
 * sending, scheduled sends and follow-up sequences. Every email Aadi sends leaves through this agent.
 */
export const emailAgent: SpecialistDefinition = {
  id: "email",
  name: "Email Agent",
  description:
    "Searches and reads Gmail, and does the commercial research that rests on it: where deals stand, priorities, commitments and risks, with the account records read beside the mail. Writes and updates drafts, sends email, and runs scheduled sends and follow-up sequences.",
  version: "1.0.0",
  promptFile: "email.md",
  area: "email",
  readsIn: ["sales"],
  tools: [
    { name: "search_emails", effect: "read", retry: "safe" },
    { name: "read_email", effect: "read", retry: "safe" },
    { name: "read_draft", effect: "read", retry: "safe" },
    { name: "draft_reply", effect: "draft", retry: "never" },
    { name: "draft_new_email", effect: "draft", retry: "never" },
    { name: "update_draft", effect: "draft", retry: "never" },
    { name: "draft_mom", effect: "draft", retry: "never" },
    { name: "start_sequence", effect: "draft", retry: "never" },
    { name: "resend_draft_card", effect: "write", retry: "never" },
    { name: "change_sequence", effect: "write", retry: "never" },
    { name: "stop_sequence", effect: "write", retry: "never" },
    { name: "set_sequence_timezone", effect: "write", retry: "never" },
    { name: "confirm_send_pending_draft", effect: "external", retry: "never" },
    { name: "discard_pending_draft", effect: "external", retry: "never" },
    { name: "send_email", effect: "external", retry: "never" },
    { name: "cancel_scheduled_send", effect: "external", retry: "never" },
    { name: "edit_scheduled_email", effect: "external", retry: "never" },
  ],
  sharedTools: [
    "get_current_time",
    "react_to_message",
    "search_notes",
    // The account records, to read beside the mail. Changing them is the Sales Agent's.
    "account_status",
    "list_accounts",
    "list_sales_facts",
    "resolve_contact",
    "list_ignored",
    "ignore_item",
    "resume_item",
  ],
  capabilities: [
    {
      name: "outbox",
      description:
        "Everything due to go out without another tap: scheduled emails and active follow-up sequences, with their Cancel and Stop buttons.",
      kind: "workflow",
      effect: "read",
      retry: "safe",
      usesLlm: false,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      examples: ["Show my scheduled emails.", "What's in my outbox?", "Which follow-ups are running?"],
      handler: async () => {
        const { outboxPanel } = await import("../../outbox.js");
        const panel = outboxPanel();
        return { text: panel.text, output: { buttons: buttonRows(panel.keyboard) } };
      },
    },
    {
      name: "check_reply",
      description:
        "Check whether a person has replied recently and, if they did, what they said: whether they confirmed a meeting time, and which time.",
      kind: "workflow",
      effect: "read",
      retry: "safe",
      usesLlm: true,
      inputSchema: {
        type: "object",
        properties: {
          person: { type: "string", description: "Who the reply would be from: a name or an address." },
          about: { type: "string", description: "What the thread is about, in a few words." },
          days: { type: "integer", description: "How far back to look. Defaults to 7." },
        },
        required: ["person"],
        additionalProperties: false,
      },
      outputSchema: {
        type: "object",
        properties: {
          replied: { type: "boolean" },
          confirmed_time: { type: "string" },
          from: { type: "string" },
          subject: { type: "string" },
          message_id: { type: "string" },
          summary: { type: "string" },
          search_scope: { type: "object", description: "What was searched: the Gmail query, the mailboxes, and how the name was taken." },
        },
        required: ["replied"],
      },
      handler: async (input, ctx) => {
        const person = String(input.person).trim();
        const days = typeof input.days === "number" && input.days > 0 ? Math.min(60, input.days) : 7;
        const about = typeof input.about === "string" ? input.about.trim() : "";
        const { from: sender, narrowed } = await senderFor(person, ctx);
        const search = async (query: string): Promise<{ emails: MailSearch["emails"]; scope: SearchScope }> => {
          const raw = await ctx.runTool("search_emails", { query, max_results: 5 });
          const result = parseSearch(raw);
          if (!result) {
            // Not "no reply": nothing is known. A plain-text result says why (or is the
            // question he is being asked); unreadable data is not repeated.
            const why = /^\s*[[{]/.test(raw) ? "its result could not be read" : raw.trim() || "it returned nothing";
            throw new AgentTaskError({
              code: "failed",
              message: `Not checked: whether ${person} replied is unknown, because the mail search did not complete. ${why}`,
              retryable: false,
            });
          }
          const base: SearchScope = result.search ?? { gmail_query: query, mailboxes: [], max_per_mailbox: 5, ...senderCheck(query) };
          const names = [...(narrowed ? [narrowed] : []), ...(base.names ?? [])];
          return { emails: result.emails, scope: { ...base, ...(names.length > 0 ? { names } : {}) } };
        };
        const recent = `from:(${sender}) newer_than:${days}d`;
        let found = await search(about ? `${recent} ${about}` : recent);
        if (found.emails.length === 0 && about) {
          // Wider than the first, so its scope covers both.
          found = await search(recent);
        }
        const scope = found.scope;
        const latest = [...found.emails].sort((left, right) => Date.parse(right.date ?? "") - Date.parse(left.date ?? ""))[0];
        if (!latest) {
          const none = `No reply from ${person} found in the last ${days} days. ${scopeText(scope)}`;
          return { text: none, output: { replied: false, summary: none, search_scope: scope } };
        }
        const body = await ctx.runTool("read_email", {
          id: latest.id,
          ...(latest.account === "work" || latest.account === "personal" ? { account: latest.account } : {}),
        });
        const fields = await extractFields<{ confirmed_time: string | null; summary: string | null }>(ctx, {
          role: JOB.checkReply,
          instruction:
            "This is an email reply. Did the sender confirm one specific meeting time? Give confirmed_time as ISO 8601 with the +05:30 offset only if they clearly agreed to one exact date and time; otherwise null. Give summary as one short sentence saying what they replied.",
          data: `Date header: ${latest.date ?? ""}\n${body}`,
          schema: {
            type: "object",
            properties: {
              confirmed_time: { type: ["string", "null"] },
              summary: { type: ["string", "null"] },
            },
            required: ["confirmed_time", "summary"],
            additionalProperties: false,
          },
        });
        const confirmed =
          typeof fields?.confirmed_time === "string" && !Number.isNaN(Date.parse(fields.confirmed_time))
            ? fields.confirmed_time
            : undefined;
        const summary = fields?.summary?.trim() || latest.snippet || "They replied.";
        return {
          text: `${latest.from ?? person} replied: ${summary}${confirmed ? ` Confirmed time: ${confirmed}.` : " No time confirmed."} ${scopeText(scope)}`,
          output: {
            replied: true,
            ...(confirmed ? { confirmed_time: confirmed } : {}),
            from: latest.from ?? "",
            subject: latest.subject ?? "",
            message_id: latest.id,
            summary,
            search_scope: scope,
          },
        };
      },
    },
    {
      name: "prepare_followups",
      description:
        `Offer a follow-up sequence for each prospect named, or for each account an earlier step found. Each one is a Start card: nothing is sent or enrolled until ${OWNER_NAME} taps it.`,
      kind: "workflow",
      effect: "draft",
      retry: "never",
      usesLlm: false,
      inputSchema: {
        type: "object",
        properties: {
          prospects: {
            type: "array",
            items: { type: "string" },
            description: "Names, companies or addresses. Omit to use the accounts an earlier step returned.",
          },
        },
        additionalProperties: false,
      },
      handler: async (input, ctx) => {
        const named = Array.isArray(input.prospects) ? input.prospects.map(String) : [];
        const accountsIn = (key: string) => Object.values(ctx.dependencies).flatMap((dep) => {
          const accounts = dep.output?.[key];
          return Array.isArray(accounts)
            ? accounts.map((account) => account as { name?: unknown; next_meeting?: unknown }).filter((account) => String(account.name ?? "").trim())
            : [];
        });
        const fromSteps = accountsIn("accounts");
        const prospects = [...new Set([...named, ...fromSteps.map((account) => String(account.name))].map((name) => name.trim()).filter(Boolean))];
        // Said with its card, so he decides with it in view.
        const meetings = new Map(fromSteps.flatMap((account) =>
          typeof account.next_meeting === "string" ? [[String(account.name).trim(), account.next_meeting] as const] : []));
        if (prospects.length === 0) {
          const unchecked = accountsIn("unchecked").map((account) => String(account.name));
          return {
            text: unchecked.length > 0
              ? `No follow-ups offered. Whether these have gone quiet couldn't be checked: ${unchecked.join(", ")}.`
              : "No accounts need a follow-up.",
            output: { offered: [] },
          };
        }
        const offered: Array<{ prospect: string; ok: boolean; result: string }> = [];
        for (const prospect of prospects) {
          try {
            offered.push({ prospect, ok: true, result: await ctx.runTool("start_sequence", { prospect }) });
          } catch (error) {
            offered.push({ prospect, ok: false, result: error instanceof Error ? error.message : String(error) });
          }
        }
        return {
          text: offered
            .map((item) => `${item.prospect}: ${item.result}${meetings.has(item.prospect) ? ` They have a meeting ahead: ${meetings.get(item.prospect)}.` : ""}`)
            .join("\n"),
          output: { offered },
          nextAction: `Await ${OWNER_NAME}'s Start tap on each card.`,
        };
      },
    },
  ],
  jobs: async (api) => {
    const { startApprovalExpirySweep } = await import("../../approvals.js");
    const { registerSequenceDetection } = await import("../../sequences.js");
    const { registerSequenceSend } = await import("../../sequence_runner.js");
    const { registerScheduledSends } = await import("../../scheduled_sends.js");
    const sweep = startApprovalExpirySweep();
    return [
      { stop: () => clearInterval(sweep) },
      registerSequenceDetection(api),
      registerSequenceSend(api),
      registerScheduledSends(),
    ].filter((job): job is Stoppable => job !== undefined);
  },
};
