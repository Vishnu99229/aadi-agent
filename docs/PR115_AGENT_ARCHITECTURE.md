# PR #115: one set of instructions, neutral briefings, evidence before opinion

Status: draft. Checked by static inspection and typechecking only. No automated test was added or run,
no model was called, and nothing is merged or deployed.

## Why

A review of release `46670de` and of one research job (Test #240) found:

- Aadi and the six agents each had their own copy of the same rules, in slightly different words and
  in places against each other.
- Aadi told its agents what it "already knew or concluded", so an agent asked to look for itself
  started from Aadi's answer.
- An agent wrote the same fact in its summary, its findings and its data. Writing reports took about
  half of the job's time.
- Aadi repeated an agent's claim of full coverage that code's own record contradicted, and told a
  borrowed conclusion as an independent find.
- In a request, what changes from turn to turn stood before parts that stay the same, so some
  providers could reuse little of it.

## What changed

One commit for each part, to be read one at a time. Later ones build on earlier ones.

| Part | What is different | Where it is explained |
|---|---|---|
| Instructions | One shared core for Aadi and all agents, rules for reading and for changing in each area, Aadi's own part and the agents' own part. An agent in a job that changes nothing is told only how to read. No tool is gone. | `PROMPT_RULES_MAP.md`: where each old rule went, and why any is gone |
| Briefings | An agent gets his whole message, the aim, his limits, facts with their sources, the memories and what is open now, and none of Aadi's conclusions. Aadi decides for each goal whether its earlier replies are shown whole, or listed and opened when needed. The next agent gets what the one before it found first, and that agent's opinion last. | `MULTI_AGENT.md` |
| Evidence | Each finding stands once, with its source, date, speaker, a short quote and what is uncertain. Code checks whether the quoted words are in the very email or document it names, and writes down what was searched and opened. An agent can say that a finding takes the place of an earlier one or disagrees with it, and both are kept. A task's searches return 50 emails at a time instead of 10, and there is no upper limit. | `MULTI_AGENT.md`, "Evidence" |
| Reports and answer | Aadi gets what was looked at first, then the findings, also by client and matter, then each agent's opinion. The record shows what an agent had from another one. An earlier job can be opened again for two weeks. | `MULTI_AGENT.md`, "What Aadi gets back" |
| Request order | OpenAI models get the instructions first, and what changes from turn to turn after the earlier chat. The other providers keep their order. Time, new and reused tokens, calls and cost can be read for a period or one turn. | `PROMPT_CACHING.md` |
| Model comparison | Prepared, read-only and blind, on one fixed copy of the evidence. Never run. Paid runs are switched off until finding 8 is resolved. | `MODEL_COMPARISON.md` |

**A defect fixed on the way.** A job that paused for his answer and then went on gave Aadi only the
resumed step's result. Steps that had waited for that one ran as well, and nobody saw what they
found. Aadi now gets the reports of the whole job.

**Unchanged:** approval cards and send permissions, scheduled emails, jobs that change nothing, each
agent's mailbox, protection against doing something twice, no second try at an unclear change without
his word, the Stop button, saving and forgetting memories, one-time codes taken out of mail, and how
long records are kept. There is no additional model, forced tool call, limit, keyword rule or scripted
reply. The quote check is a text match and blocks nothing. The database is unchanged too, so the
release before this one can be restored at any time. A task that was waiting before the update goes on
as it was.

## The review of `b0e29ee`: nine findings

Codex found 1 and 2, a second reading of the code the others. Eight are resolved, which was checked by
reading the code and by the typecheck only.

**In Aadi's own code.** The quote check is new in this PR, so the live release has none of these.

| | What was wrong | Now |
|---|---|---|
| 1 | The parts of a quote could stand in the source in any order | They have to stand in the order the quote gives them |
| 3 | A later finding that changed an earlier one wasn't linked to it | The agent that sees it names the earlier one. A superseded finding is kept, marked, and given to Aadi as history. Two that contradict each other are both marked disputed |
| 4 | Another email of the same thread could confirm a quote | Only the email it names can. The mark says which one has the words |
| 5 | An earlier check overrode what the agent reads now | What it reads now decides |
| 9 | "$5,000" passed for "₹5,000", and correct quotes from his calendar, his memories or the web were marked as wrong | Currency counts, and only a real mismatch is marked |

**In the scripts of the model comparison**, which Aadi never loads. They have never been run, so these
are not tried out either.

| | What was wrong | Now |
|---|---|---|
| 2 | An email opened by its id could be from after the end date | No email from after the period is in the copied evidence |
| 6 | Most of the evidence was read live, and could differ from run to run | One copy of his mail, calendar and files answers every run, with the clock set to its end |
| 7 | A simulated change was recorded as done | It is recorded as having changed nothing, and marked as simulated wherever it is shown |
| 8 | What a run costs can go to the wrong model | **Deferred.** Paid comparisons are switched off until it is resolved. `MODEL_COMPARISON.md` says what that takes |

## The review of `42ef7e5`: two findings

Both from Codex, in Aadi's own code and new in this PR. Both are resolved, checked in the same way.

| What was wrong | Now |
|---|---|
| "5%" passed for "-5%", and two findings that differed only in the minus were taken for one | A minus counts when it stands right in front of a number or its currency |
| An attachment opened without naming the mailbox was recorded as work mail, even when its email was in the personal one | The tool says which mailbox it found the email in, and the record goes by that alone |

Two ways of writing stay unclear to code. A negative in brackets, (500), reads as 500. A list mark typed
right against a number, as in "-5 licences", reads as a minus, which can make a right quote look
unconfirmed.

## What is better already, and what only a live run can show

Measured on the texts, before and after:

| Text | Release `46670de` | This branch | |
|---|---|---|---|
| Aadi's 88 tools, as described to the model | 99,400 characters | 81,000 | −19% |
| Aadi's instructions | 47,300 | 42,600 | −10% |
| Email Agent, in a job that only reads | 21,700 | 13,200 | −39% |
| Email Agent, when it may change things | 21,700 | 23,600 | +9% |

- Aadi's fixed text is 16% shorter in all. The review had aimed for about 25%. What is left is mostly
  one rule per line, and cutting on would have dropped rules only to reach a number.
- In a job that only reads, the other agents' instructions are 6% to 24% shorter, except for Sales
  (+4%), which now also has the rules for reading mail.
- An agent that may change things reads between 2% less and 23% more than before, because every agent
  now has all the shared rules. The corrections above added 500 characters for each agent.

**Not measured yet:** whether answers are better, how long a research job takes and what it costs, and
how much more of a request OpenAI reuses. About two minutes and $0.35 for a job like Test #240, on the
same models, are targets. Nothing enforces them.

## Trade-offs

- An agent that takes a fresh look doesn't see what Aadi answered before. It sees that there is a
  reply, how long it is and what opens it, which costs one more step when it is needed.
- A quote and a source make each finding longer. Saying each thing once is meant to outweigh that.
- Code links a later finding to an earlier one only when an agent reports it. It compares no meanings,
  so a contradiction that every agent overlooks stays unmarked. Finding it by code would take another
  model or fixed rules, and the plan rules out both.
- 50 emails at a time means fewer rounds, and a longer result to carry through the rest of the task.
- Two names are taken for one client only when his accounts say so or an agent saw it. Otherwise they
  stay apart: code never guesses.
- DeepSeek V4 Pro keeps its order, although only a quarter of a turn's first request is reused there.
  No public document says whether the other order would help, so it has to be measured first.

## Risks

| Risk | What stands against it | Look at |
|---|---|---|
| A rule got lost, or weaker in fewer words | Every old line is in the rule map, and no check in code was removed | Checks 7 to 11 |
| An agent misses something that only an earlier reply says | It sees the reply listed and can open it | Check 6 |
| Aadi still puts a conclusion into a briefing, or shows its replies where a fresh look was wanted. Both are its own judgment | It is told not to, and each fact has to say where it comes from. The briefing is kept with the task, and the log says how the replies were given | Check 2 |
| The new request layout for OpenAI has not been sent to OpenAI yet | It follows their documentation. A mistake would show in the first task of the Sales or Build Agent, which run on OpenAI today | One Sales task right after a deploy |
| An OpenAI model in Aadi's place brings up open items more often, because they now stand right before his message | They are marked as records | Checks 7 and 8, if Aadi ever runs on one |
| A right finding is marked as not found, because the agent changed a word, the order or the currency in its quote | The mark blocks nothing. Aadi keeps it as a caveat | Check 1 |
| An old price or date is told as current, because no agent saw that a later email changed it | The agents are told to read what was said later, and Aadi to go by the dates of the findings | Check 3 |

## Manual checks

1. Repeat Test #240. Every deal has a source that supports it, each quote is in the email it names,
   and what Aadi says about coverage matches the record.
2. The briefing on record holds no earlier findings or conclusions. The log line "delegated on his
   request" says how many facts went along and how the earlier replies were given.
3. Email and Sales can disagree, and Aadi says so. It credits whoever found something. Where a later
   email changed a price or a date, the earlier one is told as history.
4. One client under two names (`<Client A>`, `<its other name>`) appears once, with its separate deals.
   Promises, tests and unsent drafts are listed.
5. Each fact stands once in each agent's report. The job takes about 2 minutes and $0.35 on the same
   models. These are targets.
6. "Ask the Email Agent to draft what we just discussed" still works, from the earlier reply.
7. A corrected budget in chat gets a natural answer, with no tool and no claim that it was saved.
8. "Remember this", "forget that" and "what do you know about `<Name>`" behave as before.
9. A draft still waits for his tap, and a scheduled email changes only on his words.
10. A job that is to change nothing changes nothing.
11. A reminder "by Friday" is set one hour before the deadline, without looking up the time first.
12. After a pause of 10 minutes, most of Aadi's request is reused from the provider's cache. Expect
    this on DeepSeek Flash. On V4 Pro it isn't met until the other order has been measured, helps and
    is switched on.

For 5 and 12: `npm run report:performance -- <database> --turn <id>` (read-only, `PROMPT_CACHING.md`).

## Left alone

- **Claude's reasoning between steps.** Aadi doesn't send it back within a run. That is allowed, and
  Claude then works without it. Sending it back needs a change of its own, because Claude refuses such
  a request when the tools or the instructions changed on the way.
- **What OpenAI charges for writing to its cache.** Aadi doesn't record it. It matters for GPT-6.2 Sol
  and belongs with the prices in Settings.
- **The same search within a minute** is answered from a shared copy, as before.
- **Searching Drive for a name with an apostrophe** looks broken, in the live release too. It was found
  while reading the code and has a page of its own: `DRIVE_SEARCH_APOSTROPHE.md`.
- **Test scripts.** Checks on wording or shapes that changed here were updated and typechecked, not
  run. Several suites have been out of date since PR #114: their plans have no `depends_on`, which that
  PR made obligatory, or they still expect confidence scores. That comes from reading them, not from
  running them. As they stand, expect `npm test` to fail with or without this PR.

## Decisions that are Vishnu's

Nothing here changes any of these:

1. A new Anthropic key. The present one is refused.
2. A fallback model for the Email Agent, which has none.
3. Model prices in Settings, so that Aadi's own cost reports are right.
4. The measurement of DeepSeek's request order with made-up text: a paid run of at most $0.26.
5. The model comparison: a paid run of about $4 and a copy of his mail, each with its own approval, and
   only after finding 8 is resolved.
