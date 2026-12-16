import { whichQuestion, type Contact } from "../../contact_logic.js";
import { addressIn } from "../../command_logic.js";
import { resolveContact } from "../../contacts.js";
import { buttonRows, extractFields } from "../helpers.js";
import { JOB } from "../../model_settings.js";
import type { CapabilityContext, SpecialistDefinition, Stoppable } from "../specialist.js";
import { InputRequiredSignal } from "../types.js";
import { satisfied } from "../../receipt.js";

interface FoundEmail {
  id?: string;
  account?: string;
  from?: string;
  subject?: string;
  date?: string;
  snippet?: string;
}

function parseEmails(raw: string): FoundEmail[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as FoundEmail[]) : [];
  } catch {
    return [];
  }
}

const WHO_CHECKPOINT = "who_options";

/**
 * Whose mail a name means, as a Gmail from: value. One person becomes their
 * address. Several people by that name is Vishnu's call: the task pauses with
 * the choices and resumes with his choice, which Aadi passes as structured fields
 * (option, the number on the list, or email, an address he typed). It never takes
 * the first found, and nothing reads his reply's wording here.
 */
async function senderFor(person: string, ctx: CapabilityContext): Promise<string> {
  const offered = ctx.checkpoint.get<Contact[]>(WHO_CHECKPOINT);
  if (offered && offered.length > 0 && ctx.resume) {
    const option = ctx.resume.input.option;
    const picked = typeof option === "number" && Number.isInteger(option) ? offered[option - 1] : undefined;
    if (picked) {
      return picked.emails.join(" OR ");
    }
    const email = typeof ctx.resume.input.email === "string" ? addressIn(ctx.resume.input.email) : undefined;
    if (email) {
      return email;
    }
    throw new InputRequiredSignal({ question: whichQuestion(person, offered), from: "user", fields: WHO_FIELDS });
  }
  const resolution = await resolveContact(person);
  if (resolution.kind === "one") {
    return resolution.contact.emails.join(" OR ");
  }
  if (resolution.kind === "many") {
    ctx.checkpoint.set(WHO_CHECKPOINT, resolution.options);
    throw new InputRequiredSignal({ question: numberedWhich(person, resolution.options), from: "user", fields: WHO_FIELDS });
  }
  // Nobody known by that name: search for it as written.
  return person;
}

/** The fields Aadi fills from his answer: the option's number, or an address he typed. */
const WHO_FIELDS = ["option", "email"];

function numberedWhich(person: string, options: readonly Contact[]): string {
  return `${whichQuestion(person, options)}\n(Options are numbered from 1 in the order shown.)`;
}

/**
 * The Email Agent: mail search and reading, drafts, sending, scheduled sends and
 * follow-up sequences. Every email Aadi sends leaves through this agent.
 */
