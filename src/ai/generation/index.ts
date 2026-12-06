/**
 * The functions of the generation form: reading and writing the requests, tasks, and errors of
 * each generation API, the requests that poll and cancel a task, and conversions between APIs.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#apis-and-functions
 * @decision .agents/decisions/261203_194801-ai-endpoints.md#version-prefixes-in-the-descriptions-of-requests
 */
import {
  type AiError,
  check,
  define,
  type Extensions,
  invalid,
  isRecord,
  Output,
} from "../common.ts";
import { type AiHttpRequest, type AiHttpResponse, prefixed } from "../http.ts";
import { alibaba } from "./alibaba.ts";
import { arkImages, arkVideos } from "./ark.ts";
import { bfl } from "./bfl.ts";
import {
  GENERATION_APIS,
  type GenerationApi,
  type GenerationRequest,
  GenerationRequestSchema,
  type GenerationTask,
  GenerationTaskSchema,
  type GenerationWriteOptions,
} from "./form.ts";
import { googleImages } from "./google-images.ts";
import { googleVeo } from "./google-veo.ts";
import { kling } from "./kling.ts";
import { luma } from "./luma.ts";
import { minimax } from "./minimax.ts";
import { openaiImages } from "./openai-images.ts";
import { runway } from "./runway.ts";
import type { GenerationModule } from "./shared.ts";
import { stability } from "./stability.ts";
import { xaiImages, xaiVideos } from "./xai.ts";

const MODULES: Record<GenerationApi, GenerationModule> = {
  "openai.images": openaiImages,
  "google.images": googleImages,
  "stability.images": stability,
  "bfl.flux": bfl,
  "xai.images": xaiImages,
  "ark.images": arkImages,
  "google.veo": googleVeo,
  "runway.videos": runway,
  "kling.videos": kling,
  "minimax.videos": minimax,
  "luma.generations": luma,
  "ark.videos": arkVideos,
  "alibaba.videos": alibaba,
  "xai.videos": xaiVideos,
};

/** The module of a generation API, or `undefined` for an id that isn't one. */
export function generationModule(api: string): GenerationModule | undefined {
  return (GENERATION_APIS as readonly string[]).includes(api)
    ? MODULES[api as GenerationApi]
    : undefined;
}

function moduleOf(api: string): GenerationModule {
  const found = generationModule(api);
  if (found === undefined) {
    throw invalid(
      `"${api}" isn't a generation API; the generation APIs are ${GENERATION_APIS.join(", ")}`,
      { api },
    );
  }
  return found;
}

function checkRequest(http: unknown, api: string): AiHttpRequest {
  if (!isRecord(http) || typeof http.method !== "string" || typeof http.path !== "string") {
    throw invalid(`a request of ${api} is described by its method, path, and body`, { api });
  }
  return http as unknown as AiHttpRequest;
}

function checkResponse(http: unknown, api: string): AiHttpResponse {
  if (!isRecord(http) || typeof http.status !== "number" || !("body" in http)) {
    throw invalid(`an answer of ${api} is described by its status and body`, { api });
  }
  return http as unknown as AiHttpResponse;
}

/**
 * Reads a request of a generation API into the generation form.
 *
 * @param api The API's id, such as `openai.images`.
 * @param http The request, as `fromRequest()` describes it.
 * @returns The request. Fields that the form has no field for are kept in its extensions.
 * @throws RackError `AI_INVALID` when the request isn't the structure of the API's requests at
 *   all, or the API isn't a generation API; `AI_LIMIT` for vendor values nested too deeply.
 */
export function readGenerationRequest(api: GenerationApi, http: AiHttpRequest): GenerationRequest {
  return moduleOf(api).readRequest(checkRequest(http, api));
}

/**
 * Writes a request of the generation form as a request of a generation API.
 *
 * @param api The API's id.
 * @param request The request.
 * @param options The fallback for items without an equivalent.
 * @returns The HTTP request, for `toRequest()`, with the API's version prefix where it has one.
 * @throws RackError `AI_INVALID` for a request that doesn't fit the form, or a fallback's answer
 *   that doesn't fit; `AI_UNMAPPED` for items without an equivalent that fail.
 */
export function writeGenerationRequest(
  api: GenerationApi,
  request: GenerationRequest,
  options?: GenerationWriteOptions,
): AiHttpRequest {
  const module = moduleOf(api);
  check(GenerationRequestSchema, request, "the generation request");
  const out = new Output(api, options);
  const http = module.writeRequest(request, out);
  out.finish();
  return prefixed(http, module.prefix);
}

/**
 * Reads an answer of a generation API into a task: a result that comes at once, the answer to
 * the request that started a task, or the answer to a poll.
 *
 * @param api The API's id.
 * @param http The answer, as `fromResponse()` describes it.
 * @returns The task.
 * @throws RackError `AI_INVALID` for an answer with a status of 400 or above, which `readError`
 *   reads, other than BFL's `503` with a task as its body, which reads as that task; or for one
 *   that isn't the structure of the API's answers at all.
 */
export function readGenerationTask(api: GenerationApi, http: AiHttpResponse): GenerationTask {
  return moduleOf(api).readTask(checkResponse(http, api));
}

/**
 * Whether an answer with a status of 400 or above reads as a task, as BFL's `503` with a task as
 * its body does, which is the one such answer.
 *
 * @param api The API's id.
 * @param http The answer, its body read.
 * @returns Whether `readGenerationTask` reads it as a task.
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#black-forest-labs
 */
export function isTaskAnswer(api: GenerationApi, http: AiHttpResponse): boolean {
  return http.status >= 400 && moduleOf(api).answersTask?.(http) === true;
}

