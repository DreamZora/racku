/**
 * Structured errors that survive the backplane, and the reported form in which the rack's reports
 * hold them.
 *
 * `Error` loses custom properties under structured clone, so errors cross threads as plain
 * {@link WireError} objects and are revived into {@link RackError} on arrival. A report holds an
 * error in its reported form, which {@link reportedText} makes: what JSON writes of it, within a
 * bound, by one rule for values that JSON can't write, which the log and the feed share. The same
 * encoder writes a device's log data in the device's thread, within a bound of its own, as
 * {@link writeLogData} does. A log entry's message, and a device's text that the rack joins into a
 * message or an error of its own, are cut to a bound of their own, as {@link cutMessage} cuts them.
 *
 * @decision .agents/decisions/261116_024226-backplane-links.md#error-model
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#the-reported-form-of-an-error
 * @decision .agents/decisions/261211_073412-device-log-data.md#a-devices-thread-writes-its-log-data
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#the-bound
 */
import type { ReportedError } from "./reports.ts";

/** The framework's error codes, which {@link RackErrorCode} names. */
export const RACK_CODES = [
  "RACK_TIMEOUT",
  "RACK_CANCELLED",
  "RACK_LINK_DOWN",
  "RACK_NO_ROUTE",
  "RACK_INVALID_INPUT",
  "RACK_INVALID_OUTPUT",
  "RACK_INVALID_CONFIG",
  "RACK_DEVICE_FAULT",
  "RACK_OVERLOADED",
  "RACK_MANIFEST",
  "RACK_SWAP_REJECTED",
  "RACK_HOOK_FAILED",
] as const;

/**
 * Framework error codes. Device-defined codes must not start with `RACK_`, except
 * `RACK_OVERLOADED`, which a device may throw for a limit of its own.
 *
 * @decision .agents/decisions/261117_063228-bounded-backlogs.md#bounded-calls
 */
export type RackErrorCode = (typeof RACK_CODES)[number];

/** Plain-object form of an error as it travels between threads. */
export interface WireError {
  code: string;
  message: string;
  data?: unknown;
}

/**
 * On the prototype of every copy of {@link RackError}, by which each copy knows the errors of the
 * others. Firmware in an executable takes `racku` and `racku/std` from its Worker host, and holds a
 * copy of its own of what `racku/ai` imports of racku, this module included.
 *
 * @decision .agents/decisions/261120_011627-single-executables.md#compiling-a-rack
 */
const RACK_ERROR: unique symbol = Symbol.for("racku.error");

/**
 * An error with a stable code and optional structured-cloneable data.
 *
 * Devices throw `RackError` to give callers a code they can branch on; any other thrown
 * value reaches the caller as `RACK_DEVICE_FAULT`.
 */
export class RackError extends Error {
  /**
   * Has `instanceof RackError` hold for the errors of every copy of racku in the process, whose
   * codes and data cross the backplane then. A class that extends this one keeps to its own.
   */
  static override [Symbol.hasInstance](value: unknown): boolean {
    // biome-ignore lint/complexity/noThisInStatic: `this` is the class that `instanceof` names.
    if (this !== RackError) return Function.prototype[Symbol.hasInstance].call(this, value);
    if (typeof value !== "object" || value === null) return false;
    // Only along the prototypes, as `instanceof` goes: a property of the value itself says nothing.
    let prototype = Object.getPrototypeOf(value);
    while (prototype !== null && !Object.hasOwn(prototype, RACK_ERROR)) {
      prototype = Object.getPrototypeOf(prototype);
    }
    return prototype !== null;
  }

  /** Stable machine-readable code, `RACK_*` for framework errors. */
  readonly code: string;
  /** Optional structured-cloneable details. */
  readonly data: unknown;

  /**
   * @param code Error code; device codes must not start with `RACK_`, except `RACK_OVERLOADED`.
   * @param message Human-readable message.
   * @param data Optional structured-cloneable details; dropped at the backplane if not cloneable.
   */
  constructor(code: RackErrorCode | (string & {}), message: string, data?: unknown) {
    super(message);
    this.name = "RackError";
    this.code = code;
    this.data = data;
  }
}

Object.defineProperty(RackError.prototype, RACK_ERROR, { value: true });

/**
 * Reports whether a value is a {@link RackError} instance.
 *
 * Errors from another thread arrive as {@link WireError} objects; revive them with
 * {@link fromWireError} before testing them.
 *
 * @param value Any caught value.
 * @returns `true` when the value is a `RackError`.
 */
export function isRackError(value: unknown): value is RackError {
  return value instanceof RackError;
}

/**
 * Converts any thrown value into its wire form.
 *
 * `RackError`s keep their code and data; anything else becomes `RACK_DEVICE_FAULT` with
 * the original message. Data that cannot be structured-cloned is dropped. The code and the
 * message are always text, as a `RackError` whose code isn't text counts as anything else.
 *
 * @param error The caught value.
 * @returns A structured-cloneable error object.
 */
