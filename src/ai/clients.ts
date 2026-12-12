/**
 * Clients of the AI connectors: each holds a vendor's setting for its caller, in the caller's
 * Worker, and passes it with every call through a port of the AI device, or of any provider of
 * the connector. `use()` replaces the setting, so that the caller switches its vendor, or its key,
 * from the next request on.
 *
 * @decision .agents/decisions/261203_231022-ai-vendors.md#clients-the-settings-that-a-caller-holds
 * @decision .agents/decisions/261210_222347-long-timeouts.md#timeouts-and-limits-of-rackuai
 */
import type { ChatModel } from "./agent/form.ts";
import type { ChatRequest, ChatResponse, ChatStreamEvent } from "./chat/form.ts";
import { checkTimeout, mergeInto } from "./common.ts";
import { unpackStream } from "./container.ts";
import type { DecisionRequest, DecisionResponse } from "./decision/form.ts";
import type { GenerationRequest, GenerationTask } from "./generation/form.ts";
import { type AiVendor, checkVendor } from "./vendors.ts";

/** Options of a call through a port, as a port's client takes them. */
interface PortCallOptions {
  timeout?: number;
  signal?: AbortSignal;
}

/** Options of a client's call. */
export interface AiCallOptions {
  /** Cancels the call, and the vendor's request with it. */
  signal?: AbortSignal;
  /**
   * The call's timeout, in milliseconds from 1 to 2 147 483 647: the client's, by default, or for
   * `undefined` or `null`. The client checks it before the port gets the call, and the call rejects
   * with `AI_INVALID` for another value.
   */
  timeout?: number;
  /** Headers that this request adds, over the setting's. */
  headers?: Record<string, string>;
  /** Fields that this request merges into its body, over the setting's. */
  body?: Record<string, unknown>;
}

/** Options of a client. */
export interface AiClientOptions {
  /**
   * The timeout of each call, in milliseconds from 1 to 2 147 483 647: 600 000 by default for chat
   * and generation, and 30 000 for decisions, also for `undefined` or `null`.
   */
  timeout?: number;
}

/** A port of `ai-chat/v1`, as `ctx.ports.<need>` gives it. */
export interface ChatPort {
  complete(
    input: { vendor: AiVendor; request: ChatRequest },
    options?: PortCallOptions,
  ): Promise<ChatResponse>;
  stream(
    input: { vendor: AiVendor; request: ChatRequest },
    options?: PortCallOptions,
  ): Promise<ReadableStream<Uint8Array>>;
}

/** A port of `ai-generation/v1`, as `ctx.ports.<need>` gives it. */
export interface GenerationPort {
  start(
    input: { vendor: AiVendor; request: GenerationRequest },
    options?: PortCallOptions,
  ): Promise<GenerationTask>;
  get(
    input: { vendor: AiVendor; task: GenerationTask },
    options?: PortCallOptions,
  ): Promise<GenerationTask>;
  cancel(
    input: { vendor: AiVendor; task: GenerationTask },
    options?: PortCallOptions,
  ): Promise<GenerationTask>;
}

/** A port of `ai-decision/v1`, as `ctx.ports.<need>` gives it. */
export interface DecisionPort {
  decide(
    input: { vendor: AiVendor; request: DecisionRequest },
    options?: PortCallOptions,
  ): Promise<DecisionResponse>;
}

/** A client of `ai-chat/v1`, which is also a model for an agent. */
export interface ChatClient extends ChatModel {
  /** Answers a request whole. */
  complete(request: ChatRequest, options?: AiCallOptions): Promise<ChatResponse>;
  /** Answers a request as the events of the chat form. */
  stream(request: ChatRequest, options?: AiCallOptions): Promise<ReadableStream<ChatStreamEvent>>;
  /** Replaces the setting, from the next request on. */
  use(vendor: AiVendor): void;
}

/** A client of `ai-generation/v1`. */
export interface GenerationClient {
  /** Starts a task. */
  start(request: GenerationRequest, options?: AiCallOptions): Promise<GenerationTask>;
  /** Asks for a task's state now. */
  get(task: GenerationTask, options?: AiCallOptions): Promise<GenerationTask>;
  /** Cancels a task that hasn't ended. */
  cancel(task: GenerationTask, options?: AiCallOptions): Promise<GenerationTask>;
  /** Replaces the setting, from the next request on. */
  use(vendor: AiVendor): void;
}

/** A client of `ai-decision/v1`. */
export interface DecisionClient {
  /** Answers a decision request. */
  decide(request: DecisionRequest, options?: AiCallOptions): Promise<DecisionResponse>;
  /** Replaces the setting, from the next request on. */
  use(vendor: AiVendor): void;
}

/** A client's timeout, checked. */
function timeoutOf(options: AiClientOptions, fallback: number): number {
  return checkTimeout("timeout", options.timeout, fallback);
}

type Kind = Parameters<typeof checkVendor>[1];

/**
 * The setting that a call sends: the client's, with the call's headers over its headers and the
 * call's fields merged over its body, checked.
 */
function settingFor(setting: AiVendor, options: AiCallOptions, kind: Kind): AiVendor {
  if (options.headers === undefined && options.body === undefined) return setting;
  const result: AiVendor = { ...setting };
  if (options.headers !== undefined) result.headers = { ...setting.headers, ...options.headers };
  if (options.body !== undefined) {
    const body: Record<string, unknown> = {};
    if (setting.body !== undefined) mergeInto(body, setting.body);
    mergeInto(body, options.body);
    result.body = body;
  }
  return checkVendor(result, kind);
}

