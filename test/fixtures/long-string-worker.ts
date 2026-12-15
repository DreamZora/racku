/**
 * A Worker for the tests of strings at the edge of the bounds through Bun's IPC, which stands for
 * the chassis bridge. Given a round, `long` or `boxed`, it starts `long-string-child.ts` as the
 * bridge starts the host's process, with Bun's IPC and `serialization: "advanced"`, once for each
 * direction:
 * - down, as the bridge sends to the host: it sends the child, on a link, a call as `outbound()`
 *   returns it toward the provider, whose input holds the round's strings, and then a next
 *   message, and takes the child's word of what arrived, and when;
 * - up, as the host sends to the bridge: it tells the child to send a result that holds the
 *   round's strings, and takes the result and the child's next message.
 *
 * It ends each child before it starts the next, and answers with, for each direction, what
 * arrived of the strings, how long the crossing took, from the start of `send()` by the sender's
 * clock until the receiver had the message by its own, `performance.timeOrigin +
 * performance.now()` in both, how long `send()` held the sender, whether the next message arrived,
 * and what `outbound()` gave the same message with a character more, which the walk refuses.
 *
 * The round `long` holds a one-byte string of 2^28 - 1 characters, marked at both ends, and the
 * round `boxed`, boxed strings of 2^16 - 1 characters in all. Each child only takes the long
 * string or only sends it, and this Worker sends it before it takes it, each string dropped once
 * sent or seen: a receiver keeps the buffer in which Bun's IPC read a message, as large as the
 * message, beside what it sends next.
 *
 * A receiver that fails to take a message throws as it takes it, uncaught, which ends this Worker,
 * or the child, and not the test's process, as it would end the bridge's. It isn't a device.
 *
 * It bounds its whole round, both children included, to {@link ROUND_MS}: past it, it kills the
 * child that it runs, and answers with the failure, within the tests' timeout of 60 s.
 *
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#tests
 */
import { join } from "node:path";
import { type Outcome, outbound } from "../../src/chassis/relay.ts";
import { BOXED_TOO_LONG, STRING_TOO_LONG } from "../../src/chassis/wire.ts";
import { boxed, longer, marked, seen, summary } from "./long-strings.ts";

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

/**
 * How long a round may take, in ms, from this Worker's start of it: less than the tests' timeout
 * of 60 s, so that a child that hangs, in either direction, ends within its test, and the test
 * fails with the round's failure. bun:test doesn't end a test's waits when it times out, so the
 * test's `finally`, which ends this Worker, runs only once they end.
 */
const ROUND_MS = 50_000;

/** The child that the round started last, which the round's bound kills. */
let current: Bun.Subprocess | undefined;

/** Starts a child, as the bridge starts the host's process, and waits until it is ready. */
async function start(): Promise<Child> {
  const inbox: Arrival[] = [];
  let wake: (() => void) | undefined;
  let exited: Error | undefined;
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "long-string-child.ts")], {
    ipc(message) {
      inbox.push({ message, at: performance.timeOrigin + performance.now() });
      wake?.();
    },
    serialization: "advanced",
    stdio: ["ignore", "inherit", "inherit"],
  });
  current = child;
  void child.exited.then((code) => {
    exited = new Error(`the child exited with code ${code} before it answered`);
    wake?.();
  });
  const next = async (k: string): Promise<Arrival> => {
    for (;;) {
      const arrival = inbox.shift();
      if (arrival !== undefined) {
        if (arrival.message.k !== k)
          throw new Error(`the child sent ${arrival.message.k}, not ${k}`);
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
 * Down, as the bridge sends to the host: sends a call whose input holds the round's strings, and
 * then the next message, and takes the child's word of what arrived, and when. It returns only
 * what it saw, so that the strings that it held are garbage once it returns.
 */
async function down(child: Child, round: string) {
  const strings = round === "long" ? marked(STRING_TOO_LONG - 1) : boxed(BOXED_TOO_LONG - 1);
  const call = (input: unknown) => ({
    t: "call",
    id: 1,
    member: "put",
    input,
    deadline: Date.now() + 60_000,
    idle: 30_000,
  });
  const refused = summary(outbound(call(longer(strings)), toProvider));
  const outcome: Outcome = outbound(call(strings), toProvider);
  if (outcome.act !== "send") throw new Error(`outbound() gave ${outcome.act}, not send`);
  const start = performance.now();
  child.process.send({ k: "link", id: 1, m: outcome.message });
  const held = performance.now() - start;
  child.process.send({ k: "next" });
  const { at, seen: arrived } = (await child.next("arrived")).message as {
    at: number;
    seen: unknown;
  };
  return {
    seen: arrived,
    crossing: at - (performance.timeOrigin + start),
    held,
    next: true,
    refused,
  };
}

/** Up, as the host sends to the bridge: takes the result that holds the round's strings. */
async function up(child: Child, round: string) {
  child.process.send({ k: "send", round });
  const result = await child.next("link");
  const arrived = { seen: seen((result.message.m as { value?: unknown }).value), at: result.at };
  result.message = {};
  const sent = (await child.next("sent")).message as {
    start: number;
    held: number;
    refused: unknown;
  };
  const crossing = arrived.at - sent.start;
  return { seen: arrived.seen, crossing, held: sent.held, next: true, refused: sent.refused };
}

self.onmessage = async (event: MessageEvent<string>) => {
  const round = event.data;
  let answered = false;
  const answer = (value: unknown): void => {
    if (answered) return;
    answered = true;
    postMessage(value);
  };
  // Past the bound, the round kills the child that it runs, which fails the step that waits for
  // it, and answers with its own failure in place of that step's.
  const bound = setTimeout(() => {
    current?.kill();
    answer({ failed: `the round took more than ${ROUND_MS / 1_000} s` });
  }, ROUND_MS);
  let child: Child | undefined;
  let result: unknown;
  try {
    child = await start();
    const sentDown = await down(child, round);
    await end(child);
    Bun.gc(true);
    child = await start();
    const sentUp = await up(child, round);
    result = { down: sentDown, up: sentUp };
  } catch (error) {
    result = { failed: String(error) };
  }
  await end(child);
  clearTimeout(bound);
  answer(result);
};
