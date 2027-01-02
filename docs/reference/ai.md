# AI formats

What maps to what in `racku/ai`, API by API: the common fields of each form and the vendor fields they come from, what has no equivalent and what happens to it by default, and how values come back changed after a round trip. [AI formats](../guides/ai.md) explains how to use them; [API](api.md#rackuai) lists the exports.

Every field that a reader doesn't map stays in the form's `extensions`, under the API's id and in the vendor's shape, and goes back to that API unchanged. An item of a list that a reader can't map becomes a vendor item, `{ type: "vendor", api, value }`.

## Endpoints

Every request of `racku/ai` goes to its vendor, or to a gateway that serves the vendor's format, through `toRequest(endpoint, http, init?)`. The writers of generation and decisions, their polls and cancels, and `chatHttp(api, body)` for chat give descriptions that carry their API's version prefix apart from the path. A vendor's setting holds an endpoint's fields, as [Vendors](#vendors) says.

- An endpoint is a URL, or `{ url, versionPrefix?, direct? }`; `AiEndpointSchema` checks one, such as in a device's configuration. An endpoint with other fields, or with fields of other types, fails with `AI_INVALID`.
  - `versionPrefix`, `true` by default: whether the URL gets the description's prefix before its path. It matters only for a description with a prefix.
  - `direct`, `false` by default: whether `url` is the request's whole URL. `toRequest` then appends neither the prefix nor the path, and `versionPrefix` doesn't matter; the parameters of the path's query still join the URL's. A direct endpoint suits an API whose requests go to one path; polls, cancels, and edits go to paths of their own.
- The URL is an absolute `http` or `https` URL without a user name, a password, or a fragment; another fails with `AI_INVALID`, whose message doesn't repeat it. Credentials go in the headers of `init`.
- `toRequest` appends the prefix and the path to the URL's path as text, after its trailing slashes, and never resolves the path against it, so a gateway's own prefix stays: `https://example/api` and `/v1` and `/chat/completions` give `https://example/api/v1/chat/completions`.
- The URL's query goes on every request, such as Azure OpenAI's `api-version`: its parameters, then the path's, which replace the URL's of the same name.
- An absolute path, which a vendor gave, is used as it is, whatever the endpoint says.
- `toRequest` doesn't guess whether a URL ends with a version: `https://api.openai.com/v1` with the default gives `/v1/v1/chat/completions`, which the vendor answers with 404, `AI_VENDOR`.

| API | URL | Prefix |
|---|---|---|
| `anthropic.messages` | `https://api.anthropic.com` | `/v1` |
| `openai.chat` | `https://api.openai.com` | `/v1` |
| `openai.responses` | `https://api.openai.com` | `/v1` |
| `openai.images` | `https://api.openai.com` | `/v1` |
| `google.images` | `https://generativelanguage.googleapis.com/v1beta`, or Vertex's | none |
| `stability.images` | `https://api.stability.ai` | `/v2beta` |
| `bfl.flux` | `https://api.bfl.ai`, or a regional host | `/v1` |
| `xai.images` | `https://api.x.ai` | `/v1` |
| `ark.images` | `https://ark.cn-beijing.volces.com/api`, or BytePlus's | `/v3` |
| `google.veo` | `https://{location}-aiplatform.googleapis.com/v1/projects/{project}/locations/{location}/publishers/google` | none |
| `runway.videos` | `https://api.dev.runwayml.com` | `/v1` |
| `kling.videos` | `https://api-singapore.klingai.com`, or Beijing's | none |
| `minimax.videos` | `https://api.minimax.io` | `/v2` |
| `luma.generations` | `https://agents.lumalabs.ai` | `/v1` |
| `ark.videos` | as `ark.images` | `/v3` |
| `alibaba.videos` | `https://dashscope-intl.aliyuncs.com/api`, or a workspace's | `/v1` |
| `xai.videos` | `https://api.x.ai` | `/v1` |
| `typesafe.systemone` | `https://api.typesafe.ai` | `/v1` |
| `openai.decisions` | `https://api.openai.com` | `/v1` |
| `openrouter.decisions` | `https://openrouter.ai/api` | `/v1` |
| `perplexity.decisions` | `https://api.perplexity.ai` | `/v1` |
| `cloudflare.clef` | `https://api.cloudflare.com/client/v4/accounts/{account}/ai` | none |

- The URLs are those of the vendors, for the default. With `versionPrefix: false`, a URL holds the version or a gateway's own prefix instead, such as `https://api.openai.com/v1`, the base of OpenAI's SDK, or `https://example/api/v3`.
- An API without a prefix has a URL that holds its version, before a project, a location, or an account, or a version in none of its paths; `versionPrefix` doesn't change its requests.

| Endpoint | Requests go to |
|---|---|
| `https://example/api` | `https://example/api/v1/chat/completions`, `https://example/api/v1/messages` |
| `{ url: "https://example/api", versionPrefix: false }` | `https://example/api/chat/completions`, `https://example/api/messages` |
| `{ url: "https://example/api/v3", versionPrefix: false }` | `https://example/api/v3/chat/completions` |
| `{ url: "https://example/api/anthropic", versionPrefix: false }` | `https://example/api/anthropic/messages` |
| `{ url: "https://example/api/v3/chat/completions", direct: true }` | `https://example/api/v3/chat/completions` |

## Vendors

A vendor's setting, `AiVendor`, names the vendor of a request: its API, where its requests go, its key, and what every request to it adds. Callers hold their settings and pass them with each request: the request functions take them, and [the AI device](#the-ai-device) holds none.

| Field | Default | What it does |
|---|---|---|
| `api` | — | The vendor's API, such as `anthropic.messages`: its format, [the header of its key](#where-the-key-goes), and its URL. |
| `url` | the API's, as [Endpoints](#endpoints) lists it | The vendor's URL or a gateway's. `google.veo` and `cloudflare.clef` have none of their own. |
| `versionPrefix` | `true` | As an endpoint's. |
| `direct` | `false` | As an endpoint's. |
| `key` | none | The API key; without one, a request carries no credential. |
| `headers` | none | More headers on every request. |
| `body` | none | Fields merged into the body of every request. |
| `model` | none | The model of the requests that name none; a request's own stays. |

- `AiVendorSchema` checks a setting, such as in a device's configuration. A setting with other fields or fields of other types, an empty `key`, a `url` that an endpoint can't take, header names that aren't HTTP tokens or values with line breaks, a `body` that isn't a JSON object or is deeper than 64 levels, or an `api` that isn't one of `racku/ai`'s fails with `AI_INVALID`, and so does a setting whose API is of another kind than the function's or the connector's.
- The messages of `AiVendorSchema` name the field and never repeat a value, so no error repeats a key or a header, including the rack's check of a call's input.

### Where the key goes

| API | The key's header |
|---|---|
| `bfl.flux` | `x-key` |
| `google.images` | `x-goog-api-key`, as the Gemini API reads it |
| every other API | `authorization: Bearer <key>` |

- Requests of `anthropic.messages` also carry `anthropic-version`.
- A token that the client renews, such as Vertex AI's access tokens for `google.veo`, goes in `key`, and its caller renews it. `google.images` on Vertex AI takes its token in `headers`, as `authorization: Bearer <token>`, without `key`.
- A gateway that reads its key elsewhere, such as one of Anthropic's format that reads only `x-api-key`, takes it in `headers`, without `key`.

### Headers and fields that a request adds

- A request carries the setting's `headers` and `body`, and those of its call over them: the options of a request function, or of a client's call.
- Headers apply in this order, each replacing one of the same name: the description's protocol headers, such as `x-runway-version`; the setting's; the call's; `anthropic-version`; and the key's header. `content-type` and `content-length` stay those of the body.
- `anthropic-version` in the setting's or the call's headers is the version that Anthropic's writer writes for, `"2026-10-21"` or `"2023-06-01"`; another fails with `AI_INVALID`. Without it, a request is written for `"2026-10-21"`, which it carries.
- `body` merges as the API's extensions do: after the common fields, object by object and recursively, the setting's over the request's own extensions for the API, and the call's over the setting's. Stability's multipart writer puts the fields where it puts the API's extensions; polls and cancels carry no body.
- The writers' checks apply first: a field that an API requires, such as Anthropic's `maxOutputTokens`, comes from the request.

### Request functions

| Function | Answers |
|---|---|
| `sendChat(vendor, request, options?)` | a `ChatResponse`, for a request that doesn't stream |
| `streamChat(vendor, request, options?)` | a `ReadableStream` of `ChatStreamEvent`s |
| `sendGeneration(vendor, request, options?)` | the `GenerationTask` that the request starts |
| `sendGenerationPoll(vendor, task, options?)` | the task now; the task as it is for an API that answers at once |
| `sendGenerationCancel(vendor, task, options?)` | the task after a poll, the cancel, and a poll |
| `sendDecision(vendor, request, options?)` | a `DecisionResponse`, its answers in the order of the questions |

| Option | Default | What it does |
|---|---|---|
| `signal` | none | Aborts the request, and a stream; the request fails with its reason. |
| `timeout` | 600 000 ms | The most that a request waits, to the end of its answer; for a stream, for its head and then for each chunk. It takes a number of milliseconds from 1 to 2 147 483 647, and waits it whole, a fraction of a millisecond rounded up. |
| `maxBytes` | 64 MiB | The most of an answer that a function reads; a stream's events have the bound of `readSse`. |
| `headers`, `body` | none | What this request adds, over the setting's. |
| `fallback` | none | The writer's fallback. |

- A `timeout` left out, or given as `undefined` or `null`, takes its default; one out of its range, `NaN`, `Infinity`, and a string included, fails with `AI_INVALID` before anything is sent.
- `sendChat` and `streamChat` set the request's `stream`. A stream's events end with those of the reader's end. After a vendor's error event only an `end` can come, and bytes that end before the closing event fail with `AI_INVALID`.
- `sendChat` also fails for [an error inside an answer](#errors-inside-answers) of status 200, which `streamChat` gives as the `error` event.
- `sendGeneration` fails with `AI_UNMAPPED`, before it sends anything, on a request whose answer wouldn't read as a task: Seedream's with `stream: true`, its one item at the path `stream`.
- A poll's task keeps what its next poll needs where the vendor's answer lacks it: the task's id, which xAI's video polls don't repeat, and BFL's `polling_url`. So a task that `sendGenerationPoll` answered with can be polled again.
- `sendGenerationPoll` reads BFL's `503` whose body is a task as that task, which failed; every other answer of 400 or above fails, as [Failures](#failures) says.
- A cancel polls first, sends the cancel only for a task that the API can still cancel, and polls again for its answer, which a `404` makes `cancelled`. An API without a cancel, or a task that it can no longer cancel, fails with `AI_UNMAPPED`, its one item at the path `cancel`.
- `sendDecision` fails with `AI_INVALID` when the vendor's answer leaves a question without an answer, so that no answer moves onto another question. The error's message names the question's place in `questions`, and `data.questions` lists the places.
- They don't retry: a retry, or a switch to another vendor, is a bounded loop of the caller's.

### Failures

| What happens | Error |
|---|---|
| The vendor answers with 400 or above, other than BFL's `503` with a task to a poll | `AI_VENDOR`, from `readError`, with the body read as JSON or as text |
| The vendor answers `sendChat` with status 200, and with [an error inside the answer](#errors-inside-answers) | `AI_VENDOR`, with that error, also when a part of the answer came |
| The vendor can't be reached, or redirects | `AI_VENDOR` of the type `server`, whose message names the host, never the URL's path or query |
| The timeout passes | `AI_VENDOR` of the type `timeout` |
| The caller's signal aborts | the signal's reason |
| An answer beyond `maxBytes` | `AI_LIMIT` |
| An answer that isn't the API's structure | `AI_INVALID`, with its path |

### The AI device

`aiDevice(options?)` mounts the AI device, of the model `ai`, which provides `ai-chat/v1` as `chat`, `ai-generation/v1` as `generation`, and `ai-decision/v1` as `decision`. It has no configuration; `options.name` names it.

- Each call carries its setting, `{ vendor, request }`, or `{ vendor, task }` for `get` and `cancel`, and the device makes the request with the request functions and the call's signal, so that a call that its caller cancels, or whose timeout passes, aborts it. The call's timeout is the only bound of the request's time: the default of the request functions doesn't apply.
- It holds nothing between calls: no setting, no state, and no retries. A swap or a restart loses nothing.
- Items without an equivalent take their defaults there, since a call can't carry a fallback.
- A setting travels next to the request, never inside a form, so the container, an agent's state, and stores never hold a key. racku writes no call's input to a file, a log, a report, or an event, and the device's errors name fields and hosts, never a value of a key or a header.

### Clients

`chatClient(port, vendor, options?)`, `generationClient(port, vendor, options?)`, and `decisionClient(port, vendor, options?)` hold a setting for their caller, and pass it with every call through the port, a port of the AI device or of any provider of the connector.

| Client | Members |
|---|---|
| chat | `complete(request, options?)`; `stream(request, options?)`, which answers with the form's events; `use(vendor)` |
| generation | `start(request, options?)`, `get(task, options?)`, `cancel(task, options?)`, `use(vendor)` |
| decision | `decide(request, options?)`, `use(vendor)` |

- A call's options are `signal`, `timeout`, and `headers` and `body`, which the client puts into the setting that it sends. A client's calls wait 600 000 ms by default for chat and generation, and 30 000 ms for decisions, its `options.timeout`.
- The client's `timeout`, and a call's, take a number of milliseconds from 1 to 2 147 483 647. One left out, or given as `undefined` or `null`, takes its default, a call's the client's. Another value, `NaN`, `Infinity`, and a string included, fails with `AI_INVALID`, a call's before the port gets the call. A call's timeout is that of its call through the port, which the rack waits whole.
- For `complete`, and for every call of the other clients, the timeout bounds the whole answer. For `stream`, it bounds how long nothing may come, until the vendor begins to answer and then between two pieces of its answer, as the `streamTimeout` of a [stream in a call](../guides/data.md#streams) does. So an answer that keeps coming takes as long as it needs, and one that stops for longer than the timeout fails the stream with `RACK_TIMEOUT`.
- `use(vendor)` replaces the setting: a request that has started keeps the one it took, and the next request takes the new one. A client and `use()` check a setting, and fail with `AI_INVALID`.
- A chat client is a `ChatModel`, which an agent takes as its model.

## Chat

Three APIs: `anthropic.messages`, Anthropic's Messages API; `openai.chat`, OpenAI's Chat Completions; and `openai.responses`, OpenAI's Responses API. Their functions take and return bodies; `chatHttp(api, body)` describes a request with one, for `toRequest`, as [Endpoints](#endpoints) says.

### Anthropic Messages

Requests, `POST /v1/messages`:

| Anthropic | Form |
|---|---|
| `model`, `max_tokens`, `stop_sequences`, `stream` | `model`, `maxOutputTokens`, `stop`, `stream` |
| `system`, a string or text blocks | `system`, text parts |
| `messages[].role`: `user`, `assistant`, and `system` between turns | `messages[].role` |
| content as a string | one text part |
| `text`, with `citations` | a text part; `web_search_result_location` citations as `url` citations, others as vendor items |
| `image`, with a `base64`, `url`, or `file` source | an image part, with `data`, `url`, or `file` media |
| `document`, with a `base64`, `text`, `url`, or `file` source, and a `title` | a file part, with `data`, `text`, `url`, or `file` media, and `title` |
| `tool_use` | a tool call, with the JSON text of `input` |
| `tool_result`, with `is_error` | a tool result, with `error` |
| `thinking`, with `signature`; `redacted_thinking`, with `data` | a reasoning part with `text` and `signature`; with `encrypted` |
| `tools[]` without a `type`, or with `"custom"`, with `strict` | a function tool, `input_schema` as `parameters`, with `strict` |
| `tool_choice` `auto`, `any`, `tool`, `none`; `disable_parallel_tool_use` | `toolChoice` `auto`, `required`, `tool`, `none`; `parallelToolCalls: false` |
| `temperature`, `top_p`, `top_k` | `temperature`, `topP`, `topK` |
| `thinking`: `enabled` with `budget_tokens`, `adaptive`, `disabled`; `display` `summarized` or `omitted` | `reasoning.enabled` and `budgetTokens`; `reasoning.summary` `auto` or `none` |
| `output_config.effort`, `output_config.format` | `reasoning.effort`, `output.format` of type `json_schema` |
| `metadata.user_id` | `userId` |

- Other content blocks, such as server tool uses and their results, are vendor items; other tools, such as server tools, are vendor tools; other fields, such as `cache_control`, `service_tier`, `container`, `mcp_servers`, and `context_management`, are extension fields.
- The writer puts `system` and every leading message of the role `system` or `developer` into the top-level `system`, and writes later ones as messages of the role `system`.
- Values: effort `minimal` becomes `low`; effort `none` becomes `thinking: { type: "disabled" }` when `reasoning.enabled` is absent; `reasoning.enabled: true` without `budgetTokens` becomes `thinking: { type: "adaptive" }`; summaries `concise` and `detailed` become `display: "summarized"`; `toolChoice` `required` becomes `any`.
- The option `anthropicVersion` is `"2026-10-21"` by default, or `"2023-06-01"`. With `2026-10-21`, `temperature`, `topP`, and `topK` drop, a file part in an assistant message fails, and citations of a text part in a user message drop.

Responses: `id`, `model`, `content`, `stop_reason`, `stop_sequence`, and `usage` map to the response's `id`, `model`, its one choice's content, stop reason, and stop sequence, and its usage; the other fields are extension fields.

### OpenAI Chat Completions

Requests, `POST /v1/chat/completions`:

| Chat Completions | Form |
|---|---|
| `model`, `stream`, `temperature`, `top_p`, `parallel_tool_calls` | the same fields in camelCase |
| `max_completion_tokens`, or the deprecated `max_tokens` without it | `maxOutputTokens` |
| `stop`, a string or a list | `stop` |
| messages of the roles `system`, `developer`, `user`, `assistant` | messages of those roles |
| a run of messages of the role `tool`, with `tool_call_id` | a user message with their tool results |
| content as a string, or parts `text`, `image_url` with `detail`, `input_audio`, `file`, `refusal` | text, image with `detail`, audio, file, and refusal parts |
| a list as the content of an assistant message, of `text`, `refusal`, and `thinking` chunks | text, refusal, and reasoning parts |
| `reasoning_content`, `reasoning`, and `reasoning_details` of an assistant message | a reasoning part, as [A model's reasoning](#a-models-reasoning-in-chat-completions) says |
| `refusal` and `tool_calls` of an assistant message, of the types `function` and `custom` | a refusal part and tool calls, `custom` ones with `freeform: true` |
| `tools[]` of the types `function` and `custom` | function and freeform tools |
| `tool_choice` `none`, `auto`, `required`, or a named tool | `toolChoice` |
| `reasoning_effort` | `reasoning.effort`, with `reasoning.enabled` `false` for `none` and `true` for the others |
| `verbosity`, `response_format` | `output.verbosity`, `output.format` |
| `safety_identifier` | `userId` |

- Other fields, such as `n`, `seed`, `logprobs`, `logit_bias`, `modalities`, `audio`, `web_search_options`, `store`, `metadata`, `service_tier`, and `prompt_cache_key`, are extension fields. Messages of the deprecated role `function` are vendor items.
- In an assistant message, every other chunk of a list is a vendor item, an image included. So is a call of another type, or one that lacks its `id`, its name, or a string as its input. The writer puts a vendor item whose value has a string as its `id`, or an object as its `function` or `custom`, into `tool_calls`, and any other one into the list of `content`.
- The other fields of a call, such as `extra_content`, in which Gemini has its signature, are extension fields of the call's part, so they go back with it.
- The writer puts `system` into a leading message of the role `system`, and the tool results of a user message into `tool` messages, before a user message with the rest of its parts.
- `store`, `metadata`, `service_tier`, `moderation`, `prompt_cache_key`, `prompt_cache_options`, `prompt_cache_retention`, `top_logprobs`, `user`, and a part's `prompt_cache_breakpoint` carry over between the extensions of Chat Completions and Responses.

Responses: `id`, `model`, `created`, `choices[].message`, `finish_reason`, and `usage` map to the form, and `url_citation` annotations become `url` citations of the text part whose range they give. The message reads as an assistant message of a request does. The writer joins a choice's text parts into its `content`, and writes its refusal parts as its `refusal`. Where the choice holds a `thinking` chunk, or one that the form lacks, `content` is a list of all its chunks.

### A model's reasoning in Chat Completions

Vendors and gateways that serve Chat Completions give a model's reasoning in one of four places, and many of them want it back with the next request. The form has it as a reasoning part with `api: "openai.chat"`, whose `field` names the place:

| `field` | What the message holds | Such as |
|---|---|---|
| `reasoning_content`, the default | the text, in this field | DeepSeek, Kimi |
| `reasoning` | the text, in this field | Groq, Cerebras, vLLM |
| `reasoning_details` | a list, in this field, which a text in `reasoning` can repeat | OpenRouter |
| `content` | a `thinking` chunk in the list of `content` | Mistral |

The part's `text` is the text. A list stays as it came among the part's extension fields, as `extensions["openai.chat"].reasoning_details`. The signature of a `thinking` chunk is the part's `signature`.

- The part comes first in its message, and that of a `thinking` chunk at the chunk's place.
- An empty string, or an empty list, gives a part too, since a vendor can want it back. `null` gives none.
- Where a message has both texts, `reasoning_content` is the reasoning, or `reasoning` where only that one isn't empty. The other one stays an extension field of the message.
- A `thinking` chunk that holds anything but plain texts is a vendor item.

The part goes back in a request that holds it, so [an agent](#the-agent-loop) sends the reasoning of its model back by itself:

| `field` | What a request holds of it |
|---|---|
| `reasoning_content`, `reasoning` | the text, in the same field |
| `reasoning_details` | the list alone, without the text |
| `content` | the `thinking` chunk, with its signature, at its place |

These drop from a request by default:

- The unsigned texts of a list: its items of the type `reasoning.text` that have no `signature`, or an empty one, and whose `format` is `anthropic-claude-v1`, `google-gemini-v1`, `null`, or missing. The vendors behind OpenRouter refuse them. A fallback gets each as an item, at a path such as `messages[1].content[0].reasoning_details[0]`, and keeps it with `{ raw: item.value }`.
- A part whose list is gone, as `dropExtensions()` leaves it.
- `summary`, `encrypted`, and, but for a `thinking` chunk, `signature`, which have no place in Chat Completions.

A written answer, or a written stream, holds the part as it came, with the text of a list in `reasoning`. Several parts of one `field` become one text, or one list, and each `thinking` chunk stays one of its own. The other two APIs leave the part out, as each API does with the reasoning of another one.

In a stream:

- The text comes in `delta` events, as all reasoning does.
- The pieces of a list come with the text of their chunk, among the extension fields of its `delta`, as `extensions["openai.chat"].choices[0].delta.reasoning_details`. The `part_end` brings the whole part, its list joined: a piece of a text joins the text before it until that has a signature, a piece of a summary joins the summary before it, and every other item stays as it came.
- A `thinking` chunk goes on with the part of the `thinking` chunk before it, until a signature, another chunk, or a string comes.
- A reader holds at most 64 MiB of a stream's reasoning, for the `part_end`, and fails with `AI_LIMIT` beyond.

### OpenAI Responses

Requests, `POST /v1/responses`:

| Responses | Form |
|---|---|
| `model`, `stream`, `temperature`, `top_p`, `parallel_tool_calls`, `max_output_tokens` | `model`, `stream`, `temperature`, `topP`, `parallelToolCalls`, `maxOutputTokens` |
| `instructions` | `system`, one text part |
| `input` as a string | one user message |
| a message item of any role, with `input_text`, `input_image` with `detail`, `input_file`, `output_text` with `annotations`, and `refusal` content | a message with text, image, file, and refusal parts |
| `function_call` and `custom_tool_call` items | tool calls in an assistant message, by `call_id` |
| `function_call_output` and `custom_tool_call_output` items | tool results in a user message, by `call_id` |
| `reasoning` items, with `summary`, `content`, and `encrypted_content` | reasoning parts with `summary`, `text`, and `encrypted` |
| `tools[]` of the types `function` and `custom` | function and freeform tools |
| `tool_choice` | `toolChoice` |
| `reasoning.effort`, `reasoning.summary` | `reasoning.effort`, `reasoning.summary` |
| `text.format`, `text.verbosity` | `output.format`, `output.verbosity` |
| `safety_identifier` | `userId` |

- Items of other types, such as hosted tool calls and `item_reference`, are vendor items; tools of other types, such as `web_search` and `mcp`, are vendor tools; other fields, such as `include`, `store`, `background`, `previous_response_id`, and `conversation`, are extension fields.
- The `type`, `id`, and `status` of items are extensions of their parts. The writer writes consecutive text and refusal parts of an assistant message as one message item while they carry the same item id, or none.
- The writer writes `system` as `instructions`, joining several text parts with blank lines, and an image without `detail` with `detail: "auto"`.
- The writer writes a tool result as a `custom_tool_call_output` when the last call with its id before it is a `custom_tool_call`, and as a `function_call_output` otherwise, unless the part kept a `type` of its own.

Responses: `id`, `model`, `created_at`, `output`, `usage`, and `error` map to the form, with the stop reason from `status`, `incomplete_details.reason`, and the calls in `output`.

### Streams of the chat APIs

`readChatStream(api)` and `writeChatStream(api)` turn each API's events into the form's events, and back. These are the form's events, a `ChatStreamEvent` each, with their fields beside `type`:

| Event | Fields | What it says |
|---|---|---|
| `start` | `id?`, `model?`, `created?`, `usage?` | The answer begins. |
| `part` | `index`, `part` | A part of the form begins at `index`, the next one of its choice's parts, with its text, its input, and its signature still empty. |
| `delta` | `index`, `field`, `text`, `summary?` | `text` goes on the end of a field of the part at `index`: `text`, of a text, a refusal, or a reasoning; `input`, of a tool call; `signature`, of a reasoning; or `summary`, of a reasoning, where the event's `summary` is the index of the summary. |
| `citation` | `index`, `citation` | The text part at `index` has a citation. |
| `part_end` | `index`, `part?` | The part at `index` is complete; `part` is the whole part, where the API repeats it, or where the reader joined its pieces. |
| `finish` | `stopReason?`, `stopSequence?` | The choice ends. |
| `usage` | `usage` | The tokens used so far, whose fields replace those of an earlier one. |
| `end` | none | The stream is complete. It's the last event. |
| `error` | `error` | The vendor's error, in the [error form](../guides/ai.md#errors), after which only an `end` can come. |

- `part`, `delta`, `citation`, `part_end`, and `finish` have the field `choice` too, the index of their choice, which is left out for the first one. Every event can have `extensions`, and a vendor item can stand between two events.
- Text comes in the `delta` events of parts of three types: a reader of an answer's text takes those whose `index` is that of a `part` of the type `text`.
- Anthropic: `message_start` is `start`; `content_block_start` is `part`; `text_delta`, `thinking_delta`, `input_json_delta`, and `signature_delta` are `delta` events; `citations_delta` is `citation`; `content_block_stop` is `part_end`; `message_delta` is `finish` and `usage`; `message_stop` is `end`; `error` is `error`; `ping` and other events are vendor items. A `[DONE]`, with which gateways close a stream, gives no event.
- Chat Completions: the first chunk is `start`; a choice's `content`, `refusal`, and each index of `tool_calls` begin a part on their first non-empty value, and add `delta` events after; `finish_reason` is `finish`; the chunk of usage is `usage`; `[DONE]` is `end`. [A model's reasoning](#a-models-reasoning-in-chat-completions) gives a part as well, and [an error](#errors-inside-answers) in a chunk is `error`.
- The calls of Chat Completions: where a delta has no `index`, one that names a function begins a call, and one that names none goes on with the last call. The first delta of a call needs its `id` and its name, or the stream fails with `AI_INVALID`. Its other fields, such as `extra_content`, are extension fields of the call's part, and those of a later delta stay with that `delta` event.
- Responses: `response.created` is `start`; `response.output_item.added` and `response.content_part.added` begin parts; the `.delta` events are `delta` events; `response.output_text.annotation.added` is `citation`; `response.output_item.done` is `part_end`; `response.completed` and `response.incomplete` are `finish`, `usage`, and `end`; `error` and `response.failed` are `error`, after the `usage` of a response that failed. A `[DONE]` gives no event. The writer rebuilds the events that only repeat what came before, with `sequence_number`s of its own, from 0.
- `collectChat()` puts what an API's events hold beside the form where a response of that API holds it. For Chat Completions, that is what the first and the closing chunk hold, such as `system_fingerprint`, and what the closing chunk's choice holds. The fields that other chunks add, such as the `logprobs` of a delta, aren't in the response.
- `end()` of a reader fails with `AI_INVALID` when the stream stopped before its last event. `convertChatStream(from, to)` writes the target's error event and closes when an event fails to convert, without asking the fallback about that event.

### Stop reasons

| Anthropic | Form | Chat Completions | Responses |
|---|---|---|---|
| `end_turn` | `end` | `stop` | `completed` |
| `max_tokens` | `max_tokens` | `length` | `incomplete`, `max_output_tokens` |
| `stop_sequence` | `stop_sequence` | `stop` | `completed` |
| `tool_use` | `tool_calls` | `tool_calls` | `completed`, with calls in `output` |
| `refusal` | `content_filter` | `content_filter` | `incomplete`, `content_filter` |
| `pause_turn` | `pause` | none | none |
| `model_context_window_exceeded` | `context_limit` | `length` | `incomplete`, `max_output_tokens` |

A reader takes the first row that holds the API's value, so Chat Completions' `stop` reads as `end`. In a choice that holds a `tool_call` part, it reads as `tool_calls`, since some vendors end an answer that calls tools with `stop`.

Other vendors of Chat Completions have values of their own for `finish_reason`:

| `finish_reason` | Form | Such as |
|---|---|---|
| `eos` | `end` | Together |
| `model_length`, `model_context_window_exceeded` | `context_limit` | Mistral, Z.ai |
| `sensitive` | `content_filter` | Z.ai |
| `error`, `network_error`, `insufficient_system_resource`, `aborted`, `abort`, `server_interrupted` | no stop reason, but [an error](#errors-inside-answers) of the answer, which its vendor cut | Mistral, Z.ai, DeepSeek, vLLM, SGLang |
| any other | no stop reason | vLLM's `repetition` |

A value that the writer would write in another way stays the extension field `finish_reason`, beside the stop reason where there is one, and goes back to Chat Completions as it came.

### Usage

- The form's `inputTokens` counts every input token, cache reads and writes included: Anthropic's is the sum of `input_tokens`, `cache_creation_input_tokens`, and `cache_read_input_tokens`, and its writer subtracts them again; OpenAI's input tokens already count them.
- `cacheReadTokens`, `cacheWriteTokens`, and `reasoningTokens` map to OpenAI's `cached_tokens`, `cache_write_tokens`, and `reasoning_tokens`, and Anthropic's `cache_read_input_tokens` and `cache_creation_input_tokens`.
- OpenAI's writers write `totalTokens`, or the sum of `inputTokens` and `outputTokens` when the form lacks it.

### What fails without a fallback

- Fail: the stop reason `pause` for Chat Completions and Responses; `stop` for Responses; content that a role can't hold; audio for Anthropic and Responses; files of another vendor, and documents given as text, for Chat Completions and Responses; tool results with images or files for Chat Completions; freeform tools, and tool calls whose input isn't an object, for Anthropic; refusal parts for Anthropic; vendor items of another API; `output.format` of type `json` for Anthropic; more than one choice for Anthropic and Responses; a response's `error` for Anthropic, and for Chat Completions one that [a vendor of that API didn't report](#errors-inside-answers) in the response; with `anthropicVersion: "2026-10-21"`, a file part in an assistant message; the extension fields `previous_response_id`, `conversation`, `prompt`, `background`, and `background_options` of Responses, `mcp_servers`, `container`, and `thread` of Anthropic, and `n` above 1, `modalities` other than text, `audio`, and `web_search_options` of Chat Completions; and fields that an API requires.
- Drop: every other unmapped field and extension field, such as `topK`, `seed`, cache control, `detail` of images for Anthropic, citations the target can't carry, reasoning parts of another API, what a request leaves out of [a model's reasoning](#a-models-reasoning-in-chat-completions), usage details, and vendor events of another API in streams.
- An extension field of another API that sets nothing drops too, also one that fails with a value: a field that is `null`, such as Anthropic's `container`, or `assets` and `mode` of the decision APIs, and `background: false` of Responses. An empty list, such as `mcp_servers: []`, fails.
- Required: `model` for every API, and `max_tokens` for Anthropic. A request to Responses goes without `model` when its own extension fields name a stored `prompt`, and so does an answer of Chat Completions or Responses that holds only its vendor's error. Ids and times that a response lacks, the writer fills.

The fields that a fallback gives as `{ raw }` go into the vendor's object for what holds them, and those for a setting of a request, such as `topK` or `reasoning.budgetTokens`, into the body. Where an API takes what holds them as a bare value, they go into the object around it:

- Anthropic: the fields of a leading message of the role `system` or `developer`, whose parts join `system`, go into the body.
- Chat Completions: the fields of a refusal, and of an answer's text where `content` is a string, go into the message, or into the delta of a stream.
- Responses: the fields of a `system` text and of an assistant message go into the body. A raw part of `system` is a string, as `instructions` is.
- Both APIs of OpenAI: the fields of a message that holds only tool results, and of a `toolChoice` that names no tool, go into the body.

In a stream, the path of an item begins with its event, such as `start`, `part[0]`, or `finish`, and `{ raw }` for an event is an event of the API. An event's fields go into the vendor's event that it becomes, with these exceptions: for Responses, those of `start`, `finish`, `usage`, and `end` go into the `response`; for Anthropic, those of `start` go into the `message`, and those of `finish` into the `delta`; and for Chat Completions, those for a `stopReason` or a `stopSequence` go into the chunk's choice. A part that a fallback gives comes whole, and the writer ignores what the stream brings for the part that it replaces.

A second choice has no place in a whole answer of Anthropic or Responses, so a fallback can only leave it out.

### Normalizations

A round trip through a chat API gives its input back, except:

- A list that holds one plain text part is written as a string where the API takes a string.
- Responses' `instructions` hold several text parts joined with blank lines.
- A Chat Completions response joins a choice's text parts into one `content`, unless that holds a chunk that isn't text, and an assistant message without text has `content: null`; one whose content holds only refusal parts is written with `content: null` and their text as `refusal`.
- Chat Completions' `max_tokens` is written as `max_completion_tokens`, a `stop` string as a list of one, and a chunk's `usage: null` is left out; in streams, each event is a chunk of its own, and each call has an `index`.
- A Chat Completions request loses the text beside `reasoning_details`, the unsigned texts of that list, and a part without its list, as [A model's reasoning](#a-models-reasoning-in-chat-completions) says. A response has the text beside a list in `reasoning`, also one that came in `reasoning_content`. Several texts of a `thinking` chunk are written as one.
- In a stream of Chat Completions, a `finish_reason` that says that the vendor cut the answer is written as [an error](#errors-inside-answers).
- Fields that a response always has are written with `null` or the defaults the API gives them.
- A Responses image without `detail` is written with `detail: "auto"`, and an assistant message without an id, of plain text, in the short form `{ role: "assistant", content }`.
- Anthropic's thinking blocks have a `signature`, an empty one where they came without it. In a stream, each begins with an empty one, and a `signature_delta` carries it.
- Responses' streams have their repeated events rebuilt, with `sequence_number`s of the writer's own.
- A `[DONE]` in a stream of Anthropic or Responses is left out.

### Errors of the chat APIs

`readError(api, body, status?)` reads Anthropic's `{ type: "error", error: { type, message } }` and OpenAI's `{ error: { message, type, param, code } }`, and `writeError(api, error)` writes them with the status of each type:

| Type | Anthropic | OpenAI |
|---|---|---|
| `invalid_request`, `content_filter` | `invalid_request_error`, 400 | `invalid_request_error`, 400 |
| `authentication` | `authentication_error`, 401 | `authentication_error`, 401 |
| `billing` | `billing_error`, 402 | `insufficient_quota`, 429 |
| `permission` | `permission_error`, 403 | `permission_error`, 403 |
| `not_found` | `not_found_error`, 404 | `not_found_error`, 404 |
| `too_large` | `request_too_large`, 413 | `invalid_request_error`, 413 |
| `rate_limit` | `rate_limit_error`, 429 | `rate_limit_error`, 429 |
| `server` | `api_error`, 500 | `server_error`, 500 |
| `timeout` | `timeout_error`, 504 | `timeout_error`, 504 |
| `overloaded` | `overloaded_error`, 529 | `service_unavailable_error`, 503 |

An error of OpenAI's format that names no type which racku knows gets one from its status: `timeout` for 524, `overloaded` for 529, and `server` for any other from 500 on that the table lacks. Gateways such as OpenRouter give the status as the error's `code`: where no other status is known, a whole number from 400 to 599 there is the `status`. It stays an extension field too, since the form's `code` is a string.

### Errors inside answers

A vendor that fails once its answer has begun can't take back the status 200, so it reports the error inside the answer. Readers give these as the answer's error, in the [error form](../guides/ai.md#errors):

| API | In a whole answer | In a stream |
|---|---|---|
| `openai.chat` | an `error` object, at the top or in a choice, or a `finish_reason` that says that the vendor [cut the answer](#stop-reasons) | the same in a chunk |
| `openai.responses` | an `error` object | the events `error` and `response.failed` |
| `anthropic.messages` | the error envelope, `{ type: "error", error }` | the event `error` |

| Through | The error is |
|---|---|
| `sendChat()`, and `complete` of `ai-chat/v1` | `AI_VENDOR`, also when a part of the answer came |
| `streamChat()`, `stream` of `ai-chat/v1`, and `readChatStream()` | the `error` event, after the events of what came before it |
| `readChatResponse()`, and the result of `collectChat()` | the response's `error`, beside what came; `choices` is empty where nothing did |
| `chatEvents()` | the last event, after those of what came |
| [an agent](#limits-of-a-run) | a failed model call, which it makes again when the error's type is one that may pass |

- An error of a `finish_reason` has the type `server`, and the reason as its `code`.
- An error of Responses that names no type gets that of its `code`: `server` for `server_error`, and `rate_limit` for `rate_limit_exceeded`.
- Of several errors, the one at the top counts, or else the first one in a choice, or else that of a `finish_reason`. An answer with several choices fails as a whole when one of them does.
- A stream that ends with an error has no `part_end` for the parts that were open, and no `finish` for their choice. Nothing of the answer comes after the error. A stream that begins with one can lack its `start`.

`writeChatResponse()` writes a response with an error like this:

| API | What it writes |
|---|---|
| `openai.chat` | the answer as its vendor sent it, as long as the response holds the vendor's own fields; an error of another API fails, and so does one after `dropExtensions()` |
| `openai.responses` | the `error`, with the status `failed`; one without a `code` gets `rate_limit_exceeded` where that is its type, and `server_error` otherwise |
| `anthropic.messages` | nothing: every error fails |

A gateway tells its client of an error with [`writeError()`](#errors-of-the-chat-apis) instead, as the guide's code in [Streams](../guides/ai.md#streams) does.

Two vendors report errors in fields of their own, which readers leave alone: Groq in `x_groq.error` of a stream, and MiniMax in `base_resp`, whose `status_code` isn't 0 then. Such an answer can pass for a whole one, so check these fields yourself. They are extension fields of a whole answer, such as `response.extensions["openai.chat"].base_resp`, and in a stream of the event that their chunk gives. A chunk that holds nothing else is a vendor event, which `collectChat()` leaves out.

### The chat connector

`ai-chat/v1` has two members, each taking `{ vendor, request }`, the vendor's setting and the request: `complete`, which answers with a `ChatResponse`, and `stream`, which answers with a byte stream of `chat.event` frames of the container. The member decides whether the answer streams. [The AI device](#the-ai-device) provides it, and [a chat client](#clients) makes its calls. A provider throws `aiError(error)` for a vendor's error, one inside an answer of status 200 included, which reaches the caller as `AI_VENDOR` with the error in `data.error`; once `stream` has answered, a vendor's error is an `error` event, after which only an `end` can come.

## Generation

Fourteen APIs, which answer with a result at once or with a task to poll. Their writers return, and their readers take, the HTTP descriptions below.

### HTTP requests and responses

- `AiHttpRequest` is `{ method, prefix?, path, headers?, body? | multipart? }`: the API's version prefix, as [Endpoints](#endpoints) lists them; the path below it, with its query, or an absolute URL that the vendor gave; protocol headers in lowercase, never credentials; a JSON body or multipart parts.
- `AiHttpResponse` is `{ status, headers?, body }`, the body JSON or a `Uint8Array`.
- `toRequest(endpoint, http, init?)` makes a `Request` at an endpoint, as [Endpoints](#endpoints) says, with the headers and the signal of `init`, and `redirect: "error"`. An absolute path must be `https` and on the host of the endpoint's URL, or below `bfl.ai`, where BFL's polling URLs point; others fail with `AI_INVALID`.
- `fromRequest(request, options?)` keeps `content-type`, `accept`, and the protocol headers `x-runway-version`, `x-dashscope-async`, `x-dashscope-sse`, `x-dashscope-ossresourceresolve`, `typesafe-danger-zone-images`, and `typesafe-danger-zone-long-context`, and no others. `options.prefix` comes off the path, such as a gateway's own and the API's version prefix, so that the path is the one that readers read.
- `fromRequest` and `fromResponse` read at most `maxBytes`, 64 MiB by default, and fail with `AI_LIMIT` beyond. A body is JSON when its content type says so, multipart for `multipart/form-data`, and bytes otherwise.

### OpenAI Images

`openai.images`, URL `https://api.openai.com`, prefix `/v1`: `POST /images/generations`, and `POST /images/edits` for a request with inputs, written as JSON; it answers at once.

| OpenAI | Form |
|---|---|
| `model`, `prompt`, `quality`, `background` | the same |
| `n` | `count` |
| `size` `"WxH"` | `width`, `height` |
| `output_format` `png`, `jpeg`, `webp`, `gif`, `svg` | `format`, as media types |
| `safety_identifier`, or `user` without it | `userId` |
| `images[]`, `{ image_url }` or `{ file_id }`; multipart `image` and `image[]` | references |
| `mask` | a mask, of the mode `alpha` |
| `markup` | a vendor item |
| answer: `created`; `data[]` with `b64_json` or `url`, and `revised_prompt`; `size`; `output_format`; `usage` | `createdAt`; image outputs with `revisedPrompt`, their dimensions, and their media type; usage |

- The reader reads multipart edits too, with numbers and booleans parsed and names such as `svg[model]` nested; the writer writes them as JSON, with files as data URLs.
- `user`, which OpenAI uses where `safety_identifier` is absent, reads as `userId` then, and `userId` is written as `safety_identifier`; beside `safety_identifier`, `user` stays in the extensions.
- An edit requires images, which its mask and its markup apply to: an edit whose inputs are only a mask or a markup is a `required` item at `images`, which fails.
- A moderation block, `moderation_blocked`, reads as the type `content_filter`. The API reports failures only as errors: a task that hasn't succeeded can't be its answer.

### Gemini images

`google.images`, URL `https://generativelanguage.googleapis.com/v1beta`, or Vertex's `…/v1/projects/{project}/locations/{location}/publishers/google`, without a prefix: `POST /models/{model}:generateContent`; it answers at once.

| Gemini | Form |
|---|---|
| the path's model | `model` |
| the text part of the one user content of `contents` | `prompt` |
| its `inlineData` and `fileData` parts | references |
| `generationConfig.imageConfig.aspectRatio`, `.imageSize` | `aspectRatio`, `resolution` |
| `generationConfig.candidateCount` | `count` |
| answer: the parts of every candidate | outputs, images and text, each with its candidate's index as `candidate` in its extensions |
| `usageMetadata` | usage |

- `contents` of more than one content, or with more than one text part, stays whole in the extensions.
- The form's `seed` drops, and a request's `generationConfig.seed` stays in its extensions, since Vertex documents that `gemini-nano-banana-2.1` refuses a seed.
- `aspectRatio: "auto"` is written by leaving `aspectRatio` out, so that the model chooses the ratio from the references.
- Parts with `thought: true` are vendor items. A blocked prompt, or no image and a first candidate that ends with a reason that blocks images, such as `IMAGE_SAFETY`, fails with `content_filter`.

### Stability AI

`stability.images`, URL `https://api.stability.ai`, prefix `/v2beta`: `POST /stable-image/{endpoint}`, multipart, with `accept: application/json`; some endpoints start a task, polled at `GET /results/{id}`.

| Stability | Form |
|---|---|
| the endpoint `generate/ultra`, `generate/core`, `generate/sd3` with or without `model`, or another path such as `edit/inpaint` | `model`: `ultra`, `core`, `sd3`, a model whose name begins with `sd3.`, or the path |
| `prompt`, `negative_prompt`, `aspect_ratio`, `seed`, `output_format` | `prompt`, `negativePrompt`, `aspectRatio`, `seed`, `format` |
| the file `image`; `mask`; `style_image`; other files, by `part` in the input's extensions | the first reference; a mask of the mode `white`; a style; references |
| answer `{ image, finish_reason, seed }`, or bytes with those headers | one image output, its type from its bytes |
| `{ id }`; a poll's `202` | `queued`; `running` |

An image, the file `image`, makes a request to `ultra`, or to `sd3` and its `sd3.` models, one of image to image, which Stability takes with a `strength` from 0 to 1. The form has no such field: it comes from the request's extensions, and without it the request has a `required` item at `strength`, which fails. `sd3` then gets `mode: "image-to-image"`, and takes no `aspectRatio`. The reader keeps no `mode` of `sd3`, which follows the inputs.

`finish_reason: "CONTENT_FILTERED"` fails with `content_filter`, its blurred image kept in `outputs`.

### Black Forest Labs

`bfl.flux`, URL `https://api.bfl.ai` or a regional host, prefix `/v1`: `POST /{model}`, a task polled only at the `polling_url` it answers with.

| BFL | Form |
|---|---|
| the path | `model` |
| `prompt`, `width`, `height`, `aspect_ratio`, `resolution`, `seed`, `output_format` | `prompt`, `width`, `height`, `aspectRatio`, `resolution`, `seed`, `format` |
| `disable_pup`, inverted, or `prompt_upsampling` | `enhancePrompt` |
| `user`, `webhook_url` | `userId`, `callbackUrl` |
| `duration`, `generate_audio` | `duration`, `audio` |
| `result.sample`, `progress` | an image output, or a video output where the sample's path ends with `.mp4` or `.mov`; `progress` |

Each endpoint takes the fields of its schema in BFL's `openapi.json`, and a field of the form that its schema lacks has no field: it fails, and `seed`, `enhancePrompt`, and `userId` drop. `resolution` is written in the case of the endpoint's values, such as `4MP` and `2k` for `flux-3.1-image`. The endpoints take their inputs as this table says:

| Endpoints | References | Mask, of the mode `white` |
|---|---|---|
| `flux-3.1-image` | `images`, up to 10, or 9 beside a mask | `mask` |
| `flux-3-image`, `flux-3-image-klein` | `images`, up to 10 | none |
| `flux-tools/erase-v1`, `flux-pro-1.0-fill` | one, `image` | `mask` |
| `flux-tools/deblur-v1`, `flux-pro-1.0-expand` | one, `image` | none |
| `flux-tools/outpainting-v1` | one, `input_image` | none |
| `flux-dev`, `flux-pro-1.1`, `flux-pro-1.1-ultra`, `flux-pro-1.1-ultra-finetuned` | one, `image_prompt` | none |
| `flux-kontext-pro`, `flux-kontext-max`, `flux-2-klein-4b`, `flux-2-klein-9b`, `flux-2-klein-9b-preview` | `input_image` to `input_image_4` | none |
| `flux-2-pro`, `flux-2-pro-preview`, `flux-2-max`, `flux-2-flex` | `input_image` to `input_image_8` | none |

An endpoint that the tables lack is written by the start of its name, as before them: `flux-3-` models take `images`, and have no `seed`, `output_format`, or `webhook_url`; `flux-pro-1.0-fill` and `flux-pro-1.0-expand` take `image` and `mask`; `flux-pro-1.1` takes `image_prompt`; `flux-2-pro` and `flux-2-max` take `disable_pup`; and the others take `input_image` to `input_image_8` and `prompt_upsampling`.

The video endpoints answer with a video, from a request whose `output` is `video`:

- `flux-3-video`: `mode` follows the inputs. A first frame, or a first and a last frame, make `i2v`, with `keyframes`, one image or a list of two; a source makes `v2v`, with `start_video`, which the output continues, so its `operation` is `extend` or absent; and otherwise it is `t2v`. Keyframes as `[seconds, image]` pairs stay in the extensions, with the mode.
- `flux-tools/video-edit-v1`: a source → `video`, with `operation` `edit` or absent. `flux-tools/video-upscale-v1`: a source → `input_video`.
- A video given as base64 is an MP4.

BFL's polls don't repeat `polling_url`: `sendGenerationPoll`, and with it the AI device's `get`, keeps it in the task it answers with, and a caller of `pollGeneration` keeps it from the start's task, in the extensions of the tasks it polls with. A task without a `polling_url`, such as one started with `webhook_url`, whose result BFL sends to the webhook, has no poll: `pollGeneration` fails with `AI_UNMAPPED`, its one item at the path `polling_url`. A poll's answer of `503` whose body is a task, with an `id` and a status of BFL's, reads as that task, as BFL's guide says; another `503` is an error. Statuses: `Pending` is `queued`; `Reasoning`, `Generating`, and a start's `processing` are `running`; `Ready` is `succeeded`; `Request Moderated` and `Content Moderated` fail with `content_filter`; `Error`, `Failed`, and `No Card Generated` fail; `Task not found` fails with `not_found`.

### xAI images

`xai.images`, URL `https://api.x.ai`, prefix `/v1`: `POST /images/generations`, or `/images/edits` with references; at once, or a task when `deferred`, polled at `GET /images/{id}`.

| xAI | Form |
|---|---|
| `model`, `prompt`, `resolution`, `quality` | the same |
| `n`, `aspect_ratio`, `user` | `count`, `aspectRatio`, `userId` |
| `image`, or `images`, each `{ url }` or `{ file_id }` | references |
| `data[]` with `url` or `b64_json` and `mime_type` | image outputs |

Statuses: `pending` is `running`, `done` is `succeeded`, `failed` fails, and `expired` fails with the type `timeout` and the code `expired`.

Errors: xAI's bodies, `{ code, error }`, read with `error` as the message, and bodies in OpenAI's shape read as OpenAI's do; `529` reads as `overloaded`. `writeError` writes xAI's shape, with `code` where the error has one, and the error's own status where it reads as the error's type.

### Seedream

`ark.images`, URL `https://ark.cn-beijing.volces.com/api` or `https://ark.ap-southeast.bytepluses.com/api`, prefix `/v3`: `POST /images/generations`; it answers at once.

| Ark | Form |
|---|---|
| `model`, `prompt`, `watermark`, `background` | the same |
| `image`, a string or a list | references |
| `size` `"WxH"`, or a tier such as `"2K"` | `width` and `height`, or `resolution`; with both, `resolution` has no field |
| `output_format`, `safety_identifier` | `format`, `userId` |
| `data[]` with `url` or `b64_json`, and `size` | image outputs with their dimensions; an item with an `error` is a vendor item |

Seedream answers a request with `stream: true`, from its extensions or from a setting's or a call's `body`, with server-sent events, which `readGenerationTask` doesn't read. `sendGeneration`, and with it the AI device's `start`, fail with `AI_UNMAPPED` before sending such a request, its one item at the path `stream`; `writeGenerationRequest` keeps the field, for a caller that reads the stream itself.

### Veo

`google.veo`, URL `https://{location}-aiplatform.googleapis.com/v1/projects/{project}/locations/{location}/publishers/google`, without a prefix: `POST /models/{model}:predictLongRunning`, a task polled with `POST /models/{model}:fetchPredictOperation`.

| Veo | Form |
|---|---|
| `instances[0].prompt` | `prompt` |
| `instances[0].image`, `.lastFrame`, `.video`, `.mask` | a first frame, a last frame, a source, a mask |
| `instances[0].referenceImages`, `referenceType` `asset` or `style`, in any case | references, styles |
| `parameters.sampleCount`, `.durationSeconds`, `.aspectRatio`, `.resolution`, `.seed`, `.negativePrompt`, `.enhancePrompt`, `.generateAudio`, `.task` | `count`, `duration`, `aspectRatio`, `resolution`, `seed`, `negativePrompt`, `enhancePrompt`, `audio`, `operation` |
| media `{ bytesBase64Encoded, mimeType }`, `{ gcsUri, mimeType }` | bytes, `gs://` URLs |
| the start's `name`; `done`; `response.videos[]` | `id`; `running` or the end; video outputs |

`referenceType` reads in any case, since Google's SDK sends `ASSET` and `STYLE`, and is written in lowercase, as Vertex's REST reference has it. A poll's answer without videos and with `raiMediaFilteredCount` above 0 fails with `content_filter`.

### Runway

`runway.videos`, URL `https://api.dev.runwayml.com`, prefix `/v1`, header `x-runway-version: 2024-11-06`: `POST /text_to_video`, `/image_to_video` with frames, `/video_to_video` with a source; a task polled at `GET /tasks/{id}` and cancelled with `DELETE /tasks/{id}`.

| Runway | Form |
|---|---|
| `model`, `negativePrompt`, `duration`, `seed`, `audio`, `resolution` | the same |
| `promptText` | `prompt` |
| `ratio` `"W:H"` in pixels | `width`, `height` |
| `outputFormat` `mp4`, `mov` | `format` |
| `promptImage`, a string or `[{ uri, position }]` | a first frame, or frames |
| `references`, `referenceVideos`, `referenceAudio`; `videoUri` or `promptVideo` | references; a source |
| `status`, `createdAt`, `progress`, `output[]`, `failure`, `failureCode` | the task |

A model's family, by the start of its name, decides the field of a source and the items of `referenceVideos`, since each model's schema refuses the others' fields:

| Family | Source | Reference videos |
|---|---|---|
| `aleph` | `videoUri` | none, so they fail |
| `gemini_omni`, `kling_4` | `videoUri` | `{ uri }` |
| the others, such as `seedance2`, `hailuo3`, `klingO3`, and `wan3` | `promptVideo` | `{ type: "video", uri }` |

Statuses: `PENDING` and `THROTTLED` are `queued`, `RUNNING` is `running`, then `SUCCEEDED`, `FAILED`, and `CANCELLED`. A `400` whose `reason` begins with `SAFETY.` or `INPUT_PREPROCESSING.SAFETY.` reads as `content_filter`, with the reason as its code, and `content_filter` with such a code is written as that `400`.

### Kling

`kling.videos`, URL `https://api-singapore.klingai.com` or `https://api-beijing.klingai.com`, without a prefix: `POST /text-to-video/{model}`, `/image-to-video/{model}` with frames only, `/omni-video/{model}` with other inputs; a task polled at `GET /tasks?task_ids={id}`.

| Kling | Form |
|---|---|
| the path's model; `prompt`, or a `prompt` item of `contents` | `model`; `prompt` |
| `settings.resolution`, `.aspect_ratio`, `.duration`, `.audio` (`native`, `off`, by endpoint and model) | `resolution`, `aspectRatio`, `duration`, `audio` |
| `options.callback_url`, `.watermark_info.enabled` | `callbackUrl`, `watermark` |
| `contents`: `first_frame`, `last_frame`, `refer_image`, `feature_video`, `base_video` | frames, references, a source |
| `middle_frame`, `element`, `voice` items | vendor items |
| the envelope's `data`; `create_time`, `update_time` in milliseconds; `outputs[]`; `message` | the task |

`audio: true` is `native` and `audio: false` is `off` where Kling's page of the endpoint and the model lists the value, and fails where it doesn't:

| Endpoints | Models | `native` | `off` |
|---|---|---|---|
| `text-to-video`, `image-to-video` | `kling-2.6`, `kling-3.0` | yes | yes |
| `text-to-video`, `image-to-video` | `kling-4.0`, `kling-4.0-flash`, `kling-3.0-turbo`, `kling-2.5-turbo` | no | no |
| `omni-video` | `kling-3.0-omni` | yes | yes |
| `omni-video` | `kling-o1` | no | yes |
| `omni-video` | `kling-4.0`, `kling-4.0-flash` | yes | no |

An endpoint and a model that the table lacks take `native` and no `off`. A body's `settings.audio` reads as `audio` only where the writer writes it back for the path's endpoint and model, and stays in the extensions elsewhere, as `original` does. Conditions that the pages state beside their values, such as `native` for 2.6's image to video at 1080p only, are left to Kling.

`operation: "edit"` needs no field with a `base_video`, which Kling's pages call the video to be edited; `extend`, and `edit` without one, fail. Several references each get an `id` where they lack one, `image_1`, `image_2`, and so on in their order, skipping the ids that the other inputs hold, since Kling 4.0 requires one on each. Videos go by URL, so a video of bytes fails.

Statuses: `submitted` is `queued`, `processing` is `running`, then `succeeded` and `failed`; a poll with an empty list fails with `not_found`.

### MiniMax

`minimax.videos`, URL `https://api.minimax.io`, prefix `/v2`: `POST /video_generation`, a task polled at `GET /query/video_generation/{id}` and cancelled, while queued, with `DELETE /video_generation/{id}`.

| MiniMax | Form |
|---|---|
| `model`, `resolution`, `duration` | the same; `resolution` and `duration` are required |
| the `text` item of `content` | `prompt`, which every request requires |
| `ratio`, `generate_audio`, `aigc_watermark`, `callback_url` | `aspectRatio`, `audio`, `watermark`, `callbackUrl` |
| `content` items `image_url`, `video_url`, `audio_url` with roles `first_frame`, `last_frame`, `reference_image`, `reference_video`, `reference_audio` | inputs; an image without a role is a first frame |
| the start's `task_id`; `task`, or its fields with `response_format: "flat"` | the task |

Text-to-video, a request whose `content` is text alone, requires `aspectRatio`, and `auto` is unmapped there, since MiniMax's text-to-video takes no `adaptive`; with frames or references, `auto` is written as `adaptive`.

### Luma

`luma.generations`, URL `https://agents.lumalabs.ai`, prefix `/v1`: `POST /generations`, a task polled at `GET /generations/{id}`.

| Luma | Form |
|---|---|
| `type` `video`, `video_edit`, `image`, `image_edit` | `output`, and whether a source comes with it |
| `model`, `prompt`, `aspect_ratio`, `user_id` | `model`, `prompt`, `aspectRatio`, `userId`; `prompt` is required, and `model` for a video |
| `video.resolution`, `video.duration` (`"5s"`) | a video's `resolution`, `duration` |
| `output_format` `png`, `jpeg` | an image's `format` |
| `video.start_frame`, `video.end_frame`, `source` | a first frame, a last frame, a source |
| `image_ref`, up to 9, or 8 beside a source | an image's references, which guide a new image |
| `state`, `created_at`, `output[]`, `failure_reason`, `failure_code` | the task; `content_moderated` with `content_filter` |

An image without `model` gets Luma's default, `uni-1`, and an image's `resolution` and `duration` have no field. A video's `media_type` is its media's own, or the one that its URL's path ends with, `.mp4`, `.mov`, or `.webm`; a video by URL without either is a `required` item. Statuses: `queued`, `processing` is `running`, `completed` is `succeeded`, and `failed`.

### Seedance

`ark.videos`, URL and prefix as Seedream's: `POST /contents/generations/tasks`, a task polled at `GET /contents/generations/tasks/{id}` and cancelled, while queued, with `DELETE` on the same path.

| Ark | Form |
|---|---|
| `model`, `resolution`, `duration`, `seed`, `watermark` | the same |
| the `text` item of `content` | `prompt` |
| `ratio`, `generate_audio`, `output_format`, `callback_url`, `safety_identifier`, `omni_reference_task_type` | `aspectRatio`, `audio`, `format`, `callbackUrl`, `userId`, `operation` |
| `content` items `image_url` with `first_frame`, `last_frame`, `reference_image`; `video_url`; `audio_url` | inputs; an image without a role is a first frame |
| `content.video_url`, `content.last_frame_url` | a video output, an image output |

Statuses: `queued`, `running`, `succeeded`, `failed`, `cancelled`, and `expired`, which fails with the type `timeout` and the code `expired`.

### Wan

`alibaba.videos`, URL `https://{workspace}.{region}.maas.aliyuncs.com/api` or `https://dashscope-intl.aliyuncs.com/api`, prefix `/v1`, header `x-dashscope-async: enable`: `POST /services/aigc/video-generation/video-synthesis`, a task polled at `GET /tasks/{id}` and cancelled, while queued, with `POST /tasks/{id}/cancel`. The protocol is that of Wan 2.7 and later and of HappyHorse.

| Alibaba | Form |
|---|---|
| `model`; `input.prompt`, `input.negative_prompt` | `model`, `prompt`, `negativePrompt` |
| `parameters.resolution`, `.ratio`, `.duration`, `.seed`, `.audio`, `.prompt_extend`, `.watermark` | `resolution`, `aspectRatio`, `duration`, `seed`, `audio`, `enhancePrompt`, `watermark` |
| `input.media` items `first_frame`, `last_frame`, `reference_image`, `reference_video`, `reference_audio`, and `video`, the video that an edit changes | inputs, `video` the source, which goes by URL; other types are vendor items |
| `output.task_id`, `output.task_status`, `submit_time` in UTC+8, `video_url`, `actual_prompt`, `code`, `message` | the task |

A request whose `input.media` holds an item of the type `video`, as an input, a vendor item, or a fallback's raw value, is an edit, which `wan2.7-videoedit` makes of that video: it reads with `operation: "edit"`, which needs no field, and it has no `audio`, which fails, so its `parameters.audio` stays in the extensions, as `parameters.audio_setting` does. `extend`, and `edit` without such an item, fail.

Statuses: `PENDING` is `queued`, `RUNNING` is `running`, then `SUCCEEDED`, `FAILED`, `CANCELED`, and `UNKNOWN`, which fails with `not_found`. The fields of the older protocol stay in the extensions, so `width` and `height` have no field.

### xAI videos

`xai.videos`, URL `https://api.x.ai`, prefix `/v1`: `POST /videos/generations`, `/videos/edits` with a source, `/videos/extensions` with a source and `operation: "extend"`; a task polled at `GET /videos/{id}`.

| xAI | Form |
|---|---|
| `model`, `prompt`, `duration`, `resolution` | the same |
| `aspect_ratio`, `user` | `aspectRatio`, `userId` |
| `image`, `last_frame`, `reference_images`, `reference_audios`, `video` | a first frame, a last frame, references, a source |
| `request_id`; `status`; `progress` from 0 to 100; `video` | the task, with `progress` from 0 to 1 |

No endpoint has a field for `audio`, which fails, and a body's `generate_audio` stays in the extensions. An edit and an extension take their source as `video`, and no frames, references, `aspect_ratio`, or `resolution`, which fail. An edit's `duration` fails, and an extension's is the seconds that it adds; an extension has no `user`, so `userId` drops there. The videos have no ratio for the model's choice: `aspectRatio: "auto"` fails, and a literal `auto` in a request stays in the extensions. Errors are as for [xAI images](#xai-images).

A poll's answer has no `request_id`: `sendGenerationPoll`, and with it the AI device's `get`, keeps the task's id, and a caller of `pollGeneration` keeps it from the start's task. A poll of a video that hasn't ended may answer `202` without a body, which reads as `running`.

### Generation: what fails without a fallback

- Requests fail on an `output` the API doesn't generate; `prompt`, `negativePrompt`, `count` above 1, `width`, `height`, `aspectRatio`, `resolution`, `duration`, `format`, `operation`, `audio`, `callbackUrl`, `background: "transparent"`, and `watermark: true` where the API has no field, which for BFL and xAI's videos is the endpoint's, and for Luma the image's or the video's; inputs whose type, role, mask mode, or media the API can't take, or more of them than it takes; values that the model or the endpoint can't take, such as a value of Kling's `audio` that the page of the endpoint and the model doesn't list, and `aspectRatio: "auto"` for MiniMax's text-to-video and xAI's videos; vendor items of another API; and fields that the API requires, such as Stability's `strength` beside an image, and the media type of a video that Luma takes by URL. `count: 1`, `background` `"auto"` and `"opaque"`, and `watermark: false` need no field.
- Requests drop `seed`, `quality`, `enhancePrompt`, and `userId` where the API has no field, a mask's `maskMode` for Veo, and extension fields of other APIs.
- Tasks fail on a status the API can't express, outputs it can't hold or more of them than it holds, vendor outputs of its own included, and an id or a status that its answer requires; they drop text outputs, vendor outputs of another API, `progress`, `revisedPrompt`, `seed`, dimensions, times, and usage where the API has no field. They also drop an id, a model, or an error that the answer has no place for, and what it doesn't say of an error, such as its `type` where no code does. An answer to a start that gives no status reads as `queued`: it drops `running`, except Runway's, which fails on it.
- Vendor items of the API itself, among a request's inputs and a task's outputs, keep their fields, in whichever order the items come, and these replace what the request or the task itself sets, such as its `model` or its `status`. Their lists of inputs, such as OpenAI's `images`, take other inputs too; an item for another field of theirs goes elsewhere, such as into BFL's next `input_image_<n>`, or fails.
- The fields of a `{ raw }` go [as for the chat APIs](#what-fails-without-a-fallback): into the vendor's object for what holds them, and a setting's into the body. Where an API takes an input or an output in fields, not as an item of a list, `{ raw }` gives such fields, which go beside the others: into the body, Veo's `instances[0]`, BFL's `result`, Wan's `output`, or MiniMax's `task`. A list of inputs among them, such as OpenAI's `images`, joins the writer's. Another field replaces what an earlier input or output wrote there, and a later one for it goes elsewhere or is asked about.

### Generation: normalizations

- Tiers are written in the vendor's case, such as `"1K"` and `"720P"`, and BFL's in the case of the endpoint's values, such as `"4MP"` and `"2k"`, and read in lowercase; `adaptive` reads as `auto`.
- An image without a role, for MiniMax and Seedance, is written with the role `first_frame`.
- OpenAI's multipart edits are written as JSON, and its answers with `output_format` and `size` from their outputs.
- Gemini's prompt is written before its images.
- The endpoint of Runway, Kling, and xAI follows the inputs and `operation`, as does the `mode` of BFL's `flux-3-video`, and the field of Runway's source and the items of its reference videos follow the model's family.
- Several references of Kling's without an `id` are written with the ids `image_1`, `image_2`, and so on, and Veo's `referenceType` in lowercase.
- `aspectRatio: "auto"` is written by leaving the ratio out, for Luma and Gemini, and a video that Luma takes by URL with the media type that its path's extension gives, where its media has none.
- Times are written in the API's format and unit, rounded to it.
- Bytes without a media type take the type that their first bytes show: PNG, JPEG, GIF, or WebP, and `application/octet-stream` otherwise.
- One reference given in a list is written as one value, for xAI and Seedream; text items and prompts are written first, for MiniMax, Seedance, and Kling; Runway's first frame given alone as a list is written as a string.
- Stability's multipart parts are written in one order, files first, and an answer of bytes as JSON. BFL's and Kling's data URLs are written as plain base64, and BFL's polls with `result`, `progress`, `details`, and `preview`.
- Kling's output durations are written in their shortest form, and its envelopes with a `request_id` and the `message` `SUCCEED` where they lack them; Luma's Generation is written with `output`, `failure_reason`, and `failure_code`, and a request without `type` reads as an image.
- Gemini's parts in snake case are written in camel case, and `contents` given as one object as a list of one; a poll of Veo without `done` is written with `done: false`.

### Errors of the generation APIs

- An answer with a status of 400 or above isn't a task: `readGenerationTask` fails with `AI_INVALID`, and `readError` reads it. The one exception is BFL's `503` whose body is a task, which reads as that task.
- Each API's errors read into the error form and write back with the statuses the API gives its types. `content_filter` is written as the API's moderation error where it has one, such as OpenAI's `moderation_blocked` with 400, Stability's `content_moderation` with 403, and Runway's `400` with the code as its `reason` where the code is one of its moderation's, and as its error of an invalid request otherwise.

### The generation connector

`ai-generation/v1` has three members, each taking the vendor's setting with its input and answering with a `GenerationTask`:

- `start({ vendor, request })`: `succeeded` or `failed` for an API that answers at once, and `queued` or `running`, with the id to poll, otherwise.
- `get({ vendor, task })`: the task's state now, from its `id`, `model`, and `extensions`, keeping what its next poll needs where the vendor's answer lacks it, as `sendGenerationPoll` does.
- `cancel({ vendor, task })`: cancels a task that hasn't ended. Runway's, MiniMax's, and Seedance's cancel deletes the record of a task that has ended, so `cancelGeneration` gives a request only for a task that is `queued` or `running`, and for MiniMax, Seedance, and Alibaba only `queued`. A provider whose vendor can't cancel fails with `AI_UNMAPPED`.

## Decisions

Five APIs: `typesafe.systemone`, `openrouter.decisions`, `perplexity.decisions`, and `cloudflare.clef`, of the System One family, and `openai.decisions`. Their request writers return HTTP descriptions; their response writers return bodies.

### System One

`typesafe.systemone`, URL `https://api.typesafe.ai`, prefix `/v1`: `POST /systemone`.

| System One | Form |
|---|---|
| `model` | `model` |
| `state`: a string; an object or a list of JSON; a list with media parts | `input`: the string; one `json` part; parts |
| `questions`, a map | questions in its order, each key as `name` |
| `noul` with `criteria.true` and `.false` | `boolean` with `yes` and `no` |
| `choice` with `criteria`, a map of labels | `choice` with options |
| `score` with `criteria`, a list | `score` with levels: strings as labels, other content as descriptions |
| `box` | `box` |
| `assets`, referred to by whole strings | image parts |
| answers, a map: `noul`, `choice` with `probabilities`, `score` with `probabilities` and `legend`, `box` | answers in its order: `probability`, `choice`, `score`, probabilities as lists, labels from `legend`, `box` |
| `confidence` | each answer's extensions |
| `usage.input_tokens`, `.output_tokens` | usage |

- A value with a media part nested inside it is a vendor item. Assets that strings refer to inside longer text or JSON stay in the extensions.
- The writer gives image parts new asset keys, `<image:` and 32 hexadecimal digits and `>`, and sends `typesafe-danger-zone-images: true` with images and boxes. `typesafe-danger-zone-long-context` goes back as a header from the request's extension field `headers`.
- Questions without a name get `q1`, `q2`, and so on.
- A token count that TypeSafe gives as `null` stays in the usage's extensions and is written back as `null` for TypeSafe. For another API it is a missing count, which fails where that API requires one.

### OpenAI Decisions

`openai.decisions`, URL `https://api.openai.com`, prefix `/v1`: `POST /decisions`.

| OpenAI | Form |
|---|---|
| `model`, `safety_identifier` | `model`, `userId` |
| `input`: a string; messages | `input`: the string; the parts of user messages, other items as vendor items |
| `input_text`, `input_image` with `detail`, `input_json` | text, image with `detail`, and `json` parts |
| `questions`, a list with optional names | questions |
| `predicate`; `choice` with `choices`; `score` with `levels` | `boolean`; `choice` with options; `score` with levels |
| answers, a list; `probability`, `choice`, `score`, `probabilities`; `refusal` | answers; `refusal` |
| `confidence` | each answer's extensions |
| `usage` with `cached_tokens` | usage, with `cacheReadTokens` |

A response's `usage` always has `input_tokens_details`, with `cached_tokens` and `cache_write_tokens`, and `output_tokens_details`, with `reasoning_tokens`, as OpenAI's reference requires. A count that neither the form nor the extensions give is written as 0.

### OpenRouter decisions

`openrouter.decisions`, URL `https://openrouter.ai/api`, prefix `/v1`: `POST /decisions`. Its mapping is System One's, plus: the media parts `image_url`, `input_audio`, `video_url`, and `file`; `user` as `userId`; `refusal` answers; and `input_tokens_details.cached_tokens`. Audio, video, and file parts go in `state` only, since OpenRouter refuses them in instructions and criteria on every model; image parts are written there too, since some of its models read them. An image's `detail` is written when it is `auto`, `low`, or `high`, the values that OpenRouter lists.

### Perplexity decisions

`perplexity.decisions`, URL `https://api.perplexity.ai`, prefix `/v1`: `POST /decisions`. Its mapping is System One's, plus `image_url` parts, of PNG, JPEG, and WebP bytes; a `noul` needs `instructions` or criteria, so a `boolean` question needs `instructions`, `yes`, or `no`; `locate` questions and answers are vendor items, and `mode` is an extension field that fails for other APIs.

### Cloudflare Clef

`cloudflare.clef`, URL `https://api.cloudflare.com/client/v4/accounts/{account}/ai`, without a prefix: `POST /run/@cf/cloudflare/{model}`. Its mapping is System One's, with the model in the path and the body; `images` as media parts before the rest of `input`, where Clef's schemas place them, of PNG, JPEG, and WebP bytes, and `audio` and `videos` as media parts after it; and answers in Cloudflare's envelope, `{ result, success, errors, messages }`, whose `success: false` fails with `AI_INVALID`.

### Confidence

`confidence` stays in each answer's extensions, under the API that gave it. A writer whose API requires it takes the API's own value; without one, it computes the value from `probabilities` where the API documents a formula, with n the number of entries, m the most likely, the lowest among ties, and n = 1 giving 1:

| API | Choice | Score |
|---|---|---|
| `typesafe.systemone` | (p_m − 1/n) / (1 − 1/n) | max(0, 1 − Σ p_i·\|i − m\| / D), D = (1/n)·Σ_i \|i − (n − 1)/2\| |
| `perplexity.decisions` | the same | max(0, 1 − Σ p_i·\|i − m\| / D), D = (1/n)·Σ_i \|i − m\| |

Otherwise, as for OpenAI and Clef, a missing confidence is a `required` item, which fails.

### Answers and questions

- Readers keep the answers in the order that the body gives.
- With `options.questions`, a response writer orders the answers by the questions, writes `name: null` for questions without one for OpenAI, takes the labels of score probabilities from the questions' levels, and fails on a question without an answer and on an answer to none of the questions. Without it, a writer for OpenAI fails when its fallback left out an answer, since OpenAI's answers are positional.

### Decisions: what fails without a fallback

- Requests fail on `yes` and `no` for OpenAI; `box` for OpenAI, Perplexity, and Clef; vendor questions of another API, such as `locate`; boolean option values, and levels with both a label and a description or with neither, for the System One family; content an API can't hold, such as audio, video, and files for OpenAI, TypeSafe, and Perplexity, and in instructions and criteria for OpenRouter, images other than PNG, JPEG, and WebP bytes for Perplexity and Clef, URLs for the APIs that take bytes, and JSON that isn't objects for OpenAI; vendor items of another API in content; the extension fields `assets` and Perplexity's `mode` for other APIs; and fields an API requires, such as the instructions of each OpenAI question, with one part at least, and of a Perplexity `boolean` question without `yes` or `no`.
- Responses fail on `refusal` for TypeSafe, Perplexity, and Clef; `box` for OpenAI, Perplexity, and Clef; boolean choices for the System One family; vendor answers of another API; and required fields.
- Drop: `userId` and image `detail` where there's no field, a `detail` that OpenRouter doesn't list, such as OpenAI's `original`, usage details, OpenRouter's routing fields, `confidence` of other APIs, and other APIs' extension fields.
- The fields of a `{ raw }` go as for the chat APIs. The System One family holds questions, options, and answers by name: for a question, `{ raw }` is an object of questions by their names, and for an option one of criteria by their values; for an answer it is the vendor's answer, which goes under the name of the one that it replaces, and fails where another answer has that name. For an item of Clef's `input`, an object with one of Clef's lists, such as `{ images: [...] }`, joins that list.

### Decisions: normalizations

- TypeSafe's assets get new keys, its multipart requests are written as JSON with `data_base64`, `jpeg` is written as `jpg`, and its header for images is sent exactly when the request needs it.
- A content that is one asset reference or one media part is written as a list of one; `null` instructions and criteria are left out; OpenRouter's asset references are written as `image_url` parts, and Clef's `{ content_type, base64 }` media as data URLs, in an envelope with all its fields.
- OpenAI's `input` stays a string only when it was one; user messages are written with their content as a list, one for each run of parts between vendor items, without `type: "message"`; an answer without a name is written with `name: null`.

### Errors of the decision APIs

`readError` and `writeError` read and write System One's `{ detail }`, OpenAI's, OpenRouter's, and Perplexity's `{ error }`, and Cloudflare's `{ errors, success: false }`, with the statuses each gives its types.

### The decision connector

`ai-decision/v1` has one member, `decide`, which takes `{ vendor, request }` and answers the `DecisionRequest` with a `DecisionResponse`, its answers in the order of the questions; a vendor's error is `aiError(error)`, as for the other connectors, and a vendor's answer that leaves a question without an answer fails with `AI_INVALID`, as `sendDecision` does.

## Agents

`agent(definition)` runs a model that calls tools in turns; [An agent](../guides/ai.md#an-agent) shows it at work. The model is a `ChatModel`, an object with `complete` and, optionally, `stream`; `chatClient(port, vendor)` makes one from a port of `ai-chat/v1` and a vendor's setting.

### The agent loop

1. The input, a string, parts, or messages, becomes the first user message.
2. Before each model call, `maxSteps` is checked, a `tools` function is asked for the tools, and the request, built from `request`, `system`, the messages, and the tools, passes through `beforeModel`.
3. The model answers, through `stream` where it has one and `stream` isn't `false`, or `complete`; errors that may pass are retried. The answer passes through `afterModel`, and its assistant message is added.
4. By the stop reason: tool calls run, and the loop goes back to step 2; `pause` goes back to step 2; `end` and `stop_sequence` ask `beforeStop`, which may add a user message and go back; any other reason ends the run.

- The calls of an answer go through `beforeTool` and their tool's `approval`, in order, before any runs; then the approved ones run, at most `maxParallelTools` at a time, and `afterTool` takes each result. The results are added as one user message, in the order of the calls.
- Input that isn't the JSON text of an object is kept as `{}`, and answers with an error result that quotes it. With `max_tokens`, every call answers with an error result instead of running.

### Tools of an agent

| Field | What it does |
|---|---|
| `name` | 1 to 64 letters, digits, `_`, and `-`, unique among the tools |
| `description` | what the model reads about the tool |
| `input` | a Standard Schema, which validates the input; the model sees its JSON Schema where it gives one through [Standard JSON Schema](https://standardschema.dev/json-schema), as Zod's do from version 4.2, and Valibot's through `toStandardJsonSchema()` of `@valibot/to-json-schema` |
| `parameters` | the JSON Schema that the model sees where `input` gives none; without either, it sees `{ "type": "object" }` |
| `run(input, context)` | runs the call, with `context.signal`, `context.call`, and `context.run` |
| `timeout` | milliseconds from 1 to 2 147 483 647, the limit `toolTimeout` by default |
| `approval` | `true`, or a function of the input, for a call that waits for an approval |
| `rerun` | whether an interrupted call may run again on resume |

- A string becomes one text part, a list of text and image parts stays as it is, `undefined` is empty text, and other JSON becomes its JSON text.
- A tool that throws, one that doesn't exist, input that fails the schema, a call past its timeout, a value that isn't JSON, and a result longer than `maxToolOutput` answer the model with error results, and the run goes on.
- A run checks each tool's `timeout` where it checks the tool's name, when it gets its tools: one left out, `undefined`, or `null` takes `toolTimeout`, and another value fails the run with `AI_INVALID`, as a bad name does. The run's calls wait each tool's timeout as the run checked it, whole, a fraction of a millisecond rounded up.
- `commandTools(port, options?)` makes a tool of each command of a `commands/v1` port, named by the command with `.` as `_` and `options.prefix` before it, and leaves out, through `options.skipped`, a command whose name doesn't fit or repeats another's. `options.timeout`, the timeout of each of its tools and of its call to `list()`, takes a number of milliseconds from 1 to 2 147 483 647, 120 000 by default, also for `undefined` or `null`; another value fails with `AI_INVALID` before it calls `list()`.

### Hooks

| Hook | Answers |
|---|---|
| `beforeModel(request)` | nothing, or a request to send instead |
| `afterModel(response)` | nothing, or an answer to use instead |
| `beforeTool(call)` | nothing, which lets `approval` decide; `"allow"`; `{ deny }`; `{ input }`; `{ result }`; `{ pause }` |
| `afterTool(call, result)` | nothing, or a result to use instead |
| `beforeStop(response)` | nothing, or `{ continue }`, a user message that makes the model go on |
| `onEvent(event)` | synchronous; what it throws is ignored |
| `onCheckpoint(state)` | the run waits for it at each safe point |

Each hook runs within `hookTimeout`. A hook that throws a `RackError` fails the run with that error, and one that throws anything else, or times out, fails it with `AI_AGENT`, `data.hook` naming it.

### Approvals, pauses, and resuming

- A call that `beforeTool` answers with `{ pause }`, or whose `approval` asks, waits with the status `approval`; the other calls run, then the run pauses.
- `run.pause(reason?)` waits for the model call or the calls under way, then stops at the next safe point; `run.cancel()`, or the run's `signal`, aborts them at once.
- What the caller asks while the run writes its last state still holds: a run that pauses ends as cancelled when it is cancelled meanwhile. One that ends has ended.
- `agent.resume(state, options?)` goes on from a state of any status but `done`, which takes only new input. `options.answers` settle the calls that wait, by id: `"allow"`, `{ deny }`, `{ input }`, or `{ result }`; an answer for any other id fails with `AI_INVALID`, and so does `options.input` of a paused run while a call waits.
- A call that a resumed state finds `running` was interrupted: it runs again if its tool's `rerun` is true, and otherwise answers with an error result that says it may or may not have taken effect.
- New input starts a new turn: the counts of steps, calls, and continues start again from 0, and calls that hadn't run answer with error results.

### The state of a run

- `AgentState` is plain data: `version`, `id`, `revision`, which goes up by 1 at each safe point, so that the newer of two states of a run shows, `status`, `messages` without the system prompt, the counts `steps`, `toolCalls`, and `continues`, `pending` calls, `pause`, `held`, `stopReason`, `error`, and summed `usage`. The container holds it as `agent.state`.
- `status` is `running`, `paused`, `done`, `failed`, or `cancelled`. A run that waits for an approval is `paused`, and `pause.reason` says why a run paused.
- `pending` holds the calls of the model's last answer, in its order, until each has a result. The results then go into a message, and `pending` is gone. The fields of a pending call:

| Field | What it holds |
|---|---|
| `id`, `name`, `input` | the call, as the model made it: `input` is JSON text |
| `status` | `waiting`, before it runs; `approval`, while it waits for an approval; `running`; or `done`, once it has its result |
| `approved` | `true` once nothing keeps it from running: neither `beforeTool`, nor its tool's `approval` |
| `runInput` | the JSON text of the input that it runs with, where `beforeTool` or an approval gave another one with `{ input }` |
| `reason` | why it waits for an approval |
| `result` | its result, `{ content, error? }`: parts for the model, and `error: true` for an error result |

- A failed run's `error` is `{ code, message, data? }`, its `data` as racku's rule writes it: what JSON writes, a `bigint`, boxed or not, as a string of its digits followed by `n`, and data that JSON can't write, such as cyclic data, as its text. This takes as long as the data needs, in the thread of the loop: no bound of the reports applies to a state.
- Safe points: after the input is added, after each model answer, after the calls of an answer are gated, before calls start, with their status `running`, after each call ends, and when the run stops.
- `run.done` resolves, and never rejects, with `{ status, state, response?, text?, stopReason?, error?, pending?, usage }`.

### Events of a run

An `AgentEvent` has a `type` and these fields:

| Event | Fields | When it comes |
|---|---|---|
| `start` | `run`, `step` | The run starts, or goes on; `run` is its id. |
| `model` | `step`, `event` | The model's stream gives a [chat event](#streams-of-the-chat-apis). |
| `message` | `step`, `message` | The run adds a message: an answer of the model, the results of its calls, or what `beforeStop` adds. |
| `tool_start` | `step`, `call` | A call starts: `{ id, name, input }`, with `input` as JSON text. |
| `tool_end` | `step`, `call`, `result`, `ms` | A call has its result, `{ content, error? }`, after `ms` milliseconds. |
| `retry` | `step`, `attempt`, `error` | A model call failed with `error`, `{ code, message }`, and is made again; `attempt` counts these retries from 1. |
| `pause` | `reason`, `pending` | The run paused; `pending` holds the calls that wait for an approval. |
| `end` | `status`, `stopReason?`, `error?` | The run stopped, with the status of its state. |
| `dropped` | `count` | `events()` left out so many `model` events. |

They go to `onEvent` and the run's options' `onEvent`, and to `run.events()`, an iterator for one reader that holds at most 4,096 events, dropping `model` events beyond and reporting their count with `dropped`.

- `step` counts the model's answers so far: it is 0 while the first one comes, and 1 from that answer's `message` on.

- `pause` comes once the run's last state is written, right before `end`, so whoever hears it can resume the run.
- After a `retry`, and after a `start` by which a run goes on, the model is asked again: a reader of `model` events discards those since the last `message`.
- A call that is interrupted has a `tool_start` and no `tool_end`. Its result comes in the next `message`, or its tool runs again, with another `tool_start`.

### Limits of a run

| Limit | Default | Takes | Bounds |
|---|---|---|---|
| `maxSteps` | 64 | a whole number of at least 1 | model calls in a turn |
| `maxToolCalls` | 256 | a whole number of at least 1 | calls that run in a turn |
| `maxParallelTools` | 8 | a whole number of at least 1 | calls that run at once |
| `maxContinues` | 8 | a whole number of at least 0 | turns that `beforeStop` adds in a turn |
| `modelTimeout` | 600 000 ms | 1 to 2 147 483 647 ms | each model call |
| `toolTimeout` | 120 000 ms | 1 to 2 147 483 647 ms | each call, unless its tool gives its own |
| `hookTimeout` | 30 000 ms | 1 to 2 147 483 647 ms | each hook, a `tools` function, and an `approval` function |
| `retries` | `[1000, 4000, 15000]` | an array of 0 to 2 147 483 647 ms each | the delays before each retry of a model call |
| `maxToolOutput` | 1 MiB | a whole number of at least 1 | the text and bytes of one result |
| `maxStateBytes` | 64 MiB | a whole number of at least 1 | the text and bytes of a state |

- `agent()` checks the limits when it is called. A limit left out, or given as `undefined` or `null`, takes its default; another value, `NaN`, `Infinity`, and a string included, fails `agent()` with `AI_INVALID`, whose message names the limit, its range, and the value. A whole number is a safe integer.
- The runs that an agent starts or resumes use its limits as `agent()` checked them, from a copy of its own, so a change to the definition's limits after `agent()` reaches no run. `agent.definition` stays the object that the caller gave, whose `limits` no run reads: they hold none of the defaults that the caller left out.
- Each timeout, and each wait of `retries`, waits its whole value, a fraction of a millisecond rounded up.
- Retried: `AI_VENDOR` of the types `rate_limit`, `overloaded`, `server`, and `timeout`; `RACK_TIMEOUT`, `RACK_LINK_DOWN`, and `RACK_OVERLOADED`; a model call past its timeout; and a stream that ends before its end. So a model in [another rack](../guides/connected-racks.md#without-a-connection) can work on one call twice, when the connection breaks under it.
- Beyond `maxSteps`, `maxToolCalls`, `maxContinues`, or `maxStateBytes`, the run fails with `AI_LIMIT`, naming the limit. A run fails with `AI_AGENT` for a model, a hook, or a `tools` function that throws something other than a `RackError`.

### The agent connector

`ai-agent/v1`: `start({ input, id? })`, `resume({ id, answers?, input? })`, `pause({ id, reason? })`, and `cancel({ id })` answer with the run's info, `{ id, status, steps, pending?, reason? }`; `get({ id })` with its state; `wait({ id })` with its result once it stops, within the call's timeout; `list()` with the info of every run; and the event `event` carries `{ id, seq, event }`.

`agentHost(agent, options?)` implements it for a device:

| Option | Default | What it does |
|---|---|---|
| `store` | none | an `AgentStore`, which keeps the state of each run at its safe points, and which the host reads as it starts; a store belongs to one host |
| `maxRuns` | 64 | runs that haven't ended, those that wait for an approval included, a whole number of at least 1; beyond, `start` and `resume` fail with `RACK_OVERLOADED` |
| `maxEnded` | 64 | states of ended runs kept, a whole number of at least 0, the oldest giving way |
| `events` | `"steps"` | `"all"` emits `model` events too |
| `emit` | none | sends each event, such as `ctx.emit.agent.event`; never awaited, and its failures counted in `host.dropped` |
| `log` | `console.warn` | told, as `log(message, data?)`, what the host leaves out, interrupts, or can't write; `ctx.log.warn` puts it into the rack's log |
| `stopTimeout` | 10 000 ms | how long `stop()` waits for runs to pause before it interrupts them, from 1 to 2 147 483 647 ms, a fraction of a millisecond rounded up; keep it more than 5 s below the rack's `hookTimeout`, since `stop()` then waits for the store, up to 5 s |
| `maxSnapshotBytes` | 256 MiB | the bound of `snapshot()`, a whole number of at least 1, beyond which the largest states of ended runs stay out, but for those that the store lacks |

A store has these methods, each of which may answer with a promise:

| Method | What it does |
|---|---|
| `get(id)` | gives the state that it keeps for the id, or `undefined` |
| `set(id, state)` | keeps a state for the id, in place of an earlier one |
| `delete(id)` | drops the state of the id, if it keeps one |
| `list()` | gives the ids of the states that it keeps |

- The host calls `list` and `get` as it starts, and not afterwards; `set` at each safe point of a run; and `delete` for each run that gives way beyond `maxEnded`. A run waits for each `set`, and one that fails while the run is under way fails the run.
- A state can hold bytes, such as those of an image that the user sent, which JSON doesn't keep. `pack("agent.state", state)` writes every state, and `unpack(bytes, "agent.state").value` reads it back, as [the guide's store](../guides/ai.md#an-agent-device) does.
- `agentHost()` checks the numbers among its options when it is called: one left out, or given as `undefined` or `null`, takes its default, and another value, `NaN`, `Infinity`, and a string included, fails with `AI_INVALID`.
- The host starts stopped: `host.start()` goes in `activate`, after everything else there, `host.stop()` in `deactivate`, and `host.snapshot()` and `host.restore()` in the hooks of their names. The device declares `swap: "cold"`, so that the rack holds its calls from before `stop()` until the next instance runs.
- `stop()` lets the model call or the tools' calls under way end, for up to `stopTimeout`, and interrupts those that take longer. A run that ends with them has ended, and so has one that is cancelled meanwhile. One that `pause` pauses, or whose calls that are left all wait for an approval, is paused. The host holds the others: their state is `paused`, with the reason `host stopped` and `held: true`.
- `start()` goes on with the runs that `stop()` held, and with those that a crash ended, whose states are `running`.
- With a `store`, `start()` first brings the host and its store to the same runs, each in its newest state. So the runs survive a crash, a restart, and an unplug. A store that can't be read fails the `start()` of a host without a snapshot; one with a snapshot goes on with that.
- A last state that the store hasn't got as `stop()` gives up on it, or that it refused, is in the snapshot, and the next `start()` writes it. Only a run that gave way beyond `maxEnded` before the stop isn't there: when the store refused its removal, too, as in an outage, the next instance goes on with it from the last state that the store took. Where no snapshot follows, as at a restart, an unplug, or the rack's own stop, it is lost: the next instance goes on from the last state that the store took, even with a run that had ended or was cancelled since.
- A swap can fail once the new instance's host has started, such as when another device of its group doesn't start. With a store, that costs no run that began meanwhile, and repeats no tool's call that had ended, but for a run that ended there and gave way beyond `maxEnded`. Without one, the old firmware goes on from its snapshot: what the runs did in the new instance is done again, what callers asked for there, such as a `cancel`, is undone, and the runs that began in it are gone.
- `wait` answers when its run ends, or pauses. `cancel` ends a run that is paused too.
- While the host is stopped, each call that it can't answer fails with the reason `stopped`, after 100 ms, and so does each `wait` as the host holds its run. Such a call has done nothing: its caller makes it again, and the next instance answers it. A caller inside the device can't reach that one, and holds up the swap when it asks again.
- For the subscribers of `event`, a held run is still under way: they get no `pause` and no `end` for it, and another `start` when it goes on. `seq` numbers a run's events from 1, across swaps too. When the run goes on without a snapshot, as after a crash or a restart, it begins at 1 again. After a swap that failed once the host had started, it goes on from what the old instance had sent, so it can go back, or be the next one although the new instance's events are missing. The `step` of a `start`, which counts the model calls before it, then shows how far the run is.
- A run that ended, or paused, in an instance that crashed, or that a failed swap took back, may send no `end` or `pause` for it. So ask `get` or `wait` about a run that has gone quiet. For one that no host has any more, such as after a crash without a store, they fail with the reason `unknown_run`.
- The host's own errors are `AI_AGENT` with `data.reason`: `"stopped"`, `"unknown_run"`, `"exists"`, and `"active"`.

## The container

- Each value travels as a MessagePack envelope, `{ "racku.ai": 1, kind, value }`, which `pack(kind, value)` writes and `unpack(bytes, kind?)` reads, each validating the value against its kind's schema. `packStream(kind)` and `unpackStream(kind?)` carry one envelope after another.
- The kinds: `chat.request`, `chat.response`, `chat.event`, `generation.request`, `generation.task`, `decision.request`, `decision.response`, `agent.state`, and `error`.
- The container holds nil, booleans, integers, floats, strings, binaries, arrays, and maps with string keys; [Limits](limits.md#rackuai) gives its bounds.
