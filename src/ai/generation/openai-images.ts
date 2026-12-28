/**
 * OpenAI's Images API, `openai.images`: generations and edits, as JSON and, for reading, as
 * multipart, and its answers, which come at once.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-mappings
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#openai-images
 */

import { readOpenAiError, writeOpenAiError } from "../chat/openai-errors.ts";
import {
  type AiError,
  type AiErrorType,
  extend,
  fromBase64,
  invalid,
  isRecord,
  type Media,
  mapValue,
  mergeInto,
  type Output,
  required,
  settled,
  TextSchema,
  table,
  type VendorItem,
} from "../common.ts";
import type { AiHttpPart, AiHttpRequest, AiHttpResponse } from "../http.ts";
import type {
  GenerationInput,
  GenerationMediaOutput,
  GenerationRequest,
  GenerationTask,
} from "./form.ts";
import {
  checkAnswer,
  dropFields,
  Fields,
  fileOf,
  formatSize,
  type GenerationModule,
  InputFields,
  jsonBody,
  mediaOf,
  type OutputItem,
  outputDefault,
  parseSize,
  put,
  type RequestField,
  settleOutput,
  settleOutputKind,
  sniff,
  toSeconds,
  unmappedFields,
  urlOrDataUrl,
} from "./shared.ts";

const API = "openai.images";
const GENERATIONS = "/images/generations";
const EDITS = "/images/edits";

const FORMATS: Record<string, string> = table({
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
});
const FORMAT_OF = table(
  Object.fromEntries(Object.entries(FORMATS).map(([name, type]) => [type, name])),
);

/** Fields of the multipart edits that hold numbers and booleans, which arrive as text. */
const NUMBERS = new Set([
  "n",
  "output_compression",
  "partial_images",
  "frame_count",
  "frame_duration_ms",
]);
const BOOLEANS = new Set(["stream"]);

// --- Requests ---------------------------------------------------------------------------------

/** Turns multipart parts into the fields of a JSON edit, with files as data URLs. */
function multipartBody(parts: readonly AiHttpPart[]): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  const images: unknown[] = [];
  for (const part of parts) {
    if ("data" in part) {
      const ref = { image_url: `data:${part.mediaType};base64,${part.data.toBase64()}` };
      if (part.name === "image" || part.name === "image[]") images.push(ref);
      else body[part.name] = ref;
      continue;
    }
    let value: unknown = part.value;
    if (NUMBERS.has(part.name) && /^-?\d+(\.\d+)?$/.test(part.value)) value = Number(part.value);
    else if (BOOLEANS.has(part.name) && (part.value === "true" || part.value === "false")) {
      value = part.value === "true";
    }
    // Nested fields arrive as names such as svg[model] and svg[reasoning][effort].
    const keys = part.name.split(/\[|\]\[|\]$/).filter((key) => key !== "");
    let node = body;
    for (const [index, key] of keys.entries()) {
      if (index === keys.length - 1) node[key] = value;
      else {
        if (!isRecord(node[key])) node[key] = {};
        node = node[key] as Record<string, unknown>;
      }
    }
  }
  if (images.length > 0) body.images = images;
  return body;
}

/** Reads an image reference, `{ image_url }` or `{ file_id }`, as media and its other fields. */
function readRef(
  value: unknown,
  path: string,
): { media: Media; rest?: Record<string, unknown> } | undefined {
  if (!isRecord(value)) return undefined;
  const fields = new Fields(value, path);
  const url = fields.string("image_url");
  const file = fields.string("file_id");
  let media: Media | undefined;
  if (url !== undefined && file === undefined) media = mediaOf(url);
  else if (file !== undefined && url === undefined)
    media = { type: "file", id: file, vendor: "openai" };
  if (media === undefined) return undefined;
  const rest = fields.rest();
  return rest === undefined ? { media } : { media, rest };
}

