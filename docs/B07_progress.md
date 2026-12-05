# B07–B09 implementation and verification

Production baseline is PR #57, `d87324f6b1534f7d36ec6274b2a1e13f4542a33f`. The December 4 production incident cause remains unconfirmed. The review stack contains local changes verified with isolated databases and mocked providers.

Review [draft PR #58](https://github.com/Vishnu99229/aadi-agent/pull/58) against main, then [draft PR #59](https://github.com/Vishnu99229/aadi-agent/pull/59) against the foundation branch. The latter contains the integrated runtime.

## Implementation checkpoints

| Commit | Change |
|---|---|
| `9c4c90bd67d92aee4352f530e4873a649f2eaf98` | Bounded, correlated UTC execution telemetry |
| `dc5c7bc28252dec2314a9a6f8055ba329f71733f` | Cancellable provider and tool queues, scheduler ownership and write fencing |
| `051e9e2602cf52d03dd9de0633572ce83d27c5ea` | Durable Telegram intake, ordered execution, independent delivery, schema 2 and progress monitoring |
| `2844b8687647a5be8d547320992cb3706a8c89f8` | Ground meeting-reminder intent in the replied notification |
| `5e27d259d7e2cae24757ea0600a677d607f7d970` | Harden deadline and crash boundaries and exercise Telegram, SQLite, scheduler and supervisor failures |
| `d05e8427a241c24c278f03afdafae68a262c8751` | Atomic snooze/done actions and independently drained reminder scans |
| `177329d99466cfdab47629e16c24aae619c6a57a` | Verify B08 effects and guard sent email references, with explicit repeat sends and recipient disambiguation |
| `653ce709b6b8de012b91a960a6dc7e89549bed87` | Settle interrupted chat turns independently of any later timeout notice and verify delivery transitions and trace bounds |

An interrupted WSL session left source changes on this branch. After restoration, no diagnostic processes or temporary crash fixtures were visible. The prior session had overlapping compiler and test processes. Available evidence cannot establish why WSL stopped responding. Restored diagnostics ran serially under time limits.

## State transitions and review map

| Stage | Implementation and durable boundary |
|---|---|
| Receive | `TelegramRuntime.start` calls public grammY `getUpdates`. `persistUpdates.immediate` inserts the authorized batch with unique update ID and message/callback identity. Failure rolls back the batch. An offset sent to Telegram always follows the commit. A restarted poller begins at zero. |
| Execute | `takeUpdate` atomically claims the lowest queued sequence. `drain` runs preprocessing, authorization, orchestrator, specialists and tools in one execution scope. Finished work records completed or failed. A previously running row becomes uncertain at restart. No historical execution is reconstructed. |
| Deliver | `queueReply` retains text until handler completion. `takeReply` claims a terminal row for delivery. Acknowledged chunks settle the turn only after the last acknowledgement. Definite rejection, uncertain send and expired response are separate outcomes. A crash during a send quarantines it. Cards and media that need Telegram IDs remain synchronous and bounded. |
| External effects | `trackExternalWrite` commits its provisional claim before a Google write and retains ownership through actual settlement. Command, draft, approval and scheduled-send records continue to govern idempotency. Cancellation fences new admission. A late success settles its original claim. |
| Jobs | Timer and clock jobs retain their slots until the underlying promise settles. Expired provider/tool waiters are removed. The initial reminder scan runs independently of intake. A snooze whose acknowledgement was lost created one pending reminder across two taps. `postScheduledNotice` claims the occurrence, stores Telegram's message ID and respects a definite retry delay. A lost acknowledgement keeps the claim. A recurring reminder and its successor settle in one transaction. |
| Health | `startTrace` buffers up to 512 UTC metadata events, flushes every five seconds and retains 8,192 rows. Correlation follows each update or job. Inbox transitions are synchronous evidence. Poll progress, scheduler and delivery acknowledgements have independent clocks. `watch-health.cjs` requests safe recovery and rate-limits local incident transitions. |

Schema 2 adds `telegram_inbox`, `telegram_notices`, the nullable `reminders.button_action` and bounded `execution_events`. Historical processed-message records keep their identity throughout retention. Accepted update payloads and undelivered reply text live in the shared database only as required for execution. The telemetry stores phase, numeric value, UTC time and correlation ID. Normal terminal inbox identities are pruned after 48 hours. Notice claims remain available for deduplication and reconciliation. Earlier releases that omit schema 2 refuse the database before starting.

## Before and after

| Injection on PR #57 | Result on the review branch |
|---|---|
| First model or first unacknowledged send held subsequent updates in the grammY batch. Scheduler ticks continued. | Network failure followed by 429 and recovery admitted one batch. The first model expired. The greeting's lost reply acknowledgement became uncertain after one attempt. Both slash commands ran. A late model tool request created zero reminders. |
| Preprocessing and response chunks extended past the old model timer. | A held gratitude reaction exhausted its execution window and the next command completed. Three response chunks shared one deadline. Two sends started, a third never started and restart replayed none. |
| Five-minute duplicate eligibility inside 24-hour retention. | Immediate, six-minute and post-restart duplicates yielded one execution identity. Replayed batches and repeated callback IDs were suppressed. An accepted update left queued during drain resumed in order. |
| Process-local state disappeared at interruption. | A failed insert rolled back the whole batch. Separate Node processes proved queued work recoverable, a running send quarantined, interrupted delivery uncertain and exactly one mock remote effect. |
| Scheduler timeout released the overlap guard. Stale generic heartbeats passed supervision. | An expired job kept its guard. Expired waiters left both queues, and the late provider retained its slot. A healthy scheduler with a stalled poll requested reconnect. Network backoff produced no restart, suspension required two samples, and a reported active write prevented termination. |
| A synchronous SQLite lock delayed event-loop timers. | Contention still blocked the event loop. Wall-clock admission rejected the post-deadline write even before the timer callback could run. |
| B08 owner report described an email reminder becoming a personal reminder. | The real middleware with scripted model decisions produced exactly one personal reminder, one scheduled row, one Gmail draft and one addressed Gmail send across four separate requests. Additional fixtures verified ambiguous attendees, forwarded text, the owner gate and an unrelated pending draft. These runs measure routing context and actual effects with a scripted model. |
| B09 baseline completed a second independent Gmail send on a reference to the first receipt. | The receipt stopped the new writer before any draft or send. An unquoted continuation using the closed recipient also stopped. A fresh named instruction and its duplicate produced one additional mock send. |

## Limits for independent review

The December 4 incident remains unconfirmed. The branch provides no production count of lost or repeated messages. Android suspension and Telegram recovery are plausible explanations for the simultaneous backlog and scheduled follow-up. Local tests distinguish those mechanisms but cannot select the historical cause.

The default queue holds 256 pending items, external delivery has a 10-second budget, polling has a 45-second client deadline for a 30-second server wait and ordinary turn execution has 60 seconds. Plain reply TTL is 120 seconds. SQLite remains synchronous. A local heartbeat cannot report whole-device power loss to an external observer. An ambiguous remote effect requires reconciliation against the provider. Explicit repeats in a fresh instruction use existing recent-send warnings and approval boundaries. Missing historical links and ungrounded natural-language allusions have no certain object identity.

The B09 tests exercise sent Telegram receipts and an unquoted continuation with a recorded closed recipient. An explicit repeat attached to a sent receipt requires a fresh owner message. A standalone receipt stays out of the resolver's preferred recipient set so two same-name contacts still require disambiguation.

Independent review is pending. Review PR #58 first, then review inbox transaction ordering, recovery, provider settlement and the semantic fixtures in the dependent PR. Physical Android suspension, phone storage and live provider behavior require an authorized validation window.

## Verification status

The supervisor and deployment suite passed 64 assertions on fake releases. The Telegram middleware and command-claim regressions passed. The command-send suite progressed through the same-name recipient choice after a candidate regression was corrected. It then stopped at the same pre-existing assertion as PR #57. The case expects a provider-read failure in synthetic chat 91, while the fixture grants send authority in owner chat 1. The recorded result is `not_authorized`. Assertions after that point remain unverified by this run.

The final serial run exited 0 for all six checks at implementation head `653ce709b6b8de012b91a960a6dc7e89549bed87`: `npx tsc --noEmit`, delivery boundaries, sent references, integrated Telegram middleware, disk migration/restart and meeting reminder effects. Each process had a 180-second outer limit. Earlier security, deduplication and chat UX regressions also passed. The chat UX transport assertion now requires exactly one attempt and an uncertain outcome after a lost acknowledgement. That replaces the former expectation of an automatic resend. The sender fixtures distinguished accepted execution, awaiting delivery, acknowledged, rejected, expired and uncertain responses. An execution interrupted after generating its response recorded failure and released no stale answer. The metadata buffer test checked UTC timestamps, correlation and the 512-event cap. The 8,192-row retention limit was checked in the flush implementation.

| Finding | Status under controlled verification |
|---|---|
| B07.1 | Implemented. A stalled text reply coexisted with subsequent owner processing. |
| B07.2 | Implemented. The preprocessing probe, provider deadline, SQLite timer-delay check and shared chunk budget passed. |
| B07.3 | Implemented. The health observer and fake release tests exercised reconnect, graceful shutdown and crash limits. |
| B07.4 | Implemented. Queue cancellation, scheduler non-overlap, late settlement and denied late writes passed. |
| B07.5 | Implemented. Transaction rollback, callback identity, six-minute replay, process restart and queued drain passed. |
| B07.6 | Implemented. Acknowledgement was required for a successful delivery-linked chat turn. |
| B07.7 | Implemented. Structured metadata and separate progress signals were exercised locally. |
| B08 | Implemented. Scripted decisions in real middleware produced the expected Gmail and SQLite effects. |
| B09 | Implemented for recorded references. The candidate prevented the duplicate demonstrated on PR #57 and allowed an intentional repeat. |

No outstanding P0 or P1 defect was demonstrated by these targeted checks. The pre-existing command-send fixture mismatch is a P2 verification gap. P3 operational limits include on-device-only health reporting and the lack of measured phone-specific overhead. The effect of an actual Android suspension, release readiness on the physical host and live-model reminder interpretation still require owner-authorized validation.
