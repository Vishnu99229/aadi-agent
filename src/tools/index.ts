import type { LlmTool } from "../llm.js";
import type { SendConfirmation } from "../approvals.js";
import { CACHEABLE_TOOLS, FRESH_PROPERTY, RETRY_OF_PROPERTY } from "../agents/cache_policy.js";
import { hasEmailRecovery } from "../email_recovery.js";
import { acceptsRetryLink, RETRY_LINK_PROPERTY } from "../tool_executions.js";
import * as accountStatus from "./account_status.js";
import * as bookMeeting from "./book_meeting.js";
import * as confirmSendPendingDraft from "./confirm_send_pending_draft.js";
import * as createEvent from "./create_event.js";
import * as moveEvent from "./move_event.js";
import * as moveReminder from "./move_reminder.js";
import * as createMeeting from "./create_meeting.js";
import * as discardPendingDraft from "./discard_pending_draft.js";
import * as resendDraftCard from "./resend_draft_card.js";
import * as addAccount from "./add_account.js";
import * as addSalesFact from "./add_sales_fact.js";
import * as addCalendarAttendee from "./add_calendar_attendee.js";
import * as changeMeetingAttendees from "./change_meeting_attendees.js";
import * as addTask from "./add_task.js";
import * as markBillPaid from "./mark_bill_paid.js";
import * as removeDate from "./remove_date.js";
import * as cancelReminder from "./cancel_reminder.js";
import * as cancelScheduledSend from "./cancel_scheduled_send.js";
import * as editScheduledEmail from "./edit_scheduled_email.js";
import * as completeTask from "./complete_task.js";
import * as deleteCalendarEvent from "./delete_calendar_event.js";
import * as deleteTask from "./delete_task.js";
import * as findCrmLeads from "./find_crm_leads.js";
import * as leadCallStatus from "./lead_call_status.js";
import * as requestLeadCall from "./request_lead_call.js";
import * as forgetMemory from "./forget_memory.js";
import * as ignoreBill from "./ignore_bill.js";
import * as ignoreItem from "./ignore_item.js";
import * as listIgnored from "./list_ignored.js";
import * as resumeItem from "./resume_item.js";
import * as draftMom from "./draft_mom.js";
import * as draftNewEmail from "./draft_new_email.js";
import * as draftReply from "./draft_reply.js";
import * as listAttachments from "./list_attachments.js";
import * as readAttachment from "./read_attachment.js";
import * as getCurrentTime from "./get_current_time.js";
import * as addDate from "./add_date.js";
import * as listAccounts from "./list_accounts.js";
import * as listBills from "./list_bills.js";
import * as listEvents from "./list_events.js";
import * as listDates from "./list_dates.js";
import * as listDocuments from "./list_documents.js";
import * as listUpcomingDates from "./list_upcoming_dates.js";
import * as listReminders from "./list_reminders.js";
import * as listSalesFacts from "./list_sales_facts.js";
import * as listTasks from "./list_tasks.js";
import * as latestRelease from "./latest_release.js";
import * as learnQa from "./learn_qa.js";
import * as listMemories from "./list_memories.js";
import * as proposeCalendarEvent from "./propose_calendar_event.js";
import * as saveMemory from "./save_memory.js";
import * as searchMemory from "./search_memory.js";
import * as searchQa from "./search_qa.js";
import * as webSearch from "./web_search.js";
import * as updateMemory from "./update_memory.js";
import * as reactToMessage from "./react_to_message.js";
import * as readDocument from "./read_document.js";
import * as readDraft from "./read_draft.js";
import * as readDriveFile from "./read_drive_file.js";
import * as removeAccount from "./remove_account.js";
import * as removeSalesFact from "./remove_sales_fact.js";
import * as resolveContact from "./resolve_contact.js";
import * as readEmail from "./read_email.js";
import * as readSheet from "./read_sheet.js";
import * as searchDrive from "./search_drive.js";
import * as searchHistory from "./search_history.js";
import * as searchEmails from "./search_emails.js";
import * as searchEverywhere from "./search_everywhere.js";
import * as searchNotes from "./search_notes.js";
import * as sendEmail from "./send_email.js";
import * as setReminder from "./set_reminder.js";
import * as setSequenceTimezone from "./set_sequence_timezone.js";
import * as changeSequence from "./change_sequence.js";
import * as startSequence from "./start_sequence.js";
import * as stopSequence from "./stop_sequence.js";
import * as updateAccount from "./update_account.js";
import * as updateDraft from "./update_draft.js";
import * as buildInfo from "./build_info.js";
import * as listRecentBuilds from "./list_recent_builds.js";
import * as getBuildChecks from "./get_build_checks.js";
import * as getRepoState from "./get_repo_state.js";
import * as prepareBuild from "./prepare_build.js";
import * as answerContactQuestion from "./answer_contact_question.js";
import * as manageBigJob from "./manage_big_job.js";
import * as proposeMeetingSlots from "./propose_meeting_slots.js";
import { changeSetting, fileMeetingNotes, runMaintenance, showPanel } from "./owner_surface_tools.js";
import type { VoiceCallTurn } from "../voice_session.js";
import { ONE_MAILBOX, OWNER_TOOLS_OFFERED } from "../customer_mode.js";

