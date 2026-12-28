/**
 * Runway's API, `runway.videos`: text, image, and video to video, the tasks that answer them, the
 * polls of those tasks, and the cancel that Runway's `DELETE` gives the tasks that haven't ended.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-mappings
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-connector
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#runway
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
  mapValue,
  mergeInto,
  type Output,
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
  checkAnswer,
  dropErrorDetails,
  dropFields,
  endStart,
  Fields,
  fileOf,
  formatSize,
  fromIso,
  type GenerationModule,
  InputFields,
  type InputItem,
  jsonBody,
  mediaOf,
  type OutputItem,
  outputDefault,
  own,
  ownWithout,
  parseSize,
  put,
  type RequestField,
  readTier,
  Statuses,
  segment,
  settleErrorType,
  settleOutput,
  settleOutputKind,
  statusOf,
  toIso,
  typeOfStatus,
  unmappedFields,
  urlOrDataUrl,
  writeTier,
} from "./shared.ts";

const API = "runway.videos";
/** The version of Runway's API that this module speaks, which every request names. */
const VERSION = "2024-11-06";
const TEXT = "/text_to_video";
const IMAGE = "/image_to_video";
const VIDEO = "/video_to_video";

const FORMATS = new Map([
  ["mp4", "video/mp4"],
  ["mov", "video/quicktime"],
]);
const FORMAT_OF = new Map([...FORMATS].map(([name, type]) => [type, name]));

const STATUSES = new Statuses([
  ["PENDING", "queued"],
  ["THROTTLED", "queued"],
  ["RUNNING", "running"],
  ["SUCCEEDED", "succeeded"],
  ["FAILED", "failed"],
  ["CANCELLED", "cancelled"],
]);

/**
 * The smallest side of a size in pixels in `ratio`. Runway's sizes, such as `1280:720`, start at
 * 360; smaller numbers, such as `16:9`, which some partner models take there, are an aspect
 * ratio, which this API doesn't map, so they stay in the extensions.
 */
const MIN_PIXELS = 100;

/** The failure codes of Runway's moderation, such as `SAFETY.INPUT.TEXT`. */
const MODERATED = /^(?:INPUT_PREPROCESSING\.)?SAFETY(?:\.|$)/;

/** The `reason` of a `400` that Runway's moderation refused, such as `SAFETY.INPUT.TEXT`. */
const REFUSED = /^(?:INPUT_PREPROCESSING\.)?SAFETY\./;

/** The lists of references, with the type of the inputs in each. */
const REFERENCES = [
  ["references", "image"],
  ["referenceVideos", "video"],
  ["referenceAudio", "audio"],
] as const;

/**
 * How a family of Runway's models takes a source, and the shape of the items of its
 * `referenceVideos`: `{ uri }`, `{ type: "video", uri }`, or none, for a family that takes none.
 */
interface Family {
  readonly source: "videoUri" | "promptVideo";
  readonly videos: "uri" | "typed" | undefined;
}

/**
 * The families by the start of their models' names, whose schemas refuse each other's fields;
 * the models of the others, such as `seedance2`, `hailuo3`, `klingO3`, and `wan3`, take
 * {@link OTHERS}.
 *
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#runway
 */
const FAMILIES: readonly (readonly [string, Family])[] = [
  ["aleph", { source: "videoUri", videos: undefined }],
  ["gemini_omni", { source: "videoUri", videos: "uri" }],
  ["kling_4", { source: "videoUri", videos: "uri" }],
];
const OTHERS: Family = { source: "promptVideo", videos: "typed" };

/** The family of a model, by the start of its name. */
function familyOf(model: unknown): Family {
  if (typeof model === "string") {
    for (const [start, family] of FAMILIES) if (model.startsWith(start)) return family;
  }
  return OTHERS;
}

function protocol(): Record<string, string> {
  return { "x-runway-version": VERSION };
}

/** Media from a URI that Runway takes: a URL, a data URL, or a `runway://` upload, its own file. */
function readUri(value: unknown): Media | undefined {
  if (typeof value !== "string") return undefined;
  if (value.startsWith("runway://")) return { type: "file", id: value, vendor: "runway" };
  return mediaOf(value);
}

/** The URI of media for Runway, or `undefined` for media that it can't take. */
function writeUri(media: Media): string | undefined {
  return fileOf(media, "runway") ?? urlOrDataUrl(media);
}