function readRequest(http: AiHttpRequest): GenerationRequest {
  const path = http.path.split("?")[0];
  if (path !== GENERATIONS && path !== EDITS) {
    throw invalid(`${http.path} isn't a path of OpenAI's Images API`, { path: http.path });
  }
  const body =
    http.multipart !== undefined && http.body === undefined
      ? multipartBody(http.multipart)
      : jsonBody(http, API);
  const fields = new Fields(body, "body");
  const request: GenerationRequest = { output: "image" };
  const model = fields.string("model");
  if (model !== undefined) request.model = model;
  const prompt = fields.string("prompt");
  if (prompt !== undefined) request.prompt = prompt;
  const count = fields.positive("n");
  if (count !== undefined) request.count = count;
  const size = fields.get("size");
  const dimensions = typeof size === "string" ? parseSize(size, "x") : undefined;
  if (dimensions !== undefined) {
    fields.take("size");
    request.width = dimensions.width;
    request.height = dimensions.height;
  }
  const quality = fields.string("quality");
  if (quality !== undefined) request.quality = quality;
  const format = fields.get("output_format");
  if (typeof format === "string" && FORMATS[format] !== undefined) {
    fields.take("output_format");
    request.format = FORMATS[format];
  }
  const background = fields.oneOf(["auto", "transparent", "opaque"], "background");
  if (background !== undefined) request.background = background;
  const user = fields.string("safety_identifier");
  if (user !== undefined) request.userId = user;
  // OpenAI uses user when safety_identifier is absent; beside one, user stays in the extensions.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#openai-images
  else if (fields.get("safety_identifier") === undefined) {
    const legacy = fields.string("user");
    if (legacy !== undefined) request.userId = legacy;
  }

  const inputs: (GenerationInput | VendorItem)[] = [];
  const images = fields.list("images");
  if (images !== undefined) {
    fields.take("images");
    for (const [index, item] of images.entries()) {
      const ref = readRef(item, `body.images[${index}]`);
      if (ref === undefined) {
        inputs.push({ type: "vendor", api: API, value: { images: [item] } });
        continue;
      }
      const input: GenerationInput = { type: "image", role: "reference", media: ref.media };
      extend(input, API, ref.rest);
      inputs.push(input);
    }
  }
  const mask = fields.get("mask");
  if (mask !== undefined) {
    const ref = readRef(mask, "body.mask");
    fields.take("mask");
    if (ref === undefined) inputs.push({ type: "vendor", api: API, value: { mask } });
    else {
      const input: GenerationInput = {
        type: "image",
        role: "mask",
        media: ref.media,
        maskMode: "alpha",
      };
      extend(input, API, ref.rest);
      inputs.push(input);
    }
  }
  // A markup overlays the first image; no other API has one, so it stays a vendor item.
  const markup = fields.get("markup");
  if (markup !== undefined) {
    fields.take("markup");
    inputs.push({ type: "vendor", api: API, value: { markup } });
  }
  if (inputs.length > 0) request.inputs = inputs;
  extend(request, API, fields.rest());
  return request;
}

/** Writes media as an image reference, or `undefined` when OpenAI can't take it. */
function writeRef(media: Media): Record<string, unknown> | undefined {
  const file = fileOf(media, "openai");
  if (file !== undefined) return { file_id: file };
  const url = urlOrDataUrl(media);
  return url === undefined ? undefined : { image_url: url };
}

const MAPPED: readonly RequestField[] = [
  "model",
  "prompt",
  "count",
  "width",
  "height",
  "quality",
  "format",
  "background",
  "userId",
];

