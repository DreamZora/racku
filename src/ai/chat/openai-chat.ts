/**
 * OpenAI's Chat Completions API, `openai.chat`, and the chat form: requests, responses, streams,
 * and errors, both ways.
 *
 * @decision .agents/decisions/261128_013446-ai-chat-formats.md#openai-chat-completions
 */
import {
  type AiError,
  type Extensions,
  extend,
  fromDataUrl,
  invalid,
  isRecord,
  keep,
  type Media,
  mergeInto,
  Output,
  table,
  toBase64,
  toDataUrl,
  type VendorItem,
} from "../common.ts";
import type { SseEvent } from "../sse.ts";
import type {
  ChatAudioPart,
  ChatCitation,
  ChatFilePart,
  ChatImagePart,
  ChatMessage,
  ChatPart,
  ChatRequest,
  ChatResponse,
  ChatStopReason,
  ChatStreamEvent,
  ChatTextPart,
  ChatTool,
  ChatToolCallPart,
  ChatToolResultPart,
  ChatUsage,
  ChatWriteOptions,
} from "./form.ts";
import { readOpenAiError, writeOpenAiError } from "./openai-errors.ts";
import { checkPlace, eventData, json, newId, Source, structure } from "./shared.ts";

const API = "openai.chat";
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const STOP_READ: Record<string, ChatStopReason> = table({
  stop: "end",
  length: "max_tokens",
  tool_calls: "tool_calls",
  content_filter: "content_filter",
  function_call: "tool_calls",
});
const STOP_WRITE: Partial<Record<ChatStopReason, string>> = {
  end: "stop",
  max_tokens: "length",
  stop_sequence: "stop",
  tool_calls: "tool_calls",
  content_filter: "content_filter",
  context_limit: "length",
};

/** Fields of Responses' extensions that mean the same in Chat Completions. */
// @decision .agents/decisions/261128_013446-ai-chat-formats.md#openai-chat-completions
export const SIBLING_FIELDS = [
  "store",
  "metadata",
  "service_tier",
  "moderation",
  "prompt_cache_key",
  "prompt_cache_options",
  "prompt_cache_retention",
  "top_logprobs",
  "user",
  "prompt_cache_breakpoint",
] as const;

const FOREIGN_FAILS: Record<string, (key: string, value: unknown) => boolean> = {
  "openai.responses": (key) =>
    ["previous_response_id", "conversation", "prompt", "background", "background_options"].includes(
      key,
    ),
  "anthropic.messages": (key) => ["mcp_servers", "container", "thread"].includes(key),
};

const AUDIO_TYPES: Record<string, string> = table({ wav: "audio/wav", mp3: "audio/mpeg" });

function vendor(value: unknown, path: string): VendorItem {
  return { type: "vendor", api: API, value: keep(value, path) };
}

// --- Reading ----------------------------------------------------------------------------------

function readMediaUrl(url: string): Media {
  const data = fromDataUrl(url);
  return data === undefined
    ? { type: "url", url }
    : { type: "data", data: data.data, mediaType: data.mediaType };
}

function readPart(value: unknown, path: string): ChatPart {
  if (!isRecord(value)) return vendor(value, path);
  const source = new Source(value, path);
  switch (value.type) {
    case "text": {
      const text = source.string("text");
      if (text === undefined) break;
      source.take("type");
      const part: ChatTextPart = { type: "text", text };
      extend(part, API, source.rest());
      return part;
    }
    case "image_url": {
      const image = source.record("image_url");
      if (image === undefined || typeof image.url !== "string") break;
      source.take("type", "image_url");
      const inner = new Source(image, `${path}.image_url`);
      const part: ChatImagePart = {
        type: "image",
        source: readMediaUrl(inner.string("url") as string),
      };
      const detail = inner.string("detail");
      if (detail !== undefined) part.detail = detail;
      const extra = inner.rest();
      extend(part, API, extra === undefined ? undefined : { image_url: extra });
      extend(part, API, source.rest());
      return part;
    }
    case "input_audio": {
      const audio = source.record("input_audio");
      if (audio === undefined || typeof audio.data !== "string" || typeof audio.format !== "string")
        break;
      const bytes = fromDataUrl(`data:;base64,${audio.data}`)?.data;
      if (bytes === undefined) break;
      source.take("type", "input_audio");
      const inner = new Source(audio, `${path}.input_audio`);
      inner.take("data", "format");
      const part: ChatAudioPart = {
        type: "audio",
        source: {
          type: "data",
          data: bytes,
          mediaType: AUDIO_TYPES[audio.format] ?? `audio/${audio.format}`,
        },
      };
      const extra = inner.rest();
      extend(part, API, extra === undefined ? undefined : { input_audio: extra });
      extend(part, API, source.rest());
      return part;
    }
    case "file": {
      const file = source.record("file");
      if (file === undefined) break;
      const inner = new Source(file, `${path}.file`);
      let media: Media | undefined;
      const id = inner.string("file_id");
      const data = typeof file.file_data === "string" ? fromDataUrl(file.file_data) : undefined;
      if (id !== undefined && file.file_data === undefined)
        media = { type: "file", id, vendor: "openai" };
      else if (data !== undefined && id === undefined) {
        inner.take("file_data");
        media = { type: "data", data: data.data, mediaType: data.mediaType };
      }
      if (media === undefined) break;
      source.take("type", "file");
      const part: ChatFilePart = { type: "file", source: media };
      const filename = inner.string("filename");
      if (filename !== undefined) part.filename = filename;
      const extra = inner.rest();
      extend(part, API, extra === undefined ? undefined : { file: extra });
      extend(part, API, source.rest());
      return part;
    }
    case "refusal": {
      const text = source.string("refusal");
      if (text === undefined) break;
      source.take("type");
      const part: ChatPart = { type: "refusal", text };
      extend(part, API, source.rest());
      return part;
    }
    default:
      break;
  }
  return vendor(value, path);
}

function readContent(value: unknown, path: string): ChatPart[] | undefined {
  if (typeof value === "string") return [{ type: "text", text: value }];
  if (Array.isArray(value)) return value.map((part, i) => readPart(part, `${path}[${i}]`));
  return undefined;
}

function readToolCall(value: unknown, path: string): ChatPart {
  if (!isRecord(value) || typeof value.id !== "string") return vendor(value, path);
  const source = new Source(value, path);
  const key =
    value.type === "custom" ? "custom" : value.type === "function" ? "function" : undefined;
  const inner = key === undefined ? undefined : source.record(key);
  const argument = key === "custom" ? "input" : "arguments";
  if (
    key === undefined ||
    inner === undefined ||
    typeof inner.name !== "string" ||
    typeof inner[argument] !== "string"
  ) {
    return vendor(value, path);
  }
  source.take("id", "type", key);
  const fields = new Source(inner, `${path}.${key}`);
  fields.take("name", argument);
  const part: ChatToolCallPart = {
    type: "tool_call",
    id: value.id,
    name: inner.name,
    input: inner[argument] as string,
  };
  if (key === "custom") part.freeform = true;
  const extra = fields.rest();
  extend(part, API, extra === undefined ? undefined : { [key]: extra });
  extend(part, API, source.rest());
  return part;
}

