import { reportTap } from "./outcome_records.js";
import { InlineKeyboard, type Context } from "grammy";
import { JOB } from "./model_settings.js";
import {
  createNote,
  createTask,
  clearNotePendingTasks,
  getNote,
  type ItemTag,
  type NoteActionItem,
} from "./db.js";
import { runAgent } from "./agent.js";
import { confirmAction } from "./receipt.js";
import { complete } from "./llm.js";
import { offerAccountUpdateAfterWrapUp } from "./accounts.js";
import { DEAL_STAGES, parseDealStage, type DealStage } from "./account_logic.js";
import { draftMomForNote, MomNotDrafted } from "./mom.js";
import { definitelyRejectedWrite } from "./email_outcomes.js";
import {
  hasMomRecipients,
  type NoteMeeting,
} from "./mom_logic.js";

export interface WrapUpAnalysis {
  title: string;
  people: string;
  tag: ItemTag;
  date: string;
  key_points: string[];
  decisions: string[];
  open_questions: string[];
  action_items: NoteActionItem[];
  deal_stage: DealStage | null;
  content: string;
}

const wrapUpPrompt = `Turn Vishnu's raw call/meeting notes into structured notes. Return ONLY JSON:
{
  "title": "short title",
  "people": "comma-separated names",
  "tag": "work" | "personal",
  "date": "YYYY-MM-DD (use today in Asia/Kolkata unless notes state otherwise)",
  "key_points": ["..."],
  "decisions": ["only explicit decisions"],
  "open_questions": ["..."],
  "action_items": [{"text":"...","owner":"vishnu"|"other","owner_email":null or email,"tag":"work"|"personal","due_at":null or ISO8601}],
  "deal_stage": null or ${DEAL_STAGES.map((stage) => JSON.stringify(stage)).join(" | ")}
}
deal_stage is the stage the deal discussed is now at, only when the notes say so; otherwise null.
Never invent decisions, dates, stages, or commitments not in the notes.`;

function parseWrapUp(text: string): WrapUpAnalysis {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  const parsed = JSON.parse(text.slice(start, end + 1)) as WrapUpAnalysis;
  if (parsed.tag !== "work" && parsed.tag !== "personal") {
    parsed.tag = "work";
  }
  parsed.action_items = Array.isArray(parsed.action_items)
    ? parsed.action_items
    : [];
  parsed.deal_stage = parseDealStage(parsed.deal_stage) ?? null;
  parsed.content = formatNoteContent(parsed);
  return parsed;
}

function formatNoteContent(analysis: WrapUpAnalysis): string {
  return [
    `Date: ${analysis.date}`,
    `People: ${analysis.people}`,
    "",
    "Key points:",
    ...analysis.key_points.map((line) => `• ${line}`),
    "",
    "Decisions:",
    ...analysis.decisions.map((line) => `• ${line}`),
    "",
    "Open questions:",
    ...analysis.open_questions.map((line) => `• ${line}`),
    "",
    "Action items:",
    ...analysis.action_items.map(
      (item) =>
        `• ${item.text} (${item.owner === "vishnu" ? "Vishnu" : "Other"})`,
    ),
  ].join("\n");
}

export async function buildWrapUpNotes(rawInput: string): Promise<WrapUpAnalysis> {
  const response = await complete({
    role: JOB.notes,
    cacheTtl: "5m",
    task: "meeting_brief",
    maxTokens: 4096,
    tools: [],
    system: { cacheable: wrapUpPrompt },
    messages: [
      {
        role: "user",
        content: `<raw_notes>\n${rawInput}\n</raw_notes>`,
      },
    ],
  });
  const text = response.textParts.join("\n");
  console.log(
    `Wrap-up analysis: input_tokens=${response.usage.inputTokens}, output_tokens=${response.usage.outputTokens}`,
  );
  return parseWrapUp(text);
}

function noteKeyboard(noteId: number, showMom: boolean): InlineKeyboard {
  const keyboard = new InlineKeyboard()
    .text("Add my action items as tasks", `note:tasks:${noteId}`)
    .row()
    .text("Draft follow-up email", `note:draft:${noteId}`);
  if (showMom) {
    keyboard.row().text("Draft MoM email", `note:mom:${noteId}`);
  }
  return keyboard.row().text("Done", `note:done:${noteId}`);
}

