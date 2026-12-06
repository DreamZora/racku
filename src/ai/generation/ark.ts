/**
 * Seedream and Seedance on Volcengine Ark and BytePlus ModelArk, `ark.images` and `ark.videos`:
 * Seedream's requests and its answers, which come at once; Seedance's tasks, their polls, and
 * their cancels; and error bodies, which are read and written with the shape of OpenAI's, since
 * Ark's own are unverified.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-mappings
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#errors
 */
import { readOpenAiError, writeOpenAiError } from "../chat/openai-errors.ts";
import {
  type AiError,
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
  formatSize,
  fromRawBase64,
  type GenerationModule,
  jsonBody,
  mapValue,
  mediaOf,
  parseSize,
  type RequestField,
  readAspect,
  readTier,
  required,
  Statuses,
  segment,
  settle,
  toSeconds,
  unmappedFields,
  urlOrDataUrl,
  without,
  writeAspect,
  writeTier,
} from "./shared.ts";

const IMAGES = "ark.images";
const VIDEOS = "ark.videos";

const IMAGE_PATH = "/images/generations";
const TASKS = "/contents/generations/tasks";

/** Seedance's media in Ark's asset library, `asset://<id>`, which read as files of Ark. */
const ASSET = "asset://";

const IMAGE_FORMATS = new Map([
  ["png", "image/png"],
  ["jpeg", "image/jpeg"],
]);
const VIDEO_FORMATS = new Map([
  ["mp4", "video/mp4"],
  ["mov", "video/quicktime"],
]);

/** Seedream's tiers, such as `2K` and `1.5K`. */
const TIER = /^\d+(\.\d+)?k$/i;

/** The codes of Ark's moderation, such as `OutputVideoSensitiveContentDetected`. */
const MODERATION = /SensitiveContentDetected/;

/** Seedance's statuses; `expired` reads as `failed`, with an error of the type `timeout`. */
const STATUSES = new Statuses([
  ["queued", "queued"],
  ["running", "running"],
  ["succeeded", "succeeded"],
  ["failed", "failed"],
  ["cancelled", "cancelled"],
  ["expired", "failed"],
]);

/** The message of the error of a task that Seedance let expire, for which it may send none. */
const EXPIRED = "The task expired before it ended";

/** Inverts a map of vendor values to the form's. */
function inverse(map: ReadonlyMap<string, string>): Map<string, string> {
  return new Map([...map].map(([vendor, form]) => [form, vendor]));
}
const IMAGE_FORMAT_OF = inverse(IMAGE_FORMATS);
const VIDEO_FORMAT_OF = inverse(VIDEO_FORMATS);

// --- Shared -----------------------------------------------------------------------------------

/**
 * Settles an input or an output without an equivalent: a replacement is written once, and a raw
 * value, which must be an object, is applied as the module applies its vendor items.
 */
