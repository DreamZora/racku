/**
 * OpenAI's Chat Completions API, `openai.chat`, and the chat form: requests, responses, streams,
 * and errors, both ways.
 *
 * @decision .agents/decisions/261128_013446-ai-chat-formats.md#openai-chat-completions
 * @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md
 */
import {
  type AiError,
  define,
  type Extensions,
  extend,
  fromDataUrl,
  invalid,
  isRecord,
  keep,
  type Media,
  mapValue,
  mergeInto,
  Output,
  puts,
  required,
  settle,
  table,
  toBase64,
  toDataUrl,
  type VendorItem,
} from "../common.ts";
import type { SseEvent } from "../sse.ts";
import {
  type ChatAudioPart,
  type ChatCitation,
  ChatCitationSchema,
  type ChatFilePart,
  type ChatImagePart,
  type ChatMessage,
  ChatMessageItemSchema,
  type ChatPart,
  type ChatReasoningPart,
  type ChatRefusalPart,
  type ChatRequest,
  type ChatResponse,
  type ChatStopReason,
  ChatStopReasonSchema,
  type ChatStreamEvent,
  ChatStreamEventSchema,
  type ChatTextPart,
  type ChatTool,
  type ChatToolCallPart,
  type ChatToolResultPart,
  ChatToolSchema,
  type ChatUsage,
  type ChatWriteOptions,
} from "./form.ts";
import { readOpenAiError, writeOpenAiError } from "./openai-errors.ts";
import {
  Budget,
  checkPlace,
  effortOf,
  eventData,
  FOREIGN_FAILS,
  fill,
  isDone,
  json,
  laterUsage,
  MAX_BYTES,
  newId,
  type PlacedPart,
  placed,
  Source,
  standIn,
  standInPart,
  structure,
  unplaced,
  urlType,
} from "./shared.ts";

const API = "openai.chat";
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const STOP_READ: Record<string, ChatStopReason> = table({
  stop: "end",
  length: "max_tokens",
  tool_calls: "tool_calls",
  content_filter: "content_filter",
  function_call: "tool_calls",
  // @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#finish-reasons-of-other-vendors
  model_length: "context_limit",
  model_context_window_exceeded: "context_limit",
  sensitive: "content_filter",
  eos: "end",
});
/** The finish reasons with which vendors say that they cut an answer, which isn't a model's stop. */
const CUT: ReadonlySet<unknown> = new Set([
  "error",
  "network_error",
  "insufficient_system_resource",
  "aborted",
  "abort",
  "server_interrupted",
]);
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

const AUDIO_TYPES: Record<string, string> = table({ wav: "audio/wav", mp3: "audio/mpeg" });

function vendor(value: unknown, path: string): VendorItem {
  return { type: "vendor", api: API, value: keep(value, path) };
}

/** Whether a vendor part of an answer is a call that racku doesn't know, and no chunk of content. */
function isCall(value: unknown): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    (typeof value.id === "string" || isRecord(value.function) || isRecord(value.custom))
  );
}

/**
 * Reads a finish reason, which stays beside a stop reason of the form that writes another one, such
 * as the `stop` with which a vendor ends an answer that calls tools.
 *
 * @param target The choice, or the event that finishes it.
 * @param reason The finish reason.
 * @param called Whether the choice holds a call that a caller can run, a `tool_call` part.
 */
function readStop(
  target: { stopReason?: ChatStopReason; extensions?: Extensions },
  reason: string,
  called: boolean,
): void {
  const stop = called && reason === "stop" ? "tool_calls" : STOP_READ[reason];
  if (stop !== undefined) target.stopReason = stop;
  if (stop === undefined || STOP_WRITE[stop] !== reason)
    extend(target, API, { finish_reason: reason });
}

/** The error of an answer whose finish reason says that the vendor cut it. */
function cutError(reason: string): AiError {
  return {
    message: `the vendor cut the answer, with the finish_reason "${reason}"`,
    type: "server",
    code: reason,
  };
}

/**
 * Whether the fields of this API that a response keeps, for itself or for a choice, say that its
 * vendor failed: with an error, or with a finish reason that stands for one.
 *
 * @param fields The extension fields, if any.
 * @returns Whether they do.
 * @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#errors-inside-answers
 */
export function reportsFailure(fields: Record<string, unknown> | undefined): boolean {
  return isRecord(fields?.error) || CUT.has(fields?.finish_reason);
}

// --- Reading ----------------------------------------------------------------------------------

function readMediaUrl(url: string): Media {
  const data = fromDataUrl(url);
  return data === undefined
    ? { type: "url", url }
    : { type: "data", data: data.data, mediaType: data.mediaType };
}

/**
 * The fields in which a message, or a delta, of other vendors' Chat Completions holds a model's
 * reasoning as text, the one that most of them read first.
 *
 * @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#reasoning-in-chat-completions
 */
const REASONING_TEXTS = ["reasoning_content", "reasoning"] as const;
const REASONING_KEYS: ReadonlySet<string> = new Set([...REASONING_TEXTS, "reasoning_details"]);

/** The field that holds the reasoning as text: the first that isn't empty, or else the first. */
function reasoningText(
  object: Record<string, unknown>,
): (typeof REASONING_TEXTS)[number] | undefined {
  const texts = REASONING_TEXTS.filter((field) => typeof object[field] === "string");
  return texts.find((field) => object[field] !== "") ?? texts[0];
}

/** A reasoning part of this API, which its message holds in `field`. */
function reasoningPart(field: ChatReasoningPart["field"]): ChatReasoningPart {
  return field === undefined || field === "reasoning_content"
    ? { type: "reasoning", api: API }
    : { type: "reasoning", api: API, field };
}

/** Reads the reasoning that the fields of an assistant message hold. */
function readReasoning(source: Source): ChatReasoningPart[] {
  const field = reasoningText(source.object);
  const details = source.list("reasoning_details");
  if (field === undefined && details === undefined) return [];
  // A text beside details only repeats them, and the details hold the signatures.
  const part = reasoningPart(details === undefined ? field : "reasoning_details");
  if (field !== undefined) part.text = source.string(field) as string;
  if (details !== undefined) {
    source.take("reasoning_details");
    const kept = keep(details, `${source.path}.reasoning_details`);
    extend(part, API, { reasoning_details: kept });
  }
  return [part];
}

