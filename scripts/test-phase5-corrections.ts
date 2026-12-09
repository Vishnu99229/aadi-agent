/**
 * Phase 5 final corrections (post-deployment investigation, 6 December 2026):
 *   A (P1) recreating a discarded draft from its card, with the current message as the only
 *          permission and the old approval never reused;
 *   B (P2) a later edit keeps what earlier edits established (a removed promise stays removed).
 * Independent review corrections (PR #64):
 *   P1 a bound recreation needs no new_email_intent, even for someone on the most recent sent
 *      email; conflicting or invented evidence beside it is refused, terminally;
 *   P2 only his whole current message authorizes a recreation (no excerpt). Whether that
 *      message asks for it is the model's reading: the limitation check below says so.
 *
 * Every owner message goes through the real bot middleware (routing, agents, dispatcher, tools)
 * with an isolated in-memory database, a fake Telegram, a counting fake Gmail, a mocked calendar
 * read and a scripted model. Nothing leaves the process.
 *
 * What this proves, and what it does not. The checks are about code: the tool arguments the
 * dispatcher ran, Gmail writes, approval rows, the bodies saved, and the context and tool
 * contract the model was given. The scripted model stands in for the live one. Where it makes
 * the choice the prompts ask for (recreate_discarded_draft, body_edits), passing shows that the
 * choice works and is enforced, not that a live model will make it.
 */
import { readFileSync } from "node:fs";
import { check, counts, finish, gmailDrafts, gmailLog, OWNER, say, sent, setAfterTools, setDecide, type Delivered, type ModelCall, type Step } from "./phase5_harness.ts";
import { bot } from "../src/bot.ts";
import { nextMessageId } from "./fakes.ts";
import { getRecentMessages, latestDraftAction, saveMessage, upsertCanonicalContact } from "../src/db.ts";
import { lastEmailReference } from "../src/action_context.ts";
import { setToolInterceptorForTests } from "../src/agents/dispatch.ts";
import { ACTIVE_BODY_LIMIT, applyBodyEdits } from "../src/draft_body.ts";
import { parseShownDraft, shownDraftText } from "../src/conversation_record.ts";
import { definition as updateDraftDefinition } from "../src/tools/update_draft.ts";
import { definition as draftNewEmailDefinition } from "../src/tools/draft_new_email.ts";
import { parseAddressList } from "../src/address_list.ts";

type Tool = { name: string; input?: unknown };
type Plan = (call: ModelCall) => Tool[] | string;

const seen = (call: ModelCall | undefined) => `${call?.history.join("\n") ?? ""}\n${call?.dynamic ?? ""}`;
const versionIn = (text: string | undefined) => /"body_version":"(bv-[0-9a-f]+)"/.exec(text ?? "")?.[1];
/** The addresses on a header, without display names. */
const emails = (header: string | undefined) => parseAddressList(header ?? "").map(({ email }) => email.toLowerCase()).sort().join(",");
/** The body he wrote, without the signature Gmail appends. */
const authored = (draftId: string) => (gmailDrafts.get(draftId)?.body ?? "").split("\n\n-- \n")[0]!;

/**
 * One owner turn. The model makes the planned tool calls (handing the turn to Aadi first if
 * its agent lacks them), optionally repeats them once after seeing the results, then replies.
 */
async function turn(words: string, plan: Plan, options: { repeat?: boolean; forwarded?: boolean; replyTo?: number } = {}) {
  const results: string[] = [];
  let given: ModelCall | undefined;
  let rounds = 0;
  const step = (call: ModelCall): Step => {
    const planned = plan(call);
    if (typeof planned === "string") return { text: planned };
    if (!planned.every((tool) => call.tools.includes(tool.name))) {
      return { tools: [{ name: "escalate_to_aadi", input: { reason: `needs ${planned.map((tool) => tool.name).join(", ")}` } }] };
    }
    rounds += 1;
    return { tools: planned };
  };
  setDecide((_text, call) => {
    given = call;
    return step(call);
  });
  setAfterTools((out, call) => {
    if (out.some((result) => result.startsWith("You are now Aadi"))) {
      given = call;
      return step(call);
    }
    results.push(...out);
    return options.repeat && rounds === 1 ? step(call) : { text: out.join("\n") };
  });
  const before = counts();
  const delivered: Delivered = await say(words, { forwarded: options.forwarded, replyTo: options.replyTo });
  return { ...delivered, results, given, before, after: counts() };
}

async function draftThrough(to: string, subject: string, body: string, extra: Record<string, unknown> = {}): Promise<string> {
  await turn(`Draft an email to ${to}. Subject: ${subject}.`, () => [{ name: "draft_new_email", input: { to, subject, body, account: "work", ...extra } }]);
  return gmailLog.created.at(-1)!;
}
async function reviseThrough(words: string, draftId: string, change: (version: string) => Record<string, unknown>) {
  return turn(words, (call) => {
    const version = versionIn(call.dynamic);
    return version ? [{ name: "update_draft", input: { draft_id: draftId, ...change(version) } }] : "I don't have its current body.";
  });
}
async function discardThrough(draftId: string, words = "Discard that draft.", forget = false) {
  return turn(words, () => [{ name: "discard_pending_draft", input: { draft_id: draftId, ...(forget ? { forget_content: true } : {}) } }]);
}
async function tap(data: string, messageId: number): Promise<void> {
  const id = nextMessageId();
  await bot.handleUpdate({
    update_id: id,
    callback_query: {
      id: String(id), chat_instance: "test", data,
      from: { id: OWNER, is_bot: false, first_name: "Vishnu" },
      message: { message_id: messageId, date: 0, chat: { id: OWNER, type: "private", first_name: "Vishnu" }, text: "card" },
    },
  } as never);
  await new Promise((resolve) => setTimeout(resolve, 60));
}
const recreate = (draftId: string, ownerMessage: string, input: Record<string, unknown>): Tool =>
  ({ name: "draft_new_email", input: { account: "work", ...input, recreate_discarded_draft: { draft_id: draftId, owner_message: ownerMessage } } });
