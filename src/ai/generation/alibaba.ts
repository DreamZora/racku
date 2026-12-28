/**
 * Wan 2.7 and later, and HappyHorse, on Alibaba Cloud Model Studio, `alibaba.videos`: the
 * request that starts a task, with its inputs in `input.media`, the answers to it and to each
 * poll, the cancel of a pending task, and the errors.
 *
 * The fields of the older protocol of Wan 2.6 and before, such as `input.img_url` and
 * `parameters.size`, stay in the extensions, so `width` and `height` have no field.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-mappings
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-connector
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#minimax-and-wan
 * @decision .agents/decisions/261206_070557-ai-audio-by-model-and-wan-edits.md#wan
 */
import {
  type AiError,
  type AiErrorType,
  extend,
  invalid,
  isRecord,
  keep,
  mapValue,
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
  SecondsSchema,
} from "./form.ts";
import {
  answerBody,
  checkAnswer,
  dropFields,
  Fields,
  fromUtc8,
  type GenerationModule,
  type InputItem,
  joinExtensions,
  jsonBody,
  mediaOf,
  moderated,
  type OutputItem,
  outputDefault,
  own,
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
  taskExtensions,
  toUtc8,
  typeOfStatus,
  unmappedFields,
  urlOrDataUrl,
  writeAspect,
  writeTier,
} from "./shared.ts";

const API = "alibaba.videos";
const SYNTHESIS = "/services/aigc/video-generation/video-synthesis";
const TASKS = "/tasks/";

const STATUSES = new Statuses([
  ["PENDING", "queued"],
  ["RUNNING", "running"],
  ["SUCCEEDED", "succeeded"],
  ["FAILED", "failed"],
  ["CANCELED", "cancelled"],
  // Alibaba doesn't know the task, or no longer: it keeps tasks for 24 hours.
  ["UNKNOWN", "failed"],
]);

type MediaKind = "image" | "video" | "audio";

/** The types of the items of `input.media`, and the inputs they read as. */
const MEDIA = table<{ type: MediaKind; role: GenerationRole }>({
  first_frame: { type: "image", role: "first_frame" },
  last_frame: { type: "image", role: "last_frame" },
  reference_image: { type: "image", role: "reference" },
  reference_video: { type: "video", role: "reference" },
  reference_audio: { type: "audio", role: "reference" },
  // The video that Alibaba's video edits change.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#minimax-and-wan
  video: { type: "video", role: "source" },
});

/** The codes of Alibaba's errors whose type their HTTP status doesn't tell. */
const CODE_TYPES = table<AiErrorType>({
  // Alibaba's moderation, which it calls data inspection.
  DataInspectionFailed: "content_filter",
  data_inspection_failed: "content_filter",
  IPInfringementSuspect: "content_filter",
  CustomRoleBlocked: "content_filter",
  Arrearage: "billing",
  "BadRequest.TooLarge": "too_large",
  RequestTimeOut: "timeout",
});

// --- Helpers ----------------------------------------------------------------------------------

/** The id that polls and cancels a task. */
function idOf(task: GenerationTask): string {
  if (typeof task.id !== "string" || task.id === "") {
    throw invalid(`a task of ${API} needs the task_id that Alibaba gave it`, { api: API });
  }
  return task.id;
}

