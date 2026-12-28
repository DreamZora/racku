/**
 * What the intermediate forms of `racku/ai` share: media, extensions, vendor items, the error form,
 * unmapped items and fallbacks, and the helpers that readers and writers use at the boundary.
 *
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#the-intermediate-forms
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#equivalents-and-fallbacks
 */
import * as v from "valibot";
import { RackError } from "../errors.ts";

/**
 * Fields of vendor APIs that a form has no common field for, by the id of the API, such as
 * `"openai.chat"`, each under the API's own name and in its own JSON shape.
 */
export type Extensions = Record<string, Record<string, unknown>>;

/** An item of a list that a form has no type for, kept whole as the vendor's JSON. */
export interface VendorItem {
  type: "vendor";
  /** The id of the API whose item it is. */
  api: string;
  /** The vendor's JSON. */
  value: unknown;
}

/**
 * Media in a form: a URL that the vendor fetches, the bytes themselves, a file that a vendor
 * stores, or a document given as text.
 */
export type Media =
  | { type: "url"; url: string; mediaType?: string }
  | { type: "data"; data: Uint8Array; mediaType: string }
  | { type: "file"; id: string; vendor: string }
  | { type: "text"; text: string; mediaType?: string };

/**
 * The kinds of errors that the error form distinguishes. `content_filter` is a vendor's moderation
 * refusing the input or the output.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#errors
 */
export type AiErrorType =
  | "invalid_request"
  | "authentication"
  | "billing"
  | "permission"
  | "not_found"
  | "too_large"
  | "rate_limit"
  | "overloaded"
  | "server"
  | "timeout"
  | "content_filter";

/** Every {@link AiErrorType}. */
export const AI_ERROR_TYPES: readonly AiErrorType[] = [
  "invalid_request",
  "authentication",
  "billing",
  "permission",
  "not_found",
  "too_large",
  "rate_limit",
  "overloaded",
  "server",
  "timeout",
  "content_filter",
];

/** The error form, common to every form of `racku/ai`. */
export interface AiError {
  message: string;
  type?: AiErrorType;
  /** The vendor's code, such as `context_length_exceeded`. */
  code?: string;
  /** The parameter that the vendor names, if any. */
  param?: string;
  /** The HTTP status of the vendor's answer. */
  status?: number;
  extensions?: Extensions;
}

/** Something a writer met that the API it writes has no equivalent for. */
export interface Unmapped {
  /** The API being written. */
  api: string;
  /**
   * `item`: an item of a list; `field`: a common field or its value; `extension`: an extension
   * field of another API; `required`: a field that the API requires and the form lacks.
   */
  kind: "item" | "field" | "extension" | "required";
  /** Its place in the form, such as `messages[2].content[0]`. */
  path: string;
  /** The item, the field's value, or the extension field's value; `undefined` for `required`. */
  value: unknown;
  /** What happens when the fallback returns `undefined`, or when there is no fallback. */
  otherwise: "drop" | "fail";
}

/**
 * What a fallback answers: `undefined` for the item's default, `"drop"` to leave it out,
 * `{ replace }` for a value of the form that takes its place, or `{ raw }` for vendor JSON that
 * takes its place as it is.
 */
export type FallbackAnswer = undefined | "drop" | { replace: unknown } | { raw: unknown };

/**
 * A caller's fallback, which a writer calls synchronously for each unmapped item, in the order of
 * its output. A thrown exception ends the write and reaches the caller as it is.
 */
export type Fallback = (item: Unmapped) => FallbackAnswer;

/** Options that every writer takes. */
export interface WriteOptions {
  /** Called for each item without an equivalent; without it, each item's default applies. */
  fallback?: Fallback;
}

/** The depth to which readers keep vendor values inside the forms. */
export const KEPT_DEPTH = 64;
/** The most failed items that `AI_UNMAPPED` lists. */
const LISTED_FAILURES = 100;

/**
 * An `AI_INVALID` error.
 *
 * @param message What doesn't fit.
 * @param data Details, such as the path.
 * @returns The error, to throw.
 */
export function invalid(message: string, data?: Record<string, unknown>): RackError {
  return new RackError("AI_INVALID", message, data);
}

/**
 * An `AI_LIMIT` error.
 *
 * @param message Which bound the input exceeded.
 * @param data The bound and its value.
 * @returns The error, to throw.
 */
