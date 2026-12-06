/**
 * Gemini's `generateContent` with an image model, `google.images`, on the Gemini API and on
 * Vertex AI: the one user content of a request and its image settings, and the answers, which
 * come at once, with the parts of every candidate as outputs.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-mappings
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#gemini-images-and-veo
 */
import {
  type AiError,
  define,
  type Extensions,
  extend,
  fromBase64,
  invalid,
  isRecord,
  keep,
  type Media,
  type Output,
  rest,
  type VendorItem,
} from "../common.ts";
import type { AiHttpRequest, AiHttpResponse } from "../http.ts";
import type {
  GenerationInput,
  GenerationMediaOutput,
  GenerationOutput,
  GenerationRequest,
  GenerationTask,
  GenerationTextOutput,
} from "./form.ts";
import {
  answerBody,
  checkAnswer,
  Fields,
  type GenerationModule,
  jsonBody,
  listOfOne,
  mergeListOfOne,
  pathPart,
  put,
  type RequestField,
  readGoogleError,
  readTier,
  required,
  segment,
  settle,
  unmappedFields,
  without,
  writeGoogleError,
  writeTier,
} from "./shared.ts";

const API = "google.images";
const PATH = /^\/models\/([^/:]+):generateContent$/;

/** The reasons of `promptFeedback.blockReason`, which Gemini's reference lists. */
const BLOCK_REASONS = new Set([
  "SAFETY",
  "OTHER",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "IMAGE_SAFETY",
]);

/**
 * The finish reasons that block an image: those that Google's documentation calls blocked
 * generations, and `NO_IMAGE`. `ESCALATION` and `PUP_LIMITED_DISABLED` are the Gemini API's, and
 * `MODEL_ARMOR` is Vertex's.
 */
const BLOCKS_IMAGES = new Set([
  "IMAGE_SAFETY",
  "IMAGE_PROHIBITED_CONTENT",
  "IMAGE_RECITATION",
  "IMAGE_OTHER",
  "NO_IMAGE",
  "SAFETY",
  "PROHIBITED_CONTENT",
  "RECITATION",
  "BLOCKLIST",
  "SPII",
  "LANGUAGE",
  "ESCALATION",
  "PUP_LIMITED_DISABLED",
  "MODEL_ARMOR",
]);

/** Google's canonical codes, which its error bodies name as `status`. */
const CANONICAL = new Set([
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
]);

// --- Shared with google.veo -------------------------------------------------------------------

/**
 * Returns a copy of a form object's extensions whose own fields for an API are replaced, for a
 * writer that has merged some of them already, such as a list of one.
 *
 * @param extensions The form object's extensions.
 * @param api The API's id.
 * @param fields The API's fields that remain; `undefined` leaves the API out.
 * @returns The copy, or `undefined` for a form object without extensions.
 */
export function withOwn(
  extensions: Extensions | undefined,
  api: string,
  fields: Record<string, unknown> | undefined,
): Extensions | undefined {
  if (extensions === undefined) return undefined;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(extensions)) if (key !== api) define(result, key, extensions[key]);
  if (fields !== undefined) define(result, api, fields);
  return result as Extensions;
}

/**
 * The error format of a Google API: bodies as `readGoogleError` reads them; codes that aren't
 * Google's canonical ones left out of `status`, which names only those; and `content_filter`,
 * which Google reports in answers that succeed, written as its error of an invalid request.
 *
 * @param api The API's id, under which fields that don't map are kept.
 * @returns The reader and the writer.
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#errors
 */
export function googleErrors(api: string): Pick<GenerationModule, "readError" | "writeError"> {
  return {
    readError: (body, status) => readGoogleError(api, body, status),
    writeError: (error: AiError) => {
      if (error.type === "content_filter") {
        return writeGoogleError(api, {
          ...error,
          type: "invalid_request",
          code: "INVALID_ARGUMENT",
        });
      }
      const code = error.code !== undefined && CANONICAL.has(error.code) ? error.code : undefined;
      return writeGoogleError(api, { ...error, code });
    },
  };
}

