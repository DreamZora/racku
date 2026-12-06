/**
 * Veo on Vertex AI, `google.veo`: the one instance and the parameters of `:predictLongRunning`,
 * and the long-running operation that `:fetchPredictOperation` reports, with its videos.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-mappings
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#gemini-images-and-veo
 */
import {
  type AiError,
  type AiErrorType,
  extend,
  fromBase64,
  invalid,
  isRecord,
  keep,
  type Media,
  mergeInto,
  type Output,
  table,
  type VendorItem,
} from "../common.ts";
import type { AiHttpRequest, AiHttpResponse } from "../http.ts";
import type {
  GenerationInput,
  GenerationMediaOutput,
  GenerationRequest,
  GenerationTask,
} from "./form.ts";
import { googleErrors, withOwn } from "./google-images.ts";
import {
  answerBody,
  checkAnswer,
  Fields,
  type GenerationModule,
  jsonBody,
  listOfOne,
  mapValue,
  mergeListOfOne,
  pathPart,
  put,
  type RequestField,
  readTier,
  required,
  segment,
  settle,
  sniff,
  unmappedFields,
  without,
  writeTier,
} from "./shared.ts";

const API = "google.veo";
const START = /^\/models\/([^/:]+):predictLongRunning$/;
/** The model in an operation's name, `projects/…/models/{model}/operations/{id}`. */
const OPERATION = /(?:^|\/)models\/([^/]+)\/operations\/[^/]+$/;
const RESPONSE_TYPE = "type.googleapis.com/cloud.ai.large_models.vision.GenerateVideoResponse";

/** The codes of `google.rpc.Status`, by number, which an operation's `error` holds. */
const CODES = [
  "OK",
  "CANCELLED",
  "UNKNOWN",
  "INVALID_ARGUMENT",
  "DEADLINE_EXCEEDED",
  "NOT_FOUND",
  "ALREADY_EXISTS",
  "PERMISSION_DENIED",
  "RESOURCE_EXHAUSTED",
  "FAILED_PRECONDITION",
  "ABORTED",
  "OUT_OF_RANGE",
  "UNIMPLEMENTED",
  "INTERNAL",
  "UNAVAILABLE",
  "DATA_LOSS",
  "UNAUTHENTICATED",
];

const TYPE_OF_CODE: Record<string, AiErrorType> = table({
  INVALID_ARGUMENT: "invalid_request",
  FAILED_PRECONDITION: "invalid_request",
  OUT_OF_RANGE: "invalid_request",
  UNAUTHENTICATED: "authentication",
  PERMISSION_DENIED: "permission",
  NOT_FOUND: "not_found",
  RESOURCE_EXHAUSTED: "rate_limit",
  UNAVAILABLE: "overloaded",
  INTERNAL: "server",
  UNKNOWN: "server",
  DATA_LOSS: "server",
  DEADLINE_EXCEEDED: "timeout",
});

const CODE_OF_TYPE: Record<AiErrorType, string> = {
  invalid_request: "INVALID_ARGUMENT",
  authentication: "UNAUTHENTICATED",
  billing: "FAILED_PRECONDITION",
  permission: "PERMISSION_DENIED",
  not_found: "NOT_FOUND",
  too_large: "INVALID_ARGUMENT",
  rate_limit: "RESOURCE_EXHAUSTED",
  overloaded: "UNAVAILABLE",
  server: "INTERNAL",
  timeout: "DEADLINE_EXCEEDED",
  content_filter: "INVALID_ARGUMENT",
};

// --- Media ------------------------------------------------------------------------------------

/**
 * Reads Veo's media, `{ bytesBase64Encoded, mimeType }` or `{ gcsUri, mimeType }`, with its other
 * fields; `undefined` for a value that holds neither, or both.
 */
function readMedia(
  value: unknown,
  path: string,
): { media: Media; rest?: Record<string, unknown> } | undefined {
  if (!isRecord(value)) return undefined;
  const bytes = Object.hasOwn(value, "bytesBase64Encoded");
  if (bytes === Object.hasOwn(value, "gcsUri")) return undefined;
  const fields = new Fields(value, path);
  const mimeType = fields.string("mimeType");
  let media: Media;
  if (bytes) {
    const text = fields.string("bytesBase64Encoded");
    const data = text === undefined ? undefined : fromBase64(text);
    if (data === undefined) return undefined;
    media = { type: "data", data, mediaType: mimeType ?? sniff(data) };
  } else {
    const url = fields.string("gcsUri");
    // Veo takes only gs:// URLs, so that is all the writer writes back.
    if (url === undefined || !url.startsWith("gs://")) return undefined;
    media =
      mimeType === undefined ? { type: "url", url } : { type: "url", url, mediaType: mimeType };
  }
  const others = fields.rest();
  return others === undefined ? { media } : { media, rest: others };
}