export function limit(message: string, data: Record<string, unknown>): RackError {
  return new RackError("AI_LIMIT", message, data);
}

// --- Options in their ranges ------------------------------------------------------------------

/**
 * The longest delay that a timer waits, 2^31 − 1 ms, about 24.8 days, and so the bound of every
 * timeout of `racku/ai`. It is the rack's `LONGEST_TIMER` of `src/timers.ts`, which a test holds
 * it to: `src/ai/` imports nothing else of the rack runtime than its decision allows.
 *
 * @decision .agents/decisions/261210_222347-long-timeouts.md#timeouts-and-limits-of-rackuai
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#what-rackuai-is
 */
export const LONGEST_TIMER = 2 ** 31 - 1;

/**
 * How a message names a value out of its range: a number by its text, since JSON writes `NaN`
 * and `Infinity` as `null` once a report or a run's state holds the error, and any other value by
 * its type.
 */
function described(value: unknown): string {
  if (typeof value === "number") return String(value);
  const type = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
  return `${/^[aeiou]/.test(type) ? "an" : "a"} ${type}`;
}

/** The error of an option out of its range; `owner`, such as `{ tool: "add" }`, is its owner. */
function outOfRange(
  name: string,
  value: unknown,
  range: string,
  owner?: Record<string, string>,
): RackError {
  let what = name;
  if (owner !== undefined) {
    const of = Object.entries(owner).map(([kind, id]) => ` of the ${kind} ${id}`);
    what = `the ${name}${of.join("")}`;
  }
  return invalid(`${what} is ${range}, not ${described(value)}`, { ...owner, [name]: value });
}

/**
 * Checks a timeout of `racku/ai`: a number of milliseconds from 1 to {@link LONGEST_TIMER},
 * 2 147 483 647, the longest delay that a timer waits.
 *
 * @param name The option's name, which the message names and `data` holds the value under.
 * @param value The option as given.
 * @param fallback The default, for a value left out, `undefined`, or `null`.
 * @param owner What the option belongs to, such as `{ tool: "add" }`, for the message and `data`.
 * @returns The timeout.
 * @throws RackError `AI_INVALID` for any other value, `NaN`, `Infinity`, and a string included.
 *   Its message names the option, its range, and the value, a number by its text and any other
 *   value by its type, and its `data` holds the value.
 * @decision .agents/decisions/261210_222347-long-timeouts.md#timeouts-and-limits-of-rackuai
 */
export function checkTimeout(
  name: string,
  value: unknown,
  fallback: number,
  owner?: Record<string, string>,
): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "number" && value >= 1 && value <= LONGEST_TIMER) return value;
  throw outOfRange(name, value, `a number of milliseconds from 1 to ${LONGEST_TIMER}`, owner);
}

/**
 * Checks a count of `racku/ai`: a whole number, a safe integer, of at least `least`.
 *
 * @param name The option's name, which the message names and `data` holds the value under.
 * @param value The option as given.
 * @param fallback The default, for a value left out, `undefined`, or `null`.
 * @param least The least value: 0, or 1.
 * @returns The count.
 * @throws RackError `AI_INVALID` for any other value, as {@link checkTimeout} describes.
 * @decision .agents/decisions/261210_222347-long-timeouts.md#timeouts-and-limits-of-rackuai
 */
export function checkCount(name: string, value: unknown, fallback: number, least: 0 | 1): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= least) return value;
  throw outOfRange(name, value, `a whole number of at least ${least}`);
}

/**
 * Checks delays of `racku/ai`, such as the limit `retries`: an array of numbers of milliseconds
 * from 0 to {@link LONGEST_TIMER}.
 *
 * @param name The option's name, which the message names and `data` holds the value under.
 * @param value The option as given.
 * @param fallback The default, for a value left out, `undefined`, or `null`.
 * @returns A frozen copy of the delays, which a later change to `value` doesn't reach.
 * @throws RackError `AI_INVALID` for a value that isn't an array, or one that holds another
 *   delay, as {@link checkTimeout} describes; the message names the first such delay.
 * @decision .agents/decisions/261210_222347-long-timeouts.md#timeouts-and-limits-of-rackuai
 */
