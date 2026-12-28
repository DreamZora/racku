/**
 * The options that tune a rack, which a manifest and `start()` can both give: what they mean, one
 * table of their defaults and of the values that they take, and which of the given values holds.
 *
 * @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#the-field
 * @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#which-value-holds
 */
import { RackError } from "./errors.ts";
import { isLogLimit, LOG_LIMIT } from "./logbudget.ts";
import { QUEUE_LIMIT, WATCHDOG_MIN } from "./protocol.ts";

/**
 * The options that tune a rack: a manifest gives them in its `options`, and `start()` takes them
 * too. For each option on its own, the value that `start()` gets holds, else the manifest's, else
 * the default, from the rack's start to its end. One that is `undefined` or `null` counts as left
 * out.
 */
export interface RackOptions {
  /** Timeout of calls that set none, in ms; default 30 000. */
  callTimeout?: number | undefined;
  /** Timeout of boot, of each lifecycle hook, and of each metrics request, in ms; default 30 000. */
  hookTimeout?: number | undefined;
  /**
   * How long retiring instances may finish their calls, and take the events that have come to them,
   * in ms; default 10 000.
   */
  drainTimeout?: number | undefined;
  /**
   * How long a new instance stays on probation after an update, in ms; default 60 000. A crash
   * during probation falls back to the device's known-good firmware. 0 turns fallback off: each new
   * firmware is known-good at once, and a crash resets it until the crash limit.
   */
  probation?: number | undefined;
  /** Most update records the history keeps, a positive integer; default 256. */
  historyLimit?: number | undefined;
  /**
   * Timeout of every device's event-loop watchdog, in ms, at least 1 000; default 10 000. A
   * device whose event loop stays blocked that long, or whose own watchdog goes unfed for its
   * timeout, is reset as after a crash. 0 turns off every watchdog, for example while a debugger
   * holds devices at breakpoints.
   */
  watchdog?: number | undefined;
  /**
   * The most calls a need of a device has unfinished, sent or held, and the most events that wait
   * for one subscriber, a positive integer; default 10 000. Calls from outside the rack are
   * counted per device. A call beyond the limit fails at once with `RACK_OVERLOADED`; an event
   * beyond it is dropped for that subscriber and counted in `dropped`.
   */
  queueLimit?: number | undefined;
  /**
   * The most entries of one level that an instance of a device logs in each window of 10 seconds,
   * an integer of at least 1 000; default 1 000. Together, their messages and data hold at most 250
   * characters for each entry of the limit, so 250 000 by default. The instance's further entries
   * of that level are dropped until the window ends, and the log says so, and how many.
   */
  logLimit?: number | undefined;
}

/** The name of one of the options. */
export type OptionName = keyof RackOptions;

/** What one option is by default, and which values it takes. */
interface OptionRule {
  /** The value that holds when neither `start()` nor the manifest gives one. */
  readonly fallback: number;
  /** Whether the option takes a value, which can be of any type. */
  readonly takes: (value: unknown) => boolean;
  /** What a value must be, in the messages. */
  readonly must: string;
  /** What `start()` puts before the option's name in its messages. */
  readonly prefix: "" | "start option ";
}

const finite = (value: unknown): value is number => Number.isFinite(value);

const MILLISECONDS = {
  takes: (value: unknown) => finite(value) && value > 0,
  must: "a positive number of milliseconds",
  prefix: "",
} as const;