function settleItem(
  out: Output,
  path: string,
  item: unknown,
  otherwise: "drop" | "fail",
  write: (replacement: unknown) => void,
  raw: (value: Record<string, unknown>) => void,
): void {
  const outcome = out.unmapped("item", path, item, otherwise);
  if ("replace" in outcome) out.replacement(() => write(outcome.replace));
  else if ("raw" in outcome) {
    if (!isRecord(outcome.raw)) {
      throw invalid(`the fallback's raw value for ${path} must be an object`, { path });
    }
    raw(outcome.raw);
  }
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
  keys: readonly (keyof GenerationTask)[],
): void {
  for (const key of keys) {
    if (task[key] !== undefined) settle(out, key, task[key], "drop", body);
  }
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

/** Settles a status that an answer can't express, or its absence. */
function failStatus(task: GenerationTask, out: Output, body: Record<string, unknown>): void {
  if (task.status === undefined) required(out, "status", body);
  else settle(out, "status", task.status, "fail", body);
}

/** Reads a failed task's `error`, `{ code, message }`; Ark's moderation codes are `content_filter`. */
function readTaskError(value: Record<string, unknown>, api: string): AiError {
  const fields = new Fields(value, "body.error");
  const error: AiError = { message: fields.string("message") ?? "" };
  const code = fields.string("code");
  if (code !== undefined) {
    error.code = code;
    if (MODERATION.test(code)) error.type = "content_filter";
  }
  extend(error, api, fields.rest());
  return error;
}

/**
 * Writes a task's `error`, `{ code, message }`, with a code for an error without one: the
 * moderation code of the output for `content_filter`, and Ark's internal error otherwise.
 */
function writeTaskError(error: AiError, out: Output, filtered: string): Record<string, unknown> {
  const code = error.code ?? (error.type === "content_filter" ? filtered : "InternalServiceError");
  const body: Record<string, unknown> = { code, message: error.message };
  if (error.param !== undefined) settle(out, "error.param", error.param, "drop", body);
  if (error.status !== undefined) settle(out, "error.status", error.status, "drop", body);
  out.extensions(error.extensions, "error", body);
  return body;
}

/** Reads `usage`: `output_tokens` or `completion_tokens`, and `total_tokens`. */
function readUsage(fields: Fields, task: GenerationTask, api: string, output: string): void {
  const usage = fields.record("usage");
  if (usage === undefined) return;
  fields.take("usage");
  const inner = new Fields(usage, "body.usage");
  task.usage = {};
  const tokens = inner.number(output);
  if (tokens !== undefined) task.usage.outputTokens = tokens;
  const total = inner.number("total_tokens");
  if (total !== undefined) task.usage.totalTokens = total;
  extend(task.usage, api, inner.rest());
}

/** Writes `usage`; Ark counts no input tokens, so they drop. */
function writeUsage(
  task: GenerationTask,
  out: Output,
  body: Record<string, unknown>,
  output: string,
): void {
  if (task.usage === undefined) return;
  const usage: Record<string, unknown> = {};
  if (task.usage.outputTokens !== undefined) usage[output] = task.usage.outputTokens;
  if (task.usage.totalTokens !== undefined) usage.total_tokens = task.usage.totalTokens;
  if (task.usage.inputTokens !== undefined) {
    settle(out, "usage.inputTokens", task.usage.inputTokens, "drop", usage);
  }
  out.extensions(task.usage.extensions, "usage", usage);
  body.usage = usage;
}

/** Reads an error body of Ark, after OpenAI's shape; its moderation codes are `content_filter`. */
function readArkError(api: string, body: unknown, status?: number): AiError {
  const error = readOpenAiError(api, body, status);
  if (error.code !== undefined && MODERATION.test(error.code)) error.type = "content_filter";
  return error;
}

/** Writes an error body of Ark; `content_filter` is its moderation error, with 400. */
function writeArkError(
  api: string,
  error: AiError,
): { status: number; body: Record<string, unknown> } {
  const written = writeOpenAiError(api, error);
  const inner = written.body.error;
  if (error.type === "content_filter" && isRecord(inner) && inner.code === null) {
    inner.code = "SensitiveContentDetected";
  }
  return written;
}

// --- Seedream ---------------------------------------------------------------------------------

/** Reads a reference of Seedream, a URL or a data URL, or keeps it as the vendor fields it was. */
function readReference(
  value: unknown,
  path: string,
  vendor: Record<string, unknown>,
): GenerationInput | VendorItem {
  const media = typeof value === "string" ? mediaOf(value) : undefined;
  if (media === undefined) {
    return { type: "vendor", api: IMAGES, value: keep(vendor, path) } satisfies VendorItem;
  }
  return { type: "image", role: "reference", media } satisfies GenerationInput;
}

function readImagesRequest(http: AiHttpRequest): GenerationRequest {
  const path = http.path.split("?")[0];
  if (path !== IMAGE_PATH) {
    throw invalid(`${http.path} isn't a path of Seedream's API`, { path: http.path });
  }
  const fields = new Fields(jsonBody(http, IMAGES), "body");
  const request: GenerationRequest = { output: "image" };
  const model = fields.string("model");
  if (model !== undefined) request.model = model;
  const prompt = fields.string("prompt");
  if (prompt !== undefined) request.prompt = prompt;
  // `size` holds either dimensions or a tier, never both.
  const size = fields.get("size");
  if (typeof size === "string") {
    const dimensions = parseSize(size, "x");
    if (dimensions !== undefined) {
      fields.take("size");
      request.width = dimensions.width;
      request.height = dimensions.height;
    } else if (TIER.test(size)) {
      fields.take("size");
      request.resolution = readTier(size);
    }
  }
  const format = fields.get("output_format");
  const mediaType = typeof format === "string" ? IMAGE_FORMATS.get(format) : undefined;
  if (mediaType !== undefined) {
    fields.take("output_format");
    request.format = mediaType;
  }
  const background = fields.oneOf(["auto", "transparent", "opaque"], "background");
  if (background !== undefined) request.background = background;
  const watermark = fields.boolean("watermark");
  if (watermark !== undefined) request.watermark = watermark;
  const user = fields.string("safety_identifier");
  if (user !== undefined) request.userId = user;

  const image = fields.get("image");
  if (image !== undefined) {
    fields.take("image");
    request.inputs = Array.isArray(image)
      ? image.map((item, index) => readReference(item, `body.image[${index}]`, { image: [item] }))
      : [readReference(image, "body.image", { image })];
  }
  extend(request, IMAGES, fields.rest());
  return request;
}

const IMAGE_FIELDS: readonly RequestField[] = [
  "model",
  "prompt",
  "width",
  "height",
  "resolution",
  "format",
  "background",
  "watermark",
  "userId",
];

function writeImagesRequest(request: GenerationRequest, out: Output): AiHttpRequest {
  const body: Record<string, unknown> = {};
  if (request.output !== "image") settle(out, "output", request.output, "fail", body);
  if (request.model === undefined) required(out, "model", body);
  else body.model = request.model;
  if (request.prompt !== undefined) body.prompt = request.prompt;
  // One field holds the size, so dimensions leave no place for a tier.
  if (request.width !== undefined && request.height !== undefined) {
    body.size = formatSize(request.width, request.height, "x");
    if (request.resolution !== undefined) {
      settle(out, "resolution", request.resolution, "fail", body);
    }
  } else if (request.resolution !== undefined) {
    body.size = writeTier(request.resolution, "upper");
  }
  if (request.format !== undefined) {
    mapValue(out, "format", request.format, "fail", body, (type) => {
      const name = IMAGE_FORMAT_OF.get(type);
      if (name === undefined) return false;
      body.output_format = name;
      return true;
    });
  }
  if (request.background !== undefined) body.background = request.background;
  if (request.watermark !== undefined) body.watermark = request.watermark;
  if (request.userId !== undefined) body.safety_identifier = request.userId;

  // One reference is a string, several a list, and a list read as one stays a list.
  const refs: unknown[] = [];
  let list = false;
  const vendor = (value: Record<string, unknown>): void => {
    if (Array.isArray(value.image)) {
      refs.push(...value.image);
      list = true;
    } else if (Object.hasOwn(value, "image")) refs.push(value.image);
    const others = without(value, "image");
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
      known.type === "image" && known.role === "reference" ? urlOrDataUrl(known.media) : undefined;
    if (ref === undefined) {
      settleItem(out, path, input, "fail", (replacement) => write(replacement, path), vendor);
      return;
    }
    // A reference is a string, so it has no fields of its own; other APIs' go to the fallback.
    out.extensions(known.extensions, path, {});
    refs.push(ref);
  };
  for (const [index, input] of (request.inputs ?? []).entries()) write(input, `inputs[${index}]`);
  if (refs.length === 1 && !list) body.image = refs[0];
  else if (refs.length > 0) body.image = refs;

  unmappedFields(out, request, IMAGE_FIELDS, body);
  out.extensions(request.extensions, "", body);
  return { method: "POST", path: IMAGE_PATH, body };
}

/** Reads an image of `data[]`; one with an `error`, which failed alone, is a vendor item. */
function readImage(item: unknown, path: string): GenerationMediaOutput | VendorItem {
  if (!isRecord(item) || isRecord(item.error)) {
    return { type: "vendor", api: IMAGES, value: keep(item, path) };
  }
  const fields = new Fields(item, path);
  const b64 = fields.string("b64_json");
  const url = b64 === undefined ? fields.get("url") : undefined;
  let media: Media | undefined;
  if (b64 !== undefined) media = fromRawBase64(b64);
  else if (typeof url === "string") {
    const read = mediaOf(url);
    if (read?.type === "url") {
      media = read;
      fields.take("url");
    }
  }
  if (media === undefined) return { type: "vendor", api: IMAGES, value: keep(item, path) };
  const output: GenerationMediaOutput = { type: "image", media };
  const size = fields.get("size");
  const dimensions = typeof size === "string" ? parseSize(size, "x") : undefined;
  if (dimensions !== undefined) {
    fields.take("size");
    output.width = dimensions.width;
    output.height = dimensions.height;
  }
  extend(output, IMAGES, fields.rest());
  return output;
}

function readImagesTask(http: AiHttpResponse): GenerationTask {
  checkAnswer(http, IMAGES);
  const fields = new Fields(answerBody(http, IMAGES), "body");
  const task: GenerationTask = { status: "succeeded" };
  const model = fields.string("model");
  if (model !== undefined) task.model = model;
  const created = fields.number("created");
  if (created !== undefined) task.createdAt = created;
  const data = fields.list("data");
  if (data !== undefined) {
    fields.take("data");
    task.outputs = data.map((item, index) => readImage(item, `body.data[${index}]`));
  }
  // A top-level error means that no image was generated.
  const error = fields.record("error");
  const images = (task.outputs ?? []).some((output) => output.type === "image");
  if (error !== undefined && !images) {
    fields.take("error");
    task.status = "failed";
    task.error = readTaskError(error, IMAGES);
  }
  readUsage(fields, task, IMAGES, "output_tokens");
  extend(task, IMAGES, fields.rest());
  return task;
}

function writeImagesTask(task: GenerationTask, out: Output): AiHttpResponse {
  const body: Record<string, unknown> = {};
  const failed = task.status === "failed";
  // Seedream answers at once: it reports failures as errors, or as a top-level error.
  if (task.status !== "succeeded" && !failed) failStatus(task, out, body);
  if (task.model !== undefined) body.model = task.model;
  body.created = toSeconds(task.createdAt ?? Date.now() / 1000);

  const data: unknown[] = [];
  const write = (output: unknown, path: string): void => {
    if (!isRecord(output)) return;
    if (output.type === "vendor" && output.api === IMAGES) {
      data.push(output.value);
      return;
    }
    const image = output as unknown as GenerationMediaOutput;
    // An image in an answer makes it one that succeeded, so a failed one can't hold any.
    const media = image.type === "image" && !failed ? image.media : undefined;
    let item: Record<string, unknown> | undefined;
    if (media?.type === "data") item = { b64_json: media.data.toBase64() };
    else if (media?.type === "url") item = { url: media.url };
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
    if (image.width !== undefined && image.height !== undefined) {
      item.size = formatSize(image.width, image.height, "x");
    }
    dropDetails(image, out, path, item, ["duration", "seed", "revisedPrompt"]);
    out.extensions(image.extensions, path, item);
    data.push(item);
  };
  for (const [index, output] of (task.outputs ?? []).entries()) write(output, `outputs[${index}]`);
  if (task.outputs !== undefined || !failed) body.data = data;

  // A failure needs its top-level error, which a stale extension mustn't replace.
  const written: string[] = [];
  if (failed) {
    if (task.error === undefined) required(out, "error", body);
    else {
      body.error = writeTaskError(task.error, out, "OutputImageSensitiveContentDetected");
      written.push("error");
    }
  } else if (task.error !== undefined) {
    settle(out, "error", task.error, "drop", body);
  }
  writeUsage(task, out, body, "output_tokens");
  dropFields(task, out, body, ["id", "progress", "updatedAt"]);
  out.extensions(ownWithout(task.extensions, IMAGES, written), "", body);
  return { status: 200, body };
}

// --- Seedance ---------------------------------------------------------------------------------

/** Reads the media of a content item: a URL, a data URL, or an asset of Ark. */
function readContentMedia(url: string): Media | undefined {
  if (url.startsWith(ASSET) && url.length > ASSET.length) {
    return { type: "file", id: url.slice(ASSET.length), vendor: "ark" };
  }
  return mediaOf(url);
}

/** Writes the media of a content item; a video takes no data URL. */
function writeContentMedia(media: Media, type: GenerationInput["type"]): string | undefined {
  const asset = fileOf(media, "ark");
  if (asset !== undefined) return `${ASSET}${asset}`;
  if (media.type === "data" && type === "video") return undefined;
  return urlOrDataUrl(media);
}

/**
 * The content item of an input: its type, which names the field of its media, and its role. A
 * video that the output edits or extends is a reference video, as in Seedance's own edits.
 */
function contentOf(input: GenerationInput): { item: string; role: string } | undefined {
  if (input.type === "image") {
    if (input.role === "first_frame" || input.role === "last_frame") {
      return { item: "image_url", role: input.role };
    }
    if (input.role === "reference") return { item: "image_url", role: "reference_image" };
  } else if (input.type === "video") {
    if (input.role === "reference" || input.role === "source") {
      return { item: "video_url", role: "reference_video" };
    }
  } else if (input.type === "audio" && input.role === "reference") {
    return { item: "audio_url", role: "reference_audio" };
  }
  return undefined;
}

/**
 * Reads a content item of an input. An image without a role is a first frame; in a task that
 * edits or extends, the videos are what it edits or extends.
 */
function readContentInput(
  item: Record<string, unknown>,
  path: string,
  source: boolean,
): GenerationInput | undefined {
  const kind = item.type;
  let type: GenerationInput["type"];
  let role: string | undefined;
  if (kind === "image_url") {
    type = "image";
    if (item.role === undefined || item.role === "first_frame") role = "first_frame";
    else if (item.role === "last_frame") role = "last_frame";
    else if (item.role === "reference_image") role = "reference";
  } else if (kind === "video_url") {
    type = "video";
    if (item.role === "reference_video") role = source ? "source" : "reference";
  } else if (kind === "audio_url") {
    type = "audio";
    if (item.role === "reference_audio") role = "reference";
  } else {
    return undefined;
  }
  if (role === undefined) return undefined;
  const fields = new Fields(item, path);
  fields.take("type");
  fields.take("role");
  const url = fields.string(kind, "url");
  const media = url === undefined ? undefined : readContentMedia(url);
  if (media === undefined) return undefined;
  const input: GenerationInput = { type, role, media };
  extend(input, VIDEOS, fields.rest());
  return input;
}

function readVideosRequest(http: AiHttpRequest): GenerationRequest {
  const path = http.path.split("?")[0];
  if (path !== TASKS) {
    throw invalid(`${http.path} isn't a path of Seedance's API`, { path: http.path });
  }
  const fields = new Fields(jsonBody(http, VIDEOS), "body");
  const request: GenerationRequest = { output: "video" };
  const model = fields.string("model");
  if (model !== undefined) request.model = model;
  const resolution = fields.string("resolution");
  if (resolution !== undefined) request.resolution = readTier(resolution);
  const ratio = fields.string("ratio");
  if (ratio !== undefined) request.aspectRatio = readAspect(ratio, "adaptive");
  // -1, the model's choice of duration, has no equivalent and stays in the extensions.
  const duration = fields.get("duration");
  if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0) {
    fields.take("duration");
    request.duration = duration;
  }
  const seed = fields.integer("seed");
  if (seed !== undefined) request.seed = seed;
  const audio = fields.boolean("generate_audio");
  if (audio !== undefined) request.audio = audio;
  const watermark = fields.boolean("watermark");
  if (watermark !== undefined) request.watermark = watermark;
  const format = fields.get("output_format");
  const mediaType = typeof format === "string" ? VIDEO_FORMATS.get(format) : undefined;
  if (mediaType !== undefined) {
    fields.take("output_format");
    request.format = mediaType;
  }
  const callback = fields.string("callback_url");
  if (callback !== undefined) request.callbackUrl = callback;
  const user = fields.string("safety_identifier");
  if (user !== undefined) request.userId = user;
  // `auto` and `reference` let the model decide, which the form has no value for.
  const operation = fields.oneOf(["edit", "extend"], "omni_reference_task_type");
  if (operation !== undefined) request.operation = operation;

  const content = fields.list("content");
  if (content !== undefined) {
    fields.take("content");
    const inputs: (GenerationInput | VendorItem)[] = [];
    for (const [index, item] of content.entries()) {
      const at = `body.content[${index}]`;
      if (
        isRecord(item) &&
        item.type === "text" &&
        typeof item.text === "string" &&
        Object.keys(item).every((key) => key === "type" || key === "text") &&
        request.prompt === undefined
      ) {
        request.prompt = item.text;
        continue;
      }
      const input = isRecord(item)
        ? readContentInput(item, at, operation !== undefined)
        : undefined;
      inputs.push(input ?? { type: "vendor", api: VIDEOS, value: keep(item, at) });
    }
    if (inputs.length > 0) request.inputs = inputs;
  }
  extend(request, VIDEOS, fields.rest());
  return request;
}

