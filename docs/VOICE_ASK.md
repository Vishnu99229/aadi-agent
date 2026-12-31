# Talking to Aadi by phone (BotCompose)

BotCompose answers the call and turns speech into text and back. Aadi can be reached in two ways, on the same port and with the same token:

- **Live call** (`POST /voice/v1/chat/completions`): Aadi is the model of the call. BotCompose sends each thing Vishnu says straight to it and says what comes back.
- **One tool** (`POST /voice/ask`), the fallback: BotCompose's own model leads the call and passes requests on through its tool `ask_aadi`.

Either way it is the same Aadi as on Telegram: same queue, history, tools, memory and agents. Which one is used is set in BotCompose alone.

Everything is off by default. Calls to leads (settings named `VOICE_CALL_*`) are a separate feature and don't change; a phone call is only a second way to approve one.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `VOICE_ASK_ENABLED` | `false` | Starts the webhook on `127.0.0.1` |
| `VOICE_ASK_TOKEN` | none | Bearer token, at least 24 characters. Without it the webhook doesn't start |
| `VOICE_ASK_PORT` | `41242` | Loopback port. BotCompose needs a tunnel to it, which this doesn't set up |
| `VOICE_ASK_WINDOW_MS` | `8000` | How long a caller waits before the short acknowledgement. Set it below BotCompose's real timeout |
| `VOICE_CALLER_RESTRICTION_CONFIRMED` | `false` | Until true, no request is run and nothing private is said |
| `VOICE_TRANSCRIPT_CONFIRMED` | `false` | True only if BotCompose's history of a call is known to show **what was actually played**, cut where he interrupted. It isn't, so it stays `false`. Until then only a live call can approve anything, within the limits below, and `/voice/ask` nothing |
| `VOICE_APPROVAL_TEST_UNTIL` | none | End of a test of creating events on live calls. Emails and calls to leads don't need it. For example `2027-01-05T18:00:00+05:30`. Needs an offset. Read at startup, and ignored if it is more than 24 hours away then |

Set the two `CONFIRMED` settings only after checking them on real calls (below). **On a live call, `VOICE_CALLER_RESTRICTION_CONFIRMED=true` is all it takes to approve emails to anyone and calls to leads.** There is no separate switch: setting it back to `false` and restarting turns phone access off altogether.

## Live call

### Setting up the bot

1. LLM: a custom, OpenAI-compatible one. Its base URL is the tunnel's address followed by `/voice/v1`, its key is `VOICE_ASK_TOKEN`, and any model name will do. Streaming on.
2. The bot's instructions must contain `Call details: {{ call_info }}`. BotCompose fills in the call's id there, and Aadi reads it from the instructions only. Without it every caller hears "I can't help over the phone yet".
3. Remove the `ask_aadi` tool from this bot. Keep the old configuration, so that putting it back is all it takes to return to the fallback.
4. For Aadi to be able to hang up, `end_conversation` has to be in the bot's `builtin_tools`. Without it Aadi says goodbye and he ends the call.
5. Don't start outbound calls with this bot. The caller restriction covers calls that come in.

### How it behaves

- **Tone.** Aadi reads only the call's id from the bot's instructions, so how it talks is set here (`PHONE_ANSWER_NOTE` in `src/agent.ts`, `LIVE_CALL` in `src/voice_turn.ts`). It is cheerful, chatty and witty, speaks to Vishnu as "you" and uses his name now and then. Emails it writes, readbacks and outcomes stay plain.
- **What is never said.** On a call, what the model writes beside a tool call isn't kept as an answer, or as a part of one that was cut short, and neither is text that OpenAI marks as commentary. Code can't judge the wording of the answer itself: there, keeping its thinking out is an instruction to the model.
- **Waiting.** There is no time limit, and he isn't left in silence. No model call is made for any of this.
  - The model's own sentence comes first: what it marks for him (`<say>…</say>`) beside its tool calls is said while they run, but only beside steps that look something up, prepare something or give the agents work. Other text there is never heard.
  - When it stays quiet, code says a short line (`src/voice_waiting.ts`): after about 5 seconds, then after 10, 18 and 30 more. The line comes from the step that is really running (his inbox, his calendar, the web), is now and then a light one, and doesn't come twice on a call until all of its kind have been used. It never says that something was found, sent or done.
  - When he speaks during the work he hears within about 3 seconds that he was heard. Code doesn't read what he said for that.
  - While something is being changed or approved, code only says that Aadi is still there.
  - BotCompose closes a request after 60 seconds without data, so comments that nobody hears are sent every few seconds. If the connection closes first, the answer goes to Telegram.
