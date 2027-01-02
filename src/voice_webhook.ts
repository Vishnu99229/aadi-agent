import { createHash, timingSafeEqual } from "node:crypto";
import type { Server } from "node:http";
import express, { type NextFunction, type Request, type Response } from "express";
import { config } from "./config.js";
import { isShuttingDown } from "./lifecycle.js";
import { callRef, persistVoiceRequest, releaseVoiceIdentity, voiceIdentity } from "./telegram_inbox.js";
import { answerCompletion, LLM_PATH } from "./voice_llm.js";
import {
  callerTurnCount, callerWords, expectRequest, finishRequest, promiseTelegram, SAY, stopWaiting, waitFor, type CallTurn, type VoiceRequest, type WaitingCaller,
} from "./voice_session.js";

/**
 * Where BotCompose hands over what the owner says to Aadi on a phone call: one tool, ask_aadi, and
 * one answer to say back. Off unless VOICE_ASK_ENABLED is set, bound to loopback only, and every
 * request needs the bearer token before its body is even read.
 *
 * Nothing runs here. A request joins the same queue as his Telegram messages, so the two never
 * work at once, and voice_turn.ts answers it. A delivery that comes again joins the first one.
 * Until he has confirmed that only his number can reach the bot, nothing is queued at all: the
 * request's shape is logged and the caller hears a fixed sentence.
 *
 * The same server also answers a call directly, as the model BotCompose uses for it (voice_llm.ts).
 */
const PATH = "/voice/ask";
const TOOL = "ask_aadi";
const MIN_TOKEN = 24;
/** Room for the transcript of a long call. */
const BODY_LIMIT = "1mb";

export function startVoiceWebhook(notify: () => void): Server | undefined {
  if (!config.voiceAskToken || config.voiceAskToken.length < MIN_TOKEN) {
    console.error(`Voice webhook: not started; VOICE_ASK_TOKEN must have at least ${MIN_TOKEN} characters.`);
    return undefined;
  }
  const token = config.voiceAskToken;
  const app = express();
  app.disable("x-powered-by");
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (holdsToken(req.headers.authorization, token)) return next();
    console.log("Voice webhook: refused, invalid bearer token");
    res.status(401).json({ error: "unauthorized" });
  });
  app.post(PATH, express.json({ limit: BODY_LIMIT }), (req: Request, res: Response) => {
    void answer(req, res, notify).catch((error: unknown) => {
      console.error(`Voice webhook: failed (${error instanceof Error ? error.name : "UnknownError"})`);
      if (!res.headersSent) res.status(500).json({ answer: SAY.interrupted });
    });
  });
  app.post(LLM_PATH, express.json({ limit: BODY_LIMIT }), (req: Request, res: Response) => {
    void answerCompletion(req, res, notify).catch((error: unknown) => {
      console.error(`Voice call: failed (${error instanceof Error ? error.name : "UnknownError"})`);
      if (!res.headersSent) res.status(500).json({ error: { message: "internal error" } });
      else res.end();
    });
  });
  app.use((_req: Request, res: Response) => { res.status(404).json({ error: "not found" }); });
  // Never the parser's own message: it can quote the body.
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = Number((error as { status?: unknown } | null)?.status);
    console.log(`Voice webhook: unreadable body (${error instanceof Error ? error.name : "UnknownError"})`);
    if (!res.headersSent) res.status(status >= 400 && status < 500 ? status : 400).json({ error: "unreadable body" });
  });
  const server = app.listen(config.voiceAskPort, "127.0.0.1", (error?: Error) => {
    if (error) return;
    console.log(`Voice webhook: listening on 127.0.0.1:${config.voiceAskPort}; caller_restriction_confirmed=${config.voiceCallerRestrictionConfirmed} transcript_confirmed=${config.voiceTranscriptConfirmed} window_ms=${config.voiceAskWindowMs}${config.voiceApprovalTestUntil ? ` approval_test_until=${new Date(config.voiceApprovalTestUntil).toISOString()}` : ""}`);
  });
  // A port in use must never take Telegram down with it.
  server.on("error", (error: NodeJS.ErrnoException) => console.error(`Voice webhook: server error (${error.code ?? error.name})`));
  return server;
}