function readMessage(
  value: unknown,
  path: string,
): ChatMessage | VendorItem | { tool: ChatToolResultPart } {
  if (!isRecord(value)) return vendor(value, path);
  const source = new Source(value, path);
  const role = source.oneOf("role", ["system", "developer", "user", "assistant", "tool"] as const);
  if (role === undefined) return vendor(value, path);
  if (role === "tool") {
    const id = source.string("tool_call_id");
    const content = readContent(value.content, `${path}.content`);
    if (id === undefined || content === undefined) return vendor(value, path);
    source.take("content");
    const part: ChatToolResultPart = { type: "tool_result", id, content };
    extend(part, API, source.rest());
    return { tool: part };
  }
  let content: ChatPart[] | undefined;
  if (role === "assistant" && (value.content === null || value.content === undefined)) {
    content = [];
    source.isNull("content");
  } else content = readContent(value.content, `${path}.content`);
  if (content === undefined) return vendor(value, path);
  source.take("content");
  const message: ChatMessage = { role, content };
  if (role === "assistant") {
    const refusal = source.string("refusal");
    if (refusal !== undefined) content.push({ type: "refusal", text: refusal });
    const calls = source.list("tool_calls");
    if (calls !== undefined) {
      source.take("tool_calls");
      content.push(...calls.map((call, i) => readToolCall(call, `${path}.tool_calls[${i}]`)));
    }
  }
  extend(message, API, source.rest());
  return message;
}

function readFormat(value: Record<string, unknown>): Record<string, unknown> {
  if (value.type === "grammar" && isRecord(value.grammar)) {
    const { grammar, ...others } = value;
    return { ...others, ...grammar, type: "grammar" };
  }
  return value;
}

function writeFormat(value: Record<string, unknown>): Record<string, unknown> {
  if (value.type === "grammar") {
    const { type, syntax, definition, ...others } = value;
    return { type, grammar: { definition, syntax }, ...others };
  }
  return value;
}

function readTool(value: unknown, path: string): ChatTool {
  if (!isRecord(value)) return vendor(value, path);
  const source = new Source(value, path);
  if (
    value.type === "function" &&
    isRecord(value.function) &&
    typeof value.function.name === "string"
  ) {
    source.take("type", "function");
    const inner = new Source(value.function, `${path}.function`);
    const tool: Extract<ChatTool, { type: "function" }> = {
      type: "function",
      name: inner.string("name") as string,
    };
    const description = inner.string("description");
    if (description !== undefined) tool.description = description;
    const parameters = inner.record("parameters");
    if (parameters !== undefined) {
      inner.take("parameters");
      tool.parameters = keep(parameters, `${path}.function.parameters`);
    }
    const strict = inner.boolean("strict");
    if (strict !== undefined) tool.strict = strict;
    else inner.isNull("strict") && extend(tool, API, { function: { strict: null } });
    const extra = inner.rest();
    extend(tool, API, extra === undefined ? undefined : { function: extra });
    extend(tool, API, source.rest());
    return tool;
  }
  if (value.type === "custom" && isRecord(value.custom) && typeof value.custom.name === "string") {
    source.take("type", "custom");
    const inner = new Source(value.custom, `${path}.custom`);
    const tool: Extract<ChatTool, { type: "freeform" }> = {
      type: "freeform",
      name: inner.string("name") as string,
    };
    const description = inner.string("description");
    if (description !== undefined) tool.description = description;
    const format = inner.record("format");
    if (format !== undefined) {
      inner.take("format");
      tool.format = keep(readFormat(format), `${path}.custom.format`);
    }
    const extra = inner.rest();
    extend(tool, API, extra === undefined ? undefined : { custom: extra });
    extend(tool, API, source.rest());
    return tool;
  }
  return vendor(value, path);
}

/**
 * Reads the body of a request of OpenAI's Chat Completions API into the chat form.
 *
 * @param body The body, as JSON.
 * @returns The request.
 * @throws RackError `AI_INVALID` when the body isn't an object or its messages aren't a list.
 */
export function readRequest(body: unknown): ChatRequest {
  const object = structure(body, "body");
  const source = new Source(object, "body");
  const list = source.list("messages");
  if (list === undefined) throw invalid("body.messages isn't a list", { path: "messages" });
  source.take("messages");
  const messages: ChatRequest["messages"] = [];
  for (const [i, value] of list.entries()) {
    const message = readMessage(value, `messages[${i}]`);
    if ("tool" in message) {
      const last = messages.at(-1);
      // A run of tool messages reads into one user message, as Anthropic wants parallel results.
      if (
        last !== undefined &&
        "role" in last &&
        last.role === "user" &&
        last.content.every((p) => p.type === "tool_result") &&
        last.extensions === undefined
      ) {
        last.content.push(message.tool);
      } else messages.push({ role: "user", content: [message.tool] });
    } else messages.push(message);
  }
  const request: ChatRequest = { messages };
  const model = source.string("model");
  if (model !== undefined) request.model = model;
  const stream = source.boolean("stream");
  if (stream !== undefined) request.stream = stream;
  const temperature = source.number("temperature");
  if (temperature !== undefined) request.temperature = temperature;
  const topP = source.number("top_p");
  if (topP !== undefined) request.topP = topP;
  const parallel = source.boolean("parallel_tool_calls");
  if (parallel !== undefined) request.parallelToolCalls = parallel;
  const max = source.number("max_completion_tokens");
  if (max !== undefined) request.maxOutputTokens = max;
  else if (object.max_completion_tokens === undefined || object.max_completion_tokens === null) {
    source.isNull("max_completion_tokens");
    const legacy = source.number("max_tokens");
    if (legacy !== undefined) request.maxOutputTokens = legacy;
  }
  if (typeof object.stop === "string") {
    source.take("stop");
    request.stop = [object.stop];
  } else if (Array.isArray(object.stop) && object.stop.every((item) => typeof item === "string")) {
    source.take("stop");
    request.stop = object.stop as string[];
  }
  const effort = source.oneOf("reasoning_effort", EFFORTS);
  if (effort !== undefined) request.reasoning = { effort, enabled: effort !== "none" };
  const verbosity = source.oneOf("verbosity", ["low", "medium", "high"] as const);
  if (verbosity !== undefined) request.output = { verbosity };
  const format = source.record("response_format");
  if (format !== undefined) {
    let read: NonNullable<ChatRequest["output"]>["format"] | undefined;
    let extra: Record<string, unknown> | undefined;
    if (format.type === "text" || format.type === "json_object") {
      read = { type: format.type === "text" ? "text" : "json" };
      const inner = new Source(format, "response_format");
      inner.take("type");
      extra = inner.rest();
    } else if (
      format.type === "json_schema" &&
      isRecord(format.json_schema) &&
      isRecord(format.json_schema.schema)
    ) {
      const inner = new Source(format.json_schema, "response_format.json_schema");
      const schema: Extract<NonNullable<ChatRequest["output"]>["format"], { type: "json_schema" }> =
        {
          type: "json_schema",
          schema: keep(format.json_schema.schema, "response_format.json_schema.schema"),
        };
      inner.take("schema");
      const name = inner.string("name");
      if (name !== undefined) schema.name = name;
      const description = inner.string("description");
      if (description !== undefined) schema.description = description;
      const strict = inner.boolean("strict");
      if (strict !== undefined) schema.strict = strict;
      read = schema;
      const outer = new Source(format, "response_format");
      outer.take("type", "json_schema");
      const innerRest = inner.rest();
      extra = {
        ...(outer.rest() ?? {}),
        ...(innerRest === undefined ? {} : { json_schema: innerRest }),
      };
      if (Object.keys(extra).length === 0) extra = undefined;
    }
    if (read !== undefined) {
      source.take("response_format");
      request.output = { ...request.output, format: read };
      if (extra !== undefined) extend(request, API, { response_format: extra });
    }
  }
  const userId = source.string("safety_identifier");
  if (userId !== undefined) request.userId = userId;
  const tools = source.list("tools");
  if (tools !== undefined) {
    source.take("tools");
    request.tools = tools.map((tool, i) => readTool(tool, `tools[${i}]`));
  }
  const choice = object.tool_choice;
  if (choice === "none" || choice === "auto" || choice === "required") {
    source.take("tool_choice");
    request.toolChoice = { type: choice };
  } else if (isRecord(choice)) {
    const key =
      choice.type === "function" ? "function" : choice.type === "custom" ? "custom" : undefined;
    const inner = key === undefined ? undefined : choice[key];
    if (key !== undefined && isRecord(inner) && typeof inner.name === "string") {
      source.take("tool_choice");
      request.toolChoice = { type: "tool", name: inner.name };
    }
  }
  extend(request, API, source.rest());
  return request;
}

