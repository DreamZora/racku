/**
 * What the modules of the generation APIs share: reading vendor objects field by field at any
 * depth, keeping what they don't map in the shape it came in, writing nested fields, the defaults
 * of fields without an equivalent, statuses, times, sizes, tiers, media, and error bodies.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-mappings
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#what-fails-without-a-fallback
 */
import {
  type AiError,
  type AiErrorType,
  define,
  extend,
  fromBase64,
  fromDataUrl,
  invalid,
  isRecord,
  keep,
  type Media,
  mergeInto,
  type Output,
  toDataUrl,
} from "../common.ts";
import type { AiHttpRequest, AiHttpResponse } from "../http.ts";
import type {
  GenerationRequest,
  GenerationStatus,
  GenerationTask,
  GenerationWriteOptions,
} from "./form.ts";

/** What a module of one generation API implements; `index.ts` validates and finishes around it. */
export interface GenerationModule {
  /**
   * The API's version prefix, such as `/v1`, which the descriptions of its requests carry; absent
   * for an API without one.
   *
   * @decision .agents/decisions/261203_194801-ai-endpoints.md#version-prefixes-in-the-descriptions-of-requests
   */
  prefix?: string;
  /** Reads a request; the description's structure is checked already. */
  readRequest(http: AiHttpRequest): GenerationRequest;
  /** Writes a request that fits the form; unmapped items go through `out`. */
  writeRequest(request: GenerationRequest, out: Output): AiHttpRequest;
  /** Reads an answer whose status is below 400, or one that `answersTask` takes for a task. */
  readTask(http: AiHttpResponse): GenerationTask;
  /**
   * Whether an answer of 400 or above is a task, as BFL answers a poll of a task that failed with
   * `503` and the task as its body; every other such answer is an error.
   *
   * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#black-forest-labs
   */
  answersTask?(http: AiHttpResponse): boolean;
  /**
   * The path of a field of a written request that asks for an answer that `readTask` can't read,
   * such as Seedream's `stream: true`, which `sendGeneration` refuses to send.
   *
   * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#seedream
   */
  unreadable?(http: AiHttpRequest): string | undefined;
  /** Writes a task that fits the form as the answer of `options.answer`. */
  writeTask(task: GenerationTask, out: Output, options: GenerationWriteOptions): AiHttpResponse;
  /** The request that polls a task, or `undefined` for an API that answers at once. */
  poll(task: GenerationTask): AiHttpRequest | undefined;
  /**
   * The fields of the API's extensions that its next poll needs and its polls' answers don't
   * repeat, such as BFL's `polling_url`, which a poll's task keeps from the task that it polled.
   */
  pollFields?: readonly string[];
  /** The request that cancels a task, or `undefined` when the API has none, or can't now. */
  cancel(task: GenerationTask): AiHttpRequest | undefined;
  readError(body: unknown, status?: number): AiError;
  writeError(error: AiError): { status: number; body: Record<string, unknown> };
}

// --- Reading ----------------------------------------------------------------------------------

type Taken = Map<string, Taken | true>;

/**
 * A vendor object that a reader maps field by field, at any depth. A field that it takes is
 * mapped; `rest()` gives the others in the shape they came in, nested objects included, so that
 * a writer that merges them back restores the object.
 */
export class Fields {
  private readonly taken: Taken = new Map();

  /**
   * @param object The vendor object.
   * @param path Its place, for errors.
   */
  constructor(
    readonly object: Record<string, unknown>,
    readonly path: string,
  ) {}

  /** The value at a path of keys, without marking it. */
  get(...keys: string[]): unknown {
    let value: unknown = this.object;
    for (const key of keys) {
      if (!isRecord(value) || !Object.hasOwn(value, key)) return undefined;
      value = value[key];
    }
    return value;
  }

  /** Marks the value at a path of keys as mapped. */
  take(...keys: string[]): void {
    let node = this.taken;
    for (const [index, key] of keys.entries()) {
      if (index === keys.length - 1) {
        node.set(key, true);
        return;
      }
      let next = node.get(key);
      if (next === true) return;
      if (next === undefined) {
        next = new Map();
        node.set(key, next);
      }
      node = next;
    }
  }

