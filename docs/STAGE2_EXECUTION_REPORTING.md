# Automatic intent and execution reporting

Stage 2 starts at PR #82, commit `ce0d573d1113be2b695cff9a74d5206da502fdb6`. Email is the first domain with an authoritative state interface.

## Routing and the incident

Telegram ingestion, the durable inbox, owner lock, forwarded-content restrictions and structured UI handling still run before Aadi. In `runOwnerTurn` Aadi may answer directly, call an Email Agent tool through the dispatcher, hand the turn to a specialist or delegate a workflow. Email tool ownership and an Email Agent model handoff are distinct. A direct tool call needs no extra specialist model invocation.

The two consecutive post-baseline turns matching the reported #142 and #143 sequence both used Aadi's semantic route, one model call, zero tools and no specialist handoff. The records lack test numbers, so this association is inferred. At baseline the loop could finish with no tools, use terminal or accumulated text as its reply, and pass that text through the outcome composer untouched. Even when code reported an error, the composer could append contradictory prose. An accurate approval snapshot in context could also be ignored.

## Decision and presentation boundaries

1. `src/turn_decision.ts` normalizes the existing provider response. Function identity, the registry and the offered schema encode structured requests. No second classifier or mandatory chat tool is involved.
2. `execute` selects a registered mutation. `query` selects a runtime report such as `query_state`, `read_draft` or `show_panel`. Ordinary context gathering, including reading an email for analysis, can continue the conversation before a final decision. The only accepted text decisions are `{"intent":"conversation","text":"…"}` and `{"intent":"clarify","field":"recipient"}` with a supported field. The runtime renders clarification questions.
3. The decoder checks the whole batch before dispatch. It rejects unknown or unavailable functions, malformed arguments, duplicate call IDs, incompatible control transfers, truncation and invalid terminal envelopes. It never interprets text as a write. The existing schema checker now covers nullable alternatives, oneOf and closed object shapes. Domain checks, record resolution, approval and authorization still run at the point of use.
4. `src/agent.ts` commits the owner turn to runtime reporting before operational dispatch. For a dependent step the model can set `more_steps: true`. This control is removed before dispatch and deduplication. A later conversation decision cannot reopen the prose path. The dispatcher serializes a mutation batch and rejects subsequent writes on uncertainty. A terminal email call needs no model round trip to announce the result.
5. `TurnReport` and `ExecutionState` in `src/turn_outcomes.ts` carry runtime state alongside the existing turn journal. The composer chooses the status from attempts, typed recoveries and individual effect records. Requested, pending, completed, failed, partly completed and uncertain outcomes remain distinct. A successful loop, tool return or workflow alone cannot mint a receipt. Missing proof stays unverified. Existing legacy tool error diagnostics can supply recovery guidance. They do not create evidence.
6. The composer also suppresses the body at presentation time. Only code can supply the leading status, emphasized in Telegram. Stage 1 blockquotes remain exclusive to linked receipts. Conversation can include unrestricted natural text after the status. Draft bodies and external record fields are content, never approval grants. Long messages, voice captions and queued presentation retain the existing delivery machinery.
7. Delegated tools contribute their recorded effects. A job can finish without a verified change. The orchestrator suppresses operational goal summaries, including late results, and treats missing live evidence conservatively. Existing task records, grants and callback guards remain in force. No persisted execution identity restores authorization.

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

The clarify envelope in the owner's own turn also becomes an `input_required` question instead of a notice. These corrections make no extra model call, inspect no keywords, add no routes and require no delegation. Stage 1 provenance remains version 1. Questions and views use the existing span kinds and the existing `worker` execution source.

## Persistence and replay

Stage 1 provenance remains version 1. `projectHistory` validates offsets and span coverage before clipping. Recent context, specialists, history folds, memory capture and semantic and keyword retrieval distinguish historical displays from assistant speech. Missing or corrupt attribution remains unverified. The original transcript is preserved. Quoted messages, summaries and model speech cannot satisfy an evidence requirement. Recreating a discarded draft from a saved card now requires a shown-to-owner source and a posted approval record. Older cards lacking provenance may be unavailable for recreation.

One additive SQLite table, `draft_write_evidence`, fills a gap. A Gmail draft can be created or edited before any approval card exists. Transport claims can disappear once HTTP completes. Neither a posted card nor transport completion establishes that particular write. The table stores an attempt ID, optional execution link, mailbox, operation, hashed target, draft ID, status and observation time. It stores no body or raw recipient. A partial unique index protects unresolved targets. Thread or normalized recipient set identifies a creation target, and draft ID identifies an edit. A crash can leave a pending row even if Gmail never received the request. This conservative guard can block an unrelated future draft to the same target. Resolving such a row needs independent reconciliation. There is no automatic expiry, replay or provider-wide exactly-once guarantee.

Existing delivery, discard, sequence, scheduling and workflow records remain authoritative. No general operation ledger, backfill, history rewrite or provider reconciliation is required. Startup creates the table and index with the existing additive schema mechanism. The release schema remains at version 2. An older binary can ignore the additions but cannot enforce the new unresolved-write guard. Inspect unresolved attempts before rollback. No migration or production write was performed during development.

## Cost, limits and extension

- Chat still takes one interpretation call in the usual case. The cached contract, query schema, continuation fields, short JSON envelope and history labels add tokens. Some redundant reporting instructions were removed. No extra inference, semantic checker or verification pass is added.
- A terminal email operation or state report can save the final prose-generation call. Existing composition and genuine dependent reasoning steps still incur their usual costs. Local schema validation, journal assembly and SQLite work add local latency. Live inventory requires Gmail pagination. No token or timing measurements were taken.
- Intent recognition, reference selection, completeness of a multi-step plan and unrestricted conversational wording remain probabilistic. An unrelated contextual lookup can be selected in place of an authoritative query. The first line and receipt formatting distinguish runtime results even in that case. Eliminating all false wording would require restricting ordinary conversation.
- New domains can register native tool effects and argument schemas, attach their own committed evidence and report renderers, and add typed state views. Calendar, CRM and task-specific state migrations remain future work.
- Questions and requested reads have these limits:
  - Recovery-tracked email writes (`send_email` and the draft tools) that are refused with `input_needed` still show only a fixed line saying nothing changed. Their detail is written for the model. An address choice keeps its posted card.
  - An ambiguous contact in `new_email_intent` still shows the tool's own text.
  - The same-turn choice guard covers one turn context. Parallel tasks in one workflow each have their own context.
  - Two candidates with identical labels cannot be told apart by name alone.
  - A model question is checked for shape only. Its wording remains the model's.
  - Whether a delegated read is terminal is still the specialist model's `more_steps` decision.
  - A workflow resumed after a restart is not delivered on its own, because no workflow listener is connected. Its paused question persists with the task and reappears on continuation and in the paused-task context.

Validation for this change is static inspection and TypeScript compilation only. No automated tests, CI, live provider exercise, merge or deployment are part of this change.
