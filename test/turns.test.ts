/**
 * Tests for how the Worker host takes the messages of its ports: in order, and so that the event
 * loop still turns when they come without a pause.
 *
 * @decision .agents/decisions/261117_062959-watchdog.md#two-kinds-of-watchdog
 */
import { afterEach, describe, expect, test } from "bun:test";
import { forget, listen, ROW, takeAll } from "../src/turns.ts";

const channels: MessageChannel[] = [];
afterEach(() => {
  for (const { port1, port2 } of channels.splice(0)) {
    port1.close();
    port2.close();
  }
});

function channel(): MessageChannel {
  const created = new MessageChannel();
  channels.push(created);
  return created;
}

/** Keeps the event loop for `ms`. */
function work(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) {}
}

/** Resolves once `done` says so, looking each time the event loop has turned. */
async function until(done: () => boolean): Promise<void> {
  while (!done()) await new Promise((resolve) => setImmediate(resolve));
}

describe("messages that come without a pause", () => {
  test("let timers run after each 10 ms of work, however many wait", async () => {
    const { port1, port2 } = channel();
    let handled = 0;
    listen(port1, () => {
      work(ROW / 4);
      handled++;
      // One that waits when this one is done, as the answer to a call brings the next call.
      port2.postMessage(undefined);
    });
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    for (let i = 0; i < 40; i++) port2.postMessage(undefined);
    await until(() => handled >= 200);
    clearInterval(timer);
    // They take 500 ms. In a row, as Bun hands them out, no timer would run before the end; and if
    // all those that wait were handled in one turn, only each 100 ms.
    expect(ticks).toBeGreaterThan(20);
  });

  test("share the turns of the event loop when they are short", async () => {
    const { port1, port2 } = channel();
    let handled = 0;
    listen(port1, () => {
      if (++handled === 1) work(2 * ROW);
    });
    for (let i = 0; i < 1_000; i++) port2.postMessage(undefined);
    let turns = 0;
    await until(() => {
      if (handled > 0) turns++;
      return handled === 1_000;
    });
    // One for each would take 999 turns; 64 at a time take 16.
    expect(turns).toBeLessThan(200);
  });

  test("come in the order in which they were sent, each after the microtasks of the one before", async () => {
    const { port1, port2 } = channel();
    const seen: string[] = [];
    listen(port1, (message) => {
      const n = message as number;
      seen.push(`${n}`);
      // The third one outlasts the row, so the ones after it wait. Others come while they do, also
      // once a timer has ended the row.
      if (n === 3) work(2 * ROW);
      if (n <= 25) port2.postMessage(n + 25);
      void Promise.resolve()
        .then(() => undefined)
        .then(() => seen.push(`${n} done`));
    });
    const sent = Array.from({ length: 50 }, (_, index) => index + 1);
    for (const message of sent.slice(0, 25)) port2.postMessage(message);
    await until(() => seen.length === 100);
    expect(seen).toEqual(sent.flatMap((message) => [`${message}`, `${message} done`]));
  });

  test("of several ports keep the order of each", async () => {
    const [first, second] = [channel(), channel()];
    const seen: unknown[] = [];
    for (const { port1 } of [first, second]) {
      listen(port1, (message) => {
        seen.push(message);
        if (seen.length === 1) work(2 * ROW);
      });
    }
    for (let i = 0; i < 5; i++) first.port2.postMessage(`first ${i}`);
    for (let i = 0; i < 5; i++) second.port2.postMessage(`second ${i}`);
    await until(() => seen.length === 10);
    for (const name of ["first", "second"]) {
      expect(seen.filter((message) => String(message).startsWith(name))).toEqual(
        [0, 1, 2, 3, 4].map((i) => `${name} ${i}`),
      );
    }
  });
});

describe("a port that ends", () => {
  /** A port whose message 1 outlasts the row, so that the ones after it wait; and what it took. */
  function slowFirst(): { ending: MessageChannel; seen: unknown[] } {
    const ending = channel();
    const seen: unknown[] = [];
    listen(ending.port1, (message) => {
      seen.push(message);
      if (message === 1) work(2 * ROW);
    });
    return { ending, seen };
  }

  test("gives what waits of it, here and in the port, in order, and nothing twice", async () => {
    const { ending, seen } = slowFirst();
    for (const message of [1, 2, 3]) ending.port2.postMessage(message);
    await until(() => seen.length === 1);
    // The second and the third wait for the event loop, and the fourth in the port.
    ending.port2.postMessage(4);
    expect(takeAll(ending.port1)).toEqual([2, 3, 4]);
    await Bun.sleep(5 * ROW);
    expect(seen).toEqual([1]);
    expect(takeAll(ending.port1)).toEqual([]);
  });

  test("drops what waits of it, and nothing of another port", async () => {
    const { ending, seen } = slowFirst();
    const other = channel();
    listen(other.port1, (message) => seen.push(message));
    for (const message of [1, 2, 3]) ending.port2.postMessage(message);
    other.port2.postMessage("other");
    await until(() => seen.length === 1);
    forget(ending.port1);
    await until(() => seen.length === 2);
    await Bun.sleep(5 * ROW);
    expect(seen).toEqual([1, "other"]);
  });
});