/** Writes media as Veo takes it: bytes, or a `gs://` URL; `undefined` for other media. */
function writeMedia(media: Media): Record<string, unknown> | undefined {
  if (media.type === "data") {
    return { bytesBase64Encoded: media.data.toBase64(), mimeType: media.mediaType };
  }
  if (media.type === "url" && media.url.startsWith("gs://")) {
    return media.mediaType === undefined
      ? { gcsUri: media.url }
      : { gcsUri: media.url, mimeType: media.mediaType };
  }
  return undefined;
}

// --- Requests ---------------------------------------------------------------------------------

/** The instance's fields that hold one input each, with the input's type and role. */
const SLOTS = [
  { key: "image", type: "image", role: "first_frame" },
  { key: "lastFrame", type: "image", role: "last_frame" },
  { key: "video", type: "video", role: "source" },
  { key: "mask", type: "image", role: "mask" },
] as const;

function readReference(item: unknown, path: string): GenerationInput | undefined {
  if (!isRecord(item)) return undefined;
  const fields = new Fields(item, path);
  // Google's SDK sends ASSET and STYLE, which the writer writes in lowercase, as the REST
  // reference has them.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#gemini-images-and-veo
  const value = fields.get("referenceType");
  const kind = typeof value === "string" ? value.toLowerCase() : undefined;
  const role = kind === "asset" ? "reference" : kind === "style" ? "style" : undefined;
  const image = readMedia(fields.get("image"), `${path}.image`);
  if (role === undefined || image === undefined) return undefined;
  fields.take("referenceType");
  fields.take("image");
  const input: GenerationInput = { type: "image", role, media: image.media };
  extend(input, API, fields.rest());
  if (image.rest !== undefined) extend(input, API, { image: image.rest });
  return input;
}

/** Reads the one instance; the fields it doesn't map go back into the instance as a list of one. */
function readInstance(instance: Record<string, unknown>, request: GenerationRequest): void {
  const path = "body.instances[0]";
  const fields = new Fields(instance, path);
  const prompt = fields.string("prompt");
  if (prompt !== undefined) request.prompt = prompt;
  const inputs: (GenerationInput | VendorItem)[] = [];
  for (const slot of SLOTS) {
    const value = fields.get(slot.key);
    if (value === undefined) continue;
    fields.take(slot.key);
    const at = `${path}.${slot.key}`;
    const read = readMedia(value, at);
    if (read === undefined) {
      inputs.push({ type: "vendor", api: API, value: { [slot.key]: keep(value, at) } });
      continue;
    }
    // A mask may be a video, as Veo's masks for removing objects may be.
    const mediaType =
      read.media.type === "data" || read.media.type === "url" ? read.media.mediaType : "";
    const type = slot.key === "mask" && mediaType?.startsWith("video/") ? "video" : slot.type;
    const input: GenerationInput = { type, role: slot.role, media: read.media };
    // Veo's own maskMode, such as insert or outpaint, stays in the input's extensions.
    extend(input, API, read.rest);
    inputs.push(input);
  }
  const references = fields.list("referenceImages");
  if (references !== undefined) {
    fields.take("referenceImages");
    for (const [index, item] of references.entries()) {
      const at = `${path}.referenceImages[${index}]`;
      const input = readReference(item, at);
      inputs.push(
        input ?? { type: "vendor", api: API, value: { referenceImages: [keep(item, at)] } },
      );
    }
  }
  if (inputs.length > 0) request.inputs = inputs;
  extend(request, API, listOfOne("instances", fields.rest()));
}