export const emailAgent: SpecialistDefinition = {
  id: "email",
  name: "Email Agent",
  description:
    "Searches and reads Gmail, writes and updates drafts, sends email, and runs scheduled sends and follow-up sequences.",
  version: "1.0.0",
  promptFile: "email.md",
  tools: [
    { name: "search_emails", effect: "read", retry: "safe" },
    { name: "read_email", effect: "read", retry: "safe" },
    { name: "query_state", effect: "read", retry: "safe" },
    { name: "read_draft", effect: "read", retry: "safe" },
    { name: "draft_reply", effect: "draft", retry: "never", result: "email_journal" },
    { name: "draft_new_email", effect: "draft", retry: "never", result: "email_journal" },
    { name: "update_draft", effect: "draft", retry: "never", result: "email_journal" },
    { name: "draft_mom", effect: "draft", retry: "never", result: "email_journal" },
    { name: "start_sequence", effect: "draft", retry: "never", result: "email_journal" },
    { name: "resend_draft_card", effect: "write", retry: "never", result: "email_journal" },
    // Reads Gmail and posts a card per unresolved draft write; only his tap settles one.
    { name: "check_unresolved_draft_writes", effect: "draft", retry: "never", result: "stated" },
    { name: "stop_sequence", effect: "write", retry: "never", result: "email_journal" },
    { name: "set_sequence_timezone", effect: "write", retry: "never", result: "email_journal" },
    { name: "confirm_send_pending_draft", effect: "external", retry: "never", result: "email_journal" },
    { name: "discard_pending_draft", effect: "external", retry: "never", result: "email_journal" },
    { name: "send_email", effect: "external", retry: "never", result: "email_journal" },
    { name: "cancel_scheduled_send", effect: "external", retry: "never", result: "email_journal" },
    { name: "edit_scheduled_email", effect: "external", retry: "never", result: "email_journal" },
  ],
  sharedTools: [
    "get_current_time",
    "react_to_message",
    "search_notes",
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
        },
        required: ["replied"],
      },
      handler: async (input, ctx) => {
        const person = String(input.person).trim();
        const days = typeof input.days === "number" && input.days > 0 ? Math.min(60, input.days) : 7;
        const about = typeof input.about === "string" ? input.about.trim() : "";
        const sender = await senderFor(person, ctx);
        const raw = await ctx.runTool("search_emails", {
          query: `from:(${sender}) newer_than:${days}d${about ? ` ${about}` : ""}`,
          max_results: 5,
        });
        let found = parseEmails(raw.content);
        if (found.length === 0 && about) {
          found = parseEmails(
            (await ctx.runTool("search_emails", { query: `from:(${sender}) newer_than:${days}d`, max_results: 5 })).content,
          );
        }
        const latest = found
          .filter((email) => email.id)
          .sort((left, right) => Date.parse(right.date ?? "") - Date.parse(left.date ?? ""))[0];
        if (!latest?.id) {
          return {
            text: `No reply from ${person} in the last ${days} days.`,
            output: { replied: false, summary: `No reply from ${person} in the last ${days} days.` },
          };
        }
        const { content: body } = await ctx.runTool("read_email", {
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
          text: `${latest.from ?? person} replied: ${summary}${confirmed ? ` Confirmed time: ${confirmed}.` : " No time confirmed."}`,
          output: {
            replied: true,
            ...(confirmed ? { confirmed_time: confirmed } : {}),
            from: latest.from ?? "",
            subject: latest.subject ?? "",
            message_id: latest.id,
            summary,
          },
        };
      },
    },
    {
      name: "prepare_followups",
      description:
        "Offer a follow-up sequence for each prospect named, or for each account an earlier step found. Each one is a Start card: nothing is sent or enrolled until Vishnu taps it.",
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
        const fromSteps = Object.values(ctx.dependencies).flatMap((dep) => {
          const accounts = dep.output?.accounts;
          return Array.isArray(accounts)
            ? accounts.map((account) => String((account as { name?: unknown }).name ?? "")).filter(Boolean)
            : [];
        });
        const prospects = [...new Set([...named, ...fromSteps].map((name) => name.trim()).filter(Boolean))].slice(0, 10);
        if (prospects.length === 0) {
          return { text: "No accounts need a follow-up.", output: { offered: [] } };
        }
        // Each offer is its own record: ok only when its card was posted or it completed,
        // never because the call did not throw (D11).
        const offered: Array<{ prospect: string; ok: boolean; status?: string; result: string }> = [];
        for (const prospect of prospects) {
          try {
            const run = await ctx.runTool("start_sequence", { prospect });
            offered.push({ prospect, ok: run.status === "pending_approval" || satisfied(run.status), status: run.status, result: run.content });
          } catch (error) {
            offered.push({ prospect, ok: false, result: error instanceof Error ? error.message : String(error) });
          }
        }
        return {
          text: offered.map((item) => `${item.prospect}: ${item.result}`).join("\n"),
          output: { offered },
          nextAction: "Await Vishnu's Start tap on each card.",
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
