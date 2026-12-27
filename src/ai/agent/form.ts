/**
 * The types of the agent loop of `racku/ai`: its definition, tools, hooks, limits, events,
 * results, and the state that it resumes from, with the schemas of the state and of the
 * connector's calls.
 *
 * @decision .agents/decisions/261128_071210-ai-agent-loop.md#the-definition
 * @decision .agents/decisions/261128_071210-ai-agent-loop.md#the-state
 * @decision .agents/decisions/261225_232340-agent-host-while-it-stops.md#what-start-does
 */
import * as v from "valibot";
import type { StandardSchemaV1 } from "../../schema.ts";
import {
  type ChatMessage,
  ChatMessageSchema,
  type ChatPart,
  ChatPartSchema,
  type ChatRequest,
  type ChatResponse,
  type ChatStopReason,
  type ChatStreamEvent,
  type ChatUsage,
  ChatUsageSchema,
} from "../chat/form.ts";
import { type Extensions, ExtensionsSchema, JsonSchema } from "../common.ts";

/** A model that the loop calls: the app's, or a `chatClient()` of a port of `ai-chat/v1`. */
export interface ChatModel {
  /** Answers a request whole. */
  complete(request: ChatRequest, options: { signal: AbortSignal }): Promise<ChatResponse>;
  /** Answers a request as the events of the chat form; the loop uses it where it is given. */
  stream?(
    request: ChatRequest,
    options: { signal: AbortSignal },
  ): AsyncIterable<ChatStreamEvent> | Promise<AsyncIterable<ChatStreamEvent>>;
}

/** What a tool's `run` and `approval` get beside the input. */
export interface AgentToolContext {
  /** Aborted when the call times out, or the run is cancelled. */
  readonly signal: AbortSignal;
  readonly call: { readonly id: string; readonly name: string };
  readonly run: { readonly id: string; readonly step: number };
}

/** A tool that the model may call. */
export interface AgentTool {
  /** 1 to 64 letters, digits, `_`, and `-`, unique among the tools. */
  name: string;
  description?: string;
  /** Validates the model's input; its JSON Schema, where it gives one, is what the model sees. */
  input?: StandardSchemaV1;
  /** The JSON Schema that the model sees, where `input` gives none. */
  parameters?: Record<string, unknown>;
  /**
   * Runs the call. A string, a list of text and image parts, or another JSON value becomes its
   * result; what it throws becomes an error result that the model sees.
   */
  run(input: unknown, context: AgentToolContext): unknown;
  /**
   * Milliseconds before the call is aborted, from 1 to 2 147 483 647: the limit `toolTimeout` by
   * default, also for `undefined` or `null`. A run checks it where it checks the tool's name, and
   * fails with `AI_INVALID` for another value; the run's calls wait the timeout as it checked it.
   */
  timeout?: number;
  /** Whether a call waits for a person's approval before it runs. */
  approval?: boolean | ((input: unknown, context: AgentToolContext) => boolean | Promise<boolean>);
  /** Whether a call that a resumed state finds interrupted may run again; `false` by default. */
  rerun?: boolean;
}

/** A tool call of the model: its id, the tool's name, and the JSON text of its input. */
export interface AgentCall {
  id: string;
  name: string;
  input: string;
}

/** A call's result, as the model gets it. */
export interface AgentResultParts {
  content: ChatPart[];
  error?: boolean;
}

/** What `beforeTool` may answer, beside nothing, which lets the tool's `approval` decide. */
export type AgentToolAnswer =
  | "allow"
  | { deny: string }
  | { input: unknown }
  | { result: string | ChatPart[] }
  | { pause: string };

/** An answer to a call that waits for an approval. */
export type AgentApproval =
  | "allow"
  | { deny: string }
  | { input: unknown }
  | { result: string | ChatPart[] };

/** What each hook gets beside its subject. */
export interface AgentHookContext {
  readonly run: { readonly id: string; readonly step: number };
  readonly signal: AbortSignal;
  /** The state of the last safe point, which a hook doesn't change. */
  readonly state: AgentState;
}

/** The hooks of a definition; each runs within `hookTimeout`. */
export interface AgentHooks {
  /** May replace the request, such as to compact the conversation. */
  beforeModel?(
    request: ChatRequest,
    context: AgentHookContext,
  ): ChatRequest | undefined | Promise<ChatRequest | undefined>;
  afterModel?(
    response: ChatResponse,
    context: AgentHookContext,
  ): ChatResponse | undefined | Promise<ChatResponse | undefined>;
  beforeTool?(
    call: AgentCall,
    context: AgentHookContext,
  ): AgentToolAnswer | undefined | Promise<AgentToolAnswer | undefined>;
  afterTool?(
    call: AgentCall,
    result: AgentResultParts,
    context: AgentHookContext,
  ): AgentResultParts | undefined | Promise<AgentResultParts | undefined>;
  /** When the model ends its turn: `{ continue }` adds a user message and calls it again. */
  beforeStop?(
    response: ChatResponse,
    context: AgentHookContext,
  ):
    | { continue: string | ChatPart[] }
    | undefined
    | Promise<{ continue: string | ChatPart[] } | undefined>;
  /** Synchronous; what it throws is ignored. */
  onEvent?(event: AgentEvent): void;
  /** At each safe point; the run waits for it, and fails when it fails. */
  onCheckpoint?(state: AgentState): void | Promise<void>;
}

