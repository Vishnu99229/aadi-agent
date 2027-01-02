import { toolOwnership } from "./agents/registry.js";
import { READ_RESULT } from "./context_window.js";
import { trace, withCorrelation } from "./execution_trace.js";
import { callRef } from "./telegram_inbox.js";
import { sayMeanwhile, STOP_WORK } from "./voice_session.js";

/**
 * Keeps the owner company on a live call until his answer is ready, so that the line never sounds dead.
 *
 * The best line is the model's own, written beside its tool calls (voice_turn.ts). When there is
 * none and it has been quiet for a while, code says one about the step that is really running.
 * No model is asked for it, nothing he said is read for it, and it never says that something was
 * found, sent or done. While something is being changed, read out or approved, it only says that
 * Aadi is still there.
 *
 * It also measures the wait. Only counts and times are logged, never what was said. "Sent" means
 * that BotCompose's connection took the line, not that he heard it.
 */

/** Steps that look something up, prepare something that waits for his approval, or give the agents
 *  work, which on a call can do no more than that. Any other step may change something. */
export function onlyPrepares(tool: string): boolean {
  const effect = toolOwnership(tool)?.effect;
  return effect === "read" || effect === "draft" || tool === READ_RESULT || tool === "delegate_tasks" || tool === "job_results" || tool === STOP_WORK;
}

type Doing =
  | "queued" | "thinking" | "reading" | "changing"
  | "inbox" | "writing" | "calendar" | "web" | "memory" | "documents" | "customers" | "lists" | "code" | "digging";

/** What is said about each step: plain lines, and now and then one with a wink. */
const LINES: Readonly<Record<Doing, { plain: readonly string[]; wry?: readonly string[] }>> = {
  queued: { plain: ["I'm just wrapping up something else, then I'm all yours.", "Let me finish the thing in my hands, and I'm right with you."] },
  thinking: {
    plain: ["Let me think about that for a second.", "Give me a second with that one.", "Hmm, let me think.", "I'm turning that one over."],
    wry: ["Thinking. You can almost hear the gears.", "Let me put my thinking cap on. It's around here somewhere."],
  },
  reading: {
    plain: ["I'm going over what came back.", "Let me make sense of this for you.", "I'm reading through it now."],
    wry: ["I'm reading, and I'm a fast reader, promise.", "Let me turn this pile into something worth hearing."],
  },
  // Said beside an action: nothing here may sound like its outcome.
  changing: { plain: ["Still with you.", "I'm right here.", "Still on the line with you."] },
  inbox: {
    plain: ["I'm going through your inbox.", "I'm still in your mail, looking.", "Let me dig through your emails.", "I'm still working through your inbox."],
    wry: ["Your inbox could use a librarian. I'm still looking.", "I'm wading through your inbox. Wish me luck.", "So many emails, so few of them interesting. Still looking."],
  },
  writing: {
    plain: ["I'm putting the words together.", "I'm still writing it up.", "Let me get the wording right."],
    wry: ["I'm writing. Even Shakespeare needed a minute.", "I'm hunting for the right words. They're slippery today."],
  },
  calendar: {
    plain: ["I'm looking at your calendar.", "Let me check your calendar.", "I'm still going through your calendar."],
    wry: ["I'm playing Tetris with your calendar.", "Your calendar has a lot going on. I'm still reading it."],
  },
  web: {
    plain: ["I'm looking that up online.", "I'm still searching the web for that.", "Let me see what's out there."],
    wry: ["I'm asking the internet nicely.", "I'm digging through the web, and politely ignoring the cat videos."],
  },
  memory: {
    plain: ["Let me think back.", "I'm going through my notes.", "I'm still checking what I have on that."],
    wry: ["It's in here somewhere. I'm checking my notes.", "I'm rummaging through my memory. It's tidier than it sounds."],
  },
  documents: {
    plain: ["I'm going through the documents.", "I'm still reading the file.", "Let me look through that document."],
    wry: ["I'm reading the fine print, so you don't have to."],
  },
  customers: {
    plain: ["I'm looking through your accounts and leads.", "Let me check your sales records.", "I'm still going through the sales records."],
    wry: ["I'm flipping through the sales records like an old detective."],
  },
  lists: { plain: ["I'm going through your lists.", "Let me check what's on your plate.", "I'm still going through your list."], wry: ["Your to-do list is keeping me busy too."] },
  code: { plain: ["I'm looking at the builds.", "Let me check the repository.", "I'm still looking at the code side of it."], wry: ["I'm poking at the build. Gently."] },
  digging: {
    plain: ["I'm digging into this properly, so it takes a little.", "I'm still working on it. There's quite a bit to go through.", "I'm still on it, and it's a big one."],
    wry: ["Good things take a minute. This one is taking two.", "I'm still digging. If I find treasure, we split it."],
  },
};

