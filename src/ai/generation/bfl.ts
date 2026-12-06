/**
 * Black Forest Labs' FLUX API, `bfl.flux`: requests to the endpoint of the model, whose fields
 * depend on the model, and the tasks they start, polled at the `polling_url` that the start
 * answers with once that URL is checked to be BFL's.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-mappings
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#http-requests-and-responses
 */
import {
  type AiError,
  define,
  type Extensions,
  extend,
  invalid,
  isRecord,
  keep,
  type Media,
  mergeInto,
  type Outcome,
  type Output,
  type VendorItem,
} from "../common.ts";
import { type AiHttpRequest, type AiHttpResponse, allowedUrl } from "../http.ts";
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
  type GenerationModule,
  jsonBody,
  mapValue,
  mediaOf,
  pathPart,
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
  urlOrBase64,
  writeAspect,
  writeTier,
} from "./shared.ts";

const API = "bfl.flux";

const FORMATS = new Map([
  ["jpeg", "image/jpeg"],
  ["png", "image/png"],
  ["webp", "image/webp"],
]);
const FORMAT_OF = new Map([...FORMATS].map(([name, type]) => [type, name]));

/** BFL's statuses; the first value of each of the form's statuses is the one the writer writes. */
const STATUSES = new Statuses([
  ["Pending", "queued"],
  ["Generating", "running"],
  ["Reasoning", "running"],
  ["Ready", "succeeded"],
  ["Error", "failed"],
  ["Failed", "failed"],
  ["No Card Generated", "failed"],
  ["Content Moderated", "failed"],
  ["Request Moderated", "failed"],
  ["Task not found", "failed"],
]);
/** The statuses of a failed task by the type of its error, the one the writer writes first. */
const MODERATED = ["Content Moderated", "Request Moderated"] as const;
const NOT_FOUND = ["Task not found"] as const;
const FAILED = ["Error", "Failed", "No Card Generated"] as const;

/** The fields of the references of the models that take them as `input_image` to `input_image_8`. */
const INPUT_IMAGES = [
  "input_image",
  ...Array.from({ length: 7 }, (_, index) => `input_image_${index + 2}`),
];

const MAPPED: readonly RequestField[] = [
  "model",
  "prompt",
  "width",
  "height",
  "aspectRatio",
  "resolution",
  "seed",
  "format",
  "userId",
  "callbackUrl",
  "enhancePrompt",
];

/** What a model's endpoint takes, which BFL fixes per model; the decision judges it by name. */
interface Schema {
  /** `flux-3-` models have no `seed`, `output_format`, or `webhook_url`. */
  flux3: boolean;
  /** FLUX.2 [pro] and [max] rewrite the prompt unless `disable_pup` says not to. */
  pup: boolean;
  /** Where the references go. */
  references: "images" | "image" | "image_prompt" | "input_image";
}

function schemaOf(model: string | undefined): Schema {
  const name = model ?? "";
  const flux3 = name.startsWith("flux-3-");
  let references: Schema["references"] = "input_image";
  if (flux3) references = "images";
  else if (name.startsWith("flux-pro-1.0-fill") || name.startsWith("flux-pro-1.0-expand")) {
    references = "image";
  } else if (name.startsWith("flux-pro-1.1")) references = "image_prompt";
  return { flux3, pup: name.startsWith("flux-2-pro") || name.startsWith("flux-2-max"), references };
}

