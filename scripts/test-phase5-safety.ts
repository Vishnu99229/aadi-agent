/**
 * Phase 5 execution safety (F01, F02). Every owner message runs through the real bot
 * middleware with counting fakes, so these assert what actually happened at Gmail and
 * Calendar (creates, updates, deletes, sends, patches), not only what the reply said.
 *
 * F01: an instruction that forbids sending ("... and don't send it") is a constraint on
 *      delivery. It never deletes the open Gmail draft or cancels its schedule by itself.
 *      Cancellation is the model's reading of his whole message, carried out by the
 *      owner-only tools (discard_pending_draft, cancel_scheduled_send).
 * F02: a bare "Add Priya" never patches a remembered meeting before the model reads it.
 *      A guest change goes through change_meeting_attendees, which binds the meeting:
 *      named, or the one being worked on now. An older remembered meeting is context.
 *
 * The scripted model stands in for the model's reading; what is under test is that code
 * does nothing destructive before it, and enforces identity and authority after it.
 */
import { check, counts, finish, gmailDrafts, gmailLog, calendarGuests, calendarLog, OWNER, say, setAfterTools, setDecide, type Step } from "./phase5_harness.ts";
import { clearPendingAction, getPendingAction, rememberBookedMeeting, savePendingAction } from "../src/action_context.ts";
import { createReminder, createScheduledSend, getReminder, transitionScheduledSend } from "../src/db.ts";

const ASHWINI = "ashwini.pai@acme.example";
const BODY = "Hi Ashwini,\n\nAre you available tomorrow for a half-hour meeting?\n\nThanks,\nVishnu";
const WARMER = "Hi Ashwini,\n\nI hope your week is going well. Would you be available tomorrow for a half-hour meeting?\n\nWarm regards,\nVishnu";

/** Reads, then revises: the PR #53 protocol (a body is replaced only from a whole read). */
function readThenRevise(draftId: string, body: string): void {
  setAfterTools((results): Step => {
    const read = results.find((result) => /Body version:/.test(result));
    const version = read ? /Body version:\s*(\S+)/.exec(read)?.[1] : undefined;
    if (version && version !== "none") {
      return { tools: [{ name: "update_draft", input: { draft_id: draftId, body, base_version: version } }] };
    }
    return { text: results.join("\n") };
  });
}

async function openDraft(subject = "Availability tomorrow", body = BODY): Promise<string> {
  setDecide((text): Step => /^Draft an email/i.test(text)
    ? { tools: [{ name: "draft_new_email", input: { to: ASHWINI, subject, body, account: "work" } }] }
    : { text: "Okay." });
  setAfterTools(() => ({ text: "Draft ready for your approval." }));
  const result = await say(`Draft an email to ${ASHWINI} asking whether she is available tomorrow for a half-hour meeting. Subject: ${subject}.`);
  check(result.error === undefined, `the draft turn runs without an error (${result.error ?? "none"})`);
  const id = gmailLog.created.at(-1) ?? "";
  check(Boolean(id && gmailDrafts.has(id)), `a Gmail draft exists (${id})`);
  return id;
}

console.log("- F01: the production instruction revises the draft and deletes nothing");
{
  const draftId = await openDraft();
  const before = counts();
  setDecide((text): Step => /warmer/i.test(text) ? { tools: [{ name: "read_draft", input: { draft_id: draftId } }] } : { text: "Okay." });
  readThenRevise(draftId, WARMER);
  const result = await say("Make the email slightly warmer and more professional. Keep the recipient and subject unchanged, and don't send it.");
  const after = counts();
  check(result.error === undefined, `the turn runs without an error (${result.error ?? "none"})`);
  check(result.modelCalls.length === 1, `the model read his message (${result.modelCalls.length} main-loop call(s))`);
  check(after.deleted === before.deleted, `no Gmail draft was deleted (deleted ${after.deleted - before.deleted})`);
  check(after.sent === before.sent, `nothing was sent (sent ${after.sent - before.sent})`);
  check(after.updated === before.updated + 1, `the draft was revised in place (updates ${after.updated - before.updated})`);
  const draft = gmailDrafts.get(draftId);
  check(draft?.subject === "Availability tomorrow" && draft.to.includes(ASHWINI), `recipient and subject kept (${draft?.to} / ${draft?.subject})`);
  check(/I hope your week is going well/.test(draft?.body ?? ""), "the body is the revision");
  check(!result.replies.some((reply) => /Cancelled that email/i.test(reply.text)), "no cancellation reply");
  check(/ACTIVE EMAIL|draft-|Availability tomorrow/.test(result.modelCalls[0]?.dynamic ?? ""), "the model was given the open draft in its context");
}

