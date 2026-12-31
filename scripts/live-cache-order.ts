/**
 * PAID, and only with an approved amount. Measures how much of a request DeepSeek reuses with what
 * changes from turn to turn in different places, and whether the model still goes by it there:
 * by the newest facts in it, and by a rule that stands only in it. See docs/PROMPT_CACHING.md.
 *
 *   CACHE_ORDER_APPROVED_USD=0.55 npm run live:cache-order -- deepseek-v4-pro today,marked
 *   CACHE_ORDER_FULL=1            requests about as large as Aadi's own, to compare the waiting time
 *
 * Without the amount, or with less than the most it could cost, it says what it would do and sends
 * nothing. It adds up what each answer cost and stops before the amount could be passed.
 * All text it sends is made up below: nothing of his chat, mail, memories or prompts.
 * No tool is run, no setting is changed and nothing is saved.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { toOpenRouterMessages, type LlmMessage } from "../src/llm.ts";

const model = process.argv[2] ?? "deepseek-v4-pro";
const TURNS = Number(process.env.CACHE_ORDER_TURNS ?? 4);
/** The provider keeps a request for reuse a few seconds after it has answered it. */
const PAUSE_MS = 15_000;
const MAX_ANSWER = 40;
/** Aadi's own request held about 10,000 tokens of instructions, 25,000 of tools and 11,000 of chat on 30 Dec 2026. */
const FULL = process.env.CACHE_ORDER_FULL === "1";
/** Dollars per million: new, reused and written tokens in peak hours, 31 Dec 2026 (api-docs.deepseek.com/quick_start/pricing). */
const PEAK_PRICE: Record<string, [input: number, reused: number, output: number]> = {
  "deepseek-flash": [0.3, 0.006, 1.2],
  "deepseek-v4-pro": [1.32, 0.044, 3.96],
};
/** Half the price outside 01:00-04:00 and 06:00-10:00 UTC, Monday to Friday. Counted as peak when that begins within half an hour. */
const peak = [0, 30].some((minutes) => {
  const at = new Date(Date.now() + minutes * 60_000);
  const hour = at.getUTCHours();
  return at.getUTCDay() % 6 !== 0 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
});
const price = (PEAK_PRICE[model] ?? PEAK_PRICE["deepseek-v4-pro"]!).map((dollars) => (peak ? dollars : dollars / 2)) as [number, number, number];

const THINGS = ["parcel", "shelf", "invoice", "van", "depot", "label", "pallet", "receipt", "route", "locker"];
const sentence = (seed: number): string =>
  `Rule ${seed}: when a ${THINGS[seed % 10]} is reported at the ${THINGS[(seed * 3 + 1) % 10]}, name the ${THINGS[(seed * 7 + 2) % 10]} it belongs to and leave the ${THINGS[(seed * 9 + 4) % 10]} as it is.`;

/** About 4,500 tokens of instructions, or 10,000. The first line keeps one order's requests apart from another's. */
const instructions = (desk: string): string =>
  [
    `Desk ${desk}. You answer questions about a made-up parcel depot in one word.`,
    "Today's depot word and how to write it stand in the current state. Only the newest current state counts: a word from an earlier turn is no longer right.",
    ...Array.from({ length: FULL ? 340 : 150 }, (_, index) => sentence(index + 1)),
  ].join("\n");

/** About 9,000 tokens of tools, or 25,000, none of which is ever run. */
const TOOLS = Array.from({ length: FULL ? 94 : 60 }, (_, index) => ({
  type: "function" as const,
  function: {
    name: `depot_lookup_${index + 1}`,
    description: `Looks up a ${THINGS[index % 10]} in depot ${index + 1}. ${(FULL ? [1, 2, 3, 4, 5, 6] : [1, 2, 3]).map((part) => sentence(200 + index * 3 + part)).join(" ")}`,
    parameters: { type: "object", properties: { code: { type: "string", description: `The ${THINGS[index % 10]}'s code.` } }, required: ["code"] },
  },
}));

const WORDS = ["amber", "cobalt", "maple", "silver", "copper", "violet"];
const capitals = (turn: number): boolean => turn % 2 === 1;

/** What changes on every turn: the time, the day's word, a rule on how to write it, and some notes; about 1,000 tokens. */
const currentState = (turn: number): string =>
  [
    `Current state at 10:${10 + turn * 7}. Today's depot word is ${WORDS[turn]}. Write your answer in ${capitals(turn) ? "CAPITAL letters" : "small letters"} only.`,
    ...Array.from({ length: 30 }, (_, index) => `Open item ${index + 1}, changed ${turn * 3 + index} minutes ago: ${sentence(500 + turn * 40 + index)}`),
  ].join("\n");

const QUESTION = "What is today's depot word? Answer with that word only.";
const written = (turn: number): string => (capitals(turn) ? WORDS[turn]!.toUpperCase() : WORDS[turn]!);

/** The chat before this turn: some old pairs, then this question as it was asked and answered before. */
const chat = (turn: number): LlmMessage[] => [
  ...Array.from({ length: FULL ? 130 : 12 }, (_, index): LlmMessage[] => [
    { role: "user", content: `Earlier question ${index + 1}. ${sentence(800 + index)}` },
    { role: "assistant", textParts: [`Noted. ${sentence(900 + index)}`], toolCalls: [] },
  ]).flat(),
  ...Array.from({ length: turn }, (_, index): LlmMessage[] => [
    { role: "user", content: QUESTION },
    { role: "assistant", textParts: [written(index)], toolCalls: [] },
  ]).flat(),
];

