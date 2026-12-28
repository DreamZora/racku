/**
 * xAI's images and videos, `xai.images` and `xai.videos`: generations, edits, and extensions; the
 * answers that come at once, deferred requests, and the answers to their polls; and error bodies,
 * which are read in xAI's shape and in OpenAI's, and written in xAI's.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-mappings
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#errors
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#xai
 */
import { readOpenAiError } from "../chat/openai-errors.ts";
import {
  type AiError,
  type AiErrorType,
  extend,
  invalid,
  isRecord,
  keep,
  type Media,
  mapValue,
  mergeInto,
  type Output,
  settle,
  settled,
  TextSchema,
  type VendorItem,
} from "../common.ts";
import type { AiHttpRequest, AiHttpResponse } from "../http.ts";
import type {
  GenerationInput,
  GenerationMediaOutput,
  GenerationRequest,
  GenerationTask,
  GenerationWriteOptions,
} from "./form.ts";
import {
  answerBody,
  at,
  checkAnswer,
  dropFields,
  endStart,
  Fields,
  fileOf,
  fromRawBase64,
  type GenerationModule,
  InputFields,
  type InputItem,
  jsonBody,
  mediaOf,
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
  settleOutput,
  settleOutputKind,
  startStatus,
  statusOf,
  typeOfStatus,
  unmappedFields,
  urlOrDataUrl,
  without,
  writeAspect,
  writeTier,
} from "./shared.ts";

const IMAGES = "xai.images";
const VIDEOS = "xai.videos";

const IMAGE_GENERATIONS = "/images/generations";
const IMAGE_EDITS = "/images/edits";
const VIDEO_GENERATIONS = "/videos/generations";
const VIDEO_EDITS = "/videos/edits";
const VIDEO_EXTENSIONS = "/videos/extensions";

/**
 * xAI's statuses. `pending` covers a task that waits and one that runs, so it reads as `running`,
 * and a queued task is written as `pending`.
 */
const STATUSES = new Statuses([
  ["pending", "running"],
  ["done", "succeeded"],
  ["failed", "failed"],
  ["expired", "failed"],
]);

/** The codes of a failed task's `error`, and the types they read as. */
const ERROR_TYPES = new Map<string, AiErrorType>([
  ["invalid_argument", "invalid_request"],
  ["permission_denied", "permission"],
  ["failed_precondition", "invalid_request"],
  ["service_unavailable", "overloaded"],
  ["internal_error", "server"],
]);

/** The message of the error of a task that xAI let expire, for which xAI sends none. */
const EXPIRED = "The task expired before it ended";
/** The message of the error of a video that xAI's moderation withheld, for which xAI sends none. */
const FILTERED = "xAI's moderation withheld the video";

// --- Media ------------------------------------------------------------------------------------

/** Reads media as xAI takes it, `{ url }` or `{ file_id }`, with the object's other fields. */
function readMedia(
  value: unknown,
  path: string,
): { media: Media; rest?: Record<string, unknown> } | undefined {
  if (!isRecord(value)) return undefined;
  const fields = new Fields(value, path);
  const url = fields.get("url");
  const file = fields.get("file_id");
  let media: Media | undefined;
  // xAI types the field that isn't used as nullable, so a null one stays with the other fields.
  if (typeof url === "string" && (file === undefined || file === null)) {
    media = mediaOf(url);
    if (media !== undefined) fields.take("url");
  } else if (typeof file === "string" && (url === undefined || url === null)) {
    media = { type: "file", id: file, vendor: "xai" };
    fields.take("file_id");
  }
  if (media === undefined) return undefined;
  const rest = fields.rest();
  return rest === undefined ? { media } : { media, rest };
}

/** Writes media as xAI takes it, or `undefined` for media that it can't take. */
function writeMedia(media: Media): Record<string, unknown> | undefined {
  const file = fileOf(media, "xai");
  if (file !== undefined) return { file_id: file };
  const url = urlOrDataUrl(media);
  return url === undefined ? undefined : { url };
}

/**
 * Reads an input, or keeps it as a vendor item, as the vendor fields that it came in, when its
 * media can't be read.
 */
function readInput(
  api: string,
  value: unknown,
  path: string,
  type: GenerationInput["type"],
  role: GenerationInput["role"],
  vendor: Record<string, unknown>,
): GenerationInput | VendorItem {
  const read = readMedia(value, path);
  if (read === undefined) return { type: "vendor", api, value: keep(vendor, path) };
  const input: GenerationInput = { type, role, media: read.media };
  extend(input, api, read.rest);
  return input;
}