function holdsToken(header: string | undefined, token: string): boolean {
  const given = /^Bearer\s+(\S+)$/i.exec(header ?? "")?.[1] ?? "";
  // Digests are the same length, so the comparison says nothing about the token's.
  const digest = (value: string): Buffer => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(given), digest(token)) && given.length > 0;
}

async function answer(req: Request, res: Response, notify: () => void): Promise<void> {
  const startedAt = Date.now();
  const parsed = parseRequest(req.body);
  logShape(req, parsed);
  const ref = parsed ? callRef(parsed.request.callUuid) : "none";
  const say = (text: string, how: string): void => {
    console.log(`Voice webhook: call=${ref} ${how} chars=${text.length} ms=${Date.now() - startedAt}`);
    if (!res.headersSent) res.json({ answer: text });
  };
  if (!config.voiceCallerRestrictionConfirmed) return say(SAY.locked, "refused: caller restriction not confirmed");
  if (!parsed) return say(SAY.unclear, "refused: not a request that can be read");
  if (isShuttingDown()) return say(SAY.restarting, "refused: restarting");

  const { identity, request } = parsed;
  let done = false;
  const caller: WaitingCaller = {
    send: (text) => {
      if (done || res.headersSent || res.destroyed) return Promise.resolve(false);
      done = true;
      clearTimeout(timer);
      return new Promise<boolean>((resolve) => {
        // "finish": all of it was handed to the connection. "close" first means he never got it.
        res.once("finish", () => resolve(true));
        res.once("close", () => resolve(res.writableFinished));
        say(text, "answered");
      });
    },
  };
  // From when the request came in, not from when its turn in the queue does.
  const timer = setTimeout(() => {
    if (done) return;
    done = true;
    stopWaiting(identity, caller);
    promiseTelegram(identity);
    say(SAY.late, "window over, the answer goes to Telegram");
  }, Math.max(0, config.voiceAskWindowMs - (Date.now() - startedAt)));
  res.once("close", () => { clearTimeout(timer); stopWaiting(identity, caller); });
  const instead = (text: string, how: string): void => { done = true; clearTimeout(timer); say(text, how); };

  // One thread, and no await between the two: the turn can't begin before the caller is waiting.
  const row = persistVoiceRequest(identity, request, config.ownerTelegramId);
  if (row.kind === "full") return instead(SAY.busy, "refused: queue full");
  if (row.kind === "seen") {
    if (row.answer) return instead(row.answer, "repeated delivery, same answer again");
    if ((row.state === "queued" || row.state === "running") && waitFor(identity, caller)) {
      console.log(`Voice webhook: call=${ref} repeated delivery joined the request under way`);
      return;
    }
    if (row.state === "queued") return instead(SAY.late, "repeated delivery of one queued before a restart");
    // He is told how that one ended. Asked in the same words after this, it is a new request.
    if (request.readOnly) releaseVoiceIdentity(identity);
    return row.state === "completed"
      ? instead(SAY.sent, "repeated delivery, answered on Telegram")
      : instead(SAY.interrupted, "repeated delivery of one that did not finish");
  }
  expectRequest(identity);
  waitFor(identity, caller);
  console.log(`Voice webhook: call=${ref} queued request=${-row.updateId} read_only=${request.readOnly === true}`);
  try {
    notify();
  } catch (error) {
    finishRequest(identity);
    throw error;
  }
}

// ---------------------------------------------------------------- BotCompose's payload

const CALLER_ROLES: ReadonlySet<string> = new Set(["user", "caller", "customer", "human"]);
const ASSISTANT_ROLES: ReadonlySet<string> = new Set(["assistant", "bot", "agent", "ai"]);
const OTHER_ROLES: ReadonlySet<string> = new Set(["system", "tool", "function"]);

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);

