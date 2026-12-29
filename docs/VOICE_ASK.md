# Talking to Aadi by phone (BotCompose)

BotCompose answers the call, turns speech into text and back, and has one tool, `ask_aadi`. Each time Vishnu asks something, it posts his request here and says Aadi's `answer`. Aadi is the same Aadi as on Telegram: same queue, history, tools, memory and agents.

Everything is off by default. Calls to leads (settings named `VOICE_CALL_*`) are a separate feature and don't change; a phone call is only a second way to approve one.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `VOICE_ASK_ENABLED` | `false` | Starts the webhook on `127.0.0.1` |
| `VOICE_ASK_TOKEN` | none | Bearer token, at least 24 characters. Without it the webhook doesn't start |
| `VOICE_ASK_PORT` | `41242` | Loopback port. BotCompose needs a tunnel to it, which this doesn't set up |
| `VOICE_ASK_WINDOW_MS` | `8000` | How long a caller waits before the short acknowledgement. Set it below BotCompose's real timeout |
| `VOICE_CALLER_RESTRICTION_CONFIRMED` | `false` | Until true, no request is run and nothing private is said |
| `VOICE_TRANSCRIPT_CONFIRMED` | `false` | Until true, nothing can be approved on a call |

Set the last two only after checking them on real calls (below).

## What is posted

`POST /voice/ask` with `Authorization: Bearer <token>`:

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

## What BotCompose has to provide

1. Calls are accepted from Vishnu's number only, before the bot answers. Hidden and unknown numbers are refused too.
2. `call_uuid` is set by the platform and is different for every call.
3. For approvals: the platform's own transcript of the call so far, both sides, with every tool call, beside `function_args` and not inside it. Anything the bot's model writes doesn't count.
4. The bot sends every request and every reply to `ask_aadi`, "yes" included, and says `answer` word for word.
5. A webhook timeout longer than `VOICE_ASK_WINDOW_MS`.
6. Best: an id for each tool call that stays the same when a delivery is repeated. Without it, a repeat is recognised by the call, the number of times he had spoken and the words. With no transcript either, asking the same thing twice in the same words on one call returns the first answer.

## What a call can do

- Read and look things up, and prepare emails and event proposals. Their cards appear on Telegram as usual.
- Approve one action at a time: sending a prepared email, creating a proposed event, moving or deleting an event, or a call to a lead.
- Everything else that changes something is refused on a call.

An approval takes two requests on the same call. First Aadi works out the exact action and code writes the readback of all of it. Then, when he agrees in his own words, code carries out that stored action. Whether he agreed is Aadi's judgement, as on Telegram. Before anything runs, code requires that:

- the readback was delivered on this call, before the request that approves it came in;
- the transcript has the assistant speaking after the proposal and him speaking after that;
- what was read out is unchanged. The whole email is compared again right before it is sent, and Google refuses a move or deletion if the event was changed;
- the approval is unused. It is claimed in the database (`voice_approvals`) before the action starts.

A repeated delivery, a second "yes", another call or a restart therefore can't repeat it. An action cut off by a restart is settled from its own record or marked unconfirmed, he is told on Telegram, and it is never tried again by itself.

An answer that isn't ready in time is replaced by a short acknowledgement and goes to Telegram. A readback that arrives too late isn't approved and has to be read out again.

## Limits to know

- The caller restriction is the only check of who is calling, and caller numbers can be faked. The transcript shows what was said, not who said it.
- Anyone with the bearer token could post a made-up transcript. Keep it only in BotCompose and `.env`, and change it if it may have leaked.
- Code knows that the bot spoke and he answered. It can't prove that the bot said the readback word for word.
- Requests from a call and from Telegram run one after the other. A long Telegram job makes the caller wait, and usually get the acknowledgement.
- A moved or deleted event leaves no card on Telegram.

## Checks on real calls

With only the webhook on:

1. A wrong token is refused. A call gets the "can't help over the phone yet" answer, and the log shows the payload's shape.
2. Calls from another number and from a hidden number never reach the bot. Then set `VOICE_CALLER_RESTRICTION_CONFIRMED=true`.
3. Compare the logged shape with the payload above, both speakers present. Then set `VOICE_TRANSCRIPT_CONFIRMED=true`.

Then, each once:

4. "Email … and send it right away" still gets a readback. "Yeah, go ahead" sends it once.
5. "Make it warmer" changes it, sends nothing, and reads it out again.
6. Creating, moving and deleting an event, and a call to a test lead, each run once.
7. Change the draft in Gmail after the readback, then say yes: nothing is sent.
8. A second "yes", the same request posted again, and "yes" on a new call do nothing.
9. A posted `request` that claims approval, with a transcript that doesn't show it, does nothing.
10. Tap the card while saying yes: it runs once.
11. A slow request gives one acknowledgement and one result on Telegram.
12. Restart Aadi between the readback and the "yes", then during an approved action: neither runs twice, and he is told about the second.
13. Telegram works as before, with the webhook on and off.