  private typed<T>(keys: string[], test: (value: unknown) => value is T): T | undefined {
    const value = this.get(...keys);
    if (!test(value)) return undefined;
    this.take(...keys);
    return value;
  }

  /** A string field. */
  string(...keys: string[]): string | undefined {
    return this.typed(keys, (value): value is string => typeof value === "string");
  }

  /** A finite number field. */
  number(...keys: string[]): number | undefined {
    return this.typed(
      keys,
      (value): value is number => typeof value === "number" && Number.isFinite(value),
    );
  }

  /** An integer field. */
  integer(...keys: string[]): number | undefined {
    return this.typed(keys, (value): value is number => Number.isSafeInteger(value));
  }

  /** A positive integer field. */
  positive(...keys: string[]): number | undefined {
    return this.typed(
      keys,
      (value): value is number => Number.isSafeInteger(value) && (value as number) > 0,
    );
  }

  /** A boolean field. */
  boolean(...keys: string[]): boolean | undefined {
    return this.typed(keys, (value): value is boolean => typeof value === "boolean");
  }

  /** A field whose value is one of `values`. */
  oneOf<T extends string>(values: readonly T[], ...keys: string[]): T | undefined {
    return this.typed(
      keys,
      (value): value is T =>
        typeof value === "string" && (values as readonly string[]).includes(value),
    );
  }

  /** Reports whether a field holds `null`, which then counts as absent and is mapped. */
  isNull(...keys: string[]): boolean {
    if (this.get(...keys) !== null) return false;
    this.take(...keys);
    return true;
  }

  /** An object field, not marked: the caller marks what it maps inside it. */
  record(...keys: string[]): Record<string, unknown> | undefined {
    const value = this.get(...keys);
    return isRecord(value) ? value : undefined;
  }

  /** A list field, not marked. */
  list(...keys: string[]): unknown[] | undefined {
    const value = this.get(...keys);
    return Array.isArray(value) ? value : undefined;
  }

  /** The fields that weren't mapped, checked as JSON, or `undefined` when there are none. */
  rest(): Record<string, unknown> | undefined {
    return restOf(this.object, this.taken, this.path);
  }
}

function restOf(
  object: Record<string, unknown>,
  taken: Taken,
  path: string,
): Record<string, unknown> | undefined {
  let result: Record<string, unknown> | undefined;
  for (const key of Object.keys(object)) {
    const value = object[key];
    if (value === undefined) continue;
    const node = taken.get(key);
    if (node === true) continue;
    let kept: unknown = value;
    if (node !== undefined) {
      if (!isRecord(value)) continue;
      kept = restOf(value, node, `${path}.${key}`);
      if (kept === undefined) continue;
    } else {
      keep(value, `${path}.${key}`);
    }
    result ??= {};
    define(result, key, kept);
  }
  return result;
}

/**
 * Takes a value as an object, the structure that a body or an item of an API must have.
 *
 * @throws RackError `AI_INVALID` when it isn't one.
 */
export function structure(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw invalid(`${path} isn't an object`, { path });
  return value;
}

/**
 * The JSON body of a request, which every API but Stability's has.
 *
 * @throws RackError `AI_INVALID` for a description without one.
 */
export function jsonBody(http: AiHttpRequest, api: string): Record<string, unknown> {
  if (!isRecord(http.body)) throw invalid(`a request of ${api} has a JSON body`, { api });
  return http.body;
}

/**
 * The JSON body of an answer.
 *
 * @throws RackError `AI_INVALID` when it isn't an object.
 */
export function answerBody(http: AiHttpResponse, api: string): Record<string, unknown> {
  if (!isRecord(http.body))
    throw invalid(`an answer of ${api} has a JSON object as its body`, { api });
  return http.body;
}

/**
 * The model in a path, such as the one of `/models/{model}:generateContent`.
 *
 * @param path The path.
 * @param pattern A pattern whose first group is the model, percent-encoded.
 * @returns The model, decoded, or `undefined` when the path doesn't match.
 */
export function pathPart(path: string, pattern: RegExp): string | undefined {
  const bare = path.split("?")[0] ?? "";
  const match = pattern.exec(bare);
  if (match?.[1] === undefined) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    // A part that isn't valid percent-encoding is a path the reader can't map.
    return undefined;
  }
}