const VIDEO_FIELDS: readonly RequestField[] = [
  "model",
  "prompt",
  "resolution",
  "aspectRatio",
  "duration",
  "seed",
  "audio",
  "watermark",
  "format",
  "callbackUrl",
  "userId",
  "operation",
];

function writeVideosRequest(request: GenerationRequest, out: Output): AiHttpRequest {
  const body: Record<string, unknown> = {};
  if (request.output !== "video") settle(out, "output", request.output, "fail", body);
  if (request.model === undefined) required(out, "model", body);
  else body.model = request.model;

  // The prompt is written first, before the media.
  const content: unknown[] = [];
  if (request.prompt !== undefined) content.push({ type: "text", text: request.prompt });
  const write = (input: unknown, path: string): void => {
    if (!isRecord(input)) return;
    if (input.type === "vendor" && input.api === VIDEOS) {
      content.push(input.value);
      return;
    }
    const known = input as unknown as GenerationInput;
    // Another API's vendor item has a type that no content item has.
    const kind = contentOf(known);
    const url = kind === undefined ? undefined : writeContentMedia(known.media, known.type);
    if (kind === undefined || url === undefined) {
      settleItem(
        out,
        path,
        input,
        "fail",
        (replacement) => write(replacement, path),
        (raw) => content.push(raw),
      );
      return;
    }
    const item: Record<string, unknown> = {
      type: kind.item,
      [kind.item]: { url },
      role: kind.role,
    };
    out.extensions(known.extensions, path, item);
    content.push(item);
  };
  for (const [index, input] of (request.inputs ?? []).entries()) write(input, `inputs[${index}]`);
  body.content = content;

  if (request.resolution !== undefined) body.resolution = writeTier(request.resolution, "lower");
  if (request.aspectRatio !== undefined) {
    body.ratio = writeAspect(request.aspectRatio, "adaptive");
  }
  if (request.duration !== undefined) body.duration = request.duration;
  if (request.seed !== undefined) body.seed = request.seed;
  if (request.audio !== undefined) body.generate_audio = request.audio;
  if (request.watermark !== undefined) body.watermark = request.watermark;
  if (request.format !== undefined) {
    mapValue(out, "format", request.format, "fail", body, (type) => {
      const name = VIDEO_FORMAT_OF.get(type);
      if (name === undefined) return false;
      body.output_format = name;
      return true;
    });
  }
  if (request.callbackUrl !== undefined) body.callback_url = request.callbackUrl;
  if (request.userId !== undefined) body.safety_identifier = request.userId;
  if (request.operation !== undefined) body.omni_reference_task_type = request.operation;

  unmappedFields(out, request, VIDEO_FIELDS, body);
  out.extensions(request.extensions, "", body);
  return { method: "POST", path: TASKS, body };
}