function isEmpty(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0;
}

/**
 * Keeps an input that the reader can't map as a vendor item, under Runway's field, as a list of
 * one where the field is a list.
 */
function vendorInput(key: string, value: unknown, path: string, list: boolean): VendorItem {
  keep(value, path);
  return { type: "vendor", api: API, value: { [key]: list ? [value] : value } };
}

// --- Requests ---------------------------------------------------------------------------------

/** Reads an item of `promptImage` with a position, a first or a last frame. */
function readFrame(item: unknown, path: string): GenerationInput | undefined {
  if (!isRecord(item)) return undefined;
  const fields = new Fields(item, path);
  const position = fields.get("position");
  const media = readUri(fields.get("uri"));
  if (media === undefined || (position !== "first" && position !== "last")) return undefined;
  fields.take("uri");
  fields.take("position");
  const role = position === "first" ? "first_frame" : "last_frame";
  const input: GenerationInput = { type: "image", role, media };
  extend(input, API, fields.rest());
  return input;
}

/** Reads an item of `references`, `referenceVideos`, or `referenceAudio`. */
function readReference(
  item: unknown,
  type: "image" | "video" | "audio",
  path: string,
): GenerationInput | undefined {
  if (!isRecord(item)) return undefined;
  const fields = new Fields(item, path);
  const media = readUri(fields.get("uri"));
  if (media === undefined) return undefined;
  fields.take("uri");
  // The type of a reference video or sound is its list's, which the writer writes where the
  // model's family takes it.
  if (type !== "image") fields.oneOf([type], "type");
  const input: GenerationInput = { type, role: "reference", media };
  extend(input, API, fields.rest());
  return input;
}

/**
 * Reads the inputs: the source first, then the frames, the references, and the keyframes, so that
 * their order doesn't depend on the order of the body's keys.
 */
function readInputs(fields: Fields): (GenerationInput | VendorItem)[] {
  const inputs: (GenerationInput | VendorItem)[] = [];
  // A model takes the video to edit as videoUri or as promptVideo, by its family.
  for (const key of ["videoUri", "promptVideo"]) {
    const source = fields.get(key);
    if (source === undefined) continue;
    fields.take(key);
    const media = readUri(source);
    inputs.push(
      media === undefined
        ? vendorInput(key, source, `body.${key}`, false)
        : { type: "video", role: "source", media },
    );
  }
  // An empty list holds no input, so it stays in the extensions, from which it goes back.
  const image = fields.get("promptImage");
  if (image !== undefined && !isEmpty(image)) {
    fields.take("promptImage");
    if (Array.isArray(image)) {
      for (const [index, item] of image.entries()) {
        const path = `body.promptImage[${index}]`;
        // Items without a position, references to some models, and middle frames have no role.
        inputs.push(readFrame(item, path) ?? vendorInput("promptImage", item, path, true));
      }
    } else {
      const media = readUri(image);
      inputs.push(
        media === undefined
          ? vendorInput("promptImage", image, "body.promptImage", false)
          : { type: "image", role: "first_frame", media },
      );
    }
  }
  for (const [key, type] of [...REFERENCES, ["keyframes", undefined] as const]) {
    const value = fields.get(key);
    if (value === undefined || isEmpty(value)) continue;
    fields.take(key);
    if (!Array.isArray(value)) {
      inputs.push(vendorInput(key, value, `body.${key}`, false));
      continue;
    }
    for (const [index, item] of value.entries()) {
      const path = `body.${key}[${index}]`;
      // aleph2's keyframes, images at a time of the source, have no role of the form.
      const input = type === undefined ? undefined : readReference(item, type, path);
      inputs.push(input ?? vendorInput(key, item, path, true));
    }
  }
  return inputs;
}