// --- Parts ------------------------------------------------------------------------------------

function kindOf(mediaType: unknown): "image" | "video" | "audio" | undefined {
  if (typeof mediaType !== "string") return undefined;
  const top = mediaType.split("/")[0]?.toLowerCase();
  return top === "image" || top === "video" || top === "audio" ? top : undefined;
}

const MEDIA_KEYS = ["inlineData", "fileData", "inline_data", "file_data"] as const;

/**
 * Reads a part that holds media: `inlineData` or `fileData`, or `inline_data` or `file_data`,
 * the names that Gemini's REST examples use, whose blobs must then hold only what maps, so that
 * their other fields can't end up under two names.
 *
 * @returns The media, its kind, and the part's other fields; `undefined` for a part that isn't
 *   media of a kind the form has.
 */
function readMediaPart(
  part: Record<string, unknown>,
  path: string,
): { type: "image" | "video" | "audio"; media: Media; rest?: Record<string, unknown> } | undefined {
  const keys = MEDIA_KEYS.filter((key) => Object.hasOwn(part, key));
  const key = keys[0];
  if (key === undefined || keys.length > 1 || Object.hasOwn(part, "text")) return undefined;
  const blob = part[key];
  if (!isRecord(blob)) return undefined;
  const snake = key === "inline_data" || key === "file_data";
  const mimeKey = snake ? "mime_type" : "mimeType";
  const sourceKey =
    key === "inlineData" || key === "inline_data" ? "data" : snake ? "file_uri" : "fileUri";
  if (snake && Object.keys(blob).some((name) => name !== mimeKey && name !== sourceKey)) {
    return undefined;
  }
  const type = kindOf(blob[mimeKey]);
  const source = blob[sourceKey];
  if (type === undefined || typeof source !== "string") return undefined;
  const mediaType = blob[mimeKey] as string;
  let media: Media;
  if (sourceKey === "data") {
    const data = fromBase64(source);
    if (data === undefined) return undefined;
    media = { type: "data", data, mediaType };
  } else {
    media = { type: "url", url: source, mediaType };
  }
  const fields = new Fields(part, path);
  if (snake) fields.take(key);
  else {
    fields.take(key, mimeKey);
    fields.take(key, sourceKey);
  }
  const others = fields.rest();
  return others === undefined ? { type, media } : { type, media, rest: others };
}

/** Writes media as an `inlineData` or a `fileData` part, or `undefined` for other media. */
function writeMediaPart(media: Media): Record<string, unknown> | undefined {
  if (media.type === "data") {
    return { inlineData: { mimeType: media.mediaType, data: media.data.toBase64() } };
  }
  if (media.type === "url") {
    const fileData: Record<string, unknown> = { fileUri: media.url };
    if (media.mediaType !== undefined) fileData.mimeType = media.mediaType;
    return { fileData };
  }
  return undefined;
}

/** Whether a candidate holds an image: a part with an image's media that isn't a thought. */
function holdsImage(candidate: unknown): boolean {
  const parts = new Fields(isRecord(candidate) ? candidate : {}, "").get("content", "parts");
  if (!Array.isArray(parts)) return false;
  return parts.some((part) => {
    if (!isRecord(part) || part.thought === true) return false;
    return MEDIA_KEYS.some((key) => {
      const blob = Object.hasOwn(part, key) ? part[key] : undefined;
      if (!isRecord(blob)) return false;
      return kindOf(blob.mimeType ?? blob.mime_type) === "image";
    });
  });
}

/**
 * The block that an answer reports: `promptFeedback.blockReason`, or, when no candidate holds an
 * image, a first candidate that ends with a reason that blocks images.
 */
