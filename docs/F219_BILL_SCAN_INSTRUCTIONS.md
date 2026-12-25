# F-219: the bill scan stopped classifying after PR #87

Status: fix written on `fix/bill-scan-instructions`, from main `d235f79`. Typechecked, and checked
with a few one-off Gemini calls on made-up emails. No automated test has been run.

## Root cause

PR #87 split the classifier's instructions into a `cacheable` part (all the rules and the JSON
format) and a `dynamic` part (his addresses and approved organizations). The OpenAI-compatible
adapter in `src/llm.ts` sends those as two system messages. Gemini's endpoint keeps only the last
one, so the classifier got two lines of context and no instructions, and answered in prose.

| Call (`gemini-3.6-flash`) | Result |
|---|---|
| Two system messages, one code in each | The first: "not given". The second: correct |
| The same two codes in one message | Both correct |
| #87's instructions as two messages, 3 emails | Prose, no verdicts |
| The same instructions as one message, 3 emails | 3 valid verdicts, the Cc'd proforma `receivable` |
| One message, 48 emails, default 4096-token limit | Cut off, invalid JSON |
| One message, 48 emails, 16384-token limit | 48 valid verdicts, 5530 tokens |
| This branch's adapter, 80 emails | 80 valid verdicts, 9391 tokens |

The fifth row is a second fault, hidden behind the first: the answer #87 asks for is longer, and
a normal day's mail does not fit in the default limit.

In production, no scan failed this way before #87. After it, 63 failed and 4 finished with no
verdict at all but were recorded as `ok`.

## The fix

- `src/llm.ts`: for Gemini only, the two parts go as one system message. This also covers the main
  chat whenever it runs on Gemini, which had the same fault.
- `src/bills.ts`: the classifier may answer with up to 16384 tokens, and an answer without a single
  verdict fails the scan.

The classifier's wording and `ownerPaymentReason` are unchanged, so what counts as his to pay is
exactly what #87 decided. There is no new kind of model call and no second call to check a first.

## Not losing bills

The scan always looked back two days, so mail from a longer outage was never read. Now:

- `bill_scan_covered_until` (settings table, no schema change) holds the instant up to which mail
  has been through a finished scan. It moves only when a scan finishes. A scan reads from there, and
  always at least the last two days.
- One scan reads at most 80 messages, oldest first, in one classification call; the next carries on.
  The old limit of 40 per mailbox silently dropped the oldest.
- A message Gmail fails to return fails the scan, so it is retried. One deleted since is passed over.
- Mail with no verdict, one still open after its text was read, or a bill of his with no due date
  or biller is named to him once. Nothing is tracked for it.
- If no scan has finished for a day and a half, a failing scan tells him, at most once a day.

## Duplicates

- A bill on record for the same email thread or biller, with the same due date and currency and no
  conflicting amount, is not created again, whatever its status. Before, a paid or ignored bill
  without an amount could come back, because the unique index does not match empty amounts.
- Payment-status lines and the list of unsettled mail are sent once per message
  (`bill_scan_told`), however many scans read it.

Limit: two different bills from one biller with the same due date and no amount count as one. That
was already so for upcoming bills.

## Catch-up, proposed

Not run. Each step needs his go-ahead.

1. Deploy. From then on a missed scan is caught up without any step.
2. Dry run, on the phone, from the release folder. `<start>` is when the last good scan started:

   `AADI_DATA_DIR="$HOME/aadi/shared" AADI_DB_PATH=:memory: node_modules/.bin/tsx --env-file="$HOME/aadi/shared/.env" scripts/run-bill-scan.ts <start>`

   (`npm run bill-scan:manual -- <start>` in a checkout that holds its own `.env`. The phone
   command has not been tried.) It reads real mail and makes the scan's usual model calls, but uses an in-memory database and
   prints its messages instead of sending them. It does not know the bills on record, so it can show
   one that the real scan would skip. It covers the first 80 messages.
3. Back up the database, then set `bill_scan_covered_until` to `<start>`. This is one settings row,
   and it works before or after the first new scan.
4. The next daily scans read on from there, 80 messages at a time. The log line `Bill scan position`
   shows how far they are and whether more is waiting. New mail waits until the backlog is read.

Using the last good scan's own start time keeps mail already handled by it out of the catch-up. A
bill whose due date has passed is still recorded and shown; only its future reminders are set.

## Assessed separately, not changed here

**Uploaded invoices.** `extract_bill` asks only for biller, amount, currency and due date, and
`track_bill_with_reminder` records whatever it gets, so an invoice his own side issued can be
tracked as his to pay. Suggested: have that same extraction also return who bills whom, and have
`track_bill_with_reminder` ask him when it isn't clearly his. No extra model call. It needs its own
PR because his explicit request to track a bill should count, which an email scan never has.

**Mailbox categories.** `scheduleBillReminders` tags every reminder `personal`, and the ignore checks
in the scan also use `personal`, whichever mailbox the mail came from. A mailbox is not proof
either way: a personal bill can reach the work mailbox. The classifier already returns `scope`,
which is the better source. Suggested: pass `scope` to the reminder's tag. The ignore rules match on
the same tag, so changing one without the other could bring ignored billers back, and `bills` has no
column to keep it in.
