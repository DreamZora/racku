/**
 * Kling AI's API, `kling.videos`, in its design with the model in the path: text, image, and omni
 * video, and the tasks that answer them in Kling's envelope. Kling has no cancel.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-mappings
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-connector
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#kling
 * @decision .agents/decisions/261206_070557-ai-audio-by-model-and-wan-edits.md#klings-audio
 * @decision .agents/decisions/261206_070557-ai-audio-by-model-and-wan-edits.md#klings-edits
 */
import {
  type AiError,
  type AiErrorType,
  define,
  extend,
  invalid,
  isRecord,
  keep,
  type Media,
  mergeInto,
  type Outcome,
  type Output,
  table,
  type VendorItem,
} from "../common.ts";
import type { AiHttpRequest, AiHttpResponse } from "../http.ts";
import type {
  GenerationInput,
  GenerationMediaOutput,
  GenerationRequest,
  GenerationRole,
  GenerationTask,
  GenerationWriteOptions,
} from "./form.ts";
import {
  answerBody,
  checkAnswer,
  Fields,
  fromMillis,
  type GenerationModule,
  jsonBody,
  mapValue,
  mediaOf,
  own,
  pathPart,
  put,
  type RequestField,
  readAspect,
  readTier,
  required,
  Statuses,
  segment,
  settle,
  toMillis,
  typeOfStatus,
  unmappedFields,
  urlOrBase64,
  without,
  writeAspect,
  writeTier,
} from "./shared.ts";

const API = "kling.videos";
/** Kling's endpoints, each with the model in its path. */
const ENDPOINTS = [
  ["text-to-video", /^\/text-to-video\/([^/]+)$/],
  ["image-to-video", /^\/image-to-video\/([^/]+)$/],
  ["omni-video", /^\/omni-video\/([^/]+)$/],
] as const;

type Endpoint = (typeof ENDPOINTS)[number][0];

/** The items of `contents` that are inputs of the form, by their type. */
const CONTENTS = new Map<string, { type: "image" | "video"; role: GenerationRole }>([
  ["first_frame", { type: "image", role: "first_frame" }],
  ["last_frame", { type: "image", role: "last_frame" }],
  ["refer_image", { type: "image", role: "reference" }],
  ["feature_video", { type: "video", role: "reference" }],
  ["base_video", { type: "video", role: "source" }],
]);

/** The items that make a request one of images to video, which Kling calls keyframes. */
const FRAMES = new Set(["first_frame", "middle_frame", "last_frame"]);

/** The values of `settings.audio` that the form's `audio` writes: `native` for true, `off` for false. */
type Sound = "native" | "off";

const BOTH: readonly Sound[] = ["native", "off"];
const NEITHER: readonly Sound[] = [];

/**
 * The values of `settings.audio`, of the two that the form writes, that Kling's pages list for
 * each endpoint and model: none where a page lists only `original`, or no `settings.audio`. An
 * endpoint and a model that the table lacks take `native` and no `off`.
 *
 * @decision .agents/decisions/261206_070557-ai-audio-by-model-and-wan-edits.md#klings-audio
 */
const SOUNDS_BY_ENDPOINT: Readonly<Record<Endpoint, Readonly<Record<string, readonly Sound[]>>>> = {
  "text-to-video": table({
    "kling-2.6": BOTH,
    "kling-3.0": BOTH,
    "kling-4.0": NEITHER,
    "kling-4.0-flash": NEITHER,
    "kling-3.0-turbo": NEITHER,
    "kling-2.5-turbo": NEITHER,
  }),
  "image-to-video": table({
    "kling-2.6": BOTH,
    "kling-3.0": BOTH,
    "kling-4.0": NEITHER,
    "kling-4.0-flash": NEITHER,
    "kling-3.0-turbo": NEITHER,
    "kling-2.5-turbo": NEITHER,
  }),
  "omni-video": table({
    "kling-3.0-omni": BOTH,
    "kling-o1": ["off"],
    "kling-4.0": ["native"],
    "kling-4.0-flash": ["native"],
  }),
};

