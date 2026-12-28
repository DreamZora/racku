/**
 * Vendors of `racku/ai`: the setting that names a vendor, its URL, its key, and what each of its
 * requests adds, and the request functions that send the forms to it and read its answers.
 *
 * @decision .agents/decisions/261203_231022-ai-vendors.md
 * @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#errors-inside-answers
 */
import * as v from "valibot";
import { RackError } from "../errors.ts";
import {
  CHAT_APIS,
  type ChatApi,
  type ChatRequest,
  type ChatResponse,
  type ChatStreamEvent,
} from "./chat/form.ts";
import { chatHttp, readChatResponse, readChatStream, writeChatRequest } from "./chat/index.ts";
import {
  aiError,
  check,
  checkTimeout,
  define,
  type Extensions,
  type Fallback,
  invalid,
  isRecord,
  JsonObjectSchema,
  mergeInto,
  table,
  type Unmapped,
} from "./common.ts";
import {
  DECISION_APIS,
  type DecisionApi,
  type DecisionRequest,
  type DecisionResponse,
} from "./decision/form.ts";
import { readDecisionResponse, writeDecisionRequest } from "./decision/index.ts";
import { arrange, type Slot } from "./decision/shared.ts";
import { readError } from "./errors.ts";
import {
  GENERATION_APIS,
  type GenerationApi,
  type GenerationRequest,
  type GenerationTask,
} from "./generation/form.ts";
import {
  cancelGeneration,
  continuedTask,
  isTaskAnswer,
  pollGeneration,
  readGenerationTask,
  unreadableField,
  writeGenerationRequest,
} from "./generation/index.ts";
import {
  type AiEndpoint,
  type AiHttpRequest,
  fromResponse,
  HTTP_MAX_BYTES,
  readBody,
  toRequest,
  urlProblem,
} from "./http.ts";
import { SseReader } from "./sse.ts";

/** The id of an API of `racku/ai`: a chat, generation, or decision API. */
export type AiApi = ChatApi | GenerationApi | DecisionApi;

/** The kinds of API, as the connectors split them. */
type Kind = "chat" | "generation" | "decision";

const KINDS: Readonly<Record<string, Kind>> = table({
  ...Object.fromEntries(CHAT_APIS.map((api) => [api, "chat" as const])),
  ...Object.fromEntries(GENERATION_APIS.map((api) => [api, "generation" as const])),
  ...Object.fromEntries(DECISION_APIS.map((api) => [api, "decision" as const])),
});

/**
 * The URL of each API, without its version prefix, as the reference lists it; `google.veo` and
 * `cloudflare.clef` have none, since theirs hold a project, a location, or an account.
 *
 * @decision .agents/decisions/261203_194801-ai-endpoints.md#endpoints
 */
const URLS: Readonly<Record<string, string>> = table({
  "anthropic.messages": "https://api.anthropic.com",
  "openai.chat": "https://api.openai.com",
  "openai.responses": "https://api.openai.com",
  "openai.images": "https://api.openai.com",
  "google.images": "https://generativelanguage.googleapis.com/v1beta",
  "stability.images": "https://api.stability.ai",
  "bfl.flux": "https://api.bfl.ai",
  "xai.images": "https://api.x.ai",
  "ark.images": "https://ark.cn-beijing.volces.com/api",
  "runway.videos": "https://api.dev.runwayml.com",
  "kling.videos": "https://api-singapore.klingai.com",
  "minimax.videos": "https://api.minimax.io",
  "luma.generations": "https://agents.lumalabs.ai",
  "ark.videos": "https://ark.cn-beijing.volces.com/api",
  "alibaba.videos": "https://dashscope-intl.aliyuncs.com/api",
  "xai.videos": "https://api.x.ai",
  "typesafe.systemone": "https://api.typesafe.ai",
  "openai.decisions": "https://api.openai.com",
  "openrouter.decisions": "https://openrouter.ai/api",
  "perplexity.decisions": "https://api.perplexity.ai",
});

/**
 * The header that an API reads its key from, for the APIs that don't read it as
 * `authorization: Bearer <key>`.
 *
 * @decision .agents/decisions/261203_231022-ai-vendors.md#where-the-key-goes
 */