function readUsage(value: Record<string, unknown>, path: string): ChatUsage {
  const source = new Source(value, path);
  const usage: ChatUsage = {};
  const input = source.number("prompt_tokens");
  if (input !== undefined) usage.inputTokens = input;
  const output = source.number("completion_tokens");
  if (output !== undefined) usage.outputTokens = output;
  const total = source.number("total_tokens");
  if (total !== undefined) usage.totalTokens = total;
  const prompt = source.record("prompt_tokens_details");
  if (prompt !== undefined) {
    source.take("prompt_tokens_details");
    const inner = new Source(prompt, `${path}.prompt_tokens_details`);
    const cached = inner.number("cached_tokens");
    if (cached !== undefined) usage.cacheReadTokens = cached;
    const write = inner.number("cache_write_tokens");
    if (write !== undefined) usage.cacheWriteTokens = write;
    // An empty object stays, so that it is written back; the writer writes one only for cache counts.
    const extra = inner.rest();
    if (extra !== undefined || (cached === undefined && write === undefined))
      extend(usage, API, { prompt_tokens_details: extra ?? {} });
  }
  const completion = source.record("completion_tokens_details");
  if (completion !== undefined) {
    source.take("completion_tokens_details");
    const inner = new Source(completion, `${path}.completion_tokens_details`);
    const reasoning = inner.number("reasoning_tokens");
    if (reasoning !== undefined) usage.reasoningTokens = reasoning;
    const extra = inner.rest();
    if (extra !== undefined || reasoning === undefined)
      extend(usage, API, { completion_tokens_details: extra ?? {} });
  }
  extend(usage, API, source.rest());
  return usage;
}

function readAnnotation(value: unknown, path: string): ChatCitation {
  if (
    isRecord(value) &&
    value.type === "url_citation" &&
    isRecord(value.url_citation) &&
    typeof value.url_citation.url === "string"
  ) {
    const outer = new Source(value, path);
    outer.take("type", "url_citation");
    const inner = new Source(value.url_citation, `${path}.url_citation`);
    const citation: Extract<ChatCitation, { type: "url" }> = {
      type: "url",
      url: inner.string("url") as string,
    };
    const title = inner.string("title");
    if (title !== undefined) citation.title = title;
    const start = inner.number("start_index");
    if (start !== undefined) citation.start = start;
    const end = inner.number("end_index");
    if (end !== undefined) citation.end = end;
    const extra = inner.rest();
    extend(citation, API, extra === undefined ? undefined : { url_citation: extra });
    extend(citation, API, outer.rest());
    return citation;
  }
  return vendor(value, path);
}

/**
 * Reads the body of a response of OpenAI's Chat Completions API into the chat form.
 *
 * @param body The body, as JSON.
 * @returns The response.
 * @throws RackError `AI_INVALID` when the body isn't an object or its choices aren't a list.
 */
export function readResponse(body: unknown): ChatResponse {
  const object = structure(body, "body");
  const source = new Source(object, "body");
  const choices = source.list("choices");
  if (choices === undefined) throw invalid("body.choices isn't a list", { path: "choices" });
  source.take("choices");
  if (object.object === "chat.completion") source.take("object");
  const response: ChatResponse = {
    choices: choices.map((value, i) => {
      const path = `choices[${i}]`;
      const choice: ChatResponse["choices"][number] = { content: [] };
      if (!isRecord(value)) {
        extend(choice, API, { $choice: keep(value, path) });
        return choice;
      }
      const outer = new Source(value, path);
      if (value.index === i) outer.take("index");
      const message = outer.record("message");
      if (message !== undefined) {
        outer.take("message");
        const inner = new Source(message, `${path}.message`);
        if (message.role === "assistant") inner.take("role");
        if (typeof message.content === "string") {
          inner.take("content");
          const text: ChatTextPart = { type: "text", text: message.content };
          const annotations = inner.list("annotations");
          if (annotations !== undefined) {
            inner.take("annotations");
            if (annotations.length > 0) {
              text.citations = annotations.map((a, j) =>
                readAnnotation(a, `${path}.message.annotations[${j}]`),
              );
            } else extend(choice, API, { message: { annotations: [] } });
          }
          choice.content.push(text);
        } else inner.isNull("content");
        const refusal = inner.string("refusal");
        if (refusal !== undefined) choice.content.push({ type: "refusal", text: refusal });
        else inner.isNull("refusal");
        const calls = inner.list("tool_calls");
        if (calls !== undefined) {
          inner.take("tool_calls");
          choice.content.push(
            ...calls.map((call, j) => readToolCall(call, `${path}.message.tool_calls[${j}]`)),
          );
        }
        const extra = inner.rest();
        extend(choice, API, extra === undefined ? undefined : { message: extra });
      }
      const reason = outer.string("finish_reason");
      if (reason !== undefined && STOP_READ[reason] !== undefined) {
        choice.stopReason = STOP_READ[reason];
        if (reason === "function_call") extend(choice, API, { finish_reason: reason });
      } else if (reason !== undefined) extend(choice, API, { finish_reason: reason });
      else outer.isNull("finish_reason");
      outer.isNull("logprobs");
      extend(choice, API, outer.rest());
      return choice;
    }),
  };
  const id = source.string("id");
  if (id !== undefined) response.id = id;
  const model = source.string("model");
  if (model !== undefined) response.model = model;
  const created = source.number("created");
  if (created !== undefined) response.created = created;
  const usage = source.record("usage");
  if (usage !== undefined) {
    source.take("usage");
    response.usage = readUsage(usage, "usage");
  }
  extend(response, API, source.rest());
  return response;
}

// --- Writing ----------------------------------------------------------------------------------

class Writer {
  constructor(
    readonly out: Output,
    readonly tools: readonly ChatTool[] = [],
  ) {}

  ext(extensions: Extensions | undefined, path: string, target: Record<string, unknown>): void {
    this.out.extensions(extensions, path, target, {
      fail: FOREIGN_FAILS,
      siblings: { "openai.responses": SIBLING_FIELDS },
    });
  }

