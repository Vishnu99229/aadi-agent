# PR #69: conversation context and autonomous memory

Status: draft. Checked with static inspection and `npx tsc --noEmit` only. No automated tests were run. Not deployed.

## Why

On 9 Dec 2026, replies written or forced by the removed reply checker were still in the chat-history window. The model copied them into later replies:
- "this turn" status lines;
- re-raising an expired Google Play question;
- reviving an old laptop exchange.

The production context was reset by hand on 9 Dec 2026 at 13:46Z. The history boundary moved from 2423 to 2452 and the summary was archived; nothing was deleted. This PR makes the same protections structural, and turns memory into a silent background judgement.

## Changes

### Context management
| Change | Where |
|---|---|
| Each of his earlier messages carries the time he sent it, e.g. `[Wed, 9 Dec 2026, 2:05 pm]` (Asia/Kolkata). Aadi's messages and this turn's message carry none. | `messageTimeTag` (`src/chat_history.ts`), `storedToLlmMessages` (`src/agent.ts`); prompt rule in `prompts/system.md` and `prompts/agents/_core.md` |
| Memory search for a turn reads only the active conversation, after the history boundary | `getActiveRecentMessages` (`src/db.ts`), used in `runAgent` |
| When no contact question, ignore question or paused task is open, the turn state says so in those words, and says one that appears only in the chat or summary has lapsed. It names only the records it checks: cards with buttons (Remember this?, Forget, sends, approvals) and pending actions are not covered, so it never claims no question at all is open | `openQuestionsNote` in `actionContext` (`src/agents/orchestrator.ts`) |
| The summary is labelled as history: nothing in it is open unless the current state lists it | dynamic context in `runAgent` |

Conversation search (`search_history`), stored messages, embeddings and memories are unchanged.

### Autonomous memory
All of this happens in the existing `memory_autosave` call, still one model call per message.

- **Decision:** the model decides what deserves remembering by relevance, importance, durability and context. The hardcoded important/unsure/trivial weight and its fixed lists are gone. Code keeps only the bounds: at most 2 facts, secrets refused, an update only of a memory the model was shown.
- **Context:**
  - The model now sees the last 6 messages of the active conversation, with their times, secrets redacted, as context only. Facts come from his own words.
  - Candidates are found for his message alone and in that context, in the same embedding request. A correction like "make it 90k" can therefore find the memory it supersedes.
- **Duplicates:** an update that changes nothing is skipped, and identical text is never saved twice (unchanged).
- **When it runs:**
  - Auto-save now skips only turns that ran a memory write (`save_memory`, `update_memory`, `forget_memory`). A turn that only read memories is still captured.
  - Length is no longer a test: the 12-character minimum is gone, so a short correction such as "make it 90k" is judged like any other message. Only an empty message is skipped (`autoCaptureSkip`). Owner-only capture, the execution budget, shutdown checks and secret refusal are unchanged.
- **Order and newer corrections:**
  - Autosaves run one at a time, in his message order (owner turns are processed one at a time, and each queues its autosave before the next begins). A later message's correction is decided on top of an earlier message's fact.
  - Each autosave takes an order number when queued; each deliberate change takes the next one when made. Deliberate changes are `save_memory`, `update_memory`, `forget_memory`, a Forget button, Forget all, and a Yes on a "Remember this?" card.
  - An autosave of an earlier message writes nothing when:
    - the memory it would update has since been forgotten (it used to re-create it as new);
    - a related memory, meaning one of the candidates the model was shown, was changed or forgotten by a newer decision. This covers its update target, and a new fact that would sit beside his newer value and contradict it;
    - he changed any memory while its model call was deciding, since the model couldn't weigh that change and a memory he created then was never a candidate;
    - it is a new fact and he deliberately forgot something after the message.
  - All of this uses record ids and order numbers only, with no await between the check and the write (`supersededBy` in `src/memory.ts`). The fact is skipped; there is no further model call.
