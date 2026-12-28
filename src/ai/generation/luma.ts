/**
 * Luma's Agents API, `luma.generations`: the request that starts a generation of images or a
 * video, the Generation object that answers the start and each poll, and the errors. Luma has
 * no cancel: its `DELETE` removes a generation that has ended.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-mappings
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-connector
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#luma
 */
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
  OperationSchema,
} from "./form.ts";
import {
  answerBody,
  checkAnswer,
  dropFields,
  Fields,
  fileOf,
  fromIso,
  fromRawBase64,
  type GenerationModule,
  InputFields,
  type InputItem,
  joinExtensions,
  jsonBody,
  moderated,
  type OutputItem,
  outputDefault,
  own,
  put,
  type RequestField,
  readTier,
  Statuses,
  segment,
  settleErrorType,
  settleOutput,
  statusOf,
  taskExtensions,
  toIso,
  typeOfStatus,
  unmappedFields,
  writeTier,
} from "./shared.ts";

const API = "luma.generations";
const GENERATIONS = "/generations";
/** The failure code of a generation that Luma's moderation refused. */
const MODERATED = "content_moderated";
/** The code of an error answer for an input that Luma's moderation refused. */
const ARTIFACT_MODERATED = "USER.ARTIFACT.MODERATED";

const STATUSES = new Statuses([
  ["queued", "queued"],
  ["processing", "running"],
  ["completed", "succeeded"],
  ["failed", "failed"],
]);