function readRequest(http: AiHttpRequest): GenerationRequest {
  const path = http.path.split("?")[0];
  if (path !== TEXT && path !== IMAGE && path !== VIDEO) {
    throw invalid(`${http.path} isn't a path of Runway's API for videos`, { path: http.path });
  }
  const fields = new Fields(jsonBody(http, API), "body");
  const request: GenerationRequest = { output: "video" };
  const model = fields.string("model");
  if (model !== undefined) request.model = model;
  const prompt = fields.string("promptText");
  if (prompt !== undefined) request.prompt = prompt;
  const negative = fields.string("negativePrompt");
  if (negative !== undefined) request.negativePrompt = negative;
  const ratio = fields.get("ratio");
  const size = typeof ratio === "string" ? parseSize(ratio, ":") : undefined;
  if (size !== undefined && size.width >= MIN_PIXELS && size.height >= MIN_PIXELS) {
    fields.take("ratio");
    request.width = size.width;
    request.height = size.height;
  }
  const duration = fields.get("duration");
  if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0) {
    fields.take("duration");
    request.duration = duration;
  }
  const seed = fields.integer("seed");
  if (seed !== undefined) request.seed = seed;
  const audio = fields.boolean("audio");
  if (audio !== undefined) request.audio = audio;
  const resolution = fields.string("resolution");
  if (resolution !== undefined) request.resolution = readTier(resolution);
  const format = fields.get("outputFormat");
  const type = typeof format === "string" ? FORMATS.get(format) : undefined;
  if (type !== undefined) {
    fields.take("outputFormat");
    request.format = type;
  }
  const inputs = readInputs(fields);
  if (inputs.length > 0) request.inputs = inputs;
  extend(request, API, fields.rest());
  return request;
}

/**
 * The list and the item of an input in Runway's body, or `undefined` for one that it can't take,
 * such as a reference video for a family that takes none.
 */
function placeOf(
  input: GenerationInput,
  uri: string,
  family: Family,
): { key: string; item: Record<string, unknown> } | undefined {
  if (input.type === "image" && input.role === "first_frame") {
    return { key: "promptImage", item: { uri, position: "first" } };
  }
  if (input.type === "image" && input.role === "last_frame") {
    return { key: "promptImage", item: { uri, position: "last" } };
  }
  if (input.role !== "reference") return undefined;
  if (input.type === "image") return { key: "references", item: { uri } };
  if (input.type === "video") {
    if (family.videos === undefined) return undefined;
    const item = family.videos === "typed" ? { type: "video", uri } : { uri };
    return { key: "referenceVideos", item };
  }
  if (input.type === "audio") return { key: "referenceAudio", item: { type: "audio", uri } };
  return undefined;
}

/**
 * Settles the extensions of something that Runway's body holds as a bare URI, which takes no
 * fields: what the fallback gives for those of other APIs goes into the body.
 *
 * @param given What the fallback gives for the body's fields.
 * @throws RackError `AI_INVALID` for fields of Runway's own, which would be lost.
 */
function bareExtensions(
  out: Output,
  extensions: Extensions | undefined,
  path: string,
  given: Record<string, unknown>,
): void {
  out.extensions(extensions, path, given, { foreign: true });
  if (Object.values(own(extensions, API)).some((value) => value !== undefined)) {
    throw invalid(`${path} is a bare URI in Runway's answer or request, which takes no fields`, {
      path,
    });
  }
}

/** A `promptImage` of one first frame and no other fields, which Runway takes as a string. */
function bareFirstFrame(item: unknown): string | undefined {
  if (!isRecord(item) || item.position !== "first" || typeof item.uri !== "string") {
    return undefined;
  }
  return Object.keys(item).length === 2 ? item.uri : undefined;
}

function writeInputs(
  inputs: readonly InputItem[],
  out: Output,
  body: Record<string, unknown>,
  given: Record<string, unknown>,
): void {
  // The model's family names the field of the source and the shape of reference videos, which
  // the other families' schemas refuse.
  const family = familyOf(given.model ?? body.model);
  const fields = new InputFields(out, inputs, body, given);
  fields.write((input, path) => {
    const uri = writeUri(input.media);
    if (uri === undefined) return false;
    if (input.type === "video" && input.role === "source") {
      if (!fields.free(family.source)) return false;
      fields.put(uri, family.source);
      bareExtensions(out, input.extensions, path, given);
      return true;
    }
    const placed = placeOf(input, uri, family);
    // A field that holds a value of its own, such as a bare frame, takes no more.
    if (placed === undefined || !fields.joins(placed.key)) return false;
    out.extensions(input.extensions, path, placed.item);
    fields.add(placed.key, [placed.item]);
    return true;
  });
  const frames = body.promptImage;
  if (Array.isArray(frames) && frames.length === 1) {
    body.promptImage = bareFirstFrame(frames[0]) ?? frames;
  }
}