/** Whether a value is a text chunk with no other field. */
function isPlainText(value: unknown): value is { type: "text"; text: string } {
  return (
    isRecord(value) &&
    value.type === "text" &&
    typeof value.text === "string" &&
    Object.keys(value).length === 2
  );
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

/**
 * Reads a chunk of the list that the `content` of an answer can hold: text, a refusal, a
 * `thinking` chunk, in which Mistral has its models' reasoning, or one that racku doesn't know.
 */
function readAnswerPart(
  value: unknown,
  path: string,
): ChatTextPart | ChatRefusalPart | ChatReasoningPart | VendorItem {
  const part = readPart(value, path);
  if (part.type === "text" || part.type === "refusal") return part;
  if (isRecord(value) && value.type === "thinking" && Array.isArray(value.thinking)) {
    const texts: unknown[] = value.thinking;
    if (texts.every(isPlainText)) {
      const source = new Source(value, path);
      source.take("type", "thinking");
      const reasoning = reasoningPart("content");
      reasoning.text = texts.map(({ text }) => text).join("");
      const signature = source.string("signature");
      if (signature !== undefined) reasoning.signature = signature;
      extend(reasoning, API, source.rest());
      return reasoning;
    }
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
  } else if (role === "assistant" && Array.isArray(value.content)) {
    content = value.content.map((part, i) => readAnswerPart(part, `${path}.content[${i}]`));
  } else content = readContent(value.content, `${path}.content`);
  if (content === undefined) return vendor(value, path);
  source.take("content");
  const message: ChatMessage = { role, content };
  if (role === "assistant") {
    content.unshift(...readReasoning(source));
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
 * @returns The response, with an `error` where its vendor reports one, or says with a finish reason
 *   that it cut the answer.
 * @throws RackError `AI_INVALID` when the body isn't an object, or its choices aren't a list and it
 *   holds no error.
 */
export function readResponse(body: unknown): ChatResponse {
  const object = structure(body, "body");
  const source = new Source(object, "body");
  // A vendor that fails once its answer began reports that inside it, at the top or in a choice.
  // The report stays among the extension fields too, with which the writer puts it back.
  // @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#errors-inside-answers
  let error = isRecord(object.error) ? readOpenAiError(API, { error: object.error }) : undefined;
  let cut: AiError | undefined;
  const choices = source.list("choices") ?? (error === undefined ? undefined : []);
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
        choice.content.push(...readReasoning(inner));
        if (Array.isArray(message.content)) {
          inner.take("content");
          choice.content.push(
            ...message.content.map((part, j) =>
              readAnswerPart(part, `${path}.message.content[${j}]`),
            ),
          );
        } else if (typeof message.content === "string") {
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
      if (isRecord(value.error)) error ??= readOpenAiError(API, { error: value.error });
      const reason = outer.string("finish_reason");
      if (reason !== undefined) {
        const called = choice.content.some((part) => part.type === "tool_call");
        readStop(choice, reason, called);
        if (CUT.has(reason)) cut ??= cutError(reason);
      } else outer.isNull("finish_reason");
      outer.isNull("logprobs");
      extend(choice, API, outer.rest());
      return choice;
    }),
  };
  // What a vendor says of its failure comes before what only a finish reason says.
  error ??= cut;
  if (error !== undefined) response.error = error;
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

/**
 * The formats of `reasoning_details` whose texts go back only with their signature. An item without
 * one counts as Claude's, as in OpenRouter's own SDK.
 */
const SIGNED: ReadonlySet<unknown> = new Set([
  "anthropic-claude-v1",
  "google-gemini-v1",
  undefined,
  null,
]);

/** Whether an item of `reasoning_details` is a text that lacks the signature it goes back with. */
function isUnsigned(item: unknown): boolean {
  return (
    isRecord(item) && item.type === "reasoning.text" && SIGNED.has(item.format) && !item.signature
  );
}

class Writer {
  constructor(
    readonly out: Output,
    readonly tools: readonly ChatTool[] = [],
  ) {}

  /** Writes a form object's extension fields; `foreign` as {@link Output.extensions} has it. */
  ext(
    extensions: Extensions | undefined,
    path: string,
    target: Record<string, unknown>,
    foreign = false,
  ): void {
    this.out.extensions(extensions, path, target, {
      fail: FOREIGN_FAILS,
      siblings: { "openai.responses": SIBLING_FIELDS },
      foreign,
    });
  }

  /** A part of a user message. */
  userPart(part: ChatPart, path: string, role: "user" | "system" | "developer" | "tool"): unknown {
    if (part.type === "text") {
      const written: Record<string, unknown> = { type: "text", text: part.text };
      if (part.citations !== undefined)
        settle(this.out, `${path}.citations`, part.citations, "drop", written);
      this.ext(part.extensions, path, written);
      return written;
    }
    if (part.type === "vendor" && part.api === API) return part.value;
    const unmapped = (): unknown =>
      standInPart(this.out, path, part, (given) => this.userPart(given, path, role));
    if (role !== "user") return unmapped();
    switch (part.type) {
      case "image": {
        const source = part.source;
        let url: string | undefined;
        if (source.type === "url") url = source.url;
        else if (source.type === "data") url = toDataUrl(source.mediaType, source.data);
        if (url === undefined) return unmapped();
        const image: Record<string, unknown> = { url };
        if (part.detail !== undefined) image.detail = part.detail;
        const written: Record<string, unknown> = { type: "image_url", image_url: image };
        urlType(this.out, source, path, written);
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
          return unmapped();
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
        else return unmapped();
        if (part.filename !== undefined) file.filename = part.filename;
        const written: Record<string, unknown> = { type: "file", file };
        if (part.title !== undefined)
          settle(this.out, `${path}.title`, part.title, "drop", written);
        this.ext(part.extensions, path, written);
        return written;
      }
      default:
        return unmapped();
    }
  }

  content(parts: readonly PlacedPart[], role: "user" | "system" | "developer" | "tool"): unknown {
    const [only] = parts;
    if (parts.length === 1 && only?.part.type === "text" && only.part.citations === undefined) {
      // One text part is a string, unless fields of the API remain once the fallback has seen the others.
      const { text, extensions } = only.part;
      const fields: Record<string, unknown> = {};
      this.ext(extensions, only.path, fields);
      if (Object.keys(fields).length === 0) return text;
      return [{ type: "text", text, ...fields }];
    }
    return parts
      .map(({ part, path }) => this.userPart(part, path, role))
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

  /** The chunk of a list of `content` that holds a model's reasoning. */
  thinking(part: ChatReasoningPart, path: string): Record<string, unknown> {
    const { text = "" } = part;
    const written: Record<string, unknown> = {
      type: "thinking",
      thinking: text === "" ? [] : [{ type: "text", text }],
    };
    if (part.signature !== undefined) written.signature = part.signature;
    unplaced(this.out, part, path, written, "summary", "encrypted");
    this.ext(part.extensions, path, written);
    return written;
  }

  /** Puts a model's reasoning into the fields of its message, or of a delta, that held it. */
  private fields(
    part: ChatReasoningPart,
    path: string,
    message: Record<string, unknown>,
    answer: boolean,
  ): void {
    const { field = "reasoning_content", text } = part;
    const fields: Record<string, unknown> = {};
    unplaced(this.out, part, path, fields, "summary", "signature", "encrypted");
    this.ext(part.extensions, path, fields);
    if (field !== "reasoning_details") {
      if (text !== undefined) message[field] = `${message[field] ?? ""}${text}`;
    } else if (answer) {
      if (text !== undefined) message.reasoning = `${message.reasoning ?? ""}${text}`;
    } else if (Array.isArray(fields.reasoning_details)) {
      // The vendor refuses a request with an unsigned text of these models, and takes one without.
      fields.reasoning_details = fields.reasoning_details.flatMap((item, i) => {
        if (!isUnsigned(item)) return [item];
        const at = `${path}.reasoning_details[${i}]`;
        const outcome = this.out.unmapped("item", at, item, "drop");
        if ("replace" in outcome)
          throw invalid(`the fallback's answer for ${at} can't be a value of the form`, {
            path: at,
          });
        return "raw" in outcome ? [outcome.raw] : [];
      });
    }
    const { reasoning_details: held } = message;
    if (Array.isArray(held) && Array.isArray(fields.reasoning_details))
      fields.reasoning_details = [...held, ...fields.reasoning_details];
    mergeInto(message, fields);
  }

  /**
   * Puts a part that only answers of this API have where its message held it: a model's reasoning,
   * a call that racku doesn't know, or another chunk of the list of `content`.
   *
   * @param part The part.
   * @param path Its place.
   * @param message What takes a model's reasoning: the fields of the message, or its delta.
   * @param calls The message's calls.
   * @param answer Whether the message answers a request, rather than goes back in one.
   * @returns `undefined` for a part that isn't one of these, or that lacks what goes back;
   *   otherwise the part's `chunk` in the list of `content`, where it has one there.
   * @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#reasoning-in-chat-completions
   */
  own(
    part: ChatPart,
    path: string,
    message: Record<string, unknown>,
    calls: unknown[],
    answer: boolean,
  ): { chunk?: unknown } | undefined {
    if (part.type === "reasoning" && part.api === API) {
      if (part.field === "content") return { chunk: this.thinking(part, path) };
      const details = part.extensions?.[API]?.reasoning_details;
      // The text only repeats the details, so it doesn't go back without them.
      if (part.field === "reasoning_details" && !answer && !Array.isArray(details))
        return undefined;
      this.fields(part, path, message, answer);
      return {};
    }
    if (part.type !== "vendor" || part.api !== API) return undefined;
    if (!isCall(part.value)) return { chunk: part.value };
    calls.push(part.value);
    return {};
  }

  assistant(message: ChatMessage, path: string): Record<string, unknown> {
    const written: Record<string, unknown> = { role: "assistant" };
    const texts: unknown[] = [];
    const refusals: string[] = [];
    const calls: unknown[] = [];
    // A model's reasoning, and what a fallback gives for a part that the message holds as text.
    const fields: Record<string, unknown> = {};
    const add = (part: ChatPart, at: string): void => {
      const own = this.own(part, at, fields, calls, false);
      if (own !== undefined) {
        if (own.chunk !== undefined) texts.push(own.chunk);
      } else if (part.type === "text") texts.push(this.userPart(part, at, "system"));
      else if (part.type === "refusal") {
        refusals.push(part.text);
        this.ext(part.extensions, at, fields, true);
      } else if (part.type === "tool_call") calls.push(this.toolCall(part, at));
      else standInPart(this.out, at, part, (given) => add(given, at));
    };
    for (const [i, part] of message.content.entries()) add(part, `${path}.content[${i}]`);
    const [only] = texts;
    const plain =
      texts.length === 1 &&
      isRecord(only) &&
      Object.keys(only).length === 2 &&
      only.type === "text" &&
      typeof only.text === "string";
    written.content = plain ? only.text : texts.length > 0 ? texts : null;
    if (refusals.length > 0) written.refusal = refusals.join("");
    if (calls.length > 0) written.tool_calls = calls;
    mergeInto(written, fields);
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
    return standIn(this.out, path, tool, "fail", ChatToolSchema, (given) => this.tool(given, path));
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
  // What the fallback gives for fields goes into the body last, so that no field replaces it.
  const given: Record<string, unknown> = {};
  if (request.model !== undefined) body.model = request.model;
  else required(out, "model", given, puts(body, "model", "string"));
  const messages: unknown[] = [];
  if (request.system !== undefined && request.system.length > 0) {
    messages.push({
      role: "system",
      content: writer.content(placed(request.system, "system"), "system"),
    });
  }
  const write = (message: ChatMessage | VendorItem, path: string): void => {
    if (!("role" in message)) {
      if (message.type === "vendor" && message.api === API) messages.push(message.value);
      else standIn(out, path, message, "fail", ChatMessageItemSchema, (item) => write(item, path));
      return;
    }
    if (message.role === "assistant") {
      messages.push(writer.assistant(message, path));
      return;
    }
    if (message.role === "user") {
      const rest: PlacedPart[] = [];
      for (const [j, part] of message.content.entries()) {
        const at = `${path}.content[${j}]`;
        if (part.type !== "tool_result") {
          rest.push({ part, path: at });
          continue;
        }
        const written: Record<string, unknown> = {
          role: "tool",
          content: writer.content(placed(part.content, `${at}.content`), "tool"),
          tool_call_id: part.id,
        };
        if (part.error !== undefined) settle(out, `${at}.error`, part.error, "drop", written);
        writer.ext(part.extensions, at, written);
        messages.push(written);
      }
      if (rest.length > 0 || message.content.length === 0) {
        const written: Record<string, unknown> = {
          role: "user",
          content: writer.content(rest, "user"),
        };
        writer.ext(message.extensions, path, written);
        messages.push(written);
        // A message of results only is no message of its own, but one for each.
      } else writer.ext(message.extensions, path, given, true);
      return;
    }
    const written: Record<string, unknown> = {
      role: message.role,
      content: writer.content(placed(message.content, `${path}.content`), message.role),
    };
    writer.ext(message.extensions, path, written);
    messages.push(written);
  };
  for (const [i, message] of request.messages.entries()) write(message, `messages[${i}]`);
  body.messages = messages;
  if (request.stream !== undefined) body.stream = request.stream;
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.topP !== undefined) body.top_p = request.topP;
  if (request.topK !== undefined) settle(out, "topK", request.topK, "drop", given);
  if (request.maxOutputTokens !== undefined) body.max_completion_tokens = request.maxOutputTokens;
  if (request.stop !== undefined) body.stop = request.stop;
  if (request.parallelToolCalls !== undefined) body.parallel_tool_calls = request.parallelToolCalls;
  const reasoning = request.reasoning;
  if (reasoning !== undefined) {
    const effort = effortOf(out, reasoning, given);
    if (effort !== undefined) body.reasoning_effort = effort;
    for (const field of ["budgetTokens", "summary"] as const) {
      if (reasoning[field] !== undefined)
        settle(out, `reasoning.${field}`, reasoning[field], "drop", given);
    }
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
  const tools = request.tools
    ?.map((tool, i) => writer.tool(tool, `tools[${i}]`))
    .filter((tool) => tool !== undefined);
  if (tools !== undefined) body.tools = tools;
  if (request.toolChoice !== undefined) {
    const choice = request.toolChoice;
    if (choice.type === "tool") {
      // The tools as they are written count, since a fallback can have given the one chosen.
      const freeform = tools?.some(
        (tool) => isRecord(tool) && isRecord(tool.custom) && tool.custom.name === choice.name,
      );
      body.tool_choice = freeform
        ? { type: "custom", custom: { name: choice.name } }
        : { type: "function", function: { name: choice.name } };
    } else body.tool_choice = choice.type;
    if (isRecord(body.tool_choice)) writer.ext(choice.extensions, "toolChoice", body.tool_choice);
    else writer.ext(choice.extensions, "toolChoice", given, true);
  }
  mergeInto(body, given);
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

/**
 * Writes the citations of a text part as annotations of its message, whose content is one string.
 *
 * @param part The part.
 * @param out The write.
 * @param path The part's place.
 * @param offset Where the part begins in the content, which moves the ranges of its citations.
 * @param annotations The annotations, to add to.
 */
function annotate(
  part: ChatTextPart,
  out: Output,
  path: string,
  offset: number,
  annotations: unknown[],
): void {
  const write = (citation: ChatCitation, at: string): void => {
    if (citation.type === "url") {
      const inner: Record<string, unknown> = {
        end_index: offset + (citation.end ?? part.text.length),
        start_index: offset + (citation.start ?? 0),
        title: citation.title ?? "",
        url: citation.url,
      };
      const annotation: Record<string, unknown> = { type: "url_citation", url_citation: inner };
      if (citation.citedText !== undefined)
        settle(out, `${at}.citedText`, citation.citedText, "drop", annotation);
      out.extensions(citation.extensions, at, annotation);
      annotations.push(annotation);
    } else if (citation.type === "vendor" && citation.api === API) annotations.push(citation.value);
    else standIn(out, at, citation, "drop", ChatCitationSchema, (given) => write(given, at));
  };
  for (const [i, citation] of (part.citations ?? []).entries())
    write(citation, `${path}.citations[${i}]`);
}

/** Writes a stop reason as the finish reason of a choice, whose object `choice` is. */
function writeStop(
  reason: ChatStopReason,
  out: Output,
  path: string,
  choice: Record<string, unknown>,
): void {
  const write = (value: ChatStopReason): boolean => {
    const written = STOP_WRITE[value];
    if (written !== undefined) choice.finish_reason = written;
    return written !== undefined;
  };
  mapValue(out, path, reason, "fail", choice, write, ChatStopReasonSchema);
}

/** Whether a response keeps, among its extension fields, how its vendor reported the error. */
function reportsError(response: ChatResponse): boolean {
  return [response, ...response.choices].some(({ extensions }) =>
    reportsFailure(extensions?.[API]),
  );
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
  const given: Record<string, unknown> = {};
  if (response.model !== undefined) body.model = response.model;
  // An answer that is only its vendor's error names no model.
  else if (response.choices.length > 0 || !reportsError(response))
    required(out, "model", given, puts(body, "model", "string"));
  body.choices = response.choices.map((choice, i) => {
    const path = `choices[${i}]`;
    // The content is one string, or a list where a chunk of it has no place in a string.
    const list: ({ text: ChatTextPart; at: string; given: boolean } | { chunk: unknown })[] = [];
    const refusals: string[] = [];
    const calls: unknown[] = [];
    // A model's reasoning, and what a fallback gives for a part that the message holds as text.
    const fields: Record<string, unknown> = {};
    const add = (part: ChatPart, at: string, given = false): void => {
      const own = writer.own(part, at, fields, calls, true);
      if (own !== undefined) {
        if (own.chunk !== undefined) list.push({ chunk: own.chunk });
      } else if (part.type === "text") list.push({ text: part, at, given });
      else if (part.type === "refusal") {
        refusals.push(part.text);
        writer.ext(part.extensions, at, fields, true);
      } else if (part.type === "tool_call") calls.push(writer.toolCall(part, at));
      else standInPart(out, at, part, (item) => add(item, at, true));
    };
    for (const [j, part] of choice.content.entries()) add(part, `${path}.content[${j}]`);
    const chunked = list.some((item) => "chunk" in item);
    const annotations: unknown[] = [];
    let joined = "";
    const chunks = list.map((item) => {
      if ("chunk" in item) return item.chunk;
      const { text, at } = item;
      const write = (): unknown => {
        if (chunked) return writer.userPart(text, at, "system");
        annotate(text, out, at, joined.length, annotations);
        writer.ext(text.extensions, at, fields, true);
        joined += text.text;
        return undefined;
      };
      return item.given ? out.replacement(write) : write();
    });
    const message: Record<string, unknown> = {
      role: "assistant",
      content: chunked ? chunks : list.length > 0 ? joined : null,
      refusal: refusals.length > 0 ? refusals.join("") : null,
    };
    if (annotations.length > 0) message.annotations = annotations;
    if (calls.length > 0) message.tool_calls = calls;
    mergeInto(message, fields);
    const written: Record<string, unknown> = {
      index: i,
      message,
      logprobs: null,
      finish_reason: null,
    };
    const { stopReason, stopSequence } = choice;
    if (stopReason !== undefined) writeStop(stopReason, out, `${path}.stopReason`, written);
    if (stopSequence !== undefined)
      settle(out, `${path}.stopSequence`, stopSequence, "drop", written);
    writer.ext(choice.extensions, path, written);
    // The empty list that the reader keeps for an answer without annotations takes none away.
    const { message: held } = written;
    if (isRecord(held) && Array.isArray(held.annotations) && held.annotations.length === 0)
      held.annotations = annotations;
    return written;
  });
  if (response.usage !== undefined) body.usage = writeUsage(response.usage, out, "usage");
  if (response.error !== undefined && !reportsError(response))
    settle(out, "error", response.error, "fail", given);
  mergeInto(body, given);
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
    // The reasoning of a delta is in the choice's parts, which hold it whole.
    const message = Object.fromEntries(
      Object.entries(delta).filter(
        ([key, value]) =>
          !REASONING_KEYS.has(key) &&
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
  if (event.type === "part") {
    const { part } = event;
    return (
      part.type === "tool_call" ||
      ((part.type === "reasoning" || part.type === "vendor") && part.api === API)
    );
  }
  return event.type !== "part_end" && event.type !== "citation" && event.type !== "vendor";
}

/** A choice's reasoning that comes in fields of its deltas, as far as it has come. */
interface OpenReasoning {
  index: number;
  part: ChatReasoningPart;
  /** The pieces of `reasoning_details`, joined, once one came. */
  details?: unknown[];
}

interface ChoiceState {
  next: number;
  text?: number;
  refusal?: number;
  reasoning?: OpenReasoning;
  /** The part that the next `thinking` chunk of a list goes on with, if any. */
  thinking?: number;
  tools: Map<number, number>;
  /** The part of the last call, with which a delta without an index goes on. */
  call?: number;
  /** Whether a call came, also in a choice that has finished: its closing chunk can come twice. */
  called?: true;
  open: Set<number>;
}

/** Whether an item of `reasoning_details` has nothing in a field that holds this. */
function isLacking(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

/**
 * Adds the pieces of `reasoning_details` that a chunk brings to those that came before, as
 * OpenRouter's own SDK does: a piece of a text joins a text without a signature that comes just
 * before it, a piece of a summary a summary, and every other item stays as it came. The item that a
 * piece joins takes each other field that it lacks, such as its signature.
 *
 * @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#reasoning-in-chat-completions
 */
function joinDetails(details: unknown[], pieces: readonly unknown[]): void {
  for (const piece of pieces) {
    const last = details.at(-1);
    const key =
      !isRecord(piece) || !isRecord(last) || piece.type !== last.type
        ? undefined
        : piece.type === "reasoning.text" && !last.signature
          ? "text"
          : piece.type === "reasoning.summary"
            ? "summary"
            : undefined;
    if (key === undefined) {
      details.push(isRecord(piece) ? { ...piece } : piece);
      continue;
    }
    const joined = last as Record<string, unknown>;
    for (const [field, value] of Object.entries(piece as Record<string, unknown>)) {
      if (field === key) define(joined, key, `${joined[key] ?? ""}${value ?? ""}`);
      else if (isLacking(joined[field]) && !isLacking(value)) define(joined, field, value);
    }
  }
}

/**
 * Adds fields of a chunk's choice to an event, in the shape of the chunk. Those of a call, or of a
 * chunk of a list of `content`, are its own only: the event has the text.
 */
function extendChoice(
  event: Exclude<ChatStreamEvent, VendorItem>,
  fields: Record<string, unknown>,
): void {
  const { choices } = event.extensions?.[API] ?? {};
  const choice = Array.isArray(choices) && isRecord(choices[0]) ? choices[0] : {};
  mergeInto(choice, fields);
  extend(event, API, { choices: [choice] });
}

/** Reads the chunks of a stream of OpenAI's Chat Completions API. */
export class StreamReader {
  private state: "before" | "open" | "ended" | "failed" = "before";
  private readonly choices = new Map<number, ChoiceState>();
  /** What the reader holds of a stream: the reasoning that a `part_end` brings whole. */
  private readonly held = new Budget(MAX_BYTES);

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

  private delta(
    choice: number,
    index: number,
    field: "text" | "input" | "signature",
    text: string,
    fields?: Record<string, unknown>,
  ): ChatStreamEvent {
    const event: ChatStreamEvent = {
      type: "delta",
      ...(choice === 0 ? {} : { choice }),
      index,
      field,
      text,
    };
    if (fields !== undefined) extendChoice(event, { delta: fields });
    return event;
  }

  /**
   * Reads the reasoning in the fields of a delta. Its `reasoning_details` repeat its text, so that
   * a client reads the ones or the other: they go on with that text, in one chunk, and stay the
   * delta's own field where it has none.
   */
  private reasoning(
    choice: number,
    state: ChoiceState,
    delta: Source,
    events: ChatStreamEvent[],
  ): void {
    const field = reasoningText(delta.object);
    const pieces = delta.list("reasoning_details");
    if (field === undefined && pieces === undefined) return;
    if (state.reasoning === undefined) {
      const part = reasoningPart(pieces === undefined ? field : "reasoning_details");
      if (field !== undefined) part.text = "";
      state.reasoning = { index: this.begin(choice, state, { ...part }, events), part };
    }
    const { index, part } = state.reasoning;
    const kept = pieces === undefined ? undefined : keep(pieces, "delta.reasoning_details");
    if (field !== undefined && delta.object[field] !== "") {
      const text = delta.string(field) as string;
      this.held.add(text);
      part.text = `${part.text ?? ""}${text}`;
      if (kept !== undefined) delta.take("reasoning_details");
      const beside = kept === undefined ? undefined : { reasoning_details: kept };
      events.push(this.delta(choice, index, "text", text, beside));
    }
    if (kept !== undefined) {
      this.held.add(json(kept));
      state.reasoning.details ??= [];
      joinDetails(state.reasoning.details, kept);
    }
  }

  /** Reads the list that a delta's `content` can hold, one part after the other. */
  private list(
    choice: number,
    state: ChoiceState,
    items: readonly unknown[],
    events: ChatStreamEvent[],
  ): void {
    for (const [i, item] of items.entries()) {
      const part = readAnswerPart(item, `delta.content[${i}]`);
      if (part.type !== "text") state.text = undefined;
      if (part.type !== "reasoning") state.thinking = undefined;
      if (part.type === "vendor") {
        this.begin(choice, state, part, events);
        continue;
      }
      const own = part.extensions?.[API];
      const fields = own === undefined ? undefined : { content: [own] };
      if (part.type === "text") {
        state.text ??= this.begin(choice, state, { type: "text", text: "" }, events);
        events.push(this.delta(choice, state.text, "text", part.text, fields));
      } else if (part.type === "refusal") {
        state.refusal ??= this.begin(choice, state, { type: "refusal", text: "" }, events);
        events.push(this.delta(choice, state.refusal, "text", part.text, fields));
      } else {
        const begun: ChatPart = { ...reasoningPart("content"), text: "" };
        state.thinking ??= this.begin(choice, state, begun, events);
        const { text = "" } = part;
        if (text !== "" || fields !== undefined)
          events.push(this.delta(choice, state.thinking, "text", text, fields));
        if (part.signature !== undefined) {
          events.push(this.delta(choice, state.thinking, "signature", part.signature));
          // A signature closes the reasoning that it signs.
          state.thinking = undefined;
        }
      }
    }
  }

  /** Reads a delta of a call, which without an `index` begins one when it names a function. */
  private call(
    choice: number,
    state: ChoiceState,
    call: Record<string, unknown>,
    events: ChatStreamEvent[],
  ): void {
    const key = call.type === "custom" || isRecord(call.custom) ? "custom" : "function";
    const fn = isRecord(call[key]) ? (call[key] as Record<string, unknown>) : {};
    const argument = key === "custom" ? "input" : "arguments";
    const outer = new Source(call, "delta.tool_calls");
    const place = outer.number("index");
    outer.isNull("index");
    outer.take("id", "type", key);
    const inner = new Source(fn, `delta.tool_calls.${key}`);
    inner.take("name", argument);
    const extra = inner.rest();
    const fields = { ...(extra === undefined ? {} : { [key]: extra }), ...(outer.rest() ?? {}) };
    const own = Object.keys(fields).length > 0;
    let index =
      place !== undefined
        ? state.tools.get(place)
        : typeof fn.name === "string" && fn.name !== ""
          ? undefined
          : state.call;
    const begins = index === undefined;
    if (index === undefined) {
      if (typeof call.id !== "string" || typeof fn.name !== "string") {
        const which = place === undefined ? "a tool call" : `tool call ${place}`;
        throw invalid(`the first delta of ${which} lacks its id or name`, { api: API });
      }
      const part: ChatToolCallPart = { type: "tool_call", id: call.id, name: fn.name, input: "" };
      if (key === "custom") part.freeform = true;
      if (own) extend(part, API, fields);
      index = this.begin(choice, state, part, events);
      if (place !== undefined) state.tools.set(place, index);
    }
    state.call = index;
    state.called = true;
    const text = typeof fn[argument] === "string" ? fn[argument] : "";
    const late = own && !begins ? { tool_calls: [fields] } : undefined;
    if (text !== "" || late !== undefined)
      events.push(this.delta(choice, index, "input", text, late));
  }

  private close(choice: number, state: ChoiceState, events: ChatStreamEvent[]): void {
    for (const index of [...state.open].sort((a, b) => a - b)) {
      const end: ChatStreamEvent = { type: "part_end", ...(choice === 0 ? {} : { choice }), index };
      const { reasoning } = state;
      if (reasoning?.index === index && reasoning.details !== undefined) {
        end.part = { ...reasoning.part, field: "reasoning_details" };
        extend(end.part, API, { reasoning_details: reasoning.details });
      }
      events.push(end);
    }
    state.open.clear();
    state.text = undefined;
    state.refusal = undefined;
    state.reasoning = undefined;
    state.thinking = undefined;
    state.call = undefined;
    state.tools.clear();
  }

  /**
   * Reads one event.
   *
   * @param event The server-sent event: a chunk, `[DONE]`, or an error.
   * @returns The events of the form.
   * @throws RackError `AI_INVALID` for data that isn't JSON, a call without its id or name, or
   *   chunks after the end; `AI_LIMIT` beyond the bounds of choices and parts, and of the reasoning
   *   that the reader holds.
   */
  push(event: SseEvent): ChatStreamEvent[] {
    if (this.state === "ended") throw invalid(`a chunk of ${API} came after [DONE]`, { api: API });
    const events: ChatStreamEvent[] = [];
    if (isDone(event)) {
      // Only the end follows an error: the parts that it broke off never ended.
      if (this.state !== "failed") {
        for (const [choice, state] of [...this.choices.entries()].sort((a, b) => a[0] - b[0]))
          this.close(choice, state, events);
      }
      events.push({ type: "end" });
      this.state = "ended";
      return events;
    }
    // What follows an error, such as a chunk with the usage, belongs to no answer.
    if (this.state === "failed") return events;
    const data = eventData(event, API);
    // A gateway sends an error in a chunk like any other, beside its choices.
    // @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#errors-inside-answers
    if (isRecord(data.error)) {
      events.push({ type: "error", error: readOpenAiError(API, data) });
      this.state = "failed";
      return events;
    }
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
    let reported: AiError | undefined;
    let cut: AiError | undefined;
    for (const [position, value] of choices.entries()) {
      if (!isRecord(value)) continue;
      const choiceSource = new Source(value, `chunk.choices[${position}]`);
      const failed = reportsFailure(value);
      if (isRecord(value.error)) {
        choiceSource.take("error");
        reported ??= readOpenAiError(API, { error: value.error });
      }
      const choice = choiceSource.number("index") ?? 0;
      const state = this.choiceState(choice);
      const before = events.length;
      let deltaRest: Record<string, unknown> | undefined;
      const delta = choiceSource.record("delta");
      if (delta !== undefined) {
        choiceSource.take("delta");
        const inner = new Source(delta, "delta");
        inner.take("role");
        this.reasoning(choice, state, inner, events);
        if (Array.isArray(delta.content) && delta.content.length > 0) {
          inner.take("content");
          this.list(choice, state, delta.content, events);
        }
        // Empty content and null stay as the delta's own fields, so that its chunk is written back.
        const content =
          typeof delta.content === "string" && delta.content !== ""
            ? inner.string("content")
            : undefined;
        if (content !== undefined) {
          state.thinking = undefined;
          state.text ??= this.begin(choice, state, { type: "text", text: "" }, events);
          events.push(this.delta(choice, state.text, "text", content));
        }
        const refusal =
          typeof delta.refusal === "string" && delta.refusal !== ""
            ? inner.string("refusal")
            : undefined;
        if (refusal !== undefined) {
          state.refusal ??= this.begin(choice, state, { type: "refusal", text: "" }, events);
          events.push(this.delta(choice, state.refusal, "text", refusal));
        }
        const calls = inner.list("tool_calls");
        if (calls !== undefined) {
          inner.take("tool_calls");
          for (const call of calls) {
            if (!isRecord(call)) throw invalid("a tool call delta isn't an object", { api: API });
            this.call(choice, state, call, events);
          }
        }
        deltaRest = inner.rest();
      }
      const reason = choiceSource.string("finish_reason");
      if (reason === undefined) choiceSource.isNull("finish_reason");
      else if (CUT.has(reason)) cut ??= cutError(reason);
      else if (!failed) {
        this.close(choice, state, events);
        const finish: ChatStreamEvent = { type: "finish", ...(choice === 0 ? {} : { choice }) };
        readStop(finish, reason, state.called === true);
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
        if (target !== undefined && target.type !== "vendor") extendChoice(target, choiceRest);
        else if (!failed) events.push({ type: "vendor", api: API, value: keep(data, "chunk") });
      }
    }
    const error = reported ?? cut;
    const alone = error !== undefined && events.every((event) => event.type === "start");
    if (alone) {
      const [start] = events.splice(0);
      // No writer begins a stream without a model, and its failure would hide the vendor's error.
      if (start?.type === "start" && start.model !== undefined) {
        // The chunk's own fields go with its error.
        delete start.extensions;
        events.push(start);
      }
    }
    const usage = source.record("usage");
    if (usage !== undefined) {
      source.take("usage");
      events.push({ type: "usage", usage: readUsage(usage, "usage") });
    } else source.isNull("usage");
    const chunkRest = source.rest();
    if (alone) {
      // A chunk that brings nothing but an error goes on as one with the error at its top does.
      const { error: _, ...fields } = data;
      extend(error, API, keep(fields, "chunk"));
    } else if (events.length === 0) {
      events.push({ type: "vendor", api: API, value: keep(data, "chunk") });
    } else if (chunkRest !== undefined) {
      // The chunk's fields go with the first event that the writer writes as a chunk again.
      const target =
        events.find((e): e is Exclude<ChatStreamEvent, VendorItem> => writesChunk(e)) ??
        events.find((e): e is Exclude<ChatStreamEvent, VendorItem> => e.type !== "vendor");
      if (target !== undefined) extend(target, API, chunkRest);
    }
    if (error !== undefined) {
      // What else the chunk brought comes first; the parts that the vendor cut off never end.
      events.push({ type: "error", error });
      this.state = "failed";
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
  kind: "text" | "refusal" | "tool_call" | "reasoning" | "vendor";
  call?: number;
  freeform?: boolean;
  /** Where the message holds a reasoning part. */
  field?: ChatReasoningPart["field"];
  /** Whether a fallback gave it, so that the stream's own deltas belong to the part it replaced. */
  given?: true;
}

/**
 * Adds an event's own fields to the choice of the chunk that it writes. Those of its call, or of
 * its chunk of a list of `content`, come in a list of one.
 */
function mergeChoice(choice: Record<string, unknown>, fields: Record<string, unknown>): void {
  const { delta: given, ...others } = fields;
  mergeInto(choice, others);
  if (!isRecord(given) || !isRecord(choice.delta)) return;
  const { delta } = choice;
  const rest = { ...given };
  for (const key of ["tool_calls", "content"]) {
    const own = Array.isArray(rest[key]) ? rest[key][0] : undefined;
    const held = Array.isArray(delta[key])
      ? delta[key][0]
      : typeof delta[key] === "string"
        ? { type: "text", text: delta[key] }
        : undefined;
    if (!isRecord(own) || !isRecord(held)) continue;
    // What is held can be a vendor item of the form, which stays as it is.
    const merged = { ...held };
    mergeInto(merged, own);
    delta[key] = [merged];
    delete rest[key];
  }
  mergeInto(delta, rest);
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
  /** The fields of the chunk that reports the usage. */
  private readonly usageFields: Record<string, unknown> = {};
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

  /** A chunk, with fields in its own shape: those of its choice under `choices`, a list of one. */
  private chunk(
    choices: Record<string, unknown>[],
    fields: Record<string, unknown> = {},
  ): SseEvent {
    const chunk: Record<string, unknown> = {
      id: this.id,
      object: "chat.completion.chunk",
      created: this.created,
      model: this.model,
      choices,
    };
    const [first] = choices;
    // The closing chunk has no choice, so that a list of choices is a field like any other.
    if (first === undefined) mergeInto(chunk, fields);
    else {
      const { choices: given, ...others } = fields;
      if (Array.isArray(given) && isRecord(given[0])) mergeChoice(first, given[0]);
      mergeInto(chunk, others);
    }
    return { data: json(chunk) };
  }

  /** The chunk of a choice's delta. */
  private delta(
    choice: number,
    delta: Record<string, unknown>,
    fields?: Record<string, unknown>,
  ): SseEvent {
    return this.chunk([{ index: choice, delta, logprobs: null, finish_reason: null }], fields);
  }

  /** An event's fields for the chunk that it writes: its own, and those that a fallback gives. */
  private fields(
    extensions: Extensions | undefined,
    path: string,
    fields: Record<string, unknown> = {},
  ): Record<string, unknown> {
    this.out.extensions(extensions, path, fields, { fail: FOREIGN_FAILS });
    return fields;
  }

  /** The next index of a call in the deltas of a choice. */
  private call(choice: number): number {
    const index = this.calls.get(choice) ?? 0;
    this.calls.set(choice, index + 1);
    return index;
  }

  /** The delta of a part that only answers of this API have, or `undefined` for any other. */
  private own(part: ChatPart, path: string, choice: number): Record<string, unknown> | undefined {
    const delta: Record<string, unknown> = {};
    const calls: Record<string, unknown>[] = [];
    const own = this.writer.own(part, path, delta, calls, true);
    if (own === undefined) return undefined;
    if (own.chunk !== undefined) delta.content = [own.chunk];
    if (calls.length > 0)
      delta.tool_calls = calls.map((call) => ({ index: this.call(choice), ...call }));
    return delta;
  }

  private role(choice: number): SseEvent[] {
    if (this.roles.has(choice)) return [];
    this.roles.add(choice);
    return [this.delta(choice, { role: "assistant" })];
  }

  /**
   * How a part begins: its state, its delta, and the whole part where a fallback gave it. A text
   * begins with an empty delta, and so does a part whose fields are all empty; a model's reasoning
   * begins with all that its part has. `undefined` for a part that is left out.
   */
  private begin(
    part: ChatPart,
    path: string,
    choice: number,
  ): { written: WrittenPart; delta: Record<string, unknown>; given?: ChatPart } | undefined {
    if (part.type === "text" || part.type === "refusal") {
      const delta: Record<string, unknown> = {};
      this.writer.ext(part.extensions, path, delta, true);
      return { written: { kind: part.type }, delta };
    }
    if (part.type === "tool_call") {
      const call = this.call(choice);
      const written = { index: call, ...this.writer.toolCall({ ...part, input: "" }, path) };
      return {
        written: { kind: "tool_call", call, freeform: part.freeform === true },
        delta: { tool_calls: [written] },
      };
    }
    const delta = this.own(part, path, choice);
    if (delta !== undefined) {
      const field = part.type === "reasoning" ? part.field : undefined;
      return { written: { kind: part.type as "reasoning" | "vendor", field }, delta };
    }
    return standInPart(this.out, path, part, (given) => {
      const begun = this.begin(given, path, choice);
      return begun && { ...begun, given };
    });
  }

  /** A citation as an annotation, or `undefined` for one that is left out. */
  private annotation(citation: ChatCitation, path: string): unknown {
    if (citation.type === "vendor" && citation.api === API) return citation.value;
    // The range of a page's citation counts from the start of the content, of which this is a part.
    return standIn(this.out, path, citation, "drop", ChatCitationSchema, (given) =>
      this.annotation(given, path),
    );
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
        const given: Record<string, unknown> = {};
        if (event.model === undefined)
          required(this.out, "start.model", given, puts(given, "model", "string"));
        // Every chunk names the model.
        this.model = event.model ?? (typeof given.model === "string" ? given.model : "");
        if (event.usage !== undefined) this.usage = event.usage;
        this.roles.add(0);
        // The start has the fields of a response, some of which Responses shares.
        this.writer.ext(event.extensions, "start", given);
        return [this.delta(0, { role: "assistant" }, given)];
      }
      case "part": {
        this.mustStart();
        checkPlace(choice, event.index);
        const path = `part[${event.index}]`;
        const result = this.role(choice);
        const begun = this.begin(event.part, path, choice);
        this.parts.set(`${choice}:${event.index}`, begun?.written ?? null);
        if (begun === undefined) return result;
        const { written, delta, given } = begun;
        const fields = this.fields(event.extensions, path);
        if (Object.keys(delta).length > 0 || Object.keys(fields).length > 0)
          result.push(this.delta(choice, delta, fields));
        if (given !== undefined) {
          const at = { choice, index: event.index };
          if (given.type !== "reasoning")
            result.push(...fill(this.out, given, at, (more) => this.write(more)));
          written.given = true;
        }
        return result;
      }
      case "delta": {
        const part = this.place(choice, event.index);
        if (part === null || part.given) return [];
        const path = `delta[${event.index}]`;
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
        } else if (
          part.kind === "reasoning" &&
          (event.field === "text" || (event.field === "signature" && part.field === "content"))
        ) {
          const piece: ChatReasoningPart = { type: "reasoning", api: API, field: part.field };
          piece[event.field] = event.text;
          delta = this.own(piece, path, choice);
        }
        if (delta === undefined) return this.unmapped(`${path}.${event.field}`, event);
        return [this.delta(choice, delta, this.fields(event.extensions, path))];
      }
      case "citation": {
        const part = this.place(choice, event.index);
        if (part === null || part.given) return [];
        const path = `citation[${event.index}]`;
        const annotation = this.annotation(event.citation, path);
        if (annotation === undefined) return [];
        const fields = this.fields(event.extensions, path);
        return [this.delta(choice, { annotations: [annotation] }, fields)];
      }
      case "part_end": {
        if (this.place(choice, event.index) === null) return [];
        // Nothing ends a part but what comes next, so only fields need a chunk.
        const fields = this.fields(event.extensions, `part_end[${event.index}]`);
        return Object.keys(fields).length === 0 ? [] : [this.delta(choice, {}, fields)];
      }
      case "finish": {
        this.mustStart();
        const { stopReason, stopSequence } = event;
        const written: Record<string, unknown> = {
          index: choice,
          delta: {},
          logprobs: null,
          finish_reason: null,
        };
        if (stopReason !== undefined) writeStop(stopReason, this.out, "finish.stopReason", written);
        if (stopSequence !== undefined)
          settle(this.out, "finish.stopSequence", stopSequence, "drop", written);
        const { finish_reason: reason, ...fields } = this.fields(event.extensions, "finish");
        if (reason !== undefined) written.finish_reason = reason;
        return [...this.role(choice), this.chunk([written], fields)];
      }
      case "usage":
        this.usage = laterUsage(this.usage, event.usage);
        if (this.includeUsage) this.fields(event.extensions, "usage", this.usageFields);
        return [];
      case "end": {
        this.mustStart();
        this.ended = true;
        const result: SseEvent[] = [];
        const fields: Record<string, unknown> = {};
        if (this.includeUsage && this.usage !== undefined) {
          fields.usage = writeUsage(this.usage, this.out, "usage");
          mergeInto(fields, this.usageFields);
        }
        this.fields(event.extensions, "end", fields);
        if (Object.keys(fields).length > 0) result.push(this.chunk([], fields));
        result.push({ data: "[DONE]" });
        return result;
      }
      case "error": {
        this.ended = true;
        const { body } = writeOpenAiError(API, event.error);
        this.out.extensions(event.error.extensions, "error", body, { foreign: true });
        this.out.extensions(event.extensions, "error", body);
        return [{ data: json(body) }];
      }
      case "vendor":
        if (event.api === API) return [{ data: json(event.value) }];
        return this.unmapped("event", event);
      default:
        return this.unmapped("event", event);
    }
  }

  /** Settles an event without an equivalent; what the fallback gives for it is another event. */
  private unmapped(path: string, event: ChatStreamEvent): SseEvent[] {
    return (
      standIn(this.out, path, event, "drop", ChatStreamEventSchema, (given) => this.write(given)) ??
      []
    );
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