/** The output formats of Luma's images, and the media types they are. */
const FORMATS = table({ png: "image/png", jpeg: "image/jpeg" });
const FORMAT_OF = table({ "image/png": "png", "image/jpeg": "jpeg" });
/** The media types of the videos that Luma takes, by the extension of a URL's path. */
const VIDEO_TYPES = table({ mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm" });
/** The references that an image takes; one of them makes way for a source. */
const REFERENCES = 9;

type MediaKind = "image" | "video" | "audio";

// --- Helpers ----------------------------------------------------------------------------------

/** The kind of media that a media type names, if it names one. */
function kindOf(mediaType: string | undefined): MediaKind | undefined {
  if (mediaType?.startsWith("image/")) return "image";
  if (mediaType?.startsWith("video/")) return "video";
  if (mediaType?.startsWith("audio/")) return "audio";
  return undefined;
}

/**
 * The type that the writer writes: it follows the output, the inputs, and `operation`, so that
 * the reader keeps any other type, such as `video_reframe`, in the extensions.
 */
function typeOf(video: boolean, edit: boolean): string {
  if (video) return edit ? "video_edit" : "video";
  return edit ? "image_edit" : "image";
}

/** The id that polls a generation. */
function idOf(task: GenerationTask): string {
  if (typeof task.id !== "string" || task.id === "") {
    throw invalid(`a task of ${API} needs the id of its generation`, { api: API });
  }
  return task.id;
}

/** Whether an input of the form is a source, which an edit changes. */
function isSource(input: InputItem): boolean {
  return input.type !== "vendor" && (input as GenerationInput).role === "source";
}

/** The media type of a video that a URL's path names by its extension, if Luma takes it. */
function videoTypeOf(url: string): string | undefined {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    // A URL that doesn't parse names no extension, so the video's type stays missing.
    return undefined;
  }
  const extension = /\.([A-Za-z0-9]+)$/.exec(path)?.[1];
  return extension === undefined ? undefined : VIDEO_TYPES[extension.toLowerCase()];
}

// --- Requests ---------------------------------------------------------------------------------

/**
 * Reads an ImageRef: exactly one of `url`, `data` with `media_type`, and `file_id`. A
 * `generation_id`, which refers to a generation that Luma keeps, is no media.
 */
function readRef(
  value: Record<string, unknown>,
  path: string,
): { media: Media; kind?: MediaKind; rest?: Record<string, unknown> } | undefined {
  const sources = ["url", "data", "file_id", "generation_id"].filter((key) =>
    Object.hasOwn(value, key),
  );
  if (sources.length !== 1) return undefined;
  const fields = new Fields(value, path);
  const mediaType = typeof value.media_type === "string" ? value.media_type : undefined;
  let media: Media | undefined;
  if (sources[0] === "url") {
    const url = fields.string("url");
    if (url !== undefined) {
      media = mediaType === undefined ? { type: "url", url } : { type: "url", url, mediaType };
    }
  } else if (sources[0] === "data") {
    const data = fields.string("data");
    media = data === undefined ? undefined : fromRawBase64(data, mediaType);
  } else if (sources[0] === "file_id") {
    const id = fields.string("file_id");
    if (id !== undefined) media = { type: "file", id, vendor: "luma" };
  }
  if (media === undefined) return undefined;
  if (media.type !== "file" && mediaType !== undefined) fields.take("media_type");
  const kind = kindOf(media.type === "url" || media.type === "data" ? media.mediaType : undefined);
  const rest = fields.rest();
  const ref: { media: Media; kind?: MediaKind; rest?: Record<string, unknown> } = { media };
  if (kind !== undefined) ref.kind = kind;
  if (rest !== undefined) ref.rest = rest;
  return ref;
}

/** Writes media as an ImageRef, or `undefined` for media that Luma can't take. */
function writeRef(media: Media): Record<string, unknown> | undefined {
  const file = fileOf(media, "luma");
  if (file !== undefined) return { file_id: file };
  if (media.type === "url") {
    return media.mediaType === undefined
      ? { url: media.url }
      : { url: media.url, media_type: media.mediaType };
  }
  if (media.type === "data") return { data: media.data.toBase64(), media_type: media.mediaType };
  return undefined;
}

/**
 * Reads an image's `image_ref` as references, or `undefined` when an item isn't the media of an
 * image, such as a `generation_id`, so that the list stays in the extensions whole.
 */
function readReferences(fields: Fields): GenerationInput[] | undefined {
  const list = fields.list("image_ref");
  if (list === undefined || list.length === 0) return undefined;
  const references: GenerationInput[] = [];
  for (const [index, item] of list.entries()) {
    const ref = isRecord(item) ? readRef(item, `body.image_ref[${index}]`) : undefined;
    if (ref === undefined || (ref.kind !== undefined && ref.kind !== "image")) return undefined;
    const reference: GenerationInput = { type: "image", role: "reference", media: ref.media };
    extend(reference, API, ref.rest);
    references.push(reference);
  }
  fields.take("image_ref");
  return references;
}

function readRequest(http: AiHttpRequest): GenerationRequest {
  if (http.path.split("?")[0] !== GENERATIONS) {
    throw invalid(`${http.path} isn't the path of Luma's generations`, { path: http.path });
  }
  const fields = new Fields(jsonBody(http, API), "body");
  const type = fields.get("type");
  // Without a type, Luma generates an image.
  const video = typeof type === "string" && type.startsWith("video");
  const request: GenerationRequest = { output: video ? "video" : "image" };
  if (type === "video_edit") request.operation = "edit";
  const model = fields.string("model");
  if (model !== undefined) request.model = model;
  const prompt = fields.string("prompt");
  if (prompt !== undefined) request.prompt = prompt;
  const ratio = fields.string("aspect_ratio");
  if (ratio !== undefined) request.aspectRatio = ratio;
  // Resolution and duration are options of Luma's videos, and the output format of its images.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#luma
  if (video) {
    const resolution = fields.string("video", "resolution");
    if (resolution !== undefined) request.resolution = readTier(resolution);
    const duration = fields.get("video", "duration");
    const seconds = typeof duration === "string" ? /^(\d+(?:\.\d+)?)s$/.exec(duration) : null;
    if (seconds?.[1] !== undefined) {
      fields.take("video", "duration");
      request.duration = Number(seconds[1]);
    }
  } else {
    const format = fields.get("output_format");
    const mediaType = typeof format === "string" ? FORMATS[format] : undefined;
    if (mediaType !== undefined) {
      fields.take("output_format");
      request.format = mediaType;
    }
  }
  const user = fields.string("user_id");
  if (user !== undefined) request.userId = user;

  const inputs: GenerationInput[] = [];
  let source = false;
  const input = (keys: string[], role: GenerationRole, kind: MediaKind): void => {
    const value = fields.get(...keys);
    if (!isRecord(value)) return;
    const ref = readRef(value, `body.${keys.join(".")}`);
    // A reference that isn't media, such as a generation_id, stays in the extensions.
    if (ref === undefined) return;
    fields.take(...keys);
    const read: GenerationInput = { type: ref.kind ?? kind, role, media: ref.media };
    extend(read, API, ref.rest);
    inputs.push(read);
    if (keys[0] === "source") source = true;
  };
  input(["video", "start_frame"], "first_frame", "image");
  input(["video", "end_frame"], "last_frame", "image");
  // The source is what an edit changes: a video's video, and an image's image.
  input(["source"], "source", video ? "video" : "image");
  // An image's references guide a new image: image_ref is no edit.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#luma
  if (!video) inputs.push(...(readReferences(fields) ?? []));
  if (inputs.length > 0) request.inputs = inputs;

  if (type === typeOf(video, request.operation === "edit" || source)) fields.take("type");
  extend(request, API, fields.rest());
  return request;
}

/** The fields that a request of an image maps; its resolution and duration have none. */
const IMAGE_MAPPED: readonly RequestField[] = [
  "model",
  "prompt",
  "aspectRatio",
  "format",
  "userId",
  "operation",
];
/** The fields that a request of a video maps; its format has none. */
const VIDEO_MAPPED: readonly RequestField[] = [
  "model",
  "prompt",
  "aspectRatio",
  "resolution",
  "duration",
  "userId",
  "operation",
];

function writeRequest(request: GenerationRequest, out: Output): AiHttpRequest {
  const body: Record<string, unknown> = {};
  // What the fallback gives for fields goes into the body last, so that no field replaces it.
  const given: Record<string, unknown> = {};
  const makes = (value: string) => value === "image" || value === "video";
  const video = settled(out, "output", request.output, given, TextSchema, makes) === "video";
  // Luma generates an image with its default model, uni-1, when the request names none; its
  // guides require a prompt for images and videos.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#luma
  if (request.model !== undefined || video) {
    put(body, ["model"], settled(out, "model", request.model, given, TextSchema));
  }
  put(body, ["prompt"], settled(out, "prompt", request.prompt, given, TextSchema));
  // Luma leaves the ratio to the model when the request has none.
  if (request.aspectRatio !== undefined && request.aspectRatio !== "auto") {
    body.aspect_ratio = request.aspectRatio;
  }
  if (video) {
    if (request.resolution !== undefined) {
      put(body, ["video", "resolution"], writeTier(request.resolution, "lower"));
    }
    if (request.duration !== undefined) put(body, ["video", "duration"], `${request.duration}s`);
  } else if (request.format !== undefined) {
    const writeFormat = (type: string): boolean => {
      const name = FORMAT_OF[type];
      if (name === undefined) return false;
      body.output_format = name;
      return true;
    };
    mapValue(out, "format", request.format, "fail", given, writeFormat, TextSchema);
  }
  if (request.userId !== undefined) body.user_id = request.userId;

  const inputs = request.inputs ?? [];
  // An image takes up to 9 references, and 8 beside a source.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#luma
  let limit = inputs.some(isSource) ? REFERENCES - 1 : REFERENCES;
  const fields = new InputFields(out, inputs, body, given, { group: "video" });
  fields.write((input, path) => {
    const { type, role } = input;
    const references = fields.size("image_ref");
    if (role === "reference" && !video && type === "image") {
      const fits = fields.joins("image_ref") && references < limit;
      const ref = fits ? writeRef(input.media) : undefined;
      if (ref === undefined) return false;
      out.extensions(input.extensions, path, ref);
      fields.add("image_ref", [ref]);
      return true;
    }
    let keys: string[] | undefined;
    if (type === "image" && role === "first_frame") keys = ["video", "start_frame"];
    else if (type === "image" && role === "last_frame") keys = ["video", "end_frame"];
    else if (role === "source" && (type === "image" || type === "video")) keys = ["source"];
    // Each place holds one input.
    const fits = keys !== undefined && fields.free(...keys) && references < REFERENCES;
    const ref = fits ? writeRef(input.media) : undefined;
    if (keys === undefined || ref === undefined) return false;
    out.extensions(input.extensions, path, ref);
    // Luma refuses a video's URL without its media type, which the media holds or the URL's
    // extension names; bytes carry theirs, and a file of Luma's has its own.
    // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#luma
    if (type === "video" && typeof ref.url === "string" && ref.media_type === undefined) {
      const named = videoTypeOf(ref.url);
      const mediaType = settled(out, `${path}.media.mediaType`, named, ref, TextSchema);
      if (mediaType !== undefined) ref.media_type = mediaType;
    }
    fields.put(ref, ...keys);
    if (role === "source") limit = REFERENCES - 1;
    return true;
  });

  // Luma extends a video from a generation it keeps, which no input of the form holds.
  let edit = !fields.free("source");
  if (request.operation !== undefined) {
    const isEdit = (operation: string): boolean => {
      if (operation === "edit") edit = true;
      return operation === "edit";
    };
    mapValue(out, "operation", request.operation, "fail", given, isEdit, OperationSchema);
  }
  // An input of Luma's own may hold the type.
  if (!Object.hasOwn(body, "type")) body.type = typeOf(video, edit);
  unmappedFields(out, request, video ? VIDEO_MAPPED : IMAGE_MAPPED, given);
  mergeInto(body, given);
  out.extensions(request.extensions, "", body);
  return { method: "POST", path: GENERATIONS, body };
}

// --- Answers ----------------------------------------------------------------------------------

function readOutput(item: unknown, path: string): GenerationMediaOutput | VendorItem {
  if (isRecord(item) && (item.type === "video" || item.type === "image")) {
    const fields = new Fields(item, path);
    const url = fields.string("url");
    if (url !== undefined) {
      fields.take("type");
      const output: GenerationMediaOutput = { type: item.type, media: { type: "url", url } };
      extend(output, API, fields.rest());
      return output;
    }
  }
  return { type: "vendor", api: API, value: keep(item, path) };
}

/** The type that a failure's code says, if it is the one of Luma's moderation. */
function moderation(code: string | undefined): AiErrorType | undefined {
  return code === MODERATED ? "content_filter" : undefined;
}

function readTask(http: AiHttpResponse): GenerationTask {
  checkAnswer(http, API);
  const fields = new Fields(answerBody(http, API), "body");
  const task: GenerationTask = {};
  const id = fields.string("id");
  if (id !== undefined) task.id = id;
  const model = fields.string("model");
  if (model !== undefined) task.model = model;
  const state = fields.get("state");
  const parsed = STATUSES.parse(state);
  if (parsed.status !== undefined) task.status = parsed.status;
  if (state !== undefined && !parsed.keep) fields.take("state");
  const created = fields.get("created_at");
  const createdAt = typeof created === "string" ? fromIso(created) : undefined;
  if (createdAt !== undefined) {
    fields.take("created_at");
    task.createdAt = createdAt;
  }
  const output = fields.list("output");
  if (output !== undefined) {
    fields.take("output");
    const outputs = output.map((item, index) => readOutput(item, `body.output[${index}]`));
    if (outputs.length > 0) task.outputs = outputs;
  }
  const reason = fields.string("failure_reason");
  if (reason === undefined) fields.isNull("failure_reason");
  const code = fields.string("failure_code");
  if (code === undefined) fields.isNull("failure_code");
  if (reason !== undefined || code !== undefined) {
    const error: AiError = { message: reason ?? "" };
    if (code !== undefined) error.code = code;
    const type = moderation(code);
    if (type !== undefined) error.type = type;
    task.error = error;
  }
  extend(task, API, fields.rest());
  return task;
}

function writeTask(
  task: GenerationTask,
  out: Output,
  options: GenerationWriteOptions,
): AiHttpResponse {
  const mine = own(task.extensions, API);
  const body: Record<string, unknown> = {};
  // What the fallback gives for fields goes into the body last, so that no field replaces it.
  const given: Record<string, unknown> = {};
  if (task.id !== undefined || mine.id === undefined) {
    put(body, ["id"], settled(out, "id", task.id, given, TextSchema));
  }
  if (task.model !== undefined) body.model = task.model;
  const state = STATUSES.settle(out, task.status, mine.state, given);
  put(body, ["state"], state);
  // Every Generation holds the time it was created.
  body.created_at = toIso(task.createdAt ?? Date.now() / 1000);

  const list: unknown[] = [];
  const write = (output: OutputItem, path: string): void => {
    if (output.type === "vendor" && output.api === API) {
      list.push(output.value);
      return;
    }
    // Luma holds images and videos by their URLs.
    const media = output as GenerationMediaOutput;
    if ((media.type !== "video" && media.type !== "image") || media.media.type !== "url") {
      settleOutput(out, path, output, outputDefault(output), write, list);
      return;
    }
    const item: Record<string, unknown> = { type: media.type, url: media.media.url };
    dropFields(out, media, path, ["width", "height", "duration", "seed", "revisedPrompt"], item);
    out.extensions(media.extensions, path, item);
    list.push(item);
  };
  for (const [index, output] of (task.outputs ?? []).entries()) write(output, `outputs[${index}]`);
  body.output = list;

  // A Generation holds its failure fields, null while it hasn't failed.
  const error = task.error;
  body.failure_reason = error === undefined || error.message === "" ? null : error.message;
  body.failure_code = null;
  if (error !== undefined) {
    const codeOf = moderated(error, MODERATED);
    put(body, ["failure_code"], settleErrorType(out, error.type, codeOf, moderation, given));
    dropFields(out, error, "error", ["param", "status"], given);
    joinExtensions(out, error.extensions, "error", body, given);
  }
  dropFields(out, task, "", ["progress", "updatedAt", "usage"], given);
  put(body, ["state"], state);
  mergeInto(body, given);
  taskExtensions(out, task.extensions, body, "state");
  return { status: options.answer === "start" ? 201 : 200, body };
}

function poll(task: GenerationTask): AiHttpRequest {
  return { method: "GET", path: `${GENERATIONS}/${segment(idOf(task))}` };
}

// --- Errors -----------------------------------------------------------------------------------

/** The type that Luma gives an error, by its code and HTTP status. */
function errorType(code: string | undefined, status: number | undefined): AiErrorType | undefined {
  return code === ARTIFACT_MODERATED ? "content_filter" : typeOfStatus(status);
}

function readError(body: unknown, status?: number): AiError {
  const fields = new Fields(isRecord(body) ? body : {}, "body");
  const error: AiError = { message: typeof body === "string" ? body : "" };
  const detail = fields.string("detail");
  if (detail !== undefined) error.message = detail;
  const code = fields.string("error", "code");
  if (code !== undefined) error.code = code;
  const type = errorType(code, status);
  if (type !== undefined) error.type = type;
  if (status !== undefined) error.status = status;
  extend(error, API, fields.rest());
  return error;
}

function writeError(error: AiError): { status: number; body: Record<string, unknown> } {
  const code = error.code ?? (error.type === "content_filter" ? ARTIFACT_MODERATED : undefined);
  // The error's own status, where Luma gives it the same type, and the type's otherwise.
  const status =
    error.status !== undefined &&
    error.type !== undefined &&
    errorType(code, error.status) === error.type
      ? error.status
      : error.type === "content_filter"
        ? 422
        : statusOf(error);
  const body: Record<string, unknown> = { detail: error.message };
  if (code !== undefined) put(body, ["error", "code"], code);
  const own = error.extensions?.[API];
  if (own !== undefined) mergeInto(body, own);
  return { status, body };
}

/** The module of `luma.generations`. */
export const luma: GenerationModule = {
  prefix: "/v1",
  readRequest,
  writeRequest,
  readTask,
  writeTask,
  poll,
  cancel: () => undefined,
  readError,
  writeError,
};
