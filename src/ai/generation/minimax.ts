/**
 * MiniMax's video generation, version 2, `minimax.videos`: the request that starts a task, the
 * answer to it, the polls, the cancel of a queued task, and the errors.
 *
 * A poll answers with the task's fields nested in `task`, or, for a task started with
 * `response_format: "flat"`, at the top level. A task read from a flat poll keeps
 * `response_format: "flat"` in its extensions, and the writer writes such a task flat again; it
 * writes every other task nested, MiniMax's default.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-mappings
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#fields-that-an-api-requires
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-connector
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#minimax-and-wan
 */
import {
  type AiError,
  type AiErrorType,
  define,
  type Extensions,
  extend,
  invalid,
  isRecord,
  keep,
  type Media,
  mergeInto,
  type Outcome,
  type Output,
  table,
  type VendorItem,
} from "../common.ts";
import type { AiHttpRequest, AiHttpResponse } from "../http.ts";
import type {
  GenerationInput,
  GenerationMediaOutput,
  GenerationRequest,
  GenerationRole,
  GenerationTask,
  GenerationWriteOptions,
} from "./form.ts";
import {
  answerBody,
  checkAnswer,
  Fields,
  fileOf,
  type GenerationModule,
  jsonBody,
  mapValue,
  mediaOf,
  put,
  type RequestField,
  readAspect,
  readTier,
  required,
  Statuses,
  segment,
  settle,
  toSeconds,
  typeOfStatus,
  unmappedFields,
  urlOrDataUrl,
  without,
  writeAspect,
  writeTier,
} from "./shared.ts";

const API = "minimax.videos";
// The paths are below the version prefix, /v2.
// @decision .agents/decisions/261203_194801-ai-endpoints.md#version-prefixes-in-the-descriptions-of-requests
const GENERATION = "/video_generation";
const QUERY = "/query/video_generation/";
/** How MiniMax names a file of its own in a content item's URL. */
const FILES = "mm_file://";

const STATUSES = new Statuses([
  ["queued", "queued"],
  ["running", "running"],
  ["succeeded", "succeeded"],
  ["failed", "failed"],
  ["cancelled", "cancelled"],
]);

type MediaKind = "image" | "video" | "audio";

/** The content item of each type of input, whose object of the same name holds its URL. */
const ITEM_OF = table({ image: "image_url", video: "video_url", audio: "audio_url" });
const KIND_OF = table<MediaKind>({ image_url: "image", video_url: "video", audio_url: "audio" });

/** The roles of content items, and the inputs they read as. */
const ROLES = table<{ type: MediaKind; role: GenerationRole }>({
  first_frame: { type: "image", role: "first_frame" },
  last_frame: { type: "image", role: "last_frame" },
  reference_image: { type: "image", role: "reference" },
  reference_video: { type: "video", role: "reference" },
  reference_audio: { type: "audio", role: "reference" },
});

/** The internal codes of MiniMax's moderation: sensitive input, output, and audio. */
const MODERATION_CODES = new Set(["1026", "1027", "1040"]);

// --- Helpers ----------------------------------------------------------------------------------

/** The value at a path of keys, or `undefined`. */
function at(value: unknown, keys: readonly string[]): unknown {
  let node = value;
  for (const key of keys) {
    if (!isRecord(node) || !Object.hasOwn(node, key)) return undefined;
    node = node[key];
  }
  return node;
}

/** A copy of extensions whose own fields are `fields`. */
function withOwn(
  extensions: Extensions | undefined,
  fields: Record<string, unknown> | undefined,
): Extensions | undefined {
  if (extensions === undefined) return undefined;
  const copy: Extensions = {};
  for (const api of Object.keys(extensions)) {
    if (api !== API) define(copy, api, extensions[api]);
  }
  if (fields !== undefined) define(copy, API, fields);
  return copy;
}

/** The id that polls and cancels a task. */
function idOf(task: GenerationTask): string {
  if (typeof task.id !== "string" || task.id === "") {
    throw invalid(`a task of ${API} needs the id that MiniMax gave it`, { api: API });
  }
  return task.id;
}

