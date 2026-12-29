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
| `VOICE_TRANSCRIPT_CONFIRMED` | `false` | True only if BotCompose's history of a call is known to show **what was actually played**, cut where he interrupted. Until then nothing can be approved on a call, except in the test below |
| `VOICE_APPROVAL_TEST_UNTIL` | none | End of a test of approvals on live calls, for example `2027-01-05T18:00:00+05:30`. Needs an offset. Read at startup, and ignored if it is more than 24 hours away then |

Set the two `CONFIRMED` settings only after checking them on real calls (below).

## Live call

### Setting up the bot

1. LLM: a custom, OpenAI-compatible one. Its base URL is the tunnel's address followed by `/voice/v1`, its key is `VOICE_ASK_TOKEN`, and any model name will do. Streaming on.
2. The bot's instructions must contain `Call details: {{ call_info }}`. BotCompose fills in the call's id there, and Aadi reads it from the instructions only. Without it every caller hears "I can't help over the phone yet".
3. Remove the `ask_aadi` tool from this bot. Keep the old configuration, so that putting it back is all it takes to return to the fallback.
4. Don't start outbound calls with this bot. The caller restriction covers calls that come in.

### How it behaves

- **Waiting.** There is no time limit. "One moment." is said when Aadi first has to look something up or do something. BotCompose closes a request after 60 seconds without data, so comments that nobody hears are sent every few seconds. If the connection closes first, the answer goes to Telegram.
- **Interruptions and pauses.** BotCompose sends a new request each time he speaks, also after a short pause, and doesn't close the older one. Aadi closes it, stops its work, and answers all of his words that have had no answer together. No model writes a closing reply for the older one. A write that had begun is finished and recorded; Aadi then knows about it and he is told on Telegram.
- **Late and repeated requests.** Which request is newer is judged by what he had said on the call, not by when it arrives. One that is older than a request already taken in gets an empty answer: it stops nothing and runs nothing, after a restart too. A repeat of the newest one joins it, or gets the same answer again.
- **What he may have heard.** The history shows what was sent, not what was played, and Aadi is told so.
- **The answer** is sent as a whole once it is ready, because code checks it and puts confirmed outcomes above it first.

### What a live call can do besides the list below

- Save, correct and forget memories. "Forget everything", or a request that fits several, still gets its card on Telegram.
- Put the Call/Cancel card for a lead on Telegram. Only leads in `VOICE_CALL_TEST_LEAD_IDS` can be called.

### Testing approvals

`VOICE_TRANSCRIPT_CONFIRMED` stays `false`: BotCompose keeps the whole of an interrupted answer in its history, so the history can't prove that he heard a readback. While `VOICE_APPROVAL_TEST_UNTIL` lies ahead, and the caller restriction is confirmed, these can be approved on a live call all the same:

| Action | Limit |
|---|---|
| Send an email | Every To, Cc and Bcc address is one of his own connected mailboxes |
| Create an event | It has no attendees at all, not even his own addresses |
| Call a lead | The lead is on the test list, and no earlier call to any lead is still unconfirmed |

Code checks the limits when the action is proposed, and again, with the end time, right before it is carried out. Moving and deleting events isn't part of the test. Each approval is stored with `"playback":"not verified"` and logged with `playback=not_verified`.

**Known gap.** If he says "yes" in the middle of a readback, the history can still show all of it, and the action may be carried out though he didn't hear the rest. The test can't show otherwise, and passing it is no reason to set `VOICE_TRANSCRIPT_CONFIRMED`. That needs BotCompose to stop an interrupted answer, close its request, and keep only the words that were played.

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
- Approve one action at a time: sending a prepared email, creating a proposed event, moving or deleting an event, or a call to a lead.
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

1. A question, a pause in the middle of a sentence, and a long search: one answer each, "One moment" at most once, and nothing sent twice.
2. Interrupt a long answer with something new: the new question is answered, and the old one isn't continued by Aadi.
3. Save, correct and forget a memory.

Then with `VOICE_APPROVAL_TEST_UNTIL` set to a time later the same day:

4. An email to himself, a meeting without attendees, and a call to the test lead, each approved in his own words: each happens once, as read out. If an earlier call is unconfirmed, its card comes first.
5. Interrupt a readback with "make the subject shorter": nothing is sent, and the new version is read out.
6. "Yes" again after it was sent, "yes" on a new call, and "wait, don't": nothing happens.
7. Tap the card while saying yes: it happens once.
8. Ask for an email to someone else, then for a meeting with himself as an attendee: both are refused on the call and wait on their cards.
9. Say "yes" halfway through a readback, once, with an email to himself. Whatever happens is the **known gap above, not a pass**.
10. After the end time, a "yes" does nothing.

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
