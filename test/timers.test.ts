/**
 * Tests of the timers of the rack that wait any delay, `armTimer()`, and of the queue of the
 * timeouts of the calls that a device makes, under fake timers: delays and timeouts longer than a
 * timer can wait, delays with a fraction, clears at every step, `unref()` through every step, and
 * no warning of Bun's.
 *
 * @decision .agents/decisions/261210_222347-long-timeouts.md#the-helper
 * @decision .agents/decisions/261210_222347-long-timeouts.md#calls-and-streams
 * @decision .agents/decisions/261210_222347-long-timeouts.md#tests
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  jest,
  spyOn,
  test,
} from "bun:test";
import {
  armTimer,
  CallTimeouts,
  LONGEST_TIMER,
  type LongTimer,
  type TimedCall,
  type TimeoutQueue,
} from "../src/timers.ts";

/** The most that `advanceTimersByTime()` takes at a time. */
const MOST = 2 ** 32 - 1;

/** Moves the fake clock on by `ms`, in pieces that `advanceTimersByTime()` takes. */
function advance(ms: number): void {
  for (let left = ms; left > 0; left -= MOST) jest.advanceTimersByTime(Math.min(left, MOST));
}

/** The warnings that Bun delivered on the test's thread, such as a `TimeoutOverflowWarning`. */
const warnings: string[] = [];
const onWarning = (warning: Error) => warnings.push(`${warning.name}: ${warning.message}`);
beforeAll(() => process.on("warning", onWarning));
afterAll(() => process.off("warning", onWarning));

/** Bun delivers a timer's warning after a microtask: waits for it, in real time, and expects none. */
async function expectNoWarning(): Promise<void> {
  jest.useRealTimers();
  await Bun.sleep(1);
  expect(warnings).toEqual([]);
}

describe("armTimer() under fake timers", () => {
  beforeEach(() => {
    warnings.length = 0;
    jest.useFakeTimers();
  });
  afterEach(() => jest.useRealTimers());

  // @doc docs/reference/limits.md#timeouts
  test("runs its task at a delay longer than a timer can wait, and not 1 ms before", async () => {
    for (const delay of [2 ** 31 + 1_000, 4 * LONGEST_TIMER + 4]) {
      let ran = 0;
      armTimer(delay, () => ran++);
      advance(delay - 1);
      expect(ran).toBe(0);
      advance(1);
      expect(ran).toBe(1);
      advance(4 * LONGEST_TIMER);
      expect(ran).toBe(1);
    }
    await expectNoWarning();
  });

  // @doc docs/reference/limits.md#timeouts
  test("runs a delay with a fraction at the next whole millisecond, not before", async () => {
    for (const [delay, due] of [
      [1.5, 2],
      [0.2, 1],
      [4 * LONGEST_TIMER + 3.5, 4 * LONGEST_TIMER + 4],
    ] as const) {
      let ran = 0;
      armTimer(delay, () => ran++);
      advance(due - 1);
      expect(ran).toBe(0);
      advance(1);
      expect(ran).toBe(1);
    }
    await expectNoWarning();
  });

  // @doc docs/reference/limits.md#timeouts
  test("clear() before the first step, between steps, and after the task ran: the task runs at most once, never after clear()", async () => {
    const delay = 3 * LONGEST_TIMER + 10;
    let ran = 0;
    armTimer(delay, () => ran++)?.clear();
    // A clear disarms the step that waits, which would otherwise hold the process up.
    expect(jest.getTimerCount()).toBe(0);
    const between = armTimer(delay, () => ran++);
    advance(LONGEST_TIMER + 5);
    between?.clear();
    expect(jest.getTimerCount()).toBe(0);
    const after = armTimer(10, () => ran++);
    advance(delay);
    expect(ran).toBe(1);
    after?.clear();
    after?.clear();
    advance(delay);
    expect(ran).toBe(1);
    expect(jest.getTimerCount()).toBe(0);
    await expectNoWarning();
  });

  // @doc docs/reference/limits.md#timeouts
  test("unref() holds for the step that waits and for every later one", async () => {
    const armed = spyOn(globalThis, "setTimeout");
    try {
      let ran = 0;
      const timer = armTimer(3 * LONGEST_TIMER + 10, () => ran++);
      timer?.unref();
      const steps = () =>
        armed.mock.results.map((result) => (result.value as { hasRef(): boolean }).hasRef());
      expect(steps()).toEqual([false]);
      advance(LONGEST_TIMER);
      advance(LONGEST_TIMER);
      advance(LONGEST_TIMER);
      expect(steps()).toEqual([false, false, false, false]);
      advance(10);
      expect(ran).toBe(1);
      // A timer that unref() never reached holds the process up, as setTimeout()'s does.
      const held = armTimer(LONGEST_TIMER + 1, () => {});
      expect(steps().at(-1)).toBe(true);
      held?.clear();
    } finally {
      armed.mockRestore();
    }
    await expectNoWarning();
  });

  // @doc docs/reference/limits.md#timeouts
  test("Infinity and NaN arm nothing, and a negative delay runs at once", async () => {
    let ran = 0;
    expect(armTimer(Number.POSITIVE_INFINITY, () => ran++)).toBeUndefined();
    expect(armTimer(Number.NaN, () => ran++)).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
    armTimer(-5, () => ran++);
    jest.advanceTimersByTime(0);
    expect(ran).toBe(1);
    await expectNoWarning();
  });

  // `bun run typecheck` checks this test: it fails at the directive below once clearTimeout()
  // takes the handle, which would let a clear left on that function pass unnoticed.
  test("clearTimeout() doesn't take the handle, so the type check refuses a clear left on it", () => {
    const leftOnClearTimeout = (timer: LongTimer): void => {
      // @ts-expect-error A LongTimer isn't a Timer: its clear is timer.clear().
      clearTimeout(timer);
    };
    expect(leftOnClearTimeout).toBeInstanceOf(Function);
  });
});

