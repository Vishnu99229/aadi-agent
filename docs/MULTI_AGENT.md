# Aadi's agents

Aadi is one process with one user-facing assistant and six specialist agents.
Aadi reads Vishnu's message, does the work with its own tools, holds his approval,
and writes the reply. The specialists work only when he asks for them. Each owns one domain: its tools, its prompt and its
coded workflows. Every agent, Aadi included, thinks with its own configured
model, which is a setting of the agent and not its identity. Agents talk
through one typed task interface, in-process today and over A2A (Agent2Agent
1.0, HTTP+JSON with SSE) for agents that run elsewhere.

```
Vishnu -> Aadi orchestrator
       -> Aadi's own model and tools -> Aadi's reply
       -> only when he asks for the agents: Aadi's plan of steps for them
          -> each agent's own model (primary, then fallback), prompt and tools, working on its own
          -> results back to Aadi -> Aadi's reply
```

```mermaid
flowchart TD
  V[Vishnu on Telegram] --> B[bot.ts: owner lock, commands, cards]
  B --> O[Aadi orchestrator<br/>src/agents/orchestrator.ts]
  O --> A[Aadi's model loop, every turn]
  A -->|he asked for the agents: delegate_tasks| E[Workflow engine<br/>src/agents/engine.ts]
  A --> D[Dispatcher<br/>allowlist, owner, authorization, duplicate guard, record]
  E --> H{AgentHandle}
  H --> L[Local specialists<br/>email, calendar, sales, knowledge, operations, build]
  H --> X[RemoteA2AAgent<br/>@a2a-js/sdk client]
  L --> D
  D --> T[Tool handlers and the existing gated senders<br/>src/tools, src/security]
  E <--> DB[(SQLite: agent_* tables)]
  X -->|HTTP+JSON, bearer, allowlisted URL| RA[Remote agent]
  P[Other agent] -->|HTTP+JSON, bearer, 127.0.0.1| SV[A2A server<br/>read skills only] --> E
```

## Who owns what

Every tool has exactly one owner (`scripts/test-agent-routing.ts` checks this).
The tool code in `src/tools/` did not move; ownership is declared in
`src/agents/specialists/*.ts`.

| Agent | Tools it owns | Coded workflows |
| --- | --- | --- |
| Aadi | get_current_time, react_to_message, resolve_contact (shared with Email, Calendar and Sales) | routing, delegation, authorization, the reply |
| Email | search_emails, read_email, read_draft, draft_reply, draft_new_email, update_draft, draft_mom, resend_draft_card, confirm_send_pending_draft, discard_pending_draft, send_email, cancel_scheduled_send, start_sequence, change_sequence, stop_sequence, set_sequence_timezone | outbox, check_reply, prepare_followups |
| Calendar | list_events, propose_calendar_event, create_event, create_meeting, book_meeting, move_event, delete_calendar_event, add_calendar_attendee | next_meeting, check_conflicts, book_confirmed_meeting |
| Sales | account_status, list_accounts, add_account, update_account, remove_account, list_sales_facts, add_sales_fact, remove_sales_fact, find_crm_leads (only with CRM_LEADS_ENABLED), request_lead_call and lead_call_status (only with VOICE_CALLS_ENABLED as well) | pipeline, accounts_needing_followup |
| Knowledge | read_document, list_documents, read_attachment, list_attachments, read_drive_file, search_drive, read_sheet, search_qa_bank, learn_qa_bank, web_search, latest_release, search_memories, list_memories, remember, update_memory, forget_memory, search_history, search_notes | extract_bill |
| Operations | list_tasks, add_task, complete_task, delete_task, list_reminders, set_reminder, cancel_reminder, list_dates, list_upcoming_dates, add_date, remove_date, list_bills, mark_bill_paid, ignore_bill | track_bill_with_reminder |
| Build | get_build, list_recent_builds, get_build_checks, get_repo_state, prepare_build (Aadi has them too, like every other tool) | request_build, list_builds, build_status |

Each agent publishes three kinds of capability:

- **tool**: one of its tools, run by code. No model call.
- **workflow**: coded steps over its tools (for example `check_reply`). At most one small extraction call.
- **goal**: its own model loop with only its tools and its own prompt, on its own model. All six specialists have one. `src/prompts.ts` puts the prompt together from what everybody reads (`core.md`), what every agent reads (`agents/_role.md`), its area (`areas/`) and its own file (`docs/PROMPT_RULES_MAP.md`).

Sales decides who to follow up and why; the Email Agent does every send, draft
and sequence. Operations owns reminders. There is no second follow-up engine.

### Sending mail

The four places that call Gmail's send are unchanged and are still the only
ones, pinned by `npm run test:security`:

| Path | File | Approval |
| --- | --- | --- |
| Draft card (Send / Edit / Discard) | `src/approvals.ts` | a tap, or `send_immediately` on Vishnu's own turn |
| send_email | `src/security/command_send.ts` | Vishnu's own turn, `SEND_ON_COMMAND_ENABLED` |
| Sequence steps | `src/security/sequence_send.ts` | the Start tap on the sequence |
| Scheduling templates | `src/security/auto_book.ts` | the three fixed templates |

They were not merged into one function. Each has its own claim-before-send
order and its own static checks, and the workspace rules name these files.
What is unified is the way in: every email tool belongs to the Email Agent and
runs through the dispatcher, and `/outbox` shows scheduled sends and sequences
together.

## Agent models

Every agent has a primary model, a fallback (one model, an ordered chain, or
Auto) and a reasoning tier (light, standard, deep). One resolver,
`resolveAgentModel` in `src/models/agent_models.ts`, answers "which model does
this agent reason with now", and every reasoning path asks it:

| Path | Model |
| --- | --- |
| Aadi's own turn, a forwarded message | Aadi's |
| A delegated goal, its resume after a question, a goal after its dependencies | that specialist's |
| A direct answer, a coded workflow, a tool run as a task | none: no model is called |

A goal's `complexity` replaces the agent's tier for that run: it sets the
reasoning effort, and on Auto it also picks a lighter or stronger model. It
never moves the goal to another agent's model. Briefs, documents, meeting
briefs, draft writing, background scans and vision keep their system models
(`/settings -> Advanced models`): those are implementation models, not agents.

**Registry** (`src/models/registry.ts`). One table of models: provider, model
id, display name, tools, structured output, vision, reasoning, context size
and cost rates. Each entry is a slot (`openai:strong`) whose exact id comes from
`.env`, so a provider renaming a model is an `.env` change and a choice saved
in Telegram survives it. `MODELS_EXTRA` adds models without code. A model is
available when its provider's key is in `.env`; keys are never stored in
SQLite. `npm run live:models` checks every id against the providers' own lists.