export function checkDelays(
  name: string,
  value: unknown,
  fallback: readonly number[],
): readonly number[] {
  if (value === undefined || value === null) return fallback;
  const range = `an array of numbers of milliseconds from 0 to ${LONGEST_TIMER}`;
  if (!Array.isArray(value)) throw outOfRange(name, value, range);
  const delays: number[] = [];
  for (const delay of value as unknown[]) {
    if (!(typeof delay === "number" && delay >= 0 && delay <= LONGEST_TIMER)) {
      throw invalid(`${name} is ${range}, not one that holds ${described(delay)}`, {
        [name]: value,
      });
    }
    delays.push(delay);
  }
  return Object.freeze(delays);
}

/**
 * Wraps the error form of a vendor's answer in a `RackError` with the code `AI_VENDOR`, which a
 * provider of a connector throws so that its caller can write the error in any vendor's format.
 *
 * @param error The error, as `readError()` gives it.
 * @returns The `RackError`, whose `data` is `{ error }`.
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#the-chat-connector
 */
export function aiError(error: AiError): RackError {
  return new RackError("AI_VENDOR", error.message, { error });
}

// --- Plain data -----------------------------------------------------------------------------

/** Reports whether a value is a plain object: created by `{}`, `Object.create(null)`, or JSON. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * A lookup table without a prototype, so that a vendor's value such as `"constructor"` or
 * `"__proto__"` finds nothing in it, instead of a property of `Object.prototype`.
 *
 * @param entries The table's keys and values.
 * @returns A frozen copy without a prototype.
 */
export function table<T>(entries: Record<string, T>): Readonly<Record<string, T>> {
  const result = Object.create(null) as Record<string, T>;
  for (const key of Object.keys(entries)) define(result, key, entries[key]);
  return Object.freeze(result);
}

/** Defines a key as an own property, so that `__proto__` can't change a prototype. */
export function define(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * Merges vendor fields into an object that a writer produces: objects merge key by key,
 * recursively, into copies, and every other value replaces what was there. Neither input changes.
 *
 * @param target The object being written; it gets the merged keys.
 * @param source The fields to merge, such as an API's extensions or a fallback's `{ raw }`.
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#the-intermediate-forms
 */
export function mergeInto(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const key of Object.keys(source)) {
    const value = source[key];
    if (value === undefined) continue;
    const current = Object.hasOwn(target, key) ? target[key] : undefined;
    if (isRecord(current) && isRecord(value)) {
      const copy: Record<string, unknown> = {};
      for (const inner of Object.keys(current)) define(copy, inner, current[inner]);
      mergeInto(copy, value);
      define(target, key, copy);
    } else {
      define(target, key, value);
    }
  }
}

/**
 * Checks that a vendor value that a reader keeps is JSON, at most {@link KEPT_DEPTH} levels deep.
 * `undefined` in an object counts as an absent key.
 *
 * @param value The value.
 * @param path Its place, for the error.
 * @returns The value, unchanged.
 * @throws RackError `AI_INVALID` for a value that isn't JSON, `AI_LIMIT` for one nested deeper.
 */
export function keep<T>(value: T, path: string): T {
  checkJson(value, path, 0);
  return value;
}

function checkJson(value: unknown, path: string, depth: number): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw invalid(`${path} is a number that JSON can't hold`, { path });
    return;
  }
  if (typeof value !== "object") throw invalid(`${path} isn't a JSON value`, { path });
  if (depth >= KEPT_DEPTH) {
    throw limit(`${path} is nested more than ${KEPT_DEPTH} levels deep`, {
      limit: "depth",
      value: KEPT_DEPTH,
      path,
    });
  }
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) checkJson(item, `${path}[${index}]`, depth + 1);
    return;
  }
  if (!isRecord(value)) throw invalid(`${path} isn't a JSON value`, { path });
  for (const key of Object.keys(value)) {
    const item = value[key];
    if (item !== undefined) checkJson(item, `${path}.${key}`, depth + 1);
  }
}

/**
 * The fields of a vendor object that a reader doesn't map, without those whose value is
 * `undefined`, checked as JSON.
 *
 * @param object The vendor object.
 * @param mapped The names of the fields that the reader maps.
 * @param path The object's place, for errors.
 * @returns The other fields, or `undefined` when there are none.
 */