/** Whether an endpoint and a model take a value of `settings.audio` that the form writes. */
function takesSound(endpoint: Endpoint, model: string, sound: Sound): boolean {
  const listed = SOUNDS_BY_ENDPOINT[endpoint][model];
  // An endpoint and a model that the table lacks take native, as before, and no off, as the
  // vendor check has it for the models whose pages don't list off.
  return listed === undefined ? sound === "native" : listed.includes(sound);
}

const STATUSES = new Statuses([
  ["submitted", "queued"],
  ["processing", "running"],
  ["succeeded", "succeeded"],
  ["failed", "failed"],
]);

/** The two files of a sound that Kling makes, the MP3 first. */
const SOUNDS = [
  ["mp3", "audio/mpeg"],
  ["wav", "audio/wav"],
] as const;
const WAV = new Set(["audio/wav", "audio/x-wav", "audio/wave", "audio/vnd.wave"]);

/** Kling's error codes, with the types they read as and the HTTP statuses Kling gives them. */
const CODES = new Map<number, readonly [AiErrorType, number]>([
  [1000, ["authentication", 401]],
  [1001, ["authentication", 401]],
  [1002, ["authentication", 401]],
  [1003, ["authentication", 401]],
  [1004, ["authentication", 401]],
  [1100, ["permission", 429]],
  [1101, ["billing", 429]],
  [1102, ["billing", 429]],
  [1103, ["permission", 403]],
  [1200, ["invalid_request", 400]],
  [1201, ["invalid_request", 400]],
  [1202, ["invalid_request", 404]],
  [1203, ["not_found", 404]],
  [1300, ["invalid_request", 400]],
  [1301, ["content_filter", 400]],
  [1302, ["rate_limit", 429]],
  [1303, ["rate_limit", 429]],
  [1304, ["permission", 429]],
  [5000, ["server", 500]],
  [5001, ["overloaded", 503]],
  [5002, ["timeout", 504]],
]);

/** The code that an error of each type is written with; `content_filter` is Kling's moderation. */
const CODE_OF: Record<AiErrorType, number> = {
  invalid_request: 1200,
  authentication: 1000,
  billing: 1101,
  permission: 1103,
  not_found: 1203,
  too_large: 1201,
  rate_limit: 1302,
  overloaded: 5001,
  server: 5000,
  timeout: 5002,
  content_filter: 1301,
};

/** The envelope's message of an answer that isn't an error. */
const SUCCEED = "SUCCEED";

// --- Requests ---------------------------------------------------------------------------------

/** The endpoint and the model of a path of Kling's API. */
function pathOf(path: string): { endpoint: Endpoint; model: string } {
  for (const [endpoint, pattern] of ENDPOINTS) {
    const model = pathPart(path, pattern);
    if (model !== undefined) return { endpoint, model };
  }
  throw invalid(`${path} isn't a path of Kling's API for videos`, { path });
}

/** A `prompt` item of `contents` that holds nothing but its text. */
function promptOf(item: unknown): string | undefined {
  if (!isRecord(item) || item.type !== "prompt" || typeof item.text !== "string") return undefined;
  return Object.keys(item).every((key) => key === "type" || key === "text") ? item.text : undefined;
}

/** Reads an item of `contents` that is an input of the form, with its `id` in its extensions. */
function readContent(item: unknown, path: string): GenerationInput | undefined {
  if (!isRecord(item) || typeof item.type !== "string") return undefined;
  const kind = CONTENTS.get(item.type);
  if (kind === undefined) return undefined;
  const fields = new Fields(item, path);
  const url = fields.get("url");
  const media = typeof url === "string" ? mediaOf(url, true) : undefined;
  if (media === undefined) return undefined;
  fields.take("type");
  fields.take("url");
  const input: GenerationInput = { type: kind.type, role: kind.role, media };
  extend(input, API, fields.rest());
  return input;
}

