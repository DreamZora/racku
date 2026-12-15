/**
 * The wire between a chassis bridge and its host: the constants that both share, the envelopes of
 * the one IPC channel between them, the child's first message and its token, the walk that finds
 * what can't cross a process, strings too long for Bun's IPC among it, with the lengths from which
 * it refuses them, the ports and counters that a control request hands over, the errors with
 * which a relay refuses what can't cross, and the length from which the host cuts a log message
 * too long to cross, with the note of the cut, which also ends an error's message that a refusal
 * cuts.
 *
 * ```text
 * rack process                                     child process, one per instance
 *   main thread ── Worker: chassis bridge  ═ IPC ═   main thread: chassis host ── Worker: worker.ts
 * ```
 *
 * The bridge runs in a Worker of the rack's process, and the host on the main thread of the
 * child. Both import this module, and neither imports device code.
 *
 * @decision .agents/decisions/261210_082430-chassis-form.md#how-an-instance-runs
 * @decision .agents/decisions/261210_082430-chassis-form.md#values-that-cross
 * @decision .agents/decisions/261210_082430-chassis-form.md#the-channel
 * @decision .agents/decisions/261210_082430-chassis-form.md#bounds
 * @decision .agents/decisions/261210_142909-chassis-processes.md#how-an-executable-runs-as-a-host
 * @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-childs-build
 * @decision .agents/decisions/261211_025602-chassis-details.md#what-the-relays-check
 * @decision .agents/decisions/261212_043208-chassis-log-data.md#a-message-too-long-to-cross
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#the-bound-on-strings
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#boxed-strings
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#where-the-relays-check
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import racku from "../../package.json" with { type: "json" };
import type { WireError } from "../errors.ts";
import {
  type AnswerMessage,
  type AttachRequest,
  type BootRequest,
  type ControlRequest,
  type NeedLinkRequest,
  SHARED_LENGTH,
} from "../protocol.ts";

/**
 * The argument that makes an executable that `rack compile` made run as a chassis host, when it
 * is the executable's first argument, exactly. Under `bun`, the child runs the host's module and
 * needs no argument.
 *
 * @decision .agents/decisions/261210_142909-chassis-processes.md#how-an-executable-runs-as-a-host
 */
export const HOST_ARGUMENT = "--racku-chassis-host";

/**
 * The variable of the child's environment that carries its channel's token, which the child's
 * first message carries back. It doesn't make an executable run as a host: {@link HOST_ARGUMENT}
 * does.
 */
export const TOKEN_VAR = "RACKU_CHASSIS_TOKEN";

/** How often the host sends the counters of its device's Worker to the bridge, in ms. */
export const COUNTERS_MS = 100;

/** The version of the protocol between the bridge and the host, which a build under `bun` names. */
export const PROTOCOL = 1;

/** A token for a child's channel: 32 random bytes, as 64 hexadecimal digits. */
export function newToken(): string {
  return randomBytes(32).toString("hex");
}

/**
 * Whether `given` is the token `expected`. Tokens of the same length are compared in constant
 * time, as the management endpoint compares its token.
 */
export function sameToken(expected: string, given: string): boolean {
  const wanted = Buffer.from(expected);
  const got = Buffer.from(given);
  return got.length === wanted.length && timingSafeEqual(got, wanted);
}

/**
 * The build of racku under `bun`: its version, the version of the protocol between the bridge
 * and the host, and the revision of the Bun that runs it. A child that `bun upgrade` or a new
 * install started from other files names another build than the rack's, and fails its start.
 * An executable's build is an id that `rack compile` writes into it instead.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-childs-build
 */
export function bunBuild(): string {
  return `racku@${racku.version}/protocol@${PROTOCOL}/bun@${Bun.revision}`;
}

/**
 * The child's first message: the token of its channel, and its build. Every version of racku
 * sends it in this shape, and a bridge ignores its other fields, so that the bridge of any version
 * reads the build of a child of any version.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-childs-build
 */
export interface Hello {
  token: string;
  build: string;
}

/**
 * Whether the child's first message has the shape of a {@link Hello}: an object whose `token` and
 * `build` are text. Its other fields are ignored. A first message of another shape is a wrong
 * first message.
 */
export function isHello(value: unknown): value is Hello {
  return isRecord(value) && typeof value.token === "string" && typeof value.build === "string";
}