- **Silence:** saves and updates are silent. (Changed in PR #90: `save_memory` and `update_memory` again confirm a completed write with `confirmAction`, from the stored row. Background saves are still silent. Scenarios 7 and 8 below now show that line.)
  - `save_memory` and `update_memory` no longer call `confirmAction`. Their results tell the model nothing was shown, so it acknowledges an explicit request in a few natural words.
  - A Yes on a "Remember this?" card answers on the button only.
  - Dated memories no longer get a "Set a reminder" card. Existing cards still work.
- **Unchanged:** deliberate deletion (forget cards, "Forget all", the "Forgotten: …" confirmation), the owner-only write rule, the secret refusal and secret redaction.
- **Prompt:** Aadi's prompt now describes background memory, silent saves, and natural answers when he asks what Aadi remembers.

Agents, permissions, operational confirmations, model assignments and reasoning effort are unchanged.

## Limitations
- The time tags, the open-questions line and the summary label guide the model; they don't enforce anything. Acting on a lapsed question stays impossible through records (`ignore_item` refuses without a stored question). Nothing filters what the model writes.
- Only his messages carry times. Notifications and Aadi's replies are dated only by the messages around them.
- What gets remembered depends on the `memory_autosave` model's judgement. It can still keep a borderline detail or miss a fact. There is no checker, and the memories panel or "forget …" undoes a wrong save.
- Auto-save runs after the turn, so a fact it keeps is not available to that same turn.
- An update naming a memory the model was not shown is still saved as a new memory (unchanged behaviour). It is now subject to the forget rule.
- Every non-empty message of his now gets the autosave call. It is the same single background call, made on more messages, so memory model usage rises. This is accepted for now; it will be measured and optimised in Phase 6.
- Autosaves now run one at a time, so in a burst of messages later ones wait. Each one's 30-second budget starts when it runs.
- The order is kept in memory only. Autosaves still waiting at a shutdown are skipped, and none survives a restart (as before).
- The stale-write rules are deliberately cautious. A newer change to any candidate stops an older autosave, even one that is unrelated but was shown because it is not yet indexed. So does any deliberate change during its model call, and any deliberate forget stops the new facts of autosaves queued before it. Each can drop a fact that would have been fine; it can be said again or saved by asking.
- An autosave update still marks the memory's source as `auto`, even if he saved it explicitly (unchanged).
- `restoreMemoryVersion` has no production caller and is not ordered.
- **Before this PR:**
  - Autosaves ran concurrently with no order. An earlier message's autosave finishing late could overwrite a later correction.
  - An autosave pending when he forgot a memory could re-create it, because an update whose target was gone fell through to "save as new".
  - Short messages were never captured.
- `withdrawConfirmation` and its plumbing stay in place but have no caller now.
- The system prompts changed, so the first turns after a deploy miss the provider prompt cache once.
- `scripts/test-memory.ts` and `scripts/test-execution-reliability.ts` were updated statically. A test script that compares the exact text of a historical user message would now see the time tag. The ones checked read the latest message or match substrings.

## Manual validation (Telegram)
| # | Scenario | Expect |
|---|---|---|
| 1 | "Hey buddy, how are you doing?" | A plain greeting: no status line, no old laptop or Google Play items |
| 2 | Ask about something said earlier today | It uses the timing correctly; no `[...]` tag in its reply |
| 3 | Leave a "which one to ignore?" question unanswered; after 30+ min say "hi"; later answer "all of them" | Not raised on "hi"; the late answer is not applied without asking again |
| 4 | "I'm planning to move to Bangalore in March." Later: "Where am I moving?" | No save message at the time; the later answer knows it; the memories panel shows it |
| 5 | "Actually, make it April." | The same memory now says April (old text in history); no second memory; nothing announced |
| 6 | "I'm having coffee right now." | Nothing saved |
| 7 | "Remember that Priya prefers WhatsApp." | A natural "Got it."; no "Noted: … (work)" line |
| 8 | "Priya prefers email now, update that." | Updated silently, with a natural acknowledgement |
| 9 | "What do you remember about Priya?" | A natural answer, no ids or tags |
| 10 | "Forget that Priya prefers email." | "Forgotten: …" shown; not saved again from that message |
| 11 | "Remember my OTP is 123456." | Refused in one line; nothing saved |
| 12 | Repeat a fact already saved | No second memory |
| 13 | "My laptop budget is 75k." Then quickly: "make it 90k" | One memory, ending at 90k; never back to 75k |
| 14 | "My laptop budget is 75k." Then immediately: "forget my laptop budget" | The memory stays gone; it is not saved again from the first message |
| 15 | "ok" or "thanks" | Nothing saved (the model call happens; check the log for `Memory capture:`) |
| 16 | "My laptop budget is 75k." Then quickly: "remember my laptop budget is 90k" | Only 90k is kept; no separate 75k or 80k memory beside it (log: `not written (related memory … has a newer change)` or `… while this was being decided`) |
| 17 | While a "Remember this?" card is open, say "hi" | No claim that nothing is waiting; the card still works |
