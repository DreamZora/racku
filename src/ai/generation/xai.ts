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
  type Extensions,
  extend,
  invalid,
  isRecord,
  keep,
  type Media,
  mergeInto,
  type Output,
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
  checkAnswer,
  Fields,
  fileOf,
  fromRawBase64,
  type GenerationModule,
  jsonBody,
  mapValue,
  mediaOf,
  type RequestField,
  readAspect,
  readTier,
  required,
  Statuses,
  segment,
  settle,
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

/**
 * Settles an input or an output without an equivalent: a replacement is written once, and a raw
 * value, an object of vendor fields, is applied as the module applies its vendor items.
 */
function settleItem(
  out: Output,
  path: string,
  item: unknown,
  otherwise: "drop" | "fail",
  write: (replacement: unknown) => void,
  raw: (fields: Record<string, unknown>) => void,
): void {
  const outcome = out.unmapped("item", path, item, otherwise);
  if ("replace" in outcome) out.replacement(() => write(outcome.replace));
  else if ("raw" in outcome) {
    if (!isRecord(outcome.raw)) {
      throw invalid(`the fallback's raw value for ${path} must be an object of fields`, { path });
    }
    raw(outcome.raw);
  }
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
): void {
  if (request.model === undefined) required(out, "model", body);
  else body.model = request.model;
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
  if (request.output !== "image") settle(out, "output", request.output, "fail", body);
  writeImageFields(request, out, body);
  if (request.count !== undefined) body.n = request.count;
  if (request.quality !== undefined) body.quality = request.quality;

  // One reference goes as `image`, several as `images`, and a list read as one stays a list.
  const refs: unknown[] = [];
  let list = false;
  let edit = false;
  const vendor = (value: Record<string, unknown>): void => {
    edit = true;
    if (Object.hasOwn(value, "image")) refs.push(value.image);
    if (Array.isArray(value.images)) {
      refs.push(...value.images);
      list = true;
    }
    const others = without(value, "image", "images");
    if (others !== undefined) mergeInto(body, others);
  };
  const write = (input: unknown, path: string): void => {
    if (!isRecord(input)) return;
    if (input.type === "vendor" && input.api === IMAGES && isRecord(input.value)) {
      vendor(input.value);
      return;
    }
    const known = input as unknown as GenerationInput;
    const ref =
      known.type === "image" && known.role === "reference" ? writeMedia(known.media) : undefined;
    if (ref === undefined) {
      settleItem(out, path, input, "fail", (replacement) => write(replacement, path), vendor);
      return;
    }
    out.extensions(known.extensions, path, ref);
    edit = true;
    refs.push(ref);
  };
  for (const [index, input] of (request.inputs ?? []).entries()) write(input, `inputs[${index}]`);
  if (refs.length === 1 && !list) body.image = refs[0];
  else if (refs.length > 0) body.images = refs;

  unmappedFields(out, request, IMAGE_FIELDS, body);
  out.extensions(request.extensions, "", body);
  return { method: "POST", path: edit ? IMAGE_EDITS : IMAGE_GENERATIONS, body };
}

/** The fields of a video request that hold one input each, and the one that holds the source. */
const SINGLE_INPUTS = ["image", "last_frame", "video"] as const;
const LIST_INPUTS = ["reference_images", "reference_audios"] as const;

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

/**
 * The endpoint of a video request, which follows its source and its operation: a source that xAI
 * can take, or a vendor item's `video`, makes an edit, or with `extend` an extension.
 */
