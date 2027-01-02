/**
 * What two connected racks say to each other over a WebSocket: MessagePack messages, the values of
 * devices that cross in them, and the pieces in which a message goes.
 *
 * This is a protocol of racku's own, between versions of it that may differ, so a change of what
 * crosses takes another {@link PROTOCOL}. The messages of a stream are those of a link within a
 * rack; the tests hold the bytes of each kind, so that no change there alters them unnoticed.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#the-protocol
 * @decision .agents/decisions/261226_183908-connected-racks.md#what-crosses
 * @decision .agents/decisions/261226_183908-connected-racks.md#bounds
 */
import { type DecodeLimits, decode, encode } from "../ai/msgpack.ts";
import type { ConnectorInfo } from "../connector.ts";
import { cutText, RackError, toWireError, type WireError } from "../errors.ts";
import { isSlot, isStreamMessage, isWireError } from "../protocol.ts";
import type { StreamMessage, StreamSlot } from "../streams.ts";

/** The version of the protocol in this file. Two racks speak the lower one of theirs. */
export const PROTOCOL = 1;
/** The most bytes of a message in one WebSocket message, behind its first byte. */
export const PIECE = 64 * 1024;
/** The most bytes of a message. */
export const MESSAGE_MAX = 64 * 1024 * 1024;
/**
 * The most arrays and maps in a message, its own included: an empty one takes a byte here, and
 * about 75 in memory.
 */
export const CONTAINERS_MAX = 2 ** 22;
/** The most levels of arrays and maps in a message, its own included. */
export const DEPTH_MAX = 100;
/**
 * A message of up to so many bytes goes whatever waits before it, as the word that a call or a
 * stream has failed does when it is cut to this.
 */
export const SMALL = 2048;

const LIMITS: Required<DecodeLimits> = {
  maxBytes: MESSAGE_MAX,
  maxDepth: DEPTH_MAX,
  maxContainers: CONTAINERS_MAX,
};

// ---- The messages ----

/** Both sides, as the connection opens: the highest version that one speaks, and 32 random bytes. */
export interface Hello {
  t: "hello";
  v: number;
  nonce: Uint8Array;
}

/** The uplink, and after it the switch: that it knows the token. */
export interface Proof {
  t: "proof";
  mac: Uint8Array;
}

/** The switch, after its proof: its ports by name, and where its events are. */
export interface PortsOffered {
  t: "ports";
  /** A name that a switch takes as it starts anew: with another one, the events' numbers are others. */
  epoch: string;
  /** The number of the next event. */
  next: number;
  ports: Record<string, ConnectorInfo>;
}

/** The uplink, once: it takes the connection, and wants the events after the one numbered `after`. */
export interface Open {
  t: "open";
  after: number;
}

/** The uplink: a call of a device above it. */
export interface Call {
  t: "call";
  /** Larger than that of the call before. */
  id: number;
  port: string;
  member: string;
  input: unknown;
  /** The time left, in ms, unless it has no end. */
  ms?: number | undefined;
  /** The stream of the input. */
  s?: StreamSlot | undefined;
}

/** The uplink: nobody waits for a call any more. */
export interface CancelCall {
  t: "cancel";
  id: number;
}

/** The switch: how a call ended, with the stream of its value. */
export type Result =
  | { t: "result"; id: number; ok: true; value: unknown; s?: StreamSlot | undefined }
  | { t: "result"; id: number; ok: false; error: WireError };

/** The switch: an event of one of its ports, and its number. */
export interface Happened {
  t: "event";
  n: number;
  port: string;
  event: string;
  payload: unknown;
}

/** The switch: how many of the next events it no longer has. */
export interface Missed {
  t: "missed";
  count: number;
}

/** The switch: it takes no call after the one numbered `taken`, 0 for none, on this connection. */
export interface Leaving {
  t: "leaving";
  taken: number;
}

/** The switch: nothing more comes on a connection that it leaves, which the uplink closes now. */
export interface Left {
  t: "left";
}

/** Both sides: it is still there. */
export interface Alive {
  t: "alive";
}

/** The two ends of a connection. */
export type Side = "switch" | "uplink";

/** The messages that each side takes, once both have proved themselves. */
export interface Takes {
  switch: Open | Call | CancelCall | StreamMessage | Alive;
  uplink: PortsOffered | Result | Happened | Missed | Leaving | Left | StreamMessage | Alive;
}

/** A message of either side. */
export type Message = Hello | Proof | Takes[Side];

// ---- The values that devices made ----

/** The key of a map that stands for a value which MessagePack lacks. */
const TAG = "\0";