/** The options of a call through the port, with the call's timeout checked as the client's is. */
function callOptionsOf(options: AiCallOptions, timeout: number): PortCallOptions {
  const result: PortCallOptions = { timeout: checkTimeout("timeout", options.timeout, timeout) };
  if (options.signal !== undefined) result.signal = options.signal;
  return result;
}

/**
 * Makes a client of `ai-chat/v1` that holds a vendor's setting, and passes it with every call.
 * The client is a `ChatModel`, which an agent takes as its model.
 *
 * @param port The port, such as `ctx.ports.ai` for a need of `ai-chat/v1`.
 * @param vendor The setting, whose API is a chat API.
 * @param options `timeout`, of each call: 600 000 ms by default.
 * @returns The client.
 * @throws RackError `AI_INVALID` for a setting that doesn't fit, here and in `use()`, and for a
 *   `timeout` that isn't a number of milliseconds from 1 to 2 147 483 647. A call rejects with
 *   `AI_INVALID`, before the port gets it, for such a `timeout` of its own, or for `headers` and
 *   `body` that make a setting that doesn't fit; otherwise its calls fail as the port's calls do,
 *   such as with `AI_VENDOR` for the vendor's error.
 */
export function chatClient(
  port: ChatPort,
  vendor: AiVendor,
  options: AiClientOptions = {},
): ChatClient {
  let setting = checkVendor(vendor, "chat");
  const timeout = timeoutOf(options, 600_000);
  return {
    // Each call is async, so a check of its options rejects the promise that it returns.
    complete: async (request, call = {}) =>
      port.complete(
        { vendor: settingFor(setting, call, "chat"), request },
        callOptionsOf(call, timeout),
      ),
    stream: async (request, call = {}) => {
      const bytes = await port.stream(
        { vendor: settingFor(setting, call, "chat"), request },
        callOptionsOf(call, timeout),
      );
      return bytes.pipeThrough(unpackStream("chat.event")).pipeThrough(
        new TransformStream<{ value: unknown }, ChatStreamEvent>({
          transform: (frame, controller) => controller.enqueue(frame.value as ChatStreamEvent),
        }),
      );
    },
    use: (next) => {
      setting = checkVendor(next, "chat");
    },
  };
}

/**
 * Makes a client of `ai-generation/v1` that holds a vendor's setting, and passes it with every
 * call.
 *
 * @param port The port, such as `ctx.ports.images` for a need of `ai-generation/v1`.
 * @param vendor The setting, whose API is a generation API.
 * @param options `timeout`, of each call: 600 000 ms by default.
 * @returns The client.
 * @throws RackError `AI_INVALID` for a setting that doesn't fit, here and in `use()`, and for a
 *   `timeout` that isn't a number of milliseconds from 1 to 2 147 483 647. A call rejects with
 *   `AI_INVALID`, before the port gets it, for such a `timeout` of its own, or for `headers` and
 *   `body` that make a setting that doesn't fit.
 */
export function generationClient(
  port: GenerationPort,
  vendor: AiVendor,
  options: AiClientOptions = {},
): GenerationClient {
  let setting = checkVendor(vendor, "generation");
  const timeout = timeoutOf(options, 600_000);
  return {
    // Each call is async, so a check of its options rejects the promise that it returns.
    start: async (request, call = {}) =>
      port.start(
        { vendor: settingFor(setting, call, "generation"), request },
        callOptionsOf(call, timeout),
      ),
    get: async (task, call = {}) =>
      port.get(
        { vendor: settingFor(setting, call, "generation"), task },
        callOptionsOf(call, timeout),
      ),
    cancel: async (task, call = {}) =>
      port.cancel(
        { vendor: settingFor(setting, call, "generation"), task },
        callOptionsOf(call, timeout),
      ),
    use: (next) => {
      setting = checkVendor(next, "generation");
    },
  };
}

/**
 * Makes a client of `ai-decision/v1` that holds a vendor's setting, and passes it with every
 * call.
 *
 * @param port The port, such as `ctx.ports.decide` for a need of `ai-decision/v1`.
 * @param vendor The setting, whose API is a decision API.
 * @param options `timeout`, of each call: 30 000 ms by default.
 * @returns The client.
 * @throws RackError `AI_INVALID` for a setting that doesn't fit, here and in `use()`, and for a
 *   `timeout` that isn't a number of milliseconds from 1 to 2 147 483 647. A call rejects with
 *   `AI_INVALID`, before the port gets it, for such a `timeout` of its own, or for `headers` and
 *   `body` that make a setting that doesn't fit.
 */
export function decisionClient(
  port: DecisionPort,
  vendor: AiVendor,
  options: AiClientOptions = {},
): DecisionClient {
  let setting = checkVendor(vendor, "decision");
  const timeout = timeoutOf(options, 30_000);
  return {
    // Each call is async, so a check of its options rejects the promise that it returns.
    decide: async (request, call = {}) =>
      port.decide(
        { vendor: settingFor(setting, call, "decision"), request },
        callOptionsOf(call, timeout),
      ),
    use: (next) => {
      setting = checkVendor(next, "decision");
    },
  };
}
