# Phase 5 report: conversational context, architectural correctness and execution safety

This report is the deliverable for plan V3 §30. The full record (baselines, logs, every converted test and decision) is in `docs/PHASE5_CHECKPOINT.md`. The live test plan is `docs/PHASE5_LIVE_VALIDATION_PLAN.md`.

**Nothing is merged or deployed. Independent review of each PR and of the combined stack is required first.**

## 1. Executive summary

Aadi lost the conversation it had just had. There were four reasons:

- specialists got chat history only when a regex matched their request;
- keyword-triggered retrieval and a Gmail prefetch replaced the model's reading with a code-written question;
- turns answered in code were never stored;
- the draft cards he was shown existed only in Gmail.

Two P0 safety defects let regexes act before any model read his message:

- "… and don't send it" deleted the open draft (F01);
- a bare "Add Priya" re-invited guests to a days-old meeting (F02).

Tool results were classified as done or not done from their first words (F05). As a result, a failed calendar change could be reported as "Done".

Fixes, in three stacked draft PRs:

- **#60:** removes the pre-model regex actions and adds a structured attendee tool.
- **#61:** keeps one bounded, wording-independent projection of the recent conversation for every turn and every agent:
  - draft cards and code answers are stored as conversation;
  - undelivered replies are marked as unseen;
  - the keyword retrieval is deleted;
  - the open email can no longer be replaced from his wording;
  - his recent "Which Hardik?" answer now breaks the same tie.
- **#62:** records each tool call's status where the outcome is known. Receipts, de-duplication and the reply checker use that status instead of the text.

There are no new agents, classifiers, stores or model calls.

## 2. Starting baseline

