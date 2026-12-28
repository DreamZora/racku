/**
 * Anthropic's Messages API, `anthropic.messages`, and the chat form: requests, responses, streams,
 * and errors, both ways.
 *
 * @decision .agents/decisions/261128_013446-ai-chat-formats.md#anthropic-messages
 * @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#thinking-blocks-without-a-signature
 * @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#errors-inside-answers
 * @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#closing-marks
 */
import {
  type AiError,
  type AiErrorType,
  define,
  type Extensions,
  extend,
  fromBase64,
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
  type VendorItem,
} from "../common.ts";
import type { SseEvent } from "../sse.ts";
import {
  type ChatCitation,
  ChatCitationSchema,
  ChatEffortSchema,
  type ChatFilePart,
  type ChatImagePart,
  type ChatMessage,
  ChatMessageItemSchema,
  type ChatOutputFormat,
  ChatOutputFormatSchema,
  type ChatPart,
  type ChatReasoning,
  type ChatReasoningPart,
  type ChatRequest,
  type ChatResponse,
  type ChatStopReason,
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
import {
  checkPlace,
  eventData,
  FOREIGN_FAILS,
  fill,
  inputObject,
  isDone,
  json,
  laterUsage,
  newId,
  noPlace,
  Source,
  standIn,
  standInPart,
  structure,
  unplaced,
  urlType,
} from "./shared.ts";

const API = "anthropic.messages";

const STOP_READ: Record<string, ChatStopReason> = table({
  end_turn: "end",
  max_tokens: "max_tokens",
  stop_sequence: "stop_sequence",
  tool_use: "tool_calls",
  refusal: "content_filter",
  pause_turn: "pause",
  model_context_window_exceeded: "context_limit",
});
const STOP_WRITE: Record<ChatStopReason, string> = {
  end: "end_turn",
  max_tokens: "max_tokens",
  stop_sequence: "stop_sequence",
  tool_calls: "tool_use",
  content_filter: "refusal",
  pause: "pause_turn",
  context_limit: "model_context_window_exceeded",
};
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

// --- Reading ----------------------------------------------------------------------------------

function vendor(value: unknown, path: string): VendorItem {
  return { type: "vendor", api: API, value: keep(value, path) };
}

function readSource(source: Record<string, unknown>): Media | undefined {
  const { type } = source;
  if (
    type === "base64" &&
    typeof source.data === "string" &&
    typeof source.media_type === "string"
  ) {
    const data = fromBase64(source.data);
    return data === undefined ? undefined : { type: "data", data, mediaType: source.media_type };
  }
  if (type === "url" && typeof source.url === "string") return { type: "url", url: source.url };
  if (type === "file" && typeof source.file_id === "string") {
    return { type: "file", id: source.file_id, vendor: "anthropic" };
  }
  if (type === "text" && typeof source.data === "string") {
    return typeof source.media_type === "string"
      ? { type: "text", text: source.data, mediaType: source.media_type }
      : { type: "text", text: source.data };
  }
  return undefined;
}

function sourceKeys(source: Record<string, unknown>): string[] {
  switch (source.type) {
    case "base64":
      return ["type", "data", "media_type"];
    case "url":
      return ["type", "url"];
    case "file":
      return ["type", "file_id"];
    default:
      return ["type", "data", "media_type"];
  }
}

function readCitation(value: unknown, path: string): ChatCitation {
  if (
    isRecord(value) &&
    value.type === "web_search_result_location" &&
    typeof value.url === "string"
  ) {
    const source = new Source(value, path);
    source.take("type");
    const citation: Extract<ChatCitation, { type: "url" }> = {
      type: "url",
      url: source.string("url") as string,
    };
    const title = source.string("title");
    if (title !== undefined) citation.title = title;
    else if (source.isNull("title")) extend(citation, API, { title: null });
    const cited = source.string("cited_text");
    if (cited !== undefined) citation.citedText = cited;
    extend(citation, API, source.rest());
    return citation;
  }
  return vendor(value, path);
}

/**
 * Reads a content block, or returns a vendor item for a block that the form has no type for.
 */
function readBlock(value: unknown, path: string): ChatPart {
  if (!isRecord(value)) return vendor(value, path);
  const source = new Source(value, path);
  const fallback = () => vendor(value, path);
  switch (value.type) {
    case "text": {
      const text = source.string("text");
      if (text === undefined) return fallback();
      source.take("type");
      const part: ChatTextPart = { type: "text", text };
      const citations = source.list("citations");
      if (citations !== undefined) {
        source.take("citations");
        if (citations.length > 0)
          part.citations = citations.map((c, i) => readCitation(c, `${path}.citations[${i}]`));
        else extend(part, API, { citations: [] });
      } else if (source.isNull("citations")) extend(part, API, { citations: null });
      extend(part, API, source.rest());
      return part;
    }
    case "image": {
      const raw = source.record("source");
      const media = raw === undefined ? undefined : readSource(raw);
      if (raw === undefined || media === undefined || media.type === "text") return fallback();
      source.take("type", "source");
      const part: ChatImagePart = { type: "image", source: media };
      const extra = new Source(raw, `${path}.source`);
      extra.take(...sourceKeys(raw));
      const sourceRest = extra.rest();
      extend(part, API, sourceRest === undefined ? undefined : { source: sourceRest });
      extend(part, API, source.rest());
      return part;
    }
    case "document": {
      const raw = source.record("source");
      const media = raw === undefined ? undefined : readSource(raw);
      if (raw === undefined || media === undefined) return fallback();
      source.take("type", "source");
      const part: ChatFilePart = { type: "file", source: media };
      const title = source.string("title");
      if (title !== undefined) part.title = title;
      const extra = new Source(raw, `${path}.source`);
      extra.take(...sourceKeys(raw));
      const sourceRest = extra.rest();
      extend(part, API, sourceRest === undefined ? undefined : { source: sourceRest });
      extend(part, API, source.rest());
      return part;
    }
    case "tool_use": {
      const id = source.string("id");
      const name = source.string("name");
      if (id === undefined || name === undefined || !Object.hasOwn(value, "input"))
        return fallback();
      source.take("type", "input");
      const part: ChatToolCallPart = {
        type: "tool_call",
        id,
        name,
        input: JSON.stringify(keep(value.input, `${path}.input`)),
      };
      extend(part, API, source.rest());
      return part;
    }
    case "tool_result": {
      const id = source.string("tool_use_id");
      if (id === undefined) return fallback();
      source.take("type");
      let content: ChatPart[] = [];
      if (typeof value.content === "string") {
        source.take("content");
        content = [{ type: "text", text: value.content }];
      } else if (Array.isArray(value.content)) {
        source.take("content");
        content = value.content.map((block, i) => readBlock(block, `${path}.content[${i}]`));
      }
      const part: ChatToolResultPart = { type: "tool_result", id, content };
      const error = source.boolean("is_error");
      if (error !== undefined) part.error = error;
      extend(part, API, source.rest());
      return part;
    }
    case "thinking": {
      const text = source.string("thinking");
      if (text === undefined) return fallback();
      source.take("type");
      const part: ChatReasoningPart = { type: "reasoning", api: API, text };
      const signature = source.string("signature");
      if (signature !== undefined) part.signature = signature;
      extend(part, API, source.rest());
      return part;
    }
    case "redacted_thinking": {
      const data = source.string("data");
      if (data === undefined) return fallback();
      source.take("type");
      const part: ChatReasoningPart = { type: "reasoning", api: API, encrypted: data };
      extend(part, API, source.rest());
      return part;
    }
    default:
      return fallback();
  }
}

function readContent(value: unknown, path: string): ChatPart[] | undefined {
  if (typeof value === "string") return [{ type: "text", text: value }];
  if (Array.isArray(value)) return value.map((block, i) => readBlock(block, `${path}[${i}]`));
  return undefined;
}

function readMessage(value: unknown, path: string): ChatMessage | VendorItem {
  if (!isRecord(value)) return vendor(value, path);
  const source = new Source(value, path);
  const role = source.oneOf("role", ["user", "assistant", "system"] as const);
  const content = readContent(value.content, `${path}.content`);
  if (role === undefined || content === undefined) return vendor(value, path);
  source.take("content");
  const message: ChatMessage = { role, content };
  extend(message, API, source.rest());
  return message;
}

function readTool(value: unknown, path: string): ChatTool {
  if (
    !isRecord(value) ||
    (value.type !== undefined && value.type !== "custom") ||
    typeof value.name !== "string" ||
    !isRecord(value.input_schema)
  ) {
    return vendor(value, path);
  }
  const source = new Source(value, path);
  const tool: Extract<ChatTool, { type: "function" }> = {
    type: "function",
    name: source.string("name") as string,
  };
  const description = source.string("description");
  if (description !== undefined) tool.description = description;
  source.take("input_schema");
  tool.parameters = keep(value.input_schema as Record<string, unknown>, `${path}.input_schema`);
  const strict = source.boolean("strict");
  if (strict !== undefined) tool.strict = strict;
  extend(tool, API, source.rest());
  return tool;
}

/**
 * Reads the body of a request of Anthropic's Messages API into the chat form.
 *
 * @param body The body, as JSON.
 * @returns The request.
 * @throws RackError `AI_INVALID` when the body isn't an object or its messages aren't a list.
 */
export function readRequest(body: unknown): ChatRequest {
  const object = structure(body, "body");
  const source = new Source(object, "body");
  const messages = source.list("messages");
  if (messages === undefined) throw invalid("body.messages isn't a list", { path: "messages" });
  source.take("messages");
  const request: ChatRequest = {
    messages: messages.map((message, i) => readMessage(message, `messages[${i}]`)),
  };
  const ext: Record<string, unknown> = {};
  const model = source.string("model");
  if (model !== undefined) request.model = model;
  const maxTokens = source.number("max_tokens");
  if (maxTokens !== undefined) request.maxOutputTokens = maxTokens;
  const stop = source.list("stop_sequences");
  if (stop?.every((item) => typeof item === "string")) {
    source.take("stop_sequences");
    request.stop = stop as string[];
  }
  const stream = source.boolean("stream");
  if (stream !== undefined) request.stream = stream;
  const temperature = source.number("temperature");
  if (temperature !== undefined) request.temperature = temperature;
  const topP = source.number("top_p");
  if (topP !== undefined) request.topP = topP;
  const topK = source.number("top_k");
  if (topK !== undefined) request.topK = topK;
  if (typeof object.system === "string" || Array.isArray(object.system)) {
    source.take("system");
    request.system = readContent(object.system, "system");
  }
  const tools = source.list("tools");
  if (tools !== undefined) {
    source.take("tools");
    request.tools = tools.map((tool, i) => readTool(tool, `tools[${i}]`));
  }
  const choice = source.record("tool_choice");
  if (choice !== undefined) {
    const inner = new Source(choice, "tool_choice");
    const type = inner.oneOf("type", ["auto", "any", "none", "tool"] as const);
    const name = inner.string("name");
    if (type !== undefined && (type !== "tool" || name !== undefined)) {
      source.take("tool_choice");
      request.toolChoice =
        type === "tool"
          ? { type: "tool", name: name as string }
          : { type: type === "any" ? "required" : type };
      if (type !== "tool" && name !== undefined) extend(request.toolChoice, API, { name });
      const parallel = inner.boolean("disable_parallel_tool_use");
      if (parallel !== undefined) {
        if (parallel) request.parallelToolCalls = false;
        else extend(request.toolChoice, API, { disable_parallel_tool_use: false });
      }
      extend(request.toolChoice, API, inner.rest());
    }
  }
  const thinking = source.record("thinking");
  if (thinking !== undefined) {
    const inner = new Source(thinking, "thinking");
    const type = inner.oneOf("type", ["enabled", "adaptive", "disabled"] as const);
    if (type !== undefined) {
      source.take("thinking");
      request.reasoning ??= {};
      request.reasoning.enabled = type !== "disabled";
      const budget = inner.number("budget_tokens");
      if (budget !== undefined) request.reasoning.budgetTokens = budget;
      const display = inner.oneOf("display", ["summarized", "omitted"] as const);
      if (display !== undefined)
        request.reasoning.summary = display === "summarized" ? "auto" : "none";
      const thinkingRest = inner.rest();
      if (type === "enabled" && budget === undefined)
        define(ext, "thinking", { type: "enabled", ...thinkingRest });
      else if (thinkingRest !== undefined) define(ext, "thinking", thinkingRest);
    }
  }
  const config = source.record("output_config");
  if (config !== undefined) {
    const inner = new Source(config, "output_config");
    const effort = inner.oneOf("effort", EFFORTS);
    if (effort !== undefined) {
      request.reasoning ??= {};
      request.reasoning.effort = effort;
    }
    const format = inner.record("format");
    if (format?.type === "json_schema" && isRecord(format.schema)) {
      inner.take("format");
      request.output = {
        format: { type: "json_schema", schema: keep(format.schema, "output_config.format.schema") },
      };
      const formatRest = new Source(format, "output_config.format");
      formatRest.take("type", "schema");
      const extra = formatRest.rest();
      if (extra !== undefined) define(ext, "output_config", { format: extra });
    }
    source.take("output_config");
    const configRest = inner.rest();
    if (configRest !== undefined) mergeInto(ext, { output_config: configRest });
  }
  const metadata = source.record("metadata");
  if (metadata !== undefined) {
    const inner = new Source(metadata, "metadata");
    const userId = inner.string("user_id");
    if (userId !== undefined) request.userId = userId;
    source.take("metadata");
    const metadataRest = inner.rest();
    if (metadataRest !== undefined || userId === undefined)
      define(ext, "metadata", metadataRest ?? {});
  }
  mergeInto(ext, source.rest() ?? {});
  extend(request, API, ext);
  return request;
}

function readUsage(value: Record<string, unknown>, path: string): ChatUsage {
  const source = new Source(value, path);
  const usage: ChatUsage = {};
  const input = source.number("input_tokens");
  const write = source.number("cache_creation_input_tokens");
  const read = source.number("cache_read_input_tokens");
  if (input !== undefined) usage.inputTokens = input + (write ?? 0) + (read ?? 0);
  if (write !== undefined) usage.cacheWriteTokens = write;
  if (read !== undefined) usage.cacheReadTokens = read;
  const output = source.number("output_tokens");
  if (output !== undefined) usage.outputTokens = output;
  extend(usage, API, source.rest());
  return usage;
}

/**
 * Reads the body of a response of Anthropic's Messages API into the chat form.
 *
 * @param body The body, as JSON.
 * @returns The response, with one choice.
 * @throws RackError `AI_INVALID` when the body isn't an object or its content isn't a list.
 */
export function readResponse(body: unknown): ChatResponse {
  const object = structure(body, "body");
  // A vendor that fails once a gateway answered for it gives an error's body in place of an answer.
  // @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#errors-inside-answers
  if (object.type === "error" && isRecord(object.error))
    return { choices: [], error: readError(object) };
  const source = new Source(object, "body");
  const content = source.list("content");
  if (content === undefined) throw invalid("body.content isn't a list", { path: "content" });
  source.take("content");
  if (object.type === "message") source.take("type");
  if (object.role === "assistant") source.take("role");
  const choice: ChatResponse["choices"][number] = {
    content: content.map((block, i) => readBlock(block, `content[${i}]`)),
  };
  const response: ChatResponse = { choices: [choice] };
  const id = source.string("id");
  if (id !== undefined) response.id = id;
  const model = source.string("model");
  if (model !== undefined) response.model = model;
  const stop = source.string("stop_reason");
  if (stop !== undefined && STOP_READ[stop] !== undefined) choice.stopReason = STOP_READ[stop];
  else if (stop !== undefined) extend(choice, API, { stop_reason: stop });
  else source.isNull("stop_reason");
  const sequence = source.string("stop_sequence");
  if (sequence !== undefined) choice.stopSequence = sequence;
  else source.isNull("stop_sequence");
  if (Object.hasOwn(object, "stop_details")) {
    source.take("stop_details");
    extend(choice, API, { stop_details: keep(object.stop_details, "stop_details") });
  }
  const usage = source.record("usage");
  if (usage !== undefined) {
    source.take("usage");
    response.usage = readUsage(usage, "usage");
  }
  extend(response, API, source.rest());
  return response;
}

// --- Writing ----------------------------------------------------------------------------------

function own(target: { extensions?: Extensions }): Extensions | undefined {
  return target.extensions;
}

function writeMedia(media: Media): Record<string, unknown> | undefined {
  switch (media.type) {
    case "data":
      return { type: "base64", media_type: media.mediaType, data: toBase64(media.data) };
    case "url":
      return { type: "url", url: media.url };
    case "file":
      if (media.vendor === "anthropic") return { type: "file", file_id: media.id };
      return undefined;
    case "text":
      return { type: "text", media_type: media.mediaType ?? "text/plain", data: media.text };
    default:
      return undefined;
  }
}

function writeCitation(citation: ChatCitation, out: Output, path: string): unknown {
  if (citation.type === "vendor" && citation.api === API) return citation.value;
  if (citation.type === "url" && typeof citation.extensions?.[API]?.encrypted_index === "string") {
    const block: Record<string, unknown> = {
      type: "web_search_result_location",
      url: citation.url,
      title: citation.title ?? null,
      cited_text: citation.citedText ?? "",
    };
    for (const field of ["start", "end"] as const) {
      if (citation[field] !== undefined)
        settle(out, `${path}.${field}`, citation[field], "drop", block);
    }
    out.extensions(citation.extensions, path, block);
    return block;
  }
  return standIn(out, path, citation, "drop", ChatCitationSchema, (given) =>
    writeCitation(given, out, path),
  );
}

/** Writes a model's reasoning that Anthropic wrote as the block that it came in. */
function writeReasoning(
  part: ChatReasoningPart,
  out: Output,
  path: string,
): { redacted: boolean; block: Record<string, unknown> } {
  const { text, signature = "", encrypted } = part;
  const redacted = encrypted !== undefined && text === undefined;
  const block: Record<string, unknown> = redacted
    ? { type: "redacted_thinking", data: encrypted }
    : // A thinking block has a signature, though a gateway's can be empty.
      // @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#thinking-blocks-without-a-signature
      { type: "thinking", thinking: text ?? "", signature };
  unplaced(out, part, path, block, "summary", redacted ? "signature" : "encrypted");
  out.extensions(part.extensions, path, block);
  return { redacted, block };
}

interface BlockContext {
  role: "user" | "assistant" | "system";
  version: "2026-10-21" | "2023-06-01";
}

/** Writes a part as a content block; `undefined` when it is left out. */
function writeBlock(part: ChatPart, out: Output, path: string, context: BlockContext): unknown {
  const unmapped = (): unknown =>
    standInPart(out, path, part, (given) => writeBlock(given, out, path, context));
  switch (part.type) {
    case "text": {
      const block: Record<string, unknown> = { type: "text", text: part.text };
      if (part.citations !== undefined && part.citations.length > 0) {
        if (context.role === "user" && context.version === "2026-10-21") {
          settle(out, `${path}.citations`, part.citations, "drop", block);
        } else {
          const citations = part.citations
            .map((citation, i) => writeCitation(citation, out, `${path}.citations[${i}]`))
            .filter((citation) => citation !== undefined);
          if (citations.length > 0) block.citations = citations;
        }
      }
      out.extensions(own(part), path, block, { fail: FOREIGN_FAILS });
      return block;
    }
    case "image": {
      if (context.role === "system") return unmapped();
      const source = writeMedia(part.source);
      if (source === undefined || part.source.type === "text") return unmapped();
      const block: Record<string, unknown> = { type: "image", source };
      urlType(out, part.source, path, block);
      if (part.detail !== undefined) settle(out, `${path}.detail`, part.detail, "drop", block);
      out.extensions(own(part), path, block, { fail: FOREIGN_FAILS });
      return block;
    }
    case "file": {
      if (context.role === "system") return unmapped();
      if (context.role === "assistant" && context.version === "2026-10-21") return unmapped();
      const source = writeMedia(part.source);
      if (source === undefined) return unmapped();
      const block: Record<string, unknown> = { type: "document", source };
      urlType(out, part.source, path, block);
      if (part.title !== undefined) block.title = part.title;
      if (part.filename !== undefined)
        settle(out, `${path}.filename`, part.filename, "drop", block);
      out.extensions(own(part), path, block, { fail: FOREIGN_FAILS });
      return block;
    }
    case "tool_call": {
      if (context.role !== "assistant" || part.freeform === true) return unmapped();
      const input = inputObject(part.input);
      if (input === undefined) return unmapped();
      const block: Record<string, unknown> = {
        type: "tool_use",
        id: part.id,
        name: part.name,
        input,
      };
      out.extensions(own(part), path, block, { fail: FOREIGN_FAILS });
      return block;
    }
    case "tool_result": {
      if (context.role !== "user") return unmapped();
      const block: Record<string, unknown> = { type: "tool_result", tool_use_id: part.id };
      const content = writeContent(part.content, out, `${path}.content`, context, true);
      if (content !== undefined) block.content = content;
      if (part.error !== undefined) block.is_error = part.error;
      out.extensions(own(part), path, block, { fail: FOREIGN_FAILS });
      return block;
    }
    case "reasoning":
      return part.api === API ? writeReasoning(part, out, path).block : unmapped();
    case "vendor":
      if (part.api === API) return part.value;
      return unmapped();
    default:
      // A refusal, audio, or a part of a type this version doesn't know.
      return unmapped();
  }
}

/** Writes parts as content: a string when they are one plain text part, else a list of blocks. */
function writeContent(
  parts: readonly ChatPart[],
  out: Output,
  path: string,
  context: BlockContext,
  omitEmpty = false,
): unknown {
  const only = parts[0];
  if (parts.length === 1 && only?.type === "text" && only.citations === undefined) {
    // One text part is a string, unless fields of the API remain once the fallback has seen the others.
    const fields: Record<string, unknown> = {};
    out.extensions(only.extensions, `${path}[0]`, fields, { fail: FOREIGN_FAILS });
    if (Object.keys(fields).length === 0) return only.text;
    return [{ type: "text", text: only.text, ...fields }];
  }
  const blocks = parts
    .map((part, i) => writeBlock(part, out, `${path}[${i}]`, context))
    .filter((block) => block !== undefined);
  if (omitEmpty && blocks.length === 0 && parts.length === 0) return undefined;
  return blocks;
}

function writeTool(tool: ChatTool, out: Output, path: string): unknown {
  if (tool.type === "function") {
    const block: Record<string, unknown> = { name: tool.name };
    if (tool.description !== undefined) block.description = tool.description;
    block.input_schema = tool.parameters ?? { type: "object", properties: {} };
    if (tool.strict !== undefined) block.strict = tool.strict;
    out.extensions(tool.extensions, path, block, { fail: FOREIGN_FAILS });
    return block;
  }
  if (tool.type === "vendor" && tool.api === API) return tool.value;
  return standIn(out, path, tool, "fail", ChatToolSchema, (given) => writeTool(given, out, path));
}

/** Writes the format of the output, and reports whether the API has it. Text needs no field. */
function writeFormat(
  format: ChatOutputFormat,
  out: Output,
  body: Record<string, unknown>,
  given: Record<string, unknown>,
): boolean {
  if (format.type !== "json_schema") return format.type === "text";
  mergeInto(body, { output_config: { format: { type: "json_schema", schema: format.schema } } });
  for (const key of ["name", "description", "strict"] as const) {
    if (format[key] !== undefined) settle(out, `output.format.${key}`, format[key], "drop", given);
  }
  return true;
}

/** Writes how much the model reasons. Without `enabled`, an effort of `none` turns it off. */
function writeThinking(
  reasoning: ChatReasoning,
  out: Output,
  body: Record<string, unknown>,
  given: Record<string, unknown>,
): void {
  const { effort, budgetTokens, summary } = reasoning;
  const enabled = reasoning.enabled ?? (effort === "none" ? false : undefined);
  if (enabled === false) {
    body.thinking = { type: "disabled" };
    if (budgetTokens !== undefined)
      settle(out, "reasoning.budgetTokens", budgetTokens, "drop", given);
  } else if (budgetTokens !== undefined)
    body.thinking = { type: "enabled", budget_tokens: budgetTokens };
  else if (enabled) body.thinking = { type: "adaptive" };
  if (summary !== undefined && enabled)
    mergeInto(body, { thinking: { display: summary === "none" ? "omitted" : "summarized" } });
  else if (summary !== undefined) settle(out, "reasoning.summary", summary, "drop", given);
  if (effort === undefined) return;
  const write = (value: NonNullable<ChatReasoning["effort"]>): boolean => {
    if (value === "none") return enabled === false;
    body.output_config = { effort: value === "minimal" ? "low" : value };
    return true;
  };
  mapValue(out, "reasoning.effort", effort, "drop", given, write, ChatEffortSchema);
}

/**
 * Writes a request of the chat form as the body of a request of Anthropic's Messages API.
 *
 * @param request The request.
 * @param options The fallback and the version of the API.
 * @returns The body.
 * @throws RackError `AI_UNMAPPED` for items without an equivalent that fail.
 */
export function writeRequest(
  request: ChatRequest,
  options: ChatWriteOptions = {},
): Record<string, unknown> {
  const out = new Output(API, options);
  const version = options.anthropicVersion ?? "2026-10-21";
  const body: Record<string, unknown> = {};
  // What the fallback gives for fields goes into the body last, so that no field replaces it.
  const given: Record<string, unknown> = {};
  if (request.model !== undefined) body.model = request.model;
  else required(out, "model", given, puts(body, "model", "string"));
  if (request.maxOutputTokens !== undefined) body.max_tokens = request.maxOutputTokens;
  else required(out, "maxOutputTokens", given, puts(body, "max_tokens", "number"));
  let system: unknown[] | undefined;
  const instruct = (parts: readonly ChatPart[], path: string): void => {
    for (const [i, part] of parts.entries()) {
      system ??= [];
      const block = writeBlock(part, out, `${path}[${i}]`, { role: "system", version });
      if (block !== undefined) system.push(block);
    }
  };
  instruct(request.system ?? [], "system");
  let leading = true;
  const messages: unknown[] = [];
  const write = (message: ChatMessage | VendorItem, path: string): void => {
    if (!("role" in message)) {
      const first = leading;
      leading = false;
      if (message.type === "vendor" && message.api === API) messages.push(message.value);
      else {
        standIn(out, path, message, "fail", ChatMessageItemSchema, (item) => {
          leading = first;
          write(item, path);
        });
      }
      return;
    }
    if ((message.role === "system" || message.role === "developer") && leading) {
      instruct(message.content, `${path}.content`);
      // Its parts go into the body's own list, where no object is the message.
      out.extensions(message.extensions, path, given, { fail: FOREIGN_FAILS, foreign: true });
      return;
    }
    leading = false;
    const role = message.role === "developer" ? "system" : message.role;
    const written: Record<string, unknown> = {
      role,
      content: writeContent(message.content, out, `${path}.content`, { role, version }),
    };
    out.extensions(message.extensions, path, written, { fail: FOREIGN_FAILS });
    messages.push(written);
  };
  for (const [i, message] of request.messages.entries()) write(message, `messages[${i}]`);
  if (system !== undefined) {
    const only = system[0];
    const plain =
      system.length === 1 &&
      isRecord(only) &&
      Object.keys(only).length === 2 &&
      only.type === "text" &&
      typeof only.text === "string";
    body.system = plain ? (only as { text: string }).text : system;
  }
  body.messages = messages;
  if (request.stop !== undefined) body.stop_sequences = request.stop;
  if (request.stream !== undefined) body.stream = request.stream;
  const sampling: [keyof ChatRequest, string][] = [
    ["temperature", "temperature"],
    ["topP", "top_p"],
    ["topK", "top_k"],
  ];
  for (const [field, key] of sampling) {
    const value = request[field];
    if (value === undefined) continue;
    if (version === "2026-10-21") settle(out, field, value, "drop", given);
    else body[key] = value;
  }
  if (request.tools !== undefined) {
    body.tools = request.tools
      .map((tool, i) => writeTool(tool, out, `tools[${i}]`))
      .filter((tool) => tool !== undefined);
  }
  if (request.toolChoice !== undefined || request.parallelToolCalls === false) {
    const choice: Record<string, unknown> = {};
    const toolChoice = request.toolChoice ?? { type: "auto" };
    choice.type = toolChoice.type === "required" ? "any" : toolChoice.type;
    if (toolChoice.type === "tool") choice.name = toolChoice.name;
    if (request.parallelToolCalls === false) choice.disable_parallel_tool_use = true;
    out.extensions(toolChoice.extensions, "toolChoice", choice, { fail: FOREIGN_FAILS });
    body.tool_choice = choice;
  }
  if (request.reasoning !== undefined) writeThinking(request.reasoning, out, body, given);
  const { format, verbosity } = request.output ?? {};
  if (format !== undefined) {
    const write = (value: ChatOutputFormat) => writeFormat(value, out, body, given);
    mapValue(out, "output.format", format, "fail", given, write, ChatOutputFormatSchema);
  }
  if (verbosity !== undefined) settle(out, "output.verbosity", verbosity, "drop", given);
  if (request.userId !== undefined) body.metadata = { user_id: request.userId };
  mergeInto(body, given);
  out.extensions(request.extensions, "", body, { fail: FOREIGN_FAILS });
  out.finish();
  return body;
}

function writeUsage(
  usage: ChatUsage | undefined,
  out: Output,
  path: string,
): Record<string, unknown> {
  const written: Record<string, unknown> = {};
  const read = usage?.cacheReadTokens;
  const write = usage?.cacheWriteTokens;
  if (usage?.inputTokens !== undefined) {
    written.input_tokens = Math.max(0, usage.inputTokens - (read ?? 0) - (write ?? 0));
  }
  if (write !== undefined) written.cache_creation_input_tokens = write;
  if (read !== undefined) written.cache_read_input_tokens = read;
  if (usage?.outputTokens !== undefined) written.output_tokens = usage.outputTokens;
  for (const field of ["totalTokens", "reasoningTokens"] as const) {
    if (usage?.[field] !== undefined)
      settle(out, `${path}.${field}`, usage[field], "drop", written);
  }
  out.extensions(usage?.extensions, path, written);
  return written;
}

/**
 * Writes a response of the chat form as the body of a response of Anthropic's Messages API.
 *
 * @param response The response; Anthropic's responses have one choice.
 * @param options The fallback.
 * @returns The body.
 * @throws RackError `AI_UNMAPPED` for items without an equivalent that fail.
 */
export function writeResponse(
  response: ChatResponse,
  options: ChatWriteOptions = {},
): Record<string, unknown> {
  const out = new Output(API, options);
  const version = options.anthropicVersion ?? "2026-10-21";
  const choice = response.choices[0];
  const body: Record<string, unknown> = {
    id: response.id ?? newId("msg_"),
    type: "message",
    role: "assistant",
  };
  const given: Record<string, unknown> = {};
  if (response.model !== undefined) body.model = response.model;
  else required(out, "model", given, puts(body, "model", "string"));
  if (response.created !== undefined) settle(out, "created", response.created, "drop", given);
  body.content =
    choice === undefined
      ? []
      : choice.content
          .map((part, i) =>
            writeBlock(part, out, `choices[0].content[${i}]`, { role: "assistant", version }),
          )
          .filter((block) => block !== undefined);
  body.stop_reason = null;
  if (choice?.stopReason !== undefined) body.stop_reason = STOP_WRITE[choice.stopReason];
  body.stop_sequence = choice?.stopSequence ?? null;
  for (const [i, extra] of response.choices.slice(1).entries())
    noPlace(out, `choices[${i + 1}]`, extra);
  if (response.error !== undefined) settle(out, "error", response.error, "fail", given);
  body.usage = writeUsage(response.usage, out, "usage");
  if (response.usage === undefined) body.usage = { input_tokens: 0, output_tokens: 0 };
  mergeInto(body, given);
  const rules = { fail: FOREIGN_FAILS };
  if (choice !== undefined) out.extensions(choice.extensions, "choices[0]", body, rules);
  out.extensions(response.extensions, "", body, rules);
  out.finish();
  return body;
}

// --- Errors -----------------------------------------------------------------------------------

const ERROR_READ: Record<string, AiErrorType> = table({
  invalid_request_error: "invalid_request",
  authentication_error: "authentication",
  billing_error: "billing",
  permission_error: "permission",
  not_found_error: "not_found",
  request_too_large: "too_large",
  rate_limit_error: "rate_limit",
  api_error: "server",
  timeout_error: "timeout",
  overloaded_error: "overloaded",
});
const ERROR_WRITE: Record<AiErrorType, [string, number]> = {
  invalid_request: ["invalid_request_error", 400],
  authentication: ["authentication_error", 401],
  billing: ["billing_error", 402],
  permission: ["permission_error", 403],
  not_found: ["not_found_error", 404],
  too_large: ["request_too_large", 413],
  rate_limit: ["rate_limit_error", 429],
  server: ["api_error", 500],
  timeout: ["timeout_error", 504],
  overloaded: ["overloaded_error", 529],
  // @decision .agents/decisions/261128_063814-ai-generation-formats.md#errors
  content_filter: ["invalid_request_error", 400],
};

/**
 * Reads an error body of Anthropic's API.
 *
 * @param body `{ type: "error", error: { type, message }, request_id }`.
 * @param status The HTTP status, if known.
 * @returns The error form.
 */
export function readError(body: unknown, status?: number): AiError {
  const object = isRecord(body) ? body : {};
  const source = new Source(object, "body");
  if (object.type === "error") source.take("type");
  const inner = source.record("error");
  const error: AiError = { message: "" };
  if (inner !== undefined) {
    source.take("error");
    const fields = new Source(inner, "error");
    error.message = fields.string("message") ?? "";
    const type = fields.string("type");
    if (type !== undefined && ERROR_READ[type] !== undefined) error.type = ERROR_READ[type];
    else if (type !== undefined) extend(error, API, { error: { type } });
    const extra = fields.rest();
    if (extra !== undefined) extend(error, API, { error: extra });
  } else if (typeof body === "string") {
    error.message = body;
  }
  if (status !== undefined) error.status = status;
  extend(error, API, source.rest());
  return error;
}

/**
 * Writes an error as Anthropic's API answers it.
 *
 * @param error The error form.
 * @returns The status and the body.
 */
export function writeError(error: AiError): { status: number; body: Record<string, unknown> } {
  const known = error.type === undefined ? undefined : ERROR_WRITE[error.type];
  const status = known?.[1] ?? error.status ?? 500;
  const body: Record<string, unknown> = {
    type: "error",
    error: { type: known?.[0] ?? "api_error", message: error.message },
  };
  const own = error.extensions?.[API];
  if (own !== undefined) mergeInto(body, own);
  return { status, body };
}

// --- Streams ----------------------------------------------------------------------------------

type PartKind = "text" | "tool_call" | "reasoning" | "vendor";

/** Reads the events of a stream of Anthropic's Messages API. */
export class StreamReader {
  private state: "before" | "open" | "ended" = "before";
  private readonly parts = new Map<
    number,
    { kind: PartKind; value?: Record<string, unknown>; input?: string }
  >();

  /**
   * Reads one event.
   *
   * @param event The server-sent event.
   * @returns The events of the form.
   * @throws RackError `AI_INVALID` for events that aren't JSON, or that come out of order.
   */
  push(event: SseEvent): ChatStreamEvent[] {
    // @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#closing-marks
    if (isDone(event)) return [];
    const data = eventData(event, API);
    const type = typeof data.type === "string" ? data.type : event.event;
    if (this.state === "ended")
      throw invalid(`an event of ${API} came after its stream ended`, { type });
    if (
      this.state === "before" &&
      type !== "message_start" &&
      type !== "error" &&
      type !== "ping"
    ) {
      throw invalid(`a stream of ${API} must begin with message_start, not ${type}`, { type });
    }
    const source = new Source(data, type ?? "event");
    source.take("type");
    const events: ChatStreamEvent[] = [];
    const withRest = (formEvent: ChatStreamEvent): ChatStreamEvent => {
      if (formEvent.type !== "vendor") extend(formEvent, API, source.rest());
      return formEvent;
    };
    switch (type) {
      case "message_start": {
        const message = source.record("message");
        if (message === undefined) throw invalid("message_start has no message", { type });
        source.take("message");
        const inner = new Source(message, "message");
        inner.take("type", "role");
        const start: ChatStreamEvent = { type: "start" };
        const id = inner.string("id");
        if (id !== undefined) start.id = id;
        const model = inner.string("model");
        if (model !== undefined) start.model = model;
        if (Array.isArray(message.content) && message.content.length === 0) inner.take("content");
        inner.isNull("stop_reason");
        inner.isNull("stop_sequence");
        const usage = inner.record("usage");
        if (usage !== undefined) {
          inner.take("usage");
          start.usage = readUsage(usage, "message.usage");
        }
        // The start event's extensions are fields of the message, as a response has them.
        extend(start, API, inner.rest());
        events.push(withRest(start));
        this.state = "open";
        break;
      }
      case "content_block_start": {
        const index = source.number("index");
        const block = source.record("content_block");
        if (index === undefined || block === undefined)
          throw invalid("content_block_start lacks its index or block", { type });
        checkPlace(0, index);
        if (this.parts.has(index)) throw invalid(`the block ${index} began twice`, { index });
        source.take("content_block");
        const part = readBlock(block, `content_block`);
        if (part.type === "text") {
          const text = part.text;
          part.text = "";
          this.parts.set(index, { kind: "text" });
          events.push(withRest({ type: "part", index, part }));
          if (text !== "") events.push({ type: "delta", index, field: "text", text });
        } else if (part.type === "tool_call") {
          const input = block.input;
          part.input = "";
          this.parts.set(index, { kind: "tool_call" });
          events.push(withRest({ type: "part", index, part }));
          if (isRecord(input) && Object.keys(input).length > 0) {
            events.push({ type: "delta", index, field: "input", text: JSON.stringify(input) });
          }
        } else if (part.type === "reasoning" && part.text !== undefined) {
          const text = part.text;
          const signature = part.signature;
          part.text = "";
          if (signature !== undefined) part.signature = "";
          this.parts.set(index, { kind: "reasoning" });
          events.push(withRest({ type: "part", index, part }));
          if (text !== "") events.push({ type: "delta", index, field: "text", text });
          if (signature !== undefined && signature !== "") {
            events.push({ type: "delta", index, field: "signature", text: signature });
          }
        } else {
          // Redacted thinking, and blocks of other types, which have no deltas of the form.
          this.parts.set(index, { kind: "vendor", value: { ...block }, input: "" });
          events.push(withRest({ type: "part", index, part }));
        }
        break;
      }
      case "content_block_delta": {
        const index = source.number("index");
        const delta = source.record("delta");
        const open = index === undefined ? undefined : this.parts.get(index);
        if (index === undefined || delta === undefined)
          throw invalid("content_block_delta lacks its index or delta", { type });
        if (open === undefined)
          throw invalid(`a delta came for the block ${index}, which isn't open`, { index });
        if (open.kind === "vendor") {
          if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
            open.input = (open.input ?? "") + delta.partial_json;
          }
          events.push({ type: "vendor", api: API, value: keep(data, "event") });
          break;
        }
        source.take("delta");
        const inner = new Source(delta, "delta");
        inner.take("type");
        let formEvent: Exclude<ChatStreamEvent, VendorItem> | undefined;
        if (delta.type === "text_delta" && open.kind === "text") {
          formEvent = { type: "delta", index, field: "text", text: inner.string("text") ?? "" };
        } else if (delta.type === "input_json_delta" && open.kind === "tool_call") {
          formEvent = {
            type: "delta",
            index,
            field: "input",
            text: inner.string("partial_json") ?? "",
          };
        } else if (delta.type === "thinking_delta" && open.kind === "reasoning") {
          formEvent = { type: "delta", index, field: "text", text: inner.string("thinking") ?? "" };
        } else if (delta.type === "signature_delta" && open.kind === "reasoning") {
          formEvent = {
            type: "delta",
            index,
            field: "signature",
            text: inner.string("signature") ?? "",
          };
        } else if (
          delta.type === "citations_delta" &&
          open.kind === "text" &&
          isRecord(delta.citation)
        ) {
          inner.take("citation");
          formEvent = {
            type: "citation",
            index,
            citation: readCitation(delta.citation, "delta.citation"),
          };
        }
        if (formEvent === undefined) {
          events.push({ type: "vendor", api: API, value: keep(data, "event") });
          break;
        }
        const extra = inner.rest();
        if (extra !== undefined) extend(formEvent, API, { delta: extra });
        events.push(withRest(formEvent));
        break;
      }
      case "content_block_stop": {
        const index = source.number("index");
        const open = index === undefined ? undefined : this.parts.get(index);
        if (index === undefined || open === undefined)
          throw invalid(`content_block_stop came for a block that isn't open`, { index });
        const end: ChatStreamEvent = { type: "part_end", index };
        if (open.kind === "vendor" && open.value !== undefined) {
          const value = open.value;
          if (open.input !== undefined && open.input !== "") {
            const parsed = inputObject(open.input);
            if (parsed !== undefined) value.input = parsed;
          }
          end.part = readBlock(value, "content_block");
        }
        this.parts.delete(index);
        events.push(withRest(end));
        break;
      }
      case "message_delta": {
        const delta = source.record("delta") ?? {};
        source.take("delta");
        const inner = new Source(delta, "delta");
        const finish: ChatStreamEvent = { type: "finish" };
        // The finish event's extensions are fields of the message, as a choice of a response has them.
        const stop = inner.string("stop_reason");
        if (stop !== undefined && STOP_READ[stop] !== undefined)
          finish.stopReason = STOP_READ[stop];
        else if (stop !== undefined) extend(finish, API, { stop_reason: stop });
        else inner.isNull("stop_reason");
        const sequence = inner.string("stop_sequence");
        if (sequence !== undefined) finish.stopSequence = sequence;
        else inner.isNull("stop_sequence");
        extend(finish, API, inner.rest());
        const usage = source.record("usage");
        if (usage !== undefined) source.take("usage");
        events.push(withRest(finish));
        if (usage !== undefined) events.push({ type: "usage", usage: readUsage(usage, "usage") });
        break;
      }
      case "message_stop":
        events.push(withRest({ type: "end" }));
        this.state = "ended";
        break;
      case "error": {
        // The error form keeps the event's other fields, such as request_id, as readError does.
        events.push({ type: "error", error: readError(data) });
        this.state = "ended";
        break;
      }
      default:
        events.push({ type: "vendor", api: API, value: keep(data, "event") });
    }
    return events;
  }

  /**
   * Ends the stream.
   *
   * @returns No more events.
   * @throws RackError `AI_INVALID` when the stream ended before `message_stop` or an `error`.
   */
  end(): ChatStreamEvent[] {
    if (this.state !== "ended") {
      throw invalid(`the stream of ${API} ended before message_stop`, { api: API });
    }
    return [];
  }
}