function writeRequest(request: GenerationRequest, out: Output): AiHttpRequest {
  const body: Record<string, unknown> = {};
  // What the fallback gives for fields goes into the body last, so that no field replaces it.
  const given: Record<string, unknown> = {};
  settleOutputKind(out, request.output, "image", given);
  put(body, ["model"], settled(out, "model", request.model, given, TextSchema));
  if (request.prompt !== undefined) body.prompt = request.prompt;
  if (request.count !== undefined) body.n = request.count;
  if (request.width !== undefined && request.height !== undefined) {
    body.size = formatSize(request.width, request.height, "x");
  }
  if (request.quality !== undefined) body.quality = request.quality;
  if (request.format !== undefined) {
    const writeFormat = (type: string): boolean => {
      const name = FORMAT_OF[type];
      if (name === undefined) return false;
      body.output_format = name;
      return true;
    };
    mapValue(out, "format", request.format, "fail", given, writeFormat, TextSchema);
  }
  if (request.background !== undefined) body.background = request.background;
  if (request.userId !== undefined) body.safety_identifier = request.userId;

  const fields = new InputFields(out, request.inputs, body, given);
  fields.write((input, path) => {
    const { type, role, maskMode } = input;
    // The request holds one mask; a second one has no field.
    const fits =
      type === "image" &&
      (role === "reference"
        ? fields.joins("images")
        : role === "mask" && maskMode !== "white" && fields.free("mask"));
    const ref = fits ? writeRef(input.media) : undefined;
    if (ref === undefined) return false;
    out.extensions(input.extensions, path, ref);
    if (role === "mask") fields.put(ref, "mask");
    else fields.add("images", [ref]);
    return true;
  });
  // An edit requires the images that a mask or a markup applies to.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#openai-images
  const edit = fields.used;
  if (edit && fields.size("images") === 0 && !Array.isArray(given.images)) {
    required(out, "images", given);
  }

  unmappedFields(out, request, MAPPED, given);
  mergeInto(body, given);
  out.extensions(request.extensions, "", body);
  return { method: "POST", path: edit ? EDITS : GENERATIONS, body };
}

// --- Answers ----------------------------------------------------------------------------------

function readTask(http: AiHttpResponse): GenerationTask {
  checkAnswer(http, API);
  if (!isRecord(http.body)) throw invalid(`an answer of ${API} has a JSON object as its body`, {});
  const fields = new Fields(http.body, "body");
  const task: GenerationTask = { status: "succeeded" };
  const created = fields.number("created");
  if (created !== undefined) task.createdAt = created;
  const data = fields.list("data");
  if (data !== undefined) {
    fields.take("data");
    const format = fields.get("output_format");
    const mediaType = typeof format === "string" ? FORMATS[format] : undefined;
    if (mediaType !== undefined) fields.take("output_format");
    const size = fields.get("size");
    const dimensions = typeof size === "string" ? parseSize(size, "x") : undefined;
    if (dimensions !== undefined) fields.take("size");
    task.outputs = data.map((item, index) => {
      const path = `body.data[${index}]`;
      if (!isRecord(item)) return { type: "vendor", api: API, value: item } satisfies VendorItem;
      const inner = new Fields(item, path);
      const b64 = inner.string("b64_json");
      const url = b64 === undefined ? inner.string("url") : undefined;
      let media: Media | undefined;
      if (b64 !== undefined) {
        const bytes = fromBase64(b64);
        if (bytes !== undefined) {
          media = { type: "data", data: bytes, mediaType: mediaType ?? sniff(bytes) };
        }
      } else if (url !== undefined) {
        media = mediaType === undefined ? { type: "url", url } : { type: "url", url, mediaType };
      }
      if (media === undefined)
        return { type: "vendor", api: API, value: item } satisfies VendorItem;
      const output: GenerationMediaOutput = { type: "image", media };
      if (dimensions !== undefined) {
        output.width = dimensions.width;
        output.height = dimensions.height;
      }
      const revised = inner.string("revised_prompt");
      if (revised !== undefined) output.revisedPrompt = revised;
      extend(output, API, inner.rest());
      return output;
    });
  }
  const usage = fields.record("usage");
  if (usage !== undefined) {
    fields.take("usage");
    const inner = new Fields(usage, "body.usage");
    task.usage = {};
    const input = inner.number("input_tokens");
    if (input !== undefined) task.usage.inputTokens = input;
    const output = inner.number("output_tokens");
    if (output !== undefined) task.usage.outputTokens = output;
    const total = inner.number("total_tokens");
    if (total !== undefined) task.usage.totalTokens = total;
    extend(task.usage, API, inner.rest());
  }
  extend(task, API, fields.rest());
  return task;
}