const COUNT = {
  takes: (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 1,
  must: "a positive integer",
  prefix: "start option ",
} as const;

/** The options, each with its default and the values that it takes; the one place for both. */
export const RACK_OPTIONS: Readonly<Record<OptionName, OptionRule>> = {
  callTimeout: { fallback: 30_000, ...MILLISECONDS },
  hookTimeout: { fallback: 30_000, ...MILLISECONDS },
  drainTimeout: { fallback: 10_000, ...MILLISECONDS },
  probation: {
    fallback: 60_000,
    takes: (value) => finite(value) && value >= 0,
    must: "a number >= 0",
    prefix: "start option ",
  },
  historyLimit: { fallback: 256, ...COUNT },
  watchdog: {
    fallback: 10_000,
    takes: (value) => value === 0 || (finite(value) && value >= WATCHDOG_MIN),
    must: `0 or at least ${WATCHDOG_MIN} ms`,
    prefix: "start option ",
  },
  queueLimit: { fallback: QUEUE_LIMIT, ...COUNT },
  logLimit: {
    fallback: LOG_LIMIT,
    takes: (value) => isLogLimit(value as number),
    must: `an integer of at least ${LOG_LIMIT}`,
    prefix: "start option ",
  },
};

/** The names of the options, in the order in which the messages and the log list them. */
export const OPTION_NAMES = Object.keys(RACK_OPTIONS) as readonly OptionName[];

/**
 * The options that have a value, each checked, in the order of {@link OPTION_NAMES}, frozen.
 *
 * @param called What the error calls an option.
 */
function checked(
  options: Readonly<Partial<Record<OptionName, unknown>>>,
  called: (name: OptionName) => string,
): Readonly<RackOptions> {
  const given: Partial<Record<OptionName, number>> = {};
  for (const name of OPTION_NAMES) {
    const value = options[name];
    if (value === undefined || value === null) continue;
    const { takes, must } = RACK_OPTIONS[name];
    if (!takes(value)) throw new RackError("RACK_MANIFEST", `${called(name)} must be ${must}`);
    given[name] = value as number;
  }
  return Object.freeze(given);
}

/**
 * Checks the options that tune a rack, of those that `start()` gets.
 *
 * @param options The options of `start()`.
 * @returns Those that have a value, frozen.
 * @throws RackError `RACK_MANIFEST` for a value that an option doesn't take.
 */
export function optionsOfStart(options: RackOptions): Readonly<RackOptions> {
  return checked(options, (name) => `${RACK_OPTIONS[name].prefix}${name}`);
}

/**
 * Checks the `options` of a manifest: `rack()` does as it makes one, and so does the rack that
 * starts it or takes it over in a reload, since another copy of racku can have made it. An older
 * copy's manifest has none.
 *
 * @param rack The rack's name, which the errors give.
 * @param options The manifest's `options`, which can be of any type.
 * @returns Those that have a value, frozen.
 * @throws RackError `RACK_MANIFEST` for `options` that aren't an object, for a value that an option
 *   doesn't take, and for a name that isn't one of the options, unless its value is `undefined` or
 *   `null`.
 */
export function optionsOfManifest(rack: string, options: unknown): Readonly<RackOptions> {
  if (options === undefined || options === null) return Object.freeze({});
  if (typeof options !== "object" || Array.isArray(options)) {
    throw new RackError("RACK_MANIFEST", `rack ${rack}: options must be an object`);
  }
  for (const [name, value] of Object.entries(options)) {
    if (value === undefined || value === null || Object.hasOwn(RACK_OPTIONS, name)) continue;
    // Ignored, a name with a typing error would do nothing, without a word.
    throw new RackError(
      "RACK_MANIFEST",
      `rack ${rack}: options.${name} is not one of the options that a manifest gives: ${OPTION_NAMES.join(", ")}`,
    );
  }
  return checked(options, (name) => `rack ${rack}: options.${name}`);
}

/**
 * The value that holds for each option: the one that `start()` got, else the manifest's, else the
 * default.
 *
 * @param start What {@link optionsOfStart} returned.
 * @param manifest What {@link optionsOfManifest} returned.
 */
export function optionsThatHold(
  start: Readonly<RackOptions>,
  manifest: Readonly<RackOptions>,
): Readonly<Record<OptionName, number>> {
  const values = OPTION_NAMES.map(
    (name) => [name, start[name] ?? manifest[name] ?? RACK_OPTIONS[name].fallback] as const,
  );
  return Object.freeze(Object.fromEntries(values) as Record<OptionName, number>);
}

/**
 * The options that `start()` got and that the manifest gives another value.
 *
 * @param start What {@link optionsOfStart} returned.
 * @param manifest What {@link optionsOfManifest} returned.
 */
export function optionsReplaced(
  start: Readonly<RackOptions>,
  manifest: Readonly<RackOptions>,
): Readonly<RackOptions> {
  const replaced: RackOptions = {};
  for (const name of OPTION_NAMES) {
    const given = start[name];
    if (given === undefined || manifest[name] === undefined) continue;
    if (given !== manifest[name]) replaced[name] = given;
  }
  return replaced;
}

/** The options as the log lists them, such as `callTimeout 45000, watchdog 30000`. */
export function listOptions(options: Readonly<RackOptions>): string {
  return Object.entries(options)
    .map(([name, value]) => `${name} ${value}`)
    .join(", ");
}