export interface ToolTurn {
  /** 1 = the model's first step, decided from the owner's message alone. */
  iteration: number;
  /** Every tool the model called in this same step. */
  calledTools: readonly string[];
  /** Present only when the turn is the owner's own chat message (typed or voice). */
  confirmation?: SendConfirmation;
  /** Set only by code (the agent loop, dispatch), from the turn's grant: this answers a phone call. */
  voice?: VoiceCallTurn;
  /** The owner's own words for this turn (no quoted-message wrapper). */
  userText?: string;
  /** What he added on a live call after the message the turn began with, as the conversation keeps it. */
  saidSince?: readonly string[];
  /** Set only by the agent loop: tools whose last call in an earlier step of this turn didn't finish. */
  unfinished?: readonly string[];
  /** Set only by dispatch: this call comes straight from his own chat turn, not
   *  from a delegated goal, a workflow step, A2A or a background job. Never trust
   *  a value a caller passes in. */
  ownTurn?: boolean;
  /** Set only by the agent loop on the model's own tool calls. The command-guarantee
   *  fallback, workflows and other code paths never set it. */
  modelCalled?: boolean;
  /** Set only by dispatch: the call is made inside a job's step. A file read there is kept
   *  only when the step asks for that. */
  delegated?: boolean;
  /** Set only by dispatch: one of Aadi's own agents, on his own live message. It stands in for
   *  ownTurn where his message is what counts (memories, a build card), never for a send. */
  forOwner?: boolean;
  /** Set only by dispatch: he asked for nothing to be changed, so only reads run. */
  noChanges?: boolean;
  /** Set only by dispatch, inside a job's step: the scheduled emails, by id, he authorized the
   *  job to change. Undefined on any other turn. */
  scheduledChanges?: readonly number[];
  /** Telegram context for the current user message (react only). */
  ctx?: { react: (emoji: string) => Promise<unknown> };
}

export interface RegisteredTool {
  definition: Extract<LlmTool, { type: "function" }>;
  /** How a job's step is offered it, when it works differently there (ToolTurn.delegated). */
  taskDefinition?: Extract<LlmTool, { type: "function" }>;
  handler: (input: unknown, turn: ToolTurn) => string | Promise<string>;
}

