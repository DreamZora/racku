/**
 * OpenAI's Responses API, `openai.responses`, and the chat form: requests, responses, streams, and
 * errors, both ways.
 *
 * @decision .agents/decisions/261128_013446-ai-chat-formats.md#openai-responses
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
  toDataUrl,
  type VendorItem,
} from "../common.ts";
import type { SseEvent } from "../sse.ts";
import type {
  ChatCitation,
  ChatFilePart,
  ChatImagePart,
  ChatMessage,
  ChatPart,
  ChatReasoningPart,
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
import { SIBLING_FIELDS } from "./openai-chat.ts";
import { readOpenAiError, writeOpenAiError } from "./openai-errors.ts";
import {
  Budget,
  checkPlace,
  eventData,
  json,
  MAX_BYTES,
  newId,
  Source,
  structure,
} from "./shared.ts";

const API = "openai.responses";
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const FOREIGN_FAILS: Record<string, (key: string, value: unknown) => boolean> = {
  "anthropic.messages": (key) => ["mcp_servers", "container", "thread"].includes(key),
  "openai.chat": (key, value) =>
    (key === "n" && value !== 1) ||
    (key === "modalities" &&
      !(Array.isArray(value) && value.length === 1 && value[0] === "text")) ||
    key === "audio" ||
    key === "web_search_options",
};
const SIBLINGS = { "openai.chat": SIBLING_FIELDS };

/** The fields of the Response object that repeat its request, with the values of a request that set none. */
const ECHO_DEFAULTS: Record<string, unknown> = {
  instructions: null,
  max_output_tokens: null,
  metadata: {},
  parallel_tool_calls: true,
  previous_response_id: null,
  reasoning: { effort: null, summary: null },
  temperature: 1,
  text: { format: { type: "text" } },
  tool_choice: "auto",
  tools: [],
  top_p: 1,
  truncation: "disabled",
  user: null,
};

function vendor(value: unknown, path: string): VendorItem {
  return { type: "vendor", api: API, value: keep(value, path) };
}

/** Takes the fields that repeat a request's defaults, which the writer writes back on its own. */
function takeEchoDefaults(source: Source): void {
  for (const [key, value] of Object.entries(ECHO_DEFAULTS)) {
    if (
      Object.hasOwn(source.object, key) &&
      JSON.stringify(source.object[key]) === JSON.stringify(value)
    )
      source.take(key);
  }
}

function own(extensions: Extensions | undefined): Record<string, unknown> {
  return extensions?.[API] ?? {};
}

// --- Reading ----------------------------------------------------------------------------------

function readUrl(url: string): Media {
  const data = fromDataUrl(url);
  return data === undefined
    ? { type: "url", url }
    : { type: "data", data: data.data, mediaType: data.mediaType };
}

function readAnnotation(value: unknown, path: string): ChatCitation {
  if (isRecord(value) && value.type === "url_citation" && typeof value.url === "string") {
    const source = new Source(value, path);
    source.take("type");
    const citation: Extract<ChatCitation, { type: "url" }> = {
      type: "url",
      url: source.string("url") as string,
    };
    const title = source.string("title");
    if (title !== undefined) citation.title = title;
    const start = source.number("start_index");
    if (start !== undefined) citation.start = start;
    const end = source.number("end_index");
    if (end !== undefined) citation.end = end;
    extend(citation, API, source.rest());
    return citation;
  }
  return vendor(value, path);
}

/**
 * Reads a content part of a message, of any role. A text part keeps its type in the extensions
 * when it isn't the one that the writer gives the role, `output_text` for the assistant and
 * `input_text` for the others.
 */
