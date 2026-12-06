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
| 2: execution safety (F01, F02) | `phase5/stage2-execution-safety` | `1187f56` | _pending commit_ | _pending_ |
| 3: conversational context | _not started_ | stage 2 head | | |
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

### Stage 3 and later

| ID | Status |
| --- | --- |
| B04 | Root causes identified from source; reproduction is the next step. |
| B01, B03 | Root causes identified from source; reproduction is the next step. |
| F03 | Not started. |
| F04 | Not started. |
| B02 | Not started. |
| F05 | Not started. |
| ownerText TypeError | Not started. |

B04 has three root causes:

1. the specialist history regex gate (`historyForSpecialist`, `FOLLOW_UP`);
2. keyword-triggered retrieval and Gmail prefetch (`HISTORY_CUE`, F04);
3. pre-route replies are not persisted to `messages`.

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

## Next step

1. Commit stage 2, push, open a draft PR and request a Codex review.
2. Start stage 3 on a branch stacked on stage 2.