const modules = {
  account_status: accountStatus,
  answer_contact_question: answerContactQuestion,
  change_setting: changeSetting,
  file_meeting_notes: fileMeetingNotes,
  manage_big_job: manageBigJob,
  propose_meeting_slots: proposeMeetingSlots,
  run_maintenance: runMaintenance,
  show_panel: showPanel,
  add_account: addAccount,
  add_sales_fact: addSalesFact,
  add_calendar_attendee: addCalendarAttendee,
  change_meeting_attendees: changeMeetingAttendees,
  add_date: addDate,
  add_task: addTask,
  book_meeting: bookMeeting,
  cancel_reminder: cancelReminder,
  cancel_scheduled_send: cancelScheduledSend,
  edit_scheduled_email: editScheduledEmail,
  complete_task: completeTask,
  confirm_send_pending_draft: confirmSendPendingDraft,
  create_event: createEvent,
  create_meeting: createMeeting,
  delete_calendar_event: deleteCalendarEvent,
  discard_pending_draft: discardPendingDraft,
  delete_task: deleteTask,
  draft_mom: draftMom,
  draft_new_email: draftNewEmail,
  find_crm_leads: findCrmLeads,
  lead_call_status: leadCallStatus,
  request_lead_call: requestLeadCall,
  forget_memory: forgetMemory,
  draft_reply: draftReply,
  get_current_time: getCurrentTime,
  ignore_bill: ignoreBill,
  ignore_item: ignoreItem,
  latest_release: latestRelease,
  learn_qa_bank: learnQa,
  list_accounts: listAccounts,
  list_attachments: listAttachments,
  list_bills: listBills,
  list_dates: listDates,
  resolve_contact: resolveContact,
  list_documents: listDocuments,
  list_events: listEvents,
  list_ignored: listIgnored,
  list_upcoming_dates: listUpcomingDates,
  list_reminders: listReminders,
  list_sales_facts: listSalesFacts,
  list_tasks: listTasks,
  list_memories: listMemories,
  mark_bill_paid: markBillPaid,
  move_event: moveEvent,
  move_reminder: moveReminder,
  propose_calendar_event: proposeCalendarEvent,
  react_to_message: reactToMessage,
  resend_draft_card: resendDraftCard,
  read_attachment: readAttachment,
  read_document: readDocument,
  read_draft: readDraft,
  read_drive_file: readDriveFile,
  remove_account: removeAccount,
  remove_sales_fact: removeSalesFact,
  remove_date: removeDate,
  read_email: readEmail,
  save_memory: saveMemory,
  resume_item: resumeItem,
  read_sheet: readSheet,
  search_drive: searchDrive,
  search_history: searchHistory,
  search_emails: searchEmails,
  search_everywhere: searchEverywhere,
  search_memory: searchMemory,
  search_notes: searchNotes,
  search_qa_bank: searchQa,
  web_search: webSearch,
  send_email: sendEmail,
  set_reminder: setReminder,
  set_sequence_timezone: setSequenceTimezone,
  change_sequence: changeSequence,
  start_sequence: startSequence,
  stop_sequence: stopSequence,
  update_account: updateAccount,
  update_memory: updateMemory,
  update_draft: updateDraft,
  get_build: buildInfo,
  list_recent_builds: listRecentBuilds,
  get_build_checks: getBuildChecks,
  get_repo_state: getRepoState,
  prepare_build: prepareBuild,
} as const satisfies Record<string, RegisteredTool>;

/** Fixed order so the Anthropic cached prefix never changes with object-key churn or optional tools. */
export const TOOL_ORDER = [
  "account_status",
  "add_account",
  "add_calendar_attendee",
  "add_date",
  "add_task",
  "cancel_reminder",
  "complete_task",
  "draft_mom",
  "forget_memory",
  "draft_reply",
  "get_current_time",
  "ignore_bill",
  "ignore_item",
  "learn_qa_bank",
  "list_accounts",
  "list_attachments",
  "list_bills",
  "list_dates",
  "list_events",
  "list_ignored",
  "list_upcoming_dates",
  "list_reminders",
  "list_tasks",
  "list_memories",
  "mark_bill_paid",
  "propose_calendar_event",
  "create_meeting",
  "delete_calendar_event",
  "react_to_message",
  "read_attachment",
  "read_document",
  "read_drive_file",
  "remove_account",
  "remove_date",
  "read_email",
  "save_memory",
  "resume_item",
  "read_sheet",
  "search_drive",
  "search_emails",
  "search_everywhere",
  "search_memory",
  "search_notes",
  "search_qa_bank",
  "web_search",
  "set_reminder",
  "update_account",
  "update_memory",
  "update_draft",
  "delete_task",
  "read_draft",
  "draft_new_email",
  "confirm_send_pending_draft",
  "discard_pending_draft",
  "resend_draft_card",
  "search_history",
  "start_sequence",
  "stop_sequence",
  "send_email",
  "create_event",
  "book_meeting",
  "move_event",
  "cancel_scheduled_send",
  "set_sequence_timezone",
  "add_sales_fact",
  "list_sales_facts",
  "remove_sales_fact",
  "resolve_contact",
  "latest_release",
  "change_meeting_attendees",
  "list_documents",
  // In place of the Telegram slash commands: chosen by what he means, not by a command.
  "show_panel",
  "change_setting",
  "manage_big_job",
  "file_meeting_notes",
  "run_maintenance",
  "answer_contact_question",
  "propose_meeting_slots",
  // A schedule-only email's edits, once read from his words by the removed pre-route.
  "edit_scheduled_email",
  // Appended, so the cached prefix before it is unchanged.
  "change_sequence",
  "move_reminder",
  "find_crm_leads",
  "request_lead_call",
  "lead_call_status",
  // Aadi's own code, once reached only through the Build Agent. prepare_build posts a card;
  // nothing starts, merges or deploys without his tap.
  "get_build",
  "list_recent_builds",
  "get_build_checks",
  "get_repo_state",
  "prepare_build",
] as const;

