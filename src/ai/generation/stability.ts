/**
 * Stability AI's Stable Image API, `stability.images`: multipart requests to the endpoint that the
 * model picks, answers as JSON or as the bytes of the image, and the tasks of the endpoints that
 * answer later, polled at `GET /results/{id}`.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-mappings
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#stability-ai
 */
import {
  type AiError,
  type AiErrorType,
  check,
  define,
  type Extensions,
  extend,
  invalid,
  isRecord,
  keep,
  mapValue,
  mergeInto,
  type Output,
  required,
  settled,
  TextSchema,
} from "../common.ts";
import type { AiHttpPart, AiHttpRequest, AiHttpResponse } from "../http.ts";
import {
  type GenerationInput,
  type GenerationMediaOutput,
  type GenerationRequest,
  type GenerationTask,
  GenerationTaskSchema,
  type GenerationWriteOptions,
} from "./form.ts";
import {
  checkAnswer,
  dropErrorDetails,
  dropFields,
  Fields,
  fromRawBase64,
  type GenerationModule,
  InputFields,
  joinExtensions,
  type OutputItem,
  outputDefault,
  own,
  ownWithout,
  pathPart,
  put,
  type RequestField,
  Statuses,
  segment,
  settleOutput,
  settleOutputKind,
  sniff,
  statusOf,
  typeOfStatus,
  unheldOutputs,
  unmappedFields,
} from "./shared.ts";

const API = "stability.images";
const PREFIX = "/stable-image/";
/** The models that name an endpoint below `/stable-image/`, such as `edit/inpaint`. */
const ENDPOINT = /^[a-z0-9-]+(\/[a-z0-9-]+)*$/;
/** Stability answers with the bytes alone unless asked for JSON, which also holds the seed. */
const ACCEPT_JSON = "application/json";
const FILTERED = "CONTENT_FILTERED";

const FORMATS = new Map([
  ["png", "image/png"],
  ["jpeg", "image/jpeg"],
  ["webp", "image/webp"],
]);
const FORMAT_OF = new Map([...FORMATS].map(([name, type]) => [type, name]));

/** Text fields of Stability's endpoints that hold numbers. */
const NUMBERS = new Set([
  "seed",
  "strength",
  "cfg_scale",
  "grow_mask",
  "creativity",
  "control_strength",
  "fidelity",
  "style_strength",
  "composition_fidelity",
  "change_strength",
  "left",
  "right",
  "up",
  "down",
  "preserve_original_subject",
  "original_background_depth",
  "light_source_strength",
]);

/** The file that each role goes to when its input names no part of its own. */
const PARTS = new Map([
  ["reference", "image"],
  ["mask", "mask"],
  ["style", "style_image"],
]);
const ROLES = new Map([...PARTS].map(([role, part]) => [part, role]));

const STATUSES = new Statuses([["in-progress", "running"]]);

const MAPPED: readonly RequestField[] = [
  "model",
  "prompt",
  "negativePrompt",
  "aspectRatio",
  "seed",
  "format",
];

/** A number from text that writes back as the same text, so that a round trip keeps the text. */
function numberOf(text: string): number | undefined {
  const number = Number(text);
  return Number.isFinite(number) && String(number) === text ? number : undefined;
}

// --- Requests ---------------------------------------------------------------------------------

/**
 * The parts of a request's multipart body.
 *
 * @throws RackError `AI_INVALID` for a request without one, or a part that is no text field or file.
 */
function partsOf(http: AiHttpRequest): AiHttpPart[] {
  const parts: unknown = http.multipart;
  if (!Array.isArray(parts)) {
    throw invalid(`a request of ${API} has a multipart body`, { api: API });
  }
  for (const [index, part] of parts.entries()) {
    const text = isRecord(part) && typeof part.value === "string";
    const file =
      isRecord(part) &&
      part.data instanceof Uint8Array &&
      typeof part.mediaType === "string" &&
      (part.filename === undefined || typeof part.filename === "string");
    if (!isRecord(part) || typeof part.name !== "string" || !(text || file)) {
      throw invalid(`multipart[${index}] of a request of ${API} is no text field or file`, {
        path: `multipart[${index}]`,
      });
    }
  }
  return parts as AiHttpPart[];
}

