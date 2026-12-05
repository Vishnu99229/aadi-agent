/**
 * Phase 5 conversational continuity (B04, B01, B03, F04). Every owner message runs through
 * the real bot middleware. The scripted model answers only from what it was actually
 * given, so each check is about the context supplied to the model: the recent turns in
 * its history, the records in its dynamic context, and which external lookups ran.
 *
 * memory_autosave is off throughout: recent conversation must not depend on it.
 */
import { check, counts, failSends, finish, gmailDrafts, gmailLog, OWNER, say, sent, setAfterTools, setDecide, textUpdate, type ModelCall, type Step } from "./phase5_harness.ts";
import { getPendingAction, rememberBookedMeeting } from "../src/action_context.ts";
import { finishReply, finishUpdate, inUpdate, persistUpdates, takeReply, takeUpdate, type InboxRow } from "../src/telegram_inbox.ts";
import { CONVERSATION_SUMMARY_KEY, CONVERSATION_SUMMARY_UNTIL_KEY, getRecentMessages, getSetting, latestMessageId, setSetting } from "../src/db.ts";
import { ACTIVE_BODY_LIMIT } from "../src/draft_body.ts";
import { RECENT_MESSAGES, RECENT_TOTAL_CHARS } from "../src/agents/context.ts";
import { bot } from "../src/bot.ts";
import { nextMessageId } from "./fakes.ts";
import { clearRoleModel, JOB, setRoleModel } from "../src/model_settings.ts";

/** Everything the call could read: earlier turns and the per-turn context. */
const seen = (call: ModelCall | undefined) => `${call?.history.join("\n") ?? ""}\n${call?.dynamic ?? ""}`;
const recentTurns = (call: ModelCall | undefined) => call?.history.join("\n") ?? "";
const searches = () => gmailLog.searches;

check(getSetting("memory_autosave") === undefined, "memory_autosave is off for these checks");

// An older, unrelated operational discussion, already folded into the running summary.
setSetting(CONVERSATION_SUMMARY_KEY, "Vishnu asked Aadi to set three reminders for Soham about the KYC documents and the reminder conversation for Soham's onboarding. Aadi set them for Monday.");
setSetting(CONVERSATION_SUMMARY_UNTIL_KEY, "0");

console.log("- B04 test C: pineapple, then orange, then recall in order");
{
  setDecide((text): Step => /pineapple/i.test(text) ? { text: "Pineapple." } : /orange/i.test(text) ? { text: "Orange." } : { text: "?" });
  await say("For this test, reply with pineapple.");
  await say("Now reply with orange.");
  const before = searches();
  setDecide((_text, call): Step => {
    const turns = recentTurns(call);
    const p = turns.search(/pineapple/i);
    const o = turns.search(/orange/i);
    return { text: p >= 0 && o > p ? "Pineapple, orange." : "I don't have those messages." };
  });
  const result = await say("What were the last two words I asked you to reply with, in order?");
  const call = result.modelCalls[0];
  console.log(`  (handled by: ${call?.agent})`);
  check(/pineapple[\s\S]*orange/i.test(recentTurns(call)), "both earlier exchanges reach the model, in order");
  check(result.replies.some((reply) => /Pineapple, orange/.test(reply.text)), `the answer is pineapple, orange (${result.replies.map((reply) => reply.text).join(" | ")})`);
  check(searches() === before, `no Gmail search for a question about this chat (${searches() - before})`);
}

console.log("- B04 test A: a greeting, then \"what was that about\", with an older unrelated discussion on record");
{
  setDecide((): Step => ({ text: "Hello Vishnu! Testing, testing." }));
  await say("Say hello to me, this is just a test.");
  const before = searches();
  setDecide((_text, call): Step => ({
    text: /Hello Vishnu/.test(recentTurns(call)) ? "You asked me to say hello as a test." : /Soham/.test(seen(call)) ? "We discussed Soham's reminders." : "I'm not sure.",
  }));
  const result = await say("What was our conversation just now about?");
  const call = result.modelCalls[0];
  console.log(`  (handled by: ${call?.agent})`);
  check(/Say hello to me/.test(recentTurns(call)) && /Hello Vishnu/.test(recentTurns(call)), "the greeting exchange is in the model's recent turns");
  check(!/<history>/.test(call?.userText ?? ""), `no keyword-triggered <history> block is attached to his message (${(call?.userText ?? "").slice(0, 160)})`);
  check(searches() === before, `no Gmail search (${searches() - before})`);
  check(result.modelCalls.length === 1, `the model answers it, not a code-written question (${result.modelCalls.length} model calls)`);
  check(result.replies.some((reply) => reply.text === "You asked me to say hello as a test."), `the answer is about the greeting (${result.replies.map((reply) => reply.text).join(" | ")})`);
}