/** The one place that knows BotCompose's field names, until its real payload has been seen. */
function parseRequest(body: unknown): { identity: string; request: VoiceRequest } | undefined {
  if (!isFields(body) || body.function_name !== TOOL) return undefined;
  const callUuid = typeof body.call_uuid === "string" ? body.call_uuid.trim() : "";
  if (!/^[\w.:-]{1,128}$/.test(callUuid)) return undefined;
  const args = argumentsOf(body.function_args);
  const request = typeof args?.request === "string" ? args.request.trim() : "";
  if (!request) return undefined;
  const transcript = readTranscript(body.transcript);
  const toolCallId = typeof body.tool_call_id === "string" && body.tool_call_id.trim() ? body.tool_call_id.trim() : undefined;
  // Which spoken request this is, the same however often it is delivered. By his own words and how
  // often he had spoken, when the transcript has them: one thing he says runs once, also when
  // BotCompose's model words it again or splits it into several tool calls, since Aadi is given all
  // of what he said. Else by the id of the tool call. Else by the words of the request, which hold
  // only until he has had an answer (releaseVoiceIdentity).
  const said = transcript ? callerWords(transcript) : "";
  const digest = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 24);
  const which = said ? `t${callerTurnCount(transcript!)}:${digest(said)}` : toolCallId ? `id:${digest(toolCallId)}` : `r:${digest(request)}`;
  const readOnly = !said && !toolCallId;
  return {
    identity: voiceIdentity(callUuid, which),
    request: { callUuid, request, ...(transcript ? { transcript } : {}), ...(readOnly ? { readOnly } : {}) },
  };
}

function argumentsOf(value: unknown): Fields | undefined {
  if (typeof value !== "string") return isFields(value) ? value : undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return isFields(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The call so far, as the platform recorded it: only ever from its own field beside the tool's
 * arguments, which are what BotCompose's model wrote. One turn that can't be read makes the
 * whole of it unusable, since what he agreed to could be the part that is missing.
 */
function readTranscript(value: unknown): CallTurn[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const turns: CallTurn[] = [];
  for (const item of value) {
    if (!isFields(item) || typeof item.role !== "string") return undefined;
    const role = item.role.toLowerCase();
    if (OTHER_ROLES.has(role)) continue;
    const by = CALLER_ROLES.has(role) ? "caller" : ASSISTANT_ROLES.has(role) ? "assistant" : undefined;
    if (!by || typeof item.content !== "string") return undefined;
    const text = item.content.trim();
    if (text) turns.push({ by, text });
  }
  return turns.length > 0 ? turns : undefined;
}

// ---------------------------------------------------------------- what the log may hold

const loggedShapes = new Set<string>();
const SAFE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const names = (value: Fields): string[] => Object.keys(value).map((key) => (SAFE_NAME.test(key) ? key : "(unusual name)")).sort();

/** Names and types only: never a value, a number, a word he said or a credential. */
function shapeOf(value: unknown, depth = 0): string {
  if (Array.isArray(value)) {
    const kinds = [...new Set(value.slice(0, 200).map((item) => shapeOf(item, depth + 1)))].slice(0, 4);
    return `[${kinds.join(" | ")}]`;
  }
  if (!isFields(value)) return value === null ? "null" : typeof value;
  if (depth >= 3) return "{…}";
  const fields = names(value).slice(0, 40);
  const role = typeof value.role === "string" ? value.role.toLowerCase() : undefined;
  const known = role && (CALLER_ROLES.has(role) || ASSISTANT_ROLES.has(role) || OTHER_ROLES.has(role)) ? `(role ${role})` : role ? "(role not known)" : "";
  return `{${fields.map((field) => `${field}: ${field in value ? shapeOf(value[field], depth + 1) : "?"}`).join(", ")}}${known}`;
}

function logShape(req: Request, parsed: ReturnType<typeof parseRequest>): void {
  const body: unknown = req.body;
  const turns = isFields(body) && Array.isArray(body.transcript) ? body.transcript.length : 0;
  console.log(`Voice webhook: received bytes=${Number(req.headers["content-length"]) || 0} readable=${parsed !== undefined} transcript_turns=${turns} transcript_readable=${parsed?.request.transcript !== undefined}`);
  const headers = Object.keys(req.headers).filter((name) => SAFE_NAME.test(name)).sort().join(", ");
  const shape = `body=${shapeOf(body)} headers=[${headers}]`;
  if (loggedShapes.has(shape) || loggedShapes.size >= 50) return;
  loggedShapes.add(shape);
  console.log(`Voice webhook: payload shape ${shape.slice(0, 2_000)}`);
}