| Item | Value |
| --- | --- |
| Production | `1187f565a9b7c994efd8bc93340f74b2f1e0372e` (PR #58 + #59), deployed 2026-12-05 14:18:08Z, schema 2 |
| Development base | `main` `1187f56`, plus `f152739` (the deployment record, docs only) |
| Production data | Not accessed. All reproduction used in-memory SQLite, counting fakes and a scripted model. |

## 3. Root causes of the continuity failures (all reproduced)

| Symptom (production evidence) | Root cause |
| --- | --- |
| Pineapple and orange recall failed (B04 C) | A specialist got the last exchange only when `FOLLOW_UP`/`ANSWER_LIKE` matched (`src/agents/context.ts`). "Reply …" reached the Email agent with no history. |
| Greeting recall surfaced Soham's reminders (B04 A) | F04: `HISTORY_CUE` ("our conversation") ran keyword retrieval and 2 Gmail searches before the model. A tie made code reply "I found more than one match. Which one?" with 0 model calls. |
| Code-answered turns were forgotten | Pre-route replies (a calendar reference, a listing) were never written to `messages`. |
| Recreating a discarded draft lost its body (B01); its purpose was unknown (B03) | The card he was shown was not conversation, so after the discard nothing held what it said. |
| "Write that email more formally" lost the open draft (F03) | `freshDraft` replaced the open email's state with an empty one waiting for a recipient. |
| His "Which Hardik?" answer didn't carry over (B02) | His one-hour pick was only an address source, never a tie-break, and was never used in the conversation tier. |

## 4. Before and after

**Before.**

- Aadi saw a folded 30-message window.
- Specialists saw nothing, or the last exchange clipped to 700 characters.
- A keyword list decided whether older chat and Gmail were fetched, and code could answer in place of the model.
- What he was shown on cards and in code replies was not in `messages`.

**After.**

- Every owner turn, whichever path answers it, is in `messages` along with the cards he was shown (`src/conversation_record.ts`).
- Aadi keeps its folded window.
- Every specialist gets the same bounded window: 30 messages, 4,000 characters each, 16,000 in all, newest first, always the latest exchange, with tool output as references.
- Older chat is the model's choice of `search_history`.
- No code decides from his wording which past to fetch.

## 5. Context persistence and retrieval

- **Write.** `recordOwnerTurn` wraps each owner-typed turn. If the model loop or a direct answer already stored the turn, it adds only the cards shown. Otherwise it stores his words, the cards, then the replies Telegram accepted.
- **Draft cards.** `queueDraftApproval` stores `[Draft shown to Vishnu for approval · draft <id> · <account> mailbox]` with To, Cc, Subject and the body, cut at 4,000 characters with a marker.
- **Delivery.** A refused reply is marked "[Not delivered by Telegram: Vishnu has not seen this reply]". On the direct path the turn record does this; on the B07 inbox worker `finishReply` calls `markReplyUndelivered`.
- **Forgetting.**
  - `/reset` clears everything.
  - `discard_pending_draft` with `forget_content` rewrites that draft's card and tool rows (exact id) and deletes their embeddings, in one transaction.
- **Read.** `historyForAgent` serves Aadi; `historyForSpecialist` serves specialists. Neither depends on the wording.

## 6. Memory layers

| Layer | Holds | Owner |
| --- | --- | --- |
| Recent conversation | His turns, replies he saw, cards he was shown | `messages`, `conversation_record.ts` |
| Episodic | Older chat: the running summary, plus `search_history` on demand | `chat_history.ts`, the model |
| Semantic | Durable facts and preferences | memories (`memoryContextLine`), unchanged |
| Operational | Open email, approvals, the active meeting, contact picks, scheduled sends | pending action, approvals, `activeMeetingNote`, `contact_choices` |

The prompts rank them: recent messages and current records come before the summary.

## 7. P0/P1 defect inventory

The P0/P1 defects, and where each was fixed:

| ID | Pri | Status |
| --- | --- | --- |
| F01 | P0 | Fixed in #60 |
| F02 | P0 | Fixed in #60 |
| B04 | P1 | Fixed in #61 |
| B01 | P1 | Fixed in #61 |
| B03 | P1 | Fixed in #61 |
| F03 | P1 | Fixed in #61 |
| F04 | P1 | Fixed in #61 |
| B02/F18 | P1 | Fixed in #61 |
| F05 | P1 | Fixed in #62 |
| F06 | P1 | Specialist history fixed in #61. Regex routing is deferred to Phase 7; a misroute no longer loses context. |
| F17 | P1 | Fragmented objective state. Deferred to Phase 7; its continuity symptom is removed by #61. |
| ownerText TypeError | — | Established as the PR #54 duplicate import. Fixed by `577d5c6`. Not present in production `1187f56` or on these branches. |

For the A–E classification of F01–F24 and the backlog, see the checkpoint.

## 8. Corrections

The per-file detail is in each PR body and in the checkpoint:

- **#60** (`f227a8e`):
  - removed the regex cancel branch (`correctionOfEmail` → `retireOwnerDraft`) and `tryReviseReferencedMeeting`;
  - added `change_meeting_attendees` (structured, owner-only, external, never retried);
  - an unnamed meeting binds only within 12 h;
  - discard and cancel refusals now say why.
- **#61:** see sections 4 and 5. Also F03 (no email shell from wording in the owner chat) and B02 (the same-name pick breaks a tie, after the PR #59 filtering).
- **#62:**
  - added `ToolStatus` and `toolOutcome`;
  - `ToolOutcome.status` is required in the dispatcher;
  - receipts and the checker map from it;
  - non-email tools are tagged at source;
  - a static guard checks for untagged not-done wordings.

## 9. Production failures reproduced in controlled tests

| Failure | Test | Baseline | After |
| --- | --- | --- | --- |
| F01, F02 | `test-phase5-safety` | 18 FAIL at `f152739` | 0 |
| B04, B01, B03, F03, undelivered replies | `test-conversation-context` | 29 FAIL at `f227a8e` | 0 |
| B02 | `test-phase5-recipients` | 2 FAIL at `f227a8e` | 0 |
| F05 | `test-tool-outcomes` | 6 behavioural FAIL and 28 untagged sites at `28e0fcc` | 0 |
| ownerText | `test-telegram-turn` (from `577d5c6`) | TypeError on every message at `9b1c19d` | passes |

## 10. Security and authorization

- No check is weakened:
  - owner gates, shown-set checks and `turn.confirmation` requirements are unchanged;
  - recipient verification and the PR #59 independent-source filtering are unchanged;
  - idempotency is unchanged.
- The new tool `change_meeting_attendees` is owner-only, external, never retried, forbidden to jobs, and needs the owner's own chat message.
- Cancelling and discarding now happen only through owner-only tools the model chooses. Forwarded and non-owner text reaches nothing (tested).
- Forwarded text is never stored as his words.
- Stored draft bodies are what he was already shown in the same chat. `forget_content` removes them on request.
- F05 can only lower a claim. Receipts that were wrongly `ok` are now failed, refused or no_op.

## 11. Database and migration

- **One additive column**, with no schema bump; schema 2 is unchanged. `telegram_inbox.message_id INTEGER` (nullable) is added with the existing `tableHasColumn`/`ALTER TABLE … ADD COLUMN` pattern (#61, review round 3). It binds a queued reply to the conversation row it was stored as.
- **Migration, verified on a scratch database.** A database created by `1187f56` gains the column on first open by the Phase 5 code, with `user_version` staying 2. `1187f56` then reopens the same database unchanged. Rows queued before the upgrade have no `message_id`, so a failed delivery among them marks nothing.
- New rows go into the existing `messages` table.
- `markReplyRowUndelivered`, `markReplyUndelivered` and `forgetShownDraftContent` update existing rows. The FTS triggers keep search in step.
- Rolling back to `1187f56` stays possible. The extra rows are ordinary assistant messages, and 1187f56 ignores the extra column.

## 12. Context and performance

| Measure | Before | After |
| --- | --- | --- |
| Specialist history | Nothing, or at most the last exchange (about 4 messages, 700 characters each) | Bounded window: up to 30 messages and 16,000 characters (about 4,000 tokens). A 20-turn chat measured 30 messages and 5,515 characters. |
| Gmail calls from history wording | Up to 2 searches plus up to 5 `messages.get` (5 s cap) per matching message | 0 |
| Model calls per turn | Unchanged | Unchanged. Greeting recall asserts exactly 1 model call. |
| Extra writes per turn | None | One user row and the reply rows on code-answered turns; one assistant row per draft card |

## 13. TypeScript

`npx tsc --noEmit` passes on each branch head.

## 14. Targeted regression evidence

See the "verification" sections of the checkpoint for each stage.

Every suite listed there passes, except these, which fail at the **same assertion at their base commit** and are therefore pre-existing:

- selected-draft `:238`
- draft-fidelity T04
- command-send `:668` (the known authorization fixture)
- context-search section 4 (later sections verified separately)
- people-from-records `:329`
- goal-delegation `:293` (the known raw-reply fixture)
- workflow-boundaries `editedIds`
- optimizations "compression needed no model call"
- search-everywhere `:113`

## 15. Mock side-effect counts (from the assertions)

- **F01**, the production revise wording:
  - Gmail deletes: 1 before, 0 after.
  - Updates: 0 before, 1 after.
  - Model calls: 0 before, at least 1 after.
- **F02**, a bare "Add Priya":
  - Calendar patches with `sendUpdates: "all"`: 1 before, 0 after.
  - A named meeting through the tool: exactly 1 patch.
- **B01**, recreate: drafts created +1, emails sent 0, one new approval card. With forgotten content: 0 created.
- **B04 A**: Gmail searches 2 before, 0 after.
- **F03**: drafts updated +1, created +0. The open draft keeps its id, recipient and subject.
- **F05**: calendar patches 0, and no "Done" line.

## 16. Unresolved defects and coverage gaps

- Only the scripted model was used. Live model behaviour still needs the live plan: recreating from the stored card, asking when two discarded drafts are ambiguous, and picking `search_history`.
- A true process restart is not simulated. Rows are durable SQLite rows.
- Backlog: F06 routing, F07–F12, F14, F16, F17, F19–F24 (see the checkpoint). F10 and F11 still answer or act in code, though their turns are now recorded.
- Forgetting a draft clears its card and tool records and any folded summary. Messages where he or Aadi repeated the content are unchanged, and the tool's reply says so.
- Tools not tagged in #62 still rely on the fallback convention. The guard covers the not-done wordings in use today.
- The pre-existing failures in section 14 still block parts of those suites. Later sections were verified separately where they mattered (context-search).

## 17. Commits

| PR | Branch | Base | Head |
| --- | --- | --- | --- |
| #60 | `phase5/stage2-execution-safety` | `f152739` (`main` `1187f56` plus docs) | `dfe03b4` (two review rounds on top of `f227a8e`; Codex clean at `dfe03b4`) |
| #61 | `phase5/stage3-conversation-context` | #60, merged in | `c04fd34` (three review rounds on top of `28e0fcc`) |
| #62 | `phase5/stage4-tool-outcomes` | #61, merged in | see the PR |

Codex review round 1 raised one P1 and two P2 findings:

- an unverified guest address the model passed;
- a guest's name stripped from the meeting reference;
- a forgotten draft left in a folded summary.

Round 2 raised two more P2s:

- the pending-meeting removal shortcut took a removal that named a booked meeting;
- an Edit-button turn stored the reply ahead of his words, and twice.

Round 3 raised one P2 on #61:

- a failed queued delivery could mark another turn's identical reply.

#62 had no findings in any round, and #60 none at `dfe03b4`. All six findings are fixed, each with a test that fails before the fix and passes after it (checkpoint, "Review round 1" to "Review round 3").

## 18. PR dependencies

#60 ← #61 ← #62. Each is a draft stacked on the previous one. Review in order, then review the combined diff `f152739..<#62 head>`.

## 19. Independent review instructions

1. For each PR, check out the exact head and run `npx tsc --noEmit`. Then run the PR's suites: `npm run test:<name>` for phase5-safety, conversation-context, phase5-recipients, tool-outcomes, plus the affected suites listed in the checkpoint.
2. Confirm that each pre-existing failure fails identically at the PR's base.
3. Look in particular at:
   - that no owner gate, shown-set check or recipient rule changed (#60, #61);
   - that nothing triggers an action from his wording before the model (#60, #61);
   - `recordOwnerTurn`'s detection of an already-stored turn (#61);
   - that a queued reply is bound to its own conversation row (`queueReply`, `telegram_inbox.message_id`), and that the in-turn path stays bounded to the turn (#61);
   - that every `ToolOutcome` construction sets a status, and that email recoveries still take precedence (#62).
4. Review the combined stack.
5. Merging and deploying each need the owner's separate authorization.

## 20. Production validation plan

See `docs/PHASE5_LIVE_VALIDATION_PLAN.md`. It is split into read-only, draft-only and external-effect tests; every external effect needs authorization at the time it is run.
