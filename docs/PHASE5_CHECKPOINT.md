# Phase 5 checkpoint

Living record for Phase 5 (conversational intelligence, architectural correctness, execution safety).
Updated at every stage boundary. Nothing here is merged or deployed; independent review is required first.

## Baseline

| Item | Value |
| --- | --- |
| Production release | `1187f565a9b7c994efd8bc93340f74b2f1e0372e` (PR #58 + #59), deployed 2026-12-05 14:18:08Z, schema 2 |
| Development base | `main` = `1187f56`; `f152739` adds the deployment record (docs only) |
| Audit | `docs/PHASE5_ARCHITECTURE_AUDIT_2026-12-04.md` (F01–F24) |
| Production data | not accessed for Phase 5; all reproduction uses in-memory SQLite and counting fakes |

Known failures before Phase 5. These are not regressions:

- command-send: the authorization fixture mismatch
- the recipient-name casing assertion
- goal-delegation: the raw-reply fixture assertion

## Branches

| Stage | Branch | Base | Head | PR |
| --- | --- | --- | --- | --- |
| 2: execution safety (F01, F02) | `phase5/stage2-execution-safety` | `f152739` | `dfe03b4` (reviewed: `f227a8e`, `a5179f9`) | #60 (draft) |
| 3: conversational context (B04, B01, B03, F03, F04, B02) | `phase5/stage3-conversation-context` | #60 head, merged in (`070389b`, `2103591`) | `c04fd34` (reviewed: `28e0fcc`, `c3d810a`, `e00b407`) | #61 (draft) |
| 4: structured tool outcomes (F05), ownerText, docs | `phase5/stage4-tool-outcomes` | #61 head, merged in (`cc0245a`, `e3b72d6`, `6096a53`) | see PR #62 | #62 (draft) |

The stack is kept by merging each fixed base branch into the next. Nothing is force-pushed.

## Test harness

`scripts/phase5_harness.ts` drives the real bot middleware (`bot.handleUpdate`) with:

- a fake Telegram transformer;
- counting Gmail and Calendar fakes (creates, updates, deletes, sends, patches);
- a scripted model that records the context of every main-loop call (user text, dynamic context, history, tools, agent).

Assertions are on the external effects, not only the reply text.

## Defects

### F01 (P0): "… and don't send it" deleted the open draft. Confirmed and fixed (stage 2).

**Reproduction.** The production wording at `1187f56`:

> Make the email slightly warmer and more professional. Keep the recipient and subject unchanged, and don't send it.

- The Gmail draft was deleted (deleted 1).
- The card changed to "Status: Discarded".
- The reply was "Cancelled that email…".
- There were 0 model calls.
- Log: `safety-baseline-1187f56.log`, 8 FAIL lines.

**Root cause.** In `applyOwnerContextTurn`, the regex branch `correctionOfEmail` (a negation or cancel word near "email") decided that the turn was a cancellation. It then returned `retireDraftId`, which `bot.ts` executed through `retireOwnerDraft` before the model ran.

The same branch also cancelled a linked scheduled send on "Not <subject word>".

**Fix.**

- The branch and its helpers are removed: `WHEN_WORDS`, `namesAnotherEmail`, `correctionOfEmail`, `cancelLinkedSend`, `tooLateToCancelText`, `retireOwnerDraft`, and the `retireDraftId`/`retireDraftAccount` result fields. The dead `pending.status === "cancelled"` re-open branch is removed too.
- Cancelling is now the model's reading of the whole message. It is carried out by the owner-only tools `discard_pending_draft` and `cancel_scheduled_send`, which already enforce three checks: the shown-set, delivery-in-progress and too-late.

**Found while fixing.**

- `discard_pending_draft` reported "The draft was discarded, but its approval status could not be updated." when delivery had blocked the discard (`in_progress`, `already_sent`) or when there was no draft. Now it states the real reason, for example "Too late to discard: that email is already being sent." The Telegram button path was already correct.
- `cancel_scheduled_send` now says "Too late to cancel: … already being sent / already went out" when the row it matches lost the race to delivery, instead of "no scheduled email matches".

### F02 (P0): a bare "Add Priya" patched a days-old remembered meeting and sent invitations. Confirmed and fixed (stage 2).

**Reproduction.** The remembered meeting `evt-acme` was 3 days old. A bare "Add Priya" produced:

- the patch `{"attendees":["rahul@…","priya@…"],"sendUpdates":"all"}`;
- 0 model calls.

**Root cause.**

- `tryReviseReferencedMeeting` ran in the pre-route. It parsed add, remove and replace with regexes, then bound the unnamed meeting to any of the 20 calendar refs in the chat, with no age limit.
- `calendar_event_refs` never expire.

**Fix.**

- The pre-route call is removed.
- The new owner-only external tool `change_meeting_attendees` takes structured input: `operation`, `person`, `replacement`, `meeting`.
- The tool calls `changeMeetingAttendees`, which keeps the existing protections:
  - owner gate;
  - person resolved only from addresses he gave;
  - ambiguity questions;
  - `chooseSendUpdates`;
  - echo verification.
- An unnamed meeting binds only to a ref touched within `ACTIVE_MEETING_MS` (12 h). An older remembered meeting is context only: he is asked which meeting.
- The tool is registered:
  - in the Calendar agent, as external, never retried;
  - in the job-forbidden list (`FORBIDDEN_TYPES`);
  - in `TOOL_ORDER` just before `list_documents`, the same convention `latest_release` followed.
- One prompt sentence in each of `system.md` and `calendar.md` says when to use the tool.
- The meeting the chat is working on now reaches the model through `activeMeetingNote`, in the orchestrator's `actionContext`. That way the model can tell "add X to that" about a meeting apart from an open email, and ask. Days-old meetings are not shown.

### Stage 3: conversational context. Confirmed and fixed.

Reproduced on the Stage 2 head `f227a8e` with `scripts/test-conversation-context.ts`. That run had 29 FAIL lines (log `context-baseline-stage2-final.log`). The branch has 0.

**B04: recent conversation was not reliably in the model's context.** Pineapple/orange, the greeting recall and "what were we just talking about" all failed. There were four root causes, each reproduced:

1. **The specialist regex gate.** `historyForSpecialist` gave a specialist the last exchange only when `FOLLOW_UP`/`ANSWER_LIKE` matched the request. "Reply to …" routed to the Email agent with zero history.
2. **F04, keyword retrieval.** `HISTORY_CUE` (`remember`, `follow-up`, `our conversation`, …) ran `retrieveRelevantContext` and a live Gmail prefetch before the model.
   - "What was our conversation just now about?" got the code-written "I found more than one match. Which one?" after 2 Gmail searches and 0 model calls.
   - "follow-up" alone cost 2 Gmail searches.
3. **Code-answered turns were not stored.** Pre-route replies (a calendar reference, a direct listing) never reached `messages`, so the next turn could not see them.
4. **Draft cards were not conversation.** What he was shown on an approval card existed only in Gmail and the card. This is also the B01/B03 root cause.

**B01 and B03.** After "Discard the current draft", the body he had been shown was gone, so the model could neither recreate the draft nor say what it was for.

**F03.** In the owner chat, "Can you write that email more formally?" matched `freshDraft`. That replaced the open email's state with `waiting: "recipient"` and a `recipient query: <his sentence>` note. The ACTIVE EMAIL block, including its `draft_id`, then dropped out of the model's context.

**B02.** His own answer to "Which Hardik?", which `rememberContactChoice` keeps for an hour, did not settle the same tie on the next request. It was used only as an extra source of addresses, never as a tie-break, and never in the conversation tier.

**Undelivered replies.** A model reply that Telegram refused (failed, expired or uncertain) was stored and later shown to the model as something he had read.

**Fix: four memory layers, one per-turn projection.** The projection is the same for every request. No extra model call. No new agent, classifier or store.

| Layer | Where | Change |
| --- | --- | --- |
| Recent conversation | `messages` | Every owner turn is stored whichever path answers it (`src/conversation_record.ts`, `recordOwnerTurn`): his words, cards shown during the turn, then the replies Telegram accepted. Draft cards are stored as `[Draft shown to Vishnu for approval · draft <id> · <account> mailbox]` with To, Cc, Subject and the body, cut at 4,000 characters with a marker. A refused reply is marked "Not delivered by Telegram" on both the direct path and the B07 inbox worker (`markReplyUndelivered`, called from `finishReply`). Forwarded text is never stored as his words. Nothing here depends on `memory_autosave`. |
| Episodic (older chat) | running summary plus `search_history` | The summary label now says it ranks below the recent messages and current records. Searching older chat is the model's choice of tool. The keyword retrieval is deleted (`src/context_lookup.ts`, the `historyNote` and `<history>` block, and the "Who should I write to?" branch). |
| Semantic (memories) | unchanged | `memoryContextLine` as before. The bicycle-preference test confirms facts and conversation coexist. |
| Operational (records) | pending action, approvals, active meeting | F03: the open email is never replaced from his wording. In the owner chat (`deferEmailProse`, the only production caller) no email shell is started from wording at all. The code-assembled shell survives only for the test-only path, and only when no email is open. |

Other changes:

- **Specialist window.** The regex gate is replaced with a fixed bounded window for every request: up to 30 messages, 4,000 characters each and 16,000 in all (about 4,000 tokens), newest first, always keeping the latest exchange. Earlier tool output is kept as references only, and the whole running summary is included, capped at 2,000 characters.
- **Explicit forgetting.** `discard_pending_draft` has a new `forget_content` flag. In one transaction, `forgetShownDraftContent` rewrites the shown card and that draft's tool rows to "content forgotten at Vishnu's request" and deletes their embeddings. The match is on the exact id, so `draft-1` never matches `draft-12`.
- **B02.** In `recipient_facts.decide`, his pick for exactly this name breaks a tie when exactly one tied address is the pick. It applies in both tiers. In the conversation tier it only chooses among people already there and adds no one, so the PR #59 independent-source filtering still runs first. The one-hour expiry and the different-name case are tested.
- **Prompts.** Two JUDGMENT lines, on using the conversation and on recreating a discarded draft: a new draft and a new card, never a send, and say so when the content is missing or forgotten. The "Past chat" line now says recent messages are already in context.

### Stage 4: structured tool outcomes (F05) and the ownerText error

**F05: confirmed and fixed.** It was reproduced on the stage 3 head `28e0fcc` with `scripts/test-tool-outcomes.ts`: 6 behavioural FAIL lines, and the static guard listed 28 untagged not-done wordings (log `tool-outcomes-baseline-stage3.log`). Three behaviours failed:

- `add_calendar_attendee` whose calendar patch failed returned "Failed to add …". The prefix parse called that a success, so:
  - the reply checker was told `ok`;
  - with no checker available, Vishnu read "Done: add calendar attendee."
- `stop_sequence` with nothing to stop ("Nothing stopped: …") was `ok`, and the fallback said "Done: stop sequence."
- `read_document` on a document beginning "NOT FOR DISTRIBUTION" was a *refused* read.

**Root cause.** `isSuccessfulToolResult` (`src/receipt.ts`) decided success from the result's first words ("Not ", "Tool failed", "Unknown tool"). The dispatcher (`ok`: de-duplication, caching, email acknowledgement), the agent loop (receipts, and through them the reply checker's statuses and fallback lines) and the specialist executor all relied on it. Any failure worded otherwise counted as done, and any content starting with "Not" counted as failed.

