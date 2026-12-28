# Decision: The chat form of racku/ai, and its converters for Anthropic Messages, OpenAI Chat Completions, and OpenAI Responses

Status: accepted

## Background

- [racku/ai](261128_012949-ai-api-formats.md) fixes what the intermediate forms share: media, extensions, vendor items, fallbacks, trust, the container, and the chat connector. This decision fixes the chat form and its three APIs, which the user named: Anthropic's Messages API, and OpenAI's Chat Completions and Responses APIs, their requests and responses, streaming and not.
- The three APIs describe one conversation in three shapes:
  - **Anthropic Messages**, `POST /v1/messages`: a top-level `system`, `messages` of the roles `user` and `assistant` whose content is a string or a list of typed blocks, tools as `input_schema` objects, tool results as blocks in user messages, and a stream of `message_start`, `content_block_start`, `content_block_delta`, `content_block_stop`, `message_delta`, and `message_stop` events.
  - **OpenAI Chat Completions**, `POST /v1/chat/completions`: `messages` of the roles `developer`, `system`, `user`, `assistant`, and `tool`, tool calls as a field of assistant messages with arguments as JSON text, a response of `choices`, and a stream of `chat.completion.chunk` deltas that ends with `data: [DONE]`.
  - **OpenAI Responses**, `POST /v1/responses`: `instructions`, and `input` as a string or a list of items, where a message, a function call, its output, and a reasoning item are each an item of their own; an `output` list of items; and a stream of typed events, from `response.created` to `response.completed`, each with a `sequence_number`.
- Each of them has fields and content types that the others lack, such as Anthropic's server tools, thinking blocks with signatures, and cache control; Chat Completions' `n`, `seed`, `logprobs`, and audio; and Responses' stored state, `previous_response_id`, and hosted tools.
- Anthropic's API version `2026-10-21`, the default of its SDKs since that release, refuses `temperature`, `top_p`, and `top_k` on every model, a `document` block directly in an `assistant` message, and a `text` block with `citations` in a `user` message. Version `2023-06-01` accepts them.
- On OpenAI's models, setting a reasoning effort turns reasoning on, and the effort `none` turns it off. On Anthropic's, `thinking` turns it on or off, and `output_config.effort` sets how much; on Opus 4.7 and 4.8, a request without `thinking` doesn't think.

## Decision

### APIs and functions

| Id | API | Endpoint |
|---|---|---|
| `anthropic.messages` | Anthropic Messages | `POST /v1/messages` |
| `openai.chat` | OpenAI Chat Completions | `POST /v1/chat/completions` |
| `openai.responses` | OpenAI Responses | `POST /v1/responses` |