function blockOf(body: Record<string, unknown>): { code: string; message: string } | undefined {
  const fields = new Fields(body, "body");
  const reason = fields.get("promptFeedback", "blockReason");
  if (typeof reason === "string") {
    return { code: reason, message: `Gemini blocked the prompt: ${reason}` };
  }
  const candidates = fields.get("candidates");
  const list = Array.isArray(candidates) ? candidates : [];
  if (list.some(holdsImage)) return undefined;
  const first = new Fields(isRecord(list[0]) ? list[0] : {}, "");
  const finish = first.get("finishReason");
  if (typeof finish !== "string" || !BLOCKS_IMAGES.has(finish)) return undefined;
  const message = first.get("finishMessage");
  return {
    code: finish,
    message: typeof message === "string" ? message : `Gemini generated no image: ${finish}`,
  };
}

// --- Requests ---------------------------------------------------------------------------------

/**
 * Reads the one user content of `contents` into the prompt and the references. Anything else,
 * such as a conversation over several contents or a content with two text parts, stays whole in
 * the extensions.
 */
function readContents(fields: Fields, request: GenerationRequest): void {
  const value = fields.get("contents");
  // Vertex's examples give one content as an object, which its parser takes as a list of one.
  const list = Array.isArray(value) ? value : isRecord(value) ? [value] : undefined;
  const content = list?.length === 1 ? list[0] : undefined;
  if (!isRecord(content)) return;
  const role = Object.hasOwn(content, "role") ? content.role : undefined;
  if (role !== undefined && (typeof role !== "string" || role.toLowerCase() !== "user")) return;
  const parts = Object.hasOwn(content, "parts") ? content.parts : undefined;
  if (!Array.isArray(parts) || parts.length === 0) return;
  const texts = parts.filter((part) => isRecord(part) && Object.hasOwn(part, "text"));
  if (texts.length > 1) return;

  fields.take("contents");
  const inputs: (GenerationInput | VendorItem)[] = [];
  for (const [index, part] of parts.entries()) {
    const path = `body.contents[0].parts[${index}]`;
    if (isRecord(part) && typeof part.text === "string" && Object.keys(part).length === 1) {
      request.prompt = part.text;
      continue;
    }
    const read = isRecord(part) && part.thought !== true ? readMediaPart(part, path) : undefined;
    if (read === undefined) {
      inputs.push({ type: "vendor", api: API, value: keep(part, path) });
      continue;
    }
    const input: GenerationInput = { type: read.type, role: "reference", media: read.media };
    extend(input, API, read.rest);
    inputs.push(input);
  }
  if (inputs.length > 0) request.inputs = inputs;
  // The content's other fields, such as its role, go back into the content that the writer writes.
  extend(request, API, listOfOne("contents", rest(content, ["parts"], "body.contents[0]")));
}

function readRequest(http: AiHttpRequest): GenerationRequest {
  const model = pathPart(http.path, PATH);
  if (model === undefined) {
    throw invalid(`${http.path} isn't a path of Gemini's generateContent`, { path: http.path });
  }
  const fields = new Fields(jsonBody(http, API), "body");
  const request: GenerationRequest = { output: "image", model };
  readContents(fields, request);
  const aspect = fields.get("generationConfig", "imageConfig", "aspectRatio");
  // Gemini has no word for the model's choice, so a literal "auto" stays as it came.
  if (typeof aspect === "string" && aspect !== "auto") {
    fields.take("generationConfig", "imageConfig", "aspectRatio");
    request.aspectRatio = aspect;
  }
  const size = fields.string("generationConfig", "imageConfig", "imageSize");
  if (size !== undefined) request.resolution = readTier(size);
  // generationConfig.seed stays in the extensions, since the writer drops the form's seed, which
  // Vertex documents that gemini-nano-banana-2.1 refuses; a request's own seed goes back as it came.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#gemini-images-and-veo
  const count = fields.positive("generationConfig", "candidateCount");
  if (count !== undefined) request.count = count;
  extend(request, API, fields.rest());
  return request;
}