**Fix.** One status per call, recorded by the code that knows how it ended. No new ledger: the reply checker's existing statuses (ok, failed, refused, uncertain) and B09's email recoveries are reused.

- `src/receipt.ts`:
  - `ToolStatus` covers ok, awaiting_approval, no_op, refused, failed, uncertain, cancelled and expired.
  - `toolOutcome(status, text)` records the status for the dispatched call running now, through AsyncLocalStorage, and returns the text unchanged. Direct callers and tests still get plain strings.
  - `runToolCall` reads the status; the last status recorded in a call counts.
  - `legacyToolStatus` is the old convention, kept only for plain text from a tool that recorded nothing.
- The dispatcher: `ToolOutcome.status` is required at every construction site:
  - a denial or unknown tool is refused;
  - a cache hit is ok, since only successful reads are cached;
  - a reuse carries the original status;
  - a thrown error is failed.
  - `ok = toolSucceeded(status)`.
- The agent loop: receipts and `toolStatus` take the dispatcher's status. Uncertain stays uncertain; failed and expired become failed; refused, no_op and cancelled become refused. A delegated run's receipt uses the run's status.
- The specialist executor: `output.ok` comes from the status.
- Tagged at source:
  - calendar attendee add: failed or ok;
  - draft discard: in-progress, already-sent and delete-failed are failed; no draft and busy are refused; discarded is ok; a lagging card status is ok, because the draft is gone;
  - scheduled-send cancel: too late is failed; nothing matched is no_op; ambiguous is refused;
  - sequence stop and time zone, sales facts: no_op, or refused when ambiguous;
  - ignore, skip and resume: his own "don't" is cancelled; questions back are refused; nothing matched is no_op;
  - `resend_draft_card` refusals;
  - `read_attachment` refusals;
  - `read_document`: the document's text is ok; no text is failed.
