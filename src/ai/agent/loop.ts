/**
 * The agent loop: a model that calls tools in turns, through hooks and approvals, within limits,
 * with a state at each safe point that a later run resumes from.
 *
 * @decision .agents/decisions/261128_071210-ai-agent-loop.md#the-loop
 * @decision .agents/decisions/261128_071210-ai-agent-loop.md#pausing-approvals-and-resuming
 * @decision .agents/decisions/261128_071210-ai-agent-loop.md#limits
 * @decision .agents/decisions/261128_071210-ai-agent-loop.md#failures
 * @decision .agents/decisions/261225_232340-agent-host-while-it-stops.md#the-loop
 * @decision .agents/decisions/261225_232340-agent-host-while-it-stops.md#what-stop-does-with-a-run
 * @decision .agents/decisions/261210_222347-long-timeouts.md#timeouts-and-limits-of-rackuai
 */

import * as v from "valibot";
import { RackError, writtenData } from "../../errors.ts";
import { formatIssues } from "../../schema.ts";
import {
  type ChatMessage,
  type ChatPart,
  ChatPartSchema,
  type ChatRequest,
  ChatRequestSchema,
  type ChatResponse,
  ChatResponseSchema,
  type ChatTool,
  type ChatUsage,
} from "../chat/form.ts";
import { collectChat } from "../chat/index.ts";
import {
  aiError,
  check,
  checkCount,
  checkDelays,
  checkTimeout,
  invalid,
  isRecord,
  limit,
} from "../common.ts";
import {
  type Agent,
  type AgentCall,
  type AgentDefinition,
  type AgentError,
  type AgentEvent,
  type AgentHookContext,
  type AgentInput,
  AgentInputSchema,
  type AgentLimits,
  type AgentPendingCall,
  type AgentResult,
  type AgentResultParts,
  type AgentResumeOptions,
  type AgentRun,
  type AgentRunOptions,
  type AgentState,
  AgentStateSchema,
  type AgentStatus,
  type AgentTool,
  type AgentToolAnswer,
  type AgentToolContext,
} from "./form.ts";

const DEFAULTS = {
  maxSteps: 64,
  maxToolCalls: 256,
  maxParallelTools: 8,
  maxContinues: 8,
  modelTimeout: 600_000,
  toolTimeout: 120_000,
  hookTimeout: 30_000,
  retries: Object.freeze([1000, 4000, 15000]) as readonly number[],
  maxToolOutput: 1024 * 1024,
  maxStateBytes: 64 * 1024 * 1024,
};
type Limits = typeof DEFAULTS;

/**
 * Checks the limits of a definition, and merges them into their defaults one by one: a limit left
 * out, `undefined`, or `null` takes its default.
 *
 * @returns The limits as they were checked, a copy that a later change to the definition's
 *   limits doesn't reach.
 * @throws RackError `AI_INVALID` for a limit out of its range, `NaN`, `Infinity`, and a string
 *   included, whose message names the limit, its range, and the value.
 * @decision .agents/decisions/261210_222347-long-timeouts.md#timeouts-and-limits-of-rackuai
 */
function limitsOf(given: AgentLimits | undefined): Limits {
  // Limits that aren't an object give none, as their spread over the defaults did.
  const limits: AgentLimits = typeof given === "object" && given !== null ? given : {};
  return Object.freeze({
    maxSteps: checkCount("maxSteps", limits.maxSteps, DEFAULTS.maxSteps, 1),
    maxToolCalls: checkCount("maxToolCalls", limits.maxToolCalls, DEFAULTS.maxToolCalls, 1),
    maxParallelTools: checkCount(
      "maxParallelTools",
      limits.maxParallelTools,
      DEFAULTS.maxParallelTools,
      1,
    ),
    maxContinues: checkCount("maxContinues", limits.maxContinues, DEFAULTS.maxContinues, 0),
    modelTimeout: checkTimeout("modelTimeout", limits.modelTimeout, DEFAULTS.modelTimeout),
    toolTimeout: checkTimeout("toolTimeout", limits.toolTimeout, DEFAULTS.toolTimeout),
    hookTimeout: checkTimeout("hookTimeout", limits.hookTimeout, DEFAULTS.hookTimeout),
    retries: checkDelays("retries", limits.retries, DEFAULTS.retries),
    maxToolOutput: checkCount("maxToolOutput", limits.maxToolOutput, DEFAULTS.maxToolOutput, 1),
    maxStateBytes: checkCount("maxStateBytes", limits.maxStateBytes, DEFAULTS.maxStateBytes, 1),
  });
}

const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** The most events that `events()` holds. */
const EVENT_QUEUE = 4096;
/** How much of a call's input an error result quotes. */
const QUOTED = 200;

/** Thrown inside the loop to stop it; never leaves it. */
const CANCEL = Symbol("cancel");
const PAUSE = Symbol("pause");