export function rest(
  object: Record<string, unknown>,
  mapped: readonly string[],
  path: string,
): Record<string, unknown> | undefined {
  let result: Record<string, unknown> | undefined;
  for (const key of Object.keys(object)) {
    if (mapped.includes(key)) continue;
    const value = object[key];
    if (value === undefined) continue;
    result ??= {};
    define(result, key, keep(value, `${path}.${key}`));
  }
  return result;
}

/**
 * Adds fields to a form object's extensions under an API's id, creating them as needed.
 *
 * @param target The form object.
 * @param api The API's id.
 * @param fields The fields; nothing happens when they are `undefined` or empty.
 */
export function extend(
  target: { extensions?: Extensions },
  api: string,
  fields: Record<string, unknown> | undefined,
): void {
  if (fields === undefined || Object.keys(fields).length === 0) return;
  target.extensions ??= {};
  const own = target.extensions[api] ?? {};
  mergeInto(own, fields);
  target.extensions[api] = own;
}

/** The vendor of an API, the part of its id before the first dot. */
export function vendorOf(api: string): string {
  const dot = api.indexOf(".");
  return dot === -1 ? api : api.slice(0, dot);
}

/**
 * Decodes base64 into bytes.
 *
 * @param text The base64 text.
 * @returns The bytes, or `undefined` when the text isn't base64.
 */
export function fromBase64(text: string): Uint8Array | undefined {
  try {
    return Uint8Array.fromBase64(text);
  } catch {
    // Text that isn't base64 is a value the reader can't map, which it keeps as it is.
    return undefined;
  }
}

/**
 * Encodes bytes as base64.
 *
 * @param bytes The bytes.
 * @returns The base64 text.
 */
export function toBase64(bytes: Uint8Array): string {
  return bytes.toBase64();
}

/**
 * Reads a `data:` URL.
 *
 * @param url The URL.
 * @returns Its media type and bytes, or `undefined` when it isn't a data URL that can be read.
 */
export function fromDataUrl(url: string): { mediaType: string; data: Uint8Array } | undefined {
  if (!url.startsWith("data:")) return undefined;
  const comma = url.indexOf(",");
  if (comma === -1) return undefined;
  const head = url.slice(5, comma);
  const body = url.slice(comma + 1);
  const base64 = head.endsWith(";base64");
  const mediaType = (base64 ? head.slice(0, -7) : head) || "text/plain;charset=US-ASCII";
  if (base64) {
    const data = fromBase64(body);
    return data === undefined ? undefined : { mediaType, data };
  }
  try {
    return { mediaType, data: new TextEncoder().encode(decodeURIComponent(body)) };
  } catch {
    // Malformed percent-encoding is a value the reader can't map.
    return undefined;
  }
}

/**
 * Writes bytes as a base64 `data:` URL.
 *
 * @param mediaType The media type.
 * @param data The bytes.
 * @returns The URL.
 */
export function toDataUrl(mediaType: string, data: Uint8Array): string {
  return `data:${mediaType};base64,${data.toBase64()}`;
}

// --- Schemas ----------------------------------------------------------------------------------

/** A JSON value; `undefined` in an object counts as an absent key. */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

function isJson(value: unknown): boolean {
  try {
    checkJson(value, "value", 0);
    return true;
  } catch {
    // The schema reports the failure as its issue.
    return false;
  }
}

/** The schema of a text, such as a model, a prompt, a status, or an id. */
export const TextSchema = v.string();

/** The schema of a JSON value. */
export const JsonSchema: v.GenericSchema<unknown> = v.custom<unknown>(
  isJson,
  `Expected a JSON value, at most ${KEPT_DEPTH} levels deep`,
);

/** The schema of a JSON object. */
export const JsonObjectSchema: v.GenericSchema<Record<string, unknown>> = v.custom<
  Record<string, unknown>
>((value) => isRecord(value) && isJson(value), "Expected a JSON object");

/** The schema of {@link Extensions}. */
export const ExtensionsSchema = v.record(v.string(), JsonObjectSchema);

/** The schema of a {@link VendorItem}. */
export const VendorItemSchema = v.object({
  type: v.literal("vendor"),
  api: v.string(),
  value: JsonSchema,
});