const MAPPED: readonly RequestField[] = [
  "model",
  "prompt",
  "negativePrompt",
  "width",
  "height",
  "duration",
  "seed",
  "audio",
  "resolution",
  "format",
];

/** The endpoint that the body's inputs call for: a source, frames, or neither. */
function endpointOf(body: Record<string, unknown>): string {
  if (Object.hasOwn(body, "videoUri") || Object.hasOwn(body, "promptVideo")) return VIDEO;
  return Object.hasOwn(body, "promptImage") ? IMAGE : TEXT;
}

function writeRequest(request: GenerationRequest, out: Output): AiHttpRequest {
  const body: Record<string, unknown> = {};
  // What the fallback gives for fields goes into the body last, so that no field replaces it.
  const given: Record<string, unknown> = {};
  settleOutputKind(out, request.output, "video", given);
  put(body, ["model"], settled(out, "model", request.model, given, TextSchema));
  if (request.prompt !== undefined) body.promptText = request.prompt;
  if (request.negativePrompt !== undefined) body.negativePrompt = request.negativePrompt;
  if (request.width !== undefined && request.height !== undefined) {
    body.ratio = formatSize(request.width, request.height, ":");
  }
  if (request.duration !== undefined) body.duration = request.duration;
  if (request.seed !== undefined) body.seed = request.seed;
  if (request.audio !== undefined) body.audio = request.audio;
  if (request.resolution !== undefined) body.resolution = writeTier(request.resolution, "lower");
  if (request.format !== undefined) {
    const writeFormat = (type: string): boolean => {
      const name = FORMAT_OF.get(type);
      if (name === undefined) return false;
      body.outputFormat = name;
      return true;
    };
    mapValue(out, "format", request.format, "fail", given, writeFormat, TextSchema);
  }
  writeInputs(request.inputs ?? [], out, body, given);
  unmappedFields(out, request, MAPPED, given);
  mergeInto(body, given);
  out.extensions(request.extensions, "", body);
  return { method: "POST", path: endpointOf(body), headers: protocol(), body };
}

// --- Answers ----------------------------------------------------------------------------------

/** The type that a failure's code says, if it is one of Runway's moderation. */
function moderation(code: string | undefined): AiErrorType | undefined {
  return code !== undefined && MODERATED.test(code) ? "content_filter" : undefined;
}

function readTask(http: AiHttpResponse): GenerationTask {
  checkAnswer(http, API);
  const fields = new Fields(answerBody(http, API), "body");
  const task: GenerationTask = {};
  const id = fields.string("id");
  if (id !== undefined) task.id = id;
  const status = fields.get("status");
  const read = STATUSES.parse(status);
  if (read.status !== undefined) task.status = read.status;
  if (!read.keep) fields.take("status");
  // The answer to a start, { id, estimatedCost }, has no status.
  if (status === undefined) task.status = "queued";
  const created = fields.get("createdAt");
  const seconds = typeof created === "string" ? fromIso(created) : undefined;
  if (seconds !== undefined) {
    fields.take("createdAt");
    task.createdAt = seconds;
  }
  const progress = fields.get("progress");
  if (typeof progress === "number" && progress >= 0 && progress <= 1) {
    fields.take("progress");
    task.progress = progress;
  }
  const output = fields.list("output");
  if (output !== undefined) {
    fields.take("output");
    task.outputs = output.map((item, index): GenerationMediaOutput | VendorItem => {
      const media = typeof item === "string" ? mediaOf(item) : undefined;
      if (media?.type === "url") return { type: "video", media };
      return { type: "vendor", api: API, value: keep(item, `body.output[${index}]`) };
    });
  }
  const failure = fields.string("failure");
  const code = fields.string("failureCode");
  if (failure !== undefined || code !== undefined) {
    const error: AiError = { message: failure ?? "" };
    if (code !== undefined) {
      error.code = code;
      const type = moderation(code);
      if (type !== undefined) error.type = type;
    }
    task.error = error;
  }
  extend(task, API, fields.rest());
  return task;
}

function writeOutputs(
  outputs: readonly OutputItem[],
  out: Output,
  given: Record<string, unknown>,
): unknown[] {
  const written: unknown[] = [];
  const write = (output: OutputItem, path: string): void => {
    if (output.type === "vendor" && output.api === API) {
      written.push(output.value);
      return;
    }
    // Runway answers with URLs of videos.
    const video = output as GenerationMediaOutput;
    if (video.type !== "video" || video.media.type !== "url") {
      settleOutput(out, path, output, outputDefault(output), write, written);
      return;
    }
    const details = ["width", "height", "duration", "seed", "revisedPrompt"] as const;
    dropFields(out, video, path, details, given);
    bareExtensions(out, video.extensions, path, given);
    written.push(video.media.url);
  };
  for (const [index, output] of outputs.entries()) write(output, `outputs[${index}]`);
  return written;
}