**Providers** (`src/llm.ts`, `src/models/openai_responses.ts`).

| Provider | Adapter |
| --- | --- |
| OpenAI | Responses API, stateless; instructions as a developer message, encrypted reasoning items go back within a turn |
| Claude | Messages API (the existing adapter, with prompt caching) |
| Gemini | OpenAI-compatible endpoint (thought signatures carried) |
| DeepSeek | OpenAI-compatible; thinking only on the `deepseek:reasoner` slot |
| Kimi | OpenAI-compatible through the same loop as Gemini and DeepSeek; no forced tool_choice |

How each request is ordered so that its provider can reuse most of it, and what
that is measured to be: `docs/PROMPT_CACHING.md`.

**Fallback.** Models are tried in the agent's order. A missing key skips one
without a call; a credit or auth failure pauses that provider for every agent.
After 15 minutes, or a restart, one real request tries it again; an answer ends
the pause at once, another refusal starts it anew (`src/llm_fallback.ts`). While
it lasts, Aadi's turn holds which provider refuses and which agents that
affects, as data, for Aadi to mention once in its own words. If a provider fails after a tool already ran, the fallback model
is handed the same history, and an identical tool call is answered from the
first result, never run again (`suppressRepeat` in the dispatcher). A message
with an image or PDF skips models that can't read it. When neither of an agent's
models can run, no other model stands in for it.

**Auto** picks from available models that can do the run, by tier (light: a
fast class, deep: the strongest), then by cost. Auto's fallback prefers another
provider. Auto changes the model only: never tools, prompt or permissions.

**Defaults for the first 7-day experiment** (configurable with `AGENT_MODELS`,
and overridden by Telegram):

| Agent | Primary | Fallback | Tier |
| --- | --- | --- | --- |
| Aadi Orchestrator | openai:strong | gemini:flash | light |
| Email | openai:fast | gemini:flash | light |
| Calendar | gemini:flash | openai:fast | light |
| Sales | anthropic:sonnet | openai:strong | standard |
| Knowledge | kimi:main | gemini:flash | standard |
| Operations | deepseek:flash | openai:fast | light |
| Build | openai:strong | anthropic:sonnet | standard |

**Settings.** `/settings -> Agent models` lists the seven agents with primary,
fallback and tier; each has Primary model, Fallback model, Auto and Reasoning
tier. Primary and Fallback pick a provider, then show only that provider's
available models. Choices are saved in SQLite and survive a restart.
Comparing models for a role on a copy of the data, read-only and blind:
`docs/MODEL_COMPARISON.md`. Its paid runs are switched off for now.

## Efficiency

The aim is the fewest model calls, the least context and the least repeated
work for a fast, correct answer. Deterministic code goes first wherever it can
do the job reliably.

**Typed messages** (`src/agents/protocol.ts`). The engine hands each agent an
`AgentMessage` object: goal, references, constraints, the results of earlier
steps, expected output, priority, deadline and an authorization *reference*.
Inside the process it is never serialized to travel; its JSON size is only
measured. Results come back as `AgentResult`: status, summary, findings, data,
search coverage, references, suggested next steps. A goal loop can end with
`report_result` to return exactly that. Agents exchange conclusions,
evidence references and next actions, never reasoning transcripts.