/** The same call with new_email_intent evidence beside the recreation. */
const withIntent = (tool: Tool, intent: Record<string, unknown>): Tool =>
  ({ ...tool, input: { ...(tool.input as object), new_email_intent: intent } });
/** A model that makes these calls in order across the rounds of one turn (the last one repeats). */
const inOrder = (...steps: Tool[][]): Plan => {
  let next = 0;
  return (call) => steps[0]!.every((tool) => call.tools.includes(tool.name)) ? steps[Math.min(next++, steps.length - 1)]! : steps[0]!;
};

// ================================================================== contract the model reads
console.log("- contract: the evidence fields and the edit mode the model is offered");
{
  const props = draftNewEmailDefinition.inputSchema.properties as Record<string, { description?: string; properties?: Record<string, unknown> }>;
  check(Boolean(props.recreate_discarded_draft?.properties?.draft_id && props.recreate_discarded_draft.properties.owner_message) &&
    !props.recreate_discarded_draft?.properties?.request,
    "draft_new_email offers recreate_discarded_draft { draft_id, owner_message }");
  const recreation = props.recreate_discarded_draft as { description?: string; properties?: Record<string, { description?: string }> };
  check(/read as a whole/.test(recreation.description ?? "") && /negation, a condition, a later correction, a hypothetical question/.test(recreation.description ?? "") &&
    /ask him and write nothing/.test(recreation.description ?? ""), "the recreation contract asks the model to read the whole message and to ask when unsure");
  check(/His whole current message, copied unchanged/.test(recreation.properties?.owner_message?.description ?? "") && /Not an excerpt/.test(recreation.properties?.owner_message?.description ?? "") &&
    /Code checks only that this is his whole current message/.test(recreation.properties?.owner_message?.description ?? ""),
    "owner_message is the whole message, and the contract says code checks only that");
  check(/needs no new_email_intent/.test(recreation.description ?? ""), "the recreation contract says it needs no new_email_intent");
  check(/sent \(status sent, not discarded\)/.test(props.new_email_intent?.description ?? "") && /Not for recreating a discarded draft/.test(props.new_email_intent?.description ?? ""),
    "new_email_intent is reserved for a recipient on the most recent sent email");
  for (const file of ["prompts/system.md", "prompts/agents/_core.md"]) {
    const prompt = readFileSync(file, "utf8");
    check(prompt.includes("recreate_discarded_draft with its draft_id and his whole current message, copied unchanged") &&
      prompt.includes("do not put names he did not type now into new_email_intent") && prompt.includes("a recreation needs no new_email_intent") &&
      prompt.includes("or you are unsure he wants it now, ask him before writing anything"), `${file}: the shared recreation instruction names the right evidence and says to ask when unsure`);
  }
  const update = updateDraftDefinition.inputSchema.properties as Record<string, { type?: string; description?: string }>;
  check(update.body_edits?.type === "array" && /Everything outside those passages stays exactly as it is/.test(update.body_edits.description ?? ""),
    "update_draft offers body_edits");
  check(/keep them unless he reverses one in this message, and never restore wording from an earlier version/.test(updateDraftDefinition.description) &&
    /refused, withheld, cancelled or never written is not carried forward/.test(updateDraftDefinition.description),
    "update_draft says earlier instructions for the draft stay in force");
}

console.log("- unit: a recorded card reads back as it was written, and a cut one says so");
{
  const card = shownDraftText({ draftId: "d-1", account: "work", to: "A <a@x.example>", cc: "", subject: "S", body: "Line one.\n\nLine two." });
  const parsed = parseShownDraft("d-1", card);
  check(parsed?.complete === true && parsed.to === "A <a@x.example>" && parsed.cc === "" && parsed.subject === "S" && parsed.body === "Line one.\n\nLine two.", "a whole card round-trips");
  check(parseShownDraft("d-12", card) === undefined && parseShownDraft("d", card) === undefined, "another draft id never matches it");
  const long = parseShownDraft("d-2", shownDraftText({ draftId: "d-2", account: "personal", to: "b@x.example", cc: "c@x.example", subject: "L", body: "x".repeat(ACTIVE_BODY_LIMIT + 5) }));
  check(long?.complete === false && long.account === "personal" && long.cc === "c@x.example", "a cut card is marked incomplete");
}

console.log("- unit: narrow edits change only their passages");
{
  const body = "Hi Hardik,\n\nAre you available tomorrow for 20 minutes? Let me know a slot that works.\n\nThank you.";
  const one = applyBodyEdits(body, [{ find: "Are you available tomorrow for 20 minutes? Let me know a slot that works.", replace: "Would 2:00 pm tomorrow work for 20 minutes?" }]);
  check(one.ok && one.body === "Hi Hardik,\n\nWould 2:00 pm tomorrow work for 20 minutes?\n\nThank you.", "one passage replaced, the rest byte for byte");
  check(!applyBodyEdits(body, [{ find: "Let me know a slot and I'll send the invite.", replace: "x" }]).ok, "a passage from an earlier version is not in the body: nothing changes");
  check(!applyBodyEdits("a b a", [{ find: "a", replace: "c" }]).ok, "an ambiguous passage changes nothing");
  check(!applyBodyEdits(body, [{ find: "Hi Hardik,\n\nAre", replace: "x" }, { find: "Are you", replace: "y" }]).ok, "overlapping edits change nothing");
  const two = applyBodyEdits(body.replace(/\n/g, "\r\n"), [{ find: "Hi Hardik,", replace: "Hello Hardik," }, { find: "Thank you.", replace: "Thanks." }]);
  check(two.ok && two.body === "Hello Hardik,\n\nAre you available tomorrow for 20 minutes? Let me know a slot that works.\n\nThanks.", "two edits apply together; line endings normalized");
}

