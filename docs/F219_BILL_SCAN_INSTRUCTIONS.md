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

The scan always looked back two days, so mail from a longer outage was never read, and the old
limit of 40 per mailbox silently dropped the oldest. Now:

- `bill_scan_from:personal` and `bill_scan_from:work` (settings table, no schema change) are where
  the next listing of each mailbox starts, and `bill_scan_read` holds the ids already read that the
  listing can still return.
- A scan lists everything since that start, drops the ids already read, and classifies the 80
  oldest of the rest in one call. A message is therefore read once, and every scan moves on.
- When some are left, the start moves to two days before the last message read, otherwise to two
  days before the scan began. It never moves back, and only a finished scan that read that
  mailbox moves it. The two days are for mail Gmail shows late; they cost no second reading.
- Messages received at the same instant are told apart by id, so a cut between them skips none.
- Gmail documents that `messages.list` returns newest first, but not by which time, so nothing
  relies on it: all unread messages are fetched, five at a time, and ordered here by
  `internalDate`. `after:` with seconds is documented.
- A mailbox that can't be read, or one of whose messages can't, keeps its place and its ids. The
  other mailbox goes on. The job counts as failed and is tried again, and he is told once that
  mailbox has been behind for more than a day and a half. A message deleted since is passed over.
- A mailbox with no saved sign-in also keeps its place, and he is told once. It does not fail the
  job, since it can't come back before a restart. Before, it was skipped and its mail passed by.
- An unexpected database error stops the scan and undoes all of it. `createBill` used to answer
  every error as "already recorded"; now only the unique index means that. "Skip this cycle" uses
  it too, so there the skip and the next cycle are now saved together or not at all.
- Mail with no verdict, one still open after its text was read, or a bill of his with no due date
  or biller is named to him. Nothing is tracked for it.
- When scans have not finished for more than a day and a half, a failing one tells him, at most
  once a day.

Limits: a mailbox reconnected after a long time is read oldest first, so its backlog holds up new
mail in both. More than 80 matching emails a day, every day, would leave the scan further and further
behind. Production has about 25 a day. `more_waiting` in the log shows it.

## Duplicates

A scan never drops a bill of his without saying so. For a bill with the same biller, due date and
currency as one on record:

| Amounts | What happens |
|---|---|
| Both known and different | A new bill. Its card names the other one and says to ignore the wrong one |
| On record without an amount, now known, still upcoming | The bill is updated, and he is told |
| The same, or either unknown otherwise | Nothing is added, and the email is named to him with the bill it matches |

- The last row also covers paid and ignored bills, and mail in the same thread under another biller
  name. Reminder mails for one bill look exactly like this, so they are not made into new bills.
- Different amounts used to be dropped in `trackPayableBill` with only a log line. That is fixed
  there, so a bill he asks for in chat gets the same treatment.
- Two bills equal in biller, due date, amount and currency can't both be stored: the table has a
  unique index on those. The second is named to him.
- Skipping a cycle records the next one with the same amount. If the real bill differs, he now gets
  both, with the note on the card, where before the real amount was dropped.

## Messages

- Bills, their reminders, the new position and the messages about them are saved in one
  transaction. A scan that stops part-way leaves nothing behind and is done again.
- The messages then go out through `postScheduledNotice`, the claim reminders already use. One that
  never reached Telegram, or was rate limited, waits in `bill_scan_notices`. One that Telegram
  confirmed, refused, or may have received is not sent again.
- While one waits, the job counts as failed and is retried in its usual window, then by the next
  day's scan. Mail already read is not classified again.
- Before, a card that failed to send was lost: the bill was on record, so the retry kept quiet.

Limit: a card whose delivery is in doubt is not repeated, by the same rule as every notice. The
bill and its reminders are still there.

## Catch-up, proposed

Not run. Each step needs his go-ahead.

1. Deploy. From then on a missed scan is caught up without any step.
2. Dry run, on the phone, from the release folder. `<start>` is when the last good scan started:

   `AADI_DATA_DIR="$HOME/aadi/shared" AADI_DB_PATH=:memory: node_modules/.bin/tsx --env-file="$HOME/aadi/shared/.env" scripts/run-bill-scan.ts <start>`

   (`npm run bill-scan:manual -- <start>` in a checkout that holds its own `.env`. The phone
   command has not been tried.) It reads real mail and makes the scan's usual model calls, but uses an in-memory database and
   prints its messages instead of sending them. It does not know the bills on record, so it can show
   one that the real scan would skip. It covers the first 80 messages.
3. Back up the database, then set `bill_scan_from:personal` and `bill_scan_from:work` to `<start>`.
   Best done before the first new scan. Later also works, but mail read in between may then be
   read again; bills already recorded from it are named to him, not added twice.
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