  unmapped(
    part: unknown,
    path: string,
    otherwise: "drop" | "fail",
    rewrite: (replacement: ChatPart) => unknown,
  ): unknown {
    const outcome = this.out.unmapped("item", path, part, otherwise);
    if ("raw" in outcome) return outcome.raw;
    if ("replace" in outcome)
      return this.out.replacement(() => rewrite(outcome.replace as ChatPart));
    return undefined;
  }

  /** A part of a user message. */
  userPart(part: ChatPart, path: string, role: "user" | "system" | "developer" | "tool"): unknown {
    const again = (replacement: ChatPart) => this.userPart(replacement, path, role);
    if (part.type === "text") {
      const written: Record<string, unknown> = { type: "text", text: part.text };
      if (part.citations !== undefined)
        this.out.unmapped("field", `${path}.citations`, part.citations, "drop");
      this.ext(part.extensions, path, written);
      return written;
    }
    if (role !== "user") {
      if (part.type === "vendor" && part.api === API) return part.value;
      return this.unmapped(part, path, part.type === "reasoning" ? "drop" : "fail", again);
    }
    switch (part.type) {
      case "image": {
        const source = part.source;
        let url: string | undefined;
        if (source.type === "url") url = source.url;
        else if (source.type === "data") url = toDataUrl(source.mediaType, source.data);
        if (url === undefined) return this.unmapped(part, path, "fail", again);
        const image: Record<string, unknown> = { url };
        if (part.detail !== undefined) image.detail = part.detail;
        const written: Record<string, unknown> = { type: "image_url", image_url: image };
        this.ext(part.extensions, path, written);
        return written;
      }
      case "audio": {
        const source = part.source;
        const format =
          source.type === "data"
            ? source.mediaType === "audio/mpeg"
              ? "mp3"
              : source.mediaType.replace(/^audio\//, "")
            : undefined;
        if (
          source.type !== "data" ||
          format === undefined ||
          !source.mediaType.startsWith("audio/")
        ) {
          return this.unmapped(part, path, "fail", again);
        }
        const written: Record<string, unknown> = {
          type: "input_audio",
          input_audio: { data: toBase64(source.data), format },
        };
        this.ext(part.extensions, path, written);
        return written;
      }
      case "file": {
        const source = part.source;
        const file: Record<string, unknown> = {};
        if (source.type === "file" && source.vendor === "openai") file.file_id = source.id;
        else if (source.type === "data") file.file_data = toDataUrl(source.mediaType, source.data);
        else return this.unmapped(part, path, "fail", again);
        if (part.filename !== undefined) file.filename = part.filename;
        if (part.title !== undefined)
          this.out.unmapped("field", `${path}.title`, part.title, "drop");
        const written: Record<string, unknown> = { type: "file", file };
        this.ext(part.extensions, path, written);
        return written;
      }
      case "vendor":
        if (part.api === API) return part.value;
        return this.unmapped(part, path, "fail", again);
      case "reasoning":
        return this.unmapped(part, path, "drop", again);
      default:
        return this.unmapped(part, path, "fail", again);
    }
  }

  content(
    parts: readonly ChatPart[],
    path: string,
    role: "user" | "system" | "developer" | "tool",
  ): unknown {
    const only = parts[0];
    if (parts.length === 1 && only?.type === "text" && only.citations === undefined) {
      // One text part is a string, unless fields of the API remain once the fallback has seen the others.
      const fields: Record<string, unknown> = {};
      this.ext(only.extensions, `${path}[0]`, fields);
      if (Object.keys(fields).length === 0) return only.text;
      return [{ type: "text", text: only.text, ...fields }];
    }
    return parts
      .map((part, i) => this.userPart(part, `${path}[${i}]`, role))
      .filter((part) => part !== undefined);
  }

  toolCall(part: ChatToolCallPart, path: string): Record<string, unknown> {
    const freeform = part.freeform === true;
    const written: Record<string, unknown> = freeform
      ? { id: part.id, type: "custom", custom: { name: part.name, input: part.input } }
      : { id: part.id, type: "function", function: { name: part.name, arguments: part.input } };
    this.ext(part.extensions, path, written);
    return written;
  }

  assistant(message: ChatMessage, path: string): Record<string, unknown> {
    const written: Record<string, unknown> = { role: "assistant" };
    const texts: unknown[] = [];
    const refusals: string[] = [];
    const calls: unknown[] = [];
    const only = message.content[0];
    const plain =
      message.content.length === 1 &&
      only?.type === "text" &&
      only.citations === undefined &&
      only.extensions === undefined
        ? only.text
        : undefined;
    for (const [i, part] of message.content.entries()) {
      const at = `${path}.content[${i}]`;
      if (part.type === "text") texts.push(this.userPart(part, at, "system"));
      else if (part.type === "refusal") refusals.push(part.text);
      else if (part.type === "tool_call") calls.push(this.toolCall(part, at));
      else {
        const raw = this.unmapped(
          part,
          at,
          part.type === "reasoning" ? "drop" : "fail",
          (replacement) =>
            replacement.type === "text" ? this.userPart(replacement, at, "system") : undefined,
        );
        if (raw !== undefined) texts.push(raw);
      }
    }
    written.content =
      plain ??
      (texts.length > 0
        ? texts.length === 1 &&
          isRecord(texts[0]) &&
          Object.keys(texts[0]).length === 2 &&
          texts[0].type === "text"
          ? texts[0].text
          : texts
        : null);
    if (refusals.length > 0) written.refusal = refusals.join("");
    if (calls.length > 0) written.tool_calls = calls;
    this.ext(message.extensions, path, written);
    return written;
  }

  tool(tool: ChatTool, path: string): unknown {
    if (tool.type === "function") {
      const fn: Record<string, unknown> = { name: tool.name };
      if (tool.description !== undefined) fn.description = tool.description;
      if (tool.parameters !== undefined) fn.parameters = tool.parameters;
      if (tool.strict !== undefined) fn.strict = tool.strict;
      const written: Record<string, unknown> = { type: "function", function: fn };
      this.ext(tool.extensions, path, written);
      return written;
    }
    if (tool.type === "freeform") {
      const custom: Record<string, unknown> = { name: tool.name };
      if (tool.description !== undefined) custom.description = tool.description;
      if (tool.format !== undefined) custom.format = writeFormat(tool.format);
      const written: Record<string, unknown> = { type: "custom", custom };
      this.ext(tool.extensions, path, written);
      return written;
    }
    if (tool.type === "vendor" && tool.api === API) return tool.value;
    const outcome = this.out.unmapped("item", path, tool, "fail");
    if ("raw" in outcome) return outcome.raw;
    if ("replace" in outcome)
      return this.out.replacement(() => this.tool(outcome.replace as ChatTool, path));
    return undefined;
  }
}

/**
 * Writes a request of the chat form as the body of a request of OpenAI's Chat Completions API.
 *
 * @param request The request.
 * @param options The fallback.
 * @returns The body.
 * @throws RackError `AI_UNMAPPED` for items without an equivalent that fail.
 */
export function writeRequest(
  request: ChatRequest,
  options: ChatWriteOptions = {},
): Record<string, unknown> {
  const out = new Output(API, options);
  const writer = new Writer(out, request.tools);
  const body: Record<string, unknown> = {};
  if (request.model !== undefined) body.model = request.model;
  else {
    const outcome = out.unmapped("required", "model", undefined, "fail");
    if ("replace" in outcome && typeof outcome.replace === "string") body.model = outcome.replace;
    if ("raw" in outcome && isRecord(outcome.raw)) mergeInto(body, outcome.raw);
  }
  const messages: unknown[] = [];
  if (request.system !== undefined && request.system.length > 0) {
    messages.push({ role: "system", content: writer.content(request.system, "system", "system") });
  }
  for (const [i, message] of request.messages.entries()) {
    const path = `messages[${i}]`;
    if (!("role" in message)) {
      if (message.type === "vendor" && message.api === API) messages.push(message.value);
      else {
        const outcome = out.unmapped("item", path, message, "fail");
        if ("raw" in outcome) messages.push(outcome.raw);
      }
      continue;
    }
    if (message.role === "assistant") {
      messages.push(writer.assistant(message, path));
      continue;
    }
    if (message.role === "user") {
      const rest: { part: ChatPart; index: number }[] = [];
      for (const [j, part] of message.content.entries()) {
        if (part.type !== "tool_result") {
          rest.push({ part, index: j });
          continue;
        }
        const at = `${path}.content[${j}]`;
        const written: Record<string, unknown> = {
          role: "tool",
          content: writer.content(part.content, `${at}.content`, "tool"),
          tool_call_id: part.id,
        };
        if (part.error !== undefined) out.unmapped("field", `${at}.error`, part.error, "drop");
        writer.ext(part.extensions, at, written);
        messages.push(written);
      }
      if (rest.length > 0 || message.content.length === 0) {
        const parts = rest.map(({ part }) => part);
        const single = rest.length === 1 ? rest[0] : undefined;
        const written: Record<string, unknown> = {
          role: "user",
          content:
            single !== undefined
              ? writer.content(parts, `${path}.content`, "user")
              : rest
                  .map(({ part, index }) =>
                    writer.userPart(part, `${path}.content[${index}]`, "user"),
                  )
                  .filter((p) => p !== undefined),
        };
        writer.ext(message.extensions, path, written);
        messages.push(written);
      } else if (message.extensions !== undefined) {
        writer.ext(message.extensions, path, {});
      }
      continue;
    }
    const written: Record<string, unknown> = {
      role: message.role,
      content: writer.content(message.content, `${path}.content`, message.role),
    };
    writer.ext(message.extensions, path, written);
    messages.push(written);
  }
  body.messages = messages;
  if (request.stream !== undefined) body.stream = request.stream;
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.topP !== undefined) body.top_p = request.topP;
  if (request.topK !== undefined) out.unmapped("field", "topK", request.topK, "drop");
  if (request.maxOutputTokens !== undefined) body.max_completion_tokens = request.maxOutputTokens;
  if (request.stop !== undefined) body.stop = request.stop;
  if (request.parallelToolCalls !== undefined) body.parallel_tool_calls = request.parallelToolCalls;
  const reasoning = request.reasoning;
  if (reasoning !== undefined) {
    if (reasoning.effort !== undefined) body.reasoning_effort = reasoning.effort;
    else if (reasoning.enabled === false) body.reasoning_effort = "none";
    if (reasoning.budgetTokens !== undefined)
      out.unmapped("field", "reasoning.budgetTokens", reasoning.budgetTokens, "drop");
    if (reasoning.summary !== undefined)
      out.unmapped("field", "reasoning.summary", reasoning.summary, "drop");
  }
  const format = request.output?.format;
  if (format !== undefined) {
    if (format.type === "text") body.response_format = { type: "text" };
    else if (format.type === "json") body.response_format = { type: "json_object" };
    else {
      const schema: Record<string, unknown> = { name: format.name ?? "response" };
      if (format.description !== undefined) schema.description = format.description;
      schema.schema = format.schema;
      if (format.strict !== undefined) schema.strict = format.strict;
      body.response_format = { type: "json_schema", json_schema: schema };
    }
  }
  if (request.output?.verbosity !== undefined) body.verbosity = request.output.verbosity;
  if (request.userId !== undefined) body.safety_identifier = request.userId;
  if (request.tools !== undefined) {
    body.tools = request.tools
      .map((tool, i) => writer.tool(tool, `tools[${i}]`))
      .filter((tool) => tool !== undefined);
  }
  if (request.toolChoice !== undefined) {
    const choice = request.toolChoice;
    if (choice.type === "tool") {
      const freeform =
        request.tools?.some((tool) => tool.type === "freeform" && tool.name === choice.name) ===
        true;
      body.tool_choice = freeform
        ? { type: "custom", custom: { name: choice.name } }
        : { type: "function", function: { name: choice.name } };
    } else body.tool_choice = choice.type;
    if (choice.extensions !== undefined) {
      const target: Record<string, unknown> = isRecord(body.tool_choice) ? body.tool_choice : {};
      writer.ext(choice.extensions, "toolChoice", target);
    }
  }
  writer.ext(request.extensions, "", body);
  out.finish();
  return body;
}