**Evidence** (`src/agents/research.ts`, `src/agents/findings.ts`). A report holds
each thing an agent found once, as a finding: its kind (deal, term, deadline,
commitment, draft, obligation), what it says, a few words quoted from the source,
the source and its date, who said it, when it is due, the client and the matter,
what it rests on (read, only previewed, a record, an earlier step, the earlier
chat, or the agent's own conclusion) and, in words, what isn't certain. What the
agent makes of them comes after, in its summary. The same finding given again
from the same source completes the first one instead of standing beside it. Code
adds, from the tools' own results and from what agents say of each other's findings:

- `id` on a finding: the agent and its number in the report, such as `email-3`, so
  another agent and Aadi can refer to it and credit it;
- `source_check`: whether the email or document it names was opened
  in this step, opened by an earlier one, only seen in a list, or not looked at.
  An email is matched by its mailbox and its id together: the same id under the
  other mailbox is not the same email, and counts as not looked at;
- `quote_check`: whether the quoted words stand in the very email or document it names, or
  in a file attached to it, in the order it gives them. Another email of the same thread
  is another source. Case, spacing and ordinary punctuation don't count. A minus does, and
  so do currency and percent signs and the marks inside a number: -5% is not 5%, and
  $5,000 is not ₹5,000. A dash is a minus when it stands right in front of a number or its
  currency and doesn't join two things, as it does in 4-5. A negative written in brackets,
  (500), reads as 500. "…" stands for words left out. What this step read there itself
  decides, and what an earlier step found counts only where this one didn't open the
  source. For any other kind of source, such as his calendar, an account or the web, code
  can't tell which call read it. So those words may stand in whatever a lookup returned or
  in his saved memories and records, and words taken only from the chat, in the
  conversation. A model is told only when something is wrong, and where the words do
  stand. It is a text match: it shows that the words are there, not that the finding reads
  them right or that they still hold. The texts it looks in are held in memory while the
  step runs and are never saved, so nothing is kept longer than before. When a step pauses
  for his answer, what it reported so far is checked then, and that stands for what it
  doesn't read again;
- `superseded_by`, `contradicted_by`: the numbers of the findings that take this one's
  place, or that disagree with it when nobody can tell which is right. An agent says so in
  its own finding (`supersedes`, `contradicts`), of an earlier step's finding or one of its
  own. Code only turns that round, each time the reports are read. The older finding is
  never changed: it still shows what was said then. Code compares no meanings, so a
  contradiction that no agent reports isn't marked;
- `already_in`: findings of an earlier step on the same source, which this agent
  had been given;
- `account`: his account for the client, when it is saved under another name;
- `coverage`: a line with what was looked at: for each mailbox the searches, how many
  emails they listed and from when, how many were opened and whether more matched
  than was listed; then attachments not read, documents opened and other lookups;
- `searches`: one entry for each run through a search in one mailbox, with how
  many emails it returned and how many of them were opened, how far back it got,
  and `more_not_seen` with `next_page` when more match.

An entry covers only itself. The same search made again starts a new run, so an
earlier one that reached the end never hides that a later one didn't; both are
listed, numbered by `run`, unless the later one holds all the earlier returned. A
page asked for again changes nothing. A search taken over from an earlier step's
`next_page` says `from_page`, because the pages before it aren't in it.

Nothing is rejected or rewritten for it, and no model is called. Agents and Aadi
say in words what is uncertain; no report or reply carries a confidence number.
A specialist reads Aadi's earlier replies marked `[Aadi's reply then]`: what was
said at that time, not evidence.

**What one agent hands to the next.** First what it looked at and found, each finding with its
source and with what others say of it, then its own words, marked as that agent's opinion. A plain
answer or a fixed report has no findings beside it and is passed on as it is.

**What Aadi gets back** (`src/agents/job_report.ts`). Each step's report in the order it is to be
read: `coverage` first, as code recorded it, with how many of the quotes stand in their source, not
counting those of superseded findings; searches left unfinished and what the agent could not look at;
the findings; and last the agent's own words, as its `view`. A check on a finding is told only where
it found something wrong. `clients` lists all findings by client and matter, whichever agent found
them, marked "(superseded)" or, on both sides of a contradiction, "(disputed)". Two names are one
client when his accounts say so, or when an agent reports them as the same and his accounts don't
keep them apart; no account is changed for it and no two matters are ever joined. `was_given` and
`already_in` say what an agent had from another one or from Aadi's brief, so a borrowed conclusion
isn't taken for an independent one. The rules for using the reports come with them (`guidance`),
since few turns have any. One is that words found in a source show what was said then, not that they
were read right or still hold. Those about superseded findings, or an unfinished, failed or waiting
step, come only when there is one. A job that goes on with his answer gives back the reports of all
its steps in the same form, those that had waited for the paused one included.

**Opening a job again.** `job_results` opens the reports of the last job, or of one before it, as
they were. They stay as long as the job's records did before (14 days, `pruneFinishedWorkflows`), so
an answer can be short without a finding being lost.

**Long reports.** `report_result` with `more_to_come` keeps a part and the run
goes on. A run that then fails, or can't finish, hands back what it had reported
as an incomplete step, and one that pauses for his answer goes on from it.

**Email research.** `search_emails` returns `next_page` when more emails match
than it returned; it continues the same query from Gmail's own place in each
mailbox, with pages of the same size. The place is kept in memory, so after a
restart the search is made again. When the call names no number, a page holds 10
emails from each mailbox in the chat and 50 in an agent's task, where a larger
page saves a step of its model; there is no upper limit. `read_email` opens one
email, several, or whole threads in one call, and names the attachments, which it
does not read.

**One mailbox only.** An agent's definition can hold it to one mailbox
(`mailbox`). The Sales Agent shares the Email Agent's two mail reading tools, for
the work mailbox. The dispatcher sets that mailbox on every such call of the
agent before any check, cache or handler, so searches, next pages, single
emails, batches and threads all stay in it, and refuses a call that names the
other one. References to the other mailbox are shown as not its to open.

The limit is on what the agent can open and search, not on what it is told. Aadi's
`facts` and an earlier step's findings may hold something from his personal
mail when the job needs it, and code passes that on whole and doesn't filter it.
What code does with it, for an agent held to one mailbox:

- a finding whose source is in the other mailbox is marked `shared_with_you`: shared
  for this task, not to be opened;
- searches of the other mailbox are only counted, without their queries or `next_page`.

The rest is the agents' judgment, from their prompts: the one that reads personal
mail passes on what the job needs, names the mailbox and leaves private matters
out, and the one that gets it uses it for that task and says where it is from.

**When an agent can't work.** A goal whose agent has no usable model ends at once
with `agent_unavailable` and the reason. Steps that don't depend on it run as
planned, and only those that do end with `dependency_failed`. Every step states
its `depends_on`, `[]` included. Aadi may then recover what was to be read, with
its own tools or by giving the goal again.

**What may run again** (`src/agents/task_changes.ts`). A step that can change
something runs once for a message. Given again, it runs only when it is proven to
have changed nothing: it never started, or it wrote at its own end that it started
no change and its calls' records agree. Before a step starts, "unsure" is written,
so a crash, a run given up on at a deadline, a record that is missing or one that
couldn't be written all leave it unproven, and the earlier result is returned with
why. A capability of an agent's own that changes something can't prove it.

One message's jobs and Aadi's own turn share a record of the changes made for it
(`jobWrites` in the dispatcher). A change goes on it before it starts:

- done: the identical call is answered with the first result;
- not known to have gone through: nothing that could repeat or cut across it is
  changed for the rest of the request, by any run. A look doesn't lift that. The runs
  read what is there now and say what they found, Aadi asks him, and only a new
  message of his allows another attempt;
- known not to have happened: nothing is held back, and the change may be tried again
  at once.

Which of these it is comes from the write itself (`trackExternalWrite`), whatever the
tool's text says. A refusal by the provider, or a request that never reached it (no DNS,
no connection), did nothing. No answer, a server error, a conflict, or a request still
under way when the call ended is not known. A tool doesn't repeat such a write by itself
either. A call that broke off before it sent anything can be made again at once by the
same run. Another run may not make the identical call, as it may have stopped part-way
in Aadi's own records.

What could repeat or cut across a change is everything the same agent changes outside
Aadi or prepares for that (`heldBack`): code can't tell the same change under other
words, or made with another tool, from a different one. So an unrelated calendar change
in the same message waits for him too. Aadi's own records are held back only from the
tool in doubt. Changes that had already started side by side aren't stopped. Reads of
that agent's data are never answered from the cache or from an earlier call while the
doubt stands. Email writes keep their own, stricter rule within a run: after an
unconfirmed one it only reads.

His next message is a new request: Aadi, or a job it gives for that message, may make
the change once he asks for it. A job that goes on with his answer may not, since its
goal was given before the doubt and an answer to its question doesn't ask for the
change again. Aadi then makes it itself. A job's result lists the tools in doubt
(`unconfirmed_changes`) from its calls' records, however its report puts it.

Other earlier calls of a run keep the rules they had (`retry_of`, email recovery). For
a job that goes on after a restart the record is read back from its calls' rows,
which keep how each change ended as the dispatcher knew it, and which earlier calls
it resolved. It is never worked out from a call's text or state, and a row without
it counts as not known. A goal is also told what was already changed for the message
outside its job.

**References** (`src/agents/refs.ts`): `email:work:<id>`, `calendar:work:<id>@<date>`,
`account:<name>`, `document:<id>`, `memory:<query>`, `draft:<id>`, `build:<id>`,
`contact:<name>`, `artifact:<task>/<id>`, `cache:<key>`. Each names the tool
that opens it. A reference grants nothing: an agent sees "not yours to open"
for a tool it doesn't have, and the dispatcher refuses the call anyway.

**Communication.** Specialists never talk to each other directly. A specialist
returns a result with suggested next steps; Aadi decides. In a planned
workflow the engine passes a finished step's result straight to the steps that
depend on it, with no Aadi model call in between, and runs independent steps
side by side.

**Context** (`src/agents/context.ts`, `src/agents/job_brief.ts`), all in code, no model call:

- a goal of a job he asked for gets what "What each agent is told" lists below, the
  same shared part for every agent of the job, read once;
- earlier steps reach the next agent whole: conclusions, data, references and next
  steps, without tool traces. One that ended early arrives marked `incomplete`, with why;
- Aadi and its specialists get the same conversation, word for word as far back as Aadi's own
  window goes, then the running summary. Only the laptop model gets a shorter one.

**Fitting a request to its model** (`src/context_window.ts`, `src/models/limits.ts`). Nothing is
cut to a fixed size. Each request is measured against the context size of the model that will
answer it, and is changed only when it doesn't fit, in this order:

1. older tool results are put out of view, the oldest first and other agents' findings last;
2. the newest results are shown as pages, each saying what is left;
3. the oldest exchanges before the request are left out.

His request and an agent's brief are never cut. What earlier steps found stands in the next
agent's task whole; only when that would leave the agent less than half its model's room to work
in is it shown as pages. Whatever was put out of view stays whole for the
turn, and the model opens it again with `read_result`. The size comes from the provider's own
model list (Claude, Gemini, Kimi), from `MODEL_CONTEXT_TOKENS`, or from the refusal when a
request was too long, which is then made smaller and sent again. A reply cut off at the output
limit goes on from where it stopped, and a tool call cut off in the middle never runs: the
model is asked again with twice the room, up to the longest answer it can write, and told to do
it in parts. An agent's goal starts with room for 8,192 tokens in one answer. A provider that
refuses the length asked for names what it takes; that is remembered and the request sent again.

**The chat history** is kept word for word while the model has room for it and while it is the
smaller part of what the turn reads. Past that, the oldest finished exchanges fold into the
running summary, and stay searchable.

Original and compressed context tokens, and the time spent compressing, are
recorded for every run.

**Shared result cache** (`src/agents/cache.ts`, policies in
`cache_policy.ts`). Expensive reads only: latest releases (30 min), web
research (30 min), Drive search and file reads (10 min), stored documents and
emails by id (24 h / 10 min; never whole threads, which grow), account lookups (5 min), contact resolution
(2 min), calendar snapshots (1 min), build checks (1 min), and Gmail searches
on exact addresses (1 min; a search that names a person depends on remembered
"which one?" choices, so it is never cached). Entries keep key, tool,
normalized arguments, result, times, freshness class, source references and
the agent that made them. The cache sits behind the dispatcher's allowlist and
authorization, so a caller only sees results for tools it may call. Writes are
never cached, a successful write clears that agent's changeable reads (mail,
calendar, accounts, contacts), a read that opened a "which one?" question or
couldn't reach one of its sources is not kept, and a tool call can pass
`fresh: true`. Words like "again", "now" or
"latest" in Vishnu's message skip the cache for mail, calendar, accounts,
contacts and builds.

**Global scheduler** (`src/governor.ts`). Every model call (per provider),
goal loop, tool call, heavy CPU job (PDF parsing, a local model) and A2A
request takes a slot from a process-wide pool. Full pools queue; nothing
ordinary fails. Priority: Vishnu's active turn (and everything it started),
then his taps, then due sends and reminders, then A2A requests, then delegated
work with no live turn, then background scans. While he is mid-turn,
background work gets at most `GOV_BACKGROUND_WHILE_ACTIVE` model calls. Queue
time is recorded apart from run time.

**Circuit breakers** (`src/models/circuit.ts`), per provider and per model:
success rate, timeouts, 429s, 5xx, malformed responses, tool calls the
provider formatted badly, latency and failures in a row. CLOSED, then OPEN
after too many failures or severe latency (new work goes to the agent's
fallback), then HALF_OPEN after the cooldown with one small health probe:
success closes it, failure reopens it for longer. Credit and auth failures
keep their own pause (see Fallback). Switching provider never repeats a tool that
already ran in the turn. Health is in `/health` and `/agents`.

**Evaluation and recommendations** (`src/models/evaluation.ts`). Every agent
and model pair is measured from real runs: requests, goal runs, success,
corrections, retries, dissatisfaction, tool and provider errors, fallbacks,
latency (average, p50, p95), tokens, cost, model calls, workflow completion,
auth-required and uncertain outcomes. `/agents recommendations` compares each
agent's model with others that served the same agent (at least
`RECOMMEND_MIN_RUNS` runs each in `RECOMMEND_WINDOW_DAYS`), suggests a change
when one succeeded more often or was clearly faster or cheaper at similar
success, and offers Accept and Reject. Nothing changes without Accept; a
rejected suggestion isn't repeated in the window.

**Corrections** (`src/feedback.ts`). "No, I meant…", "wrong meeting",
"too formal", "that's outdated", "not what I asked", a complaint, the Retry
button, or the same request again within three minutes are tied to the
previous turn's agent, model, route and tools. Ordinary follow-ups ("and
also…", "no thanks") are not counted.

## A chat turn and its Stop button

A turn has no limit on time, steps, model calls or spending. It ends when its work is done, or
when he presses **Stop** (`src/turn_stop.ts`, `src/turn_progress.ts`).

- A turn that runs long shows one small progress message with the button, removed at the end.
- After Stop no model call, tool or step starts. A read under way is let go, a write already begun
  finishes and is recorded, and each agent hands back what it has. Aadi then says in one reply
  what was found and what was not done.
- Every other message waits its turn, a typed "stop" included. A Stop tap is seen even while the
  inbox is full.
- After a restart in the middle of a turn nothing goes on by itself. He gets one notice, the agents'
  finished reports are kept, and Aadi can open them with `job_results`.
- Each request to a provider, Google, GitHub or a remote agent still has its own timeout. Scheduled
  jobs and work for other agents (A2A) keep their time limits.

## Account activity

When something last happened with an account is read each time from his work mail,
his work calendar and his meeting notes (`src/account_activity.ts`). It is used by
`account_status`, `list_accounts`, the accounts panel and `accounts_needing_followup`.
Nothing is saved, so no job has to refresh it and no model call is made. The old
`accounts.last_activity_at` column stays in the table but nothing uses it.

- `account_status` covers the timeframe the caller gives (`since`, `until`), chosen from the
  request: every thread, meeting and note in it, and the last one before it when it holds
  none. Without one it covers the whole history. The lists look for the last thing that
  happened, however long ago.
- There is no limit on accounts, emails opened, pages or how far back or ahead it looks, and
  no time limit of its own. Each Google request has its own timeout, at most eight run at once,
  and a scheduled job that runs it still has its time limit.
- Mail counts in either direction, drafts don't. A meeting counts once it has started,
  when someone from outside his team is on it and he didn't decline. Repeating events are
  read as one event, then by occurrence only for the accounts they are with.
- A source that couldn't be read to the end is named ("work email not fully checked"), and what
  was read is kept. Something recent still shows the account is active. Otherwise it is "can't
  tell", never quiet, and `prepare_followups` is not given it.
- A meeting ahead is reported with the account and never leaves it out. The Sales Agent weighs
  it with the rest when it is given a goal; `accounts_needing_followup` is a plain check.

## Build Agent

The Build Agent has its own goal loop, prompt and model. It reads builds
(`get_build`, `list_recent_builds`), CI (`get_build_checks`: each failed check's
title, summary, annotations and failed steps), and the repository
(`get_repo_state`: commits on main, open PRs, files a PR changes and the
protected areas it touches). With these it explains failures (code, test or
CI), judges whether a build looks ready, and names affected components and
risks. `prepare_build` writes a Cursor request and shows the Start / Cancel
card; it runs only on Vishnu's own message, in Aadi's turn or in a job he asked for. Nothing in the agent starts, merges, deploys, reverts or
discards: Start and Deploy stay Vishnu's taps in `src/builds.ts`. `/build`, the
build callbacks and the "show my latest build" fast path are unchanged.

## How a message is routed

Every chat turn is Aadi's own loop, with every tool. Nothing in code sorts a message
by its words, and a complex request is not a reason to involve the agents.

`delegate_tasks` starts a job for one or more specialists only when Vishnu asks for them:

- **Whether he asked** is the model's reading of his message, in any language.
- **`owner_request`** carries the words in which he asked. Code (`src/agents/owner_request.ts`)
  checks that they are in the message he just sent and starts nothing otherwise. It looks
  for no particular word and doesn't judge what the passage means.
- **How the work is done** is the agent's to decide. It has all its tools and may prepare and
  change what its task needs, in its own domain. Aadi describes the outcome, not the steps.

**What each agent is told.** Its goal, the limits he set and what a good answer contains; why Aadi
hands it over (`reason`), what he wants out of it (`objective`), facts it can't find itself
(`facts`), and what the other steps do; his complete message, with the message he replied to; the
recent conversation and what ran in it; the memories that bear on his message; and what is open now
(drafts, approvals, the meeting or email being worked on). The brief is stored with the task. The
conversation, memories and current state are read again for each run, so nothing he had forgotten
in between comes back, and a goal that goes on after his answer also sees what was said since.

The brief holds no conclusions. Each fact says where it comes from: his words, a memory, a record,
an email Aadi opened for this message, his personal mail, or another agent's finding for this
message. What Aadi concluded or answered before is left out, and so is what it expects the agent to
find.

**What Aadi answered before** (`earlier_replies`, decided by Aadi for each goal from what the task
is, never from words in the message):

- `shown`: the task goes on from what was said or made in the chat. The agent reads the whole
  conversation, Aadi's replies included, and the summary of what came before it.
- `listed`: the agent is to find out or judge something itself. It reads all his messages, what ran
  in each turn, the memories and the current records. Each of Aadi's replies is one line in its
  place, with its length and number, and for a draft he was shown, which draft. The summary and the
  sources of earlier lookups are left out. `read_reply` opens any of these, with where that turn's
  lookups can be opened. When Aadi leaves the choice out, the replies are listed, because nothing is
  lost that way.

**What still needs him.** The checks that apply to Aadi's own calls apply to an agent's:

- An email or follow-up sequence an agent prepares leaves a Send, Confirm or Start card. Confirming
  a draft in the chat, changing or resuming a sequence, lead calls and offering meeting slots work
  only in his own chat turn with Aadi.
- `prepare_build` shows its Start card, and the memory tools keep all their rules. An agent can use
  them only while his own message is live (`forOwner`), so not after a restart.
- **A scheduled email goes out without another tap.** An agent can change, move or cancel one only
  with his authorization for that exact email: `scheduled_changes` on `delegate_tasks` or
  `continue_task`, its number and his words, which code checks are in his current message. That
  covers every way to do it: `edit_scheduled_email`, `cancel_scheduled_send`, `update_draft` or
  `discard_pending_draft` on the draft it was scheduled from, and closing its task. Without it the
  call is refused before anything is touched, and the agent can ask him.

**When he asks for no changes** (`no_changes`, `src/agents/task_scope.ts`), the whole job only reads:

- The rule is stored with every step, in the same transaction, and read from there on each check:
  the first run, a retry, the run after his answer, and recovery after a restart. An agent can't
  write that record. One that can't be read counts as "no changes".
- The dispatcher refuses every tool that isn't a read, whichever loop or capability made the call,
  and work started from inside a step is under the same rule. A step that can't be kept to reading
  (a fixed capability that writes, a remote agent) is not planned, and would not start.
- `"everything"` holds Aadi's own turn to reading as well, from the calls made together with that
  one on, and nothing is auto-saved to memory from the message. `"agents"` is for a message that
  also asks Aadi itself for a change. The rule can be added to a waiting job, never taken off.

**Duplicates.** The identical change is made once per job: a second agent, or a goal that starts
over after his answer, gets the first result with a note. In memory, so for this process only.

**Files.** In a job `read_attachment` and `read_drive_file` return the text and keep nothing, unless
the agent passes `keep` because the task needs the file saved. Under `no_changes` nothing is kept.
An attachment's answer also names the mailbox its email was found in, since a call may leave that
open. The record of sources goes by that answer and guesses no mailbox.

**Remote agents** get only the goal, constraints, input and expected output Aadi writes for them,
and only when his message asks for that agent (`remote_request`, checked like `owner_request`). His
message, the conversation, memories, records and other agents' results are never attached, and
one-time codes, passwords, keys and account numbers are taken out of what is sent.

`AGENT_ROUTING` is `full` (default) or `off` (the agents are never given chat work). Tools
run through their owner either way.

Settings said in plain words ("Turn voice replies off.") are handled in
`bot.ts` before routing (`src/settings_logic.ts`).

## Authorization

Aadi issues one grant per turn (`src/agents/auth.ts`). It lives in memory.
Tasks carry only its reference, and nothing about it is written to the
database or sent to another agent.

| Grant | From | May do |
| --- | --- | --- |
| owner_chat | Vishnu's own message or voice note | everything his turn could do before |
| forwarded | a forwarded message | the forwarded tool list: read and draft |
| background | scheduled jobs | read, and Aadi's own records |
| remote_agent | a request over A2A | only tools and workflows marked `remoteExposed` (reads) |
| none | a task with no grant | anything that acts outside Aadi stops as `auth-required` |

The dispatcher checks this on every tool call, whichever loop asked. The tool's
own gate in `src/security/` then runs as before, with Vishnu's own words: a
delegated goal's wording is never treated as his words, so a recipient named
only in a goal, an email or a remote reply does not resolve.

Results from agents, emails, web pages, documents and remote agents go back to
a model marked as data, not instructions.

## Latest release of software

"What's the latest release of X?" is a Knowledge Agent lookup. One tool,
`latest_release` (`src/releases.ts` over `src/release_logic.ts`), reads the
project's official GitHub Releases (or git tags), compares version numbers and
dates in code, and reports:

- the **latest stable** release (highest non-prerelease version, not whatever
  was published last);
- the **latest major** release (the x.0.0 that began that line), separately
  from a later patch;
- any **newer prerelease**;
- what the project's **changelog** says at the top;
- sibling **SDK** repositories, each with their own version numbers.

A web search on the same question puts the project's own release pages first
and tells the model to call `latest_release`. Nothing about any one project or
version is hardcoded: the same path answers A2A, Kubernetes, Node.js or a
project that does not exist yet. If the project is not on GitHub, the model
answers only from the vendor's own release notes or documentation.

## Who a name means

"The latest email from Hardik" names a person, not an address. One service,
`src/contacts.ts`, works out who that is for the Email, Calendar and Sales
agents (`src/contact_logic.ts` holds the matching and wording, with no I/O).

- **Where it looks:** known contacts (follow-up prospects and addresses Vishnu
  told Aadi himself, never automatic memories), Gmail correspondence on both
  accounts, calendar attendees, and account records (which give the company and
  a full name). Newsletters, automated senders and Vishnu's own addresses are
  not people.
- **How it matches:** a first name or a full name, whatever the capitals and
  spacing, optionally with the company ("Hardik from Pinnacle"). A company name
  on its own is not a person and is searched as written.
- **One match** is used. The same full name on a company address and a personal
  address is one person with both addresses. **Several** are never narrowed:
  the result is `many`. **None** is `none`.

It is used in three places:

| Where | One | Several | Nobody |
| --- | --- | --- | --- |
| `search_emails` (a person in `sender`, or a name in `from:`, `to:` or `cc:`) | the name is swapped for the address | on Vishnu's own turn: asks, searches nothing | searched as written; if that finds nothing and the name is nowhere in his mail, asks |
| `resolve_contact` (shared tool) | returns name, address, company | asks | asks, or says it is a company |
| `email.check_reply` (workflow) | checks that address | the task pauses as `input-required` and resumes with the answer | searched as written |

**Who sent it, or what it says** (`search_emails`): `sender` is `{ name, kind }`
and code builds the `from:` filter from it. A `person` is resolved as above. An
`organization` is searched as written, across all its senders. A name in
`query` as plain words is a content search. The result's `search` says which
one ran:

- `sender_filter`: `applied`, `partial` (`from:` is only one alternative of an
  `OR`) or `none`, worked out from the query Gmail ran (`src/gmail_query.ts`).
- `unused_arguments`: what the call gave that changed nothing.
- `candidate_senders` (beside `search`): only when an organization of two or
  more words finds nothing. Senders with one word of the name under every other
  condition of the search as Gmail ran it, resolved people included. Only the
  name itself is left out, where `query` repeats it as plain words
  (`repeated_name_left_out`). It is a sample (`sample_only`): at most 3 words
  and 8 emails per word and mailbox, read for From and Date, and it says what
  was not read or tried. The model judges them; they are never in `emails` and
  never show that a company sent nothing.

**Asking** (`src/contact_questions.ts`): the tool opens a question for the chat
and the loop that called it stops, so the reply is the question itself ("Which
Hardik are you referring to?" with the choices, as text and as buttons) and the
model cannot go on to pick someone. Vishnu's next message is read against it:
a number, a company, a full name or an address that fits exactly one choice
resumes **the request he already made**. A reply that fits two asks again, and
a reply that is not an answer drops the question and is handled as a new
message. For `none`, an address or a fuller name does the same. His choice
stands for an hour for that name, then the name is looked up afresh.

What this does not change: it authorizes nothing. Only Vishnu's own chat or
voice turn can open a question, and only his own reply or tap can answer it (a
forward cannot). Every send and booking still resolves its recipient from his
own words in `src/security/` and `src/command_recipients.ts`, which were not
touched and do not read his choice. A typed answer re-runs his request as his
own turn; a tap is not a typed turn, so a re-run from a tap can read and draft
but anything that sends still needs its own approval. Background jobs and
forwarded messages search as they always did.

There is no reply checker: a reply is sent as written, and nothing reads its
words. What was done is stated from records only, above the reply: each
completed write's own confirmation (`confirmAction`, `src/receipt.ts`), the
email journal's cards and delivery lines, and a plain line for a write that did
not finish (`src/turn_outcomes.ts`). So after a read, "her email was sent on
Tuesday" is delivered as written, and a send the model claims without a tool
behind it has no confirmation line above it.

## Task lifecycle

States: `submitted`, `working`, `input-required`, `auth-required`,
`completed`, `failed`, `canceled`, `rejected` (the A2A states).

```
submitted -> working -> completed
                     -> failed            (error; uncertain_outcome if a send may have gone)
                     -> input-required    -> submitted (continue_task, same task and context)
                     -> auth-required     -> submitted
                     -> submitted         (retry after backoff)