const KEY_HEADERS: Readonly<Record<string, string>> = table({
  "bfl.flux": "x-key",
  "google.images": "x-goog-api-key",
});

/** The versions of Anthropic's API that its writer writes for, the default first. */
const ANTHROPIC_VERSIONS = ["2026-10-21", "2023-06-01"] as const;
type AnthropicVersion = (typeof ANTHROPIC_VERSIONS)[number];

/** The default bound of a request's wait, in milliseconds. */
const TIMEOUT = 600_000;

/** A header's name: an HTTP token. */
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** What a header's value may not hold: line breaks and NUL. */
const HEADER_BREAK = /[\r\n\0]/;

/**
 * The vendor of a request: its API, where its requests go, its key, and what every request to it
 * adds. Callers hold settings, and pass them with each request; the AI device holds none.
 *
 * @decision .agents/decisions/261203_231022-ai-vendors.md#a-vendor-is-one-setting
 */
export interface AiVendor {
  /** The vendor's API, such as `anthropic.messages`: its format, its key's header, its URL. */
  api: AiApi;
  /**
   * The vendor's URL or a gateway's, as an endpoint's; the API's own URL by default, which
   * `google.veo` and `cloudflare.clef` don't have.
   */
  url?: string;
  /** Whether the URL gets the API's version prefix, as an endpoint's: `true` by default. */
  versionPrefix?: boolean;
  /** Whether `url` is the request's whole URL, as an endpoint's: `false` by default. */
  direct?: boolean;
  /** The API key, which goes into the header that the API reads it from. */
  key?: string;
  /** More headers on every request, such as a gateway's own, or `anthropic-version`. */
  headers?: Record<string, string>;
  /** Fields merged into the body of every request, as the API's extensions merge. */
  body?: Record<string, unknown>;
  /** The model of the requests that name none. */
  model?: string;
}

/**
 * The schema of a set of headers: names that are HTTP tokens, and values without line breaks. Its
 * messages never repeat a value, which may be a credential.
 */
const HeadersSchema = v.pipe(
  v.record(v.string(), v.string("Expected a string"), "Expected an object of strings"),
  v.check(
    (headers) =>
      Object.entries(headers).every(
        ([name, value]) => HEADER_NAME.test(name) && !HEADER_BREAK.test(value),
      ),
    "Expected header names that are HTTP tokens, and values without line breaks",
  ),
);

/**
 * The schema of an {@link AiVendor}, such as in a device's configuration or a call's input. Its
 * messages name the field and never hold a value, so no error repeats a key or a header.
 *
 * @decision .agents/decisions/261203_231022-ai-vendors.md#a-vendor-is-one-setting
 */
export const AiVendorSchema: v.GenericSchema<AiVendor> = v.strictObject(
  {
    api: v.custom<AiApi>(
      (value) => typeof value === "string" && Object.hasOwn(KINDS, value),
      "Expected the id of an API of racku/ai",
    ),
    url: v.optional(
      v.pipe(
        v.string("Expected a URL"),
        v.check(
          (url) => urlProblem(url) === undefined,
          (issue) => urlProblem(String(issue.input)) ?? "Expected a URL",
        ),
      ),
    ),
    versionPrefix: v.optional(v.boolean("Expected true or false")),
    direct: v.optional(v.boolean("Expected true or false")),
    key: v.optional(
      v.pipe(v.string("Expected a string"), v.minLength(1, "Expected a key that isn't empty")),
    ),
    headers: v.optional(HeadersSchema),
    body: v.optional(JsonObjectSchema),
    model: v.optional(v.string("Expected a string")),
  },
  "Expected only the fields of a vendor's setting",
);

/**
 * Options of the request functions.
 *
 * @decision .agents/decisions/261203_231022-ai-vendors.md#request-functions
 */
export interface AiSendOptions {
  /** Aborts the request, and a stream; the request then fails with the signal's reason. */
  signal?: AbortSignal;
  /**
   * The most milliseconds that a request waits, from sending it to the end of its answer; for a
   * stream, for the answer's head and then for each chunk: from 1 to 2 147 483 647, 600 000 by
   * default, or for `undefined` or `null`. A fraction of a millisecond waits rounded up.
   */
  timeout?: number;
  /** The most bytes of an answer that a function reads, a stream's aside: 64 MiB by default. */
  maxBytes?: number;
  /** Headers that this request adds, over the setting's. */
  headers?: Record<string, string>;
  /** Fields that this request merges into its body, over the setting's. */
  body?: Record<string, unknown>;
  /** The writer's fallback, for items without an equivalent. */
  fallback?: Fallback;
}