/**
 * A cacheable read also takes `fresh`, so a model can ask for the latest data
 * instead of the shared cache's copy. The dispatcher strips it before the tool runs.
 */
function withFreshOption(name: string, tool: RegisteredTool): RegisteredTool {
  if (!CACHEABLE_TOOLS.includes(name)) {
    return tool;
  }
  type Definition = RegisteredTool["definition"];
  const withFresh = (definition: Definition): Definition => {
    const schema = definition.inputSchema;
    return { ...definition, inputSchema: { ...schema, properties: { ...(schema.properties ?? {}), fresh: FRESH_PROPERTY } } };
  };
  const inTask = tool.taskDefinition;
  return {
    ...tool,
    definition: withFresh(tool.definition),
    // A file a step reads without keeping it is never answered from the cache.
    ...(inTask && !("keep" in (inTask.inputSchema.properties ?? {})) ? { taskDefinition: withFresh(inTask) } : {}),
  };
}

/**
 * Email write tools, and the write tools that accept linked retries (tool_executions),
 * advertise retry_of so a model can link a corrected attempt to one prior failure. The
 * dispatcher validates the link and strips it before the tool runs.
 */
function withRetryOfOption(name: string, tool: RegisteredTool): RegisteredTool {
  const property = hasEmailRecovery(name) ? RETRY_OF_PROPERTY : acceptsRetryLink(name) ? RETRY_LINK_PROPERTY : undefined;
  if (!property) {
    return tool;
  }
  const schema = tool.definition.inputSchema;
  return {
    ...tool,
    definition: {
      ...tool.definition,
      inputSchema: {
        ...schema,
        properties: { ...(schema.properties ?? {}), retry_of: property },
      },
    },
  };
}

/** With one mailbox there is none to choose: the parameters that name one are not offered. */
function withOneMailbox(tool: RegisteredTool): RegisteredTool {
  type Definition = RegisteredTool["definition"];
  const without = (definition: Definition): Definition => {
    const schema = definition.inputSchema;
    const properties = Object.fromEntries(
      Object.entries(schema.properties ?? {}).filter(([name, property]) => !(MAILBOX_PARAMETERS.has(name) && choosesMailbox(property))),
    );
    return { ...definition, inputSchema: { ...schema, properties } };
  };
  return {
    ...tool,
    definition: without(tool.definition),
    ...(tool.taskDefinition ? { taskDefinition: without(tool.taskDefinition) } : {}),
  };
}

const MAILBOX_PARAMETERS: ReadonlySet<string> = new Set(["account", "google_account", "calendar"]);

/** "account" is also a client's sales account, which stays. */
function choosesMailbox(property: unknown): boolean {
  const choices = (property as { enum?: unknown }).enum;
  return Array.isArray(choices) && choices.includes("work") && choices.includes("personal");
}

/** Aadi's own code: only the owner's Aadi has these. */
const BUILD_TOOLS: ReadonlySet<string> = new Set(["get_build", "list_recent_builds", "get_build_checks", "get_repo_state", "prepare_build"]);

export const tools: Record<string, RegisteredTool> = Object.fromEntries(
  TOOL_ORDER.filter((name) => OWNER_TOOLS_OFFERED || !BUILD_TOOLS.has(name)).map((name) => {
    const tool = withRetryOfOption(name, withFreshOption(name, modules[name]));
    return [name, ONE_MAILBOX ? withOneMailbox(tool) : tool];
  }),
);

/** Read and draft tools a forwarded message may use. Nothing here sends, books, or writes. */
export const FORWARDED_TOOLS = [
  "account_status",
  "draft_mom",
  "draft_reply",
  "get_current_time",
  "list_accounts",
  "list_attachments",
  "list_bills",
  "list_dates",
  "list_events",
  "list_ignored",
  "list_upcoming_dates",
  "list_reminders",
  "list_tasks",
  "list_memories",
  "propose_calendar_event",
  "read_attachment",
  "read_document",
  "read_drive_file",
  "read_email",
  "read_sheet",
  "search_drive",
  "search_emails",
  "search_memory",
  "search_notes",
  "search_qa_bank",
  "web_search",
  "latest_release",
  "read_draft",
  "draft_new_email",
  "search_history",
  "list_documents",
] as const;
