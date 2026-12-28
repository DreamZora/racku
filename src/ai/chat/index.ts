/**
 * The functions of the chat form: reading and writing the requests, responses, streams, and errors
 * of each chat API, converting between them, and collecting a stream into its response.
 *
 * @decision .agents/decisions/261128_013446-ai-chat-formats.md#apis-and-functions
 * @decision .agents/decisions/261203_194801-ai-endpoints.md#chat-requests-as-descriptions
 */
import {
  type AiError,
  check,
  type Extensions,
  extend,
  invalid,
  isRecord,
  type VendorItem,
} from "../common.ts";
import type { AiHttpRequest } from "../http.ts";
import { formatSse, type SseEvent, SseReader, type SseReadOptions } from "../sse.ts";
import * as anthropic from "./anthropic.ts";
import {
  CHAT_APIS,
  type ChatApi,
  type ChatChoice,
  type ChatPart,
  type ChatRequest,
  ChatRequestSchema,
  type ChatResponse,
  ChatResponseSchema,
  type ChatStreamEvent,
  ChatStreamEventSchema,
  type ChatUsage,
  type ChatWriteOptions,
} from "./form.ts";
import * as chat from "./openai-chat.ts";
import * as responses from "./openai-responses.ts";
import { Budget, MAX_BYTES } from "./shared.ts";

interface StreamReaderLike {
  push(event: SseEvent): ChatStreamEvent[];
  end(): ChatStreamEvent[];
}
interface StreamWriterLike {
  push(event: ChatStreamEvent): SseEvent[];
}

interface ChatModule {
  readRequest(body: unknown): ChatRequest;
  writeRequest(request: ChatRequest, options?: ChatWriteOptions): Record<string, unknown>;
  readResponse(body: unknown): ChatResponse;
  writeResponse(response: ChatResponse, options?: ChatWriteOptions): Record<string, unknown>;
  readError(body: unknown, status?: number): AiError;
  writeError(error: AiError): { status: number; body: Record<string, unknown> };
  StreamReader: new () => StreamReaderLike;
  StreamWriter: new (options?: ChatWriteOptions) => StreamWriterLike;
  /**
   * For an API whose stream events keep fields in another shape than its responses: those of a
   * `start` or `finish` event as a response and its choice keep them, and back.
   */
  responseFields?: typeof chat.responseFields;
  finishFields?: typeof chat.finishFields;
}

const MODULES: Record<ChatApi, ChatModule> = {
  "anthropic.messages": anthropic,
  "openai.chat": chat,
  "openai.responses": responses,
};

/** The module of a chat API, or `undefined` for an id that isn't one. */
export function chatModule(api: string): ChatModule | undefined {
  return (CHAT_APIS as readonly string[]).includes(api) ? MODULES[api as ChatApi] : undefined;
}

function moduleOf(api: string): ChatModule {
  const found = chatModule(api);
  if (found === undefined) {
    throw invalid(`"${api}" isn't a chat API; the chat APIs are ${CHAT_APIS.join(", ")}`, { api });
  }
  return found;
}

/**
 * Reads the body of a request of a chat API into the chat form.
 *
 * @param api `anthropic.messages`, `openai.chat`, or `openai.responses`.
 * @param body The body, as JSON.
 * @returns The request. Fields that the form has no field for are kept in its extensions.
 * @throws RackError `AI_INVALID` when the body isn't the structure of the API's requests at all,
 *   or the API isn't a chat API; `AI_LIMIT` for vendor values nested too deeply.
 */
export function readChatRequest(api: ChatApi, body: unknown): ChatRequest {
  return moduleOf(api).readRequest(body);
}

/**
 * Writes a request of the chat form as the body of a request of a chat API.
 *
 * @param api The API.
 * @param request The request.
 * @param options The fallback for items without an equivalent, and the options of the API.
 * @returns The body, as JSON.
 * @throws RackError `AI_INVALID` when the request doesn't fit the form, `AI_UNMAPPED` for items
 *   without an equivalent that fail.
 */