function writeTask(task: GenerationTask, out: Output): AiHttpResponse {
  const body: Record<string, unknown> = {};
  // What the fallback gives for fields goes into the body last, so that no field replaces it.
  const given: Record<string, unknown> = {};
  // OpenAI's Images API reports failures only as errors, which writeError writes.
  settled(out, "status", task.status, given, TextSchema, (status) => status === "succeeded");
  body.created = toSeconds(task.createdAt ?? Date.now() / 1000);
  const data: Record<string, unknown>[] = [];
  let first: GenerationMediaOutput | undefined;
  const write = (output: OutputItem, path: string): void => {
    if (output.type === "vendor" && output.api === API && isRecord(output.value)) {
      data.push(output.value);
      return;
    }
    const media = output as GenerationMediaOutput;
    let item: Record<string, unknown> | undefined;
    if (media.type === "image" && media.media.type === "data") {
      item = { b64_json: media.media.data.toBase64() };
    } else if (media.type === "image" && media.media.type === "url") {
      item = { url: media.media.url };
    }
    if (item === undefined) {
      settleOutput(out, path, output, outputDefault(output), write, (raw) => data.push(raw));
      return;
    }
    first ??= media;
    if (media.revisedPrompt !== undefined) item.revised_prompt = media.revisedPrompt;
    // The answer has one size for all of its images, the first one's.
    const sized = first.width !== undefined && first.height !== undefined;
    if (!sized || media.width !== first.width || media.height !== first.height) {
      dropFields(out, media, path, ["width", "height"], item);
    }
    dropFields(out, media, path, ["duration", "seed"], item);
    out.extensions(media.extensions, path, item);
    data.push(item);
  };
  for (const [index, output] of (task.outputs ?? []).entries()) write(output, `outputs[${index}]`);
  body.data = data;
  const firstOutput = first as GenerationMediaOutput | undefined;
  if (firstOutput !== undefined) {
    const media = firstOutput.media;
    const type = media.type === "data" || media.type === "url" ? media.mediaType : undefined;
    const name = type === undefined ? undefined : FORMAT_OF[type];
    if (name !== undefined) body.output_format = name;
    if (firstOutput.width !== undefined && firstOutput.height !== undefined) {
      body.size = formatSize(firstOutput.width, firstOutput.height, "x");
    }
  }
  if (task.usage !== undefined) {
    const usage: Record<string, unknown> = {};
    if (task.usage.inputTokens !== undefined) usage.input_tokens = task.usage.inputTokens;
    if (task.usage.outputTokens !== undefined) usage.output_tokens = task.usage.outputTokens;
    const total =
      task.usage.totalTokens ??
      (task.usage.inputTokens !== undefined && task.usage.outputTokens !== undefined
        ? task.usage.inputTokens + task.usage.outputTokens
        : undefined);
    if (total !== undefined) usage.total_tokens = total;
    out.extensions(task.usage.extensions, "usage", usage);
    body.usage = usage;
  }
  dropFields(out, task, "", ["id", "model", "progress", "error", "updatedAt"], given);
  mergeInto(body, given);
  out.extensions(task.extensions, "", body);
  return { status: 200, body };
}

// --- Errors -----------------------------------------------------------------------------------

function readError(body: unknown, status?: number): AiError {
  const error = readOpenAiError(API, body, status);
  if (error.code === "moderation_blocked") error.type = "content_filter" satisfies AiErrorType;
  return error;
}

function writeError(error: AiError): { status: number; body: Record<string, unknown> } {
  if (error.type !== "content_filter") return writeOpenAiError(API, error);
  const written = writeOpenAiError(API, { ...error, type: "invalid_request" });
  const inner = written.body.error as Record<string, unknown>;
  inner.type = "image_generation_user_error";
  inner.code = error.code ?? "moderation_blocked";
  return { status: 400, body: written.body };
}

/** The module of `openai.images`. */
export const openaiImages: GenerationModule = {
  prefix: "/v1",
  readRequest,
  writeRequest,
  readTask,
  writeTask,
  poll: () => undefined,
  cancel: () => undefined,
  readError,
  writeError,
};