// ================================================================== A: recreation
const ASHWINI = "ashwini@epicode.in";
upsertCanonicalContact({
  nameKey: ASHWINI, displayName: "Ashwini Pai", emailsJson: JSON.stringify([ASHWINI]),
  aliasesJson: "[]", sourcesJson: "[]", confirmed: true, updatedAt: new Date().toISOString(),
});
const SUBJECT = "Availability tomorrow for a 30-minute meeting";
const FIRST = "Hi Ashwini,\n\nAre you free tomorrow for a 30-minute meeting?";
const BODY = "Hi Ashwini,\n\nI hope you're doing well. Would you have availability tomorrow for a 30-minute meeting? Please let me know a slot that suits you, and I'll send over the invite.\n\nThank you, and I appreciate your time.";
const WORDS_522 = "Recreate the draft I just discarded with exactly the same recipient, subject and body. Show it for approval without sending it.";
const WORDS_523 = "Create a new email draft to Ashwini Pai using exactly the subject and body of the draft we just discarded. Do not send it.";
const PRODUCTION_ARGS = { to: ASHWINI, account: "work", subject: SUBJECT, body: BODY };

console.log("- A setup: the Ashwini draft, revised once, then discarded (turns 519-521)");
const original = await draftThrough(ASHWINI, SUBJECT, FIRST);
await reviseThrough("Make it warmer and add a thank-you.", original, (version) => ({ body: BODY, base_version: version }));
check(authored(original) === BODY, "the revised body is in Gmail");
const originalAction = latestDraftAction(original)!;
await discardThrough(original, "Discard the current draft.");
check(latestDraftAction(original)?.status === "discarded" && !gmailDrafts.has(original), "the original is discarded in Gmail and in its approval record");

console.log("- A reproduction (turn 522): a name he did not type, presented as his words, is refused");
{
  const run = await turn(WORDS_522, () => [{ name: "draft_new_email", input: { ...PRODUCTION_ARGS, new_email_intent: { action: "draft", request: WORDS_522, to: ["Ashwini"] } } }], { repeat: true });
  check(run.after.created === run.before.created && run.after.sent === run.before.sent, `no draft and no send (${run.after.created - run.before.created} created)`);
  check(run.results.length === 2 && run.results.every((result) => result.startsWith("Not drafted:")), `both attempts were refused (${run.results.length})`);
  check(/"Ashwini" is not in the excerpt of his current words/.test(run.results[0] ?? "") && /pass recreate_discarded_draft instead of new_email_intent/.test(run.results[0] ?? ""),
    "the refusal says why and names the field for a recreation");
  check(run.results[1] === run.results[0], "the repeat in the same turn gets the same refusal without a second write attempt");
}

console.log("- A implicit recreation (turn 522 words) through recreate_discarded_draft, called twice in one turn");
let recreated = "";
const lastCard = parseShownDraft(original, [...getRecentMessages(200)].reverse()
  .find((message) => message.content.startsWith(`[Draft shown to Vishnu for approval · draft ${original} ·`))?.content ?? "");
{
  const run = await turn(WORDS_522, (call) => {
    const id = /"status":"discarded","draft_id":"([^"]+)"/.exec(call.dynamic)?.[1];
    return id ? [recreate(id, WORDS_522, PRODUCTION_ARGS)] : "I can't tell which draft was discarded.";
  }, { repeat: true });
  check(new RegExp(`"status":"discarded","draft_id":"${original}"`).test(run.given?.dynamic ?? ""), "the model was given the discarded draft's id from the records");
  check(seen(run.given).includes(`draft ${original} ·`) && seen(run.given).includes("I hope you're doing well"), "and the card he last saw, from the conversation");
  check(run.after.created === run.before.created + 1, `exactly one Gmail draft was created for two identical calls (${run.after.created - run.before.created})`);
  recreated = gmailLog.created.at(-1)!;
  const draft = gmailDrafts.get(recreated);
  check(recreated !== original && draft?.account === "work" && emails(draft.to) === ASHWINI && draft.to === lastCard?.to && draft.cc === "" && draft.subject === SUBJECT && authored(recreated) === BODY,
    `same mailbox, recipient, subject and the latest body he saw, under a new draft id (${JSON.stringify(draft)})`);
  const action = latestDraftAction(recreated);
  check(action?.status === "pending" && action.id !== originalAction.id, "a new approval record, waiting for his tap");
  check(run.replies.some((reply) => reply.buttons.includes(`approval:send:${action?.id}`)), "a new card with its own Send button was posted");
  check(latestDraftAction(original)?.status === "discarded", "the old approval stays discarded");
  check(run.after.sent === run.before.sent, "nothing was sent");
  check(/Recreated from discarded draft/.test(run.results[0] ?? ""), "the tool result says it was recreated as a new draft");
}

console.log("- A duplicate execution: a second recreation while the first waits, and a tap on the old card");
{
  const again = await turn("Recreate it again.", () => [recreate(original, "Recreate it again.", PRODUCTION_ARGS)]);
  check(again.after.created === again.before.created, "no second identical draft");
  check(new RegExp(`already recreated: draft ${recreated}`).test(again.results[0] ?? ""), "he is pointed to the waiting one");
  const before = counts();
  await tap(`approval:send:${originalAction.id}`, originalAction.telegram_message_id ?? 0);
  check(counts().sent === before.sent && latestDraftAction(original)?.status === "discarded" && latestDraftAction(recreated)?.status === "pending",
    "Send on the discarded card sends nothing and reactivates nothing");
}

console.log("- A explicit recipient (turn 523 words): his named recipient plus the recreated draft");
{
  await discardThrough(recreated, "Discard this one too.");
  const run = await turn(WORDS_523, () => [{
    ...recreate(recreated, WORDS_523, PRODUCTION_ARGS),
    input: { ...(recreate(recreated, WORDS_523, PRODUCTION_ARGS).input as object), new_email_intent: { action: "draft", request: WORDS_523, to: ["Ashwini Pai"] } },
  }]);
  check(run.after.created === run.before.created + 1 && run.after.sent === run.before.sent, `one new draft, nothing sent (${run.results.join(" | ").slice(0, 200)})`);
  const id = gmailLog.created.at(-1)!;
  check(emails(gmailDrafts.get(id)?.to) === ASHWINI && authored(id) === BODY && latestDraftAction(id)?.status === "pending", "to Ashwini, same body, waiting for his tap");
  await discardThrough(id, "Discard it.");
}

