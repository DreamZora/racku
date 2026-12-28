# Trial: support

racku commit: 95157f4878168c190ebf9a90fe1811fc785bc8d4

## Problems

### AgentStore's methods are not documented

- Doing: writing a `store` for `agentHost`, so that chats survive a restart
- Happened: docs/reference/ai.md gives only "`{ get, set, delete, list }` of states by id"; api.md only names the type `AgentStore`. Neither says the arguments (`set(id, state)` or `set(state)`), nor whether `list()` returns ids or states.
- Expected: the interface's signatures
- Fell short: the documentation
- Where: reference/ai.md, "The agent connector", option `store`
- Workaround: read `node_modules/racku/src/ai/agent/host.ts`
- Cost: slowed

### How collectChat() is used is not documented

- Doing: answering a request that doesn't stream from the vendor's stream, in the gateway
- Happened: `await collectChat(events)`, as I read the guide, and `writeChatResponse` then failed, so the request got 500. `collectChat(options?)` returns a collector with `push(event)` and `result()`.
- Expected: the guide or the API reference to say that it returns a collector, and its members
- Fell short: the documentation
- Where: guides/ai.md, "Streams": "`collectChat()` collects events into the response they describe"; reference/api.md gives `collectChat(options?)` but not the members of `ChatCollector`
- Workaround: read `node_modules/racku/src/ai/chat/index.ts`
- Cost: slowed

### A collected OpenAI stream writes back with empty choices (a bug)

- Doing: answering `/v1/chat/completions` without streaming, from an OpenAI vendor's stream: `streamChat`, or a chat client's `stream`, then `collectChat()`, then `writeChatResponse("openai.chat", …)`
- Happened: the answer was `{"id":"chatcmpl-1",…,"choices":[{"delta":{"content":""}}]}`, with no `message`, no error and no warning. The first chunk, `choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }]`, as OpenAI sends it, is kept by the reader as `start.extensions["openai.chat"].choices`; the collected response carries it, and the writer puts it over the real `choices`. `collector.result()` itself holds the right text.
- Expected: a `message` with the text, as the guide says a collected stream can answer a client that doesn't stream
- Fell short: the API
- Where: `racku/ai`, the reader of `openai.chat` streams with `collectChat()` and the response writer
- Workaround: `dropExtensions(collector.result())` before writing. Reproduced in a small probe; found without reading the writer's source.
- Cost: slowed

### What a chat client's timeout means for a stream is left to infer

- Doing: bounding the model's silence to 10 s while letting an answer take 20 s
- Happened: guides/ai.md says a chat client's calls "wait 600 s by default" and reference/ai.md that a call's timeout "is that of its call through the port". That `{ timeout: 10_000 }` bounds a stream's idle time, not its whole length, follows only from `streamTimeout` in guides/data.md, which defaults to the call's timeout. It held: a 20 s answer arrived whole, and a silent vendor failed after 10 s with `RACK_TIMEOUT`.
- Expected: the chat client's section to say so, or to name an idle timeout
- Fell short: the documentation
- Where: guides/ai.md, "The chat connector"; reference/ai.md, "Clients"
- Workaround: inferred it from guides/data.md, and checked it
- Cost: minor

### Runs as conversations: the host's defaults drop them

- Doing: keeping each chat as one run of `agentHost` with a store
- Happened: by the reference, `maxEnded` (64) lets the oldest ended run give way, out of the store too, and `maxRuns` (64) counts those that wait for an approval; a chat would lose its history. The guide's agent device says nothing of runs that are resumed with new input as a conversation.
- Expected: an option to keep conversations in the store without a bound, and without all of them in memory
- Fell short: the API
- Where: reference/ai.md, "The agent connector"
- Workaround: `maxRuns` and `maxEnded` set to `Number.MAX_SAFE_INTEGER`, so every chat stays in memory
- Cost: minor

### A call to remove a scratch file was denied

- Doing: removing a probe in `scratch/` after `bun test`
- Happened: `timeout -k 5 120 bun test 2>&1 | tail -40; rm scratch/probe.ts` was denied: "Permission for this tool use was denied ... denyInsteadOfPrompting"
- Expected: the denial, as the folder's CLAUDE.md lists `rm`; recorded as it asks
- Fell short: the trial setup
- Where: the allowed commands
- Workaround: ran `bun test` alone, and left the probe in `scratch/`, which git ignores
- Cost: minor

### The shapes of AgentState, pending calls, and chat stream events are not documented

- Doing: relaying an agent run's text to HTTP, and reading what a paused run waits for
- Happened: the docs name the events (`delta`, `part`) and say a call waits "with the status `approval`", but not that a delta is `{ type: "delta", index, field, text }`, that a pending call is `{ id, name, input (JSON text), status, runInput? }`, or that a run that waits for approval has the status `paused`
- Expected: the fields of these plain-data types in the reference
- Fell short: the documentation
- Where: reference/ai.md, "Events of a run", "The state of a run", "Streams of the chat APIs"
- Workaround: read `node_modules/racku/src/ai/agent/form.ts` and `src/ai/chat/form.ts`
- Cost: slowed

## Summary

- Works: what SPEC.md asks, as far as the checks reach. `bun test` passes (4 tests, one for each device), and `bun check.ts` passes, its change of the assistant included (`rack ctl reload` of the edited file, a cold swap, in the middle of a 20 s answer while three other chats send). The check runs a copy of the app under `scratch/`, so the app's files stay as they are.
- Doesn't work, or isn't covered: a refund's approval whose event was lost as the app was killed can't be answered, since no endpoint tells a pending approval again, and its chat answers 409 to messages; a run cut off by a kill is cancelled, not resumed; every chat's run is held in memory; the checks use stand-ins only, no real vendor; the code isn't type-checked.