export function writeChatRequest(
  api: ChatApi,
  request: ChatRequest,
  options?: ChatWriteOptions,
): Record<string, unknown> {
  const found = moduleOf(api);
  check(ChatRequestSchema, request, "the chat request");
  return found.writeRequest(request, options);
}

/** The version prefix of the chat APIs, and the path of each one's requests below it. */
const CHAT_PREFIX = "/v1";
const CHAT_PATHS: Record<ChatApi, string> = {
  "anthropic.messages": "/messages",
  "openai.chat": "/chat/completions",
  "openai.responses": "/responses",
};

/**
 * Describes a request of a chat API, for `toRequest()`: `POST`, the prefix `/v1`, the API's path,
 * and the body. Requests that stream go to the same path; the body's `stream` decides.
 *
 * @param api The API.
 * @param body The body, as `writeChatRequest()` or `convertChatRequest()` gives it.
 * @returns The description, without headers: the caller adds its credentials, and for
 *   Anthropic's API its `anthropic-version`, in `toRequest()`'s `init`.
 * @throws RackError `AI_INVALID` for a body that isn't an object, or an API that isn't a chat API.
 */
export function chatHttp(api: ChatApi, body: Record<string, unknown>): AiHttpRequest {
  moduleOf(api);
  if (!isRecord(body)) throw invalid(`the body of a request of ${api} is an object`, { api });
  return { method: "POST", prefix: CHAT_PREFIX, path: CHAT_PATHS[api], body };
}

/**
 * Reads the body of a response of a chat API into the chat form.
 *
 * @param api The API.
 * @param body The body, as JSON.
 * @returns The response.
 * @throws RackError `AI_INVALID` when the body isn't the structure of the API's responses.
 */
export function readChatResponse(api: ChatApi, body: unknown): ChatResponse {
  return moduleOf(api).readResponse(body);
}

/**
 * Writes a response of the chat form as the body of a response of a chat API.
 *
 * @param api The API.
 * @param response The response.
 * @param options The fallback.
 * @returns The body, as JSON.
 * @throws RackError `AI_INVALID` when the response doesn't fit the form, `AI_UNMAPPED` for items
 *   without an equivalent that fail.
 */
export function writeChatResponse(
  api: ChatApi,
  response: ChatResponse,
  options?: ChatWriteOptions,
): Record<string, unknown> {
  const found = moduleOf(api);
  check(ChatResponseSchema, response, "the chat response");
  return found.writeResponse(response, options);
}

/**
 * Converts the body of a request of one chat API into the body of a request of another.
 *
 * @param from The API of the body.
 * @param to The API to write.
 * @param body The body.
 * @param options The fallback, and the options of the API to write.
 * @returns The body of `to`.
 */
export function convertChatRequest(
  from: ChatApi,
  to: ChatApi,
  body: unknown,
  options?: ChatWriteOptions,
): Record<string, unknown> {
  return writeChatRequest(to, readChatRequest(from, body), options);
}

/**
 * Converts the body of a response of one chat API into the body of a response of another.
 *
 * @param from The API of the body.
 * @param to The API to write.
 * @param body The body.
 * @param options The fallback.
 * @returns The body of `to`.
 */
export function convertChatResponse(
  from: ChatApi,
  to: ChatApi,
  body: unknown,
  options?: ChatWriteOptions,
): Record<string, unknown> {
  return writeChatResponse(to, readChatResponse(from, body), options);
}

/** Reads a stream of a chat API, one server-sent event at a time. */
export interface ChatStreamReader {
  /**
   * Reads one event.
   *
   * @param event The server-sent event.
   * @returns The events of the form that it yields.
   */
  push(event: SseEvent): ChatStreamEvent[];
  /**
   * Ends the stream.
   *
   * @returns Events that remain.
   * @throws RackError `AI_INVALID` when the stream ended before its closing event or an error.
   */
  end(): ChatStreamEvent[];
}