/** A segment of a path or a query, percent-encoded. */
export function segment(value: string): string {
  return encodeURIComponent(value);
}

// --- Writing ----------------------------------------------------------------------------------

/**
 * Sets a value at a path of keys, creating the objects on the way as own properties.
 *
 * @param target The object being written.
 * @param keys The path.
 * @param value The value; nothing happens for `undefined`.
 */
export function put(target: Record<string, unknown>, keys: string[], value: unknown): void {
  if (value === undefined) return;
  let node = target;
  for (const [index, key] of keys.entries()) {
    if (index === keys.length - 1) {
      define(node, key, value);
      return;
    }
    let next = Object.hasOwn(node, key) ? node[key] : undefined;
    if (!isRecord(next)) {
      next = {};
      define(node, key, next);
    }
    node = next as Record<string, unknown>;
  }
}

/** The fields of a request that a module writes; the others take their default. */
export type RequestField = Exclude<keyof GenerationRequest, "output" | "inputs" | "extensions">;

const REQUEST_DEFAULTS: Record<RequestField, "fail" | "drop"> = {
  model: "fail",
  prompt: "fail",
  negativePrompt: "fail",
  operation: "fail",
  count: "fail",
  width: "fail",
  height: "fail",
  aspectRatio: "fail",
  resolution: "fail",
  duration: "fail",
  format: "fail",
  background: "fail",
  audio: "fail",
  watermark: "fail",
  callbackUrl: "fail",
  seed: "drop",
  quality: "drop",
  enhancePrompt: "drop",
  userId: "drop",
};

/** Values that need no field in an API that has none: they ask for what an API does anyway. */
function needsNoField(field: RequestField, value: unknown): boolean {
  return (
    (field === "count" && value === 1) ||
    (field === "background" && (value === "auto" || value === "opaque")) ||
    (field === "watermark" && value === false)
  );
}

/**
 * Settles the common fields of a request that the API has no field for, with the defaults of
 * the decision: content, dimensions, and what a client relies on fail; settings and hints drop.
 *
 * @param out The write.
 * @param request The request.
 * @param mapped The fields that the module writes.
 * @param target The body being written, which a fallback's `{ raw }` merges into.
 */
export function unmappedFields(
  out: Output,
  request: GenerationRequest,
  mapped: readonly RequestField[],
  target: Record<string, unknown>,
): void {
  for (const field of Object.keys(REQUEST_DEFAULTS) as RequestField[]) {
    const value = request[field];
    if (value === undefined || mapped.includes(field) || needsNoField(field, value)) continue;
    settle(out, field, value, REQUEST_DEFAULTS[field], target);
  }
}

/**
 * Settles one unmapped item whose place is a field of the object being written: `{ raw }` merges
 * vendor fields into it, and `{ replace }` isn't possible, since the API has no field for it.
 */
export function settle(
  out: Output,
  path: string,
  value: unknown,
  otherwise: "drop" | "fail",
  target: Record<string, unknown>,
  kind: "field" | "required" | "item" = "field",
): void {
  const outcome = out.unmapped(kind, path, value, otherwise);
  if ("raw" in outcome) {
    if (!isRecord(outcome.raw)) {
      throw invalid(`the fallback's raw value for ${path} must be an object of fields`, { path });
    }
    mergeInto(target, outcome.raw);
  } else if ("replace" in outcome) {
    out.replacement(() => out.unmapped(kind, path, outcome.replace, "fail"));
  }
}

/**
 * Writes a common field through `write`, which returns `false` for a value that the API has no
 * equivalent of; such a value goes to the fallback, whose replacement `write` tries once.
 *
 * @param out The write.
 * @param path The field's place in the form.
 * @param value The value.
 * @param otherwise Its default.
 * @param target The object being written, which `{ raw }` merges into.
 * @param write Writes a value, and reports whether it could.
 */