/**
 * A control request as it crosses to the child: without the ports and the counters that a boot,
 * a link, and an attach request hand over, which the bridge keeps and the host makes anew.
 */
export type CrossingRequest =
  | Omit<BootRequest, "port" | "gauge">
  | Omit<NeedLinkRequest, "end">
  | Omit<AttachRequest, "end">
  | Exclude<ControlRequest, BootRequest | NeedLinkRequest | AttachRequest>;

/**
 * What the bridge sends the host, one envelope for each message of the channels that it stands in
 * for: the control port, the data channel, and each link, by the backplane's id of the link. `x`
 * lists the `ArrayBuffer`s of `m` that {@link crossing} found, which the host moves to its
 * device's Worker instead of copying them again.
 *
 * The messages of the data channel and the links pass the bridge and the host unread, and the
 * device's Worker host checks them, so their `m` is `unknown` here.
 */
export type ToHost =
  | { k: "control"; m: CrossingRequest | AnswerMessage }
  | { k: "data"; m: unknown; x?: ArrayBuffer[] }
  | { k: "link"; id: number; m: unknown; x?: ArrayBuffer[] };

/**
 * What the host sends the bridge after its first message: the messages of its device's control
 * port, data channel, and links, the counters of its device's Worker every {@link COUNTERS_MS},
 * and the end of that Worker, with its close code and its last uncaught error.
 *
 * The bridge checks a control message with `isControlNotice()`, and passes the messages of the
 * data channel and the links to their receivers, which check them; so their `m` is `unknown`
 * here.
 */
export type ToBridge =
  | { k: "control"; m: unknown }
  | { k: "data"; m: unknown; x?: ArrayBuffer[] }
  | { k: "link"; id: number; m: unknown; x?: ArrayBuffer[] }
  | { k: "counters"; v: Int32Array }
  | { k: "worker"; code: number; error: string };

/**
 * Whether a message that the host sent after its first message is one of its envelopes: of a
 * kind it sends, with the id of a link, buffers to move that are distinct `ArrayBuffer`s, counters
 * of {@link SHARED_LENGTH} `Int32` elements, and a report of its Worker's end with a whole close
 * code and an error's text. The bridge takes a message that fails for a failure of the host,
 * since only a fault of the host, the child's memory, or code that writes to the channel's
 * descriptor sends one.
 *
 * It doesn't check the message that an envelope carries: the bridge checks a control message
 * with `isControlNotice()`, and the receivers of the data channel and the links check theirs.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#what-the-relays-check
 */
export function isToBridge(value: unknown): value is ToBridge {
  if (!isRecord(value)) return false;
  switch (value.k) {
    case "control":
      return true;
    case "data":
      return isBuffers(value.x);
    case "link":
      return isWhole(value.id) && isBuffers(value.x);
    case "counters":
      return value.v instanceof Int32Array && value.v.length === SHARED_LENGTH;
    case "worker":
      return Number.isSafeInteger(value.code) && typeof value.error === "string";
    default:
      return false;
  }
}

/** Whether `value` is absent, or a list of distinct `ArrayBuffer`s that a message can move. */
function isBuffers(value: unknown): value is ArrayBuffer[] | undefined {
  if (value === undefined) return true;
  if (!Array.isArray(value)) return false;
  const seen = new Set<ArrayBuffer>();
  for (let index = 0; index < value.length; index++) {
    const buffer: unknown = value[index];
    if (!(buffer instanceof ArrayBuffer) || seen.has(buffer)) return false;
    seen.add(buffer);
  }
  return true;
}

/**
 * The length, in characters as `length` counts them, from which a string is too long to cross a
 * process: 2^28, 268,435,456. A message that holds one anywhere, as a value, a key of an object or
 * of a map, an item of an array or of a set, an error's message, stack, or source, or a
 * `DOMException`'s name, can't cross.
 * Bun 1.4.4's `send()` passes a string of 2^30 - 1 characters or more, at both widths, as a value
 * and as a key, and its receiver throws as it takes it, uncaught, which ends a relay. The bound
 * lies four times below that. It rests on what Bun's IPC carries on each system and in each
 * release, so a minor or a patch version may lower it.
 *
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#the-bound-on-strings
 */
export const STRING_TOO_LONG = 2 ** 28;