/** Writes events of the chat form as a stream of a chat API. */
export interface ChatStreamWriter {
  /**
   * Writes one event.
   *
   * @param event The event of the form.
   * @returns The server-sent events to send.
   */
  push(event: ChatStreamEvent): SseEvent[];
  /**
   * Ends the stream.
   *
   * @returns Events that remain.
   * @throws RackError `AI_INVALID` when the events ended before an `end` or an `error` event.
   */
  end(): SseEvent[];
}

/**
 * A reader of the stream of a chat API.
 *
 * @param api The API.
 * @returns The reader.
 */
export function readChatStream(api: ChatApi): ChatStreamReader {
  const reader = new (moduleOf(api).StreamReader)();
  return { push: (event) => reader.push(event), end: () => reader.end() };
}

/**
 * A writer of the stream of a chat API.
 *
 * @param api The API.
 * @param options The fallback, `includeUsage` for Chat Completions, and `maxBytes`.
 * @returns The writer.
 */
export function writeChatStream(api: ChatApi, options?: ChatWriteOptions): ChatStreamWriter {
  const writer = new (moduleOf(api).StreamWriter)(options);
  let closed = false;
  return {
    push(event) {
      check(ChatStreamEventSchema, event, "the chat stream event");
      const written = writer.push(event);
      if (event.type === "end" || event.type === "error") closed = true;
      return written;
    },
    end() {
      if (!closed) throw invalid(`the events of the stream ended before its end`, { api });
      return [];
    },
  };
}

/**
 * Converts the bytes of a stream of one chat API, `text/event-stream`, into the bytes of a stream
 * of another.
 *
 * When the conversion fails in the middle, such as at an item without an equivalent, the stream
 * writes the target's error event, with the failure's code, and closes.
 *
 * @param from The API of the stream.
 * @param to The API to write.
 * @param options The fallback, the options of the API to write, and `maxEventBytes`.
 * @returns A `TransformStream` of bytes.
 */
export function convertChatStream(
  from: ChatApi,
  to: ChatApi,
  options: ChatWriteOptions & SseReadOptions = {},
): TransformStream<Uint8Array, Uint8Array> {
  const sse = new SseReader(options);
  const reader = readChatStream(from);
  const writer = writeChatStream(to, options);
  const encoder = new TextEncoder();
  let failed = false;
  const fail = (controller: TransformStreamDefaultController<Uint8Array>, error: unknown) => {
    failed = true;
    const given =
      typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
    const code = typeof given === "string" ? given : "AI_INVALID";
    const message = error instanceof Error ? error.message : String(error);
    try {
      for (const event of writer.push({
        type: "error",
        error: { message, type: "server", code },
      })) {
        controller.enqueue(encoder.encode(formatSse(event)));
      }
    } catch {
      // The writer can't write an error at this point either; the stream closes all the same.
    }
    controller.terminate();
  };
  const forward = (
    controller: TransformStreamDefaultController<Uint8Array>,
    events: ChatStreamEvent[],
  ) => {
    for (const event of events) {
      for (const written of writer.push(event))
        controller.enqueue(encoder.encode(formatSse(written)));
    }
  };
  return new TransformStream({
    transform(chunk, controller) {
      if (failed) return;
      try {
        for (const event of sse.push(chunk)) forward(controller, reader.push(event));
      } catch (error) {
        fail(controller, error);
      }
    },
    flush(controller) {
      if (failed) return;
      try {
        sse.end();
        forward(controller, reader.end());
        writer.end();
      } catch (error) {
        fail(controller, error);
      }
    },
  });
}

/** Collects the events of a stream into the response they describe. */
export interface ChatCollector {
  /**
   * Takes one event.
   *
   * @param event The event of the form.
   */
  push(event: ChatStreamEvent): void;
  /**
   * The response.
   *
   * @returns The response the events describe.
   * @throws RackError `AI_INVALID` when the events haven't ended with `end` or `error`.
   */
  result(): ChatResponse;
}