- **Guard.** `test-tool-outcomes` statically fails if a not-done wording ("Failed", "Too late", "Nothing changed/stopped/…", "Which …", …) is returned in `src/tools` or the helper modules without recording its status.
- **Unchanged.**
  - Email write tools keep B09's recovery classification, which runs alongside and takes precedence.
  - "Already ignoring X" stays ok, because the state he asked for holds.
  - Execution status and Telegram delivery stay separate: tool status is about the tool; delivery is the B07 inbox state plus the stage 3 undelivered marker.

**ownerText TypeError: established, not present.**

- The error was "TypeError: Cannot destructure property 'ownerText' of 'options' as it is undefined".
- It came from PR #54 (`2ef862f`). That PR imported the lifecycle wrapper `runOwnerTurn(fn)` into `bot.ts`, which already imported the orchestrator's `runOwnerTurn(modelText, options)`. tsc reports TS2300 Duplicate identifier. The phone's esbuild build only strips types, so it kept the orchestrator's binding, and the first middleware called the model turn with a closure and no options.
- **Reproduced.** The hotfix's own `test-telegram-turn` (`577d5c6`), replayed against `9b1c19d`, the build production ran, fails with exactly this TypeError on every owner message (log `ownertext-9b1c19d.log`). It passes at `577d5c6` (hotfix PR #55), at production `1187f56` and on this branch.
- No other path calls the orchestrator's `runOwnerTurn`. Its only caller is `bot.ts`, with `(modelText, {...})`. tsc requires `options`.
- **Recurrence guard.**
  - CI's `tsc --noEmit` catches TS2300.
  - `test-telegram-turn` runs first in `npm test`.
  - Deploys take only commits on origin/main.
  - Nothing more is needed in Phase 5. Recommended for Phase 6: a duplicate-import check in `scripts/build.mjs`, because the phone build cannot type-check.