/** The schema of {@link Media}. */
export const MediaSchema = v.variant("type", [
  v.object({ type: v.literal("url"), url: v.string(), mediaType: v.optional(v.string()) }),
  v.object({ type: v.literal("data"), data: v.instance(Uint8Array), mediaType: v.string() }),
  v.object({ type: v.literal("file"), id: v.string(), vendor: v.string() }),
  v.object({ type: v.literal("text"), text: v.string(), mediaType: v.optional(v.string()) }),
]);

/** The schema of an {@link AiError}. */
export const AiErrorSchema = v.object({
  message: v.string(),
  type: v.optional(v.picklist(AI_ERROR_TYPES)),
  code: v.optional(v.string()),
  param: v.optional(v.string()),
  status: v.optional(v.number()),
  extensions: v.optional(ExtensionsSchema),
});

/**
 * Values that a later version of a form may hold in an item of a type that this version doesn't
 * know: JSON values and bytes.
 */
function isFormValue(value: unknown, depth: number): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (value instanceof Uint8Array) return true;
  if (typeof value !== "object" || depth >= 100) return false;
  if (Array.isArray(value)) return value.every((item) => isFormValue(item, depth + 1));
  if (!isRecord(value)) return false;
  return Object.values(value).every((item) => item === undefined || isFormValue(item, depth + 1));
}

/**
 * The schema of an item whose `type` is none of `known`: a later version of the form may add
 * types, which older readers accept and writers treat as items without an equivalent.
 *
 * @param known The types that the list knows.
 * @returns The schema.
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#changing-the-forms
 */
export function unknownTyped(known: readonly string[]): v.GenericSchema<{ type: string }> {
  const types = new Set(known);
  return v.custom<{ type: string }>(
    (value) =>
      isRecord(value) &&
      typeof value.type === "string" &&
      !types.has(value.type) &&
      isFormValue(value, 0),
    "Expected an item of a known type, or one whose type isn't known",
  );
}

/**
 * Validates a value against a form's schema.
 *
 * @param schema The schema.
 * @param value The value.
 * @param what The form's name, for the error.
 * @returns The value.
 * @throws RackError `AI_INVALID`, with the schema's issues.
 */
export function check<T>(schema: v.GenericSchema<unknown, T>, value: unknown, what: string): T {
  const result = v.safeParse(schema, value);
  if (result.success) return value as T;
  const issues = result.issues.slice(0, 10).map((issue) => ({
    path: v.getDotPath(issue) ?? "",
    message: issue.message,
  }));
  const first = issues[0];
  throw invalid(
    `${what} doesn't fit its form${first ? `: ${first.path ? `${first.path}: ` : ""}${first.message}` : ""}`,
    { issues },
  );
}

// --- Writing ----------------------------------------------------------------------------------

/** What a writer does with an unmapped item, once the fallback has answered. */
export type Outcome = { drop: true } | { replace: unknown } | { raw: unknown };

/** One item that failed a write. */
interface Failure {
  kind: Unmapped["kind"];
  path: string;
}

/**
 * The state of one write: it asks the fallback about unmapped items and collects the ones that
 * fail, to throw them together.
 *
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#equivalents-and-fallbacks
 */
export class Output {
  private readonly failures: Failure[] = [];
  private failed = 0;
  private replacing = 0;
  /** What a fallback gave in place of another item, while it is written, and that one's path. */
  private replaced: { item: object; path: string } | undefined;

  /**
   * @param api The API being written.
   * @param options The writer's options.
   */
  constructor(
    readonly api: string,
    private readonly options: WriteOptions = {},
  ) {}

  /**
   * Settles an unmapped item: asks the fallback, unless the item belongs to a replacement, and
   * applies the answer or the item's default.
   *
   * @param kind The item's kind.
   * @param path Its place in the form.
   * @param value The item or the value.
   * @param otherwise The item's default.
   * @returns What to do with it; a failure is recorded, and the item is left out.
   */
  unmapped(
    kind: Unmapped["kind"],
    path: string,
    value: unknown,
    otherwise: "drop" | "fail",
  ): Outcome {
    let answer: unknown;
    const fallback = this.options.fallback;
    if (fallback !== undefined && this.replacing === 0) {
      answer = fallback({ api: this.api, kind, path, value, otherwise });
      if (
        typeof answer === "object" &&
        answer !== null &&
        typeof (answer as { then?: unknown }).then === "function"
      ) {
        throw invalid(`the fallback answered ${path} with a promise; fallbacks are synchronous`, {
          path,
        });
      }
    }
    if (this.replaced !== undefined && value === this.replaced.item) {
      // A replacement without an equivalent fails, whatever its default is.
      this.fail(kind, this.replaced.path);
      return { drop: true };
    }
    if (answer === undefined) answer = otherwise;
    if (answer === "drop") return { drop: true };
    if (answer === "fail") {
      this.fail(kind, path);
      return { drop: true };
    }
    if (isRecord(answer) && Object.keys(answer).length === 1) {
      if ("replace" in answer) return { replace: answer.replace };
      if ("raw" in answer) return { raw: keep(answer.raw, `the fallback's raw value for ${path}`) };
    }
    throw invalid(
      `the fallback's answer for ${path} isn't undefined, "drop", { replace }, or { raw }`,
      { path },
    );
  }

