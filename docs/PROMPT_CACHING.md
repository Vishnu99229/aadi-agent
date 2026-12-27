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
| DeepSeek Flash (V4.1) | Reuses a start it has seen before [2]. Measured: about 85% of a turn's first request. | As before: instructions, changing context, earlier chat, request. |
| DeepSeek V4 Pro | Measured: only the instructions are reused between turns, so about a quarter. See below. | As before, until the other order has been measured. |
| Gemini | 3.6 and 3.8 Flash reuse a start of 4,096 tokens or more [3]. The OpenAI-compatible endpoint keeps only the last system message, so both texts go as one, the instructions first. | As before. |
| Claude | Code marks the reusable parts: after the tools, after the instructions and after the latest message. A system message later in the chat has to follow his message directly, and is not meant for text from outside [4]. The changing context holds such text. | As before. |
| Kimi | Measured: about 85% of a first request. | As before. |

Two smaller things are the same for all of them:

- Aadi's instructions name every tool the release offers, so they are word for word the same on
  every turn. The tools a turn doesn't always have (to answer or cancel a paused task, to answer a
  voice note in writing) now stand last in the tool list.
- The tool texts are about 18% shorter (`docs/PROMPT_RULES_MAP.md`). That helps where the tools are
  not reused, as on V4 Pro.

## The open question: DeepSeek V4 Pro

V4 Pro reads most of Aadi's request again on every turn: about 28,000 of 37,000 tokens, even two
minutes after the last one. What it does reuse is as long as the instructions alone.

DeepSeek's published chat format for V4 writes the tools into a system message, after that
message's text, and gives a later system message no marker of its own [5]. That fits what is
measured: the tools seem to stand after the changing context, and so are never part of an
unchanged start. V4.1 supports system messages later in a chat [6]. How the API itself joins them
is not documented for either.

So for V4 Pro, moving the changing context behind the earlier chat may help, may do nothing, or may
make it worse. Only a measurement can tell. The code for that order is in place and switched off:

```
CONTEXT_AFTER_HISTORY_MODELS=            # .env; model ids, comma-separated
```

`npm run live:cache-order` measures it with made-up text: both orders, V4 Pro and Flash, four turns
each, at most $0.26 at peak prices. It also checks that the model still goes by the newest state in
the new order. **It is a paid run and needs Vishnu's approval first.** Without an approved amount in
`CACHE_ORDER_APPROVED_USD` it sends nothing.

If it shows a clear gain with every answer right, the id goes into the setting and Aadi is
restarted. That is a production setting, so it is his decision. Until then, the manual check "most
of Aadi's request is reused after a 10-minute pause" is met on Flash and not on V4 Pro.

After switching, look out for one thing in chat: the records then stand right before his message, so
Aadi could bring them up more often than it should.

## Measuring

```
npm run report:performance -- ~/aadi/shared/aadi.db --since 2026-12-20
npm run report:performance -- ~/aadi/shared/aadi.db --turn 661
```

It reads the records Aadi already keeps, read-only: time per turn, time to the first answer, model
calls, new, reused and written tokens and cost, by model and by agent. A second table shows how much
of a turn's first request was reused after a short or a long pause. `--turn` lists one turn's calls,
for the checks on how long a job took. Prices can be given for the report alone (`--prices`).

The same script gives the numbers before and after a release, because it needs nothing that only
newer releases record. The log lines "agent routing" and "agent goal" now also name the reused
tokens.

## Left alone, and why

- **OpenAI's explicit cache points and longer lifetimes.** GPT-5.5 doesn't take the first. The second
  asks OpenAI to keep his text for longer, and costs more to write.
- **The changing context inside his message.** Every provider could then reuse the most, but records
  would read as his words. That was ruled out in PR #70.
- **Fewer tools per turn, picked by topic.** It would save the most tokens and take abilities away
  from a turn on a guess.

## Sources

Read on 27 December 2026.

1. https://developers.openai.com/api/docs/guides/prompt-caching
2. https://api-docs.deepseek.com/guides/kv_cache/
3. https://aistudio.google.com/docs/caching?generate-content=true
4. https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages
5. https://huggingface.co/deepseek-ai/DeepSeek-V4-Pro/blob/main/encoding/encoding_dsv4.py
6. https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1214/blob/main/encoding/README.md