/**
 * The characters, in all, from which a message's boxed strings, the objects that `new String()`
 * and `Object()` of a string make, are too long to cross a process: 2^16, 65,536. Bun's IPC lists a
 * boxed string's characters as its keys before it serializes it, so `send()` costs time and memory
 * for each of them, as for an array of as many items, where a string itself costs only its bytes.
 * A boxed string that a message holds twice counts once, as Bun sends it once. The bound rests on
 * that cost on each system and in each release, so a minor or a patch version may lower it.
 *
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#boxed-strings
 */
export const BOXED_TOO_LONG = 2 ** 16;

/**
 * The lengths from which {@link crossing} refuses a message's strings: one string of `string`
 * characters or more, or boxed strings of `boxed` characters or more in all. The relays walk with
 * {@link STRING_BOUNDS}, the decision's lengths. Only tests pass others, such as smaller ones of a
 * few thousand characters, so that they hold no long string. A `string` above
 * {@link CUT_LOG_MESSAGE_MAX} lets the error's message that a refusal cuts cross.
 *
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#tests
 */
export interface StringBounds {
  /** The length from which one string can't cross: {@link STRING_TOO_LONG}. */
  readonly string: number;
  /** The characters in all from which boxed strings can't cross: {@link BOXED_TOO_LONG}. */
  readonly boxed: number;
}

/** The lengths with which the relays walk: {@link STRING_TOO_LONG} and {@link BOXED_TOO_LONG}. */
export const STRING_BOUNDS: StringBounds = Object.freeze({
  string: STRING_TOO_LONG,
  boxed: BOXED_TOO_LONG,
});

/**
 * Visits a value of a message, and says whether it fits: a string does when it is shorter than
 * the bound on strings, and any other value does. An object that the walk hasn't met goes on its
 * stack.
 */
type Visit = (child: unknown) => boolean;

/**
 * The `ArrayBuffer`s of a message that is to cross a process, each once, or `undefined` when the
 * message holds a value that can't cross:
 * - a `SharedArrayBuffer`, a typed array or a `DataView` on one, or a `Blob`, which a `File` and
 *   `Bun.file()` are too, which Bun's IPC would copy, or empty, without an error;
 * - a string of `bounds.string` characters or more, {@link STRING_TOO_LONG}: Bun's `send()` passes
 *   one of 2^30 - 1 characters, and its receiver throws as it takes it;
 * - boxed strings of `bounds.boxed` characters or more in all, {@link BOXED_TOO_LONG}, for each
 *   character of which Bun's IPC holds the relay's thread.
 *
 * A relay refuses these, by the message's kind. Bun's `send()` refuses other values itself, such
 * as a `WebAssembly.Module`, or a message whose serialized form passes its cap of 2^31 - 1 bytes.
 *
 * It visits every value of the message, at any depth, each object once, with a stack of its own,
 * so it ends for cycles, and for values nested deeper than a recursion could reach: the stack
 * holds at most one entry for each object of the message.
 *
 * It reads what Bun 1.4.4's structured clone carries, as probed: the items of arrays, sparse ones
 * included, and their other own enumerable properties; the own enumerable properties of objects;
 * the keys and values of maps, the values of sets, and the own enumerable properties of both; the
 * buffer behind each view; and a `DOMException`'s message and name, which getters of its
 * prototype read, since neither it nor its clone has an own property. The clone keeps none of the
 * properties added to an error, a boxed primitive, a date, a regular expression, a buffer, or a
 * view, nor an error's `cause`: of an error, only its message and stack, and the line, column, and
 * source of the place where it was thrown, or a stack and a source that code set. The walk reads
 * an error's own properties all the same, its `cause` included, in case a later Bun carries them.
 *
 * It checks the length of each string that it reads, in each of those places, before `send()`:
 * - the message itself, when it is a string;
 * - an array's items, and its other properties' names and values;
 * - the names and values of an object's own enumerable properties;
 * - a map's keys and values, a set's items, and the names and values of the own enumerable
 *   properties of both;
 * - the names and values of an error's own properties, its message, stack, and source among them;
 * - a `DOMException`'s message and name, which its prototype's getters read;
 * - a boxed string's characters, which it adds to the message's sum of them, without listing
 *   them. It visits each object once, so a boxed string that the message holds twice counts once;
 * - a regular expression's source, which Bun 1.4.4 keeps under 2^20 characters, in case a later
 *   Bun takes longer ones.
 *
 * Its time grows with the number of values, not with the length of a buffer or a string, a boxed
 * one included, nor with the holes of a sparse array: it reads each string's length, once. Only a
 * regular expression's source, which its getter writes out, takes time that grows with its
 * pattern, which Bun's serializer copies too.
 *
 * @param value A message as a relay received it: a structured clone, which runs no code of a
 *   device as it is read.
 * @param bounds The lengths from which it refuses strings, {@link STRING_BOUNDS} unless a test
 *   passes others.
 * @returns The buffers that the message holds, itself or behind views, for the receiving relay to
 *   move to their receiver instead of copying them again.
 * @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#where-the-relays-check
 */
