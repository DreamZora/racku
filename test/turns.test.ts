/**
 * Tests for how the Worker host takes the messages of its ports: in order, and so that the event
 * loop still turns when they come without a pause.
 *
 * @decision .agents/decisions/261117_062959-watchdog.md#two-kinds-of-watchdog
 * @decision .agents/decisions/261226_001038-events-across-swaps.md#the-protocol
 */
import { afterEach, describe, expect, test } from "bun:test";
import { after, afterAll, forget, gather, listen, ROW, waitingOf } from "../src/turns.ts";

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

describe("messages that pass", () => {
  const passes = (message: unknown) => typeof message === "string";

  test("are handled as they come, ahead of those that wait, also of their own port", async () => {
    const { port1, port2 } = channel();
    const seen: unknown[] = [];
    listen(
      port1,
      (message) => {
        seen.push(message);
        if (message === 1) work(2 * ROW);
      },
      passes,
    );
    for (const message of [1, 2, "first", 3, "second", 4]) port2.postMessage(message);
    await until(() => seen.length === 6);
    expect(seen).toEqual([1, "first", "second", 2, 3, 4]);
  });

  test("are handled as the port is gathered, and the others wait their turn", async () => {
    const { port1, port2 } = channel();
    const seen: unknown[] = [];
    listen(port1, (message) => seen.push(message), passes);
    for (const message of [1, "first", 2]) port2.postMessage(message);
    expect(waitingOf(port1)).toEqual([1, 2]);
    expect(seen).toEqual(["first"]);
    await until(() => seen.length === 3);
    expect(seen).toEqual(["first", 1, 2]);
  });
});

describe("a port that is gathered", () => {
  test("has what waits in it handled ahead of what a port brings that is listened on only then", async () => {
    const [earlier, later] = [channel(), channel()];
    const seen: unknown[] = [];
    listen(earlier.port1, (message) => seen.push(message));
    // Bun hands out at most 1,024 messages of a port before it comes to the next port.
    for (let i = 0; i < 3_000; i++) earlier.port2.postMessage("earlier");
    later.port2.postMessage("later");
    gather(earlier.port1);
    listen(later.port1, (message) => seen.push(message));
    await until(() => seen.length === 3_001);
    expect(seen.indexOf("later")).toBe(3_000);
  });

  test("lists what waits of it, here and in the port, and leaves it in its place", async () => {
    const { port1, port2 } = channel();
    const other = channel();
    const seen: unknown[] = [];
    listen(port1, (message) => {
      seen.push(message);
      if (message === 1) work(2 * ROW);
    });
    listen(other.port1, (message) => seen.push(message));
    for (const message of [1, 2]) port2.postMessage(message);
    await until(() => seen.length === 1);
    other.port2.postMessage("other");
    port2.postMessage(3);
    expect(waitingOf(port1)).toEqual([2, 3]);
    expect(waitingOf(port1)).toEqual([2, 3]);
    await until(() => seen.length === 4);
    expect(seen.filter((message) => message !== "other")).toEqual([1, 2, 3]);
  });
});

describe("all that has come by now", () => {
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("is handled before what is to follow it, whichever port brought it, and what comes later isn't", async () => {
    const [first, second] = [channel(), channel()];
    const seen: unknown[] = [];
    for (const { port1 } of [first, second]) {
      listen(port1, (message) => {
        seen.push(message);
        if (message === 1) work(2 * ROW);
      });
    }
    for (const message of [1, 2, 3]) first.port2.postMessage(message);
    await until(() => seen.length === 1);
    // The second and the third wait for the event loop, and these in the ports.
    first.port2.postMessage(4);
    second.port2.postMessage("second");
    afterAll([first.port1, second.port1], () => seen.push("all"));
    first.port2.postMessage(5);
    expect(seen).toEqual([1]);
    await until(() => seen.length === 7);
    expect(seen).toEqual([1, 2, 3, 4, "second", "all", 5]);
  });

  test("is nothing when nothing waits, so that what is to follow runs at once", () => {
    const { port1 } = channel();
    listen(port1, () => {});
    let ran = false;
    afterAll([port1], () => {
      ran = true;
    });
    expect(ran).toBe(true);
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

  test("has what waits of it handled first, here and in the port, and then what another port brings", async () => {
    const { ending, seen } = slowFirst();
    const other = channel();
    for (const message of [1, 2, 3]) ending.port2.postMessage(message);
    await until(() => seen.length === 1);
    // The second and the third wait for the event loop, and the fourth in the port.
    ending.port2.postMessage(4);
    after(ending.port1, () => seen.push("ended"));
    listen(other.port1, (message) => seen.push(message));
    other.port2.postMessage("other");
    expect(seen).toEqual([1]);
    await until(() => seen.length === 6);
    expect(seen).toEqual([1, 2, 3, 4, "ended", "other"]);
  });

  test("ends without a wait for what other ports brought before", async () => {
    const { ending, seen } = slowFirst();
    const other = channel();
    listen(other.port1, (message) => seen.push(message));
    ending.port2.postMessage(1);
    for (let i = 0; i < 3; i++) other.port2.postMessage(`other ${i}`);
    ending.port2.postMessage(2);
    await until(() => seen.length === 1);
    after(ending.port1, () => seen.push("ended"));
    await until(() => seen.length === 6);
    expect(seen).toEqual([1, 2, "ended", "other 0", "other 1", "other 2"]);
  });

  test("ends at once when nothing waits of it", async () => {
    const { ending, seen } = slowFirst();
    after(ending.port1, () => seen.push("ended"));
    expect(seen).toEqual(["ended"]);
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
