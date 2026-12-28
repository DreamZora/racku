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
  type Extensions,
  extend,
  invalid,
  isRecord,
  keep,
  type Media,
  mergeInto,
  type Output,
  settled,
  TextSchema,
  table,
  type VendorItem,
} from "../common.ts";
import type { AiHttpRequest, AiHttpResponse } from "../http.ts";
import {
  type GenerationInput,
  type GenerationMediaOutput,
  type GenerationRequest,
  type GenerationRole,
  type GenerationTask,
  type GenerationWriteOptions,
  SecondsSchema,
} from "./form.ts";
import {
  answerBody,
  at,
  checkAnswer,
  dropFields,
  Fields,
  fileOf,
  type GenerationModule,
  type InputItem,
  joinExtensions,
  jsonBody,
  mediaOf,
  moderated,
  type OutputItem,
  outputDefault,
  own,
  ownWithout,
  put,
  type RequestField,
  readAspect,
  readTier,
  Statuses,
  segment,
  settleErrorType,
  settleInput,
  settleOutput,
  settleOutputKind,
  startStatus,
  taskExtensions,
  toSeconds,
  typeOfStatus,
  unheldOutputs,
  unmappedFields,
  urlOrDataUrl,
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
  // What the fallback gives for fields goes into the body last, so that no field replaces it.
  const given: Record<string, unknown> = {};
  settleOutputKind(out, request.output, "video", given);
  put(body, ["model"], settled(out, "model", request.model, given, TextSchema));

  const content: unknown[] = [];
  const write = (input: InputItem, path: string): void => {
    if (input.type === "vendor" && input.api === API) {
      content.push(input.value);
      return;
    }
    const known = input as GenerationInput;
    const key = ITEM_OF[known.type];
    let role: string | undefined;
    for (const [vendor, mapped] of Object.entries(ROLES)) {
      if (mapped.type === known.type && mapped.role === known.role) role = vendor;
    }
    const url = key === undefined || role === undefined ? undefined : writeMedia(known.media);
    if (key === undefined || role === undefined || url === undefined) {
      settleInput(out, path, input, write, content);
      return;
    }
    const item: Record<string, unknown> = { type: key };
    put(item, [key, "url"], url);
    item.role = role;
    out.extensions(known.extensions, path, item);
    content.push(item);
  };
  for (const [index, input] of (request.inputs ?? []).entries()) write(input, `inputs[${index}]`);
  // Every request of MiniMax's needs a text item, the prompt, which its requests put first.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#minimax-and-wan
  if (request.prompt !== undefined || !content.some(isText)) {
    const prompt = settled(out, "prompt", request.prompt, given, TextSchema);
    if (prompt !== undefined) content.unshift({ type: "text", text: prompt });
  }
  if (content.length > 0) body.content = content;

  const resolution = settled(out, "resolution", request.resolution, given, TextSchema);
  if (resolution !== undefined) body.resolution = writeTier(resolution, "upper");
  put(
    body,
    ["duration"],
    settled(out, "duration", request.duration, given, SecondsSchema, isSeconds),
  );
  // Text-to-video, whose content is text alone, requires a ratio and has no adaptive one; with
  // frames or references, the ratio may follow the inputs.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#minimax-and-wan
  const textOnly = content.every(isText);
  if (
    request.aspectRatio !== undefined ||
    (textOnly && own(request.extensions, API).ratio === undefined)
  ) {
    const fits = (ratio: string) => !(textOnly && ratio === "auto");
    const ratio = settled(out, "aspectRatio", request.aspectRatio, given, TextSchema, fits);
    if (ratio !== undefined) body.ratio = writeAspect(ratio, "adaptive");
  }
  if (request.audio !== undefined) body.generate_audio = request.audio;
  if (request.watermark !== undefined) body.aigc_watermark = request.watermark;
  if (request.callbackUrl !== undefined) body.callback_url = request.callbackUrl;
  unmappedFields(out, request, MAPPED, given);
  mergeInto(body, given);
  out.extensions(request.extensions, "", body);
  return { method: "POST", path: GENERATION, body };
}