export function crossing(
  value: unknown,
  bounds: StringBounds = STRING_BOUNDS,
): ArrayBuffer[] | undefined {
  const buffers: ArrayBuffer[] = [];
  const longest = bounds.string;
  if (typeof value === "string") return value.length < longest ? buffers : undefined;
  if (typeof value !== "object" || value === null) return buffers;
  let boxed = 0;
  const seen = new Set<object>([value]);
  const stack: object[] = [value];
  const visit: Visit = (child) => {
    if (typeof child === "string") return child.length < longest;
    if (typeof child !== "object" || child === null || seen.has(child)) return true;
    seen.add(child);
    stack.push(child);
    return true;
  };
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    // Arrays and plain objects first, the values most messages hold. A relay's realm runs racku's
    // code only, which adds no enumerable property to their prototypes, so `for...in` reads their
    // own properties.
    if (Array.isArray(item)) {
      if (!walkArray(item, visit, longest)) return undefined;
      continue;
    }
    if (Object.getPrototypeOf(item) === Object.prototype) {
      const record = item as Record<string, unknown>;
      for (const key in record) {
        if (key.length >= longest || !visit(record[key])) return undefined;
      }
      continue;
    }
    if (item instanceof ArrayBuffer) {
      buffers.push(item);
      continue;
    }
    if (item instanceof SharedArrayBuffer || item instanceof Blob) return undefined;
    if (ArrayBuffer.isView(item)) {
      const buffer = item.buffer;
      if (buffer instanceof SharedArrayBuffer) return undefined;
      if (!seen.has(buffer)) {
        seen.add(buffer);
        buffers.push(buffer);
      }
      continue;
    }
    // A map and a set carry their own enumerable properties beside their entries.
    if (item instanceof Map) {
      for (const [key, child] of item) {
        if (!visit(key) || !visit(child)) return undefined;
      }
      if (!visitOwn(item, visit, longest)) return undefined;
      continue;
    }
    if (item instanceof Set) {
      for (const child of item) {
        if (!visit(child)) return undefined;
      }
      if (!visitOwn(item, visit, longest)) return undefined;
      continue;
    }
    // A boxed primitive carries its value only. The indices of a `String` object are its
    // characters, which the walk counts by the string's length, without listing them, so that its
    // time doesn't grow with the string's length; Bun's IPC lists them, at a cost for each.
    // @decision .agents/decisions/261212_081412-strings-across-a-process.md#boxed-strings
    if (item instanceof String) {
      const length = item.length;
      boxed += length;
      if (length >= longest || boxed >= bounds.boxed) return undefined;
      continue;
    }
    if (item instanceof Number || item instanceof Boolean || item instanceof BigInt) continue;
    // A `DOMException` has no own property, in Bun 1.4.4 as in its clone, which carries its
    // message and its name as text that getters of its prototype read, so the loop over an
    // error's own properties below reads neither. The decision's list of where the relays check
    // misses them, and its bound holds wherever a message holds such a string. The getters are
    // built-ins of the relay's realm, and a clone is a `DOMException` only when it was made of
    // one, so they don't throw.
    // @decision .agents/decisions/261212_081412-strings-across-a-process.md#the-bound-on-strings
    // @decision .agents/decisions/261212_081412-strings-across-a-process.md#where-the-relays-check
    if (
      item instanceof DOMException &&
      (item.message.length >= longest || item.name.length >= longest)
    ) {
      return undefined;
    }
    // An error's own properties include those that aren't enumerable, such as `cause`, which
    // Bun 1.4.4's clone drops, as it drops every property of an error but its message, its stack,
    // and where it was thrown. Any other object, such as a `Date`, has its own enumerable
    // properties read.
    if (item instanceof Error) {
      const record = item as unknown as Record<string, unknown>;
      for (const key of Object.getOwnPropertyNames(item)) {
        if (key.length >= longest || !visit(record[key])) return undefined;
      }
      continue;
    }
    // A regular expression's source, which Bun 1.4.4 keeps under 2^20 characters, in case a later
    // Bun takes longer ones.
    if (item instanceof RegExp && item.source.length >= longest) return undefined;
    if (!visitOwn(item, visit, longest)) return undefined;
  }
  return buffers;
}

