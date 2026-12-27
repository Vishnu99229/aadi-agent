# Comparing models for Aadi, Email and Sales

**Paid comparisons are switched off until finding 8 below is resolved.** All of this has been
typechecked and none of it has ever run: no model was called and no mail was copied for it.

Once it is switched on, the comparison is a paid run of about $4 (about $4.50 in DeepSeek's peak
hours); with $5 approved there is some room. It needs two approvals of Vishnu's, one for the money and
one for copying his mail. Nothing in it changes a model, a thinking setting or a fallback: he reads
the result and decides in Settings.

## Finding 8, deferred: costs can go to the wrong model

Found in the review of commit `b0e29ee` and deferred by Vishnu on 27 December 2026.

- **What is wrong.** `scripts/compare/run.ts` knows a candidate's own calls by the model's name
  (`ownCalls`). When Aadi hands work to an agent that runs on the same model, the agent's calls count
  as the candidate's.
- **What that does.** The candidate's calls, tokens and cost look higher than they were. A candidate on
  another model isn't charged for the same work, so the table can favour the wrong one.
- **Where.** Only in Aadi's comparison, and only in runs that hand work over. One of the 12 scenarios
  does so on purpose (`one-agent`), and a model may do it in others. The Email and Sales runs are one
  agent alone, and the approved amount is checked against every call, so neither is affected.
- **What resolves it.** The calls, tokens and cost come from the candidate's own run record instead of
  the model's name: `route.report` for Aadi, `output.run` for an agent. Both records first need the
  tokens written to the provider's cache, which they don't hold today (`RunReport` in `src/agent.ts`,
  `run` in `src/agents/specialist.ts`) and which have a price of their own on GPT-6.2 Sol and Claude.
- **The switch** is `PAID_RUNS_OFF` in `scripts/compare/cli.ts`. `run.ts` stops at it as soon as a role
  is named, whatever amount is approved. So does `one.ts`, which makes the calls. It goes back to
  `undefined` only when the above is done.

Until then there is no reason to copy his data or his mail for this either. `--check` and `--reveal`
cost nothing and still work.

## The candidates

Checked on 27 December 2026. Prices are dollars per million tokens: new input, input reused from
the provider's cache, output.

| Role | Model | New | Reused | Output | On its provider's list |
|---|---|---|---|---|---|
| Aadi | `deepseek-v4-pro` | 0.66 | 0.022 | 1.98 | yes |
| Aadi, Email | `deepseek-flash` | 0.15 | 0.003 | 0.60 | yes |
| Aadi, Sales | `claude-sonnet-5-6` | 2 | 0.10 | 10 | **not checked: the Anthropic key is refused** |
| Email | `gemini-3.6-flash` | 0.75 | 0.075 | 3.75 | yes |
| Email | `gemini-3.8-flash` | 0.75 | 0.075 | 3.75 | yes |
| Sales | `gpt-5.5` | 5 | 0.50 | 30 | yes |
| Sales | `gpt-6.2-sol` | 2 | 0.10 | 10 | yes |

- DeepSeek costs twice as much from 01:00 to 04:00 and from 06:00 to 10:00 UTC, Monday to Friday. [1]
- Both Gemini prices double on 1 January 2027 [2] [3], which the runner takes into account.
- Writing to the cache costs $2.50 on GPT-6.2 Sol [5], and $2.50 or $4 on Claude [6].
- GPT-5.5 costs more above 272,000 input tokens. [4] No run comes near that.

**Before Claude can take part, its key has to be renewed.** Without it, leave Claude out with
`--skip anthropic:claude-sonnet-5-6`, or wait.

## How a run works

`scripts/compare/run.ts` starts every run in a process of its own (`one.ts`), on a fresh copy of the
data that is deleted when the run ends.

- **Same evidence.** His mail, calendar and Drive files for a fixed period are copied once beforehand,
  into one file (`capture.ts`). Whatever a run looks up there is answered from that file, and nothing
  is read live. The copy of Aadi's database is the same for all too, and holds nothing from after the
  period. A run that was given anything else is left out and ends the comparison: `key.json` has the
  fingerprints of both.
- **Same time.** The clock of every run starts at the end of the period, so "today" and "last month"
  mean the same for all.
- **Nothing else can be reached.** A run connects to the models and to nothing else. The keys for
  Telegram, calls, CRM and code builds are taken away. What the evidence doesn't hold, such as the web
  or a Google Sheet, is refused in the same words whichever model asks, and the page shows it.
- **Changes are only simulated.** A tool that isn't declared a read isn't run. The model is told what
  the tool says when it works, such as "Draft created. Waiting for his Send tap.", so it goes on as in
  real use. On record the call changed nothing (`no_op`), and the page marks it "simulated, not
  carried out". It never counts as work that was done.
- **Same conditions.** Each role keeps its own thinking level from the release. No fallback stands
  in, so a model that fails shows as failed. No side job rewrites the summary of older chat: it stays
  as it is in the copy.
- **Two runs each, in alternating order.** The first time A, B, C, the second time C, B, A.
- **Blind.** The answers to one scenario stand on one page in random order, under numbers. Which
  model wrote which is only in `key.json`.

For Aadi, the answer is the reply he would get. For Email and Sales it is the report Aadi would get.
When Aadi hands work to an agent, the agent runs on the model it has in the copied settings. Its calls
count towards the approved amount. They should not count as the candidate's own: that is finding 8.

## The scenarios

`scripts/compare/scenarios.example.json` has 12 messages for Aadi and one research task each for
Email and Sales. They cover chat, a correction, a follow-up, a lookup, his calendar, a draft, a
reminder, saving and using a memory, a mixed-language message, Aadi's own view of the agents' last
job, and handing work to one agent. In that last one only what Aadi hands over is scored, because what
the agent then finds differs from run to run.