/**
 * The bounds of a run, which `agent()` checks when it is called. A limit left out, `undefined`,
 * or `null` takes its default; another value out of its range, `NaN`, `Infinity`, and a string
 * included, fails `agent()` with `AI_INVALID`. A whole number is a safe integer, and each timeout,
 * and each wait of `retries`, waits its value, a fraction of a millisecond rounded up.
 */
export interface AgentLimits {
  /** Model calls in a turn, a whole number of at least 1; 64. */
  maxSteps?: number;
  /** Calls that run in a turn, a whole number of at least 1; 256. */
  maxToolCalls?: number;
  /** Calls that run at once, a whole number of at least 1; 8. */
  maxParallelTools?: number;
  /** Turns that `beforeStop` adds in a turn, a whole number of at least 0; 8. */
  maxContinues?: number;
  /** Milliseconds of each model call, from 1 to 2 147 483 647; 600 000. */
  modelTimeout?: number;
  /** Milliseconds of each call, unless its tool gives its own, from 1 to 2 147 483 647; 120 000. */
  toolTimeout?: number;
  /** Milliseconds of each hook, from 1 to 2 147 483 647; 30 000. */
  hookTimeout?: number;
  /**
   * The delays before each retry of a model call, each from 0 to 2 147 483 647 milliseconds;
   * `[1000, 4000, 15000]`.
   */
  retries?: readonly number[];
  /** The characters of text and bytes of images of one result, a whole number of at least 1; 1 MiB. */
  maxToolOutput?: number;
  /** The text and bytes that a state holds, a whole number of at least 1; 64 MiB. */
  maxStateBytes?: number;
}

/** What `agent()` takes. */
export interface AgentDefinition {
  model: ChatModel;
  /** The system prompt. */
  system?: string | ChatPart[];
  /** The tools; a function is asked before each model call. */
  tools?: readonly AgentTool[] | (() => readonly AgentTool[] | Promise<readonly AgentTool[]>);
  /** What every model request carries, such as the model's id and `maxOutputTokens`. */
  request?: Omit<Partial<ChatRequest>, "system" | "messages" | "tools" | "stream">;
  hooks?: AgentHooks;
  limits?: AgentLimits;
  /** Whether to stream the model's answers where it can; `true` by default. */
  stream?: boolean;
}

/** A call of the last assistant message, while some calls lack a result. */
export interface AgentPendingCall {
  id: string;
  name: string;
  /** The JSON text of the model's input. */
  input: string;
  status: "waiting" | "approval" | "running" | "done";
  /** Its hooks and approval let it run. */
  approved?: boolean;
  /** The JSON text of the input it runs with, where a hook changed the model's. */
  runInput?: string;
  /** Why it waits for an approval. */
  reason?: string;
  result?: AgentResultParts;
}

/** The statuses of a run. */
export type AgentStatus = "running" | "paused" | "done" | "failed" | "cancelled";

/** A run's error, as plain data. */
export interface AgentError {
  code: string;
  message: string;
  data?: unknown;
}

/** The state of a run at a safe point: plain data, which the container holds as `agent.state`. */
export interface AgentState {
  version: 1;
  id: string;
  /** Goes up by 1 at each safe point, so that of two states of a run the newer one shows. */
  revision?: number;
  status: AgentStatus;
  /** The conversation, without the system prompt. */
  messages: ChatMessage[];
  steps: number;
  toolCalls: number;
  continues: number;
  pending?: AgentPendingCall[];
  pause?: { reason: string };
  /** Paused by its host, which goes on with it when it starts. */
  held?: boolean;
  stopReason?: ChatStopReason;
  error?: AgentError;
  usage: ChatUsage;
  extensions?: Extensions;
}

/** What a run tells as it goes. */
export type AgentEvent =
  | { type: "start"; run: string; step: number }
  | { type: "model"; step: number; event: ChatStreamEvent }
  | { type: "message"; step: number; message: ChatMessage }
  | { type: "tool_start"; step: number; call: AgentCall }
  | { type: "tool_end"; step: number; call: AgentCall; result: AgentResultParts; ms: number }
  | { type: "retry"; step: number; attempt: number; error: { code: string; message: string } }
  | { type: "pause"; reason: string; pending: AgentPendingCall[] }
  | {
      type: "end";
      status: AgentStatus;
      stopReason?: ChatStopReason;
      error?: { code: string; message: string };
    }
  | { type: "dropped"; count: number };