/** An `AI_AGENT` error: a run that failed for a reason without a code of its own. */
function agentError(where: string, message: string, data: Record<string, unknown> = {}): RackError {
  return new RackError("AI_AGENT", message, { where, ...data });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A run's error as plain data, which the container holds: its `data` as racku's rule writes it, a
 * `bigint` as its digits followed by `n`, and data that JSON can't write, such as cyclic data, as
 * its text. Its work isn't bounded, as the state's own bounds are where the state goes.
 *
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#rackuai
 */
function errorData(error: unknown): AgentError {
  if (error instanceof RackError) {
    const result: AgentError = { code: error.code, message: error.message };
    const data = error.data === undefined ? undefined : writtenData(error.data);
    if (data !== undefined) result.data = data;
    return result;
  }
  return { code: "AI_AGENT", message: messageOf(error), data: { where: "loop" } };
}

function isTransient(error: unknown): boolean {
  if (!(error instanceof RackError)) return false;
  const data = isRecord(error.data) ? error.data : {};
  switch (error.code) {
    case "AI_VENDOR": {
      const type = isRecord(data.error) ? data.error.type : undefined;
      return (
        type === "rate_limit" || type === "overloaded" || type === "server" || type === "timeout"
      );
    }
    case "RACK_TIMEOUT":
    case "RACK_LINK_DOWN":
    case "RACK_OVERLOADED":
      return true;
    case "AI_AGENT":
      return data.where === "model" && (data.reason === "timeout" || data.reason === "cut");
    default:
      return false;
  }
}

function text(content: string): ChatPart[] {
  return [{ type: "text", text: content }];
}

function errorResult(message: string): AgentResultParts {
  return { content: text(message), error: true };
}

/** The weight of a value: the characters of its text and the bytes of its binaries. */
function weigh(value: unknown, depth = 0): number {
  if (typeof value === "string") return value.length;
  if (value instanceof Uint8Array) return value.byteLength;
  if (value === null || typeof value !== "object" || depth > 100) return 8;
  let total = 0;
  if (Array.isArray(value)) for (const item of value) total += weigh(item, depth + 1);
  else
    for (const [key, item] of Object.entries(value)) total += key.length + weigh(item, depth + 1);
  return total;
}

function isJson(value: unknown, depth = 0): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || depth > 64) return false;
  if (Array.isArray(value)) return value.every((item) => isJson(item, depth + 1));
  return (
    isRecord(value) &&
    Object.values(value).every((item) => item === undefined || isJson(item, depth + 1))
  );
}

function parseInput(input: string): Record<string, unknown> | undefined {
  if (input.trim() === "") return {};
  try {
    const value: unknown = JSON.parse(input);
    return isRecord(value) ? value : undefined;
  } catch {
    // Input that isn't JSON has no value for a tool, which answers with an error result.
    return undefined;
  }
}

/** The JSON Schema of a tool's input, from Standard JSON Schema, its `parameters`, or none. */
function parametersOf(tool: AgentTool): Record<string, unknown> {
  const standard = tool.input?.["~standard"] as
    | { jsonSchema?: Record<string, unknown> }
    | undefined;
  const convert = standard?.jsonSchema?.input;
  if (typeof convert === "function") {
    try {
      const result: unknown = convert({ target: "draft-2020-12" });
      if (isRecord(result)) return JSON.parse(JSON.stringify(result)) as Record<string, unknown>;
    } catch {
      // A schema without a JSON Schema in this draft falls back to `parameters`.
    }
  }
  return tool.parameters ?? { type: "object" };
}

/** Turns what a tool returned into its result, within `maxToolOutput`. */
function resultOf(value: unknown, maxBytes: number): AgentResultParts {
  let content: ChatPart[];
  if (value === undefined) content = text("");
  else if (typeof value === "string") content = text(value);
  else if (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (part) =>
        isRecord(part) &&
        (part.type === "text" || part.type === "image") &&
        v.is(ChatPartSchema, part),
    )
  ) {
    content = value as ChatPart[];
  } else if (isJson(value)) content = text(JSON.stringify(value));
  else return errorResult("the tool returned a value that isn't JSON");
  const size = weigh(content);
  if (size > maxBytes) {
    return errorResult(`the tool's result holds ${size} bytes, more than the ${maxBytes} it may`);
  }
  return { content };
}

function inputMessages(input: AgentInput): ChatMessage[] {
  check(AgentInputSchema, input, "the agent's input");
  if (typeof input === "string") return [{ role: "user", content: text(input) }];
  if (input.length > 0 && isRecord(input[0]) && "role" in input[0])
    return [...(input as ChatMessage[])];
  return [{ role: "user", content: [...(input as ChatPart[])] }];
}

function addUsage(total: ChatUsage, usage: ChatUsage | undefined): void {
  if (usage === undefined) return;
  for (const key of [
    "inputTokens",
    "outputTokens",
    "totalTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "reasoningTokens",
  ] as const) {
    const value = usage[key];
    if (typeof value === "number") total[key] = (total[key] ?? 0) + value;
  }
}