  /**
   * Records an item that fails, without asking the fallback, which has answered for it already.
   *
   * @param kind The item's kind.
   * @param path Its place in the form.
   */
  fail(kind: Unmapped["kind"], path: string): void {
    this.failed++;
    if (this.failures.length < LISTED_FAILURES) this.failures.push({ kind, path });
  }

  /**
   * Writes a replacement: what it holds without an equivalent gets its default, and the fallback
   * isn't asked again, so that it can't loop.
   *
   * @param write The writer of the replacement.
   * @param replaced The replacement, where it is an item, which fails if it has no equivalent
   *   itself, and the place of what it replaces, by which the error names it.
   * @returns What it returns.
   */
  replacement<T>(write: () => T, replaced?: { item: object; path: string }): T {
    const outer = this.replaced;
    this.replacing++;
    this.replaced = replaced;
    try {
      return write();
    } finally {
      this.replacing--;
      this.replaced = outer;
    }
  }

  /**
   * Writes the extensions of a form object: the API's own fields merged into the vendor object,
   * and those of other APIs, through the fallback.
   *
   * @param extensions The form object's extensions.
   * @param path The form object's place.
   * @param target The vendor object being written.
   * @param options `fail`, the fields of other APIs that fail by default, by API; `siblings`,
   *   APIs whose fields of the same name count as the API's own, with the names they share;
   *   `foreign`, whether to leave the API's own fields out, since the form object is no object of
   *   its own in what the API takes, or since they are written already; then no field of another
   *   API counts as one of them.
   */
  extensions(
    extensions: Extensions | undefined,
    path: string,
    target: Record<string, unknown>,
    options: {
      fail?: Readonly<Record<string, (key: string, value: unknown) => boolean>>;
      siblings?: Readonly<Record<string, readonly string[]>>;
      foreign?: boolean;
    } = {},
  ): void {
    if (extensions === undefined) return;
    for (const api of Object.keys(extensions)) {
      if (api === this.api) continue;
      const fields = extensions[api] ?? {};
      const shared = options.foreign === true ? [] : (options.siblings?.[api] ?? []);
      for (const key of Object.keys(fields)) {
        const value = fields[key];
        if (value === undefined) continue;
        if (shared.includes(key) && !Object.hasOwn(extensions[this.api] ?? {}, key)) {
          mergeInto(target, { [key]: value });
          continue;
        }
        // A field that is null isn't set, so leaving it out changes nothing.
        // @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#fields-that-set-nothing
        const fails = value !== null && (options.fail?.[api]?.(key, value) ?? false);
        const outcome = this.unmapped(
          "extension",
          `${path}${path ? "." : ""}extensions["${api}"].${key}`,
          value,
          fails ? "fail" : "drop",
        );
        if ("raw" in outcome) {
          if (!isRecord(outcome.raw)) {
            throw invalid(`the fallback's raw value for an extension must be an object of fields`, {
              path,
            });
          }
          mergeInto(target, outcome.raw);
        } else if ("replace" in outcome) {
          throw invalid(`an extension field can't be replaced by a value of the form`, { path });
        }
      }
    }
    const own = options.foreign === true ? undefined : extensions[this.api];
    if (own !== undefined) mergeInto(target, own);
  }

