# Decision: racku/ai gives a chat vendor back what it needs of its own answers, its reasoning included, and reads the errors, the lists, and the ends of streams that other vendors and gateways send

Status: accepted

## Background

- `racku/ai` sends requests to a [vendor](261203_231022-ai-vendors.md), a setting with an API and a URL. Many vendors and gateways serve the three chat APIs at URLs of their own, and most of them serve Chat Completions. [Chat formats](261128_013446-ai-chat-formats.md) maps the three APIs as OpenAI and Anthropic document them.
- On 2026-12-27 the user gave the Agent a key of OpenRouter's, to test with free models. It was the first run of `racku/ai` against a live service. Conversions between the three APIs with a fallback, tool calls, structured output, errors, the decision API, and the AI device in a rack worked. These did not:
  1. Both streams of Responses failed: `AI_INVALID`, "an event of openai.responses holds data that isn't JSON". OpenRouter ends them with `data: [DONE]`, as it does those of Chat Completions.
  2. An agent on Messages failed at its second model call: 400, since the thinking block that went back had no `signature`. The stream had begun it with `"signature": ""`, which the reader leaves out, and no `signature_delta` came.
  3. The reasoning of Chat Completions is unknown to the form. A whole answer keeps it among the extension fields of its choice, a stream gives it as vendor events, and a collected stream loses it. The agent loop sends back only an answer's content, so never the reasoning.
  4. Without a fallback, no answer of Messages converts to the other two APIs, and none of Responses to Chat Completions: `AI_UNMAPPED`, for `container: null` and `background: false`, which every such answer held. The run missed it, since it passed a fallback that leaves out what has no equivalent, as the guide's gateway does. Converting the recordings again showed it.
- The documentation of other vendors shows that the third one isn't cosmetic, and that more goes wrong in the same way ([Evidence](#evidence)):
  - DeepSeek answers 400 to a request with `tools` that lacks the `reasoning_content` of an earlier answer. An agent on DeepSeek therefore fails at its second step.
  - Gemini 3 and later answer 400 to a call that comes back without its signature, which their Chat Completions put into `extra_content` of the tool call. A stream loses that field, though a whole answer keeps it. An agent that streams from Gemini's own endpoint doesn't even get so far: the calls of its streams have no `index`, for which the reader fails.
  - Mistral's models that reason answer with a list in `content`, a `thinking` chunk and a `text` chunk. A whole answer then reads as one without any content, and a stream loses the text that comes in a list. A request whose assistant message holds such a list can't even be written back to the API that it came from: `AI_UNMAPPED`.
  - OpenRouter reports a vendor that fails in the middle of an answer inside the answer, with status 200: an `error` beside `choices`. DeepSeek, Z.ai, and Mistral have values of `finish_reason` for an answer that they cut. The reader takes both for an ordinary end, so that a cut answer passes for a whole one, and an agent takes it for the model's last word.
