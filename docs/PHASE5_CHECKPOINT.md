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
| 2: execution safety (F01, F02) | `phase5/stage2-execution-safety` | `f152739` | `f227a8e` | #60 (draft) |
| 3: conversational context (B04, B01, B03, F03, F04, B02) | `phase5/stage3-conversation-context` | `f227a8e` (stacked on #60) | see PR | _pending_ |
| 4: structured tool outcomes (F05) | _not started_ | | | |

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

## Next step

1. Stage 3: commit, push, open a draft PR stacked on #60, request a Codex review.
2. Stage 4: F05 structured tool outcomes and the `ownerText` TypeError.
3. Stage 5: integrated regression, docs, the live validation plan and the final report.