export function mapValue<T>(
  out: Output,
  path: string,
  value: T,
  otherwise: "drop" | "fail",
  target: Record<string, unknown>,
  write: (value: T) => boolean,
): void {
  if (write(value)) return;
  const outcome = out.unmapped("field", path, value, otherwise);
  if ("raw" in outcome) {
    if (!isRecord(outcome.raw)) {
      throw invalid(`the fallback's raw value for ${path} must be an object of fields`, { path });
    }
    mergeInto(target, outcome.raw);
  } else if ("replace" in outcome) {
    const replaced = outcome.replace as T;
    out.replacement(() => {
      if (!write(replaced)) out.unmapped("field", path, replaced, "fail");
    });
  }
}

/** A `required` item for a field that the API requires and the form lacks. */
export function required(out: Output, path: string, target: Record<string, unknown>): void {
  settle(out, path, undefined, "fail", target, "required");
}

/**
 * Merges the extensions of a form object that holds a list of one, such as Veo's `instances`:
 * the API's own list of one is merged into the item that the writer wrote, not put in its place.
 *
 * @param own The API's own extension fields, which lose the key.
 * @param key The list's key.
 * @param item The item that the writer wrote.
 * @returns The extension fields without the key.
 */
export function mergeListOfOne(
  own: Record<string, unknown> | undefined,
  key: string,
  item: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (own === undefined) return undefined;
  const list = own[key];
  if (!Array.isArray(list) || list.length !== 1 || !isRecord(list[0])) return own;
  mergeInto(item, list[0]);
  const rest: Record<string, unknown> = {};
  for (const name of Object.keys(own)) if (name !== key) define(rest, name, own[name]);
  return rest;
}

/**
 * Keeps the fields of one item of a vendor list that the reader doesn't map, as a list of one
 * under the list's key, which {@link mergeListOfOne} merges back.
 */
export function listOfOne(
  key: string,
  fields: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  return fields === undefined ? undefined : { [key]: [fields] };
}

// --- Statuses ---------------------------------------------------------------------------------

/**
 * The statuses of a vendor and the form's statuses they read as. The first vendor value of each
 * of the form's statuses is the one the writer writes; a reader keeps the others in the
 * extensions, so that they go back unchanged.
 */
export class Statuses {
  private readonly read = new Map<string, GenerationStatus>();
  private readonly canonical = new Map<GenerationStatus, string>();

  /** @param entries Vendor values and the statuses they read as, the canonical ones first. */
  constructor(entries: readonly (readonly [string, GenerationStatus])[]) {
    for (const [vendor, status] of entries) {
      this.read.set(vendor, status);
      if (!this.canonical.has(status)) this.canonical.set(status, vendor);
    }
  }

  /**
   * Reads a vendor's status.
   *
   * @returns The form's status, if the value is known, and whether to keep the vendor's value in
   *   the extensions: when it is unknown, or not the one the writer writes.
   */
  parse(value: unknown): { status?: GenerationStatus; keep: boolean } {
    if (typeof value !== "string") return { keep: value !== undefined };
    const status = this.read.get(value);
    if (status === undefined) return { keep: true };
    return { status, keep: this.canonical.get(status) !== value };
  }

  /**
   * The vendor value of a status: the one in the extensions when it reads as the status, so that
   * `status` wins over a stale extension, and the canonical one otherwise.
   *
   * @returns The value, or `undefined` for a status that the API can't express.
   */
  value(status: string, own?: unknown): string | undefined {
    if (typeof own === "string" && this.read.get(own) === status) return own;
    return this.canonical.get(status as GenerationStatus);
  }
}

// --- Times ------------------------------------------------------------------------------------

/** Seconds from an ISO 8601 time, or `undefined` for text that isn't one. */
export function fromIso(text: string): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(text)) {
    return undefined;
  }
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms / 1000 : undefined;
}

/** An ISO 8601 time in UTC, with milliseconds only when they aren't zero. */
export function toIso(seconds: number): string {
  const text = new Date(Math.round(seconds * 1000)).toISOString();
  return text.endsWith(".000Z") ? `${text.slice(0, -5)}Z` : text;
}

/** Seconds from Unix milliseconds. */
export function fromMillis(ms: number): number {
  return ms / 1000;
}

/** Unix milliseconds, rounded. */
export function toMillis(seconds: number): number {
  return Math.round(seconds * 1000);
}

/** Unix seconds, rounded. */
export function toSeconds(seconds: number): number {
  return Math.round(seconds);
}