function writeUsage(usage: ChatUsage, out: Output, path: string): Record<string, unknown> {
  const written: Record<string, unknown> = {
    prompt_tokens: usage.inputTokens ?? 0,
    completion_tokens: usage.outputTokens ?? 0,
    total_tokens: usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
  };
  const prompt: Record<string, unknown> = {};
  if (usage.cacheReadTokens !== undefined) prompt.cached_tokens = usage.cacheReadTokens;
  if (usage.cacheWriteTokens !== undefined) prompt.cache_write_tokens = usage.cacheWriteTokens;
  if (Object.keys(prompt).length > 0) written.prompt_tokens_details = prompt;
  if (usage.reasoningTokens !== undefined)
    written.completion_tokens_details = { reasoning_tokens: usage.reasoningTokens };
  out.extensions(usage.extensions, path, written, { siblings: { "openai.responses": [] } });
  return written;
}

/** Joins a choice's text parts into one string, with the ranges of their citations moved into it. */
function joinText(
  parts: readonly ChatTextPart[],
  out: Output,
  path: string,
): { content: string; annotations: unknown[] } {
  let content = "";
  const annotations: unknown[] = [];
  for (const [i, part] of parts.entries()) {
    const offset = content.length;
    for (const [j, citation] of (part.citations ?? []).entries()) {
      const at = `${path}[${i}].citations[${j}]`;
      if (citation.type === "url") {
        const inner: Record<string, unknown> = {
          end_index: offset + (citation.end ?? part.text.length),
          start_index: offset + (citation.start ?? 0),
          title: citation.title ?? "",
          url: citation.url,
        };
        const annotation: Record<string, unknown> = { type: "url_citation", url_citation: inner };
        out.extensions(citation.extensions, at, annotation);
        annotations.push(annotation);
      } else if (citation.type === "vendor" && citation.api === API)
        annotations.push(citation.value);
      else {
        const outcome = out.unmapped("item", at, citation, "drop");
        if ("raw" in outcome) annotations.push(outcome.raw);
      }
    }
    content += part.text;
  }
  return { content, annotations };
}

/**
 * Writes a response of the chat form as the body of a response of OpenAI's Chat Completions API.
 *
 * @param response The response.
 * @param options The fallback.
 * @returns The body.
 * @throws RackError `AI_UNMAPPED` for items without an equivalent that fail.
 */