export async function deliverWrapUp(
  ctx: Context,
  rawInput: string,
  meeting?: NoteMeeting | null,
): Promise<void> {
  const analysis = await buildWrapUpNotes(rawInput);
  const pending =
    analysis.action_items.length > 0 ? analysis.action_items : null;
  const showMom = Boolean(meeting && hasMomRecipients(meeting.attendees));
  const note = createNote(
    analysis.title,
    analysis.people,
    analysis.tag,
    analysis.content,
    pending,
    meeting ? JSON.stringify(meeting) : null,
  );
  console.log(`Note ${note.id}: stored`);
  // The note is on record: confirmed here, at the write (outside a tool call it records nothing).
  confirmAction(`Meeting notes filed: ${analysis.title}.`, `note:${note.id}`);

  const reply = `${analysis.title} (${analysis.tag})\n\n${analysis.content}\n\nNote id: ${note.id}`;
  await ctx.reply(reply, {
    reply_markup: noteKeyboard(note.id, showMom),
  });
  try {
    await offerAccountUpdateAfterWrapUp(ctx, analysis);
  } catch (error) {
    const errorType = error instanceof Error ? error.name : "UnknownError";
    console.error(`Account wrap-up offer failed (${errorType}).`);
  }
}

export async function handleNoteCallback(
  ctx: Context,
  operation: "tasks" | "draft" | "done" | "mom",
  noteId: number,
): Promise<void> {
  await ctx.answerCallbackQuery();
  const resource = `note:${noteId}`;
  const note = getNote(noteId);
  if (!note) {
    await reportTap(ctx, `note_${operation}`, { state: "declined", line: "That note is no longer available, so nothing changed.", resource });
    return;
  }

  if (operation === "done") {
    const had = !!note.pending_action_items;
    clearNotePendingTasks(noteId);
    await reportTap(ctx, "note_done", had
      ? { state: "completed", line: "Done: no tasks added from this note.", resource }
      : { state: "unchanged", line: "Nothing was waiting from this note.", resource });
    return;
  }

  if (operation === "mom") {
    // The note's other buttons stay: a MoM leaves its action items where they were.
    try {
      await draftMomForNote(noteId);
      await reportTap(ctx, "note_mom", { state: "pending_approval", line: "MoM draft is waiting for your approval. It will not send until you tap Send.", resource }, { keepButtons: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // By evidence: stopped before Gmail, rejected by Gmail, or a draft that may exist.
      const state = error instanceof MomNotDrafted ? "declined" : definitelyRejectedWrite(error) ? "failed" : "uncertain";
      await reportTap(ctx, "note_mom", {
        state,
        line: state === "uncertain" ? `I can't confirm whether the MoM draft was created. Check Gmail drafts before trying again. (${message})` : `No MoM drafted: ${message}`,
        resource,
      }, { keepButtons: true });
    }
    return;
  }

  if (operation === "tasks") {
    if (!note.pending_action_items) {
      await reportTap(ctx, "note_tasks", { state: "unchanged", line: "No pending action items for that note, so nothing was added.", resource });
      return;
    }
    const items = JSON.parse(note.pending_action_items) as NoteActionItem[];
    const mine = items.filter((item) => item.owner === "vishnu");
    const created: number[] = [];
    for (const item of mine) {
      const task = createTask(item.text, item.tag, item.due_at);
      created.push(task.id);
      console.log(`Task ${task.id}: status -> open`);
    }
    clearNotePendingTasks(noteId);
    await reportTap(ctx, "note_tasks", created.length
      ? { state: "completed", line: `Added ${created.length} task(s): ${created.map((id) => `#${id}`).join(", ")}.`, resource }
      : { state: "unchanged", line: "No action items assigned to you in that note, so nothing was added.", resource });
    return;
  }

  const instruction = `Draft a follow-up email recap from Vishnu's meeting notes below. Use search_emails to find the latest thread with the other person mentioned in the notes. If you cannot find a thread or email address, ask Vishnu for the email address instead of guessing. Never invent decisions or dates not in the notes. Create one draft_reply only; do not send.

<meeting_notes>
${note.content}
</meeting_notes>

People involved: ${note.people}`;

  const reply = await runAgent(instruction, {
    // A button tap with notes as data: the notes never count as his instruction or consent.
    guardText: "",
    saveUserMessage: false,
    task: "drafting",
    modelRole: JOB.notes,
  });
  await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } });
  await ctx.reply(reply);
}
