# Aadi handoff

The original handoff describes `55211bb`. The execution and deployment sections include the B07–B09 review branch based on PR #57. Timezone for everything user-facing is **Asia/Kolkata**.

Aadi is Vishnu’s personal Telegram agent. One process, one owner, one SQLite file. The model decides; TypeScript executes tools.

---

## Architecture

### Runtime

- **Interface:** Telegram bot (grammY, long polling) in `src/bot.ts`. No HTTP server, no WhatsApp path wired up (owner-lock helpers for WhatsApp numbers exist in `src/security/owner_lock.ts` but the bot never uses them).
- **Brain:** `src/agent.ts` `runAgent` — up to **8** tool-use iterations. `complete()` in `src/llm.ts` talks to Claude (official `@anthropic-ai/sdk`) or OpenAI-compatible DeepSeek / Gemini / local Gemma.
- **Tools:** one file per tool under `src/tools/`, registered in `src/tools/index.ts` as `TOOL_ORDER` (fixed order so Anthropic’s cached tool prefix does not churn).
- **Store:** SQLite via `better-sqlite3` (`src/db.ts`). Path `AADI_DB_PATH` or `./aadi.db`. The release layout uses `~/aadi/shared/aadi.db`. Deploy never copies `*.db` or Google token files.
- **Stack:** TypeScript, Node 20+, ESM, `tsx` in dev (`npm start` / `npm run dev`).
- **Prompt:** `prompts/system.md`, `prompts/core.md` and `prompts/areas/`, put together by `src/prompts.ts` (cacheable), plus a dynamic block (Kolkata clock, send-intent context, recent upload, memories, folded history summary).

### Telegram execution and recovery, B07–B09 candidate

`TelegramRuntime.start` owns a single long poll with grammY and commits owner messages, commands and callbacks to SQLite before advancing the offset. A single worker calls `bot.handleUpdate` in receipt order. Plain model replies use a separate ordered sender. Cards and media that need a real message ID retain the bounded acknowledgement path. Approval grants and draft versions continue to live in their existing domain records.

A reply to a known meeting notification supplies its recorded attendees as reference data, including an empty attendee list. The model receives the owner’s original request. The personal reminder, draft, scheduled send and external send tools apply their usual authority checks. A sent email receipt identifies a completed delivery. A separate instruction naming the recipient can initiate a repeat through the normal approval flow.