### Audit classification (plan §20)

Categories, following the audit's own labels:

- **A:** a semantic decision that belongs to the model.
- **B:** a deterministic safety control.
- **C:** an optimisation with a fallback.
- **D:** obsolete.
- **E:** needs more evidence.

| Finding | Class | Phase 5 decision |
| --- | --- | --- |
| F01 regex cancel deletes the draft | A | **Fixed** (stage 2) |
| F02 regex attendee edit patches and notifies | A wrapping B | **Fixed** (stage 2): structured tool, 12 h active meeting |
| F03 `freshDraft` overwrites the open email | A | **Fixed** (stage 3) |
| F04 keyword retrieval and Gmail prefetch | A | **Fixed** (stage 3): deleted |
| F05 tool status from text | B, as a string convention | **Fixed** (stage 4): recorded status, guard test |
| F06 regex specialist routing, regex-gated history | A | History gate **fixed** (stage 3). Routing **deferred** (P1, Phase 7): the specialist now gets the full bounded window plus `escalate_to_aadi`, so a misroute no longer loses context. |
| F07 bare cancel/stop as a job command | A | Backlog (P2; coordinate with B08) |
| F08 big-job heuristic | A/C | Backlog (P2) |
| F09 wrap-up prefix, no TTL | B/A | Backlog (P2) |
| F10 `noteCalendarReference` answers in code | A | **Mitigated** (stage 3): his turn and its reply are recorded. Removal is backlogged (P2). |
| F11 "same people" pre-routes create a draft | A | Backlog (P2): a draft card at worst, never a send |
| F12 `continuePendingAction` ignore branch | C/A | Backlog (P2) |
| F13 code-written "Who should I write to?" | A | **Fixed** (stage 3): removed with F04 |
| F14 loose "the other one" | C/A | Backlog (P2): draft mutation only |
| F15 small phrase matchers | C/B | Keep |
| F16 duplicate context assembly | D | Backlog (P2/P7) |
| F17 objective state fragmented across stores | E | Deferred (P7). The stage 3 conversation record removes its continuity symptom. |
| F18 a prior pick doesn't break ties | A/B | **Fixed** (stage 3, B02) |
| F19 auxiliary model calls every turn | E | Backlog (Phase 6). Phase 5 adds no model calls. |
| F20–F24 | C/D | Backlog (P3 cleanup) |