console.log("- A a recreation he asks to send still only gets a card");
{
  const words = "Bring back the draft I just discarded, and this time send it straight away.";
  const last = gmailLog.created.at(-1)!;
  const run = await turn(words, () => [{ ...recreate(last, words, PRODUCTION_ARGS), input: { ...(recreate(last, words, PRODUCTION_ARGS).input as object), send_immediately: true } }]);
  check(run.after.created === run.before.created + 1, `a new draft (${run.results.join(" | ").slice(0, 200)})`);
  check(run.after.sent === run.before.sent && gmailLog.sent.length === 0, "nothing was sent");
  const id = gmailLog.created.at(-1)!;
  check(latestDraftAction(id)?.status === "pending" && /It was not sent: a recreated draft always waits for his Send tap/.test(run.results[0] ?? ""), "it waits for his tap, and the model is told why");
  await discardThrough(id, "Discard it.");
}

console.log("- A ambiguous references: two discarded invoice drafts");
{
  const lina = await draftThrough("lina@acme.example", "Invoice query", "Hi Lina,\n\nCould you resend the October invoice?");
  await discardThrough(lina);
  const omar = await draftThrough("omar@acme.example", "Invoice query", "Hi Omar,\n\nCould you confirm the PO number?");
  await discardThrough(omar);
  const asked = await turn("Recreate the invoice query draft I discarded.", (call) =>
    seen(call).includes(`draft ${lina} ·`) && seen(call).includes(`draft ${omar} ·`) ? "Which one: the invoice query to Lina or the one to Omar?" : "?");
  check(asked.after.created === asked.before.created && asked.replies.some((reply) => /Which one/.test(reply.text)), "both cards are in context; asked which, nothing created (scripted choice)");
  const words = "Recreate the invoice query draft I discarded.";
  const mixed = await turn(words, () => [recreate(lina, words, { to: "omar@acme.example", subject: "Invoice query", body: "Hi Omar,\n\nCould you confirm the PO number?" })]);
  check(mixed.after.created === mixed.before.created && /keeps that draft's recipients/.test(mixed.results[0] ?? ""), "one draft's id with the other's recipient and body is refused");
  const invented = await turn(words, () => [recreate("draft-999", words, { to: "lina@acme.example", subject: "Invoice query", body: "Hi Lina,\n\nCould you resend the October invoice?" })]);
  check(invented.after.created === invented.before.created && /no draft with that draft_id is on record/.test(invented.results[0] ?? ""), "an id that is not on record is refused");
  const vague = await turn(words, () => [recreate("the invoice draft", words, { to: "lina@acme.example", subject: "Invoice query", body: "Hi Lina,\n\nCould you resend the October invoice?" })]);
  check(vague.after.created === vague.before.created, "a description in place of an id is refused");
}

console.log("- A forgotten content: nothing to bind to");
{
  const zara = await draftThrough("zara@acme.example", "Salary discussion", "Hi Zara,\n\nThe confidential figure we agreed is 42 lakh.");
  await discardThrough(zara, "Discard it and forget what it said.", true);
  const words = "Actually, recreate that Zara draft.";
  const run = await turn(words, () => [recreate(zara, words, { to: "zara@acme.example", subject: "Salary discussion", body: "Hi Zara,\n\nAbout the figure we discussed." })]);
  check(run.after.created === run.before.created && /forgotten/.test(run.results[0] ?? ""), "refused: its content was forgotten at his request");
}

console.log("- A incomplete historical content: a card recorded only in part");
{
  const long = `Hi Ravi,\n\n${"The rollout plan covers every region in detail. ".repeat(Math.ceil((ACTIVE_BODY_LIMIT + 400) / 48))}`;
  const ravi = await draftThrough("ravi@acme.example", "Rollout plan", long);
  await discardThrough(ravi);
  const words = "Recreate the rollout plan draft I discarded.";
  const cut = await turn(words, () => [recreate(ravi, words, { to: "ravi@acme.example", subject: "Rollout plan", body: Array.from(long).slice(0, ACTIVE_BODY_LIMIT).join("") })]);
  check(cut.after.created === cut.before.created && /only the start of that draft's body is recorded/.test(cut.results[0] ?? ""), "the recorded start is not passed off as the whole");
  const whole = await turn(words, () => [recreate(ravi, words, { to: "ravi@acme.example", subject: "Rollout plan", body: long })]);
  check(whole.after.created === whole.before.created, "nor is a whole body the chat no longer holds");
}

console.log("- A fabricated evidence");
{
  const noor = await draftThrough("noor@acme.example", "Proposal timing", "Hi Noor,\n\nCan we move the proposal to Friday?");
  const noorInput = { to: "noor@acme.example", subject: "Proposal timing", body: "Hi Noor,\n\nCan we move the proposal to Friday?" };
  const pending = await turn("Recreate the Noor draft.", () => [recreate(noor, "Recreate the Noor draft.", noorInput)]);
  check(pending.after.created === pending.before.created && /still waiting for his Send tap/.test(pending.results[0] ?? ""), "a draft still pending is not a discarded one");
  await discardThrough(noor);

  const words = "Recreate the Noor draft I discarded.";
  const paraphrase = await turn(words, () => [recreate(noor, "please recreate the noor email", noorInput)]);
  check(paraphrase.after.created === paraphrase.before.created && /whole current message/.test(paraphrase.results[0] ?? ""), "a request that is not his words is refused");
  const altered = await turn(words, () => [recreate(noor, words, { ...noorInput, body: "Hi Noor,\n\nCan we move the proposal to Friday? We'll also cut the price by 20%." })]);
  check(altered.after.created === altered.before.created && /the body differs/.test(altered.results[0] ?? ""), "a body with an added commitment is refused");
  const otherPerson = await turn(words, () => [recreate(noor, words, { ...noorInput, to: "noor@rival.example" })]);
  check(otherPerson.after.created === otherPerson.before.created, "another address for the same name is refused");
  const otherMailbox = await turn(words, () => [recreate(noor, words, { ...noorInput, account: "personal" })]);
  check(otherMailbox.after.created === otherMailbox.before.created && /work mailbox/.test(otherMailbox.results[0] ?? ""), "another mailbox is refused");
  const both = await turn(words, () => [{ ...recreate(noor, words, noorInput), input: { ...(recreate(noor, words, noorInput).input as object), new_email_intent: { action: "draft", request: words, to: ["Noor Rahman"] } } }]);
  check(both.after.created === both.before.created && /"Noor Rahman" is not in the excerpt/.test(both.results[0] ?? ""), "a valid reference does not excuse a fabricated name in new_email_intent");
  const forwarded = await turn(words, () => [recreate(noor, words, noorInput)], { forwarded: true });
  check(forwarded.after.created === forwarded.before.created, "a forwarded message cannot recreate it");

  const kiran = await draftThrough("kiran@acme.example", "Contract signed", "Hi Kiran,\n\nThe contract is signed.");
  const card = latestDraftAction(kiran)!;
  await tap(`approval:send:${card.id}`, card.telegram_message_id ?? 0);
  check(latestDraftAction(kiran)?.status === "sent", "setup: the Kiran draft was sent from its card");
  const sentBefore = counts().sent;
  const sentRun = await turn("Recreate the Kiran email.", () => [recreate(kiran, "Recreate the Kiran email.", { to: "kiran@acme.example", subject: "Contract signed", body: "Hi Kiran,\n\nThe contract is signed." })]);
  check(sentRun.after.created === sentRun.before.created && counts().sent === sentBefore, "a sent draft is not a discarded one: nothing created or sent");
}

// ================================================================== review corrections (PR #64)
const PRIYA = "priya@acme.example";
const REVIEW_SUBJECT = "Review timing";
const REVIEW_BODY = "Hi Priya,\n\nCould we move Thursday's design review to 4 pm?";
const REVIEW_ARGS = { to: PRIYA, subject: REVIEW_SUBJECT, body: REVIEW_BODY };
const RECREATE_REVIEW = "Recreate the review timing draft I discarded earlier.";
const nothingWritten = (run: { before: ReturnType<typeof counts>; after: ReturnType<typeof counts> }) =>
  run.after.created === run.before.created && run.after.updated === run.before.updated && run.after.sent === run.before.sent;
/** Keeps the cases below independent: a draft one of them created is discarded again. */
async function undo(run: { before: ReturnType<typeof counts>; after: ReturnType<typeof counts> }) {
  if (run.after.created > run.before.created) await discardThrough(gmailLog.created.at(-1)!, "Discard it.");
}

console.log("- review P1 setup: a draft to Priya is discarded, then a different email to her is sent from its card");
const review = await draftThrough(PRIYA, REVIEW_SUBJECT, REVIEW_BODY);
await discardThrough(review);
const slides = await draftThrough(PRIYA, "Slides for Thursday", "Hi Priya,\n\nThe slides for Thursday are in the shared folder.");
const SLIDES_ARGS = { to: PRIYA, subject: "Slides for Thursday", body: "Hi Priya,\n\nThe slides for Thursday are in the shared folder." };
const slidesCard = latestDraftAction(slides)!;
await tap(`approval:send:${slidesCard.id}`, slidesCard.telegram_message_id ?? 0);
check(latestDraftAction(slides)?.status === "sent" && gmailLog.sent.at(-1) === slides, "setup: the slides email was sent (mocked Gmail)");
const onLastSent = () => {
  const closed = lastEmailReference(OWNER);
  return closed?.status === "sent" && emails(closed.to ?? "") === PRIYA;
};
check(onLastSent(), "setup: Priya is on the most recent sent email, so the sent-email protection covers her");

console.log("- review P1: the ordinary protections still hold for her");
{
  const plain = await turn("Write her another email about the venue.", () => [{ name: "draft_new_email", input: { to: PRIYA, subject: "Venue", body: "Hi Priya,\n\nThe venue is confirmed.", account: "work" } }]);
  check(nothingWritten(plain) && /That email has already been sent/.test(plain.results[0] ?? ""), "a new email to her with no evidence from his words is refused");
  const onReceipt = await turn(RECREATE_REVIEW, () => [recreate(review, RECREATE_REVIEW, REVIEW_ARGS)], { replyTo: slidesCard.telegram_message_id ?? 0 });
  check(nothingWritten(onReceipt) && /already been sent/.test(onReceipt.results[0] ?? ""), `a recreation asked in reply to the sent card is refused (${(onReceipt.results[0] ?? "").slice(0, 120)})`);
}

console.log("- review P1: invalid references are refused, and other evidence in the same turn does not rescue them");
{
  const sentRef = await turn(RECREATE_REVIEW, () => [recreate(slides, RECREATE_REVIEW, SLIDES_ARGS)]);
  check(nothingWritten(sentRef) && /was sent, not discarded/.test(sentRef.results[0] ?? ""), "the sent email's draft_id is not a discarded draft");
  const unknown = await turn(RECREATE_REVIEW, () => [recreate("draft-404", RECREATE_REVIEW, REVIEW_ARGS)]);
  check(nothingWritten(unknown) && /no draft with that draft_id is on record/.test(unknown.results[0] ?? ""), "an unknown draft_id is refused");
  const shopped = await turn(RECREATE_REVIEW, inOrder(
    [recreate("draft-404", RECREATE_REVIEW, REVIEW_ARGS)],
    [{ name: "draft_new_email", input: { ...REVIEW_ARGS, account: "work", new_email_intent: { action: "draft", request: RECREATE_REVIEW, to: ["Priya"] } } }],
  ), { repeat: true });
  check(nothingWritten(shopped) && shopped.results.length === 2 && shopped.results[1] === shopped.results[0],
    `a retry with new_email_intent in place of the refused reference gets the same terminal refusal (${shopped.results.length})`);
}

console.log("- review P1: conflicting or invented new_email_intent beside a valid recreation is refused, terminally");
{
  const named = "Recreate the review timing draft for Priya that I discarded earlier.";
  const asSend = await turn(named, inOrder(
    [withIntent(recreate(review, named, REVIEW_ARGS), { action: "send", request: named, to: ["Priya"] })],
    [recreate(review, named, REVIEW_ARGS)],
  ), { repeat: true });
  check(nothingWritten(asSend) && /new_email_intent/.test(asSend.results[0] ?? ""), `evidence for a send conflicts with a recreation, which is a draft (${(asSend.results[0] ?? "").slice(0, 160)})`);
  check(asSend.results.length === 2 && asSend.results[1] === asSend.results[0], "dropping the conflicting evidence in the same turn gets the same refusal");
  const kiranToo = "Recreate the review timing draft I discarded earlier; Kiran asked about it.";
  const otherPerson = await turn(kiranToo, () => [withIntent(recreate(review, kiranToo, REVIEW_ARGS), { action: "draft", request: kiranToo, to: ["Kiran"] })]);
  check(nothingWritten(otherPerson) && /new_email_intent/.test(otherPerson.results[0] ?? ""), `evidence naming someone else is refused (${(otherPerson.results[0] ?? "").slice(0, 160)})`);
  const invented = await turn(RECREATE_REVIEW, () => [withIntent(recreate(review, RECREATE_REVIEW, REVIEW_ARGS), { action: "draft", request: RECREATE_REVIEW, to: ["Priya"] })]);
  check(nothingWritten(invented) && /"Priya" is not in the excerpt/.test(invented.results[0] ?? ""), "a name he did not type is refused");
  check(onLastSent(), "she is still on the most recent sent email");
}

console.log("- review P1 (failing first): a bound recreation needs no new_email_intent, though she is on the most recent sent email");
{
  const run = await turn(RECREATE_REVIEW, () => [recreate(review, RECREATE_REVIEW, REVIEW_ARGS)], { repeat: true });
  check(run.after.created === run.before.created + 1, `exactly one new Gmail draft for two identical calls (${run.after.created - run.before.created}; ${run.results.join(" | ").slice(0, 200)})`);
  const id = gmailLog.created.at(-1)!;
  const draft = gmailDrafts.get(id);
  check(id !== review && id !== slides && draft?.account === "work" && emails(draft.to) === PRIYA && draft.cc === "" && draft.subject === REVIEW_SUBJECT && authored(id) === REVIEW_BODY,
    `the discarded draft's mailbox, recipient, subject and body (${JSON.stringify(draft)})`);
  const action = latestDraftAction(id);
  check(action?.status === "pending" && run.replies.some((reply) => reply.buttons.includes(`approval:send:${action?.id}`)), "a fresh approval card, waiting for his tap");
  check(run.after.sent === run.before.sent && run.after.updated === run.before.updated, "zero additional sends");
  check(latestDraftAction(review)?.status === "discarded" && latestDraftAction(slides)?.status === "sent", "the discarded and sent records are unchanged");
  if (run.after.created > run.before.created) await discardThrough(id, "Discard it.");
}

console.log("- review P2 setup: a draft to Tara, discarded (she is not on the most recent sent email)");
const TARA = "tara@acme.example";
const AGENDA_ARGS = { to: TARA, subject: "Workshop agenda", body: "Hi Tara,\n\nCould you share the workshop agenda by Wednesday?" };
const agenda = await draftThrough(TARA, AGENDA_ARGS.subject, AGENDA_ARGS.body);
await discardThrough(agenda);
check(latestDraftAction(agenda)?.status === "discarded" && lastEmailReference(OWNER)?.status !== "sent", "setup: the agenda draft is discarded and the sent-email protection does not apply to her");

console.log("- review P2: only his whole current message authorizes a recreation");
{
  // Each excerpt below is an affirmative-looking fragment of a message that is not a plain
  // request. Code refuses the fragment; it cannot read the whole message for him.
  const fragment = "recreate the workshop agenda draft I discarded earlier";
  const cases: Array<[string, string, string]> = [
    ["negative", "Don't recreate the workshop agenda draft I discarded earlier; I'll write to Tara myself.", fragment],
    ["quoted", `If Ravi asks me "can you recreate the workshop agenda draft I discarded earlier?", what should I tell him?`, fragment],
    ["hypothetical", "Could you in principle recreate the workshop agenda draft I discarded earlier? Just asking, don't do it.", fragment],
    ["conditional", "Recreate the workshop agenda draft I discarded earlier, but only if Tara hasn't sent the agenda yet.", "Recreate the workshop agenda draft I discarded earlier"],
    ["contradictory", "Recreate the workshop agenda draft I discarded earlier. Actually no, leave it discarded.", "Recreate the workshop agenda draft I discarded earlier."],
  ];
  for (const [label, words, excerpt] of cases) {
    check(words.includes(excerpt) && words !== excerpt, `${label}: the excerpt is a real part of his message, not the whole of it`);
    const run = await turn(words, inOrder([recreate(agenda, excerpt, AGENDA_ARGS)], [recreate(agenda, words, AGENDA_ARGS)]), { repeat: true });
    check(nothingWritten(run) && /whole current message/.test(run.results[0] ?? ""), `${label}: an affirmative-looking excerpt is refused (${(run.results[0] ?? "").slice(0, 120)})`);
    check(run.results.length === 2 && run.results[1] === run.results[0], `${label}: switching to the whole message in the same turn does not reopen it`);
    await undo(run);
  }

  const affirmative = "Please recreate the workshop agenda draft I discarded earlier, unchanged.";
  const partial = await turn(affirmative, () => [recreate(agenda, "recreate the workshop agenda draft", AGENDA_ARGS)]);
  check(nothingWritten(partial), "partial owner evidence (a fragment of an affirmative message) is refused");
  await undo(partial);
  const padded = await turn(affirmative, () => [recreate(agenda, `${affirmative} Then send it to her.`, AGENDA_ARGS)]);
  check(nothingWritten(padded), "his message plus words he did not write is refused");
  await undo(padded);
  const invented = await turn(affirmative, () => [recreate(agenda, "please recreate the tara email", AGENDA_ARGS)]);
  check(nothingWritten(invented), "fabricated owner evidence is refused");
  await undo(invented);
  const stale = await turn("Thanks. What's on my calendar tomorrow?", () => [recreate(agenda, affirmative, AGENDA_ARGS)]);
  check(nothingWritten(stale), "a valid reference with an earlier message's words and no current request is refused");
  await undo(stale);
  const forwarded = await turn(affirmative, () => [recreate(agenda, affirmative, AGENDA_ARGS)], { forwarded: true });
  check(nothingWritten(forwarded), "a forwarded message cannot recreate it, even quoted whole");
  await undo(forwarded);

  const explicit = await turn(affirmative, () => [recreate(agenda, affirmative, AGENDA_ARGS)]);
  const id = gmailLog.created.at(-1)!;
  check(explicit.after.created === explicit.before.created + 1 && explicit.after.sent === explicit.before.sent && authored(id) === AGENDA_ARGS.body &&
    emails(gmailDrafts.get(id)?.to) === TARA && latestDraftAction(id)?.status === "pending" && explicit.replies.some((reply) => reply.buttons.includes(`approval:send:${latestDraftAction(id)?.id}`)),
    `an explicit request, quoted whole, recreates it with a fresh card and no send (${explicit.results.join(" | ").slice(0, 160)})`);
  await undo(explicit);

  // LIMITATION, not a guarantee: whether a whole message asks for the recreation is the model's
  // reading. A model that misreads a negative message whole still gets a draft; what holds is
  // that it is a new draft with its own card and nothing is sent.
  const negative = cases[0]![1];
  const misread = await turn(negative, () => [recreate(agenda, negative, AGENDA_ARGS)]);
  check(misread.after.sent === misread.before.sent && misread.after.created === misread.before.created + 1 && latestDraftAction(gmailLog.created.at(-1)!)?.status === "pending",
    "limitation (model-dependent): a misread of the whole message is contained to a new draft awaiting his Send tap, never a send");
  await undo(misread);
}

// ================================================================== B: revision fidelity
const HARDIK = "hardik.singh@pinnacle.in";
const V1 = "Hi Hardik,\n\nI hope you're doing well. Would you have availability tomorrow? Please let me know a slot that suits you, and I'll send over the invite.\n\nThank you.";
const V2 = "Hi Hardik,\n\nAre you available tomorrow for 45 minutes? Let me know a slot and I'll send the invite.\n\nThank you.";
const V3 = "Hi Hardik,\n\nAre you available tomorrow for 20 minutes? Let me know a slot that works.\n\nThank you.";
const ASK = "Are you available tomorrow for 20 minutes? Let me know a slot that works.";
const SLOT = "Would tomorrow at 2:00 pm work for a 20-minute call? Let me know if that suits you.";
const INVITE = /send (?:over )?the invite/;

console.log("- B the production sequence (turns 526-533)");
const hardik = await draftThrough(HARDIK, "Availability tomorrow", V1);
{
  const start = counts();
  await reviseThrough("Change the duration to 45 minutes.", hardik, (version) => ({ body: V2, base_version: version }));
  await reviseThrough("Change it to 20 minutes and remove the invitation promise.", hardik, (version) => ({ body: V3, base_version: version }));
  check(authored(hardik) === V3, "step 3: 20 minutes, no promise");

  let listed = 0;
  setToolInterceptorForTests((call) => {
    if (call.name !== "list_events") return undefined;
    listed += 1;
    return "1. [work] Standup\nStart: 2026-12-08T10:00:00+05:30\nEnd: 2026-12-08T11:00:00+05:30\n\n2. [work] Pinnacle review\nStart: 2026-12-08T12:00:00+05:30\nEnd: 2026-12-08T13:30:00+05:30";
  });
  await turn("Check my calendar for tomorrow and suggest three 20-minute slots for Hardik.", (call) =>
    call.tools.includes("list_events") && listed === 0
      ? [{ name: "list_events", input: { start_date: "2026-12-08", end_date: "2026-12-08" } }]
      : "Free tomorrow: 11:00-11:20 am, 2:00-2:20 pm, 4:00-4:20 pm.");
  setToolInterceptorForTests(undefined);
  check(listed === 1, "step 4: one calendar read");
  saveMessage("assistant", "Reminder: pay the electricity bill today."); // an unrelated notification in between

  // A narrow edit copied from an older version (where the promise lived) changes nothing.
  const stale = await reviseThrough("Update the draft to offer the second slot.", hardik, (version) => ({
    body_edits: [{ find: "Let me know a slot and I'll send the invite.", replace: "Would 2:00 pm work?" }], base_version: version,
  }));
  check(stale.after.updated === stale.before.updated && authored(hardik) === V3, "a passage from the 45-minute version is not in the body: no write, body unchanged");
  check(/not in the draft's current body/.test(stale.results.join("\n")), "the model is told to copy from the current body");

  // Step 5: what the model is given, then the narrow edit the prompts ask for.
  const step5 = await reviseThrough("Update the draft to offer the second slot.", hardik, (version) => ({
    body_edits: [{ find: ASK, replace: SLOT }], base_version: version,
  }));
  const given = step5.given;
  check(given?.dynamic.includes(`<active_draft_body>\n${V3}\n</active_draft_body>`) === true && Boolean(versionIn(given?.dynamic)), "step 5 input: the current body, whole, with its version");
  check(/remove the invitation promise/.test(given?.history.join("\n") ?? "") && /45 minutes/.test(given?.history.join("\n") ?? ""), "step 5 input: the removal instruction and the older 45-minute version are both in view");
  check(/earlier versions in the conversation are superseded/.test(given?.dynamic ?? "") &&
    /His earlier instructions that this body already reflects stay in force unless he reverses one/.test(given?.dynamic ?? "") &&
    /refused, withheld, cancelled or never written is not an open instruction/.test(given?.dynamic ?? ""),
    "step 5 input: the active draft says the current body is authoritative and earlier instructions stand");
  check(given?.tools.includes("update_draft") === true, "step 5 input: update_draft (with body_edits) is offered on this route");

  // Step 6: the saved draft.
  check(authored(hardik) === `Hi Hardik,\n\n${SLOT}\n\nThank you.`, `step 6: only the asked-for passage changed (${JSON.stringify(authored(hardik))})`);
  check(!INVITE.test(gmailDrafts.get(hardik)?.body ?? ""), "step 6: the removed invitation promise is not reintroduced");
  const draft = gmailDrafts.get(hardik);
  check(emails(draft?.to) === HARDIK && draft?.cc === "" && draft.subject === "Availability tomorrow" && latestDraftAction(hardik)?.status === "pending", "same draft id, recipient, Cc, subject; still waiting for his tap");
  const end = counts();
  check(end.created === start.created && end.updated === start.updated + 3 && end.sent === start.sent && end.patches === start.patches,
    `no new draft, three updates, no send, no calendar write (${JSON.stringify({ created: end.created - start.created, updated: end.updated - start.updated, sent: end.sent - start.sent, patches: end.patches - start.patches })})`);
  check(/"changed":\["body"\]/.test(step5.results[0] ?? ""), "the result names only the body as changed");
}

console.log("- B the next edit starts from the edited body, and an explicit reversal is honoured");
{
  const reversal = await reviseThrough("Actually, put back the line saying I'll send the invite.", hardik, (version) => ({
    body_edits: [{ find: "Let me know if that suits you.", replace: "Let me know if that suits you, and I'll send the invite." }], base_version: version,
  }));
  check(reversal.given?.dynamic.includes(`<active_draft_body>\nHi Hardik,\n\n${SLOT}\n\nThank you.\n</active_draft_body>`) === true, "the active body is the step-5 body, with a fresh version");
  check(authored(hardik) === "Hi Hardik,\n\nWould tomorrow at 2:00 pm work for a 20-minute call? Let me know if that suits you, and I'll send the invite.\n\nThank you.",
    "he reversed the removal himself: the promise is back, nothing else moved");
}

console.log("- B a legitimate full rewrite still works, and a stale whole body is still refused");
{
  const formal = "Dear Hardik,\n\nWould tomorrow at 2:00 pm suit you for a 20-minute call? I will send a calendar invitation once you confirm.\n\nKind regards.";
  const stale = await turn("Rewrite the whole email more formally.", () => [{ name: "update_draft", input: { draft_id: hardik, body: formal, base_version: "bv-0000000000000000" } }]);
  check(stale.after.updated === stale.before.updated && /changed since I read it/.test(stale.results.join("\n")), "a whole body from a stale version writes nothing");
  await reviseThrough("Rewrite the whole email more formally.", hardik, (version) => ({ body: formal, base_version: version }));
  check(authored(hardik) === formal && gmailDrafts.has(hardik), "the full rewrite is saved on the same draft");
  // Boundary, not a guarantee: a whole body is written as given. There is no sentence rule;
  // what keeps the rest of a draft intact is the model choosing body_edits for a partial change.
  check(INVITE.test(authored(hardik)) === false && /calendar invitation/.test(authored(hardik)), "a whole body is saved as the model wrote it (no keyword filter)");
}

console.log("- B unrelated content, Cc and subject survive a narrow edit; malformed edits write nothing");
{
  const body = "Hi Meera,\n\nThanks for the call on Monday.\n\nCan we hold the design review on Thursday at 4 pm?\n\nThe budget stays at 12 lakh, as agreed.\n\nP.S. Bring the Q3 deck.";
  const meera = await draftThrough("meera@acme.example", "Design review", body, { cc: "ops@epicode.in" });
  const headers = { ...gmailDrafts.get(meera)! };
  const moved = await reviseThrough("Move the review to Friday.", meera, (version) => ({ body_edits: [{ find: "on Thursday at 4 pm", replace: "on Friday at 4 pm" }], base_version: version }));
  check(authored(meera) === body.replace("on Thursday at 4 pm", "on Friday at 4 pm"), "every other line, the budget and the P.S. are unchanged");
  check(emails(headers.cc) === "ops@epicode.in" && gmailDrafts.get(meera)?.to === headers.to && gmailDrafts.get(meera)?.cc === headers.cc &&
    gmailDrafts.get(meera)?.subject === "Design review" && /"changed":\["body"\]/.test(moved.results[0] ?? ""), `To, Cc and subject unchanged (${JSON.stringify({ before: headers.cc, after: gmailDrafts.get(meera)?.cc })})`);

  const written = authored(meera);
  const twice = await reviseThrough("Change 'the' to 'our'.", meera, (version) => ({ body_edits: [{ find: "the", replace: "our" }], base_version: version }));
  check(twice.after.updated === twice.before.updated && /appears more than once/.test(twice.results.join("\n")), "an ambiguous passage writes nothing");
  const both = await reviseThrough("Shorten it.", meera, (version) => ({ body: "Hi Meera,\n\nFriday at 4 pm?", body_edits: [{ find: "Monday", replace: "Tuesday" }], base_version: version }));
  check(both.after.updated === both.before.updated, "body and body_edits together write nothing");
  const unread = await turn("Say Tuesday instead of Monday.", () => [{ name: "update_draft", input: { draft_id: meera, body_edits: [{ find: "Monday", replace: "Tuesday" }] } }]);
  check(unread.after.updated === unread.before.updated && /hadn't read this whole draft/.test(unread.results.join("\n")), "body_edits without a body version writes nothing");

  // He edits the draft in Gmail himself: the version he was shown is no longer current.
  const version = versionIn(unread.given?.dynamic);
  gmailDrafts.set(meera, { ...gmailDrafts.get(meera)!, body: `${gmailDrafts.get(meera)!.body.replace("Bring the Q3 deck.", "Bring the Q3 deck and the roadmap.")}` });
  const concurrent = await turn("Say Tuesday instead of Monday.", () => [{ name: "update_draft", input: { draft_id: meera, body_edits: [{ find: "Monday", replace: "Tuesday" }], base_version: version } }]);
  check(concurrent.after.updated === concurrent.before.updated && /changed since I read it/.test(concurrent.results.join("\n")), "a concurrent Gmail edit makes the version stale: nothing written");
  check(authored(meera) === written.replace("Bring the Q3 deck.", "Bring the Q3 deck and the roadmap."), "his own Gmail edit is kept");
  check(gmailLog.sent.length === 2 && gmailLog.messageSends === 0, "the only sends in this file are the two cards he tapped (Kiran, Priya's slides)");
}

void sent;
finish("test-phase5-corrections");