  /**
   * Throws the failures collected so far, as one `AI_UNMAPPED` error.
   *
   * @throws RackError `AI_UNMAPPED`, listing up to 100 items and the number of the others.
   */
  finish(): void {
    if (this.failed === 0) return;
    const shown = this.failures
      .slice(0, 3)
      .map((failure) => failure.path)
      .join(", ");
    const more = this.failed > 3 ? `, and ${this.failed - 3} more` : "";
    const error = new RackError(
      "AI_UNMAPPED",
      `${this.api} has no equivalent for ${shown}${more}`,
      {
        api: this.api,
        items: [...this.failures],
        ...(this.failed > this.failures.length ? { more: this.failed - this.failures.length } : {}),
      },
    );
    this.failures.length = 0;
    this.failed = 0;
    throw error;
  }
}

/**
 * Settles one unmapped item whose place is a field of the object being written, and applies the
 * fallback's answer: `{ raw }` is an object of vendor fields, which merges into that object, and
 * `{ replace }` another value of the field, which `write` writes.
 *
 * @param out The write.
 * @param path The field's place in the form.
 * @param value Its value; `undefined` for a required field.
 * @param otherwise Its default.
 * @param target The object being written.
 * @param kind The item's kind.
 * @param write Writes another value of the field, and reports whether the API has an equivalent for
 *   it. Without it the API has none for any value, so that a replacement fails.
 * @throws RackError `AI_INVALID` for a raw value that isn't an object.
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#equivalents-and-fallbacks
 */
export function settle(
  out: Output,
  path: string,
  value: unknown,
  otherwise: "drop" | "fail",
  target: Record<string, unknown>,
  kind: "field" | "required" | "item" = "field",
  write: (value: unknown) => boolean = () => false,
): void {
  const outcome = out.unmapped(kind, path, value, otherwise);
  if ("raw" in outcome) {
    if (!isRecord(outcome.raw)) {
      throw invalid(`the fallback's raw value for ${path} must be an object of fields`, { path });
    }
    mergeInto(target, outcome.raw);
  } else if ("replace" in outcome) {
    out.replacement(() => {
      if (!write(outcome.replace)) out.fail(kind, path);
    });
  }
}

/**
 * Writes the value that a fallback gives for a field which the API takes as it is.
 *
 * @param target The object being written.
 * @param key The field's name there.
 * @param type The type of its value.
 * @returns Writes a value, as {@link settle} takes it. It throws `AI_INVALID` for one of another
 *   type, which doesn't fit the form.
 */