## Tests

| Suite | Stage 2 result |
| --- | --- |
| `scripts/test-phase5-safety.ts` (new) | Passes. The scenarios are listed below. Each fails on `1187f56`. |
| `test-cross-turn-context` | Passes. Converted to the structured attendee API. The quick-cancel cases now assert that the pre-route does **not** cancel. The "Not BotCompose" case is played through `cancel_scheduled_send`. |
| `test-calendar-dates` | Passes. Converted to the structured API. Every date and ambiguity assertion is kept. |
| `test-scheduled-edits` | Passes. The late cancel is played through both tools: the cancel says "Too late to cancel", and the discard is refused and never claimed. The work-draft cancel is played through `discard_pending_draft`, and the personal schedule is untouched. |

`scripts/test-phase5-safety.ts` scenarios:

- F01:
  - the production revise wording;
  - revise and keep approval;
  - explicit discard (exactly one draft);
  - cancel a reminder with an unrelated draft open;
  - "not now, pricing can wait";
  - a forwarded cancel;
  - a non-owner sender;
  - a discard while delivery is in progress.
- F02:
  - a bare "Add Priya";
  - an unnamed old meeting (asked);
  - a named meeting (patched, notified);
  - the active meeting;
  - an unknown person;
  - a forwarded instruction.

## Stage 2 verification

**Base comparison.** The base is a worktree at `f152739`. `test-phase5-safety` there has 18 FAIL lines (log: `safety-baseline-full-1187f56.log`). After the fix it has 0.

**Affected suites.** Run with a 240 s watchdog each, via `npm run test:<name>`.

These pass:

- execution, telegram-turn, cross-turn-context, phase5-safety, scheduled-edits;
- calendar-dates, pending-drafts, create-meeting, delete-calendar;
- agent-routing, agent-engine, security, stage7, stage11;
- direct-send, proactive-context, memory, no-model-ids, receipt;
- agent-scenarios, followup-removal, sequences, sequence-send, contacts.

