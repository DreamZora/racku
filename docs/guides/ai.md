# AI formats

`racku/ai` holds intermediate forms of AI APIs, readers and writers between them and the formats of vendors, functions and a device that send requests to a [vendor](#vendors), a MessagePack container for the forms, connectors through which devices pass them, and [an agent](#an-agent) that calls tools. It keeps no keys: a caller holds the setting of its vendor, key included, and passes it with each request. [The reference of AI formats](../reference/ai.md) lists what maps to what, API by API.

## The forms

A form is plain data: objects, lists, strings, finite numbers, booleans, `null`, and `Uint8Array` for bytes, so it survives `structuredClone`, the backplane, and the [container](#the-container). The chat form describes the conversations of three APIs:

| Id | API |
|---|---|
| `anthropic.messages` | Anthropic's Messages API, `POST /v1/messages` |
| `openai.chat` | OpenAI's Chat Completions, `POST /v1/chat/completions` |
| `openai.responses` | OpenAI's Responses, `POST /v1/responses` |

- `ChatRequest` holds `model`, `system`, `messages`, `tools`, `toolChoice`, `maxOutputTokens`, sampling, `stop`, `reasoning`, `output`, `userId`, and `stream`. A message has a role, `system`, `developer`, `user`, or `assistant`, and parts: text, images, audio, files, reasoning, tool calls, tool results, and refusals. Tool results are parts of user messages, wherever the API puts them.
- `ChatResponse` holds `choices`, each with its parts and its `stopReason`, and `usage`, whose `inputTokens` count cache reads and writes.
- Fields that one API has and the others don't go to `extensions`, under the API's id and its own names: `{ "openai.chat": { seed: 7 } }`.
- Items that the form has no type for, such as the blocks of Anthropic's server tools, are vendor items, `{ type: "vendor", api, value }`, which keep the vendor's JSON whole.
- Media are `{ type: "url", url }`, `{ type: "data", data, mediaType }`, `{ type: "file", id, vendor }`, or `{ type: "text", text }`. Readers decode base64 and data URLs into bytes, and writers encode them as the target wants.
- Two more forms follow the same rules: the generation form, for fourteen APIs of images and videos, in [Generating images and videos](#generating-images-and-videos), and the decision form, for five decision services, in [Decisions](#decisions). [An agent](#an-agent) runs a chat model that calls tools in turns.

## Reading and writing

```ts
import { convertChatRequest, readChatRequest, writeChatRequest } from "racku/ai";

const form = readChatRequest("openai.chat", body);
form.maxOutputTokens ??= 1024; // Anthropic requires a limit
const anthropic = writeChatRequest("anthropic.messages", form);
// The same in one call:
const again = convertChatRequest("openai.chat", "anthropic.messages", { ...body, max_completion_tokens: 1024 });
```

- `readChatRequest(api, body)` and `readChatResponse(api, body)` read a body into the form, and `writeChatRequest(api, form, options?)` and `writeChatResponse(api, form, options?)` write it. `convertChatRequest(from, to, body, options?)` and `convertChatResponse` do both.
- A reader keeps what it can't map: a field it doesn't know, or whose value has a type it can't map, stays in the extensions, and a block it doesn't know becomes a vendor item, so a vendor's new fields go back to that vendor unchanged. It fails with `AI_INVALID` only for a body that isn't the API's structure at all, such as messages that aren't a list.
- A writer validates the form first, and fails with `AI_INVALID` when it doesn't fit.
- A round trip through the same API gives the body back, apart from the normalizations that [the reference](../reference/ai.md#normalizations) lists, such as a content list of one plain text part written as a string.

## Equivalents and fallbacks

A writer writes every common field that the API has an equivalent for, such as stop reasons and efforts, and the API's own extensions. Everything else is an unmapped item, which goes to the `fallback` of the writer's options:

```ts
import { writeChatRequest } from "racku/ai";

const body = writeChatRequest("anthropic.messages", form, {
  fallback: (item) => {
    // Audio has no equivalent in Anthropic's API; describe it instead.
    if (item.kind === "item" && (item.value as { type?: string }).type === "audio") {
      return { replace: { type: "text", text: "[audio omitted]" } };
    }
    return undefined; // the item's default
  },
});
```

The fallback gets `{ api, kind, path, value, otherwise }`, synchronously, for each item in the order of the output:

| `kind` | What it is |
|---|---|
| `item` | An item of a list: a part, message, tool, choice, citation, or event |
| `field` | A common field, or its value, such as `topK` for OpenAI |
| `extension` | A field in another API's extensions |
| `required` | A field that the API requires and the form lacks, such as Anthropic's `max_tokens`; its `value` is `undefined` |

| Answer | What happens |
|---|---|
| `undefined` | The item's default, `otherwise`: `"drop"` or `"fail"` |
| `"drop"` | It is left out |
| `{ replace: value }` | A value of the form takes its place, and what it holds gets its defaults; if the value has no equivalent either, the write fails, and the fallback isn't asked twice |
| `{ raw: json }` | Vendor JSON takes its place: the item itself, or for a field, fields merged into the object being written |

- `otherwise` is `"fail"` when leaving the item out changes what a model receives or what a client gets back, such as audio for Anthropic or OpenAI's `previous_response_id`, and `"drop"` for settings, hints, and details, such as `seed` or cache control. [The reference](../reference/ai.md#what-fails-without-a-fallback) lists each, and says where the fields of a `{ raw }` go.
- A write visits everything, then throws one `AI_UNMAPPED` error that lists every item that failed, by path. A promise, or another answer, fails with `AI_INVALID`, and so does a `{ raw }` for a field that isn't an object of fields, a `{ replace }` that isn't of the form, and any `{ replace }` for an `extension`, which has no value of the form. Where the API has nothing for any value of a `field`, a `{ replace }` fails with `AI_UNMAPPED`, whatever it is. An exception of the fallback reaches the caller as it is.
- In a stream, a part that a fallback gives comes whole, so it must hold its text or its input: the writer ignores the deltas of the part that it replaces.

## Trust

A writer passes an API's own extension fields to that API unchanged. A gateway that reads requests from clients it doesn't trust, and writes them to the same API, would pass on whatever they put there, such as Anthropic's `mcp_servers`. `dropExtensions(form, keep?)` returns a copy without the extension fields, except those for which `keep(api, key, path)` returns `true`:

```ts
import { dropExtensions, readChatRequest } from "racku/ai";

const form = dropExtensions(readChatRequest("anthropic.messages", body), (api, key) => key === "cache_control");
```

Some vendors of Chat Completions want fields back that they gave with a model's calls and its reasoning. Gemini refuses a call without its signature, which is in the call's `extra_content`, and OpenRouter wants a model's reasoning as the list `reasoning_details`. `dropExtensions()` takes both out of what a client sends back. So a gateway whose clients call tools through such a vendor keeps them, by their names:

```ts
const form = dropExtensions(
  readChatRequest("openai.chat", body),
  (api, key) => api === "openai.chat" && (key === "extra_content" || key === "reasoning_details"),
);
```

Vendor items, such as server tools, aren't extensions: filter them by their `api` and `value` as you filter the rest of a request. Fields of other APIs reach a writer only through its fallback, and merging them can't change a prototype.

## Streams

```ts
import { convertChatStream } from "racku/ai";

const upstream = await fetch(url, { method: "POST", body, headers });
return new Response(upstream.body?.pipeThrough(convertChatStream("anthropic.messages", "openai.chat")), {
  headers: { "content-type": "text/event-stream" },
});
```

- `convertChatStream(from, to, options?)` is a `TransformStream` from the bytes of one API's server-sent events to another's. When the conversion fails in the middle, such as at an item without an equivalent, it writes the target's error event, with the failure's code, and closes.
- `readChatStream(api)` reads server-sent events into events of the form, and `writeChatStream(api, options?)` writes them back; `readSse()` and `writeSse()` are the streams between bytes and events. An event of the form is `start`, `part`, `delta`, `citation`, `part_end`, `finish`, `usage`, `end`, `error`, or a vendor item; parts begin empty, and deltas add every piece of content. [Streams of the chat APIs](../reference/ai.md#streams-of-the-chat-apis) has the fields of each event.
- A reader's `end()` fails with `AI_INVALID` when the stream stopped before its closing event or an error, so a cut stream never passes for a complete one.
- Chat Completions sends its closing chunk of usage only when the writer's `includeUsage` is `true`, as `stream_options.include_usage` asks.

[`streamChat()`](#vendors) and a [chat client](#the-chat-connector) give the form's events. The model's text comes in deltas, and so does its reasoning, so a reader of the text looks at the part to which a delta belongs:

```ts
const texts = new Set<number>();
for await (const event of await streamChat(vendor, request)) {
  if (event.type === "part" && event.part.type === "text") texts.add(event.index);
  if (event.type === "delta" && texts.has(event.index)) process.stdout.write(event.text);
}
```

`collectChat()` makes a collector, which takes the events of a stream one by one, and then gives the response that they describe. So a gateway can answer a client that doesn't stream from its vendor's stream:

```ts
const collector = collectChat();
for await (const event of await streamChat(vendor, request)) collector.push(event);
const response = collector.result(); // a ChatResponse, with its stop reason and its usage
if (response.error !== undefined) {
  const { status, body } = writeError("openai.chat", response.error);
  return Response.json(body, { status });
}
return Response.json(writeChatResponse("openai.chat", response));
```

- `result()` fails with `AI_INVALID` until the stream's last event has come. A vendor's error event is a last one too, and becomes the response's `error`.
- The other way round, `chatEvents(response)` gives the events of a response, which `writeChatStream()` writes for a client that streams.

## Errors

- `readError(api, body, status?)` reads a vendor's error body into the error form, `{ message, type?, code?, param?, status? }`, and `writeError(api, error)` returns `{ status, body }` as that API answers it, with the status the API gives the error's type.
- A provider of a connector throws `aiError(error)`, a `RackError` with the code `AI_VENDOR` whose `data.error` is the error form.
- The other codes of `racku/ai` are `AI_INVALID`, for input that doesn't fit, `AI_UNMAPPED`, for items without an equivalent, `AI_LIMIT`, for a bound exceeded, and `AI_AGENT`, for an agent's run that failed for a reason without a code of its own; [Error codes](../reference/errors.md#codes-of-rackuai) lists them.
- The error form's types are `invalid_request`, `authentication`, `billing`, `permission`, `not_found`, `too_large`, `rate_limit`, `overloaded`, `server`, `timeout`, and `content_filter`, a vendor's moderation refusing the input or the output.

## The container

```ts
import { pack, unpack } from "racku/ai";

const bytes = pack("chat.request", form); // MessagePack
const { kind, value } = unpack(bytes, "chat.request");
```

- `pack(kind, value)` validates a value of a form and encodes it as a MessagePack map, `{ "racku.ai": 1, kind, value }`, which other MessagePack tools read. Bytes travel as MessagePack binaries, not base64.
- `unpack(bytes, kind?)` checks the version, the kind, and the value's schema. `packStream(kind)` and `unpackStream(kind?)` are `TransformStream`s of envelopes, which `unpackStream` accepts split anywhere.
- Lists of a form accept items of types that this version doesn't know, so a later version of racku can add types; writers treat them as items without an equivalent.
- Each value takes at most 64 MiB and a depth of 100, options of each call; [Limits](../reference/limits.md#rackuai) lists the bounds.

## Vendors

A vendor is one setting: its API, which fixes the format and where its key goes, its URL, the API's own by default, its key, and the model of the requests that name none. The request functions take the setting when the request is sent: they write the vendor's format, put the key in the header that the API reads, send the request, and read the answer into the form.

```ts
import { sendChat, streamChat } from "racku/ai";

const claude = { api: "anthropic.messages", key: process.env.ANTHROPIC_API_KEY, model: "claude-opus-5-5" } as const;
const reply = await sendChat(claude, {
  maxOutputTokens: 1024,
  messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
});

// Another vendor, or a gateway that serves OpenAI's format under a prefix of its own, is another setting.
const gateway = { api: "openai.chat", url: "https://example/api/v3", versionPrefix: false, key, model: "gpt-5" } as const;
const events = await streamChat(gateway, request, { body: { prompt_cache_key: session } });
for await (const event of events) collector.push(event); // or read the text, as Streams shows
```

- `sendChat` and `streamChat`, `sendGeneration`, `sendGenerationPoll`, and `sendGenerationCancel`, and `sendDecision` send the requests of the three forms. Each waits 600 000 ms at most, a stream for each of its chunks, and takes a `signal`.
- A setting's `headers` and `body` go with every request, and a request adds its own over them, in its options: headers such as a gateway's own, and fields that merge into the vendor's body, such as OpenAI's `service_tier` and `prompt_cache_key`. `anthropic-version` in the headers says which version of Anthropic's API to write for.
- A vendor's error is `AI_VENDOR`, and so is a vendor that can't be reached, of the type `server`, or that doesn't answer in time, of the type `timeout`. Nothing is retried: a retry, or a switch to another vendor, is a bounded loop of the caller's, on the error's type.
- A vendor can also fail in the middle of an answer of status 200, as [Errors inside answers](../reference/ai.md#errors-inside-answers) says. `sendChat` fails with `AI_VENDOR` then too, also when a part of the answer came, and a stream gives an `error` event.
- `aiDevice()` mounts the AI device, which makes these requests for other devices: it provides the connectors below and holds no setting, so each call carries its own. A caller keeps its setting in a client, which passes it with every call, and `use()` switches the vendor or the key from the next request on:

```ts
import { chatClient } from "racku/ai";

const chat = chatClient(ctx.ports.ai, claude);
const answer = await chat.complete(request);
chat.use({ api: "openai.chat", key: process.env.OPENAI_API_KEY, model: "gpt-5" });
```

Many vendors serve OpenAI's Chat Completions, and the writer names a request's `maxOutputTokens` as OpenAI does, `max_completion_tokens`. The documentation of some, such as DeepSeek's and Z.ai's, knows only the older `max_tokens`. Give them that one in the setting's `body`, and leave `maxOutputTokens` out of their requests:

```ts
const deepSeek = {
  api: "openai.chat",
  url: "https://api.deepseek.com",
  versionPrefix: false,
  key: process.env.DEEPSEEK_API_KEY,
  model: "deepseek-v4-pro",
  body: { max_tokens: 1024 },
} as const;
```

## Endpoints

A request goes to its vendor, or to a gateway that serves the vendor's format, through `toRequest(endpoint, http, init?)`. `chatHttp(api, body)` describes a chat request; the writers of generation and decisions give descriptions already. A description carries its API's version prefix, `/v1` for the chat APIs, apart from its path:

```ts
import { chatHttp, toRequest, writeChatRequest } from "racku/ai";

const http = chatHttp("openai.chat", writeChatRequest("openai.chat", form));
const request = toRequest("https://api.openai.com", http, {
  headers: { authorization: `Bearer ${key}` },
});
// POST https://api.openai.com/v1/chat/completions
```

| Endpoint | The request goes to |
|---|---|
| `"https://example/api"` | `https://example/api/v1/chat/completions` |
| `{ url: "https://example/api/v3", versionPrefix: false }` | `https://example/api/v3/chat/completions` |
| `{ url: "https://example/api/v3/chat/completions", direct: true }` | `https://example/api/v3/chat/completions` |

- `url` is the vendor's URL without the version, such as `https://api.anthropic.com`, or a gateway's. `toRequest` appends the prefix and the path as text, so a path of the URL stays, and keeps the URL's query, such as Azure OpenAI's `api-version`, on every request.
- `versionPrefix: false` leaves the prefix out, for a URL that holds the version already, such as `https://api.openai.com/v1`, the base of OpenAI's SDK, or a gateway's own prefix.
- `direct: true` sends the request to `url` as it is, whatever its prefix and path; only the path's query joins it. It suits an API whose requests go to one path, such as a chat API; the polls and cancels of generation tasks go to paths of their own, so a device makes those with an endpoint that isn't direct.
- `AiEndpointSchema` checks an endpoint in a device's configuration. A URL that isn't `http` or `https`, or that holds a user name, a password, or a fragment, fails with `AI_INVALID`: credentials go in the headers of `init`. [The reference](../reference/ai.md#endpoints) gives each API's URL and prefix.
- A vendor's setting holds an endpoint's `url`, `versionPrefix`, and `direct`, and its key, which the request functions put into the headers.

## The chat connector

`AiChat`, `ai-chat/v1`, puts chat models behind a device, such as the AI device. Each call is `{ vendor, request }`, the setting of the vendor that its caller chose, and the request: `complete` answers with a `ChatResponse`, and `stream` with a byte stream of `chat.event` envelopes, whatever the request's `stream` says. `chatClient(port, vendor)` makes those calls for a caller, and its `stream` gives the form's events. A provider whose vendor fails, also in the middle of an answer, throws `aiError(error)`; once `stream` has answered, a vendor's error is an `error` event, after which only an `end` can come. A call that its caller cancels, or whose timeout passes, aborts `call.signal` at the provider, which passes it on to its request.

Models often take longer than the rack's default `callTimeout` of 30 s, so a chat client's calls wait 600 s by default. Another `timeout`, of the client or of a call, bounds the whole answer of `complete`. For `stream`, it bounds how long the vendor may be silent, and not how long the answer takes: with `chat.stream(request, { timeout: 10_000 })`, an answer may come for minutes, and a vendor that sends nothing for 10 s fails the stream with `RACK_TIMEOUT`.

## A gateway device

An app that answers OpenAI's Chat Completions with a model behind it that speaks Anthropic's Messages API. The AI device sends the requests, and the gateway, behind the HTTP panel, holds the vendor's setting, which its configuration gives, and passes it with every call through a chat client. It drops the extensions of the requests it reads, so that clients reach only the common fields, and drops what OpenAI's format can't hold of the answers, such as thinking:

```ts
// gateway/devices/gateway.ts
import { device, RackError } from "racku";
import {
  type AiError,
  AiChat,
  AiVendorSchema,
  type ChatStreamEvent,
  chatClient,
  dropExtensions,
  formatSse,
  readChatRequest,
  writeChatResponse,
  writeChatStream,
  writeError,
} from "racku/ai";
import { Http, httpHandler } from "racku/std";
import * as v from "valibot";

const API = "openai.chat";

export default device({
  model: "gateway",
  config: v.object({ vendor: AiVendorSchema }),
  needs: { ai: AiChat },
  provides: { http: Http },
  powerOn: (ctx) => {
    const chat = chatClient(ctx.ports.ai, ctx.config.vendor, { timeout: 120_000 });
    return {
      http: httpHandler(async (request) => {
        const read = dropExtensions(readChatRequest(API, await request.json()));
        // The setting names the model, and Anthropic's API needs a limit, which clients may leave out.
        const form = { ...read, model: undefined, maxOutputTokens: read.maxOutputTokens ?? 4096 };
        const fallback = () => "drop" as const;
        try {
          if (form.stream !== true) {
            return Response.json(writeChatResponse(API, await chat.complete(form), { fallback }));
          }
          const writer = writeChatStream(API, { fallback });
          const encoder = new TextEncoder();
          const body = (await chat.stream(form)).pipeThrough(
            new TransformStream<ChatStreamEvent, Uint8Array>({
              transform: (event, controller) => {
                for (const sse of writer.push(event)) controller.enqueue(encoder.encode(formatSse(sse)));
              },
            }),
          );
          return new Response(body, { headers: { "content-type": "text/event-stream" } });
        } catch (error) {
          if (error instanceof RackError && error.code === "AI_VENDOR") {
            const { status, body } = writeError(API, (error.data as { error: AiError }).error);
            return Response.json(body, { status });
          }
          throw error;
        }
      }),
    };
  },
});
```

[An agent device](#an-agent-device) adds an agent to the same app, and mounts them all.

## Generating images and videos

Fourteen APIs of images and videos share the generation form, from OpenAI's Images API to Runway, Kling, and Veo; [the reference](../reference/ai.md#generation) lists them. `sendGeneration` starts a task at the vendor that a setting names, and `sendGenerationPoll` asks for its state:

```ts
import { sendGeneration } from "racku/ai";

const task = await sendGeneration({ api: "bfl.flux", key: process.env.BFL_API_KEY }, {
  output: "image",
  model: "flux-2-pro",
  prompt: "A lighthouse on a cliff at dusk",
  aspectRatio: "16:9",
});
```

Their requests depend on more than a body, so their writers return a description of the HTTP request, which the request functions send, and `toRequest()` turns into a `Request` for a device that sends it itself:

```ts
import { aiError, readError, readGenerationTask, toRequest, writeGenerationRequest } from "racku/ai";

const http = writeGenerationRequest("bfl.flux", {
  output: "image",
  model: "flux-2-pro",
  prompt: "A lighthouse on a cliff at dusk",
  aspectRatio: "16:9",
});
const response = await fetch(toRequest("https://api.bfl.ai", http, { headers: { "x-key": key } }));
const body = await response.json();
if (!response.ok) throw aiError(readError("bfl.flux", body, response.status));
const task = readGenerationTask("bfl.flux", { status: response.status, body });
```

- `writeGenerationRequest(api, request, options?)` returns `{ method, prefix?, path, headers?, body? }`, or `multipart` parts for Stability, with the API's version prefix, `/v1` for BFL, which `toRequest` puts after the URL, as [Endpoints](#endpoints) says; `readGenerationRequest(api, http)` reads one, and `fromRequest(request)` describes a `Request` that a panel passes to a device. `toRequest` adds the headers and the signal of its last argument, such as credentials, and never follows a redirect.
- Every answer below 400 reads as a task: `readGenerationTask(api, http)` gives `{ id?, status?, progress?, outputs?, error?, usage? }`, a task that `succeeded` at once for the APIs that answer at once. An answer of 400 or above is an error, for `readError`.
- `pollGeneration(api, task)` gives the request that asks for a task's state, and `cancelGeneration(api, task)` the one that cancels it, while it hasn't ended; each is `undefined` where the API has none.
- A request's inputs are media with roles: `reference`, `first_frame`, `last_frame`, `source`, `mask`, and `style`. A mask says how it marks what to change, `maskMode: "alpha"` as OpenAI's do or `"white"` as Stability's and BFL's do.
- Dimensions that the target can't take fail by default, so that a client that asked for a wide video doesn't get a square one: a fallback that knows the target's sizes turns them into the target's field.

```ts
import { writeGenerationRequest } from "racku/ai";

const sizes: Record<string, string> = { "1:1": "1024x1024", "3:2": "1536x1024", "2:3": "1024x1536" };
const http = writeGenerationRequest("openai.images", request, {
  fallback: (item) =>
    item.path === "aspectRatio" && sizes[item.value as string] !== undefined
      ? { raw: { size: sizes[item.value as string] } }
      : undefined,
});
```

`AiGeneration`, `ai-generation/v1`, puts generation behind a device, such as the AI device: `start({ vendor, request })` answers with the task, `get({ vendor, task })` with its state now, and `cancel({ vendor, task })` cancels it. A generation client passes the caller's setting with each call, and the caller polls, at the pace the vendor asks and within a bound of its own:

```ts
import { type GenerationTask, generationClient } from "racku/ai";

const images = generationClient(ctx.ports.images, { api: "runway.videos", key: process.env.RUNWAYML_API_SECRET });
let task: GenerationTask = await images.start(request);
const deadline = Date.now() + 10 * 60_000;
while (task.status !== "succeeded" && task.status !== "failed" && task.status !== "cancelled") {
  if (Date.now() > deadline) throw new Error("the generation took too long");
  await Bun.sleep(5000);
  task = await images.get({ id: task.id, model: task.model, extensions: task.extensions });
}
```

## Decisions

Decision services answer questions about a piece of evidence with probabilities: yes or no, one of several choices, a level on a scale, or a box in an image. The decision form covers TypeSafe's System One API, for Jev, and OpenRouter's, Perplexity's, and Cloudflare's, which follow it, and OpenAI's Decisions API:

```ts
import {
  convertDecisionRequest,
  readDecisionRequest,
  readDecisionResponse,
  writeDecisionResponse,
} from "racku/ai";

const openai = { method: "POST", path: "/decisions", body: request } as const;
const systemOne = convertDecisionRequest("openai.decisions", "typesafe.systemone", openai);
// …send it to TypeSafe, then answer the client in OpenAI's shape:
const questions = readDecisionRequest("openai.decisions", openai).questions;
const form = readDecisionResponse("typesafe.systemone", body);
const answer = writeDecisionResponse("openai.decisions", form, {
  questions,
  // OpenAI requires a confidence on choice and score answers; this passes TypeSafe's on, knowingly.
  fallback: (item) => {
    const index = /^answers\[(\d+)\]\.confidence$/.exec(item.path)?.[1];
    const own = index === undefined ? undefined : form.answers[Number(index)];
    const extensions = own !== undefined && "extensions" in own ? own.extensions : undefined;
    const confidence = (extensions?.["typesafe.systemone"] as { confidence?: number } | undefined)?.confidence;
    return confidence === undefined ? undefined : { raw: { confidence } };
  },
});
```

- Questions are `boolean`, with what `yes` and `no` mean, `choice`, with options, `score`, with levels from the lowest, and `box`. Answers come in the order of the questions; with `options.questions`, a response writer puts them in that order, so that none lands on another question.
- `confidence` stays in each answer's extensions, under the API that gave it, since each vendor computes it its own way. A writer for an API that requires it, and documents its formula, computes it from the probabilities; for one that doesn't, such as OpenAI's, it is a `required` item, which the fallback above answers.
- OpenAI's `predicate` can't say what each outcome means, so `yes` and `no` fail by default; a fallback may fold them into the instructions.

`sendDecision(vendor, request)` sends a request to the vendor that a setting names, and puts the answers in the order of the questions. `AiDecision`, `ai-decision/v1`, puts decision services behind a device, such as the AI device, with one member, `decide({ vendor, request })`, which `decisionClient(port, vendor)` calls with the caller's setting.

## An agent

`agent(definition)` runs a chat model that calls tools in turns, until it ends its turn, a limit stops it, or the caller pauses or cancels it:

```ts
import { toStandardJsonSchema } from "@valibot/to-json-schema";
import { agent, chatClient } from "racku/ai";
import * as v from "valibot";

const model = chatClient(ctx.ports.ai, { api: "anthropic.messages", key, model: "claude-opus-5-5" });
const assistant = agent({
  model,
  system: "You keep the user's calendar.",
  request: { maxOutputTokens: 4096 },
  tools: [
    {
      name: "book",
      description: "Books a meeting",
      // The model reads what the tool takes from the schema's JSON Schema.
      input: toStandardJsonSchema(v.object({ title: v.string(), at: v.string() })),
      approval: true, // a person approves each booking
      run: (input) => calendar.book(input),
    },
  ],
  hooks: {
    beforeTool: (call) => (call.name === "book" && isWeekend(call.input) ? { deny: "No meetings on weekends." } : undefined),
  },
});

const run = assistant.run("Book lunch with Ada on Friday at noon.");
for await (const event of run.events()) if (event.type === "tool_start") console.log(event.call.name);
let result = await run.done;
if (result.status === "paused") {
  // The booking waits for an approval: keep result.state, ask a person, then go on.
  result = await assistant.resume(result.state, { answers: { [result.pending?.[0]?.id ?? ""]: "allow" } }).done;
}
```

- The model is a `ChatModel`, an object with `complete` and, optionally, `stream`. A chat client is one, with the setting of its vendor, and `model.use(setting)` switches the vendor of the agent's next turn, for which a conversation that goes on [needs its messages rewritten](#conversations); an app may also write its own, with `sendChat` and `streamChat`.
- The model learns what a tool takes from the JSON Schema that the tool's `input` gives, through [Standard JSON Schema](https://standardschema.dev/json-schema). Zod's schemas give one from version 4.2, and Valibot's through `toStandardJsonSchema()` of `@valibot/to-json-schema`, a package of its own, which an app adds with `bun add @valibot/to-json-schema`. Where `input` gives none, a JSON Schema in `parameters` takes its place. Without either, the model is told only that the tool takes an object, and has to guess the rest.
- A tool's errors, an unknown tool, and input that doesn't fit its schema answer the model with error results, and the run goes on. Only a model that keeps failing, a hook that fails, or a limit fails the run, with `failed` and a code.
- `beforeModel`, `afterModel`, `beforeTool`, `afterTool`, `beforeStop`, `onEvent`, and `onCheckpoint` are the hooks; `beforeStop` can make the model go on with `{ continue }`, as a check of its work.
- The state is plain data, which the container holds as `agent.state`: `onCheckpoint` keeps it at each safe point, and `resume(state)` goes on from it in another process. The reference has the fields of [the state](../reference/ai.md#the-state-of-a-run), its pending calls included, and of [the events](../reference/ai.md#events-of-a-run). A call that the state finds interrupted runs again only if its tool's `rerun` says it may.
- `toolChoice` `required` in `request` makes the model call a tool every turn, so the run ends only at `maxSteps`.
- `commandTools(port)` makes tools of another device's commands, from `commands/v1`, and a `tools` function asked before each model call follows the devices that come and go. What such a tool takes, the model learns from the JSON Schema of the command's input, which the command's schema gives in the same way.

`agentHost(agent, options?)` serves the runs of an agent from a device, as `AiAgent`, `ai-agent/v1`: `start`, `resume`, `pause`, `cancel`, `get`, `wait`, and `list`, and an `event` for each event. It starts stopped: the device calls `host.start()` in `activate` and `host.stop()` in `deactivate`, and passes `snapshot` and `restore` on, so that a run goes on in the next instance when the device is replaced, and never runs in two instances at once. A host that stops refuses calls, so the device declares `swap: "cold"`, with which the rack holds the calls that come meanwhile for the next instance.

## An agent device

The gateway's app gains an assistant: an agent whose model is a chat client of the AI device, with the assistant's own setting, and whose tools are the commands of a clock, a device of its own. The clock offers one command through `commands/v1`:

```ts
// gateway/devices/clock.ts
import { device } from "racku";
import { Commands, commands } from "racku/std";
import * as v from "valibot";

export default device({
  model: "clock",
  provides: { commands: Commands },
  powerOn: () => ({
    commands: commands({
      now: {
        description: "The current time, as ISO 8601",
        input: v.object({}),
        run: () => new Date().toISOString(),
      },
    }),
  }),
});
```

The assistant hosts the agent's runs, serves them as `ai-agent/v1` to other devices, and offers nothing else. It starts and stops the host in `activate` and `deactivate`, and passes its runs on through `snapshot` and `restore`, so that a run goes on when the assistant is replaced, by a [cold swap](updates.md#hot-swaps-cold-swaps-and-restarts), which has the calls wait that come meanwhile:

```ts
// gateway/devices/assistant.ts
import { device } from "racku";
import {
  type AgentHost,
  AiAgent,
  AiChat,
  AiVendorSchema,
  agent,
  agentHost,
  chatClient,
  commandTools,
} from "racku/ai";
import { Commands } from "racku/std";
import * as v from "valibot";

let host: AgentHost | undefined;

export default device({
  model: "assistant",
  swap: "cold",
  config: v.object({ vendor: AiVendorSchema }),
  needs: { ai: AiChat, clock: Commands },
  provides: { agent: AiAgent },
  powerOn: (ctx) => {
    host = agentHost(
      agent({
        model: chatClient(ctx.ports.ai, ctx.config.vendor),
        system: "You answer questions about the time.",
        request: { maxOutputTokens: 1024 },
        // Asked before each model call, so that the tools follow the clock's commands.
        tools: () => commandTools(ctx.ports.clock, { prefix: "clock" }),
      }),
      { emit: (event) => ctx.emit.agent.event(event), log: ctx.log.warn },
    );
    return { agent: host.port };
  },
  activate: () => host?.start(),
  deactivate: () => host?.stop(),
  snapshot: () => host?.snapshot(),
  restore: (_ctx, state) => host?.restore(state),
});
```

The device above it, `ask`, takes questions over HTTP. A call that comes while the assistant's host stops fails with `AI_AGENT` and the reason `stopped`, and so does one that waits for a run which the next instance goes on with. Such a call has done nothing, so `ask` makes it again, and the next instance answers it:

```ts
// gateway/devices/ask.ts
import { device, RackError } from "racku";
import { AiAgent } from "racku/ai";
import { Http, httpHandler } from "racku/std";

/** Makes a call to the assistant, and makes it again when the assistant is being replaced. */
async function again<T>(call: () => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await call();
    } catch (error) {
      const data = error instanceof RackError ? error.data : undefined;
      if ((data as { reason?: string } | undefined)?.reason !== "stopped") throw error;
    }
  }
}

export default device({
  model: "ask",
  needs: { assistant: AiAgent },
  provides: { http: Http },
  powerOn: (ctx) => ({
    http: httpHandler(async (request) => {
      const { assistant } = ctx.ports;
      const { signal } = request;
      const { input } = (await request.json()) as { input: string };
      const { id } = await again(() => assistant.start({ input }, { signal }));
      const result = await again(() => assistant.wait({ id }, { signal }));
      return Response.json({ id, status: result.status, text: result.text });
    }),
  }),
});
```

The rack mounts every device below the panel, each above what it needs, with the AI device at the bottom. The gateway and the assistant hold the vendor's setting in their configurations, its key from `ANTHROPIC_API_KEY`; a gateway that serves Anthropic's format under a prefix of its own takes its `url` there, with `versionPrefix: false` where the prefix holds the version, as [Endpoints](#endpoints) shows:

```ts
// gateway/rack.ts
import { rack, slot } from "racku";
import { aiDevice } from "racku/ai";
import { httpPanel } from "racku/std";

const claude = {
  api: "anthropic.messages",
  url: "https://api.anthropic.com",
  key: process.env.ANTHROPIC_API_KEY,
  model: "claude-opus-5-5",
};

export default rack("gateway", {
  slots: {
    1: aiDevice(),
    2: slot("./devices/clock.ts"),
    3: slot("./devices/assistant.ts", { config: { vendor: claude } }),
    4: slot("./devices/ask.ts"),
    5: slot("./devices/gateway.ts", { config: { vendor: claude } }),
    6: httpPanel({
      port: 3000,
      routes: { "/v1/chat/completions": "gateway.http", "/v1/agent": "ask.http" },
    }),
  },
});
```

An OpenAI client then talks to the rack, and anyone can ask the assistant:

```sh
curl -s 127.0.0.1:3000/v1/chat/completions -H 'content-type: application/json' \
  -d '{"messages":[{"role":"user","content":"Hello"}]}'
curl -s 127.0.0.1:3000/v1/agent -d '{"input":"What time is it?"}'
```

The AI device, the gateway, and the assistant are separate devices, so each can be replaced while the rack runs. The AI device holds no setting, so a new version of it loses nothing, and the others don't change; the gateway and the assistant hold their settings, so another vendor, or another key, is another setting in their configurations, or a client's `use()` while they run.

A new build of the assistant goes on with the runs of the old one:

- Each run stops once the model's answer, or the tools' calls, under way are over. One that ends with them answers those who wait for it. The next instance goes on with the others.
- Calls that come meanwhile wait, and the next instance answers them. So they can take as long as the longest answer under way. That goes for everything that the device offers, which is why the assistant offers only its agent.
- An answer that takes longer than the host's `stopTimeout`, 10 s by default, is interrupted, which the log says, and the next instance asks the model again, so a reader of the run's `model` events gets the answer once more from its start. Where answers take longer, give the host a longer `stopTimeout`, more than 5 s below the rack's `hookTimeout`, 30 s by default, which the manifest's [options](racks.md#options-that-tune-the-rack) can raise. In a rack with a `hookTimeout` of 15 s or less, the host needs a shorter one.
- Only a caller in another device can make a call again: one in the assistant itself, such as an HTTP handler of its own, never reaches the next instance.

The runs survive a swap, but not a crash, a restart, or an unplug, unless the host has a `store`, an object that keeps their states by id. This one keeps them in a device that provides `kv/v1`, for which the assistant's `needs` get `kv: Kv`:

```ts
import { type AgentState, type AgentStore, pack, unpack } from "racku/ai";

const { kv } = ctx.ports;
const store: AgentStore = {
  get: async (id) => {
    const text = await kv.get(`run/${id}`);
    if (text === null) return undefined;
    return unpack(Uint8Array.fromBase64(text), "agent.state").value as AgentState;
  },
  // The container keeps every state, the bytes of a user's images included, which JSON doesn't.
  set: (id, state) => kv.set({ key: `run/${id}`, value: pack("agent.state", state).toBase64() }),
  delete: async (id) => void (await kv.delete(`run/${id}`)),
  list: async () => (await kv.keys("run/")).map((key) => key.slice("run/".length)),
};
// agentHost(agent, { store, … }) reads it as the host starts, and writes each run as it goes on.
```

[The agent connector](../reference/ai.md#the-agent-connector) says when the host calls these methods, and what a crash loses all the same.

## Conversations

A model knows only the messages that a run sends it. So a conversation of several turns needs what was said kept, in one of two ways.

**The app keeps the messages, and each turn is a run of its own.** The input of a run can be the whole conversation, with the user's new message at its end. Once the run is done, the `messages` of its state hold all of it: the input, and what came after it, the calls of tools and their results included. The system prompt isn't among them:

```ts
import type { ChatMessage } from "racku/ai";

/** Takes the messages so far and the user's next one, and gives the answer and all the messages. */
async function turn(said: ChatMessage[], text: string) {
  const next: ChatMessage = { role: "user", content: [{ type: "text", text }] };
  const { id } = await assistant.start({ input: [...said, next] });
  // A run can take longer than the rack's callTimeout of 30 s.
  const { status, text: answer, state } = await assistant.wait({ id }, { timeout: 600_000 });
  if (status !== "done") throw new Error(`the run ${id} is ${status}`);
  return { answer, said: state.messages };
}
```

An app that keeps its users' conversations takes this way: the messages lie with its other data, as many and as long as it wants them, and the host holds only the runs of the last turns. `pack("chat.request", { messages })` writes messages with images as bytes.

**One run is the conversation.** `resume` gives a run that is done the user's next message, and the run goes on with all that was said in it:

```ts
const { id } = await assistant.start({ input: "My name is Ada." });
await assistant.wait({ id }, { timeout: 600_000 });
await assistant.resume({ id, input: "What is my name?" });
const { text } = await assistant.wait({ id }, { timeout: 600_000 });
```

The host then keeps the conversation, in its `store` too. But it holds all of them in memory, and no more than `maxEnded` of those whose last turn has ended, 64 by default: beyond, the one that ended first gives way, and leaves the store as well. So give a host of conversations a `maxEnded` above their number, and a `maxRuns` above that of the turns under way, among which it counts those that wait for an approval.

**Another model goes on with the conversation.** A model's reasoning, and the signatures of its calls, belong to the model that wrote them. An agent sends them back with each request, since many vendors want that. Another vendor of the same API, or another model there, can refuse them. So when the vendor or the model changes, rewrite the messages that you keep, once, between two turns:

```ts
import { type ChatMessage, type ChatPart, dropExtensions } from "racku/ai";

/** The messages so far, without what only the model that wrote them can read. */
function forAnotherModel(said: ChatMessage[], deepSeek = false): ChatMessage[] {
  const empty: ChatPart = { type: "reasoning", api: "openai.chat", text: "" };
  return dropExtensions({ messages: said }).messages.map((message) => {
    const content: ChatPart[] = message.content.filter((part) => part.type !== "reasoning");
    if (deepSeek && message.role === "assistant") content.unshift(empty);
    return { ...message, content };
  });
}
```

- DeepSeek refuses a request with tools when an assistant message lacks `reasoning_content`, and takes an empty one. So `forAnotherModel(said, true)` puts an empty part first in each, also in a conversation that comes from another API.
- Don't rewrite the messages in a hook such as `beforeModel`. It runs before every model call, so it would take the new model's reasoning away too.