// --- Requests ---------------------------------------------------------------------------------

/**
 * Reads the fields that the images and the videos share.
 *
 * @param auto Whether the API has a ratio for the model's choice; without one, a literal `auto`
 *   stays in the extensions, as it came.
 */
function readShared(fields: Fields, request: GenerationRequest, auto: boolean): void {
  const model = fields.string("model");
  if (model !== undefined) request.model = model;
  const prompt = fields.string("prompt");
  if (prompt !== undefined) request.prompt = prompt;
  const ratio = fields.get("aspect_ratio");
  if (typeof ratio === "string" && (auto || ratio !== "auto")) {
    fields.take("aspect_ratio");
    request.aspectRatio = readAspect(ratio);
  }
  const resolution = fields.string("resolution");
  if (resolution !== undefined) request.resolution = readTier(resolution);
  const user = fields.string("user");
  if (user !== undefined) request.userId = user;
}

/** Writes the common fields of an image request; the videos write theirs by endpoint. */
function writeImageFields(
  request: GenerationRequest,
  out: Output,
  body: Record<string, unknown>,
  given: Record<string, unknown>,
): void {
  put(body, ["model"], settled(out, "model", request.model, given, TextSchema));
  if (request.prompt !== undefined) body.prompt = request.prompt;
  if (request.aspectRatio !== undefined) body.aspect_ratio = writeAspect(request.aspectRatio);
  if (request.resolution !== undefined) body.resolution = writeTier(request.resolution, "lower");
  if (request.userId !== undefined) body.user = request.userId;
}

function readImagesRequest(http: AiHttpRequest): GenerationRequest {
  const path = http.path.split("?")[0];
  if (path !== IMAGE_GENERATIONS && path !== IMAGE_EDITS) {
    throw invalid(`${http.path} isn't a path of xAI's images`, { path: http.path });
  }
  const fields = new Fields(jsonBody(http, IMAGES), "body");
  const request: GenerationRequest = { output: "image" };
  readShared(fields, request, true);
  const count = fields.positive("n");
  if (count !== undefined) request.count = count;
  const quality = fields.string("quality");
  if (quality !== undefined) request.quality = quality;

  const inputs: (GenerationInput | VendorItem)[] = [];
  const image = fields.get("image");
  if (image !== undefined) {
    fields.take("image");
    inputs.push(readInput(IMAGES, image, "body.image", "image", "reference", { image }));
  }
  const images = fields.list("images");
  if (images !== undefined) {
    fields.take("images");
    for (const [index, item] of images.entries()) {
      const at = `body.images[${index}]`;
      inputs.push(readInput(IMAGES, item, at, "image", "reference", { images: [item] }));
    }
  }
  if (inputs.length > 0) request.inputs = inputs;
  extend(request, IMAGES, fields.rest());
  return request;
}

const IMAGE_FIELDS: readonly RequestField[] = [
  "model",
  "prompt",
  "count",
  "aspectRatio",
  "resolution",
  "quality",
  "userId",
];

function writeImagesRequest(request: GenerationRequest, out: Output): AiHttpRequest {
  const body: Record<string, unknown> = {};
  // What the fallback gives for fields goes into the body last, so that no field replaces it.
  const given: Record<string, unknown> = {};
  settleOutputKind(out, request.output, "image", given);
  writeImageFields(request, out, body, given);
  if (request.count !== undefined) body.n = request.count;
  if (request.quality !== undefined) body.quality = request.quality;

  // One reference goes as `image`, several as `images`, and a list read as one stays a list.
  let list = false;
  const asList = (own: Record<string, unknown>): Record<string, unknown> => {
    const { image, ...others } = own;
    const images = others.images ?? [];
    if (Array.isArray(others.images)) list = true;
    if (image === undefined || !Array.isArray(images)) return own;
    return { ...others, images: [image, ...images] };
  };
  const held: Record<string, unknown> = {};
  const fields = new InputFields(out, request.inputs, held, given, { shape: asList });
  fields.write((input, path) => {
    const fits = input.type === "image" && input.role === "reference" && fields.joins("images");
    const ref = fits ? writeMedia(input.media) : undefined;
    if (ref === undefined) return false;
    out.extensions(input.extensions, path, ref);
    fields.add("images", [ref]);
    return true;
  });
  const { images, ...others } = held;
  const alone = !list && Array.isArray(images) && images.length === 1;
  mergeInto(body, alone ? { ...others, image: images[0] } : held);

  unmappedFields(out, request, IMAGE_FIELDS, given);
  mergeInto(body, given);
  out.extensions(request.extensions, "", body);
  return { method: "POST", path: fields.used ? IMAGE_EDITS : IMAGE_GENERATIONS, body };
}