/**
 * The error of a task that Seedance let expire: the type `timeout` and the code `expired`, with
 * Seedance's own code, if it sent one, in the extensions, which the writer puts back.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-form
 */
function expiry(found: AiError | undefined): AiError {
  const error: AiError = { message: found?.message ?? EXPIRED, type: "timeout", code: "expired" };
  if (found?.param !== undefined) error.param = found.param;
  if (found?.extensions !== undefined) error.extensions = found.extensions;
  if (found?.code !== undefined && found.code !== "expired") {
    extend(error, VIDEOS, { code: found.code });
  }
  return error;
}

/** Reports whether an error is the one that the reader made for an expired task. */
function madeExpiry(error: AiError): boolean {
  return (
    error.code === "expired" &&
    error.message === EXPIRED &&
    error.param === undefined &&
    error.status === undefined &&
    error.extensions === undefined
  );
}

/** Reads a URL of `content`, or `undefined` for a value that isn't one. */
function contentUrl(fields: Fields, key: string): Media | undefined {
  const value = fields.get("content", key);
  const media = typeof value === "string" ? mediaOf(value) : undefined;
  if (media?.type !== "url") return undefined;
  fields.take("content", key);
  return media;
}

function readVideosTask(http: AiHttpResponse): GenerationTask {
  checkAnswer(http, VIDEOS);
  const fields = new Fields(answerBody(http, VIDEOS), "body");
  const task: GenerationTask = {};
  const id = fields.string("id");
  if (id !== undefined) task.id = id;
  const model = fields.string("model");
  if (model !== undefined) task.model = model;
  const created = fields.number("created_at");
  if (created !== undefined) task.createdAt = created;
  const updated = fields.number("updated_at");
  if (updated !== undefined) task.updatedAt = updated;

  const outputs: GenerationMediaOutput[] = [];
  const video = contentUrl(fields, "video_url");
  if (video !== undefined) {
    const output: GenerationMediaOutput = { type: "video", media: video };
    // The task's duration is its video's.
    const duration = fields.get("duration");
    if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0) {
      fields.take("duration");
      output.duration = duration;
    }
    outputs.push(output);
  }
  const frame = contentUrl(fields, "last_frame_url");
  if (frame !== undefined) outputs.push({ type: "image", media: frame });
  if (outputs.length > 0) task.outputs = outputs;

  const error = fields.record("error");
  if (error !== undefined) {
    fields.take("error");
    task.error = readTaskError(error, VIDEOS);
  }
  const status = fields.get("status");
  // A start answers with the id alone, which reads as queued.
  if (status === undefined) task.status = "queued";
  else {
    const parsed = STATUSES.parse(status);
    if (parsed.status !== undefined) task.status = parsed.status;
    if (!parsed.keep) fields.take("status");
    if (status === "expired") task.error = expiry(task.error);
  }
  readUsage(fields, task, VIDEOS, "completion_tokens");
  extend(task, VIDEOS, fields.rest());
  return task;
}