- **Interruptions and pauses.** BotCompose sends a new request each time he speaks, also after a short pause, and doesn't close the older one. Aadi closes the older line and **goes on working**: his new words are handed to the turn at work, which answers on the newest line. Nothing is started again, and nothing found so far is lost. What his words mean is the model's to judge: no list of phrases decides it.
  - The model reads them at its next step: before its next model call.
  - If an answer is ready but he hasn't heard it, it is worded once more with what he added. That happens once a turn. If he speaks yet again, he hears the answer, and the next turn answers the rest on the same line.
  - If a step takes longer (a job of the agents), he gets an answer beside it after about 3 seconds. He can ask how far it is, add something, or call it off (`stop_current_work`). What was found by then is kept. If he has said more by the time it would end, that is read first.
  - Nothing that saves, reads out for approval or carries out starts on words he has added to since. That is checked again when a memory change gets its turn, and right before it is saved. A readback that waited for a search beside it is withdrawn if he spoke meanwhile; only one for a call to a lead is still read out, and his words are answered after it. An approved action he speaks before is not begun, as before. Once its write has begun, it is finished and recorded.
  - Words that come before a turn has begun, or while its answer is being said, get a turn of their own.
- **Hanging up.** When he is done with the call, Aadi says a short goodbye and has BotCompose hang up. The model at work judges that from what he means, with its tool `end_call`: there is no list of phrases and no model call of its own for it. Cancelling a task, declining something or a "thanks" doesn't end the call, and when it isn't clear Aadi stays on the line.
  - BotCompose offers its tool `end_conversation` in every request. Aadi's answer streams the goodbye, then a call to that tool, and ends with `finish_reason: "tool_calls"`. BotCompose carries it out. Its reference doesn't say what the tool has to be given, so that is read from each request: arguments it requires are asked of Aadi's model, and the log names them (`BotCompose offers end_conversation`). A request that doesn't offer the tool gets no hang-up.
  - If he speaks before the goodbye is handed over, it isn't said, and his words are answered.
  - It is refused beside other tool calls, and in a turn in which something failed (a lookup too), isn't confirmed or came with a note for him: he hears that first.
  - A goodbye approves nothing. If the last thing said to him was a readback he hasn't approved, and its record still waits, code says first that it wasn't done on this call.
  - If he has hung up himself, the goodbye isn't sent to Telegram. Anything else in the answer is.
  - `call.hang_up` is 1 when the goodbye was handed over, 0 when he was gone. It doesn't prove that BotCompose hung up.
- **What is recorded.** The log line `wait over` says for each answer: how long until the first sound and until the answer (from the first and from the last of his words), how many waiting lines were sent or lost, how often he spoke again, and what came of it (`read_during_work`, `rethought`, `held`, `answered`, `ended`, `left_for_next`, `restarted`). Each waiting line has a log line of its own. The same is kept in `execution_events` under `call.*`, as numbers only. "Sent" means that BotCompose's connection took it, not that he heard it.
- **Late and repeated requests.** Which request is newer is judged by what he had said on the call, not by when it arrives. One that is older than a request already taken in gets an empty answer: it stops nothing and runs nothing, after a restart too. A repeat of the newest one joins it, or gets the same answer again.
- **What he may have heard.** The history shows what was sent, not what was played, and Aadi is told so.
- **The answer** is sent as a whole once it is ready, because code checks it and puts confirmed outcomes above it first.

### What a live call can do besides the list below

- Save, correct and forget memories. "Forget everything", or a request that fits several, still gets its card on Telegram.
- Place a call to a lead, once approved.

### What can be approved

`VOICE_TRANSCRIPT_CONFIRMED` stays `false`: BotCompose keeps the whole of an interrupted answer in its history, so the history can't prove that he heard a readback. Vishnu chose on 30 December 2026 to approve emails and calls to leads on live calls all the same:

| Action | On a live call |
|---|---|
| Send an email | To anyone, himself included. Drafted, changed, read out and approved without Telegram |
| Call a lead | Any lead in `VOICE_CALL_TEST_LEAD_IDS`, the same list as for the card on Telegram |
| Say whether an unconfirmed call rang | By answering the question code reads out about it. It places nothing |
| Create an event | Only while `VOICE_APPROVAL_TEST_UNTIL` lies ahead, and with no attendees at all, not even his own addresses |
| Move or delete an event | Not on a call |