/**
 * Visits the names and values of an object's own enumerable properties, whose keys are text, and
 * says whether each fits.
 */
function visitOwn(item: object, visit: Visit, longest: number): boolean {
  const record = item as Record<string, unknown>;
  for (const key of Object.keys(item)) {
    if (key.length >= longest || !visit(record[key])) return false;
  }
  return true;
}

/** How many more holes than items an array may have before {@link walkArray} lists its keys. */
const HOLES = 1024;

/**
 * Visits an array's items, and then its other properties, with their names, which a structured
 * clone carries too, and says whether each fits. It reads the items by their index, which is
 * quick, while the array holds more items than holes. `for...in` then lists the array's keys, its
 * items' first, in order, then the others. A sparse array, one with {@link HOLES} more holes than
 * items, it walks by `for...in` alone, which lists only the items that it holds, whatever its
 * length.
 */
function walkArray(array: unknown[], visit: Visit, longest: number): boolean {
  const record = array as unknown as Record<string, unknown>;
  let items = 0;
  let holes = 0;
  for (let index = 0; index < array.length; index++) {
    const child = array[index];
    if (child === undefined && !(index in array)) {
      holes++;
      if (holes > items + HOLES) {
        // An item that the loop visited is visited again here, and passes at once.
        for (const key in array) {
          if (key.length >= longest || !visit(record[key])) return false;
        }
        return true;
      }
      continue;
    }
    items++;
    if (typeof child === "string") {
      if (child.length >= longest) return false;
    } else if (typeof child === "object" && child !== null) {
      visit(child);
    }
  }
  let passed = 0;
  for (const key in array) {
    if (passed < items) {
      passed++;
      continue;
    }
    if (key.length >= longest || !visit(record[key])) return false;
  }
  return true;
}

/**
 * What the bridge keeps of a control request that hands over a port or the counters: the rack's
 * end of the data channel and the instance's counters, for a boot, and the rack's end of a link,
 * for a link or an attach request.
 */
export type HeldEnds =
  | { op: "boot"; data: MessagePort; gauge: SharedArrayBuffer }
  | { op: "link" | "attach"; link: number; end: MessagePort };

/**
 * Takes the ports and the counters out of a control request, which can't cross a process: the
 * data channel's port and the counters of a boot, and the link's end of a link or an attach
 * request. The bridge keeps them, and relays what each carries. Any other request crosses as it
 * is.
 *
 * @returns The request as it crosses, and what the bridge keeps of it, if anything.
 * @decision .agents/decisions/261210_082430-chassis-form.md#how-an-instance-runs
 */
export function stripPorts(request: ControlRequest): {
  message: CrossingRequest;
  held: HeldEnds | undefined;
} {
  switch (request.op) {
    case "boot": {
      const { port, gauge, ...message } = request;
      return { message, held: { op: "boot", data: port, gauge } };
    }
    case "link":
    case "attach": {
      const { end, ...message } = request;
      return { message, held: { op: request.op, link: request.link, end } };
    }
    default:
      return { message: request, held: undefined };
  }
}

/**
 * What the host keeps of a control request to which it gave new ports and counters: its end of the
 * data channel and a view on the counters that its device's Worker feeds, for a boot, and its end
 * of the link's new channel, for a link or an attach request.
 */
export type HostEnds =
  | { op: "boot"; data: MessagePort; gauge: Int32Array }
  | { op: "link" | "attach"; link: number; end: MessagePort };

/**
 * Gives a control request that crossed the ports and the counters that the bridge took out of it:
 * a new data channel and new counters of {@link SHARED_LENGTH} `Int32` elements for a boot, and a
 * new channel for a link or an attach request. The request gets the Worker's ends, which move
 * with it, and the host keeps the others, on which it relays what the bridge relays.
 *
 * @returns The request for the device's Worker, the ports that move with it, and what the host
 *   keeps, if anything.
 * @decision .agents/decisions/261210_082430-chassis-form.md#how-an-instance-runs
 */