export function writeResponse(
  response: ChatResponse,
  options: ChatWriteOptions = {},
): Record<string, unknown> {
  const out = new Output(API, options);
  const writer = new Writer(out);
  const body: Record<string, unknown> = {
    id: response.id ?? newId("chatcmpl-"),
    object: "chat.completion",
    created: response.created ?? Math.floor(Date.now() / 1000),
  };
  if (response.model !== undefined) body.model = response.model;
  else {
    const outcome = out.unmapped("required", "model", undefined, "fail");
    if ("replace" in outcome && typeof outcome.replace === "string") body.model = outcome.replace;
  }
  body.choices = response.choices.map((choice, i) => {
    const path = `choices[${i}]`;
    const texts: ChatTextPart[] = [];
    const refusals: string[] = [];
    const calls: unknown[] = [];
    for (const [j, part] of choice.content.entries()) {
      const at = `${path}.content[${j}]`;
      if (part.type === "text") texts.push(part);
      else if (part.type === "refusal") refusals.push(part.text);
      else if (part.type === "tool_call") calls.push(writer.toolCall(part, at));
      else {
        const outcome = out.unmapped("item", at, part, part.type === "reasoning" ? "drop" : "fail");
        if ("replace" in outcome && isRecord(outcome.replace) && outcome.replace.type === "text") {
          texts.push(outcome.replace as unknown as ChatTextPart);
        }
      }
    }
    const message: Record<string, unknown> = { role: "assistant" };
    if (texts.length > 0) {
      const { content, annotations } = joinText(texts, out, `${path}.content`);
      message.content = content;
      for (const text of texts) out.extensions(text.extensions, path, {}, { fail: FOREIGN_FAILS });
      if (annotations.length > 0) message.annotations = annotations;
    } else message.content = null;
    message.refusal = refusals.length > 0 ? refusals.join("") : null;
    if (calls.length > 0) message.tool_calls = calls;
    const written: Record<string, unknown> = { index: i, message, logprobs: null };
    let reason: string | null = null;
    if (choice.stopReason !== undefined) {
      const mapped = STOP_WRITE[choice.stopReason];
      if (mapped !== undefined) reason = mapped;
      else {
        const outcome = out.unmapped("field", `${path}.stopReason`, choice.stopReason, "fail");
        if ("replace" in outcome && typeof outcome.replace === "string") {
          reason = STOP_WRITE[outcome.replace as ChatStopReason] ?? null;
        }
        if ("raw" in outcome && isRecord(outcome.raw)) mergeInto(written, outcome.raw);
      }
    }
    written.finish_reason = written.finish_reason ?? reason;
    if (choice.stopSequence !== undefined)
      out.unmapped("field", `${path}.stopSequence`, choice.stopSequence, "drop");
    writer.ext(choice.extensions, path, written);
    return written;
  });
  if (response.usage !== undefined) body.usage = writeUsage(response.usage, out, "usage");
  if (response.error !== undefined) out.unmapped("field", "error", response.error, "fail");
  writer.ext(response.extensions, "", body);
  out.finish();
  return body;
}

/**
 * Reads an error body of OpenAI's API.
 *
 * @param body `{ error: { message, type, param, code } }`.
 * @param status The HTTP status, if known.
 * @returns The error form.
 */
export function readError(body: unknown, status?: number): AiError {
  return readOpenAiError(API, body, status);
}

/**
 * Writes an error as OpenAI's API answers it.
 *
 * @param error The error form.
 * @returns The status and the body.
 */
export function writeError(error: AiError): { status: number; body: Record<string, unknown> } {
  return writeOpenAiError(API, error);
}

// --- Streams ----------------------------------------------------------------------------------

/**
 * The fields that a stream's `start` or `finish` event keeps, where a response keeps them. The
 * event holds them in the shape of its chunk: the chunk's own, those of its choice in a list of one
 * under `choices`, and those of the choice's `delta` within, which a response has in its message.
 *
 * The first chunk's choice only begins what the later ones bring, so none of it goes to the
 * response, and neither do empty content and `obfuscation`, which pads a chunk.
 *
 * @param type The event's type.
 * @param fields The event's extension fields of this API.
 * @returns The fields of the response, and those of the event's choice.
 * @decision .agents/decisions/261128_013446-ai-chat-formats.md#implementation
 */
export function responseFields(
  type: "start" | "finish",
  fields: Record<string, unknown>,
): { response: Record<string, unknown>; choice: Record<string, unknown> } {
  const { choices, finish_reason: reason, obfuscation: _, ...response } = fields;
  if (type === "start") return { response, choice: {} };
  const { delta, ...choice } = Array.isArray(choices) && isRecord(choices[0]) ? choices[0] : {};
  if (reason !== undefined) choice.finish_reason = reason;
  if (isRecord(delta)) {
    const message = Object.fromEntries(
      Object.entries(delta).filter(
        ([key, value]) =>
          !((key === "content" || key === "refusal") && (value === "" || value === null)),
      ),
    );
    if (Object.keys(message).length > 0) choice.message = message;
  }
  return { response, choice };
}

/**
 * The fields that a response keeps for a choice, in the shape in which the choice's `finish` event
 * keeps them, as {@link responseFields} reads it.
 *
 * @param fields The choice's extension fields of this API.
 * @returns The event's extension fields.
 * @decision .agents/decisions/261128_013446-ai-chat-formats.md#implementation
 */
export function finishFields(fields: Record<string, unknown>): Record<string, unknown> {
  const { finish_reason: reason, message, ...choice } = fields;
  if (message !== undefined) choice.delta = message;
  return {
    ...(Object.keys(choice).length === 0 ? {} : { choices: [choice] }),
    ...(reason === undefined ? {} : { finish_reason: reason }),
  };
}

/** Reports whether the writer writes an event as a chunk of its own. */
function writesChunk(event: ChatStreamEvent): boolean {
  if (event.type === "part") return event.part.type === "tool_call";
  return event.type !== "part_end" && event.type !== "citation" && event.type !== "vendor";
}

interface ChoiceState {
  next: number;
  text?: number;
  refusal?: number;
  tools: Map<number, number>;
  open: Set<number>;
}

/** Reads the chunks of a stream of OpenAI's Chat Completions API. */
export class StreamReader {
  private state: "before" | "open" | "ended" | "failed" = "before";
  private readonly choices = new Map<number, ChoiceState>();

  private choiceState(index: number): ChoiceState {
    checkPlace(index, 0);
    let state = this.choices.get(index);
    if (state === undefined) {
      state = { next: 0, tools: new Map(), open: new Set() };
      this.choices.set(index, state);
    }
    return state;
  }

  private begin(
    choice: number,
    state: ChoiceState,
    part: ChatPart,
    events: ChatStreamEvent[],
  ): number {
    const index = state.next++;
    checkPlace(choice, index);
    state.open.add(index);
    events.push({ type: "part", ...(choice === 0 ? {} : { choice }), index, part });
    return index;
  }

  private close(choice: number, state: ChoiceState, events: ChatStreamEvent[]): void {
    for (const index of [...state.open].sort((a, b) => a - b)) {
      events.push({ type: "part_end", ...(choice === 0 ? {} : { choice }), index });
    }
    state.open.clear();
    state.text = undefined;
    state.refusal = undefined;
    state.tools.clear();
  }

