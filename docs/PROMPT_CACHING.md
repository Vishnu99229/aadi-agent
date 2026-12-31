# Request order and provider caches

A provider charges less for the part of a request it has read before, and answers sooner. That
part is the request's unchanged start. So what stays the same goes first (the instructions, the
tools), and what changes from turn to turn (the time, open drafts, memories, the summary of older
chat) goes as late as the provider allows.

Order is the only thing this changes. Nothing is left out or cut for it. What changes from turn to
turn is still sent as a system or developer message, with the authority it had before, and never
as part of Vishnu's own message.

## What each provider does

| Provider | What is known | Order now |
|---|---|---|
| OpenAI | Models from GPT-6.2 on put the `instructions` field after the input and charge it in full every time. OpenAI advises a `developer` message at the start of the input instead. GPT-5.5 reuses in steps of 2,048 tokens, and a steady `prompt_cache_key` helps it. [1] | **Changed.** Tools, instructions, earlier chat, changing context, request. Both texts are `developer` messages. The key is a hash of the instructions and holds nothing of the request. |
| DeepSeek Flash (V4.1) | Reuses a start it has seen before [2]. Measured: about 85% of a turn's first request, 91% with the changing context after the chat. | As before, or with the setting below: instructions, earlier chat, changing context (a system message), request. |
| DeepSeek V4 Pro | Takes every system message as one text in front of its tools, wherever it stands. Measured: only the instructions are reused between turns, 97% with the changing context in a message of its own. | As before, or with the setting below: instructions, tools, earlier chat, changing context (a marked message), request. |
| Gemini | 3.6 and 3.8 Flash reuse a start of 4,096 tokens or more [3]. The OpenAI-compatible endpoint keeps only the last system message, so both texts go as one, the instructions first. | As before. |
| Claude | Code marks the reusable parts: after the tools, after the instructions and after the latest message. A system message later in the chat has to follow his message directly, and is not meant for text from outside [4]. The changing context holds such text. | As before. |
| Kimi | Measured: about 85% of a first request. | As before. |

Two smaller things are the same for all of them:

- Aadi's instructions name every tool the release offers, so they are word for word the same on
  every turn. The tools a turn doesn't always have (to answer or cancel a paused task, to answer a
  voice note in writing) now stand last in the tool list.
- The tool texts are about 18% shorter (`docs/PROMPT_RULES_MAP.md`). That helps where the tools are
  not reused, as on V4 Pro.

## DeepSeek: the changing context after the chat

```
CONTEXT_AFTER_HISTORY_MODELS=deepseek-v4-pro,deepseek-flash   # .env; empty is the order from before
```

Measured on 31 December 2026 with made-up text (`npm run live:cache-order`, $0.27 at off-peak
prices). The share is what a request reused from the third turn on; the rows with 41,000 tokens are
about as large as Aadi's own request.

| Model | Changing context | Tokens | Reused | Not reused |
|---|---|---|---|---|
| V4 Pro | system, before the chat (as before) | 15,100 | 27% | 11,000 |
| V4 Pro | system, after the chat, before or after his message | 15,100 | 27% | 11,000 |
| V4 Pro | `latest_reminder` | | refused by the API | |
| V4 Pro | **a marked message, before his message** | 15,200 | 91% | 1,300 |
| V4 Pro | system, before the chat (as before) | 40,800 | 23% | 31,500 |
| V4 Pro | **a marked message, before his message** | 41,000 | 97% | 1,350 |
| Flash | system, before the chat (as before) | 15,100 | 85% | 2,300 |
| Flash | **system, after the chat, before his message** | 15,100 | 91% | 1,400 |

- **Going by the state.** Each state held a new fact and a rule on how to write the answer, against
  older answers in the chat. In the marked message V4 Pro followed both in 9 of 9 answers and Flash
  in 4 of 4; before the chat V4 Pro did so in 3 of 8. Few answers, so it is a sign and no proof.
- **Waiting time.** No clear difference on the test machine: 0.46 s against 0.49 s at 41,000 tokens.
  Whether it makes Aadi faster on the phone has to be seen there.

**The marked message (V4 Pro).** It has the role `user` because the API offers no other: a system
message goes to the front, and a tool result would need a call that nobody made. So that it keeps
its authority and is never taken for his:

- The instructions, which stay a system message, name its opening line and say that it is part of
  them, written by code, and never his words, his request or his approval.
- The opening line has a random code, new with every start. An email or a message that copies the
  line can't know it.
- It is made in `toOpenRouterMessages` for the one request. It never enters the run's messages, the
  stored chat, the records of what ran or a reply's provenance. Every check on his own words reads
  those (`guardText`, the grant), and none of them reads the request that is sent.
- It is a message of its own. Nothing is put into his message, which is what PR #70 ruled out.
- A request with no message marked as the request, or with an answer format, keeps the order from before.

**The rules of a phone call** (how to speak, what can be approved, hanging up) stay the same while it
lasts. With the setting on they stand with the instructions, word for word, on every model it names
(`LlmSystemPrompt.standing`). What was read out, the transcript and what is waiting stay in the state.

The first turn after a restart, or the first of a call, still reads more: the marker, the call's
rules and the tool list differ then. A shared start counts from the second request that has it.

To look out for in chat: the records stand close to his message now, so Aadi could bring them up
more often than it should. Emptying the setting and restarting brings the old order back.

## Measuring

```
npm run report:performance -- ~/aadi/shared/aadi.db --since 2026-12-20
npm run report:performance -- ~/aadi/shared/aadi.db --turn 661
```

The log line "context prepared" says how long the history and the memory lookup took before the
first model request. They run side by side, so the longer one is what the answer waits for.

The report reads the records Aadi already keeps, read-only: time per turn, time to the first answer, model
calls, new, reused and written tokens and cost, by model and by agent. A second table shows how much
of a turn's first request was reused after a short or a long pause. `--turn` lists one turn's calls,
for the checks on how long a job took. Prices can be given for the report alone (`--prices`).

The same script gives the numbers before and after a release, because it needs nothing that only
newer releases record. The log lines "agent routing" and "agent goal" now also name the reused
tokens.

## Left alone, and why

- **OpenAI's explicit cache points and longer lifetimes.** GPT-5.5 doesn't take the first. The second
  asks OpenAI to keep his text for longer, and costs more to write.
- **The changing context inside his message.** Records would read as his words. That was ruled out in
  PR #70.
- **The changing context as the result of a tool.** Aadi would be shown a call it never made.
- **Fewer tools per turn, picked by topic.** It would save the most tokens and take abilities away
  from a turn on a guess.

## Sources

Read on 27 and 31 December 2026.

1. https://developers.openai.com/api/docs/guides/prompt-caching
2. https://api-docs.deepseek.com/guides/kv_cache/
3. https://aistudio.google.com/docs/caching?generate-content=true
4. https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages
5. https://huggingface.co/deepseek-ai/DeepSeek-V4-Pro/blob/main/encoding/encoding_dsv4.py
6. https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1214/blob/main/encoding/README.md