/**
 * The text fields of a multipart body, with numbers parsed in the fields that hold them, and a
 * field given more than once as a list, which the writer gives back as repeated fields.
 */
function textFields(parts: readonly AiHttpPart[]): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const part of parts) {
    if (!("value" in part)) continue;
    const value = NUMBERS.has(part.name) ? (numberOf(part.value) ?? part.value) : part.value;
    const current = Object.hasOwn(fields, part.name) ? fields[part.name] : undefined;
    if (current === undefined) define(fields, part.name, value);
    else define(fields, part.name, Array.isArray(current) ? [...current, value] : [current, value]);
  }
  return fields;
}

/**
 * The files of a multipart body as inputs, in their order. A file whose name isn't the one its
 * role goes to, or whose name an earlier file took, keeps its name as `part`.
 */
function readInputs(parts: readonly AiHttpPart[]): GenerationInput[] {
  const inputs: GenerationInput[] = [];
  const named = new Set<string>();
  for (const part of parts) {
    if ("value" in part) continue;
    const role = ROLES.get(part.name) ?? "reference";
    const input: GenerationInput = {
      type: "image",
      role,
      media: { type: "data", data: part.data, mediaType: part.mediaType },
    };
    if (role === "mask") input.maskMode = "white";
    const own: Record<string, unknown> = {};
    if (PARTS.get(role) !== part.name || named.has(part.name)) own.part = part.name;
    named.add(part.name);
    if (part.filename !== undefined) own.filename = part.filename;
    extend(input, API, own);
    inputs.push(input);
  }
  return inputs;
}

/** The model that an endpoint and, for `generate/sd3`, its field `model` name. */
function modelOf(endpoint: string, fields: Fields): string {
  if (endpoint === "generate/ultra" || endpoint === "generate/core") {
    return endpoint.slice("generate/".length);
  }
  if (endpoint !== "generate/sd3") return endpoint;
  const model = fields.get("model");
  if (typeof model === "string" && model.startsWith("sd3.")) {
    fields.take("model");
    return model;
  }
  return "sd3";
}

function readRequest(http: AiHttpRequest): GenerationRequest {
  const endpoint = pathPart(http.path, /^\/stable-image\/(.+)$/);
  if (endpoint === undefined || !ENDPOINT.test(endpoint)) {
    throw invalid(`${http.path} isn't a path of Stability's Stable Image API`, { path: http.path });
  }
  const parts = partsOf(http);
  const fields = new Fields(textFields(parts), "multipart");
  const request: GenerationRequest = { output: "image", model: modelOf(endpoint, fields) };
  // sd3's mode follows the inputs, which the writer gives it from.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#stability-ai
  if (endpoint === "generate/sd3") fields.oneOf(["text-to-image", "image-to-image"], "mode");
  const prompt = fields.string("prompt");
  if (prompt !== undefined) request.prompt = prompt;
  const negative = fields.string("negative_prompt");
  if (negative !== undefined) request.negativePrompt = negative;
  const ratio = fields.get("aspect_ratio");
  // Stability has no ratio for the model's choice, so "auto" stays as it came, for the writer.
  if (typeof ratio === "string" && ratio !== "auto") {
    fields.take("aspect_ratio");
    request.aspectRatio = ratio;
  }
  const seed = fields.integer("seed");
  if (seed !== undefined) request.seed = seed;
  const format = fields.get("output_format");
  const type = typeof format === "string" ? FORMATS.get(format) : undefined;
  if (type !== undefined) {
    fields.take("output_format");
    request.format = type;
  }
  const inputs = readInputs(parts);
  if (inputs.length > 0) request.inputs = inputs;
  extend(request, API, fields.rest());
  return request;
}

/**
 * The path of the endpoint that a model picks; `sd3.` models also go into the field `model`.
 *
 * @throws RackError `AI_INVALID` for a model that is neither one of Stability's nor an endpoint.
 */
