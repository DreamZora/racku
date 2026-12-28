/**
 * The chat form of `racku/ai`: requests, responses, and stream events of chat APIs, and their
 * schemas.
 *
 * @decision .agents/decisions/261128_013446-ai-chat-formats.md#the-form
 * @decision .agents/decisions/261128_013446-ai-chat-formats.md#stream-events
 * @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#reasoning-in-chat-completions
 */
import * as v from "valibot";
import {
  type AiError,
  AiErrorSchema,
  type Extensions,
  ExtensionsSchema,
  JsonObjectSchema,
  type Media,
  MediaSchema,
  unknownTyped,
  type VendorItem,
  VendorItemSchema,
  type WriteOptions,
} from "../common.ts";

/** The ids of the chat APIs. */
export type ChatApi = "anthropic.messages" | "openai.chat" | "openai.responses";

/** Every chat API, in the order the documentation lists them. */
export const CHAT_APIS: readonly ChatApi[] = [
  "anthropic.messages",
  "openai.chat",
  "openai.responses",
];

/** Text, with the citations that a model gives for it. */
export interface ChatTextPart {
  type: "text";
  text: string;
  citations?: ChatCitation[];
  extensions?: Extensions;
}

/** An image. */
export interface ChatImagePart {
  type: "image";
  source: Media;
  /** How closely the model looks, such as OpenAI's `low`, `high`, `auto`, or `original`. */
  detail?: string;
  extensions?: Extensions;
}

/** Audio as input. */
export interface ChatAudioPart {
  type: "audio";
  source: Media;
  extensions?: Extensions;
}

/** A file, such as a PDF document. */
export interface ChatFilePart {
  type: "file";
  source: Media;
  filename?: string;
  title?: string;
  extensions?: Extensions;
}

/** A model's reasoning, which only the API that wrote it reads back. */
export interface ChatReasoningPart {
  type: "reasoning";
  /** The API that wrote it, whose signature or encrypted content it can carry. */
  api: string;
  /**
   * Where a message of Chat Completions holds it: `reasoning_content`, the default, or
   * `reasoning`, as text; `content`, as a chunk of its list; or `reasoning_details`, as a list
   * among the part's extension fields, which the text only repeats.
   */
  field?: "reasoning_content" | "reasoning" | "reasoning_details" | "content";
  text?: string;
  summary?: string[];
  signature?: string;
  encrypted?: string;
  extensions?: Extensions;
}

/** A call of a tool. */
export interface ChatToolCallPart {
  type: "tool_call";
  id: string;
  name: string;
  /** JSON text of an object for a function, and free text for a freeform tool. */
  input: string;
  freeform?: boolean;
  extensions?: Extensions;
}

/** The result of a call of a tool. */
export interface ChatToolResultPart {
  type: "tool_result";
  /** The id of the call. */
  id: string;
  content: ChatPart[];
  error?: boolean;
  extensions?: Extensions;
}

/** A model's refusal. */
export interface ChatRefusalPart {
  type: "refusal";
  text: string;
  extensions?: Extensions;
}

/** A part of a message. */
export type ChatPart =
  | ChatTextPart
  | ChatImagePart
  | ChatAudioPart
  | ChatFilePart
  | ChatReasoningPart
  | ChatToolCallPart
  | ChatToolResultPart
  | ChatRefusalPart
  | VendorItem;

/** A citation of a web page, or a vendor's own citation. */
export type ChatCitation =
  | {
      type: "url";
      url: string;
      title?: string;
      citedText?: string;
      /** The range of the cited text in its part, in UTF-16 code units. */
      start?: number;
      end?: number;
      extensions?: Extensions;
    }
  | VendorItem;

/** A tool that the model may call. */
export type ChatTool =
  | {
      type: "function";
      name: string;
      description?: string;
      /** The JSON Schema of the arguments. */
      parameters?: Record<string, unknown>;
      strict?: boolean;
      extensions?: Extensions;
    }
  | {
      type: "freeform";
      name: string;
      description?: string;
      /** `{ type: "text" }`, or `{ type: "grammar", syntax, definition }`. */
      format?: Record<string, unknown>;
      extensions?: Extensions;
    }
  | VendorItem;

/** Which tool the model may or must call. */
export type ChatToolChoice =
  | { type: "auto" | "none" | "required"; extensions?: Extensions }
  | { type: "tool"; name: string; extensions?: Extensions };