These fail **identically at base**, at the same assertion. They are pre-existing, not regressions:

| Suite | Base failure |
| --- | --- |
| selected-draft | `:238` "the follow-up revised Alice's draft" |
| draft-fidelity | T04 "subject changed, body kept exactly" |
| command-send | `:668` "one send for one message" (the known fixture mismatch) |
| context-search | `:329` "the draft is revised" |
| people-from-records | `:329` "the reply names the earlier send" |
| goal-delegation | `:293` "ordinary judgments still run" (the known raw-reply fixture) |
| workflow-boundaries | `:377` at base, `:388` here: the same `editedIds` assertion, 11 lines lower. The F02 steps before it now go through `change_meeting_attendees` and pass. |

## Stage 3 verification

**Base comparison.** Both new suites were run at the Stage 2 head `f227a8e`, in the base worktree. The two budget constants are inlined there because they don't exist at that commit.

| Suite | At `f227a8e` | On the branch |
| --- | --- | --- |
| `test-conversation-context` (new) | 29 FAIL | 0 |
| `test-phase5-recipients` (new) | 2 FAIL | 0 |

`test-conversation-context` covers:

- pineapple/orange;
- greeting recall with an unrelated older summary;
- fact versus conversation;
- specialist continuity and cross-specialist continuity;
- a code-answered turn;
- discard, recreate and ask the purpose;
- several revisions, then recreate the latest;
- two discarded drafts after unrelated turns (both in context under their own ids; nothing created or sent while it is unclear);
- a cut body marker;
- discard and forget (body gone, refusal, nothing recreated);
- topic transitions;
- a failed model turn (his message is kept);
- a code reply Telegram refused (not recorded);
- a model reply Telegram refused (marked unseen);
- the inbox worker's failed delivery (marked) and a successful one (untouched);
- forwarded text not stored as his;
- 20-turn truncation (the specialist window bounded at 30 messages, about 5,500 characters, with the latest kept);
- F03.

Every check looks at the context the scripted model actually received, or at stored rows and Gmail effects.

**Affected suites.** Run via `npm run test:<name>` with a watchdog.

These pass:

- execution (reliability, boundaries, restart, intent), inbox-guards, deploy-runtime, telegram-turn;
- cross-turn-context, phase5-safety, conversation-context, phase5-recipients, scheduled-edits;
- calendar-dates, pending-drafts, create-meeting, delete-calendar;
- agent-routing, agent-engine, security, stage7, stage11;
- direct-send, proactive-context, memory, no-model-ids, receipt;
- agent-scenarios, followup-removal, sequences, sequence-send, contacts;
- chat-history, fold-truncation, email-grounding, message-embeddings.

These still fail at the **same assertion as at base**. They are pre-existing:

- selected-draft `:238`
- draft-fidelity T04 "subject changed, body kept exactly"
- command-send `:668`
- context-search section 4 "the draft is revised". A temporary copy without that one assertion passes every later section. The copy was deleted.
- people-from-records `:329`
- goal-delegation `:293`
- workflow-boundaries: the same `editedIds` assertion, at `:387`
- optimizations "compression needed no model call of its own"
- search-everywhere `:113`. Newly run in this stage; it fails at `f227a8e` too.

**Tests converted, not weakened:**

- `test-optimizations`: the specialist-window contract (bounded, newest kept, summary whole).
- `test-cross-turn-context`:
  - the retrieval unit tests are removed along with the retrieval;
  - the attacker memory-injection check is kept;
  - F03: wording never replaces the open draft.
- `test-draft-fidelity`: T01, T02, T04, T09, T37–T39 now assert that no code question or keyword evidence is produced before the model.
- `test-workflow-boundaries`: the prefetch block becomes a `noteCalendarReference` check.
- `test-context-search`:
  - sections 0, 5 and 6 assert no search before the model;
  - section 9 plays the cancel through `discard_pending_draft`.

