# AI formats

`racku/ai` holds intermediate forms of AI APIs, readers and writers between them and the formats of vendors, a MessagePack container for the forms, and connectors through which devices pass them. It calls no vendor and keeps no keys: a device that calls a vendor uses `fetch`, and `racku/ai` translates between that vendor's format and the others. [The reference of AI formats](../reference/ai.md) lists what maps to what, API by API.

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
- Two more forms follow the same rules: the generation form, for fourteen APIs of images and videos, in [Generating images and videos](#generating-images-and-videos), and the decision form, for five decision services, in [Decisions](#decisions).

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
| `{ replace: value }` | A value of the form takes its place; if that has no equivalent either, the write fails, and the fallback isn't asked twice |
| `{ raw: json }` | Vendor JSON takes its place: the item itself, or for a field, fields merged into the object being written |

- `otherwise` is `"fail"` when leaving the item out changes what a model receives or what a client gets back, such as audio for Anthropic or OpenAI's `previous_response_id`, and `"drop"` for settings, hints, and details, such as `seed` or cache control. [The reference](../reference/ai.md#what-fails-without-a-fallback) lists each.
- A write visits everything, then throws one `AI_UNMAPPED` error that lists every item that failed, by path. A promise, or another answer, fails with `AI_INVALID`, and an exception of the fallback reaches the caller as it is.

## Trust

A writer passes an API's own extension fields to that API unchanged. A gateway that reads requests from clients it doesn't trust, and writes them to the same API, would pass on whatever they put there, such as Anthropic's `mcp_servers`. `dropExtensions(form, keep?)` returns a copy without the extension fields, except those for which `keep(api, key, path)` returns `true`:

```ts
import { dropExtensions, readChatRequest } from "racku/ai";

const form = dropExtensions(readChatRequest("anthropic.messages", body), (api, key) => key === "cache_control");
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
- `readChatStream(api)` reads server-sent events into events of the form, and `writeChatStream(api, options?)` writes them back; `readSse()` and `writeSse()` are the streams between bytes and events. An event of the form is `start`, `part`, `delta`, `citation`, `part_end`, `finish`, `usage`, `end`, `error`, or a vendor item; parts begin empty, and deltas add every piece of content.
- A reader's `end()` fails with `AI_INVALID` when the stream stopped before its closing event or an error, so a cut stream never passes for a complete one.
- `collectChat()` collects events into the response they describe, and `chatEvents(response)` gives the events of a response, so a stream can answer a client that doesn't stream, and the other way.
- Chat Completions sends its closing chunk of usage only when the writer's `includeUsage` is `true`, as `stream_options.include_usage` asks.

## Errors

- `readError(api, body, status?)` reads a vendor's error body into the error form, `{ message, type?, code?, param?, status? }`, and `writeError(api, error)` returns `{ status, body }` as that API answers it, with the status the API gives the error's type.
- A provider of a connector throws `aiError(error)`, a `RackError` with the code `AI_VENDOR` whose `data.error` is the error form.
- The other codes of `racku/ai` are `AI_INVALID`, for input that doesn't fit, `AI_UNMAPPED`, for items without an equivalent, and `AI_LIMIT`, for a bound exceeded; [Error codes](../reference/errors.md#codes-of-rackuai) lists them.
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

## The chat connector

`AiChat`, `ai-chat/v1`, puts a chat model behind a device. `complete(request)` answers with a `ChatResponse`; `stream(request)` answers with a byte stream of `chat.event` envelopes, whatever the request's `stream` says. A provider whose vendor fails throws `aiError(error)`; once `stream` has answered, a vendor's error is the stream's last event. A call that its caller cancels, or whose timeout passes, aborts `call.signal` at the provider, which passes it on to `fetch`. Models often take longer than the rack's default `callTimeout` of 30 s, so callers give their calls a `timeout`.

## A gateway device

An app that answers OpenAI's Chat Completions with a model behind it that speaks Anthropic's Messages API. A device provides `ai-chat/v1` by calling the vendor:

```ts
// gateway/devices/claude.ts
import { device } from "racku";
import {
  AiChat,
  aiError,
  type ChatRequest,
  type ChatStreamEvent,
  packStream,
  readChatResponse,
  readChatStream,
  readError,
  readSse,
  type SseEvent,
  writeChatRequest,
} from "racku/ai";
import * as v from "valibot";

export default device({
  model: "claude",
  config: v.object({ url: v.string(), model: v.string() }),
  provides: { chat: AiChat },
  powerOn: (ctx) => {
    const call = async (request: ChatRequest, stream: boolean, signal: AbortSignal) => {
      // A request without a model or a limit gets the device's own; the member decides streaming.
      const form = { model: ctx.config.model, maxOutputTokens: 4096, ...request, stream };
      const response = await fetch(`${ctx.config.url}/v1/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "anthropic-version": "2026-10-21",
          "x-api-key": process.env.ANTHROPIC_API_KEY ?? "",
        },
        body: JSON.stringify(writeChatRequest("anthropic.messages", form)),
        signal,
      });
      if (!response.ok || response.body === null) {
        throw aiError(readError("anthropic.messages", await response.json(), response.status));
      }
      return response;
    };
    return {
      chat: {
        complete: async (request, { signal }) => {
          const response = await call(request, false, signal);
          return readChatResponse("anthropic.messages", await response.json());
        },
        stream: async (request, { signal }) => {
          const response = await call(request, true, signal);
          const reader = readChatStream("anthropic.messages");
          return (response.body as ReadableStream<Uint8Array>)
            .pipeThrough(readSse())
            .pipeThrough(
              new TransformStream<SseEvent, ChatStreamEvent>({
                transform: (event, controller) => {
                  for (const formEvent of reader.push(event)) controller.enqueue(formEvent);
                },
                flush: () => void reader.end(),
              }),
            )
            .pipeThrough(packStream("chat.event"));
        },
      },
    };
  },
});
```

Another device answers OpenAI's clients, behind the HTTP panel. It drops the extensions of the requests it reads, so that clients reach only the common fields, and drops what OpenAI's format can't hold of the answers, such as thinking:

```ts
// gateway/devices/gateway.ts
import { device, RackError } from "racku";
import {
  type AiError,
  AiChat,
  type ChatStreamEvent,
  dropExtensions,
  formatSse,
  readChatRequest,
  unpackStream,
  writeChatResponse,
  writeChatStream,
  writeError,
} from "racku/ai";
import { Http, httpHandler } from "racku/std";

const API = "openai.chat";

export default device({
  model: "gateway",
  needs: { chat: AiChat },
  provides: { http: Http },
  powerOn: (ctx) => ({
    http: httpHandler(async (request) => {
      const form = dropExtensions(readChatRequest(API, await request.json()));
      const fallback = () => "drop" as const;
      try {
        if (form.stream !== true) {
          const response = await ctx.ports.chat.complete(form, { timeout: 120_000 });
          return Response.json(writeChatResponse(API, response, { fallback }));
        }
        const bytes = await ctx.ports.chat.stream(form, { timeout: 120_000 });
        const writer = writeChatStream(API, { fallback });
        const encoder = new TextEncoder();
        const body = bytes.pipeThrough(unpackStream("chat.event")).pipeThrough(
          new TransformStream<{ value: unknown }, Uint8Array>({
            transform: ({ value }, controller) => {
              for (const event of writer.push(value as ChatStreamEvent)) {
                controller.enqueue(encoder.encode(formatSse(event)));
              }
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
  }),
});
```

The rack mounts them below the panel, with the vendor's URL and model in the provider's configuration, and its key in `ANTHROPIC_API_KEY`:

```ts
// gateway/rack.ts
import { rack, slot } from "racku";
import { httpPanel } from "racku/std";

export default rack("gateway", {
  slots: {
    1: slot("./devices/claude.ts", {
      config: { url: "https://api.anthropic.com", model: "claude-opus-5-5" },
    }),
    2: slot("./devices/gateway.ts"),
    3: httpPanel({ port: 3000, routes: { "/v1/chat/completions": "gateway.http" } }),
  },
});
```

An OpenAI client then talks to the rack:

```sh
curl -s localhost:3000/v1/chat/completions -H 'content-type: application/json' \
  -d '{"messages":[{"role":"user","content":"Hello"}]}'
```

The provider and the gateway are separate devices, so each can be replaced while the rack runs, and another provider, for another vendor, can take the first one's place without the gateway changing.

## Generating images and videos

Fourteen APIs of images and videos share the generation form, from OpenAI's Images API to Runway, Kling, and Veo; [the reference](../reference/ai.md#generation) lists them. Their requests depend on more than a body, so their writers return a description of the HTTP request, which `toRequest()` turns into a `Request`:

```ts
import { aiError, readError, readGenerationTask, toRequest, writeGenerationRequest } from "racku/ai";

const http = writeGenerationRequest("bfl.flux", {
  output: "image",
  model: "flux-2-pro",
  prompt: "A lighthouse on a cliff at dusk",
  aspectRatio: "16:9",
});
const response = await fetch(toRequest("https://api.bfl.ai/v1", http, { headers: { "x-key": key } }));
const body = await response.json();
if (!response.ok) throw aiError(readError("bfl.flux", body, response.status));
const task = readGenerationTask("bfl.flux", { status: response.status, body });
```

- `writeGenerationRequest(api, request, options?)` returns `{ method, path, headers?, body? }`, or `multipart` parts for Stability; `readGenerationRequest(api, http)` reads one, and `fromRequest(request)` describes a `Request` that a panel passes to a device. `toRequest` adds the headers and the signal of its last argument, such as credentials, and never follows a redirect.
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

`AiGeneration`, `ai-generation/v1`, puts a vendor behind a device: `start(request)` answers with the task, `get(task)` with its state now, and `cancel(task)` cancels it. The caller polls, at the pace the vendor asks and within a bound of its own:

```ts
import type { GenerationTask } from "racku/ai";

let task: GenerationTask = await ctx.ports.images.start(request, { timeout: 120_000 });
const deadline = Date.now() + 10 * 60_000;
while (task.status !== "succeeded" && task.status !== "failed" && task.status !== "cancelled") {
  if (Date.now() > deadline) throw new Error("the generation took too long");
  await Bun.sleep(5000);
  task = await ctx.ports.images.get({ id: task.id, model: task.model, extensions: task.extensions });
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

`AiDecision`, `ai-decision/v1`, puts a decision service behind a device, with one member, `decide`.