function videoEndpoint(request: GenerationRequest): VideoEndpoint {
  const source = (request.inputs ?? []).some((input) =>
    input.type === "vendor"
      ? input.api === VIDEOS && isRecord(input.value) && Object.hasOwn(input.value, "video")
      : input.type === "video" && input.role === "source" && writeMedia(input.media) !== undefined,
  );
  if (!source) return VIDEO_GENERATIONS;
  return request.operation === "extend" ? VIDEO_EXTENSIONS : VIDEO_EDITS;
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
  if (request.output !== "video") settle(out, "output", request.output, "fail", body);
  // The endpoint follows the source and the operation, and decides the fields that it takes.
  const endpoint = videoEndpoint(request);
  const mapped = VIDEO_FIELDS[endpoint];
  const takes = (field: RequestField): boolean => mapped.includes(field);
  if (request.model === undefined) required(out, "model", body);
  else body.model = request.model;
  if (request.prompt !== undefined) body.prompt = request.prompt;
  if (request.aspectRatio !== undefined && takes("aspectRatio")) {
    // xAI's videos have no ratio for the model's choice, and use 16:9 without one.
    // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#xai
    mapValue(out, "aspectRatio", request.aspectRatio, "fail", body, (ratio) => {
      if (ratio === "auto") return false;
      body.aspect_ratio = ratio;
      return true;
    });
  }
  if (request.resolution !== undefined && takes("resolution")) {
    body.resolution = writeTier(request.resolution, "lower");
  }
  if (request.duration !== undefined && takes("duration")) body.duration = request.duration;
  if (request.userId !== undefined && takes("userId")) body.user = request.userId;

  const singles = new Map<string, unknown>();
  const lists = new Map<string, unknown[]>(LIST_INPUTS.map((key) => [key, []]));
  const vendor = (value: Record<string, unknown>): void => {
    for (const key of Object.keys(value)) {
      const item = value[key];
      const list = lists.get(key);
      if (list !== undefined && Array.isArray(item)) list.push(...item);
      else if ((SINGLE_INPUTS as readonly string[]).includes(key)) singles.set(key, item);
      else mergeInto(body, { [key]: item });
    }
  };
  const write = (input: unknown, path: string): void => {
    if (!isRecord(input)) return;
    if (input.type === "vendor" && input.api === VIDEOS && isRecord(input.value)) {
      vendor(input.value);
      return;
    }
    const known = input as unknown as GenerationInput;
    // Another API's vendor item has a type that no field takes.
    const slot = slotOf(known, endpoint);
    const media = slot === undefined || singles.has(slot) ? undefined : writeMedia(known.media);
    if (slot === undefined || media === undefined) {
      settleItem(out, path, input, "fail", (replacement) => write(replacement, path), vendor);
      return;
    }
    out.extensions(known.extensions, path, media);
    const list = lists.get(slot);
    if (list !== undefined) list.push(media);
    else singles.set(slot, media);
  };
  for (const [index, input] of (request.inputs ?? []).entries()) write(input, `inputs[${index}]`);
  for (const [key, value] of singles) body[key] = value;
  for (const [key, list] of lists) if (list.length > 0) body[key] = list;

  // An operation without a source has no endpoint.
  if (request.operation !== undefined && endpoint === VIDEO_GENERATIONS) {
    settle(out, "operation", request.operation, "fail", body);
  }
  unmappedFields(out, request, mapped, body);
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
function codeOf(type: AiErrorType | undefined): string {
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

/** Writes a task's `error`, `{ code, message }`; its parameter and HTTP status have no field. */
function writeTaskError(error: AiError, out: Output): Record<string, unknown> {
  const body: Record<string, unknown> = {
    code: error.code ?? codeOf(error.type),
    message: error.message,
  };
  if (error.param !== undefined) settle(out, "error.param", error.param, "drop", body);
  if (error.status !== undefined) settle(out, "error.status", error.status, "drop", body);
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
 * @param withheld Whether the API reports a withheld output as `done`, as xAI's videos do.
 */
function vendorStatus(
  task: GenerationTask,
  own: Record<string, unknown>,
  withheld: boolean,
): string | undefined {
  if (task.status === "failed" && task.error?.type === "timeout" && task.error.code === "expired") {
    return "expired";
  }
  if (
    withheld &&
    task.status === "failed" &&
    task.error?.type === "content_filter" &&
    own.status === "done"
  ) {
    return "done";
  }
  if (task.status === "queued") return "pending";
  if (task.status === undefined) return typeof own.status === "string" ? own.status : undefined;
  return STATUSES.value(task.status, own.status);
}

/** Whether the error of a task with a vendor's status is the one that the status implies. */
function impliedError(error: AiError, status: unknown): boolean {
  if (status === "expired") return error.code === "expired" && madeByReader(error, EXPIRED);
  if (status === "done") return error.type === "content_filter" && madeByReader(error, FILTERED);
  return false;
}

/** Settles a status that an answer can't express, or its absence. */
function failStatus(task: GenerationTask, out: Output, body: Record<string, unknown>): void {
  if (task.status === undefined) required(out, "status", body);
  else settle(out, "status", task.status, "fail", body);
}

/** Text outputs and the vendor items of other APIs drop; outputs that a client receives fail. */
function outputDefault(output: Record<string, unknown>, api: string): "drop" | "fail" {
  if (output.type === "text") return "drop";
  return output.type === "vendor" && output.api !== api ? "drop" : "fail";
}

/** Settles the details of an output that the answer has no field for, which drop by default. */
function dropDetails(
  output: GenerationMediaOutput,
  out: Output,
  path: string,
  item: Record<string, unknown>,
  keys: readonly ("width" | "height" | "duration" | "seed" | "revisedPrompt")[],
): void {
  for (const key of keys) {
    if (output[key] !== undefined) settle(out, `${path}.${key}`, output[key], "drop", item);
  }
}

/** Settles the fields of a task that the answer has no field for, which drop by default. */
function dropFields(
  task: GenerationTask,
  out: Output,
  body: Record<string, unknown>,
  keys: readonly ("model" | "progress" | "createdAt" | "updatedAt" | "usage" | "error")[],
): void {
  for (const key of keys) {
    if (task[key] !== undefined) settle(out, key, task[key], "drop", body);
  }
}

/**
 * Writes the answer to the request that started a deferred task: the id that the answer requires,
 * and, for the images, `pending` for a task that runs. A task that has ended can't be one.
 */
function writeStart(
  api: string,
  task: GenerationTask,
  out: Output,
  pending: boolean,
): AiHttpResponse {
  const own = task.extensions?.[api] ?? {};
  const body: Record<string, unknown> = {};
  if (task.id === undefined) required(out, "id", body);
  else body.request_id = task.id;
  // A start without a status reads as queued.
  if (task.status === "running") {
    if (pending) body.status = "pending";
  } else if (task.status === undefined && pending && typeof own.status === "string") {
    body.status = own.status;
  } else if (task.status !== "queued") {
    failStatus(task, out, body);
  }
  for (const [index, output] of (task.outputs ?? []).entries()) {
    const path = `outputs[${index}]`;
    const otherwise = isRecord(output) ? outputDefault(output, api) : "fail";
    settle(out, path, output, otherwise, body, "item");
  }
  dropFields(task, out, body, ["model", "progress", "error", "createdAt", "updatedAt", "usage"]);
  out.extensions(ownWithout(task.extensions, api, ["status"]), "", body);
  return { status: 200, body };
}

/** A task's extensions without some of the API's own fields, which the writer writes itself. */
function ownWithout(
  extensions: Extensions | undefined,
  api: string,
  keys: readonly string[],
): Extensions | undefined {
  const own = extensions?.[api];
  if (extensions === undefined || own === undefined) return extensions;
  const copy: Extensions = { ...extensions };
  const rest = without(own, ...keys);
  if (rest === undefined) delete copy[api];
  else copy[api] = rest;
  return copy;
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
  // A result that comes at once answers the request itself, and has no id to poll with.
  const atOnce = task.status === "succeeded" && (task.id === undefined || start);
  if (start && !atOnce) return writeStart(IMAGES, task, out, true);
  const own = task.extensions?.[IMAGES] ?? {};
  const body: Record<string, unknown> = {};
  let status = 200;
  if (atOnce) {
    if (task.id !== undefined) settle(out, "id", task.id, "drop", body);
  } else {
    if (task.id === undefined) required(out, "id", body);
    else body.request_id = task.id;
    const value = vendorStatus(task, own, false);
    if (value === undefined) failStatus(task, out, body);
    else {
      body.status = value;
      // xAI answers a poll of a task that hasn't ended with 202.
      if (value === "pending") status = 202;
    }
  }

  const data: unknown[] = [];
  const write = (output: unknown, path: string): void => {
    if (!isRecord(output)) return;
    if (output.type === "vendor" && output.api === IMAGES) {
      data.push(output.value);
      return;
    }
    const image = output as unknown as GenerationMediaOutput;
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
      settleItem(
        out,
        path,
        output,
        outputDefault(output, IMAGES),
        (replacement) => write(replacement, path),
        (raw) => data.push(raw),
      );
      return;
    }
    dropDetails(image, out, path, item, ["width", "height", "duration", "seed", "revisedPrompt"]);
    out.extensions(image.extensions, path, item);
    data.push(item);
  };
  for (const [index, output] of (task.outputs ?? []).entries()) write(output, `outputs[${index}]`);
  if (task.outputs !== undefined || task.status === "succeeded") body.data = data;

  // The fields that the writer writes itself, which a stale extension mustn't replace.
  const written = ["status"];
  if (task.error !== undefined) {
    if (atOnce) settle(out, "error", task.error, "drop", body);
    else if (!impliedError(task.error, body.status)) {
      body.error = writeTaskError(task.error, out);
      written.push("error");
    }
  }
  writeUsage(task, out, body);
  dropFields(task, out, body, ["model", "progress", "createdAt", "updatedAt"]);
  out.extensions(ownWithout(task.extensions, IMAGES, written), "", body);
  return { status, body };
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
  if (options.answer === "start") return writeStart(VIDEOS, task, out, false);
  const own = task.extensions?.[VIDEOS] ?? {};
  const body: Record<string, unknown> = {};
  // A poll's answer has no id: the client polls with the one that its start answered.
  if (task.id !== undefined) settle(out, "id", task.id, "drop", body);
  const value = vendorStatus(task, own, true);
  if (value === undefined) failStatus(task, out, body);
  else body.status = value;
  if (task.progress !== undefined) body.progress = Math.round(task.progress * 100);
  if (task.model !== undefined) body.model = task.model;

  let video: Record<string, unknown> | undefined;
  const write = (output: unknown, path: string): void => {
    if (!isRecord(output)) return;
    if (output.type === "vendor" && output.api === VIDEOS && isRecord(output.value)) {
      mergeInto(body, output.value);
      return;
    }
    const known = output as unknown as GenerationMediaOutput;
    const media = known.type === "video" && video === undefined ? known.media : undefined;
    if (media?.type !== "url") {
      settleItem(
        out,
        path,
        output,
        outputDefault(output, VIDEOS),
        (replacement) => write(replacement, path),
        (raw) => mergeInto(body, raw),
      );
      return;
    }
    // A video that is there passed xAI's moderation; a withheld one keeps its false.
    const item: Record<string, unknown> = { url: media.url };
    if (known.duration !== undefined) item.duration = known.duration;
    item.respect_moderation = true;
    dropDetails(known, out, path, item, ["width", "height", "seed", "revisedPrompt"]);
    out.extensions(known.extensions, path, item);
    video = item;
  };
  for (const [index, output] of (task.outputs ?? []).entries()) write(output, `outputs[${index}]`);
  if (video !== undefined) body.video = video;

  // The fields that the writer writes itself, which a stale extension mustn't replace.
  const written = ["status"];
  if (task.error !== undefined && !impliedError(task.error, body.status)) {
    body.error = writeTaskError(task.error, out);
    written.push("error");
  }
  writeUsage(task, out, body);
  dropFields(task, out, body, ["createdAt", "updatedAt"]);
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