export function puts(
  target: Record<string, unknown>,
  key: string,
  type: "string" | "number",
): (value: unknown) => boolean {
  return (value) => {
    if (typeof value !== type)
      throw invalid(`the fallback's replacement for ${key} isn't a ${type}`, { key });
    target[key] = value;
    return true;
  };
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
 * @param schema The schema that a replacement must fit; without it, `write` takes any value.
 * @throws RackError `AI_INVALID` for a replacement that doesn't fit the schema.
 */
export function mapValue<T>(
  out: Output,
  path: string,
  value: T,
  otherwise: "drop" | "fail",
  target: Record<string, unknown>,
  write: (value: T) => boolean,
  schema?: v.GenericSchema<unknown, T>,
): void {
  if (write(value)) return;
  settle(out, path, value, otherwise, target, "field", (replacement) =>
    write(
      schema === undefined
        ? (replacement as T)
        : check(schema, replacement, `the fallback's replacement for ${path}`),
    ),
  );
}

/**
 * A `required` item for a field that the API requires and the form lacks.
 *
 * @param out The write.
 * @param path The field's place in the form.
 * @param target The object being written, which `{ raw }` merges into.
 * @param write Writes the value that a fallback gives, as {@link settle} describes.
 */
export function required(
  out: Output,
  path: string,
  target: Record<string, unknown>,
  write?: (value: unknown) => boolean,
): void {
  settle(out, path, undefined, "fail", target, "required", write);
}

/**
 * The value of a field without which a writer can't go on: the form's, where the API takes it, and
 * otherwise the one that a fallback gives in its place, so that the same code writes either. A
 * field that the form lacks is a `required` item.
 *
 * @param out The write.
 * @param path The field's place in the form.
 * @param value The form's value.
 * @param target The object being written, which `{ raw }` merges into.
 * @param schema The schema that a replacement must fit.
 * @param takes Whether the API takes a value; without it, the API takes every one.
 * @param otherwise The field's default.
 * @returns The value, or `undefined` when neither gives one.
 * @throws RackError `AI_INVALID` for a replacement that doesn't fit the schema.
 */
export function settled<T>(
  out: Output,
  path: string,
  value: T | undefined,
  target: Record<string, unknown>,
  schema: v.GenericSchema<unknown, T>,
  takes: (value: T) => boolean = () => true,
  otherwise: "drop" | "fail" = "fail",
): T | undefined {
  if (value !== undefined && takes(value)) return value;
  let given: T | undefined;
  const kind = value === undefined ? "required" : "field";
  settle(out, path, value, otherwise, target, kind, (replacement) => {
    const fitting = check(schema, replacement, `the fallback's replacement for ${path}`);
    if (!takes(fitting)) return false;
    given = fitting;
    return true;
  });
  return given;
}

/**
 * Settles an unmapped item of a list, and applies the fallback's answer: `{ raw }` is the vendor's
 * item, and `{ replace }` an item of the form, which must fit `schema`, and which `rewrite` writes
 * without asking the fallback again.
 *
 * @param out The write.
 * @param path The item's place in the form.
 * @param item The item.
 * @param otherwise Its default.
 * @param schema The schema of a replacement.
 * @param rewrite Writes a replacement.
 * @param raw Writes the vendor's item; without it, the item itself is returned.
 * @returns What the two writers return, or `undefined` for an item that is left out.
 * @throws RackError `AI_INVALID` for a replacement that doesn't fit the form.
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#equivalents-and-fallbacks
 */
export function settleItem<T extends object>(
  out: Output,
  path: string,
  item: unknown,
  otherwise: "drop" | "fail",
  schema: v.GenericSchema<unknown, T>,
  rewrite: (replacement: T) => unknown,
): unknown;
export function settleItem<T extends object, R>(
  out: Output,
  path: string,
  item: unknown,
  otherwise: "drop" | "fail",
  schema: v.GenericSchema<unknown, T>,
  rewrite: (replacement: T) => R,
  raw: (value: unknown) => R,
): R | undefined;
export function settleItem<T extends object>(
  out: Output,
  path: string,
  item: unknown,
  otherwise: "drop" | "fail",
  schema: v.GenericSchema<unknown, T>,
  rewrite: (replacement: T) => unknown,
  raw: (value: unknown) => unknown = (value) => value,
): unknown {
  const outcome = out.unmapped("item", path, item, otherwise);
  if ("raw" in outcome) return raw(outcome.raw);
  if ("replace" in outcome) {
    const replacement = check(schema, outcome.replace, `the fallback's replacement for ${path}`);
    return out.replacement(() => rewrite(replacement), { item: replacement, path });
  }
  return undefined;
}

/**
 * Returns a copy of a form without its extension fields, except those that `keep` accepts.
 *
 * A gateway applies it to a request from a client it doesn't trust before writing it to the same
 * API, since a writer passes that API's own extension fields on unchanged.
 *
 * @param form A value of any form.
 * @param keepField Returns `true` for an extension field to keep, given the API's id, the field's
 *   name, and the path of the form object that holds it; without it, every field goes.
 * @returns The copy; the form itself doesn't change.
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#trust
 */
export function dropExtensions<T>(
  form: T,
  keepField?: (api: string, key: string, path: string) => boolean,
): T {
  return strip(form, "", keepField, 0) as T;
}

function strip(
  value: unknown,
  path: string,
  keepField: ((api: string, key: string, path: string) => boolean) | undefined,
  depth: number,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item, index) => strip(item, `${path}[${index}]`, keepField, depth + 1));
  }
  if (!isRecord(value) || depth > 100) return value;
  // A vendor item's value is the vendor's own JSON, whose keys may be called anything.
  if (value.type === "vendor" && typeof value.api === "string") return value;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const item = value[key];
    if (key === "extensions" && isRecord(item)) {
      const kept: Extensions = {};
      for (const api of Object.keys(item)) {
        const fields = item[api];
        if (!isRecord(fields)) continue;
        for (const name of Object.keys(fields)) {
          if (keepField?.(api, name, path) === true) {
            const own = kept[api] ?? {};
            define(own, name, fields[name]);
            kept[api] = own;
          }
        }
      }
      if (Object.keys(kept).length > 0) define(result, key, kept);
      continue;
    }
    define(result, key, strip(item, path ? `${path}.${key}` : key, keepField, depth + 1));
  }
  return result;
}