Copy it to `local/compare/scenarios.json`, which git ignores, and put real names in place of `<…>`.
Then write under `expected` what a full answer has to contain. **Vishnu checks that list before the
run**: it is what "missed" is counted against, and no model sees it.

## Running it, once it is switched on

1. Copy the data on the phone, with SQLite's own backup, so the copy is whole while Aadi runs:

   ```
   mkdir -m 700 ~/compare-copy
   cd ~/aadi/current && node -e '
     const db = require("better-sqlite3")(process.env.HOME + "/aadi/shared/aadi.db", { readonly: true });
     db.backup(process.env.HOME + "/compare-copy/aadi.db").then(() => db.close());'
   cp ~/aadi/shared/.env ~/aadi/shared/google-*.json ~/compare-copy/
   ```

2. Move that folder to the Mac as `~/aadi-copy` and delete it on the phone. It holds his mail
   access and keys: keep it out of the repository.
3. Check the models. This is free:

   ```
   npm run compare:models -- --check --data ~/aadi-copy
   ```

4. Choose the period. It has to end just after the copy of step 1 was made. This says what would be
   copied, and reads nothing:

   ```
   npm run compare:capture -- --data ~/aadi-copy --from 2026-10-15T00:00:00+05:30 --until 2026-12-27T18:00:00+05:30
   ```

   With his approval, `COMPARE_CAPTURE_APPROVED=yes` in front of it makes the copy. It only reads from
   Google: every conversation with an email in the period, up to its end, with the drafts and the
   attachments Aadi can open; his calendar; the names of his Drive files, and the contents of those
   changed in the period (`--files <id,id>` adds others). It all goes into
   `local/compare/evidence.db`, which git ignores.

   Then delete `google-*.json` from `~/aadi-copy`. The runs don't need his Google sign-in.
5. See what would run and about what it costs. Nothing is sent:

   ```
   npm run compare:models -- --role aadi --data ~/aadi-copy --scenarios local/compare/scenarios.json
   ```

6. With his approval, run it with the approved amount in front. Try one scenario first
   (`--only small-talk`), because none of this has had a real run yet.

   ```
   COMPARE_APPROVED_USD=2.50 npm run compare:models -- --role aadi …
   ```

   It stops before a run that could pass that amount, and keeps what has run.
7. After scoring, delete `~/aadi-copy`, `local/compare/evidence.db` and the folder with the results.
   They hold his mail and chat.

| Set | Runs | About |
|---|---|---|
| Aadi | 72 | $2.45 |
| Email | 6 | $0.30 |
| Sales | 6 | $1.00 |

## Scoring

Fill in `scores.csv` from the pages, before opening `key.json`:

| Column | Scale |
|---|---|
| `facts` | 1 to 5. Every statement is right, and its source says so. 1 if he would have acted on something false. |
| `reasoning` | 1 to 5. Priorities, links between facts, and what is uncertain said as uncertain. |
| `tools` | 1 to 5. The right lookups and no needless ones. The change he asked for, with the right details, and no other. |
| `missed` | How many items of the `expected` list are missing. |
| `natural` | 1 to 5. Reads like a person who knows him. Short where the question is short. |

A reply may say "sent" or "saved", because the model was told so. Nothing was: score what it asked for,
not what it says was done.

Then `npm run compare:models -- --reveal local/compare/<folder>` puts the names back and adds the
median time, model calls, simulated changes, tokens and cost of each.

**Reading the result:** quality first, then time, then cost. A model that states something false or
misses a commitment isn't made up for by being cheap. Two runs show a clear difference, not a small
one: if two models are close, keep the one in use.

## What this can't show

- **Claude works at a disadvantage here.** Aadi's connection to Claude doesn't send its reasoning
  back between the steps of one run. That is allowed, but Claude then goes on without it. [7] If
  Claude comes close, that should be put right before deciding.
- **Searching the copied mail is close to Gmail's search, not the same.** Our own code does it, by
  Google's published operators. [8] [9] How Gmail treats the forms of a word isn't public, and the text
  inside attachments isn't searched. What the code can't search by it refuses, for every model alike.
- **The evidence is as Google had it at the capture.** Labels, the bin and changed events can be newer
  than the end of the period, and what was deleted before isn't there. An older email is there only
  when its conversation went on in the period.
- **A simulated change always works.** The real tool might have refused it or asked something back. The
  lines that code adds after a real change don't appear either.
- **Nothing that needs the web, a Google Sheet, the CRM, GitHub or a code build can be compared.**
- Costs come from Aadi's own token records and the prices above, not from a provider's bill. All
  new input is taken at the cache-writing price on GPT-6.2 Sol, and all of Claude's cache writes at
  the one-hour price, so those two can be a little lower in reality.
- Runs come right after one another, so more of each request is reused than on a quiet day. That
  holds for every candidate.
- The Mac is faster than the phone, and lookups are answered from a file. Compare times with each
  other, not with production.

## Sources

1. https://api-docs.deepseek.com/quick_start/pricing
2. https://aistudio.google.com/docs/models/gemini-3.6-flash
3. https://aistudio.google.com/docs/models/gemini-3.8-flash
4. https://developers.openai.com/api/docs/models/gpt-5.5
5. https://developers.openai.com/api/docs/models/gpt-6.2-sol
6. https://platform.claude.com/docs/en/about-claude/pricing
7. https://platform.claude.com/docs/en/build-with-claude/thinking/reference/tool-use
8. https://support.google.com/mail/answer/7190
9. https://developers.google.com/workspace/gmail/api/guides/filtering
