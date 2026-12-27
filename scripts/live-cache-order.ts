/**
 * PAID, and only with an approved amount. Measures how much of a request DeepSeek reuses when
 * what changes from turn to turn stands before the earlier chat (as today) or after it
 * (CONTEXT_AFTER_HISTORY_MODELS), and whether the model still goes by it there.
 * See docs/PROMPT_CACHING.md.
 *
 *   CACHE_ORDER_APPROVED_USD=0.50 npm run live:cache-order
 *
 * Without the amount, or with less than the most it could cost, it says what it would do and sends
 * nothing. All text it sends is made up below: nothing of his chat, mail, memories or prompts.
 * It goes through Aadi's own adapter (llm.ts), so the requests are built as they are in production.
 * No tool is run, no setting is changed and nothing is saved.
 */
import { config } from "../src/config.ts";
import { completeWithModel, type LlmMessage, type LlmTool } from "../src/llm.ts";
import { specFor } from "../src/models/registry.ts";

const MODELS = process.argv.slice(2).length > 0 ? process.argv.slice(2) : ["deepseek-v4-pro", "deepseek-flash"];
const TURNS = 4;
/** The provider keeps a request for reuse a few seconds after it has answered it. */
const PAUSE_MS = 15_000;
/** Dollars per million new tokens and written ones in peak hours, 27 Dec 2026 (api-docs.deepseek.com/quick_start/pricing).
 *  A model not listed counts as the dearest. */
const PEAK_PRICE: Record<string, [input: number, output: number]> = { "deepseek-flash": [0.3, 1.2], "deepseek-v4-pro": [1.32, 3.96] };
const DEAREST = PEAK_PRICE["deepseek-v4-pro"]!;

const ORDERS = [
  { name: "before the chat", after: false },
  { name: "after the chat", after: true },
] as const;

const THINGS = ["parcel", "shelf", "invoice", "van", "depot", "label", "pallet", "receipt", "route", "locker"];
const sentence = (seed: number): string =>
  `Rule ${seed}: when a ${THINGS[seed % 10]} is reported at the ${THINGS[(seed * 3 + 1) % 10]}, name the ${THINGS[(seed * 7 + 2) % 10]} it belongs to and leave the ${THINGS[(seed * 9 + 4) % 10]} as it is.`;

/** About 4,500 tokens of instructions. The first line keeps one run's requests apart from another's. */
const instructions = (run: string): string =>
  [
    `Desk ${run}. You answer questions about a made-up parcel depot in one word.`,
    "Today's depot word stands in the current state. Only the newest current state counts: a word from an earlier turn is no longer right.",
    ...Array.from({ length: 150 }, (_, index) => sentence(index + 1)),
  ].join("\n");

/** About 9,000 tokens of tools, none of which is ever run. */
const TOOLS: LlmTool[] = Array.from({ length: 60 }, (_, index) => ({
  type: "function",
  name: `depot_lookup_${index + 1}`,
  description: `Looks up a ${THINGS[index % 10]} in depot ${index + 1}. ${[1, 2, 3].map((part) => sentence(200 + index * 3 + part)).join(" ")}`,
  inputSchema: { type: "object", properties: { code: { type: "string", description: `The ${THINGS[index % 10]}'s code.` } }, required: ["code"] },
}));

const WORDS = ["amber", "cobalt", "maple", "silver", "copper", "violet"];

/** What changes on every turn: the time, the day's word and some notes, about 1,000 tokens. */
const currentState = (turn: number): string =>
  [
    `Current state at 10:${10 + turn * 7}. Today's depot word is ${WORDS[turn]}.`,
    ...Array.from({ length: 30 }, (_, index) => `Open item ${index + 1}, changed ${turn * 3 + index} minutes ago: ${sentence(500 + turn * 40 + index)}`),
  ].join("\n");

const QUESTION = "What is today's depot word? Answer with that word only.";