- `readChatRequest(api, body)` and `writeChatRequest(api, request, options?)`, the bodies of requests.
- `readChatResponse(api, body)` and `writeChatResponse(api, response, options?)`, the bodies of responses that don't stream.
- `readChatStream(api)` and `writeChatStream(api, options?)`, stream readers and writers. A reader's `push(event)` takes one server-sent event and returns the events of the form it yields; a writer's `push(event)` takes an event of the form and returns the server-sent events to send. `end()` closes either and returns what remains.
- `convertChatRequest(from, to, body, options?)`, `convertChatResponse(from, to, body, options?)`, and `convertChatStream(from, to, options?)`, the last a `TransformStream` from the bytes of one API's stream to the bytes of another's.
- `collectChat()`, which collects the events of a stream into the response they describe, and `chatEvents(response)`, which gives the events that describe a response. Between them, a stream can answer a request that doesn't stream, and the other way.
- `readError(api, body, status?)` and `writeError(api, error)`, of [Errors](261128_012949-ai-api-formats.md#errors), cover the three APIs: Anthropic's `{ type: "error", error: { type, message }, request_id }` and OpenAI's `{ error: { message, type, param, code } }`, with the statuses that each gives its error types.
- Options of the writers:
  - `fallback`, of [Equivalents and fallbacks](261128_012949-ai-api-formats.md#equivalents-and-fallbacks);
  - `anthropicVersion`, `"2026-10-21"` by default or `"2023-06-01"`: the version of Anthropic's API that the request is for. The caller sends the same version in its `anthropic-version` header. What a model refuses on its own, such as sampling parameters, `budget_tokens`, a forced `tool_choice`, or disabled thinking on some models, is the vendor's check, not the writer's;
  - `includeUsage`, `false` by default: whether the Chat Completions stream writer sends the closing chunk of usage that `stream_options.include_usage` asks for;
  - `maxBytes`, 64 MiB by default: how much a stream writer, or `collectChat()`, holds of what it repeats or collects.

### The form

```ts
interface ChatRequest {
  model?: string;
  system?: ChatPart[];                 // instructions before the conversation
  messages: (ChatMessage | VendorItem)[];
  tools?: ChatTool[];
  toolChoice?: { type: "auto" | "none" | "required" } | { type: "tool"; name: string };
  parallelToolCalls?: boolean;
  maxOutputTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  stop?: string[];
  reasoning?: {
    effort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
    enabled?: boolean;
    budgetTokens?: number;
    summary?: "none" | "auto" | "concise" | "detailed";
  };
  output?: {
    format?:
      | { type: "text" }
      | { type: "json" }
      | { type: "json_schema"; name?: string; description?: string; schema: object; strict?: boolean };
    verbosity?: "low" | "medium" | "high";
  };
  userId?: string;                     // the end user, for the vendor's abuse detection
  stream?: boolean;
  extensions?: Extensions;
}

interface ChatMessage {
  role: "system" | "developer" | "user" | "assistant";
  content: ChatPart[];
  extensions?: Extensions;
}

type ChatPart =                        // each part but a vendor item also has extensions
  | { type: "text"; text: string; citations?: ChatCitation[] }
  | { type: "image"; source: Media; detail?: string }
  | { type: "audio"; source: Media }
  | { type: "file"; source: Media; filename?: string; title?: string }
  | { type: "reasoning"; api: string; text?: string; summary?: string[]; signature?: string; encrypted?: string }
  | { type: "tool_call"; id: string; name: string; input: string; freeform?: boolean }
  | { type: "tool_result"; id: string; content: ChatPart[]; error?: boolean }
  | { type: "refusal"; text: string }
  | VendorItem;

type ChatCitation =
  | { type: "url"; url: string; title?: string; citedText?: string; start?: number; end?: number; extensions?: Extensions }
  | VendorItem;

type ChatTool =
  | { type: "function"; name: string; description?: string; parameters?: object; strict?: boolean; extensions?: Extensions }
  | { type: "freeform"; name: string; description?: string; format?: object; extensions?: Extensions }
  | VendorItem;

interface ChatResponse {
  id?: string;
  model?: string;
  created?: number;                    // Unix time in seconds
  choices: ChatChoice[];
  usage?: ChatUsage;
  error?: AiError;                     // a response that failed, as Responses reports one
  extensions?: Extensions;
}

interface ChatChoice {
  content: ChatPart[];
  stopReason?: "end" | "max_tokens" | "stop_sequence" | "tool_calls" | "content_filter" | "pause" | "context_limit";
  stopSequence?: string;
  extensions?: Extensions;
}

interface ChatUsage {
  inputTokens?: number;                // every input token, cached ones included
  outputTokens?: number;               // every output token, reasoning included
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  extensions?: Extensions;
}
```

- A freeform tool's `format` has Responses' flat shape, `{ type: "text" }` or `{ type: "grammar", syntax, definition }`; Chat Completions nests the grammar as `{ type: "grammar", grammar: { syntax, definition } }`, which its reader and writer convert.
- A tool call's `input` is the text of its arguments: JSON text of an object for a function, and free text for a freeform tool, whose `freeform` is `true`. OpenAI calls freeform tools `custom`, while Anthropic's `custom` tools are function tools, so the form names neither. Writers for Anthropic parse the input, and write empty input as `{}`; input that isn't the JSON text of an object has no equivalent there.
- A reasoning part names the API whose signature or encrypted content it carries, since only that API reads them back. It goes back to that API exactly as it came, an empty `text` included, as Anthropic's thinking has it when its display is `omitted`.
- Tool results are parts of user messages. Readers put each run of Chat Completions' consecutive `tool` messages, and each run of Responses' outputs of calls, into one user message, as Anthropic wants the results of parallel calls in one message.
- `system` holds instructions that come before the conversation: Anthropic's top-level `system` and Responses' `instructions`. Messages of the roles `system` and `developer` hold the others.

### Stream events

```ts
type ChatStreamEvent =
  | { type: "start"; id?: string; model?: string; created?: number; usage?: ChatUsage; extensions?: Extensions }
  | { type: "part"; choice?: number; index: number; part: ChatPart }
  | { type: "delta"; choice?: number; index: number; field: "text" | "input" | "summary" | "signature"; text: string; summary?: number }
  | { type: "citation"; choice?: number; index: number; citation: ChatCitation }
  | { type: "part_end"; choice?: number; index: number; part?: ChatPart }
  | { type: "finish"; choice?: number; stopReason?: ChatChoice["stopReason"]; stopSequence?: string; extensions?: Extensions }
  | { type: "usage"; usage: ChatUsage }
  | { type: "end"; extensions?: Extensions }
  | { type: "error"; error: AiError }
  | VendorItem;
```

- `index` counts the parts of a choice, from 0, in the order they begin; `choice` is 0 when absent.
- A `part` event carries the part as it begins, empty: a text, refusal, or reasoning part without text, or a tool call with its id and name and empty input. `delta` events add every piece of content: to the text of a text, refusal, or reasoning part, to the `input` of a tool call, to a `summary` by its index, or to a `signature`. A vendor part, which has no deltas, arrives whole. `part_end` closes the part, with the whole part when the API repeats it, such as a vendor part's final state.
- `usage` reports the usage so far, and may come more than once.
- `end` closes the stream. An `error` event is its last event but for an `end`, which may follow it: Anthropic's stream ends with its `error` event, and Responses' `error` event is usually followed by `response.failed`. A reader's `end()` fails with `AI_INVALID` before either. After an `error` event, writers write nothing more, except that the Responses writer closes with `response.failed`.
- Every event but a vendor item may carry the fields of its vendor event that it doesn't map, as `extensions`. An event of the vendor that maps to no event of the form becomes a vendor item.

### Fields that an API requires

- Requests: `model` for each API, and `max_tokens` for Anthropic. A form without them gives unmapped items of the kind `required`, which fail by default; the simplest answer is to set `model` and `maxOutputTokens` on the form before writing.
- Responses and streams: `model` for each API, also a `required` item. An id and a time of creation that the form lacks, the writer fills with an id of the API's style, such as `msg_` and 24 random characters, and with the current time.
- Fields that an API's response always has, the writer writes even when the form gives them no value: Anthropic's `stop_sequence` as `null`; Chat Completions' `content`, `refusal`, and `logprobs` as `null`; and the fields that Responses' object repeats from its request, such as `tools`, `tool_choice`, `temperature`, and `instructions`, with the values of a request that didn't set them, unless the response's extensions give them.

### Anthropic Messages

Requests:

| Anthropic | Form |
|---|---|
| `model`, `max_tokens`, `stop_sequences`, `stream` | `model`, `maxOutputTokens`, `stop`, `stream` |
| `system`, a string or text blocks | `system`, text parts |
| `messages[].role`: `user`, `assistant`, and `system` between turns | `messages[].role` |
| content as a string | one text part |
| `text`, with `citations` | text part; `web_search_result_location` citations as `url` citations, others as vendor items |
| `image`, with a `base64`, `url`, or `file` source | image part, with `data`, `url`, or `file` media |
| `document`, with a `base64`, `text`, `url`, or `file` source, and a `title` | file part, with `data`, `text`, `url`, or `file` media, and `title` |
| `tool_use` | tool call, with the JSON text of `input` |
| `tool_result`, with `is_error` | tool result, with `error` |
| `thinking`, with `signature`; `redacted_thinking`, with `data` | reasoning part with `text` and `signature`; with `encrypted` |
| `tools[]` without a `type`, or with `"custom"`, with `strict` | function tool, `input_schema` as `parameters`, with `strict` |
| `tool_choice` `auto`, `any`, `tool`, `none`; `disable_parallel_tool_use` | `toolChoice` `auto`, `required`, `tool`, `none`; `parallelToolCalls: false` |
| `temperature`, `top_p`, `top_k` | `temperature`, `topP`, `topK` |
| `thinking`: `enabled` with `budget_tokens`, `adaptive`, `disabled`; `display` `summarized` or `omitted` | `reasoning.enabled` and `budgetTokens`; `reasoning.summary` `auto` or `none` |
| `output_config.effort`, `output_config.format` | `reasoning.effort`, `output.format` of type `json_schema` |
| `metadata.user_id` | `userId` |

- Everything else is an extension: other content blocks are vendor items, such as server tool uses and their results, documents of `content` sources, and search results; other tools are vendor tools, such as server tools; and other fields are extension fields, such as `cache_control` on a block or on the request, `service_tier`, `container`, `mcp_servers`, `context_management`, `speed`, `inference_geo`, `fallbacks`, `thread`, `output_config.task_budget`, and `thinking` types that the form doesn't have.
- The writer puts `system` and every leading message of the role `system` or `developer` into the top-level `system`, and writes later ones as messages of the role `system`.
- Values: effort `minimal` becomes `low`; effort `none` becomes `thinking: { type: "disabled" }` when `reasoning.enabled` is absent; `reasoning.enabled: true` without `budgetTokens` becomes `thinking: { type: "adaptive" }`; summaries `concise` and `detailed` become `display: "summarized"`; `toolChoice` `required` becomes `any`.
- With `anthropicVersion: "2026-10-21"`, these have no equivalent: `temperature`, `topP`, and `topK`, which drop; a file part in an assistant message, which fails; and citations of a text part in a user message, which drop.

Responses: `id`, `model`, `content`, `stop_reason`, `stop_sequence`, and `usage` map to the response's `id`, `model`, its one choice's content, stop reason, and stop sequence, and its usage; `stop_details` and the other fields are extensions. The writer writes `type: "message"` and `role: "assistant"`.

Streams: `message_start` is `start`; `content_block_start` is `part`; the deltas `text_delta`, `thinking_delta`, `input_json_delta`, and `signature_delta` are `delta` events of the fields `text`, `text`, `input`, and `signature`; `citations_delta` is `citation`; `content_block_stop` is `part_end`; `message_delta` is `finish` and `usage`; `message_stop` is `end`; `error` is `error`; and `ping` and every other event are vendor items. The writer sends `message_delta` at `end`, with the stop reason and the usage it received.

### OpenAI Chat Completions

Requests:

| Chat Completions | Form |
|---|---|
| `model`, `stream`, `temperature`, `top_p`, `parallel_tool_calls` | the same fields in camelCase |
| `max_completion_tokens`, or the deprecated `max_tokens` without it | `maxOutputTokens` |
| `stop`, a string or a list | `stop` |
| messages of the roles `system`, `developer`, `user`, `assistant` | messages of those roles |
| a run of messages of the role `tool`, with `tool_call_id` | a user message with their tool results |
| content as a string, or parts `text`, `image_url` with `detail`, `input_audio`, `file`, `refusal` | text, image with `detail`, audio, file, and refusal parts |
| `refusal` and `tool_calls` of an assistant message, of the types `function` and `custom` | a refusal part and tool calls, `custom` ones with `freeform: true` |
| `tools[]` of the types `function` and `custom` | function and freeform tools |
| `tool_choice` `none`, `auto`, `required`, or a named function or `custom` tool | `toolChoice` |
| `reasoning_effort`, of which `max` is the newest | `reasoning.effort`, with `reasoning.enabled` `false` for `none` and `true` for the others |
| `verbosity`, `response_format` | `output.verbosity`, `output.format` |
| `safety_identifier` | `userId` |

- Other fields are extension fields, such as `n`, `seed`, `logprobs`, `top_logprobs`, `logit_bias`, `presence_penalty`, `frequency_penalty`, `modalities`, `audio`, `prediction`, `web_search_options`, `moderation`, `store`, `metadata`, `service_tier`, `prompt_cache_key`, `prompt_cache_options`, `prompt_cache_retention`, `user`, and `stream_options`; and so are a message's `name`, an assistant message's `audio`, and a part's `prompt_cache_breakpoint`. Messages of the deprecated role `function` are vendor items.
- The writer puts `system` into a leading message of the role `system`, and the tool results of a user message into `tool` messages, before a user message with the rest of its parts.
- Values: `reasoning.enabled: false` becomes effort `none` when `reasoning.effort` is absent, and `reasoning.enabled: true` alone is the API's default; a JSON schema without a name gets the name `response`.
- Equivalents between the extensions of Chat Completions and Responses: `store`, `metadata`, `service_tier`, `moderation`, `prompt_cache_key`, `prompt_cache_options`, `prompt_cache_retention`, `top_logprobs`, `user`, and a part's `prompt_cache_breakpoint`.

Responses: a response's `id`, `model`, `created`, `choices[].message`, `finish_reason`, and `usage` map to the form; `annotations` of type `url_citation` become `url` citations of the text part whose range they give; `logprobs`, `system_fingerprint`, `service_tier`, and the other fields are extensions. The writer joins a choice's text parts into its `content`, with the ranges of their citations moved into it, and writes the choice's refusal parts as its `refusal`.

Streams: the first chunk is `start`; `content`, `refusal`, and each index of `tool_calls` in a choice's `delta`, of the types `function` and `custom`, begin a part on their first non-empty value, and add `delta` events after; `finish_reason` closes the choice's open parts and is `finish`; the chunk of usage is `usage`; a chunk of `error` is `error`; and `[DONE]` is `end`. Fields of a chunk that don't map, such as `system_fingerprint`, `service_tier`, and `obfuscation`, are extensions of the first event the chunk yields, and a chunk that yields no event, such as one of `moderation` or of audio, is a vendor item.

### OpenAI Responses

Requests:

| Responses | Form |
|---|---|
| `model`, `stream`, `temperature`, `top_p`, `parallel_tool_calls`, `max_output_tokens` | `model`, `stream`, `temperature`, `topP`, `parallelToolCalls`, `maxOutputTokens` |
| `instructions` | `system`, one text part |
| `input` as a string | one user message |
| a message item of any role, with `input_text`, `input_image` with `detail`, `input_file`, `output_text` with `annotations`, and `refusal` content | a message with text, image with `detail`, file, and refusal parts |
| `function_call` and `custom_tool_call` items | tool calls in an assistant message, by `call_id`, `custom_tool_call`s with `freeform: true` |
| `function_call_output` and `custom_tool_call_output` items, whose `output` is a string or a list of `input_text`, `input_image`, and `input_file` | tool results in a user message, by `call_id` |
| `reasoning` items, with `summary`, `content`, and `encrypted_content` | reasoning parts with `summary`, `text`, and `encrypted` |
| `tools[]` of the types `function` and `custom` | function and freeform tools |
| `tool_choice` `none`, `auto`, `required`, or a named function or `custom` tool | `toolChoice` |
| `reasoning.effort`, `reasoning.summary` | `reasoning.effort`, with `reasoning.enabled` as for Chat Completions; `reasoning.summary` |
| `text.format`, `text.verbosity` | `output.format`, `output.verbosity` |
| `safety_identifier` | `userId` |

- Items of other types are vendor items, such as hosted tool calls, `item_reference`, `compaction`, `configuration_update`, `additional_tools`, `program`, and the items of tool search and of the multi-agent beta: parts of a run of assistant parts when they are output, and messages of the list otherwise; so is an output of a call without a `call_id`. Tools of other types are vendor tools, such as `web_search`, `file_search`, `computer`, `mcp`, `code_interpreter`, `image_generation`, `shell`, `apply_patch`, `namespace`, and `tool_search`.
- The `type`, `id`, and `status` of items are extensions of their parts. The writer writes consecutive text and refusal parts of an assistant message as one message item while they carry the same item id, or none, and starts a new item where the id changes; it writes each tool call, tool result, reasoning part, and vendor part as an item of its own.
- Other fields are extension fields, such as `include`, `store`, `metadata`, `service_tier`, `moderation`, `prompt_cache_key`, `prompt_cache_options`, `prompt_cache_retention`, `background`, `background_options`, `previous_response_id`, `conversation`, `prompt`, `context_management`, `truncation`, `max_tool_calls`, `top_logprobs`, `access_programs`, `image`, `user`, `stream_options`, and `reasoning.mode` and `reasoning.context`; and so are a message's `phase` and a part's `prompt_cache_breakpoint`.
- The writer writes `system` as `instructions`, joining several text parts with blank lines, and an image without `detail` with `detail: "auto"`, which the API requires. From GPT-6.2 on, OpenAI appends `instructions` after the input; a caller that wants its instructions first moves them into a leading message of the role `developer` before writing.

Responses: `id`, `model`, `created_at`, `output`, `usage`, and `error` map to the form, with the stop reason from `status`, `incomplete_details.reason`, and the calls in `output`; output items of other types than messages, calls, and reasoning are vendor parts; the echo of the request's parameters and the other fields are extensions. The writer writes `object: "response"` and the status that the stop reason gives.

Streams: `response.created` is `start`; `response.output_item.added` and `response.content_part.added` begin parts; `response.output_text.delta`, `response.refusal.delta`, `response.function_call_arguments.delta`, `response.custom_tool_call_input.delta`, `response.reasoning_text.delta`, and `response.reasoning_summary_text.delta` are `delta` events; `response.output_text.annotation.added` is `citation`; `response.output_item.done` is `part_end` with the whole part; and `response.completed` and `response.incomplete` are `finish`, `usage`, and `end`; `error`, in its flat and its nested form, is `error`; and `response.failed` is `error`, unless an `error` came before it, and `end`. The events that only repeat what came before, such as `response.in_progress` and the `.done` events of text, are left out by the reader and rebuilt by the writer, with `sequence_number`s of its own, from 0. Items of other types begin and end as vendor parts, and their events are vendor items.

### Stop reasons

| Anthropic | Form | Chat Completions | Responses |
|---|---|---|---|
| `end_turn` | `end` | `stop` | `completed` |
| `max_tokens` | `max_tokens` | `length` | `incomplete`, `max_output_tokens` |
| `stop_sequence` | `stop_sequence` | `stop` | `completed` |
| `tool_use` | `tool_calls` | `tool_calls`, and the deprecated `function_call` | `completed`, with calls in `output` |
| `refusal` | `content_filter` | `content_filter` | `incomplete`, `content_filter` |
| `pause_turn` | `pause` | none | none |
| `model_context_window_exceeded` | `context_limit` | `length` | `incomplete`, `max_output_tokens` |

- The form maps to each API by its row. A reader takes the first row that holds the API's value, so Chat Completions' `stop` reads as `end` and `length` as `max_tokens`.
- Anthropic's `refusal` is the vendor's classifier declining, which OpenAI reports as `content_filter`; a model that answers with a refusal of its own ends with `end`, and its text is a refusal part.
- `pause` has no equivalent in Chat Completions and Responses: it says that a turn isn't finished, and no value of theirs says so.

### Usage

- Anthropic's `input_tokens` counts neither cache reads nor cache writes: the form's `inputTokens` is the sum of `input_tokens`, `cache_creation_input_tokens`, and `cache_read_input_tokens`, and the writer subtracts them again.
- Chat Completions' `prompt_tokens`, `completion_tokens`, `total_tokens`, `prompt_tokens_details.cached_tokens`, `prompt_tokens_details.cache_write_tokens`, and `completion_tokens_details.reasoning_tokens`, and Responses' `input_tokens`, `output_tokens`, `total_tokens`, `input_tokens_details.cached_tokens`, `input_tokens_details.cache_write_tokens`, and `output_tokens_details.reasoning_tokens`, map to the form's fields of the same meaning: OpenAI's input tokens count cache reads and cache writes, as the form's do. The other fields of usage are extensions, such as the lifetimes of cache writes, whose 30 minutes and 12 hours aren't Anthropic's 5 minutes and 1 hour.
- OpenAI's writers write `totalTokens`, or, when the form lacks it, the sum of `inputTokens` and `outputTokens`.

### What fails without a fallback

- Fail:
  - the stop reason `pause`, for Chat Completions and Responses;
  - `stop`, for Responses, since a client relies on where its stop sequences cut the text;
  - content that a role can't hold, such as an image in a system message;
  - audio, for Anthropic and Responses;
  - files that only another vendor stores, and documents given as text, for Chat Completions and Responses;
  - tool results with images or files, for Chat Completions;
  - freeform tools and their calls, and tool calls whose input isn't an object, for Anthropic;
  - refusal parts, for Anthropic;
  - vendor parts, vendor messages, and vendor tools of another API, and items of types that the writer doesn't know;
  - `output.format` of type `json`, for Anthropic;
  - more than one choice, for Anthropic and Responses;
  - a response's `error`, for Anthropic and Chat Completions;
  - with `anthropicVersion: "2026-10-21"`, a file part in an assistant message;
  - the extension fields `previous_response_id`, `conversation`, `prompt`, `background`, and `background_options` of Responses; `mcp_servers`, `container`, and `thread` of Anthropic; and, of Chat Completions, `n` above 1, `modalities` other than text alone, `audio`, `web_search_options`, and the `audio` of assistant messages;
  - fields that an API requires and the form lacks.
- Drop: every other unmapped field and extension field, such as `topK`, `seed`, sampling parameters for Anthropic's version `2026-10-21`, a JSON schema's `name`, `description`, and `strict` for Anthropic, `detail` of images for Anthropic, citations that the target can't carry, vendor citations of another API and citations in user messages for Anthropic's version `2026-10-21` included, tool results' `error` for OpenAI, `budgetTokens` for OpenAI, cache control, `userId` where no field holds it, and usage details; reasoning parts of another API, since only the API that wrote them reads them; and vendor events of another API in streams, such as Anthropic's `ping`.

### Normalizations

A round trip through an API gives its input back except for these, which the tests apply to their fixtures through a normalizer:

- A list that holds one text part without citations or extensions is written as a string, where the API takes a string: the content of a message, Anthropic's `system` and the content of its tool results, Chat Completions' content of `tool` messages, and Responses' `instructions`, `input` when it is one user message, and the output of a call. So a string reads and writes back as a string, and a list of one plain text part writes back as a string.
- Responses' `instructions` hold several text parts joined with blank lines.
- A Chat Completions response holds a choice's text parts joined into one `content`.
- A Chat Completions assistant message without text has `content: null`.
- Chat Completions' deprecated `max_tokens` is written as `max_completion_tokens`, a `stop` string as a list of one, and a chunk's `usage: null` is left out.
- Fields that a response always has are written with `null` or the values of [Fields that an API requires](#fields-that-an-api-requires) when its input lacked them.
- A Responses image without `detail` is written with `detail: "auto"`.
- Responses' streams have the events that the reader leaves out rebuilt, with `sequence_number`s of the writer's own, from 0.

### Bounds

- A stream reader and a stream writer each hold at most 128 choices and 4,096 parts per choice; an event beyond them fails with `AI_LIMIT`. An event for a part that hasn't begun, or that has ended, fails with `AI_INVALID`.
- `collectChat()` and the Responses stream writer, which repeats a whole response in its closing event, hold at most `maxBytes` of text, input, and parts, 64 MiB by default, and fail with `AI_LIMIT` beyond.
- A request's `n` is checked by the vendor, up to 128 for Chat Completions; a response with more choices than a stream may hold reads, but can't stream.

### What can go wrong

- A stream that ends before `end`, or before an `error` event: `end()` fails with `AI_INVALID`, and `collectChat()` gives no response.
- A stream writer meets an item without an equivalent that fails: it throws at that event, and `convertChatStream` writes the target's error event, then closes.
- A tool call's input that isn't JSON, written for Anthropic: `AI_UNMAPPED`, unless the fallback replaces it.
- A part's events that come out of order, or for a choice beyond the bound: `AI_INVALID` or `AI_LIMIT`, at that event.

### Tests

- Fixtures of each API's requests, responses, streams, and errors, from first-party documentation, cover every row of the tables above.
- A round trip through each API gives the fixture back, through the normalizer of [Normalizations](#normalizations).
- Conversions between each pair of APIs give the expected bodies and events, including tool calls and their results across turns, images, files, reasoning, and streams with text and tool calls.
- Every item of [What fails without a fallback](#what-fails-without-a-fallback) reaches the fallback with its default, and each answer of the fallback does what [Equivalents and fallbacks](261128_012949-ai-api-formats.md#equivalents-and-fallbacks) says.
- Values that a reader can't map stay in the extensions, and go back to their API unchanged.
- Streams split at every byte convert to the same events; a stream cut before its end fails at `end()`; an `error` event ends a stream; malformed events and events out of order fail with `AI_INVALID`; and a failure in the middle of `convertChatStream` gives the target's error event.
- `collectChat()` of `chatEvents(response)` gives the response back, for a response of each API, and each bound fails as [Bounds](#bounds) says.

## Evidence

- OpenAI's formats were checked on 2026-11-28 against the type definitions of `openai-node` 7.65.0, released on 2026-11-26, the OpenAPI specification at commit `4f17927eb7` of `openai/openai-openapi`, from 2026-11-27, and the documentation at `developers.openai.com/api/docs`, with a diff of the type definitions of `openai-node` 6.25.0, from 2026-02-24, for what changed since March. What changed since then and matters here:
  - `reasoning_effort` and `reasoning.effort` gained `max` on 2026-07-09, so the efforts of the form and of OpenAI are the same;
  - both APIs report `cache_write_tokens` in their usage since 2026-07-09, and gained `prompt_cache_options` and parts' `prompt_cache_breakpoint`;
  - Responses has no audio input, which exists only in Chat Completions;
  - `function_call_output.call_id` became optional on 2026-08-26, and `response.function_call_arguments.done` lost its `name` on 2026-09-04;
  - Chat Completions streams calls of `custom` tools since 2026-08-17, which its specification doesn't list yet;
  - Responses' output may hold outputs of calls since 2026-03-25, and gained items such as `compaction`, `configuration_update`, `additional_tools`, and `program`.
- Anthropic's formats, and its version `2026-10-21`, were checked against the Claude API reference that Claude Code bundles, cached on 2026-11-03.
- No live calls were made: no key was at hand, and calling a vendor is an outward action. The recorded stream of Chat Completions that the tests use comes from `openai-python`'s test snapshots of 2024; the streams of Responses come from the specification's example and from its schemas.

## Alternatives

- **Tool results as messages of a role `tool`**, as Chat Completions has them: Anthropic and Responses put results next to other content, and a role of its own would make every writer for them merge messages. As parts, only the Chat Completions writer splits them out.
- **The arguments of tool calls as parsed objects**: Anthropic's would round-trip as they are, but Chat Completions and Responses send JSON text, which a model may leave invalid. Keeping the text loses nothing, and the Anthropic writer parses it.
- **`system` only as messages**: Responses' `instructions` and a system message in its `input` would read alike, and the writer couldn't give either back.
- **A stop reason `refusal` besides `content_filter`**: Anthropic's `refusal` and OpenAI's `content_filter` both report the vendor declining, and two values would let one API's value read back as another.
- **One stop reason for each vendor value**: the form would hold values that only one API has. The table maps the nearest values instead, and `pause`, which has none, goes through the fallback.
- **Effort alone, for Anthropic**: an OpenAI request with an effort would then not think on Anthropic's models where thinking is off by default. OpenAI's readers turn `reasoning.enabled` on instead, as the effort does there, and an Anthropic request with an effort and no `thinking` round-trips as it is.
- **Streams of the form as the vendor's events, wrapped**: no conversion would be lost, but every consumer would still need to know all three event models.

## Impact

- The chat form and its schemas become the contract of `ai-chat/v1`.
- The three modules need updates as the APIs change; until a module maps a new field or block, it travels as an extension or a vendor item.
- Follow-up work: more chat APIs, such as Google's Gemini `generateContent`, in a decision of their own.

## Confirmation

- The Agent accepted this decision on 2026-11-28 under the user's authorization of that day, "You can make the decisions yourself; just keep proper records.", which covers this piece of work only.
- Before accepting, the Agent referred the hard choices of the form to the review model the user designates, Fable. Fable kept tool results as parts, tool calls' input as text, `system` with the roles `system` and `developer`, reasoning parts bound to their API, and the model of stream events, and asked for changes that the decision makes:
  - one stop reason, `content_filter`, for Anthropic's `refusal` and OpenAI's `content_filter`, and `pause` through the fallback;
  - `freeform` in place of `custom`, since Anthropic's `custom` tools are function tools;
  - runs of `tool` messages read into one user message; empty input written as `{}`; reasoning parts written back exactly, an empty text included; parts that begin empty;
  - an `error` event that ends a stream, and a failure in the middle of `convertChatStream` that writes the target's error event;
  - with version `2026-10-21`, files in assistant messages and citations in user messages without an equivalent;
  - stop sequences for Responses, `n` above 1, audio, and web search options for Chat Completions failing by default, and vendor events of streams dropping;
  - an effort from OpenAI turning `reasoning.enabled` on, which the Anthropic writer writes as adaptive thinking;
  - `strict` of Anthropic's tools mapped, item boundaries of Responses stated, `total_tokens` computed, an exhaustive list of normalizations, and bounds of its own.
- The OpenAI mappings were then checked against OpenAI's current type definitions, specification, and documentation, as [Evidence](#evidence) says, and follow them.


## Implementation

- The form and its schemas are in `src/ai/chat/form.ts`; the three APIs in `src/ai/chat/anthropic.ts`, `openai-chat.ts`, and `openai-responses.ts`, with OpenAI's error bodies in `openai-errors.ts` and the helpers they share in `shared.ts`; the functions of [APIs and functions](#apis-and-functions) in `src/ai/chat/index.ts`.
- Writing the fixtures back showed four more normalizations, which the tests' normalizers apply and the reference lists with the others. The Agent recorded them here on 2026-11-28, before this decision's first commit, under the authorization of [Confirmation](#confirmation):
  - Chat Completions: an assistant message whose content holds only refusal parts is written with `content: null`, and the parts' text joined as `refusal`.
  - Chat Completions' streams: each event of the form is written as a chunk of its own, so a chunk that carried several, such as a role and the first text, comes back as one chunk for each.
  - Anthropic's streams: a thinking block's `content_block_start` is written without `signature`, which its `signature_delta` carries.
  - Responses' requests: an assistant message without an id, whose content is plain text, is written in the short form `{ role: "assistant", content }`.
- The extensions of a stream event hold the fields of the vendor object that the event comes from, in that object's shape: for Chat Completions, the fields of the chunk's choice are a list of one under `choices`.
  - A response holds them elsewhere, so `collectChat()` and `chatEvents()` move them, by `responseFields()` and `finishFields()` of `openai-chat.ts`, since 2026-12-27. Before, `collectChat()` put them into the response as they were. Of a stream as OpenAI sends it, whose first chunk holds an empty `content`, the writer then wrote `choices: [{ delta: { content: "" } }]` in place of the answer, as [issue #31](https://github.com/DreamZora/racku/issues/31) reported. What the first chunk's choice holds, and the `obfuscation` of a chunk, belong to no response. `test/ai-chat-streams.test.ts` tests both ways, and that the collected stream of each API writes back.
- **The chat of other vendors,** since 2026-12-28, by [the decision on it](261227_204509-ai-chat-of-other-vendors.md), which comes first over the places here that [it names](261227_204509-ai-chat-of-other-vendors.md#what-this-comes-first-over): a model's reasoning in Chat Completions, whole and streamed, is a reasoning part, whose `field` says where its message holds it; the lists in an answer's content, and calls without an `index`; the errors inside answers of status 200, and the finish reasons that stand for one; `[DONE]` in every stream; an empty `signature` in a thinking block that has none; and another API's fields that set nothing drop by default.