// --- Settings ---------------------------------------------------------------------------------

const KIND_NAMES: Readonly<Record<Kind, string>> = {
  chat: "chat",
  generation: "generation",
  decision: "decisions",
};

/** Checks a setting, and that its API is of the kind. */
function settingOf(vendor: unknown, kind: Kind): AiVendor {
  const setting = check(AiVendorSchema, vendor, "the vendor's setting");
  if (KINDS[setting.api] !== kind) {
    throw invalid(`${setting.api} isn't an API of ${KIND_NAMES[kind]}`, { api: setting.api });
  }
  return setting;
}

/** Checks the options of a request function. */
function optionsOf(options: AiSendOptions): { timeout: number; maxBytes: number } {
  if (typeof options !== "object" || options === null) {
    throw invalid("the options of a request are an object", {});
  }
  // @decision .agents/decisions/261210_222347-long-timeouts.md#timeouts-and-limits-of-rackuai
  const timeout = checkTimeout("timeout", options.timeout, TIMEOUT);
  const maxBytes = options.maxBytes ?? HTTP_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw invalid("maxBytes must be a positive integer", { maxBytes });
  }
  if (options.signal !== undefined && !(options.signal instanceof AbortSignal)) {
    throw invalid("signal is an AbortSignal", {});
  }
  if (options.headers !== undefined) check(HeadersSchema, options.headers, "the request's headers");
  if (options.body !== undefined) check(JsonObjectSchema, options.body, "the request's body");
  if (options.fallback !== undefined && typeof options.fallback !== "function") {
    throw invalid("fallback is a function", {});
  }
  return { timeout, maxBytes };
}

/** The endpoint of a setting: its URL, or its API's. */
function endpointOf(setting: AiVendor): AiEndpoint {
  const url = setting.url ?? URLS[setting.api];
  if (url === undefined) {
    throw invalid(`${setting.api} has no URL of its own: give its setting a url`, {
      api: setting.api,
    });
  }
  const endpoint: AiEndpoint = { url };
  if (setting.versionPrefix !== undefined) endpoint.versionPrefix = setting.versionPrefix;
  if (setting.direct !== undefined) endpoint.direct = setting.direct;
  return endpoint;
}

/**
 * The headers of a request, in their order: the setting's, then the request's, each replacing
 * one of the same name, then `anthropic-version` where the API needs one and none was given, then
 * the key's header. `content-type` and `content-length` stay those of the body. The description's
 * protocol headers come before all of them, in `toRequest`.
 *
 * @decision .agents/decisions/261203_231022-ai-vendors.md#headers-and-fields-that-a-request-adds
 */
function headersOf(
  setting: AiVendor,
  options: AiSendOptions,
): { headers: Record<string, string>; version: AnthropicVersion | undefined } {
  const headers: Record<string, string> = {};
  for (const source of [setting.headers, options.headers]) {
    for (const [name, value] of Object.entries(source ?? {})) {
      const lower = name.toLowerCase();
      if (lower === "content-type" || lower === "content-length") continue;
      define(headers, lower, value);
    }
  }
  let version: AnthropicVersion | undefined;
  if (setting.api === "anthropic.messages") {
    const given = Object.hasOwn(headers, "anthropic-version")
      ? headers["anthropic-version"]
      : undefined;
    if (given === undefined) {
      version = ANTHROPIC_VERSIONS[0];
      define(headers, "anthropic-version", version);
    } else if ((ANTHROPIC_VERSIONS as readonly string[]).includes(given)) {
      version = given as AnthropicVersion;
    } else {
      throw invalid(
        `anthropic-version is one of the versions that the writer writes for: ${ANTHROPIC_VERSIONS.join(", ")}`,
        { header: "anthropic-version" },
      );
    }
  }
  if (setting.key !== undefined) {
    const name = KEY_HEADERS[setting.api];
    if (name === undefined) define(headers, "authorization", `Bearer ${setting.key}`);
    else define(headers, name, setting.key);
  }
  return { headers, version };
}