- `racku/ai` is in no released version, so its forms can still change without breaking a promise.
- Goals, as [Design goals and principles](261117_062916-design-principles.md#goals) defines them: reliability, since an answer that a vendor cut has to be told from a whole one, and since an agent's second step mustn't fail for a field that the first answer had; and extensibility, since a vendor of the same API is a setting, not a change of the code.

### Evidence

**Live, on 2026-12-27**, at OpenRouter, with models whose price was 0 in its public list. The recordings hold 62 requests to `/chat/completions`, `/responses`, `/messages`, and the decision API, 57 of them with an answer, 28 of these with status 200, and 11 of those a stream.

- In each of its Chat Completions, whole and streamed, `reasoning` held the text and `reasoning_details` a list with one item, `{ type: "reasoning.text", text, format: "unknown", index: 0 }`, with the same text. In a stream, each chunk with reasoning had both, and `content: ""`; the chunks of the text and of the calls had neither. The closing chunk had `reasoning: null` and `content: ""`, and came a second time, with the usage and without `reasoning`.
- The six streams of Chat Completions and the two of Responses ended with `data: [DONE]`, the latter after `response.completed`. The three of Messages ended with `message_stop`, without that mark.
- A whole answer of Messages had `signature: ""` in its thinking block, and OpenRouter took it back so. Without the field it refused: "expected string, received undefined".
- `POST /api/v1/decisions` answered as `POST /api/alpha/decisions` did.
- Each of the seven answers of Messages held `container: null`, and each of the six of Responses `background: false`, `previous_response_id: null`, and `prompt_cache_key: null`. Of the 72 conversions of the 24 chat answers to each of the three APIs without a fallback, 20 fail with the code at `4acee9c`, all for `container` or `background`.

**Live again, on 2026-12-28,** with the prototype below, at OpenRouter, with models whose price was 0 in its list of that day: 52 requests, 24 of them with status 200, and 12 of these a stream.

- An agent on each of the three APIs, with `nvidia/nemotron-3.5-super-vl`, and another one on Chat Completions, with `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`, made two calls of a tool at once, sent the reasoning of that step back with their results, and came to its end in the second step: on Chat Completions with the list alone, on Messages with the thinking block and its `signature: ""`, for which it had failed the day before, and on Responses with the reasoning item, over streams that end with `[DONE]`.
- With `recursive/flint-v1.1`, each API gave a whole answer, a stream, a call and the answer to its result, and structured output.
- Of the 72 conversions of its 24 answers, 21 fail with the code at `4acee9c`, for the same two fields.

**Where the vendors have a model's reasoning,** from their documentation, read on 2026-12-27:

| Vendor | Where the reasoning is | What it says on the next request |
|---|---|---|
| DeepSeek, `api-docs.deepseek.com/guides/thinking_mode` | `reasoning_content` | With `tools`, it "must be fully passed back to the API in all subsequent requests — even for turns where the model did not perform a tool call. If your code does not correctly pass back `reasoning_content`, the API will return a 400 error". Without `tools`, it is ignored. |
| Kimi, `platform.kimi.ai/docs/guide/use-kimi-k2-thinking-model` | `reasoning_content` | "pass the complete assistant message back as-is, including `reasoning_content`" |
| Z.ai, `docs.z.ai/guides/capabilities/thinking-mode` | `reasoning_content` | "you must return the complete, unmodified reasoning_content back to the API" |
| MiniMax, `platform.minimax.io/docs/api-reference/text-openai-api` | `reasoning_content`, in increments in a stream | "append the complete model response" |
| Fireworks, `docs.fireworks.ai/guides/reasoning` | `reasoning_content` | For tool calls, "you MUST include the `reasoning_content` from previous" steps |
| Cerebras, `inference-docs.cerebras.ai/capabilities/reasoning` | `reasoning` | "Replay the complete assistant message, including `reasoning` and `tool_calls`" |
| Together, `docs.together.ai/docs/reasoning-overview` | `reasoning` or `reasoning_content`, "depending on the model" | Its models with preserved thinking keep that of earlier turns |
| Groq, `console.groq.com/docs/reasoning` | `reasoning` | — |
| vLLM, `docs.vllm.ai`, reasoning outputs | `reasoning`, which "used to be called `reasoning_content`" | — |
| OpenRouter, `openrouter.ai/docs/guides/best-practices/reasoning-tokens` | `reasoning`, and `reasoning_details`, a list of `reasoning.text` with `text` and `signature`, `reasoning.summary` with `summary`, and `reasoning.encrypted` with `data`. Its OpenAPI document has a fourth type, `reasoning.server_tool_call`, and `text` and `signature` can be `null` | Either field preserves it, and `reasoning_content` is an alias of `reasoning`. "the entire sequence of consecutive reasoning blocks must match the outputs generated by the model during the original request; you cannot rearrange or modify the sequence of these blocks" |
| Mistral, `docs.mistral.ai/capabilities/reasoning` | a chunk `{ type: "thinking", thinking: [{ type: "text", text }], signature?, closed? }` in the list of `content`. In a stream, `delta.content` is a list while the model thinks, one list with the closing chunk and the first text, and then a string | "always replay the full assistant message (including ThinkChunk)" |
| Gemini, `docs.cloud.google.com/vertex-ai/generative-ai/docs/thought-signatures` | `extra_content.google.thought_signature` of a tool call, in Chat Completions | "omitting a required thought_signature on a functionCall part in the current turn on Gemini 3 and later models returns a 400 error". Of a signature that comes with a text and no call, sending it back "is recommended for best performance, but omitting it won't cause an error" |

**How OpenRouter's own SDK handles `reasoning_details`,** `OpenRouterTeam/ai-sdk-provider` at `89cf032d1bc4ffc3ad68e273aea32741f6738361`, of 2026-12-23:

- *Showing a stream,* in `src/chat/index.ts`: it takes a chunk's text from the pieces of its list, and from `reasoning` only in a chunk without pieces.
- *Joining a stream's pieces,* in `src/chat/index.ts`: it joins an item of text to the last one while that is a text without a signature, and an item of summary to the last one while that is a summary, and keeps every other item as it came. "`index` cannot be used to reassemble the array — reassembly is driven by the `type` transition instead", since OpenAI's come with the same `index` throughout, and "Encrypted details are opaque blobs". A piece that joins an item gives it the `signature` and the `format` that it lacks. Until its issue #519, of 2026-07-21, it joined texts only, so that a summary went back in dozens of pieces, which broke the next turn of a conversation. OpenRouter's page has the pieces "built by concatenating all chunks in order".
- *Sending them back,* in `src/chat/convert-to-openrouter-chat-messages.ts`: the text goes only beside a list that isn't empty, since "Sending reasoning without reasoning_details causes the API to construct thinking blocks without valid signatures, which Anthropic rejects". Its pull request #442 names three ways to such a request: an app that trims its messages, a store that loses the list, and a change of the model within a conversation. Items `reasoning.text` without a signature are left out in the formats `anthropic-claude-v1` and `google-gemini-v1`, since Anthropic answers "Invalid signature in thinking block", and Google "Corrupted thought signature" (#445, #468). Gemini's never have one; its encrypted items carry the conversation. An item without a `format`, or with `null` there, counts as Claude's. OpenRouter's OpenAPI document marks `format` as deprecated in all four types of items, and its page on reasoning doesn't name the field.
- *An empty list goes back too:* "Some providers (e.g. DeepSeek V4) return reasoning_details: [] on turns where they produced no visible reasoning tokens, and they require the field to be sent back".

**Calls in the streams of Gemini's own endpoint,** in recordings of 2026-10-14 with `gemini-3.1-flash-lite`, `test_compatible_api_gemini_3_tool_call_thought_signature` in `tests/models/cassettes/test_openai/` of `pydantic/pydantic-ai` at `ebcaf6586c12885ea19f4e63cbe306e7527d00e1`: each of two parallel calls comes whole, in a chunk of its own, with an `id` of its own and no `index`. Only the first has `extra_content.google.thought_signature`. The closing chunk has `finish_reason: "stop"`. In a text answer, the signature is in the `extra_content` of the message, or of the delta.

**An answer that calls, and ends with `stop`:** so does the recorded stream of Gemini's endpoint, whose whole answer to the same question ends with `tool_calls`, and so do OpenAI's own to a request that forces a function. OpenAI's guide, as `vllm-project/vllm` quotes it in its pull request #9209, of 2024-10: "if we forced the model to call one of our functions, the finish_reason will actually be "stop" instead of "tool_calls"". The pull request found it so with GPT-4, streamed and not.

**Errors inside answers,** in OpenRouter's `docs/api_reference/errors-and-debugging`. Its status is sent before the model writes its first token, so "Every failure after that point is therefore reported inside the response instead of in the status":

- a stream of Chat Completions ends with a chunk that has a top-level `error`, `{ code, message, metadata }`, whose `code` is a number, such as 502, beside `choices` whose one choice has `finish_reason: "error"`. "The error can be the first and only event in the stream, so treat a `200` carrying an `error` chunk with no content as a failure, not a success";
- a whole answer of Chat Completions has "only an `error` object and no `choices`", or, beside what the model wrote, an `error` in its choice, with `finish_reason: "error"`. Its API overview has an `error` in the choice of a stream's chunk too, which its OpenAPI document hasn't;
- a stream of Responses ends with `response.failed`, which can be its first event. In that page's example, its response has only `id`, `status: "failed"`, `error`, and `error_type`, and so names no `model`, and a whole answer has the same fields. OpenRouter's OpenAPI document requires a `model` and an `output` in both;
- a whole answer of Messages is Anthropic's error envelope, `{ type: "error", error, request_id }`;
- its OpenAPI document has the statuses 524, "Infrastructure Timeout", and 529, "Provider Overloaded".

Two vendors have errors in fields of their own, in answers of status 200: Groq `x_groq.error` in a stream's chunk, "An error string indicating why a stream was stopped early", in `groq/groq-python`; and MiniMax `base_resp`, whose `status_code` isn't 0 then.

**Values of `finish_reason` that OpenAI doesn't have,** in the vendors' references of Chat Completions, of which Kimi's and MiniMax's have none, and in the sources of two servers, read on 2026-12-27:

| Vendor | Values |
|---|---|
| DeepSeek, `api-docs.deepseek.com/api/create-chat-completion` | `insufficient_system_resource`, "if the request is interrupted due to insufficient resource of the inference system", and `aborted`, "if the generation was interrupted" |
| Z.ai, `docs.z.ai/api-reference/llm/chat-completion` | `sensitive`, `model_context_window_exceeded`, and `network_error` |
| Mistral, `docs.mistral.ai/api` | `model_length` and `error` |
| Together, `docs.together.ai/reference/chat-completions` | `eos`, the end of the sequence |
| vLLM, `vllm/v1/engine/__init__.py` | `abort`, "aborted by client", and `repetition`, "repetitive token pattern detected" |
| SGLang, `python/sglang/srt/entrypoints/openai/` | `abort`, and `server_interrupted`, which "lets a client tell retryable from terminal" |

**A conversation that moves to DeepSeek,** in `anomalyco/opencode`, issue #24104, of 2026-04-24: DeepSeek refuses it since "old messages from a different provider won't have it", the field `reasoning_content`. With an empty string there in each of these, it goes on.

**The decision API:** OpenRouter's OpenAPI document, on `POST /api/v1/decisions`: "Every `/api/alpha/decisions` body works here unchanged". Its guide, `docs/guides/features/decisions`, says of the move from `/api/alpha/decisions`: "change the URL. The body and the answers are the same."

**Probes** of the code at `b054bca`, in `.scratch/live/`: `lists.ts` for the lists, the round trip, and the field of the tool call, with the outcomes that [Background](#background) gives; `offline.ts`, which replays the recorded answers through every converter; and `errors.ts` for the errors, with OpenRouter's documented bodies.

**A prototype** of this decision, on `4acee9c`, in a worktree under `.scratch/`:

- Each of the 48 recorded answers of the chat APIs with status 200, of both days, converts to each of the three without a fallback. Each of the 23 streams among them reads to its end, where the five of Responses fail at `4acee9c`, and gives the same answer when it is written for its own API and read again.
- `test/ai-chat-vendors.test.ts`, which [Tests](#tests) describes, has 65 tests, which pass. On `4acee9c`, 61 of them fail. The other four hold what stays: that reasoning in the fields of a message goes to no other API, and that a stream which `[DONE]` closes converts to its end.
- 117 changes of the prototype's code, made one at a time, each break one rule of this decision, and the tests of the chat APIs notice each.
- Of the other test files of `racku/ai`, three tests fail, for what this decision changes: the empty `signature` of a thinking block, and the prefix of OpenRouter's Decisions API, twice.

## Decision

### Reasoning in Chat Completions

**The form.** A reasoning part with `api: "openai.chat"` gains `field`, which says where its message holds it. It has one of four values, and the schema takes no other:

| `field` | What the message holds | Such as |
|---|---|---|
| `reasoning_content`, the default | the text, in the field of that name | DeepSeek, Kimi |
| `reasoning` | the text, in the field of that name | Groq, Cerebras, vLLM |
| `reasoning_details` | a list in the field of that name, which the part has among its extension fields, as it came. The part's `text` is the string that came beside the list, if any, and only repeats it | OpenRouter |
| `content` | a `thinking` chunk in the list of `content` | Mistral |

It is a field of the form, though only one API has it, since `dropExtensions()` would take an extension field away, and the text would then go where its vendor doesn't look for it.

**Read,** from the assistant messages of a request, the messages of an answer, and the deltas of a stream:

- A list in `reasoning_details`, also an empty one, makes a part with that `field`.
- Without one, a string in `reasoning_content` or in `reasoning`, also an empty one, makes a part with the field that has it. Of two strings, the first that isn't empty counts. The other stays among the message's unknown fields.
- The part comes first in its message. `null` is no reasoning, and stays where unknown fields stay.
- A `thinking` chunk whose `thinking` holds nothing but plain text chunks is a part with `field: "content"`, at its place in the list, with these texts as one, and with its `signature` when that is a string. Its other fields, such as `closed`, or a `signature` of `null`, are extension fields of the part. Any other `thinking` chunk, such as one with a `reference` in it, is a vendor part.

**Written into an answer or a stream,** the part goes back where it was: its text into its field, or into `reasoning` for a part with a list, and its extension fields, the list among them, beside that.

**Written into a request,** it goes back in the same way, except for a part with a list, since a vendor refuses what isn't whole there:

- The list goes alone. The text beside it only repeats it.
- Items of the type `reasoning.text` without a signature, where `null` and an empty string are none, stay out when their `format` is `anthropic-claude-v1` or `google-gemini-v1`, or is missing or `null`, which counts as Claude's, as in OpenRouter's SDK: the field is deprecated, though each recorded item has it. Each is an unmapped item at `….reasoning_details[i]`, which drops, unless a fallback gives the item's JSON as `{ raw }`. A list that is empty then goes as `[]`.
- A part whose list is gone, as `dropExtensions()` leaves it, is an unmapped item, which drops.

**In all of them,** the texts of several parts for `reasoning_content`, or for `reasoning`, become one string, and several lists one list. Each part with `field: "content"` stays a chunk of its own, since each can have its own signature. `summary`, `encrypted`, and, but for a `thinking` chunk, `signature` have no place there: they are unmapped fields, which drop. A fallback's `{ replace }` can give such a part too, for an item without an equivalent, in a request and in a whole answer, and it goes where its `field` says.

**Between APIs,** nothing changes: a reasoning part of another API is left out by default, since only the API that wrote it reads it.

So an agent sends the reasoning of its earlier steps back without more ado, and `chatEvents()`, `collectChat()`, and a gateway between a client and a vendor of the same API keep it.

**Reading a stream:**

- The first string or list begins the part, with the `field` that its chunk shows, and each string that isn't empty is a `delta` of its `text`. So an empty string, or a list alone, gives a part without a `delta`.
- The pieces of a list stay among the extension fields of the event that has the text of their chunk, so that both go on in one chunk: of the `delta`, also in the first chunk, and of `part` only where the chunk has no text. A later chunk with pieces alone is a vendor item. A client that reads a chunk as OpenRouter's SDK does would otherwise show the text twice, once from the pieces and once from `reasoning`.
- The reader also joins the pieces, as OpenRouter's SDK does: a piece of `reasoning.text` to the item before it, when that is a text without a signature, a piece of `reasoning.summary` to the item before it, when that is a summary, and every other piece is an item of its own. Of a joined piece's other fields, such as `signature`, `format`, and `id`, the item takes each that it lacks, where an empty string and `null` count as lacking. The part that ends then comes whole in `part_end`, with `field: "reasoning_details"`, its text, and the joined list. Without such pieces, `part_end` brings no part, as before.
- A `thinking` chunk begins a part, or goes on with the last one. Its `signature` is a `delta` of that field, and closes the part, so that the next chunk begins another one. So does any other chunk of the list, and the text of a string. A text chunk after such a part begins the next text part, so that the parts have the order of the list. `closed` closes nothing.
- None of the three fields of a delta stays among the fields that `collectChat()` keeps of the choice. The closing chunk's `reasoning: null` would otherwise overwrite the reasoning as the response is written.

**Writing a stream:** `part` writes the part as it begins, its field, also when that is empty, and its extension fields. `delta` writes its text, with the event's own fields. `part_end` writes nothing, so that no list goes twice. `chatEvents()` gives a whole part in the same way: its list goes with the `delta` of its text, or with `part` where it has none, and `part_end` brings the whole part.

**Bounds:** what the reader holds of the text and the pieces is bound to 64 MiB for a stream, beyond which it fails with `AI_LIMIT`. It is no option. `collectChat()` counts, towards its `maxBytes`, what the part of a `part_end` holds beyond what came before.

### Lists in the content of an answer

- A list in the `content` of an answer, of a delta, or of an assistant message in a request is read in one way: a text chunk as text, a refusal as a refusal, a `thinking` chunk as above, and every other chunk as a vendor part. So an `image_url` in an assistant message, which OpenAI's API doesn't have there, is a vendor part, and a conversion to another API fails for it. Before, the image went on, and both Anthropic and OpenAI's Responses answer 400 to one there, as `WolframResearch/Chatbook` reports in its issue #2084.
- Assistant messages, answers, and streams write the vendor parts of this API as they came: into `tool_calls` when the value has a string as its `id`, or an object as its `function` or `custom`, as a call of an unknown type has, and else into the list of `content`.
- `content` is a list where it holds a `thinking` chunk or such a vendor part, and a string, or `null`, as before where it doesn't.

### The calls of a stream

- **Without an `index`,** a delta that names a function, a `name` that isn't empty, begins a call, and one that doesn't goes on with the last one. The first delta of a call still needs a string as its `id`, and a function or a custom tool with a name, so a call of an unknown type fails in a stream, as before. Where there is an `index`, it decides, as before. So a vendor that repeats a call's name in later deltas without an `index` would get a call for each. No source shows one.
- **The unknown fields** of a call's first delta, such as `extra_content`, are extension fields of the part, as those of a call in a whole answer are, and the stream writer writes them. Those of a later delta stay with the event of that delta, in the shape of its chunk, `choices[0].delta.tool_calls[0]`, and the writer puts them beside the text that the event writes. A collected call has those of its first delta only. The unknown fields of a chunk in a list of `content` stay with the event of that chunk, the first one's too, so a collected part has none.

### Thinking blocks without a signature

- A thinking block of Messages always has a `signature`, as Anthropic's API has it: the reader keeps an empty one in the part that begins, and the writers write an empty one where the part has none. `signature_delta` fills it, as before.

### Errors inside answers

**Read:**

- In a stream of Chat Completions, a chunk with an `error` object is an `error` event, whatever else it holds, and also when it is the first one. The error keeps the chunk's other fields as extension fields, so that it goes on as it came. What follows is left out, except for `[DONE]`, which gives `end`.
- So is a chunk whose choice holds an `error` object: what else the chunk brought comes first, its `finish_reason` gives no `finish`, and its error comes before the one that a cut finish reason gives. The choice's other unknown fields go with what it brought itself. A chunk that brings nothing else goes on as it came, among the error's extension fields, as one with its error at the top does. As the first one, it gives a `start` only where it names a `model`.
- In a whole answer of Chat Completions, an `error` object at the top, or else the first one in a choice, is the `error` of the response, beside what the choices hold. It comes before the one that a cut finish reason of any choice gives. It also stays where unknown fields stay, at the top or with its choice.
- A body that holds only an error is a response without choices, in all three APIs: `{ error }` without `choices`, Anthropic's envelope, and a response of Responses with an `error` and without `output`.
- A stream of Responses can begin with `response.failed`. It gives `usage` where it has one, `error`, and `end`, and before them a `start` only where its response names a `model`. The one on OpenRouter's page on errors names none, and no writer begins a stream without one, so that `AI_UNMAPPED` at `start.model` would take the place of the vendor's error. The response's other fields, its `id` among them, then stay with the `end`. After an `error`, only an event that closes the stream is read.
- In the error bodies of OpenAI's APIs, a whole number from 400 to 599 in `code` is the `status` where no other is known. It stays among the extension fields, since the form's `code` is a string. The status 524 gives an error without a type the type `timeout`, 529 `overloaded`, and every other one from 500 on that had none, `server`.

**Written** for Chat Completions, a response's `error` is where its vendor had put it, as long as the response, or one of its choices, still holds that report. Otherwise, as after `dropExtensions()` or for an error of another API, it is an unmapped field, which fails, as before: a client would take the answer for a whole one. An answer without choices that holds only its vendor's error needs no `model`, for Chat Completions and for Responses. The writer of Messages fails for each error, its own envelope included, as before.

**Split into events,** a response's error is in its `error` event only: `chatEvents()` leaves the vendor's report out of `start`, and gives no `finish` for a choice that the vendor cut, or that holds the report. So who reads the written stream finds the parts, and then the vendor's error. A response that holds only an error, and names no `model`, gives no `start`, for the reason above, so its other fields, such as its `id`, are left out. So are those of a choice without its `finish`.

**Sent,** `sendChat()`, and with it `complete` of `ai-chat/v1`, fails with `AI_VENDOR` for each answer of status 200 that holds an error, in all three APIs, also beside a part of the answer. So a caller, such as the guide's gateway, which answers with `writeError()`, handles an error of the vendor in one place, and a cut answer never passes for a whole one. The functions that read a body give both, and a stream has what came before its error.

**An agent** takes the `error` of an answer for a failed model call, as before, and tries again after one of the types `rate_limit`, `overloaded`, `server`, and `timeout`, which its `retry` events show.

**Not mapped:**

- OpenRouter's own names of errors, `error_type`, stay extension fields. So an error whose `code` says less, such as an authentication that failed behind `server_error` in a stream of Responses, has the type of its code.
- So does an error in a field of a vendor's own, such as Groq's `x_groq.error` and MiniMax's `base_resp`. Such an answer can still pass for a whole one, and the reference says so.

### Finish reasons of other vendors

- `error`, `network_error`, `insufficient_system_resource`, `aborted`, `abort`, and `server_interrupted` say that the vendor cut the answer. Where the answer holds no other error, each gives one of the type `server`, with the reason as its `code`, and the message `the vendor cut the answer, with the finish_reason "<reason>"`. A stream gives what else the chunk brought, then the `error` event in place of the choice's `part_end`s and its `finish`, and nothing more but the `end` of `[DONE]`. So an answer with several choices fails as a whole when one of them was cut.
- `model_length` and `model_context_window_exceeded` are the stop reason `context_limit`, `sensitive` is `content_filter`, and `eos` is `end`.
- `stop` in a choice that holds function or custom calls, as `tool_call` parts of the form, is the stop reason `tool_calls`. A client of Messages would otherwise get `end_turn` beside `tool_use` blocks, and many run tools only for `tool_use`.
- A reason that the writer would write with another word stays beside the stop reason, as the extension field `finish_reason`, with which the writer writes it, as it is for `function_call`. So the `stop` beside calls goes back as it came.
- Every other reason stays unknown, as before: an extension field, which an agent takes for the end of the answer.

### Closing marks

- `data: [DONE]` in a stream of Responses or of Messages gives no event, wherever it comes. The end of a stream still fails with `AI_INVALID` when `response.completed`, or `message_stop`, didn't come before. For Messages this is a precaution: no recorded stream had the mark.

### Fields that set nothing

- An extension field of another API whose value is `null` is left out by default, also one that fails by default with a value, such as Messages' `container`: it says that nothing is set, so an answer or a request without it means the same. So is `background: false` of Responses.
- This holds for all writers of `racku/ai`, whose failing fields are those of the chat APIs and, of the decision APIs, `assets` and `mode`. A fallback is still asked about each, with the default `drop`.
- Every other value fails as before, also an empty list, such as `mcp_servers: []`, which no recorded answer held. So it does in an answer written for Messages, whole or streamed, where the code left such fields out, against [What fails without a fallback](261128_013446-ai-chat-formats.md#what-fails-without-a-fallback).

### OpenRouter's Decisions API

- The version prefix of `openrouter.decisions` is `/v1`. The bodies stay.

### Documentation

- [AI formats](../../docs/reference/ai.md), the reference: the four places of the reasoning, what goes back of it, the lists, the calls, the errors inside answers, those that aren't read, the finish reasons, the marks, the failures of `sendChat()`, what fails without a fallback, the fields that set nothing, the normalizations, and the prefix, whose API is no longer in alpha.
- [Limits](../../docs/reference/limits.md): the bound of a reader.
- [Error codes](../../docs/reference/errors.md#codes-of-rackuai), and in the guide, [Vendors](../../docs/guides/ai.md#vendors): that `AI_VENDOR` also covers an answer of status 200 that holds an error.
- The guide to `racku/ai`:
  - In [Trust](../../docs/guides/ai.md#trust): `dropExtensions()` also takes a client's `extra_content` and `reasoning_details` away. A gateway whose clients call tools through a vendor that needs them keeps them with `keep`, by their names, with the code for it.
  - In [Vendors](../../docs/guides/ai.md#vendors): a vendor that knows only `max_tokens`, as DeepSeek and Z.ai document it, gets it from the setting's `body`, `{ max_tokens: 1024 }`, with requests that leave `maxOutputTokens` out, since the writer writes `max_completion_tokens`.
  - In [Conversations](../../docs/guides/ai.md#conversations): a model's reasoning, and the signatures of its calls, belong to the model that wrote them. When a conversation goes on at another vendor of the same API, or with another model there, the app rewrites the messages that it keeps, once, between two turns: without their reasoning parts, without the extension fields of their calls, and, for DeepSeek, with an empty reasoning part in each assistant message, also when the conversation comes from another API. With the code for it. A hook such as `beforeModel` is the wrong place, since it runs before every model call, and would take away the reasoning of the new model too.

### Tests

- **Shapes** of the pages and the recordings that [Evidence](#evidence) names, with texts of our own, in a test file of their own, `test/ai-chat-vendors.test.ts`. For each of the four places of the reasoning: a whole answer, a stream in its vendor's chunks, the closing chunk that comes twice included, and the request that sends it back.
- **Each goes round:** read and written, collected from a stream and written, split into events by `chatEvents()` and written, and converted to the two other APIs, where the reasoning is left out and the rest stays.
- **The rules one by one:** joining the pieces of a list, with the fields that an item lacks, and in random sequences against the rule of OpenRouter's SDK; a client that takes a chunk's text as that SDK does, and shows it once through a gateway and from `chatEvents()`; an empty string and an empty list, through a gateway too; two strings; unsigned items, those without a `format` included, with a fallback that keeps them; a part without its list; several parts; a list with a chunk of an unknown type; calls without an `index`, two of them in parallel, one in fragments, and a fragment that comes first; the fields of a later delta; and the bounds.
- **Agents,** streamed and not, over fake vendors that refuse as the real ones do: DeepSeek without `reasoning_content`; Claude behind OpenRouter with anything but its signed list; Mistral without its chunk; Gemini without the signature of the first call; a gateway's Messages without a `signature`; and a gateway's Responses with `[DONE]`.
- **Each error:** as the first event, also without a `model`, through `convertChatStream` to each API; in the middle, at the top and in a choice; before further chunks; in whole answers of the three APIs, and split into events; in the second choice, after a first one that was cut; each finish reason, `stop` beside calls included; an agent that tries again after a cut answer, and one that fails with the vendor's error in the end; and `sendChat()`'s `AI_VENDOR`.
- **`[DONE]`** before and after the end of a stream of Responses and of Messages, and through `convertChatStream`.
- **Fields that set nothing:** answers and streams with `container: null` and `background: false` convert to each API without a fallback, and with a value, or `mcp_servers: []`, they fail as before.
- **The guide's code,** as the guide has it: the rewritten conversation, at a fake DeepSeek.
- **A live run** at OpenRouter with free models, as on 2026-12-28, before the version is tagged, with the code as it goes out: streams of Responses, an agent on each API, and the reasoning sent back. It is no test of the suite, which calls no service.

Three existing tests change with what they hold: the fixture of an Anthropic stream, whose thinking block began without the `"signature": ""` that Anthropic's page has, and the two that name the prefix `/alpha`.

### What this comes first over

- In [Chat formats](261128_013446-ai-chat-formats.md):
  - [The form](261128_013446-ai-chat-formats.md#the-form): that a reasoning part "names the API whose signature or encrypted content it carries", since the part of Chat Completions needn't carry either; and that it "goes back to that API exactly as it came", since a list goes back without the text beside it and without its unsigned items, and a part whose list is gone not at all.
  - [Stream events](261128_013446-ai-chat-formats.md#stream-events): that `part_end` has the whole part "when the API repeats it", since a list in pieces isn't repeated, but joined; and that an event without an equivalent "becomes a vendor item", since `[DONE]` in Responses and Messages gives none.
  - [Fields that an API requires](261128_013446-ai-chat-formats.md#fields-that-an-api-requires): that a response needs a `model`, for one of Chat Completions or Responses that holds only its vendor's error.
  - [OpenAI Chat Completions](261128_013446-ai-chat-formats.md#openai-chat-completions): that the other fields of an answer, and of a request's assistant message, are extensions, the reasoning among them; that "the first chunk is `start`", which one with an error needn't be; that the writer joins a choice's text parts into its `content`, which can now be a list; that a part begins on the "first non-empty value", which holds for reasoning no more; "a chunk of `error` is `error`", which the code had only without `choices`; that `image_url`, `input_audio`, and `file` are an image, audio, and file part, which they no longer are in an assistant message; that "each index of `tool_calls`" begins a part, since a call without one does too; that `finish_reason` "closes the choice's open parts and is `finish`", which those that are errors aren't; and that a chunk's other fields go with "the first event the chunk yields", since those of a list of reasoning, of a call, and of a chunk in `content` go with an event of their own.
  - [OpenAI Responses](261128_013446-ai-chat-formats.md#openai-responses): that `response.failed` is `error` and `end`. As a stream's first event it also gives `usage`, and `start` where its response names a model.
  - [Stop reasons](261128_013446-ai-chat-formats.md#stop-reasons): the table gains four words of other vendors, and six that are errors; and `stop` beside calls is `tool_calls`.
  - [What fails without a fallback](261128_013446-ai-chat-formats.md#what-fails-without-a-fallback): "a response's `error`, for Anthropic and Chat Completions", for an error that Chat Completions reported itself; and the extension fields that it names, where their value sets nothing. Of what drops, the unsigned items of a list, and a part whose list is gone, are new.
  - [Normalizations](261128_013446-ai-chat-formats.md#normalizations), a closed list:
    - It gains: a request without the text beside a list, without unsigned items, and without a part whose list is gone; `reasoning` for a text that came as `reasoning_content` beside a list; several texts of a `thinking` chunk as one; a stream's calls with an `index` that they came without; the finish reason of a cut stream as an error; an empty `signature` in a thinking block that had none; an error in the choice of a stream's chunk also at the top of that chunk; and no `[DONE]` in Responses and Messages.
    - A response of Chat Completions holds its text parts joined into one `content` no more where that is a list. And in the Implementation there, a thinking block no longer begins without `signature` in Anthropic's streams.
  - [Bounds](261128_013446-ai-chat-formats.md#bounds): the reader of Chat Completions gains one.
  - [Tests](261128_013446-ai-chat-formats.md#tests): that `collectChat()` of `chatEvents(response)` gives the response back. A failed one comes back without its vendor's report.
- In [AI formats](261128_012949-ai-api-formats.md):
  - [The intermediate forms](261128_012949-ai-api-formats.md#the-intermediate-forms): that a field is common when two APIs have it, since `field` belongs to one; and that extension fields are those "that have no common field", which a writer writes, since an error's report stays there beside the form's `error`, and unsigned items aren't written.
  - [The chat connector](261128_012949-ai-api-formats.md#the-chat-connector): that a provider whose vendor answers with an error throws `AI_VENDOR` holds, and now covers an answer of status 200.
- In [Vendors](261203_231022-ai-vendors.md#failures), the failures gain that answer.
- In [Endpoints](261203_194801-ai-endpoints.md#version-prefixes-in-the-descriptions-of-requests), the row `/alpha` of the prefixes.
- In [Decision formats](261128_064409-ai-decision-formats.md): the base URL of `openrouter.decisions`, and that it is in alpha ([APIs and functions](261128_064409-ai-decision-formats.md#apis-and-functions)); and that `assets` and `mode` fail for other APIs, where they are `null` ([What fails without a fallback](261128_064409-ai-decision-formats.md#what-fails-without-a-fallback)).

## Alternatives

- **Have the agent loop carry an answer's extension fields into the message that it sends back.** No change to the form. But the reasoning would stay hidden from an app that shows it, a stream's pieces would have to be joined all the same, and every other user of the forms, such as an app that keeps its own conversation, would have to know which fields to carry.
- **Keep the vendor's whole message beside the parts, and send that back.** It would cover fields that no one knows yet. But each answer would lie in a conversation twice, a hook that changes a message would change only one of the two, and a conversation that moves to another API would hold vendor items, which fail there.
- **One reasoning part for each item of `reasoning_details`.** Their texts, signatures, and summaries would be mapped. But OpenRouter wants the list back unmodified, the items hold `id`, `format`, and `index` of their own, and the same text is in `reasoning`.
- **Send the text beside the list,** each into its field, as draft 1 had it, and as OpenRouter's SDK does where the list isn't empty. But a text whose list is gone would then go alone, and a gateway's `dropExtensions()`, a store, or a cut answer leaves such a part. Claude behind OpenRouter refuses it. Leaving the text out only then would be one more rule, for a text that says nothing more than the list.
- **Send unsigned items as they are.** The list would go back unmodified. But an answer that was cut inside its thinking has no signature yet, and Gemini's texts never have one, so a conversation with one would fail at every further turn.
- **Send an unsigned item that names no `format`,** as draft 2 did, since every recorded item names one. But the field is deprecated, and once it goes, a conversation with Gemini behind OpenRouter would be refused at every turn. The rule loses the unsigned text of another model, as OpenRouter's SDK does.
- **Always write `reasoning_content`.** No `field`. But vLLM renamed the field to `reasoning`, and Groq, Cerebras, and OpenRouter answer with `reasoning`. Whether a vendor reads the other name, or refuses it, most of them don't say.
- **Name the field in the vendor's setting,** or have a switch there that sends no reasoning back. One more option that every user would have to find, for what the vendor's own answer tells. An app that wants none sent back leaves the parts out in `beforeModel`.
- **Mistral's `thinking` chunk as a vendor part.** Less code. But a conversation with one would fail at every other API, where reasoning is left out, and an app would find no reasoning in it. In a stream, its pieces would be separate vendor events, so that an agent, which streams, would lose it.
- **Join `reasoning_details` by `index` and `type`,** the Agent's first thought. OpenRouter's SDK rules it out, for the reason in [Evidence](#evidence).
- **Only pass a stream's `reasoning_details` through, and don't join them.** The agent loop would then lose them, and with them the signatures of models such as Claude behind OpenRouter.
- **Refuse calls without an `index`,** as before. `openai/openai-agents-js` closed its issue #2116 as not planned on 2026-12-05, since a fragment with neither an `id` nor an `index` can't be placed for sure. But Gemini's own endpoint sends every call so, whole. A fragment that lands in the wrong call gives an input that isn't JSON, which an agent reports to its model.
- **Give `{ choices, error }` from `sendChat()` for an answer that was cut, and fail only where it holds nothing but an error.** The partial text would be at hand. But each caller would have to look for the error, and one that doesn't would take a cut answer for a whole one. An app that wants what came before an error streams.
- **Leave the vendors' own finish reasons unknown,** and say in the guide which ones to look for. An agent would still take an answer that DeepSeek cut for the model's last word.
- **Read `[DONE]` as the end of a stream of Responses or of Messages.** A stream that a gateway cut, and then closed, would pass for a whole one.
- **Begin a stream whose first event is an error with a `start` that has no `model`,** and let the writers leave the `model` out of it. No rule for `start`. But each of the three APIs has a `model` in its first event, so a client could stumble there, before it sees the error.
- **Read the errors in the fields of Groq's and MiniMax's own.** Two more shapes that only one vendor has each, one of them a string without a code, for vendors that also answer with statuses and finish reasons. A later decision can add them, once a case shows the need.
- **Leave fields that set nothing to a fallback,** as before. But then no answer of Messages from OpenRouter converts by default, and a fallback that leaves out everything, which is what a caller writes who meets that error, also hides what does matter.
- **Leave the reasoning out of requests without `tools`,** which DeepSeek ignores there. Other vendors want it in every request, and a request that repeats its earlier ones to the letter also stays in a vendor's prompt cache.
- **Leave out a vendor's reasoning when the client's `use()` changes the vendor.** The conversation is the app's or the agent's, not the client's, and a part doesn't say which vendor wrote it.

## Impact

- **Agents** work over several steps at the vendors above, and at gateways, with streams, their default, and without. An agent sends back an answer's parts, not its message's other fields, so Gemini's signature of a text without a call stays behind, which Google recommends sending and doesn't require.
- **A conversation's size** grows by the reasoning of Chat Completions, as it did by that of the other two APIs, and at OpenRouter by the text and the list. It counts towards `maxStateBytes` of an agent, and the vendor counts what goes back as input.
- **A conversation that changes its vendor within Chat Completions, or its model there,** can be refused for the reasoning of the first one, where it was silently left out before. The guide says what to do.
- **A hook that rewrites reasoning,** such as one that takes names out of it, finds the text a second time in the part's list. It has to leave the whole part out.
- **A gateway that applies `dropExtensions()`** to its clients' requests takes their `reasoning_details` and `extra_content` away, as before. The guide shows how to keep them. The text in `reasoning_content` or `reasoning` goes on, as a client's assistant messages do, where it was taken away before.
- **A consumer of the forms** finds reasoning parts in answers of Chat Completions, first in the content, and vendor parts for chunks that no one knows. `extensions["openai.chat"].message` of a choice no longer holds the reasoning. A vendor that sends an empty string, or an empty list, with every answer gives an empty reasoning part with each. A gateway that converts an answer with an unknown chunk, or a request with an image in an assistant message, to another API fails with `AI_UNMAPPED`, as for the vendor parts of the other APIs, where the chunk was left out, and the image refused by the vendor, before.
- **An answer that calls and ends with `stop`** has the stop reason `tool_calls`, also in the form that an app reads.
- **Conversions of whole answers and streams** between the APIs need no fallback for the fields that a vendor sends without a value.
- **A caller of `sendChat()` or `complete`** gets `AI_VENDOR` for an answer that a vendor cut or failed, where it got the part that came, or `AI_INVALID`.
- `ChatReasoningPart` and its schema gain one optional field. No new function, option, or code.
- Fields of other names in which a vendor has its reasoning stay extension fields, and an agent doesn't send them back.
- Not checked live: DeepSeek, Kimi, Z.ai, MiniMax, Mistral, Gemini, Claude behind OpenRouter, and the others of the table, for which the Agent has no key, or none for a model that costs; errors inside answers, which can't be brought about; and images in requests, since the free models that take them were limited, or gave no answer. An open issue of OpenRouter's SDK, #501, says that DeepSeek V4 behind OpenRouter refuses the list with `reasoning`, and wants `reasoning_content`. OpenRouter hasn't confirmed it, and its documentation says otherwise. An app that meets it puts parts with the text alone, `{ type: "reasoning", api: "openai.chat", text }`, in their place, in `beforeModel`.

## Decision process

- **Start:** on 2026-12-27 the user gave the Agent a key of OpenRouter's: "这是我在OpenRouter上建立的测试Key, 你可以用这个key调用免费模型(先确认)来测试" ("this is a test key that I made at OpenRouter; you can use it to call free models, which you confirm first, for tests"). The run found the first three defects of [Background](#background), and reading why led to the others. On 2026-12-10 the user had asked that known defects be fixed: "还有未修复的缺陷也需要修复" ("the defects not fixed yet need fixing too").
- **Read:** the pages, the sources, and the recordings that [Evidence](#evidence) names; [Chat formats](261128_013446-ai-chat-formats.md), [AI formats](261128_012949-ai-api-formats.md), [Endpoints](261203_194801-ai-endpoints.md), [Vendors](261203_231022-ai-vendors.md), and [The agent loop](261128_071210-ai-agent-loop.md); and in `src/ai/`, the three chat modules, the collector, the agent loop, the request functions, and the decision modules' prefixes.
- **Measured and probed:** what [Evidence](#evidence) has.
- **What the Agent weighed before the draft:** its first design joined `reasoning_details` by `type` and `index`, left empty lists aside, kept Mistral's chunks as vendor data, and didn't know of the fields of tool calls. OpenRouter's SDK, Mistral's page, and Gemini's changed all four.
- **Draft 1,** by the Agent (Claude Opus 5.6), on 2026-12-27.
- **Round 1,** on 2026-12-27, by a fresh agent on Claude Opus 5.6, the drafter's model, which got draft 1 with its record, the saved pages, the recordings, the linked decisions, and the code, and not the Agent's conclusions. It read further sources, probed the code at `b054bca` and `4acee9c`, and built the reading and writing of the reasoning into a copy of its own. Its verdict: the design is sound, and the draft isn't ready; not to Fable, as long as the text and the list of OpenRouter's reasoning stay together, since no security rule changes, and `racku/ai` is in no release. Its fifteen findings, of which it held 1 to 9 blocking:
  1. (blocking) A part whose text went back without its signed list makes a request that Claude behind OpenRouter refuses. So do unsigned items, and a change of the model. → `reasoning_details` is a value of `field`, only the list goes back, unsigned items of the two formats stay out, and so does a part whose list is gone. A change of the model is in Impact and the guide.
  2. (blocking) An agent that streams from Gemini's own endpoint fails at its first call, which has no `index`. → [The calls of a stream](#the-calls-of-a-stream), as the finding proposed it, from recordings that the Agent looked up.
  3. (blocking) A collected stream lost its reasoning as it was written, to the closing chunk's `reasoning: null`. → The three fields of a delta stay out of what the choice keeps.
  4. (blocking) Whole answers with an error were decided for the reader alone. The writer failed for them, `sendChat()` answered with them, and the other two APIs refused their bodies. → [Errors inside answers](#errors-inside-answers) has the three. The finding would have `sendChat()` answer with an error that comes beside a part of the answer; it fails for that one too, for the reason in [Alternatives](#alternatives).
  5. (blocking) An answer that only `finish_reason` says was cut still passed for a whole one. → [Finish reasons of other vendors](#finish-reasons-of-other-vendors), as the finding proposed them.
  6. (blocking) Seven statements contradicted their sources, or said more: that streams of Messages end with `[DONE]`; that OpenRouter's SDK once joined by `index`; that other readers hold 64 MiB; the number of requests; that each chunk has both fields; where a quote is from; and the types of the list's items. → Each is corrected.
  7. (blocking) What the stream writer writes for a reasoning part wasn't decided, and an empty one was lost. → "Writing a stream" says it, and `thinking` chunks stay apart.
  8. (blocking) The advice for a change of the vendor would fail at DeepSeek, and take the new model's reasoning away. → The app rewrites its messages once, in [Conversations](../../docs/guides/ai.md#conversations).
  9. (blocking) Departures from seven places of accepted decisions weren't named. → [What this comes first over](#what-this-comes-first-over) names them.
  10. The statuses 524 and 529 had no type, nor had others from 500 on. → They have.
  11. Where the fields of a call's later deltas go, and what a collected call has of them, was open. → [The calls of a stream](#the-calls-of-a-stream) says both.
  12. After the commit `d2142d5`, a failed response gives its usage before the error. → The text follows it.
  13. Two implementers would build some points differently: which vendor parts are calls, where the second string goes, whether `field` is open, whose the bound is and what `collectChat()` counts, and for Mistral, `signature: null`, two `thinking` chunks in a row, and a text after another chunk. → Each is decided.
  14. Impact and Documentation left out seven points, and two claims had no source. → They have the points, and the claims are gone.
  15. Three alternatives, the entry on open questions, and the SDK's commit were missing. → They are there.
- **Draft 2,** by the Agent, on 2026-12-27, with a prototype and its tests.
- **Round 2,** on 2026-12-27, by another fresh agent on Claude Opus 5.6, which got draft 2 with its record, the report of round 1, the sources, the recordings, and the prototype, and not the Agent's conclusions. It probed the prototype, fuzzed the joining of pieces against the rule of OpenRouter's SDK, and tried each change of a rule that it proposed, as a patch with 15 tests, 14 of which fail on the prototype. Its verdict: acceptable once its findings 1 to 7 are made, with a third round for 1 to 5, which change rules; not to Fable, since no security rule changes, `racku/ai` is in no release, and the tradeoffs are clear. Its fifteen findings, of which it held 1 to 7 blocking. The Agent checked each against its source, and made each:
  1. (blocking) Behind a gateway, a client that reads a chunk as OpenRouter's SDK does showed the start of the reasoning twice, and from `chatEvents()` all of it. → The pieces stay in the chunk that has their text.
  2. (blocking) An error that comes first, or alone, was replaced by racku's own, for a `start` without a `model`. → Such a stream gives no `start`.
  3. (blocking) An `error` in the choice of a stream's chunk was lost, or took the answer for a whole one; and `chatEvents()` of a failed answer lost its content, or the vendor's message. → Both are decided. The Agent found the shape in OpenRouter's overview.
  4. (blocking) An unsigned item without a `format` went back, though the field is deprecated. → It stays out.
  5. (blocking) Where a joined piece's other fields go wasn't decided, and a signature could be lost to an empty string. → The item takes what it lacks.
  6. (blocking) [What this comes first over](#what-this-comes-first-over) left out departures from eight places. → It names them.
  7. (blocking) Three statements contradicted their sources: the number of recorded requests, that each stream comes back as it came, and that a part of Chat Completions can carry no signature. → Each is corrected.
  8. With several choices, the prototype reported the first one's cut before the second one's error. → The text says which comes first, and the code follows it.
  9. An answer that holds only an error couldn't be written back for its missing `model`. → It needs none.
  10. The guide's change of the vendor left out a conversation that comes from another API. → It names it.
  11. Two points were open: whether the rule for lists holds for a request's assistant messages, and what a collected part has of a chunk's unknown fields. → Both are decided.
  12. Some cuts still passed for whole answers: `abort`, `server_interrupted`, and the errors in Groq's and MiniMax's own fields. → The two words are errors, `eos` is the end, and the text names the fields that stay unread.
  13. `stop` beside Gemini's calls converted to `end_turn` beside `tool_use`. → It is `tool_calls`. The Agent found that OpenAI's own API does the same for a forced call.
  14. A fallback's `{ replace }` by a part of Chat Completions was ignored in silence. → It has a place.
  15. Documentation left out two places that speak of `AI_VENDOR`, and three changes of the prototype's code went unnoticed by its tests. → Both are there.
- **Draft 3,** by the Agent, on 2026-12-28, with these changes, and with [Fields that set nothing](#fields-that-set-nothing), which the Agent found by converting the recordings without a fallback. The prototype follows it, and ran live that day.
- **Round 3,** on 2026-12-28, by a third fresh agent on Claude Opus 5.6, which got draft 3 with its record, the reports of rounds 1 and 2, to be read after it had a view of its own, the sources, the recordings, and the prototype, and not the Agent's conclusions. It probed the prototype with 240,000 random streams, sent through a gateway, collected, and sent back, 80,000 whole answers, many with errors, and 5,289 streams cut at random bytes. Its verdict: accept once the findings are resolved; none needs a change of a rule, and with the words that it gives no further round is needed; not to Fable, since no security rule changes, `racku/ai` is in no release, and the tradeoffs are clear. Its five findings, of which it held 1 and 2 blocking. The Agent checked each against its source, and made each, the text in the finding's words:
  1. (blocking) That each recorded answer of Gemini's that calls ends with `stop` contradicts the recordings: the whole one ends with `tool_calls`. → Corrected.
  2. (blocking) That OpenRouter's `response.failed` names no `model` contradicts its OpenAPI document, which requires one. Only the example on its page on errors has none. → Corrected in two places. The rule covers both shapes, which the reviewer ran.
  3. [What this comes first over](#what-this-comes-first-over) lacked three points: the `start` that a chunk with an error needn't give, the reasoning in a request's assistant messages, and the error of a choice that the writer also puts at the top of its chunk. → It has them.
  4. The prototype differed from the text in two places, where the text is right: a first chunk that names a `model`, and holds only its choice's error, went on without its other fields; and an `index` of `null` stayed among a call's unknown fields. → The code follows the text, with a test of each.
  5. The entry on round 2 counted six places in its finding 6, which lists eight. → Corrected.
- **After round 3,** on 2026-12-28, by the Agent, in words and code only. `stop` beside calls names the parts that count, as the prototype had them: a call without an `id` is a vendor part. The reviewer had found, outside this decision, that an error in a stream's own `error` event of Responses has no type, where the same one in `response.failed` has that of its code, so that an agent doesn't try again. [Errors inside answers](#errors-inside-answers) says that an error in a stream of Responses has the type of its code, so the code now gives it one in both, with a test.
- **Open questions:** there is none.
- **Not checked:** the vendors that [Impact](#impact) names as not checked live, and images in requests. The conversions, the agents, and the errors of those vendors rest on their documentation, their SDKs, and recorded answers. A few of the pages that the text quotes weren't saved for the third reviewer; the Agent read these again on 2026-12-28, and they stand as quoted.
- **Accepted by the Agent** (Claude Opus 5.6), on 2026-12-28, under [Agents accept decisions on their own](261210_204253-agents-accept-decisions.md). It was drafted in the user's sessions, and nothing in it is left for the user. The grounds: without it, an agent fails at its second step at DeepSeek, at Gemini, and on the Messages API of a gateway, and takes an answer that a vendor cut for the model's last word; what goes back to a vendor is what that vendor sent, in the place where it sent it; three reviews, the last of which asked for no change of a rule, held the rules against the vendors' pages and recorded answers; and `racku/ai` is in no released version, so no promise breaks.
- **The last live run,** added by the Agent on 2026-12-28, which [Tests](#tests) asks for before the version is tagged, with the code of 05ea724, as it goes out. At OpenRouter, an agent with two calls at once finished in two steps on each of the three APIs, streamed, with `nvidia/nemotron-3.5-super-vl:free`. Its second request had the model's reasoning from the first step: as `reasoning_details` for Chat Completions, an item for Responses, and a `thinking` block for Messages. Images in requests, which [Not checked](#decision-process) names, are checked since: `particle-ai/particle-1:free` named the color of a PNG on each of the three APIs. Before it did, four free models that take images, it among them, refused for ten minutes, with 429 and 503, which `racku/ai` gave as `AI_VENDOR` with an error of the type `rate_limit` or `overloaded`. The key spent nothing, and the Agent has deleted its copies of it.

## Implementation

- Built on 2026-12-28, in one commit with the repair of what the chat writers do with a fallback's answers, since both change the same code. [AI formats](261128_012949-ai-api-formats.md#implementation) has a note on the fallbacks.
- **Reasoning:** `ChatReasoningPart` in `src/ai/chat/form.ts` has `field`. In `src/ai/chat/openai-chat.ts`, `readReasoning()` reads that of a message, and `readAnswerPart()` a chunk of its `content`. `Writer.assistant()` writes both, and `isUnsigned()` tells which items stay out. In a stream, `StreamReader.reasoning()` and `list()` read a delta's, `joinDetails()` joins the pieces of a list, and `close()` gives the whole part.
- **Calls of a stream:** `StreamReader.call()`, with `extendChoice()` and `mergeChoice()` for the fields of a later delta.
- **Errors and finish reasons:** `CUT`, `cutError()`, `readStop()`, and `reportsFailure()` in `openai-chat.ts`; `readOpenAiError()` in `openai-errors.ts`, for a status in `code`; `addType()` in `openai-responses.ts`, for the type of a code; `chatEvents()` in `index.ts`; and `sendChat()` in `src/ai/vendors.ts`.
- **Closing marks:** `isDone()` in `src/ai/chat/shared.ts`.
- **Fields that set nothing:** `Output` in `src/ai/common.ts`, for `null` in every writer, and `FOREIGN_FAILS` in `src/ai/chat/shared.ts`, for `background: false`.
- **Tests:** `test/ai-chat-vendors.test.ts`, whose agents run at fake vendors that refuse what the real ones refuse. `test/fixtures/ai/guide.ts` takes the guide's code out of the guide, so that the tests run it as it stands there. Of the 72 tests, 65 fail with the code before, and the other seven hold what stays: that reasoning in the fields of a message goes to no other API, that a stream which `[DONE]` closes converts to its end, that Groq's and MiniMax's own fields give no error, and the guide's code for a gateway and for a hook. 122 changes of the code, one at a time, each fail at least one of the chat's tests.
- **Changed tests:** the fixture of an Anthropic stream in `test/fixtures/ai/chat.ts`, whose thinking block now begins with `"signature": ""`, and those of OpenRouter's Decisions API in `test/fixtures/ai/decision.ts`, with the prefix `/v1`, as [Tests](#tests) says.