// --- Answers ----------------------------------------------------------------------------------

/** The type that a task's error code says, if it is one of MiniMax's moderation. */
function moderation(code: string | undefined): AiErrorType | undefined {
  return code !== undefined && MODERATION_CODES.has(code) ? "content_filter" : undefined;
}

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
        const type = moderation(code);
        if (type !== undefined) error.type = type;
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

/** The answer to the request that started a task: `{ task_id }`, which reads as `queued`. */
function writeStart(
  task: GenerationTask,
  out: Output,
  extensions: Extensions | undefined,
): AiHttpResponse {
  const body: Record<string, unknown> = {};
  // What the fallback gives for fields goes into the body last, so that no field replaces it.
  const given: Record<string, unknown> = {};
  if (task.id !== undefined || own(extensions, API).task_id === undefined) {
    put(body, ["task_id"], settled(out, "id", task.id, given, TextSchema));
  }
  if (task.status !== undefined) startStatus(out, task.status, given);
  unheldOutputs(out, task.outputs, given);
  const details = ["model", "progress", "error", "createdAt", "updatedAt", "usage"] as const;
  dropFields(out, task, "", details, given);
  mergeInto(body, given);
  out.extensions(extensions, "", body);
  return { status: 200, body };
}

function writeTask(
  task: GenerationTask,
  out: Output,
  options: GenerationWriteOptions,
): AiHttpResponse {
  const mine = own(task.extensions, API);
  const flat = mine.response_format === "flat";
  const extensions = flat ? ownWithout(task.extensions, API, ["response_format"]) : task.extensions;
  if (options.answer === "start") return writeStart(task, out, extensions);

  const fields = flat ? mine : isRecord(mine.task) ? mine.task : {};
  const target: Record<string, unknown> = {};
  // What the fallback gives for fields goes into the target last, so that no field replaces it.
  const given: Record<string, unknown> = {};
  if (task.id !== undefined || fields.id === undefined) {
    put(target, ["id"], settled(out, "id", task.id, given, TextSchema));
  }
  if (task.model !== undefined) target.model = task.model;
  const status = STATUSES.settle(out, task.status, fields.status, given);
  put(target, ["status"], status);
  if (task.createdAt !== undefined) target.created_at = toSeconds(task.createdAt);
  if (task.updatedAt !== undefined) target.updated_at = toSeconds(task.updatedAt);

  let video = false;
  const write = (output: OutputItem, path: string): void => {
    if (output.type === "vendor" && output.api === API && isRecord(output.value)) {
      mergeInto(target, output.value);
      return;
    }
    const media = output as GenerationMediaOutput;
    // A task holds one video, by its URL.
    const taken = video || at(given, ["content", "url"]) !== undefined;
    if (taken || media.type !== "video" || media.media.type !== "url") {
      settleOutput(out, path, output, outputDefault(output), write, (raw) => mergeInto(given, raw));
      return;
    }
    video = true;
    put(target, ["content", "url"], media.media.url);
    if (media.duration !== undefined) target.duration = media.duration;
    dropFields(out, media, path, ["width", "height", "seed", "revisedPrompt"], given);
    joinExtensions(out, media.extensions, path, target, given);
  };
  for (const [index, output] of (task.outputs ?? []).entries()) write(output, `outputs[${index}]`);

  if (task.error !== undefined) {
    const error: Record<string, unknown> = {};
    const details: Record<string, unknown> = {};
    const codeOf = moderated(task.error, "1026");
    put(error, ["code"], settleErrorType(out, task.error.type, codeOf, moderation, details));
    error.message = task.error.message;
    dropFields(out, task.error, "error", ["param", "status"], details);
    mergeInto(error, details);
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
  dropFields(out, task, "", ["progress"], given);
  put(target, ["status"], status);
  mergeInto(target, given);

  const body = flat ? target : { task: target };
  taskExtensions(out, extensions, body, ...(flat ? ["status"] : ["task", "status"]));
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