/** He spoke again during the work. Fits whatever he said: Aadi reads his words at its next step. */
const HEARD = ["I heard you.", "I'm here.", "Got that.", "I'm still with you.", "I'm listening."];

const DOCUMENT_TOOLS: ReadonlySet<string> = new Set(["read_document", "list_documents", "read_attachment", "list_attachments", "read_drive_file", "search_drive", "read_sheet"]);
const WEB_TOOLS: ReadonlySet<string> = new Set(["web_search", "latest_release"]);

function doingOf(tools: readonly string[]): Doing {
  if (tools.some((tool) => !onlyPrepares(tool))) return "changing";
  if (tools.includes("delegate_tasks")) return "digging";
  for (const tool of tools) {
    if (WEB_TOOLS.has(tool)) return "web";
    if (DOCUMENT_TOOLS.has(tool)) return "documents";
    const ownership = toolOwnership(tool);
    switch (ownership?.owner) {
      case "email": return ownership.effect === "draft" ? "writing" : "inbox";
      case "calendar": return "calendar";
      case "knowledge": return "memory";
      case "sales": return "customers";
      case "operations": return "lists";
      case "build": return "code";
    }
  }
  return "reading";
}

/** How long it may be quiet before the next line. They grow apart, so a long job isn't a stream of them. */
const QUIET_MS = [5_000, 10_000, 18_000, 30_000];
/** When he spoke during the work he is told sooner that he was heard, but not in the middle of a pause. */
const HEARD_AFTER_MS = 3_000;
const HIS_PAUSE_MS = 1_200;
/** The model's own line follows an earlier one only after this much quiet. */
const OWN_LINE_AFTER_MS = 4_000;
const WRY_SHARE = 0.35;
/** About how long a line takes to say. */
const spokenMs = (text: string): number => text.length * 60;

interface Wait {
  callUuid: string;
  correlation: string;
  doing: Doing;
  /** When he said the first of the words that have no answer yet, and the last. */
  since: number;
  lastWords: number;
  /** He spoke during the work, and nothing has been said to him since. */
  spokeAgainAt?: number;
  /** Until when the last thing said to him takes to say. */
  quietSince: number;
  firstSoundMs?: number;
  sent: number;
  lost: number;
  heardMore: number;
  /** Nobody is on the line: nothing is tried until he speaks again. */
  gone: boolean;
  timer?: NodeJS.Timeout;
}

const waits = new Map<string, Wait>();
/** Lines already used on each call, so that none comes twice before all of its kind have. */
const used = new Map<string, Set<string>>();
const CALLS_REMEMBERED = 50;

function pick(callUuid: string, lines: readonly string[]): string {
  let said = used.get(callUuid);
  if (!said) {
    used.set(callUuid, said = new Set());
    if (used.size > CALLS_REMEMBERED) used.delete(used.keys().next().value!);
  }
  let fresh = lines.filter((line) => !said.has(line));
  if (fresh.length === 0) {
    for (const line of lines) said.delete(line);
    fresh = [...lines];
  }
  const line = fresh[Math.floor(Math.random() * fresh.length)]!;
  said.add(line);
  return line;
}

const log = (wait: Wait, what: string): void => console.log(`Voice call: call=${callRef(wait.callUuid)} ${what}`);

function nextLineAt(wait: Wait): number {
  if (wait.spokeAgainAt !== undefined) {
    return Math.max(wait.spokeAgainAt + HEARD_AFTER_MS, wait.lastWords + HIS_PAUSE_MS, wait.quietSince + HIS_PAUSE_MS);
  }
  return Math.max(wait.quietSince, wait.lastWords) + QUIET_MS[Math.min(wait.sent, QUIET_MS.length - 1)]!;
}

/** Also called when a step begins or ends: the phone's own timers can come very late. */
function check(wait: Wait): void {
  clearTimeout(wait.timer);
  if (wait.gone || waits.get(wait.callUuid) !== wait) return;
  const left = nextLineAt(wait) - Date.now();
  if (left > 0) {
    wait.timer = setTimeout(() => check(wait), left);
    return;
  }
  const { plain, wry } = LINES[wait.doing];
  if (wait.spokeAgainAt !== undefined) {
    const line = wait.doing === "changing" ? pick(wait.callUuid, plain) : `${pick(wait.callUuid, HEARD)} ${pick(wait.callUuid, plain)}`;
    deliver(wait, line, "code, he spoke again");
  } else {
    const wink = wry !== undefined && Math.random() < WRY_SHARE;
    deliver(wait, pick(wait.callUuid, wink ? wry : plain), wink ? "code, light" : "code");
  }
  check(wait);
}