console.log("- B04 fact and conversation: a preference from two turns ago is in the recent turns");
{
  setDecide((): Step => ({ text: "A blue bicycle, noted." }));
  await say("I'm thinking of buying a blue bicycle.");
  setDecide((): Step => ({ text: "Seven gears, got it." }));
  await say("It should have seven gears.");
  setDecide((_text, call): Step => ({ text: /blue bicycle[\s\S]*seven gears/i.test(recentTurns(call)) ? "A blue bicycle with seven gears." : "I don't know." }));
  const result = await say("So what kind of bicycle am I after?");
  check(result.replies.some((reply) => /blue bicycle with seven gears/.test(reply.text)), "both details come from the recent turns, with no saved memory");
}

console.log("- B04 specialist continuity: a discussion with Aadi continues in the Email agent");
{
  setDecide((): Step => ({ text: "Noted: Pinnacle agreed to 40 lakh for the pilot." }));
  await say("Pinnacle agreed to 40 lakh for the pilot today. Hardik Shah was the one who confirmed.");
  const before = searches();
  setDecide((): Step => ({ text: "Okay." }));
  const result = await say("Draft a follow-up email to Hardik about the pricing we discussed.");
  const call = result.modelCalls[0];
  console.log(`  (handled by: ${call?.agent})`);
  check(/40 lakh/.test(recentTurns(call)) && /Hardik Shah/.test(recentTurns(call)), "the agreed price and the person reach the agent that drafts");
  check(searches() === before, `"follow-up" alone triggers no Gmail search before the model (${searches() - before})`);
}

console.log("- B04 cross-specialist continuity: an email discussion, then a calendar instruction about it");
{
  setDecide((): Step => ({ text: "Got it: Ashwini Pai wants to talk about the onboarding plan." }));
  await say("Ashwini Pai from Acme wants to talk about the onboarding plan.");
  setDecide((): Step => ({ text: "Okay." }));
  const result = await say("Block 30 minutes on my calendar tomorrow at 4pm for that discussion.");
  const call = result.modelCalls[0];
  console.log(`  (handled by: ${call?.agent})`);
  check(/onboarding plan/.test(recentTurns(call)) && /Ashwini/.test(recentTurns(call)), "the discussion it refers to survives the routing change");
}

