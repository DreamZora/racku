/**
 * Log entries of the management bus and the default console logger.
 *
 * @decision .agents/decisions/261115_222025-p0-api-details.md#rack-handle
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#what-the-rule-writes
 * @decision .agents/decisions/261211_073412-device-log-data.md#what-each-receiver-gets
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
 */
import { bigints, cutMessage, detailText } from "./errors.ts";

/** Log levels of a device's `ctx.log`, and of the rack's own entries. */
export type LogLevel = "debug" | "info" | "warn" | "error";

/**
 * One log entry, written by a device (`device` set) or by the rack itself. Each receiver, the
 * `logger` option and each listener of `subscribe()`, gets an object of its own, its `data`
 * included.
 */
export interface LogEntry {
  /** Millisecond timestamp. */
  time: number;
  level: LogLevel;
  /** The device that wrote the entry; absent for entries written by the rack. */
  device?: string;
  /**
   * The entry's message, of at most 16,384 characters, whoever wrote it: a longer one keeps its
   * start, its first 16,383 characters and `…`, or its first 16,382 and `…` when the 16,383rd is
   * the first half of a pair of surrogates. A message of that length that ends in `…` was likely
   * cut, though a device can write such a message whole. `cut` doesn't mark a cut message.
   */
  message: string;
  /**
   * The entry's details, as `JSON.parse` makes them: plain objects, arrays, strings, finite
   * numbers, booleans, and `null`. A device's are what JSON writes of the values that it gave
   * `ctx.log`, written in its own thread within 4,096 characters, a `bigint` as a string of its
   * digits followed by `n`, and data that JSON can't write even so, such as cyclic data, as its
   * `String()`.
   */
  data?: unknown;
  /**
   * Present on a device's entry whose data the rack cut: written as JSON, it took more than 4,096
   * characters, or the work to write it passed its budget, so the entry carries no `data`.
   */
  cut?: true;
}

/**
 * Receives every log entry of a rack but those that a device's instance drops past the start option
 * `logLimit`, each an object of its own, with a message of at most 16,384 characters and data within
 * the bound of its kind.
 */
export type Logger = (entry: LogEntry) => void;

/**
 * Formats an entry as one line: `[device] level message {data}`, with `(data cut)` in place of
 * the data of an entry whose data the rack cut. Control characters in the message, such as a
 * newline or the escape that starts a terminal's command, are escaped as JSON escapes them, so
 * that one entry stays one line, and text that a client chose can't forge another. The message is
 * cut to 16,384 characters before it is escaped, as the rack cuts it, also for an entry that
 * `rack start` and `rack dev` log without the rack.
 *
 * @param entry The entry.
 * @returns The line, without a trailing newline.
 * @decision .agents/decisions/261122_011655-security-review-fixes.md#code-loading-and-the-files-the-rack-writes
 * @decision .agents/decisions/261211_073412-device-log-data.md#what-each-receiver-gets
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
 */
export function formatLogEntry(entry: LogEntry): string {
  const source = oneLine(entry.device ?? "rack");
  const written = entry.data === undefined ? undefined : stringify(entry.data);
  const data = written === undefined ? "" : ` ${oneLine(written)}`;
  const cut = entry.cut === true ? " (data cut)" : "";
  return `[${source}] ${entry.level} ${oneLine(cutMessage(entry.message))}${data}${cut}`;
}

/** Details as the rule writes them; `undefined` for details that have no text. */
function stringify(data: unknown): string | undefined {
  try {
    return JSON.stringify(data, bigints) ?? detailText(data);
  } catch {
    // Circular or otherwise unserializable details still produce a line.
    return detailText(data);
  }
}

/** The escapes that JSON writes for some control characters; the others get `\u` and 4 digits. */
const SHORT_ESCAPES: Record<string, string> = {
  "\b": "\\b",
  "\t": "\\t",
  "\n": "\\n",
  "\f": "\\f",
  "\r": "\\r",
};

/**
 * Text with its control characters escaped: C0 and C1 controls, DEL, and the separators of
 * lines and paragraphs, U+2028 and U+2029, which some readers break lines at. The text log and
 * `rack dashboard`'s output use it, so that text a client chose can't forge another line.
 *
 * @param text Any text.
 * @returns The text, with each control character written as JSON escapes it.
 */
export function oneLine(text: string): string {
  let line = "";
  let from = 0;
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at);
    const control =
      code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
    if (!control) continue;
    line +=
      text.slice(from, at) +
      (SHORT_ESCAPES[text.charAt(at)] ?? `\\u${code.toString(16).padStart(4, "0")}`);
    from = at + 1;
  }
  return from === 0 ? text : line + text.slice(from);
}

/**
 * Formats an entry as one line of JSON, `{ time, level, device?, message, data?, cut? }`, with
 * `cut: true` for an entry whose data the rack cut. A `bigint`, boxed or not, is written as a
 * string ending in `n`, and details that JSON can't hold otherwise, such as circular ones, as their
 * `String()`, as {@link formatLogEntry} writes them. The message is cut to 16,384 characters, as
 * the rack cuts it, also for an entry that `rack start` and `rack dev` log without the rack.
 *
 * @decision .agents/decisions/261118_173838-running-under-another-program.md#logs-as-json
 * @decision .agents/decisions/261211_073412-device-log-data.md#what-each-receiver-gets
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
 * @param entry The entry.
 * @returns The line, without a trailing newline.
 */
export function formatLogJson(entry: LogEntry): string {
  const { time, level, device, data, cut } = entry;
  const message = cutMessage(entry.message);
  const fields = {
    time,
    level,
    ...(device === undefined ? {} : { device }),
    message,
    ...(data === undefined ? {} : { data }),
    ...(cut === true ? { cut } : {}),
  };
  try {
    return JSON.stringify(fields, bigints);
  } catch {
    // Circular or otherwise unserializable details still produce a line.
    return JSON.stringify({ ...fields, data: detailText(data) });
  }
}

/**
 * The logger of `--log json`: one line of JSON per entry, warnings and errors included, all on
 * stdout, so that a program that runs the rack reads one stream in order. Each line holds at most
 * 16,384 characters of the entry's message, as {@link formatLogJson} writes it.
 *
 * @decision .agents/decisions/261118_173838-running-under-another-program.md#logs-as-json
 * @param entry The entry to print.
 */
export function jsonLogger(entry: LogEntry): void {
  console.log(formatLogJson(entry));
}

/**
 * The default logger: one line per entry, warnings and errors on stderr. Each line holds at most
 * 16,384 characters of the entry's message, escaped, as {@link formatLogEntry} writes it.
 *
 * @param entry The entry to print.
 */
export function consoleLogger(entry: LogEntry): void {
  const line = formatLogEntry(entry);
  if (entry.level === "warn" || entry.level === "error") console.error(line);
  else console.log(line);
}