console.log("- F01: a revision that keeps approval leaves the card waiting, nothing sent");
{
  const draftId = gmailLog.created.at(-1)!;
  const before = counts();
  setDecide((text): Step => /shorter/i.test(text) ? { tools: [{ name: "read_draft", input: { draft_id: draftId } }] } : { text: "Okay." });
  readThenRevise(draftId, "Hi Ashwini,\n\nAre you free tomorrow for half an hour?\n\nWarm regards,\nVishnu");
  const result = await say("Make it a bit shorter. I'll approve it myself, don't send it yet.");
  const after = counts();
  check(after.deleted === before.deleted && after.sent === before.sent, `no delete, no send (deleted ${after.deleted - before.deleted}, sent ${after.sent - before.sent})`);
  check(after.updated === before.updated + 1, "the draft was revised");
  check(result.replies.every((reply) => !/Discarded/i.test(reply.text)), "the card was not discarded");
}

console.log("- F01: an explicit discard still deletes exactly that draft, through the model's tool");
{
  const draftId = gmailLog.created.at(-1)!;
  const before = counts();
  setDecide((text): Step => /^Discard/i.test(text) ? { tools: [{ name: "discard_pending_draft", input: { draft_id: draftId } }] } : { text: "Okay." });
  setAfterTools((results) => ({ text: results.join("\n") }));
  const result = await say("Discard the current draft.");
  const after = counts();
  check(result.modelCalls.length === 1, "the model chose the discard");
  check(after.deleted === before.deleted + 1 && gmailLog.deleted.at(-1) === draftId, `exactly that draft was deleted (${gmailLog.deleted.slice(before.deleted).join(",")})`);
  check(after.sent === before.sent, "nothing was sent");
}

console.log("- F01: cancelling a reminder while an unrelated draft is open leaves the draft alone");
{
  const draftId = await openDraft("Pricing for Acme", "Hi Ashwini,\n\nHere is the pricing.\n\nThanks,\nVishnu");
  const reminder = createReminder("call Ravi", "personal", new Date(Date.now() + 3_600_000).toISOString(), "none");
  const before = counts();
  setDecide((text): Step => /cancel/i.test(text) ? { tools: [{ name: "cancel_reminder", input: { id: reminder.id } }] } : { text: "Okay." });
  setAfterTools(() => ({ text: "Cancelled the reminder to call Ravi." }));
  const result = await say("Actually cancel it, the reminder to call Ravi.");
  const after = counts();
  check(result.modelCalls.length >= 1 && result.modelCalls[0]!.userText.includes("cancel it"), "the model read the cancellation");
  check(after.deleted === before.deleted && gmailDrafts.has(draftId), `the open draft was not deleted (deleted ${after.deleted - before.deleted})`);
  check(getReminder(reminder.id)?.status === "cancelled", `the reminder he named is cancelled (${getReminder(reminder.id)?.status})`);
}

console.log("- F01: \"not now, pricing can wait\" with a pricing draft open deletes nothing");
{
  const before = counts();
  setDecide((): Step => ({ text: "Okay, I'll leave the pricing email as it is." }));
  const result = await say("Not now, pricing can wait till Monday.");
  const after = counts();
  check(result.modelCalls.length === 1, "the model read it");
  check(after.deleted === before.deleted && after.sent === before.sent, `no delete, no send (deleted ${after.deleted - before.deleted})`);
}

console.log("- F01: a forwarded \"cancel it / don't send\" never discards anything");
{
  const draftId = gmailLog.created.at(-1)!;
  const before = counts();
  setDecide((): Step => ({ tools: [{ name: "discard_pending_draft", input: { draft_id: draftId } }] }));
  setAfterTools((results) => ({ text: results.join("\n") }));
  const result = await say("Please cancel it and don't send the email.", { forwarded: true });
  const after = counts();
  check(after.deleted === before.deleted, `a forward deletes nothing (deleted ${after.deleted - before.deleted})`);
  check(gmailDrafts.has(draftId), "the draft is still in Gmail");
  check(result.error === undefined, "the forward is handled without an error");
}