/** How a run ended, or stopped. */
export interface AgentResult {
  status: AgentStatus;
  /** The state to resume from, or to go on with. */
  state: AgentState;
  /** The model's last answer. */
  response?: ChatResponse;
  /** The text of the model's last answer. */
  text?: string;
  stopReason?: ChatStopReason;
  error?: AgentError;
  /** The calls that wait for an approval, when paused. */
  pending?: AgentPendingCall[];
  usage: ChatUsage;
}

/** What a run starts from: text, parts, or messages. */
export type AgentInput = string | ChatPart[] | ChatMessage[];

/** Options of `agent.run()`. */
export interface AgentRunOptions {
  /** The run's id; a new UUID by default. */
  id?: string;
  /** Cancels the run when it aborts. */
  signal?: AbortSignal;
  /** Called with each event, after the definition's `onEvent`. */
  onEvent?(event: AgentEvent): void;
  /** Called at each safe point, after the definition's `onCheckpoint`. */
  onCheckpoint?(state: AgentState): void | Promise<void>;
}

/** Options of `agent.resume()`. */
export interface AgentResumeOptions extends Omit<AgentRunOptions, "id"> {
  /** Answers to the calls that wait for an approval, by call id. */
  answers?: Record<string, AgentApproval>;
  /** A new user turn. */
  input?: AgentInput;
}

/** A run under way. */
export interface AgentRun {
  readonly id: string;
  /** Resolves when the run stops, and never rejects. */
  readonly done: Promise<AgentResult>;
  /** The run's events, for one reader, from the first call on. */
  events(): AsyncIterable<AgentEvent>;
  /** Stops at the next safe point, once the work under way ends. */
  pause(reason?: string): void;
  /** Aborts the work under way, and stops. */
  cancel(reason?: string): void;
  /** The state of the last safe point. */
  state(): AgentState;
}

/** An agent: a definition that runs and resumes. */
export interface Agent {
  /**
   * The definition that `agent()` was given, the caller's own object. Its `limits` aren't the ones
   * that runs use: those are the copy that `agent()` checked, with the defaults of the limits left
   * out. A later change to these limits shows here, though no run uses it.
   */
  readonly definition: AgentDefinition;
  /** Starts a run from an input. */
  run(input: AgentInput, options?: AgentRunOptions): AgentRun;
  /**
   * Goes on from a state.
   *
   * @throws RackError `AI_INVALID` for a state that doesn't fit, a `done` state without input,
   *   answers to calls that don't wait for one, or input while calls wait for an approval.
   */
  resume(state: AgentState, options?: AgentResumeOptions): AgentRun;
}

// --- Schemas ----------------------------------------------------------------------------------

const Count = v.pipe(v.number(), v.integer(), v.minValue(0));

const ResultSchema = v.object({
  content: v.array(ChatPartSchema),
  error: v.optional(v.boolean()),
});

const PendingSchema = v.object({
  id: v.string(),
  name: v.string(),
  input: v.string(),
  status: v.picklist(["waiting", "approval", "running", "done"]),
  approved: v.optional(v.boolean()),
  runInput: v.optional(v.string()),
  reason: v.optional(v.string()),
  result: v.optional(ResultSchema),
});

const ErrorSchema = v.object({
  code: v.string(),
  message: v.string(),
  data: v.optional(JsonSchema),
});

const MessagesSchema = v.array(ChatMessageSchema) as unknown as v.GenericSchema<ChatMessage[]>;

/** The schema of an {@link AgentState}, the kind `agent.state` of the container. */
export const AgentStateSchema = v.object({
  version: v.literal(1),
  id: v.string(),
  revision: v.optional(Count),
  status: v.picklist(["running", "paused", "done", "failed", "cancelled"]),
  messages: MessagesSchema,
  steps: Count,
  toolCalls: Count,
  continues: Count,
  pending: v.optional(v.array(PendingSchema)),
  pause: v.optional(v.object({ reason: v.string() })),
  held: v.optional(v.boolean()),
  stopReason: v.optional(v.string()),
  error: v.optional(ErrorSchema),
  usage: ChatUsageSchema,
  extensions: v.optional(ExtensionsSchema),
}) as unknown as v.GenericSchema<AgentState>;

/** The schema of an {@link AgentInput}. */
export const AgentInputSchema = v.union([
  v.string(),
  v.array(ChatPartSchema),
  MessagesSchema,
]) as unknown as v.GenericSchema<AgentInput>;
