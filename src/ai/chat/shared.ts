/**
 * Helpers that the chat modules share: reading vendor objects field by field, keeping what they
 * can't map, ids, and the bounds of streams.
 *
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#reading-and-writing
 * @decision .agents/decisions/261128_013446-ai-chat-formats.md#bounds
 */
import { invalid, isRecord, limit, rest } from "../common.ts";
import type { SseEvent } from "../sse.ts";

/** The most choices that a stream reader or writer holds. */
export const MAX_CHOICES = 128;
/** The most parts per choice that a stream reader or writer holds. */
export const MAX_PARTS = 4096;
/** The default of `maxBytes`. */
export const MAX_BYTES = 64 * 1024 * 1024;

/**
 * Takes a value as an object, the structure that every vendor value of a chat API has.
 *
 * @param value The vendor value.
 * @param path Its place, for the error.
 * @returns The object.
 * @throws RackError `AI_INVALID` when it isn't one.
 */
export function structure(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw invalid(`${path} isn't an object`, { path });
  return value;
}

/**
 * A vendor object that a reader maps field by field. A field it takes is mapped; the others,
 * and the ones whose value has a type it can't map, stay in the extensions.
 */
export class Source {
  private readonly mapped = new Set<string>();

  /**
   * @param object The vendor object.
   * @param path Its place, for errors.
   */
  constructor(
    readonly object: Record<string, unknown>,
    readonly path: string,
  ) {}

  /** Marks fields as mapped, so that they don't go to the extensions. */
  take(...keys: string[]): void {
    for (const key of keys) this.mapped.add(key);
  }

  /** A string field. */
  string(key: string): string | undefined {
    const value = this.object[key];
    if (typeof value !== "string") return undefined;
    this.mapped.add(key);
    return value;
  }

  /** A finite number field. */
  number(key: string): number | undefined {
    const value = this.object[key];
    if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
    this.mapped.add(key);
    return value;
  }

  /** A boolean field. */
  boolean(key: string): boolean | undefined {
    const value = this.object[key];
    if (typeof value !== "boolean") return undefined;
    this.mapped.add(key);
    return value;
  }

  /** A field whose value is one of `values`. */
  oneOf<T extends string>(key: string, values: readonly T[]): T | undefined {
    const value = this.object[key];
    if (typeof value !== "string" || !(values as readonly string[]).includes(value))
      return undefined;
    this.mapped.add(key);
    return value as T;
  }

  /** Reports whether a field holds `null`, which then counts as absent and is mapped. */
  isNull(key: string): boolean {
    if (this.object[key] !== null) return false;
    this.mapped.add(key);
    return true;
  }

  /** An object field, not marked as mapped: the caller marks it once it maps the whole. */
  record(key: string): Record<string, unknown> | undefined {
    const value = this.object[key];
    return isRecord(value) ? value : undefined;
  }

  /** A list field, not marked as mapped. */
  list(key: string): unknown[] | undefined {
    const value = this.object[key];
    return Array.isArray(value) ? value : undefined;
  }

  /** The fields that weren't mapped, checked as JSON, or `undefined` when there are none. */
  rest(): Record<string, unknown> | undefined {
    return rest(this.object, [...this.mapped], this.path);
  }
}

/**
 * Parses the JSON data of a server-sent event.
 *
 * @param event The event.
 * @param api The API, for the error.
 * @returns The data, an object.
 * @throws RackError `AI_INVALID` when the data isn't a JSON object.
 */
export function eventData(event: SseEvent, api: string): Record<string, unknown> {
  let data: unknown;
  try {
    data = JSON.parse(event.data);
  } catch {
    throw invalid(`an event of ${api} holds data that isn't JSON`, {
      api,
      data: event.data.slice(0, 200),
    });
  }
  if (!isRecord(data)) {
    throw invalid(`an event of ${api} holds data that isn't a JSON object`, { api });
  }
  return data;
}

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/**
 * A new id of an API's style: a prefix and 24 random letters and digits.
 *
 * @param prefix Such as `msg_`.
 * @returns The id.
 */
export function newId(prefix: string): string {
  const random = crypto.getRandomValues(new Uint8Array(24));
  let id = prefix;
  for (const byte of random) id += ID_ALPHABET[byte % ID_ALPHABET.length];
  return id;
}

/**
 * Parses the input of a tool call for an API that takes it as an object.
 *
 * @param input The JSON text of the arguments; empty text is `{}`.
 * @returns The object, or `undefined` when the text isn't the JSON text of an object.
 */
export function inputObject(input: string): Record<string, unknown> | undefined {
  if (input.trim() === "") return {};
  try {
    const value: unknown = JSON.parse(input);
    return isRecord(value) ? value : undefined;
  } catch {
    // Text that isn't JSON has no equivalent in an API that takes objects.
    return undefined;
  }
}

/**
 * Counts the bytes that a stream writer or a collector holds, against its bound.
 */
export class Budget {
  private used = 0;

  /** @param max The bound, in bytes. */
  constructor(private readonly max: number) {
    if (!Number.isSafeInteger(max) || max < 1)
      throw invalid("maxBytes must be a positive integer", { maxBytes: max });
  }

  /**
   * Adds text to what is held.
   *
   * @param text The text; it counts by its length.
   * @throws RackError `AI_LIMIT` beyond the bound.
   */
  add(text: string): void {
    this.used += text.length;
    if (this.used > this.max) {
      throw limit(`the stream holds more than ${this.max} bytes of what it repeats`, {
        limit: "maxBytes",
        value: this.max,
      });
    }
  }
}

/**
 * Checks the place of a stream event against the bounds of choices and parts.
 *
 * @param choice The choice.
 * @param index The part.
 * @throws RackError `AI_LIMIT` beyond them.
 */
export function checkPlace(choice: number, index: number): void {
  if (!Number.isSafeInteger(choice) || choice < 0 || choice >= MAX_CHOICES) {
    throw limit(`a stream may hold ${MAX_CHOICES} choices`, {
      limit: "choices",
      value: MAX_CHOICES,
    });
  }
  if (!Number.isSafeInteger(index) || index < 0 || index >= MAX_PARTS) {
    throw limit(`a choice of a stream may hold ${MAX_PARTS} parts`, {
      limit: "parts",
      value: MAX_PARTS,
    });
  }
}

/** A value's JSON text, for events. */
export function json(value: unknown): string {
  return JSON.stringify(value);
}