/** A duration that Wan takes: whole seconds. Its `-1`, the model's choice, stays an extension. */
function isSeconds(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** Whether a value holds a URL of Alibaba's temporary storage, `oss://`. */
function mentionsOss(value: unknown): boolean {
  if (typeof value === "string") return value.startsWith("oss://");
  if (Array.isArray(value)) return value.some(mentionsOss);
  return isRecord(value) && Object.values(value).some(mentionsOss);
}

// --- Requests ---------------------------------------------------------------------------------

/** The URL of an item of `input.media`: images take data URLs too, videos and audio don't. */
function urlOf(input: GenerationInput): string | undefined {
  if (input.type === "image") return urlOrDataUrl(input.media);
  return input.media.type === "url" ? input.media.url : undefined;
}

/**
 * Whether the items of `input.media` make an edit: one of the type `video`, which
 * `wan2.7-videoedit` edits, whatever wrote it, an input, a vendor item, or a fallback.
 *
 * @decision .agents/decisions/261206_070557-ai-audio-by-model-and-wan-edits.md#wan
 */
function isEdit(media: readonly unknown[]): boolean {
  return media.some((item) => isRecord(item) && item.type === "video");
}

/** Reads an item of `input.media` as an input, or as a vendor item when it doesn't map. */
function readMedia(item: unknown, path: string): GenerationInput | VendorItem {
  if (isRecord(item) && typeof item.type === "string" && typeof item.url === "string") {
    const kind = MEDIA[item.type];
    const media = kind === undefined ? undefined : mediaOf(item.url);
    // Images come as URLs or data URLs, and videos and audio only as URLs.
    if (
      kind !== undefined &&
      media !== undefined &&
      (kind.type === "image" || media.type === "url")
    ) {
      const fields = new Fields(item, path);
      fields.take("type");
      fields.take("url");
      const input: GenerationInput = { type: kind.type, role: kind.role, media };
      extend(input, API, fields.rest());
      return input;
    }
  }
  return { type: "vendor", api: API, value: keep(item, path) };
}

function readRequest(http: AiHttpRequest): GenerationRequest {
  if (http.path.split("?")[0] !== SYNTHESIS) {
    throw invalid(`${http.path} isn't the path of Alibaba's video synthesis`, { path: http.path });
  }
  const fields = new Fields(jsonBody(http, API), "body");
  const request: GenerationRequest = { output: "video" };
  const model = fields.string("model");
  if (model !== undefined) request.model = model;
  const prompt = fields.string("input", "prompt");
  if (prompt !== undefined) request.prompt = prompt;
  const negative = fields.string("input", "negative_prompt");
  if (negative !== undefined) request.negativePrompt = negative;
  const media = fields.list("input", "media");
  if (media !== undefined && media.length > 0) {
    fields.take("input", "media");
    request.inputs = media.map((item, index) => readMedia(item, `body.input.media[${index}]`));
  }
  // An edit reads as one, so that a conversion edits its source too.
  const edit = isEdit(media ?? []);
  if (edit) request.operation = "edit";
  const resolution = fields.string("parameters", "resolution");
  if (resolution !== undefined) request.resolution = readTier(resolution);
  const ratio = fields.string("parameters", "ratio");
  if (ratio !== undefined) request.aspectRatio = readAspect(ratio, "adaptive");
  const duration = fields.get("parameters", "duration");
  if (isSeconds(duration)) {
    fields.take("parameters", "duration");
    request.duration = duration;
  }
  const seed = fields.integer("parameters", "seed");
  if (seed !== undefined) request.seed = seed;
  // An edit's audio stays, since wan2.7-videoedit lists none, and the writer fails it there.
  const audio = edit ? undefined : fields.boolean("parameters", "audio");
  if (audio !== undefined) request.audio = audio;
  const rewrite = fields.boolean("parameters", "prompt_extend");
  if (rewrite !== undefined) request.enhancePrompt = rewrite;
  const watermark = fields.boolean("parameters", "watermark");
  if (watermark !== undefined) request.watermark = watermark;
  extend(request, API, fields.rest());
  return request;
}

const MAPPED: readonly RequestField[] = [
  "model",
  "prompt",
  "negativePrompt",
  "resolution",
  "aspectRatio",
  "duration",
  "seed",
  "audio",
  "enhancePrompt",
  "watermark",
];

/** The fields that an edit maps: no audio, which the page of `wan2.7-videoedit` doesn't list. */
const EDIT_MAPPED: readonly RequestField[] = MAPPED.filter((field) => field !== "audio");

function writeRequest(request: GenerationRequest, out: Output): AiHttpRequest {
  const body: Record<string, unknown> = {};
  // What the fallback gives for fields goes into the body last, so that no field replaces it.
  const given: Record<string, unknown> = {};
  settleOutputKind(out, request.output, "video", given);
  put(body, ["model"], settled(out, "model", request.model, given, TextSchema));
  put(body, ["input", "prompt"], request.prompt);
  put(body, ["input", "negative_prompt"], request.negativePrompt);

  const media: unknown[] = [];
  const write = (input: InputItem, path: string): void => {
    if (input.type === "vendor" && input.api === API) {
      media.push(input.value);
      return;
    }
    const known = input as GenerationInput;
    let type: string | undefined;
    for (const [vendor, mapped] of Object.entries(MEDIA)) {
      if (mapped.type === known.type && mapped.role === known.role) type = vendor;
    }
    const url = type === undefined ? undefined : urlOf(known);
    if (type === undefined || url === undefined) {
      settleInput(out, path, input, write, media);
      return;
    }
    const item: Record<string, unknown> = { type, url };
    out.extensions(known.extensions, path, item);
    media.push(item);
  };
  for (const [index, input] of (request.inputs ?? []).entries()) write(input, `inputs[${index}]`);
  if (media.length > 0) put(body, ["input", "media"], media);
  const edit = isEdit(media);

  if (request.resolution !== undefined) {
    put(body, ["parameters", "resolution"], writeTier(request.resolution, "upper"));
  }
  if (request.aspectRatio !== undefined) {
    put(body, ["parameters", "ratio"], writeAspect(request.aspectRatio, "adaptive"));
  }
  if (request.duration !== undefined) {
    const writeSeconds = (seconds: number): boolean => {
      if (!isSeconds(seconds)) return false;
      put(body, ["parameters", "duration"], seconds);
      return true;
    };
    mapValue(out, "duration", request.duration, "fail", given, writeSeconds, SecondsSchema);
  }
  put(body, ["parameters", "seed"], request.seed);
  if (!edit) put(body, ["parameters", "audio"], request.audio);
  put(body, ["parameters", "prompt_extend"], request.enhancePrompt);
  put(body, ["parameters", "watermark"], request.watermark);
  // The video of an edit makes it one, so its operation of edit needs no field.
  // @decision .agents/decisions/261206_070557-ai-audio-by-model-and-wan-edits.md#wan
  const fits = (field: RequestField, value: unknown) =>
    edit && field === "operation" && value === "edit";
  unmappedFields(out, request, edit ? EDIT_MAPPED : MAPPED, given, fits);
  mergeInto(body, given);
  out.extensions(request.extensions, "", body);

  // Model Studio answers only asynchronously, and resolves its oss:// URLs only when asked to.
  const headers: Record<string, string> = { "x-dashscope-async": "enable" };
  if (mentionsOss(body)) headers["x-dashscope-ossresourceresolve"] = "enable";
  return { method: "POST", path: SYNTHESIS, headers, body };
}

// --- Answers ----------------------------------------------------------------------------------

function readTask(http: AiHttpResponse): GenerationTask {
  checkAnswer(http, API);
  const fields = new Fields(answerBody(http, API), "body");
  const task: GenerationTask = {};
  const id = fields.string("output", "task_id");
  if (id !== undefined) task.id = id;
  const reported = fields.get("output", "task_status");
  const parsed = STATUSES.parse(reported);
  if (parsed.status !== undefined) task.status = parsed.status;
  if (reported !== undefined && !parsed.keep) fields.take("output", "task_status");
  const submitted = fields.get("output", "submit_time");
  const created = typeof submitted === "string" ? fromUtc8(submitted) : undefined;
  if (created !== undefined) {
    fields.take("output", "submit_time");
    task.createdAt = created;
  }
  const ended = fields.get("output", "end_time");
  const updated = typeof ended === "string" ? fromUtc8(ended) : undefined;
  if (updated !== undefined) {
    fields.take("output", "end_time");
    task.updatedAt = updated;
  }
  const url = fields.string("output", "video_url");
  if (url !== undefined) {
    const output: GenerationMediaOutput = { type: "video", media: { type: "url", url } };
    const revised = fields.string("output", "actual_prompt");
    if (revised !== undefined) output.revisedPrompt = revised;
    task.outputs = [output];
  }
  const code = fields.string("output", "code");
  const message = fields.string("output", "message");
  if (code !== undefined || message !== undefined || reported === "UNKNOWN") {
    const error: AiError = { message: message ?? "" };
    if (code !== undefined) error.code = code;
    const type = reported === "UNKNOWN" ? "not_found" : errorType(code, undefined);
    if (type !== undefined) error.type = type;
    task.error = error;
  }
  extend(task, API, fields.rest());
  return task;
}

/** Writes a task as the answer to a start or a poll, which have the same shape. */
function writeTask(task: GenerationTask, out: Output): AiHttpResponse {
  const mine = own(task.extensions, API).output;
  const reported = isRecord(mine) ? mine : {};
  const output: Record<string, unknown> = {};
  const body: Record<string, unknown> = { output };
  // What the fallback gives for fields goes into the output last, so that no field replaces it.
  const given: Record<string, unknown> = {};
  if (task.id !== undefined || reported.task_id === undefined) {
    put(output, ["task_id"], settled(out, "id", task.id, given, TextSchema));
  }
  const value = STATUSES.settle(out, task.status, reported.task_status, given);
  // Alibaba reports a task that it doesn't know as UNKNOWN.
  const unknown = value === "FAILED" && reported.task_status === undefined;
  const statusOf = (type: AiErrorType | undefined) =>
    unknown && type === "not_found" ? "UNKNOWN" : value;
  let status = statusOf(task.error?.type);
  put(output, ["task_status"], status);
  if (task.createdAt !== undefined) output.submit_time = toUtc8(task.createdAt);
  if (task.updatedAt !== undefined) output.end_time = toUtc8(task.updatedAt);

  let video = false;
  const write = (item: OutputItem, path: string): void => {
    if (item.type === "vendor" && item.api === API && isRecord(item.value)) {
      mergeInto(output, item.value);
      return;
    }
    const media = item as GenerationMediaOutput;
    // A task holds one video, by its URL.
    const taken = video || given.video_url !== undefined;
    if (taken || media.type !== "video" || media.media.type !== "url") {
      settleOutput(out, path, item, outputDefault(item), write, (raw) => mergeInto(given, raw));
      return;
    }
    video = true;
    output.video_url = media.media.url;
    if (media.revisedPrompt !== undefined) output.actual_prompt = media.revisedPrompt;
    dropFields(out, media, path, ["width", "height", "duration", "seed"], given);
    joinExtensions(out, media.extensions, path, output, given);
  };
  for (const [index, item] of (task.outputs ?? []).entries()) write(item, `outputs[${index}]`);

  const error = task.error;
  if (error !== undefined) {
    const codeOf = moderated(error, "DataInspectionFailed");
    // The type that a fallback gives decides the status as the error's does.
    const said = settleErrorType(
      out,
      error.type,
      (type) => ({ status: statusOf(type), code: codeOf(type) }),
      (as) => (as.status === "UNKNOWN" ? "not_found" : errorType(as.code, undefined)),
      given,
    );
    const { code } = said;
    status = said.status;
    if (code !== undefined) output.code = code;
    if (code !== undefined || error.message !== "") output.message = error.message;
    dropFields(out, error, "error", ["param", "status"], given);
    joinExtensions(out, error.extensions, "error", output, given);
  }
  put(output, ["task_status"], status);
  mergeInto(output, given);
  dropFields(out, task, "", ["model", "progress", "usage"], body);
  taskExtensions(out, task.extensions, body, "output", "task_status");
  return { status: 200, body };
}

function poll(task: GenerationTask): AiHttpRequest {
  return { method: "GET", path: `${TASKS}${segment(idOf(task))}` };
}

function cancel(task: GenerationTask): AiHttpRequest | undefined {
  // Alibaba cancels only a task that is still pending.
  if (task.status !== "queued") return undefined;
  return { method: "POST", path: `${TASKS}${segment(idOf(task))}/cancel` };
}

// --- Errors -----------------------------------------------------------------------------------

const ERROR_WRITE = table<[string, number]>({
  invalid_request: ["InvalidParameter", 400],
  authentication: ["InvalidApiKey", 401],
  billing: ["Arrearage", 400],
  permission: ["AccessDenied", 403],
  not_found: ["ModelNotFound", 404],
  too_large: ["BadRequest.TooLarge", 400],
  rate_limit: ["Throttling.RateQuota", 429],
  overloaded: ["ServiceUnavailable", 503],
  server: ["InternalError", 500],
  timeout: ["RequestTimeOut", 500],
  content_filter: ["DataInspectionFailed", 400],
} satisfies Record<AiErrorType, [string, number]>);

/** The type that Alibaba gives an error, by its code and HTTP status. */
function errorType(code: string | undefined, status: number | undefined): AiErrorType | undefined {
  return (code === undefined ? undefined : CODE_TYPES[code]) ?? typeOfStatus(status);
}

function readError(body: unknown, status?: number): AiError {
  const fields = new Fields(isRecord(body) ? body : {}, "body");
  const error: AiError = { message: typeof body === "string" ? body : "" };
  const message = fields.string("message");
  if (message !== undefined) error.message = message;
  const code = fields.string("code");
  if (code !== undefined) error.code = code;
  const type = errorType(code, status);
  if (type !== undefined) error.type = type;
  if (status !== undefined) error.status = status;
  extend(error, API, fields.rest());
  return error;
}

function writeError(error: AiError): { status: number; body: Record<string, unknown> } {
  const known = error.type === undefined ? undefined : ERROR_WRITE[error.type];
  const code = error.code ?? known?.[0];
  // The error's own status, where Alibaba gives it the same type, and the type's otherwise.
  const status =
    error.status !== undefined &&
    error.type !== undefined &&
    errorType(code, error.status) === error.type
      ? error.status
      : (known?.[1] ?? error.status ?? 500);
  const body: Record<string, unknown> = {};
  if (code !== undefined) body.code = code;
  body.message = error.message;
  const own = error.extensions?.[API];
  if (own !== undefined) mergeInto(body, own);
  return { status, body };
}

/** The module of `alibaba.videos`. */
export const alibaba: GenerationModule = {
  prefix: "/v1",
  readRequest,
  writeRequest,
  readTask,
  writeTask,
  poll,
  cancel,
  readError,
  writeError,
};
