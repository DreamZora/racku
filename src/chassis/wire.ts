/**
 * The wire between a chassis bridge and its host: the constants that both share, the envelopes of
 * the one IPC channel between them, the child's first message and its token, the walk that finds
 * what can't cross a process, strings too long for Bun's IPC among it, with the lengths from which
 * it refuses them, and a message whose objects and keys, which it counts, reach the count from
 * which it refuses them, the ports and counters that a control request hands over, the errors with
 * which a relay refuses what can't cross, the most characters of each name that a relay words into
 * those errors and its own warnings, the most characters of a message cut because it is too
 * long to cross, an error's message that a refusal cuts, with the note that ends it, and how the
 * detail of a crash writes a process's exit code.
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
 * @decision .agents/decisions/261211_025602-chassis-details.md#crash-details
 * @decision .agents/decisions/261212_043208-chassis-log-data.md#a-message-too-long-to-cross
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#the-bound-on-strings
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#boxed-strings
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#where-the-relays-check
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#the-bound
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#what-counts
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#where-the-relays-check
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#a-refusals-own-error
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import racku from "../../package.json" with { type: "json" };
import { cutText, type WireError } from "../errors.ts";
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
 * An executable's build is an id that `rack compile` writes into it instead, {@link compiledBuild}.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-childs-build
 */
export function bunBuild(): string {
  return `racku@${racku.version}/protocol@${PROTOCOL}/bun@${Bun.revision}`;
}

/**
 * The build of an executable that `rack compile` makes, which `rack compile` writes into it: an id
 * of its own, `compile@<id>`, after racku's version and the version of the protocol between the
 * bridge and the host, so that a child that an executable replaced under its running rack starts
 * names another build than the rack's, though two compiles of the same app package their firmware
 * under the same hashes.
 *
 * @param id An id that no other compile gives, such as a random UUID.
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-childs-build
 */