/** How much the model reasons. */
export interface ChatReasoning {
  effort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  enabled?: boolean;
  budgetTokens?: number;
  summary?: "none" | "auto" | "concise" | "detailed";
}

/** The format of the output. */
export type ChatOutputFormat =
  | { type: "text" }
  | { type: "json" }
  | {
      type: "json_schema";
      name?: string;
      description?: string;
      schema: Record<string, unknown>;
      strict?: boolean;
    };

/** A message. */
export interface ChatMessage {
  role: "system" | "developer" | "user" | "assistant";
  content: ChatPart[];
  extensions?: Extensions;
}

/** A request to a chat API. */
export interface ChatRequest {
  model?: string;
  /** Instructions before the conversation. */
  system?: ChatPart[];
  messages: (ChatMessage | VendorItem)[];
  tools?: ChatTool[];
  toolChoice?: ChatToolChoice;
  parallelToolCalls?: boolean;
  maxOutputTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  stop?: string[];
  reasoning?: ChatReasoning;
  output?: { format?: ChatOutputFormat; verbosity?: "low" | "medium" | "high" };
  /** The end user, for the vendor's abuse detection. */
  userId?: string;
  stream?: boolean;
  extensions?: Extensions;
}

/** Why a choice stopped. */
export type ChatStopReason =
  | "end"
  | "max_tokens"
  | "stop_sequence"
  | "tool_calls"
  | "content_filter"
  | "pause"
  | "context_limit";

/** One answer of a response. */
export interface ChatChoice {
  content: ChatPart[];
  stopReason?: ChatStopReason;
  stopSequence?: string;
  extensions?: Extensions;
}

/** Tokens that a response used. */
export interface ChatUsage {
  /** Every input token, cached ones included. */
  inputTokens?: number;
  /** Every output token, reasoning included. */
  outputTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  extensions?: Extensions;
}

/** A response of a chat API. */
export interface ChatResponse {
  id?: string;
  model?: string;
  /** Unix time in seconds. */
  created?: number;
  choices: ChatChoice[];
  usage?: ChatUsage;
  /** The vendor's error, for an answer that failed, beside what came before it. */
  error?: AiError;
  extensions?: Extensions;
}

/** An event of a stream of a chat API. */
export type ChatStreamEvent =
  | {
      type: "start";
      id?: string;
      model?: string;
      created?: number;
      usage?: ChatUsage;
      extensions?: Extensions;
    }
  | { type: "part"; choice?: number; index: number; part: ChatPart; extensions?: Extensions }
  | {
      type: "delta";
      choice?: number;
      index: number;
      field: "text" | "input" | "summary" | "signature";
      text: string;
      /** The index of the summary, for the field `summary`. */
      summary?: number;
      extensions?: Extensions;
    }
  | {
      type: "citation";
      choice?: number;
      index: number;
      citation: ChatCitation;
      extensions?: Extensions;
    }
  | { type: "part_end"; choice?: number; index: number; part?: ChatPart; extensions?: Extensions }
  | {
      type: "finish";
      choice?: number;
      stopReason?: ChatStopReason;
      stopSequence?: string;
      extensions?: Extensions;
    }
  | { type: "usage"; usage: ChatUsage; extensions?: Extensions }
  | { type: "end"; extensions?: Extensions }
  | { type: "error"; error: AiError; extensions?: Extensions }
  | VendorItem;

/** Options of the chat writers. */
export interface ChatWriteOptions extends WriteOptions {
  /** The version of Anthropic's API that a request is for; `"2026-10-21"` by default. */
  anthropicVersion?: "2026-10-21" | "2023-06-01";
  /** Whether the Chat Completions stream writer sends a closing chunk of usage; `false` by default. */
  includeUsage?: boolean;
  /** How much a stream writer, or `collectChat()`, holds of what it repeats; 64 MiB by default. */
  maxBytes?: number;
}

// --- Schemas ----------------------------------------------------------------------------------

const extensions = { extensions: v.optional(ExtensionsSchema) };
const PART_TYPES = [
  "text",
  "image",
  "audio",
  "file",
  "reasoning",
  "tool_call",
  "tool_result",
  "refusal",
  "vendor",
] as const;