any non-final state  -> canceled
never started        -> rejected          (not authorized, unknown capability, bad input, too deep)
```

1. `delegate` / `delegateWorkflow` validates every task (agent, capability, input schema, depth, dependencies) and writes the workflow, tasks and dependencies in one transaction, before anything runs.
2. The engine runs it at once, in the same call. Tasks with no unmet dependency start together, three at a time per workflow.
3. A task is claimed with a lease in one statement, so it runs once at a time. Each attempt, state change, result, artifact and checkpoint is written as it happens.
4. A dependency that fails stops only the tasks that depend on it. One that ended early but left findings (`failed` with the code `incomplete`) doesn't: the next agent gets them with what is missing, and judges first whether they are enough for its own task. If not, it reports what is missing instead of going ahead.
5. A paused task keeps its id and conversation. `continue_task` answers it; an unanswered one is dropped after three days. What it is waiting on is in `agent_approvals`.
6. Every 60 seconds `agent-recovery` picks up tasks whose retry time has come or whose lease belongs to a process that is gone. After a restart this runs at boot.

Retries and repeats:

- **Reads** retry on network errors and timeouts with capped exponential backoff.
- **Writes to Aadi's own records** are not repeated within a turn (same tool, same input, runs once), nor by another job of the same message.
- **Anything that sends, books or deletes** is never retried on its own. If the outcome is unknown the agent's `reconcile` is asked whether it happened. If it can't tell, the task ends as `failed` with `uncertain_outcome` and Vishnu is told to check. A lost acknowledgment does not cause a second email.
- An `idempotency_key` returns the first result for a repeated request.

This is at-least-once for reads and at-most-once for sends. It is not
exactly-once, and nothing claims to be.

A job from the chat runs inside the turn that started it: Aadi waits for every report and answers
once. His permission holds for that turn, however long it is, and ends with it. It never stands
in for a tap on a card.

Limits: 3 tasks at a time per workflow, delegation depth, finished workflows deleted after 14
days. There is none on steps, model calls, spending, tasks or time. What a run used is recorded;
a model with no price set shows its cost as unknown.

Tables (`src/agents/store.ts`): `agent_workflows`, `agent_tasks`,
`agent_task_deps`, `agent_task_attempts`, `agent_task_events`,
`agent_artifacts`, `agent_checkpoints`, `agent_idempotency`,
`agent_conversations`, `agent_conversation_messages`, `agent_approvals`.

Big jobs (`src/job_worker.ts`) now run their steps back to back as soon as they
are started, instead of one step per 60-second tick. The tick remains as the
recovery scan.

## A2A

Library: `@a2a-js/sdk` 1.3 (A2A 1.0), HTTP+JSON binding. Both sides are off
until configured.

**Transport** (`src/agents/a2a/transport.ts`). HTTP+JSON request/response by
default. When both sides stream, an interactive task uses HTTP+JSON with SSE. A
task marked `long_running` uses a push notification when the agent offers push
and Aadi has a callback (`A2A_PUSH_CALLBACK_URL`). Polling is a last resort, with
backoff (1s doubling to 15s). gRPC is named in the policy for later and never
chosen today.

**Aadi using a remote agent** (`src/agents/a2a/remote.ts`)

- `A2A_REMOTE_AGENTS=id=url,...` is the allowlist. Only https, or http on loopback. Each agent's bearer token is `A2A_REMOTE_<ID>_TOKEN`.
- At boot, and every minute until it succeeds, Aadi fetches the agent card from that URL, keeps only HTTP+JSON interfaces on the same origin, and registers each skill as a capability. Redirects are refused. The token is sent to that origin only.
- Nothing in a card is trusted: skill text is capped and only shown to the model as a description, and every remote skill counts as acting outside Aadi, so it needs Vishnu's own turn.
- A delegated task becomes an A2A task. The remote `taskId` is stored on the local task and the conversation's `contextId` is reused, so a follow-up goes to the same remote task. Streaming is used when the card offers it, otherwise a blocking send.
- A task is sent as a small structured message: a text part with the goal and a data part `{ skill, input, task: { goal, constraints, relevant_input, expected_output, correlation_id, deadline } }`. No grant, token or chat history, and nothing another agent found.
- After a lost stream or a restart Aadi never sends the request again: it resubscribes to the task when the agent streams, waits for a push when one was arranged, and otherwise reads the status with backoff, for as long as the task runs. Each request has its own timeout. At Stop the agent is asked to cancel. If the request may or may not have arrived, the task ends as `uncertain_outcome`.
- What the agent says back is framed as information. It can't authorize anything: every send, booking, deletion or deploy still needs Vishnu's own turn and the gates in `src/security/`.

**Aadi as an A2A agent** (`src/agents/a2a/server.ts`)

- `A2A_SERVER_ENABLED=true`. Listens on `127.0.0.1:A2A_SERVER_PORT` only. Every route, the card included, needs a bearer credential. Each calling agent has its own (`A2A_SERVER_CLIENTS=vm` with `A2A_CLIENT_VM_TOKEN`); `A2A_SERVER_TOKEN` alone still works as client `default`. `A2A_PUBLIC_URL` sets the address the card advertises (a Tailscale or tunnel URL).
- The card lists `knowledge.web_search`, `knowledge.latest_release` (public GitHub release data) and `system.a2a_test` (a structured echo for testing streaming and reconnection; reads nothing). Nothing that reads Vishnu's mail, calendar, memory, files or sales records, and nothing that writes.
- A request runs under a `remote_agent` grant. The dispatcher lets it run only tools that are themselves open to other agents, so an exposed workflow cannot reach a private tool. No remote agent can grant Aadi anything.
- Tasks are kept in SQLite (`a2a_server_tasks`), scoped to the client that created them. The executor saves every state change itself, so a caller whose stream dropped can resubscribe (`/tasks/{id}:subscribe`) or read (`GET /tasks/{id}`) the same task, also after a restart. A message id seen before is never run again: the repeat points to the first task.
- Streams show `submitted`, `working` (with progress), the result artifacts, then `completed`.
- Push notifications are offered only when `A2A_PUSH_ALLOWED_ORIGINS` lists callback origins; a callback anywhere else is refused.
- `a2a_task_log` has one row per task in each direction: remote agent id, task and context ids, skill, transport, request and completion times, bytes, outcome, stream disconnects and reconciliation attempts.

Do not put the phone's port on the public internet. To use it from another
machine, keep it on Tailscale (for example `tailscale serve` in front of
127.0.0.1:41241, tailnet only) or an SSH tunnel (`ssh -N -L 41241:127.0.0.1:41241
phone`), and give each calling agent its own credential.

## Measuring the experiment

`src/metrics.ts` records, with no message text:

- per user turn (`metric_turns`): route, path (fast, specialist, Aadi,
  delegated), agents and models used, fallbacks, model calls, input and output
  tokens, estimated cost, tool calls, duplicate tool calls skipped, time to the
  first model answer, total and workflow latency, success, auth-required and
  uncertain outcomes;
- per agent run (`metric_agent_runs`): turns, goal runs and fast answers, with
  outcome, latency, cost, model calls, whether a fallback answered, and tool
  errors.

`/agents` shows the last 24 hours and `/agents week` the last 7 days: each
agent's model, turns, goal runs, success and failure rate, average, p50 and p95
latency, average and total cost, average model calls, fallback rate and tool
error rate; then delegated workflows, fast-path requests, average delegated and
non-delegated latency, total LLM cost, fallbacks and failed workflows. Under
"Optimizations" it adds context tokens avoided and the compression ratio,
cache hit rate and calls, tokens and model calls saved, scheduler queue
latency, circuit-breaker activations, parallel workflows, average agents per
delegated request, agent-to-agent message count and size, results handed on
directly, estimated model calls avoided (fast path + cached web searches +
direct handoffs), corrections and provider health. It reports numbers only and
makes no claim about whether the architecture helped.
Counting starts at the first boot of this version (`metrics_started_at`).

`npm run report:performance` reads the same records for a period or for one turn
and adds what the providers reused: new, reused and written tokens, time and cost
by model and agent. It is read-only and calls no model.

## Commands

The menu has 16 commands. The old names still work and are hidden.

| Old | Now |
| --- | --- |
| /sequences, /scheduledsends | /outbox |
| /sequence <name> | /outbox <name> |
| /next | /meetings next |
| /wrapup <notes> | /meetings wrapup <notes> |
| /model, /voice, /showkeyboard, /hidekeyboard | /settings (Agent models, Advanced models, voice, keyboard) |
| /builds | /jobs (big jobs, code builds and agent workflows) |

New: /agents and /agents week.

Unchanged: /start, /menu, /brief, /weekly, /meetings, /accounts, /memory,
/build, /cost, /health, /backup, /reset. /health now also shows routing, goal
delegation, each agent's model and the A2A endpoint's state.

## Adding an agent

**In this process**

1. Create `src/agents/specialists/<id>.ts` exporting a `SpecialistDefinition`: `id`, `name`, `description`, `promptFile`, `area`, `tools` (each with `effect` and `retry`), and `capabilities` (coded workflows with an input schema and a handler).
2. Add `prompts/agents/<id>.md` with what only this agent needs to know. How to look things up and change them in its area goes into `prompts/areas/<area>.read.md` and `<area>.change.md`, which Aadi reads too; a new area is added to `AREAS` in `src/prompts.ts`. A rule about a tool stands in a block for that tool.
3. Add the definition to `SPECIALISTS` in `src/agents/index.ts`.

That is all. The orchestrator, engine and dispatcher have no per-agent code:
routing, the `delegate_tasks` catalogue and tool ownership come from the
registry. Boot fails if a tool has two owners or none.

**Somewhere else**

1. Run an A2A agent (HTTP+JSON) with a bearer token. `scripts/a2a-example-agent.ts` is a working one.
2. Add `id=url` to `A2A_REMOTE_AGENTS` and its token as `A2A_REMOTE_<ID>_TOKEN` in `.env`.

Its skills then appear to Aadi as `<id>` capabilities marked (remote).

## Tests

| Command | What it proves |
| --- | --- |
| `npm run test:agent-engine` | dependencies, bounded parallel runs, retries, lost acknowledgment, reconcile, idempotency, claims, cancel, deadlines, authorization, multi-turn, recovery after `kill -9` |
| `npm run test:agent-routing` | one owner per tool, every chat turn in Aadi's own loop, a specialist's tool scope, dispatcher authorization, the command menu |
| `npm run test:agent-scenarios` | scenarios A to E with a scripted model and fixture tools |
| `npm run test:a2a` | real HTTP on loopback against a separately running example agent, and Aadi's own endpoint |
| `npm run test:contacts` | who a name means: unique, duplicate, full and unknown names, the follow-up answer by text and by tap, the three agents, who may ask and answer, and a read-only summary delivered as written. Real bot handlers and tools; scripted model, fake Telegram, Gmail and Calendar |
| `npm run test:latest-release` | latest version/release: version ordering, major vs patch vs prerelease vs SDK, dates vs versions, changelog cross-check, routing, web_search nudge, Knowledge Agent turn with official citations. Invented projects only; fake GitHub and search |
| `npm run live:latest-release` | the real chat model, real web search and real GitHub on a release question (default: latest A2A protocol release); nothing reaches Telegram, Gmail or Calendar |
| `npm run live:agent-routing` | the real chat model on invented data; nothing is read, sent or booked |
| `npm run test:agent-models` | registry, per-agent primary and fallback, Auto, unavailable and paused providers, settings persisted across a real restart, the model on every reasoning path and on none of the fast paths, identity unchanged when the model changes, provider fallback after a tool ran, all six goal loops, the Build Agent's own review, measurements, the settings screen |
| `npm run test:model-adapters` | OpenAI (Responses), Claude, Gemini, DeepSeek and Kimi adapters against local stand-ins for each API; provider state kept per provider; route fallback on auth errors, missing keys and images |
| `npm run test:a2a-v1` | card discovery, per-client credentials, HTTP+JSON, SSE states, a dropped stream resumed by task id without re-running, a repeated message not re-run, tasks kept across a restart, push for a long task, the structured outgoing message, a hostile remote reply, private skills refused, the log |
| `npm run test:optimizations` | references and their permissions, the typed protocol and report_result, whole findings between agents, the shared cache (reuse, TTL, fresh, invalidation, writes never cached), the scheduler's priority queue and background hold, the global goal-loop cap, circuit breakers with one probe, corrections, recommendations with Accept/Reject, a parallel workflow with direct handoffs, and the report |
| `npm run live:models` | asks each provider with a key for its model list and checks every registry id; no completion, nothing spent |

All the `test:` suites above are part of `npm test`.

## Known limits

- Scenarios A to E run with a scripted model. Only `live:agent-routing` uses the real one, and it uses fixture tools.
- A specialist's prompt and tool list are smaller than Aadi's but are cached separately, so a first turn to an agent can cost more than the same turn on Aadi's warm cache.
- The four mail senders remain four functions (see "Sending mail").
- The concurrency limit is per workflow, not global.
- A remote agent that refuses the connection is reported as an uncertain outcome and not retried, even though nothing was sent.
- Remote agents' progress updates show state only. Remote skills are all treated as acting outside Aadi.
- Push notification settings registered by callers are kept in memory; after a restart a caller re-registers them. Tasks themselves are in SQLite.
- Outbound push is used only for tasks marked `long_running` and needs Aadi's A2A endpoint reachable at `A2A_PUSH_CALLBACK_URL`.
- Cost figures are estimates from the configured rates. OpenAI, Kimi and Opus rates are defaults in `registry.ts` until set in `.env`.
- Coded workflows that make one small extraction call (`check_reply`, `extract_bill`) use system models, not the agent's.
- Who a name means has only been run against fake Gmail and Calendar so far (see "Who a name means"). A first name shared with someone from one old thread asks once an hour.
- `list_events` has no person filter: the Calendar Agent resolves the name with `resolve_contact` and matches attendees itself.