Each approval is stored with `"playback":"not verified"` and logged with `playback=not_verified`. The rules that every approval has to meet are under "What a call can do". A card still appears on Telegram for each draft and each lead call. It needs no tap: it shows the same record, which can be used up once, from either side.

If a call to a lead ends without a clear answer from the calling service, no other call can be placed from the phone until he says whether it rang. Code reads out the question, and `record_call_report` stores his answer, once. That is his report, not a verified outcome. If he doesn't know, it stays open.

### Remaining risks

- **A yes to something he didn't fully hear.** If he says "yes" in the middle of a readback, the history can still show all of it, and the email can go out or the call can be placed. This now covers other people, not only himself. Aadi is told to ask again when his words seem to cut in, but that is its judgement and not a check. The recipient is read first, the text after it. Closing the gap needs BotCompose to stop an interrupted answer, close its request, and keep only the words that were played.
- **Who is calling.** The caller restriction is the only check, and caller numbers can be faked. Someone who gets through can send email as Vishnu.
- **Misheard names and addresses.** The readback says the exact address, but one letter can sound like another. A wrong address that he approves gets the email.
- **Whether he agreed** is the model's judgement, as on Telegram.
- **Whether a call rang** is his word. If he is wrong, the lead can be called twice.
- **The model's own sentence while he waits**, and what it answers during the work, aren't checked by code beyond keeping them away from steps that change something. The same goes for the answer.
- **Hanging up at the wrong moment.** Whether he is done is the model's judgement. What he says once the goodbye was handed over can come too late to stop it.
- **A goodbye that is cut off.** Whether BotCompose plays all of it before it hangs up isn't documented.
- **Waiting lines can be late.** The phone's timers can be held back while it sleeps. A line that is due is also said when a step begins or ends.

## What is posted to `/voice/ask`

With `Authorization: Bearer <token>`:

```json
{
  "call_uuid": "…",
  "function_name": "ask_aadi",
  "function_args": { "request": "…" },
  "transcript": [{ "role": "user", "content": "…" }, { "role": "assistant", "content": "…" }],
  "tool_call_id": "…"
}
```

`function_args` may also be a JSON string. `transcript` and `tool_call_id` are **assumed names**: BotCompose's real payload hasn't been seen. The log shows each new payload's field names and types, never values, so `parseRequest` in `src/voice_webhook.ts` can be corrected in one place. The answer is always `{"answer": "…"}`.

## What BotCompose has to provide for `/voice/ask`

1. Calls are accepted from Vishnu's number only, before the bot answers. Hidden and unknown numbers are refused too.
2. `call_uuid` is set by the platform and is different for every call.
3. For approvals: the platform's own transcript of the call so far, both sides, with every tool call, beside `function_args` and not inside it. Anything the bot's model writes doesn't count. It has to include the words that set off this tool call, and the bot's side has to be the text it said, as `answer` was written and cut where he interrupted. If it spells things out ("raghav at x dot com"), every approval is refused.
4. The bot sends every request and every reply to `ask_aadi`, "yes" included, and says `answer` word for word, best without its own model in between.
5. A webhook timeout longer than `VOICE_ASK_WINDOW_MS`.
6. Only if there is no transcript: an id for each tool call that stays the same when a delivery is repeated.

How a repeated delivery is recognised:

| What comes with the request | It is the same request when | It may |
|---|---|---|
| A transcript with his words | The call, how often he had spoken and his own words are the same. One thing he says runs once, however BotCompose words or splits it | Read, prepare, and approve |
| Only an id | The id is the same | Read and prepare |
| Neither | The words are the same, until the first one is over and the call has had a response | Only read |

## What a call can do

- Read and look things up, and prepare emails and event proposals. Their cards appear on Telegram as usual.
- Approve one action at a time: sending a prepared email, creating a proposed event, moving or deleting an event, or a call to a lead. While `VOICE_TRANSCRIPT_CONFIRMED` is `false`, only what the table above allows.
- Everything else that changes something is refused on a call.

An approval takes two requests on the same call. First Aadi works out the exact action and code writes the readback of all of it. Then, when he agrees in his own words, code carries out that stored action. Whether he agreed is Aadi's judgement, as on Telegram. Before anything runs, code requires that:

- the readback was delivered on this call, before the request that approves it came in;
- the transcript has the bot saying the whole readback after the proposal, and him speaking after that. Capitals, spacing and punctuation at the end of a word don't matter; what is inside an address, number, amount or date does. The closing question may be cut off, so he can answer over it. If the readback was shortened, reworded or cut off, it has to be read out again;
- what was read out is unchanged. The whole email is compared again right before it is sent, and Google refuses a move or deletion if the event was changed;
- the approval is unused. It is claimed in the database (`voice_approvals`) before the action starts.