export function compiledBuild(id: string): string {
  return `racku@${racku.version}/protocol@${PROTOCOL}/compile@${id}`;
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
 * A boxed string's characters count among a message's keys too, by {@link COUNT_TOO_HIGH}, so
 * boxed strings below this bound add less than 2^16 to that count. This bound stays apart from it:
 * a boxed string's cost is hidden, since it reads as a string, and the string itself carries the
 * same text.
 *
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#boxed-strings
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#boxed-strings
 */
export const BOXED_TOO_LONG = 2 ** 16;

/**
 * The count of a message's objects and keys from which it can't cross a process: 2^22, 4,194,304.
 * Before it serializes a message, Bun's IPC lists the keys of the message's objects, an array's
 * indices among them, and visits each object, in the sender's thread and memory, which at the
 * bridge are the rack's process's; the relays' walk costs something for each item of an array,
 * and Bun's serializer for each index, holes included. Just below the bound, the walk and `send()`
 * held the sending relay up to 8.6 s, and took up to 1.15 GiB beyond the message, by its shape, on
 * the workstation. The bound is a budget, not the edge of a failure: it rests on what Bun's IPC
 * costs on each system and in each release, so a minor or a patch version may lower it.
 *
 * {@link crossing} counts:
 * - each object of the message one, once however often the message holds it, the message itself
 *   among them: arrays, maps, sets, errors, boxed primitives, dates, regular expressions, typed
 *   arrays, and `DataView`s, and a `DOMException`, which has no own property; but each
 *   `ArrayBuffer` two, once, whether the message holds it itself or only behind views;
 * - each index of an array, up to its length, holes included, and each of its other own
 *   enumerable properties, one;
 * - each own enumerable property of any other object, a map and a set among them, and each own
 *   property of an error, enumerable or not, one;
 * - each character of a boxed string one, by the string's length.
 *
 * A map's entries and a set's items count only as the objects among them: what they cost Bun's
 * listing stays in proportion to the maps and sets themselves.
 *
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#the-bound
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#what-counts
 */
export const COUNT_TOO_HIGH = 2 ** 22;

/**
 * The bounds from which {@link crossing} refuses a message: one string of `string` characters or
 * more, boxed strings of `boxed` characters or more in all, or objects and keys whose count reaches
 * `count`. The relays walk with {@link CROSSING_BOUNDS}, the decisions' bounds. Only tests pass
 * others, such as smaller ones of a few thousand, so that they hold no long string and build no
 * large message. A `string` above {@link CUT_LOG_MESSAGE_MAX} lets the error's message that a
 * refusal cuts cross.
 *
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#tests
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#tests
 */
export interface CrossingBounds {
  /** The length from which one string can't cross: {@link STRING_TOO_LONG}. */
  readonly string: number;
  /** The characters in all from which boxed strings can't cross: {@link BOXED_TOO_LONG}. */
  readonly boxed: number;
  /** The count of objects and keys from which a message can't cross: {@link COUNT_TOO_HIGH}. */
  readonly count: number;
}

/**
 * The bounds with which the relays walk: {@link STRING_TOO_LONG}, {@link BOXED_TOO_LONG}, and
 * {@link COUNT_TOO_HIGH}.
 *
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#the-bound-on-strings
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#boxed-strings
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#the-bound
 */
export const CROSSING_BOUNDS: CrossingBounds = Object.freeze({
  string: STRING_TOO_LONG,
  boxed: BOXED_TOO_LONG,
  count: COUNT_TOO_HIGH,
});

/**
 * Visits a value of a message, and says whether it fits: a string does when it is shorter than
 * the bound on strings, and any other value does while the count of the message's objects and keys
 * stays below its bound. An object that the walk hasn't met counts one, an `ArrayBuffer` two, and
 * goes on its stack.
 *
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#what-counts
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#where-the-relays-check
 */
type Visit = (child: unknown) => boolean;

/**
 * The count of a message's objects and keys that a walk has reached, and the count from which it
 * refuses the message, which the walk compares it with each time that it adds to it.
 *
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#what-counts
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#where-the-relays-check
 */
interface Tally {
  count: number;
  readonly bound: number;
}

/**
 * The `ArrayBuffer`s of a message that is to cross a process, each once, or `undefined` when the
 * message holds a value that can't cross, or holds too many objects and keys:
 * - a `SharedArrayBuffer`, a typed array or a `DataView` on one, or a `Blob`, which a `File` and
 *   `Bun.file()` are too, which Bun's IPC would copy, or empty, without an error;
 * - a string of `bounds.string` characters or more, {@link STRING_TOO_LONG}: Bun's `send()` passes
 *   one of 2^30 - 1 characters, and its receiver throws as it takes it;
 * - boxed strings of `bounds.boxed` characters or more in all, {@link BOXED_TOO_LONG}, for each
 *   character of which Bun's IPC holds the relay's thread;
 * - objects and keys whose count reaches `bounds.count`, {@link COUNT_TOO_HIGH}, counted as that
 *   constant says, which Bun's IPC lists one by one before it serializes the message.
 *
 * A relay refuses these, by the message's kind. Bun's `send()` refuses other values itself, such
 * as a `WebAssembly.Module`, or a message whose serialized form passes its cap of 2^31 - 1 bytes.
 *
 * It visits every value of the message, at any depth, each object once, with a stack of its own,
 * so it ends for cycles, and for values nested deeper than a recursion could reach: the stack
 * holds at most one entry for each object of the message, which the count bounds.
 *
 * It reads what Bun 1.4.4's structured clone carries, as probed: the items of arrays, by index up
 * to their length, and their other own enumerable properties; the own enumerable properties of
 * objects; the keys and values of maps, the values of sets, and the own enumerable properties of
 * both; the buffer behind each view; and a `DOMException`'s message and name, which getters of
 * its prototype read, since neither it nor its clone has an own property. The clone keeps none of
 * the properties added to an error, a boxed primitive, a date, a regular expression, a buffer, or
 * a view, nor an error's `cause`: of an error, only its message and stack, and the line, column,
 * and source of the place where it was thrown, or a stack and a source that code set. The walk
 * reads an error's own properties all the same, its `cause` included, in case a later Bun carries
 * them.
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
 * It counts as it reads, and refuses the message as soon as the count reaches `bounds.count`,
 * reading no more of it. Before it reads an array, it compares the array's length with what the
 * count has left, and refuses an array that doesn't fit at once, unread, whatever it holds. Only
 * the listing of an object's own keys, or of an array's other properties, by `for...in` or
 * `Object.keys()`, comes before the walk can count them: it grows with the object, which the relay
 * received whole, and not with the bound.
 *
 * Its time grows with the number of values, and with the length of each array, holes included,
 * which the count bounds; not with the length of a buffer or a string, a boxed one included: it
 * reads each string's length, once. Only a regular expression's source, which its getter writes
 * out, takes time that grows with its pattern, which Bun's serializer copies too. It reads a map by
 * its keys and then its values, and not by the iterator of its entries, which would make a pair for
 * each entry.
 *
 * @param value A message as a relay received it: a structured clone, which runs no code of a
 *   device as it is read.
 * @param bounds The bounds from which it refuses a message, {@link CROSSING_BOUNDS} unless a test
 *   passes others.
 * @returns The buffers that the message holds, itself or behind views, for the receiving relay to
 *   move to their receiver instead of copying them again.
 * @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#where-the-relays-check
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#what-counts
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#where-the-relays-check
 */
export function crossing(
  value: unknown,
  bounds: CrossingBounds = CROSSING_BOUNDS,
): ArrayBuffer[] | undefined {
  const buffers: ArrayBuffer[] = [];
  const longest = bounds.string;
  if (typeof value === "string") return value.length < longest ? buffers : undefined;
  if (typeof value !== "object" || value === null) return buffers;
  let boxed = 0;
  const tally: Tally = { count: 0, bound: bounds.count };
  const seen = new Set<object>();
  const stack: object[] = [];
  const visit: Visit = (child) => {
    if (typeof child === "string") return child.length < longest;
    if (typeof child !== "object" || child === null || seen.has(child)) return true;
    seen.add(child);
    stack.push(child);
    tally.count += child instanceof ArrayBuffer ? 2 : 1;
    return tally.count < tally.bound;
  };
  if (!visit(value)) return undefined;
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    // Arrays and plain objects first, the values most messages hold. A relay's realm runs racku's
    // code only, which adds no enumerable property to their prototypes, so `for...in` reads their
    // own properties.
    if (Array.isArray(item)) {
      if (!walkArray(item, visit, longest, tally)) return undefined;
      continue;
    }
    if (Object.getPrototypeOf(item) === Object.prototype) {
      const record = item as Record<string, unknown>;
      for (const key in record) {
        if (++tally.count >= tally.bound || key.length >= longest || !visit(record[key])) {
          return undefined;
        }
      }
      continue;
    }
    // An `ArrayBuffer` counts two, once, as the walk first meets it: itself, which `visit` counts,
    // or behind a view, below, after which the walk passes the buffer itself as one that it met.
    // So its count doesn't depend on which the walk meets first.
    // @decision .agents/decisions/261215_024251-keys-across-a-process.md#what-counts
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
        tally.count += 2;
        if (tally.count >= tally.bound) return undefined;
      }
      continue;
    }
    // A map and a set carry their own enumerable properties beside their entries. A map's keys and
    // then its values, each alone: the iterator of its entries would make a pair for each, which
    // the collector doesn't free during the walk.
    // @decision .agents/decisions/261215_024251-keys-across-a-process.md#where-the-relays-check
    if (item instanceof Map) {
      for (const key of item.keys()) {
        if (!visit(key)) return undefined;
      }
      for (const child of item.values()) {
        if (!visit(child)) return undefined;
      }
      if (!visitOwn(item, visit, longest, tally)) return undefined;
      continue;
    }
    if (item instanceof Set) {
      for (const child of item) {
        if (!visit(child)) return undefined;
      }
      if (!visitOwn(item, visit, longest, tally)) return undefined;
      continue;
    }
    // A boxed primitive carries its value only. The indices of a `String` object are its
    // characters, which the walk counts by the string's length, without listing them, so that its
    // time doesn't grow with the string's length; Bun's IPC lists them, at a cost for each. They
    // count among the message's keys too, apart from the bound on boxed strings.
    // @decision .agents/decisions/261212_081412-strings-across-a-process.md#boxed-strings
    // @decision .agents/decisions/261215_024251-keys-across-a-process.md#boxed-strings
    if (item instanceof String) {
      const length = item.length;
      boxed += length;
      if (length >= longest || boxed >= bounds.boxed) return undefined;
      tally.count += length;
      if (tally.count >= tally.bound) return undefined;
      continue;
    }
    if (item instanceof Number || item instanceof Boolean || item instanceof BigInt) continue;
    // A `DOMException` has no own property, in Bun 1.4.4 as in its clone, which carries its
    // message and its name as text that getters of its prototype read, so the loop over an
    // error's own properties below reads neither, and it counts one. The decision's list of where
    // the relays check misses them, and its bound holds wherever a message holds such a string.
    // The getters are built-ins of the relay's realm, and a clone is a `DOMException` only when it
    // was made of one, so they don't throw.
    // @decision .agents/decisions/261212_081412-strings-across-a-process.md#the-bound-on-strings
    // @decision .agents/decisions/261212_081412-strings-across-a-process.md#where-the-relays-check
    // @decision .agents/decisions/261215_024251-keys-across-a-process.md#what-counts
    if (
      item instanceof DOMException &&
      (item.message.length >= longest || item.name.length >= longest)
    ) {
      return undefined;
    }
    // An error's own properties include those that aren't enumerable, such as `cause`, which
    // Bun 1.4.4's clone drops, as it drops every property of an error but its message, its stack,
    // and where it was thrown. Each counts one. Any other object, such as a `Date`, has its own
    // enumerable properties read.
    if (item instanceof Error) {
      const record = item as unknown as Record<string, unknown>;
      for (const key of Object.getOwnPropertyNames(item)) {
        if (++tally.count >= tally.bound || key.length >= longest || !visit(record[key])) {
          return undefined;
        }
      }
      continue;
    }
    // A regular expression's source, which Bun 1.4.4 keeps under 2^20 characters, in case a later
    // Bun takes longer ones.
    if (item instanceof RegExp && item.source.length >= longest) return undefined;
    if (!visitOwn(item, visit, longest, tally)) return undefined;
  }
  return buffers;
}