export function toWireError(error: unknown): WireError {
  if (error instanceof RackError && typeof error.code === "string") {
    const wire: WireError = { code: error.code, message: messageText(error.message) };
    if (error.data !== undefined && isCloneable(error.data)) wire.data = error.data;
    return wire;
  }
  const message = error instanceof Error ? messageText(error.message) : describeThrown(error);
  return { code: "RACK_DEVICE_FAULT", message };
}

/**
 * An error's message as text. Code can set the message to any value, and one that isn't text
 * would fail at the other end: the main thread drops such a reply, and the `Error` constructor
 * of {@link fromWireError} throws for an object without a primitive conversion.
 *
 * @decision .agents/decisions/261210_082430-chassis-form.md#evidence
 */
function messageText(message: unknown): string {
  if (typeof message === "string") return message;
  // An error made without a message has the empty one, as one revived from undefined did.
  return message === undefined ? "" : describeThrown(message);
}

function describeThrown(value: unknown): string {
  try {
    return String(value);
  } catch {
    // `String()` throws for values without a primitive conversion, such as
    // `Object.create(null)`; the `[object Type]` tag keeps the conversion total.
    return Object.prototype.toString.call(value);
  }
}

/**
 * Revives a wire error into a {@link RackError}.
 *
 * @param wire The plain error object received from another thread.
 * @returns A `RackError` with the same code, message, and data.
 */
export function fromWireError(wire: WireError): RackError {
  return new RackError(wire.code, wire.message, wire.data);
}

/**
 * The code under which the caller's side of a call counts its failure: that of a `RackError`, and
 * `RACK_INVALID_INPUT` for anything else, since only reading the call's input threw that, as a
 * getter does, before the call went out.
 *
 * @param error What the caller gets.
 * @returns The code.
 */
export function failureCode(error: unknown): string {
  return error instanceof RackError ? error.code : "RACK_INVALID_INPUT";
}

/**
 * Reports whether a value survives `structuredClone`.
 *
 * @param value The value to test.
 * @returns `true` when cloning does not throw.
 */
export function isCloneable(value: unknown): boolean {
  try {
    structuredClone(value);
    return true;
  } catch {
    // DataCloneError: the value holds functions, symbols, or other uncloneable parts.
    return false;
  }
}

// ---- The rule for values that JSON can't write ----

/**
 * The replacer of `JSON.stringify` with which racku writes data: a `bigint`, which JSON can't
 * hold, and a boxed BigInt, such as `Object(1n)`, as a string of its digits followed by `n`. The
 * log, `--log json`, the feed of recent events, the reports, and the agent loop of racku/ai share
 * it.
 *
 * @param _key The key of the value, which the replacer doesn't use.
 * @param value The value to write.
 * @returns The value, or for a `bigint`, boxed or not, its digits followed by `n`.
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#what-the-rule-writes
 * @decision .agents/decisions/261124_055114-rack-dashboard.md#the-rack-keeps-its-recent-events
 */
export function bigints(_key: string, value: unknown): unknown {
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "object" && value !== null) {
    const boxed = boxedBigint(value);
    if (boxed !== undefined) return `${boxed}n`;
  }
  return value;
}

/**
 * The `bigint` of a boxed BigInt; `undefined` for any other object. Its tag is a cheap test, which
 * comes first, so that the check that `Symbol.toStringTag` can't forge runs only for an object
 * with that tag.
 *
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#what-the-rule-writes
 */
function boxedBigint(value: object): bigint | undefined {
  if (Object.prototype.toString.call(value) !== "[object BigInt]") return undefined;
  return unboxed(BigInt.prototype.valueOf, value);
}

/** What `valueOf` of a boxed primitive's prototype gives for `value`; `undefined` when it refuses. */
function unboxed<T>(unbox: (this: unknown) => T, value: object): T | undefined {
  try {
    return unbox.call(value);
  } catch {
    // A forged tag: the value isn't a boxed primitive of that kind.
    return undefined;
  }
}

/**
 * The text of data that JSON can't write, such as cyclic data, as the log and the feed write it:
 * its `String()`, or its `[object <Type>]` tag when `String()` throws. It never throws.
 *
 * @param data The data.
 * @returns Its text; `undefined` for a value that has neither, which only code in the rack's
 *   process can give, such as a revoked proxy.
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#what-the-rule-writes
 * @decision .agents/decisions/261124_055114-rack-dashboard.md#the-rack-keeps-its-recent-events
 */
export function detailText(data: unknown): string | undefined {
  try {
    return String(data);
  } catch {
    // `String()` throws for a value without a conversion to a primitive, such as
    // `Object.create(null)`, and for an array too deep to join; the tag still names its type.
  }
  return tagOf(data);
}

