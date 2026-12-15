/**
 * A Worker for the test of a message at the edge of the count of objects and keys through Bun's
 * IPC, which stands for the chassis bridge, in the process of `count-edge-process.ts`, apart from
 * the test's. It starts `count-edge-child.ts` as the bridge starts the host's process, with Bun's
 * IPC and `serialization: "advanced"`, once for each direction:
 * - down, as the bridge sends to the host: it takes what `outbound()` gives a call whose input is
 *   an array of numbers one longer than the edge, which the walk refuses, and then sends the child,
 *   on a link, the call at the edge, whose count is 2^22 - 1, as `outbound()` returns it toward
 *   the provider, and then a next message, and takes the child's word of what arrived, and when.
 *   It walks and sends a clone of the call, as a relay receives a message through a port, and
 *   reads how its process's memory rose, as `riseFrom()` reads it;
 * - up, as the host sends to the bridge: it tells the child to send a result whose value is such
 *   an array, and takes the result and the child's next message, its report.
 *
 * It ends each child before it starts the next, so that each process only sends or only takes the
 * array, and answers with, for each direction, what arrived of the array, how long the crossing
 * took, from the start of the sender's walk by its clock until the receiver had the message by its
 * own, `performance.timeOrigin + performance.now()` in both, how long the walk and `send()` held
 * the sender, how the sender's memory rose, whether the next message arrived, and what
 * `outbound()` gave the message with a number more.
 *
 * A receiver that fails to take a message throws as it takes it, uncaught, which ends this Worker,
 * or the child, and not the test's process. It isn't a device. The process of
 * `count-edge-process.ts` lives 50 s at most, within the test's timeout of 60 s.
 *
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#tests
 */
import { join } from "node:path";
import { type Outcome, outbound } from "../../src/chassis/relay.ts";
import { CALL_EDGE, numbers, riseFrom, seen } from "./count-edge.ts";
import { summary } from "./long-strings.ts";

declare const self: Worker;

/** A message of the child, with when it arrived, by this Worker's clock. */
interface Arrival {
  message: { k?: unknown; [field: string]: unknown };
  at: number;
}

/** A child that stands for the host, and its messages in the order that they arrive. */
interface Child {
  process: Bun.Subprocess;
  /** The child's next message, which must be of the kind `k`. */
  next(k: string): Promise<Arrival>;
}

const toProvider = { to: "provider", where: ["kv"] } as const;

/** Starts a child, as the bridge starts the host's process, and waits until it is ready. */
async function start(): Promise<Child> {
  const inbox: Arrival[] = [];
  let wake: (() => void) | undefined;
  let exited: Error | undefined;
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "count-edge-child.ts")], {
    ipc(message) {
      inbox.push({ message, at: performance.timeOrigin + performance.now() });
      wake?.();
    },
    serialization: "advanced",
    stdio: ["ignore", "inherit", "inherit"],
  });
  void child.exited.then((code) => {
    exited = new Error(`the child exited with code ${code} before it answered`);
    wake?.();
  });
  const next = async (k: string): Promise<Arrival> => {
    for (;;) {
      const arrival = inbox.shift();
      if (arrival !== undefined) {
        if (arrival.message.k !== k) {
          throw new Error(`the child sent ${arrival.message.k}, not ${k}`);
        }
        return arrival;
      }
      if (exited !== undefined) throw exited;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  };
  const started = { process: child, next };
  await next("ready");
  return started;
}

/** Ends a child, and waits for its exit. */
async function end(child: Child | undefined): Promise<void> {
  if (child === undefined) return;
  child.process.kill();
  await child.process.exited;
}

/**
 * Down, as the bridge sends to the host: sends the call at the edge, and then the next message,
 * and takes the child's word of what arrived, and when. It returns only what it saw and measured,
 * so that the array is garbage once it returns.
 */
async function down(child: Child) {
  const call = (input: unknown) => ({
    t: "call",
    id: 1,
    member: "put",
    input,
    deadline: Date.now() + 60_000,
    idle: 30_000,
  });
  let input: number[] | undefined = numbers(CALL_EDGE + 1);
  const refused = summary(outbound(call(input), toProvider));
  input.pop();
  let cloned: unknown = structuredClone(call(input));
  input = undefined;
  Bun.gc(true);
  const rise = riseFrom();
  const start = performance.now();
  let outcome: Outcome | undefined = outbound(cloned, toProvider);
  const walked = performance.now();
  if (outcome.act !== "send") throw new Error(`outbound() gave ${outcome.act}, not send`);
  child.process.send({ k: "link", id: 1, m: outcome.message });
  const sent = performance.now();
  const rose = rise();
  cloned = undefined;
  outcome = undefined;
  child.process.send({ k: "next" });
  const { at, seen: arrived } = (await child.next("arrived")).message as {
    at: number;
    seen: unknown;
  };
  return {
    seen: arrived,
    crossing: at - (performance.timeOrigin + start),
    walk: walked - start,
    send: sent - walked,
    rise: rose,
    next: true,
    refused,
  };
}

/** Up, as the host sends to the bridge: takes the result at the edge, and the child's report. */
async function up(child: Child) {
  child.process.send({ k: "send" });
  const result = await child.next("link");
  const arrived = { seen: seen((result.message.m as { value?: unknown }).value), at: result.at };
  result.message = {};
  const sent = (await child.next("sent")).message as {
    start: number;
    walk: number;
    send: number;
    rise: unknown;
    refused: unknown;
  };
  return {
    seen: arrived.seen,
    crossing: arrived.at - sent.start,
    walk: sent.walk,
    send: sent.send,
    rise: sent.rise,
    next: true,
    refused: sent.refused,
  };
}

self.onmessage = async () => {
  let child: Child | undefined;
  let answer: unknown;
  try {
    child = await start();
    const sentDown = await down(child);
    await end(child);
    child = undefined;
    Bun.gc(true);
    child = await start();
    const sentUp = await up(child);
    answer = { down: sentDown, up: sentUp };
  } catch (error) {
    answer = { failed: String(error) };
  }
  await end(child);
  postMessage(answer);
};