/** The views of an `ArrayBuffer` but for `Uint8Array`, which MessagePack has. */
const VIEWS = {
  Int8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float16Array,
  Float32Array,
  Float64Array,
  BigInt64Array,
  BigUint64Array,
  DataView,
} as const;

/** The classes of errors that a structured clone keeps; any other error arrives as an `Error`. */
const ERRORS = { EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError } as const;

/** What a value that can't cross fails with: that of a call's input, or that of what a call gave. */
export type Refusal = "RACK_INVALID_INPUT" | "RACK_INVALID_OUTPUT";

/** How far a walk through the value of a message has come. */
interface Walk {
  readonly code: Refusal;
  /** The keys on the way to where it is. */
  readonly path: (string | number)[];
  /** How many more arrays and maps the message can hold. */
  containers: number;
  /** How many more bytes it can hold, by the fewest that each part of the value takes. */
  bytes: number;
}

/** The refusal of the value where a walk is, with its place by at most 200 characters of keys. */
function refusal({ code, path }: Walk, what: string): RackError {
  const keys = path.map((key) => (typeof key === "number" ? `[${key}]` : `.${key}`)).join("");
  const where = keys === "" ? "the value" : `the value at ${cutText(keys, 200)}`;
  return new RackError(code, `${where} ${what}, which can't cross to another rack`);
}

/**
 * Counts arrays and maps, each in the one before, that the value where a walk is takes.
 *
 * @param depth How many are around it.
 */
function enter(levels: number, depth: number, walk: Walk): void {
  if (depth + levels > DEPTH_MAX) {
    throw refusal(walk, `is more than ${DEPTH_MAX} arrays and maps deep`);
  }
  // One that a value holds many times over counts as often, since it is written as often.
  walk.containers -= levels;
  if (walk.containers < 0) {
    throw new RackError(
      walk.code,
      `the value takes more than ${CONTAINERS_MAX} arrays and maps, which can't cross to another rack`,
    );
  }
}

/**
 * Counts the fewest bytes that a part of the value takes. A value can hold one of its parts many
 * times over, such as an array, and then takes little memory, while a walk through all that it stands
 * for could last for hours. So the walk ends with the bytes of a message.
 */
function spend(bytes: number, walk: Walk): void {
  walk.bytes -= bytes;
  // In the words of the encoder, which counts all bytes.
  if (walk.bytes < 0) throw new Error(`the value takes more than ${MESSAGE_MAX} bytes`);
}

/** The map with an array that stands for a value: its kind, and what makes it. */
function tagged(depth: number, walk: Walk, kind: string, ...rest: unknown[]): object {
  enter(2, depth, walk);
  return { [TAG]: [kind, ...rest] };
}

/**
 * Replaces what MessagePack lacks. What holds none of it comes back as it is, so that few values
 * take a copy.
 */
function pack(value: unknown, depth: number, walk: Walk): unknown {
  // A byte for its kind, and one for each character of a text.
  spend(typeof value === "string" ? value.length + 1 : 1, walk);
  switch (typeof value) {
    case "string":
      return value.isWellFormed() ? value : tagged(depth, walk, "utf16", unitsOf(value));
    case "number":
      return Number.isFinite(value) ? value : tagged(depth, walk, "number", String(value));
    case "bigint":
      return tagged(depth, walk, "bigint", value.toString(16));
    case "undefined":
      return tagged(depth, walk, "undefined");
    case "boolean":
      return value;
    case "object":
      return value === null ? null : packObject(value, depth, walk);
    default:
      throw refusal(walk, `is a ${typeof value}`);
  }
}

function packObject(value: object, depth: number, walk: Walk): unknown {
  if (Array.isArray(value)) return packArray(value, depth, walk);
  const prototype = Object.getPrototypeOf(value);
  if (prototype === Object.prototype || prototype === null) {
    return packRecord(value as Record<string, unknown>, depth, walk);
  }
  if (ArrayBuffer.isView(value)) {
    const { buffer, byteOffset, byteLength } = value;
    if (buffer instanceof SharedArrayBuffer) throw refusal(walk, "lies in a SharedArrayBuffer");
    if (value instanceof Uint8Array) return value;
    const kind = Object.prototype.toString.call(value).slice(8, -1);
    return tagged(depth, walk, kind, new Uint8Array(buffer, byteOffset, byteLength));
  }
  if (value instanceof ArrayBuffer) {
    return tagged(depth, walk, "ArrayBuffer", new Uint8Array(value));
  }
  if (value instanceof Date) {
    return tagged(depth, walk, "Date", Number.isNaN(value.getTime()) ? null : value.getTime());
  }
  if (value instanceof Map) {
    return tagged(depth, walk, "Map", packEntries(value, depth, walk));
  }
  if (value instanceof Set) {
    return tagged(depth, walk, "Set", packEntries(value, depth, walk));
  }
  if (value instanceof Error) {
    const { name, message } = value as { name: unknown; message: unknown };
    const text = (part: unknown, otherwise: string) =>
      pack(typeof part === "string" ? part : otherwise, depth + 2, walk);
    return tagged(depth, walk, "Error", text(name, "Error"), text(message, ""));
  }
  throw refusal(walk, `is an instance of ${value.constructor?.name ?? "a class"}`);
}