/**
 * A collector of the events of a stream into the response they describe, so that a stream can
 * answer a request that doesn't stream.
 *
 * @param options `maxBytes`, the bound of what it collects, 64 MiB by default.
 * @returns The collector.
 * @throws RackError `AI_LIMIT` from `push()` beyond the bound, and `AI_INVALID` for events out of
 *   order.
 */
export function collectChat(options: { maxBytes?: number } = {}): ChatCollector {
  const budget = new Budget(options.maxBytes ?? MAX_BYTES);
  const response: ChatResponse = { choices: [] };
  let ended = false;
  const choiceAt = (index: number): ChatChoice => {
    while (response.choices.length <= index) response.choices.push({ content: [] });
    return response.choices[index] as ChatChoice;
  };
  const partAt = (choice: number, index: number): ChatPart => {
    const part = choiceAt(choice).content[index];
    if (part === undefined)
      throw invalid(`an event came for the part ${index}, which hasn't begun`, { index });
    return part;
  };
  /** Adds the fields of a `start`, `finish`, or `end` event to the response, and to its choice. */
  const merge = (
    type: "start" | "finish" | "end",
    extensions: Extensions | undefined,
    target: { extensions?: Extensions } = response,
  ) => {
    for (const [api, fields] of Object.entries(extensions ?? {})) {
      const split = type === "end" ? undefined : chatModule(api)?.responseFields?.(type, fields);
      extend(target, api, split === undefined ? fields : split.choice);
      extend(response, api, split?.response);
    }
  };
  return {
    push(event) {
      if (ended && event.type !== "end")
        throw invalid(`an event came after the stream ended`, { type: event.type });
      const choice = "choice" in event ? (event.choice ?? 0) : 0;
      switch (event.type) {
        case "start":
          if (event.id !== undefined) response.id = event.id;
          if (event.model !== undefined) response.model = event.model;
          if (event.created !== undefined) response.created = event.created;
          if (event.usage !== undefined) response.usage = { ...response.usage, ...event.usage };
          merge("start", event.extensions);
          break;
        case "part": {
          const content = choiceAt(choice).content;
          if (event.index !== content.length)
            throw invalid(`the part ${event.index} began out of order`, { index: event.index });
          budget.add(
            JSON.stringify(event.part, (_, value) =>
              value instanceof Uint8Array ? value.length : value,
            ),
          );
          content.push(structuredClone(event.part));
          break;
        }
        case "delta": {
          const part = partAt(choice, event.index);
          budget.add(event.text);
          if (event.field === "text" && (part.type === "text" || part.type === "refusal"))
            part.text += event.text;
          else if (event.field === "text" && part.type === "reasoning")
            part.text = (part.text ?? "") + event.text;
          else if (event.field === "input" && part.type === "tool_call") part.input += event.text;
          else if (event.field === "signature" && part.type === "reasoning")
            part.signature = (part.signature ?? "") + event.text;
          else if (event.field === "summary" && part.type === "reasoning") {
            part.summary ??= [];
            const at = event.summary ?? 0;
            while (part.summary.length <= at) part.summary.push("");
            part.summary[at] += event.text;
          } else
            throw invalid(`a delta of ${event.field} came for a ${part.type} part`, {
              index: event.index,
            });
          break;
        }
        case "citation": {
          const part = partAt(choice, event.index);
          if (part.type !== "text")
            throw invalid(`a citation came for a ${part.type} part`, { index: event.index });
          part.citations ??= [];
          part.citations.push(structuredClone(event.citation));
          break;
        }
        case "part_end":
          partAt(choice, event.index);
          if (event.part !== undefined)
            choiceAt(choice).content[event.index] = structuredClone(event.part);
          break;
        case "finish": {
          const target = choiceAt(choice);
          if (event.stopReason !== undefined) target.stopReason = event.stopReason;
          if (event.stopSequence !== undefined) target.stopSequence = event.stopSequence;
          merge("finish", event.extensions, target);
          break;
        }
        case "usage":
          response.usage = { ...response.usage, ...event.usage };
          break;
        case "end":
          ended = true;
          merge("end", event.extensions);
          break;
        case "error":
          response.error = event.error;
          ended = true;
          break;
        default:
          // Vendor events describe the stream, not the response.
          break;
      }
    },
    result() {
      if (!ended) throw invalid("the stream hasn't ended, so its response isn't whole", {});
      return response;
    },
  };
}