/** A part of the form as the block that the writer gave it. */
interface WrittenPart {
  index: number;
  kind: PartKind;
  /** Whether a fallback gave it, so that the stream's own deltas belong to the part it replaced. */
  given?: true;
}

/** Writes events of the form as the events of a stream of Anthropic's Messages API. */
export class StreamWriter {
  private readonly out: Output;
  private started = false;
  private ended = false;
  private next = 0;
  /** The block of each part of the form; `null` for a part left out. */
  private readonly parts = new Map<number, WrittenPart | null>();
  private finished: Extract<ChatStreamEvent, { type: "finish" }> | undefined;
  private usage: ChatUsage | undefined;
  /** The fields of the event that reports the usage. */
  private readonly usageFields: Record<string, unknown> = {};

  /** @param options The fallback. */
  constructor(options: ChatWriteOptions = {}) {
    this.out = new Output(API, options);
  }

  private event(data: Record<string, unknown>): SseEvent {
    return { event: data.type as string, data: json(data) };
  }

  /** Adds an event's own fields to what it writes, and those that a fallback gives. */
  private fields(
    extensions: Extensions | undefined,
    path: string,
    target: Record<string, unknown>,
  ): void {
    this.out.extensions(extensions, path, target, { fail: FOREIGN_FAILS });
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

  private write(event: ChatStreamEvent): SseEvent[] {
    if (this.ended) {
      if (event.type === "end") return [];
      throw invalid(`an event came after the stream of ${API} ended`, { type: event.type });
    }
    const choice = "choice" in event ? event.choice : undefined;
    if (choice !== undefined && choice !== 0)
      return this.unmapped(`choices[${choice}]`, event, "fail");
    switch (event.type) {
      case "start": {
        this.started = true;
        const message: Record<string, unknown> = {
          id: event.id ?? newId("msg_"),
          type: "message",
          role: "assistant",
          content: [],
        };
        const given: Record<string, unknown> = {};
        if (event.model !== undefined) message.model = event.model;
        else required(this.out, "start.model", given, puts(message, "model", "string"));
        if (event.created !== undefined)
          settle(this.out, "start.created", event.created, "drop", given);
        message.stop_reason = null;
        message.stop_sequence = null;
        message.usage =
          event.usage === undefined
            ? { input_tokens: 0, output_tokens: 0 }
            : writeUsage(event.usage, this.out, "start.usage");
        mergeInto(message, given);
        this.fields(event.extensions, "start", message);
        const data: Record<string, unknown> = { type: "message_start", message };
        return [this.event(data)];
      }
      case "part": {
        this.mustStart();
        const path = `part[${event.index}]`;
        const block = this.startBlock(event.part, path);
        if (block === undefined) {
          this.parts.set(event.index, null);
          return [];
        }
        checkPlace(0, this.next);
        const { kind, value, given } = block;
        const place: WrittenPart = { index: this.next++, kind };
        this.parts.set(event.index, place);
        const data: Record<string, unknown> = {
          type: "content_block_start",
          index: place.index,
          content_block: value,
        };
        this.fields(event.extensions, path, data);
        const result = [this.event(data)];
        if (given !== undefined) {
          const at = { index: event.index };
          result.push(...fill(this.out, given, at, (more) => this.write(more)));
          place.given = true;
        }
        return result;
      }
      case "delta": {
        const place = this.place(event.index);
        if (place === null || place.given) return [];
        let delta: Record<string, unknown> | undefined;
        if (event.field === "text" && place.kind === "text")
          delta = { type: "text_delta", text: event.text };
        else if (event.field === "input" && place.kind === "tool_call") {
          delta = { type: "input_json_delta", partial_json: event.text };
        } else if (event.field === "text" && place.kind === "reasoning") {
          delta = { type: "thinking_delta", thinking: event.text };
        } else if (event.field === "signature" && place.kind === "reasoning") {
          delta = { type: "signature_delta", signature: event.text };
        }
        if (delta === undefined)
          return this.unmapped(`delta[${event.index}].${event.field}`, event, "drop");
        const data: Record<string, unknown> = {
          type: "content_block_delta",
          index: place.index,
          delta,
        };
        this.fields(event.extensions, `delta[${event.index}]`, data);
        return [this.event(data)];
      }
      case "citation": {
        const place = this.place(event.index);
        if (place === null || place.given) return [];
        const citation = writeCitation(event.citation, this.out, `citation[${event.index}]`);
        if (citation === undefined) return [];
        const data: Record<string, unknown> = {
          type: "content_block_delta",
          index: place.index,
          delta: { type: "citations_delta", citation },
        };
        this.fields(event.extensions, `citation[${event.index}]`, data);
        return [this.event(data)];
      }
      case "part_end": {
        const place = this.place(event.index);
        if (place === null) return [];
        const data: Record<string, unknown> = { type: "content_block_stop", index: place.index };
        this.fields(event.extensions, `part_end[${event.index}]`, data);
        return [this.event(data)];
      }
      case "finish":
        this.finished = event;
        return [];
      case "usage":
        this.usage = laterUsage(this.usage, event.usage);
        this.fields(event.extensions, "usage", this.usageFields);
        return [];
      case "end": {
        this.mustStart();
        this.ended = true;
        const { stopReason, stopSequence, extensions } = this.finished ?? {};
        const delta: Record<string, unknown> = {
          stop_reason: stopReason === undefined ? null : STOP_WRITE[stopReason],
          stop_sequence: stopSequence ?? null,
        };
        this.fields(extensions, "finish", delta);
        const data: Record<string, unknown> = {
          type: "message_delta",
          delta,
          usage: writeUsage(this.usage, this.out, "usage"),
        };
        mergeInto(data, this.usageFields);
        const stop: Record<string, unknown> = { type: "message_stop" };
        this.fields(event.extensions, "end", stop);
        return [this.event(data), this.event(stop)];
      }
      case "error": {
        this.ended = true;
        const data = writeError(event.error).body;
        for (const field of ["code", "param"] as const) {
          const value = event.error[field];
          if (value !== undefined) settle(this.out, `error.${field}`, value, "drop", data);
        }
        this.out.extensions(event.error.extensions, "error", data, { foreign: true });
        this.out.extensions(event.extensions, "error", data);
        return [this.event(data)];
      }
      case "vendor": {
        if (event.api !== API || !isRecord(event.value))
          return this.unmapped("event", event, "drop");
        const value = { ...event.value };
        if (typeof value.index === "number") {
          // A vendor event of a block keeps up with the blocks that the writer numbers.
          const place = this.parts.get(value.index);
          if (place === null) return [];
          if (place !== undefined) value.index = place.index;
        }
        return [{ event: String(value.type ?? "message"), data: json(value) }];
      }
      default:
        return this.unmapped("event", event, "drop");
    }
  }

  /** Settles an event without an equivalent; what the fallback gives for it is another event. */
  private unmapped(path: string, event: ChatStreamEvent, otherwise: "drop" | "fail"): SseEvent[] {
    return (
      standIn(this.out, path, event, otherwise, ChatStreamEventSchema, (given) =>
        this.write(given),
      ) ?? []
    );
  }

  private mustStart(): void {
    if (!this.started)
      throw invalid(`a stream of ${API} must begin with a start event`, { api: API });
  }

  private place(index: number): WrittenPart | null {
    const place = this.parts.get(index);
    if (place === undefined)
      throw invalid(`an event came for the part ${index}, which hasn't begun`, { index });
    return place;
  }

  /**
   * The block with which a part begins, empty, and the whole part where a fallback gave it;
   * `undefined` for a part that is left out.
   */
  private startBlock(
    part: ChatPart,
    path: string,
  ): { kind: PartKind; value: Record<string, unknown>; given?: ChatPart } | undefined {
    const begin = (kind: PartKind, value: Record<string, unknown>, extensions?: Extensions) => {
      this.fields(extensions, path, value);
      return { kind, value };
    };
    switch (part.type) {
      case "text":
        return begin("text", { type: "text", text: "" }, part.extensions);
      case "tool_call": {
        // A part of the stream begins with no input; one that a fallback gave has all of it.
        if (part.freeform === true || inputObject(part.input) === undefined) break;
        const { id, name } = part;
        return begin("tool_call", { type: "tool_use", id, name, input: {} }, part.extensions);
      }
      case "reasoning": {
        if (part.api !== API) break;
        // Deltas bring the text and the signature.
        const { text, ...held } = part;
        const begun = { ...held, signature: "", ...(text === undefined ? {} : { text: "" }) };
        const { redacted, block } = writeReasoning(begun, this.out, path);
        return { kind: redacted ? "vendor" : "reasoning", value: block };
      }
      case "vendor":
        if (part.api === API && isRecord(part.value)) return begin("vendor", part.value);
        break;
      default:
        break;
    }
    return standInPart(this.out, path, part, (given) => {
      const block = this.startBlock(given, path);
      return block && { ...block, given };
    });
  }
}
