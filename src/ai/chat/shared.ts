/**
 * Helpers that the chat modules share: reading vendor objects field by field, keeping what they
 * can't map, settling what an API has no equivalent for, ids, and the bounds of streams.
 *
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#reading-and-writing
 * @decision .agents/decisions/261128_013446-ai-chat-formats.md#bounds
 * @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md
 */
import * as v from "valibot";
import {
  extend,
  invalid,
  isRecord,
  limit,
  type Media,
  mapValue,
  type Output,
  rest,
  settle,
  settleItem,
  type VendorItem,
} from "../common.ts";
import type { SseEvent } from "../sse.ts";
import {
  type ChatApi,
  type ChatPart,
  ChatPartSchema,
  type ChatReasoning,
  type ChatReasoningPart,
  type ChatStreamEvent,
  type ChatUsage,
} from "./form.ts";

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

/**
 * Reports whether a server-sent event is `[DONE]`, the mark that closes a stream of Chat
 * Completions, and with which a gateway can close its streams of the other APIs too.
 *
 * @param event The event.
 */
export function isDone(event: SseEvent): boolean {
  return event.data.trim() === "[DONE]";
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
    this.count(text.length);
  }

  /**
   * Counts what is held.
   *
   * @param length What came, or what went as a negative number.
   * @throws RackError `AI_LIMIT` beyond the bound.
   */
  count(length: number): void {
    this.used += length;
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

// --- What an API has no equivalent for ---------------------------------------------------------

/**
 * The extension fields of each chat API that fail by default when another one is written: what a
 * request or an answer needs of its vendor, unless the field says that it doesn't.
 *
 * @decision .agents/decisions/261128_013446-ai-chat-formats.md#what-fails-without-a-fallback
 * @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#fields-that-set-nothing
 */
export const FOREIGN_FAILS: Readonly<Record<ChatApi, (key: string, value: unknown) => boolean>> = {
  "anthropic.messages": (key) => ["mcp_servers", "container", "thread"].includes(key),
  "openai.chat": (key, value) =>
    (key === "n" && value !== 1) ||
    (key === "modalities" &&
      !(Array.isArray(value) && value.length === 1 && value[0] === "text")) ||
    key === "audio" ||
    key === "web_search_options",
  "openai.responses": (key, value) =>
    (key === "background" && value !== false) ||
    ["previous_response_id", "conversation", "prompt", "background_options"].includes(key),
};

/** A part, and its place in the form, by which the fallback and errors name it. */
export interface PlacedPart {
  part: ChatPart;
  path: string;
}

/**
 * The parts of a list with their places.
 *
 * @param parts The parts.
 * @param path The list's place.
 */
export function placed(parts: readonly ChatPart[], path: string): PlacedPart[] {
  return parts.map((part, i) => ({ part, path: `${path}[${i}]` }));
}

/**
 * Settles an item of the chat form without an equivalent. What the fallback gives for it takes its
 * place: another item of the form, or the vendor's, which is a vendor item of the API.
 *
 * @param out The write.
 * @param path The item's place in the form.
 * @param item The item.
 * @param otherwise Its default.
 * @param schema The schema of its list's items.
 * @param write Writes an item of the list.
 * @returns What `write` returns, or `undefined` when the item is left out.
 * @throws RackError `AI_INVALID` for a replacement that doesn't fit the form.
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#equivalents-and-fallbacks
 */
export function standIn<T extends object, R>(
  out: Output,
  path: string,
  item: unknown,
  otherwise: "drop" | "fail",
  schema: v.GenericSchema<unknown, T>,
  write: (item: T | VendorItem) => R,
): R | undefined {
  return settleItem(out, path, item, otherwise, schema, write, (value) => {
    const given: VendorItem = { type: "vendor", api: out.api, value };
    return out.replacement(() => write(given), { item: given, path });
  });
}

/**
 * Settles a part without an equivalent, as {@link standIn} does. It fails by default, but for a
 * model's reasoning, since only the API that wrote it reads it.
 *
 * @param out The write.
 * @param path The part's place in the form.
 * @param part The part.
 * @param write Writes a part.
 * @returns What `write` returns, or `undefined` when the part is left out.
 */
export function standInPart<R>(
  out: Output,
  path: string,
  part: ChatPart,
  write: (part: ChatPart) => R,
): R | undefined {
  const otherwise = part.type === "reasoning" ? "drop" : "fail";
  return standIn<ChatPart, R>(out, path, part, otherwise, ChatPartSchema, write);
}

/**
 * Settles an item that has no place in what the API takes, such as a second choice, so that nothing
 * can stand for it either: any answer of the fallback but leaving it out fails.
 *
 * @param out The write.
 * @param path The item's place in the form.
 * @param item The item.
 */
export function noPlace(out: Output, path: string, item: unknown): void {
  if (!("drop" in out.unmapped("item", path, item, "fail"))) out.fail("item", path);
}

/**
 * Settles the fields of a model's reasoning that have no place where its part goes. An empty one,
 * with which a part begins in a stream, says nothing.
 *
 * @param out The write.
 * @param part The part.
 * @param path Its place in the form.
 * @param target The object being written.
 * @param fields The fields.
 */
export function unplaced(
  out: Output,
  part: ChatReasoningPart,
  path: string,
  target: Record<string, unknown>,
  ...fields: ("summary" | "signature" | "encrypted")[]
): void {
  for (const field of fields) {
    const value = part[field];
    if (value !== undefined && value.length > 0)
      settle(out, `${path}.${field}`, value, "drop", target);
  }
}

/**
 * Settles the media type of a URL, which no chat API takes beside it.
 *
 * @param out The write.
 * @param media The media of a part.
 * @param path The part's place in the form.
 * @param target The object being written.
 */
export function urlType(
  out: Output,
  media: Media,
  path: string,
  target: Record<string, unknown>,
): void {
  if (media.type === "url" && media.mediaType !== undefined)
    settle(out, `${path}.source.mediaType`, media.mediaType, "drop", target);
}

/**
 * The effort of a request for OpenAI's APIs, which says too whether the model reasons at all, so
 * that an `enabled` that says the contrary has no equivalent.
 *
 * @param out The write.
 * @param reasoning What the request says about the model's reasoning.
 * @param target The body, or what goes into it last.
 * @returns The effort, or `undefined` for the API's default.
 */
export function effortOf(
  out: Output,
  { effort, enabled }: ChatReasoning,
  target: Record<string, unknown>,
): ChatReasoning["effort"] {
  if (effort === undefined) return enabled === false ? "none" : undefined;
  const agrees = (value: boolean): boolean => value === (effort !== "none");
  if (enabled !== undefined)
    mapValue(out, "reasoning.enabled", enabled, "drop", target, agrees, v.boolean());
  return effort;
}

/**
 * The usage of a stream so far, which a later report adds to: it may leave out what an earlier one
 * gave.
 *
 * @param held The usage before, if any.
 * @param usage The later report.
 * @returns The usage.
 */
export function laterUsage(held: ChatUsage | undefined, usage: ChatUsage): ChatUsage {
  const later: ChatUsage = { ...held, ...usage };
  delete later.extensions;
  // A count that was null before can have come since, as a field of the form.
  for (const [api, fields] of Object.entries(held?.extensions ?? {})) {
    const set = Object.entries(fields).filter(([, value]) => value !== null);
    extend(later, api, Object.fromEntries(set));
  }
  for (const [api, fields] of Object.entries(usage.extensions ?? {})) extend(later, api, fields);
  return later;
}

/**
 * Writes what fills a part that a fallback gave for one of a stream. The stream's own events bring
 * what the other part held, so a writer ignores them from here to the part's end.
 *
 * @param out The write.
 * @param part The part that the fallback gave.
 * @param at Its place.
 * @param write Writes an event.
 * @returns The server-sent events.
 */
export function fill(
  out: Output,
  part: ChatPart,
  at: { choice?: number; index: number },
  write: (event: ChatStreamEvent) => SseEvent[],
): SseEvent[] {
  return out.replacement(() => fillingEvents(part, at).flatMap(write));
}

/**
 * The events that fill a part in a stream, once an empty one has begun it.
 *
 * @param part The whole part.
 * @param at Its place.
 * @returns The events, none for a part that comes whole.
 */
export function fillingEvents(
  part: ChatPart,
  at: { choice?: number; index: number },
): ChatStreamEvent[] {
  const delta = (
    field: "text" | "input" | "summary" | "signature",
    text: string | undefined,
    summary?: number,
  ): ChatStreamEvent[] =>
    text === undefined || (text === "" && field !== "summary" && field !== "signature")
      ? []
      : [{ type: "delta", ...at, field, ...(summary === undefined ? {} : { summary }), text }];
  switch (part.type) {
    case "text":
      return [
        ...delta("text", part.text),
        ...(part.citations ?? []).map(
          (citation): ChatStreamEvent => ({ type: "citation", ...at, citation }),
        ),
      ];
    case "refusal":
      return delta("text", part.text);
    case "tool_call":
      return delta("input", part.input);
    case "reasoning":
      return [
        ...(part.summary ?? []).flatMap((text, i) => delta("summary", text, i)),
        ...delta("text", part.text),
        ...delta("signature", part.signature),
      ];
    default:
      return [];
  }
}