/** The fields of a video request that hold a list of inputs; the others hold one each. */
const LIST_INPUTS: readonly string[] = ["reference_images", "reference_audios"];

type VideoEndpoint = typeof VIDEO_GENERATIONS | typeof VIDEO_EDITS | typeof VIDEO_EXTENSIONS;

/**
 * The fields of the form that each video endpoint takes: an edit takes its prompt, model, source,
 * and user, and an extension its prompt, model, source, and duration, the seconds that it adds.
 * None takes `audio`, since xAI's reference and SDK list no field of audio.
 *
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#xai
 * @decision .agents/decisions/261206_070557-ai-audio-by-model-and-wan-edits.md#xai
 */
const VIDEO_FIELDS: Readonly<Record<VideoEndpoint, readonly RequestField[]>> = {
  [VIDEO_GENERATIONS]: [
    "model",
    "prompt",
    "duration",
    "aspectRatio",
    "resolution",
    "userId",
    "operation",
  ],
  [VIDEO_EDITS]: ["model", "prompt", "userId", "operation"],
  [VIDEO_EXTENSIONS]: ["model", "prompt", "duration", "operation"],
};

/** Whether an input of the form is a source that xAI can take. */
function isSource(input: InputItem): boolean {
  const { type, role, media } = input as GenerationInput;
  return type === "video" && role === "source" && writeMedia(media) !== undefined;
}

/**
 * The field of a video request that takes an input at an endpoint, or `undefined` for one that
 * none takes there: a generation takes frames and references, and an edit and an extension take
 * their source only.
 *
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#xai
 */
function slotOf(input: GenerationInput, endpoint: VideoEndpoint): string | undefined {
  if (endpoint !== VIDEO_GENERATIONS) {
    return input.type === "video" && input.role === "source" ? "video" : undefined;
  }
  if (input.type === "image") {
    if (input.role === "first_frame") return "image";
    if (input.role === "last_frame") return "last_frame";
    if (input.role === "reference") return "reference_images";
  }
  if (input.type === "audio" && input.role === "reference") return "reference_audios";
  return undefined;
}

function readVideosRequest(http: AiHttpRequest): GenerationRequest {
  const path = http.path.split("?")[0];
  if (path !== VIDEO_GENERATIONS && path !== VIDEO_EDITS && path !== VIDEO_EXTENSIONS) {
    throw invalid(`${http.path} isn't a path of xAI's videos`, { path: http.path });
  }
  const fields = new Fields(jsonBody(http, VIDEOS), "body");
  const request: GenerationRequest = { output: "video" };
  if (path === VIDEO_EDITS) request.operation = "edit";
  else if (path === VIDEO_EXTENSIONS) request.operation = "extend";
  // xAI's videos have no ratio for the model's choice.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#xai
  readShared(fields, request, false);
  const duration = fields.get("duration");
  if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0) {
    fields.take("duration");
    request.duration = duration;
  }
  // generate_audio, which xAI doesn't list, stays in the extensions, from which it goes back.
  // @decision .agents/decisions/261206_070557-ai-audio-by-model-and-wan-edits.md#xai

  const inputs: (GenerationInput | VendorItem)[] = [];
  const single = (key: string, type: GenerationInput["type"], role: string): void => {
    const value = fields.get(key);
    if (value === undefined) return;
    fields.take(key);
    inputs.push(readInput(VIDEOS, value, `body.${key}`, type, role, { [key]: value }));
  };
  const many = (key: string, type: GenerationInput["type"]): void => {
    const items = fields.list(key);
    if (items === undefined) return;
    fields.take(key);
    for (const [index, item] of items.entries()) {
      const at = `body.${key}[${index}]`;
      inputs.push(readInput(VIDEOS, item, at, type, "reference", { [key]: [item] }));
    }
  };
  single("image", "image", "first_frame");
  single("last_frame", "image", "last_frame");
  many("reference_images", "image");
  many("reference_audios", "audio");
  single("video", "video", "source");
  if (inputs.length > 0) request.inputs = inputs;
  extend(request, VIDEOS, fields.rest());
  return request;
}

