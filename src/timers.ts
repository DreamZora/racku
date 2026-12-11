/**
 * Timers of the rack that wait any delay, and the queue of the timeouts of the calls that a device
 * makes.
 *
 * Bun runs a timer whose delay is longer than 2^31 − 1 ms, about 24.8 days, after 1 ms, and drops
 * a delay's fraction. So every timer of the rack whose delay a caller sets waits through
 * {@link armTimer}, which waits {@link LONGEST_TIMER} at a time, then the rest rounded up to a
 * whole millisecond. {@link CallTimeouts}, the Worker host's queue of the timeouts of a device's
 * calls, arms its timers through it.
 *
 * @decision .agents/decisions/261210_222347-long-timeouts.md#the-helper
 * @decision .agents/decisions/261210_222347-long-timeouts.md#calls-and-streams
 */

/** The longest delay a timer can wait; Bun runs a timer with a longer one after 1 ms. */
export const LONGEST_TIMER = 2 ** 31 - 1;

/**
 * A timer that {@link armTimer} armed. `clearTimeout()` doesn't take it, so a clear left on that
 * function fails the type check.
 */
export interface LongTimer {
  /** Stops the timer at any step; does nothing once its task has run, or it was cleared. */
  clear(): void;
  /** Lets the process exit while the timer waits: for the step that waits, and every later one. */
  unref(): void;
}

/** A delay waited in steps that a timer can wait; it reads no clock. */
class Chain implements LongTimer {
  /** What is left of the delay once the step that waits has passed, in ms. */
  #left: number;
  #task: (() => void) | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #unref = false;
  readonly #next = (): void => this.#fire();

  constructor(ms: number, task: () => void) {
    this.#left = ms;
    this.#task = task;
    this.#step();
  }

  clear(): void {
    this.#task = undefined;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  unref(): void {
    this.#unref = true;
    this.#timer?.unref();
  }

  #step(): void {
    // Bun drops a delay's fraction, so the last step waits the rest rounded up: the task never
    // runs before its delay.
    const wait = this.#left > LONGEST_TIMER ? LONGEST_TIMER : Math.ceil(this.#left);
    this.#left -= wait;
    this.#timer = setTimeout(this.#next, wait);
    if (this.#unref) this.#timer.unref();
  }

  #fire(): void {
    this.#timer = undefined;
    if (this.#left > 0) {
      this.#step();
      return;
    }
    const task = this.#task;
    this.#task = undefined;
    task?.();
  }
}

/**
 * Runs `task` once, after a delay of any length. It waits {@link LONGEST_TIMER} at a time, then
 * the rest rounded up to a whole millisecond, since Bun runs a longer delay after 1 ms and drops a
 * delay's fraction. So a task runs at its delay and not before, however long the delay.
 *
 * @param ms The delay in ms. A negative delay counts as 0.
 * @param task Runs once the delay has passed, unless the timer was cleared.
 * @returns The timer, or `undefined`, arming nothing, when `ms` isn't a finite number, such as
 *   `Infinity` or `NaN`.
 */
export function armTimer(ms: number, task: () => void): LongTimer | undefined {
  if (!Number.isFinite(ms)) return undefined;
  return new Chain(Math.max(0, ms), task);
}

/** What {@link CallTimeouts} keeps in each call whose timeout runs. */
export interface TimedCall<T> {
  /** The queue that times the call out, while its timeout runs. */
  timed: TimeoutQueue<T> | undefined;
  /** When the call times out, on `performance.now()`'s clock. */
  expires: number;
  /** Its neighbors in `timed`. */
  older: T | undefined;
  newer: T | undefined;
}

/** The calls of one timeout whose timeouts run, oldest first, and the timer of the oldest. */
export interface TimeoutQueue<T> {
  /** The timeout of its calls, in ms. */
  readonly ms: number;
  oldest: T | undefined;
  newest: T | undefined;
  timer: LongTimer | undefined;
}

/**
 * The timeouts of the calls that a device makes, one queue per timeout value. Calls with the same
 * timeout time out in the order that their timeouts started, so a queue needs one timer, for its
 * oldest call, where each call would otherwise arm and clear one of its own. A queue keeps each
 * call's whole timeout, and waits it through {@link armTimer}, so a call times out when its
 * timeout passes, however long.
 *
 * @decision .agents/decisions/261116_024226-backplane-links.md#rpc
 */
export class CallTimeouts<T extends TimedCall<T>> {
  /** The queues with calls waiting, by their timeout in ms. */
  readonly #queues = new Map<number, TimeoutQueue<T>>();
  readonly #onTimeout: (call: T) => void;

  /**
   * @param onTimeout What a timeout does to a call; the call is out of its queue by then.
   */
  constructor(onTimeout: (call: T) => void) {
    this.#onTimeout = onTimeout;
  }

  /**
   * Starts the timeout of a call: it times out `ms` from now, unless {@link stop} takes it out
   * first. A call whose timeout runs already keeps it, and one whose timeout isn't a finite
   * number, such as `Infinity`, gets none.
   *
   * @param ms The call's timeout in ms; a negative one counts as 0.
   */
  start(call: T, ms: number): void {
    if (call.timed !== undefined || !Number.isFinite(ms)) return;
    const whole = Math.max(0, ms);
    let queue = this.#queues.get(whole);
    if (queue === undefined) {
      queue = { ms: whole, oldest: undefined, newest: undefined, timer: undefined };
      this.#queues.set(whole, queue);
    }
    call.timed = queue;
    call.expires = performance.now() + whole;
    call.older = queue.newest;
    if (queue.newest === undefined) queue.oldest = call;
    else queue.newest.newer = call;
    queue.newest = call;
    if (queue.timer === undefined) this.#arm(queue);
  }

  /** Takes a call out of its queue; the queue's timer, set for an older call, may stay. */
  stop(call: T): void {
    const queue = call.timed;
    if (queue === undefined) return;
    call.timed = undefined;
    if (call.older === undefined) queue.oldest = call.newer;
    else call.older.newer = call.newer;
    if (call.newer === undefined) queue.newest = call.older;
    else call.newer.older = call.older;
    call.older = undefined;
    call.newer = undefined;
    if (queue.oldest === undefined && queue.timer !== undefined) {
      queue.timer.clear();
      queue.timer = undefined;
      this.#forget(queue);
    }
  }

  #arm(queue: TimeoutQueue<T>): void {
    const oldest = queue.oldest;
    if (oldest === undefined) return;
    queue.timer = armTimer(oldest.expires - performance.now(), () => this.#expire(queue));
  }

  /** Times out the calls of a queue whose time has come, and waits for the next one. */
  #expire(queue: TimeoutQueue<T>): void {
    queue.timer = undefined;
    // A timer can fire a little early on its clock; a millisecond is within its precision.
    const now = performance.now() + 1;
    for (let call = queue.oldest; call !== undefined && call.expires <= now; call = queue.oldest) {
      this.stop(call);
      this.#onTimeout(call);
    }
    if (queue.oldest === undefined) this.#forget(queue);
    // What a timeout does may have started another call in the queue, which armed it again.
    else if (queue.timer === undefined) this.#arm(queue);
  }

  /** Removes an empty queue, unless another queue of its timeout has taken its place. */
  #forget(queue: TimeoutQueue<T>): void {
    if (this.#queues.get(queue.ms) === queue) this.#queues.delete(queue.ms);
  }
}
