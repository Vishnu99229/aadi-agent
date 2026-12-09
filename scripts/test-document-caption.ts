import "dotenv/config";

process.env.AADI_DB_PATH ??= ":memory:";
process.env.LLM_PROVIDER ??= "claude";
process.env.TELEGRAM_BOT_TOKEN ??= "test-token";
process.env.OWNER_TELEGRAM_ID ??= "1";
process.env.CLAUDE_MODEL ??= "test-model-a";
process.env.ANTHROPIC_API_KEY ??= "test-key";
process.env.BRIEF_TIME ??= "08:00";

import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { runAgent, setToolInterceptorForTests } from "../src/agent.ts";
import { createDocument, getDocument } from "../src/db.ts";
import { ingestDocumentBytes } from "../src/documents.ts";
import { setCompleteForTests, type CompleteResult } from "../src/llm.ts";
import {
  RECENT_UPLOAD_WINDOW_MS,
  recordRecentUpload,
} from "../src/recent_upload.ts";
import { modelReply } from "./fakes.ts";

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}

function fakeResult(text: string): CompleteResult {
  return {
    textParts: [text],
    toolCalls: [],
    usage: { inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0 },
    stopReason: "end_turn",
  };
}

function analysisJson(summary: string): string {
  return JSON.stringify({
    tag: "personal",
    document_type: "note",
    summary_bullets: [summary],
    dates: [],
    money: [],
    risks: [],
    action_items: [],
  });
}

async function buildTextPdf(marker: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  for (let line = 0; line < 8; line += 1) {
    page.drawText(marker, {
      x: 48,
      y: 720 - line * 18,
      size: 14,
      font,
      color: rgb(0, 0, 0),
    });
  }
  return new Uint8Array(await doc.save());
}

{
  assert(RECENT_UPLOAD_WINDOW_MS === 4 * 60 * 60 * 1_000, "recent-upload window is 4 hours");
  console.log("recent-upload window: ok");
}

{
  let analysisCalls = 0;
  setCompleteForTests(async () => {
    analysisCalls += 1;
    return fakeResult(analysisJson("wasted summary"));
  });
  const bytes = await buildTextPdf("CAPTION PATH FIGURES 42 CRORE WHATSAPP");
  const ingested = await ingestDocumentBytes({
    fileName: "brief.pdf",
    mimeType: "application/pdf",
    bytes,
    tag: "personal",
    skipSummaryAnalysis: true,
  });
  assert(analysisCalls === 0, "captioned path must not call summary analysis LLM");
  assert(ingested.reply === "", "no template reply when summary skipped");
  assert(ingested.answeredPrompt !== true, "answeredPrompt stays false");
  const row = getDocument(ingested.documentId);
  assert(
    Boolean(row?.extracted_text.includes("CAPTION PATH")),
    "text stored for read_document",
  );
  assert(
    !/^Type:/m.test(ingested.reply) && !/Summary:/i.test(ingested.reply),
    "reply is not the summary template",
  );
  setCompleteForTests(undefined);
  console.log("captioned PDF: extract+store only, one agent reply expected upstream: ok");
}

{
  let analysisCalls = 0;
  setCompleteForTests(async () => {
    analysisCalls += 1;
    return fakeResult(analysisJson("standard uncaptioned summary"));
  });
  const bytes = await buildTextPdf("UNCAPTIONED SUMMARY MARKER LIABILITY");
  const ingested = await ingestDocumentBytes({
    fileName: "plain.pdf",
    mimeType: "application/pdf",
    bytes,
    tag: "personal",
  });
  assert(analysisCalls >= 1, "uncaptioned PDF still runs summary analysis");
  assert(/Summary:/i.test(ingested.reply), "uncaptioned reply is the summary template");
  assert(/Type:/i.test(ingested.reply), "uncaptioned reply has Type line");
  setCompleteForTests(undefined);
  console.log("uncaptioned PDF summary unchanged: ok");
}

{
  const prior =
    "Type: note (personal)\n\nSummary:\n• Long template dump about Epicode figures and every section of the PDF.";
  const rewritten = "WhatsApp brief: revenue up; focus on 3 wins. Ask for the deck.";
  const doc = createDocument(
    "figures.pdf",
    "personal",
    "Revenue 12 crore. Three wins: X, Y, Z. Deck attached.",
    null,
  );
  recordRecentUpload(doc.id, "figures.pdf", "PDF");

  let readCalled = false;
  let sawCheckRetry = false;
  let agentCalls = 0;
  setToolInterceptorForTests((call) => {
    if (call.name === "read_document") {
      readCalled = true;
      const id = (call.input as { id?: number }).id;
      assert(id === doc.id, `read_document id ${id} matches recent upload`);
      return getDocument(doc.id)!.extracted_text;
    }
    throw new Error(`unexpected tool ${call.name}`);
  });
  // There is no reply checker: nothing in code forces a re-read or retries a reply. The
  // model reads the recent upload (the prompt's rule) and its rewrite is the reply.
  setCompleteForTests(async (params) => {
    if (params.tools.length === 0) {
      return modelReply({ text: '{"facts":[]}' });
    }
    agentCalls += 1;
    const last = params.messages.at(-1);
    if (last?.role === "user" && typeof last.content === "string" && last.content.startsWith("A check of your reply")) {
      sawCheckRetry = true;
    }
    if (last?.role === "tool") {
      return modelReply({ text: rewritten });
    }
    return modelReply({
      text: "",
      tools: [{ name: "read_document", input: { id: doc.id, question: "make it concise" } }],
    });
  });

  const reply = await runAgent("make it concise", {
    saveUserMessage: false,
    saveAssistantMessage: false,
    skipHistory: true,
  });
  assert(!sawCheckRetry, "no checker retry prompt is ever sent");
  assert(agentCalls === 2, `one call to read, one to answer: no extra inference call (${agentCalls})`);
  assert(readCalled, "the recent upload is read by id");
  assert(reply === rewritten, `got rewritten text, not prior: ${reply.slice(0, 80)}`);
  assert(reply !== prior, "reply is not identical to the previous assistant message");
  setCompleteForTests(undefined);
  setToolInterceptorForTests(undefined);
  console.log("make it concise reads the document: ok");
}

console.log("test-document-caption: all passed");