/** A value's `[object <Type>]` tag; `undefined` when even that throws, as for a revoked proxy. */
function tagOf(value: unknown): string | undefined {
  try {
    return Object.prototype.toString.call(value);
  } catch {
    // Only code in the rack's process gives such a value; it has no text.
    return undefined;
  }
}

/**
 * Data as the rule writes it, as JSON parses it back: plain objects, arrays, strings, finite
 * numbers, booleans, and `null`. A `bigint`, boxed or not, becomes its digits followed by `n`;
 * data that JSON can't write even so, such as cyclic data, its text. Its work isn't bounded: the
 * reports bound theirs with {@link reportedText}.
 *
 * @param data Any data.
 * @returns What the rule writes of it; `undefined` when JSON writes nothing of it, as for a
 *   function, or when it has no text.
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#rackuai
 */
export function writtenData(data: unknown): unknown {
  let json: string | undefined;
  try {
    json = JSON.stringify(data, bigints);
  } catch {
    // Data that JSON can't write even so, such as cyclic data, is written as its text.
    return detailText(data);
  }
  return json === undefined ? undefined : JSON.parse(json);
}

// ---- The reported form ----

/**
 * The most characters of an error in its reported form, as JSON. A longer one loses its data,
 * then the end of its message.
 *
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#the-bound
 */
export const REPORTED_MAX = 4_096;

/**
 * The most characters of the code of an error that doesn't fit {@link REPORTED_MAX} without its
 * data, the last of them `…`, so that its message keeps more than half of the bound. Only a
 * device gives a longer code.
 *
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#the-bound
 */
export const REPORTED_CODE_MAX = 256;

/** The smallest magnitude of a `bigint` whose digits alone pass {@link REPORTED_MAX}. */
const BIGINT_LIMIT = 10n ** 4_096n;

/** The characters of `,"data":`, which come before an error's data. */
const DATA_KEY = 8;

/** The characters of `,"cut":true`. */
const CUT_KEY = 11;

/** The reported form of an error that this module failed to make, which only a defect gives. */
const UNKNOWN = '{"code":"RACK_DEVICE_FAULT","message":"","cut":true}';

/** What {@link measureReported} counts of the work to make an error's reported form. */
export interface ReportedWork {
  /**
   * The values that it visited: those that JSON handed its replacer as it encoded the error's
   * data, and those that the making of a text visited.
   */
  visits: number;
  /** The length of the longest text that it made: JSON's output, a `bigint`'s digits, or a text. */
  longest: number;
}

/**
 * Makes the reported form of an error, as the JSON text that the rack keeps: `{ code, message,
 * data?, cut? }`, at most {@link REPORTED_MAX} characters, which JSON always parses back.
 *
 * - It takes the error as the rack has it: a caught `RackError`; any other thrown value, which
 *   becomes `RACK_DEVICE_FAULT` with its message, as {@link toWireError} makes it; or an error in
 *   its reported form, a plain object with a `code` and a `message` that are text, which it
 *   returns as it is, its `cut` included, so that it is idempotent.
 * - It writes the data by the rule of {@link bigints}: a `bigint`, boxed or not, as its digits
 *   followed by `n`, everything else as JSON writes it, and data that JSON can't write even so,
 *   such as cyclic data, as its text.
 * - A longer error loses its data, and carries `cut: true`; then a code longer than
 *   {@link REPORTED_CODE_MAX} characters is cut, and then the end of its message, never between the
 *   two halves of a character outside the Basic Multilingual Plane.
 * - Its work grows with the bound, not with the error: it charges each value of the data before
 *   JSON writes it, and stops once the data can't fit beside the code and the message, so it
 *   visits about {@link REPORTED_MAX} values at most. It reads the code and the message only as
 *   far as the bound. Two kinds of work grow with the data: JSON's enumeration of the keys of the
 *   objects on one path, and the text of a `RegExp` or an `Error` in a text.
 *
 * It never throws, whatever it is given.
 *
 * @param error The error.
 * @param max The most characters of its JSON, {@link REPORTED_MAX} by default. The Worker host
 *   gives less for the error in an entry of its own, which shares the bound of a device's log data
 *   with the entry's other fields; 300 or more, so that a code cut to {@link REPORTED_CODE_MAX}
 *   fits.
 * @returns The JSON text of its reported form.
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#the-reported-form-of-an-error
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#what-the-rule-writes
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#the-bound
 * @decision .agents/decisions/261211_073412-device-log-data.md#a-devices-thread-writes-its-log-data
 */
export function reportedText(error: unknown, max = REPORTED_MAX): string {
  return writeReported(error, { visits: 0, longest: 0 }, Math.min(max, REPORTED_MAX));
}

