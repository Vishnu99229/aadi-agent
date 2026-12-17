# Automatic intent and execution reporting

Stage 2 starts at PR #82, commit `ce0d573d1113be2b695cff9a74d5206da502fdb6`. Email is the first domain with an authoritative state interface.

## Routing and the incident

Telegram ingestion, the durable inbox, owner lock, forwarded-content restrictions and structured UI handling still run before Aadi. In `runOwnerTurn` Aadi may answer directly, call an Email Agent tool through the dispatcher, hand the turn to a specialist or delegate a workflow. Email tool ownership and an Email Agent model handoff are distinct. A direct tool call needs no extra specialist model invocation.

The two consecutive post-baseline turns matching the reported #142 and #143 sequence both used Aadi's semantic route, one model call, zero tools and no specialist handoff. The records lack test numbers, so this association is inferred. At baseline the loop could finish with no tools, use terminal or accumulated text as its reply, and pass that text through the outcome composer untouched. Even when code reported an error, the composer could append contradictory prose. An accurate approval snapshot in context could also be ignored.

## Decision and presentation boundaries

1. `src/turn_decision.ts` normalizes the existing provider response. Function identity, the registry and the offered schema encode structured requests. No second classifier or mandatory chat tool is involved.
2. `execute` selects a registered mutation. `query` selects a runtime report such as `query_state`, `read_draft` or `show_panel`, called without `more_steps`. Ordinary context gathering can continue the conversation before a final decision. This includes reading an email for analysis and calling a report tool with `more_steps` to reason, advise or edit. One rule, `callRole` in `src/turn_decision.ts`, classifies every call as `mutation`, `report` or `lookup`. The decoder, the agent loop's receipt latch, the dispatcher's run record and delegated workflow reporting all apply it. Only `mutation` and `report` bind presentation. The only accepted text decisions are `{"intent":"conversation","text":"…"}` and `{"intent":"clarify","field":"recipient"}` with a supported field. The runtime renders clarification questions.
3. The decoder checks the whole batch before dispatch. It rejects unknown or unavailable functions, malformed arguments, duplicate call IDs, incompatible control transfers, truncation and invalid terminal envelopes. It never interprets text as a write. The existing schema checker now covers nullable alternatives, oneOf and closed object shapes. Domain checks, record resolution, approval and authorization still run at the point of use.
4. `src/agent.ts` hands the model's final words to the composer. For a dependent step the model can set `more_steps: true`. This control is removed before dispatch and deduplication. The dispatcher serializes a mutation batch and rejects subsequent writes on uncertainty. A terminal email call needs no model round trip to announce the result.
5. Every execution has one record (`ExecutionRecord` in `src/agents/dispatch.ts`) whose status is `combine()` over the outcomes its code stated (`src/receipt.ts`). Each return states its outcome where it happens: a receipt helper, the email journal, or `refuseEmail(text, reason)` for an email stop, whose reason also selects the recovery and whether he reads the text or a plain line. No tool's text is classified. A write that states nothing is uncertain; a throw is classified by its evidence (`thrownState`). The composer reads the turn's records: the banner is `combine()` over their statuses and the outcomes their lines state. Pending, completed, unchanged, declined, failed, partly completed and uncertain stay distinct. A successful loop, tool return or workflow alone cannot mint a receipt.
6. The notes rule (`composeEmailOutcomes`): in a turn that acted or showed a record, the model's words appear below the report under "Notes (not a record of actions):" only when every outcome is completed or unchanged and nothing waits on him. Otherwise they are withheld, and one line says a written answer may be missing unless the model stated that the report covers his whole message. A turn that did not act shows the model's answer after the fixed banner line. Only code supplies the banner; Stage 1 blockquotes remain exclusive to linked receipts.
7. Delegated jobs return their records, and each step's status is `combine()` over its own records (`engine.stepStatus`). A job's research or goal answers are notes under the same rule. Existing task records, grants and callback guards remain in force. No persisted execution identity restores authorization.

