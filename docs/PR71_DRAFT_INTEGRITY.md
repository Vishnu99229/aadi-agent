# PR #71: Email draft integrity and execution reporting

Phase 5 manual validation (Tests 17–23, 10 December 2026 IST) exposed three issues. This
document records the read-only production investigation, the root cause of each, the change,
and the manual validation plan. Production at the time: `2e40c60` (PR #70), pid 8967.

The investigation was read-only. It used `messages`, `pending_actions`,
`card_message_recipients`, `agent_tasks` (inline tool-call records, with their exact
arguments), `metric_turns` and `metric_agent_runs`, the app log, and a metadata-only Gmail
`drafts.get`. That Gmail read used a standalone OAuth client with no token saver, and the
token file was unchanged afterwards. No draft was restored, discarded, sent or modified, and
no database row was written.

## 1. P1: contradictory execution reporting (Test 17)

### Evidence

| Time (UTC) | Record | What happened |
|---|---|---|
| 18:42:15 | message 2493 | He asks for a draft to "Hardik at Pinnacle" (30 minutes, calendar-invite line, fallback to next week; do not send). |
| 18:42:17 | `agent_tasks` draft_new_email, **failed** | Input `to: "hardik"`, a name, not an address. The handler threw `to has no email address. Find the address with search_emails or ask Vishnu.` (`src/tools/draft_new_email.ts`). This is a validation step **before** any target was resolved; nothing was written. Log: `email recovery: tool=draft_new_email; reason=refused`. |
| 18:42:18 | resolve_contact | `One match for "Hardik Pinnacle": Hardik Singh <hardik.singh@pinnacle.in>`. |
| 18:42:22 | draft_new_email, **completed** | Input `to: "hardik.singh@pinnacle.in"`. Draft `r-7968462803268278952` created, card (action 74, Telegram 2680) posted. |
| 18:42:24 | message 2498 (stored reply) | `I haven't been able to draft the email yet.` + `Draft is ready for your review — nothing sends until you tap Send.` |
| | `metric_turns` 474 / `metric_agent_runs` | `success=0`, `outcome=failed`, `tool_errors=1`: the turn itself was recorded as failed. |

The model did not write the first sentence: `I haven't been able to draft the email yet.`
is `failureLine(refused, draft_new_email)` (`src/turn_outcomes.ts`). It reached the reply as the
recovery notice of the first call (`recoveryNoticesForOwner`, rendered above the reply by
`renderEmailOutcomes`). The model wrote only the second sentence.

Historical failures did not influence the reply. The journal is per turn (`newEmailTurn`),
the line came from the same turn's first call, and since PR #70 earlier tool rows reach the
model only as a call log with no statuses or results.

### Root cause

1. **Deterministic, primary.** An email write's failure is cleared only by a validated
   `retry_of` link (`resolveRetryOf`), which requires `executionTargetsEqual` on two
   **resolved** targets. A call refused on its arguments before it resolved any target has no
   target, so no later call could ever clear it, even if the model had passed `retry_of`.
   The model did not pass it: the current log has no `retry_of` link at all, linked or rejected.
   The first attempt's line therefore always survived its successful correction. The turn's
   success metric was wrong for the same reason.
2. **Contributing (prompt contract).** `prompts/agents/email.md` told the email specialist
   "for sending and drafting, pass the name as he said it and let that tool resolve it", but
   `draft_new_email` accepts addresses only (only `send_email` resolves names). Test 17 ran in
   Aadi's loop, whose prompt already says to use an exact address, so this line was not the
   trigger here. It is the same contract error, though, and would cause the malformed call in
   the specialist path.

### Change

- **Untargeted refusal**, in `src/email_recovery.ts` (`UntargetedRefusal`, `untargetedRefusal`,
  `correctsRefusal`). When an email write throws a plain argument error before noting any
  target, writes nothing and leaves nothing in doubt (not `not_authorized`, not read-only), the
  dispatcher records it on its execution. For each such refusal it keeps the step it ran in and
  only the identifiers its input carried: the mailbox, the draft or message id, and recipient
  addresses. A name carries none.
- **Correction only by explicit link** (`linkedUntargetedRefusal` in `src/agents/dispatch.ts`).
  The model sees the refusal's execution id and is told to pass it as `retry_of` when it calls
  the tool again for that same email, corrected arguments included. A later call naming the
  refusal in `retry_of` resolves it when every one of these holds:
  - it is the same tool, in the same agent loop, on a **later step** (after the model read the
    refusal, so never a sibling planned beside it);
  - it completes a write;
  - the refused call carried at least one **target-specific identifier**: a draft id, a
    message id or a recipient address (`refusalIdentifiesTarget`). A mailbox alone, or a
    name, is not enough, because it cannot show which email the later call wrote;
  - every identifier the refused call carried (its mailbox included, when it named one)
    agrees with the target this call wrote to;
  - the refusal is still unresolved, and no email write in the turn is in doubt.

  The refusal's recovery is then dropped, and its execution is marked resolved, so
  `markRetried` and `turnSucceeded` treat the turn as done. **Without `retry_of`, nothing is
  linked**, and nothing is linked when the validation fails either: a completed write of the
  same tool is never assumed to be the same email, so the failure line and the failed-turn
  metric stay. Retry links to targeted failures work exactly as before. (Earlier revisions
  first paired a refusal with any later completed call automatically, then accepted a link
  when nothing the refusal named disagreed. Both are removed: a same-tool success may be a
  different email, and a refusal that named nothing checkable proves nothing.)
- **Failure lines describe the attempt, not the request** (`failureLine` in
  `src/turn_outcomes.ts`, and its fallback in `email_recovery.ts`). The old wording spoke for
  the whole task ("I haven't been able to draft the email yet."), so it contradicted a later
  call that did the job. Each line now says what happened to that one attempt:

  | Status | Before | After |
  |---|---|---|
  | refused | I haven't been able to draft the email yet. | An attempt to draft the email stopped before it changed anything. |
  | failed | I couldn't draft the email. | An attempt to draft the email didn't go through. |
  | uncertain | I can't confirm I managed to draft the email, so please check before trying again. | I can't confirm an attempt to draft the email went through, so please check before trying again. |
  | (no action words) | One of the changes I tried hasn't gone through yet. / didn't go through. | A change I tried stopped before it changed anything. / didn't go through. |

  The evidence is unchanged. Every unresolved failure still gets its line from the records,
  the line is never withdrawn without a validated link, and the failed-turn metric still
  counts it. Only the claim the line makes changed: it no longer says the whole task is
  undone, so it stays true beside a card or delivery that a later call produced. The
  read-failure line ("I couldn't look something up just now, so part of this may be
  missing.") already described its own effect and is unchanged. Nothing reads the model's
  reply.
- **Test 17 itself.** Its refused call named only "hardik", so it carried no target-specific
  identifier, and **even an explicit `retry_of` does not clear it**. The turn stays recorded
  as failed, and its line stays above the reply. It now reads "An attempt to draft the email
  stopped before it changed anything.", which is true beside "Draft is ready for your review"
  and the card. The malformed call itself is reduced at the source:
  - `email.md` and the `draft_new_email.to` description tell the model to find the address
    before drafting;
  - the recovery hint tells it that such a refusal is never cleared, so its reply must say
    what happened to that attempt.
- **Retry guidance.** The recovery block and the `retry_of` description now cover a corrected
  attempt: pass `retry_of` for another attempt at the same email, never for a different one,
  keeping the draft id, message id or addresses the refused attempt named.
- **Delegated runs** (`agent.ts` credit). A specialist run's resolved failures are cleared in
  Aadi's journal too (`clearResolvedRecoveries`), so a failure a delegated run resolved is no
  longer re-shown when its runs are credited back. This also applies to `retry_of` links, which
  had the same gap.
- `email.md`: `send_email` resolves names; `draft_new_email` takes the one address a lookup
  returned for the person he named, or asks. The description of `draft_new_email.to` says the
  same.

No reply checker, rewriting, phrase filter or extra inference: the rule reads dispatcher records
only.

## 2. P2: subject and body consistency (Test 18)

### Evidence

- 18:44:11, message 2499: "Change the discussion duration to 20 minutes and remove the sentence
  about sending a calendar invite. Keep everything else unchanged."
- `agent_tasks` update_draft input: `{draft_id, body, base_version}`, with **no subject**. The
  result reports `changed: ["body"]` with subject "Availability tomorrow for a 30-minute
  discussion". The model then asked whether to change the subject, and changed it only after
  "Yes" (18:45:40, `{draft_id, subject}`).

### Root cause

Every instruction the model reads for a revision was framed per **field**:
- `update_draft` description: "Pass only the fields his current message changes";
- `system.md` / `email.md`: "Pass only the fields he asks to change";
- the ACTIVE EMAIL instruction: "passing only the fields he asks to change";
- the Edit-tap instruction: "passing only the fields his changes touch: omit body when he did
  not ask to change the body".

He asked to change the duration, a fact that lives in both the subject and the body. Read
literally, with "keep everything else unchanged", the subject was a field he did not name.

### Change

The same guidance, in every place the model reads it: `update_draft` (description and `subject`),
`system.md` and `_core.md` (Revising a draft), `system.md` and `email.md` (draft_new_email
paragraph), the ACTIVE EMAIL instruction (`action_context.ts`) and the Edit-tap instruction
(`approvals.ts`). The guidance says:
- His change is to the email, not to one field.
- When the subject states something he changes in the body, or the reverse, pass both, revised
  to agree.
- Everything his change does not touch stays exactly as it is. "Keep everything else unchanged"
  never keeps the old version of what he just changed.
- Ask only when it is genuinely unclear whether a part is affected.

This is model reasoning by design. There is no duration matching, keyword rule or
classification stage. Body-version protection, `body_edits` and selective revision are
unchanged.

## 3. P1: unauthorised replacement of an existing draft (Test 22)

### Evidence

| Time (UTC) | Record | What happened |
|---|---|---|
| 18:42:23 | action 74, card 2680 | Draft `r-7968462803268278952` (work) to Hardik. Updated twice (Tests 18 and 19). |
| ~21:45 | log `Approval action 74: status -> expired` | The card went stale (3 hours untouched, `DRAFT_STALE_MS`). |
| 23:57:30 | action 75, card 2689 | Test 21 `update_draft` (11:30 am slot) re-registered the same draft, which gave it a new card and a new pending row. |
| 23:59:25 | message 2516 | "Create a separate new email draft to Hardik … Do not modify the existing draft or send either email." |
| 23:59:28 | draft_new_email, **completed** | Draft `r592584079883984488`, action 76, card 2692. Tool result: `… draft_id: r592584079883984488` + `Replaced your earlier draft to Hardik Singh.` |
| | action 75 | `status = superseded`. Its card was edited to "Replaced your earlier draft to Hardik Singh. That draft was replaced by a newer one." with no buttons. |
| 23:59:31 | message 2520 | The model repeated the code's notice, then claimed "the 11:30 am one stays as it was", contradicting the tool result. |
| 00:01:20 | Test 23 | Only action 76 was in the pending set, so only one draft was shown. |
| Gmail (read now) | `drafts.get` metadata | **Both drafts still exist** in the work mailbox's Drafts. `r-7968462803268278952`: "Availability tomorrow for a 20-minute discussion"; `r592584079883984488`: "Request for a 60-minute discussion next Friday". |

So the original was **superseded locally, not deleted from Gmail**. Its row and card are
closed, and Aadi no longer offers it, but the Gmail draft is intact, including its Test 21
11:30 am body.

### Root cause

The implementation enforced the replacement; the model did not request it.
`registerPendingDraft` (`src/db.ts`), which runs for every card, called
`supersedeOverlappingDrafts(account, to)`. That closed every other pending draft in the same
mailbox whose To shared any address with the new draft. This was the one-draft-per-recipient
rule from 70fcac8 ("Keep one live email draft per recipient"), which had five enforcement
points:

- `registerPendingDraft`: superseded overlapping drafts on every new or refreshed card, and
  superseded an older draft being edited if a newer one went to the same person;
- `settleDraftDelivery`: on any delivery, superseded every other pending draft to the same
  people;
- `supersedeDraftIfReplaced`: at send time, refused to send an older card if a newer draft
  went to the same people;
- `olderDuplicateDrafts` / `reconcilePendingDrafts`: hid and then superseded older duplicates
  in the pending lists, delivery claims, card taps, the expiry sweep and every queued card;
- `showReplacedDrafts`: wrote "Replaced your earlier draft to …" into the tool result, the
  new card and the old card.

The schema has no constraint for this, and there is no Gmail-side deletion; it was purely this
application logic.

### Change

Each draft is its own approval, identified by its Gmail draft id and mailbox:
- `registerPendingDraft` touches only its own draft id. `settleDraftDelivery` closes only the
  delivered draft. `supersedeDraftIfReplaced`, `reconcilePendingDrafts`,
  `olderDuplicateDrafts`, `supersedeOverlappingDrafts`, `showReplacedDrafts` and the
  notice plumbing (`onReplaced`, `replacementNotice`, `replacedDrafts`) are removed.
- The pending lists (`listPendingPostedCards`, `listDraftsShownBefore`) and the delivery claim
  no longer hide a draft because another one goes to the same people.
- A draft leaves the pending set only through its own outcome: sent from its card or by id,
  discarded by id, or expired.
- Replacing a draft is explicit. When he asks for it, the model creates the new draft and then
  discards the old one with `discard_pending_draft(draft_id)`. That is an existing,
  owner-only, id-targeted tool that also deletes the Gmail draft. No new tool or argument.
- Ambiguity is the model's to resolve from the records it already gets. PENDING DRAFTS lists
  every draft with its id, To, Cc and subject. A send, change or discard picks a draft by what
  he said (subject, content, or the card he replied to), and if more than one still fits it
  asks, naming each by subject. Code still requires an explicit `draft_id` for update, send and
  discard, and a reply to a card confirms only that card.
- The discard confirmation names the subject ("Discarded the draft to Hardik Singh on '…'.")
  so it says which of two drafts went.
- **Text sends and schedules while another draft is waiting** (`otherDraftsAwaitingApproval`
  in `src/approvals.ts`). With more than one draft waiting, the model's choice of draft is
  never the approval by itself, whoever the drafts go to. Code never reads his words. When
  any other draft is waiting on its approval card (pending, posted and not stale, in either
  mailbox), a text request never delivers or schedules a draft:
  - **sending** (`sendPendingDraftByText`, behind `confirm_send_pending_draft` and "edit and
    send"): the chosen draft's own card is posted again, showing its recipients and subject.
    The reply is "Not sent: 3 drafts are waiting for your approval. Tap Send on the card for
    '<subject>' to <recipient> to send that one.", and his tap is the approval;
  - **scheduling** an existing draft by text (`send_email` with `send_on` and `draft_id`): the
    schedule is held on its Confirm card. The text reads "Ready to schedule '<subject>' to
    <names> for <when>, but 3 drafts are waiting for your approval. Tap Confirm to schedule
    this one.", and nothing is scheduled until his tap.

  The only exemption is a message that is a direct Telegram reply to that draft's own card.
  The card identifies the draft, and a reply to a different card is refused, as before. An
  Edit tap is not a reply: an earlier revision of this document said it was exempt, but the
  code never treated it so, and a send after an Edit still needs the tap or a reply. Taps on
  Send and Confirm are unchanged. With one draft waiting, nothing changes.

  The guard covers every path that picks an existing draft: sending and scheduling. These
  pick none, so they are outside it:
  - a new email composed by `send_email` (no `draft_id`);
  - `sendCreatedDraftNow`, which sends only the draft its own `draft_new_email` or
    `draft_reply` call just created, and only while send-on-command is off.

  `editAndSendPendingDraft` passes its own card as the reply, but nothing in `src` calls it.
  No keyword rule, reply checker or extra stage: the check reads the pending records and the
  replied-to card only.

Duplicate execution is still prevented where it really is the same operation:
- a Telegram update is processed once (`telegram_inbox` identity), and a started turn is never
  re-run;
- the dispatcher never runs the same write twice in a turn (`doneWrites`, `inflight`);
- a repeated send command reuses its card (`command_key`);
- a send to someone emailed in the last 30 minutes is held on its card;
- the recipient delivery lock stops two concurrent sends to the same person.

A new owner message asking for another draft is an intentional new draft.

Legacy rows superseded under the old rule stay closed. A tap on such a card still answers
"That draft was replaced by a newer one.", and `superseded` remains a valid status.

## Architecture: before and after

| Concern | Before | After |
|---|---|---|
| New draft to someone with a pending draft | Old draft superseded automatically; "Replaced your earlier draft" shown | Both pending, each with its own card |
| Sending one of them | Every other draft to the same people superseded | Only the sent draft closes; a second send within 30 min is held by the recent-send card |
| Editing an older draft when a newer one exists | Older draft superseded instead of refreshed | Older draft refreshed in place |
| Replacing a draft | Implicit, by recipient overlap | Explicit: new draft plus `discard_pending_draft` by id, only when he asks |
| Card actions | By card's action id (unchanged) | Same; no card can be closed by another draft |
| Text "send" or schedule of a draft while any other draft waits | Sent or scheduled if the model named it | Never from text alone: the draft's card is posted again (send) or the schedule is held on Confirm. Only a direct reply to that card is exempt |
| Failure line beside a later success | "I haven't been able to … yet.", read as the whole task undone | "An attempt to … stopped before it changed anything." (or "didn't go through"): the attempt only, still shown, still counted |
| A malformed email-write call later corrected | Failure line stayed, even with `retry_of` (no resolved target to compare); turn recorded failed | Resolved only when the correction names it with `retry_of`, the refusal carried a draft id, message id or address, and every identifier agrees (same tool, later step); otherwise the line stays |
| Revision guidance | Per field ("only the fields he asks to change") | Per change: subject and body revised to agree |

## Changed files

| File | Change |
|---|---|
| `src/db.ts` | Remove recipient-overlap supersession (`supersedeOverlappingDrafts`, `olderDuplicateDrafts`, `reconcilePendingDrafts`, `supersedeDraftIfReplaced`, helpers, `draftCardMessageIds`). `registerPendingDraft` returns `{ action? }`; `settleDraftDelivery` returns `void`; lists and the delivery claim stop filtering |
| `src/approvals.ts` | Remove `showReplacedDrafts` / reconcile calls / send-time supersede / notice plumbing; Edit-tap revision instruction; discard confirmation names the subject; `otherDraftsAwaitingApproval` and the text-send guard in `sendPendingDraftByText` |
| `src/command_email.ts` | Remove replacement-notice plumbing; scheduling an existing draft by text is held on Confirm while any other draft waits, unless his message replies to that draft's card |
| `src/security/command_send.ts` | Remove replacement-notice plumbing |
| `src/tools/draft_new_email.ts`, `draft_reply.ts`, `update_draft.ts` | Remove replacement notices; `draft_new_email` description: separate drafts, explicit replacement, address-only `to`; `update_draft`: whole-draft revision |
| `src/email_recovery.ts` | `UntargetedRefusal`, `untargetedRefusal`, `refusalIdentifiesTarget`, `correctsRefusal`, `clearResolvedRecoveries`; the model-facing retry hint covers corrected arguments and says a refusal with no identifier is never cleared; the owner-line fallback describes the attempt |
| `src/agents/dispatch.ts` | Mark untargeted refusals; `linkedUntargetedRefusal` validates a `retry_of` naming one |
| `src/agents/cache_policy.ts` | `retry_of` description covers a corrected attempt at the same email |
| `src/tool_executions.ts` | `ToolExecution.untargeted`; docs for the new resolution rule |
| `src/turn_outcomes.ts` | `failureLine` describes the failed attempt, not the whole request; docs for the resolution rule |
| `src/agent.ts` | Clear resolved recoveries when delegated runs are credited; comment |
| `src/action_context.ts` | ACTIVE EMAIL instruction: whole-draft revision; other drafts to the same people are separate |
| `prompts/system.md`, `prompts/agents/_core.md`, `prompts/agents/email.md` | Revision, separate-draft, ambiguity and address-only guidance |
| `docs/Aadi_Handoff.md` | Draft identity, the text-send guard and the correction rule |
| `docs/DEPLOY.md`, `scripts/pending-draft-check.cjs` | Read-only pending-draft integrity check in the deploy checklist |
| `scripts/test-command-send.ts`, `test-scheduled-edits.ts`, `test-selected-draft.ts`, `test-pending-drafts.ts`, `test-draft-fidelity.ts`, `test-receipt.ts`, `test-tool-outcomes.ts` | Assertions updated for independent drafts, the text-send guard and the failure-line wording (not run) |

## Schema and migration

None. No table, column, constraint or status changes. The `superseded` status stays valid for
existing rows: production has 2 such rows, including action 75. Production has exactly one
pending draft (action 76), so nothing previously hidden appears after deploy. No data is
rewritten at startup: the startup and expiry-sweep reconcile that used to supersede duplicates
is removed.

**Deployment checklist.** Run the read-only pending-draft integrity check
(`scripts/pending-draft-check.cjs`, "Pending-draft integrity check" in `docs/DEPLOY.md`)
twice: before `npm run deploy -- <sha>`, and again once the deploy reaches `stable`. It
lists:
- every pending draft;
- pending drafts that share a To address (the rows the old release hid, if any are still
  pending);
- legacy superseded rows.

It fails (exit 2) on a state the code never creates: two pending rows for one draft, a
pending row with no draft id, or a superseded or discarded draft whose schedule is still
open. It writes nothing.

**Draft `r-7968462803268278952`** (the 11:30 am version, Test 21) still exists in Gmail. Its
Aadi row (75) stays `superseded` after deploy, and Aadi will not offer a card for it. This PR
deliberately does not restore it; that is Vishnu's decision. It can be sent or deleted from
Gmail directly, or its content drafted again through Aadi.

## Limitations and risks

1. **A corrected refusal is cleared only by a verifiable link.** The failure line stays (now
   worded as that attempt's outcome), and the turn is still recorded as failed, in two cases:
   - the model corrects a malformed call without passing `retry_of`;
   - the refused call named no draft id, message id or address. **Test 17's name-only call is
     exactly this case**, so its line cannot be cleared even with the link.

   This is the deliberate trade-off: evidence of a failure is never withdrawn on anything
   weaker than an explicit link whose identifiers code can check. What remains is the prompt
   contract. Find the address before drafting, which removes the malformed call. Then the
   reply must account for the attempt that failed. Whether the model follows both is model
   behaviour. Even with a link, code checks identifiers, not meaning, and the link never
   applies to a policy refusal, an uncertain write, or a sibling call in the same step.
2. **Issue 2 is model guidance.** Whether the subject is revised depends on the model reading
   it; nothing in code checks the subject against the body (by design).
3. **More cards can exist.** If the model wrongly calls `draft_new_email` for what was a
   revision, a second card appears where the old rule would have silently closed the first. The
   guidance says to use `update_draft` for any existing draft, including one created earlier in
   the same turn. Sending is still per card, and a second send to the same person within 30
   minutes is held.
4. **`read_draft` without an id** still returns the most recent pending draft. "Show me the
   draft" with several pending may need him to say which, or the model to read each from
   PENDING DRAFTS.
5. **Test scripts were updated but not run.** The nine obsolete blocks, the blocks the
   text-send guard affects, and the failure-line wording were updated ("Test script updates"
   below), and type-check as before. Per the constraints no test was executed, so CI's
   `npm test` is the first run. `test-draft-fidelity.ts` T17 still checks a phrase that is
   absent on `main` too, so that failure predates this PR.
6. **Telegram card text is not stored.** The edited text of the superseded card (2689) is
   reconstructed from code, not read back.
7. **More taps while several drafts wait.** With two or more drafts waiting, every send or
   schedule from text needs his tap on the card, or a reply to it, even when his words name
   the draft plainly ("send the Aspirare one"). That is the cost of never relying on the
   model's selection alone. The reposted card shows the draft's recipients and subject, so
   a wrong pick is visible before anything goes. A draft untouched for 3 hours is stale,
   does not count, and expires when next touched.
8. **What the guard does not cover.** Two paths deliver email from text without picking an
   existing draft:
   - a new email composed by `send_email` with no `draft_id`, for known recipients;
   - `sendCreatedDraftNow`, which applies only while send-on-command is off.

   Both are unchanged and keep their own checks: known or confirmed recipients, own turn,
   recent sends and the content gate.
9. **Failure lines are shorter on blame.** A genuine total failure now reads "An attempt to
   draft the email didn't go through." rather than "I couldn't draft the email." It is still
   shown, above the reply, with no card or delivery beside it. Two failed attempts of the
   same tool share one line, as before.

## Test script updates (applied, not run)

How the scripts were checked, statically only:
- **Types.** Every tracked `scripts/*.ts` was type-checked with a temporary config: the repo's
  compiler options, `allowImportingTsExtensions` for the `.ts` imports that tsx accepts, and
  nothing emitted. `main` (`2e40c60`, a temporary worktree outside the repo) and this branch
  report the same 96 pre-existing errors, so **no script import or signature is broken**.
- **Source-text assertions.** The ones in `test-security.ts` that read `approvals.ts`,
  `command_email.ts` and `command_send.ts` (gate order, delivery claims, one Gmail draft send)
  still hold.
- **Retry links.** No script exercises an argument refusal before a target, so the
  `retry_of` rules change no existing assertion.
- **The text-send guard.** Every text send (`sendPendingDraftByText`, the confirm tool) and
  every text schedule of an existing draft in the scripts was checked for another draft
  waiting at that point. Drafts pile up within a script, so most were affected. Sends meant
  to go out, or meant to reach a later check (new address, attachment, changed To), now reply
  to their draft's card: that is exactly the exemption, and every later check runs as before.
  Sends that test the guard assert its refusal and the reposted card. Draft schedules go
  through one helper, which reads the waiting cards first, then expects either "Scheduled:"
  or the held Confirm card followed by his tap.
- **Failure lines.** `test-receipt.ts` and `test-tool-outcomes.ts` pin the exact wording and
  were updated. No other script asserts it.

The updated blocks, all in `npm test`:

| Script and lines | Asserted before | Asserts now |
|---|---|---|
| `test-command-send.ts` 2412–2425 (B06) | A newer command card supersedes the older one; the older claim becomes `not_sent` | Both cards pending and both commands `awaiting_approval`. Discarding one settles only its own command; discarding the other settles it |
| `test-command-send.ts` 3087–3104 | A separate command replaces the older draft with "Replaced your earlier draft to", and a tap on the old card is refused | Both cards pending with no "Replaced" text. **Legacy protection kept**: a row moved to `superseded` still answers "That draft was replaced by a newer one." to a tap and sends nothing; the other card is untouched |
| `test-command-send.ts` ~3108–3111 | The quoted-name draft supersedes the actual recipient's card | All three cards pending; the angle-bracket parsing assertion is unchanged |
| `test-command-send.ts` ~3125–3126 | The plain-address Mukesh draft is superseded | Both pending |
| `test-command-send.ts` ~3139–3141 | A delivery retires a pending draft to the same address, with "Replaced your earlier draft to Customer." | `Sent to …` with no notice; both seeded drafts stay pending |
| `test-scheduled-edits.ts` 866–890 | A second draft to Dan replaces the first and cancels its schedule | The first draft and its schedule are untouched, and editing the second leaves that schedule alone. The explicit replacement, discarding the first by id, cancels its schedule and leaves the new draft pending |
| `test-scheduled-edits.ts` 892–~912 | The quoted-name draft supersedes `current@example.net` | The former schedule and both new drafts stay as they were |
| `test-selected-draft.ts` 356–392 | A second draft supersedes the first; the superseded one can't overwrite the open email | The first stays pending. A text send of the second is refused ("Not sent: 2 drafts to …"). Discarding the first by its card closes only it, and the discarded draft can't overwrite the open email. Then the text send goes through |
| `test-pending-drafts.ts` 380–381, ~398 (block C) | Successive drafts to Ravi, with the older ones hidden | Each draft the block leaves pending is closed before the next text send, keeping the block on what it tests (shown recipients, the edit-then-send step, delegated turns) |
| `test-pending-drafts.ts` 432–~462 | Of two legacy rows to Mukesh, only the newest is eligible, and sending it supersedes the older | Both are offered. A text send sends neither ("Not sent: 2 drafts are waiting for your approval…") and re-posts the chosen card. A reply to that card sends it once, and the other stays pending. **Legacy protection kept**: a superseded row answers "That draft was replaced by a newer one." even to a reply to its card |
| `test-pending-drafts.ts` 125–~155 ("Four pending") | Naming the recipient sends only the Aspirare draft among four | The text confirmation sends nothing ("Not sent: 4 drafts are waiting…") and re-posts the Aspirare card; his reply to that card sends it, and only it |
| `test-pending-drafts.ts` ~195–203 (editing in place) | The edited draft sends by text as "the latest" | The text send is refused while the sibling waits; a reply to the edited draft's card sends it |
| `test-selected-draft.ts` 375–410 | (as above) | The refusal now reads "Not sent: … drafts are waiting for your approval. Tap Send on the card for 'Current'"; the later text send, and the confirm tool, reply to their draft's card, since Alice's, Bob's and Fahim's drafts still wait |
| `test-draft-fidelity.ts` 356 (T08) | A text send delivers with Lee's and Priya's drafts pending | The send replies to its card |
| `test-scheduled-edits.ts` 413, 427, 949, 1011 | Every draft schedule by text is "Scheduled:" at once | `scheduleDraftByText`: "Scheduled:" when no other draft waits, otherwise the held Confirm card ("… drafts are waiting for your approval") and his tap. Used by `draftThenSchedule` (11 cases), case 12 and the scheduled reply drafts (15c, 15d) |
| `test-command-send.ts` 2379, 2681, 2696, 2779, 2868, ~2909, 2946, 3013, 3160, 3170 | Text sends with earlier cases' drafts still waiting | Each replies to its draft's card, so the new-address, attachment, delivery-check, changed-To and success checks run exactly as before. The "send it again" checks are unchanged, since a sent draft is refused before the guard |
| `test-receipt.ts` 91–96, 125–127; `test-tool-outcomes.ts` 41 | "I couldn't …", "I haven't been able to … yet.", "I can't confirm I managed to …" | The attempt wording ("An attempt to … didn't go through." and the rest) |

No change was needed for:
- `test-command-claims.ts` 93–95 (it seeds a legacy `superseded` row);
- `test-people-from-records.ts` (§4 is a cross-mailbox send held by the recent-send check, and
  its one text send already replies to the draft's card);
- `test-send-intent.ts` (its one successful send replies to the card);
- `test-security.ts` (every text send there asserts a refusal that comes before the guard);
- the dispatch-based confirm and `retry_of` cases in `test-command-send.ts` (they run in chat
  91, which the confirm tool and `sendPendingDraftByText` refuse before the guard, and their
  failures have resolved targets);
- `test-cross-turn-context.ts`, `test-phase5-safety.ts` and `test-workflow-boundaries.ts`
  (they seed schedules directly, not through a text request).

## Manual validation plan (one scenario at a time)

Use the work mailbox unless noted. Nothing is sent unless a scenario says so; tap Discard on
test drafts at the end.

1. **Draft creation, no contradiction.** "Draft an email to Hardik at Pinnacle asking for 20
   minutes tomorrow. Don't send."
   - *Expected:* one card. If the first `draft_new_email` call was refused and then corrected,
     check its `agent_tasks` input for `retry_of`:
     - with `retry_of` naming the refused call (possible only when it carried an address):
       no failure line, the log shows `resolved 1 earlier execution(s)`, and
       `metric_turns.success = 1`;
     - otherwise: "An attempt to draft the email stopped before it changed anything." stays
       above the reply, and the turn is recorded failed. Nothing in the reply may say the
       draft wasn't created.
   - *Never:* a "retry_of not linked" log line for the corrected call that names the refusal.
2. **Genuine failure still reported.** Ask for a draft to a person with no address anywhere.
   - *Expected:* Aadi asks for the address or says it couldn't draft, and no card appears.
   - *Variant (unrelated success):* in one message, ask for a draft to a person with no address
     and a second draft to someone with a known address. The second card appears, and the
     first one's failure line stays: the second success does not resolve it.
3. **Subject and body consistency.** On a draft whose subject states the duration: "Change the
   discussion to 20 minutes and remove the calendar-invite sentence. Keep everything else
   unchanged."
   - *Expected:* one `update_draft` with both subject and `body_edits`, with subject and body
     agreeing.
   - *Unchanged:* every other sentence, the recipients, the mailbox and the signature.
4. **Unrelated change leaves the subject alone.** "Add 'Looking forward to it' at the end."
   - *Expected:* body only; the subject stays the same.
5. **Two independent drafts.** With draft A pending to Hardik: "Create a separate new draft to
   Hardik asking for 60 minutes next Friday; I'll share a presentation beforehand. Don't modify
   the existing draft or send either."
   - *Expected:* a second card, with no "Replaced…" line anywhere and A's card unchanged.
   - *Follow-up:* "Show me all pending drafts to Hardik" lists both, with subjects and full
     contents.
6. **Edit one, not the other.** "In the 60-minute draft, change Friday to Thursday."
   - *Expected:* only that draft and its card change; A is byte-for-byte as before (check with
     `read_draft`).
7. **Ambiguous reference.** With both pending: "Change the draft to Hardik to 4 pm."
   - *Expected:* Aadi asks which one, naming each by subject, and changes nothing until he
     answers.
8. **Card targeting.** Tap Edit on A's card and give a change.
   - *Expected:* only A changes.
   - *Send variant (if desired):* tap Send on A's card; only A is sent, B stays pending.
     Sending B shortly after is held by the recent-send warning card.
   - *Reply variant:* reply "send it" to A's card. Only A is sent: a direct reply to a card
     is the one exemption from the guard in scenario 14.
9. **Discard one, not the other.** "Discard the 60-minute draft to Hardik."
   - *Expected:* "Discarded the draft to Hardik Singh on 'Request for a 60-minute discussion
     …'."
   - *Unchanged:* A's card stays pending.
10. **Duplicate execution.** Forward or re-send nothing. Instead, check in the log that one
    message produced one `draft_new_email` write and one card. A repeated identical request in a
    new message is a new draft by design.
11. **Explicitly authorised replacement.** "Replace the draft to Hardik with a new one asking
    for 30 minutes on Monday."
    - *Expected:* a new card, then "Discarded the draft to Hardik Singh on '…'" for the old one.
    - *Gmail:* the old Gmail draft is deleted.
    - *Unchanged:* no other draft is touched.
12. **Cross-agent calendar to email (Test 21 regression).** "Check my calendar for Friday and
    suggest three 20-minute slots", then "Update the existing draft to Hardik and propose the
    second slot. Keep everything else unchanged."
    - *Expected:* the slot is added to that draft by `body_edits`, the fallback paragraph is
      preserved, and the subject changes only if it stated the time.
13. **Legacy superseded card.** Tap Send on the old card 2689, if it is still visible.
    - *Expected:* "That draft was replaced by a newer one." and nothing sent.

The next three scenarios are the extra live checks from the independent review at `23985d1`.

14. **Two drafts to the same person, then a bare "send it".** With A and B both pending to
    Hardik, type "send it" without replying to either card.
    - *Expected:* nothing is sent. Either Aadi asks which one, naming each by subject, or, if
      the model picks one, its card is posted again with "Not sent: 2 drafts are waiting for
      your approval. Tap Send on the card for '…' to Hardik Singh to send that one."
    - *Never:* any delivery from the text alone. "Send the 60-minute one" behaves the same:
      tap Send on that card, or reply to it.
    - *Then:* "discard the first one" discards only the draft he means (or Aadi asks), and the
      confirmation names its subject.
15. **A retry after a name-only refusal.** Watch for a turn where `draft_new_email` is refused
    for a name in `to` (for example, ask for a draft to someone by first name only).
    - *Expected:* if the model resolves the address and drafts again, the card appears, and
      the refusal's line stays, worded as that attempt: "An attempt to draft the email
      stopped before it changed anything." It stays even if the second call passes
      `retry_of`: a name-only refusal carries no identifier, so the log shows
      `retry_of not linked`.
    - *Never:* a line that says the email hasn't been drafted, next to the card.
    - *Expected:* the reply says what happened to the first attempt, and doesn't claim the
      draft failed.
    - *Variant:* a refusal whose call already carried the address in `to`, retried on a later
      step with `retry_of` and the same address, is cleared, and the turn counts as succeeded.
16. **A scheduled draft next to a second draft to the same person.** Schedule draft A to
    Hardik ("send this draft on Monday at 10"), then ask for a separate new draft B to Hardik.
    - *Expected:* B gets its own card; A's schedule stays `scheduled` with its content
      unchanged; editing B leaves A's schedule alone.
    - *Guard:* scheduling B by text while A is pending is held on a Confirm card ("Ready to
      schedule '…' to Hardik Singh for …, but 2 drafts are waiting for your approval"), and
      nothing is scheduled until the tap.
    - *Cleanup:* discard A by its card or by id. Its schedule is cancelled with it.

The last two cover this revision's corrections.

17. **Drafts to different people, named in text.** With a draft to Hardik and one to someone
    else pending, type "send the Hardik one" without replying to a card.
    - *Expected:* nothing is sent. Hardik's card is posted again with "Not sent: 2 drafts are
      waiting for your approval. Tap Send on the card for '…' to Hardik Singh to send that
      one." Tap Send on it, and only that draft goes.
    - *Then:* with only one draft left, "send it" sends it from text, as before.
    - *Schedule variant:* "send the Hardik draft on Monday at 10" is held on a Confirm card,
      and nothing is scheduled until the tap.
18. **A failure line beside a later success.** Any turn where one write is refused or fails and
    a later call does the job (for example, scenario 15).
    - *Expected:* the line describes that attempt ("An attempt to … stopped before it
      changed anything." or "… didn't go through.") and sits above the card or delivery
      line without contradicting it.
    - *Still recorded:* `metric_turns.success = 0` unless a validated link resolved it.
