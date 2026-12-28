/**
 * What the modules of the generation APIs share: reading vendor objects field by field at any
 * depth, keeping what they don't map in the shape it came in, writing nested fields, the defaults
 * of what has no equivalent and what a fallback gives for it, statuses, times, sizes, tiers,
 * media, and error bodies.
 *
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#equivalents-and-fallbacks
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-mappings
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#what-fails-without-a-fallback
 */
import type * as v from "valibot";
import {
  type AiError,
  AiErrorSchema,
  type AiErrorType,
  check,
  define,
  type Extensions,
  extend,
  fromBase64,
  fromDataUrl,
  invalid,
  isRecord,
  keep,
  type Media,
  mapValue,
  mergeInto,
  type Output,
  settle,
  settled,
  settleItem,
  TextSchema,
  toDataUrl,
  type VendorItem,
} from "../common.ts";
import type { AiHttpRequest, AiHttpResponse } from "../http.ts";
import {
  type GenerationInput,
  GenerationInputItemSchema,
  type GenerationOutput,
  GenerationOutputItemSchema,
  type GenerationRequest,
  GenerationRequestSchema,
  type GenerationStatus,
  type GenerationTask,
  type GenerationWriteOptions,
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

/** The value at a path of keys, or `undefined`. */
export function at(value: unknown, keys: readonly string[]): unknown {
  let node = value;
  for (const key of keys) {
    if (!isRecord(node) || !Object.hasOwn(node, key)) return undefined;
    node = node[key];
  }
  return node;
}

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
    return at(this.object, keys);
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
 * The object at a path of keys, creating the objects on the way as own properties, or copying
 * those that are there, which may be ones of the form, such as a vendor item's.
 */
function inner(target: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  let node = target;
  for (const key of keys) {
    const held = Object.hasOwn(node, key) ? node[key] : undefined;
    const next: Record<string, unknown> = isRecord(held) ? { ...held } : {};
    define(node, key, next);
    node = next;
  }
  return node;
}

/**
 * Sets a value at a path of keys, creating or copying the objects on the way.
 *
 * @param target The object being written.
 * @param keys The path.
 * @param value The value; nothing happens for `undefined`.
 */
export function put(target: Record<string, unknown>, keys: string[], value: unknown): void {
  const key = keys.at(-1);
  if (value !== undefined && key !== undefined)
    define(inner(target, keys.slice(0, -1)), key, value);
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
 * @param target The object that a fallback's `{ raw }` merges into.
 * @param fits Whether a value needs no field in this request, such as an edit of a video that
 *   the request holds, beside those that need none in any.
 */
export function unmappedFields(
  out: Output,
  request: GenerationRequest,
  mapped: readonly RequestField[],
  target: Record<string, unknown>,
  fits: (field: RequestField, value: unknown) => boolean = () => false,
): void {
  for (const field of Object.keys(REQUEST_DEFAULTS) as RequestField[]) {
    const value = request[field];
    if (value === undefined || mapped.includes(field)) continue;
    const expressed = (given: unknown) => needsNoField(field, given) || fits(field, given);
    if (expressed(value)) continue;
    settle(out, field, value, REQUEST_DEFAULTS[field], target, "field", (given) => {
      const what = `the fallback's replacement for ${field}`;
      return expressed(check(GenerationRequestSchema, { ...request, [field]: given }, what)[field]);
    });
  }
}

/**
 * Settles what a request generates, for an API or an endpoint that makes one kind of output, which
 * fails by default for another kind.
 */
export function settleOutputKind(
  out: Output,
  output: string,
  made: string,
  target: Record<string, unknown>,
): void {
  settled(out, "output", output, target, TextSchema, (kind) => kind === made);
}

/** An item of a request's `inputs`. */
export type InputItem = GenerationInput | VendorItem;
/** An item of a task's `outputs`. */
export type OutputItem = GenerationOutput | VendorItem;

/**
 * Where a fallback's raw value for an item goes: the vendor's list, which takes it as its item, or
 * for an API that holds such items as fields, a function that places an object of them.
 */
type RawPlace = unknown[] | ((fields: Record<string, unknown>) => void);

/** Settles an item of a list of the form, as {@link settleInput} and {@link settleOutput} say. */
function standIn<T extends object>(
  out: Output,
  path: string,
  item: T,
  otherwise: "drop" | "fail",
  schema: v.GenericSchema<T>,
  write: (item: T, path: string) => void,
  raw: RawPlace,
): void {
  const place = (value: unknown): void => {
    if (typeof raw !== "function") raw.push(value);
    else if (isRecord(value)) raw(value);
    else {
      throw invalid(`the fallback's raw value for ${path} must be an object of fields`, { path });
    }
  };
  settleItem(out, path, item, otherwise, schema, (given) => write(given, path), place);
}

/**
 * Settles an input without an equivalent, which fails by default.
 *
 * @param out The write.
 * @param path The input's place in the form.
 * @param input The input.
 * @param write Writes the input that a fallback gives in its place.
 * @param raw Where the vendor's own input goes that a fallback gives.
 * @throws RackError `AI_INVALID` for a replacement that doesn't fit the form, and for a raw value
 *   that is no object where the API holds inputs as fields.
 */
export function settleInput(
  out: Output,
  path: string,
  input: InputItem,
  write: (input: InputItem, path: string) => void,
  raw: RawPlace,
): void {
  standIn(out, path, input, "fail", GenerationInputItemSchema, write, raw);
}

/**
 * The default of an output that an answer can't hold: text and the vendor items of another API,
 * which are commentary and details, drop, and media and the items of the API's own, which a client
 * would miss, fail.
 */
function outputDefault(output: OutputItem, api: string): "drop" | "fail" {
  if (output.type === "text") return "drop";
  return output.type === "vendor" && output.api !== api ? "drop" : "fail";
}

/** Settles an output without an equivalent, as {@link settleInput} settles an input. */
export function settleOutput(
  out: Output,
  path: string,
  output: OutputItem,
  write: (output: OutputItem, path: string) => void,
  raw: RawPlace,
): void {
  const otherwise = outputDefault(output, out.api);
  standIn(out, path, output, otherwise, GenerationOutputItemSchema, write, raw);
}

/** What sets the items of one list of the form apart from those of the other. */
interface ItemList<T extends object> {
  /** The list's key in the form, with which the paths of its items begin. */
  key: string;
  /** Whether APIs have fields that take a list of them. */
  listed: boolean;
  /** Settles an item of it without an equivalent. */
  settle: (
    out: Output,
    path: string,
    item: T,
    write: (item: T, path: string) => void,
    raw: RawPlace,
  ) => void;
}
/** The inputs of a request, for {@link ItemFields}. */
export const INPUTS: ItemList<InputItem> = { key: "inputs", listed: true, settle: settleInput };
/** The outputs of a task, for {@link ItemFields}. */
export const OUTPUTS: ItemList<OutputItem> = {
  key: "outputs",
  listed: false,
  settle: settleOutput,
};

/** Whether an object holds a value at a path of keys, or on the way there one that has no keys. */
function holds(object: Record<string, unknown>, keys: readonly string[]): boolean {
  let node: unknown = object;
  for (const key of keys) {
    if (!isRecord(node)) return true;
    node = Object.hasOwn(node, key) ? node[key] : undefined;
    if (node === undefined) return false;
  }
  return true;
}

/**
 * Whether two objects hold the same field.
 *
 * @param group The key of an object that both may hold, with fields of their own in it.
 * @param join Whether two lists share their field.
 */
function clash(
  held: Record<string, unknown>,
  fields: Record<string, unknown>,
  group?: string,
  join = false,
): boolean {
  return Object.keys(fields).some((key) => {
    const value = fields[key];
    if (value === undefined || !holds(held, [key])) return false;
    const other = held[key];
    if (join && Array.isArray(value) && Array.isArray(other)) return false;
    return key !== group || !isRecord(value) || !isRecord(other) || clash(other, value);
  });
}

/** What sets the fields of an API apart from others, for {@link ItemFields}. */
interface FieldsOptions {
  /**
   * Gives the fields of an item of the API's own as `write` is to take them, for an API with a
   * field for the only item of a list, or one whose own items hold the fields of an object.
   */
  shape?: (fields: Record<string, unknown>) => Record<string, unknown>;
  /** The key of an object with fields for several items, such as Luma's `video`. */
  group?: string;
}

/**
 * Writes the inputs of a request, or the outputs of a task, for an API that takes them in fields,
 * of which each holds one item or a list of them, and not as the items of one list.
 *
 * No item goes without a word. One of the API's own, a vendor item, keeps the fields that it came
 * with, wherever it stands among the others, and so does what a fallback gives for an item. A
 * later one of the API's own for such a field, and any of the form, goes elsewhere or is settled.
 *
 * The API's own items also replace what the request or the task itself sets, so their fields go in
 * after it. The details of a task are settled before its outputs, so that the fields that a
 * fallback gives for one keep their place.
 *
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#equivalents-and-fallbacks
 */
export class ItemFields<T extends InputItem | OutputItem> {
  /** Whether an item was written, or fields that a fallback gave for one. */
  used = false;
  /** The fields that hold what was written, with a list where others can join. */
  private readonly written: Record<string, unknown> = {};
  private readonly lists = new Map<string, unknown[]>();
  /** The fields of the API's own items, each at its index, and all of them together. */
  private readonly own: (Record<string, unknown> | undefined)[] = [];
  private claimed: Record<string, unknown> = {};
  /** The API's own fields among the extensions of the form's items, which replace the others. */
  private readonly extra: Record<string, unknown> = {};

  /**
   * @param out The write.
   * @param list Which list of the form the items are, {@link INPUTS} or {@link OUTPUTS}.
   * @param items The items.
   * @param target The object that holds the fields.
   * @param given What a fallback gives for fields of that object, which goes into it last.
   * @param options What sets the fields of the API apart.
   */
  constructor(
    private readonly out: Output,
    private readonly list: ItemList<T>,
    private readonly items: readonly T[] = [],
    private readonly target: Record<string, unknown>,
    private readonly given: Record<string, unknown>,
    private readonly options: FieldsOptions = {},
  ) {
    for (const item of items) {
      const fields = this.ownOf(item);
      this.own.push(fields);
      if (fields !== undefined) mergeInto(this.claimed, fields);
    }
  }

  /** The fields of an item of the API's own, unless something else holds one of them. */
  private ownOf(item: InputItem | OutputItem): Record<string, unknown> | undefined {
    if (item.type !== "vendor" || item.api !== this.out.api || !isRecord(item.value)) {
      return undefined;
    }
    const fields = this.shape(item.value);
    const { listed } = this.list;
    const taken = [this.written, this.claimed].some((held) => this.clash(held, fields, listed));
    return taken || this.replaced(fields) ? undefined : fields;
  }

  /** Whether an object holds a field of an item of the API's own, as {@link clash} says. */
  private clash(
    held: Record<string, unknown>,
    fields: Record<string, unknown>,
    join = false,
  ): boolean {
    return clash(held, fields, this.options.group, join);
  }

  /** Whether what goes in last, from a fallback or from extensions, holds one of the fields. */
  private replaced(fields: Record<string, unknown>): boolean {
    return this.clash(this.given, fields) || this.clash(this.extra, fields);
  }

  /** The fields of an item of the API's own, as they are to be written. */
  private shape(fields: Record<string, unknown>): Record<string, unknown> {
    return this.options.shape?.(fields) ?? fields;
  }

  /** Adds the API's own fields to an object, but for lists, which join those of the items. */
  private join(fields: Record<string, unknown>, target: Record<string, unknown>): void {
    this.used = true;
    const others: Record<string, unknown> = {};
    for (const key of Object.keys(fields)) {
      const value = fields[key];
      if (Array.isArray(value) && this.joins(key)) this.add(key, value);
      else define(others, key, value);
    }
    mergeInto(target, others);
  }

  /**
   * Writes every item in its turn, then the lists, and then what the extensions of items give.
   *
   * @param place Writes an item of the form that holds media with `put` or `add`, and returns
   *   `false` for one that the API has no place for, which gets its default.
   */
  write(place: (item: Extract<T, { media: Media }>, path: string) => boolean): void {
    const write = (item: T, path: string, fields = this.ownOf(item)): void => {
      if (fields !== undefined) {
        this.join(fields, this.target);
        mergeInto(this.written, fields);
        return;
      }
      // A vendor item, a text, and an item of a type that the form doesn't know hold no media.
      const known = item as Extract<T, { media: Media }>;
      if (isRecord(known.media) && place(known, path)) return;
      const raw = (value: Record<string, unknown>) => this.join(this.shape(value), this.given);
      this.list.settle(this.out, path, item, write, raw);
    };
    for (const [index, item] of this.items.entries()) {
      const fields = this.own[index];
      if (fields !== undefined && this.replaced(fields)) this.release(index);
      write(item, `${this.list.key}[${index}]`, this.own[index]);
    }
    for (const [key, list] of this.lists) define(this.target, key, list);
    mergeInto(this.target, this.extra);
  }

  /** Gives back what an item of the API's own holds, once other fields took the place of one. */
  private release(index: number): void {
    this.own[index] = undefined;
    this.claimed = {};
    for (const fields of this.own) if (fields !== undefined) mergeInto(this.claimed, fields);
  }

  /** Whether the field at a path of keys is free for an item of the form. */
  free(...keys: string[]): boolean {
    const held = [this.given, this.extra, this.written, this.claimed];
    return !held.some((fields) => holds(fields, keys));
  }

  /** Whether a field takes one more item into its list. */
  joins(key: string): boolean {
    const takes = (held: Record<string, unknown>) =>
      !holds(held, [key]) || Array.isArray(held[key]);
    const free = this.list.listed && !holds(this.given, [key]);
    return free && takes(this.written) && takes(this.claimed);
  }

  /** How many items the list of a field holds. */
  size(key: string): number {
    return this.lists.get(key)?.length ?? 0;
  }

  /** Writes an item of the form into the field at a path of keys, which is free. */
  put(value: unknown, ...keys: string[]): void {
    this.used = true;
    put(this.written, keys, true);
    put(this.target, keys, value);
  }

  /** Adds items to the list of a field, which takes them. */
  add(key: string, items: readonly unknown[]): void {
    this.used = true;
    const list = this.lists.get(key) ?? [];
    if (!this.lists.has(key)) {
      this.lists.set(key, list);
      define(this.written, key, list);
    }
    for (const item of items) list.push(item);
  }

  /**
   * Writes a detail of an item of the form into the field at a path of keys. Where something else
   * holds that field, the detail drops by default.
   */
  detail<I extends object>(
    item: I,
    path: string,
    detail: keyof I & string,
    ...keys: string[]
  ): void {
    if (item[detail] === undefined) return;
    if (this.free(...keys)) this.put(item[detail], ...keys);
    else dropFields(this.out, item, path, [detail], inner(this.given, keys.slice(0, -1)));
  }

  /**
   * Settles what else an item of the form holds that was written: its details without a field,
   * which drop by default, and its extensions, whose fields of the API's own go in after all items.
   *
   * @param keys The place of the object that stands for the item, where the target doesn't.
   */
  rest<I extends { extensions?: Extensions | undefined }>(
    item: I,
    path: string,
    details: readonly (keyof I & string)[],
    ...keys: string[]
  ): void {
    const given = inner(this.given, keys);
    dropFields(this.out, item, path, details, given);
    joinExtensions(this.out, item.extensions, path, inner(this.extra, keys), given);
  }
}

/**
 * Settles the outputs of a task for an answer that has no place for any, such as the one to a
 * start, so that what a fallback gives for one is an object of the answer's fields.
 */
export function unheldOutputs(
  out: Output,
  outputs: readonly OutputItem[] | undefined,
  target: Record<string, unknown>,
): void {
  for (const [index, output] of (outputs ?? []).entries()) {
    settle(out, `outputs[${index}]`, output, outputDefault(output, out.api), target, "item");
  }
}

/**
 * Settles the status of a task in the answer to its start, where that has no field for one and so
 * says that the task is queued: that it runs already drops by default, and other statuses fail.
 */
export function startStatus(
  out: Output,
  status: string | undefined,
  target: Record<string, unknown>,
): void {
  const otherwise = status === "running" ? "drop" : "fail";
  settled(out, "status", status, target, TextSchema, (given) => given === "queued", otherwise);
}

/**
 * Writes the extensions of a form object that isn't an object of its own in what the API takes,
 * such as an image that is a bare URL there: the API's own fields join the object that holds it.
 *
 * @param target The object that holds it.
 * @param given What a fallback gives for fields of that object, which goes into it last.
 */
export function joinExtensions(
  out: Output,
  extensions: Extensions | undefined,
  path: string,
  target: Record<string, unknown>,
  given: Record<string, unknown>,
): void {
  out.extensions(extensions, path, given, { foreign: true });
  mergeInto(target, own(extensions, out.api));
}

/**
 * Writes the extensions of a task into the body of its answer, whose status wins over the API's
 * own, which came from an earlier answer.
 *
 * @param keys The status's place in the body.
 */
export function taskExtensions(
  out: Output,
  extensions: Extensions | undefined,
  body: Record<string, unknown>,
  ...keys: string[]
): void {
  out.extensions(extensions, "", body, { foreign: true });
  const status = at(body, keys);
  mergeInto(body, own(extensions, out.api));
  put(body, keys, status);
}

/**
 * Settles the details of a report that an answer has no field for, which drop by default.
 *
 * @param out The write.
 * @param object The object of the form that holds them: a task, one of its outputs, its error, or
 *   its usage.
 * @param path Its place in the form, which is empty for the task.
 * @param keys The fields that the answer has none for.
 * @param target The object that a fallback's `{ raw }` merges into.
 */
export function dropFields<T extends object>(
  out: Output,
  object: T,
  path: string,
  keys: readonly (keyof T & string)[],
  target: Record<string, unknown>,
): void {
  for (const key of keys) {
    if (object[key] === undefined) continue;
    settle(out, path === "" ? key : `${path}.${key}`, object[key], "drop", target);
  }
}

/**
 * Settles what else the error or the usage of a task holds, for an answer with an object for it:
 * the details that the object has no field for, which drop by default, and the extensions. The
 * API's own, and what a fallback gives for fields of the object, go into the answer last.
 *
 * @param out The write.
 * @param object The error or the usage.
 * @param key Its key, in the task and in the answer.
 * @param details The details that the object has no field for.
 * @param given What a fallback gives for fields of the answer, which goes into it last.
 * @param raw What the fallback gave for fields of the object so far, such as for an error's type.
 */
export function settleRest<T extends { extensions?: Extensions | undefined }>(
  out: Output,
  object: T,
  key: "error" | "usage",
  details: readonly (keyof T & string)[],
  given: Record<string, unknown>,
  raw: Record<string, unknown> = {},
): void {
  dropFields(out, object, key, details, raw);
  out.extensions(object.extensions, key, raw);
  // An object without fields would keep the key from the outputs that ItemFields writes.
  if (Object.keys(raw).length > 0) mergeInto(given, { [key]: raw });
}

/**
 * Ends the answer to a start that says nothing of the task's outputs and details. The extensions
 * lose the API's `status`, which came from a poll.
 *
 * @param body The answer's body, which holds the task's id.
 * @param given What a fallback gave for its fields, which goes into it last.
 */
export function endStart(
  out: Output,
  task: GenerationTask,
  body: Record<string, unknown>,
  given: Record<string, unknown>,
): AiHttpResponse {
  unheldOutputs(out, task.outputs, given);
  const details = ["model", "progress", "error", "createdAt", "updatedAt", "usage"] as const;
  dropFields(out, task, "", details, given);
  mergeInto(body, given);
  out.extensions(ownWithout(task.extensions, out.api, ["status"]), "", body);
  return { status: 200, body };
}

/**
 * Settles the type of a report's error, which the answer says with a code or a status. A type that
 * it doesn't say drops by default.
 *
 * @param out The write.
 * @param type The error's type, if it has one.
 * @param saidOf What the answer says for an error of a type, or without one.
 * @param typeOf The type that a reader takes from that.
 * @param target The object that a fallback's `{ raw }` merges into.
 * @returns What the answer says for the error's type, or for the one that the fallback gives.
 */
export function settleErrorType<Said>(
  out: Output,
  type: AiErrorType | undefined,
  saidOf: (type: AiErrorType | undefined) => Said,
  typeOf: (said: Said) => AiErrorType | undefined,
  target: Record<string, unknown>,
): Said {
  let said = saidOf(type);
  if (type === undefined) return said;
  const write = (value: AiErrorType): boolean => {
    const named = saidOf(value);
    if (typeOf(named) !== value) return false;
    said = named;
    return true;
  };
  mapValue(out, "error.type", type, "drop", target, write, AiErrorSchema.entries.type.wrapped);
  return said;
}

/**
 * The code of an error for {@link settleErrorType}, for an API that has one of its own only for
 * what its moderation refused: the error's code, or else that one.
 */
export function moderated(
  error: AiError,
  code: string,
): (type: AiErrorType | undefined) => string | undefined {
  return (type) => error.code ?? (type === "content_filter" ? code : undefined);
}

/**
 * Settles what a report's error holds beside its type, which {@link settleErrorType} settles, and
 * the answer doesn't say of it, which drops by default.
 *
 * @param out The write.
 * @param error The error.
 * @param said The error that a reader takes from the answer.
 * @param target The object that a fallback's `{ raw }` merges into.
 */
export function dropErrorDetails(
  out: Output,
  error: AiError,
  said: Partial<AiError> | undefined,
  target: Record<string, unknown>,
): void {
  const keys = (["message", "code", "param", "status"] as const).filter(
    (key) => error[key] !== said?.[key],
  );
  dropFields(out, error, "error", keys, target);
  out.extensions(error.extensions, "error", target, { foreign: true });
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

  /**
   * The vendor value of a task's status, or of the one that a fallback gives for a status that
   * the API can't express, or that the task lacks.
   *
   * @param out The write.
   * @param status The task's status.
   * @param own The vendor's value in the extensions. Beside a task without a status, it is one that
   *   the reader didn't know, which the extensions write back, so nothing is asked.
   * @param target The object that a fallback's `{ raw }` merges into.
   * @returns The value, or `undefined` when there is none to write.
   */
  settle(
    out: Output,
    status: string | undefined,
    own: unknown,
    target: Record<string, unknown>,
  ): string | undefined {
    if (status === undefined && own !== undefined) return undefined;
    const given = settled(
      out,
      "status",
      status,
      target,
      TextSchema,
      (value) => this.value(value) !== undefined,
    );
    return given === undefined ? undefined : this.value(given, own);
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

/** Extensions without some of an API's own fields, which its writer writes itself. */
export function ownWithout(
  extensions: Extensions | undefined,
  api: string,
  keys: readonly string[],
): Extensions | undefined {
  const fields = extensions?.[api];
  if (fields === undefined) return extensions;
  return { ...extensions, [api]: without(fields, ...keys) ?? {} };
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
