# F-228: a reply lost after a completed change can invite a repeat

Status: open. Nothing here is implemented. Found while reviewing PR #102, by reading the
code; line numbers are for that branch after main `68537ff` was merged in.

## The problem

A tool completes a change (a reminder is set, say), then the model's reply fails. Some of
the messages he then gets invite him to ask again, which can make the change twice:
`set_reminder` always adds a new reminder.

Most failures are already handled. `formatTurnFailure` (`src/turns.ts`) adds "Part of it may
already have gone through, so please check before trying again." when the turn's records show
a change (`turnMayHaveChanged`). The gaps are the paths that skip it, or that read the
records too early.

| Failure after the change | What he sees | Correct |
|---|---|---|
| Provider error or timeout, change already recorded | "… please check before trying again", with a Retry button | Text yes, button doubtful |
| The model writes nothing (`src/agent.ts:1572`) | "Could you ask again?" | No |
| The reply is raw data twice (`src/agent.ts:1311`) | "Could you ask that again?" | No |
| Timeout while another call of the same step runs | "It's safe to try again." The change is recorded only after the whole step (`src/agent.ts:1267`) | No |
| Error or timeout after a job is left running in the background | "It's safe to try again." The job keeps its own records | No |

**Retry button.** It runs the whole message again. That run may not send email, but it may
set a reminder.

**Delegated jobs.** An agent that makes a change and then loses its model reports a failure
with `uncertain: false`, because its goal's effect is `write` (`src/agents/specialist.ts:480`).
The late notice then has no advice to check first, and in a live turn Aadi's model is told
`may_have_happened: false`. A single-tool step that finishes late says only "Done."

**What PR #102 changes.** Before it, the code-written "Reminder set …" and "Reminder
cancelled …" lines were shown even when the model wrote nothing, so set and cancel were
covered in a live turn and in a late notice. Without those lines they behave like
`move_reminder` and the other changes that show no line.

## Proposed fix, not approved

1. `src/agent.ts`: for an empty or raw-data reply, use the existing "please check" sentence
   when `turnMayHaveChanged` is true. Otherwise keep today's text.
2. `src/agents/dispatch.ts`: record the change when the call completes, not after its step.
3. `src/agents/orchestrator.ts`: count a job left running as a possible change. Say "please
   check" for a failed job whose own tool records show a completed change. Put the job's
   title in the late notice.
4. `src/bot.ts`: leave out the Retry button when the turn's records show a change. This
   affects every tool, so it needs the owner's decision.

It needs no new model call, reply check, schema change or confirmation line.

## Not covered by it

- A normal-looking reply that wrongly says the change failed. Catching that would need a
  reply checker.
- A restart in the middle of a turn. No notice was found for that case.