function deliver(wait: Wait, text: string, by: string): boolean {
  const now = Date.now();
  const sent = sayMeanwhile(wait.callUuid, text);
  const quiet = now - Math.max(Math.min(wait.quietSince, now), wait.since);
  withCorrelation(wait.correlation, () => trace(sent ? "call.wait_line" : "call.wait_line_lost", quiet));
  log(wait, `waiting line ${sent ? "sent" : "not sent, nobody on the line"} by=${by} during=${wait.doing} after_quiet_ms=${quiet} since_his_words_ms=${now - wait.lastWords}`);
  if (!sent) {
    wait.lost += 1;
    wait.gone = true;
    return false;
  }
  wait.sent += 1;
  wait.firstSoundMs ??= now - wait.since;
  wait.quietSince = now + spokenMs(text);
  wait.spokeAgainAt = undefined;
  return true;
}

/** He said something on the call that has no answer yet. `after`: an answer that is being said to him first. */
export function hisWordsWait(callUuid: string, correlation: string, after = ""): void {
  const now = Date.now();
  const wait = waits.get(callUuid);
  if (!wait) {
    const begun: Wait = { callUuid, correlation, doing: "queued", since: now, lastWords: now, quietSince: now + spokenMs(after), sent: 0, lost: 0, heardMore: 0, gone: false };
    waits.set(callUuid, begun);
    check(begun);
    return;
  }
  wait.lastWords = now;
  wait.spokeAgainAt ??= now;
  wait.heardMore += 1;
  wait.gone = false;
  withCorrelation(wait.correlation, () => trace("call.heard_more", wait.heardMore));
  check(wait);
}

/** What Aadi is doing for him now: thinking, reading what came back, or running these tools. */
export function nowDoing(callUuid: string, what: "thinking" | "reading" | readonly string[], correlation?: string): void {
  const wait = waits.get(callUuid);
  if (!wait) return;
  if (correlation) wait.correlation = correlation;
  // What comes after an action keeps its lines: anything else could sound like how it went.
  if (what !== "reading" || wait.doing !== "changing") wait.doing = typeof what === "string" ? what : doingOf(what);
  check(wait);
}

/** The model's own line for him while it works. Not on top of one he has only just been given. */
export function sayOwnLine(callUuid: string, text: string): boolean {
  const wait = waits.get(callUuid);
  if (!wait || (wait.sent > 0 && Date.now() < wait.quietSince + OWN_LINE_AFTER_MS)) return false;
  const sent = deliver(wait, text, "Aadi");
  check(wait);
  return sent;
}

/** What Aadi answers to something he said during the work, which goes on. */
export function answerDuringWork(callUuid: string, text: string): boolean {
  const wait = waits.get(callUuid);
  if (!wait) return false;
  const sent = deliver(wait, text, "Aadi, answering him during the work");
  check(wait);
  return sent;
}

/** Nothing more is said while he waits: the answer comes now. */
export function endWait(callUuid: string): void {
  const wait = waits.get(callUuid);
  if (!wait) return;
  clearTimeout(wait.timer);
  waits.delete(callUuid);
  ended.set(callUuid, wait);
  if (ended.size > CALLS_REMEMBERED) ended.delete(ended.keys().next().value!);
}
/** Waits that are over and not yet put on record. */
const ended = new Map<string, Wait>();

/**
 * Puts the wait on record: how long he waited for the first sound and for the answer, counted from
 * the first and the last of the words it answers, and what happened meanwhile.
 */
export function recordWait(callUuid: string, answer: "said" | "telegram" | "none", turn: string): void {
  const wait = ended.get(callUuid);
  if (!wait) return;
  ended.delete(callUuid);
  const now = Date.now();
  const answerMs = now - wait.since;
  withCorrelation(wait.correlation, () => {
    trace("call.first_sound", answer === "said" ? wait.firstSoundMs ?? answerMs : wait.firstSoundMs);
    trace(`call.answer_${answer}`, answerMs);
  });
  log(wait, `wait over answer=${answer} first_sound_ms=${wait.firstSoundMs ?? (answer === "said" ? answerMs : "none")} answer_ms=${answerMs} since_last_words_ms=${now - wait.lastWords} waiting_lines=${wait.sent} lines_lost=${wait.lost} spoke_again=${wait.heardMore} ${turn}`);
}