/** A call as the queue sees it, named for the test. */
interface Call extends TimedCall<Call> {
  readonly name: string;
}

function call(name: string): Call {
  return { name, timed: undefined, expires: 0, older: undefined, newer: undefined };
}

describe("the queue of call timeouts under fake timers", () => {
  const timedOut: string[] = [];
  let timeouts: CallTimeouts<Call>;
  beforeEach(() => {
    warnings.length = 0;
    timedOut.length = 0;
    jest.useFakeTimers();
    timeouts = new CallTimeouts<Call>((late) => timedOut.push(late.name));
  });
  afterEach(() => jest.useRealTimers());

  // @doc docs/reference/limits.md#timeouts
  test("a call of 2^31 + 1 000 ms times out then, and not 1 ms before, while one of 1 000 ms that started with it times out at 1 000 ms", async () => {
    const long = call("long");
    const short = call("short");
    timeouts.start(long, 2 ** 31 + 1_000);
    timeouts.start(short, 1_000);
    // One timer for each timeout with calls waiting.
    expect(jest.getTimerCount()).toBe(2);
    advance(999);
    expect(timedOut).toEqual([]);
    advance(1);
    expect(timedOut).toEqual(["short"]);
    advance(2 ** 31 - 1);
    expect(timedOut).toEqual(["short"]);
    advance(1);
    expect(timedOut).toEqual(["short", "long"]);
    expect(long.timed).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
    await expectNoWarning();
  });

  // @doc docs/reference/limits.md#timeouts
  test("calls of one timeout time out in the order that they started, and a call taken out of its queue before its time never times out", async () => {
    const ms = 2 ** 31 + 1_000;
    const [a, b, c, d] = ["a", "b", "c", "d"].map(call) as [Call, Call, Call, Call];
    timeouts.start(a, ms);
    advance(10);
    timeouts.start(b, ms);
    timeouts.start(c, ms);
    advance(10);
    timeouts.start(d, ms);
    // A call whose timeout runs already keeps it.
    timeouts.start(d, 5);
    expect((d.timed as TimeoutQueue<Call>).ms).toBe(ms);
    timeouts.stop(c);
    expect(jest.getTimerCount()).toBe(1);
    advance(ms - 20 - 1);
    expect(timedOut).toEqual([]);
    advance(1);
    expect(timedOut).toEqual(["a"]);
    advance(10);
    expect(timedOut).toEqual(["a", "b"]);
    // The oldest call taken out leaves the timer for the next.
    timeouts.stop(d);
    advance(ms);
    expect(timedOut).toEqual(["a", "b"]);
    expect(jest.getTimerCount()).toBe(0);
    // Calls of one timeout started at once time out together, in the order that they started.
    const later = ["e", "f", "g"].map(call);
    for (const each of later) timeouts.start(each, 50);
    advance(50);
    expect(timedOut).toEqual(["a", "b", "e", "f", "g"]);
    await expectNoWarning();
  });

  test("a timeout of Infinity arms nothing, and a call that times out may start another in its queue", async () => {
    const endless = call("endless");
    timeouts.start(endless, Number.POSITIVE_INFINITY);
    expect(endless.timed).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
    const next = call("next");
    const chained = new CallTimeouts<Call>((late) => {
      timedOut.push(late.name);
      if (late.name === "first") chained.start(next, 100);
    });
    chained.start(call("first"), 100);
    chained.start(call("second"), 100);
    advance(100);
    expect(timedOut).toEqual(["first", "second"]);
    expect(jest.getTimerCount()).toBe(1);
    advance(99);
    expect(timedOut).toEqual(["first", "second"]);
    advance(1);
    expect(timedOut).toEqual(["first", "second", "next"]);
    expect(jest.getTimerCount()).toBe(0);
    await expectNoWarning();
  });

  // A queue keeps one timer for each timeout with calls waiting, as the decision's Bounds has it,
  // also when what a timeout does empties the queue, which forgets it, and makes it anew.
  test("a timeout that empties its queue and starts a call of the same timeout leaves one timer for that timeout", async () => {
    const again = call("again");
    const remade = new CallTimeouts<Call>((late) => {
      timedOut.push(late.name);
      if (late.name !== "first") return;
      const brief = call("brief");
      remade.start(brief, 100);
      remade.stop(brief);
      remade.start(again, 100);
    });
    remade.start(call("first"), 100);
    advance(100);
    expect(timedOut).toEqual(["first"]);
    expect(jest.getTimerCount()).toBe(1);
    // A call of that timeout joins the queue that the timeout made, and its timer.
    remade.start(call("more"), 100);
    expect(jest.getTimerCount()).toBe(1);
    advance(99);
    expect(timedOut).toEqual(["first"]);
    advance(1);
    expect(timedOut).toEqual(["first", "again", "more"]);
    expect(jest.getTimerCount()).toBe(0);
    await expectNoWarning();
  });
});

// The guide says that a device's own setTimeout() and setInterval() run a delay longer than a
// timer can wait after 1 ms; this holds that statement to Bun's timers.
// @doc docs/guides/devices.md#background-work
test("Bun's own setTimeout() and setInterval() run a delay of 2^31 ms within 100 ms, and warn", async () => {
  warnings.length = 0;
  const started = performance.now();
  await new Promise<void>((resolve) => setTimeout(resolve, 2 ** 31));
  expect(performance.now() - started).toBeLessThan(100);
  let ticks = 0;
  const interval = setInterval(() => ticks++, 2 ** 31);
  await Bun.sleep(100);
  clearInterval(interval);
  expect(ticks).toBeGreaterThan(1);
  await Bun.sleep(1);
  expect(warnings.length).toBeGreaterThanOrEqual(2);
  expect(warnings.every((warning) => warning.startsWith("TimeoutOverflowWarning"))).toBe(true);
});