// Without seed, which drops: generationConfig.seed comes only from a request's extensions.
// @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#gemini-images-and-veo
const MAPPED: readonly RequestField[] = ["model", "prompt", "count", "aspectRatio", "resolution"];

function writeRequest(request: GenerationRequest, out: Output): AiHttpRequest {
  const body: Record<string, unknown> = {};
  if (request.output !== "image") settle(out, "output", request.output, "fail", body);
  if (request.model === undefined) required(out, "model", body);

  // The prompt goes before the images, in one user content.
  const parts: unknown[] = [];
  if (request.prompt !== undefined) parts.push({ text: request.prompt });
  const write = (input: unknown, path: string): void => {
    if (!isRecord(input)) return;
    if (input.type === "vendor") {
      if (input.api === API) parts.push(input.value);
      else writeOutcome(out.unmapped("item", path, input, "fail"), path);
      return;
    }
    const known = input as unknown as GenerationInput;
    const fits =
      known.role === "reference" &&
      (known.type === "image" || known.type === "video" || known.type === "audio");
    const part = fits ? writeMediaPart(known.media) : undefined;
    if (part === undefined) {
      writeOutcome(out.unmapped("item", path, input, "fail"), path);
      return;
    }
    out.extensions(known.extensions, path, part);
    parts.push(part);
  };
  const writeOutcome = (outcome: ReturnType<Output["unmapped"]>, path: string): void => {
    if ("replace" in outcome) out.replacement(() => write(outcome.replace, path));
    else if ("raw" in outcome) {
      if (!isRecord(outcome.raw)) {
        throw invalid(`the fallback's raw value for ${path} must be a part`, { path });
      }
      parts.push(outcome.raw);
    }
  };
  for (const [index, input] of (request.inputs ?? []).entries()) write(input, `inputs[${index}]`);

  if (request.count !== undefined) put(body, ["generationConfig", "candidateCount"], request.count);
  // Without a ratio, the models choose one from the references, so auto leaves it out.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#gemini-images-and-veo
  if (request.aspectRatio !== undefined && request.aspectRatio !== "auto") {
    put(body, ["generationConfig", "imageConfig", "aspectRatio"], request.aspectRatio);
  }
  if (request.resolution !== undefined) {
    put(
      body,
      ["generationConfig", "imageConfig", "imageSize"],
      writeTier(request.resolution, "upper"),
    );
  }
  unmappedFields(out, request, MAPPED, body);

  const own = request.extensions?.[API];
  let remaining = own;
  if (parts.length > 0) {
    const content: Record<string, unknown> = { parts };
    remaining = mergeListOfOne(own, "contents", content);
    body.contents = [content];
  }
  out.extensions(withOwn(request.extensions, API, remaining), "", body);
  return {
    method: "POST",
    path: `/models/${segment(request.model ?? "")}:generateContent`,
    body,
  };
}

// --- Answers ----------------------------------------------------------------------------------

/** Reads a part of a candidate as an output, with the candidate's index in its extensions. */
function readOutput(part: unknown, path: string, candidate: number): GenerationOutput | VendorItem {
  const vendor = (): VendorItem => ({ type: "vendor", api: API, value: keep(part, path) });
  if (!isRecord(part) || part.thought === true) return vendor();
  if (Object.hasOwn(part, "text")) {
    if (typeof part.text !== "string" || MEDIA_KEYS.some((key) => Object.hasOwn(part, key))) {
      return vendor();
    }
    const fields = new Fields(part, path);
    fields.take("text");
    const output: GenerationTextOutput = { type: "text", text: part.text };
    extend(output, API, { ...fields.rest(), candidate });
    return output;
  }
  const read = readMediaPart(part, path);
  if (read?.type !== "image") return vendor();
  const output: GenerationMediaOutput = { type: "image", media: read.media };
  extend(output, API, { ...read.rest, candidate });
  return output;
}