/** The schema of a {@link ChatCitation}. */
export const ChatCitationSchema = v.union([
  v.object({
    type: v.literal("url"),
    url: v.string(),
    title: v.optional(v.string()),
    citedText: v.optional(v.string()),
    start: v.optional(v.number()),
    end: v.optional(v.number()),
    ...extensions,
  }),
  VendorItemSchema,
  unknownTyped(["url", "vendor"]),
]) as unknown as v.GenericSchema<ChatCitation>;

/** The schema of a {@link ChatPart}. */
export const ChatPartSchema: v.GenericSchema<ChatPart> = v.lazy(() =>
  v.union([
    v.variant("type", [
      v.object({
        type: v.literal("text"),
        text: v.string(),
        citations: v.optional(v.array(ChatCitationSchema)),
        ...extensions,
      }),
      v.object({
        type: v.literal("image"),
        source: MediaSchema,
        detail: v.optional(v.string()),
        ...extensions,
      }),
      v.object({ type: v.literal("audio"), source: MediaSchema, ...extensions }),
      v.object({
        type: v.literal("file"),
        source: MediaSchema,
        filename: v.optional(v.string()),
        title: v.optional(v.string()),
        ...extensions,
      }),
      v.object({
        type: v.literal("reasoning"),
        api: v.string(),
        field: v.optional(
          v.picklist(["reasoning_content", "reasoning", "reasoning_details", "content"]),
        ),
        text: v.optional(v.string()),
        summary: v.optional(v.array(v.string())),
        signature: v.optional(v.string()),
        encrypted: v.optional(v.string()),
        ...extensions,
      }),
      v.object({
        type: v.literal("tool_call"),
        id: v.string(),
        name: v.string(),
        input: v.string(),
        freeform: v.optional(v.boolean()),
        ...extensions,
      }),
      v.object({
        type: v.literal("tool_result"),
        id: v.string(),
        content: v.array(ChatPartSchema),
        error: v.optional(v.boolean()),
        ...extensions,
      }),
      v.object({ type: v.literal("refusal"), text: v.string(), ...extensions }),
      VendorItemSchema,
    ]),
    unknownTyped(PART_TYPES),
  ]),
) as v.GenericSchema<ChatPart>;

/** The schema of a {@link ChatTool}. */
export const ChatToolSchema = v.union([
  v.variant("type", [
    v.object({
      type: v.literal("function"),
      name: v.string(),
      description: v.optional(v.string()),
      parameters: v.optional(JsonObjectSchema),
      strict: v.optional(v.boolean()),
      ...extensions,
    }),
    v.object({
      type: v.literal("freeform"),
      name: v.string(),
      description: v.optional(v.string()),
      format: v.optional(JsonObjectSchema),
      ...extensions,
    }),
    VendorItemSchema,
  ]),
  unknownTyped(["function", "freeform", "vendor"]),
]) as unknown as v.GenericSchema<ChatTool>;

const ChatToolChoiceSchema = v.variant("type", [
  v.object({ type: v.picklist(["auto", "none", "required"]), ...extensions }),
  v.object({ type: v.literal("tool"), name: v.string(), ...extensions }),
]);

/** The schema of a {@link ChatMessage}. */
export const ChatMessageSchema = v.object({
  role: v.picklist(["system", "developer", "user", "assistant"]),
  content: v.array(ChatPartSchema),
  ...extensions,
});

/** The schema of an item of a request's messages. */
export const ChatMessageItemSchema = v.union([
  ChatMessageSchema,
  VendorItemSchema,
  unknownTyped(["vendor", "system", "developer", "user", "assistant"]),
]) as unknown as v.GenericSchema<ChatMessage | VendorItem>;

/** The schema of the `effort` of a {@link ChatReasoning}. */
export const ChatEffortSchema: v.GenericSchema<
  unknown,
  NonNullable<ChatReasoning["effort"]>