/**
 * The reported form of an error, as an object of the caller's own, parsed from
 * {@link reportedText}.
 *
 * @param error The error.
 * @param max The most characters of its JSON, as {@link reportedText} takes it.
 * @returns Its reported form.
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#the-reported-form-of-an-error
 */
export function reportedError(error: unknown, max = REPORTED_MAX): ReportedError {
  return JSON.parse(reportedText(error, max)) as ReportedError;
}

/**
 * The reported form of an error with the work that it took, for the tests of its bound. racku's
 * entry points don't export it.
 *
 * @param error The error.
 * @returns The JSON text of its reported form, and the values visited and the longest text made.
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#tests
 */
export function measureReported(error: unknown): { text: string; work: ReportedWork } {
  const work: ReportedWork = { visits: 0, longest: 0 };
  return { text: writeReported(error, work, REPORTED_MAX), work };
}

// ---- A device's log data ----

/**
 * The most characters of a device's log data, as JSON. Longer data is cut: its entry carries
 * `cut: true` instead, without data.
 *
 * @decision .agents/decisions/261211_073412-device-log-data.md#a-devices-thread-writes-its-log-data
 * @decision .agents/decisions/261211_073412-device-log-data.md#bounds
 */
export const LOG_DATA_MAX = 4_096;

/**
 * What a log entry carries of its data, as the Worker host posts it: the data's JSON text, of at
 * most {@link LOG_DATA_MAX} characters, or `cut: true` without data; neither when JSON writes
 * nothing of the data, as for a function.
 */
export interface WrittenLogData {
  data?: string;
  cut?: true;
}

/**
 * Writes a device's log data, or that of the Worker host's own entries, in the device's thread,
 * before the host posts the entry: from the values themselves, not a clone of them, by the rule of
 * the reported form, within {@link LOG_DATA_MAX} characters of JSON.
 *
 * - Each value pays the budget before JSON writes it, a typed array its number of elements and a
 *   `bigint` its digits, and the writing stops once the data can no longer fit, so it visits about
 *   {@link LOG_DATA_MAX} values at most. Beyond the budget, its work holds what JSON does before
 *   the budget can stop it: the data's own `toJSON` methods and getters, JSON's enumeration of the
 *   keys of the objects on one path, and the text of a `RegExp` or an `Error` in a text.
 * - Data that JSON can't write even so, such as cyclic data, is written as its text, or its tag
 *   when `String()` throws, within the same budget.
 * - JSON calls the data's own `toJSON`, such as a `Buffer`'s, and writes the enumerable fields of
 *   its own that an `Error`, a `RegExp`, a typed array, a `DataView`, an `ArrayBuffer`, a
 *   `SharedArrayBuffer`, or a `Blob` has, which a clone of them drops.
 *
 * It never throws, whatever the data does.
 *
 * @param data The data that a device gave `ctx.log`, or the host gave an entry of its own.
 * @returns The data's JSON text when it fits; `cut: true` when it doesn't, or its writing spent
 *   the budget, or it has no text; nothing when JSON writes nothing of it.
 * @decision .agents/decisions/261211_073412-device-log-data.md#a-devices-thread-writes-its-log-data
 * @decision .agents/decisions/261211_073412-device-log-data.md#values-that-json-writes-otherwise-than-their-clone
 */
export function writeLogData(data: unknown): WrittenLogData {
  return writeLog(data, { visits: 0, longest: 0 });
}

/**
 * A device's log data as {@link writeLogData} writes it, with the work that it took, for the tests
 * of its bound. racku's entry points don't export it.
 *
 * @param data The data.
 * @returns What a log entry carries of it, and the values visited and the longest text made.
 * @decision .agents/decisions/261211_073412-device-log-data.md#tests
 */
export function measureLogData(data: unknown): { written: WrittenLogData; work: ReportedWork } {
  const work: ReportedWork = { visits: 0, longest: 0 };
  return { written: writeLog(data, work), work };
}

function writeLog(data: unknown, work: ReportedWork): WrittenLogData {
  if (data === undefined) return {};
  try {
    const written = dataJson(data, LOG_DATA_MAX, work);
    if (written === undefined) return {};
    return written !== null && written.length <= LOG_DATA_MAX ? { data: written } : { cut: true };
  } catch {
    // Only a defect of this module gets here: the data is cut, so that ctx.log still doesn't throw.
    return { cut: true };
  }
}

/**
 * A text cut to `max` characters, the last of them `…`, never between the two halves of a
 * character outside the Basic Multilingual Plane; a text that fits stays as it is.
 *
 * @param text Any text.
 * @param max The most characters it keeps, 2 or more.
 * @returns The text, cut when it was longer.
 */
export function cutText(text: string, max: number): string {
  return text.length <= max ? text : cutAt(text, max - 1);
}

// ---- A log entry's message ----