/**
 * Visits the names and values of an object's own enumerable properties, whose keys are text,
 * counting each, and says whether each fits.
 */
function visitOwn(item: object, visit: Visit, longest: number, tally: Tally): boolean {
  const record = item as Record<string, unknown>;
  for (const key of Object.keys(item)) {
    if (++tally.count >= tally.bound || key.length >= longest || !visit(record[key])) return false;
  }
  return true;
}

/**
 * Visits an array's items, and then its other properties, with their names, which a structured
 * clone carries too, and says whether each fits.
 *
 * Before it reads any of the array, it compares the array's length, holes included, with what
 * the count has left, and refuses an array that doesn't fit, unread. One that fits adds its
 * length to the count, each index one, and is read by index up to it: only the objects among its
 * items add more, each as the walk meets it. `for...in` then lists the array's keys, its items'
 * first, in order, which the length counted and which it passes over, then the others, which
 * count one each. For an array with a hole, `for...in` lists every key before it gives the first,
 * so a count couldn't stop that listing: the length bounds it instead.
 *
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#what-counts
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#where-the-relays-check
 */
function walkArray(array: unknown[], visit: Visit, longest: number, tally: Tally): boolean {
  const length = array.length;
  if (length >= tally.bound - tally.count) return false;
  tally.count += length;
  const record = array as unknown as Record<string, unknown>;
  let items = 0;
  for (let index = 0; index < length; index++) {
    const child = array[index];
    if (child === undefined && !(index in array)) continue;
    items++;
    if (typeof child === "string") {
      if (child.length >= longest) return false;
    } else if (typeof child === "object" && child !== null) {
      if (!visit(child)) return false;
    }
  }
  let passed = 0;
  for (const key in array) {
    if (passed < items) {
      passed++;
      continue;
    }
    if (++tally.count >= tally.bound || key.length >= longest || !visit(record[key])) return false;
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
 * The most characters of each name that a relay words into a text of its own, the last of them
 * `…` where the relay cut it, by `cutText()`: a device's, a need's, a port's, or a member's in the
 * errors of its refusals that name a place, and a device's or an event's in its own warnings. A
 * device declares its names with no bound on their length, and a relay sends a refusal's error
 * without walking it again, and the rack's main thread logs a relay's warning whole. So each
 * relay cuts each name before it joins it into a text: a cut of the joined text would copy the
 * whole of it first. A name of 1,024 characters or fewer stays whole.
 *
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#log-notices-and-the-relays-own-entries
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#a-refusals-own-error
 */
export const NAME_MAX = 1_024;

/**
 * The place of a refused message as the errors of refusals word it: each of its names cut to
 * {@link NAME_MAX} characters, and joined with `.`, as `<device>.<port>` is written.
 */
function placeOf(where: readonly string[]): string {
  return where.map((name) => cutText(name, NAME_MAX)).join(".");
}

/**
 * The error of a call whose input holds a value that can't cross a process, or whose objects and
 * keys reach the count from which the walk refuses them, which the relay that would send the call
 * over its channel posts back to the caller, as a failed result.
 *
 * Its message holds at most {@link NAME_MAX} characters of each name of the place, beside racku's
 * own 52 characters and a dot between names: at most 2,101 characters for a place of two names,
 * whatever names a device declares, so that it crosses.
 *
 * @param where The names of the call's place, in order, whole, as the relay knows them, such as a
 *   device's and a port's, or a need's.
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#a-refusals-own-error
 */
export function inputError(where: readonly string[]): WireError {
  return {
    code: "RACK_INVALID_INPUT",
    message: `${placeOf(where)}: the input holds a value that ${CANT_CROSS}`,
  };
}

/**
 * The error of a call whose result holds a value that can't cross a process, or whose objects and
 * keys reach the count from which the walk refuses them, which the relay that would send the
 * result over its channel sends to the caller in its place.
 *
 * Its message holds at most {@link NAME_MAX} characters of each name of the place, beside racku's
 * own 53 characters and a dot between names: at most 2,102 characters for a place of two names,
 * whatever names a device declares, so that it crosses.
 *
 * @param where The names of the call's place, in order, whole, as the relay knows them, such as a
 *   device's and a port's.
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#a-refusals-own-error
 */
export function outputError(where: readonly string[]): WireError {
  return {
    code: "RACK_INVALID_OUTPUT",
    message: `${placeOf(where)}: the output holds a value that ${CANT_CROSS}`,
  };
}

/**
 * The error of a request of the rack that holds a value that can't cross a process, or whose
 * objects and keys reach the count from which the walk refuses them, such as a boot whose
 * configuration or a restore whose state holds one, which the bridge answers it with, as the main
 * thread fails a request that can't be cloned.
 *
 * Its message holds at most {@link NAME_MAX} characters of each name of the place, the device's,
 * beside the request's name and racku's own 55 characters: at most 1,089 characters with a name
 * of a request of the rack's, of at most 10 characters, such as `deactivate`. The relay takes that
 * name from the request, which only the rack's main thread sends, so it doesn't cut it.
 *
 * @param where The names of the request's place, whole, as the bridge knows them: the device's.
 * @param what The request: its op, or for a hook, the hook's name.
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#a-refusals-own-error
 */
export function requestError(where: readonly string[], what: string): WireError {
  return {
    code: "RACK_INVALID_CONFIG",
    message: `${placeOf(where)}: the ${what} request holds a value that ${CANT_CROSS}`,
  };
}

/**
 * The error of a reply of the device's Worker host whose value can't cross a process, such as a
 * snapshot that holds a `SharedArrayBuffer`, which the host sends the rack in its place, as the
 * Worker host fails a hook whose result can't be cloned. It names no place: only the request that
 * the reply answers, as the host forwarded it, a name of the rack's.
 *
 * @param what The request that the reply answers: its op, or for a hook, the hook's name.
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#a-refusals-own-error
 */
export function replyError(what: string): WireError {
  return { code: "RACK_HOOK_FAILED", message: `${what} returned a value that ${CANT_CROSS}` };
}

/**
 * The most characters of a message cut because it is too long to cross a process,
 * {@link MESSAGE_CUT} included, as many as the feed of `events()` keeps of a message too long for
 * its record. No log message is so cut: the host drops a log notice whose message passes the bound
 * of a log entry's message, to which the Worker host cuts every message. The length and the note
 * stay for the cut of an error's message that can't cross, which the decision on the strings that
 * Bun's IPC can't carry has the relays make.
 *
 * @decision .agents/decisions/261212_043208-chassis-log-data.md#a-message-too-long-to-cross
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#the-chassis-form
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#an-error-whose-message-cant-cross
 */
export const CUT_LOG_MESSAGE_MAX = 1_024;

/**
 * The note that ends a message cut because it is too long to cross a process, after the message's
 * first characters and `…`, so that the message says why it changed.
 *
 * @decision .agents/decisions/261212_043208-chassis-log-data.md#a-message-too-long-to-cross
 */
export const MESSAGE_CUT = " (message cut: too long to cross a process)";

/**
 * A process's exit code as the detail of a crash, and the log's entry of a child's exit, write
 * it: a code from 0 to 255 in decimal, and any other, which Windows gives for a crash, such as
 * `0xC0000005` for an access violation, in hexadecimal as an unsigned 32-bit value, as Windows
 * documents such codes, whether Bun gives it signed or not.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#crash-details
 */
export function exitCodeText(code: number): string {
  if (Number.isInteger(code) && code >= 0 && code <= 255) return String(code);
  return `0x${(code >>> 0).toString(16).toUpperCase().padStart(8, "0")}`;
}

/** Whether `value` is an object, not an array, whose fields can be read. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether `value` is a safe integer of at least 0, as the ids of links are. */
function isWhole(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}