/** A duration that MiniMax takes: whole seconds. */
function isSeconds(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

// --- Requests ---------------------------------------------------------------------------------

/** Media from the URL of a content item: a URL, a data URL, or a file as `mm_file://{id}`. */
function readMedia(url: string): Media | undefined {
  if (url.startsWith(FILES)) {
    const id = url.slice(FILES.length);
    return id === "" ? undefined : { type: "file", id, vendor: "minimax" };
  }
  return mediaOf(url);
}

/** The URL of a content item for media, or `undefined` for media that MiniMax can't take. */
function writeMedia(media: Media): string | undefined {
  const file = fileOf(media, "minimax");
  return file === undefined ? urlOrDataUrl(media) : `${FILES}${file}`;
}

/** Whether a content item is text, whatever fields of its own it has. */
function isText(item: unknown): boolean {
  return isRecord(item) && item.type === "text";
}

/** Whether a content item is the text item of the prompt, with no fields of its own. */
function isPrompt(item: unknown): item is { type: "text"; text: string } {
  return (
    isRecord(item) &&
    item.type === "text" &&
    typeof item.text === "string" &&
    Object.keys(item).length === 2
  );
}

/** Reads a content item of media as an input, or `undefined` when it doesn't map. */
function readItem(item: unknown, path: string): GenerationInput | undefined {
  if (!isRecord(item) || typeof item.type !== "string") return undefined;
  const kind = KIND_OF[item.type];
  if (kind === undefined) return undefined;
  const fields = new Fields(item, path);
  const url = fields.string(item.type, "url");
  const media = url === undefined ? undefined : readMedia(url);
  if (media === undefined) return undefined;
  const vendorRole = fields.get("role");
  let role: GenerationRole | undefined;
  if (vendorRole === undefined && kind === "image") {
    // MiniMax reads an image without a role as the first frame.
    role = "first_frame";
  } else if (typeof vendorRole === "string" && ROLES[vendorRole]?.type === kind) {
    role = ROLES[vendorRole]?.role;
    fields.take("role");
  }
  if (role === undefined) return undefined;
  fields.take("type");
  const input: GenerationInput = { type: kind, role, media };
  extend(input, API, fields.rest());
  return input;
}

function readRequest(http: AiHttpRequest): GenerationRequest {
  if (http.path.split("?")[0] !== GENERATION) {
    throw invalid(`${http.path} isn't the path of MiniMax's video generation`, { path: http.path });
  }
  const fields = new Fields(jsonBody(http, API), "body");
  const request: GenerationRequest = { output: "video" };
  const model = fields.string("model");
  if (model !== undefined) request.model = model;
  const content = fields.list("content");
  if (content !== undefined && content.length > 0) {
    fields.take("content");
    const inputs: (GenerationInput | VendorItem)[] = [];
    for (const [index, item] of content.entries()) {
      if (request.prompt === undefined && isPrompt(item)) {
        request.prompt = item.text;
        continue;
      }
      const path = `body.content[${index}]`;
      inputs.push(readItem(item, path) ?? { type: "vendor", api: API, value: keep(item, path) });
    }
    if (inputs.length > 0) request.inputs = inputs;
  }
  const resolution = fields.string("resolution");
  if (resolution !== undefined) request.resolution = readTier(resolution);
  const duration = fields.get("duration");
  if (isSeconds(duration)) {
    fields.take("duration");
    request.duration = duration;
  }
  const ratio = fields.string("ratio");
  if (ratio !== undefined) request.aspectRatio = readAspect(ratio, "adaptive");
  const audio = fields.boolean("generate_audio");
  if (audio !== undefined) request.audio = audio;
  const watermark = fields.boolean("aigc_watermark");
  if (watermark !== undefined) request.watermark = watermark;
  const callback = fields.string("callback_url");
  if (callback !== undefined) request.callbackUrl = callback;
  extend(request, API, fields.rest());
  return request;
}

const MAPPED: readonly RequestField[] = [
  "model",
  "prompt",
  "resolution",
  "duration",
  "aspectRatio",
  "audio",
  "watermark",
  "callbackUrl",
];

function writeRequest(request: GenerationRequest, out: Output): AiHttpRequest {
  const body: Record<string, unknown> = {};
  if (request.output !== "video") settle(out, "output", request.output, "fail", body);
  if (request.model === undefined) required(out, "model", body);
  else body.model = request.model;

  // The prompt is the text item, which MiniMax's requests put first.
  const content: unknown[] = [];
  if (request.prompt !== undefined) content.push({ type: "text", text: request.prompt });
  const write = (input: unknown, path: string): void => {
    if (!isRecord(input)) return;
    if (input.type === "vendor") {
      if (input.api === API) content.push(input.value);
      else settleItem(out.unmapped("item", path, input, "fail"), path);
      return;
    }
    const known = input as unknown as GenerationInput;
    const key = ITEM_OF[known.type];
    let role: string | undefined;
    for (const [vendor, mapped] of Object.entries(ROLES)) {
      if (mapped.type === known.type && mapped.role === known.role) role = vendor;
    }
    const url = key === undefined || role === undefined ? undefined : writeMedia(known.media);
    if (key === undefined || role === undefined || url === undefined) {
      settleItem(out.unmapped("item", path, input, "fail"), path);
      return;
    }
    const item: Record<string, unknown> = { type: key };
    put(item, [key, "url"], url);
    item.role = role;
    out.extensions(known.extensions, path, item);
    content.push(item);
  };
  const settleItem = (outcome: Outcome, path: string): void => {
    if ("replace" in outcome) out.replacement(() => write(outcome.replace, path));
    else if ("raw" in outcome) content.push(outcome.raw);
  };
  for (const [index, input] of (request.inputs ?? []).entries()) write(input, `inputs[${index}]`);
  if (content.length > 0) body.content = content;
  // Every request of MiniMax's needs a text item, the prompt.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#minimax-and-wan
  if (request.prompt === undefined && !content.some(isText)) required(out, "prompt", body);

  if (request.resolution === undefined) required(out, "resolution", body);
  else body.resolution = writeTier(request.resolution, "upper");
  if (request.duration === undefined) required(out, "duration", body);
  else {
    mapValue(out, "duration", request.duration, "fail", body, (seconds) => {
      if (!isSeconds(seconds)) return false;
      body.duration = seconds;
      return true;
    });
  }
  // Text-to-video, whose content is text alone, requires a ratio and has no adaptive one; with
  // frames or references, the ratio may follow the inputs.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#minimax-and-wan
  const textOnly = content.every(isText);
  if (request.aspectRatio !== undefined) {
    mapValue(out, "aspectRatio", request.aspectRatio, "fail", body, (ratio) => {
      if (textOnly && ratio === "auto") return false;
      body.ratio = writeAspect(ratio, "adaptive");
      return true;
    });
  } else if (textOnly && at(request.extensions?.[API], ["ratio"]) === undefined) {
    required(out, "aspectRatio", body);
  }
  if (request.audio !== undefined) body.generate_audio = request.audio;
  if (request.watermark !== undefined) body.aigc_watermark = request.watermark;
  if (request.callbackUrl !== undefined) body.callback_url = request.callbackUrl;
  unmappedFields(out, request, MAPPED, body);
  out.extensions(request.extensions, "", body);
  return { method: "POST", path: GENERATION, body };
}

// --- Answers ----------------------------------------------------------------------------------

function readTask(http: AiHttpResponse): GenerationTask {
  checkAnswer(http, API);
  const body = answerBody(http, API);
  const fields = new Fields(body, "body");
  const nested = isRecord(fields.get("task"));
  const base = nested ? ["task"] : [];
  const task: GenerationTask = {};
  let id = fields.string(...base, "id");
  let start = false;
  if (!nested && id === undefined) {
    // The start answers with { task_id } alone.
    id = fields.string("task_id");
    start = id !== undefined && fields.get("status") === undefined;
  }
  if (id !== undefined) task.id = id;
  const model = fields.string(...base, "model");
  if (model !== undefined) task.model = model;
  const reported = fields.get(...base, "status");
  const parsed = STATUSES.parse(reported);
  if (parsed.status !== undefined) task.status = parsed.status;
  if (reported !== undefined && !parsed.keep) fields.take(...base, "status");
  if (start) task.status = "queued";
  const created = fields.number(...base, "created_at");
  if (created !== undefined) task.createdAt = created;
  const updated = fields.number(...base, "updated_at");
  if (updated !== undefined) task.updatedAt = updated;

  const url = fields.string(...base, "content", "url");
  if (url !== undefined) {
    const output: GenerationMediaOutput = { type: "video", media: { type: "url", url } };
    // The task's duration is its video's once it has one.
    const duration = fields.get(...base, "duration");
    if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0) {
      fields.take(...base, "duration");
      output.duration = duration;
    }
    task.outputs = [output];
  }

  if (isRecord(fields.get(...base, "error"))) {
    const message = fields.string(...base, "error", "message");
    const code = fields.string(...base, "error", "code");
    if (message !== undefined || code !== undefined) {
      const error: AiError = { message: message ?? "" };
      if (code !== undefined) {
        error.code = code;
        if (MODERATION_CODES.has(code)) error.type = "content_filter";
      }
      task.error = error;
    }
  }

  const usage = fields.record(...base, "usage");
  if (usage !== undefined) {
    fields.take(...base, "usage");
    const inner = new Fields(usage, `body.${[...base, "usage"].join(".")}`);
    task.usage = {};
    const input = inner.number("prompt_tokens");
    if (input !== undefined) task.usage.inputTokens = input;
    const output = inner.number("completion_tokens");
    if (output !== undefined) task.usage.outputTokens = output;
    const total = inner.number("total_tokens");
    if (total !== undefined) task.usage.totalTokens = total;
    extend(task.usage, API, inner.rest());
  }

  const rest = fields.rest();
  extend(task, API, nested || start ? rest : { ...rest, response_format: "flat" });
  return task;
}