/**
 * The most characters of a log entry's message, whoever makes the entry: a device through
 * `ctx.log`, its Worker host, a `chassis` relay, the rack, the management endpoint, or `rack start`
 * and `rack dev`. It bounds as well a device's text that the rack joins into a message or an error
 * of its own: an error's message, a crash's report, a hot-plug file's reason, a watchdog's name,
 * and a listener's host name. A longer text keeps its start, as {@link cutMessage} cuts it.
 *
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#the-bound
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#bounds
 */
export const LOG_MESSAGE_MAX = 16_384;

/**
 * A text cut to {@link LOG_MESSAGE_MAX} characters, as {@link cutText} cuts it: its first 16,383
 * characters and `…`, or its first 16,382 and `…` when the 16,383rd is the first half of a pair of
 * surrogates. A text that fits comes back as it is.
 *
 * The cut is a text of its own, which holds its own characters only. Bun keeps a slice of a text
 * as a view of that text, and a text joined of others, such as with a template, as its parts,
 * until something reads its characters; a cut so made holds the whole text that it was cut from
 * while it lives. So this cut copies the characters that it keeps into a text of its own, as an
 * array's elements are joined, and a cut that the rack keeps, or builds an error or a line of,
 * holds at most the bound. Reading a character of a cut made with a template would flatten it
 * too, but an optimizing compiler drops such a read, whose value nothing uses.
 *
 * @param text Any text.
 * @returns The text, or its cut.
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#the-bound
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
 */
export function cutMessage(text: string): string {
  if (text.length <= LOG_MESSAGE_MAX) return text;
  return [text.slice(0, cutEnd(text, LOG_MESSAGE_MAX - 1)), "…"].join("");
}

/** The start of a text up to `end`, never between the halves of a pair of surrogates, and `…`. */
function cutAt(text: string, end: number): string {
  return `${text.slice(0, cutEnd(text, end))}…`;
}

/** `end`, or one less when a cut there would fall between the halves of a pair of surrogates. */
function cutEnd(text: string, end: number): number {
  if (
    end > 0 &&
    end < text.length &&
    isHigh(text.charCodeAt(end - 1)) &&
    isLow(text.charCodeAt(end))
  ) {
    return end - 1;
  }
  return end;
}