function readContentPart(value: unknown, path: string, assistant: boolean): ChatPart {
  if (!isRecord(value)) return vendor(value, path);
  const source = new Source(value, path);
  switch (value.type) {
    case "input_text":
    case "output_text": {
      const text = source.string("text");
      if (text === undefined) break;
      source.take("type");
      const part: ChatTextPart = { type: "text", text };
      if (value.type !== (assistant ? "output_text" : "input_text"))
        extend(part, API, { type: value.type });
      const annotations = source.list("annotations");
      if (annotations !== undefined) {
        source.take("annotations");
        if (annotations.length > 0)
          part.citations = annotations.map((a, i) =>
            readAnnotation(a, `${path}.annotations[${i}]`),
          );
      }
      extend(part, API, source.rest());
      return part;
    }
    case "input_image": {
      let media: Media | undefined;
      const url = source.string("image_url");
      const id = source.string("file_id");
      if (url !== undefined && id === undefined) media = readUrl(url);
      else if (id !== undefined && url === undefined)
        media = { type: "file", id, vendor: "openai" };
      if (media === undefined) break;
      source.isNull("image_url");
      source.isNull("file_id");
      source.take("type");
      const part: ChatImagePart = { type: "image", source: media };
      const detail = source.string("detail");
      if (detail !== undefined) part.detail = detail;
      extend(part, API, source.rest());
      return part;
    }
    case "input_file": {
      let media: Media | undefined;
      const id = source.string("file_id");
      const data = typeof value.file_data === "string" ? fromDataUrl(value.file_data) : undefined;
      const url = source.string("file_url");
      const given = [id, data, url].filter((x) => x !== undefined).length;
      if (given !== 1) break;
      if (id !== undefined) media = { type: "file", id, vendor: "openai" };
      else if (data !== undefined) {
        source.take("file_data");
        media = { type: "data", data: data.data, mediaType: data.mediaType };
      } else if (url !== undefined) media = { type: "url", url };
      if (media === undefined) break;
      source.take("type");
      const part: ChatFilePart = { type: "file", source: media };
      const filename = source.string("filename");
      if (filename !== undefined) part.filename = filename;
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

function readContent(value: unknown, path: string, assistant = false): ChatPart[] | undefined {
  if (typeof value === "string") return [{ type: "text", text: value }];
  if (Array.isArray(value))
    return value.map((part, i) => readContentPart(part, `${path}[${i}]`, assistant));
  return undefined;
}

/** The parts of an assistant message item, each carrying the item's own fields under `item`. */
function readAssistant(value: Record<string, unknown>, path: string): ChatPart[] | undefined {
  const content = readContent(value.content, `${path}.content`, true);
  if (content === undefined || content.length === 0) return undefined;
  const source = new Source(value, path);
  source.take("role", "content");
  const item = source.rest();
  if (item !== undefined) {
    for (const part of content) if (part.type !== "vendor") extend(part, API, { item });
  }
  return content;
}

function readMessage(value: Record<string, unknown>, path: string): ChatMessage | undefined {
  const source = new Source(value, path);
  const role = source.oneOf("role", ["user", "system", "developer"] as const);
  const content = readContent(value.content, `${path}.content`);
  if (role === undefined || content === undefined) return undefined;
  source.take("content");
  const message: ChatMessage = { role, content };
  extend(message, API, source.rest());
  return message;
}

/** Reads a call, or a reasoning item, as a part. */
function readCall(value: Record<string, unknown>, path: string): ChatPart {
  const source = new Source(value, path);
  if (
    (value.type === "function_call" || value.type === "custom_tool_call") &&
    typeof value.call_id === "string" &&
    typeof value.name === "string"
  ) {
    const argument = value.type === "function_call" ? "arguments" : "input";
    if (typeof value[argument] !== "string") return vendor(value, path);
    source.take("type", "call_id", "name", argument);
    const part: ChatToolCallPart = {
      type: "tool_call",
      id: value.call_id,
      name: value.name,
      input: value[argument] as string,
    };
    if (value.type === "custom_tool_call") part.freeform = true;
    extend(part, API, source.rest());
    return part;
  }
  if (value.type === "reasoning") {
    source.take("type");
    const part: ChatReasoningPart = { type: "reasoning", api: API };
    const summary = source.list("summary");
    if (
      summary?.every(
        (s) =>
          isRecord(s) &&
          s.type === "summary_text" &&
          typeof s.text === "string" &&
          Object.keys(s).length === 2,
      )
    ) {
      source.take("summary");
      part.summary = summary.map((s) => (s as { text: string }).text);
    }
    const content = source.list("content");
    if (
      content?.length === 1 &&
      isRecord(content[0]) &&
      content[0].type === "reasoning_text" &&
      typeof content[0].text === "string" &&
      Object.keys(content[0]).length === 2
    ) {
      source.take("content");
      part.text = content[0].text;
    }
    const encrypted = source.string("encrypted_content");
    if (encrypted !== undefined) part.encrypted = encrypted;
    extend(part, API, source.rest());
    return part;
  }
  return vendor(value, path);
}

function readOutput(value: Record<string, unknown>, path: string): ChatToolResultPart | undefined {
  if (typeof value.call_id !== "string") return undefined;
  const content = readContent(value.output, `${path}.output`);
  if (content === undefined) return undefined;
  const source = new Source(value, path);
  source.take("call_id", "output");
  if (value.type === "function_call_output") source.take("type");
  const part: ChatToolResultPart = { type: "tool_result", id: value.call_id, content };
  extend(part, API, source.rest());
  return part;
}

function readInput(items: unknown[]): ChatRequest["messages"] {
  const messages: ChatRequest["messages"] = [];
  let run: ChatMessage | undefined;
  let kind: "assistant" | "outputs" | undefined;
  const grow = (role: "assistant" | "user", next: "assistant" | "outputs", parts: ChatPart[]) => {
    if (run !== undefined && kind === next) run.content.push(...parts);
    else {
      run = { role, content: parts };
      kind = next;
      messages.push(run);
    }
  };
  const stop = (message: ChatMessage | VendorItem) => {
    messages.push(message);
    run = undefined;
    kind = undefined;
  };
  for (const [i, item] of items.entries()) {
    const path = `input[${i}]`;
    if (!isRecord(item)) {
      stop(vendor(item, path));
      continue;
    }
    const type = item.type ?? (typeof item.role === "string" ? "message" : undefined);
    if (type === "message" && item.role === "assistant") {
      const parts = readAssistant(item, path);
      if (parts === undefined) stop(vendor(item, path));
      else grow("assistant", "assistant", parts);
    } else if (type === "message") {
      const message = readMessage(item, path);
      stop(message ?? vendor(item, path));
    } else if (type === "function_call" || type === "custom_tool_call" || type === "reasoning") {
      const part = readCall(item, path);
      if (part.type === "vendor") stop(part);
      else grow("assistant", "assistant", [part]);
    } else if (type === "function_call_output" || type === "custom_tool_call_output") {
      const part = readOutput(item, path);
      if (part === undefined) stop(vendor(item, path));
      else grow("user", "outputs", [part]);
    } else {
      stop(vendor(item, path));
    }
  }
  return messages;
}

function readTool(value: unknown, path: string): ChatTool {
  if (!isRecord(value) || typeof value.name !== "string") return vendor(value, path);
  const source = new Source(value, path);
  if (value.type === "function") {
    source.take("type");
    const tool: Extract<ChatTool, { type: "function" }> = {
      type: "function",
      name: source.string("name") as string,
    };
    const description = source.string("description");
    if (description !== undefined) tool.description = description;
    const parameters = source.record("parameters");
    if (parameters !== undefined) {
      source.take("parameters");
      tool.parameters = keep(parameters, `${path}.parameters`);
    }
    const strict = source.boolean("strict");
    if (strict !== undefined) tool.strict = strict;
    extend(tool, API, source.rest());
    return tool;
  }
  if (value.type === "custom") {
    source.take("type");
    const tool: Extract<ChatTool, { type: "freeform" }> = {
      type: "freeform",
      name: source.string("name") as string,
    };
    const description = source.string("description");
    if (description !== undefined) tool.description = description;
    const format = source.record("format");
    if (format !== undefined) {
      source.take("format");
      tool.format = keep(format, `${path}.format`);
    }
    extend(tool, API, source.rest());
    return tool;
  }
  return vendor(value, path);
}

/**
 * Reads the body of a request of OpenAI's Responses API into the chat form.
 *
 * @param body The body, as JSON.
 * @returns The request.
 * @throws RackError `AI_INVALID` when the body isn't an object, or its input is neither a
 *   string nor a list.
 */
export function readRequest(body: unknown): ChatRequest {
  const object = structure(body, "body");
  const source = new Source(object, "body");
  let messages: ChatRequest["messages"] = [];
  if (typeof object.input === "string") {
    source.take("input");
    messages = [{ role: "user", content: [{ type: "text", text: object.input }] }];
  } else if (Array.isArray(object.input)) {
    source.take("input");
    messages = readInput(object.input);
  } else if (object.input !== undefined && object.input !== null) {
    throw invalid("body.input is neither a string nor a list", { path: "input" });
  }
  const request: ChatRequest = { messages };
  const instructions = source.string("instructions");
  if (instructions !== undefined) request.system = [{ type: "text", text: instructions }];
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
  const max = source.number("max_output_tokens");
  if (max !== undefined) request.maxOutputTokens = max;
  const userId = source.string("safety_identifier");
  if (userId !== undefined) request.userId = userId;
  const reasoning = source.record("reasoning");
  if (reasoning !== undefined) {
    source.take("reasoning");
    const inner = new Source(reasoning, "reasoning");
    const effort = inner.oneOf("effort", EFFORTS);
    const summary = inner.oneOf("summary", ["auto", "concise", "detailed"] as const);
    if (effort !== undefined || summary !== undefined) {
      request.reasoning = {};
      if (effort !== undefined) {
        request.reasoning.effort = effort;
        request.reasoning.enabled = effort !== "none";
      }
      if (summary !== undefined) request.reasoning.summary = summary;
    }
    const extra = inner.rest();
    if (extra !== undefined) extend(request, API, { reasoning: extra });
  }
  const text = source.record("text");
  if (text !== undefined) {
    source.take("text");
    const inner = new Source(text, "text");
    const verbosity = inner.oneOf("verbosity", ["low", "medium", "high"] as const);
    if (verbosity !== undefined) request.output = { verbosity };
    const format = inner.record("format");
    if (format !== undefined) {
      const fields = new Source(format, "text.format");
      fields.take("type");
      let read: NonNullable<ChatRequest["output"]>["format"] | undefined;
      if (format.type === "text" || format.type === "json_object")
        read = { type: format.type === "text" ? "text" : "json" };
      else if (format.type === "json_schema" && isRecord(format.schema)) {
        fields.take("schema");
        const schema: Extract<
          NonNullable<ChatRequest["output"]>["format"],
          { type: "json_schema" }
        > = {
          type: "json_schema",
          schema: keep(format.schema, "text.format.schema"),
        };
        const name = fields.string("name");
        if (name !== undefined) schema.name = name;
        const description = fields.string("description");
        if (description !== undefined) schema.description = description;
        const strict = fields.boolean("strict");
        if (strict !== undefined) schema.strict = strict;
        read = schema;
      }
      if (read !== undefined) {
        inner.take("format");
        request.output = { ...request.output, format: read };
        const extra = fields.rest();
        if (extra !== undefined) extend(request, API, { text: { format: extra } });
      }
    }
    const extra = inner.rest();
    if (extra !== undefined) extend(request, API, { text: extra });
  }
  const tools = source.list("tools");
  if (tools !== undefined) {
    source.take("tools");
    request.tools = tools.map((tool, i) => readTool(tool, `tools[${i}]`));
  }
  const choice = object.tool_choice;
  if (choice === "none" || choice === "auto" || choice === "required") {
    source.take("tool_choice");
    request.toolChoice = { type: choice };
  } else if (
    isRecord(choice) &&
    (choice.type === "function" || choice.type === "custom") &&
    typeof choice.name === "string" &&
    Object.keys(choice).length === 2
  ) {
    source.take("tool_choice");
    request.toolChoice = { type: "tool", name: choice.name };
  }
  extend(request, API, source.rest());
  return request;
}

function readUsage(value: Record<string, unknown>, path: string): ChatUsage {
  const source = new Source(value, path);
  const usage: ChatUsage = {};
  const input = source.number("input_tokens");
  if (input !== undefined) usage.inputTokens = input;
  const output = source.number("output_tokens");
  if (output !== undefined) usage.outputTokens = output;
  const total = source.number("total_tokens");
  if (total !== undefined) usage.totalTokens = total;
  const inputDetails = source.record("input_tokens_details");
  if (inputDetails !== undefined) {
    source.take("input_tokens_details");
    const inner = new Source(inputDetails, `${path}.input_tokens_details`);
    const cached = inner.number("cached_tokens");
    if (cached !== undefined) usage.cacheReadTokens = cached;
    const write = inner.number("cache_write_tokens");
    if (write !== undefined) usage.cacheWriteTokens = write;
    extend(
      usage,
      API,
      inner.rest() === undefined ? undefined : { input_tokens_details: inner.rest() },
    );
  }
  const outputDetails = source.record("output_tokens_details");
  if (outputDetails !== undefined) {
    source.take("output_tokens_details");
    const inner = new Source(outputDetails, `${path}.output_tokens_details`);
    const reasoning = inner.number("reasoning_tokens");
    if (reasoning !== undefined) usage.reasoningTokens = reasoning;
    extend(
      usage,
      API,
      inner.rest() === undefined ? undefined : { output_tokens_details: inner.rest() },
    );
  }
  extend(usage, API, source.rest());
  return usage;
}

/** Reads the output items of a response as the parts of its one choice. */
function readOutputItems(items: unknown[]): ChatPart[] {
  const parts: ChatPart[] = [];
  for (const [i, item] of items.entries()) {
    const path = `output[${i}]`;
    if (!isRecord(item)) parts.push(vendor(item, path));
    else if (item.type === "message" && item.role === "assistant")
      parts.push(...(readAssistant(item, path) ?? [vendor(item, path)]));
    else if (
      item.type === "function_call" ||
      item.type === "custom_tool_call" ||
      item.type === "reasoning"
    )
      parts.push(readCall(item, path));
    else parts.push(vendor(item, path));
  }
  return parts;
}

function readResponseError(value: Record<string, unknown>): AiError {
  const source = new Source(value, "error");
  const error: AiError = { message: source.string("message") ?? "" };
  const code = source.string("code");
  if (code !== undefined) {
    error.code = code;
    if (code === "server_error") error.type = "server";
    else if (code === "rate_limit_exceeded") error.type = "rate_limit";
  }
  const param = source.string("param");
  if (param !== undefined) error.param = param;
  else source.isNull("param");
  extend(error, API, source.rest());
  return error;
}

function writeResponseError(error: AiError): Record<string, unknown> {
  const written: Record<string, unknown> = {
    code: error.code ?? "server_error",
    message: error.message,
  };
  if (error.param !== undefined) written.param = error.param;
  mergeInto(written, own(error.extensions));
  return written;
}

/** The status, and the incomplete details, that a stop reason and an error give. */
function statusOf(
  stopReason: ChatStopReason | undefined,
  error: AiError | undefined,
): { status: string; incomplete: Record<string, unknown> | null } {
  if (error !== undefined) return { status: "failed", incomplete: null };
  if (stopReason === "max_tokens" || stopReason === "context_limit")
    return { status: "incomplete", incomplete: { reason: "max_output_tokens" } };
  if (stopReason === "content_filter")
    return { status: "incomplete", incomplete: { reason: "content_filter" } };
  return { status: "completed", incomplete: null };
}

function stopOf(
  status: unknown,
  incomplete: unknown,
  parts: readonly ChatPart[],
): ChatStopReason | undefined {
  if (status === "completed")
    return parts.some((part) => part.type === "tool_call") ? "tool_calls" : "end";
  if (status === "incomplete" && isRecord(incomplete)) {
    if (incomplete.reason === "max_output_tokens") return "max_tokens";
    if (incomplete.reason === "content_filter") return "content_filter";
  }
  return undefined;
}

/**
 * Reads the body of a response of OpenAI's Responses API into the chat form.
 *
 * @param body The body, as JSON.
 * @returns The response, with one choice.
 * @throws RackError `AI_INVALID` when the body isn't an object or its output isn't a list.
 */
export function readResponse(body: unknown): ChatResponse {
  const object = structure(body, "body");
  const source = new Source(object, "body");
  const output = source.list("output");
  if (output === undefined) throw invalid("body.output isn't a list", { path: "output" });
  source.take("output");
  if (object.object === "response") source.take("object");
  const content = readOutputItems(output);
  const choice: ChatResponse["choices"][number] = { content };
  const response: ChatResponse = { choices: [choice] };
  const id = source.string("id");
  if (id !== undefined) response.id = id;
  const model = source.string("model");
  if (model !== undefined) response.model = model;
  const created = source.number("created_at");
  if (created !== undefined) response.created = created;
  const error = source.record("error");
  if (error !== undefined) {
    source.take("error");
    response.error = readResponseError(error);
  } else source.isNull("error");
  const stop = stopOf(object.status, object.incomplete_details, content);
  if (stop !== undefined) choice.stopReason = stop;
  const derived = statusOf(stop, response.error);
  if (object.status === derived.status) source.take("status");
  if (JSON.stringify(object.incomplete_details ?? null) === JSON.stringify(derived.incomplete))
    source.take("incomplete_details");
  const usage = source.record("usage");
  if (usage !== undefined) {
    source.take("usage");
    response.usage = readUsage(usage, "usage");
  } else source.isNull("usage");
  takeEchoDefaults(source);
  extend(response, API, source.rest());
  return response;
}

// --- Writing ----------------------------------------------------------------------------------

class Writer {
  constructor(readonly out: Output) {}

  ext(
    extensions: Extensions | undefined,
    path: string,
    target: Record<string, unknown>,
    skip: readonly string[] = [],
  ): void {
    let given = extensions;
    if (skip.length > 0 && extensions?.[API] !== undefined) {
      const { ...fields } = extensions[API];
      for (const key of skip) delete fields[key];
      given = { ...extensions, [API]: fields };
    }
    this.out.extensions(given, path, target, { fail: FOREIGN_FAILS, siblings: SIBLINGS });
  }

  item(
    value: unknown,
    path: string,
    otherwise: "drop" | "fail",
    rewrite: (replacement: ChatPart) => unknown[],
  ): unknown[] {
    const outcome = this.out.unmapped("item", path, value, otherwise);
    if ("raw" in outcome) return [outcome.raw];
    if ("replace" in outcome)
      return this.out.replacement(() => rewrite(outcome.replace as ChatPart));
    return [];
  }

  annotations(citations: readonly ChatCitation[] | undefined, path: string): unknown[] {
    const result: unknown[] = [];
    for (const [i, citation] of (citations ?? []).entries()) {
      const at = `${path}.citations[${i}]`;
      if (citation.type === "url") {
        const written: Record<string, unknown> = {
          type: "url_citation",
          url: citation.url,
          title: citation.title ?? "",
        };
        written.start_index = citation.start ?? 0;
        written.end_index = citation.end ?? 0;
        this.ext(citation.extensions, at, written);
        result.push(written);
      } else if (citation.type === "vendor" && citation.api === API) result.push(citation.value);
      else result.push(...this.item(citation, at, "drop", () => []));
    }
    return result;
  }

  /** An input content part of a user, system, or developer message, or of a call's output. */
  input(part: ChatPart, path: string, role: string): unknown[] {
    const again = (replacement: ChatPart) => this.input(replacement, path, role);
    switch (part.type) {
      case "text": {
        const written: Record<string, unknown> = { type: "input_text", text: part.text };
        if (part.citations !== undefined)
          this.out.unmapped("field", `${path}.citations`, part.citations, "drop");
        this.ext(part.extensions, path, written);
        return [written];
      }
      case "image": {
        if (role === "system" || role === "developer") break;
        const source = part.source;
        const written: Record<string, unknown> = {
          type: "input_image",
          detail: part.detail ?? "auto",
        };
        if (source.type === "url") written.image_url = source.url;
        else if (source.type === "data")
          written.image_url = toDataUrl(source.mediaType, source.data);
        else if (source.type === "file" && source.vendor === "openai") written.file_id = source.id;
        else break;
        this.ext(part.extensions, path, written);
        return [written];
      }
      case "file": {
        if (role === "system" || role === "developer") break;
        const source = part.source;
        const written: Record<string, unknown> = { type: "input_file" };
        if (source.type === "url") written.file_url = source.url;
        else if (source.type === "data")
          written.file_data = toDataUrl(source.mediaType, source.data);
        else if (source.type === "file" && source.vendor === "openai") written.file_id = source.id;
        else break;
        if (part.filename !== undefined) written.filename = part.filename;
        if (part.title !== undefined)
          this.out.unmapped("field", `${path}.title`, part.title, "drop");
        this.ext(part.extensions, path, written);
        return [written];
      }
      case "vendor":
        if (part.api === API) return [part.value];
        break;
      case "reasoning":
        return this.item(part, path, "drop", again);
      default:
        break;
    }
    return this.item(part, path, "fail", again);
  }

  content(parts: readonly ChatPart[], path: string, role: string): unknown {
    const only = parts[0];
    if (parts.length === 1 && only?.type === "text" && only.citations === undefined) {
      // One text part is a string, unless fields of the API remain once the fallback has seen the others.
      const fields: Record<string, unknown> = {};
      this.ext(only.extensions, `${path}[0]`, fields);
      if (Object.keys(fields).length === 0) return only.text;
      return [{ type: "input_text", text: only.text, ...fields }];
    }
    return parts.flatMap((part, i) => this.input(part, `${path}[${i}]`, role));
  }

  /**
   * The items of an assistant message: message items for its text, and an item per call or
   * reasoning. Items of a response's output take the full form of message items, with an id.
   */
  assistant(
    parts: readonly ChatPart[],
    path: string,
    messageExtensions?: Extensions,
    output = false,
  ): unknown[] {
    const items: unknown[] = [];
    let group: { part: ChatTextPart | Extract<ChatPart, { type: "refusal" }>; path: string }[] = [];
    let groupId: unknown;
    const flush = () => {
      if (group.length === 0) return;
      items.push(this.messageItem(group, output));
      group = [];
    };
    for (const [i, part] of parts.entries()) {
      const at = `${path}[${i}]`;
      if (part.type === "text" || part.type === "refusal") {
        const item = own(part.extensions).item;
        const id = isRecord(item) ? item.id : undefined;
        if (group.length > 0 && id !== groupId) flush();
        groupId = id;
        group.push({ part, path: at });
        continue;
      }
      flush();
      if (part.type === "tool_call") items.push(this.call(part, at));
      else if (part.type === "reasoning" && part.api === API) items.push(this.reasoning(part, at));
      else if (part.type === "vendor" && part.api === API) items.push(part.value);
      else
        items.push(
          ...this.item(part, at, part.type === "reasoning" ? "drop" : "fail", (replacement) =>
            this.assistant([replacement], at, undefined, output),
          ),
        );
    }
    flush();
    if (messageExtensions !== undefined) this.ext(messageExtensions, path, {});
    return items;
  }

  messageItem(
    group: { part: ChatTextPart | Extract<ChatPart, { type: "refusal" }>; path: string }[],
    output: boolean,
  ): Record<string, unknown> {
    const first = group[0] as (typeof group)[number];
    const item = own(first.part.extensions).item;
    const fields = isRecord(item) ? item : {};
    const plain = group.every(
      ({ part }) =>
        part.type === "text" &&
        part.citations === undefined &&
        Object.keys(own(part.extensions)).every((key) => key === "item"),
    );
    if (fields.id === undefined && plain && !output) {
      const written: Record<string, unknown> = {
        role: "assistant",
        content: group.map(({ part }) => part.text).join(""),
      };
      mergeInto(written, fields);
      for (const { part, path } of group) this.ext(part.extensions, path, {}, ["item"]);
      return written;
    }
    const content = group.map(({ part, path }) => {
      const written: Record<string, unknown> =
        part.type === "text"
          ? {
              type: "output_text",
              text: part.text,
              annotations: this.annotations(part.citations, path),
            }
          : { type: "refusal", refusal: part.text };
      this.ext(part.extensions, path, written, ["item"]);
      return written;
    });
    const written: Record<string, unknown> = { type: "message", role: "assistant", content };
    mergeInto(written, fields);
    return written;
  }

  call(part: ChatToolCallPart, path: string): Record<string, unknown> {
    const written: Record<string, unknown> =
      part.freeform === true
        ? { type: "custom_tool_call", call_id: part.id, name: part.name, input: part.input }
        : { type: "function_call", call_id: part.id, name: part.name, arguments: part.input };
    this.ext(part.extensions, path, written);
    return written;
  }

  reasoning(part: ChatReasoningPart, path: string): Record<string, unknown> {
    const written: Record<string, unknown> = {
      type: "reasoning",
      summary: (part.summary ?? []).map((text) => ({ type: "summary_text", text })),
    };
    if (part.text !== undefined) written.content = [{ type: "reasoning_text", text: part.text }];
    if (part.encrypted !== undefined) written.encrypted_content = part.encrypted;
    if (part.signature !== undefined)
      this.out.unmapped("field", `${path}.signature`, part.signature, "drop");
    this.ext(part.extensions, path, written);
    return written;
  }

  output(part: ChatToolResultPart, path: string): Record<string, unknown> {
    const written: Record<string, unknown> = {
      type: "function_call_output",
      call_id: part.id,
      output: this.content(part.content, `${path}.content`, "user"),
    };
    if (part.error !== undefined) this.out.unmapped("field", `${path}.error`, part.error, "drop");
    this.ext(part.extensions, path, written);
    return written;
  }

  tool(tool: ChatTool, path: string): unknown[] {
    if (tool.type === "function") {
      const written: Record<string, unknown> = { type: "function", name: tool.name };
      if (tool.description !== undefined) written.description = tool.description;
      if (tool.parameters !== undefined) written.parameters = tool.parameters;
      if (tool.strict !== undefined) written.strict = tool.strict;
      this.ext(tool.extensions, path, written);
      return [written];
    }
    if (tool.type === "freeform") {
      const written: Record<string, unknown> = { type: "custom", name: tool.name };
      if (tool.description !== undefined) written.description = tool.description;
      if (tool.format !== undefined) written.format = tool.format;
      this.ext(tool.extensions, path, written);
      return [written];
    }
    if (tool.type === "vendor" && tool.api === API) return [tool.value];
    const outcome = this.out.unmapped("item", path, tool, "fail");
    if ("raw" in outcome) return [outcome.raw];
    if ("replace" in outcome)
      return this.out.replacement(() => this.tool(outcome.replace as ChatTool, path));
    return [];
  }
}

/**
 * Writes a request of the chat form as the body of a request of OpenAI's Responses API.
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
  const writer = new Writer(out);
  const body: Record<string, unknown> = {};
  if (request.model !== undefined) body.model = request.model;
  if (request.system !== undefined && request.system.length > 0) {
    const texts: string[] = [];
    for (const [i, part] of request.system.entries()) {
      const path = `system[${i}]`;
      if (part.type === "text") {
        texts.push(part.text);
        if (part.extensions !== undefined) writer.ext(part.extensions, path, {});
      } else {
        writer.item(part, path, "fail", (replacement) => {
          if (replacement.type === "text") texts.push(replacement.text);
          return [];
        });
      }
    }
    body.instructions = texts.join("\n\n");
  }
  const input: unknown[] = [];
  for (const [i, message] of request.messages.entries()) {
    const path = `messages[${i}]`;
    if (!("role" in message)) {
      if (message.type === "vendor" && message.api === API) input.push(message.value);
      else input.push(...writer.item(message, path, "fail", () => []));
      continue;
    }
    if (message.role === "assistant") {
      input.push(...writer.assistant(message.content, `${path}.content`, message.extensions));
      continue;
    }
    let group: { part: ChatPart; index: number }[] = [];
    const flush = () => {
      if (group.length === 0) return;
      const parts = group.map(({ part }) => part);
      const fields = own(message.extensions);
      const full = fields.type === "message" || fields.id !== undefined;
      const written: Record<string, unknown> = full
        ? {
            type: "message",
            role: message.role,
            content: parts.flatMap((part, j) =>
              writer.input(part, `${path}.content[${group[j]?.index}]`, message.role),
            ),
          }
        : { role: message.role, content: writer.content(parts, `${path}.content`, message.role) };
      writer.ext(message.extensions, path, written);
      input.push(written);
      group = [];
    };
    for (const [j, part] of message.content.entries()) {
      if (part.type === "tool_result" && message.role === "user") {
        flush();
        input.push(writer.output(part, `${path}.content[${j}]`));
      } else group.push({ part, index: j });
    }
    flush();
  }
  if (
    input.length === 1 &&
    isRecord(input[0]) &&
    Object.keys(input[0]).length === 2 &&
    input[0].role === "user" &&
    typeof input[0].content === "string"
  ) {
    body.input = input[0].content;
  } else if (input.length > 0) body.input = input;
  if (request.stream !== undefined) body.stream = request.stream;
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.topP !== undefined) body.top_p = request.topP;
  if (request.topK !== undefined) out.unmapped("field", "topK", request.topK, "drop");
  if (request.maxOutputTokens !== undefined) body.max_output_tokens = request.maxOutputTokens;
  if (request.stop !== undefined) {
    const outcome = out.unmapped("field", "stop", request.stop, "fail");
    if ("raw" in outcome && isRecord(outcome.raw)) mergeInto(body, outcome.raw);
  }
  if (request.parallelToolCalls !== undefined) body.parallel_tool_calls = request.parallelToolCalls;
  const reasoning = request.reasoning;
  if (reasoning !== undefined) {
    const written: Record<string, unknown> = {};
    if (reasoning.effort !== undefined) written.effort = reasoning.effort;
    else if (reasoning.enabled === false) written.effort = "none";
    if (reasoning.summary !== undefined && reasoning.summary !== "none")
      written.summary = reasoning.summary;
    if (reasoning.budgetTokens !== undefined)
      out.unmapped("field", "reasoning.budgetTokens", reasoning.budgetTokens, "drop");
    if (Object.keys(written).length > 0) body.reasoning = written;
  }
  const output = request.output;
  if (output?.format !== undefined || output?.verbosity !== undefined) {
    const text: Record<string, unknown> = {};
    const format = output.format;
    if (format?.type === "text") text.format = { type: "text" };
    else if (format?.type === "json") text.format = { type: "json_object" };
    else if (format?.type === "json_schema") {
      const written: Record<string, unknown> = {
        type: "json_schema",
        name: format.name ?? "response",
        schema: format.schema,
      };
      if (format.description !== undefined) written.description = format.description;
      if (format.strict !== undefined) written.strict = format.strict;
      text.format = written;
    }
    if (output.verbosity !== undefined) text.verbosity = output.verbosity;
    body.text = text;
  }
  if (request.userId !== undefined) body.safety_identifier = request.userId;
  if (request.tools !== undefined)
    body.tools = request.tools.flatMap((tool, i) => writer.tool(tool, `tools[${i}]`));
  if (request.toolChoice !== undefined) {
    const choice = request.toolChoice;
    if (choice.type === "tool") {
      const freeform =
        request.tools?.some((tool) => tool.type === "freeform" && tool.name === choice.name) ===
        true;
      body.tool_choice = { type: freeform ? "custom" : "function", name: choice.name };
    } else body.tool_choice = choice.type;
    if (choice.extensions !== undefined)
      writer.ext(
        choice.extensions,
        "toolChoice",
        isRecord(body.tool_choice) ? body.tool_choice : {},
      );
  }
  writer.ext(request.extensions, "", body);
  out.finish();
  return body;
}

function writeUsage(usage: ChatUsage, out: Output, path: string): Record<string, unknown> {
  const written: Record<string, unknown> = {
    input_tokens: usage.inputTokens ?? 0,
    input_tokens_details: {
      cached_tokens: usage.cacheReadTokens ?? 0,
      ...(usage.cacheWriteTokens === undefined
        ? {}
        : { cache_write_tokens: usage.cacheWriteTokens }),
    },
    output_tokens: usage.outputTokens ?? 0,
    output_tokens_details: { reasoning_tokens: usage.reasoningTokens ?? 0 },
    total_tokens: usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
  };
  out.extensions(usage.extensions, path, written, { siblings: { "openai.chat": [] } });
  return written;
}

function responseObject(fields: {
  id: string;
  created: number;
  model: string | undefined;
  status: string;
  error: unknown;
  incomplete: unknown;
  output: unknown[];
  usage: unknown;
}): Record<string, unknown> {
  const response: Record<string, unknown> = {
    id: fields.id,
    object: "response",
    created_at: fields.created,
    status: fields.status,
    error: fields.error,
    incomplete_details: fields.incomplete,
  };
  if (fields.model !== undefined) response.model = fields.model;
  response.output = fields.output;
  for (const [key, value] of Object.entries(ECHO_DEFAULTS)) response[key] = value;
  response.usage = fields.usage;
  return response;
}

/**
 * Writes a response of the chat form as the body of a response of OpenAI's Responses API.
 *
 * @param response The response; Responses' objects have one choice.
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
  const choice = response.choices[0];
  if (response.model === undefined) out.unmapped("required", "model", undefined, "fail");
  if (choice?.stopReason === "pause")
    out.unmapped("field", "choices[0].stopReason", "pause", "fail");
  const { status, incomplete } = statusOf(choice?.stopReason, response.error);
  const items =
    choice === undefined
      ? []
      : writer.assistant(choice.content, "choices[0].content", undefined, true);
  for (const item of items) {
    if (isRecord(item) && item.type === "message" && item.id === undefined) {
      item.id = newId("msg_");
      item.status ??= "completed";
    }
    if (
      isRecord(item) &&
      (item.type === "function_call" || item.type === "custom_tool_call") &&
      item.id === undefined
    ) {
      item.id = newId("fc_");
      item.status ??= "completed";
    }
    if (isRecord(item) && item.type === "reasoning" && item.id === undefined)
      item.id = newId("rs_");
  }
  for (const [i, extra] of response.choices.slice(1).entries())
    out.unmapped("item", `choices[${i + 1}]`, extra, "fail");
  const body = responseObject({
    id: response.id ?? newId("resp_"),
    created: response.created ?? Math.floor(Date.now() / 1000),
    model: response.model,
    status,
    error: response.error === undefined ? null : writeResponseError(response.error),
    incomplete,
    output: items,
    usage: response.usage === undefined ? null : writeUsage(response.usage, out, "usage"),
  });
  if (choice?.stopSequence !== undefined)
    out.unmapped("field", "choices[0].stopSequence", choice.stopSequence, "drop");
  if (choice !== undefined) writer.ext(choice.extensions, "choices[0]", body);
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

interface ReadItem {
  type: string;
  /** The form index of an item that is one part. */
  index?: number;
  /** The form index of each content part of a message item. */
  parts: Map<number, number>;
  item: Record<string, unknown>;
}

const DROPPED_EVENTS = new Set([
  "response.in_progress",
  "response.output_text.done",
  "response.content_part.done",
  "response.refusal.done",
  "response.function_call_arguments.done",
  "response.custom_tool_call_input.done",
  "response.reasoning_summary_part.added",
  "response.reasoning_summary_part.done",
  "response.reasoning_summary_text.done",
  "response.reasoning_text.done",
]);

/** Reads the events of a stream of OpenAI's Responses API. */
export class StreamReader {
  private state: "before" | "open" | "ended" = "before";
  private next = 0;
  private failed = false;
  private readonly items = new Map<number, ReadItem>();

  /**
   * Reads one event.
   *
   * @param event The server-sent event.
   * @returns The events of the form.
   * @throws RackError `AI_INVALID` for events that aren't JSON, or that come out of order.
   */
  push(event: SseEvent): ChatStreamEvent[] {
    const data = eventData(event, API);
    const type = typeof data.type === "string" ? data.type : (event.event ?? "");
    if (this.state === "ended")
      throw invalid(`an event of ${API} came after its stream ended`, { type });
    if (
      this.state === "before" &&
      type !== "response.created" &&
      type !== "response.queued" &&
      type !== "error"
    ) {
      throw invalid(`a stream of ${API} must begin with response.created, not ${type}`, { type });
    }
    const events: ChatStreamEvent[] = [];
    if (DROPPED_EVENTS.has(type)) return events;
    const source = new Source(data, type);
    source.take("type", "sequence_number");
    switch (type) {
      case "response.created": {
        const response = source.record("response") ?? {};
        source.take("response");
        const inner = new Source(response, "response");
        const start: ChatStreamEvent = { type: "start" };
        const id = inner.string("id");
        if (id !== undefined) start.id = id;
        const model = inner.string("model");
        if (model !== undefined) start.model = model;
        const created = inner.number("created_at");
        if (created !== undefined) start.created = created;
        inner.take("object", "output", "status");
        inner.isNull("usage");
        inner.isNull("error");
        inner.isNull("incomplete_details");
        takeEchoDefaults(inner);
        extend(start, API, inner.rest());
        events.push(start);
        this.state = "open";
        break;
      }
      case "response.output_item.added": {
        const outputIndex = source.number("output_index");
        const item = source.record("item");
        if (outputIndex === undefined || item === undefined)
          throw invalid("response.output_item.added lacks its index or item", { type });
        if (this.items.has(outputIndex))
          throw invalid(`the output item ${outputIndex} began twice`, { outputIndex });
        const state: ReadItem = { type: String(item.type), parts: new Map(), item };
        this.items.set(outputIndex, state);
        if (item.type === "message" && item.role === "assistant") break;
        let part: ChatPart;
        if (
          item.type === "function_call" ||
          item.type === "custom_tool_call" ||
          item.type === "reasoning"
        ) {
          part = readCall(item, "item");
          if (part.type === "tool_call") part.input = "";
          if (part.type === "reasoning") {
            delete part.text;
            delete part.encrypted;
            part.summary = [];
          }
        } else part = vendor(item, "item");
        if (part.type === "vendor") state.type = "vendor";
        state.index = this.begin(part, events);
        const input =
          item.type === "function_call"
            ? item.arguments
            : item.type === "custom_tool_call"
              ? item.input
              : undefined;
        if (typeof input === "string" && input !== "")
          events.push({ type: "delta", index: state.index, field: "input", text: input });
        break;
      }
      case "response.content_part.added": {
        const state = this.item(source);
        const contentIndex = source.number("content_index");
        const value = source.record("part");
        source.take("item_id", "part");
        if (contentIndex === undefined || value === undefined)
          throw invalid("response.content_part.added lacks its index or part", { type });
        if (state.type !== "message") break;
        const part = readContentPart(value, "part", true);
        if (part.type === "text" || part.type === "refusal") {
          const text = part.text;
          part.text = "";
          const item = new Source(state.item, "item");
          item.take("role", "content");
          const fields = item.rest();
          if (fields !== undefined) extend(part, API, { item: fields });
          const index = this.begin(part, events);
          state.parts.set(contentIndex, index);
          if (text !== "") events.push({ type: "delta", index, field: "text", text });
        } else {
          const index = this.begin(part, events);
          state.parts.set(contentIndex, index);
        }
        break;
      }
      case "response.output_text.delta":
      case "response.refusal.delta": {
        const state = this.item(source);
        source.take("item_id", "content_index", "delta");
        const index = state.parts.get(Number(data.content_index));
        if (index === undefined)
          throw invalid(`a delta came for a content part that hasn't begun`, { type });
        const delta: ChatStreamEvent = {
          type: "delta",
          index,
          field: "text",
          text: String(data.delta ?? ""),
        };
        if (Array.isArray(data.logprobs) && data.logprobs.length === 0) source.take("logprobs");
        extend(delta, API, source.rest());
        events.push(delta);
        break;
      }
      case "response.function_call_arguments.delta":
      case "response.custom_tool_call_input.delta":
      case "response.reasoning_text.delta":
      case "response.reasoning_summary_text.delta": {
        const state = this.item(source);
        source.take("item_id", "delta", "content_index", "summary_index");
        if (state.index === undefined)
          throw invalid(`a delta came for an item that has no part`, { type });
        const delta: ChatStreamEvent =
          type === "response.reasoning_summary_text.delta"
            ? {
                type: "delta",
                index: state.index,
                field: "summary",
                text: String(data.delta ?? ""),
                summary: Number(data.summary_index ?? 0),
              }
            : {
                type: "delta",
                index: state.index,
                field: type === "response.reasoning_text.delta" ? "text" : "input",
                text: String(data.delta ?? ""),
              };
        extend(delta, API, source.rest());
        events.push(delta);
        break;
      }
      case "response.output_text.annotation.added": {
        const state = this.item(source);
        source.take("item_id", "content_index", "annotation_index", "annotation");
        const index = state.parts.get(Number(data.content_index));
        if (index === undefined || !isRecord(data.annotation))
          throw invalid(`an annotation came for a content part that hasn't begun`, { type });
        events.push({
          type: "citation",
          index,
          citation: readAnnotation(data.annotation, "annotation"),
        });
        break;
      }
      case "response.output_item.done": {
        const state = this.item(source);
        const item = source.record("item") ?? state.item;
        source.take("item");
        if (state.type === "message") {
          const final = readAssistant(item, "item") ?? [];
          const indexes = [...state.parts.entries()].sort((a, b) => a[0] - b[0]);
          for (const [contentIndex, index] of indexes) {
            const part = final[contentIndex];
            events.push(
              part === undefined ? { type: "part_end", index } : { type: "part_end", index, part },
            );
          }
        } else if (state.index !== undefined) {
          const part = state.type === "vendor" ? vendor(item, "item") : readCall(item, "item");
          events.push({ type: "part_end", index: state.index, part });
        }
        break;
      }
      case "response.completed":
      case "response.incomplete":
      case "response.failed": {
        const response = source.record("response") ?? {};
        source.take("response");
        const inner = new Source(response, "response");
        inner.take("id", "object", "created_at", "model", "output");
        const parts = readOutputItems(Array.isArray(response.output) ? response.output : []);
        const usage = inner.record("usage");
        const used: ChatStreamEvent[] = [];
        if (usage === undefined) inner.isNull("usage");
        else if (!this.failed) {
          inner.take("usage");
          used.push({ type: "usage", usage: readUsage(usage, "usage") });
        }
        if (type === "response.failed") {
          const error = inner.record("error");
          inner.take("error");
          // Only the end follows an error: the usage comes before the error, or, when an error
          // event came earlier, stays among the end's own fields.
          if (!this.failed)
            events.push(...used, {
              type: "error",
              error:
                error === undefined ? { message: "the response failed" } : readResponseError(error),
            });
        } else {
          const finish: ChatStreamEvent = { type: "finish" };
          const stop = stopOf(response.status, response.incomplete_details, parts);
          if (stop !== undefined) finish.stopReason = stop;
          const derived = statusOf(stop, undefined);
          if (response.status === derived.status) inner.take("status");
          if (
            JSON.stringify(response.incomplete_details ?? null) ===
            JSON.stringify(derived.incomplete)
          )
            inner.take("incomplete_details");
          inner.isNull("error");
          events.push(finish, ...used);
        }
        const end: ChatStreamEvent = { type: "end" };
        if (type === "response.failed") inner.take("status");
        takeEchoDefaults(inner);
        extend(end, API, inner.rest());
        events.push(end);
        this.state = "ended";
        break;
      }
      case "error": {
        const nested = source.record("error");
        const error: AiError =
          nested !== undefined
            ? readOpenAiError(API, { error: nested })
            : readOpenAiError(API, {
                error: {
                  message: data.message,
                  type: undefined,
                  code: data.code,
                  param: data.param,
                },
              });
        events.push({ type: "error", error });
        this.failed = true;
        if (this.state === "before") this.state = "open";
        break;
      }
      default:
        events.push({ type: "vendor", api: API, value: keep(data, "event") });
    }
    return events;
  }

  private begin(part: ChatPart, events: ChatStreamEvent[]): number {
    const index = this.next++;
    checkPlace(0, index);
    events.push({ type: "part", index, part });
    return index;
  }

  private item(source: Source): ReadItem {
    const outputIndex = source.number("output_index");
    const state = outputIndex === undefined ? undefined : this.items.get(outputIndex);
    if (state === undefined)
      throw invalid(`an event came for an output item that hasn't begun`, { outputIndex });
    return state;
  }

  /**
   * Ends the stream.
   *
   * @returns No more events.
   * @throws RackError `AI_INVALID` when the stream ended before its closing event or an error.
   */
  end(): ChatStreamEvent[] {
    if (this.state !== "ended" && !this.failed) {
      throw invalid(`the stream of ${API} ended before response.completed`, { api: API });
    }
    return [];
  }
}

interface WrittenPart {
  kind: "text" | "refusal" | "tool_call" | "reasoning" | "vendor";
  outputIndex: number;
  contentIndex?: number;
  item: Record<string, unknown>;
  text: string;
  summaries: string[];
  reasoningText?: string;
  annotations: unknown[];
  part?: ChatPart;
  ended?: true;
}

/** Writes events of the form as the events of a stream of OpenAI's Responses API. */
export class StreamWriter {
  private readonly out: Output;
  private readonly writer: Writer;
  private readonly budget: Budget;
  private sequence = 0;
  private started = false;
  private ended = false;
  private id = "";
  private created = 0;
  private model: string | undefined;
  private startExtensions: Extensions | undefined;
  private readonly output: Record<string, unknown>[] = [];
  private readonly parts = new Map<number, WrittenPart | null>();
  private message: { outputIndex: number; item: Record<string, unknown>; id: unknown } | undefined;
  private stop: ChatStopReason | undefined;
  private usage: ChatUsage | undefined;

  /** @param options The fallback, and the bound of what the writer repeats. */
  constructor(options: ChatWriteOptions = {}) {
    this.out = new Output(API, options);
    this.writer = new Writer(this.out);
    this.budget = new Budget(options.maxBytes ?? MAX_BYTES);
  }

  /**
   * Writes one event of the form.
   *
   * @param event The event.
   * @returns The server-sent events.
   * @throws RackError `AI_UNMAPPED` at an event that holds an item without an equivalent that
   *   fails; `AI_INVALID` for events out of order; `AI_LIMIT` beyond `maxBytes`.
   */
  push(event: ChatStreamEvent): SseEvent[] {
    const result = this.write(event);
    this.out.finish();
    return result;
  }

  private emit(data: Record<string, unknown>, result: SseEvent[]): void {
    const event = { type: data.type, sequence_number: this.sequence++, ...data };
    event.type = data.type;
    result.push({ event: String(data.type), data: json(event) });
  }

  private snapshot(
    status: string,
    extra?: { error?: unknown; incomplete?: unknown; usage?: unknown; output?: unknown[] },
  ): Record<string, unknown> {
    const response = responseObject({
      id: this.id,
      created: this.created,
      model: this.model,
      status,
      error: extra?.error ?? null,
      incomplete: extra?.incomplete ?? null,
      output: extra?.output ?? [],
      usage: extra?.usage ?? null,
    });
    mergeInto(response, own(this.startExtensions));
    return response;
  }

  private write(event: ChatStreamEvent): SseEvent[] {
    if (this.ended) {
      if (event.type === "end") return [];
      throw invalid(`an event came after the stream of ${API} ended`, { type: event.type });
    }
    const result: SseEvent[] = [];
    const choice = "choice" in event ? event.choice : undefined;
    if (choice !== undefined && choice !== 0) {
      this.out.unmapped("item", `choices[${choice}]`, event, "fail");
      return result;
    }
    switch (event.type) {
      case "start": {
        this.started = true;
        this.id = event.id ?? newId("resp_");
        this.created = event.created ?? Math.floor(Date.now() / 1000);
        this.model = event.model;
        if (event.model === undefined) {
          const outcome = this.out.unmapped("required", "start.model", undefined, "fail");
          if ("replace" in outcome && typeof outcome.replace === "string")
            this.model = outcome.replace;
        }
        this.startExtensions = event.extensions;
        if (event.extensions !== undefined)
          this.writer.ext(
            Object.fromEntries(Object.entries(event.extensions).filter(([api]) => api !== API)),
            "start",
            {},
          );
        if (event.usage !== undefined) this.usage = event.usage;
        this.emit({ type: "response.created", response: this.snapshot("in_progress") }, result);
        this.emit({ type: "response.in_progress", response: this.snapshot("in_progress") }, result);
        return result;
      }
      case "part": {
        this.mustStart();
        checkPlace(0, event.index);
        if (this.parts.has(event.index))
          throw invalid(`the part ${event.index} began twice`, { index: event.index });
        this.begin(event.index, event.part, result);
        return result;
      }
      case "delta": {
        const part = this.place(event.index);
        if (part === null) return result;
        this.budget.add(event.text);
        const base = { item_id: part.item.id, output_index: part.outputIndex };
        if (event.field === "text" && part.kind === "text") {
          part.text += event.text;
          const data: Record<string, unknown> = {
            type: "response.output_text.delta",
            ...base,
            content_index: part.contentIndex,
            delta: event.text,
            logprobs: [],
          };
          mergeInto(data, own(event.extensions));
          this.emit(data, result);
        } else if (event.field === "text" && part.kind === "refusal") {
          part.text += event.text;
          this.emit(
            {
              type: "response.refusal.delta",
              ...base,
              content_index: part.contentIndex,
              delta: event.text,
            },
            result,
          );
        } else if (event.field === "input" && part.kind === "tool_call") {
          part.text += event.text;
          const freeform = part.item.type === "custom_tool_call";
          const data: Record<string, unknown> = {
            type: freeform
              ? "response.custom_tool_call_input.delta"
              : "response.function_call_arguments.delta",
            ...base,
            delta: event.text,
          };
          mergeInto(data, own(event.extensions));
          this.emit(data, result);
        } else if (event.field === "summary" && part.kind === "reasoning") {
          const at = event.summary ?? 0;
          while (part.summaries.length <= at) {
            this.emit(
              {
                type: "response.reasoning_summary_part.added",
                ...base,
                summary_index: part.summaries.length,
                part: { type: "summary_text", text: "" },
              },
              result,
            );
            part.summaries.push("");
          }
          part.summaries[at] += event.text;
          this.emit(
            {
              type: "response.reasoning_summary_text.delta",
              ...base,
              summary_index: at,
              delta: event.text,
            },
            result,
          );
        } else if (event.field === "text" && part.kind === "reasoning") {
          if (part.reasoningText === undefined) {
            part.reasoningText = "";
            this.emit(
              {
                type: "response.content_part.added",
                ...base,
                content_index: 0,
                part: { type: "reasoning_text", text: "" },
              },
              result,
            );
          }
          part.reasoningText += event.text;
          this.emit(
            { type: "response.reasoning_text.delta", ...base, content_index: 0, delta: event.text },
            result,
          );
        } else this.out.unmapped("item", `delta[${event.index}].${event.field}`, event, "drop");
        return result;
      }
      case "citation": {
        const part = this.place(event.index);
        if (part === null) return result;
        if (part.kind !== "text") {
          this.out.unmapped("item", `citation[${event.index}]`, event.citation, "drop");
          return result;
        }
        const [annotation] = this.writer.annotations([event.citation], `citation[${event.index}]`);
        if (annotation === undefined) return result;
        this.emit(
          {
            type: "response.output_text.annotation.added",
            item_id: part.item.id,
            output_index: part.outputIndex,
            content_index: part.contentIndex,
            annotation_index: part.annotations.length,
            annotation,
          },
          result,
        );
        part.annotations.push(annotation);
        return result;
      }
      case "part_end": {
        const part = this.place(event.index);
        if (part === null) return result;
        this.endPart(part, event.part, result);
        return result;
      }
      case "finish":
        if (event.stopReason === "pause")
          this.out.unmapped("field", "finish.stopReason", "pause", "fail");
        else this.stop = event.stopReason;
        if (event.stopSequence !== undefined)
          this.out.unmapped("field", "finish.stopSequence", event.stopSequence, "drop");
        return result;
      case "usage":
        // Usage reports the usage so far; a later report may leave out what an earlier one gave.
        this.usage = { ...this.usage, ...event.usage };
        return result;
      case "end": {
        this.mustStart();
        this.closeMessage(result);
        this.ended = true;
        const { status, incomplete } = statusOf(this.stop, undefined);
        const response = this.snapshot(status, {
          incomplete,
          output: this.output,
          usage: this.usage === undefined ? null : writeUsage(this.usage, this.out, "usage"),
        });
        mergeInto(response, own(event.extensions));
        this.emit(
          {
            type: status === "incomplete" ? "response.incomplete" : "response.completed",
            response,
          },
          result,
        );
        return result;
      }
      case "error": {
        this.ended = true;
        // The parts that the error breaks off keep what came of them, and an open message ends
        // incomplete, before the error and the failed response.
        for (const part of this.parts.values()) {
          if (part === null || part.ended) continue;
          this.fill(part);
          if (part.kind === "tool_call") part.item.status = "incomplete";
        }
        if (this.started) this.closeMessage(result, "incomplete");
        const error = writeOpenAiError(API, event.error).body.error as Record<string, unknown>;
        this.emit(
          { type: "error", code: error.code, message: error.message, param: error.param },
          result,
        );
        if (this.started) {
          this.emit(
            {
              type: "response.failed",
              response: this.snapshot("failed", {
                error: writeResponseError(event.error),
                output: this.output,
              }),
            },
            result,
          );
        }
        return result;
      }
      case "vendor": {
        if (event.api !== API || !isRecord(event.value)) {
          this.out.unmapped("item", "event", event, "drop");
          return result;
        }
        const { sequence_number, ...value } = event.value;
        void sequence_number;
        this.emit(value, result);
        return result;
      }
      default:
        this.out.unmapped("item", "event", event, "drop");
        return result;
    }
  }

  private mustStart(): void {
    if (!this.started)
      throw invalid(`a stream of ${API} must begin with a start event`, { api: API });
  }

  private place(index: number): WrittenPart | null {
    const part = this.parts.get(index);
    if (part === undefined)
      throw invalid(`an event came for the part ${index}, which hasn't begun`, { index });
    return part;
  }

  private addItem(item: Record<string, unknown>, result: SseEvent[]): number {
    const outputIndex = this.output.length;
    this.output.push(item);
    this.emit(
      {
        type: "response.output_item.added",
        output_index: outputIndex,
        item: structuredClone(item),
      },
      result,
    );
    return outputIndex;
  }

  private closeMessage(result: SseEvent[], status = "completed"): void {
    if (this.message === undefined) return;
    const { outputIndex, item } = this.message;
    item.status = status;
    this.emit(
      { type: "response.output_item.done", output_index: outputIndex, item: structuredClone(item) },
      result,
    );
    this.message = undefined;
  }

  private begin(index: number, part: ChatPart, result: SseEvent[]): void {
    if (part.type === "text" || part.type === "refusal") {
      const fields = own(part.extensions).item;
      const id = isRecord(fields) ? fields.id : undefined;
      if (this.message === undefined || this.message.id !== id) {
        this.closeMessage(result);
        const item: Record<string, unknown> = {
          id: id ?? newId("msg_"),
          type: "message",
          status: "in_progress",
          content: [],
          role: "assistant",
        };
        if (isRecord(fields)) mergeInto(item, { ...fields, status: "in_progress" });
        const outputIndex = this.addItem(item, result);
        this.message = { outputIndex, item, id };
      }
      const { outputIndex, item } = this.message;
      const content = item.content as Record<string, unknown>[];
      const contentIndex = content.length;
      const written: Record<string, unknown> =
        part.type === "text"
          ? { type: "output_text", text: "", annotations: [], logprobs: [] }
          : { type: "refusal", refusal: "" };
      this.writer.ext(part.extensions, `part[${index}]`, written, ["item"]);
      content.push(written);
      this.emit(
        {
          type: "response.content_part.added",
          item_id: item.id,
          output_index: outputIndex,
          content_index: contentIndex,
          part: structuredClone(written),
        },
        result,
      );
      this.parts.set(index, {
        kind: part.type,
        outputIndex,
        contentIndex,
        item,
        text: "",
        summaries: [],
        annotations: [],
      });
      return;
    }
    if (
      part.type === "tool_call" ||
      (part.type === "reasoning" && part.api === API) ||
      (part.type === "vendor" && part.api === API)
    ) {
      this.closeMessage(result);
      let item: Record<string, unknown>;
      if (part.type === "tool_call") {
        item = {
          ...this.writer.call({ ...part, input: "" }, `part[${index}]`),
          status: "in_progress",
        };
        if (item.id === undefined) item.id = newId("fc_");
        item.status = "in_progress";
      } else if (part.type === "reasoning") {
        item = this.writer.reasoning({ ...part, summary: [] }, `part[${index}]`);
        delete item.content;
        delete item.encrypted_content;
        if (item.id === undefined) item.id = newId("rs_");
      } else item = isRecord(part.value) ? { ...part.value } : {};
      const outputIndex = this.addItem(item, result);
      const kind =
        part.type === "tool_call"
          ? "tool_call"
          : part.type === "reasoning"
            ? "reasoning"
            : "vendor";
      this.parts.set(index, {
        kind,
        outputIndex,
        item,
        text: "",
        summaries: [],
        annotations: [],
        part,
      });
      return;
    }
    this.parts.set(index, null);
    const outcome = this.out.unmapped(
      "item",
      `part[${index}]`,
      part,
      part.type === "reasoning" ? "drop" : "fail",
    );
    if ("raw" in outcome && isRecord(outcome.raw)) {
      this.closeMessage(result);
      const outputIndex = this.addItem(outcome.raw, result);
      this.parts.set(index, {
        kind: "vendor",
        outputIndex,
        item: outcome.raw,
        text: "",
        summaries: [],
        annotations: [],
      });
    }
  }

  /** Gives a part's item what has come of the part, and the part as its item holds it. */
  private fill(part: WrittenPart): Record<string, unknown> {
    const { item } = part;
    if (part.kind === "text" || part.kind === "refusal") {
      const content = item.content as Record<string, unknown>[];
      const written = content[part.contentIndex ?? 0] as Record<string, unknown>;
      if (part.kind === "text") {
        written.text = part.text;
        written.annotations = part.annotations;
      } else written.refusal = part.text;
      return written;
    }
    if (part.kind === "tool_call")
      item[item.type === "custom_tool_call" ? "input" : "arguments"] = part.text;
    else if (part.kind === "reasoning") {
      item.summary = part.summaries.map((text) => ({ type: "summary_text", text }));
      if (part.reasoningText !== undefined)
        item.content = [{ type: "reasoning_text", text: part.reasoningText }];
    }
    return item;
  }

  private endPart(part: WrittenPart, final: ChatPart | undefined, result: SseEvent[]): void {
    part.ended = true;
    const base = { item_id: part.item.id, output_index: part.outputIndex };
    const written = this.fill(part);
    if (part.kind === "text" || part.kind === "refusal") {
      if (part.kind === "text") {
        this.emit(
          {
            type: "response.output_text.done",
            ...base,
            content_index: part.contentIndex,
            text: part.text,
            logprobs: [],
          },
          result,
        );
      } else {
        this.emit(
          {
            type: "response.refusal.done",
            ...base,
            content_index: part.contentIndex,
            refusal: part.text,
          },
          result,
        );
      }
      this.emit(
        {
          type: "response.content_part.done",
          ...base,
          content_index: part.contentIndex,
          part: structuredClone(written),
        },
        result,
      );
      return;
    }
    if (part.kind === "tool_call") {
      const freeform = part.item.type === "custom_tool_call";
      this.emit(
        {
          type: freeform
            ? "response.custom_tool_call_input.done"
            : "response.function_call_arguments.done",
          ...base,
          [freeform ? "input" : "arguments"]: part.text,
        },
        result,
      );
      if (final?.type === "tool_call") mergeInto(part.item, own(final.extensions));
      part.item.status = "completed";
    } else if (part.kind === "reasoning") {
      for (const [i, text] of part.summaries.entries()) {
        this.emit(
          { type: "response.reasoning_summary_text.done", ...base, summary_index: i, text },
          result,
        );
        this.emit(
          {
            type: "response.reasoning_summary_part.done",
            ...base,
            summary_index: i,
            part: { type: "summary_text", text },
          },
          result,
        );
      }
      if (part.reasoningText !== undefined) {
        this.emit(
          {
            type: "response.reasoning_text.done",
            ...base,
            content_index: 0,
            text: part.reasoningText,
          },
          result,
        );
        this.emit(
          {
            type: "response.content_part.done",
            ...base,
            content_index: 0,
            part: { type: "reasoning_text", text: part.reasoningText },
          },
          result,
        );
      }
      if (final?.type === "reasoning") {
        if (final.encrypted !== undefined) part.item.encrypted_content = final.encrypted;
        mergeInto(part.item, own(final.extensions));
      }
    } else if (final?.type === "vendor" && isRecord(final.value)) {
      for (const key of Object.keys(part.item)) delete part.item[key];
      mergeInto(part.item, final.value);
    }
    this.budget.add(json(part.item));
    this.emit(
      {
        type: "response.output_item.done",
        output_index: part.outputIndex,
        item: structuredClone(part.item),
      },
      result,
    );
  }
}