function writeVideosRequest(request: GenerationRequest, out: Output): AiHttpRequest {
  const body: Record<string, unknown> = {};
  // The fields that inputs hold go after the form's, and what the fallback gives for fields goes
  // last, so that no field replaces it.
  const extra: Record<string, unknown> = {};
  const given: Record<string, unknown> = {};
  settleOutputKind(out, request.output, "video", given);
  put(body, ["model"], settled(out, "model", request.model, given, TextSchema));

  // The endpoint follows the source, which makes the request an edit, or with `extend` an
  // extension, and decides the inputs and the fields that it takes.
  const inputs = request.inputs ?? [];
  const sourced = request.operation === "extend" ? VIDEO_EXTENSIONS : VIDEO_EDITS;
  const fields = new InputFields(out, inputs, extra, given);
  let source = inputs.some(isSource);
  const endpointOf = () => (source || !fields.free("video") ? sourced : VIDEO_GENERATIONS);
  let placed = false;
  fields.write((input, path) => {
    // A source in the place of another input makes an edit too, unless it comes after a frame or a
    // reference, which an edit doesn't take.
    if (!placed && isSource(input)) source = true;
    const slot = slotOf(input, endpointOf());
    if (slot === undefined) return false;
    const list = LIST_INPUTS.includes(slot);
    const fits = list ? fields.joins(slot) : fields.free(slot);
    const media = fits ? writeMedia(input.media) : undefined;
    if (media === undefined) return false;
    placed = true;
    out.extensions(input.extensions, path, media);
    if (list) fields.add(slot, [media]);
    else fields.put(media, slot);
    return true;
  });

  const endpoint = endpointOf();
  const mapped = VIDEO_FIELDS[endpoint];
  const takes = (field: RequestField): boolean => mapped.includes(field);
  if (request.prompt !== undefined) body.prompt = request.prompt;
  if (request.aspectRatio !== undefined && takes("aspectRatio")) {
    // xAI's videos have no ratio for the model's choice, and use 16:9 without one.
    // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#xai
    const writeRatio = (ratio: string): boolean => {
      if (ratio === "auto") return false;
      body.aspect_ratio = ratio;
      return true;
    };
    mapValue(out, "aspectRatio", request.aspectRatio, "fail", given, writeRatio, TextSchema);
  }
  if (request.resolution !== undefined && takes("resolution")) {
    body.resolution = writeTier(request.resolution, "lower");
  }
  if (request.duration !== undefined && takes("duration")) body.duration = request.duration;
  if (request.userId !== undefined && takes("userId")) body.user = request.userId;
  mergeInto(body, extra);

  // An operation without a source has no endpoint.
  if (request.operation !== undefined && endpoint === VIDEO_GENERATIONS) {
    settle(out, "operation", request.operation, "fail", given);
  }
  unmappedFields(out, request, mapped, given);
  mergeInto(body, given);
  out.extensions(request.extensions, "", body);
  return { method: "POST", path: endpoint, body };
}

// --- Answers ----------------------------------------------------------------------------------

/** Reads a failed task's `error`, `{ code, message }`. */
function readTaskError(value: Record<string, unknown>, api: string): AiError {
  const fields = new Fields(value, "body.error");
  const error: AiError = { message: fields.string("message") ?? "" };
  const code = fields.string("code");
  if (code !== undefined) {
    error.code = code;
    const type = ERROR_TYPES.get(code);
    if (type !== undefined) error.type = type;
  }
  extend(error, api, fields.rest());
  return error;
}

/**
 * The error of a task that xAI let expire: the type `timeout` and the code `expired`, with xAI's
 * own code, if it sent one, in the extensions, which the writer puts back.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-form
 */
function expiry(found: AiError | undefined, api: string): AiError {
  const error: AiError = { message: found?.message ?? EXPIRED, type: "timeout", code: "expired" };
  if (found?.param !== undefined) error.param = found.param;
  if (found?.extensions !== undefined) error.extensions = found.extensions;
  if (found?.code !== undefined && found.code !== "expired") {
    extend(error, api, { code: found.code });
  }
  return error;
}

/** Reports whether an error is the one that the reader made, with nothing that xAI sent. */
function madeByReader(error: AiError, message: string): boolean {
  return (
    error.message === message &&
    error.param === undefined &&
    error.status === undefined &&
    error.extensions === undefined
  );
}

/** The code of a task's error without one, by its type; xAI reports moderation as invalid. */
function defaultCode(type: AiErrorType | undefined): string {
  switch (type) {
    case "invalid_request":
    case "too_large":
    case "content_filter":
      return "invalid_argument";
    case "authentication":
    case "permission":
    case "billing":
      return "permission_denied";
    case "rate_limit":
    case "overloaded":
      return "service_unavailable";
    default:
      return "internal_error";
  }
}