/** Whether a model's name can be the path of an endpoint: no empty or dot segments. */
function isEndpoint(model: string): boolean {
  return model.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function isPixels(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

// --- Requests ---------------------------------------------------------------------------------

/** Media from a field that holds a URL or base64, which it marks as mapped. */
function mediaField(fields: Fields, key: string): Media | undefined {
  const value = fields.get(key);
  const media = typeof value === "string" ? mediaOf(value, true) : undefined;
  if (media !== undefined) fields.take(key);
  return media;
}

function reference(media: Media): GenerationInput {
  return { type: "image", role: "reference", media };
}

function readInputs(fields: Fields, schema: Schema): (GenerationInput | VendorItem)[] {
  const inputs: (GenerationInput | VendorItem)[] = [];
  if (schema.references === "images") {
    const images = fields.get("images");
    if (typeof images === "string") {
      const media = mediaField(fields, "images");
      if (media !== undefined) inputs.push(reference(media));
    } else if (Array.isArray(images) && images.length > 0) {
      fields.take("images");
      for (const [index, item] of images.entries()) {
        const media = typeof item === "string" ? mediaOf(item, true) : undefined;
        if (media !== undefined) inputs.push(reference(media));
        else {
          const value = { images: [keep(item, `body.images[${index}]`)] };
          inputs.push({ type: "vendor", api: API, value });
        }
      }
    }
  } else if (schema.references === "image") {
    const image = mediaField(fields, "image");
    if (image !== undefined) inputs.push(reference(image));
    const mask = mediaField(fields, "mask");
    if (mask !== undefined)
      inputs.push({ type: "image", role: "mask", media: mask, maskMode: "white" });
  } else if (schema.references === "image_prompt") {
    const image = mediaField(fields, "image_prompt");
    if (image !== undefined) inputs.push(reference(image));
  } else {
    // The numbered fields map up to the first one missing, so that the others keep their numbers.
    for (const key of INPUT_IMAGES) {
      const media = mediaField(fields, key);
      if (media === undefined) break;
      inputs.push(reference(media));
    }
  }
  return inputs;
}

function readRequest(http: AiHttpRequest): GenerationRequest {
  const model = http.method === "POST" ? pathPart(http.path, /^\/(.+)$/) : undefined;
  if (model === undefined || !isEndpoint(model)) {
    throw invalid(`${http.method} ${http.path} isn't a request of BFL's FLUX API`, {
      path: http.path,
    });
  }
  const fields = new Fields(jsonBody(http, API), "body");
  const schema = schemaOf(model);
  const request: GenerationRequest = { output: "image", model };
  const prompt = fields.string("prompt");
  if (prompt !== undefined) request.prompt = prompt;
  const width = fields.get("width");
  const height = fields.get("height");
  // FLUX.2 takes 0 for dimensions it chooses, which stays as it came.
  if (isPixels(width) && isPixels(height)) {
    fields.take("width");
    fields.take("height");
    request.width = width;
    request.height = height;
  }
  const ratio = fields.string("aspect_ratio");
  if (ratio !== undefined) request.aspectRatio = readAspect(ratio);
  const resolution = fields.string("resolution");
  if (resolution !== undefined) request.resolution = readTier(resolution);
  if (!schema.flux3) {
    const seed = fields.integer("seed");
    if (seed !== undefined) request.seed = seed;
    const format = fields.get("output_format");
    const type = typeof format === "string" ? FORMATS.get(format) : undefined;
    if (type !== undefined) {
      fields.take("output_format");
      request.format = type;
    }
    const webhook = fields.string("webhook_url");
    if (webhook !== undefined) request.callbackUrl = webhook;
  }
  const user = fields.string("user");
  if (user !== undefined) request.userId = user;
  if (schema.pup) {
    const disabled = fields.boolean("disable_pup");
    if (disabled !== undefined) request.enhancePrompt = !disabled;
  } else {
    const upsampling = fields.boolean("prompt_upsampling");
    if (upsampling !== undefined) request.enhancePrompt = upsampling;
  }
  const inputs = readInputs(fields, schema);
  if (inputs.length > 0) request.inputs = inputs;
  extend(request, API, fields.rest());
  return request;
}

/**
 * The path of a model's endpoint, each segment percent-encoded, such as `/flux-tools/erase-v1`.
 *
 * @throws RackError `AI_INVALID` for a model with an empty or a dot segment, which would leave the
 *   endpoints of the API.
 */
function pathOf(model: string): string {
  if (!isEndpoint(model)) {
    throw invalid(`the model "${model}" of ${API} isn't the path of an endpoint`, {
      path: "model",
      model,
    });
  }
  return `/${model.split("/").map(segment).join("/")}`;
}

function writeInputs(
  request: GenerationRequest,
  out: Output,
  body: Record<string, unknown>,
  schema: Schema,
): void {
  const images: unknown[] = [];
  const used = new Set<string>();
  let numbered = 0;
  const placeOf = (input: GenerationInput): string | undefined => {
    if (input.role === "mask") {
      const fits = schema.references === "image" && input.maskMode !== "alpha";
      return fits && !used.has("mask") ? "mask" : undefined;
    }
    if (input.role !== "reference") return undefined;
    if (schema.references === "images") return "images";
    if (schema.references === "input_image") return INPUT_IMAGES[numbered];
    return used.has(schema.references) ? undefined : schema.references;
  };
  const write = (input: unknown, at: string): void => {
    if (!isRecord(input)) return;
    if (input.type === "vendor") {
      if (input.api !== API || !isRecord(input.value)) {
        settleItem(out.unmapped("item", at, input, "fail"), at);
        return;
      }
      const value = input.value as Record<string, unknown>;
      const others: Record<string, unknown> = {};
      for (const key of Object.keys(value)) {
        if (key === "images" && schema.references === "images" && Array.isArray(value.images)) {
          images.push(...value.images);
        } else define(others, key, value[key]);
      }
      mergeInto(body, others);
      return;
    }
    const known = input as unknown as GenerationInput;
    const text = known.type === "image" ? urlOrBase64(known.media) : undefined;
    const place = text === undefined ? undefined : placeOf(known);
    if (place === undefined) {
      settleItem(out.unmapped("item", at, input, "fail"), at);
      return;
    }
    if (place === "images") images.push(text);
    else {
      body[place] = text;
      used.add(place);
      if (place.startsWith("input_image")) numbered++;
    }
    // A reference is a string in BFL's request, so its fields go into the request.
    out.extensions(known.extensions, at, body);
  };
  const settleItem = (outcome: Outcome, at: string): void => {
    if ("replace" in outcome) out.replacement(() => write(outcome.replace, at));
    else if ("raw" in outcome) {
      if (!isRecord(outcome.raw)) {
        throw invalid(`the fallback's raw value for ${at} must be an object of fields`, {
          path: at,
        });
      }
      mergeInto(body, outcome.raw);
    }
  };
  for (const [index, input] of (request.inputs ?? []).entries()) write(input, `inputs[${index}]`);
  if (images.length > 0) body.images = images;
}

function writeRequest(request: GenerationRequest, out: Output): AiHttpRequest {
  const body: Record<string, unknown> = {};
  if (request.output !== "image") settle(out, "output", request.output, "fail", body);
  let path = "/";
  if (request.model === undefined) required(out, "model", body);
  else path = pathOf(request.model);
  const schema = schemaOf(request.model);
  if (request.prompt !== undefined) body.prompt = request.prompt;
  if (request.width !== undefined && request.height !== undefined) {
    body.width = request.width;
    body.height = request.height;
  }
  if (request.aspectRatio !== undefined) body.aspect_ratio = writeAspect(request.aspectRatio);
  if (request.resolution !== undefined) body.resolution = writeTier(request.resolution, "lower");
  if (request.seed !== undefined) {
    if (schema.flux3) settle(out, "seed", request.seed, "drop", body);
    else body.seed = request.seed;
  }
  if (request.format !== undefined) {
    if (schema.flux3) settle(out, "format", request.format, "fail", body);
    else {
      mapValue(out, "format", request.format, "fail", body, (type) => {
        const name = FORMAT_OF.get(type);
        if (name === undefined) return false;
        body.output_format = name;
        return true;
      });
    }
  }
  if (request.userId !== undefined) body.user = request.userId;
  if (request.callbackUrl !== undefined) {
    if (schema.flux3) settle(out, "callbackUrl", request.callbackUrl, "fail", body);
    else body.webhook_url = request.callbackUrl;
  }
  if (request.enhancePrompt !== undefined) {
    if (schema.pup) body.disable_pup = !request.enhancePrompt;
    else body.prompt_upsampling = request.enhancePrompt;
  }
  writeInputs(request, out, body, schema);
  unmappedFields(out, request, MAPPED, body);
  out.extensions(request.extensions, "", body);
  return { method: "POST", path, body };
}

// --- Answers ----------------------------------------------------------------------------------

/** The error of a failed task, from its status and the reasons of BFL's moderation. */
function errorOf(status: string, details: unknown): AiError {
  const listed = isRecord(details) ? details["Moderation Reasons"] : undefined;
  const reasons = Array.isArray(listed) ? listed.filter((item) => typeof item === "string") : [];
  const error: AiError = {
    message: reasons.length > 0 ? `${status}: ${reasons.join(", ")}` : status,
    code: status,
  };
  if ((MODERATED as readonly string[]).includes(status)) error.type = "content_filter";
  else if ((NOT_FOUND as readonly string[]).includes(status)) error.type = "not_found";
  return error;
}

/** The image of a poll's `result`, with the result's other fields in its extensions. */
function readResult(fields: Fields): GenerationMediaOutput | undefined {
  if (fields.isNull("result")) return undefined;
  const result = fields.record("result");
  const sample = result?.sample;
  const media = typeof sample === "string" ? mediaOf(sample) : undefined;
  if (result === undefined || media === undefined) return undefined;
  fields.take("result");
  const inner = new Fields(result, "body.result");
  inner.take("sample");
  const output: GenerationMediaOutput = { type: "image", media };
  extend(output, API, inner.rest());
  return output;
}

function readTask(http: AiHttpResponse): GenerationTask {
  checkAnswer(http, API);
  const fields = new Fields(answerBody(http, API), "body");
  const task: GenerationTask = {};
  const id = fields.string("id");
  if (id !== undefined) task.id = id;
  const status = fields.get("status");
  if (status === undefined) task.status = "queued";
  else {
    const read = STATUSES.parse(status);
    if (read.status !== undefined) task.status = read.status;
    if (!read.keep) fields.take("status");
    if (read.status === "failed" && typeof status === "string") {
      task.error = errorOf(status, fields.get("details"));
    }
  }
  const progress = fields.get("progress");
  if (typeof progress === "number" && progress >= 0 && progress <= 1) {
    fields.take("progress");
    task.progress = progress;
  } else fields.isNull("progress");
  const output = readResult(fields);
  if (output !== undefined) task.outputs = [output];
  // A poll answers with these as null until they hold something, which the writer gives back.
  fields.isNull("details");
  fields.isNull("preview");
  extend(task, API, fields.rest());
  return task;
}

const OUTPUT_DROPS = ["seed", "width", "height", "duration", "revisedPrompt"] as const;

/**
 * Writes the outputs of a task into the `result` of an answer, which holds one image URL as
 * `sample` when `holds`.
 *
 * @returns The result, or `undefined` for none.
 */
function writeResult(
  task: GenerationTask,
  out: Output,
  body: Record<string, unknown>,
  holds: boolean,
): Record<string, unknown> | undefined {
  let result: Record<string, unknown> | undefined;
  let sampled = false;
  const write = (output: unknown, at: string): void => {
    if (!isRecord(output)) return;
    if (holds && output.type === "vendor" && output.api === API && isRecord(output.value)) {
      result ??= {};
      mergeInto(result, output.value);
      return;
    }
    const item = output as unknown as GenerationMediaOutput;
    const url = item.type === "image" && item.media?.type === "url" ? item.media.url : undefined;
    if (!holds || sampled || url === undefined) {
      // Text and other vendors' outputs are commentary and details; media it can't hold fail.
      const otherwise = output.type === "text" || output.type === "vendor" ? "drop" : "fail";
      const outcome = out.unmapped("item", at, output, otherwise);
      if ("replace" in outcome) out.replacement(() => write(outcome.replace, at));
      else if ("raw" in outcome) {
        if (!isRecord(outcome.raw)) {
          throw invalid(`the fallback's raw value for ${at} must be an object of fields`, {
            path: at,
          });
        }
        result ??= {};
        mergeInto(result, outcome.raw);
      }
      return;
    }
    sampled = true;
    result ??= {};
    result.sample = url;
    for (const field of OUTPUT_DROPS) {
      if (item[field] !== undefined) settle(out, `${at}.${field}`, item[field], "drop", body);
    }
    out.extensions(item.extensions, at, result);
  };
  for (const [index, output] of (task.outputs ?? []).entries()) write(output, `outputs[${index}]`);
  return result;
}

/** The status of a failed task, by the type of its error; the vendor's own value if it fits. */
function failedStatus(error: AiError | undefined, own: unknown): string {
  const values: readonly string[] =
    error?.type === "content_filter" ? MODERATED : error?.type === "not_found" ? NOT_FOUND : FAILED;
  return typeof own === "string" && values.includes(own) ? own : (values[0] ?? "Error");
}

/** The answer to the request that started a task: its id, and the URL to poll or its status. */
function writeStart(
  task: GenerationTask,
  out: Output,
  body: Record<string, unknown>,
  own: Record<string, unknown> | undefined,
): void {
  const status = task.status;
  const open = status === "queued" || status === "running" ? status : undefined;
  if (status !== undefined && open === undefined) settle(out, "status", status, "fail", body);
  if (own?.webhook_url !== undefined) {
    // A request with a webhook_url is answered with its status in place of a polling_url.
    if (open !== undefined) body.status = STATUSES.value(open, own.status);
    else if (status === undefined && own.status === undefined) required(out, "status", body);
  } else if (own?.polling_url === undefined) {
    // Only the vendor, or a gateway's fallback, knows the URL that its clients poll.
    required(out, `extensions["${API}"].polling_url`, body);
  }
  const result = writeResult(task, out, body, false);
  if (result !== undefined) mergeInto(body, result);
  if (task.progress !== undefined) settle(out, "progress", task.progress, "drop", body);
}

/** The answer to a poll. */
function writeGet(
  task: GenerationTask,
  out: Output,
  body: Record<string, unknown>,
  own: Record<string, unknown> | undefined,
): void {
  const status = task.status;
  if (status === undefined) {
    if (own?.status === undefined) required(out, "status", body);
  } else {
    const value =
      status === "failed"
        ? failedStatus(task.error, own?.status)
        : STATUSES.value(status, own?.status);
    // BFL's tasks can't be cancelled, so no status says that one was.
    if (value === undefined) settle(out, "status", status, "fail", body);
    else body.status = value;
  }
  body.result = writeResult(task, out, body, status === "succeeded") ?? null;
  body.progress = task.progress ?? null;
  body.details = null;
  body.preview = null;
}

const TASK_DROPS = ["model", "createdAt", "updatedAt", "usage"] as const;

/** Extensions without the API's own `status` when the task has one, so that the task's wins. */
function fresh(task: GenerationTask): Extensions | undefined {
  const extensions = task.extensions;
  const own = extensions?.[API];
  if (extensions === undefined || own === undefined || task.status === undefined) return extensions;
  const result: Extensions = {};
  for (const api of Object.keys(extensions)) {
    const fields = extensions[api];
    if (fields === undefined) continue;
    if (api !== API) define(result, api, fields);
    else {
      const kept: Record<string, unknown> = {};
      for (const key of Object.keys(fields)) if (key !== "status") define(kept, key, fields[key]);
      define(result, api, kept);
    }
  }
  return result;
}

function writeTask(
  task: GenerationTask,
  out: Output,
  options: GenerationWriteOptions,
): AiHttpResponse {
  const body: Record<string, unknown> = {};
  const own = task.extensions?.[API];
  if (task.id === undefined) required(out, "id", body);
  else body.id = task.id;
  if (options.answer === "start") writeStart(task, out, body, own);
  else writeGet(task, out, body, own);
  for (const field of TASK_DROPS) {
    if (task[field] !== undefined) settle(out, field, task[field], "drop", body);
  }
  out.extensions(fresh(task), "", body);
  return { status: 200, body };
}

function poll(task: GenerationTask): AiHttpRequest {
  if (typeof task.id !== "string" || task.id === "") {
    throw invalid(`a task of ${API} without an id can't be polled`, { api: API });
  }
  const url = task.extensions?.[API]?.polling_url;
  if (url === undefined) return { method: "GET", path: `/get_result?id=${segment(task.id)}` };
  // A caller of get hands the provider the task's extensions: the URL must be BFL's before the
  // provider sends its key there.
  if (typeof url !== "string" || !allowedUrl(url)) {
    throw invalid(`the polling_url of a task of ${API} isn't on a host of BFL: ${String(url)}`, {
      path: `extensions["${API}"].polling_url`,
    });
  }
  return { method: "GET", path: url };
}

// --- Errors -----------------------------------------------------------------------------------

function readError(body: unknown, status?: number): AiError {
  const error: AiError = { message: typeof body === "string" ? body : "" };
  const fields = new Fields(isRecord(body) ? body : {}, "body");
  const detail = fields.get("detail");
  if (typeof detail === "string") {
    fields.take("detail");
    error.message = detail;
  } else if (Array.isArray(detail)) {
    // FastAPI's validation errors: the list stays as it came, for the writer to give back.
    const items = detail.filter(isRecord);
    error.message = items
      .map((item) => item.msg)
      .filter((message) => typeof message === "string" && message !== "")
      .join("; ");
    const first = items[0] ?? {};
    const loc: unknown[] = Array.isArray(first.loc) ? first.loc : [];
    const names = (loc[0] === "body" ? loc.slice(1) : loc).filter(
      (part) => typeof part === "string" || typeof part === "number",
    );
    if (names.length > 0) error.param = names.join(".");
    if (typeof first.type === "string") error.code = first.type;
  }
  const type = typeOfStatus(status);
  if (type !== undefined) error.type = type;
  if (status !== undefined) error.status = status;
  extend(error, API, fields.rest());
  return error;
}

function writeError(error: AiError): { status: number; body: Record<string, unknown> } {
  const own = error.status;
  // The error's own status when it gives the error's type, so that a 422 stays one.
  const fits =
    own !== undefined &&
    Number.isSafeInteger(own) &&
    own >= 400 &&
    own <= 599 &&
    (error.type === undefined || typeOfStatus(own) === error.type);
  const body: Record<string, unknown> = { detail: error.message };
  const fields = error.extensions?.[API];
  if (fields !== undefined) mergeInto(body, fields);
  return { status: fits ? own : statusOf(error), body };
}

/** The module of `bfl.flux`. */
export const bfl: GenerationModule = {
  prefix: "/v1",
  readRequest,
  writeRequest,
  readTask,
  writeTask,
  poll,
  // Polls answer without the polling_url, which a task that ran in a region needs.
  pollFields: ["polling_url"],
  cancel: () => undefined,
  readError,
  writeError,
};