function textOf(response: ChatResponse | undefined): string | undefined {
  const choice = response?.choices[0];
  if (choice === undefined) return undefined;
  return choice.content
    .filter((part): part is Extract<ChatPart, { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("");
}

function checkAnswer(answer: unknown, where: string): AgentToolAnswer | undefined {
  if (answer === undefined || answer === "allow") return answer;
  if (isRecord(answer) && Object.keys(answer).length === 1) {
    if (typeof answer.deny === "string") return { deny: answer.deny };
    if ("input" in answer) return { input: answer.input };
    if ("result" in answer) return { result: answer.result as string | ChatPart[] };
    if (typeof answer.pause === "string") return { pause: answer.pause };
  }
  throw invalid(`${where} isn't "allow", { deny }, { input }, { result }, or { pause }`, {});
}

/** The queue of `events()`, which drops model events when it is full. */
class EventQueue {
  private readonly items: AgentEvent[] = [];
  private dropped = 0;
  private wake: (() => void) | undefined;
  private closed = false;

  push(event: AgentEvent): void {
    if (this.closed) return;
    if (this.items.length >= EVENT_QUEUE && event.type === "model") {
      this.dropped++;
      return;
    }
    if (this.dropped > 0) {
      this.items.push({ type: "dropped", count: this.dropped });
      this.dropped = 0;
    }
    this.items.push(event);
    this.wake?.();
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }

  async *iterate(): AsyncGenerator<AgentEvent> {
    for (;;) {
      const event = this.items.shift();
      if (event !== undefined) {
        yield event;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
      this.wake = undefined;
    }
  }
}

/** One run of an agent. */
export class Run implements AgentRun {
  readonly id: string;
  readonly done: Promise<AgentResult>;
  private readonly limits: Limits;
  private current: AgentState;
  private saved: AgentState;
  private response: ChatResponse | undefined;
  private tools = new Map<string, AgentTool>();
  /** Each tool's timeout as the run checked it, which its calls wait. */
  private toolTimeouts = new Map<string, number>();
  private toolsResolved = false;
  private queue: EventQueue | undefined;
  /** Why the run pauses: its caller asked for it, or its calls wait for an approval. */
  private pauseReason: string | undefined;
  /** Why its host holds the run, which goes on with it later. */
  private holdReason: string | undefined;
  /** Its caller cancelled the run. */
  private cancelled = false;
  /** A cancel, or its host's interrupt, ended the work under way. */
  private aborted = false;
  /** The last state is being written, which nothing aborts. */
  private stopping = false;
  private finished = false;
  private readonly abort = new AbortController();
  private readonly wakers = new Set<() => void>();
  private serial: Promise<void> = Promise.resolve();

  /**
   * @param definition The agent's definition.
   * @param limits The agent's limits, as `agent()` checked them; the run never reads the
   *   definition's.
   * @param state The state to start from, already checked.
   * @param prepare What to do before the first safe point: add the input, or apply a resume.
   * @param options The run's options.
   */
  constructor(
    private readonly definition: AgentDefinition,
    limits: Limits,
    state: AgentState,
    private readonly prepare: (run: Run) => void,
    private readonly options: AgentRunOptions = {},
  ) {
    this.id = state.id;
    this.limits = limits;
    this.current = state;
    this.saved = this.copy();
    if (options.signal !== undefined) {
      if (options.signal.aborted) this.cancel();
      else options.signal.addEventListener("abort", () => this.cancel(), { once: true });
    }
    this.done = this.drive();
  }

  events(): AsyncIterable<AgentEvent> {
    if (this.queue !== undefined) throw invalid("a run's events have one reader", { run: this.id });
    const queue = new EventQueue();
    this.queue = queue;
    if (this.finished) queue.close();
    return queue.iterate();
  }

  pause(reason = "paused"): void {
    this.pauseReason ??= reason;
    for (const wake of this.wakers) wake();
  }

  /**
   * Stops the run at its next safe point for its host, which goes on with it later, unless its
   * caller pauses or cancels it, or its calls wait for an approval.
   */
  hold(reason: string): void {
    this.holdReason ??= reason;
    for (const wake of this.wakers) wake();
  }

  /** Holds the run at its last safe point, and reports whether that ended work under way. */
  interrupt(reason: string): boolean {
    this.hold(reason);
    return this.abortWork();
  }

  cancel(_reason?: string): void {
    this.cancelled = true;
    this.abortWork();
  }

  private abortWork(): boolean {
    if (this.aborted || this.stopping) return false;
    this.aborted = true;
    this.abort.abort(CANCEL);
    for (const wake of this.wakers) wake();
    return true;
  }

  /** Whether the run stops at its next safe point. */
  private get pausing(): boolean {
    return this.pauseReason !== undefined || this.holdReason !== undefined;
  }

  state(): AgentState {
    return this.saved;
  }

  /** The working state, for the code that prepares the run. */
  get working(): AgentState {
    return this.current;
  }

  private copy(): AgentState {
    const copy: AgentState = {
      ...this.current,
      messages: [...this.current.messages],
      usage: { ...this.current.usage },
    };
    if (this.current.pending !== undefined)
      copy.pending = this.current.pending.map((call) => ({ ...call }));
    return copy;
  }

  private emit(event: AgentEvent): void {
    try {
      this.definition.hooks?.onEvent?.(event);
    } catch {
      // What onEvent throws is ignored: it observes the run, and can't change it.
    }
    try {
      this.options.onEvent?.(event);
    } catch {
      // The same holds for the observer of the run's options.
    }
    this.queue?.push(event);
  }

  private context(): AgentHookContext {
    return {
      run: { id: this.id, step: this.current.steps },
      signal: this.abort.signal,
      state: this.saved,
    };
  }

  /** Waits for a promise, failing when the run is cancelled, or when `ms` pass. */
  private async bounded<T>(
    work: () => T | Promise<T>,
    ms: number,
    onTimeout: () => Error,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wake: (() => void) | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(work),
        new Promise<never>((_, reject) => {
          // A timer drops a delay's fraction: the wait is its value rounded up, never less.
          timer = setTimeout(() => reject(onTimeout()), Math.ceil(ms));
        }),
        new Promise<never>((_, reject) => {
          if (this.aborted) reject(CANCEL);
          wake = () => {
            if (this.aborted) reject(CANCEL);
          };
          this.wakers.add(wake);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (wake !== undefined) this.wakers.delete(wake);
    }
  }

  /** Runs a hook within `hookTimeout`; what it throws fails the run. */
  private async hook<T>(name: string, work: () => T | Promise<T>): Promise<T> {
    try {
      return await this.bounded(work, this.limits.hookTimeout, () =>
        agentError("hook", `the hook ${name} didn't answer within ${this.limits.hookTimeout} ms`, {
          hook: name,
          reason: "timeout",
        }),
      );
    } catch (error) {
      if (error === CANCEL || error instanceof RackError) throw error;
      throw agentError("hook", `the hook ${name} failed: ${messageOf(error)}`, { hook: name });
    }
  }

  /** Makes the working state a safe point, and waits for the hooks that keep it. */
  private async checkpoint(): Promise<void> {
    // The last state is kept whatever it holds, or a run that fails for this limit would never end.
    if (!this.stopping) {
      const weight = weigh(this.current.messages) + weigh(this.current.pending ?? []);
      if (weight > this.limits.maxStateBytes) {
        throw limit(`the run's state holds more than ${this.limits.maxStateBytes} bytes`, {
          limit: "maxStateBytes",
          value: this.limits.maxStateBytes,
        });
      }
    }
    this.current.revision = (this.current.revision ?? 0) + 1;
    this.saved = this.copy();
    const saved = this.saved;
    const own = this.definition.hooks?.onCheckpoint;
    if (own !== undefined) await this.hook("onCheckpoint", () => own(saved));
    const observer = this.options.onCheckpoint;
    if (observer !== undefined) await this.hook("onCheckpoint", () => observer(saved));
  }

  /** Runs `work` after every other piece of work that changes the state, one at a time. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.serial.then(work);
    this.serial = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async resolveTools(): Promise<void> {
    const source = this.definition.tools ?? [];
    let tools: readonly AgentTool[];
    if (typeof source === "function") {
      try {
        tools = await this.bounded(source, this.limits.hookTimeout, () =>
          agentError("tools", `the tools didn't come within ${this.limits.hookTimeout} ms`, {
            reason: "timeout",
          }),
        );
      } catch (error) {
        if (error === CANCEL || error instanceof RackError) throw error;
        throw agentError("tools", `the tools failed: ${messageOf(error)}`);
      }
    } else tools = source;
    const byName = new Map<string, AgentTool>();
    const timeouts = new Map<string, number>();
    for (const tool of tools) {
      if (!isRecord(tool) || typeof tool.name !== "string" || !TOOL_NAME.test(tool.name)) {
        throw invalid(`a tool's name is 1 to 64 letters, digits, "_", and "-"`, {
          name: isRecord(tool) ? tool.name : undefined,
        });
      }
      if (typeof tool.run !== "function") throw invalid(`the tool ${tool.name} has no run`, {});
      if (byName.has(tool.name))
        throw invalid(`two tools are named ${tool.name}`, { name: tool.name });
      const owner = { tool: tool.name };
      timeouts.set(
        tool.name,
        checkTimeout("timeout", tool.timeout, this.limits.toolTimeout, owner),
      );
      byName.set(tool.name, tool);
    }
    this.tools = byName;
    this.toolTimeouts = timeouts;
    this.toolsResolved = true;
  }

  private async drive(): Promise<AgentResult> {
    await Promise.resolve();
    try {
      if (this.aborted) throw CANCEL;
      this.emit({ type: "start", run: this.id, step: this.current.steps });
      this.prepare(this);
      await this.checkpoint();
      for (;;) {
        if (this.aborted) throw CANCEL;
        if (this.current.pending !== undefined && this.current.pending.length > 0) {
          if (!this.toolsResolved) await this.resolveTools();
          const settled = await this.settleCalls();
          if (!settled) return await this.stop("paused");
          continue;
        }
        if (this.pausing) return await this.stop("paused");
        const last = this.current.messages.at(-1);
        if (last?.role === "assistant" && this.current.stopReason !== "pause") {
          // A state whose model has ended its turn: a resume goes on from its stop.
          this.response ??= {
            choices: [{ content: last.content, stopReason: this.current.stopReason ?? "end" }],
          };
          if (await this.beforeStop()) continue;
          return await this.stop("done");
        }
        if (!(await this.step())) return await this.stop("done");
      }
    } catch (error) {
      if (error === CANCEL) return this.stop(this.cancelled ? "cancelled" : "paused", true);
      if (error === PAUSE) return this.stop("paused", true);
      return this.fail(error);
    }
  }

  /** Calls the model once; reports whether the loop goes on, or the run is done. */
  private async step(): Promise<boolean> {
    if (this.current.steps >= this.limits.maxSteps) {
      throw limit(`the run made ${this.limits.maxSteps} model calls in its turn`, {
        limit: "maxSteps",
        value: this.limits.maxSteps,
      });
    }
    await this.resolveTools();
    const tools: ChatTool[] = [...this.tools.values()].map((tool) => {
      const written: ChatTool = {
        type: "function",
        name: tool.name,
        parameters: parametersOf(tool),
      };
      if (tool.description !== undefined) written.description = tool.description;
      return written;
    });
    const system = this.definition.system;
    let request: ChatRequest = {
      ...(this.definition.request ?? {}),
      messages: [...this.current.messages],
      stream: this.streams(),
    };
    if (system !== undefined)
      request.system = typeof system === "string" ? text(system) : [...system];
    if (tools.length > 0) request.tools = tools;
    const before = this.definition.hooks?.beforeModel;
    if (before !== undefined) {
      const context = this.context();
      const replaced = await this.hook("beforeModel", () => before(request, context));
      if (replaced !== undefined)
        request = check(ChatRequestSchema, replaced, "the request of beforeModel");
    }
    let response = await this.callWithRetries(request);
    const after = this.definition.hooks?.afterModel;
    if (after !== undefined) {
      const context = this.context();
      const replaced = await this.hook("afterModel", () => after(response, context));
      if (replaced !== undefined)
        response = check(ChatResponseSchema, replaced, "the answer of afterModel");
    }
    const choice = response.choices[0];
    if (choice === undefined) throw invalid("the model's answer has no choice", {});
    this.response = response;
    this.current.steps++;
    addUsage(this.current.usage, response.usage);
    const content = [...choice.content];
    const calls: AgentPendingCall[] = [];
    for (const [index, part] of content.entries()) {
      if (part.type !== "tool_call") continue;
      const call: AgentPendingCall = {
        id: part.id,
        name: part.name,
        input: part.input,
        status: "waiting",
      };
      if (part.freeform === true || parseInput(part.input) === undefined) {
        // Input that isn't the JSON text of an object would make the conversation fail for
        // APIs that take objects, such as Anthropic's, so it is kept as {} and quoted.
        const { freeform: _, ...rest } = part;
        content[index] = { ...rest, input: "{}" };
        call.input = "{}";
        call.status = "done";
        call.result = errorResult(
          `the input of the call isn't the JSON text of an object: ${part.input.slice(0, QUOTED)}`,
        );
      }
      if (choice.stopReason === "max_tokens") {
        call.status = "done";
        call.result = errorResult(
          "the model's answer was cut at maxOutputTokens before the call was complete; it didn't run",
        );
      }
      calls.push(call);
    }
    const message: ChatMessage = { role: "assistant", content };
    this.current.messages.push(message);
    this.emit({ type: "message", step: this.current.steps, message });
    if (calls.length > 0) {
      this.current.pending = calls;
      if (choice.stopReason !== undefined) this.current.stopReason = choice.stopReason;
      await this.checkpoint();
      return true;
    }
    if (choice.stopReason !== undefined) this.current.stopReason = choice.stopReason;
    else delete this.current.stopReason;
    await this.checkpoint();
    if (choice.stopReason === "pause") return true;
    if (
      choice.stopReason === undefined ||
      choice.stopReason === "end" ||
      choice.stopReason === "stop_sequence"
    ) {
      return this.beforeStop();
    }
    return false;
  }

  private streams(): boolean {
    return this.definition.stream !== false && typeof this.definition.model.stream === "function";
  }

  /** Asks `beforeStop` whether the run goes on; reports whether it does. */
  private async beforeStop(): Promise<boolean> {
    const hook = this.definition.hooks?.beforeStop;
    if (hook === undefined || this.response === undefined) return false;
    const response = this.response;
    const context = this.context();
    const answer = await this.hook("beforeStop", () => hook(response, context));
    if (answer === undefined) return false;
    if (!isRecord(answer) || !("continue" in answer)) {
      throw invalid("beforeStop answers nothing or { continue }", {});
    }
    if (this.current.continues >= this.limits.maxContinues) {
      throw limit(`beforeStop went on ${this.limits.maxContinues} times in the turn`, {
        limit: "maxContinues",
        value: this.limits.maxContinues,
      });
    }
    const content =
      typeof answer.continue === "string" ? text(answer.continue) : [...answer.continue];
    const message: ChatMessage = { role: "user", content };
    check(AgentInputSchema, content, "the continue of beforeStop");
    delete this.current.stopReason;
    this.current.messages.push(message);
    this.current.continues++;
    this.emit({ type: "message", step: this.current.steps, message });
    await this.checkpoint();
    return true;
  }

  private async callWithRetries(request: ChatRequest): Promise<ChatResponse> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.callModel(request);
      } catch (error) {
        if (error === CANCEL) throw error;
        const delay = this.limits.retries[attempt];
        if (!isTransient(error) || delay === undefined) throw error;
        const data = errorData(error);
        this.emit({
          type: "retry",
          step: this.current.steps,
          attempt: attempt + 1,
          error: { code: data.code, message: data.message },
        });
        await this.sleep(delay);
      }
    }
  }

  /** Waits before a retry: a cancel ends it at once, and a pause stops at the last safe point. */
  private async sleep(ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wake: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const check = () => {
          if (this.aborted) reject(CANCEL);
          else if (this.pausing) reject(PAUSE);
        };
        check();
        // A timer drops a delay's fraction: the wait is its value rounded up, never less.
        timer = setTimeout(resolve, Math.ceil(ms));
        wake = check;
        this.wakers.add(wake);
      });
    } finally {
      clearTimeout(timer);
      if (wake !== undefined) this.wakers.delete(wake);
    }
  }

  private async callModel(request: ChatRequest): Promise<ChatResponse> {
    const controller = new AbortController();
    const timeout = this.limits.modelTimeout;
    const onAbort = () => controller.abort(CANCEL);
    this.abort.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await this.bounded(
        () => this.answer(request, controller.signal),
        timeout,
        () => {
          controller.abort();
          return agentError("model", `the model didn't answer within ${timeout} ms`, {
            reason: "timeout",
          });
        },
      );
      check(ChatResponseSchema, response, "the model's answer");
      if (response.error !== undefined) throw aiError(response.error);
      return response;
    } catch (error) {
      if (error === CANCEL || this.aborted) throw CANCEL;
      if (error instanceof RackError) throw error;
      throw agentError("model", `the model failed: ${messageOf(error)}`);
    } finally {
      this.abort.signal.removeEventListener("abort", onAbort);
    }
  }

  private async answer(request: ChatRequest, signal: AbortSignal): Promise<ChatResponse> {
    const model = this.definition.model;
    if (!this.streams() || model.stream === undefined) return model.complete(request, { signal });
    const source = await model.stream(request, { signal });
    const collector = collectChat({ maxBytes: this.limits.maxStateBytes });
    for await (const event of source) {
      collector.push(event);
      this.emit({ type: "model", step: this.current.steps, event });
      if (this.aborted) throw CANCEL;
    }
    try {
      return collector.result();
    } catch (error) {
      if (error instanceof RackError && error.code === "AI_INVALID") {
        throw agentError("model", "the model's stream ended before its end", { reason: "cut" });
      }
      throw error;
    }
  }

  /**
   * Gates and runs the calls of the last answer.
   *
   * @returns Whether every call has its result, and the results were added; `false` when the run
   *   pauses.
   */
  private async settleCalls(): Promise<boolean> {
    const pending = this.current.pending as AgentPendingCall[];
    let gated = false;
    // No call runs between settlements, so a call that is running here was interrupted.
    for (const call of pending) {
      if (call.status !== "running") continue;
      gated = true;
      if (this.tools.get(call.name)?.rerun === true) {
        call.status = "waiting";
        call.approved = true;
      } else {
        call.status = "done";
        call.result = errorResult("the call was interrupted; it may or may not have taken effect");
      }
    }
    for (const call of pending) {
      if (call.status !== "waiting" || call.approved === true) continue;
      gated = true;
      await this.gate(call);
    }
    if (gated) await this.checkpoint();
    if (this.aborted) throw CANCEL;
    if (!this.pausing) {
      await this.runCalls(
        pending.filter((call) => call.status === "waiting" && call.approved === true),
      );
    }
    if (pending.every((call) => call.status === "done")) {
      const message: ChatMessage = {
        role: "user",
        content: pending.map((call) => {
          const result = call.result ?? errorResult("the call has no result");
          const part: ChatPart = { type: "tool_result", id: call.id, content: result.content };
          if (result.error === true) part.error = true;
          return part;
        }),
      };
      this.current.messages.push(message);
      delete this.current.pending;
      this.emit({ type: "message", step: this.current.steps, message });
      await this.checkpoint();
      return true;
    }
    // Beside a call that a hold kept from running, one that waits for an approval doesn't pause
    // the run yet: its host goes on with it, and the call runs first.
    const open = pending.filter((call) => call.status !== "done");
    if (open.every((call) => call.status === "approval"))
      this.pauseReason ??= open[0]?.reason ?? "a call waits for an approval";
    return false;
  }

  private toolContext(call: AgentPendingCall, signal: AbortSignal): AgentToolContext {
    return {
      signal,
      call: { id: call.id, name: call.name },
      run: { id: this.id, step: this.current.steps },
    };
  }

  /** Puts one call through `beforeTool` and its tool's `approval`. */
  private async gate(call: AgentPendingCall): Promise<void> {
    const tool = this.tools.get(call.name);
    if (tool === undefined) {
      call.status = "done";
      call.result = errorResult(`there is no tool named ${call.name}`);
      return;
    }
    const before = this.definition.hooks?.beforeTool;
    let answer: AgentToolAnswer | undefined;
    if (before !== undefined) {
      const context = this.context();
      const asked: AgentCall = { id: call.id, name: call.name, input: call.input };
      answer = checkAnswer(
        await this.hook("beforeTool", () => before(asked, context)),
        "beforeTool's answer",
      );
    }
    if (answer !== undefined) {
      this.apply(call, answer);
      return;
    }
    let needs = false;
    if (typeof tool.approval === "function") {
      const decide = tool.approval;
      const input = parseInput(call.input) ?? {};
      const context = this.toolContext(call, this.abort.signal);
      try {
        needs = await this.bounded(
          () => decide(input, context),
          this.limits.hookTimeout,
          () => new Error(`it didn't answer within ${this.limits.hookTimeout} ms`),
        );
      } catch (error) {
        if (error === CANCEL) throw error;
        call.status = "done";
        call.result = errorResult(`the approval of ${call.name} failed: ${messageOf(error)}`);
        return;
      }
    } else needs = tool.approval === true;
    if (needs) {
      call.status = "approval";
      call.reason = `${call.name} waits for an approval`;
    } else call.approved = true;
  }

  /** Applies an answer of `beforeTool`, or of an approval, to a call. */
  apply(call: AgentPendingCall, answer: AgentToolAnswer): void {
    if (answer === "allow") {
      call.status = "waiting";
      call.approved = true;
      delete call.reason;
    } else if ("deny" in answer) {
      call.status = "done";
      call.result = errorResult(answer.deny);
      delete call.reason;
    } else if ("input" in answer) {
      if (!isJson(answer.input))
        throw invalid("the input of an answer isn't JSON", { call: call.id });
      call.status = "waiting";
      call.approved = true;
      call.runInput = JSON.stringify(answer.input);
      delete call.reason;
    } else if ("result" in answer) {
      call.status = "done";
      call.result = resultOf(answer.result, this.limits.maxToolOutput);
      delete call.reason;
    } else {
      call.status = "approval";
      call.reason = answer.pause;
    }
  }

  /** Runs approved calls, at most `maxParallelTools` at a time, with a safe point as they start. */
  private async runCalls(calls: AgentPendingCall[]): Promise<void> {
    const queue = [...calls];
    const running = new Set<Promise<void>>();
    const controllers = new Set<AbortController>();
    let failure: unknown;
    const stopAll = () => {
      for (const controller of controllers) controller.abort(CANCEL);
    };
    this.abort.signal.addEventListener("abort", stopAll);
    try {
      for (;;) {
        if (failure === undefined && !this.aborted && !this.pausing) {
          const starting: AgentPendingCall[] = [];
          while (
            queue.length > 0 &&
            running.size + starting.length < this.limits.maxParallelTools
          ) {
            if (this.current.toolCalls >= this.limits.maxToolCalls) {
              failure = limit(`the run ran ${this.limits.maxToolCalls} calls in its turn`, {
                limit: "maxToolCalls",
                value: this.limits.maxToolCalls,
              });
              break;
            }
            const call = queue.shift() as AgentPendingCall;
            call.status = "running";
            this.current.toolCalls++;
            starting.push(call);
          }
          if (starting.length > 0) {
            try {
              // One safe point covers the calls that start together, before any of them runs.
              await this.exclusive(() => this.checkpoint());
            } catch (error) {
              failure = error;
            }
            for (const call of starting) {
              if (failure !== undefined) break;
              const controller = new AbortController();
              controllers.add(controller);
              const work: Promise<void> = this.runCall(call, controller)
                .catch((error: unknown) => {
                  failure ??= error;
                  stopAll();
                })
                .finally(() => {
                  running.delete(work);
                  controllers.delete(controller);
                });
              running.add(work);
            }
          }
        }
        if (running.size === 0) break;
        await Promise.race(running);
      }
    } finally {
      this.abort.signal.removeEventListener("abort", stopAll);
    }
    if (failure !== undefined) throw failure;
    if (this.aborted) throw CANCEL;
  }

  /** Runs one call to its result, then takes it through `afterTool` and a safe point. */
  private async runCall(call: AgentPendingCall, controller: AbortController): Promise<void> {
    const tool = this.tools.get(call.name);
    const started = Date.now();
    const asked: AgentCall = { id: call.id, name: call.name, input: call.input };
    this.emit({ type: "tool_start", step: this.current.steps, call: asked });
    let result: AgentResultParts;
    if (tool === undefined) result = errorResult(`there is no tool named ${call.name}`);
    else result = await this.execute(tool, call, controller);
    if (controller.signal.aborted && controller.signal.reason === CANCEL) {
      // A call that a cancel, or another call's failure, stopped stays running: it was interrupted.
      return;
    }
    await this.exclusive(async () => {
      const after = this.definition.hooks?.afterTool;
      if (after !== undefined) {
        const context = this.context();
        const changed = await this.hook("afterTool", () => after(asked, result, context));
        if (changed !== undefined) {
          if (!isRecord(changed) || !Array.isArray(changed.content)) {
            throw invalid("afterTool answers nothing or { content, error? }", {});
          }
          result = changed;
        }
      }
      call.status = "done";
      call.result = result;
      this.emit({
        type: "tool_end",
        step: this.current.steps,
        call: asked,
        result,
        ms: Date.now() - started,
      });
      await this.checkpoint();
    });
  }

  private async execute(
    tool: AgentTool,
    call: AgentPendingCall,
    controller: AbortController,
  ): Promise<AgentResultParts> {
    const input = parseInput(call.runInput ?? call.input);
    if (input === undefined)
      return errorResult("the input of the call isn't the JSON text of an object");
    let value: unknown = input;
    if (tool.input !== undefined) {
      const checked = await tool.input["~standard"].validate(input);
      if (checked.issues !== undefined) {
        return errorResult(
          `the input doesn't fit the tool's schema: ${formatIssues(checked.issues)}`,
        );
      }
      value = checked.value;
    }
    // The timeout as the run checked it, which a later change to the tool doesn't reach.
    const timeout = this.toolTimeouts.get(tool.name) ?? this.limits.toolTimeout;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const output = await Promise.race([
        Promise.resolve().then(() => tool.run(value, this.toolContext(call, controller.signal))),
        new Promise<never>((_, reject) => {
          // A timer drops a delay's fraction: the wait is its value rounded up, never less.
          timer = setTimeout(() => {
            const late = new Error(`the call didn't end within ${timeout} ms`);
            reject(late);
            controller.abort(late);
          }, Math.ceil(timeout));
        }),
        new Promise<never>((_, reject) => {
          if (controller.signal.aborted) reject(controller.signal.reason);
          controller.signal.addEventListener("abort", () => reject(controller.signal.reason), {
            once: true,
          });
        }),
      ]);
      return resultOf(output, this.limits.maxToolOutput);
    } catch (error) {
      if (error === CANCEL) return errorResult("the call was stopped");
      return errorResult(messageOf(error));
    } finally {
      clearTimeout(timer);
    }
  }

  private result(status: AgentStatus, error?: AgentError): AgentResult {
    const result: AgentResult = { status, state: this.saved, usage: { ...this.saved.usage } };
    if (this.response !== undefined) {
      result.response = this.response;
      const content = textOf(this.response);
      if (content !== undefined) result.text = content;
    }
    if (this.saved.stopReason !== undefined) result.stopReason = this.saved.stopReason;
    const pending = this.saved.pending?.filter((call) => call.status === "approval");
    if (status === "paused" && pending !== undefined && pending.length > 0)
      result.pending = pending;
    if (error !== undefined) result.error = error;
    return result;
  }

  /**
   * Stops the run with a status.
   *
   * @param fromSaved Whether to stop at the last safe point, discarding the work since.
   */
  private async stop(status: AgentStatus, fromSaved = false): Promise<AgentResult> {
    if (fromSaved) this.current = savedCopy(this.saved);
    let how = this.ending(status);
    let error = await this.writeEnding(how);
    // What its caller asks while the last state is written still holds, so it's written again: a
    // cancel of a run that pauses, or a pause of one that its host holds.
    for (let next = this.ending(status); next !== how; next = this.ending(status)) {
      how = next;
      error = await this.writeEnding(how);
    }
    const { pause, pending } = this.current;
    if (pause !== undefined) {
      const waiting = pending?.filter((call) => call.status === "approval") ?? [];
      this.emit({ type: "pause", reason: pause.reason, pending: waiting });
    }
    return this.end(this.current.status, error);
  }

  /** How a run that stops with a status ends: as its caller asks, before what its host does. */
  private ending(status: AgentStatus): AgentStatus | "held" {
    if (status !== "paused") return status;
    if (this.cancelled) return "cancelled";
    return this.pauseReason === undefined && this.holdReason !== undefined ? "held" : "paused";
  }

  /** Writes the state that a run ends with. */
  private writeEnding(how: AgentStatus | "held"): Promise<AgentError | undefined> {
    delete this.current.pause;
    delete this.current.held;
    this.current.status = how === "held" ? "paused" : how;
    if (this.current.status === "paused")
      this.current.pause = { reason: this.pauseReason ?? this.holdReason ?? "paused" };
    if (how === "held") this.current.held = true;
    return this.checkpointFinal();
  }

  /** Writes the last state, which nothing aborts, and gives the error when that fails. */
  private async checkpointFinal(): Promise<AgentError | undefined> {
    this.stopping = true;
    this.aborted = false;
    try {
      await this.checkpoint();
      return undefined;
    } catch (failure) {
      return errorData(failure);
    }
  }

  private async fail(failure: unknown): Promise<AgentResult> {
    const error = errorData(failure);
    this.current = savedCopy(this.saved);
    this.current.status = "failed";
    this.current.error = error;
    return this.end("failed", (await this.checkpointFinal()) ?? error);
  }

  private end(status: AgentStatus, error?: AgentError): AgentResult {
    const event: AgentEvent = { type: "end", status };
    if (this.saved.stopReason !== undefined) event.stopReason = this.saved.stopReason;
    if (error !== undefined) event.error = { code: error.code, message: error.message };
    this.emit(event);
    this.finished = true;
    this.queue?.close();
    return this.result(status, error);
  }
}

