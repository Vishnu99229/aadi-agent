/**
 * Phase 5 F05: a tool's execution status is what the tool and the dispatcher recorded,
 * never what its words start with. A failed calendar change is never "Done", a document
 * whose text starts with "NOT" is still a successful read, and nothing changed is never
 * reported as a change. Counting fakes and a stand-in reply checker; nothing real runs.
 */
import { readFileSync, readdirSync } from "node:fs";
import { check, counts, finish, say, setAfterTools, setDecide, type Step } from "./phase5_harness.ts";
import { createDocument } from "../src/db.ts";
import { setOwnerCalendarTestHooks } from "../src/owner_calendar.ts";
import { setReplyCheckerForTests, type CheckedTool, type CheckInput } from "../src/reply_checker.ts";
import { legacyToolStatus, runToolCall, toolOutcome, toolSucceeded } from "../src/receipt.ts";

let checked: CheckInput | undefined;
const statusOf = (tool: string): string | undefined => checked?.tools.find((item) => item.name === tool)?.status;
const show = (tools: readonly CheckedTool[] | undefined) => JSON.stringify((tools ?? []).map((tool) => `${tool.name}:${tool.status}`));
function checkerSays(available: boolean): void {
  checked = undefined;
  setReplyCheckerForTests((input) => {
    checked = input;
    return available
      ? { status: "checked", verdict: "ok", issues: [], model: "stand-in", ms: 0 }
      : { status: "unavailable", reason: "error", ms: 0 };
  });
}
/** The model calls one tool, then (wrongly) says it worked. */
function oneTool(name: string, input: unknown, claim: string): void {
  setDecide((): Step => ({ tools: [{ name, input }] }));
  setAfterTools(() => ({ text: claim }));
}

const event = { accountId: "work" as const, eventId: "evt-acme", title: "Acme review", start: new Date(Date.now() + 86_400_000).toISOString(), attendeeCount: 1 };
setOwnerCalendarTestHooks({
  list: async () => [event],
  getAttendees: async () => [{ email: "rahul@acme.example" }],
  patch: async () => {
    throw new Error("Calendar API 500");
  },
});

console.log("- F05 a calendar change that failed is a failure, whatever its words");
{
  checkerSays(true);
  oneTool("add_calendar_attendee", { event_title: "Acme review", attendee_email: "priya@acme.example" }, "Added Priya to the Acme review.");
  const before = counts();
  await say("Add priya@acme.example to the Acme review.");
  check(counts().patches === before.patches, "the calendar was not changed");
  check(statusOf("add_calendar_attendee") === "failed", `the checker is told it failed (${show(checked?.tools)})`);

  checkerSays(false);
  const result = await say("Add priya@acme.example to the Acme review.");
  const reply = result.replies.map((message) => message.text).join("\n");
  check(!/Done: add calendar attendee/.test(reply), `with no checker, no code line claims it was done (${JSON.stringify(reply.slice(0, 160))})`);
  // Code shows the failure itself, ahead of the unchecked model words: the tool's own
  // failure line (a notice), or a "Not done" line when no notice showed it.
  const lead = reply.split("Not double-checked:")[0] ?? "";
  check(/Failed to add priya@acme\.example|Not done: add calendar attendee/.test(lead), `and a code-written line ahead of it says it failed (${JSON.stringify(lead.slice(0, 120))})`);
}

console.log("- F05 a document that starts with \"NOT\" is a successful read");
{
  const document = createDocument("terms.pdf", "work" as never, "NOT FOR DISTRIBUTION\n\nPayment terms are net 30.", null);
  checkerSays(true);
  oneTool("read_document", { id: document.id }, "Payment terms are net 30.");
  await say("What are the payment terms in that PDF?");
  check(statusOf("read_document") === "ok", `the read succeeded (${show(checked?.tools)})`);
}

console.log("- F05 nothing to stop is not a change");
{
  checkerSays(false);
  oneTool("stop_sequence", { target: "Pinnacle" }, "Stopped the Pinnacle sequence.");
  const result = await say("Stop the Pinnacle follow-ups.");
  const reply = result.replies.map((message) => message.text).join("\n");
  check(statusOf("stop_sequence") !== "ok", `the checker is not told it worked (${show(checked?.tools)})`);
  check(!/Done: stop sequence/.test(reply), `no code line claims a change (${JSON.stringify(reply.slice(0, 160))})`);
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
    runToolCall(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); return toolOutcome("ok", "a"); }),
    runToolCall(async () => toolOutcome("failed", "b")),
  ]);
  check(one.status === "ok" && two.status === "failed", "parallel calls keep their own status");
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

setReplyCheckerForTests(undefined);
finish("test-tool-outcomes");
