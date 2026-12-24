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
- `openWrites` counts writes still running, including a delegated job that may write. A job
  still running when the turn's wait ends stays on the turn's record as a possible change.

## What he sees

| Failure | Nothing changed | Changed, still running or uncertain |
|---|---|---|
| Empty reply | "… Could you ask again?" | "… Part of it may already have gone through, so please check before trying again." |
| Raw data twice | "… Could you ask that again?" | The same "please check" sentence |
| Provider error or timeout | "… It's safe to try again.", with Retry | The same "please check" sentence, no Retry |
| A line about another call is all there is | That line | That line and the "please check" sentence |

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
- When one change has a code-written line and another in the same turn does not, a lost reply
  shows only the first.
- Buttons outside chat turns (menu, build) keep their own "Please try again." text.
- It is cautious: an external call that threw on bad arguments also counts as uncertain.