/**
 * Writes a task's `error`, `{ code, message }`; its parameter and HTTP status have no field.
 *
 * @param status The vendor's status of the task, of which `expired` says the error's type.
 */
function writeTaskError(error: AiError, status: unknown, out: Output): Record<string, unknown> {
  const given: Record<string, unknown> = {};
  const codeOf = (type: AiErrorType | undefined) => error.code ?? defaultCode(type);
  const typeOf = (code = "") => (status === "expired" ? "timeout" : ERROR_TYPES.get(code));
  const code = settleErrorType(out, error.type, codeOf, typeOf, given);
  const body: Record<string, unknown> = { code, message: error.message };
  dropFields(out, error, "error", ["param", "status"], given);
  mergeInto(body, given);
  out.extensions(error.extensions, "error", body);
  return body;
}

function readUsage(fields: Fields, task: GenerationTask, api: string): void {
  const usage = fields.record("usage");
  if (usage === undefined) return;
  fields.take("usage");
  const inner = new Fields(usage, "body.usage");
  task.usage = {};
  const input = inner.number("input_tokens");
  if (input !== undefined) task.usage.inputTokens = input;
  const output = inner.number("output_tokens");
  if (output !== undefined) task.usage.outputTokens = output;
  const total = inner.number("total_tokens");
  if (total !== undefined) task.usage.totalTokens = total;
  extend(task.usage, api, inner.rest());
}

function writeUsage(task: GenerationTask, out: Output, body: Record<string, unknown>): void {
  if (task.usage === undefined) return;
  const usage: Record<string, unknown> = {};
  if (task.usage.inputTokens !== undefined) usage.input_tokens = task.usage.inputTokens;
  if (task.usage.outputTokens !== undefined) usage.output_tokens = task.usage.outputTokens;
  if (task.usage.totalTokens !== undefined) usage.total_tokens = task.usage.totalTokens;
  out.extensions(task.usage.extensions, "usage", usage);
  body.usage = usage;
}

/**
 * Reads the `status` and `error` of an answer. A known status that isn't the one the writer
 * writes, such as `expired`, stays in the extensions, and so does one that the reader doesn't
 * know, which leaves `status` out.
 */
function readStatus(
  fields: Fields,
  task: GenerationTask,
  api: string,
  absent: GenerationTask["status"],
): void {
  const error = fields.record("error");
  if (error !== undefined) {
    fields.take("error");
    task.error = readTaskError(error, api);
  }
  const value = fields.get("status");
  // A start that reports no status reads as queued, an answer that comes at once as succeeded.
  if (value === undefined) {
    task.status = absent;
    return;
  }
  const parsed = STATUSES.parse(value);
  if (parsed.status !== undefined) task.status = parsed.status;
  if (!parsed.keep) fields.take("status");
  if (value === "expired") task.error = expiry(task.error, api);
}

/**
 * The vendor's status of a task: `expired` for one that expired, `done` for a video that xAI's
 * moderation withheld, as xAI reports it, `pending` for a queued one, and otherwise the value of
 * the table, the one in the extensions when it reads as the task's status.
 *
 * @param status The task's status, or the one that a fallback gives in its place.
 */
function vendorStatus(
  api: string,
  task: GenerationTask,
  status: string | undefined,
): string | undefined {
  const { status: reported } = own(task.extensions, api);
  const error = status === "failed" ? task.error : undefined;
  if (error?.type === "timeout" && error.code === "expired") return "expired";
  // Only xAI's videos report a withheld output as `done`.
  if (api === VIDEOS && error?.type === "content_filter" && reported === "done") return "done";
  if (status === "queued") return "pending";
  if (status !== undefined) return STATUSES.value(status, reported);
  return task.status === undefined && typeof reported === "string" ? reported : undefined;
}

/**
 * Settles the status of a task, unless the API's extensions hold one that the reader didn't know.
 *
 * @returns The status, or the one that the fallback gives in its place.
 */
function settleStatus(
  out: Output,
  task: GenerationTask,
  given: Record<string, unknown>,
  takes: (status: string) => boolean,
): string | undefined {
  if (task.status === undefined && typeof own(task.extensions, out.api).status === "string") {
    return undefined;
  }
  return settled(out, "status", task.status, given, TextSchema, takes);
}

/** Whether the answer to a poll can say a status: xAI has none for a cancelled task. */
function isReported(status: string): boolean {
  return status === "queued" || STATUSES.value(status) !== undefined;
}