function readTask(http: AiHttpResponse): GenerationTask {
  checkAnswer(http, API);
  const body = answerBody(http, API);
  const fields = new Fields(body, "body");
  const task: GenerationTask = { status: "succeeded" };
  const candidates = fields.get("candidates");
  if (candidates !== undefined) {
    if (!Array.isArray(candidates)) {
      throw invalid(`body.candidates of an answer of ${API} isn't a list`, {
        path: "body.candidates",
      });
    }
    fields.take("candidates");
    const outputs: (GenerationOutput | VendorItem)[] = [];
    // Each candidate without the parts that became outputs, for the writer to put them back.
    const entries = candidates.map((candidate, index) => {
      const path = `body.candidates[${index}]`;
      if (!isRecord(candidate)) return keep(candidate, path);
      const inner = new Fields(candidate, path);
      const parts = inner.list("content", "parts");
      if (parts === undefined || parts.length === 0) return inner.rest() ?? {};
      inner.take("content", "parts");
      for (const [at, part] of parts.entries()) {
        outputs.push(readOutput(part, `${path}.content.parts[${at}]`, index));
      }
      return inner.rest() ?? {};
    });
    if (outputs.length > 0) task.outputs = outputs;
    extend(task, API, { candidates: entries });
  }
  const block = blockOf(body);
  if (block !== undefined) {
    task.status = "failed";
    task.error = { message: block.message, type: "content_filter", code: block.code };
  }
  const usage = fields.record("usageMetadata");
  if (usage !== undefined) {
    fields.take("usageMetadata");
    const inner = new Fields(usage, "body.usageMetadata");
    task.usage = {};
    const input = inner.number("promptTokenCount");
    if (input !== undefined) task.usage.inputTokens = input;
    const output = inner.number("candidatesTokenCount");
    if (output !== undefined) task.usage.outputTokens = output;
    const total = inner.number("totalTokenCount");
    if (total !== undefined) task.usage.totalTokens = total;
    extend(task.usage, API, inner.rest());
  }
  extend(task, API, fields.rest());
  return task;
}

function copyOf(record: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(record)) define(copy, key, record[key]);
  return copy;
}

/**
 * The candidate of each part: its own, or, for a part without one, such as a thought, the next
 * part's, since thoughts come before what they lead to; else the one before; else the first.
 */
function placeParts(indexes: readonly (number | undefined)[]): number[] {
  const result = indexes.map(() => -1);
  let next: number | undefined;
  for (let at = indexes.length - 1; at >= 0; at--) {
    next = indexes[at] ?? next;
    result[at] = next ?? -1;
  }
  let previous = 0;
  for (const [at, index] of result.entries()) {
    if (index === -1) result[at] = previous;
    else previous = index;
  }
  return result;
}