/**
 * A copy of a request with the setting's model where it names none, and with the setting's and
 * the request's fields merged over its own extensions for the API, which its writer merges into
 * the body after the common fields.
 *
 * @decision .agents/decisions/261203_231022-ai-vendors.md#headers-and-fields-that-a-request-adds
 */
function withAdditions<T extends { model?: string; extensions?: Extensions }>(
  request: T,
  setting: AiVendor,
  options: AiSendOptions,
): T {
  if (!isRecord(request)) return request;
  const result = { ...request };
  if (result.model === undefined && setting.model !== undefined) result.model = setting.model;
  if (setting.body === undefined && options.body === undefined) return result;
  const extensions: Extensions = {};
  const current = isRecord(request.extensions) ? request.extensions : {};
  for (const api of Object.keys(current)) define(extensions, api, current[api]);
  const own: Record<string, unknown> = {};
  const existing = current[setting.api];
  if (isRecord(existing)) mergeInto(own, existing);
  if (setting.body !== undefined) mergeInto(own, setting.body);
  if (options.body !== undefined) mergeInto(own, options.body);
  define(extensions, setting.api, own);
  result.extensions = extensions;
  return result;
}

/** The writer's options of a request. */
function writeOptionsOf(
  options: AiSendOptions,
  version?: AnthropicVersion,
): { fallback?: Fallback; anthropicVersion?: AnthropicVersion } {
  const result: { fallback?: Fallback; anthropicVersion?: AnthropicVersion } = {};
  if (options.fallback !== undefined) result.fallback = options.fallback;
  if (version !== undefined) result.anthropicVersion = version;
  return result;
}

// --- Waiting ----------------------------------------------------------------------------------

/**
 * The wait of one request: a bound that a stream restarts for each chunk, and the caller's signal,
 * which ends it first. It tells what a failure was: the caller's abort, the bound, or the network.
 */
class Wait {
  readonly #controller = new AbortController();
  readonly #outer: AbortSignal | undefined;
  readonly #ms: number;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #expired = false;
  readonly #onAbort = (): void => this.#controller.abort(this.#outer?.reason);