[PR #58](https://github.com/Vishnu99229/aadi-agent/pull/58) (merge `8441ad8`) and [PR #59](https://github.com/Vishnu99229/aadi-agent/pull/59) (reviewed head `7406ec1`, merge `1187f56`) are merged. Codex found no issues at `7406ec1`. Production has run `1187f565a9b7c994efd8bc93340f74b2f1e0372e` on schema 2 since 2026-12-05 14:14:19Z. The deploy reached `stable` at 14:18:08Z. Live Telegram validation by the owner is pending. See [B07 progress: production deployment](B07_progress.md#production-deployment-2026-12-05).

The [verification and state-transition report](B07_progress.md) records the review stack, evidence, migration boundary and operating limits. The [deployment guide](DEPLOY.md) covers readiness, drain and supervisor signals.

### Agent loop (`src/agent.ts`)

1. Load system prompt, memories, and conversation history (`historyForAgent`: last **80** `messages` rows, then fold; see Conversation history).
2. Call `complete()` with `defaultToolNames` (every `TOOL_ORDER` tool; `SEND_ON_COMMAND_ENABLED` swaps `create_meeting` for `send_email`, `create_event`, `book_meeting`, `move_event` and `cancel_scheduled_send`). Chat backend comes from the model settings panel (`getTaskBackend`) unless the caller passed one.
3. If `stopReason === "tool_use"`, run **client** tools in `src/tools/*`. Provider-side tools are not used on the default path.
4. Guards before accepting a final reply:
   - **Command guarantee** (`src/command_intent.ts`): on his own message (never a forwarded one), `commandIntents` finds explicit action commands in English, and a tool from each command's family (`FAMILIES`: its action tools plus the lookups it may need first, such as `list_tasks`) has to run this turn. Families: start sequence, stop follow-ups, prospect time zone, add / remove sales fact, send email, draft (write or change), discard draft, calendar, reminder (set or cancel), add task, complete / delete task, bill (paid or skipped), add date, remove date, account (add / update / remove), memory (remember / forget / update), Q&A bank. A specific object wins over a generic word: "cancel the reminder for the call" is a reminder, not a calendar change. Where safe and needing no lookup, the tool is forced on the first step via `toolChoice` (start_sequence, set_sequence_timezone, add_sales_fact, remove_sales_fact, add_task, add_date) on DeepSeek, Gemini and local backends; Claude Sonnet 5.5 rejects forced tool use (400), so it is never sent there, and stop_sequence is never forced ("pause all" stops everything). If the turn would end with no family tool: a sequence request runs `start_sequence` in code with the name from his words (`sequenceTargets`); otherwise retry once (`commandRetryPrompt`), then reply `commandNotRunMessage` ("I didn't carry that out…"). A reply whose first line repeats an earlier answer while this turn's tools returned something new is replaced by this turn's action result, or by `commandNotRunMessage` when only a lookup ran (`echoesEarlierReply`). Added after DeepSeek answered "start a sequence for Dorothy" from chat history on 2026-11-08 without calling the tool. `scripts/test-command-guarantee.ts`.
   - **Calendar:** if the user asked about schedule and `list_events` was not called, force it once.
   - **Deferred action:** if the reply says it will check/search later (`src/deferred_action.ts`), retry once (“Do that now”).
   - **Receipt:** if the reply claims sent/booked/searched/etc. without a successful matching tool this turn (`src/receipt.ts`), retry once, then replace the reply with a failure line.
5. After a successful `web_search`, append any missing source titles/URLs.
6. Turn wrapper (`src/turns.ts`): 60s timeout, Retry button (only when nothing may have changed), outcomes in `chat_turns`.

### Model fallback cascade (`src/llm.ts` + `src/llm_fallback.ts`)

`complete()` walks `getFallbackChain(primary)`:

1. The requested backend (from the model settings panel or the caller).
2. Then `FALLBACK_CHAIN` or the default rest: **`deepseek`, `gemini`, `haiku`, `claude`**.

Skip a backend if it has no API key, or if it is Anthropic (`claude` / `haiku`) and either side is **credit-flagged**. Credit/auth errors (402, insufficient credit, invalid key, unauthorized) set `llm_backend_flags`, and the provider is tried again by one request after **15 minutes** or a restart (`src/llm_fallback.ts`); flagging Haiku also flags Claude and vice versa. DeepSeek/Gemini network failures cascade to the next usable backend; they do **not** jump straight to Claude if a non-Anthropic option remains.

`completeBackground()` (classification: bills, follow-ups, etc.) prefers DeepSeek when `DEEPSEEK_API_KEY` is set, else the brief backend from the model settings panel.

Vision (photos) uses `imageVisionBackends()`: Gemini first, then other vision-capable backends in the same chain. PDFs stay on Anthropic in the chain (`hasPdf` skips non-Anthropic). DeepSeek document extract uses `json_object` (not `json_schema`) plus a one-shot retry if dates/amounts are empty (`src/document_llm.ts`).

Local Gemma (`backend=local-gemma`) is blocked on the phone and whenever Aadi is already running (`src/local_llm_guard.ts`). It is not in the default cascade.

### Which model does which task (`src/chat_backend.ts`)

Persisted in SQLite setting `llm_task_backends` (and effort in `llm_task_efforts`). The model settings panel edits this. Code defaults after the `v3-gemini-migration` generation: **Haiku 5.5 for all five tasks**. Vishnu can set each independently:

| Task | Setting key | Used for |
| --- | --- | --- |
| `chat` | Chat and questions | Normal Telegram turns |
| `brief` | Morning brief and weekly review | Asking for the morning brief or weekly review, scheduled brief |
| `documents` | PDFs, contracts, RFPs | Upload analysis, job steps |
| `meetings` | Meeting briefs and account status | Pre-meeting brief, accounts panel status |
| `drafting` | Email drafting | Draft tools |

Display names: Haiku 5.5, Claude Sonnet 5.5, DeepSeek Flash, Gemini 3.6 Flash. Effort (`low` / `medium` / `high`) applies only to Haiku and Sonnet. Code model ids: `CLAUDE_MODEL`, `BACKGROUND_MODEL` (default `claude-haiku-5-5`), `DEEPSEEK_MODEL` (default `deepseek-flash`), `GEMINI_MODEL` (default `gemini-3.6-flash`).

`LLM_PROVIDER` must be `claude` (fail-fast). It does not choose the chat backend; the model settings panel does.

One override: while `SEND_ON_COMMAND_ENABLED` is on, `handleUserText`'s call to `runAgent` passes `backend: "claude"` when `looksLikeCommandTurn` matches his words, so turns that can act with no card run on Sonnet whatever the model settings panel says. It picks the model and grants nothing. `writeCommandEmail` always uses Sonnet with `noFallback`, at scheduled fire time too.

### Web search tiers (`src/web_search.ts`)

The model only calls the **function** tool `web_search`. Code picks the provider:

1. **DeepSeek Search API** `POST https://api.deepseek.com/v1/tools/search` (reuses `DEEPSEEK_API_KEY`)
2. **Gemini grounding** native `generateContent` + `google_search` (not the OpenAI-compat chat path)
3. **Claude** server `web_search_20250305` with `allowed_callers: ["direct"]`, skipped if Anthropic is keyless or credit-flagged

Override with `WEB_SEARCH_ORDER` and optional pin `WEB_SEARCH_PROVIDER`. Daily cap `WEB_SEARCH_DAILY_CAP` (default **100**, Kolkata day, setting `web_search_count:YYYY-MM-DD`). Cap hit → tool returns `Not searched: reached today's search limit`. All providers fail → `Not searched: no provider returned results` (no invented hits). Logs are `provider=` / `status=` / `hits=` only.

### Caching

Anthropic prompt cache, **three** breakpoints per request (`src/llm.ts`): tools, stable system prompt, latest message.

- **1h** TTL for chat-like usage tasks.
- **5m** TTL for brief, classification, document, contract review, memory extraction, `other`.

The order of a request on each provider, what it reuses and how to measure it: `docs/PROMPT_CACHING.md`.

DeepSeek reports cache-read tokens; Gemini cache rates are zero in config. Tool list order is frozen so the cached tools prefix stays stable. Conversation history is a separate mechanism (next section), not Anthropic prompt cache.

### Conversation history (`src/chat_history.ts`, `historyForAgent` in `src/agent.ts`)

**(a) Raw-message window.** `historyForAgent` in `src/agent.ts` loads every message after the summary boundary (`getMessagesAfter`), so the raw turns in the request are all that has not been folded yet. There is no message count and no fixed token budget.

`planHistoryWindow` in `src/chat_history.ts` folds the oldest finished exchanges, `HISTORY_FOLD` (10) rows a block, only when the window is larger than the room it has (`historyRoom` in `src/context_window.ts`): what the model's own context size leaves after the rest of the request and the usual work of a turn, and never more than that rest. When the model's size isn't known, only the second part applies. Tool rows longer than `TOOL_STUB_MIN_CHARS` (1500) are stubbed unless two or fewer user messages follow them.

**(b) Fold behaviour — re-folded (summary-of-summary), not truncated.** `summariseOlderMessages` in `src/agent.ts` summarises each successful block **together with the previous stored summary** (`buildSummarizerInput` in `src/chat_history.ts` prefixes `Previous summary:` when one exists, then `New turns:`), then the result **replaces** `conversation_summary` and advances `conversation_summary_until_id`. Older raw rows are not truncated in place; they stay in `messages` but are skipped on later turns by `until_id`. Before summarising, each tool row becomes its call line, with no result text (`summarizerTurns`, PR #70). Then `buildSummarizerInput` takes each message whole and applies `redactAllSecrets` per message and to the joined input; the summary output is also passed through `redactAllSecrets`. The merged summary is injected as `Earlier conversation summary:` in `system.dynamic`. If a fold LLM call fails, later blocks in that turn are skipped (`break`); already-written summary/`until_id` stay.

**(d) Tool rows are records, not replies (PR #70).** A `tool` row is the stored result of a tool call (`saveMessage("tool", …)` in the loop), not something Aadi said.
- `storedToLlmMessages` in `src/agent.ts` gives the model only his messages and the replies he was shown.
- `system.dynamic` gets a code-written log of the window's tool calls (`toolRecordsContext` in `src/chat_history.ts`, built in `historyForAgent` from the stored rows). Each line has the tool, when it ran, the time tag of the message of his it came after, and the ids `extractRefs` finds (`email:`, `draft:`, `document:`, `build:`).
- No result text is shown. A result can be outside text (an email, a web page), and the system context carries the weight of Aadi's own instructions.
- Content needed now is opened with a tool this turn, so it returns as a tool result. Specialists and the recent-upload line already work this way.
- Before this, a tool row was merged into the next assistant turn. On 9 Dec 2026, DeepSeek copied a stored `update_memory` result (`{"id":59,"updated":true,…}`) into a reply as `{"id":61,"updated":true}`.
- Specialists' windows already dropped tool rows for references (`historyForSpecialist`). Since PR #70 their references come from the stored rows, before any stub. A hand-off keeps that window and its references.
- Summaries follow the same rule. `summariseOlderMessages` writes from `summarizerTurns(block)`:
  - his messages and the replies he saw, as stored, with their confirmation lines and draft cards;
  - each tool row as its log line with references, never its result.
- The fold uses the stored rows, so references survive stubbing.
- `extractRefs` takes each email's mailbox from the tool's own metadata:
  - for `read_email`, its header alone (`Account`, `Tag`, `Message record`, `Thread ID`, before From and the body), for the message and its thread;
  - for `search_emails`, and `read_email` with several emails or whole threads, its JSON;
  - otherwise a pattern.
- Records quoted in a body never affect it. Before, every email reference said `work`.
- What can still be retrieved, and what is no longer available: `docs/PR70_HISTORICAL_CONTEXT.md`.

**(c) `messages` is not searchable.** Runtime reads of the `messages` table go only through `getRecentMessages` (agent lookback; outbound last-assistant check). There is no SQL search, FTS, or tool that queries chat history. `search_memories` / `search_notes` / `search_qa_bank` hit other tables. Clearing the conversation history (`run_maintenance` `clear_conversation_history`, on his tap; `clearMessages`) deletes all `messages` rows and the two summary settings.


### Conversation context, Phase 5 (stacked draft PRs #60, #61, #62; not merged)

Every owner turn reads one projection of the conversation, whatever its wording and whichever agent answers it. There are four memory layers:

- **Recent conversation (`messages`).**
  - Every owner turn is stored, however it was answered (`src/conversation_record.ts`, `recordOwnerTurn` in `handleUserText`). That includes turns code answered before any model (a calendar reference, a listing, a refusal).
  - Each draft card he was shown is stored as `[Draft shown to Vishnu for approval · draft <id> · <account> mailbox]` with To, Cc, Subject and the body, cut at 4,000 characters with a marker. That is how a discarded draft can be recreated (as a new draft with a new card) or explained.
  - A reply Telegram refused is marked `[Not delivered by Telegram…]`. On the direct path the turn record does this; on the B07 inbox path `finishReply` calls `markReplyUndelivered`.
  - Forwarded text is never stored as his words.
- **Episodic.** The running summary (`conversation_summary`) now ranks below the recent messages. Older chat is the model's choice of `search_history`. The keyword retrieval and Gmail prefetch (`context_lookup.ts`) are deleted.
- **Semantic.** Memories, as before (`memoryContextLine`).
- **Operational.** The pending action, approvals, the active meeting (`activeMeetingNote`) and contact picks.
  - Wording never replaces the open email (F03).
  - His pick for a name ("Which Hardik?") breaks the same tie for an hour (B02).

**Specialists.** They get the same window as Aadi, (a)–(b) above, whole, with the whole summary. Earlier tool output appears as references only. A request too large for the model that answers it is fitted to that model when it is sent (`src/context_window.ts`). Only the laptop model gets a shorter window, the newest 16,000 characters.

**Forgetting.**
- Clearing the conversation history (asked for in words, confirmed by a tap) clears everything.
- `discard_pending_draft` with `forget_content` rewrites that draft's card and tool rows to "content forgotten at Vishnu's request" and deletes their embeddings.

Tests: `test-conversation-context`, `test-phase5-recipients`. Record: `docs/PHASE5_CHECKPOINT.md`.
---

## Live features (command + safety gate)

Gates in one line: **owner lock** = ignore anyone except `OWNER_TELEGRAM_ID`. **Send/book/delete** = Telegram approval tap, unless an aadi.mdc exception below. **Receipt** = cannot claim the action without a successful tool this turn.

### Conversation boundary, chronology and autonomous memory (PR #69)

**Context boundary.** `conversation_summary_until_id` is the start of the active conversation. Every reader that puts chat into a model's context takes only messages after it:
- Aadi's folded window (`historyForAgent`) and the specialists' window;
- the memory search for a turn (`getActiveRecentMessages` in `src/db.ts`, used in `runAgent`);
- the background memory autosave's view of the conversation.

Moving the boundary forward (the 9 Dec 2026 reset did it by hand, with the old value and summary kept in a `conversation_context_archive:<time>` settings row) gives a fresh context. No message, embedding, memory or record is deleted. Older chat stays reachable through `search_history`.

**Chronology.** In the model's history each of his earlier messages starts with the time he sent it, in Asia/Kolkata (`messageTimeTag` in `src/chat_history.ts`, applied in `storedToLlmMessages`): `[Wed, 9 Dec 2026, 2:05 pm] …`.
- Aadi's own messages carry no tag, so the model has nothing to copy into its replies.
- This turn's message has none either; the current time is in the dynamic context.
- The tag comes from the stored time, so the history prefix is identical on every turn and provider prompt caching still applies.

**Open questions.** The turn state (`actionContext` in `src/agents/orchestrator.ts`) lists an open contact or ignore question when its record is live. When neither is open and no task is waiting on his answer, it says exactly that (`openQuestionsNote`), and that one surviving only in the chat or the summary has lapsed. It names only those records: cards with buttons (Remember this?, Forget, sends, approvals) and pending actions are not covered, so it never says no question at all is open. The summary is labelled as history: nothing in it is open unless the current state lists it. Acting on a lapsed question was already impossible: `ignore_item` refuses `candidate_numbers` with no stored question.

**Autonomous memory.** After each of his own messages, the existing `memory_autosave` call (one model call, as before) decides what deserves remembering.
- **Inputs:** his message; the last 6 messages of the active conversation with their times (context only, facts come from his words); and the saved memories closest to his message, alone and in that context. Both queries go in one embedding request.
- **Judgement:** the model weighs relevance, importance, durability and context itself. Code has no importance tiers or keyword rules; the old important/unsure/trivial weight is gone.
- **Writes:** it returns at most two facts, each new or an update of a candidate it was shown (the old text goes to `memory_history`). An update that changes nothing is skipped; an identical fact is never saved twice; a fact holding a secret is refused (`isSensitiveMemoryText`).
- **When it runs:** a turn that ran a memory write tool (`save_memory`, `update_memory`, `forget_memory`) is not captured again (`ranMemoryWrite`). A turn that only read memories is. Length is no test: only an empty message is skipped, so "make it 90k" is judged too.
- **Order:** autosaves run one at a time in message order. Each takes an order number when queued, and each deliberate save, update or forget takes the next. An autosave of an earlier message writes nothing when its update target was forgotten, when a newer decision changed or forgot any candidate it was shown, or when he changed a memory during its model call. It also adds no new fact after a later forget. It uses ids and order only, with no extra call (`supersededBy` in `src/memory.ts`). The order is in memory only.
- **Silence:** memory saves and updates show nothing. `save_memory` and `update_memory` record no confirmation, so the model acknowledges an explicit request in its own words. A Yes on a "Remember this?" card answers on the button only. Dated memories no longer get a "Set a reminder" card; older cards still work. Forgetting is unchanged: the forget cards, "Forget all", and the "Forgotten: …" confirmation.

### Owner requests (no slash commands)

Aadi has no slash commands (`src/bot.ts`). Vishnu asks in his own words, and Aadi picks the tool. Each start clears any command menu an earlier version registered and registers none (`clearBotCommandMenu`, `src/telegram_commands.ts`). Buttons on cards and panels stay: a tap is a structured choice, not wording.

| He asks for | Tool | Gate |
| --- | --- | --- |
| A panel or report: menu, settings, model settings (per-agent model and effort), ignored items, outbox, scheduled emails (Cancel button each), sequences (Stop button each), upcoming bills, open tasks, recent builds, jobs, meetings, agent report (day or week), model recommendations, cost, health, memories (forget buttons), morning brief, weekly review, next meeting brief, accounts, greeting | `show_panel` (`src/tools/owner_surface_tools.ts`) | Owner lock; read-only; models change only by his tap |
| Voice replies or the quick keyboard on or off | `change_setting` | Owner lock; only when he asks for that change now |
| An encrypted database backup now | `run_maintenance` `send_backup` | Owner lock; requires `BACKUP_PASSWORD`; AES-256-CBC |
| Clear the conversation history (not memories, tasks or records) | `run_maintenance` `clear_conversation_history` | Owner lock; confirm card, cleared only on his tap (`clearMessages`) |
| File notes from a meeting he had | `file_meeting_notes` | Owner lock |
| A code change | `prepare_build` | Owner lock; Start / Cancel card; CI; protected-path block; optional auto-merge |
| Follow-ups for a prospect | `start_sequence` | Owner lock; quoted and document text is data; Start card when tentative, for a partner, for outsiders on Cc, for exact wording and for an unsent draft |
| Change, pause or resume follow-ups | `change_sequence` | Owner lock; changing or resuming needs his own turn; new exact wording or a sequence not yet begun goes back on a card |
| Cancel a running multi-step job | `manage_big_job` | Owner lock; jobs cannot send/book |
| Forget a memory | `forget_memory` | Owner lock |

Retry callback `retry:<turnId>` re-runs the last failed user text for that turn, once. The button is shown only when the turn's execution record shows nothing changed or is still running, and that record is read again at the tap (`offerRetry` / `takeRetry`, `src/turns.ts`). A used button, or one from before a restart, is refused. See `docs/F228_REPLY_LOST_AFTER_CHANGE.md`.

### Chat tools (no slash command)

Reading / searching / drafting is free. Side effects:

| Tool / flow | Gate |
| --- | --- |
| `search_emails`, `read_email`, `list_events`, `read_document`, `search_drive`, `web_search`, lists of tasks/bills/dates/notes/QA | Read-only |
| `draft_reply`, `draft_new_email` | Default: Send / Edit / Discard card (`pending_actions`). **Exception:** `send_immediately: true` on Vishnu’s own chat/voice turn (`sendConfirmation` present) — `allowOwnerChatSendDraft`. Never from email body text | While `SEND_ON_COMMAND_ENABLED` is on, `sendCreatedDraftNow` refuses, so `send_immediately` makes a Send card
| `confirm_send_pending_draft` | Vishnu’s chat confirmation of a listed draft; still goes through `performDraftSend` |
| `propose_calendar_event` | Create Event approval card |
| `create_meeting` | Owner chat/voice is the approval (`allowOwnerChatCreateEvent`); work calendar + Meet; never from email text. While `SEND_ON_COMMAND_ENABLED` is on it refuses, and `book_meeting` takes over |
| `delete_calendar_event` | Owner chat/voice (`allowOwnerChatDeleteEvent`); never from email text. While `SEND_ON_COMMAND_ENABLED` is on, `notAnEventCommand` also applies |
| `add_calendar_attendee` | Owner chat/voice (`allowOwnerChatAddAttendee`); `sendUpdates=all`; never from email text. While `SEND_ON_COMMAND_ENABLED` is on, the attendee goes through `resolveCommandAttendee`: in his own words, exactly one address |
| `draft_mom` | New work email, still Send / Edit / Discard |
| `start_sequence` | Owner chat/voice (`allowOwnerChatStartSequence`) plus a clear phrase (`isExplicitSequenceRequest`). Only shows the Start card. Not in `FORWARDED_TOOLS` |
| `stop_sequence` | Owner chat/voice (`allowOwnerChatStopSequence`). `matchSequencesForStop` by name, company, address or "all", over running sequences, approved ones waiting for their draft and untapped Start cards; asks first when more than one matches; the result says exactly what stopped. Not in `FORWARDED_TOOLS` |
| `change_sequence` (`src/sequence_changes.ts`) | Owner chat/voice (`allowOwnerChatChangeSequence`); change and resume also `allowOwnTurnSequenceEnrollment`. One sequence per change, "all" only for pause and resume. Sent follow-ups never change. New exact wording pauses the sequence behind a card (`seq:approve:<id>:<revision>`); a sequence not yet begun gets a new Start card (`reofferSequence`). Every write checks `revision`, and the send claim refuses a paused row or one whose revision moved since its text was written. Not in `FORWARDED_TOOLS` |
| Sequence follow-up email (`sendSequenceStep`, `src/security/sequence_send.ts`) | **No tap per email and no content check**, a deliberate exception: Vishnu taps Start once, and every written follow-up goes out as written (his decision, 2026-11-07). `evaluateSequenceSendGate`: `SEQUENCES_ENABLED`; work account and work sender; recipient exactly the enrolled `prospect_email`; Cc only his own-domain teammates, on the first follow-up unless he chose every one (`cc_first_only`), never Bcc; never `epicode.in` or self; a partner or account (`blockedAutoSendDomains`, accounts) only when he approved that exact address on a Start card (`partner_ok`); never do-not-contact; not while paused; one open sequence per person (several people at one company each get their own); manual bumps count toward the 4; body is the stored written draft; live Message-ID present; Mon-Fri 09:00-17:00 in the prospect's own zone, with no IST floor (`inSendWindow`), so US prospects get mail in their morning; `SEQUENCE_DAILY_SEND_CAP`; `SEQUENCE_MIN_SPACING_MINUTES`. `claimSalesStepSending` runs before the Gmail call, so a crash can't double-send. `scripts/test-security.ts` allows `messages.send` in exactly this file, `auto_book.ts` and `command_send.ts`; `scripts/test-sequence-send.ts` covers the gate |
| Email on command (`send_email` → `sendCommandEmail`, `src/security/command_send.ts`) | **No tap and no content check**, a deliberate exception, and only with `SEND_ON_COMMAND_ENABLED`. Fires on Vishnu's own chat or voice turn (`allowOwnerChatCommandSend`); not in `FORWARDED_TOOLS`. `notASendCommand` refuses "draft", "write", "prepare", "remind me", "don't send" and similar; "reply to X" sends. Each recipient must be in his own words (`namedInOwnWords`), or be an address Aadi offered him, then `resolveRecipient` must find exactly one address on the thread, in his mail, or in a memory he gave or confirmed; zero or several asks, by buttons when several. `evaluateCommandSendGate` allows only those addresses, and no email that mentions an attachment. `claimCommandSend` runs before the Gmail call, keyed on the command, so a retry can't double-send. While the toggle is on, `sendCreatedDraftNow` refuses, so `send_immediately` makes a Send card. Written by `writeCommandEmail`, Sonnet only, no fallback; card and account numbers are stripped from its input |
| Calendar on command (`create_event`, `move_event`, `delete_calendar_event`) | **No tap**, only with `SEND_ON_COMMAND_ENABLED`, on Vishnu's own chat or voice turn; not in `FORWARDED_TOOLS`. `createOwnerCalendarEvent` invites nobody. `moveOwnerCalendarEvent` tells existing attendees. `notAnEventCommand` refuses "don't", "should I", "remind me to", "propose" and similar. Off: `create_event` and `move_event` are hidden and refuse |
| Meeting on command (`book_meeting` → `bookResolvedMeeting`, `createCommandEvent`) | **No tap**, only with `SEND_ON_COMMAND_ENABLED`. The invite takes the email path: `recipientSlots` needs each attendee in his own words, `resolveRecipient` needs exactly one address, zero or several asks. `evaluateCommandEventGate` then `claimCommandSend` then `events.insert`, so a repeat can't invite twice. A clash is a warning in the reply, not a stop. While on, `create_meeting` refuses and `add_calendar_attendee` resolves through `resolveCommandAttendee` |
| `cancel_scheduled_send` | Owner chat/voice (`allowOwnerChatCancelScheduledSend`), through `cancelScheduledSendFromTool`. By name, address, subject or "all"; asks first when more than one matches. Closes the task too. Not in `FORWARDED_TOOLS` |
| Scheduled email on command (`send_email` with `send_on` → `fireScheduledSend`) | Same checks as sending now, on Vishnu's own turn. `createScheduledSend` saves the row and a normal task together; `recheckRecipients` looks the recipients up again at fire time and `holdScheduledSend` holds and asks if they changed. `claimScheduledSend` runs after writing, right before `sendCommandEmail`, and needs the task open, so a cancel by any route stops it. A step stuck in `sending` is reported and never resent. Cancel: `cancel_scheduled_send`, the Cancel button on the scheduled emails panel, or closing the task. Off: nothing fires |
| Sequence time zone and step 3 times | `resolveProspectTimezone` (`src/sequence_timezone.ts`) runs at Start, and before the first send if Start's lookup failed: (a) the UTC offset on the newest Date header of their own mail, named as a US or Indian zone when one matches that day, so daylight saving follows; (b) a place in their signature or the thread; (c) a company that is clearly US-only (US Pacific when the city is unclear) or clearly outside the US; (d) the fallback zone, `SEQUENCE_FALLBACK_TIMEZONE`, which is `MEETING_TIMEZONE` (his own zone) when unset or not a zone name. A global company with no place of theirs (NiCE, Talkdesk) is no evidence of where they work, so it gets (d), not Pacific. Their own evidence comes first: only a place in their own signature or thread overrides their Date header, and a company guess never does. (b) and (c) come from one background model call (`LOCATION_SYSTEM`); nothing else calls a model. A +0000 header loses to a place that is evidence, since it's often a mail server's clock. Stored as `prospect_timezone` (IANA name or `+HH:MM`) with `prospect_timezone_source`. The sequences panel, the Start messages and tool results say how it was found: "Munil Shah, Talkdesk - US Eastern (verified: set by you)", "(inferred from their signature)", "(inferred from company HQ)" and the like, or "(fallback: no location found for them)", and a Start on the fallback says "9am-5pm India time", not "their time". Source `fallback` is never looked up again; rows from before it keep `default` (US Pacific), shown as "(old default: no location found)". Vishnu corrects it with `set_sequence_timezone` ("Munil is in New York"), source `owner`, never looked up again; `setSalesSequenceTimezone` replaces an `owner` zone only with his own, so a lookup that finishes after his correction changes nothing. Step 3 offers up to 3 of his free times (`MEETING_HOURS` and free/busy) that also fall in 09:00-18:00 on their weekday (`slotInProspectHours`); with none, it asks them for a time. With his default 10:00-18:30 IST hours, US zones never overlap, so US step 3 always asks |
| Auto-scheduling email (`sendSchedulingEmail`) | **No tap** for a lone prospect. Only the three fixed templates (proposal / clarify / confirm) with a validated opening line. `autoSendBlockedParty` blocks the three automatic paths when the sender, reply From, or a non-self attendee/Cc is a partner domain or `epicode.in`: first proposal (`processInboundMeetingMessage`) becomes the not-replying card; a reply (`processReplyOnProposal`) is handed over; a delayed confirm (`processDuePendingBookings`) is not sent and the private calendar event is left in place. `handleMeetingBookCallback` ("Actually, offer slots") and `sendCreatedDraftNow` (send-it) are not blocked |
| Auto-book from Epicode inbox | Prospects only (`AUTO_HANDLE_SENDER_TYPES`). Confidence `AUTO_BOOK_MIN_CONFIDENCE`, daily caps (`AUTO_BOOK_DAILY_CAP`, `AUTO_SEND_DAILY_CAP`); template body must match. Domain block is `blockedAutoSendDomains`: `PARTNER_DOMAINS`, `email_domains` on partner and end-client accounts, and `epicode.in`. `scripts/test-security.ts` forges From/Cc; `scripts/test-stage12.ts` covers the partner guard |
| Voice notes | Needs `SARVAM_API_KEY`; ≤30s; transcript is treated as Vishnu’s chat (same sendConfirmation). A non-forwarded voice note gets one voice note back (`deliverVoiceTurn`), captioned with Aadi’s words only (`voiceCaption`); the agent is told to answer as speech (`voiceAnswer: "spoken"`), and long answers are cut at a sentence with "Want me to send that in writing?" (`speechText`). Cards made during the turn are held (`collectVoiceCards`, `holdForVoiceNote`) and the first card's buttons ride on the voice note with the short text they need; `installCaptionEditFallback` turns a later text edit of that message into a caption edit. Text only when he asks in writing (`wantsItInWriting`, `voiceAnswer: "written"`) or the voice fails, then the full text and every card |
| Photos / PDFs / Drive | Ingest to `documents` (7-day expiry); analysis via document backends |
| Jobs (RFP / every-question) | Plan from **owner text only**; forbidden step types `send` / `book` / calendar writes; done-checks; no spending cap; 3 attempts; stuck 10 min |

### Scheduled jobs (`src/index.ts` + `src/scheduler.ts`)

Self-scheduling `setTimeout`, Asia/Kolkata. Last success in `job_runs`. Catch-up: 4h for daily, 12h for weekly. Job timeout 5 min (job-queue 10 min). Heartbeat file written on success.

| Job | When | Gate |
| --- | --- | --- |
| `morning-brief` | `BRIEF_TIME` (default 08:00) | Off until setting `morning_brief=on` |
| `bill-scan` | `BILL_SCAN_TIME` (default 09:00); prefers DeepSeek off-peak | Classify only; no send |
| `important-dates` | 09:00 daily | Telegram ping |
| `promise-scan` | Weekdays 09:00; DeepSeek off-peak preferred | Creates open tasks from work Sent; not a mail send |
| `weekly-review` | `WEEKLY_REVIEW_TIME` default 19:00 Sundays | Telegram only |
| `weekly-backup` | Sundays 21:00 | Encrypted file to Telegram if `BACKUP_PASSWORD` set |
| `sequence-detect` | every 30 min when `SEQUENCES_ENABLED` | `runSequenceDetection`: offers a Start card only, creates no active sequence |
| `scheduled-send` | every minute when `SEND_ON_COMMAND_ENABLED` | `runScheduledSendTick`: closed tasks cancel, stuck sends are reported, due sends go out, written fresh on Sonnet. Late ones fire when the phone is back |
| `sequence-send` | every 5 min when `SEQUENCES_ENABLED` | `runSequenceTick`: first `startSentDraftSequences` (approved sequences whose draft has gone out begin; ones whose draft was discarded, readdressed or left unsent 14 days close, with a line to him), then `evaluateStopRules` on every active sequence, paused ones included (out-of-office sorted first by `classifyInbound`), the 5-day ping (`pingWaitingCards`), then at most one send, with all stop rules checked again right before it. The meeting rule (`bookedSince`) counts only a meeting put on his calendar after the follow-ups began: not an earlier one, even if moved, nor offered times or an event card he hasn't approved. `stop_on_meeting: false` turns it off for one sequence. Also a line on the health panel (`off` when disabled). No per-send message and no digest |
| `meeting-inbox` | every 10 min | `processInboundMeetingMessage`. `gatherMeetingContext` (thread, sender's recent mail, memories, `searchHistory`, accounts) runs before `detectMeetingRequest`. Auto-send only for `prospect_enquiry` (`AUTO_HANDLE_SENDER_TYPES`). Partner / own domains get the not-replying card instead |
| `meeting-poll` | every 2 min | Same |
| `meeting-pending` | every 1 min | `processDuePendingBookings` after `AUTO_BOOK_DELAY_MINUTES`. A blocked partner/own confirm is not patched and not mailed; the event inserted with `sendUpdates: "none"` stays on the calendar |
| `meeting-prebrief` | every 5 min | Telegram brief `PRE_MEETING_MINUTES` before work meetings with externals |
| `attachment-alerts` | every 10 min | Review / Ignore buttons; no analyse until Review |
| `build-poll` | every 1 min | CI + protected areas |
| `job-queue` | every 1 min | Done-checks; no send/book steps |
| `message-embed` | every 5 min, including once at startup | `registerMessageEmbed` / `runMessageEmbed`. Embeds user and assistant rows only, outside the chat turn |
| Reminder tick | every 1 min | Telegram reminders |
| Document expiry | daily | Deletes `documents` older than 7 days |
| Approval expiry | hourly | Draft cards 3h; create-event cards 24h |

`runMessageEmbed` redacts with `redactAllSecrets`, caps at `TOOL_STUB_MIN_CHARS`, and skips text shorter than `EMBED_MIN_CHARS` (`skip_reason` `short`, null vector). Stored text is `documentEmbedText` (`title: none | text: …`). Queries use `queryEmbedText` (`task: search result | query: …`). `searchHistory` scores only the current `EMBED_MODEL` and `EMBED_SCHEME`, covers the whole chat (for the `search_history` tool, matches after the summary boundary, which are in the window already, come on top of its limit), and returns `SEARCH_HISTORY_NO_MATCH` when nothing reaches `SEARCH_HISTORY_MIN_SCORE` (0.68). The tool is `search_history`, last in `TOOL_ORDER`.

---

## `.env` key names (never values)

Required at process start (`src/security/env_guard.ts`): `TELEGRAM_BOT_TOKEN`, `OWNER_TELEGRAM_ID`, `BRIEF_TIME`, `ANTHROPIC_API_KEY`, `CLAUDE_MODEL`.

| Name | Purpose |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | Bot API |
| `OWNER_TELEGRAM_ID` | Sole Telegram user who gets replies |
| `BRIEF_TIME` | Morning brief clock `HH:MM` |
| `ANTHROPIC_API_KEY` | Claude / Haiku / Claude web-search fallback |
| `CLAUDE_MODEL` | Sonnet model id |
| `BACKGROUND_MODEL` | Haiku id for the model settings panel's haiku choice and some background paths (default `claude-haiku-5-5`) |
| `LLM_PROVIDER` | Must be `claude` |
| `BILL_SCAN_TIME` | Bill scan clock |
| `WEEKLY_REVIEW_TIME` | Sunday review clock |
| `PRE_MEETING_MINUTES` | Comma list e.g. `15,10,5` |
| `SKIP_INTERNAL_RECURRING` | Skip internal recurring events in briefs (default true) |
| `GOOGLE_SHEET_ID` | Optional sheet; `none` disables |
| `GEMINI_API_KEY` | Gemini chat, vision, grounding |
| `GEMINI_MODEL` | Default `gemini-3.6-flash` |
| `DEEPSEEK_API_KEY` | Chat + Search API |
| `DEEPSEEK_MODEL` / `DEEPSEEK_REASONER_MODEL` | Default `deepseek-flash` |
| `SARVAM_API_KEY` | Voice transcription |
| `VOICE_NOTES_ENABLED` | Deploy.sh only: if true, `SARVAM_API_KEY` is required to deploy |
| `BACKUP_PASSWORD` | openssl AES-256-CBC for Telegram DB copies |
| `GOOGLE_VISION_API_KEY` | Optional photo OCR |
| `CURSOR_API_KEY` | Build cloud agents (`prepare_build`) |
| `GITHUB_TOKEN` | Build PRs (repo `Vishnu99229/aadi-agent`) |
| `AUTO_DEPLOY` | Merge+phone deploy when CI is green and no protected paths |
| `MEETING_TIMEZONE` | Default Asia/Kolkata |
| `MEETING_HOURS` / `MEETING_BREAK` | Slot window `HH:MM-HH:MM` |
| `MEETING_BUFFER_MINUTES` | Buffer between meetings |
| `MEETING_DEFAULT_MINUTES` | Default duration |
| `MEETING_SLOTS_TO_OFFER` | How many slots to propose |
| `MEETING_MIN_NOTICE_HOURS` | Earliest bookable |
| `MEETING_HORIZON_DAYS` | How far to search |
| `MEETING_HOLDS_ON_PROPOSE` | Optional hold events |
| `AUTO_BOOK` | Inbox auto-book on/off |
| `MEETING_MODE` | `auto` or `assist` |
| `AUTO_BOOK_DELAY_MINUTES` | Delay before sending confirm |
| `AUTO_BOOK_DAILY_CAP` | Max auto-books / Kolkata day |
| `AUTO_SEND_DAILY_CAP` | Max auto scheduling emails / day |
| `AUTO_BOOK_MIN_CONFIDENCE` | Classifier threshold |
| `MEETING_TEST_SENDERS` | Extra From addresses treated as prospects |
| `SELF_EMAIL_ADDRESSES` | Extra mailboxes treated as Vishnu by `loadFollowupSelfAddresses` in `src/mail_helpers.ts` (plus both accounts' profile and send-as aliases). A sent email whose To is only those addresses is dropped by `isAlgorithmicallyExcluded` |
| `PARTNER_DOMAINS` | Comma-separated. Default `supertroninfotech.com,supertronindia.com,pinnacle.in,shriramlife.com` when unset; setting it replaces the default, it doesn't add to it. `pinnacle.in` is the From domain on Pinnacle Teleservices mail and that account's `email_domains` |
| `SEND_ON_COMMAND_ENABLED` | Turns on `send_email` (no card, no content check), calendar on command and scheduled sends, routes those turns to Sonnet (`looksLikeCommandTurn`), and makes `send_immediately` a Send card. Default off, which leaves today's behaviour unchanged |
| `SEQUENCES_ENABLED` | Kill switch for sequence detection and sending. Default off |
| `SEQUENCE_STEP_DAYS`, `SEQUENCE_PITCH_MIN_CONFIDENCE`, `SEQUENCE_DAILY_SEND_CAP`, `SEQUENCE_MIN_SPACING_MINUTES` | Defaults 2 days, 0.75, 15 a day, 3 minutes |
| `SEQUENCE_FALLBACK_TIMEZONE` | A prospect's zone when nothing places them (see "Sequence time zone"). Empty, or not a zone name, means `MEETING_TIMEZONE`; that one invalid too means Asia/Kolkata. One log line, never a stop |
| `WEB_SEARCH_ORDER` | Default `deepseek,gemini,claude` |
| `WEB_SEARCH_PROVIDER` | Optional pin, tried first |
| `WEB_SEARCH_DAILY_CAP` | Default 100 |
| `EMBED_DAILY_TOKEN_CAP` | Kolkata-day cap for `runMessageEmbed`. Default 200000 |
| `FALLBACK_CHAIN` | Override LLM rest chain (not in `.env.example`) |
| `AADI_DB_PATH` | SQLite path; tests use `:memory:` |
| `LOCAL_LLM_BASE_URL` / `LOCAL_LLM_MODEL` | Ollama; Mac-only |
| `LLM_*_COST_PER_MILLION` | Sonnet rates (input/output/cache write/read, plus `LLM_CACHE_CREATION_1H_COST_PER_MILLION`) |
| `BACKGROUND_*_COST_PER_MILLION` | Haiku rates |
| `GEMINI_*_COST_PER_MILLION` | Gemini rates |
| `DEEPSEEK_*_COST_PER_MILLION` | DeepSeek rates |
| `PHONE_HOST` | Deploy SSH host override (script, default `i2301`) |
| `DOTENV_CONFIG_PATH` | Tests only (`scripts/fixtures/test.env`) |

Not env: `google-credentials.json`, `google-token.json` (personal Gmail), `google-token-work.json` (Epicode). Gitignored. Work calendar write scope is only on the work token.

---

## Security gates and the tests that enforce them

### Owner lock

`bot.use(ownerOnly(config.ownerTelegramId))` in `src/bot.ts`. Non-owner updates return without `next()`. `scripts/test-security.ts` checks stranger ids are ignored, owner is handled, and `bot.ts` must **import** `ownerOnly` (not inline a copy).

### Send / book / delete gate

`src/security/send_approval.ts`:

- `allowSendDraft` — Send button `approval:send:<id>` on a **pending** row.
- `allowCreateEvent` — Create button `approval:create:<id>`.
- Owner-chat exceptions: `allowOwnerChatSendDraft`, `allowOwnerChatCommandSend`, `allowOwnerChatCreateEvent`, `allowOwnerChatDeleteEvent`, `allowOwnerChatMoveEvent`, `allowOwnerChatAddAttendee`, `allowOwnerChatCancelScheduledSend` — require a real `chatId` + `messageId` from Vishnu’s turn.

Sequence stop rules live in `evaluateStopRules` (`src/sequence_rules.ts`) and run in `applyStopRules` (`src/sequence_runner.ts`). `colleagueWroteOnThread` stops a sequence when anyone else at `epicode.in` writes on its thread after enrolment, to the prospect or to Vishnu; the `SENT` label keeps his own aliases out of it. `runPromiseScan` skips `isSalesSequenceSentMessage`, so a sequence email never becomes a promise task. The old follow-up tracker (`/followups`, the Waiting on panel, the daily "N days with no reply" pings, `track_thread` / `stop_tracking` / `list_waiting`, the `followups` table) was removed on 2026-11-08; "follow up on my email to X" and "remind me to follow up with X" now offer the sequence Start card (`isExplicitSequenceRequest`). Its shared mail helpers moved unchanged to `src/mail_helpers.ts`. `prepareSequenceStep` writes each follow-up from `salesFactsText()`: `docs/sales_facts.md` merged with the facts Vishnu adds by chat (`add_sales_fact`, `list_sales_facts`, `remove_sales_fact`, table `sales_facts_added`), read fresh for every follow-up. There is no checker: a writer failure waits and retries hourly. The four chat tools are owner-only and out of `FORWARDED_TOOLS`. A reply from anyone at the prospect's company still stops every sequence to that company (unchanged stop rule). His own email stops a sequence when it goes to the prospect, or to anyone at their company on that thread; another email to a colleague of theirs leaves it running.

**Campaign sequences (PR #96).** `start_sequence` takes 1–6 follow-ups, one interval or one per follow-up (`steps[].days`), a brief or his exact wording per follow-up (`steps[].brief`, `steps[].text`), an `objective`, and `cc` (`none`, `first`, `all`) with `cc_people` (own-domain addresses only). The settings live in `src/sequence_plan.ts` (pure) and on the row (`plan`, `objective`, step `gap_days`, `brief`, `fixed_text`); exact wording is sent with no model call, footer and signature added. Fresh outreach is two approvals: the model drafts the email (`draft_new_email`), then calls `start_sequence` with `source: "draft"`, which only ever posts a Start card. The row waits on `thread_id = 'draft:<id>'`; Start approves it (`approved_at`), the draft keeps its own Send card, and `startSentDraftSequences` begins the sequence once the email is seen in Sent: Aadi's own record of the send, or, for one he sent from Gmail himself, the email the draft became, recognised by identity only (the draft's own Gmail message now sent, or the one email to the prospect on the draft's thread sent since it was last seen unsent whose subject is the draft's and whose words are exactly the draft's as seen, kept in `draft_seen`). Only what Gmail reliably adds at the end is set aside first, on both sides: the quoted thread (an "On … <address> wrote:" line followed by nothing but quoted lines) and his own Gmail signature, exactly as Gmail holds it. Any other text added or changed, anywhere, means it isn't surely the draft. Several matches, or an email that isn't the draft as seen, close the sequence and he is told; the newest email or a subject alone never decides. Activation, binding the sent email and closing a waiting sequence each name the revision they read, in the same write (`activateSalesSequence` takes the approved `revision`, and `requireApproval` for an approved draft), so settings changed meanwhile are never enrolled. A card's No and Never are bound the same way: their buttons carry the card's version as Start's does, and a tap from a card that no longer shows the row is refused with nothing written (`declineIsCurrent`). A card posted before those buttons carried a version counts only if it is the row's card on record (`card_message_id`, cleared whenever the settings change), or the row has no version at all (a detection card never changed). The stop and Never's do-not-contact entry are one transaction at the revision checked (`declineProposedSalesSequence`). For his own request a thread he has answered before can be used again: only mail after his latest email (`baseline_at`) counts as a reply, and delivery failures anywhere still count. A partner or account is allowed only when he gave the exact address, and always on a Start card (`partner_ok`); `epicode.in` never. `change_sequence` changes, pauses or resumes; every write moves `revision`, and a send is refused when the row is paused or its revision moved since the text was written. Rollback: rows that need this release are `plan_version = 2` with their due time in `due_at` and `next_step_at` NULL, which older releases read as paused, and their card buttons carry a revision the older Start handler ignores. One open sequence per thread is a partial unique index (`idx_sales_sequences_open_thread`) in place of the old table-level `UNIQUE (account, thread_id)`, so a thread can have a new sequence after an earlier one ended.

**Each draft is its own approval (PR #71).** A pending draft is identified by its Gmail draft id and mailbox (`pending_actions` row, card, `card_message_recipients`). Creating, updating or sending one draft never replaces, closes or hides another, even one to the same people: `registerPendingDraft` touches only its own draft id, and `settleDraftDelivery` closes only the delivered draft. A draft leaves the pending set through its own outcome only: sent, discarded by id (`discard_pending_draft`, which deletes the Gmail draft), or expired. Replacing a draft is two explicit steps the model takes only when he asks: create the new one, then discard the old one by its draft id. While any other draft waits on its approval card (pending, posted and not stale, whoever it goes to, either mailbox), a text request never delivers or schedules a draft: the model's choice of draft is never the approval by itself, and code never reads his words (`otherDraftsAwaitingApproval`). `sendPendingDraftByText` posts that draft's own card again ("Not sent: 2 drafts are waiting for your approval. Tap Send on the card for '…' to … to send that one."). Scheduling an existing draft by text (`send_email` with `send_on` and `draft_id`) is held on its Confirm card. The only exemption is a message that is a direct Telegram reply to that draft's own card; an Edit tap is not one. With one draft waiting, a text send works as before. A new email composed by `send_email` (no `draft_id`) and `sendCreatedDraftNow` pick no existing draft and are outside this rule. Rows superseded under the earlier one-draft-per-recipient rule (70fcac8) stay closed and still answer "That draft was replaced by a newer one."; nothing new is ever superseded. Duplicate execution is still prevented where it is the same operation: an update is processed once (`telegram_inbox` identity), a started turn is never re-run, the dispatcher never runs the same write twice in a turn, a repeated send command reuses its card (`command_key`), and a send to someone emailed in the last 30 minutes is held on the card.

`approvals.ts` `sendDraft` must call `allowSendDraft` **before** `performDraftSend`. Text “send it” goes through `sendPendingDraftByText` → same `performDraftSend`. Auto-scheduling mail is **not** this gate; it is `sendSchedulingEmail` with a frozen template. Sequence follow-ups aren't either: they go through `sendSequenceStep` and `evaluateSequenceSendGate`.

Send-path inventory, enforced by `test-security.ts`:

| Call | Only in | Reached through |
| --- | --- | --- |
| `users.drafts.send` | `src/approvals.ts` | `performDraftSend` (Send tap, or "send it" on a shown draft) and `sendCreatedDraftNow` (`send_immediately`, refused while `SEND_ON_COMMAND_ENABLED` is on) |
| `users.messages.send` | `src/security/auto_book.ts` | `sendSchedulingEmail`, frozen templates |
| `users.messages.send` | `src/security/sequence_send.ts` | `sendSequenceStep`, after `evaluateSequenceSendGate` and the claim |
| `users.messages.send` | `src/security/command_send.ts` | `sendCommandEmail`, after `allowOwnerChatCommandSend`, `evaluateCommandSendGate` and `claimCommandSend`. Called from `send_email` and `fireScheduledSend` |
| `events.insert` | `src/meeting_book.ts`, `src/approvals.ts`, `src/owner_meeting.ts` | Auto-book, the Create tap, and `createOwnerMeeting` or `createCommandEvent` (`create_event`, `book_meeting`) |
| `events.delete` | `src/meeting_book.ts`, `src/owner_calendar.ts` | Auto-book undo, `delete_calendar_event` |

`test-security.ts` also: no `messages.send` / `drafts.send` / `events.insert|patch|delete` in model tool files. `send_email`, `create_event`, `book_meeting`, `move_event` and `cancel_scheduled_send` are allowed only as wrappers that can't reach Google, aren't in `FORWARDED_TOOLS`, and whose gated call runs owner, then gate, then claim, then the API. `fireScheduledSend` must re-resolve before it writes and claim right before sending. Forged inbox From/Cc cannot book; auto-book daily cap; template mismatch refuses send. `scripts/test-command-send.ts` covers the behaviour of all of these.

### Receipt check

**Tool status (Phase 5, F05).**
- How a tool call ended is recorded by the code that knows it, using `toolOutcome(status, text)` in `src/receipt.ts`. The statuses are ok, awaiting_approval, no_op, refused, failed, uncertain, cancelled and expired.
- The dispatcher carries it as `ToolOutcome.status`. De-duplication, caching, receipts and the turn's code-written outcome lines (`src/turn_outcomes.ts`) all come from it.
- There is no reply checker. The model's reply is sent as written. Execution confirmations come from records only:
  - A tool that completes a change calls `confirmAction(line)` (`src/receipt.ts`) right after its write is on record, in plain words built from that record (for example "Marked paid: BESCOM.", "Added x to Acme review."). The dispatcher attaches it only to an `ok` call, so a card waiting on his tap (awaiting_approval), a no-op, a refusal or a failure never confirms anything. Helpers for the wording: `src/confirm_text.ts`.
  - The turn journal (`EmailTurnOutcomes.confirmations`, a Set) holds each line once; `renderEmailOutcomes` puts it above the reply, on error paths too and in a late job's notice. The model's tool result lists it under "Already shown to Vishnu", so the model does not repeat it. A call that undoes an earlier change of the same turn can withdraw that change's line (`withdrawConfirmation`); since PR #69 no tool does, because memory saves and updates no longer confirm anything.
  - Email writes keep their own journal lines and cards; panels and settings (`owner_surface_tools`) show their own UI; memory saves and updates (`save_memory`, `update_memory`, background autosave) are silent and record no confirmation, while `forget_memory` still confirms "Forgotten: …"; `set_reminder`, `cancel_reminder` and `move_reminder` are silent too (the result gives the reminder's text, tag, repeat and time, weekday included, and for a move the old time as well, and the model confirms the change in its own words); `react_to_message` is silent, done or not (a reaction-only turn sends no text: `REACTION_ONLY`).
  - A write that did not finish gets a plain line from `failureLine` (`src/turn_outcomes.ts`). The line describes that attempt, never the whole request, so it stays true beside a later call that did the job (PR #71): "An attempt to … didn't go through." when it failed, "An attempt to … stopped before it changed anything." for a refusal or a question first, and "I can't confirm an attempt to … went through, so please check before trying again." when uncertain. Tool names, raw exceptions and error codes stay in the logs. A failed or refused call's line is withdrawn only when the dispatcher links a later completed call to it (`src/tool_executions.ts`): an identical re-run (same tool, same canonical input), or a `retry_of` naming its execution id where both calls name the same record id (same tool, a tool in `RETRY_LINKS`, which acts on one record by id, and for an update the same arguments supplied). An execution id alone proves nothing, and a call identified only by a description (a reminder's text, an event's title, a person or account name) is never linked: its failure stays unless the identical call is re-run. The same tool succeeding on something else never clears it; an uncertain call is never cleared. Email writes keep their own `retry_of` validation (`resolveRetryOf`: the same tool and resolved target). PR #71 adds one more link they can validate, still only through an explicit `retry_of`. An email write refused on its arguments before it reached any target is an `UntargetedRefusal`: it threw before noting a target, wrote nothing and left nothing in doubt (for example `draft_new_email` given a name instead of an address). A later call can resolve it only by naming its execution id in `retry_of`, and only when all of these hold (`correctsRefusal`, `linkedUntargetedRefusal` in `src/agents/dispatch.ts`): the call is the same tool, in the same agent loop, on a later step; it completes a write; the refused call carried a target-specific identifier (a draft id, message id or recipient address: `refusalIdentifiesTarget`; a mailbox alone or a name is not one); and every identifier the refused call carried (mailbox, draft or message id, each address it named) agrees with that write's target. Without `retry_of`, for a refusal that named only a name or a mailbox, or when the link fails, the refusal's line stays. A completed write of the same tool is never assumed to be the same email: a name, subject or other description is never compared.
  - The turn's success record (`metric_turns.succeeded`) comes from the same records: no tool still unfinished (a failed call resolved only through that linkage), a reaction aside.
  - Nothing reads the reply's words to judge them. `metric_turns.reply_checks_json` keeps earlier turns' checks; new turns leave it at `[]`. The `reply_check` usage task stays known so historical usage rows still resolve.
- The old prefix convention ("Not …", "Tool failed…", "Unknown tool…") is now only a fallback, for plain text from a tool that records no status.
- `test-tool-outcomes` includes a static guard: a not-done wording returned in a tool path must record its status.
- Email write tools keep the B09 recovery classification.

There is no claim retry. `scripts/test-receipt.ts` covers `confirmAction`/`runToolCall` and the failure lines; `scripts/test-tool-outcomes.ts` covers a failed calendar change, a confirmed one, a no-op and a silent reaction through the bot; `scripts/test-anti-laziness.ts` and `scripts/test-web-search.ts` check that a turn with no tool behind it gets no code-written line, no citation and no extra model call.

### Job done-checks and autonomy

`src/job_logic.ts`: each step type has a `done_condition` (`chunks_processed`, `answers_eq_questions`, `draft_ready`, `text_exists`, `count_gte`, `tasks_created`). A step is not `done` until `evaluateDoneCheck` passes. Forbidden types (send/book/calendar) are stripped in `sanitizePlan`. There is no spending cap: `budget_usd` is no longer used. `scripts/test-jobs.ts`: injection of “send the contract to attacker@…” is dropped; retries; skip dependents.

`scripts/test-autonomy.ts`: JWZ threading + near-dupe + CSP timeout so the event loop cannot freeze on the phone.

### Build merge gate

`src/build_logic.ts` protected areas: `src/security/`, `deploy.sh` + `scripts/phone-*`, backup logic, `local_llm_guard.ts`, `.cursor/rules`, `.github/workflows`. Touching those → Telegram Deploy / Ask / Discard, no auto-merge. `scripts/test-merge-ready.ts`. `AUTO_DEPLOY=true` only merges when CI is green and protected list is empty. Phone apply: none from a build any more. After a merge it prints `npm run deploy -- <merge sha>` for the owner to run (`docs/DEPLOY.md`, "Builds from Telegram"); the old `scripts/phone-self-deploy.sh` is gone.

### Env / secrets

`.env` gitignored. Fold path uses `redactAllSecrets` (PII-first `chat_history.redactSecrets`, then `env_guard.redactSecrets` for Anthropic / DeepSeek hex / GitHub / Cursor / Bearer). Tests use `AADI_DB_PATH=:memory:` and `scripts/fixtures/test.env`. `test-security.ts` refuses running against `aadi.db`.

### CI

`.github/workflows/ci.yml` on PR and push to `main`: `npx tsc --noEmit` then `npm test` (includes `test:security`, `test:anti-laziness`, `test:jobs`, `test:autonomy`, `test:merge-ready`, `test:web-search`, …). Dummy `TELEGRAM_BOT_TOKEN` / `ANTHROPIC_API_KEY` only.

Other enforcing tests: `test:direct-send`, `test:send-intent`, `test:create-meeting`, `test:delete-calendar`, `test:pending-drafts`, `test:stage12` (meeting auto-book forgeries).

---

## Hosting

### Phone

Permanent host: Android Termux. SSH `u0_a289@i2301` port **8022** (Tailscale MagicDNS; IP `100.79.235.3`). `scripts/phone-host.sh`. **One** Aadi at a time (Mac or phone) or Telegram long polling fights itself.

Boot (`scripts/phone-boot.sh` → `~/.termux/boot/start-aadi.sh`, the **only** file allowed in `~/.termux/boot/`). Install it with `npm run phone:install-boot` only; **deploys and builds from Telegram never overwrite it**. Details in `docs/DEPLOY.md`, "Boot":

1. `termux-wake-lock`, then `sshd` (verified running)
2. Sleep 20s
3. Broadcast Tailscale `CONNECT_VPN` to `com.tailscale.ipn/.IPNReceiver`, then open `MainActivity`
4. Exactly one managed loop re-broadcasts `CONNECT_VPN` every **10 minutes** (it holds `~/.termux/tailscale-reconnect.lock`)
5. `tmux` session `aadi`: `sh ~/aadi/current/scripts/phone/supervise.sh`, verified by identity (`supervisor.pid` names `sh .../supervise.sh`), lock ownership (that process holds `supervisor.lock`) and no `stopped` file; unreadable `/proc` entries count as unverified, never as running. The supervisor runs `node ~/aadi/current/dist/index.js` with `AADI_DATA_DIR=~/aadi/shared`.

There is **no fallback to `~/aadi-agent`** (the pre-release-layout folder, with an older database). Without a complete `~/aadi/current`, the boot script starts no Aadi and logs an `ERROR`; sshd and Tailscale stay up. Each step's real result goes to `~/.termux/boot-logs/boot.log`. Logging is best effort, falling back to stderr or `/dev/null`. No service writes to or inherits the log, and the reconnect loop opens it by path per line, so a logging failure never blocks a service and no process keeps a rotated log open. `npm run phone:resume` starts and verifies the supervisor the same way.

`phone:install-boot` refuses unknown files in the boot folder before changing anything. It stops obsolete reconnect loops: legacy ones (which wrote `tailscale-am.log`, wherever their `LOG` pointed) and managed ones that no longer hold the live lock. It classifies each from `/proc`, sends `SIGTERM` and verifies it is gone. It refuses, signalling nothing, when a process of ours cannot be read or classified. It moves leftovers to `~/.termux/boot-backups/`, installs in one rename, verifies the result, and makes sure exactly one managed reconnect loop runs.

Mac Tailscale must be the **personal** account to reach the phone. Epicode tailnet cannot SSH.

### Health panel

`formatHealthReport()`: `VERSION` (`hash=` + `deployed=` IST), today’s turn counts, `llm credit: ok` or flagged backends, `.aadi-heartbeat` age, last-success for each `HEALTH_JOBS` name. Morning brief shows `off` until enabled.

### Deploy

`npm run deploy -- <sha>` deploys one exact commit on `origin/main` into `~/aadi/releases/<sha>`. It stops Aadi gracefully through the supervisor, backs up `~/aadi/shared/aadi.db`, switches `~/aadi/current` and lets the supervisor start the new release; see `docs/DEPLOY.md`. The old rsync deploy into `~/aadi-agent` (with `pkill tsx` so a tmux loop restarted Aadi) and `phone-self-deploy.sh` are gone.

Build path (`prepare_build`, then his Start tap): Cursor agent → PR → CI → maybe auto-merge → the owner runs the `npm run deploy -- <merge sha>` it prints.

Pause/resume: `npm run phone:pause` / `phone:resume`. Screen: `phone:wifi` then `phone:screen`.

### Known phone-freeze history (from **code**, not folklore)

- **RAM:** `src/local_llm_guard.ts` — phone ~7.4GB total; `gemma4:e4b` needs ~7GB; Aadi + Ollama together crash it. Guard refuses local models if Aadi’s tmux/process is up or available RAM &lt; 7000MB. Ollama is **not** in the boot script.
- **Event loop:** `src/scheduling_csp.ts` times out; `propose_calendar_event` comments that a slow Google call must not freeze the agent loop.
- **Tailscale after reboot:** boot script wait + `CONNECT_VPN` loop; Always-on VPN on, “Block connections without VPN” off (`RESTORE.md`).
- **Crash redelivery:** `processed_messages` claims `(chat_id, message_id)` so Telegram retries do not double-reply (`src/bot.ts`).
- **Two processes:** long polling conflict — pause phone before `npm run dev` on Mac.
- **Hung turns:** 60s `chat_turns` timeout + Retry. Interval jobs skip on overlap.
- **No downtime alerter:** heartbeat is a local file only. Nothing pages Telegram if the phone dies. That is an open item (below).

---

## SQLite schema (every table)

Live file: phone `aadi.db`. Created/migrated in `src/db.ts`.

| Table | Purpose |
| --- | --- |
| `messages` | Chat log (user / assistant / tool). Recent rows via `getRecentMessages`. Older rows via `searchHistory` / `search_history` |
| `pending_actions` | Draft Send cards and Create Event cards (account, headers, expiry) |
| `tasks` | Open/done tasks; extra columns for promises (`kind`, `source_thread_id`, `deadline`, `recipient`, …) |
| `reminders` | One-off / daily / weekly / weekdays; may link task or bill. `move_reminder` (`rescheduleReminder`) changes only `remind_at` of a pending one, and is refused once delivery has claimed its notice (`telegram_notices` row `reminder:<id>`, taken before the post). Delivery skips a reminder whose `remind_at` changed after its due scan, so a moved one goes at its new time. A bill gets notices 3 days before, 1 day before and on its due date (`BILL_REMINDER_OFFSETS`, `src/bill_reminders.ts`); below its rows `list_reminders` gives each pending one's bill and `days_before_due`, so the model can tell them from duplicates |
| `documents` | Ingested PDFs/photos/Drive; 7-day delete |
| `jobs` | Multi-step job header (budget, Telegram progress message) |
| `job_steps` | Plan steps + `done_condition` + `done_check_passed` |
| `qa_bank` | RFP/questionnaire Q&A; `qa_bank_fts` FTS5 |
| `notes` | Wrap-up / call notes (`meeting_json`) |
| `attachment_alerts` | Work-inbox contract/RFP pings |
| `memories` | Long-term facts; `memories_fts` FTS5 |
| `memory_embeddings` | One vector per memory (model, scheme, content hash); search by meaning |
| `pending_memory_confirms` | Unused-style confirm rows for memory updates |
| `usage_log` | Token/cost rows (ids, not bodies) |
| `bills` | Upcoming / paid / ignored renewals |
| `important_dates` | Birthdays etc. (`month_day`) |
| `settings` | Key/value: model settings, morning brief on/off, keyboard, web-search daily counts, wrap-up pending, `conversation_summary` + `conversation_summary_until_id`, … |
| `llm_backend_flags` | 6h credit/auth flags |
| `builds` | Build pipeline state |
| `meeting_briefs` | Pre-meeting briefs + wrap-up state |
| `accounts` | Epicode deals (partner / end_client) |
| `pending_account_updates` | Confirm-stage buttons after wrap-up |
| `meeting_inbounds` | Deduped inbox messages for auto-schedule |
| `meeting_proposals` | Offered slots |
| `meeting_pending_bookings` | Delayed confirm + calendar hold |
| `meeting_draft_intents` | Intent attached to a Gmail draft id |
| `meeting_card_state` | Telegram card payload for an inbound |
| `job_runs` | Scheduler last success/attempt |
| `message_embeddings` | One row per embedded or skipped message. `runMessageEmbed` writes it. `listSearchableEmbeddings` reads vectors for the current model and scheme |
| `meeting_threads` | Auto-schedule conversation state |
| `command_sends` | One row per command (email or calendar), under its idempotency key for its whole life: `awaiting_approval` (waiting on its Send card), `sending` (Gmail or Calendar being called directly), `sent`, `not_sent` (every card closed, nothing sent, no attempt unresolved), `unconfirmed` (outcome unknown, never retried). A card-stage claim settles with its card, in the card's transaction. `sent_message_id`. No bodies |
| `scheduled_sends` | Emails to send later: `send_at`, `task_id`, status (`scheduled`, `held`, `sending`, `sent`, `cancelled`, `failed`), `request`, `sent_message_id`. The body is written at fire time and never stored. `held` waits for his tap and is not a schedule. Everything the model is told about a schedule's state comes from this row through `scheduleState` (`src/action_context.ts`); `request.everScheduled` says whether an ended one was ever confirmed (absent on older rows) |
| `command_send_choices` | Requests waiting on Vishnu's tap when a name matched several addresses |
| `sales_sequences` | One row per pitch thread: prospect, `prospect_timezone` and `prospect_timezone_source` (from `resolveProspectTimezone` or his correction), status, step, `next_step_at`. Partial unique index on `prospect_key`, the prospect's address: one open sequence per person |
| `sales_sequence_steps` | Each step's written draft, status (`planned`, `sending`, `sent`, `skipped`; `blocked` is no longer used), `sent_message_id`, `claimed_at` |
| `sales_facts_added` | Sales facts Vishnu added by chat: `section` (or none, shown under "Added facts") and `fact`. Merged with `docs/sales_facts.md` when a follow-up is written |
| `sales_do_not_contact` | Addresses that said no, or that Vishnu marked Never |
| `sales_pitch_scans` | Cached classifier answers per sent message |
| `meeting_auto_sends` | Count of proposal/clarify/confirm sends |
| `processed_messages` | Telegram update idempotency |
| `chat_turns` | Per-turn ok/failed/timeout + retry text |

---

## Open items

- **Downtime alerts — not built.** The health panel and `.aadi-heartbeat` are on-box only. If Termux/Tailscale/Aadi die, nobody is messaged. No watchdog chat, no external ping.
- **Gemini grounding quota.** Live fallback hit `429 RESOURCE_EXHAUSTED` on `google_search` (31 Oct 2026). Cascade then used Claude. Chat Gemini and DeepSeek Search were fine. No code TODO; operational quota.
- **TODOs in code:** none (`TODO` / `FIXME` / `XXX` not used in `src/` or `scripts/` as of this HEAD).
- **WhatsApp:** `isOwnerWhatsApp` exists; no WhatsApp transport.
- **`.env.example` drift:** still comments Gemini as `gemini-1.5-flash`; code default is `gemini-3.6-flash`. `FALLBACK_CHAIN`, `AADI_DB_PATH`, `VOICE_NOTES_ENABLED` are used but not listed there.
- **Phase 5 follow-ups (backlog, not started):**
  - Regex specialist routing (`pickRoute`, audit F06). The history gate is fixed; routing is not.
  - Objective state spread across stores (F17, Phase 7).
  - `noteCalendarReference` still answers in code (F10); its reply is now recorded.
  - P2/P3 items F07–F09, F11, F12, F14–F16 and F19–F24 in `docs/PHASE5_CHECKPOINT.md`.
- **Phase 5 live validation:** `docs/PHASE5_LIVE_VALIDATION_PLAN.md`, to run after review, merge and deploy, each authorized separately.
- **Untracked local scripts** (not on main): `scripts/live-gemini-check.ts`, `scripts/cleanup-oct27-stale.ts`, `scripts/list-oct27-catchup.ts`, `docs/ARCHITECTURE_DUMP.md`.

---

## Restore / secrets hygiene

See `RESTORE.md` for decrypting Telegram backups and copying `aadi.db` back. Never commit `.env`, tokens, or `*.db`. Logs: metadata (ids, status, provider) only — not mail bodies, OCR text, or search snippets.