/** The entries of a `Map`, the values of a `Set`, or the entries of an object, behind their tag. */
function packEntries(entries: Iterable<unknown>, depth: number, walk: Walk): unknown {
  walk.path.push("entries()");
  const packed = packArray([...entries], depth + 2, walk);
  walk.path.pop();
  return packed;
}

function packArray(items: readonly unknown[], depth: number, walk: Walk): readonly unknown[] {
  enter(1, depth, walk);
  let copy: unknown[] | undefined;
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    walk.path.push(index);
    const packed = pack(item, depth + 1, walk);
    walk.path.pop();
    if (packed === item) continue;
    copy ??= items.slice();
    copy[index] = packed;
  }
  return copy ?? items;
}

function packRecord(record: Record<string, unknown>, depth: number, walk: Walk): unknown {
  const keys = Object.keys(record);
  // A map has no key that UTF-8 lacks, and one with the key of the tags stands for another value.
  if (keys.some((key) => key === TAG || !key.isWellFormed())) {
    return tagged(depth, walk, "object", packEntries(Object.entries(record), depth, walk));
  }
  enter(1, depth, walk);
  let copy: Record<string, unknown> | undefined;
  for (const key of keys) {
    spend(key.length + 1, walk);
    const item = record[key];
    walk.path.push(key);
    const packed = pack(item, depth + 1, walk);
    walk.path.pop();
    if (packed === item) continue;
    copy ??= { ...record };
    put(copy, key, packed);
  }
  return copy ?? record;
}

/** Sets a property of an object, also one of the name `__proto__`. */
function put(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else target[key] = value;
}

/** The UTF-16 units of a text, the low byte first, as on each of racku's platforms. */
function unitsOf(text: string): Uint8Array {
  const units = new Uint16Array(text.length);
  for (let index = 0; index < units.length; index++) units[index] = text.charCodeAt(index);
  return new Uint8Array(units.buffer);
}

function textOf(units: Uint16Array): string {
  let text = "";
  // In parts, since a call takes only so many arguments.
  for (let at = 0; at < units.length; at += 8192) {
    text += String.fromCharCode(...units.subarray(at, at + 8192));
  }
  return text;
}

/** Puts back what {@link pack} replaced, in place: the value is the decoder's own. */
function unpack(value: unknown): unknown {
  if (typeof value !== "object" || value === null || value instanceof Uint8Array) return value;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) value[index] = unpack(value[index]);
    return value;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 1 && keys[0] === TAG) return revive(record[TAG]);
  for (const key of keys) put(record, key, unpack(record[key]));
  return record;
}

const isText = (value: unknown): value is string => typeof value === "string";
const isPairs = (value: unknown): value is [unknown, unknown][] =>
  Array.isArray(value) && value.every((entry) => Array.isArray(entry) && entry.length === 2);

/**
 * Makes the value that a tag stands for.
 *
 * @throws Error for a tag that {@link pack} doesn't write.
 */
function revive(tag: unknown): unknown {
  // What makes a value can hold tags of its own.
  const [kind, first, second] = Array.isArray(tag) ? (unpack(tag) as unknown[]) : [];
  // The decoder gave each binary a buffer of its own.
  const bytes = first instanceof Uint8Array ? (first.buffer as ArrayBuffer) : undefined;
  switch (kind) {
    case "undefined":
      return undefined;
    case "number":
      if (first !== "NaN" && first !== "Infinity" && first !== "-Infinity") break;
      return Number(first);
    case "bigint":
      if (!isText(first) || !/^-?[0-9a-f]+$/.test(first)) break;
      return first.startsWith("-") ? -BigInt(`0x${first.slice(1)}`) : BigInt(`0x${first}`);
    case "utf16":
      if (bytes === undefined) break;
      return textOf(new Uint16Array(bytes));
    case "Date":
      if (first !== null && typeof first !== "number") break;
      return new Date(first ?? Number.NaN);
    case "Map":
      if (!isPairs(first)) break;
      return new Map(first);
    case "Set":
      if (!Array.isArray(first)) break;
      return new Set(first);
    case "Error": {
      if (!isText(first) || !isText(second)) break;
      if (Object.hasOwn(ERRORS, first)) return new ERRORS[first as keyof typeof ERRORS](second);
      const error = new Error(second);
      if (first !== "Error") error.name = first;
      return error;
    }
    case "object": {
      if (!isPairs(first) || !first.every(([key]) => isText(key))) break;
      const record: Record<string, unknown> = {};
      for (const [key, value] of first) put(record, key as string, value);
      return record;
    }
    case "ArrayBuffer":
      if (bytes === undefined) break;
      return bytes;
    default: {
      if (!isText(kind) || !Object.hasOwn(VIEWS, kind) || bytes === undefined) break;
      const View = VIEWS[kind as keyof typeof VIEWS] as new (buffer: ArrayBuffer) => object;
      return new View(bytes);
    }
  }
  throw new Error(`a tag that stands for no value: ${nameOf(kind)}`);
}

