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
  mapValue,
  mergeInto,
  type Output,
  settled,
  TextSchema,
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
  dropErrorDetails,
  dropFields,
  Fields,
  type GenerationModule,
  InputFields,
  jsonBody,
  listOfOne,
  mergeListOfOne,
  type OutputItem,
  outputDefault,
  own,
  pathPart,
  put,
  type RequestField,
  readTier,
  segment,
  settleErrorType,
  settleOutput,
  settleOutputKind,
  sniff,
  unheldOutputs,
  unmappedFields,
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

/** Stands for the code of an error that Veo reports as filtered videos of a response instead. */
const FILTERED = "FILTERED";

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
  content_filter: FILTERED,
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
  // What the fallback gives for fields goes into the body last, and what it gives for inputs into
  // the instance, so that no field replaces it.
  const given: Record<string, unknown> = {};
  const held: Record<string, unknown> = {};
  settleOutputKind(out, request.output, "video", given);
  const model = settled(out, "model", request.model, given, TextSchema);
  const instance: Record<string, unknown> = {};
  body.instances = [instance];
  if (request.prompt !== undefined) instance.prompt = request.prompt;

  const fields = new InputFields(out, request.inputs, instance, held);
  fields.write((input, path) => {
    const { type, role } = input;
    let key: string | undefined;
    let referenceType: string | undefined;
    if (role === "first_frame" && type === "image") key = "image";
    else if (role === "last_frame" && type === "image") key = "lastFrame";
    else if (role === "source" && type === "video") key = "video";
    else if (role === "mask" && (type === "image" || type === "video")) key = "mask";
    else if (role === "reference" && type === "image") referenceType = "asset";
    else if (role === "style" && type === "image") referenceType = "style";
    // Each of the instance's fields holds one input; a second one has no field.
    const fits =
      key === undefined
        ? referenceType !== undefined && fields.joins("referenceImages")
        : fields.free(key);
    const media = fits ? writeMedia(input.media) : undefined;
    if (media === undefined) return false;
    if (key !== undefined) {
      if (key === "mask") dropFields(out, input, path, ["maskMode"], media);
      out.extensions(input.extensions, path, media);
      fields.put(media, key);
      return true;
    }
    const item: Record<string, unknown> = { image: media, referenceType };
    out.extensions(input.extensions, path, item);
    fields.add("referenceImages", [item]);
    return true;
  });
  mergeInto(instance, held);

  if (request.count !== undefined) put(body, ["parameters", "sampleCount"], request.count);
  if (request.duration !== undefined) {
    put(body, ["parameters", "durationSeconds"], request.duration);
  }
  if (request.aspectRatio !== undefined) {
    const writeRatio = (ratio: string): boolean => {
      if (ratio === "auto") return false;
      put(body, ["parameters", "aspectRatio"], ratio);
      return true;
    };
    mapValue(out, "aspectRatio", request.aspectRatio, "fail", given, writeRatio, TextSchema);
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
  unmappedFields(out, request, MAPPED, given);
  mergeInto(body, given);

  const remaining = mergeListOfOne(request.extensions?.[API], "instances", instance);
  out.extensions(withOwn(request.extensions, API, remaining), "", body);
  return { method: "POST", path: `/models/${segment(model ?? "")}:predictLongRunning`, body };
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

/**
 * The code of an operation's `error`, the error's own or the one of its type, or {@link FILTERED}.
 *
 * @param given What a fallback gives for fields of the `error`.
 */
function statusCode(
  error: AiError | undefined,
  out: Output,
  given: Record<string, unknown>,
): string | undefined {
  const { code } = error ?? {};
  const known = code !== undefined && CODES.includes(code) ? code : undefined;
  const codeOf = (type: AiErrorType | undefined) => {
    if (type === "content_filter") return FILTERED;
    return known ?? (type === undefined ? "UNKNOWN" : CODE_OF_TYPE[type]);
  };
  const typeOf = (name = "") => (name === FILTERED ? "content_filter" : TYPE_OF_CODE[name]);
  return settleErrorType(out, error?.type, codeOf, typeOf, given);
}

/** Writes an error as an operation's `error`, with its {@link statusCode}. */
function writeStatus(
  error: AiError | undefined,
  code: string,
  out: Output,
  given: Record<string, unknown>,
): Record<string, unknown> {
  const status: Record<string, unknown> = { code: CODES.indexOf(code) };
  if (error === undefined) return status;
  if (error.message !== "") status.message = error.message;
  dropErrorDetails(out, error, readStatus(status), given);
  mergeInto(status, given);
  mergeInto(status, own(error.extensions, API));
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
  // What the fallback gives for fields goes into the body last, so that no field replaces it.
  const given: Record<string, unknown> = {};
  put(body, ["name"], settled(out, "id", task.id, given, TextSchema));
  // Veo has no cancel, and so no cancelled operations.
  const reports = (value: string) =>
    value === "queued" || value === "running" || value === "succeeded" || value === "failed";
  const status = settled(out, "status", task.status, given, TextSchema, reports);
  const details: Record<string, unknown> = {};
  const code = status === "failed" ? statusCode(task.error, out, details) : undefined;
  const filtered = code === FILTERED;
  // Only a response holds videos: that of a task that succeeded, or whose videos Veo filtered.
  const holds = status === "succeeded" || filtered;
  if (status === "running") body.done = false;
  else if (status === "succeeded" || status === "failed") body.done = true;
  if (code !== undefined && !filtered) body.error = writeStatus(task.error, code, out, details);
  dropFields(out, task, "", ["model", "progress"], given);
  if (status !== "failed") dropFields(out, task, "", ["error"], given);
  dropFields(out, task, "", ["createdAt", "updatedAt", "usage"], given);

  const videos: unknown[] = [];
  const write = (output: OutputItem, path: string): void => {
    if (output.type === "vendor" && output.api === API) {
      videos.push(output.value);
      return;
    }
    const video = output as GenerationMediaOutput;
    const item = video.type === "video" ? writeMedia(video.media) : undefined;
    if (item === undefined) {
      settleOutput(out, path, output, outputDefault(output, API), write, videos);
      return;
    }
    dropFields(out, video, path, ["width", "height", "duration", "seed", "revisedPrompt"], item);
    out.extensions(video.extensions, path, item);
    videos.push(item);
  };
  if (!holds) unheldOutputs(out, task.outputs, given, API);
  else {
    for (const [index, item] of (task.outputs ?? []).entries()) write(item, `outputs[${index}]`);
    const response: Record<string, unknown> = { "@type": RESPONSE_TYPE };
    if (videos.length > 0) response.videos = videos;
    const reported = new Fields(own(task.extensions, API), "");
    const count = reported.get("response", "raiMediaFilteredCount");
    if (filtered && !(typeof count === "number" && count > 0)) {
      response.raiMediaFilteredCount = 1;
      if (task.error?.message) response.raiMediaFilteredReasons = [task.error.message];
    }
    body.response = response;
  }
  mergeInto(body, given);
  out.extensions(task.extensions, "", body);
  if (filtered && task.error !== undefined) {
    // The response says of the error what its reasons say.
    const read: GenerationTask = {};
    readResponse(new Fields(body, "body"), read);
    dropErrorDetails(out, task.error, read.error, body);
  }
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