**Limitations.**

- A true process restart is not simulated. Conversation rows are durable SQLite rows, and the recreate-after-restart case reads them the same way.
- A code-answered turn detects whether the model loop already stored it by checking for a user row saved after the turn began. Owner updates run one at a time (`telegram_runtime.drain`), so that is sound for owner turns. A B07 deferred workflow only saves assistant rows, so it cannot confuse the check.
- Undelivered replies are matched to their stored row by text, within the last 20 messages or the current turn. A reply with outcome lines added (`renderEmailOutcomes`) still matches, because the stored prose sits inside the sent text.
- The specialist window costs up to about 4,000 more input tokens per specialist call than the gated version did, when the chat is busy. It adds no model calls.
- Live model behaviour, such as recreating from the stored card or asking when two discarded drafts are ambiguous, is verified only with the scripted model. It needs the live validation plan.

## Stage 4 verification

`npx tsc --noEmit` passes.

| Suite | At `28e0fcc` | On the branch |
| --- | --- | --- |
| `test-tool-outcomes` (new) | 6 behavioural FAIL; the guard lists 28 untagged sites | 0 |

**These pass** (log directory `stage4-suites`):

- tool-outcomes, receipt, reply-checker, anti-laziness, latest-release;
- agent-engine, agent-routing, agent-scenarios, a2a-v1, a2a, deferred-workflow;
- execution, telegram-turn, stage5, stage7;
- ignore-bill, ignore-registry, ignore-answer, ignore-lifecycle;
- sequences, sequence-send, sequence-writer, reset-sequence-timezones;
- scheduled-edits, calendar-dates, create-meeting, delete-calendar, meeting-reminder;
- direct-send, email-format, security, multi-documents, document-caption;
- cross-turn-context, phase5-safety, conversation-context, phase5-recipients.

**These fail at the same pre-existing assertion:**

- goal-delegation `:293`
- workflow-boundaries `:387`
- command-send `:668`
- optimizations "compression needed no model call"

## Review round 1 (Codex), fixed

| PR | Finding | Fix | Evidence |
| --- | --- | --- | --- |
| #60 | **P1.** `change_meeting_attendees` invited any address the model supplied, and remembered it as a contact. | The address is verified with `resolveCommandAttendee`, the same rule as `add_calendar_attendee`: his words, his confirmed contacts, or resolved earlier on the workflow. Anything else is refused. | `test-phase5-safety`. At `f227a8e` the invented address was invited (1 patch). Now it is refused, and a typed address is still invited. |
| #60 | **P2.** `referencePhrase` stripped the guest's name from the meeting field. "Remove Meera from the Meera meeting" removed her from the *active* Design review. | The meeting field is matched as written. A title word scores 8 and a guest-name-only word scores 7, so the named meeting wins. | `test-phase5-safety`. At `f227a8e` Design review was patched. Now Meera 1:1 is. |
| #61 | **P2.** Forgetting a draft left it in a running summary it had already been folded into. | The summary is cleared in the same transaction when a rewritten row is at or below `until_id`. No re-fold and no model call. The tool's reply now says exactly what was cleared. | `test-conversation-context`: 2 FAIL without the fix, 0 with it. A summary that never held the draft is kept. |

## Review round 2 (Codex), fixed

#62 had no findings at `ff689b4` or `777f4f7`.