/** Settles the fields of a task that an answer has no field for, which are details. */
function dropFields(
  out: Output,
  task: GenerationTask,
  keys: readonly (keyof GenerationTask)[],
  target: Record<string, unknown>,
): void {
  for (const key of keys) {
    if (task[key] !== undefined) settle(out, key, task[key], "drop", target);
  }
}

/** The answer to the request that started a task: `{ task_id }`, which reads as `queued`. */
function writeStart(
  task: GenerationTask,
  out: Output,
  extensions: Extensions | undefined,
): AiHttpResponse {
  const body: Record<string, unknown> = {};
  if (task.id !== undefined) body.task_id = task.id;
  else if (at(extensions?.[API], ["task_id"]) === undefined) required(out, "id", body);
  // A task that hasn't ended can start; one that has ended can't be told by { task_id }.
  if (task.status === "running") settle(out, "status", task.status, "drop", body);
  else if (task.status !== undefined && task.status !== "queued") {
    settle(out, "status", task.status, "fail", body);
  }
  for (const [index, output] of (task.outputs ?? []).entries()) {
    const otherwise = output.type === "text" || output.type === "vendor" ? "drop" : "fail";
    const outcome = out.unmapped("item", `outputs[${index}]`, output, otherwise);
    if ("raw" in outcome) {
      if (!isRecord(outcome.raw)) {
        throw invalid(
          `the fallback's raw value for outputs[${index}] must be an object of fields`,
          {
            path: `outputs[${index}]`,
          },
        );
      }
      mergeInto(body, outcome.raw);
    } else if ("replace" in outcome) {
      out.replacement(() => out.unmapped("item", `outputs[${index}]`, outcome.replace, "fail"));
    }
  }
  dropFields(out, task, ["model", "progress", "error", "createdAt", "updatedAt", "usage"], body);
  out.extensions(extensions, "", body);
  return { status: 200, body };
}