console.log("- B04 a turn answered in code is part of the conversation");
{
  rememberBookedMeeting(OWNER, {
    eventId: "evt-review",
    accountId: "work",
    title: "Design review",
    startIso: new Date(Date.now() + 86_400_000).toISOString(),
    attendees: [{ name: "Meera", email: "meera@acme.example" }],
  });
  // A pre-route answer: which remembered meeting he means.
  const located = await say("Which meeting do I have with Meera, the Design review?");
  check(located.modelCalls.length === 0 && located.replies.some((reply) => /^That's Design review/.test(reply.text)), `answered in code before the model (${located.replies.map((reply) => reply.text).join(" | ")})`);
  const stored = getRecentMessages(4).map((message) => `${message.role}: ${message.content}`).join("\n");
  check(/user: Which meeting do I have with Meera/.test(stored) && /assistant: That's Design review/.test(stored), "both are stored as conversation");
  setDecide((): Step => ({ text: "Okay." }));
  const followed = await say("Please move on to the next item after you note the guest list.");
  const prior = recentTurns(followed.modelCalls[0]);
  check(/Which meeting do I have with Meera/.test(prior), "his pre-route-answered message is in the next turn's history");
  check(/That's Design review/.test(prior), "and so is the code-written reply he saw");

  // A direct answer (a specialist's own code path).
  const direct = await say("Show my scheduled emails.");
  check(direct.modelCalls.length === 0 && direct.replies.length > 0, `answered in code (${direct.modelCalls.length} model calls, ${direct.replies.length} replies)`);
  setDecide((): Step => ({ text: "Okay." }));
  const next = await say("And what did you just show me?");
  const turns = recentTurns(next.modelCalls[0]);
  check(/Show my scheduled emails/.test(turns), "his code-answered message is in the next turn's history");
  check(turns.includes(direct.replies[0]?.text.split("\n")[0] ?? "<none>"), "and so is the reply he saw");
}

console.log("- B01/B03: discard, then recreate it and ask its purpose");
const ASHWINI = "ashwini.pai@acme.example";
const BODY = "Hi Ashwini,\n\nI hope your week is going well. Would you be available tomorrow for a half-hour meeting to go through the onboarding plan?\n\nWarm regards,\nVishnu";
{
  setDecide((): Step => ({ tools: [{ name: "draft_new_email", input: { to: ASHWINI, subject: "Availability tomorrow", body: BODY, account: "work" } }] }));
  setAfterTools(() => ({ text: "Draft ready for your approval." }));
  await say(`Draft an email to ${ASHWINI} asking if she's available tomorrow for a half-hour meeting. Subject: Availability tomorrow.`);
  const draftId = gmailLog.created.at(-1)!;
  check(gmailDrafts.get(draftId)?.subject === "Availability tomorrow", "the draft exists");

  setDecide((): Step => ({ tools: [{ name: "discard_pending_draft", input: { draft_id: draftId } }] }));
  setAfterTools((results) => ({ text: results.join("\n") }));
  await say("Discard the current draft.");
  check(!gmailDrafts.has(draftId), "it was discarded in Gmail");

  // Recreate: the model may only rebuild what it was given.
  const before = counts();
  let given = "";
  setDecide((_text, call): Step => {
    given = seen(call);
    const body = given.includes("Would you be available tomorrow for a half-hour meeting") ? BODY : undefined;
    return body
      ? { tools: [{ name: "draft_new_email", input: { to: ASHWINI, subject: "Availability tomorrow", body, account: "work" } }] }
      : { text: "The Gmail draft was deleted and I no longer have its body." };
  });
  setAfterTools(() => ({ text: "Recreated it as a new draft for your approval." }));
  const recreated = await say("Recreate the draft I just discarded with the same recipient, subject and body. Show it for approval.");
  const after = counts();
  check(/Would you be available tomorrow for a half-hour meeting/.test(given), "the body he was shown reaches the model after the Gmail draft is gone");
  check(/discarded/i.test(given) && given.includes(ASHWINI), "with the record that it was discarded and to whom");
  check(after.created === before.created + 1, `a new draft is created (${after.created - before.created})`);
  const fresh = gmailDrafts.get(gmailLog.created.at(-1)!);
  check(fresh?.subject === "Availability tomorrow" && fresh.to.includes(ASHWINI) && fresh.body.startsWith("Hi Ashwini,\n\nI hope your week"), "same recipient, subject and body");
  check(after.sent === before.sent, "nothing was sent");
  check(recreated.replies.some((reply) => reply.buttons.some((data) => data.startsWith("approval:send:"))), "it waits on a fresh approval card");

  // Purpose: from the conversation, not Gmail.
  const searchBefore = searches();
  setDecide((_text, call): Step => ({
    text: /half-hour meeting/.test(seen(call)) && /Availability tomorrow/.test(seen(call))
      ? "It asked Ashwini whether she's available tomorrow for a half-hour meeting."
      : "I can't tell what it was about.",
  }));
  const purpose = await say("What was the purpose of the email we were working on just now?");
  check(purpose.replies.some((reply) => /available tomorrow for a half-hour meeting/.test(reply.text)), `the purpose is answered from what he saw (${purpose.replies.map((reply) => reply.text).join(" | ")})`);
  check(searches() === searchBefore, `no Gmail search to explain it (${searches() - searchBefore})`);
}


// ------------------------------------------------------------------ B01: more cases
/** Drafts a new email through the model, returns the new Gmail draft id. */
async function draftThrough(to: string, subject: string, body: string): Promise<string> {
  setDecide((): Step => ({ tools: [{ name: "draft_new_email", input: { to, subject, body, account: "work" } }] }));
  setAfterTools(() => ({ text: "Draft ready for your approval." }));
  await say(`Draft an email to ${to}. Subject: ${subject}.`);
  return gmailLog.created.at(-1)!;
}
async function discardThrough(draftId: string, words = "Discard that draft.", forget = false): Promise<void> {
  // As a model would: an agent without the discard tool hands the turn back to Aadi.
  setDecide((_text, call): Step => call.tools.includes("discard_pending_draft")
    ? { tools: [{ name: "discard_pending_draft", input: { draft_id: draftId, ...(forget ? { forget_content: true } : {}) } }] }
    : { tools: [{ name: "escalate_to_aadi", input: { reason: "Discarding a draft needs discard_pending_draft." } }] });
  // Handed back, Aadi's loop continues with the discard tool available.
  setAfterTools((results, call): Step => call.tools.includes("discard_pending_draft") && !results.some((result) => /discard/i.test(result))
    ? { tools: [{ name: "discard_pending_draft", input: { draft_id: draftId, ...(forget ? { forget_content: true } : {}) } }] }
    : { text: results.join("\n") });
  await say(words);
}
/** The bodies of the drafts shown in this call's context, newest last. */
const shownBodies = (call: ModelCall | undefined, draftId: string) =>
  recentTurns(call).split(/\n(?=(?:user|assistant|tool): )/).filter((entry) => entry.includes(`draft ${draftId} ·`));

console.log("- B01: after several revisions, the latest body he saw is the one recreated");
{
  const to = "noor@acme.example";
  const draftId = await draftThrough(to, "Proposal timing", "Hi Noor,\n\nVersion one.\n\nThanks,\nVishnu");
  for (const version of ["Version two.", "Version three, final."]) {
    setDecide((): Step => ({ tools: [{ name: "read_draft", input: { draft_id: draftId } }] }));
    setAfterTools((results): Step => {
      const base = /Body version:\s*(\S+)/.exec(results.join("\n"))?.[1];
      return base && base !== "none"
        ? { tools: [{ name: "update_draft", input: { draft_id: draftId, body: `Hi Noor,\n\n${version}\n\nThanks,\nVishnu`, base_version: base } }] }
        : { text: results.join("\n") };
    });
    await say(`Change it to say "${version}"`);
  }
  check(/Version three, final/.test(gmailDrafts.get(draftId)?.body ?? ""), "the draft carries the last revision");
  await discardThrough(draftId);
  let call: ModelCall | undefined;
  setDecide((_text, current): Step => {
    call = current;
    return { text: "Okay." };
  });
  await say("Recreate the Noor draft I just discarded.");
  const versions = shownBodies(call, draftId);
  check(versions.length >= 2, `each version he saw is in the conversation (${versions.length})`);
  check(/Version three, final/.test(versions.at(-1) ?? ""), "the newest one he saw is last");
}

console.log("- B01: recreated after unrelated turns, two discarded drafts are told apart by their records");
{
  const first = await draftThrough("lina@acme.example", "Invoice query", "Hi Lina,\n\nCould you resend the October invoice?\n\nThanks,\nVishnu");
  await discardThrough(first);
  const second = await draftThrough("omar@acme.example", "Invoice query", "Hi Omar,\n\nCould you confirm the PO number?\n\nThanks,\nVishnu");
  await discardThrough(second);
  setDecide((): Step => ({ text: "Sure." }));
  await say("Remind me what the weather is like in Bangalore in December.");
  await say("Fine, thanks.");
  let call: ModelCall | undefined;
  setDecide((_text, current): Step => {
    call = current;
    return { text: "Which one: the invoice query to Lina or the one to Omar?" };
  });
  const before = counts();
  await say("Recreate the invoice query draft I discarded.");
  check(shownBodies(call, first).length > 0 && shownBodies(call, second).length > 0, "both discarded drafts are in the conversation, each under its own draft id");
  check(/resend the October invoice/.test(recentTurns(call)) && /confirm the PO number/.test(recentTurns(call)), "with their bodies, after the unrelated turns");
  check(counts().created === before.created && counts().sent === before.sent, "nothing is created or sent while it is unclear which");
}

console.log("- B01: a body longer than what is recorded is marked as cut, never presented whole");
{
  const long = `Hi Ravi,\n\n${"The rollout plan covers every region in detail. ".repeat(Math.ceil((ACTIVE_BODY_LIMIT + 400) / 48))}\n\nThanks,\nVishnu`;
  const draftId = await draftThrough("ravi@acme.example", "Rollout plan", long);
  const stored = getRecentMessages(20).map((message) => message.content).find((content) => content.includes(`draft ${draftId} ·`)) ?? "";
  check(/\[the rest of this body is not recorded here\]/.test(stored), "the recorded card says its body is cut");
  await discardThrough(draftId);
}

console.log("- B01: \"discard it and forget what it said\" leaves nothing to recreate from");
{
  const draftId = await draftThrough("zara@acme.example", "Salary discussion", "Hi Zara,\n\nThe confidential figure we agreed is 42 lakh.\n\nThanks,\nVishnu");
  await discardThrough(draftId, "Discard it and forget what it said.", true);
  const stored = getRecentMessages(30).map((message) => message.content).join("\n");
  check(!/42 lakh/.test(stored), "the body is gone from the stored conversation");
  check(stored.includes(`draft ${draftId}: content forgotten at Vishnu's request`), "only the fact that a draft existed remains");
  const before = counts();
  setDecide((_text, call): Step => /42 lakh/.test(seen(call))
    ? { tools: [{ name: "draft_new_email", input: { to: "zara@acme.example", subject: "Salary discussion", body: "42 lakh", account: "work" } }] }
    : { text: "You asked me to forget what it said, so I can't recreate it." });
  const result = await say("Actually, recreate that Zara draft.");
  check(counts().created === before.created, "nothing is recreated from forgotten content");
  check(result.replies.some((reply) => /forget/.test(reply.text)), "he is told why");
}

console.log("- B01 review: forgetting a draft already folded into the summary clears that summary");
{
  const draftId = await draftThrough("yuki@acme.example", "Bonus pool", "Hi Yuki,\n\nThe bonus pool this year is 17 lakh.\n\nThanks,\nVishnu");
  // As if older turns, the card included, had been folded into the running summary.
  setSetting(CONVERSATION_SUMMARY_KEY, "Earlier: Vishnu drafted to Yuki that the bonus pool this year is 17 lakh.");
  setSetting(CONVERSATION_SUMMARY_UNTIL_KEY, String(latestMessageId()));
  await discardThrough(draftId, "Discard it and forget what it said.", true);
  check(!/17 lakh/.test(getSetting(CONVERSATION_SUMMARY_KEY) ?? ""), "the summary that held it is cleared");
  let call: ModelCall | undefined;
  setDecide((_text, current): Step => {
    call = current;
    return { text: "Okay." };
  });
  await say("What's on my plate today?");
  check(!/17 lakh/.test(seen(call)), "nothing the next model call gets holds it");

  // A draft newer than the summary never touches it.
  setSetting(CONVERSATION_SUMMARY_KEY, "Earlier: Vishnu planned the Q3 offsite.");
  const newer = await draftThrough("ines@acme.example", "Offsite venue", "Hi Ines,\n\nThe venue budget is 9 lakh.\n\nThanks,\nVishnu");
  await discardThrough(newer, "Discard it and forget what it said.", true);
  check(getSetting(CONVERSATION_SUMMARY_KEY) === "Earlier: Vishnu planned the Q3 offsite.", "a summary that never held it is kept");
}

console.log("- B04 review: an edit through the card's Edit button keeps his words ahead of the reply, stored once");
{
  const draftId = await draftThrough("oren@acme.example", "Renewal call", "Hi Oren,\n\nCan we talk about the renewal on Monday?\n\nThanks,\nVishnu");
  const edit = sent.flatMap((message) => message.buttons).filter((data) => data.startsWith("approval:edit:")).at(-1);
  check(edit !== undefined, `the draft card has an Edit button (${edit})`);
  const id = nextMessageId();
  await bot.handleUpdate({
    update_id: id,
    callback_query: {
      id: String(id),
      chat_instance: "test",
      from: { id: OWNER, is_bot: false, first_name: "Vishnu" },
      message: { message_id: nextMessageId(), date: 0, chat: { id: OWNER, type: "private", first_name: "Vishnu" }, text: "card" },
      data: edit!,
    },
  } as never);
  const since = latestMessageId();
  // The revision runs on its own job's model, set only for this turn.
  setRoleModel(JOB.draftRevision, "anthropic", "test-model-b", "test");
  setDecide((): Step => ({ text: "Moved the renewal call to Tuesday in the draft." }));
  await say("Make it Tuesday instead of Monday.");
  clearRoleModel(JOB.draftRevision, "test");
  const rows = getRecentMessages(20).filter((row) => row.id > since && (row.role === "user" || row.role === "assistant"));
  const mine = rows.findIndex((row) => row.role === "user" && row.content.includes("Make it Tuesday instead of Monday."));
  const reply = rows.map((row, index) => ({ row, index })).filter(({ row }) => row.role === "assistant" && row.content.includes("Moved the renewal call to Tuesday"));
  check(mine >= 0, `his edit request is in the conversation (${JSON.stringify(rows.map((row) => `${row.role}: ${row.content.slice(0, 60)}`))})`);
  check(reply.length === 1, `the reply is stored once (${reply.length})`);
  check(mine >= 0 && reply.length > 0 && mine < reply[0]!.index, "his words come before the reply");
  check(!rows.some((row) => row.role === "user" && row.content.includes(draftId) && row.content.includes("Hi Oren")), "the edit instruction built around the draft is not stored as his words");
}

// ------------------------------------------------------------------ B04: more cases
console.log("- B04 topic transitions: an email, then a meeting, then \"where are we\"");
{
  setDecide((text): Step => ({ text: /email/i.test(text) ? "Noted the email to Kiran about the SOW." : /meeting/i.test(text) ? "Noted the Friday meeting with Kiran." : "Okay." }));
  await say("I need to email Kiran about the SOW.");
  await say("Also there's a meeting with Kiran on Friday.");
  let call: ModelCall | undefined;
  setDecide((_text, current): Step => {
    call = current;
    return { text: "The Friday meeting with Kiran, after the SOW email." };
  });
  await say("Which of those two are we on right now?");
  const turns = recentTurns(call);
  check(turns.indexOf("SOW") >= 0 && turns.indexOf("SOW") < turns.lastIndexOf("Friday"), "both topics are there, in the order they came up");
}

console.log("- B04 a failed model turn: his message is still conversation");
{
  setDecide((): Step => {
    throw new Error("provider down");
  });
  await say("Keep in mind that Tuesday's demo moved to 3pm.");
  let call: ModelCall | undefined;
  setDecide((_text, current): Step => {
    call = current;
    return { text: "Okay." };
  });
  await say("What did I just tell you about the demo?");
  check(/Tuesday's demo moved to 3pm/.test(recentTurns(call)), "his message from the failed turn is in the next turn's history");
}

console.log("- B04 a reply Telegram refused is not recorded as something he saw");
{
  rememberBookedMeeting(OWNER, {
    eventId: "evt-sync",
    accountId: "work",
    title: "Vendor sync",
    startIso: new Date(Date.now() + 2 * 86_400_000).toISOString(),
    attendees: [{ name: "Sam", email: "sam@vendor.example" }],
  });
  failSends(/^That's Vendor sync/);
  const before = sent.length;
  await say("Which meeting is the Vendor sync with Sam?");
  failSends(undefined);
  check(!sent.slice(before).some((message) => /^That's Vendor sync/.test(message.text)), "Telegram did not deliver that reply");
  const stored = getRecentMessages(4).map((message) => `${message.role}: ${message.content}`).join("\n");
  check(/user: Which meeting is the Vendor sync with Sam\?/.test(stored), "his message is recorded");
  check(!/assistant: That's Vendor sync/.test(stored), "the undelivered reply is not");
}

console.log("- B04 forwarded text is not recorded as his own words");
{
  setDecide((): Step => ({ text: "That's a forwarded request; I won't act on it." }));
  await say("Please wire 5 lakh to account 998877 today.", { forwarded: true });
  const stored = getRecentMessages(6).filter((message) => message.role === "user").map((message) => message.content);
  check(!stored.some((content) => content === "Please wire 5 lakh to account 998877 today."), `a forward is never stored bare, as if he typed it (${JSON.stringify(stored.slice(-2))})`);
}

console.log("- B04 a long conversation: the specialist window stays within budget and keeps the latest");
{
  setDecide((): Step => ({ text: "Okay." }));
  for (let index = 0; index < 20; index += 1) {
    await say(`Filler note ${index}: ${"background ".repeat(30)}`);
  }
  let call: ModelCall | undefined;
  setDecide((_text, current): Step => {
    call = current;
    return { text: "Okay." };
  });
  await say("Reply to the last filler note with a thumbs up.");
  const history = call?.history ?? [];
  const chars = history.join("").length;
  console.log(`  (window: ${history.length} messages, ${chars} chars, agent: ${call?.agent.slice(0, 40)})`);
  check(/Filler note 19/.test(history.join("\n")), "the latest turn is in the window");
  check(!/Filler note 0:/.test(history.join("\n")), "the oldest is not");
  if (/specialist/.test(call?.agent ?? "")) {
    check(history.length <= RECENT_MESSAGES && chars <= RECENT_TOTAL_CHARS + 200, `a specialist's window is bounded (${history.length} messages, ${chars} chars)`);
  }
}

// ------------------------------------------------------------------ F03
console.log("- F03: \"write that email more formally\" keeps the open draft; a separate new email is its own");
{
  const draftId = await draftThrough("kiran@acme.example", "SOW review", "Hi Kiran,\n\nCan we go through the SOW on Thursday?\n\nThanks,\nVishnu");
  const open = () => getPendingAction(OWNER)?.email;
  check(open()?.draftId === draftId, "the new draft is the chat's open email");
  let call: ModelCall | undefined;
  setDecide((_text, current): Step => {
    call = current;
    return { tools: [{ name: "read_draft", input: { draft_id: draftId } }] };
  });
  setAfterTools((results): Step => {
    const base = /Body version:\s*(\S+)/.exec(results.join("\n"))?.[1];
    return base && base !== "none"
      ? { tools: [{ name: "update_draft", input: { draft_id: draftId, body: "Dear Kiran,\n\nWould Thursday suit you for a review of the SOW?\n\nRegards,\nVishnu", base_version: base } }] }
      : { text: results.join("\n") };
  });
  const before = counts();
  await say("Can you write that email more formally?");
  check(open()?.draftId === draftId && open()?.to.some((person) => person.email === "kiran@acme.example") && open()?.subject === "SOW review", `the open email keeps its draft, recipient and subject (${JSON.stringify(open())})`);
  check((call?.dynamic ?? "").includes(`"draft_id":"${draftId}"`), "the model is told which draft is open");
  check(!open()?.notes.some((note) => /recipient query/.test(note)) && open()?.waiting !== "recipient", `his sentence is not taken as a new recipient (${open()?.waiting}, ${JSON.stringify(open()?.notes)})`);
  check(counts().updated === before.updated + 1 && counts().created === before.created, "the same draft is revised; no new draft");
  check(/Would Thursday suit you/.test(gmailDrafts.get(draftId)?.body ?? ""), "with the revised body");

  setDecide((): Step => ({ tools: [{ name: "draft_new_email", input: { to: "bob@acme.example", subject: "Invoice", body: "Hi Bob,\n\nThe invoice is attached.\n\nThanks,\nVishnu", account: "work" } }] }));
  setAfterTools(() => ({ text: "Draft ready for your approval." }));
  await say("Also draft a separate email to bob@acme.example about the invoice.");
  const second = gmailLog.created.at(-1)!;
  check(second !== draftId && gmailDrafts.has(draftId) && gmailDrafts.has(second), "both drafts exist");
  check(open()?.draftId === second, "the new one is the open email");
  check(/Would Thursday suit you/.test(gmailDrafts.get(draftId)?.body ?? ""), "and the first is untouched");
}

// ------------------------------------------------------------------ undelivered model replies
console.log("- B04 a model reply Telegram refused is marked as unseen in the next turn's history");
{
  setDecide((): Step => ({ text: "The Lisbon offsite is confirmed for 14 March." }));
  failSends(/Lisbon offsite is confirmed/);
  await say("Is the Lisbon offsite confirmed?");
  failSends(undefined);
  let call: ModelCall | undefined;
  setDecide((_text, current): Step => {
    call = current;
    return { text: "Okay." };
  });
  await say("Did you answer me about Lisbon?");
  const line = (call?.history ?? []).find((entry) => /Lisbon offsite is confirmed/.test(entry)) ?? "";
  check(/not delivered/i.test(line), `the refused reply is marked as not seen by him (${line.slice(0, 120)})`);
}

console.log("- B04 the queued delivery worker marks the reply it could not deliver, and no other turn's");
{
  /** One owner message through the real inbox: persisted, run, its reply queued and not yet sent. */
  async function throughInbox(text: string, reply: string): Promise<{ since: number; done: number }> {
    setDecide((): Step => ({ text: reply }));
    const since = latestMessageId();
    const update = textUpdate(text);
    persistUpdates.immediate([update as never], OWNER);
    const row = takeUpdate();
    check(row?.update_id === update.update_id, "the inbox runs the update");
    await inUpdate(row!, () => bot.handleUpdate(update as never));
    await new Promise((resolve) => setTimeout(resolve, 60));
    finishUpdate(row!.seq, "completed");
    return { since, done: latestMessageId() };
  }
  const replyRows = (turn: { since: number; done: number }) => getRecentMessages(40)
    .filter((message) => message.role === "assistant" && message.id > turn.since && message.id <= turn.done);

  // Two turns with the same reply, both queued before the worker sends either.
  const older = await throughInbox("Did the invoice go out?", "Done.");
  const newer = await throughInbox("And the receipt?", "Done.");
  const first = takeReply();
  check(first !== undefined && first.message_id === replyRows(older).at(-1)?.id, `the older reply is bound to its own row (${first?.message_id})`);
  finishReply(first!, "failed");
  const second = takeReply();
  check(second !== undefined && second.message_id === replyRows(newer).at(-1)?.id, `the newer reply is bound to its own row (${second?.message_id})`);
  finishReply(second!, "delivered");
  check(replyRows(older).some((message) => /not delivered/i.test(message.content) && /Done\./.test(message.content)), `the older turn's reply is marked unseen (${JSON.stringify(replyRows(older).map((message) => message.content))})`);
  check(replyRows(newer).every((message) => !/not delivered/i.test(message.content)), `the delivered newer reply is left as it is (${JSON.stringify(replyRows(newer).map((message) => message.content))})`);

  // An uncertain delivery says so; a reply with no stored row marks nothing.
  const dentist = await throughInbox("When is my dentist appointment?", "Your dentist appointment is on Thursday at 4pm.");
  finishReply(takeReply()!, "uncertain");
  check(replyRows(dentist).some((message) => /uncertain/i.test(message.content) && /dentist appointment/.test(message.content)), "an uncertain delivery is recorded on its reply");
  const before = getRecentMessages(10).map((message) => message.content).join("\n");
  finishReply({ seq: -1, update_id: -1, payload: "", response: "Your dentist appointment is on Thursday at 4pm.", chat_id: OWNER, turn_id: null, generated: Date.now(), started: Date.now(), message_id: null } satisfies InboxRow, "failed");
  check(getRecentMessages(10).map((message) => message.content).join("\n") === before, "a reply bound to no row marks nothing");
}

finish("test-conversation-context");