/** Whether the error of a task with a vendor's status is the one that the status implies. */
function impliedError(error: AiError, status: unknown): boolean {
  if (status === "expired") return error.code === "expired" && madeByReader(error, EXPIRED);
  if (status === "done") return error.type === "content_filter" && madeByReader(error, FILTERED);
  return false;
}

/** Reads an image of `data[]`, `url` or `b64_json`, with its `mime_type`. */
function readImage(item: unknown, path: string): GenerationMediaOutput | VendorItem {
  if (!isRecord(item)) return { type: "vendor", api: IMAGES, value: keep(item, path) };
  const fields = new Fields(item, path);
  const mime = fields.get("mime_type");
  const mediaType = typeof mime === "string" ? mime : undefined;
  const b64 = fields.get("b64_json");
  const url = fields.get("url");
  let media: Media | undefined;
  if (typeof b64 === "string" && (url === undefined || url === null)) {
    media = fromRawBase64(b64, mediaType);
    if (media !== undefined) fields.take("b64_json");
  } else if (typeof url === "string" && (b64 === undefined || b64 === null)) {
    const read = mediaOf(url);
    if (read?.type === "url") {
      media = mediaType === undefined ? read : { type: "url", url, mediaType };
      fields.take("url");
    }
  }
  if (media === undefined) return { type: "vendor", api: IMAGES, value: keep(item, path) };
  if (mediaType !== undefined) fields.take("mime_type");
  const output: GenerationMediaOutput = { type: "image", media };
  extend(output, IMAGES, fields.rest());
  return output;
}

function readImagesTask(http: AiHttpResponse): GenerationTask {
  checkAnswer(http, IMAGES);
  const fields = new Fields(answerBody(http, IMAGES), "body");
  const task: GenerationTask = {};
  const id = fields.string("request_id");
  if (id !== undefined) task.id = id;
  const data = fields.list("data");
  if (data !== undefined) {
    fields.take("data");
    task.outputs = data.map((item, index) => readImage(item, `body.data[${index}]`));
  }
  readUsage(fields, task, IMAGES);
  // An answer without an id came at once; a deferred start without a status is queued.
  readStatus(fields, task, IMAGES, id === undefined || data !== undefined ? "succeeded" : "queued");
  extend(task, IMAGES, fields.rest());
  return task;
}

function writeImagesTask(
  task: GenerationTask,
  out: Output,
  options: GenerationWriteOptions,
): AiHttpResponse {
  const start = options.answer === "start";
  const body: Record<string, unknown> = {};
  // What the fallback gives for fields goes into the body last, so that no field replaces it.
  const given: Record<string, unknown> = {};
  // A result that comes at once answers the request itself, and has no id to poll with.
  const comesAtOnce = (status: unknown, id: unknown) =>
    status === "succeeded" && (start || id === undefined);
  const id = comesAtOnce(task.status, task.id)
    ? undefined
    : settled(out, "id", task.id, given, TextSchema);
  const starts = (value: string) =>
    value === "queued" || value === "running" || value === "succeeded";
  const status = settleStatus(out, task, given, start ? starts : isReported);
  const atOnce = comesAtOnce(status, id);
  if (atOnce) dropFields(out, task, "", ["id"], given);
  else {
    put(body, ["request_id"], id);
    // A start without a status reads as queued.
    if (!start || status !== "queued") put(body, ["status"], vendorStatus(IMAGES, task, status));
    if (start) return endStart(out, task, body, given);
  }

  const data: unknown[] = [];
  const write = (output: OutputItem, path: string): void => {
    if (output.type === "vendor" && output.api === IMAGES) {
      data.push(output.value);
      return;
    }
    const image = output as GenerationMediaOutput;
    const media = image.type === "image" ? image.media : undefined;
    let item: Record<string, unknown> | undefined;
    if (media?.type === "data") {
      item = { b64_json: media.data.toBase64(), mime_type: media.mediaType };
    } else if (media?.type === "url") {
      item =
        media.mediaType === undefined
          ? { url: media.url }
          : { url: media.url, mime_type: media.mediaType };
    }
    if (item === undefined) {
      settleOutput(out, path, output, outputDefault(output, IMAGES), write, data);
      return;
    }
    const details = ["width", "height", "duration", "seed", "revisedPrompt"] as const;
    dropFields(out, image, path, details, item);
    out.extensions(image.extensions, path, item);
    data.push(item);
  };
  for (const [index, output] of (task.outputs ?? []).entries()) write(output, `outputs[${index}]`);
  if (task.outputs !== undefined || status === "succeeded") body.data = data;

  // The fields that the writer writes itself, which a stale extension mustn't replace.
  const written = ["status"];
  if (atOnce) dropFields(out, task, "", ["error"], given);
  else if (task.error !== undefined && !impliedError(task.error, body.status)) {
    body.error = writeTaskError(task.error, body.status, out);
    written.push("error");
  }
  writeUsage(task, out, body);
  dropFields(out, task, "", ["model", "progress", "createdAt", "updatedAt"], given);
  mergeInto(body, given);
  // xAI answers a poll of a task that hasn't ended with 202.
  const pending = body.status === "pending";
  out.extensions(ownWithout(task.extensions, IMAGES, written), "", body);
  return { status: pending ? 202 : 200, body };
}