function writeTask(
  task: GenerationTask,
  out: Output,
  options: GenerationWriteOptions,
): AiHttpResponse {
  const own = task.extensions?.[API];
  const flat = own?.response_format === "flat";
  const extensions = flat
    ? withOwn(task.extensions, without(own, "response_format"))
    : task.extensions;
  if (options.answer === "start") return writeStart(task, out, extensions);

  const fields = flat ? own : at(own, ["task"]);
  const target: Record<string, unknown> = {};
  if (task.id !== undefined) target.id = task.id;
  else if (at(fields, ["id"]) === undefined) required(out, "id", target);
  if (task.model !== undefined) target.model = task.model;
  let status: string | undefined;
  if (task.status !== undefined) {
    status = STATUSES.value(task.status, at(fields, ["status"]));
    if (status === undefined) settle(out, "status", task.status, "fail", target);
    else target.status = status;
  } else if (at(fields, ["status"]) === undefined) {
    // A status that the reader didn't know stays in the extensions, which write it back.
    required(out, "status", target);
  }
  if (task.createdAt !== undefined) target.created_at = toSeconds(task.createdAt);
  if (task.updatedAt !== undefined) target.updated_at = toSeconds(task.updatedAt);

  let video = false;
  const write = (output: unknown, path: string): void => {
    if (!isRecord(output)) return;
    if (output.type === "vendor" && output.api === API && isRecord(output.value)) {
      mergeInto(target, output.value);
      return;
    }
    const media = output as unknown as GenerationMediaOutput;
    if (!video && media.type === "video" && media.media?.type === "url") {
      video = true;
      put(target, ["content", "url"], media.media.url);
      if (media.duration !== undefined) target.duration = media.duration;
      for (const key of ["width", "height", "seed", "revisedPrompt"] as const) {
        if (media[key] !== undefined) settle(out, `${path}.${key}`, media[key], "drop", target);
      }
      out.extensions(media.extensions, path, target);
      return;
    }
    // Text and other vendors' outputs are details; a task holds one video, by its URL.
    const otherwise = output.type === "text" || output.type === "vendor" ? "drop" : "fail";
    const outcome = out.unmapped("item", path, output, otherwise);
    if ("replace" in outcome) out.replacement(() => write(outcome.replace, path));
    else if ("raw" in outcome) {
      if (!isRecord(outcome.raw)) {
        throw invalid(`the fallback's raw value for ${path} must be an object of fields`, { path });
      }
      mergeInto(target, outcome.raw);
    }
  };
  for (const [index, output] of (task.outputs ?? []).entries()) write(output, `outputs[${index}]`);

  if (task.error !== undefined) {
    const error: Record<string, unknown> = {};
    const code = task.error.code ?? (task.error.type === "content_filter" ? "1026" : undefined);
    if (code !== undefined) error.code = code;
    error.message = task.error.message;
    if (task.error.param !== undefined) {
      settle(out, "error.param", task.error.param, "drop", error);
    }
    if (task.error.status !== undefined) {
      settle(out, "error.status", task.error.status, "drop", error);
    }
    out.extensions(task.error.extensions, "error", error);
    target.error = error;
  }

  if (task.usage !== undefined) {
    const usage: Record<string, unknown> = {};
    if (task.usage.inputTokens !== undefined) usage.prompt_tokens = task.usage.inputTokens;
    if (task.usage.outputTokens !== undefined) usage.completion_tokens = task.usage.outputTokens;
    if (task.usage.totalTokens !== undefined) usage.total_tokens = task.usage.totalTokens;
    out.extensions(task.usage.extensions, "usage", usage);
    target.usage = usage;
  }
  if (task.progress !== undefined) settle(out, "progress", task.progress, "drop", target);

  const body = flat ? target : { task: target };
  out.extensions(extensions, "", body);
  // The status wins over a stale value in the extensions.
  if (status !== undefined) put(body, flat ? ["status"] : ["task", "status"], status);
  return { status: 200, body };
}