// ---- The checks of a message ----

type Fields = Record<string, unknown>;

/** What the other side sent in the place of a name, for a message. */
function nameOf(name: unknown): string {
  return isText(name) ? cutText(name, 40) : typeof name;
}

const isCount = (value: unknown, least: number): boolean =>
  Number.isSafeInteger(value) && (value as number) >= least;
const isRecord = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;
const isOffer = (value: unknown): boolean =>
  isRecord(value) &&
  isText(value.id) &&
  isRecord(value.members) &&
  Object.values(value.members).every(isText);

/** The fields of the messages that each side takes. */
const CHECKS: { [S in Side]: Record<Takes[S]["t"], (fields: Fields) => boolean> } = {
  switch: {
    open: ({ after }) => isCount(after, 0),
    call: (call) =>
      isCount(call.id, 1) &&
      isText(call.port) &&
      isText(call.member) &&
      Object.hasOwn(call, "input") &&
      (call.ms === undefined || (typeof call.ms === "number" && call.ms > 0)) &&
      (call.s === undefined || isSlot(call.s)),
    cancel: ({ id }) => isCount(id, 1),
    stream: isStreamMessage,
    alive: () => true,
  },
  uplink: {
    ports: ({ epoch, next, ports }) =>
      isText(epoch) && isCount(next, 1) && isRecord(ports) && Object.values(ports).every(isOffer),
    result: (result) =>
      isCount(result.id, 1) &&
      (result.ok === true
        ? Object.hasOwn(result, "value") && (result.s === undefined || isSlot(result.s))
        : result.ok === false && isWireError(result.error)),
    event: (event) =>
      isCount(event.n, 1) &&
      isText(event.port) &&
      isText(event.event) &&
      Object.hasOwn(event, "payload"),
    missed: ({ count }) => isCount(count, 1),
    leaving: ({ taken }) => isCount(taken, 0),
    left: () => true,
    stream: isStreamMessage,
    alive: () => true,
  },
};

/**
 * Checks a message of a side that has proved itself: that the other one takes its kind, and that it
 * has the fields of that. Whether it comes in its turn is for the taker to check.
 *
 * @param side The side that the message came to.
 * @param message What {@link decodeMessage} gave.
 * @returns The same message.
 * @throws Error that says what is wrong with it.
 */
export function checkMessage<S extends Side>(side: S, message: Fields): Takes[S] {
  const checks: Record<string, (fields: Fields) => boolean> = CHECKS[side];
  const kind = nameOf(message.t);
  const check = Object.hasOwn(checks, kind) ? checks[kind] : undefined;
  if (check === undefined) {
    throw new Error(`the other rack sent a message of a kind that this side doesn't take: ${kind}`);
  }
  if (!check(message)) throw new Error(`the other rack sent a malformed message: ${kind}`);
  return message as unknown as Takes[S];
}

// ---- The bytes of a message ----

/** The fields that hold what devices made, by the kind of the message. */
const VALUES = new Map<unknown, readonly string[]>([
  ["call", ["input"]],
  ["result", ["value", "error"]],
  ["event", ["payload"]],
  ["stream", ["error"]],
]);

/** The most characters of the code, and of the message, of an error that goes without its data. */
const ERROR_MAX = 16_384;
/** As many of each as a message of {@link SMALL} bytes has room for, whatever they are. */
const SHORT_CODE = 100;
const SHORT_MESSAGE = 500;

/**
 * Encodes a message. One with an error always goes: without the error's data, and with at most
 * {@link ERROR_MAX} characters of its code and of its message, when the data can't cross or there
 * is no room for it, and with fewer when there is no room for that either.
 *
 * @param code What a value that can't cross fails with.
 * @param room The most bytes of a message with an error, which takes up to {@link SMALL} without.
 * @throws RackError with `code` for a value that can't cross, and for too large a message.
 */