function isHigh(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

function isLow(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

/** What an error is made of, before it is fitted to the bound. */
interface Parts {
  code: string;
  message: string;
  data: unknown;
  /** The error came cut, or its message was cut as it was read. */
  cut: boolean;
}

/** The reported form of an error within `max` characters, {@link REPORTED_MAX} at most. */
function writeReported(error: unknown, work: ReportedWork, max: number): string {
  try {
    return fitted(partsOf(error, work, max), work, max);
  } catch {
    // Only a defect of this module, or code in the rack's process that throws from a getter of
    // the error itself, gets here; the reported form still holds what it can.
    return UNKNOWN;
  }
}

function partsOf(error: unknown, work: ReportedWork, max: number): Parts {
  if (error instanceof RackError && typeof error.code === "string") {
    return { code: error.code, data: error.data, ...messageOf(error.message, true, work, max) };
  }
  if (isReportedShape(error)) {
    return { code: error.code, message: error.message, data: error.data, cut: error.cut === true };
  }
  const message =
    error instanceof Error
      ? messageOf(error.message, true, work, max)
      : messageOf(error, false, work, max);
  return { code: "RACK_DEVICE_FAULT", data: undefined, ...message };
}

/**
 * An error's message, or the text of a thrown value, as {@link toWireError} makes it, made only as
 * far as the bound, `max`: a message that isn't text is written as its text, within a budget, and
 * when the budget is spent, its start, cut.
 */
function messageOf(
  value: unknown,
  ofError: boolean,
  work: ReportedWork,
  max: number,
): { message: string; cut: boolean } {
  if (typeof value === "string") return { message: value, cut: false };
  // An error made without a message has the empty one.
  if (ofError && value === undefined) return { message: "", cut: false };
  const maker = new TextMaker(new Budget(max, work));
  try {
    return { message: maker.text(value), cut: false };
  } catch (error) {
    if (error === SPENT) return { message: `${maker.out}…`, cut: true };
    // `String()` throws for it, as for an object without a conversion to text: its tag.
  }
  return { message: tagOf(value) ?? "", cut: false };
}

/**
 * Whether a value is an error in its reported form, or in its wire form: a plain object whose
 * `code` and `message` are text, and whose `cut`, when present, is `true`.
 */
function isReportedShape(value: unknown): value is ReportedError {
  if (typeof value !== "object" || value === null || value instanceof Error) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const { code, message, cut } = value as { code?: unknown; message?: unknown; cut?: unknown };
  return (
    typeof code === "string" && typeof message === "string" && (cut === undefined || cut === true)
  );
}

/** The JSON of a text, noted in the work. */
function json(text: string, work: ReportedWork): string {
  const written = JSON.stringify(text);
  if (written.length > work.longest) work.longest = written.length;
  return written;
}

/** The characters of an error's JSON without its data, `{"code":…,"message":…}`, with its `cut`. */
function frame(code: number, message: number, cut: boolean): number {
  return 20 + code + message + (cut ? CUT_KEY : 0);
}

/** The JSON of an error's parts, fitted to the bound, `max`. */
function fitted(parts: Parts, work: ReportedWork, max: number): string {
  const { code, message, data } = parts;
  let cut = parts.cut;
  // A code or a message longer than the bound can't fit whole, so neither is read further.
  if (code.length <= max && message.length <= max) {
    const codeJson = json(code, work);
    const messageJson = json(message, work);
    if (data !== undefined) {
      const room = max - frame(codeJson.length, messageJson.length, cut) - DATA_KEY;
      const written = room > 0 ? dataJson(data, room, work) : null;
      if (written !== undefined) {
        if (written !== null && written.length <= room) {
          return assemble(codeJson, messageJson, written, cut);
        }
        cut = true;
      }
    }
    if (frame(codeJson.length, messageJson.length, cut) <= max) {
      return assemble(codeJson, messageJson, undefined, cut);
    }
  }
  // Still too long without its data: a long code is cut first, then the end of the message.
  const codeJson = json(cutText(code, REPORTED_CODE_MAX), work);
  const room = max - frame(codeJson.length, 0, true);
  return assemble(codeJson, json(fitText(message, room), work), undefined, true);
}

function assemble(code: string, message: string, data: string | undefined, cut: boolean): string {
  const fields = data === undefined ? "" : `,"data":${data}`;
  return `{"code":${code},"message":${message}${fields}${cut ? ',"cut":true' : ""}}`;
}

/**
 * The start of a text whose JSON, with `…` at its end, takes at most `room` characters, quotes
 * included, or the whole text when its JSON fits. It reads the text only as far as the bound.
 */
function fitText(text: string, room: number): string {
  if (text.length <= REPORTED_MAX && JSON.stringify(text).length <= room) return text;
  // The JSON of a start grows with it, once no start ends between the halves of a pair.
  let low = 0;
  let high = Math.min(text.length, REPORTED_MAX);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (JSON.stringify(cutAt(text, middle)).length <= room) low = middle;
    else high = middle - 1;
  }
  return cutAt(text, low);
}

/** Thrown inside the making of a reported form once its budget is spent; it never leaves it. */
const SPENT = new Error("the budget of an error's reported form is spent");

/**
 * The budget of the work to make an error's reported form: the characters that the data may still
 * take, which each value pays before it is written, and the work that its tests count.
 *
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#the-bound
 */
class Budget {
  #left: number;

  constructor(
    room: number,
    readonly work: ReportedWork,
  ) {
    this.#left = room;
  }

  /** Pays `chars` characters; throws {@link SPENT} once the data can no longer fit. */
  charge(chars: number): void {
    this.#left -= chars;
    if (this.#left < 0) throw SPENT;
  }

  visit(): void {
    this.work.visits++;
  }

  made(text: string): void {
    if (text.length > this.work.longest) this.work.longest = text.length;
  }

  /**
   * A `bigint`'s digits, made only when they can fit: one whose magnitude reaches
   * {@link BIGINT_LIMIT} spends the budget before its digits are made, which takes far longer
   * than the value took to clone.
   */
  digits(value: bigint): string {
    if (value >= BIGINT_LIMIT || value <= -BIGINT_LIMIT) throw SPENT;
    const text = String(value);
    this.made(text);
    return text;
  }
}

/**
 * The JSON of an error's data within `room` characters: `undefined` when JSON writes nothing of
 * it, as for a function, and `null` when it can't fit, or has no text.
 *
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#the-bound
 */
function dataJson(data: unknown, room: number, work: ReportedWork): string | null | undefined {
  const budget = new Budget(room, work);
  try {
    const written = JSON.stringify(data, budgetedReplacer(budget));
    if (written !== undefined) budget.made(written);
    return written;
  } catch (error) {
    if (error === SPENT) return null;
    // JSON can't write it even so, such as cyclic data, or data whose getter or toJSON throws.
  }
  // Its text, within a budget of the same size, less the quotes of the string it becomes.
  const text = dataText(data, new Budget(room - 2, work));
  return text === null ? null : json(text, work);
}

/**
 * The replacer with which JSON encodes an error's data within a budget. Each value pays before JSON
 * writes it, a member that JSON leaves out included: the characters that JSON writes for the value
 * itself, one at least, which for an object or an array is its brackets; for a member of an
 * object, its key with the key's quotes and the colon; and for a member, the comma before it. A
 * string's characters, and a key's, count once each, before JSON escapes them. A `bigint`, boxed
 * or not, pays the characters that the rule writes for it, and a typed array also its number of
 * elements, before JSON enumerates its indices.
 *
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#the-bound
 */
function budgetedReplacer(budget: Budget): (this: unknown, key: string, value: unknown) => unknown {
  // The objects and arrays that JSON entered and whose first member it hasn't written yet.
  const entered = new Set<unknown>();
  let top = true;
  return function charged(this: unknown, key: string, value: unknown): unknown {
    budget.visit();
    const atTop = top;
    top = false;
    const inArray = !atTop && Array.isArray(this);
    const first = atTop || entered.has(this);
    let written: unknown = value;
    let chars: number;
    switch (typeof value) {
      case "string":
        chars = value.length + 2;
        break;
      case "number":
        chars = Number.isFinite(value) ? String(value).length : 4;
        break;
      case "boolean":
        chars = value ? 4 : 5;
        break;
      case "bigint":
        written = `${budget.digits(value)}n`;
        chars = (written as string).length + 2;
        break;
      case "object":
        [written, chars] = value === null ? [null, 4] : objectCharge(value, budget, entered);
        break;
      default:
        // `undefined`, a function, or a symbol: `null` in an array, left out of an object.
        chars = inArray ? 4 : 0;
    }
    const left =
      written === undefined || typeof written === "function" || typeof written === "symbol";
    if (!atTop && !inArray && left) {
      budget.charge(1);
      return written;
    }
    if (!atTop) entered.delete(this);
    const keyChars = atTop || inArray ? 0 : key.length + 3;
    budget.charge((first ? 0 : 1) + keyChars + Math.max(1, chars));
    return written;
  };
}

/**
 * What an object writes and pays: a boxed primitive, its value; a typed array, its brackets and
 * its number of elements; any other object or array, its brackets, its members paying as JSON
 * visits them.
 */
function objectCharge(value: object, budget: Budget, entered: Set<unknown>): [unknown, number] {
  switch (Object.prototype.toString.call(value)) {
    case "[object BigInt]": {
      const boxed = unboxed(BigInt.prototype.valueOf, value);
      if (boxed === undefined) break;
      const text = `${budget.digits(boxed)}n`;
      return [text, text.length + 2];
    }
    case "[object String]": {
      const text = unboxed(String.prototype.valueOf, value);
      if (text === undefined) break;
      return [text, text.length + 2];
    }
    case "[object Number]": {
      const number = unboxed(Number.prototype.valueOf, value);
      if (number === undefined) break;
      return [number, Number.isFinite(number) ? String(number).length : 4];
    }
    case "[object Boolean]": {
      const flag = unboxed(Boolean.prototype.valueOf, value);
      if (flag === undefined) break;
      return [flag, flag ? 4 : 5];
    }
  }
  // JSON enumerates a typed array's indices before it hands the replacer the first.
  const elements = elementsOf(value);
  entered.add(value);
  return [value, 2 + (elements ?? 0)];
}

/** The prototype from which every kind of typed array inherits. */
const TYPED_ARRAY: object = Object.getPrototypeOf(Uint8Array.prototype);

/** The getter of {@link TYPED_ARRAY}'s tag: a typed array's kind; `undefined` for any other value. */
const typedArrayKind = Object.getOwnPropertyDescriptor(TYPED_ARRAY, Symbol.toStringTag)?.get;

/** The getter of {@link TYPED_ARRAY}'s `length`: a typed array's number of elements. */
const typedArrayLength = Object.getOwnPropertyDescriptor(TYPED_ARRAY, "length")?.get;

/**
 * A typed array's number of elements, which JSON enumerates as indices, and `join` writes;
 * `undefined` for any other value, a `DataView` included. It calls the getters of the prototype of
 * every typed array, which read what makes the value one, and which no field or class of the value
 * shadows. So a device's own typed array pays for each element also when it has a `length` of its
 * own, or its class's getter gives less, and a `DataView` with a field named `length` pays for no
 * elements.
 *
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#the-bound
 * @decision .agents/decisions/261211_073412-device-log-data.md#a-devices-thread-writes-its-log-data
 */
function elementsOf(value: object): number | undefined {
  // Neither getter throws: the first gives undefined for a value that isn't a typed array.
  if (typedArrayKind?.call(value) === undefined) return undefined;
  const length: unknown = typedArrayLength?.call(value);
  return typeof length === "number" ? length : undefined;
}

/**
 * The text of data that JSON can't write, as `String()` writes it, made within a budget; its
 * `[object <Type>]` tag when `String()` throws; `null` when the budget is spent first, or the data
 * has no text.
 */
function dataText(data: unknown, budget: Budget): string | null {
  try {
    const text = new TextMaker(budget).text(data);
    budget.made(text);
    return text;
  } catch (error) {
    if (error === SPENT) return null;
    // `String()` throws for it, such as for an array that holds an object without a conversion
    // to text: its tag, as the log writes it.
  }
  return tagOf(data) ?? null;
}

/** An array whose elements a {@link TextMaker} joins, and the index of the next one. */
interface Joining {
  array: readonly unknown[];
  length: number;
  index: number;
}

/**
 * Makes a value's text as `String()` makes it, element by element, within a budget. Each element
 * pays the characters of its text and the comma before it, one at least, a cyclic reference too,
 * which `String()` writes as nothing. A string or a `bigint`, boxed or not, and a typed array pay
 * before their text is made, a typed array its number of elements. So it visits about as many
 * values as the budget holds characters, however deep the arrays nest, and however many times it
 * meets one array.
 *
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#the-bound
 */
class TextMaker {
  /** The text made so far, which holds the start of a text whose budget was spent. */
  out = "";

  constructor(readonly budget: Budget) {}

  /**
   * The value's text.
   *
   * @throws {@link SPENT} once the budget is spent; what `String()` would throw for the value.
   */
  text(value: unknown): string {
    this.budget.visit();
    if (Array.isArray(value)) this.#join(value);
    else this.#piece(value, true);
    return this.out;
  }

  /** Joins an array's elements with commas, as `Array.prototype.join` does, its nested ones too. */
  #join(root: readonly unknown[]): void {
    // The arrays being joined, of which a nested reference is a cycle, which writes nothing.
    const path = new Set<unknown>([root]);
    const stack: Joining[] = [{ array: root, length: root.length, index: 0 }];
    for (let frame = stack.at(-1); frame !== undefined; frame = stack.at(-1)) {
      if (frame.index >= frame.length) {
        stack.pop();
        path.delete(frame.array);
        continue;
      }
      const index = frame.index++;
      this.budget.visit();
      if (index > 0) {
        this.budget.charge(1);
        this.out += ",";
      }
      const element = frame.array[index];
      if (Array.isArray(element)) {
        this.budget.charge(1);
        if (!path.has(element)) {
          path.add(element);
          stack.push({ array: element, length: element.length, index: 0 });
        }
        continue;
      }
      this.#piece(element, false);
    }
  }

  /**
   * Appends the text of a value other than an array: at the top, as `String()` writes it, and as
   * an element, as `join` does, which writes `null` and `undefined` as nothing, and throws for a
   * symbol.
   */
  #piece(value: unknown, top: boolean): void {
    if (value === null || value === undefined) {
      if (top) this.#append(String(value));
      else this.budget.charge(1);
      return;
    }
    switch (typeof value) {
      case "string":
        this.#append(value);
        return;
      case "bigint":
        this.#append(this.budget.digits(value));
        return;
      case "symbol":
        // `String()` describes a symbol, and `join` throws for one, as its `ToString()` does.
        if (!top) throw new TypeError("Cannot convert a symbol to a string");
        this.#append(String(value));
        return;
      case "object":
        this.#object(value);
        return;
      default:
        this.#append(String(value));
    }
  }

  #object(value: object): void {
    switch (Object.prototype.toString.call(value)) {
      case "[object BigInt]": {
        const boxed = unboxed(BigInt.prototype.valueOf, value);
        if (boxed === undefined) break;
        this.#append(this.budget.digits(boxed));
        return;
      }
      case "[object String]": {
        const text = unboxed(String.prototype.valueOf, value);
        if (text === undefined) break;
        this.#append(text);
        return;
      }
    }
    const length = elementsOf(value);
    if (length !== undefined) {
      this.#typed(value as unknown as ArrayLike<number | bigint>, length);
      return;
    }
    // Every other kind that a clone carries has a short text, such as a Date's or a tag, but for
    // a RegExp and an Error, whose text is made whole before it pays, as its clone was.
    const text = String(value);
    this.budget.made(text);
    this.#append(text);
  }

  /**
   * Appends a typed array's text, as `join` makes it: the array pays its number of elements before
   * its text is made, and then each element the rest of its text and the comma before it, before
   * they are appended. So its text stays within the budget, where `String()` of the array made it
   * whole first: 24 characters an element for a `Float64Array`.
   *
   * @decision .agents/decisions/261210_222701-error-data-in-reports.md#the-bound
   */
  #typed(elements: ArrayLike<number | bigint>, length: number): void {
    this.budget.charge(Math.max(1, length));
    for (let index = 0; index < length; index++) {
      // `String()` writes each element as `join` does: a number's text, or a bigint's digits.
      const text = String(elements[index]);
      // Each element paid one character up front; it pays the rest, and the comma before it.
      this.budget.charge(text.length - (index > 0 ? 0 : 1));
      this.out += index > 0 ? `,${text}` : text;
    }
  }

  /** Appends a text once it has paid its characters, one at least. */
  #append(text: string): void {
    this.budget.charge(Math.max(1, text.length));
    this.out += text;
  }
}