/** The empty part with which a part's stream begins, and the deltas that fill it. */
function partEvents(part: ChatPart, index: number, choice: number): ChatStreamEvent[] {
  const at = choice === 0 ? { index } : { choice, index };
  const events: ChatStreamEvent[] = [];
  const end = (whole?: ChatPart): ChatStreamEvent =>
    whole === undefined ? { type: "part_end", ...at } : { type: "part_end", ...at, part: whole };
  switch (part.type) {
    case "text": {
      const { citations, ...rest } = part;
      events.push({ type: "part", ...at, part: { ...rest, text: "" } });
      if (part.text !== "") events.push({ type: "delta", ...at, field: "text", text: part.text });
      for (const citation of citations ?? []) events.push({ type: "citation", ...at, citation });
      events.push(end());
      return events;
    }
    case "refusal":
      events.push({ type: "part", ...at, part: { ...part, text: "" } });
      if (part.text !== "") events.push({ type: "delta", ...at, field: "text", text: part.text });
      events.push(end());
      return events;
    case "tool_call":
      events.push({ type: "part", ...at, part: { ...part, input: "" } });
      if (part.input !== "")
        events.push({ type: "delta", ...at, field: "input", text: part.input });
      events.push(end());
      return events;
    case "reasoning": {
      const { text, summary, signature, ...rest } = part;
      const begun: ChatPart = { ...rest };
      if (text !== undefined) begun.text = "";
      if (summary !== undefined) begun.summary = [];
      events.push({ type: "part", ...at, part: begun });
      for (const [i, entry] of (summary ?? []).entries()) {
        events.push({ type: "delta", ...at, field: "summary", summary: i, text: entry });
      }
      if (text !== undefined && text !== "")
        events.push({ type: "delta", ...at, field: "text", text });
      if (signature !== undefined)
        events.push({ type: "delta", ...at, field: "signature", text: signature });
      events.push(end());
      return events;
    }
    default:
      events.push({ type: "part", ...at, part });
      events.push(end(part));
      return events;
  }
}

/**
 * The events that describe a response, so that a response can answer a request that streams.
 *
 * @param response The response.
 * @returns Its events, from `start` to `end`, or to `error` for a response that failed.
 */
export function chatEvents(response: ChatResponse): ChatStreamEvent[] {
  const events: ChatStreamEvent[] = [];
  const start: ChatStreamEvent = { type: "start" };
  if (response.id !== undefined) start.id = response.id;
  if (response.model !== undefined) start.model = response.model;
  if (response.created !== undefined) start.created = response.created;
  if (response.extensions !== undefined) start.extensions = response.extensions;
  events.push(start);
  for (const [choice, value] of response.choices.entries()) {
    for (const [index, part] of value.content.entries())
      events.push(...partEvents(part, index, choice));
    const finish: ChatStreamEvent = { type: "finish", ...(choice === 0 ? {} : { choice }) };
    if (value.stopReason !== undefined) finish.stopReason = value.stopReason;
    if (value.stopSequence !== undefined) finish.stopSequence = value.stopSequence;
    for (const [api, fields] of Object.entries(value.extensions ?? {}))
      extend(finish, api, chatModule(api)?.finishFields?.(fields) ?? fields);
    events.push(finish);
  }
  if (response.usage !== undefined)
    events.push({ type: "usage", usage: response.usage as ChatUsage });
  events.push(
    response.error === undefined ? { type: "end" } : { type: "error", error: response.error },
  );
  return events;
}

/** The chat APIs' readers of error bodies, for `readError`. */
export function chatErrors(api: string): Pick<ChatModule, "readError" | "writeError"> | undefined {
  return chatModule(api);
}

export type { VendorItem };