function readRequest(http: AiHttpRequest): GenerationRequest {
  const model = pathPart(http.path, START);
  if (model === undefined) {
    throw invalid(`${http.path} isn't a path of Veo's predictLongRunning`, { path: http.path });
  }
  const fields = new Fields(jsonBody(http, API), "body");
  const request: GenerationRequest = { output: "video", model };
  const instances = fields.list("instances");
  // instances of more than one item stay whole in the extensions.
  if (instances?.length === 1 && isRecord(instances[0])) {
    fields.take("instances");
    readInstance(instances[0], request);
  }
  const count = fields.positive("parameters", "sampleCount");
  if (count !== undefined) request.count = count;
  const duration = fields.get("parameters", "durationSeconds");
  if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0) {
    fields.take("parameters", "durationSeconds");
    request.duration = duration;
  }
  const aspect = fields.get("parameters", "aspectRatio");
  // Veo has no word for the model's choice, so a literal "auto" stays as it came.
  if (typeof aspect === "string" && aspect !== "auto") {
    fields.take("parameters", "aspectRatio");
    request.aspectRatio = aspect;
  }
  const resolution = fields.string("parameters", "resolution");
  if (resolution !== undefined) request.resolution = readTier(resolution);
  const seed = fields.integer("parameters", "seed");
  if (seed !== undefined) request.seed = seed;
  const negative = fields.string("parameters", "negativePrompt");
  if (negative !== undefined) request.negativePrompt = negative;
  const enhance = fields.boolean("parameters", "enhancePrompt");
  if (enhance !== undefined) request.enhancePrompt = enhance;
  const audio = fields.boolean("parameters", "generateAudio");
  if (audio !== undefined) request.audio = audio;
  const operation = fields.oneOf(["edit", "extend"], "parameters", "task");
  if (operation !== undefined) request.operation = operation;
  extend(request, API, fields.rest());
  return request;
}

const MAPPED: readonly RequestField[] = [
  "model",
  "prompt",
  "negativePrompt",
  "operation",
  "count",
  "aspectRatio",
  "resolution",
  "duration",
  "seed",
  "audio",
  "enhancePrompt",
];

function writeRequest(request: GenerationRequest, out: Output): AiHttpRequest {
  const body: Record<string, unknown> = {};
  if (request.output !== "video") settle(out, "output", request.output, "fail", body);
  if (request.model === undefined) required(out, "model", body);
  const instance: Record<string, unknown> = {};
  body.instances = [instance];
  if (request.prompt !== undefined) instance.prompt = request.prompt;

  const references: unknown[] = [];
  // Vendor items and raw answers hold instance fields; their reference images join the list.
  const merge = (value: Record<string, unknown>): void => {
    if (Array.isArray(value.referenceImages)) references.push(...value.referenceImages);
    mergeInto(instance, without(value, "referenceImages") ?? {});
  };
  const write = (input: unknown, path: string): void => {
    if (!isRecord(input)) return;
    if (input.type === "vendor") {
      if (input.api === API && isRecord(input.value)) merge(input.value);
      else writeOutcome(out.unmapped("item", path, input, "fail"), path);
      return;
    }
    const known = input as unknown as GenerationInput;
    let key: string | undefined;
    let referenceType: string | undefined;
    if (known.role === "first_frame" && known.type === "image") key = "image";
    else if (known.role === "last_frame" && known.type === "image") key = "lastFrame";
    else if (known.role === "source" && known.type === "video") key = "video";
    else if (known.role === "mask" && (known.type === "image" || known.type === "video")) {
      key = "mask";
    } else if (known.role === "reference" && known.type === "image") referenceType = "asset";
    else if (known.role === "style" && known.type === "image") referenceType = "style";
    // Each of the instance's fields holds one input; a second one has no field.
    if (key !== undefined && Object.hasOwn(instance, key)) key = undefined;
    const media =
      key !== undefined || referenceType !== undefined ? writeMedia(known.media) : undefined;
    if (media === undefined) {
      writeOutcome(out.unmapped("item", path, input, "fail"), path);
      return;
    }
    if (key !== undefined) {
      out.extensions(known.extensions, path, media);
      instance[key] = media;
      return;
    }
    const item: Record<string, unknown> = { image: media, referenceType };
    out.extensions(known.extensions, path, item);
    references.push(item);
  };
  const writeOutcome = (outcome: ReturnType<Output["unmapped"]>, path: string): void => {
    if ("replace" in outcome) out.replacement(() => write(outcome.replace, path));
    else if ("raw" in outcome) {
      if (!isRecord(outcome.raw)) {
        throw invalid(`the fallback's raw value for ${path} must be an object of fields`, { path });
      }
      merge(outcome.raw);
    }
  };
  for (const [index, input] of (request.inputs ?? []).entries()) write(input, `inputs[${index}]`);
  if (references.length > 0) instance.referenceImages = references;

  if (request.count !== undefined) put(body, ["parameters", "sampleCount"], request.count);
  if (request.duration !== undefined) {
    put(body, ["parameters", "durationSeconds"], request.duration);
  }
  if (request.aspectRatio !== undefined) {
    mapValue(out, "aspectRatio", request.aspectRatio, "fail", body, (ratio) => {
      if (ratio === "auto") return false;
      put(body, ["parameters", "aspectRatio"], ratio);
      return true;
    });
  }
  if (request.resolution !== undefined) {
    put(body, ["parameters", "resolution"], writeTier(request.resolution, "lower"));
  }
  if (request.seed !== undefined) put(body, ["parameters", "seed"], request.seed);
  if (request.negativePrompt !== undefined) {
    put(body, ["parameters", "negativePrompt"], request.negativePrompt);
  }
  if (request.enhancePrompt !== undefined) {
    put(body, ["parameters", "enhancePrompt"], request.enhancePrompt);
  }
  if (request.audio !== undefined) put(body, ["parameters", "generateAudio"], request.audio);
  if (request.operation !== undefined) put(body, ["parameters", "task"], request.operation);
  unmappedFields(out, request, MAPPED, body);

  const remaining = mergeListOfOne(request.extensions?.[API], "instances", instance);
  out.extensions(withOwn(request.extensions, API, remaining), "", body);
  return {
    method: "POST",
    path: `/models/${segment(request.model ?? "")}:predictLongRunning`,
    body,
  };
}