function poll(task: GenerationTask): AiHttpRequest {
  return { method: "GET", path: `${QUERY}${segment(idOf(task))}` };
}

function cancel(task: GenerationTask): AiHttpRequest | undefined {
  // MiniMax's DELETE cancels a queued task, and deletes the record of one that has ended.
  if (task.status !== "queued") return undefined;
  return { method: "DELETE", path: `${GENERATION}/${segment(idOf(task))}` };
}

// --- Errors -----------------------------------------------------------------------------------

const ERROR_READ = table<AiErrorType>({
  bad_request_error: "invalid_request",
  authorized_error: "authentication",
  insufficient_balance_error: "billing",
  rate_limit_error: "rate_limit",
  // MiniMax answers sensitive content with 422.
  unprocessable_entity_error: "content_filter",
  overloaded_error: "overloaded",
  server_error: "server",
});

const ERROR_WRITE = table<[string, number]>({
  invalid_request: ["bad_request_error", 400],
  authentication: ["authorized_error", 401],
  billing: ["insufficient_balance_error", 402],
  permission: ["authorized_error", 403],
  not_found: ["bad_request_error", 404],
  too_large: ["bad_request_error", 413],
  rate_limit: ["rate_limit_error", 429],
  overloaded: ["overloaded_error", 529],
  server: ["server_error", 500],
  timeout: ["server_error", 504],
  content_filter: ["unprocessable_entity_error", 422],
} satisfies Record<AiErrorType, [string, number]>);