function endpointOf(model: string, fields: Record<string, unknown>): string {
  if (model === "ultra" || model === "core" || model === "sd3") return `${PREFIX}generate/${model}`;
  if (model.startsWith("sd3.")) {
    fields.model = model;
    return `${PREFIX}generate/sd3`;
  }
  if (ENDPOINT.test(model)) return PREFIX + model.split("/").map(segment).join("/");
  throw invalid(
    `the model "${model}" is no model of ${API}, nor an endpoint below ${PREFIX}, such as edit/inpaint`,
    { path: "model", model },
  );
}

/** A value of a text field as text; `undefined` for `null`, which leaves the field out. */
function textOf(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  if ((typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean") {
    return String(value);
  }
  throw invalid(`the field ${name} of a request of ${API} holds what a multipart field can't`, {
    path: name,
  });
}

/** The text fields of a request as parts, a list as repeated fields. */
function textParts(fields: Record<string, unknown>): AiHttpPart[] {
  const parts: AiHttpPart[] = [];
  for (const name of Object.keys(fields)) {
    const value = fields[name];
    for (const item of Array.isArray(value) ? value : [value]) {
      const text = textOf(item, name);
      if (text !== undefined) parts.push({ name, value: text });
    }
  }
  return parts;
}

function writeRequest(request: GenerationRequest, out: Output): AiHttpRequest {
  const fields: Record<string, unknown> = {};
  // The fields that the inputs hold go after the form's, and what the fallback gives for fields
  // goes last, so that no field replaces it.
  const extra: Record<string, unknown> = {};
  const given: Record<string, unknown> = {};
  settleOutputKind(out, request.output, "image", given);
  const model = settled(out, "model", request.model, given, TextSchema);
  const path = model === undefined ? PREFIX : endpointOf(model, fields);

  const files: AiHttpPart[] = [];
  const used = new Set<string>();
  // The inputs of the form are files, and Stability's own ones hold text fields.
  new InputFields(out, request.inputs, extra, given).write((input, path) => {
    const media = input.media;
    const held = own(input.extensions, API);
    const usual = PARTS.get(input.role);
    // The first input of a role takes the role's file; another one needs a part of its own.
    let name: string | undefined;
    if (typeof held.part === "string") name = held.part;
    else if (usual !== undefined && !used.has(usual)) name = usual;
    if (
      input.type !== "image" ||
      media.type !== "data" ||
      usual === undefined ||
      (input.role === "mask" && input.maskMode === "alpha") ||
      name === undefined
    ) {
      return false;
    }
    const file: AiHttpPart = { name, data: media.data, mediaType: media.mediaType };
    if (typeof held.filename === "string") file.filename = held.filename;
    files.push(file);
    used.add(name);
    // Other fields of an input have no place in a file, so they join the request's fields.
    const extensions = ownWithout(input.extensions, API, ["part", "filename"]);
    joinExtensions(out, extensions, path, extra, given);
    return true;
  });

  // An image makes a request to ultra or sd3 one of image to image, which Stability takes with a
  // strength, and for sd3 with its mode and no aspect ratio.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#stability-ai
  const sd3 = path === `${PREFIX}generate/sd3`;
  const toImage = (sd3 || path === `${PREFIX}generate/ultra`) && used.has("image");
  if (request.prompt !== undefined) fields.prompt = request.prompt;
  if (request.negativePrompt !== undefined) fields.negative_prompt = request.negativePrompt;
  if (request.aspectRatio !== undefined) {
    // Stability has no ratio for the model's choice: without one, it makes 1:1.
    const writeRatio = (ratio: string): boolean => {
      if (ratio === "auto" || (sd3 && toImage)) return false;
      fields.aspect_ratio = ratio;
      return true;
    };
    mapValue(out, "aspectRatio", request.aspectRatio, "fail", given, writeRatio, TextSchema);
  }
  if (request.seed !== undefined) fields.seed = request.seed;
  if (request.format !== undefined) {
    const writeFormat = (type: string): boolean => {
      const name = FORMAT_OF.get(type);
      if (name === undefined) return false;
      fields.output_format = name;
      return true;
    };
    mapValue(out, "format", request.format, "fail", given, writeFormat, TextSchema);
  }
  if (toImage) {
    if (sd3) fields.mode = "image-to-image";
    // The form has no strength, and Stability documents no default for it.
    if (request.extensions?.[API]?.strength === undefined) required(out, "strength", given);
  }

  unmappedFields(out, request, MAPPED, given);
  mergeInto(fields, extra);
  mergeInto(fields, given);
  out.extensions(request.extensions, "", fields);
  return {
    method: "POST",
    path,
    headers: { accept: ACCEPT_JSON },
    multipart: [...files, ...textParts(fields)],
  };
}

// --- Answers ----------------------------------------------------------------------------------

function filteredError(): AiError {
  return {
    message: "Stability's content moderation filtered the image, which it blurred",
    type: "content_filter",
    code: FILTERED,
  };
}

/** A header of an answer, by its lowercase name. */
function headerOf(headers: unknown, name: string): string | undefined {
  if (!isRecord(headers)) return undefined;
  for (const key of Object.keys(headers)) {
    const value = headers[key];
    if (key.toLowerCase() === name && typeof value === "string") return value;
  }
  return undefined;
}

/** An answer of bytes, with the headers `content-type`, `finish-reason`, and `seed`. */
function readBytes(data: Uint8Array, headers: unknown): GenerationTask {
  if (data.byteLength === 0) {
    throw invalid(`an answer of ${API} of bytes holds no image`, { api: API });
  }
  const type = headerOf(headers, "content-type")?.split(";")[0]?.trim().toLowerCase();
  const known = type !== undefined && type !== "" && type !== "application/octet-stream";
  const output: GenerationMediaOutput = {
    type: "image",
    media: { type: "data", data, mediaType: known ? type : sniff(data) },
  };
  const seed = headerOf(headers, "seed");
  if (seed !== undefined) {
    const number = numberOf(seed);
    if (number !== undefined && Number.isSafeInteger(number)) output.seed = number;
    else extend(output, API, { seed });
  }
  const reason = headerOf(headers, "finish-reason");
  if (reason !== undefined) extend(output, API, { finish_reason: reason });
  const task: GenerationTask = { status: reason === FILTERED ? "failed" : "succeeded" };
  if (reason === FILTERED) task.error = filteredError();
  task.outputs = [output];
  return task;
}

function readTask(http: AiHttpResponse): GenerationTask {
  checkAnswer(http, API);
  if (http.body instanceof Uint8Array) return readBytes(http.body, http.headers);
  if (!isRecord(http.body)) {
    throw invalid(`an answer of ${API} has a JSON object or the bytes of an image as its body`, {
      api: API,
    });
  }
  const fields = new Fields(http.body, "body");
  const task: GenerationTask = {};
  const id = fields.string("id");
  if (id !== undefined) task.id = id;
  const image = fields.get("image");
  const reason = fields.get("finish_reason");
  if (image !== undefined || reason !== undefined) {
    // A result: the finish reason says whether moderation blurred it.
    task.status = reason === FILTERED ? "failed" : "succeeded";
    if (reason === FILTERED) task.error = filteredError();
    const media = typeof image === "string" ? fromRawBase64(image) : undefined;
    if (media !== undefined) {
      fields.take("image");
      const output: GenerationMediaOutput = { type: "image", media };
      const seed = fields.integer("seed");
      if (seed !== undefined) output.seed = seed;
      if (reason !== undefined) {
        fields.take("finish_reason");
        extend(output, API, { finish_reason: keep(reason, "body.finish_reason") });
      }
      task.outputs = [output];
    }
  } else {
    const status = fields.get("status");
    if (status === undefined) {
      if (id !== undefined) task.status = "queued";
    } else {
      const read = STATUSES.parse(status);
      if (read.status !== undefined) task.status = read.status;
      if (!read.keep) fields.take("status");
    }
  }
  extend(task, API, fields.rest());
  return task;
}

/** Extensions without the API's own fields that `stale` names, so that the form's fields win. */
function fresh(
  extensions: Extensions | undefined,
  stale: (key: string, value: unknown) => boolean,
): Extensions | undefined {
  const own = extensions?.[API];
  if (extensions === undefined || own === undefined) return extensions;
  const kept: Record<string, unknown> = {};
  for (const key of Object.keys(own)) if (!stale(key, own[key])) define(kept, key, own[key]);
  const result: Extensions = {};
  for (const api of Object.keys(extensions)) {
    const fields = extensions[api];
    if (fields !== undefined) define(result, api, api === API ? kept : fields);
  }
  return result;
}

/** Writes the outputs of a result, which holds one image as base64, beside its seed. */
function writeOutputs(
  task: GenerationTask,
  out: Output,
  body: Record<string, unknown>,
  given: Record<string, unknown>,
  stale: (key: string, value: unknown) => boolean,
): void {
  let written = false;
  let result: Record<string, unknown> = {};
  const write = (output: OutputItem, at: string): void => {
    if (output.type === "vendor" && output.api === API && isRecord(output.value)) {
      mergeInto(result, output.value);
      return;
    }
    const image = output as GenerationMediaOutput;
    const taken = written || given.image !== undefined;
    if (image.type !== "image" || image.media.type !== "data" || taken) {
      settleOutput(out, at, output, outputDefault(output), write, (raw) => mergeInto(given, raw));
      return;
    }
    written = true;
    result.image = image.media.data.toBase64();
    if (image.seed !== undefined) result.seed = image.seed;
    dropFields(out, image, at, ["width", "height", "duration", "revisedPrompt"], given);
    joinExtensions(out, fresh(image.extensions, stale), at, result, given);
  };
  for (const [index, output] of (task.outputs ?? []).entries()) write(output, `outputs[${index}]`);
  const images = [result.image, given.image, own(task.extensions, API).image];
  if (images.every((image) => image === undefined)) {
    required(out, "outputs", given, (value) => {
      const what = "the fallback's replacement for outputs";
      const { outputs = [] } = check(GenerationTaskSchema, { outputs: value }, what);
      // They take the place of the whole list, the vendor's own ones included.
      result = {};
      for (const [index, output] of outputs.entries()) write(output, `outputs[${index}]`);
      return written;
    });
  }
  mergeInto(body, result);
}

function writeTask(
  task: GenerationTask,
  out: Output,
  options: GenerationWriteOptions,
): AiHttpResponse {
  const body: Record<string, unknown> = {};
  // What the fallback gives for fields goes into the body last, so that no field replaces it.
  const given: Record<string, unknown> = {};
  const error = task.error;
  // A status that the reader didn't know, which goes back with the extensions.
  const unknown = task.status === undefined && own(task.extensions, API).status !== undefined;
  // Stability reports failures as errors, which writeError writes, except for an image that its
  // moderation blurred, and cancels nothing. A start, whose id alone reads as queued, can't say
  // that the task runs already, which drops by default.
  const start = options.answer === "start";
  const expresses = (value: string) =>
    value === "succeeded" ||
    value === "queued" ||
    (value === "running" && !start) ||
    (value === "failed" && error?.type === "content_filter");
  const otherwise = start && task.status === "running" ? "drop" : "fail";
  const known = unknown
    ? undefined
    : settled(out, "status", task.status, given, TextSchema, expresses, otherwise);
  const filtered = known === "failed";
  // A finish reason that contradicts the task's status is stale: the status wins.
  const stale = (key: string, value: unknown) =>
    key === "finish_reason" && (value === FILTERED) !== filtered;
  let status = 200;
  if (known === "succeeded" || filtered) {
    body.finish_reason = filtered ? FILTERED : "SUCCESS";
    writeOutputs(task, out, body, given, stale);
    dropFields(out, task, "", ["id"], given);
  } else {
    // A start answers with the id alone; a poll of a task that hasn't ended, with 202.
    const reported = known !== undefined || unknown || given.status !== undefined;
    if (!start && reported) {
      if (known !== undefined) body.status = "in-progress";
      status = 202;
    }
    put(body, ["id"], settled(out, "id", task.id, given, TextSchema));
    unheldOutputs(out, task.outputs, given);
  }
  dropFields(out, task, "", ["model", "progress"], given);
  if (error !== undefined && filtered) dropErrorDetails(out, error, filteredError(), given);
  else dropFields(out, task, "", ["error"], given);
  dropFields(out, task, "", ["createdAt", "updatedAt", "usage"], given);
  mergeInto(body, given);
  const extensions = fresh(
    task.extensions,
    (key, value) => stale(key, value) || (key === "status" && task.status !== undefined),
  );
  out.extensions(extensions, "", body);
  return { status, body };
}

function poll(task: GenerationTask): AiHttpRequest {
  if (typeof task.id !== "string" || task.id === "") {
    throw invalid(`a task of ${API} without an id can't be polled`, { api: API });
  }
  return {
    method: "GET",
    path: `/results/${segment(task.id)}`,
    headers: { accept: ACCEPT_JSON },
  };
}

// --- Errors -----------------------------------------------------------------------------------

/** Types of Stability's error names, for an error whose status doesn't say. */
const TYPES = new Map<string, AiErrorType>([
  ["bad_request", "invalid_request"],
  ["invalid_language", "invalid_request"],
  ["public_figure", "invalid_request"],
  ["generation_not_found", "not_found"],
  ["payload_too_large", "too_large"],
  ["rate_limit_exceeded", "rate_limit"],
  ["internal_error", "server"],
]);

/** Stability's names of the error types; only some are in its documentation. */
const NAMES: Record<AiErrorType, string> = {
  invalid_request: "bad_request",
  authentication: "unauthorized",
  billing: "payment_required",
  permission: "forbidden",
  not_found: "generation_not_found",
  too_large: "payload_too_large",
  rate_limit: "rate_limit_exceeded",
  overloaded: "service_unavailable",
  server: "internal_error",
  timeout: "timeout",
  content_filter: "content_moderation",
};

function readError(body: unknown, status?: number): AiError {
  const error: AiError = { message: typeof body === "string" ? body : "" };
  const fields = new Fields(isRecord(body) ? body : {}, "body");
  const name = fields.string("name");
  if (name !== undefined) error.code = name;
  const errors = fields.list("errors");
  if (errors !== undefined) {
    error.message = errors.filter((item) => typeof item === "string").join("; ");
    // One message writes back as it came; a list of others stays as it is, for the writer.
    if (errors.length === 1 && typeof errors[0] === "string") fields.take("errors");
  }
  const type =
    name === "content_moderation"
      ? "content_filter"
      : (typeOfStatus(status) ?? (name === undefined ? undefined : TYPES.get(name)));
  if (type !== undefined) error.type = type;
  if (status !== undefined) error.status = status;
  extend(error, API, fields.rest());
  return error;
}

/** The error's own status when it gives the error's type, so that a 422 stays one. */
function statusFor(error: AiError): number {
  const own = error.status;
  const fits =
    own !== undefined &&
    Number.isSafeInteger(own) &&
    own >= 400 &&
    own <= 599 &&
    (error.type === undefined || typeOfStatus(own) === error.type);
  return fits ? own : statusOf(error);
}

function writeError(error: AiError): { status: number; body: Record<string, unknown> } {
  const moderated = error.type === "content_filter";
  const status = moderated ? 403 : statusFor(error);
  const type = error.type ?? typeOfStatus(status) ?? (status >= 500 ? "server" : "invalid_request");
  const body: Record<string, unknown> = {
    // Stability's error bodies name an id, which support asks for; a written error has its own.
    id: crypto.randomUUID().replaceAll("-", ""),
    name: moderated ? NAMES.content_filter : (error.code ?? NAMES[type]),
    errors: [error.message],
  };
  const own = error.extensions?.[API];
  if (own !== undefined) mergeInto(body, own);
  return { status, body };
}

/** The module of `stability.images`. */
export const stability: GenerationModule = {
  prefix: "/v2beta",
  readRequest,
  writeRequest,
  readTask,
  writeTask,
  poll,
  cancel: () => undefined,
  readError,
  writeError,
};
