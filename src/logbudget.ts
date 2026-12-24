/**
 * The bound on how much an instance logs: each level has a budget of entries and of characters for
 * each window of 10 s, which the Worker host keeps in the device's own thread. So a device that
 * logs without end costs the rack's main thread a bounded amount of work and memory.
 *
 * @decision .agents/decisions/261223_192543-log-budget.md#the-budget
 */
import type { LogLevel } from "./log.ts";

/** How long a window lasts, in ms, from the first entry in it. */
export const LOG_WINDOW = 10_000;

/**
 * The least value of the start option `logLimit`, and its default: the most entries of one level
 * that an instance logs in a window.
 *
 * @decision .agents/decisions/261223_192543-log-budget.md#the-option
 */
export const LOG_LIMIT = 1_000;

/**
 * The characters that a level's budget has for each of its entries. All entries of the level in a
 * window share them, for their messages and their data as JSON.
 */
export const LOG_ENTRY_CHARACTERS = 250;

/** Whether `value` is one that the start option `logLimit` takes. */
export function isLogLimit(value: number): boolean {
  return Number.isSafeInteger(value) && value >= LOG_LIMIT;
}

/** What one level used of its budget in the window that runs. */
interface Used {
  entries: number;
  characters: number;
  /** Entries dropped, from the first that didn't fit to the window's end. */
  dropped: number;
}

/** Posts an entry past the budget. */
type Post = (level: LogLevel, message: string, data: object) => void;

/** The budget of one instance's log. */
export class LogBudget {
  /** The most entries of one level in a window; the rack's `logLimit`, once the instance boots. */
  limit = LOG_LIMIT;
  readonly #post: Post;
  readonly #used = new Map<LogLevel, Used>();
  /** When the window that runs ends, as `performance.now()` gives it; `undefined` without one. */
  #end: number | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;

  /**
   * @param post Posts the budget's own entries: at most two for each level and window, one that
   *   says that the level's entries are dropped from here on, and one that counts them.
   */
  constructor(post: Post) {
    this.#post = post;
  }

  /**
   * Whether the window that runs drops every entry of the level from here on; counts one that it
   * drops. It is asked before an entry is written, so that a dropped one costs the device little.
   */
  drops(level: LogLevel): boolean {
    if (this.#end !== undefined && performance.now() >= this.#end) this.finish();
    const used = this.#used.get(level);
    if (used === undefined || used.dropped === 0) return false;
    used.dropped++;
    return true;
  }

  /**
   * Takes an entry into the budget of its level, or drops it, and with it every later one of the
   * level until the window ends.
   *
   * @param characters The characters of the entry's message and of its data's JSON.
   * @returns Whether the entry goes out.
   */
  takes(level: LogLevel, characters: number): boolean {
    // Writing the entry's data can have logged others, and can have outlasted the window.
    if (this.drops(level)) return false;
    this.#end ??= performance.now() + LOG_WINDOW;
    let used = this.#used.get(level);
    if (used === undefined) {
      used = { entries: 0, characters: 0, dropped: 0 };
      this.#used.set(level, used);
    }
    if (
      used.entries < this.limit &&
      used.characters + characters <= this.limit * LOG_ENTRY_CHARACTERS
    ) {
      used.entries++;
      used.characters += characters;
      return true;
    }
    used.dropped = 1;
    const left = Math.max(0, this.#end - performance.now());
    this.#timer ??= setTimeout(() => this.finish(), left);
    const seconds = (left / 1_000).toFixed(1);
    this.#post(
      "warn",
      `dropping ${level} entries for ${seconds} s: the device logs more than the rack takes`,
      { level },
    );
    return false;
  }

  /** Ends the window: says how many entries of each level it dropped. */
  finish(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#end = undefined;
    const used = [...this.#used];
    this.#used.clear();
    for (const [level, { dropped }] of used) {
      if (dropped === 0) continue;
      this.#post("warn", `dropped ${dropped} ${level} entries`, { level, entries: dropped });
    }
  }
}