## Email effects and state

| Situation | What the owner can rely on |
| --- | --- |
| #142, draft only | Gmail returns a draft ID and SQLite records it. Creation is complete. A separate posted approval card can wait for Send. No delivery is inferred. |
| Gmail rejects creation | Failure without a creation receipt. |
| Gmail times out or settlement is lost | A blocking unresolved claim remains. No write is repeated to get a confirmation. |
| Creation succeeds and the card fails | Creation remains recorded. The owner sees partial completion or uncertainty about the card. |
| Send callback | Existing live recipient, approval, duplicate and recent-send checks run. A send receipt requires a provider message ID and committed delivery evidence. |
| Held schedule | The schedule waits for confirmation. A scheduled row records scheduling only. An in-flight send remains unconfirmed. |
| Several steps | Individual effects survive later failures. For example, a cancelled schedule can be confirmed even if deleting the underlying draft fails. |
| #143, fabricated historical draft | An approval query reads current posted and unexpired cards. Zero matching cards says nothing about Gmail inventory. |
| Action misclassified as chat | Even if the answer claims success, the runtime displays “No action performed this turn” when no work ran. There is no verified receipt. |

The legacy immediate-send option remains a composite path subject to its existing gates. Creation and sending settle separately. The model can still choose the wrong operation or parameters. Existing command policies determine whether that request is permitted.

`src/tools/query_state.ts` is an owner-chat read. The approval view covers Aadi draft and event cards, posted follow-up proposals and held schedules. Separate views cover open schedules, recorded sends, recent sends and draft changes, and unresolved draft, command and schedule records. Mailbox filtering is optional. Completed sends require a recorded provider identity and are grouped by mailbox and message ID. Calendar commands sharing the command table are excluded. This history covers supported records, not every historical action across integrations.

A live Gmail inventory uses the list API only on request. It shows up to 20 IDs per connected mailbox and marks additional results. It does not fetch headers for each draft. Local lists disclose their limits. Failed reads never become authoritative zero counts. The views are snapshots at read time. Independent providers and successive steps do not share a transactional snapshot.

## Questions and requested reads

Runtime ownership suppresses unsupported model text. It must not also drop what the owner needs in order to act. Two typed items in the shared journal (`EmailTurnOutcomes` in `src/email_outcomes.ts`) carry this information next to receipts, notices and recoveries. The composer renders both, on every surface the journal reaches. Neither item can become a receipt.

- `OwnerQuestion` has the kinds `choice`, `no_match`, `input_required` and `auth_required`. Each one stores its author, code or model, along with record-derived choices, fields, validated references, the operation and the durable task ID. A tool records one through `askOwner` while it runs. The dispatcher attaches it to the call's `ToolOutcome`, and only to a call that did not succeed. A call that stopped to ask counts as `no_op`, so it shows neither a failure line nor a change. The status line reads "Waiting for your answer" for input-required and "Waiting for your go-ahead" for auth-required. Both rank below uncertain and failed, and above pending and completed.
- `DraftReadView` stores the mailbox, draft ID, To, Cc, Subject, body, truncation and read status (`read` or `none_waiting`). `read_draft` records one through `showOwnerView`, but only when its turn marks the read owner-facing (`displayRead`). The view is content, never an approval. A turn whose only results are views reports "Records checked".