/** Reads the `video` of a poll, or `undefined` when it has no URL, as when moderation withheld it. */
function readVideo(value: Record<string, unknown>): GenerationMediaOutput | undefined {
  const fields = new Fields(value, "body.video");
  const url = fields.get("url");
  const media = typeof url === "string" ? mediaOf(url) : undefined;
  if (media?.type !== "url") return undefined;
  fields.take("url");
  const output: GenerationMediaOutput = { type: "video", media };
  const duration = fields.get("duration");
  if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0) {
    fields.take("duration");
    output.duration = duration;
  }
  extend(output, VIDEOS, fields.rest());
  return output;
}

/** Whether an answer has no body: none, the `null` of JSON without bytes, or no bytes. */
function bodiless(body: unknown): boolean {
  return (
    body === undefined ||
    body === null ||
    body === "" ||
    (body instanceof Uint8Array && body.byteLength === 0)
  );
}

function readVideosTask(http: AiHttpResponse): GenerationTask {
  checkAnswer(http, VIDEOS);
  // A poll of a video that hasn't ended answers 202, with or without a body, and every answer
  // below 400 reads as a task: one without a body is pending, as xAI's SDK reads it.
  // @decision .agents/decisions/261128_063814-ai-generation-formats.md#apis-and-functions
  if (http.status === 202 && bodiless(http.body)) return { status: "running" };
  const fields = new Fields(answerBody(http, VIDEOS), "body");
  const task: GenerationTask = {};
  const id = fields.string("request_id");
  if (id !== undefined) task.id = id;
  const model = fields.string("model");
  if (model !== undefined) task.model = model;
  const progress = fields.get("progress");
  if (typeof progress === "number" && progress >= 0 && progress <= 100) {
    fields.take("progress");
    task.progress = progress / 100;
  }
  const video = fields.record("video");
  // A video that doesn't respect xAI's moderation comes without its URL.
  const withheld = video?.respect_moderation === false;
  if (video !== undefined) {
    const output = readVideo(video);
    if (output !== undefined) {
      fields.take("video");
      task.outputs = [output];
    }
  }
  readUsage(fields, task, VIDEOS);
  readStatus(fields, task, VIDEOS, "queued");
  if (task.status === "succeeded" && withheld) {
    // A video that the vendor filtered fails the task; `done` stays in the extensions.
    task.status = "failed";
    task.error ??= { message: FILTERED, type: "content_filter" };
    extend(task, VIDEOS, { status: "done" });
  }
  extend(task, VIDEOS, fields.rest());
  return task;
}