function writeTask(task: GenerationTask, out: Output): AiHttpResponse {
  const body: Record<string, unknown> = {};
  const blocked = task.status === "failed" && task.error?.type === "content_filter";
  if (task.status !== "succeeded" && !blocked) {
    // Gemini answers at once, and reports other failures only as errors, which writeError writes.
    if (task.status === undefined) required(out, "status", body);
    else settle(out, "status", task.status, "fail", body);
  }
  for (const field of ["id", "model", "progress", "createdAt", "updatedAt"] as const) {
    if (task[field] !== undefined) settle(out, field, task[field], "drop", body);
  }

  const own = task.extensions?.[API] ?? {};
  const entries = Array.isArray(own.candidates) ? own.candidates : undefined;
  const outputs = task.outputs ?? [];
  const bound = (entries?.length ?? 0) + outputs.length;
  const placed: { index: number | undefined; part: unknown }[] = [];
  const write = (output: unknown, path: string): void => {
    if (!isRecord(output)) return;
    if (output.type === "vendor") {
      if (output.api === API) placed.push({ index: undefined, part: output.value });
      else unmappedOutput(output, path, "drop");
      return;
    }
    let part: Record<string, unknown> | undefined;
    if (output.type === "text" && typeof output.text === "string") part = { text: output.text };
    else if (output.type === "image" && isRecord(output.media)) {
      part = writeMediaPart(output.media as Media);
    }
    if (part === undefined) {
      // Videos, sounds, media it can't hold, and types it doesn't know are outputs it can't hold.
      unmappedOutput(output, path, "fail");
      return;
    }
    if (output.type === "image") {
      const media = output as unknown as GenerationMediaOutput;
      for (const field of ["width", "height", "duration", "seed", "revisedPrompt"] as const) {
        if (media[field] !== undefined) settle(out, `${path}.${field}`, media[field], "drop", part);
      }
    }
    const extensions = output.extensions as Extensions | undefined;
    const fields = extensions?.[API];
    const candidate = fields?.candidate;
    const index =
      Number.isSafeInteger(candidate) && (candidate as number) >= 0 && (candidate as number) < bound
        ? (candidate as number)
        : undefined;
    out.extensions(withOwn(extensions, API, without(fields, "candidate")), path, part);
    placed.push({ index, part });
  };
  const unmappedOutput = (output: unknown, path: string, otherwise: "drop" | "fail"): void => {
    const outcome = out.unmapped("item", path, output, otherwise);
    if ("replace" in outcome) out.replacement(() => write(outcome.replace, path));
    else if ("raw" in outcome) {
      if (!isRecord(outcome.raw)) {
        throw invalid(`the fallback's raw value for ${path} must be a part`, { path });
      }
      placed.push({ index: undefined, part: outcome.raw });
    }
  };
  for (const [index, output] of outputs.entries()) write(output, `outputs[${index}]`);

  const candidates: unknown[] = entries === undefined ? [] : [...entries];
  const indexes = placeParts(placed.map((item) => item.index));
  const grouped = new Map<number, unknown[]>();
  for (const [at, item] of placed.entries()) {
    const index = indexes[at] ?? 0;
    const parts = grouped.get(index);
    if (parts === undefined) grouped.set(index, [item.part]);
    else parts.push(item.part);
  }
  for (const [index, parts] of grouped) {
    while (candidates.length <= index) {
      candidates.push({
        content: { role: "model" },
        finishReason: "STOP",
        index: candidates.length,
      });
    }
    const current = candidates[index];
    const candidate = isRecord(current) ? copyOf(current) : { index };
    const content = isRecord(candidate.content) ? copyOf(candidate.content) : {};
    const before = Array.isArray(content.parts) ? content.parts : [];
    define(content, "parts", [...before, ...parts]);
    define(candidate, "content", content);
    candidates[index] = candidate;
  }
  if (entries !== undefined || candidates.length > 0) body.candidates = candidates;

  if (task.usage !== undefined) {
    const usage: Record<string, unknown> = {};
    if (task.usage.inputTokens !== undefined) usage.promptTokenCount = task.usage.inputTokens;
    if (task.usage.outputTokens !== undefined) usage.candidatesTokenCount = task.usage.outputTokens;
    if (task.usage.totalTokens !== undefined) usage.totalTokenCount = task.usage.totalTokens;
    out.extensions(task.usage.extensions, "usage", usage);
    body.usageMetadata = usage;
  }
  out.extensions(
    withOwn(task.extensions, API, entries === undefined ? own : without(own, "candidates")),
    "",
    body,
  );
  if (blocked && blockOf(body) === undefined) {
    const code = task.error?.code;
    const reason = code !== undefined && BLOCK_REASONS.has(code) ? code : "OTHER";
    put(body, ["promptFeedback", "blockReason"], reason);
  }
  return { status: 200, body };
}

/** The module of `google.images`. */
// No version prefix: a Vertex base holds the version before a project and a location.
// @decision .agents/decisions/261203_194801-ai-endpoints.md#version-prefixes-in-the-descriptions-of-requests
export const googleImages: GenerationModule = {
  readRequest,
  writeRequest,
  readTask,
  writeTask,
  poll: () => undefined,
  cancel: () => undefined,
  ...googleErrors(API),
};
