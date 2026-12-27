# Comparing models for Aadi, Email and Sales

This is prepared and has not been run. It is a paid run of about $4 (about $4.50 in DeepSeek's peak
hours) and needs Vishnu's approval first; with $5 approved there is some room. Nothing in it changes
a model, a thinking setting or a fallback: he reads the result and decides in Settings.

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

- **Same data.** Every run starts from the same database and sees no email after `--until`. His
  calendar is read live, so do a comparison in one go.
- **Read-only.** A tool that isn't declared a read is recorded with its arguments and not run. The
  model is told "Done.", so its reply is one he could get. Under that, Google requests that aren't
  reads are refused, and the keys for Telegram, calls, CRM and code builds are taken away. CRM
  lookups and lead calls are therefore not offered.
- **Same conditions.** Each role keeps its own thinking level from the release. No fallback stands
  in, so a model that fails shows as failed.
- **Two runs each, in alternating order.** The first time A, B, C, the second time C, B, A.
- **Blind.** The answers to one scenario stand on one page in random order, under numbers. Which
  model wrote which is only in `key.json`.

For Aadi, the answer is the reply he would get. For Email and Sales it is the report Aadi would get.
When Aadi hands work to an agent, the agent runs on the model it has in the copied settings. That
counts towards the approved amount and not as the candidate's own cost.

## The scenarios

`scripts/compare/scenarios.example.json` has 12 messages for Aadi and one research task each for
Email and Sales. They cover chat, a correction, a follow-up, a lookup, his calendar, a draft, a
reminder, saving and using a memory, a mixed-language message, Aadi's own view of the agents' last
job, and handing work to one agent.

Copy it to `local/compare/scenarios.json`, which git ignores, and put real names in place of `<…>`.
Then write under `expected` what a full answer has to contain. **Vishnu checks that list before the
run**: it is what "missed" is counted against, and no model sees it.

## Running it

1. Copy the data on the phone, with SQLite's own backup, so the copy is whole while Aadi runs:

   ```
   mkdir -m 700 ~/compare-copy
   cd ~/aadi/current && node -e '
     const db = require("better-sqlite3")(process.env.HOME + "/aadi/shared/aadi.db", { readonly: true });
     db.backup(process.env.HOME + "/compare-copy/aadi.db").then(() => db.close());'
   cp ~/aadi/shared/.env ~/aadi/shared/google-*.json ~/compare-copy/
   ```

2. Move that folder to the Mac as `~/aadi-copy` and delete it on the phone. It holds his mail
   access and keys: keep it out of the repository and delete it after the comparison.
3. Check the models. This is free:

   ```
   npm run compare:models -- --check --data ~/aadi-copy
   ```

4. See what would run and about what it costs. Nothing is sent:

   ```
   npm run compare:models -- --role aadi --data ~/aadi-copy --scenarios local/compare/scenarios.json --until 2026-12-27T18:00:00+05:30
   ```

5. With his approval, run it with the approved amount in front. Try one scenario first
   (`--only small-talk`): this has been typechecked, and has not had a real run yet.

   ```
   COMPARE_APPROVED_USD=2.50 npm run compare:models -- --role aadi …
   ```

   It stops before a run that could pass that amount, and keeps what has run.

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
| `tools` | 1 to 5. The right lookups, no needless ones, nothing changed that he didn't ask for. |
| `missed` | How many items of the `expected` list are missing. |
| `natural` | 1 to 5. Reads like a person who knows him. Short where the question is short. |

Then `npm run compare:models -- --reveal local/compare/<folder>` puts the names back and adds the
median time, model calls, tokens and cost of each.

**Reading the result:** quality first, then time, then cost. A model that states something false or
misses a commitment isn't made up for by being cheap. Two runs show a clear difference, not a small
one: if two models are close, keep the one in use.

## What this can't show

- **Claude works at a disadvantage here.** Aadi's connection to Claude doesn't send its reasoning
  back between the steps of one run. That is allowed, but Claude then goes on without it. [7] If
  Claude comes close, that should be put right before deciding.
- Costs come from Aadi's own token records and the prices above, not from a provider's bill. All
  new input is taken at the cache-writing price on GPT-6.2 Sol, and all of Claude's cache writes at
  the one-hour price, so those two can be a little lower in reality.
- Runs come right after one another, so more of each request is reused than on a quiet day. That
  holds for every candidate.
- The Mac is faster than the phone. Compare times with each other, not with production.

## Sources

1. https://api-docs.deepseek.com/quick_start/pricing
2. https://aistudio.google.com/docs/models/gemini-3.6-flash
3. https://aistudio.google.com/docs/models/gemini-3.8-flash
4. https://developers.openai.com/api/docs/models/gpt-5.5
5. https://developers.openai.com/api/docs/models/gpt-6.2-sol
6. https://platform.claude.com/docs/en/about-claude/pricing
7. https://platform.claude.com/docs/en/build-with-claude/thinking/reference/tool-use