  constructor(ms: number, outer: AbortSignal | undefined) {
    this.#ms = ms;
    this.#outer = outer;
    if (outer?.aborted) this.#controller.abort(outer.reason);
    else outer?.addEventListener("abort", this.#onAbort, { once: true });
  }

  /** The signal of the request's `fetch` and of its body. */
  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /** Starts the bound, as the request waits for the vendor. */
  arm(): void {
    clearTimeout(this.#timer);
    if (this.#controller.signal.aborted) return;
    // A timer drops a delay's fraction: the bound waits its value rounded up, never less.
    // @decision .agents/decisions/261210_222347-long-timeouts.md#timeouts-and-limits-of-rackuai
    this.#timer = setTimeout(() => {
      this.#expired = true;
      this.#controller.abort(new DOMException("the vendor took too long", "TimeoutError"));
    }, Math.ceil(this.#ms));
  }

  /** Stops the bound while a stream's reader doesn't ask for more. */
  pause(): void {
    clearTimeout(this.#timer);
  }

  /** Ends the wait, once the request is done. */
  end(): void {
    clearTimeout(this.#timer);
    this.#outer?.removeEventListener("abort", this.#onAbort);
  }

  /**
   * What a failure of the request is.
   *
   * @param error What the request failed with.
   * @param host The host of the request's URL.
   * @returns The caller's abort reason; `AI_VENDOR` of the type `timeout` once the bound has
   *   passed, or of the type `server` for a vendor that can't be reached; or the error itself.
   */
  failure(error: unknown, host: string): unknown {
    if (this.#outer?.aborted) return this.#outer.reason;
    if (this.#expired) {
      return aiError({
        message: `the vendor at ${host} didn't answer within ${this.#ms} ms`,
        type: "timeout",
      });
    }
    if (error instanceof RackError) return error;
    const code = (error as { code?: unknown } | null)?.code;
    if (error instanceof TypeError || typeof code === "string") {
      // Bun's message and path repeat the URL, whose query may hold anything: only its code goes on.
      const cause = typeof code === "string" ? code : "the request failed";
      return aiError({
        message:
          cause === "UnexpectedRedirect"
            ? `the vendor at ${host} redirected the request, which racku/ai doesn't follow`
            : `the vendor at ${host} can't be reached: ${cause}`,
        type: "server",
      });
    }
    return error;
  }
}

/** Runs a step of a request, and makes its failure what {@link Wait.failure} says. */
async function within<T>(wait: Wait, host: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw wait.failure(error, host);
  }
}

/**
 * Sends a request to a setting's endpoint.
 *
 * @returns The vendor's answer, whose body hasn't been read, and the host of the request's URL.
 */
async function exchange(
  setting: AiVendor,
  http: AiHttpRequest,
  headers: Record<string, string>,
  wait: Wait,
): Promise<{ response: Response; host: string }> {
  const request = toRequest(endpointOf(setting), http, { headers, signal: wait.signal });
  const host = new URL(request.url).host;
  wait.arm();
  // Bun's fetch ends a request whose connection stays idle for 5 minutes, by default, before the
  // bound of a wait for a model that thinks for longer. `timeout: false` leaves it to that bound.
  const response = await within(wait, host, () => fetch(request, { timeout: false }));
  return { response, host };
}

/** Reads the body of a vendor's error answer, as JSON or as text. */
async function errorBody(response: Response, maxBytes: number): Promise<unknown> {
  const bytes = await readBody(response.body, maxBytes);
  const text = new TextDecoder().decode(bytes);
  try {
    return JSON.parse(text);
  } catch {
    // An answer that isn't JSON, such as a proxy's page, is read as text.
    return text;
  }
}

/** Reads a vendor's error answer, as JSON or as text, into `AI_VENDOR`. */
async function vendorError(api: AiApi, response: Response, maxBytes: number): Promise<RackError> {
  return aiError(readError(api, await errorBody(response, maxBytes), response.status));
}

/** Reads an answer's JSON body. */
async function jsonOf(response: Response, maxBytes: number): Promise<unknown> {
  const bytes = await readBody(response.body, maxBytes);
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw invalid("the vendor's answer isn't JSON", { status: response.status });
  }
}

/** Reports whether an error is `AI_VENDOR` with an HTTP status. */
function vendorStatus(error: unknown): number | undefined {
  if (!(error instanceof RackError) || error.code !== "AI_VENDOR") return undefined;
  const status = (error.data as { error?: { status?: unknown } } | undefined)?.error?.status;
  return typeof status === "number" ? status : undefined;
}

// --- Chat -------------------------------------------------------------------------------------

/** What a chat request needs, from its setting, options, and form. */
function chatRequestOf(
  vendor: AiVendor,
  request: ChatRequest,
  options: AiSendOptions,
  stream: boolean,
): { setting: AiVendor; api: ChatApi; http: AiHttpRequest; headers: Record<string, string> } {
  const setting = settingOf(vendor, "chat");
  const api = setting.api as ChatApi;
  const { headers, version } = headersOf(setting, options);
  const form = withAdditions({ ...request, stream }, setting, options);
  const body = writeChatRequest(api, form, writeOptionsOf(options, version));
  return { setting, api, http: chatHttp(api, body), headers };
}

/**
 * Sends a chat request that doesn't stream to a vendor, and reads its answer.
 *
 * @param vendor The vendor's setting, whose API is a chat API.
 * @param request The request, whose `stream` the function sets.
 * @param options The signal, the timeout, the bound of the answer, headers and fields that the
 *   request adds, and the writer's fallback.
 * @returns The response, never one with an `error`.
 * @throws RackError `AI_VENDOR` for the vendor's error, also for one inside an answer of status 200,
 *   whether or not a part of the answer came with it, for a vendor that can't be reached, of the
 *   type `server`, and for one that doesn't answer in time, of the type `timeout`; `AI_INVALID`
 *   for a setting, a request, or options that don't fit, or an answer that isn't the API's;
 *   `AI_UNMAPPED` for items without an equivalent that fail; `AI_LIMIT` beyond `maxBytes`. An
 *   abort of `signal` fails with its reason.
 * @decision .agents/decisions/261203_231022-ai-vendors.md#request-functions
 */
export async function sendChat(
  vendor: AiVendor,
  request: ChatRequest,
  options: AiSendOptions = {},
): Promise<ChatResponse> {
  const { timeout, maxBytes } = optionsOf(options);
  const { setting, api, http, headers } = chatRequestOf(vendor, request, options, false);
  const wait = new Wait(timeout, options.signal);
  try {
    const { response, host } = await exchange(setting, http, headers, wait);
    return await within(wait, host, async () => {
      if (response.status >= 400) throw await vendorError(api, response, maxBytes);
      const answer = readChatResponse(api, await jsonOf(response, maxBytes));
      // An answer that the vendor cut never passes for a whole one.
      // @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#errors-inside-answers
      if (answer.error !== undefined) throw aiError(answer.error);
      return answer;
    });
  } finally {
    wait.end();
  }
}

/**
 * Sends a chat request that streams to a vendor, and reads its events.
 *
 * @param vendor The vendor's setting, whose API is a chat API.
 * @param request The request, whose `stream` the function sets.
 * @param options As {@link sendChat}'s; `timeout` bounds the wait for the answer's head and then
 *   for each chunk, while the stream's reader asks for more.
 * @returns The events of the chat form, those of the reader's end last. An error inside an answer of
 *   status 200 is an `error` event, after which only an `end` can come; the stream fails with
 *   `AI_INVALID` when the bytes end before the closing event, and as {@link sendChat} says for the
 *   rest.
 * @throws RackError As {@link sendChat}, for what goes wrong before the stream starts.
 * @decision .agents/decisions/261203_231022-ai-vendors.md#request-functions
 */
export async function streamChat(
  vendor: AiVendor,
  request: ChatRequest,
  options: AiSendOptions = {},
): Promise<ReadableStream<ChatStreamEvent>> {
  const { timeout, maxBytes } = optionsOf(options);
  const { setting, api, http, headers } = chatRequestOf(vendor, request, options, true);
  const wait = new Wait(timeout, options.signal);
  let response: Response;
  let host: string;
  try {
    ({ response, host } = await exchange(setting, http, headers, wait));
    if (response.status >= 400) {
      throw await within(wait, host, () => vendorError(api, response, maxBytes));
    }
  } catch (error) {
    wait.end();
    throw error;
  }
  wait.pause();
  const bytes = response.body?.getReader();
  const sse = new SseReader();
  const reader = readChatStream(api);
  let done = false;
  return new ReadableStream<ChatStreamEvent>(
    {
      async pull(controller) {
        try {
          for (;;) {
            if (bytes === undefined) break;
            wait.arm();
            const chunk = await bytes.read();
            wait.pause();
            if (chunk.done) break;
            const events = sse.push(chunk.value).flatMap((event) => reader.push(event));
            if (events.length > 0) {
              for (const event of events) controller.enqueue(event);
              return;
            }
          }
          const rest = [...sse.end().flatMap((event) => reader.push(event)), ...reader.end()];
          for (const event of rest) controller.enqueue(event);
          done = true;
          wait.end();
          controller.close();
        } catch (error) {
          done = true;
          const failure = wait.failure(error, host);
          wait.end();
          await bytes?.cancel().catch(() => {
            // The body may have failed already; the stream fails with the cause above.
          });
          throw failure;
        }
      },
      async cancel(reason) {
        if (done) return;
        done = true;
        wait.end();
        await bytes?.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

// --- Generation -------------------------------------------------------------------------------

/** Sends a generation request, a start or a poll, and reads its answer as a task. */
async function taskOf(
  setting: AiVendor,
  http: AiHttpRequest,
  options: AiSendOptions,
  poll = false,
): Promise<GenerationTask> {
  const { timeout, maxBytes } = optionsOf(options);
  const api = setting.api as GenerationApi;
  const { headers } = headersOf(setting, options);
  const wait = new Wait(timeout, options.signal);
  try {
    const { response, host } = await exchange(setting, http, headers, wait);
    return await within(wait, host, async () => {
      if (response.status < 400) {
        return readGenerationTask(api, await fromResponse(response, { maxBytes }));
      }
      if (!poll) throw await vendorError(api, response, maxBytes);
      // BFL answers a poll of a task that failed with 503 and the task as its body.
      // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#black-forest-labs
      const answer = { status: response.status, body: await errorBody(response, maxBytes) };
      if (isTaskAnswer(api, answer)) return readGenerationTask(api, answer);
      throw aiError(readError(api, answer.body, answer.status));
    });
  } finally {
    wait.end();
  }
}

/**
 * Sends the request that starts a generation task to a vendor, and reads its answer.
 *
 * @param vendor The vendor's setting, whose API is a generation API.
 * @param request The request.
 * @param options As {@link sendChat}'s.
 * @returns The task: `succeeded` or `failed` for an API that answers at once, and `queued` or
 *   `running`, with the id to poll, otherwise.
 * @throws RackError As {@link sendChat}, and `AI_UNMAPPED` before sending a request that asks
 *   for an answer that doesn't read as a task, such as Seedream's with `stream: true`, its one
 *   item of the kind `field` at the field's path.
 * @decision .agents/decisions/261203_231022-ai-vendors.md#request-functions
 */
export async function sendGeneration(
  vendor: AiVendor,
  request: GenerationRequest,
  options: AiSendOptions = {},
): Promise<GenerationTask> {
  optionsOf(options);
  const setting = settingOf(vendor, "generation");
  const api = setting.api as GenerationApi;
  const http = writeGenerationRequest(
    api,
    withAdditions(request, setting, options),
    writeOptionsOf(options),
  );
  // Seedream answers stream: true with server-sent events, after it has generated and billed the
  // images, and the request would read none of them.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#seedream
  const unreadable = unreadableField(api, http);
  if (unreadable !== undefined) {
    const item: Unmapped = {
      api,
      kind: "field",
      path: unreadable,
      value: (http.body as Record<string, unknown> | undefined)?.[unreadable],
      otherwise: "fail",
    };
    const message = `${api} answers a request with ${unreadable} with no task, so it isn't sent`;
    throw new RackError("AI_UNMAPPED", message, { api, items: [item] });
  }
  return taskOf(setting, http, options);
}

/**
 * Asks a vendor for a task's state now.
 *
 * @param vendor The vendor's setting, whose API is a generation API.
 * @param task The task, of which the poll needs its id, model, and extensions.
 * @param options As {@link sendChat}'s; the request adds headers, and no body.
 * @returns The task now, which keeps the id and the fields that its next poll needs, such as
 *   BFL's `polling_url`, where the vendor's answer lacks them; the task as it is for an API that
 *   answers at once. BFL's `503` with a task as its body is that task, which failed.
 * @throws RackError As {@link sendChat}; any other answer of 400 or above, such as a `429`, is
 *   `AI_VENDOR`, never a task that failed. As {@link pollGeneration}, `AI_UNMAPPED` for a task
 *   of BFL without a `polling_url`.
 * @decision .agents/decisions/261203_231022-ai-vendors.md#request-functions
 */
export async function sendGenerationPoll(
  vendor: AiVendor,
  task: GenerationTask,
  options: AiSendOptions = {},
): Promise<GenerationTask> {
  optionsOf(options);
  const setting = settingOf(vendor, "generation");
  const api = setting.api as GenerationApi;
  const http = pollGeneration(api, task);
  if (http === undefined) return task;
  // A task that get answered with must poll again, though xAI's video polls repeat no id and
  // BFL's no polling_url.
  // @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-connector
  return continuedTask(api, task, await taskOf(setting, http, options, true));
}

/**
 * Asks a vendor to cancel a task: polls it, sends the cancel only for a task that the API can
 * still cancel, and polls again for its answer, which a `404` makes `cancelled`.
 *
 * @param vendor The vendor's setting, whose API is a generation API.
 * @param task The task.
 * @param options As {@link sendChat}'s; `timeout` bounds each of the requests.
 * @returns The task after the cancel.
 * @throws RackError `AI_UNMAPPED` for an API without a cancel, or a task that it can no longer
 *   cancel, its one item of the kind `field` at the path `cancel`; otherwise as {@link sendChat}.
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-connector
 */
export async function sendGenerationCancel(
  vendor: AiVendor,
  task: GenerationTask,
  options: AiSendOptions = {},
): Promise<GenerationTask> {
  const { timeout, maxBytes } = optionsOf(options);
  const setting = settingOf(vendor, "generation");
  const api = setting.api as GenerationApi;
  const now = await sendGenerationPoll(setting, task, options);
  const http = cancelGeneration(api, now);
  if (http === undefined) {
    const item: Unmapped = {
      api,
      kind: "field",
      path: "cancel",
      value: now.status,
      otherwise: "fail",
    };
    throw new RackError("AI_UNMAPPED", `${api} can't cancel the task now`, {
      api,
      items: [item],
    });
  }
  const { headers } = headersOf(setting, options);
  const wait = new Wait(timeout, options.signal);
  try {
    const { response, host } = await exchange(setting, http, headers, wait);
    await within(wait, host, async () => {
      // A vendor that has deleted the task answers its cancel with 404: the poll below says so.
      if (response.status >= 400 && response.status !== 404) {
        throw await vendorError(api, response, maxBytes);
      }
      await readBody(response.body, maxBytes);
    });
  } finally {
    wait.end();
  }
  try {
    return await sendGenerationPoll(setting, now, options);
  } catch (error) {
    // A vendor that deletes a cancelled task answers its poll with 404: it is cancelled.
    if (vendorStatus(error) === 404) return { ...now, status: "cancelled" };
    throw error;
  }
}

// --- Decisions --------------------------------------------------------------------------------

/** The error of a vendor's answer that leaves questions without an answer. */
function unansweredError(api: DecisionApi, slots: readonly Slot[]): RackError {
  const places = slots.map(
    (slot) => `questions[${slot.index}]${slot.name === undefined ? "" : ` (${slot.name})`}`,
  );
  return invalid(`the answer of ${api} has no answer to ${places.join(", ")}`, {
    api,
    path: "answers",
    questions: slots.map((slot) => slot.index),
  });
}

/**
 * Sends a decision request to a vendor, and reads its answer.
 *
 * @param vendor The vendor's setting, whose API is a decision API.
 * @param request The request.
 * @param options As {@link sendChat}'s.
 * @returns The response, its answers in the order of the questions, by their names, the names
 *   that a writer gives questions without one, and their positions, and then any answer that
 *   answers none of them.
 * @throws RackError As {@link sendChat}, and `AI_INVALID` when the vendor's answer leaves a
 *   question without an answer, naming its place in `questions`.
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#the-connector
 */
export async function sendDecision(
  vendor: AiVendor,
  request: DecisionRequest,
  options: AiSendOptions = {},
): Promise<DecisionResponse> {
  const { timeout, maxBytes } = optionsOf(options);
  const setting = settingOf(vendor, "decision");
  const api = setting.api as DecisionApi;
  const { headers } = headersOf(setting, options);
  const http = writeDecisionRequest(
    api,
    withAdditions(request, setting, options),
    writeOptionsOf(options),
  );
  const wait = new Wait(timeout, options.signal);
  try {
    const { response, host } = await exchange(setting, http, headers, wait);
    return await within(wait, host, async () => {
      if (response.status >= 400) throw await vendorError(api, response, maxBytes);
      const decision = readDecisionResponse(api, await jsonOf(response, maxBytes));
      // A System One map may come in any order: the answers go in the order of the questions.
      const { slots, others } = arrange(decision.answers, request.questions);
      // A question left without an answer would move the answers after it onto other questions.
      // @decision .agents/decisions/261128_064409-ai-decision-formats.md#answers-and-questions
      const unanswered = slots.filter((slot) => slot.answer === undefined);
      if (unanswered.length > 0) throw unansweredError(api, unanswered);
      const answers = [...slots, ...others].flatMap((slot) =>
        slot.answer === undefined ? [] : [slot.answer],
      );
      return { ...decision, answers };
    });
  } finally {
    wait.end();
  }
}

/**
 * Checks a setting of a kind, for the clients.
 *
 * @param vendor The setting.
 * @param kind The kind of the client's connector.
 * @returns The setting.
 * @throws RackError `AI_INVALID` for a setting that doesn't fit, or whose API is of another kind.
 */
export function checkVendor(vendor: unknown, kind: Kind): AiVendor {
  return settingOf(vendor, kind);
}