  /**
   * Reads one event.
   *
   * @param event The server-sent event: a chunk, `[DONE]`, or an error.
   * @returns The events of the form.
   * @throws RackError `AI_INVALID` for data that isn't JSON, or chunks after the end.
   */
  push(event: SseEvent): ChatStreamEvent[] {
    if (this.state === "ended") throw invalid(`a chunk of ${API} came after [DONE]`, { api: API });
    const events: ChatStreamEvent[] = [];
    if (event.data.trim() === "[DONE]") {
      // Only the end follows an error: the parts that it broke off never ended.
      if (this.state !== "failed") {
        for (const [choice, state] of [...this.choices.entries()].sort((a, b) => a[0] - b[0]))
          this.close(choice, state, events);
      }
      events.push({ type: "end" });
      this.state = "ended";
      return events;
    }
    const data = eventData(event, API);
    if (isRecord(data.error) && !Array.isArray(data.choices)) {
      events.push({ type: "error", error: readOpenAiError(API, data) });
      this.state = "failed";
      return events;
    }
    if (this.state === "failed")
      throw invalid(`a chunk of ${API} came after its error`, { api: API });
    const source = new Source(data, "chunk");
    if (data.object === "chat.completion.chunk") source.take("object");
    const first = this.state === "before";
    if (first) {
      const start: ChatStreamEvent = { type: "start" };
      const id = source.string("id");
      if (id !== undefined) start.id = id;
      const model = source.string("model");
      if (model !== undefined) start.model = model;
      const created = source.number("created");
      if (created !== undefined) start.created = created;
      events.push(start);
      this.state = "open";
    } else source.take("id", "model", "created");
    const choices = source.list("choices") ?? [];
    source.take("choices");
    for (const [position, value] of choices.entries()) {
      if (!isRecord(value)) continue;
      const choiceSource = new Source(value, `chunk.choices[${position}]`);
      const choice = choiceSource.number("index") ?? 0;
      const state = this.choiceState(choice);
      const before = events.length;
      let deltaRest: Record<string, unknown> | undefined;
      const delta = choiceSource.record("delta");
      if (delta !== undefined) {
        choiceSource.take("delta");
        const inner = new Source(delta, "delta");
        inner.take("role");
        // Empty content and null stay as the delta's own fields, so that its chunk is written back.
        const content =
          typeof delta.content === "string" && delta.content !== ""
            ? inner.string("content")
            : undefined;
        if (content !== undefined) {
          state.text ??= this.begin(choice, state, { type: "text", text: "" }, events);
          events.push({
            type: "delta",
            ...(choice === 0 ? {} : { choice }),
            index: state.text,
            field: "text",
            text: content,
          });
        }
        const refusal =
          typeof delta.refusal === "string" && delta.refusal !== ""
            ? inner.string("refusal")
            : undefined;
        if (refusal !== undefined) {
          state.refusal ??= this.begin(choice, state, { type: "refusal", text: "" }, events);
          events.push({
            type: "delta",
            ...(choice === 0 ? {} : { choice }),
            index: state.refusal,
            field: "text",
            text: refusal,
          });
        }
        const calls = inner.list("tool_calls");
        if (calls !== undefined) {
          inner.take("tool_calls");
          for (const call of calls) {
            if (!isRecord(call) || typeof call.index !== "number")
              throw invalid("a tool call delta lacks its index", { api: API });
            const key = call.type === "custom" || isRecord(call.custom) ? "custom" : "function";
            const fn = isRecord(call[key]) ? (call[key] as Record<string, unknown>) : {};
            let index = state.tools.get(call.index);
            if (index === undefined) {
              if (typeof call.id !== "string" || typeof fn.name !== "string") {
                throw invalid(`the first delta of tool call ${call.index} lacks its id or name`, {
                  api: API,
                });
              }
              const part: ChatToolCallPart = {
                type: "tool_call",
                id: call.id,
                name: fn.name,
                input: "",
              };
              if (key === "custom") part.freeform = true;
              index = this.begin(choice, state, part, events);
              state.tools.set(call.index, index);
            }
            const text = fn[key === "custom" ? "input" : "arguments"];
            if (typeof text === "string" && text !== "") {
              events.push({
                type: "delta",
                ...(choice === 0 ? {} : { choice }),
                index,
                field: "input",
                text,
              });
            }
          }
        }
        deltaRest = inner.rest();
      }
      const reason = choiceSource.string("finish_reason");
      if (reason === undefined) choiceSource.isNull("finish_reason");
      if (reason !== undefined) {
        this.close(choice, state, events);
        const finish: ChatStreamEvent = { type: "finish", ...(choice === 0 ? {} : { choice }) };
        if (STOP_READ[reason] !== undefined) finish.stopReason = STOP_READ[reason];
        if (STOP_READ[reason] === undefined || reason === "function_call")
          extend(finish, API, { finish_reason: reason });
        events.push(finish);
      }
      choiceSource.isNull("logprobs");
      // Fields of the choice that don't map go with its first event that the writer writes as a
      // chunk, in the chunk's own shape.
      const choiceRest = {
        ...(choiceSource.rest() ?? {}),
        ...(deltaRest === undefined ? {} : { delta: deltaRest }),
      };
      if (Object.keys(choiceRest).length > 0) {
        // The first chunk's choice belongs to the start event, which the writer writes with it.
        const target =
          events.slice(before).find((e) => writesChunk(e)) ??
          events[before] ??
          (first && choice === 0 ? events[0] : undefined);
        if (target !== undefined && target.type !== "vendor")
          extend(target, API, { choices: [choiceRest] });
        else events.push({ type: "vendor", api: API, value: keep(data, "chunk") });
      }
    }
    const usage = source.record("usage");
    if (usage !== undefined) {
      source.take("usage");
      events.push({ type: "usage", usage: readUsage(usage, "usage") });
    } else source.isNull("usage");
    const chunkRest = source.rest();
    if (events.length === 0) {
      events.push({ type: "vendor", api: API, value: keep(data, "chunk") });
    } else if (chunkRest !== undefined) {
      // The chunk's fields go with the first event that the writer writes as a chunk again.
      const target =
        events.find((e): e is Exclude<ChatStreamEvent, VendorItem> => writesChunk(e)) ??
        events.find((e): e is Exclude<ChatStreamEvent, VendorItem> => e.type !== "vendor");
      if (target !== undefined) extend(target, API, chunkRest);
    }
    return events;
  }

  /**
   * Ends the stream.
   *
   * @returns No more events.
   * @throws RackError `AI_INVALID` when the stream ended before `[DONE]` or an error.
   */
  end(): ChatStreamEvent[] {
    if (this.state !== "ended" && this.state !== "failed") {
      throw invalid(`the stream of ${API} ended before [DONE]`, { api: API });
    }
    return [];
  }
}

interface WrittenPart {
  kind: "text" | "refusal" | "tool_call";
  call?: number;
  freeform?: boolean;
}

/** Writes events of the form as the chunks of a stream of OpenAI's Chat Completions API. */
export class StreamWriter {
  private readonly out: Output;
  private readonly writer: Writer;
  private readonly includeUsage: boolean;
  private id = "";
  private created = 0;
  private model = "";
  private started = false;
  private ended = false;
  private usage: ChatUsage | undefined;
  private usageExtensions: Extensions | undefined;
  private readonly parts = new Map<string, WrittenPart | null>();
  private readonly calls = new Map<number, number>();
  private readonly roles = new Set<number>();

  /** @param options The fallback, and whether to send a closing chunk of usage. */
  constructor(options: ChatWriteOptions = {}) {
    this.out = new Output(API, options);
    this.writer = new Writer(this.out);
    this.includeUsage = options.includeUsage ?? false;
  }