| PR | Finding | Fix | Evidence |
| --- | --- | --- | --- |
| #60 | **P2.** With a new meeting with Meera pending, "Remove Meera from the Acme meeting" was taken by `applyOwnerContextTurn`'s pending-meeting removal. That shortcut drops the "from …" clause, so Meera came off the pending meeting and the booked Acme sync was unchanged. Before F02, the named meeting was bound first. | bot.ts binds the named meeting first with `bookedMeetingNamed`, the same binder `change_meeting_attendees` uses. If it resolves to a booked meeting, the shortcut stands aside and the model's tool changes that meeting. An unnamed removal, or one naming the pending meeting's own title, still changes only the pending meeting. If the check fails, code does not decide. | `test-phase5-safety`: 3 FAIL at `a5179f9`, 0 at `dfe03b4`. The two pending-meeting cases pass at both. |
| #61 | **P2.** The card's Edit button runs `runAgent` with `saveUserMessage: false`, but the reply is still stored. The recorder then appended his words after the reply and stored the reply a second time. | A run that stores only its reply, inside his turn, stores his own words first (`saveOwnerMessageFirst`). Runs that store neither, and runs outside an owner turn, are unchanged. | `test-conversation-context` taps the real Edit button: 2 FAIL at `c3d810a` (reply, his words, reply), 0 at `e00b407`. |

**Noted, not changed.** The pending-meeting removal shortcut reads "Remove Meera." (with a full stop) as the name "Meera.", which matches no guest. The turn then goes to the model. This is unchanged since before Phase 5 and is harmless.

## Review round 3 (Codex), fixed

#60 had no findings at `dfe03b4`, and #62 none at `47ad533`.

| PR | Finding | Fix | Evidence |
| --- | --- | --- | --- |
| #61 | **P2.** `finishReply` marked an undelivered reply by text, against the newest assistant row in the last 20 messages. The inbox worker keeps running updates while the sender works, so with two queued "Done." replies, the older reply's failed delivery marked the newer, delivered one as unseen. | `inUpdate` notes the newest conversation row when its update begins. `queueReply` binds the reply to the row this update stored it as, in a new nullable `telegram_inbox.message_id`. `finishReply` marks exactly that row, or nothing when none is bound. No schema bump: a 1187f56 database gains the column at schema 2, and 1187f56 reopens it unchanged. | `test-conversation-context` drives the real inbox: 4 FAIL at `e00b407` (no row bound, and the wrong reply marked), 0 at `c04fd34`. execution, latest-release, inbox-guards, telegram-turn and deploy-runtime pass. |

After the round 3 merge (`6096a53`), the integrated head passes these suites:

- tool-outcomes, conversation-context, phase5-safety, phase5-recipients;
- cross-turn-context, telegram-turn, execution, latest-release, inbox-guards;
- receipt, reply-checker;
- stage7, calendar-dates, scheduled-edits;
- security, agent-routing, agent-engine, sequences.

`npx tsc --noEmit` passes.

After the round 1 merges, the integrated head passed these suites:

- tool-outcomes, conversation-context, phase5-safety, phase5-recipients;
- cross-turn-context, telegram-turn, execution;
- receipt, reply-checker;
- stage7, calendar-dates, scheduled-edits;
- security, agent-routing, ignore-lifecycle, sequences.

After the round 2 merges (`e3b72d6`), the integrated head passes these suites:

- tool-outcomes, conversation-context, phase5-safety, phase5-recipients;
- cross-turn-context, telegram-turn, execution;
- receipt, reply-checker;
- stage7, calendar-dates, create-meeting, scheduled-edits;
- security, agent-routing, agent-engine;
- ignore-lifecycle, sequences, anti-laziness.

`npx tsc --noEmit` passes.

**Known limitation, documented in the tool reply.** Forgetting a draft clears its card and tool records and any summary that holds it. Messages where he or Aadi repeated the content are unchanged.

## Stage 5: integrated state

All three PRs are stacked: #60 → #61 → #62. The integrated head is the #62 head, and the suites above ran on it with every stage applied. Docs:

- `docs/PHASE5_REPORT.md` (§30)
- `docs/PHASE5_LIVE_VALIDATION_PLAN.md` (§29)
- `docs/Aadi_Handoff.md`

## Next step

1. Independent review of #60, #61 and #62, and of the combined diff `f152739..<#62 head>`.
2. Address review findings, commit by commit, re-running the suites listed here.
3. After the owner authorizes: merge in order, deploy (`npm run deploy -- <sha>`), then run the live validation plan.