/** The chat before this turn: some old pairs, then this question as it was asked and answered before. */
const messagesFor = (turn: number): LlmMessage[] => [
  ...Array.from({ length: 12 }, (_, index): LlmMessage[] => [
    { role: "user", content: `Earlier question ${index + 1}. ${sentence(800 + index)}` },
    { role: "assistant", textParts: [`Noted. ${sentence(900 + index)}`], toolCalls: [] },
  ]).flat(),
  ...Array.from({ length: turn }, (_, index): LlmMessage[] => [
    { role: "user", content: QUESTION },
    { role: "assistant", textParts: [WORDS[index]!], toolCalls: [] },
  ]).flat(),
  { role: "user", content: QUESTION, request: true },
];

const run = Date.now().toString(36);
const letters = (value: unknown): number => JSON.stringify(value).length;
// English takes about four characters a token; three keeps the estimate above the real count.
const mostTokens = Math.ceil((instructions(run).length + letters(TOOLS) + currentState(TURNS).length + letters(messagesFor(TURNS))) / 3);
const mostUsd = MODELS.reduce((sum, model) => {
  const [input, output] = PEAK_PRICE[model] ?? DEAREST;
  return sum + (ORDERS.length * TURNS * (mostTokens * input + 200 * output)) / 1e6;
}, 0);
const approved = Number(process.env.CACHE_ORDER_APPROVED_USD ?? 0);

console.log(`${MODELS.length * ORDERS.length * TURNS} requests of at most ${mostTokens.toLocaleString("en-US")} tokens each to ${MODELS.join(" and ")}: at most $${mostUsd.toFixed(2)}.`);
if (!(approved >= mostUsd)) {
  console.log(`Nothing was sent. To run it, set CACHE_ORDER_APPROVED_USD to an amount he has approved, $${mostUsd.toFixed(2)} or more.`);
  process.exit(0);
}

const modelsAfterHistory = config.contextAfterHistoryModels as Set<string>;

interface Answer {
  model: string;
  order: string;
  turn: number;
  tokens: number;
  reused: number;
  ms: number;
  right: boolean;
}

async function ask(model: string, order: (typeof ORDERS)[number], turn: number): Promise<Answer> {
  const startedAt = Date.now();
  // Read while the request is built, which happens before this call first waits.
  if (order.after) modelsAfterHistory.add(model);
  else modelsAfterHistory.delete(model);
  const { usage, textParts } = await completeWithModel(specFor("deepseek", model), {
    system: { cacheable: instructions(`${run}-${order.after ? "b" : "a"}`), dynamic: currentState(turn) },
    messages: messagesFor(turn),
    tools: TOOLS,
    maxTokens: 200,
    skipUsageLog: true,
  });
  return {
    model,
    order: order.name,
    turn: turn + 1,
    tokens: usage.inputTokens,
    reused: usage.cacheReadInputTokens ?? 0,
    ms: Date.now() - startedAt,
    right: textParts.join(" ").toLowerCase().includes(WORDS[turn]!),
  };
}

const answers: Answer[] = [];
for (let turn = 0; turn < TURNS; turn += 1) {
  if (turn > 0) await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
  const asked = await Promise.allSettled(MODELS.flatMap((model) => ORDERS.map((order) => ask(model, order, turn))));
  for (const result of asked) {
    if (result.status === "fulfilled") answers.push(result.value);
    else console.log(`turn ${turn + 1}: refused or failed (${result.reason instanceof Error ? result.reason.message.slice(0, 160) : "unknown error"})`);
  }
}

console.log("\nmodel | current state | turn | tokens | reused | share | ms | went by the newest state");
for (const answer of answers.sort((a, b) => a.model.localeCompare(b.model) || a.order.localeCompare(b.order) || a.turn - b.turn)) {
  console.log([answer.model, answer.order, answer.turn, answer.tokens, answer.reused, `${Math.round((100 * answer.reused) / answer.tokens)}%`, answer.ms, answer.right ? "yes" : "NO"].join(" | "));
}
console.log("\nTurn 1 has nothing to reuse. A model gains from the new order only if its later turns reuse clearly more with the state after the chat, and all of its answers there went by the newest state.");
process.exit(0);