const UTC8 = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(\.\d{1,3})?$/;

/** Seconds from a time such as `2026-08-06 10:01:35.452` in UTC+8, as Alibaba writes them. */
export function fromUtc8(text: string): number | undefined {
  const match = UTC8.exec(text);
  if (match === null) return undefined;
  const [, year, month, day, hour, minute, second, fraction] = match;
  const ms = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour) - 8,
    Number(minute),
    Number(second),
    fraction === undefined ? 0 : Math.round(Number(fraction) * 1000),
  );
  return Number.isFinite(ms) ? ms / 1000 : undefined;
}

/** A time in UTC+8 with milliseconds, such as `2026-08-06 10:01:35.452`. */
export function toUtc8(seconds: number): string {
  const text = new Date(Math.round(seconds * 1000) + 8 * 3600 * 1000).toISOString();
  return `${text.slice(0, 10)} ${text.slice(11, 23)}`;
}

// --- Sizes, tiers, and ratios -----------------------------------------------------------------

/** Dimensions from text such as `1024x1536`, with the vendor's separator. */
export function parseSize(
  text: string,
  separator: "x" | "*" | ":",
): { width: number; height: number } | undefined {
  const parts = text.split(separator);
  if (parts.length !== 2) return undefined;
  const [width, height] = parts.map((part) => (/^[1-9]\d*$/.test(part) ? Number(part) : NaN));
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)) return undefined;
  return { width: width as number, height: height as number };
}

/** Dimensions as text, with the vendor's separator. */
export function formatSize(width: number, height: number, separator: "x" | "*" | ":"): string {
  return `${width}${separator}${height}`;
}

/** A tier in the form's lowercase. */
export function readTier(text: string): string {
  return text.toLowerCase();
}

/** A tier in the vendor's case. */
export function writeTier(tier: string, style: "upper" | "lower"): string {
  return style === "upper" ? tier.toUpperCase() : tier.toLowerCase();
}

/** An aspect ratio of the form from a vendor's, whose word for the model's choice is `word`. */
export function readAspect(text: string, word: "auto" | "adaptive" = "auto"): string {
  return text === word ? "auto" : text;
}

/** A vendor's aspect ratio from the form's. */
export function writeAspect(ratio: string, word: "auto" | "adaptive" = "auto"): string {
  return ratio === "auto" ? word : ratio;
}

// --- Media ------------------------------------------------------------------------------------

/**
 * The media type that bytes show at their start: PNG, JPEG, GIF, or WebP, and
 * `application/octet-stream` otherwise.
 */