/** A working copy of a saved state: calls under way when it was saved stay `running` in it. */
function savedCopy(saved: AgentState): AgentState {
  const copy: AgentState = { ...saved, messages: [...saved.messages], usage: { ...saved.usage } };
  if (saved.pending !== undefined) copy.pending = saved.pending.map((call) => ({ ...call }));
  return copy;
}

/** The state of a run that hasn't begun. */
export function fresh(id: string): AgentState {
  return {
    version: 1,
    id,
    status: "running",
    messages: [],
    steps: 0,
    toolCalls: 0,
    continues: 0,
    usage: {},
  };
}

/**
 * Makes an agent from a definition: a model, a system prompt, tools, hooks, and limits.
 *
 * It checks the limits when it is called, and keeps its own copy of them as it checked them,
 * which every run that it starts or resumes uses: a later change to the definition's limits
 * reaches no run. A limit left out, `undefined`, or `null` takes its default.
 *
 * @param definition The definition.
 * @returns The agent, whose `run()` starts a run and whose `resume()` goes on from a state.
 * @throws RackError `AI_INVALID` for a definition without a model, and for a limit out of its
 *   range, `NaN`, `Infinity`, and a string included, whose message names the limit, its range,
 *   and the value, and whose `data` holds the value.
 * @decision .agents/decisions/261128_071210-ai-agent-loop.md#what-it-is
 * @decision .agents/decisions/261210_222347-long-timeouts.md#timeouts-and-limits-of-rackuai
 */