function writeVideosTask(
  task: GenerationTask,
  out: Output,
  options: GenerationWriteOptions,
): AiHttpResponse {
  const body: Record<string, unknown> = {};
  // What the fallback gives for fields goes into the body last, so that no field replaces it.
  const given: Record<string, unknown> = {};
  if (options.answer === "start") {
    put(body, ["request_id"], settled(out, "id", task.id, given, TextSchema));
    startStatus(out, task.status, given);
    return endStart(out, task, body, given);
  }
  // A poll's answer has no id: the client polls with the one that its start answered.
  dropFields(out, task, "", ["id"], given);
  const status = settleStatus(out, task, given, isReported);
  put(body, ["status"], vendorStatus(VIDEOS, task, status));
  if (task.progress !== undefined) body.progress = Math.round(task.progress * 100);
  if (task.model !== undefined) body.model = task.model;

  let video: Record<string, unknown> | undefined;
  const write = (output: OutputItem, path: string): void => {
    if (output.type === "vendor" && output.api === VIDEOS && isRecord(output.value)) {
      mergeInto(body, output.value);
      return;
    }
    const known = output as GenerationMediaOutput;
    const taken = video !== undefined || at(given, ["video", "url"]) !== undefined;
    const media = known.type === "video" && !taken ? known.media : undefined;
    if (media?.type !== "url") {
      const otherwise = outputDefault(output, VIDEOS);
      settleOutput(out, path, output, otherwise, write, (raw) => mergeInto(given, raw));
      return;
    }
    // A video that is there passed xAI's moderation; a withheld one keeps its false.
    const item: Record<string, unknown> = { url: media.url };
    if (known.duration !== undefined) item.duration = known.duration;
    item.respect_moderation = true;
    dropFields(out, known, path, ["width", "height", "seed", "revisedPrompt"], item);
    out.extensions(known.extensions, path, item);
    video = item;
  };
  for (const [index, output] of (task.outputs ?? []).entries()) write(output, `outputs[${index}]`);
  if (video !== undefined) body.video = video;

  // The fields that the writer writes itself, which a stale extension mustn't replace.
  const written = ["status"];
  if (task.error !== undefined && !impliedError(task.error, body.status)) {
    body.error = writeTaskError(task.error, body.status, out);
    written.push("error");
  }
  writeUsage(task, out, body);
  dropFields(out, task, "", ["createdAt", "updatedAt"], given);
  mergeInto(body, given);
  out.extensions(ownWithout(task.extensions, VIDEOS, written), "", body);
  return { status: 200, body };
}

// --- Polls ------------------------------------------------------------------------------------

/** The id that polls a task, which every deferred task has. */
function idOf(task: GenerationTask, api: string): string {
  if (typeof task.id !== "string") {
    throw invalid(`a task of ${api} has the request_id that polls it`, { api });
  }
  return task.id;
}

// --- Errors -----------------------------------------------------------------------------------

/**
 * Reads an error body of xAI: its own shape, `{ code, error }` with the message in `error`, or
 * OpenAI's, which reads as for OpenAI. `529` reads as `overloaded`, as xAI's SDK reads it.
 *
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#xai
 */
function readError(api: string, body: unknown, status?: number): AiError {
  if (!isRecord(body) || typeof body.error !== "string") {
    const error = readOpenAiError(api, body, status);
    if (error.type === undefined && status === 529) error.type = "overloaded";
    return error;
  }
  const fields = new Fields(body, "body");
  const error: AiError = { message: fields.string("error") ?? "" };
  const code = fields.string("code");
  if (code !== undefined) error.code = code;
  const type = typeOfStatus(status);
  if (type !== undefined) error.type = type;
  if (status !== undefined) error.status = status;
  extend(error, api, fields.rest());
  return error;
}

/**
 * Writes an error in xAI's shape, with the error's own status where it reads as the error's type,
 * and the type's status otherwise.
 *
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#xai
 */
function writeError(
  api: string,
  error: AiError,
): { status: number; body: Record<string, unknown> } {
  const status =
    error.status !== undefined && typeOfStatus(error.status) === error.type
      ? error.status
      : statusOf(error);
  const body: Record<string, unknown> = {};
  if (error.code !== undefined) body.code = error.code;
  body.error = error.message;
  // The fields that the writer writes itself, which an extension mustn't replace, such as the
  // `error` object that an error read in OpenAI's shape keeps.
  const own = error.extensions?.[api];
  const rest = own === undefined ? undefined : without(own, ...Object.keys(body));
  if (rest !== undefined) mergeInto(body, rest);
  return { status, body };
}

/** The module of `xai.images`. */
export const xaiImages: GenerationModule = {
  prefix: "/v1",
  readRequest: readImagesRequest,
  writeRequest: writeImagesRequest,
  readTask: readImagesTask,
  writeTask: writeImagesTask,
  // A task without an id answered at once, and only deferred requests have a poll.
  poll: (task) =>
    task.id === undefined
      ? undefined
      : { method: "GET", path: `/images/${segment(idOf(task, IMAGES))}` },
  cancel: () => undefined,
  readError: (body, status) => readError(IMAGES, body, status),
  writeError: (error) => writeError(IMAGES, error),
};

/** The module of `xai.videos`. */
export const xaiVideos: GenerationModule = {
  prefix: "/v1",
  readRequest: readVideosRequest,
  writeRequest: writeVideosRequest,
  readTask: readVideosTask,
  writeTask: writeVideosTask,
  poll: (task) => ({ method: "GET", path: `/videos/${segment(idOf(task, VIDEOS))}` }),
  cancel: () => undefined,
  readError: (body, status) => readError(VIDEOS, body, status),
  writeError: (error) => writeError(VIDEOS, error),
};