function writeTask(
  task: GenerationTask,
  out: Output,
  options: GenerationWriteOptions,
): AiHttpResponse {
  const body: Record<string, unknown> = {};
  // What the fallback gives for fields goes into the body last, so that no field replaces it.
  const given: Record<string, unknown> = {};
  put(body, ["id"], settled(out, "id", task.id, given, TextSchema));
  if (options.answer === "start") {
    // The answer to a start, { id }, says only that the task is queued.
    const { status } = task;
    if (status !== undefined)
      settled(out, "status", status, given, TextSchema, (value) => value === "queued");
    return endStart(out, task, body, given);
  }
  const reported = own(task.extensions, API).status;
  put(body, ["status"], STATUSES.settle(out, task.status, reported, given));
  body.createdAt = toIso(task.createdAt ?? Date.now() / 1000);
  if (task.progress !== undefined) body.progress = task.progress;
  if (task.outputs !== undefined) body.output = writeOutputs(task.outputs, out, given);
  if (task.error !== undefined) {
    const { message, type, code } = task.error;
    body.failure = message;
    const codeOf = () => code;
    put(body, ["failureCode"], settleErrorType(out, type, codeOf, moderation, given));
    dropErrorDetails(out, task.error, { message, ...(code === undefined ? {} : { code }) }, given);
  }
  dropFields(out, task, "", ["model", "updatedAt", "usage"], given);
  mergeInto(body, given);
  // The status wins over the vendor's value from an earlier answer.
  const stale = task.status === undefined ? [] : ["status"];
  out.extensions(ownWithout(task.extensions, API, stale), "", body);
  return { status: 200, body };
}

function taskId(task: GenerationTask): string {
  if (typeof task.id !== "string" || task.id === "") {
    throw invalid(`a task of ${API} is polled and cancelled by its id, which it lacks`, {
      api: API,
    });
  }
  return task.id;
}

function poll(task: GenerationTask): AiHttpRequest {
  return { method: "GET", path: `/tasks/${segment(taskId(task))}`, headers: protocol() };
}

function cancel(task: GenerationTask): AiHttpRequest | undefined {
  // Runway's DELETE deletes a task that has ended, with its outputs, so only one that hasn't ends.
  if (task.status !== "queued" && task.status !== "running") return undefined;
  return { method: "DELETE", path: `/tasks/${segment(taskId(task))}`, headers: protocol() };
}

// --- Errors -----------------------------------------------------------------------------------

function readError(body: unknown, status?: number): AiError {
  const error: AiError = { message: typeof body === "string" ? body : "" };
  const fields = new Fields(isRecord(body) ? body : {}, "body");
  const message = fields.string("error");
  if (message !== undefined) error.message = message;
  // A 400 that Runway's moderation refused names its reason, which other reasons don't share.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#runway
  const reason = status === 400 ? fields.get("reason") : undefined;
  if (typeof reason === "string" && REFUSED.test(reason)) {
    fields.take("reason");
    error.code = reason;
    error.type = "content_filter";
  } else {
    const type = typeOfStatus(status);
    if (type !== undefined) error.type = type;
  }
  if (status !== undefined) error.status = status;
  extend(error, API, fields.rest());
  return error;
}

function writeError(error: AiError): { status: number; body: Record<string, unknown> } {
  const refused =
    error.type === "content_filter" && error.code !== undefined && REFUSED.test(error.code);
  let status: number;
  if (refused) status = 400;
  // Runway sheds load with 502 and 503, which read as types whose status is another.
  else if (error.status !== undefined && typeOfStatus(error.status) === error.type) {
    status = error.status;
  } else status = statusOf(error);
  const body: Record<string, unknown> = { error: error.message };
  if (refused) body.reason = error.code;
  const mine = error.extensions?.[API];
  if (mine !== undefined) mergeInto(body, mine);
  return { status, body };
}

/** The module of `runway.videos`. */
export const runway: GenerationModule = {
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