export function encodeMessage(
  message: Message,
  code: Refusal = "RACK_INVALID_INPUT",
  room = Number.POSITIVE_INFINITY,
): Uint8Array {
  if (!("error" in message)) return encodeWhole(message, code);
  const { error } = message;
  const most = Math.max(room, SMALL);
  const cut = (codes: number, characters: number) =>
    encodeWhole(
      {
        ...message,
        error: { code: cutText(error.code, codes), message: cutText(error.message, characters) },
      },
      code,
    );
  try {
    const bytes = encodeWhole(message, code);
    if (bytes.length <= most) return bytes;
  } catch {
    // The other side still has to hear that the call, or the stream, has failed.
  }
  const bytes = cut(ERROR_MAX, ERROR_MAX);
  return bytes.length <= most ? bytes : cut(SHORT_CODE, SHORT_MESSAGE);
}

function encodeWhole(message: Message, code: Refusal): Uint8Array {
  const plain: Fields = { ...message };
  // The map of the message itself counts too, and so does the slot of a call's or a result's stream.
  const around = Array.isArray(plain.s) ? 2 : 1;
  const walk: Walk = {
    code,
    path: [],
    containers: CONTAINERS_MAX - around,
    bytes: MESSAGE_MAX,
  };
  try {
    for (const field of VALUES.get(message.t) ?? []) {
      if (Object.hasOwn(plain, field)) plain[field] = pack(plain[field], 1, walk);
    }
    // The piece of a stream.
    if (plain.data instanceof ArrayBuffer) plain.data = new Uint8Array(plain.data);
    return encode(plain, LIMITS);
  } catch (error) {
    if (error instanceof RackError && error.code === code) throw error;
    throw new RackError(
      code,
      `the value can't cross to another rack: ${toWireError(error).message}`,
    );
  }
}

/**
 * Decodes a message. Its kind and its fields are for {@link checkMessage} to check.
 *
 * @throws Error that says why the bytes are no message.
 */
export function decodeMessage(bytes: Uint8Array): Fields {
  try {
    const message = decode(bytes, LIMITS);
    if (!isRecord(message)) throw new Error("no map");
    for (const field of VALUES.get(message.t) ?? []) {
      if (Object.hasOwn(message, field)) message[field] = unpack(message[field]);
    }
    if (message.data instanceof Uint8Array) message.data = message.data.buffer;
    return message;
  } catch (error) {
    throw new Error(
      `the other rack sent bytes that aren't a message: ${toWireError(error).message}`,
    );
  }
}

/**
 * Splits a message into WebSocket messages: each has a first byte, 1 when more follow and 0 when
 * not, and behind it {@link PIECE} bytes, or what is left.
 */
export function* piecesOf(bytes: Uint8Array): Generator<Uint8Array> {
  for (let at = 0; ; at += PIECE) {
    const end = Math.min(bytes.length, at + PIECE);
    const more = end < bytes.length;
    const piece = new Uint8Array(end - at + 1);
    piece[0] = more ? 1 : 0;
    piece.set(bytes.subarray(at, end), 1);
    yield piece;
    if (!more) return;
  }
}

/** Puts the pieces of messages together again. */
export class Joiner {
  #pieces: Uint8Array[] = [];
  #size = 0;

  /**
   * Takes the next piece.
   *
   * @param max The most bytes of a message.
   * @returns The bytes of a message once its last piece has come, and `undefined` until then.
   * @throws Error that says what is wrong with the piece.
   */
  push(piece: Uint8Array, max: number): Uint8Array | undefined {
    const more = piece[0] === 1;
    const body = piece.subarray(1);
    if (!more && piece[0] !== 0)
      throw new Error("the other rack sent a piece without its first byte");
    // So a message has few pieces, however they come.
    if (body.length > PIECE || (more && body.length < PIECE)) {
      throw new Error("the other rack sent a piece of another size than its own");
    }
    this.#size += body.length;
    if (this.#size > max) {
      throw new Error(`the other rack sent a message of more than ${max} bytes`);
    }
    if (!more && this.#pieces.length === 0) {
      this.#size = 0;
      return body;
    }
    // A copy, since nothing says that the bytes stay as they are once the handler has returned.
    this.#pieces.push(body.slice());
    if (more) return undefined;
    const whole = new Uint8Array(this.#size);
    let at = 0;
    for (const part of this.#pieces) {
      whole.set(part, at);
      at += part.length;
    }
    this.#pieces = [];
    this.#size = 0;
    return whole;
  }
}