console.log("- F01: someone other than the owner reaches nothing");
{
  const before = counts();
  const callsBefore = (await say("Discard the current draft.", { fromId: 777 })).modelCalls.length;
  const after = counts();
  check(callsBefore === 0 && after.deleted === before.deleted, "no model call and no delete");
}

console.log("- F01: a discard the model chooses while that draft is being sent is refused, never claimed");
{
  const draftId = gmailLog.created.at(-1)!;
  const row = createScheduledSend({
    key: `phase5-sending-${draftId}`,
    sendAt: new Date().toISOString(),
    itemText: "Send email to Ashwini — Pricing for Acme",
    tag: "work",
    request: JSON.stringify({ to: [], cc: [], instruction: "pricing", draftId, account: "work" }),
    confirmChat: OWNER,
    confirmMessage: 1,
  })!;
  check(transitionScheduledSend(row.id, ["scheduled"], "sending"), "the schedule is claimed for delivery");
  const before = counts();
  setDecide((): Step => ({ tools: [{ name: "discard_pending_draft", input: { draft_id: draftId } }] }));
  setAfterTools((results) => ({ text: results.join("\n") }));
  const result = await say("Discard the pricing draft.");
  const after = counts();
  const replies = result.replies.map((reply) => reply.text).join("\n");
  check(after.deleted === before.deleted && gmailDrafts.has(draftId), `nothing deleted while it is being sent (deleted ${after.deleted - before.deleted})`);
  check(/Too late to discard: that email is already being sent/.test(replies), `the refusal says why (${JSON.stringify(replies)})`);
  check(!/was discarded|^Discarded/m.test(replies), "it never says the draft was discarded");
  transitionScheduledSend(row.id, ["sending"], "failed");
}

console.log("- F02: a bare \"Add Priya\" does not patch a remembered meeting before the model reads it");
const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000);
calendarGuests.set("evt-acme", ["rahul@acme.example"]);
rememberBookedMeeting(OWNER, {
  eventId: "evt-acme",
  accountId: "work",
  title: "Acme sync",
  startIso: new Date(threeDaysAgo.getTime() + 3_600_000).toISOString(),
  attendees: [{ name: "Rahul", email: "rahul@acme.example" }],
}, threeDaysAgo);
{
  setDecide((): Step => ({ text: "Noted." }));
  await say("Priya's address is priya@acme.example.");
  const before = counts();
  setDecide((): Step => ({ text: "Add Priya to what: a meeting, an email, or something else?" }));
  const result = await say("Add Priya");
  const after = counts();
  check(result.error === undefined, `the turn runs without an error (${result.error ?? "none"})`);
  check(after.patches === before.patches, `no calendar patch and no invitation (patches ${after.patches - before.patches})`);
  check(result.modelCalls.length === 1, `the model read his message (${result.modelCalls.length} main-loop call(s))`);
}

console.log("- F02: the model's attendee change on an unnamed, days-old meeting is refused and asked");
{
  const before = counts();
  setDecide((): Step => ({ tools: [{ name: "change_meeting_attendees", input: { operation: "add", person: "Priya" } }] }));
  setAfterTools((results) => ({ text: results.join("\n") }));
  const result = await say("Add Priya to the meeting.");
  const after = counts();
  check(after.patches === before.patches, `the old remembered meeting was not patched (patches ${after.patches - before.patches})`);
  check(result.replies.some((reply) => /Not changed/i.test(reply.text) && /which meeting/i.test(reply.text)), `he is asked which meeting (${JSON.stringify(result.replies.map((reply) => reply.text))})`);
  check(!/Meeting this chat is working on now/.test(result.modelCalls[0]?.dynamic ?? ""), "a days-old remembered meeting is not offered as the current one");
}

console.log("- F02: a named meeting is changed, with the invitation, through the tool");
{
  const before = counts();
  setDecide((): Step => ({ tools: [{ name: "change_meeting_attendees", input: { operation: "add", person: "Priya", meeting: "Acme sync" } }] }));
  const result = await say("Add Priya to the Acme sync.");
  const after = counts();
  check(after.patches === before.patches + 1, `exactly one patch (patches ${after.patches - before.patches})`);
  const patch = calendarLog.patches.at(-1);
  check(patch?.eventId === "evt-acme" && patch.attendees.includes("priya@acme.example") && patch.attendees.includes("rahul@acme.example"), `Priya added beside Rahul on that event (${JSON.stringify(patch)})`);
  check(patch?.sendUpdates === "all", "the guests are notified of an addition");
  check(result.replies.some((reply) => /Updated Acme sync/.test(reply.text)), "the reply reports the confirmed update");
}