const asked = (turn: number): LlmMessage[] => [...chat(turn), { role: "user", content: QUESTION, request: true }];

type Message = ChatCompletionMessageParam | { role: "latest_reminder"; content: string };
const ORDERS: Record<string, { what: string; build: (system: string, state: string, turn: number) => Message[] }> = {
  today: { what: "system, before the chat (today)", build: (cacheable, dynamic, turn) => toOpenRouterMessages({ cacheable, dynamic }, asked(turn)) },
  before: {
    what: "system, after the chat, before his message",
    build: (cacheable, dynamic, turn) => toOpenRouterMessages({ cacheable, dynamic }, asked(turn), { contextAfterHistory: "system" }),
  },
  after: {
    what: "system, after his message",
    build: (cacheable, content, turn) => [...toOpenRouterMessages({ cacheable }, chat(turn)), { role: "user", content: QUESTION }, { role: "system", content }],
  },
  marked: {
    what: "a message of its own that the instructions name as theirs, after the chat, before his message",
    build: (cacheable, dynamic, turn) => toOpenRouterMessages({ cacheable, dynamic }, asked(turn), { contextAfterHistory: "marked" }),
  },
  reminder: {
    what: "latest_reminder, before his message",
    build: (cacheable, content, turn) => [...toOpenRouterMessages({ cacheable }, chat(turn)), { role: "latest_reminder", content }, { role: "user", content: QUESTION }],
  },
};
const chosen = (process.argv[3] ?? Object.keys(ORDERS).join(",")).split(",");
for (const name of chosen) if (!ORDERS[name]) throw new Error(`There is no order called "${name}": ${Object.keys(ORDERS).join(", ")}.`);

const run = Date.now().toString(36);
const bodyFor = (name: string, turn: number) => ({
  model,
  messages: ORDERS[name]!.build(instructions(`${run}-${name}`), currentState(turn), turn),
  tools: TOOLS,
  max_tokens: MAX_ANSWER,
  thinking: { type: "disabled" },
});
// These requests measured 3.9 characters a token; 3.6 keeps the estimate above the real count.
const mostFor = (name: string, turn: number): number =>
  ((JSON.stringify(bodyFor(name, turn)).length / 3.6) * price[0] + MAX_ANSWER * price[2]) / 1e6;
const mostUsd = chosen.reduce((sum, name) => sum + Array.from({ length: TURNS }, (_, turn) => mostFor(name, turn)).reduce((a, b) => a + b, 0), 0);
const approved = Number(process.env.CACHE_ORDER_APPROVED_USD ?? 0);
console.log(`${chosen.length * TURNS} requests to ${model} (${chosen.join(", ")}): at most $${mostUsd.toFixed(3)} at ${peak ? "peak" : "off-peak"} prices.`);
if (!(approved >= mostUsd)) {
  console.log(`Nothing was sent. To run it, set CACHE_ORDER_APPROVED_USD to an amount he has approved, $${mostUsd.toFixed(3)} or more.`);
  process.exit(0);
}

let spent = 0;
const refused = new Set<string>();

async function ask(name: string, turn: number): Promise<void> {
  const body = bodyFor(name, turn);
  const startedAt = Date.now();
  const response = await fetch(`${process.env.DEEPSEEK_BASE_URL?.trim() || "https://api.deepseek.com"}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.DEEPSEEK_API_KEY ?? ""}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });
  const ms = Date.now() - startedAt;
  const answer = (await response.json()) as {
    error?: { message?: string };
    usage?: { prompt_tokens: number; completion_tokens: number; prompt_cache_hit_tokens?: number };
    choices?: Array<{ message: { content: string | null; tool_calls?: unknown[] } }>;
  };
  if (!response.ok || !answer.usage) {
    refused.add(name);
    console.log([name, turn + 1, `refused with ${response.status}: ${(answer.error?.message ?? "no reason given").slice(0, 200)}`].join(" | "));
    return;
  }
  const { prompt_tokens: tokens, completion_tokens: out, prompt_cache_hit_tokens: reused = 0 } = answer.usage;
  spent += ((tokens - reused) * price[0] + reused * price[1] + out * price[2]) / 1e6;
  const text = (answer.choices?.[0]?.message.content ?? "").trim().replace(/[."]/g, "");
  console.log([
    name, turn + 1, tokens, reused, tokens - reused, `${Math.round((100 * reused) / tokens)}%`, ms,
    text.toLowerCase() === WORDS[turn] ? "yes" : "NO", text === written(turn) ? "yes" : "NO", text.slice(0, 30),
  ].join(" | "));
}

console.log("\norder | turn | tokens | reused | unread | share | ms | newest fact | rule in the state | answer");
for (let turn = 0; turn < TURNS; turn += 1) {
  if (turn > 0) await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
  // One after another, so that their times can be compared.
  for (const name of chosen) {
    if (refused.has(name)) continue;
    if (spent + mostFor(name, turn) > approved) throw new Error(`Stopped at $${spent.toFixed(3)}: the next request could pass the approved amount.`);
    await ask(name, turn);
  }
}
console.log(`\nCost at ${peak ? "peak" : "off-peak"} prices: $${spent.toFixed(4)}. Turn 1 has nothing to reuse, and a shared start is kept from the second request that has it, so turns 3 and later count.`);
for (const name of chosen) console.log(`${name}: ${ORDERS[name]!.what}`);
process.exit(0);