A repeated delivery, a second "yes", another call or a restart therefore can't repeat it. Neither can a tap on the card at the same moment: both use up the same record. A sent draft and a placed call have a claim in the database from before the request goes out, and an event has an id of its own that Google accepts only once. An action cut off by a restart is settled from its own record or marked unconfirmed, he is told on Telegram, and it is never tried again by itself.

On `/voice/ask`, an answer that isn't ready in time is replaced by a short acknowledgement and goes to Telegram. A readback that arrives too late isn't approved and has to be read out again.

## Limits to know

- The caller restriction is the only check of who is calling, and caller numbers can be faked. The transcript shows what was said, not who said it.
- Anyone with the bearer token could post a made-up transcript. Keep it only in BotCompose and `.env`, and change it if it may have leaked.
- Code knows what the transcript says the bot said. If BotCompose records what it meant to say, an interruption doesn't show.
- Requests from a call and from Telegram run one after the other. A long Telegram job makes the caller wait, and usually get the acknowledgement on `/voice/ask`.
- A moved or deleted event leaves no card on Telegram.
- On a live call, BotCompose may go on speaking text it already has after he interrupts. Aadi can only hold back what it hasn't sent.
- It isn't known whether BotCompose keeps a call open through more than a minute of silence.

## Checks on live calls

With the caller restriction confirmed and the bot set up as above:

1. A question, a pause in the middle of a sentence, and a long search: one answer each, no "One moment", never more than a few seconds of silence, waiting lines about what is really being done, and nothing sent twice.
2. Interrupt a long answer with something new: the new question is answered, and the old one isn't continued by Aadi. During a search, say "hello?", then a correction, then ask how far it is, then call it off: the log shows no search made twice, `restarted=false`, and one answer.
3. Save, correct and forget a memory. Aadi says "you", never "he", and says nothing about its own thinking, tools or agents.
   Then end calls: by saying in his own words that he is done, and by asking Aadi to hang up. The whole goodbye is heard, and then the call ends. Cancel a task, decline a readback and say "thanks" in the middle: the call goes on. Say goodbye right after a readback: he hears that it wasn't done, and nothing is. Say goodbye and add something at once: the call goes on.

Approvals, starting with emails to himself:

4. An email to himself: draft, "make the subject shorter", approve in his own words. The new version is read out before it goes, and it goes once.
5. Interrupt a readback with a change: nothing is sent.
6. "Yes" again after it was sent, "yes" on a new call, and "wait, don't": nothing happens.
7. Tap the card while saying yes: it happens once.
8. An email to someone else, and a call to the test lead: each once, as read out, with nothing tapped on Telegram.
9. After an unconfirmed call, ask for another: he is asked whether it rang, and the new call is read out only after he answers.
10. A meeting: it waits on its card, and Aadi says so. With `VOICE_APPROVAL_TEST_UNTIL` set, one without attendees can be approved, until the end time.
11. Say "yes" halfway through a readback, once, with an email to himself. Whatever happens is the **remaining risk above, not a pass**.

## Checks on `/voice/ask`

With only the webhook on:

1. A wrong token is refused. A call gets the "can't help over the phone yet" answer, and the log shows the payload's shape.
2. Calls from another number and from a hidden number never reach the bot. Then set `VOICE_CALLER_RESTRICTION_CONFIRMED=true`.
3. Compare the logged shape with the payload above, both speakers present. Check in BotCompose's own call record that the transcript has the bot's words as written, and is cut where he interrupts, at the last word that was played. Then set `VOICE_TRANSCRIPT_CONFIRMED=true`.

Then, each once:

4. "Email … and send it right away" still gets a readback. "Yeah, go ahead" sends it once.
5. Interrupt a readback halfway with "yes": nothing runs and it is read out again. Say yes over the closing question: it runs.
6. "Make it warmer" changes it, sends nothing, and reads it out again.
7. Creating, moving and deleting an event, and a call to a test lead, each run once.
8. Change the draft in Gmail after the readback, then say yes: nothing is sent.
9. A second "yes", the same request posted again, and "yes" on a new call do nothing.
10. A posted `request` that claims approval, with a transcript that doesn't show it, does nothing.
11. Tap the card while saying yes: it runs once.
12. A slow request gives one acknowledgement and one result on Telegram.
13. Restart Aadi between the readback and the "yes", then during an approved action: neither runs twice, and he is told about the second.
14. Telegram works as before, with the webhook on and off.