// --- Answers ----------------------------------------------------------------------------------

/** Reads an operation's `error`, a `google.rpc.Status`. */
function readStatus(status: Record<string, unknown>): AiError {
  const fields = new Fields(status, "body.error");
  const error: AiError = { message: fields.string("message") ?? "" };
  const number = fields.get("code");
  const code = Number.isSafeInteger(number) ? CODES[number as number] : undefined;
  if (code !== undefined) {
    fields.take("code");
    error.code = code;
    const type = TYPE_OF_CODE[code];
    if (type !== undefined) error.type = type;
  }
  extend(error, API, fields.rest());
  return error;
}

/** Writes an error as an operation's `error`, its code from the error's code or its type. */
function writeStatus(error: AiError | undefined, out: Output): Record<string, unknown> {
  const name =
    error?.code !== undefined && CODES.includes(error.code)
      ? error.code
      : error?.type === undefined
        ? "UNKNOWN"
        : CODE_OF_TYPE[error.type];
  const status: Record<string, unknown> = { code: CODES.indexOf(name) };
  if (error !== undefined && error.message !== "") status.message = error.message;
  out.extensions(error?.extensions, "error", status);
  return status;
}

function readResponse(fields: Fields, task: GenerationTask): void {
  const videos = fields.list("response", "videos");
  if (videos !== undefined) {
    fields.take("response", "videos");
    const outputs = videos.map((video, index): GenerationMediaOutput | VendorItem => {
      const path = `body.response.videos[${index}]`;
      const read = readMedia(video, path);
      if (read === undefined) return { type: "vendor", api: API, value: keep(video, path) };
      const output: GenerationMediaOutput = { type: "video", media: read.media };
      extend(output, API, read.rest);
      return output;
    });
    if (outputs.length > 0) task.outputs = outputs;
  }
  const filtered = fields.get("response", "raiMediaFilteredCount");
  if (task.outputs === undefined && typeof filtered === "number" && filtered > 0) {
    // Veo filtered every video; the counts and reasons stay in the extensions.
    const reasons = fields.get("response", "raiMediaFilteredReasons");
    const texts = Array.isArray(reasons)
      ? reasons.filter((reason) => typeof reason === "string")
      : [];
    task.status = "failed";
    task.error = {
      message: texts.length > 0 ? texts.join(" ") : `Veo filtered ${filtered} video(s)`,
      type: "content_filter",
    };
  }
}

function readTask(http: AiHttpResponse): GenerationTask {
  checkAnswer(http, API);
  const body = answerBody(http, API);
  const fields = new Fields(body, "body");
  const task: GenerationTask = {};
  const name = fields.string("name");
  if (name !== undefined) task.id = name;
  const done = fields.get("done");
  if (done === true) {
    fields.take("done");
    const error = fields.record("error");
    if (error !== undefined) {
      fields.take("error");
      task.status = "failed";
      task.error = readStatus(error);
    } else {
      task.status = "succeeded";
      readResponse(fields, task);
    }
  } else if (done === false) {
    fields.take("done");
    task.status = "running";
  } else if (done === undefined) {
    // The start reports only the name, and Veo reports nothing that tells a queued task from a
    // running one; a poll that reports more than the start hasn't ended either.
    const more = Object.keys(body).some((key) => key !== "name" && body[key] !== undefined);
    task.status = more ? "running" : "queued";
  }
  extend(task, API, fields.rest());
  return task;
}

