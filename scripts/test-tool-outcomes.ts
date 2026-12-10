/**
 * Phase 5 F05: a tool's execution status is what the tool and the dispatcher recorded,
 * never what its words start with. A failed calendar change is never "Done", a document
 * whose text starts with "NOT" is still a successful read, and nothing changed is never
 * reported as a change. There is no reply checker (PR #68): what code says about
 * execution is built from these records alone. Counting fakes; nothing real runs.
 */
import { readFileSync, readdirSync } from "node:fs";
import { calendarGuests, check, counts, finish, say, setAfterTools, setDecide, type Step } from "./phase5_harness.ts";
import { createDocument } from "../src/db.ts";
import { setOwnerCalendarTestHooks } from "../src/owner_calendar.ts";
import { confirmAction, legacyToolStatus, runToolCall, toolOutcome, toolSucceeded } from "../src/receipt.ts";

/** The model calls one tool, then says `claim`. */
function oneTool(name: string, input: unknown, claim: string): void {
  setDecide((): Step => ({ tools: [{ name, input }] }));
  setAfterTools(() => ({ text: claim }));
}
const replyOf = (result: { replies: Array<{ text: string }> }) => result.replies.map((message) => message.text).join("\n");
/** Internal names, raw errors and checker labels never reach him. */
const INTERNAL = /add_calendar_attendee|stop_sequence|react_to_message|Tool failed|Calendar API 500|Not double-checked|Done: /;

const event = { accountId: "work" as const, eventId: "evt-acme", title: "Acme review", start: new Date(Date.now() + 86_400_000).toISOString(), attendeeCount: 1 };
let patchFails = true;
setOwnerCalendarTestHooks({
  list: async () => [event],
  getAttendees: async () => (calendarGuests.get(event.eventId) ?? ["rahul@acme.example"]).map((email) => ({ email })),
  patch: async ({ attendees }) => {
    if (patchFails) throw new Error("Calendar API 500");
    calendarGuests.set(event.eventId, attendees.map((person) => (person.email ?? "").toLowerCase()));
  },
});

console.log("- F05 a calendar change that failed is a failure, whatever its words");
{
  oneTool("add_calendar_attendee", { event_title: "Acme review", attendee_email: "priya@acme.example" }, "Added Priya to the Acme review.");
  const before = counts();
  const reply = replyOf(await say("Add priya@acme.example to the Acme review."));
  check(counts().patches === before.patches, "the calendar was not changed");
  // Code states the failure from its record, in plain words, ahead of the model's words.
  check(reply.startsWith("An attempt to add the attendee didn't go through."), `a code-written line says it failed, first (${JSON.stringify(reply.slice(0, 120))})`);
  check(!INTERNAL.test(reply), `no tool name, raw error or checker label (${JSON.stringify(reply.slice(0, 160))})`);
  check(!reply.includes("Added priya@acme.example to Acme review."), "and no code-written confirmation of a change that did not happen");
}

console.log("- F05 a completed change is confirmed once, from its record, above the reply");
{
  patchFails = false;
  oneTool("add_calendar_attendee", { event_title: "Acme review", attendee_email: "priya@acme.example" }, "Anything else for the review?");
  const result = await say("Add priya@acme.example to the Acme review.");
  const reply = replyOf(result);
  const line = "Added priya@acme.example to Acme review.";
  check(reply.startsWith(line) && reply.split(line).length === 2, `the confirmation is shown once, first (${JSON.stringify(reply.slice(0, 160))})`);
  check(reply.endsWith("Anything else for the review?"), "and the model's own words follow it");
  const told = result.modelCalls.at(-1)?.history.some((entry) => entry.includes("Already shown to Vishnu") && entry.includes(line));
  check(told === true, "the model is told the confirmation is already shown, so it need not repeat it");
  patchFails = true;
  calendarGuests.delete(event.eventId);
}

console.log("- F05 a document that starts with \"NOT\" is a successful read");
{
  const document = createDocument("terms.pdf", "work" as never, "NOT FOR DISTRIBUTION\n\nPayment terms are net 30.", null);
  oneTool("read_document", { id: document.id }, "Payment terms are net 30.");
  const reply = replyOf(await say("What are the payment terms in that PDF?"));
  check(reply === "Payment terms are net 30.", `the read succeeded: no failure line is added (${JSON.stringify(reply)})`);
}