  /**
   * Writes one event of the form.
   *
   * @param event The event.
   * @returns The server-sent events.
   * @throws RackError `AI_UNMAPPED` at an event that holds an item without an equivalent that
   *   fails; `AI_INVALID` for events out of order.
   */
  push(event: ChatStreamEvent): SseEvent[] {
    const result = this.write(event);
    this.out.finish();
    return result;
  }

  private chunk(
    choices: unknown[],
    extensions?: Extensions,
    extra?: Record<string, unknown>,
  ): SseEvent {
    const chunk: Record<string, unknown> = {
      id: this.id,
      object: "chat.completion.chunk",
      created: this.created,
      model: this.model,
      choices,
    };
    if (extra !== undefined) mergeInto(chunk, extra);
    const own = extensions?.[API];
    if (own !== undefined) {
      // The fields of the event's choice come as a list of one, in the chunk's own shape.
      const { choices: extra, ...others } = own as Record<string, unknown>;
      const first = choices[0];
      if (Array.isArray(extra) && isRecord(extra[0]) && isRecord(first)) mergeInto(first, extra[0]);
      mergeInto(chunk, others);
    }
    if (extensions !== undefined) {
      const foreign = Object.fromEntries(Object.entries(extensions).filter(([api]) => api !== API));
      if (Object.keys(foreign).length > 0) this.writer.ext(foreign, "event", {});
    }
    return { data: json(chunk) };
  }

  private role(choice: number): SseEvent[] {
    if (this.roles.has(choice)) return [];
    this.roles.add(choice);
    return [
      this.chunk([
        { index: choice, delta: { role: "assistant" }, logprobs: null, finish_reason: null },
      ]),
    ];
  }

  private write(event: ChatStreamEvent): SseEvent[] {
    if (this.ended) {
      if (event.type === "end") return [];
      throw invalid(`an event came after the stream of ${API} ended`, { type: event.type });
    }
    const choice = "choice" in event ? (event.choice ?? 0) : 0;
    switch (event.type) {
      case "start": {
        this.started = true;
        this.id = event.id ?? newId("chatcmpl-");
        this.created = event.created ?? Math.floor(Date.now() / 1000);
        if (event.model !== undefined) this.model = event.model;
        else {
          const outcome = this.out.unmapped("required", "start.model", undefined, "fail");
          if ("replace" in outcome && typeof outcome.replace === "string")
            this.model = outcome.replace;
        }
        if (event.usage !== undefined) this.usage = event.usage;
        this.roles.add(0);
        return [
          this.chunk(
            [{ index: 0, delta: { role: "assistant" }, logprobs: null, finish_reason: null }],
            event.extensions,
          ),
        ];
      }
      case "part": {
        this.mustStart();
        checkPlace(choice, event.index);
        const key = `${choice}:${event.index}`;
        const result = this.role(choice);
        const part = event.part;
        if (part.type === "text" || part.type === "refusal") {
          this.parts.set(key, { kind: part.type });
          return result;
        }
        if (part.type === "tool_call") {
          const call = this.calls.get(choice) ?? 0;
          this.calls.set(choice, call + 1);
          const freeform = part.freeform === true;
          this.parts.set(key, { kind: "tool_call", call, freeform });
          const written = freeform
            ? { index: call, id: part.id, type: "custom", custom: { name: part.name, input: "" } }
            : {
                index: call,
                id: part.id,
                type: "function",
                function: { name: part.name, arguments: "" },
              };
          result.push(
            this.chunk(
              [
                {
                  index: choice,
                  delta: { tool_calls: [written] },
                  logprobs: null,
                  finish_reason: null,
                },
              ],
              event.extensions,
            ),
          );
          return result;
        }
        this.parts.set(key, null);
        this.out.unmapped(
          "item",
          `part[${event.index}]`,
          part,
          part.type === "reasoning" ? "drop" : "fail",
        );
        return result;
      }
      case "delta": {
        const part = this.place(choice, event.index);
        if (part === null) return [];
        let delta: Record<string, unknown> | undefined;
        if (event.field === "text" && part.kind === "text") delta = { content: event.text };
        else if (event.field === "text" && part.kind === "refusal") delta = { refusal: event.text };
        else if (event.field === "input" && part.kind === "tool_call") {
          delta = {
            tool_calls: [
              part.freeform
                ? { index: part.call, custom: { input: event.text } }
                : { index: part.call, function: { arguments: event.text } },
            ],
          };
        }
        if (delta === undefined) {
          this.out.unmapped("item", `delta[${event.index}].${event.field}`, event, "drop");
          return [];
        }
        return [
          this.chunk(
            [{ index: choice, delta, logprobs: null, finish_reason: null }],
            event.extensions,
          ),
        ];
      }
      case "citation": {
        this.place(choice, event.index);
        this.out.unmapped("item", `citation[${event.index}]`, event.citation, "drop");
        return [];
      }
      case "part_end":
        this.place(choice, event.index);
        return [];
      case "finish": {
        this.mustStart();
        const result = this.role(choice);
        let reason: string | null = null;
        if (event.stopReason !== undefined) {
          const mapped = STOP_WRITE[event.stopReason];
          if (mapped !== undefined) reason = mapped;
          else {
            const outcome = this.out.unmapped(
              "field",
              "finish.stopReason",
              event.stopReason,
              "fail",
            );
            if ("replace" in outcome && typeof outcome.replace === "string") {
              reason = STOP_WRITE[outcome.replace as ChatStopReason] ?? null;
            }
          }
        }
        const own = event.extensions?.[API];
        const override =
          own !== undefined && typeof own.finish_reason === "string"
            ? own.finish_reason
            : undefined;
        const extensions =
          own === undefined
            ? event.extensions
            : {
                ...event.extensions,
                [API]: Object.fromEntries(
                  Object.entries(own).filter(([key]) => key !== "finish_reason"),
                ),
              };
        result.push(
          this.chunk(
            [{ index: choice, delta: {}, logprobs: null, finish_reason: override ?? reason }],
            extensions,
          ),
        );
        return result;
      }
      case "usage":
        // Usage reports the usage so far; a later report may leave out what an earlier one gave.
        this.usage = { ...this.usage, ...event.usage };
        this.usageExtensions = event.extensions;
        return [];
      case "end": {
        this.mustStart();
        this.ended = true;
        const result: SseEvent[] = [];
        if (this.includeUsage && this.usage !== undefined) {
          result.push(
            this.chunk([], this.usageExtensions, {
              usage: writeUsage(this.usage, this.out, "usage"),
            }),
          );
        }
        result.push({ data: "[DONE]" });
        return result;
      }
      case "error": {
        this.ended = true;
        return [{ data: json(writeOpenAiError(API, event.error).body) }];
      }
      case "vendor":
        if (event.api === API) return [{ data: json(event.value) }];
        this.out.unmapped("item", "event", event, "drop");
        return [];
      default:
        this.out.unmapped("item", "event", event, "drop");
        return [];
    }
  }

  private mustStart(): void {
    if (!this.started)
      throw invalid(`a stream of ${API} must begin with a start event`, { api: API });
  }

  private place(choice: number, index: number): WrittenPart | null {
    const part = this.parts.get(`${choice}:${index}`);
    if (part === undefined)
      throw invalid(`an event came for the part ${index}, which hasn't begun`, { index });
    return part;
  }
}