/** Seedance's status of a task: `expired` for one that expired, and otherwise the table's. */
function vendorStatus(task: GenerationTask, own: Record<string, unknown>): string | undefined {
  if (task.status === "failed" && task.error?.type === "timeout" && task.error.code === "expired") {
    return "expired";
  }
  if (task.status === undefined) return typeof own.status === "string" ? own.status : undefined;
  return STATUSES.value(task.status, own.status);
}

function writeVideosTask(
  task: GenerationTask,
  out: Output,
  options: GenerationWriteOptions,
): AiHttpResponse {
  const body: Record<string, unknown> = {};
  if (task.id === undefined) required(out, "id", body);
  else body.id = task.id;
  if (options.answer === "start") {
    // A start answers with the id of a task that hasn't ended, and nothing else.
    if (task.status !== "queued" && task.status !== "running") failStatus(task, out, body);
    for (const [index, output] of (task.outputs ?? []).entries()) {
      const otherwise = isRecord(output) ? outputDefault(output, VIDEOS) : "fail";
      settle(out, `outputs[${index}]`, output, otherwise, body, "item");
    }
    dropFields(task, out, body, ["model", "progress", "error", "createdAt", "updatedAt", "usage"]);
    out.extensions(ownWithout(task.extensions, VIDEOS, ["status"]), "", body);
    return { status: 200, body };
  }

  const own = task.extensions?.[VIDEOS] ?? {};
  if (task.model !== undefined) body.model = task.model;
  const status = vendorStatus(task, own);
  if (status === undefined) failStatus(task, out, body);
  else body.status = status;

  const content: Record<string, unknown> = {};
  const write = (output: unknown, path: string): void => {
    if (!isRecord(output)) return;
    if (output.type === "vendor" && output.api === VIDEOS && isRecord(output.value)) {
      mergeInto(body, output.value);
      return;
    }
    const known = output as unknown as GenerationMediaOutput;
    // A task holds one video and its last frame, each as a URL.
    const key =
      known.type === "video" ? "video_url" : known.type === "image" ? "last_frame_url" : undefined;
    const media = key === undefined || Object.hasOwn(content, key) ? undefined : known.media;
    if (key === undefined || media?.type !== "url") {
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
    content[key] = media.url;
    if (key === "video_url" && known.duration !== undefined) body.duration = known.duration;
    const details =
      key === "video_url"
        ? (["width", "height", "seed", "revisedPrompt"] as const)
        : (["width", "height", "duration", "seed", "revisedPrompt"] as const);
    dropDetails(known, out, path, body, details);
    // The outputs are fields of `content`, so an output's own fields go there.
    out.extensions(known.extensions, path, content);
  };
  for (const [index, output] of (task.outputs ?? []).entries()) write(output, `outputs[${index}]`);
  if (Object.keys(content).length > 0) body.content = content;

  const now = Date.now() / 1000;
  body.created_at = toSeconds(task.createdAt ?? now);
  body.updated_at = toSeconds(task.updatedAt ?? now);
  // The fields that the writer writes itself, which a stale extension mustn't replace.
  const written = ["status"];
  if (task.error !== undefined && !(status === "expired" && madeExpiry(task.error))) {
    body.error = writeTaskError(task.error, out, "OutputVideoSensitiveContentDetected");
    written.push("error");
  }
  writeUsage(task, out, body, "completion_tokens");
  dropFields(task, out, body, ["progress"]);
  out.extensions(ownWithout(task.extensions, VIDEOS, written), "", body);
  return { status: 200, body };
}

/** The path of a task, from its id, which every task of Seedance has. */
function taskPath(task: GenerationTask): string {
  if (typeof task.id !== "string") {
    throw invalid(`a task of ${VIDEOS} has the id that polls it`, { api: VIDEOS });
  }
  return `${TASKS}/${segment(task.id)}`;
}

// --- Modules ----------------------------------------------------------------------------------

/** The module of `ark.images`, Seedream. */
export const arkImages: GenerationModule = {
  prefix: "/v3",
  readRequest: readImagesRequest,
  writeRequest: writeImagesRequest,
  readTask: readImagesTask,
  writeTask: (task, out) => writeImagesTask(task, out),
  // stream: true, which stays in the extensions, answers with server-sent events, not a result.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#seedream
  unreadable: (http) => (isRecord(http.body) && http.body.stream === true ? "stream" : undefined),
  poll: () => undefined,
  cancel: () => undefined,
  readError: (body, status) => readArkError(IMAGES, body, status),
  writeError: (error) => writeArkError(IMAGES, error),
};

/** The module of `ark.videos`, Seedance. */
export const arkVideos: GenerationModule = {
  prefix: "/v3",
  readRequest: readVideosRequest,
  writeRequest: writeVideosRequest,
  readTask: readVideosTask,
  writeTask: writeVideosTask,
  poll: (task) => ({ method: "GET", path: taskPath(task) }),
  // Seedance's DELETE deletes a task that has ended, and cancels only a queued one.
  // @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-connector
  cancel: (task) =>
    task.status === "queued" ? { method: "DELETE", path: taskPath(task) } : undefined,
  readError: (body, status) => readArkError(VIDEOS, body, status),
  writeError: (error) => writeArkError(VIDEOS, error),
};