| Correction | Path | Change |
| --- | --- | --- |
| Actionable refusals (Codex P2, `agent.ts` terminal return) | `stop_sequence`, `cancel_scheduled_send`, `edit_scheduled_email`, `set_sequence_timezone` | On ambiguous targets the tool returns a `choice` question that lists the matching rows (schedule `item_text`, the sequence's prospect and progress). If nothing matched, a `no_match` question lists the open rows. An unknown time zone returns an `input_required` question. Nothing is changed before any of these returns. Within the same turn context, the dispatcher refuses another call of an operation that asked the owner to choose. It re-attaches the same question, so a model loop with `more_steps` or a delegated goal loop cannot pick a match for him. The tool text for the model is unchanged. |
| Delegated clarification (Codex P2, `workflowReport`) | `delegate_tasks` foreground and late, `continue_task`, restart, then continuation | `InputRequest` now records `author` (code, runtime or model) and validated `refs`. A goal's clarify envelope records the runtime's fixed question and its field. `request_input` validates its question (bounded, non-empty, not a raw payload), checks field names and keeps only refs that `parseRef` accepts. `workflowReport` turns each paused task into a question tied to that task. Code and runtime questions appear as written. A model question appears in a span with model origin, under a code line tying it to the task, so it is never presented as code's words or as evidence. If the task's own tool calls already offered record choices, those choices replace the model's question. Auth-required stays separate from input-required. Tasks persisted before this change have no author. If the capability uses a model, they are treated as model-written. The paused-task context given to the model now includes the task's state, fields and refs. |
| Delegated draft reads (Codex P2, `operationalStep`) | Goal loops, direct `read_draft` capability tasks, foreground and late | A terminal `read_draft` decision (no `more_steps`) is owner-facing in a delegated loop as well as in the owner's turn. A direct `read_draft` capability task is owner-facing when the job has an owner grant and no later step depends on it. The view travels with the `WorkflowToolRun`, and `workflowReport` writes it to the foreground journal or to the late journal. A view already shown in the foreground is not repeated. A read followed by a change in the same task was the basis for that change, so it stays internal. A goal that only read records is no longer classed as an operational write, so it no longer produces "No external change verified". |
| Internal reads locked presentation (Codex P2, `agent.ts` decision latch) | Direct Aadi turns, Email Agent hand-off and delegation, foreground and late | **Root cause:** the decoder classified any batch that contained a report tool as `query`, even with `more_steps`. Separately, `noteToolReceipt`, `operationalWorkflow` and the credit for delegated runs latched on `terminalOperation(name)`, without checking whether the call was terminal. A `read_draft` made to analyse a draft therefore locked the turn, and the model's analysis was replaced by "Records checked". **Fix:** `callRole` now decides for every one of those paths. A report tool with `more_steps` is a `lookup`. The dispatcher marks a delegated run `report` only when its turn displayed it. `query_state` renders its snapshot only as a report. A direct `read_draft` capability task uses the same rule. The decision format tells the model to use `more_steps` when it reads in order to reason, advise or edit. |

The expected results are as follows.
- "Read my draft and suggest improvements": `read_draft` runs as a lookup, then the model gives a conversational answer under the independent "Records checked. No changes made." status.
- "Show me my draft": a terminal report, rendered as a `DraftReadView`.
- "Read my draft and make it more formal": a lookup, then `update_draft`. The runtime reports the mutation.
- "Show my pending drafts": a terminal `query_state` report.
- Delegation follows the same rule. A read-only goal does not lock the turn, so Aadi or the late summary relays the specialist's analysis. A goal that mutates or reports still binds the turn.

The clarify envelope in the owner's own turn also becomes an `input_required` question instead of a notice. These corrections make no extra model call, inspect no keywords, add no routes and require no delegation. Stage 1 provenance remains version 1. Questions and views use the existing span kinds and the existing `worker` execution source.

## Persistence and replay

Stage 1 provenance remains version 1. `projectHistory` validates offsets and span coverage before clipping. Recent context, specialists, history folds, memory capture and semantic and keyword retrieval distinguish historical displays from assistant speech. Missing or corrupt attribution remains unverified. The original transcript is preserved. Quoted messages, summaries and model speech cannot satisfy an evidence requirement. Recreating a discarded draft from a saved card now requires a shown-to-owner source and a posted approval record. Older cards lacking provenance may be unavailable for recreation.

One additive SQLite table, `draft_write_evidence`, fills a gap. A Gmail draft can be created or edited before any approval card exists. Transport claims can disappear once HTTP completes. Neither a posted card nor transport completion establishes that particular write. The table stores an attempt ID, optional execution link, mailbox, operation, hashed target, draft ID, status and observation time. It stores no body or raw recipient. A partial unique index protects unresolved targets. Thread or normalized recipient set identifies a creation target, and draft ID identifies an edit. A crash can leave a pending row even if Gmail never received the request. This conservative guard can block an unrelated future draft to the same target. Only the owner resolves such a row, through the reconciliation path described under "Uncertain draft writes" below. There is no automatic expiry, replay or provider-wide exactly-once guarantee.

Existing delivery, discard, sequence, scheduling and workflow records remain authoritative. No general operation ledger, backfill, history rewrite or provider reconciliation is required. Startup creates the table and index with the existing additive schema mechanism. The release schema remains at version 2. An older binary can ignore the additions but cannot enforce the new unresolved-write guard. Inspect unresolved attempts before rollback. No migration or production write was performed during development.

## Cost, limits and extension

- Chat still takes one interpretation call in the usual case. The cached contract, query schema, continuation fields, short JSON envelope and history labels add tokens. Some redundant reporting instructions were removed. No extra inference, semantic checker or verification pass is added.
- A terminal email operation or state report can save the final prose-generation call. Existing composition and genuine dependent reasoning steps still incur their usual costs. Local schema validation, journal assembly and SQLite work add local latency. Live inventory requires Gmail pagination. No token or timing measurements were taken.
- Intent recognition, reference selection, completeness of a multi-step plan and unrestricted conversational wording remain probabilistic. An unrelated contextual lookup can be selected in place of an authoritative query. The first line and receipt formatting distinguish runtime results even in that case. Eliminating all false wording would require restricting ordinary conversation.
- New domains can register native tool effects and argument schemas, attach their own committed evidence and report renderers, and add typed state views. Calendar, CRM and task-specific state migrations remain future work.
- Questions and requested reads have these limits:
  - Recovery-tracked email writes (`send_email` and the draft tools) that are refused with `input_needed` still show only a fixed line saying nothing changed. Their detail is written for the model. An address choice keeps its posted card.
  - An ambiguous contact in `new_email_intent` still shows the tool's own text.
  - The resource guard holds a record only while a choice offering it is open in the same journal: the turn, or one workflow and the tasks running in it. A question from another workflow running in parallel holds its own journal's records, and the foreground holds a delegated question's records once the workflow reports back.
  - Two candidates with identical labels cannot be told apart by name alone.
  - A model question is checked for shape only. Its wording remains the model's.
  - Whether a read is terminal, directly or in delegation, is still the model's `more_steps` decision. A model that omits `more_steps` before analysing gets the record rendered and loses its analysis. A model that sets it on a plain "show me" request gets a conversational answer instead of the rendered record. Either way, the status line still comes from records.
  - A failed lookup still counts as an unfinished tool. The status line reports it, even when the model then answers.
  - A workflow resumed after a restart is not delivered on its own, because no workflow listener is connected. Its paused question persists with the task and reappears on continuation and in the paused-task context.

## Shared result contract (review 6366028135)

This section records the corrections for findings F1 to F10 of the independent review on `c4f3814`.

### Result contract for every mutation (F1, F2)

Every registered tool whose effect is not `read` now declares a result contract in its registry entry (`registry.ResultContract`), and registration fails without one:

- `email_journal`: the Email Agent's tools. Their outcome is what the email journal observed, as before.
- `stated`: every other write, draft or external tool (35, including the core tools). The tool states its outcome where it happens, through the shared receipt helpers in `receipt.ts`:
  - `confirmAction`: a committed change.
  - `awaitingApproval`: a card or a saved setting waiting on a tap.
  - `noChange`: nothing needed changing.
  - `declined`: an actionable refusal.
  - `failedAction`: a failure.
  - `unconfirmedAction`: the provider never confirmed or refused the write.

  A stated tool that returns normally without stating anything is never read as success. The dispatcher logs it and records it as uncertain; its words are never read.
- `silent`: `react_to_message` and `answer_contact_question`.

Evidence comes from the commit point, not from the tool returning. A voice-reply or keyboard setting is confirmed right after its write in `bot.ts`, and a meeting note right after `createNote`. A confirmation message that fails afterwards therefore cannot turn a committed change into a failure.

A capability that writes in its own body, rather than through `ctx.runTool`, runs under the same contract (`specialist.runCapabilityBody`). These are `track_bill_with_reminder`'s bill write and `request_build`'s build row. What the body stated is recorded as one of the workflow's runs (`dispatch.noteCapabilityRun`), even when a later step of that body throws. The task is then marked as possibly partly run.

Each settled outcome carries its own code-written line. The journal shows it after the confirmations, as a pending, statement, failed or uncertain span with its execution reference, and never as a receipt. A choice or a missing value is an `askOwner` question built from the records, as for the email tools. This now covers:

- tasks, dates, accounts and sales facts;
- bills, ignore and resume rules, and memories;
- calendar delete, move and add-guest;
- meeting creation, booking and attendee changes;
- big jobs, builds, meeting-slot cards and maintenance.

A save to memory is now confirmed with a fixed line ("Saved to memory."). The line never quotes the saved text, its tag or its id.

### Resource guard (F3)

The guard is no longer keyed by tool name. When a choice is offered (`askOwner` with record refs such as `task:12` or `calendar_event:work:<id>`), its records are held on the shared journal. Every tool calls `holdForOwnerChoice(ref, label)` after resolving its target and before changing anything. A held target is skipped with its own line ("Not done yet: … is one of the matches you're choosing between above, so it waits for your answer."). A different target goes ahead. Bulk operations (cancel all scheduled emails, stop several sequences) go ahead for the free targets and state each held one. Delegated questions hold their records in the foreground when the workflow reports.

Addresses are guarded the same way, on the final address. A guest added or swapped in by `change_meeting_attendees` or `add_calendar_attendee` is checked against the held `mailbox:<address>` refs after resolution, whether he gave an address, a contact name or a name matched to an address he gave earlier. Only that address typed in his own message this turn releases the hold. The meeting's other guests and unrelated operations are unaffected.

### Mixed requests (F4)

Unrestricted prose is not reopened after a turn is locked. Instead:

- A read that presents records (calendar, tasks, reminders, dates, accounts, sales facts, memories, the current time, ignored items) can be marked `show: true` in the decision. When it succeeds, its own result appears as a separately attributed section ("From your calendar:"), bounded at 2,500 characters with a stated cut. Raw payloads are never shown. The section is built by one function (`presentedRead` in `src/agents/dispatch.ts`) for a fresh read, a shared-cache hit, a result reused for a fallback provider and a parallel call that joined the same read, and each of them is recorded for delegated workflow reporting. Cache freshness (`fresh`), authorization and lookups the model makes for its own use are unchanged, and no extra provider request is made. A workflow task reused through its idempotency key is not re-presented as current records.
- After any action or shown record the model states `"unanswered": true` or `false`. On `true` the reply says part of the message is not answered here, and the banner says so too. Only an explicit `false`, with no read he was not shown that no later change could have used, marks the reply as covering his whole message (`TurnReport.coverage`).
- Otherwise the shorter conditional line saying any written answer is not shown is added where every operational reply is finalized (`composeEmailOutcomes`), not in the model's final answer. It therefore also appears when the turn ends without that answer: a terminal email action, an uncertain write, a foreground delegation, a step limit, an error or a chat timeout. The banner is unchanged. A late job notification answers no message and carries no such line.
- A research step's written result inside an operational workflow is reported as not shown, rather than dropped.

### Uncertain draft writes (F5)

- **A blocked operation is no longer reported as uncertain.** A new operation refused before any attempt, because an earlier write to the same target is unresolved, is now `write_blocked`: "Not attempted: …". The earlier unresolved write keeps its own uncertain status.
- **The owner reconciles on request.** On the owner's own message, `check_unresolved_draft_writes` reads what Gmail shows for each unresolved row: the draft's existence and save time for an update, or drafts matching the hashed thread or recipients for a creation. It posts one card per row with buttons. Only the owner's tap settles a row:
  - "Draft N is the one" or "The update went through" settles it as `completed`, with the draft id from the stored evidence.
  - "Nothing was saved" or "The update didn't land" settles it as `released`.

  The update is conditional and runs in an immediate transaction. It never applies to a row this process is attempting.
- **Definitive rejection needs evidence.** A connection failure counts as definitively rejected only when there was no provider response (`ENOTFOUND`, `EAI_AGAIN`, `ECONNREFUSED`).

### Database changes

All of these are additive, and they are made at startup:

- **The status `released` on `draft_write_evidence`.** This records the owner's own settlement, which "completed" and "failed" cannot express. SQLite can't alter a CHECK constraint, so a table created before this change is rebuilt once in an immediate transaction, with every row copied and the open-target index recreated. An unexpected stored schema is left alone and logged. Settling then fails closed.
- **The table `draft_write_reconciliations`.** This is an append-only audit of every settlement: the previous status, the decision, the draft, the evidence shown, the card and the deciding Telegram user. It is needed because the owner's settlement replaces a guard that protected Gmail, so who settled what, and from what evidence, must remain inspectable.
- **The table `draft_write_checks`.** This holds the evidence each card showed and the card's message. A tap settles from exactly what that card showed, and a tap on an outdated card is refused.

No row is expired, replayed or released by code. Bodies and raw addresses are never stored.

### Other corrections

- **F6, late notifications.** A late notification now names its job ("Job "…" finished."). It states each unfinished step from its durable record: agent, title, reason, and "It may have partly run" when the error says so.
- **F7, background generators.** The morning brief runs as a read-only generator (`runAgent` `generator: true`). It gets no decision contract, only read tools, no meta-tools and no presentation lock. Its permissions are unchanged.
- **F8, optional nulls.** An optional argument sent as `null` is removed before validation (`schema.normalizeOptionalNulls`). This applies to decisions, tool arguments and capability input. A required field, or one whose schema admits null (`type` null, `nullable`, a null enum member, a nullable `oneOf`), keeps its null.
- **F9, deferred follow-ups.** Follow-up settings saved on a send card are reported as pending ("Follow-ups saved, not started: …"). They are not reported as failed or started.
- **F10, iteration cap.** A delegated goal that reaches its step limit fails with `step_limit` and is reported as not finished, with its last notes marked unverified. It is never reported as completed.
- **Question leads.** Questions now lead with what they are and whose they are: "Choose one · The Sales task "…" found several matches:", "Question · … needs your answer:" and "Go-ahead needed · … is waiting:".

### Limits

- A tool's line is only as specific as the tool makes it. Some argument-shape refusals show the runtime's plain line.
- `ignore_bill` holds bills by `bill:<id>`, and `ignore_item` holds ignore targets by rule key. The same biller offered by one is not held against the other.
- A meeting booking that waits on an address choice reports through the email journal's choice line.
- The reconciliation card scans the latest 25 Gmail drafts for a creation. An older matching draft is not shown, and the owner decides from what is shown.
- Mixed requests are answered only when everything completed. When the model's notes are withheld (a failure, a pending card, a question), a model that wrongly states `"unanswered": false` loses that part without a notice. A turn that ends without the model's final answer (a terminal email action, an uncertain write, an interruption) has no verdict, so it carries the conditional line, even when nothing else was asked.
- `propose_calendar_event` puts its attendees on an approval card. The owner's tap approves the addresses shown there, so the card is not checked against the address hold.

## Prerequisites and outside agents

| Where | Rule |
| --- | --- |
| Delegated plans (`depends_on`) | A step runs only when each prerequisite's stored status (`result_json.status`) is completed or unchanged. Otherwise it is closed with a line naming the prerequisite and its status. A task's state keeps meaning "finished running". A step that may or may not have gone through stops every later non-read step of the same job. |
| Capabilities | `ctx.runTool` returns the call's record. A read that did not complete throws, so data a capability needs fails closed; a write's record is part of the step's status whatever it is. |
| Direct turns | Every action accepts `after: [execution id]`. The dispatcher refuses the call unless each named execution of the same loop completed or needed no change. Each action's result gives the model its own id. |
| Outside agents | A remote step's status is completed for the request only (`remote`). It satisfies a dependent step only when that step reads or drafts. |

**What is not protected.** A dependency the model does not declare with `after` is not checked in a direct turn. Calls in one batch cannot name each other, because their ids exist only once they run. Approving a card does not resume a step that depended on it; he asks again.

**An outside agent's reply never authorizes a change.** A job that asks an outside agent is registered before any of its steps start (`auth.admitRemoteAgents`). From then on his whole request, keyed by his message, runs under the forwarded rule: reads and drafts only. That covers his own turn, every step of the job, steps running in parallel with the remote one, and any later job of the same request. Only the job registered for it may call outside agents; one planned after a reply is refused, and a path that reaches an outside agent without registering fails closed. A change he wants after a reply waits for his next message. The cost: "ask agent X, then save its answer as a task" stops before the task, and so does an unrelated change in the same request.

## Taps, background senders and outside callers

A button tap and a background sender run no model and no dispatcher. Their code states each outcome through one helper (`outcome_records.ts`), in the same states as a tool call (`receipt.ts`), and every outcome is recorded in `outcome_records` (kept 14 days, audit only, never read to decide anything).

| Where | Rule |
| --- | --- |
| Taps that resolve a card | Each outcome names the card it resolves (`ExecutionRef.card`, `telegram:<chat>:<message>`), which is how the card's own record names it. Approval, scheduled-send, command-send, meeting-slot, sequence, build, draft-reconciliation, memory, account and history cards record every exit: done, refused, failed or unknown. A refusal that was only an alert is now recorded too. |
| Taps on a background notice | Bills, duplicate bills and promises, reminders, documents, notes, attachments, meeting nudges, date wishes, ignore rules and memory reminders state a line on the card (`reportTap`). Only a completed change is shown as a receipt; anything else is a plain statement of its state. A tap that changed nothing says so. When the card can't be edited, the line comes as a reply. A failed tap that can be tried again keeps its buttons. |
| Settings taps | Voice replies, the keyboard, model roles, effort and recommendations record what they saved. |
| Background senders | Reminder delivery, scheduled-send firing, follow-up step sends and the big-job task step record each row's outcome by its evidence. A refusal Telegram, Gmail or GitHub answered is failed; anything unproven is uncertain. |
| Row status | One mapping (`row_status.ts`) turns a scheduled send's, sequence's or reminder's row into its state, its span kind and his words. The scheduled-send lines are unchanged and now come from it. |
| A2A peers | A finished task is reported to the peer as completed only when its status, `combine` over its own records, is completed or unchanged. Otherwise the peer is told it was refused, failed, waits for the owner or may not have gone through. |

Corrections found while converting: a build discard no longer says the PR is closed when closing it failed; "Slots sent" is no longer said when an automatic-email limit stopped the send; and a retried big-job task step no longer creates its tasks a second time.

Validation for this change is static inspection and TypeScript compilation only. No automated tests, CI, live provider exercise, merge or deployment are part of this change.