console.log("- F05 nothing to stop is not a change, and not a failure");
{
  oneTool("stop_sequence", { target: "Pinnacle" }, "There's no active Pinnacle sequence to stop.");
  const reply = replyOf(await say("Stop the Pinnacle follow-ups."));
  check(!/No more automatic emails|Stopped this sequence/.test(reply), `no code line claims a change (${JSON.stringify(reply.slice(0, 160))})`);
  check(!/I couldn't stop/.test(reply), "and a no-op is not reported as a failure");
  check(reply === "There's no active Pinnacle sequence to stop.", `the reply is the model's own (${JSON.stringify(reply)})`);
}

console.log("- an emoji reaction is silent: no confirmation or failure message, ever");
{
  oneTool("react_to_message", { emoji: "👍" }, "");
  const result = await say("Thanks, that's all.");
  const reply = replyOf(result);
  check(!/react|Done|I couldn't|Sorry/i.test(reply), `a reaction-only turn sends no text about the reaction (${JSON.stringify(reply)})`);
}

console.log("- F05 a status is recorded by the code that knows it, and a plain text only falls back");
{
  const tagged = await runToolCall(() => toolOutcome("no_op", "Stopped nothing."));
  check(tagged.status === "no_op" && tagged.value === "Stopped nothing.", "a recorded status travels with the text, which is unchanged");
  const last = await runToolCall(() => {
    toolOutcome("ok", "inner");
    return toolOutcome("failed", "outer");
  });
  check(last.status === "failed", "the last status recorded in a call is the one that counts");
  const [one, two] = await Promise.all([
    runToolCall(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); confirmAction("a done"); return toolOutcome("ok", "a"); }),
    runToolCall(async () => toolOutcome("failed", "b")),
  ]);
  check(one.status === "ok" && two.status === "failed", "parallel calls keep their own status");
  check(one.confirmation === "a done" && two.confirmation === undefined, "and their own confirmation");
  check((await runToolCall(() => "plain")).status === undefined, "an untagged text records nothing");
  check(toolOutcome("failed", "outside") === "outside", "outside a dispatched call it only returns the text");
  check(legacyToolStatus("Not sent: missing draft_id.") === "refused" && legacyToolStatus("Sent.", true) === "failed" && legacyToolStatus("Sent.") === "ok", "the fallback keeps the historical convention");
  check(toolSucceeded("awaiting_approval") && !toolSucceeded("no_op") && !toolSucceeded("cancelled") && !toolSucceeded("expired") && !toolSucceeded("uncertain"), "only ok and awaiting approval count as done");
}

console.log("- F05 guard: a not-done wording in a tool path always records its status");
{
  // Static: a tool (or the helper it returns from) that answers with one of these
  // not-done wordings must record the status, since the fallback would call it ok.
  const NOT_DONE = /return\s+["'`](Failed|Could not|Couldn't|Cannot|Can't|Unable|Too late|Discarding failed|Nothing (changed|added|removed|stopped|cancelled|matching)|Which |None of|No card|No active|No extracted)/;
  const files = [
    ...readdirSync("src/tools").filter((name) => name.endsWith(".ts")).map((name) => `src/tools/${name}`),
    "src/owner_calendar.ts", "src/approvals.ts", "src/scheduled_sends.ts", "src/sequence_runner.ts", "src/sales_facts.ts", "src/ignore.ts",
  ];
  const untagged = files.flatMap((file) => readFileSync(file, "utf8").split("\n").map((line, index) => ({ file, line, index }))
    .filter(({ line }) => NOT_DONE.test(line) && !line.includes("toolOutcome(")))
    .map(({ file, index }) => `${file}:${index + 1}`);
  check(untagged.length === 0, `no untagged not-done wording (${untagged.join(", ") || "none"})`);
}

console.log("- confirmations are recorded only after a write, never on a card waiting for his tap");
{
  // Static: no proposal or card path records a confirmation.
  const cardPaths = ["src/tools/propose_calendar_event.ts", "src/tools/propose_meeting_slots.ts", "src/tools/prepare_build.ts", "src/tools/resend_draft_card.ts"];
  const confirming = cardPaths.filter((file) => readFileSync(file, "utf8").includes("confirmAction("));
  check(confirming.length === 0, `no card path confirms a change (${confirming.join(", ") || "none"})`);
}

finish("test-tool-outcomes");