export function restorePorts(message: CrossingRequest): {
  request: ControlRequest;
  transfer: MessagePort[];
  kept: HostEnds | undefined;
} {
  switch (message.op) {
    case "boot": {
      const channel = new MessageChannel();
      const gauge = new SharedArrayBuffer(SHARED_LENGTH * Int32Array.BYTES_PER_ELEMENT);
      return {
        request: { ...message, port: channel.port2, gauge },
        transfer: [channel.port2],
        kept: { op: "boot", data: channel.port1, gauge: new Int32Array(gauge) },
      };
    }
    case "link":
    case "attach": {
      const channel = new MessageChannel();
      return {
        request: { ...message, end: channel.port2 } as NeedLinkRequest | AttachRequest,
        transfer: [channel.port2],
        kept: { op: message.op, link: message.link, end: channel.port1 },
      };
    }
    default:
      return { request: message, transfer: [], kept: undefined };
  }
}

/** The words with which a relay says why it refused a value. */
const CANT_CROSS = "can't cross a process";

/**
 * The error of a call whose input holds a value that can't cross a process, which the relay that
 * would send the call over its channel posts back to the caller, as a failed result.
 *
 * @param where The call's place, as the relay knows it, such as the need or the port.
 */
export function inputError(where: string): WireError {
  return {
    code: "RACK_INVALID_INPUT",
    message: `${where}: the input holds a value that ${CANT_CROSS}`,
  };
}

/**
 * The error of a call whose result holds a value that can't cross a process, which the relay that
 * would send the result over its channel sends to the caller in its place.
 *
 * @param where The call's place, as the relay knows it, such as the port.
 */
export function outputError(where: string): WireError {
  return {
    code: "RACK_INVALID_OUTPUT",
    message: `${where}: the output holds a value that ${CANT_CROSS}`,
  };
}

/**
 * The error of a request of the rack that holds a value that can't cross a process, such as a
 * boot whose configuration or a restore whose state holds one, which the bridge answers it with,
 * as the main thread fails a request that can't be cloned.
 *
 * @param where The device, as the bridge knows it.
 * @param what The request: its op, or for a hook, the hook's name.
 */
export function requestError(where: string, what: string): WireError {
  return {
    code: "RACK_INVALID_CONFIG",
    message: `${where}: the ${what} request holds a value that ${CANT_CROSS}`,
  };
}

/**
 * The error of a reply of the device's Worker host whose value can't cross a process, such as a
 * snapshot that holds a `SharedArrayBuffer`, which the host sends the rack in its place, as the
 * Worker host fails a hook whose result can't be cloned.
 *
 * @param what The request that the reply answers: its op, or for a hook, the hook's name.
 */
export function replyError(what: string): WireError {
  return { code: "RACK_HOOK_FAILED", message: `${what} returned a value that ${CANT_CROSS}` };
}

/**
 * The length, in characters, from which the message of a log notice that the host sends toward
 * the rack is too long to cross a process: 2^24. The host cuts such a message to at most
 * {@link CUT_LOG_MESSAGE_MAX} characters before it sends the notice, so that no log entry holds
 * the channel, and the counters that the watchdogs read behind it, for more than a small part of
 * the shortest watchdog timeout, 1,000 ms, and none comes near what Bun 1.4.4's IPC can't carry: a
 * string of 2^30 - 1 characters, which its receiver fails to take, and a message whose strings
 * pass about 2 GiB, for which `send()` throws. The length rests on how much Bun's IPC carries, and
 * how fast, on each system, so a minor or a patch version may lower it.
 *
 * @decision .agents/decisions/261212_043208-chassis-log-data.md#a-message-too-long-to-cross
 */
export const LOG_MESSAGE_TOO_LONG = 2 ** 24;

/**
 * The most characters of a log notice's message that the host cut, {@link MESSAGE_CUT} included,
 * as many as the feed of `events()` keeps of a message too long for its record.
 *
 * @decision .agents/decisions/261212_043208-chassis-log-data.md#a-message-too-long-to-cross
 */
export const CUT_LOG_MESSAGE_MAX = 1_024;

/**
 * The note that ends a log notice's message that the host cut, after the message's first
 * characters and `…`, so that the entry says why its message changed.
 *
 * @decision .agents/decisions/261212_043208-chassis-log-data.md#a-message-too-long-to-cross
 */
export const MESSAGE_CUT = " (message cut: too long to cross a process)";

/** Whether `value` is an object, not an array, whose fields can be read. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether `value` is a safe integer of at least 0, as the ids of links are. */
function isWhole(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}