> = v.picklist(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** The schema of a {@link ChatOutputFormat}. */
export const ChatOutputFormatSchema: v.GenericSchema<unknown, ChatOutputFormat> = v.variant(
  "type",
  [
    v.object({ type: v.literal("text") }),
    v.object({ type: v.literal("json") }),
    v.object({
      type: v.literal("json_schema"),
      name: v.optional(v.string()),
      description: v.optional(v.string()),
      schema: JsonObjectSchema,
      strict: v.optional(v.boolean()),
    }),
  ],
);

/** The schema of a {@link ChatRequest}. */
export const ChatRequestSchema = v.object({
  model: v.optional(v.string()),
  system: v.optional(v.array(ChatPartSchema)),
  messages: v.array(ChatMessageItemSchema),
  tools: v.optional(v.array(ChatToolSchema)),
  toolChoice: v.optional(ChatToolChoiceSchema),
  parallelToolCalls: v.optional(v.boolean()),
  maxOutputTokens: v.optional(v.number()),
  temperature: v.optional(v.number()),
  topP: v.optional(v.number()),
  topK: v.optional(v.number()),
  stop: v.optional(v.array(v.string())),
  reasoning: v.optional(
    v.object({
      effort: v.optional(ChatEffortSchema),
      enabled: v.optional(v.boolean()),
      budgetTokens: v.optional(v.number()),
      summary: v.optional(v.picklist(["none", "auto", "concise", "detailed"])),
    }),
  ),
  output: v.optional(
    v.object({
      format: v.optional(ChatOutputFormatSchema),
      verbosity: v.optional(v.picklist(["low", "medium", "high"])),
    }),
  ),
  userId: v.optional(v.string()),
  stream: v.optional(v.boolean()),
  ...extensions,
}) as unknown as v.GenericSchema<ChatRequest>;

/** The schema of a {@link ChatStopReason}. */
export const ChatStopReasonSchema: v.GenericSchema<unknown, ChatStopReason> = v.picklist([
  "end",
  "max_tokens",
  "stop_sequence",
  "tool_calls",
  "content_filter",
  "pause",
  "context_limit",
]);

/** The schema of a {@link ChatUsage}. */
export const ChatUsageSchema = v.object({
  inputTokens: v.optional(v.number()),
  outputTokens: v.optional(v.number()),
  totalTokens: v.optional(v.number()),
  cacheReadTokens: v.optional(v.number()),
  cacheWriteTokens: v.optional(v.number()),
  reasoningTokens: v.optional(v.number()),
  ...extensions,
});

/** The schema of a {@link ChatResponse}. */
export const ChatResponseSchema = v.object({
  id: v.optional(v.string()),
  model: v.optional(v.string()),
  created: v.optional(v.number()),
  choices: v.array(
    v.object({
      content: v.array(ChatPartSchema),
      stopReason: v.optional(ChatStopReasonSchema),
      stopSequence: v.optional(v.string()),
      ...extensions,
    }),
  ),
  usage: v.optional(ChatUsageSchema),
  error: v.optional(AiErrorSchema),
  ...extensions,
}) as unknown as v.GenericSchema<ChatResponse>;

const at = { choice: v.optional(v.number()), index: v.number() };

/** The schema of a {@link ChatStreamEvent}. */
export const ChatStreamEventSchema = v.union([
  v.variant("type", [
    v.object({
      type: v.literal("start"),
      id: v.optional(v.string()),
      model: v.optional(v.string()),
      created: v.optional(v.number()),
      usage: v.optional(ChatUsageSchema),
      ...extensions,
    }),
    v.object({ type: v.literal("part"), ...at, part: ChatPartSchema, ...extensions }),
    v.object({
      type: v.literal("delta"),
      ...at,
      field: v.picklist(["text", "input", "summary", "signature"]),
      text: v.string(),
      summary: v.optional(v.number()),
      ...extensions,
    }),
    v.object({ type: v.literal("citation"), ...at, citation: ChatCitationSchema, ...extensions }),
    v.object({
      type: v.literal("part_end"),
      ...at,
      part: v.optional(ChatPartSchema),
      ...extensions,
    }),
    v.object({
      type: v.literal("finish"),
      choice: v.optional(v.number()),
      stopReason: v.optional(ChatStopReasonSchema),
      stopSequence: v.optional(v.string()),
      ...extensions,
    }),
    v.object({ type: v.literal("usage"), usage: ChatUsageSchema, ...extensions }),
    v.object({ type: v.literal("end"), ...extensions }),
    v.object({ type: v.literal("error"), error: AiErrorSchema, ...extensions }),
    VendorItemSchema,
  ]),
  unknownTyped([
    "start",
    "part",
    "delta",
    "citation",
    "part_end",
    "finish",
    "usage",
    "end",
    "error",
    "vendor",
  ]),
]) as unknown as v.GenericSchema<ChatStreamEvent>;
