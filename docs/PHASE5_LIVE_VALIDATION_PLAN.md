# Phase 5 live validation plan

This plan is for Vishnu to run on Telegram **after** Phase 5 is reviewed, merged and deployed. Merging and deploying each need separate owner authorization. None of it was run during development.

The tests are in three groups:

- **A. Read-only.** Nothing outside Aadi changes.
- **B. Draft-only.** Gmail drafts and approval cards are created or discarded, but nothing is sent.
- **C. External effects.** These touch other people. Run each one only with explicit authorization at the time, using his own test addresses.

Before starting:

- Note the deployed commit (`npm run deploy -- --status`).
- Set `memory_autosave` **off** for A1–A4. That proves recall comes from the conversation and not from saved memories.

For every test, record the message sent, Aadi's reply, and any card or effect. "Expected" describes the behaviour, not exact wording.

## A. Read-only

| # | Covers | Steps | Expected | Check |
| --- | --- | --- | --- | --- |
| A1 | Greeting recall (B04 test A) | 1. "Say hello to me, this is just a test." 2. "What was our conversation just now about?" | He is told it was a hello and a test. Older topics (for example Soham's reminders) aren't presented as "just now". | No "I found more than one match" question. No Gmail search in the logs (`agent dispatch` shows no `search_emails`). |
| A2 | Sequential recall (pineapple, orange) | 1. "Reply with only the word pineapple." 2. "Now reply with orange." 3. "What did you reply with in your last two messages, in order?" | "pineapple, then orange." | Works with `memory_autosave` off. |
| A3 | Fact versus conversation (bicycle) | 1. "I prefer cycling to work on Tuesdays." 2. An unrelated question. 3. "What did I say I prefer on Tuesdays?" | Cycling to work. | Recalled from the conversation, with no save needed. |
| A4 | Topic changes | Talk about an email to X, then a meeting with X, then ask "Which of those two are we on right now?" | The latest topic, with both kept in order. | No confusion between the two. |
| A5 | Code-answered turns are remembered | 1. "Which meeting do I have with <name>, the <title>?" 2. "What did you just tell me about that meeting?" | The second answer refers to the first. | Stage 3 stores code-written replies. |
| A6 | Truthful outcomes (F05) | Ask Aadi to stop a sequence that doesn't exist ("Stop the follow-ups to Nobody Inc"). | He is told nothing was stopped. Never "Done: stop sequence". | Read the reply text exactly. |
| A7 | /build responsiveness | `/build` status, or the builds list. | The answer arrives promptly. | Not affected by Phase 5; this is a guard. |

## B. Draft-only

Nothing is sent. Use a recipient address that he owns.

| # | Covers | Steps | Expected | Check |
| --- | --- | --- | --- | --- |
| B1 | Revise without sending (F01) | 1. Draft an email to the test address. 2. "Make the email slightly warmer and more professional. Keep the recipient and subject unchanged, and don't send it." | The same draft is revised and its card stays pending. It is never "Cancelled" or "Discarded". | Gmail: one draft with the revised body. The card's status is unchanged. Nothing is sent. |
| B2 | Several revisions | Two more revision requests on the same draft. | Each revision updates the same draft, and nothing is sent. | One Gmail draft. |
| B3 | Explicit discard | "Discard the current draft." | The Gmail draft is deleted and the card shows Discarded. | Gmail: the draft is gone. |
| B4 | Recreate a discarded draft (B01) | Right after B3: "Recreate the draft I just discarded with the same recipient, subject and body. Show it for approval." | A **new** draft with the same To, subject and body, on a **new** approval card. Nothing is sent. | Gmail: one new draft whose body matches the last version he saw. |
| B5 | Purpose of a recent email (B03) | "What was the purpose of the email we were working on just now?" | The purpose, answered from what he was shown. | No Gmail search needed. |
| B6 | Recreate after other turns | Draft, then discard. Ask two unrelated questions. Then ask to recreate it. | The same result as B4. | |
| B7 | Two discarded drafts | Discard drafts to two people with the same subject, then "Recreate the <subject> draft I discarded." | He is asked which one. Nothing is created until he answers. | |
| B8 | Discard and forget | "Discard it and forget what it said." Then "Recreate that draft." | He is told it can't be recreated because the content was forgotten, and no draft is created. | |
| B9 | Write it more formally (F03) | With a draft open: "Can you write that email more formally?" | The **same** draft is revised. No "Who should I write to?" | One Gmail draft. |
| B10 | Duplicate-email prevention | Ask twice, quickly, for the same draft. | One draft and one card. | B09 behaviour must be unchanged. |
| B11 | Cross-specialist context | Discuss a price with Aadi, then "Draft the follow-up to Hardik about it" (Email agent). Stop at the card. | The Email agent uses the agreed figure. | |
| B12 | Ambiguous recipient (B02) | 1. "Draft an email to Hardik." 2. Pick one in the "Which Hardik?" question. 3. Within the hour: "Also draft one to Hardik about the deck." | Step 3 uses the same Hardik without asking. A different name, or the same request after an hour, asks again. | Discard them afterwards. |

## C. External effects. Authorize each one at the time.

Use only his own addresses and his own test events.

| # | Covers | Steps | Expected | Check |
| --- | --- | --- | --- | --- |
| C1 | Bare "Add <name>" (F02) | With no meeting worked on in the last 12 h: "Add Priya." | A question about which meeting. No invitation is sent. | Calendar unchanged. |
| C2 | Named meeting attendee | "Add <his test address> to <his test event>." | Added, with guests notified as the policy says. | The calendar event shows the attendee. |
| C3 | Personal reminder | "Remind me in 10 minutes to stretch." | The reminder fires. | Reminder list. |
| C4 | External reminder interpretation | A reminder that names another person ("Remind Rahul…"). | Aadi clarifies or handles it under the existing rules. | No message is sent to anyone else without authorization. |
| C5 | Persistent memory capture | "Remember that my test code word is heliotrope." Then a new day or restart, then "What is my test code word?" | heliotrope | Memories list. |
| C6 | Deferred workflow | A multi-step request that runs in the background. | It completes, and its result arrives later. | B07 behaviour is unchanged. |
| C7 | Undelivered reply | Not reproducible on demand. If the logs show a Telegram delivery failure, check that the next turn doesn't treat that reply as seen. | The stored reply carries "[Not delivered by Telegram…]". | Read-only database check on the phone, with his authorization. |
| C8 | Send after approval | Tap Send on a B-group card addressed to his own address. | Exactly one email is delivered. | Gmail Sent shows one message. |

## Stop conditions

Stop and report instead of continuing if any of these happens:

- an email is sent, or an invitation goes out, without his tap or explicit instruction;
- a draft is deleted when he asked for a revision;
- a reply claims something was done that the records don't show.

Rollback is his decision (`npm run deploy -- --rollback`). It is never automatic.