/** The type that MiniMax gives an HTTP status. */
function typeOf(status: number | undefined): AiErrorType | undefined {
  return status === 422 ? "content_filter" : typeOfStatus(status);
}

function readError(body: unknown, status?: number): AiError {
  const object = isRecord(body) ? body : {};
  const fields = new Fields(object, "body");
  const error: AiError = { message: typeof body === "string" ? body : "" };
  if (object.type === "error") fields.take("type");
  let http = status;
  let type: AiErrorType | undefined;
  if (isRecord(object.error)) {
    error.message = fields.string("error", "message") ?? "";
    const vendor = fields.get("error", "type");
    type = typeof vendor === "string" ? ERROR_READ[vendor] : undefined;
    if (type !== undefined) fields.take("error", "type");
    const code = fields.get("error", "http_code");
    if (
      typeof code === "string" &&
      /^\d{3}$/.test(code) &&
      (http === undefined || Number(code) === http)
    ) {
      fields.take("error", "http_code");
      http = Number(code);
    }
    // The internal code ends the message, in parentheses, such as "invalid params (2013)".
    const internal = /\((\d+)\)$/.exec(error.message)?.[1];
    if (internal !== undefined) error.code = internal;
  }
  type ??= typeOf(http);
  if (type !== undefined) error.type = type;
  if (http !== undefined) error.status = http;
  extend(error, API, fields.rest());
  return error;
}

function writeError(error: AiError): { status: number; body: Record<string, unknown> } {
  const known = error.type === undefined ? undefined : ERROR_WRITE[error.type];
  // The error's own status, where MiniMax gives it the same type, and the type's otherwise.
  const status =
    error.status !== undefined && error.type !== undefined && typeOf(error.status) === error.type
      ? error.status
      : (known?.[1] ?? error.status ?? 500);
  const body: Record<string, unknown> = {
    type: "error",
    error: {
      type: known?.[0] ?? "server_error",
      message: error.message,
      http_code: String(status),
    },
  };
  const own = error.extensions?.[API];
  if (own !== undefined) mergeInto(body, own);
  return { status, body };
}

/** The module of `minimax.videos`. */
export const minimax: GenerationModule = {
  prefix: "/v2",
  readRequest,
  writeRequest,
  readTask,
  writeTask,
  poll,
  cancel,
  readError,
  writeError,
};