/**
 * The path of a field of a written request that asks for an answer that `readGenerationTask`
 * can't read, such as Seedream's `stream: true`, which answers with server-sent events.
 *
 * @param api The API's id.
 * @param http The request, as `writeGenerationRequest` wrote it.
 * @returns The field's path, or `undefined` when the answer is one that reads as a task.
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#seedream
 */
export function unreadableField(api: GenerationApi, http: AiHttpRequest): string | undefined {
  return moduleOf(api).unreadable?.(http);
}

/**
 * Writes a task as an answer of a generation API.
 *
 * @param api The API's id.
 * @param task The task.
 * @param options The fallback, and `answer`: `"get"`, the default, for the answer to a poll, or
 *   `"start"` for the answer to the request that started the task.
 * @returns The HTTP response.
 * @throws RackError `AI_INVALID` for a task that doesn't fit the form; `AI_UNMAPPED` for items
 *   without an equivalent that fail, such as a status that the API can't express.
 */
export function writeGenerationTask(
  api: GenerationApi,
  task: GenerationTask,
  options: GenerationWriteOptions = {},
): AiHttpResponse {
  const module = moduleOf(api);
  check(GenerationTaskSchema, task, "the generation task");
  const out = new Output(api, options);
  const http = module.writeTask(task, out, options);
  out.finish();
  return http;
}

function checkTask(task: unknown, api: string): GenerationTask {
  if (!isRecord(task)) throw invalid(`a task of ${api} is an object`, { api });
  return task as GenerationTask;
}

/**
 * The request that asks a generation API for a task's state now.
 *
 * @param api The API's id.
 * @param task The task, of which the poll uses its id, model, and extensions.
 * @returns The HTTP request, or `undefined` for an API that answers at once.
 * @throws RackError `AI_INVALID` for a task without the id that the API polls with, or a polling
 *   URL on a host that isn't the API's; `AI_UNMAPPED` for a task of BFL without a `polling_url`,
 *   its one item of the kind `field` at the path `polling_url`, since BFL is polled only there.
 */
export function pollGeneration(
  api: GenerationApi,
  task: GenerationTask,
): AiHttpRequest | undefined {
  const module = moduleOf(api);
  const http = module.poll(checkTask(task, api));
  return http === undefined ? undefined : prefixed(http, module.prefix);
}

/**
 * The task that a poll answered with, with what the API's next poll needs from the task that it
 * polled where the answer lacks it: the id, which xAI's video polls don't repeat, and the fields
 * of the API's extensions that its module names, such as BFL's `polling_url`. So a task that a
 * poll answered with can be polled again, as the generation connector's `get` takes it.
 *
 * @param api The API's id.
 * @param polled The task that was polled.
 * @param task The task that the poll's answer reads as.
 * @returns The task, with what it lacked; `task` itself when it lacked nothing.
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-connector
 */
export function continuedTask(
  api: GenerationApi,
  polled: GenerationTask,
  task: GenerationTask,
): GenerationTask {
  const module = moduleOf(api);
  const id = task.id === undefined && typeof polled.id === "string" ? polled.id : undefined;
  const kept = isRecord(polled.extensions) ? polled.extensions[api] : undefined;
  const own = isRecord(task.extensions) ? task.extensions[api] : undefined;
  const missing = (module.pollFields ?? []).filter(
    (field) => isRecord(kept) && kept[field] !== undefined && own?.[field] === undefined,
  );
  if (id === undefined && missing.length === 0) return task;
  const result: GenerationTask = { ...task };
  if (id !== undefined) result.id = id;
  if (missing.length > 0 && isRecord(kept)) {
    const fields: Record<string, unknown> = {};
    if (isRecord(own)) for (const key of Object.keys(own)) define(fields, key, own[key]);
    for (const field of missing) define(fields, field, kept[field]);
    const extensions: Extensions = {};
    for (const key of Object.keys(task.extensions ?? {})) {
      define(extensions, key, task.extensions?.[key]);
    }
    define(extensions, api, fields);
    result.extensions = extensions;
  }
  return result;
}

/**
 * The request that asks a generation API to cancel a task.
 *
 * @param api The API's id.
 * @param task The task, as the last poll gave it.
 * @returns The HTTP request; `undefined` for an API without a cancel, and for a task that the
 *   API can no longer cancel without deleting what it made.
 * @throws RackError `AI_INVALID` for a task without the id that the API cancels with.
 */
export function cancelGeneration(
  api: GenerationApi,
  task: GenerationTask,
): AiHttpRequest | undefined {
  const module = moduleOf(api);
  const http = module.cancel(checkTask(task, api));
  return http === undefined ? undefined : prefixed(http, module.prefix);
}

/**
 * Converts a request of one generation API into a request of another.
 *
 * @returns `writeGenerationRequest(to, readGenerationRequest(from, http), options)`.
 */
export function convertGenerationRequest(
  from: GenerationApi,
  to: GenerationApi,
  http: AiHttpRequest,
  options?: GenerationWriteOptions,
): AiHttpRequest {
  return writeGenerationRequest(to, readGenerationRequest(from, http), options);
}

/**
 * Converts an answer of one generation API into an answer of another.
 *
 * @returns `writeGenerationTask(to, readGenerationTask(from, http), options)`.
 */
export function convertGenerationTask(
  from: GenerationApi,
  to: GenerationApi,
  http: AiHttpResponse,
  options?: GenerationWriteOptions,
): AiHttpResponse {
  return writeGenerationTask(to, readGenerationTask(from, http), options);
}

/** The error format of a generation API, for `readError` and `writeError`. */
export function generationErrors(api: string):
  | {
      readError(body: unknown, status?: number): AiError;
      writeError(error: AiError): { status: number; body: Record<string, unknown> };
    }
  | undefined {
  return generationModule(api);
}