export function sniff(bytes: Uint8Array): string {
  const starts = (...values: number[]) => values.every((value, index) => bytes[index] === value);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (
    starts(0x52, 0x49, 0x46, 0x46) &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return "application/octet-stream";
}

/** Media from base64 without a prefix, whose type is given or shown by its bytes. */
export function fromRawBase64(text: string, mediaType?: string): Media | undefined {
  const data = fromBase64(text);
  if (data === undefined || data.byteLength === 0) return undefined;
  return { type: "data", data, mediaType: mediaType ?? sniff(data) };
}

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * Media from a string that holds a URL, a data URL, or, where the API takes it, base64 without a
 * prefix.
 *
 * @param text The string.
 * @param base64 Whether the API takes base64 without a prefix in the field.
 * @returns The media, or `undefined` for a string that is none of them.
 */
export function mediaOf(text: string, base64 = false): Media | undefined {
  if (text.startsWith("data:")) {
    const read = fromDataUrl(text);
    return read === undefined
      ? undefined
      : { type: "data", data: read.data, mediaType: read.mediaType };
  }
  if (SCHEME.test(text)) return { type: "url", url: text };
  return base64 ? fromRawBase64(text) : undefined;
}

/** A URL, or bytes as a data URL; `undefined` for other media. */
export function urlOrDataUrl(media: Media): string | undefined {
  if (media.type === "url") return media.url;
  if (media.type === "data") return toDataUrl(media.mediaType, media.data);
  return undefined;
}

/** A URL, or bytes as base64 without a prefix; `undefined` for other media. */
export function urlOrBase64(media: Media): string | undefined {
  if (media.type === "url") return media.url;
  if (media.type === "data") return media.data.toBase64();
  return undefined;
}

/** Bytes as base64 without a prefix; `undefined` for other media. */
export function base64Of(media: Media): string | undefined {
  return media.type === "data" ? media.data.toBase64() : undefined;
}

/** The id of a file that `vendor` stores; `undefined` for other media. */
export function fileOf(media: Media, vendor: string): string | undefined {
  return media.type === "file" && media.vendor === vendor ? media.id : undefined;
}

// --- Errors -----------------------------------------------------------------------------------

const BY_STATUS: Record<number, AiErrorType> = {
  400: "invalid_request",
  401: "authentication",
  402: "billing",
  403: "permission",
  404: "not_found",
  408: "timeout",
  413: "too_large",
  422: "invalid_request",
  429: "rate_limit",
  500: "server",
  502: "server",
  503: "overloaded",
  504: "timeout",
  529: "overloaded",
};

/** The type that an HTTP status gives an error, or `undefined`. */
export function typeOfStatus(status: number | undefined): AiErrorType | undefined {
  return status === undefined ? undefined : BY_STATUS[status];
}

const STATUS_OF: Record<AiErrorType, number> = {
  invalid_request: 400,
  authentication: 401,
  billing: 402,
  permission: 403,
  not_found: 404,
  too_large: 413,
  rate_limit: 429,
  overloaded: 503,
  server: 500,
  timeout: 504,
  content_filter: 400,
};

/** The HTTP status of an error's type, or its own status, or 500. */
export function statusOf(error: AiError): number {
  return error.type === undefined ? (error.status ?? 500) : STATUS_OF[error.type];
}

/**
 * Reads Google's error body, `{ error: { code, message, status, details } }`.
 *
 * @param api The API's id, under which fields that don't map are kept.
 */
export function readGoogleError(api: string, body: unknown, status?: number): AiError {
  const error: AiError = { message: typeof body === "string" ? body : "" };
  const source = new Fields(isRecord(body) ? body : {}, "body");
  const inner = source.record("error");
  if (inner !== undefined) {
    error.message = source.string("error", "message") ?? "";
    const code = source.string("error", "status");
    if (code !== undefined) error.code = code;
    const number = source.integer("error", "code");
    error.type = typeOfStatus(number ?? status);
  } else {
    error.type = typeOfStatus(status);
  }
  if (error.type === undefined) delete error.type;
  if (status !== undefined) error.status = status;
  extend(error, api, source.rest());
  return error;
}

const GOOGLE_STATUS: Record<AiErrorType, string> = {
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

/** Writes Google's error body. */
export function writeGoogleError(
  api: string,
  error: AiError,
): { status: number; body: Record<string, unknown> } {
  const status = statusOf(error);
  const body: Record<string, unknown> = {
    error: {
      code: status,
      message: error.message,
      status: error.code ?? (error.type === undefined ? "UNKNOWN" : GOOGLE_STATUS[error.type]),
    },
  };
  const own = error.extensions?.[api];
  if (own !== undefined) mergeInto(body, own);
  return { status, body };
}

/**
 * Checks that an answer is one that reads as a task: its status is below 400.
 *
 * @throws RackError `AI_INVALID`, naming the status, for an error answer, which `readError` reads.
 */
export function checkAnswer(http: AiHttpResponse, api: string): void {
  if (!Number.isSafeInteger(http.status) || http.status < 100) {
    throw invalid(`an answer of ${api} has no HTTP status`, { api });
  }
  if (http.status >= 400) {
    throw invalid(
      `an answer of ${api} with the status ${http.status} is an error, which readError reads, not a task`,
      { api, status: http.status },
    );
  }
}

/** The own extension fields of a form object for an API. */
export function own(
  extensions: Record<string, Record<string, unknown>> | undefined,
  api: string,
): Record<string, unknown> {
  return extensions?.[api] ?? {};
}

/** A copy of an object without some keys. */
export function without(
  object: Record<string, unknown> | undefined,
  ...keys: string[]
): Record<string, unknown> | undefined {
  if (object === undefined) return undefined;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(object)) if (!keys.includes(key)) define(result, key, object[key]);
  return Object.keys(result).length === 0 ? undefined : result;
}