export function agent(definition: AgentDefinition): Agent {
  if (
    !isRecord(definition) ||
    !isRecord(definition.model) ||
    typeof definition.model.complete !== "function"
  ) {
    throw invalid("an agent's definition has a model with complete()", {});
  }
  const limits = limitsOf(definition.limits);
  return {
    definition,
    run(input, options = {}) {
      const messages = inputMessages(input);
      const id = options.id ?? crypto.randomUUID();
      return new Run(
        definition,
        limits,
        fresh(id),
        (run) => {
          for (const message of messages) run.working.messages.push(message);
        },
        options,
      );
    },
    resume(state, options = {}) {
      const checked = structuredClone(check(AgentStateSchema, state, "the agent's state"));
      const pending = checked.pending ?? [];
      const answers = options.answers ?? {};
      for (const id of Object.keys(answers)) {
        const call = pending.find((item) => item.id === id);
        if (call === undefined || call.status !== "approval") {
          throw invalid(`${id} isn't a call that waits for an approval`, { call: id });
        }
        const answer = checkAnswer(answers[id], `the answer to ${id}`);
        if (answer === undefined || (isRecord(answer) && "pause" in answer)) {
          throw invalid(`the answer to ${id} is "allow", { deny }, { input }, or { result }`, {
            call: id,
          });
        }
      }
      if (checked.status === "done" && options.input === undefined) {
        throw invalid("a run that is done goes on only with new input", { run: checked.id });
      }
      const messages = options.input === undefined ? undefined : inputMessages(options.input);
      // A run that was cancelled, or that failed, waits for no approval: new input goes on without.
      if (
        messages !== undefined &&
        checked.status !== "cancelled" &&
        checked.status !== "failed" &&
        pending.some((call) => call.status === "approval" && answers[call.id] === undefined)
      ) {
        throw invalid("a run whose calls wait for an approval takes no input", { run: checked.id });
      }
      checked.status = "running";
      delete checked.pause;
      delete checked.held;
      delete checked.error;
      // A model that stopped so asked for its turn to go on, which a resume does.
      if (checked.stopReason !== "pause") delete checked.stopReason;
      const { answers: _, input: __, ...runOptions } = options as AgentResumeOptions;
      return new Run(
        definition,
        limits,
        checked,
        (run) => {
          const working = run.working;
          for (const call of working.pending ?? []) {
            const answer = answers[call.id];
            if (answer !== undefined) run.apply(call, answer as AgentToolAnswer);
          }
          if (messages !== undefined) {
            const open = working.pending?.filter((call) => call.status !== "done") ?? [];
            for (const call of open) {
              call.status = "done";
              call.result = errorResult(
                "the call didn't run before the run went on with new input",
              );
            }
            if (working.pending !== undefined && working.pending.length > 0) {
              working.messages.push({
                role: "user",
                content: working.pending.map((call) => {
                  const result = call.result as AgentResultParts;
                  const part: ChatPart = {
                    type: "tool_result",
                    id: call.id,
                    content: result.content,
                  };
                  if (result.error === true) part.error = true;
                  return part;
                }),
              });
            }
            delete working.pending;
            for (const message of messages) working.messages.push(message);
            working.steps = 0;
            working.toolCalls = 0;
            working.continues = 0;
          }
        },
        runOptions,
      );
    },
  };
}