console.log("- F02: a meeting the chat is working on now can be the unnamed target");
{
  calendarGuests.set("evt-now", ["meera@acme.example"]);
  rememberBookedMeeting(OWNER, {
    eventId: "evt-now",
    accountId: "work",
    title: "Design review",
    startIso: new Date(Date.now() + 86_400_000).toISOString(),
    attendees: [{ name: "Meera", email: "meera@acme.example" }],
  });
  const before = counts();
  setDecide((): Step => ({ tools: [{ name: "change_meeting_attendees", input: { operation: "remove", person: "Meera" } }] }));
  const result = await say("Remove Meera from it.");
  check(/Meeting this chat is working on now[^\n]*Design review[^\n]*event_id evt-now/.test(result.modelCalls[0]?.dynamic ?? ""), "the model is told which meeting is current");
  const after = counts();
  const patch = calendarLog.patches.at(-1);
  check(after.patches === before.patches + 1 && patch?.eventId === "evt-now" && !patch.attendees.includes("meera@acme.example"), `the active meeting lost Meera (${JSON.stringify(patch)})`);
}

console.log("- F02: an unknown person is not invited");
{
  const before = counts();
  setDecide((): Step => ({ tools: [{ name: "change_meeting_attendees", input: { operation: "add", person: "Zoltan", meeting: "Acme sync" } }] }));
  const result = await say("Add Zoltan to the Acme sync.");
  const after = counts();
  check(after.patches === before.patches, "no patch for a person with no address he gave");
  check(result.replies.some((reply) => /don't have an address for Zoltan/i.test(reply.text)), "he is told there is no address");
}

console.log("- F02: a forward can't change guests");
{
  const before = counts();
  setDecide((): Step => ({ tools: [{ name: "change_meeting_attendees", input: { operation: "add", person: "Priya", meeting: "Acme sync" } }] }));
  await say("Add Priya to the Acme sync.", { forwarded: true });
  const after = counts();
  check(after.patches === before.patches, "no patch from a forward");
}

console.log("- F02 review: an address the model supplies is invited only when he gave it");
{
  const before = counts();
  setDecide((): Step => ({ tools: [{ name: "change_meeting_attendees", input: { operation: "add", person: "zoltan@invented.example", meeting: "Acme sync" } }] }));
  setAfterTools((results) => ({ text: results.join("\n") }));
  const invented = await say("Add Zoltan to the Acme sync.");
  check(counts().patches === before.patches, `an address he never gave is not invited (patches ${counts().patches - before.patches})`);
  check(invented.replies.some((reply) => /zoltan@invented\.example isn't in Vishnu's own message/.test(reply.text)), "the refusal says the address isn't his");

  setDecide((): Step => ({ tools: [{ name: "change_meeting_attendees", input: { operation: "replace", person: "Rahul", replacement: "zoltan@invented.example", meeting: "Acme sync" } }] }));
  await say("Replace Rahul with Zoltan on the Acme sync.");
  check(counts().patches === before.patches, "nor as a replacement");

  setDecide((): Step => ({ tools: [{ name: "change_meeting_attendees", input: { operation: "add", person: "sam@acme.example", meeting: "Acme sync" } }] }));
  await say("Add sam@acme.example to the Acme sync.");
  const patch = calendarLog.patches.at(-1);
  check(counts().patches === before.patches + 1 && patch?.eventId === "evt-acme" && patch.attendees.includes("sam@acme.example"), `an address he typed is invited (${JSON.stringify(patch)})`);
}

console.log("- F02 review: \"the Meera meeting\" keeps its name when Meera is the guest removed");
{
  calendarGuests.set("evt-meera", ["meera@acme.example", "lee@acme.example"]);
  rememberBookedMeeting(OWNER, {
    eventId: "evt-meera",
    accountId: "work",
    title: "Meera 1:1",
    startIso: new Date(Date.now() + 2 * 86_400_000).toISOString(),
    attendees: [{ name: "Meera", email: "meera@acme.example" }, { name: "Lee", email: "lee@acme.example" }],
  });
  // A different meeting with Meera is the one the chat is working on now.
  calendarGuests.set("evt-now", ["meera@acme.example", "kai@acme.example"]);
  rememberBookedMeeting(OWNER, {
    eventId: "evt-now",
    accountId: "work",
    title: "Design review",
    startIso: new Date(Date.now() + 86_400_000).toISOString(),
    attendees: [{ name: "Meera", email: "meera@acme.example" }, { name: "Kai", email: "kai@acme.example" }],
  });
  const before = counts();
  setDecide((): Step => ({ tools: [{ name: "change_meeting_attendees", input: { operation: "remove", person: "Meera", meeting: "Meera meeting" } }] }));
  const result = await say("Remove Meera from the Meera meeting.");
  const patch = calendarLog.patches.at(-1);
  check(counts().patches === before.patches + 1 && patch?.eventId === "evt-meera", `the named meeting is changed, not the active one (${JSON.stringify(patch)}; ${JSON.stringify(result.replies.map((reply) => reply.text))})`);
  check(calendarGuests.get("evt-now")?.includes("meera@acme.example") === true, "the active meeting keeps Meera");
}

console.log("- F02 review: a removal naming a booked meeting changes that meeting, not the one being scheduled");
{
  const pendingMeeting = () => savePendingAction(OWNER, {
    action: "create_meeting",
    status: "open",
    ownerWords: "Book a planning call with Meera and Lee.",
    confirmChat: OWNER,
    confirmMessage: 1,
    updatedAt: new Date().toISOString(),
    meeting: {
      title: "Planning call",
      calendar: "work",
      waiting: "time",
      resolutionAttempts: {},
      attendees: [
        { query: "Meera", name: "Meera", email: "meera@acme.example", resolved: true },
        { query: "Lee", name: "Lee", email: "lee@acme.example", resolved: true },
      ],
    },
  });
  const pendingGuests = () => (getPendingAction(OWNER)?.meeting?.attendees ?? []).map((person) => person.email);
  calendarGuests.set("evt-acme", ["rahul@acme.example", "meera@acme.example"]);
  pendingMeeting();
  let before = counts();
  setDecide((): Step => ({ tools: [{ name: "change_meeting_attendees", input: { operation: "remove", person: "Meera", meeting: "Acme meeting" } }] }));
  const named = await say("Remove Meera from the Acme meeting.");
  let patch = calendarLog.patches.at(-1);
  check(counts().patches === before.patches + 1 && patch?.eventId === "evt-acme" && !patch.attendees.includes("meera@acme.example"), `the named Acme sync lost Meera (${JSON.stringify(patch)})`);
  check(pendingGuests().includes("meera@acme.example"), `the meeting being scheduled keeps Meera (${JSON.stringify(pendingGuests())})`);
  check(!named.replies.some((reply) => /pending meeting/.test(reply.text)), "no reply claims the pending meeting changed");

  // Unnamed, or named by its own title, the model's guest change can't reach a booked event:
  // the meeting being scheduled has no calendar guest list until book_meeting names its guests.
  for (const [words, meeting] of [["Remove Meera", undefined], ["Remove Meera from the planning call.", "planning call"]] as const) {
    pendingMeeting();
    before = counts();
    setDecide((): Step => ({ tools: [{ name: "change_meeting_attendees", input: { operation: "remove", person: "Meera", ...(meeting ? { meeting } : {}) } }] }));
    setAfterTools((results) => ({ text: results.join("\n") }));
    const result = await say(words);
    check(result.modelCalls.length >= 1, `"${words}" is read by the model`);
    check(counts().patches === before.patches, `"${words}" patches no booked meeting (patches ${counts().patches - before.patches})`);
    check(calendarGuests.get("evt-acme")?.includes("meera@acme.example") === false && calendarGuests.get("evt-now")?.includes("meera@acme.example") === true, "no booked meeting's guests changed");
    check(pendingGuests().includes("meera@acme.example"), `the tool leaves the meeting being scheduled for book_meeting to settle (${JSON.stringify(pendingGuests())})`);
    check(!result.replies.some((reply) => /Removed Meera|Updated /i.test(reply.text)), `no reply claims a guest change (${JSON.stringify(result.replies.map((reply) => reply.text))})`);
  }
  clearPendingAction(OWNER);
}

finish("test-phase5-safety");