function writeTask(task: GenerationTask, out: Output): AiHttpResponse {
  const body: Record<string, unknown> = {};
  if (task.id === undefined) required(out, "id", body);
  else body.name = task.id;
  const filtered = task.status === "failed" && task.error?.type === "content_filter";
  // Only a response holds videos: that of a task that succeeded, or whose videos Veo filtered.
  const holds = task.status === "succeeded" || filtered;
  switch (task.status) {
    case undefined:
      required(out, "status", body);
      break;
    case "queued":
      break;
    case "running":
      body.done = false;
      break;
    case "succeeded":
      body.done = true;
      break;
    case "failed":
      body.done = true;
      if (!filtered) body.error = writeStatus(task.error, out);
      break;
    default:
      // Veo has no cancel, and so no cancelled operations.
      settle(out, "status", task.status, "fail", body);
  }
  for (const field of ["model", "progress", "createdAt", "updatedAt", "usage"] as const) {
    if (task[field] !== undefined) settle(out, field, task[field], "drop", body);
  }

  const videos: unknown[] = [];
  const write = (output: unknown, path: string): void => {
    if (!isRecord(output)) return;
    if (output.type === "vendor" && output.api === API && holds) {
      videos.push(output.value);
      return;
    }
    const media = output as unknown as GenerationMediaOutput;
    const item =
      holds && media.type === "video" && isRecord(media.media)
        ? writeMedia(media.media)
        : undefined;
    if (item === undefined) {
      // Text and other vendors' outputs are commentary and details; videos it can't hold fail.
      const otherwise =
        output.type === "text" || (output.type === "vendor" && output.api !== API)
          ? "drop"
          : "fail";
      const outcome = out.unmapped("item", path, output, otherwise);
      if ("replace" in outcome) out.replacement(() => write(outcome.replace, path));
      else if ("raw" in outcome) {
        if (!isRecord(outcome.raw)) {
          throw invalid(`the fallback's raw value for ${path} must be a video`, { path });
        }
        videos.push(outcome.raw);
      }
      return;
    }
    for (const field of ["width", "height", "duration", "seed", "revisedPrompt"] as const) {
      if (media[field] !== undefined) settle(out, `${path}.${field}`, media[field], "drop", item);
    }
    out.extensions(media.extensions, path, item);
    videos.push(item);
  };
  for (const [index, output] of (task.outputs ?? []).entries()) write(output, `outputs[${index}]`);

  if (holds) {
    const response: Record<string, unknown> = { "@type": RESPONSE_TYPE };
    if (videos.length > 0) response.videos = videos;
    const own = new Fields(task.extensions?.[API] ?? {}, "");
    const count = own.get("response", "raiMediaFilteredCount");
    if (filtered && !(typeof count === "number" && count > 0)) {
      response.raiMediaFilteredCount = 1;
      if (task.error?.message) response.raiMediaFilteredReasons = [task.error.message];
    }
    body.response = response;
  }
  out.extensions(task.extensions, "", body);
  return { status: 200, body };
}

// --- Polls ------------------------------------------------------------------------------------

function poll(task: GenerationTask): AiHttpRequest {
  const id = task.id;
  if (typeof id !== "string" || id === "") {
    throw invalid(`a task of ${API} is polled by its operation's name, which the task lacks`, {
      api: API,
    });
  }
  const model = OPERATION.exec(id)?.[1];
  if (model === undefined) {
    throw invalid(`${id} isn't the name of an operation of a Veo model`, { api: API, id });
  }
  return {
    method: "POST",
    path: `/models/${segment(model)}:fetchPredictOperation`,
    body: { operationName: id },
  };
}

/** The module of `google.veo`. */
// No version prefix: Vertex's base holds the version before a project and a location.
// @decision .agents/decisions/261203_194801-ai-endpoints.md#version-prefixes-in-the-descriptions-of-requests
export const googleVeo: GenerationModule = {
  readRequest,
  writeRequest,
  readTask,
  writeTask,
  poll,
  cancel: () => undefined,
  ...googleErrors(API),
};