function isSeconds(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function readRequest(http: AiHttpRequest): GenerationRequest {
  const { endpoint, model } = pathOf(http.path);
  const fields = new Fields(jsonBody(http, API), "body");
  const request: GenerationRequest = { output: "video", model };
  const prompt = fields.string("prompt");
  if (prompt !== undefined) request.prompt = prompt;
  const contents = fields.list("contents");
  // An empty list holds no input, so it stays in the extensions, from which it goes back.
  if (contents !== undefined && contents.length > 0) {
    fields.take("contents");
    const inputs: (GenerationInput | VendorItem)[] = [];
    for (const [index, item] of contents.entries()) {
      const path = `body.contents[${index}]`;
      const text = request.prompt === undefined ? promptOf(item) : undefined;
      if (text !== undefined) {
        request.prompt = text;
        continue;
      }
      // Middle frames, elements, voices, and items of types that Kling adds have no role.
      inputs.push(readContent(item, path) ?? { type: "vendor", api: API, value: keep(item, path) });
    }
    if (inputs.length > 0) request.inputs = inputs;
  }
  const resolution = fields.string("settings", "resolution");
  if (resolution !== undefined) request.resolution = readTier(resolution);
  const aspect = fields.string("settings", "aspect_ratio");
  if (aspect !== undefined) request.aspectRatio = readAspect(aspect, "adaptive");
  const duration = fields.get("settings", "duration");
  if (isSeconds(duration)) {
    fields.take("settings", "duration");
    request.duration = duration;
  }
  // A value reads as audio only where the writer writes it back for the path's endpoint and
  // model; `original`, the sound of an input video, has no value of the form. Both stay.
  // @decision .agents/decisions/261206_070557-ai-audio-by-model-and-wan-edits.md#klings-audio
  const audio = fields.get("settings", "audio");
  if ((audio === "native" || audio === "off") && takesSound(endpoint, model, audio)) {
    fields.take("settings", "audio");
    request.audio = audio === "native";
  }
  const callback = fields.string("options", "callback_url");
  if (callback !== undefined) request.callbackUrl = callback;
  const watermark = fields.boolean("options", "watermark_info", "enabled");
  if (watermark !== undefined) request.watermark = watermark;
  extend(request, API, fields.rest());
  return request;
}

/** The type of an input's item in `contents`, or `undefined` for one that Kling can't take. */
function contentOf(input: GenerationInput): string | undefined {
  for (const [name, kind] of CONTENTS) {
    if (kind.type === input.type && kind.role === input.role) return name;
  }
  return undefined;
}

/**
 * The `url` of an input's item: an image by URL or as base64, and a video by URL, since Kling
 * takes videos by URL only.
 *
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#kling
 */
function urlOf(type: "image" | "video", media: Media): string | undefined {
  if (type === "image") return urlOrBase64(media);
  return media.type === "url" ? media.url : undefined;
}

/**
 * Gives each of several references that lacks an `id` one, `image_1`, `image_2`, and so on in
 * their order, skipping the ids that the other items hold, since Kling 4.0 requires an id on each
 * of several references.
 *
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#kling
 */
function identify(
  references: readonly Record<string, unknown>[],
  contents: readonly unknown[],
): void {
  if (references.length < 2) return;
  const held = new Set<string>();
  for (const item of contents) {
    if (isRecord(item) && typeof item.id === "string") held.add(item.id);
  }
  let next = 1;
  for (const reference of references) {
    if (reference.id !== undefined) continue;
    while (held.has(`image_${next}`)) next++;
    const id = `image_${next}`;
    reference.id = id;
    held.add(id);
  }
}

function writeContents(inputs: readonly unknown[], out: Output): unknown[] {
  const contents: unknown[] = [];
  /** The items of the form's image references, which may need ids. */
  const references: Record<string, unknown>[] = [];
  const settleInput = (outcome: Outcome, path: string): void => {
    if ("replace" in outcome) out.replacement(() => write(outcome.replace, path));
    else if ("raw" in outcome) contents.push(outcome.raw);
  };
  const write = (input: unknown, path: string): void => {
    if (!isRecord(input)) return;
    if (input.type === "vendor") {
      if (input.api === API) contents.push(input.value);
      else settleInput(out.unmapped("item", path, input, "fail"), path);
      return;
    }
    const known = input as unknown as GenerationInput;
    const type = contentOf(known);
    const kind = type === undefined ? undefined : CONTENTS.get(type)?.type;
    const url = kind === undefined ? undefined : urlOf(kind, known.media);
    if (type === undefined || url === undefined) {
      settleInput(out.unmapped("item", path, input, "fail"), path);
      return;
    }
    const item: Record<string, unknown> = { type, url };
    out.extensions(known.extensions, path, item);
    contents.push(item);
    if (type === "refer_image") references.push(item);
  };
  for (const [index, input] of inputs.entries()) write(input, `inputs[${index}]`);
  identify(references, contents);
  return contents;
}

/** The endpoint that the items of a body's `contents` call for: none, frames only, or others. */
function endpointOf(body: Record<string, unknown>): Endpoint {
  const contents = Array.isArray(body.contents) ? body.contents : [];
  const inputs = contents.filter((item) => !isRecord(item) || item.type !== "prompt");
  const frames = inputs.every(
    (item) => isRecord(item) && typeof item.type === "string" && FRAMES.has(item.type),
  );
  return inputs.length === 0 ? "text-to-video" : frames ? "image-to-video" : "omni-video";
}

/** Whether a body's `contents` hold a `base_video`, the video to be edited. */
function editsBase(body: Record<string, unknown>): boolean {
  const contents = Array.isArray(body.contents) ? body.contents : [];
  return contents.some((item) => isRecord(item) && item.type === "base_video");
}

const MAPPED: readonly RequestField[] = [
  "model",
  "prompt",
  "resolution",
  "aspectRatio",
  "duration",
  "audio",
  "callbackUrl",
  "watermark",
];

function writeRequest(request: GenerationRequest, out: Output): AiHttpRequest {
  const body: Record<string, unknown> = {};
  if (request.output !== "video") settle(out, "output", request.output, "fail", body);
  if (request.model === undefined) required(out, "model", body);
  const contents = writeContents(request.inputs ?? [], out);
  if (contents.length > 0) {
    // Kling's examples give the prompt first, before the items that it cites by their ids.
    body.contents =
      request.prompt === undefined
        ? contents
        : [{ type: "prompt", text: request.prompt }, ...contents];
  } else if (request.prompt !== undefined) {
    body.prompt = request.prompt;
  }
  if (request.resolution !== undefined) {
    put(body, ["settings", "resolution"], writeTier(request.resolution, "lower"));
  }
  if (request.aspectRatio !== undefined) {
    put(body, ["settings", "aspect_ratio"], writeAspect(request.aspectRatio, "adaptive"));
  }
  if (request.duration !== undefined) put(body, ["settings", "duration"], request.duration);
  if (request.audio !== undefined) {
    // The endpoint that the contents choose, and the model, decide which values Kling takes.
    // @decision .agents/decisions/261206_070557-ai-audio-by-model-and-wan-edits.md#klings-audio
    const endpoint = endpointOf(body);
    mapValue(out, "audio", request.audio, "fail", body, (audio) => {
      const sound = audio ? "native" : "off";
      if (!takesSound(endpoint, request.model ?? "", sound)) return false;
      put(body, ["settings", "audio"], sound);
      return true;
    });
  }
  if (request.callbackUrl !== undefined)
    put(body, ["options", "callback_url"], request.callbackUrl);
  if (request.watermark !== undefined) {
    put(body, ["options", "watermark_info", "enabled"], request.watermark);
  }
  // An edit of a base_video, which Kling's pages call the video to be edited, needs no field.
  // @decision .agents/decisions/261206_070557-ai-audio-by-model-and-wan-edits.md#klings-edits
  const edit = request.operation === "edit" && editsBase(body);
  unmappedFields(out, request, edit ? [...MAPPED, "operation"] : MAPPED, body);
  out.extensions(request.extensions, "", body);
  return { method: "POST", path: `/${endpointOf(body)}/${segment(request.model ?? "")}`, body };
}

// --- Answers ----------------------------------------------------------------------------------

/** A duration as Kling writes it, a decimal string of seconds. */
function readSeconds(fields: Fields, key: string): number | undefined {
  const value = fields.get(key);
  if (typeof value !== "string" || !/^\d+(\.\d+)?$/.test(value)) return undefined;
  fields.take(key);
  return Number(value);
}

function readOutput(item: unknown, path: string): GenerationMediaOutput | VendorItem {
  if (!isRecord(item)) return { type: "vendor", api: API, value: keep(item, path) };
  const fields = new Fields(item, path);
  let output: GenerationMediaOutput | undefined;
  if (item.type === "video" || item.type === "image") {
    const url = fields.string("url");
    if (url !== undefined) {
      output = { type: item.type, media: { type: "url", url } };
      const duration = item.type === "video" ? readSeconds(fields, "duration") : undefined;
      if (duration !== undefined) output.duration = duration;
    }
  } else if (item.type === "audio") {
    // A sound comes as an MP3 and a WAV; the output is the first that the item has, and the
    // other stays in its extensions.
    for (const [name, mediaType] of SOUNDS) {
      const url = fields.string(`${name}_url`);
      if (url === undefined) continue;
      output = { type: "audio", media: { type: "url", url, mediaType } };
      const duration = readSeconds(fields, `${name}_duration`);
      if (duration !== undefined) output.duration = duration;
      break;
    }
  }
  // Elements and voices that a task made, and types that Kling adds, are vendor items.
  if (output === undefined) return { type: "vendor", api: API, value: keep(item, path) };
  fields.take("type");
  extend(output, API, fields.rest());
  return output;
}

/** Reads the object of one task, and gives the fields that it doesn't map. */
function readItem(
  item: Record<string, unknown>,
  path: string,
  start: boolean,
): { task: GenerationTask; rest: Record<string, unknown> | undefined } {
  const fields = new Fields(item, path);
  const task: GenerationTask = {};
  const id = fields.string("id");
  if (id !== undefined) task.id = id;
  const status = fields.get("status");
  const read = STATUSES.parse(status);
  if (read.status !== undefined) task.status = read.status;
  if (!read.keep) fields.take("status");
  if (status === undefined && start) task.status = "queued";
  // The message says why a task failed; for other tasks it is mostly empty, and stays.
  const message = task.status === "failed" ? fields.string("message") : undefined;
  if (message !== undefined) task.error = { message };
  const created = fields.number("create_time");
  if (created !== undefined) task.createdAt = fromMillis(created);
  const updated = fields.number("update_time");
  if (updated !== undefined) task.updatedAt = fromMillis(updated);
  const outputs = fields.list("outputs");
  if (outputs !== undefined) {
    fields.take("outputs");
    task.outputs = outputs.map((output, index) => readOutput(output, `${path}.outputs[${index}]`));
  }
  return { task, rest: fields.rest() };
}

function readTask(http: AiHttpResponse): GenerationTask {
  checkAnswer(http, API);
  const envelope = new Fields(answerBody(http, API), "body");
  const data = envelope.get("data");
  envelope.take("data");
  let task: GenerationTask;
  let kept: unknown;
  if (isRecord(data)) {
    // A start answers with the task's object.
    const read = readItem(data, "body.data", true);
    task = read.task;
    kept = read.rest;
  } else if (Array.isArray(data) && data.length === 0) {
    // A poll answers for a task that Kling doesn't know with an empty list.
    task = {
      status: "failed",
      error: { message: "Kling has no task with the id", type: "not_found" },
    };
  } else if (Array.isArray(data) && isRecord(data[0])) {
    // A poll answers with a list, which has more than one task only for a query of several ids.
    const read = readItem(data[0], "body.data[0]", false);
    task = read.task;
    const others = data.slice(1).map((item, index) => keep(item, `body.data[${index + 1}]`));
    if (read.rest !== undefined || others.length > 0) kept = [read.rest ?? {}, ...others];
  } else {
    throw invalid(`an answer of ${API} holds its task in data, as an object or a list of them`, {
      path: "body.data",
    });
  }
  const rest = envelope.rest() ?? {};
  if (kept !== undefined) define(rest, "data", kept);
  extend(task, API, rest);
  return task;
}

/** Settles the fields of a task that the answer has no place for, which drop by default. */
function dropFields(
  out: Output,
  task: GenerationTask,
  keys: readonly (keyof GenerationTask)[],
  target: Record<string, unknown>,
): void {
  for (const key of keys) {
    if (task[key] !== undefined) settle(out, key, task[key], "drop", target);
  }
}

function writeOutputs(outputs: readonly unknown[], out: Output): unknown[] {
  const written: unknown[] = [];
  const write = (output: unknown, path: string): void => {
    if (!isRecord(output)) return;
    if (output.type === "vendor" && output.api === API) {
      written.push(output.value);
      return;
    }
    const media = output as unknown as GenerationMediaOutput;
    const kind = media.type === "video" || media.type === "image" || media.type === "audio";
    if (!kind || media.media?.type !== "url") {
      // Text and other vendors' outputs are commentary and details; outputs that Kling, which
      // answers with URLs, can't hold fail.
      const otherwise = output.type === "text" || output.type === "vendor" ? "drop" : "fail";
      const outcome = out.unmapped("item", path, output, otherwise);
      if ("replace" in outcome) out.replacement(() => write(outcome.replace, path));
      else if ("raw" in outcome) written.push(outcome.raw);
      return;
    }
    const item: Record<string, unknown> = { type: media.type };
    let durationKey: string | undefined = "duration";
    if (media.type === "audio") {
      const name = WAV.has(media.media.mediaType ?? "") ? "wav" : "mp3";
      item[`${name}_url`] = media.media.url;
      durationKey = `${name}_duration`;
    } else {
      item.url = media.media.url;
      if (media.type === "image") durationKey = undefined;
    }
    if (media.duration !== undefined) {
      if (durationKey === undefined) settle(out, `${path}.duration`, media.duration, "drop", item);
      else item[durationKey] = String(media.duration);
    }
    for (const key of ["width", "height", "seed", "revisedPrompt"] as const) {
      if (media[key] !== undefined) settle(out, `${path}.${key}`, media[key], "drop", item);
    }
    out.extensions(media.extensions, path, item);
    written.push(item);
  };
  for (const [index, output] of outputs.entries()) write(output, `outputs[${index}]`);
  return written;
}

/**
 * Writes the object of one task.
 *
 * @param kept The fields of the task's object that a reader kept, merged into it last.
 * @param now The time that fills the times the object lacks.
 */
function writeItem(
  task: GenerationTask,
  out: Output,
  kept: Record<string, unknown> | undefined,
  now: number,
): Record<string, unknown> {
  const item: Record<string, unknown> = {};
  let rest = kept;
  if (task.id === undefined) required(out, "id", item);
  else item.id = task.id;
  if (task.status !== undefined) {
    const value = STATUSES.value(task.status, rest?.status);
    if (value === undefined) settle(out, "status", task.status, "fail", item);
    else item.status = value;
    // The status wins over the vendor's value from an earlier answer, and the error over its message.
    rest = without(rest, "status");
  } else if (rest?.status === undefined) {
    required(out, "status", item);
  }
  if (task.error !== undefined) {
    item.message = task.error.message;
    rest = without(rest, "message");
  }
  item.create_time = toMillis(task.createdAt ?? now);
  item.update_time = toMillis(task.updatedAt ?? now);
  if (task.outputs !== undefined) item.outputs = writeOutputs(task.outputs, out);
  dropFields(out, task, ["model", "progress", "usage"], item);
  if (rest !== undefined) mergeInto(item, rest);
  return item;
}

/** Settles outputs that an empty list can't hold: text and other vendors' items drop, media fail. */
function unheld(out: Output, outputs: readonly unknown[] | undefined): void {
  for (const [index, output] of (outputs ?? []).entries()) {
    if (!isRecord(output)) continue;
    const path = `outputs[${index}]`;
    const otherwise =
      output.type === "text" || (output.type === "vendor" && output.api !== API) ? "drop" : "fail";
    const outcome = out.unmapped("item", path, output, otherwise);
    if ("raw" in outcome || "replace" in outcome) {
      out.replacement(() => out.unmapped("item", path, output, "fail"));
    }
  }
}

function writeTask(
  task: GenerationTask,
  out: Output,
  options: GenerationWriteOptions,
): AiHttpResponse {
  const start = options.answer === "start";
  const mine = own(task.extensions, API);
  const kept = mine.data;
  const body: Record<string, unknown> = { code: 0, message: SUCCEED };
  // Kling gives every answer the id of its request, which a writer makes up when it lacks one.
  if (!Object.hasOwn(mine, "request_id")) body.request_id = crypto.randomUUID();
  if (!start && task.status === "failed" && task.error?.type === "not_found") {
    body.data = [];
    unheld(out, task.outputs);
    dropFields(out, task, ["id", "model", "progress", "createdAt", "updatedAt", "usage"], body);
  } else {
    const first = Array.isArray(kept) ? kept[0] : kept;
    const item = writeItem(task, out, isRecord(first) ? first : undefined, Date.now() / 1000);
    body.data = start ? item : [item, ...(Array.isArray(kept) ? kept.slice(1) : [])];
  }
  out.extensions({ ...task.extensions, [API]: without(mine, "data") ?? {} }, "", body);
  return { status: 200, body };
}

function poll(task: GenerationTask): AiHttpRequest {
  if (typeof task.id !== "string" || task.id === "") {
    throw invalid(`a task of ${API} is polled by its id, which it lacks`, { api: API });
  }
  // The id is encoded, so that a comma in it can't ask for several tasks.
  return { method: "GET", path: `/tasks?task_ids=${segment(task.id)}` };
}

// --- Errors -----------------------------------------------------------------------------------

function readError(body: unknown, status?: number): AiError {
  const error: AiError = { message: typeof body === "string" ? body : "" };
  const fields = new Fields(isRecord(body) ? body : {}, "body");
  const message = fields.string("message");
  if (message !== undefined) error.message = message;
  const code = fields.integer("code");
  if (code !== undefined) error.code = String(code);
  const type = (code === undefined ? undefined : CODES.get(code)?.[0]) ?? typeOfStatus(status);
  if (type !== undefined) error.type = type;
  if (status !== undefined) error.status = status;
  extend(error, API, fields.rest());
  return error;
}

function writeError(error: AiError): { status: number; body: Record<string, unknown> } {
  const typed = error.type === undefined ? undefined : CODE_OF[error.type];
  let code = typed;
  if (error.code !== undefined && /^\d{1,9}$/.test(error.code)) {
    const numeric = Number(error.code);
    const type = CODES.get(numeric)?.[0];
    // A code of Kling's that reads as another type is another vendor's, such as MiniMax's.
    if (type === undefined || error.type === undefined || type === error.type) code = numeric;
  }
  code ??= 5000;
  const status =
    CODES.get(code)?.[1] ??
    error.status ??
    (typed === undefined ? undefined : CODES.get(typed)?.[1]) ??
    500;
  const body: Record<string, unknown> = { code, message: error.message };
  const mine = error.extensions?.[API];
  if (mine === undefined || !Object.hasOwn(mine, "request_id"))
    body.request_id = crypto.randomUUID();
  if (mine !== undefined) mergeInto(body, mine);
  return { status, body };
}

/** The module of `kling.videos`. */
// No version prefix: Kling's paths name no version.
// @decision .agents/decisions/261203_194801-ai-endpoints.md#version-prefixes-in-the-descriptions-of-requests
export const kling: GenerationModule = {
  readRequest,
  writeRequest,
  readTask,
  writeTask,
  poll,
  cancel: () => undefined,
  readError,
  writeError,
};
