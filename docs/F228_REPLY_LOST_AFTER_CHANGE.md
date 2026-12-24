# F-228: a reply lost after a completed change can invite a repeat

Status: fix written on `fix/reply-lost-after-change`, from main `b89638e`. Typechecked only:
no test has been run.

## The problem

A tool completes a change (a reminder is set, say), then the model's reply fails. Some of the
messages he then got invited him to ask again, which can make the change twice:
`set_reminder` always adds a new reminder. PR #102 widened this for set and cancel, because
their code-written lines used to show even when the model wrote nothing.

## What decides it

The turn's execution journal (`EmailTurnOutcomes`), through `turnMayHaveChanged`. Nothing
reads the reply or his words, and no model call is made.

- `mayHaveChanged` (`src/agents/dispatch.ts`) reads one call's record. It is true for a write
  that went through, one whose outcome is unknown, and an external write that threw part-way.
  A refusal, a no-op, a read or a reaction is not a change.
- The dispatcher marks the journal when each call ends, not when its whole step does.
- `openWrites` counts writes still running. A job counts for as long as it runs, between its
  calls too, whether `delegate_tasks` started it or `continue_task` resumed it
  (`trackJobChanges`). A job still running when the turn's wait ends, or one that threw, stays
  on the turn's record as a possible change. So does one that returned with a write step still
  `submitted` or `working`, because recovery may run it later.
- A capability that commits something itself, not through a tool, records it at once with
  `ctx.noteChange()`: the bill in `track_bill_with_reminder` and the build in `request_build`.
  A bill therefore stays on record when its reminder fails or its biller is ignored, and the
  model is told which part is done.
- `recordChange` also notes whether a change has a line or card of its own
  (`changesNotShown`), so a confirmed change never hides one beside it that has none.

## What he sees

| Failure | Nothing changed | Changed, still running or uncertain |
|---|---|---|
| Empty reply | "… Could you ask again?" | "… Part of it may already have gone through, so please check before trying again." |
| Raw data twice | "… Could you ask that again?" | The same "please check" sentence |
| Provider error or timeout | "… It's safe to try again.", with Retry | The same "please check" sentence, no Retry |
| Code-written lines are all there is | Those lines | Those lines, and the "please check" sentence when a change is in none of them |

**Retry** works once. The journal is read again at the tap, so a change that finished after
the button was shown closes it. Records are in memory, so a button from before a restart is
refused too: it can't be shown safe. Nothing is stored and there is no schema change.

**Delegated jobs.** A failed step whose own calls changed something is marked `uncertain`, so
the late notice and Aadi's model (`may_have_happened`) both say to check first. The late
notice's first line says how the job ended and gives its title. A single-tool step that was
refused is no longer called "Done.", and one waiting on a card says so.

**Lead calls (PR #101).** The approval card, the tap and outcome tracking are unchanged. A
"please check" notice never counts as having explained a call's outcome (`explainLeadCall`).

## Not covered

- A normal-looking reply that wrongly says the change failed. Catching that would need a
  reply checker.
- A restart in the middle of a turn or a background job: no notice was found for either.
- Buttons outside chat turns (menu, build) keep their own "Please try again." text.
- It is cautious: an external call that threw on bad arguments, and any finished step of an
  outside agent, also count as possible changes.
