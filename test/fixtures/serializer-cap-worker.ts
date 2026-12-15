/**
 * A Worker for the test of the serializer's cap, which stands for the chassis bridge, in the
 * process of `serializer-cap-process.ts`, apart from the test's. It starts
 * `serializer-cap-child.ts` as the bridge starts the host's process, with Bun's IPC and
 * `serialization: "advanced"`, and:
 * - up, as the host sends: it tells the child to send a result that holds the two strings of
 *   `pastTheCap()`, past the cap of Bun's serializer, and takes the child's report of the error
 *   that its `process.send()` threw, and, when the child took it for a refusal, the outcome that
 *   `refusal()` gave the result, which crosses after it. It then ends that child, so that its
 *   memory is free again before this Worker builds the strings;
 * - down, as the bridge sends: it starts a new child, sends it a call that holds the same strings
 *   with `Subprocess.send()`, takes the error that it throws as a relay does, with the outcome that
 *   `refusal()` gives the call, and then sends a next message, which the child answers.
 *
 * It answers, for each direction, with the error's name, message, and code, `sendFailure()`'s
 * verdict, how long `send()` held its thread, the outcome of `refusal()` and the code of its
 * error, and whether the next message crossed. So about 4 GiB is held at a time: in the child, and
 * then in this Worker's process. It isn't a device.
 *
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#tests
 */
import { join } from "node:path";
import { type Outcome, refusal } from "../../src/chassis/relay.ts";
import { attempt, pastTheCap, summary } from "./long-strings.ts";

declare const self: Worker;

/** A child that stands for the host, and its messages in the order that they arrive. */
interface Child {
  process: Bun.Subprocess;
  /** The child's next message, which must be of the kind `k`. */
  next(k: string): Promise<Record<string, unknown>>;
}

const toProvider = { to: "provider", where: ["kv"] } as const;

/** Starts a child, as the bridge starts the host's process, and waits until it is ready. */
async function start(): Promise<Child> {
  const inbox: Record<string, unknown>[] = [];
  let wake: (() => void) | undefined;
  let exited: Error | undefined;
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "serializer-cap-child.ts")], {
    ipc(message) {
      inbox.push(message);
      wake?.();
    },
    serialization: "advanced",
    stdio: ["ignore", "inherit", "inherit"],
  });
  void child.exited.then((code) => {
    exited = new Error(`the child exited with code ${code} before it answered`);
    wake?.();
  });
  const next = async (k: string): Promise<Record<string, unknown>> => {
    for (;;) {
      const message = inbox.shift();
      if (message !== undefined) {
        if (message.k !== k) throw new Error(`the child sent ${message.k}, not ${k}`);
        return message;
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

/** Up: the child's `process.send()` of a result past the cap, and what crossed after it. */
async function up(child: Child) {
  child.process.send({ k: "send" });
  const { k: _k, outcome: act, ...report } = await child.next("report");
  // The failed result that refusal() gave, which the child sent after its report.
  const failure = act === "send" ? (await child.next("link")).m : undefined;
  const code = (failure as { error?: { code?: unknown } } | undefined)?.error?.code;
  return { ...report, outcome: { act, code }, next: true };
}

/** Down: this Worker's `Subprocess.send()` of a call past the cap, and the next message. */
async function down(child: Child) {
  let call: unknown = {
    t: "call",
    id: 1,
    member: "put",
    input: pastTheCap(),
    deadline: Date.now() + 60_000,
    idle: 30_000,
  };
  const report = attempt(() => child.process.send({ k: "link", id: 1, m: call }));
  const outcome: Outcome | undefined =
    report.verdict === "refused" ? refusal(call, toProvider) : undefined;
  call = undefined;
  Bun.gc(true);
  child.process.send({ k: "next" });
  await child.next("arrived");
  return {
    ...report,
    outcome: outcome === undefined ? { act: null, code: undefined } : summary(outcome),
    next: true,
  };
}

self.onmessage = async () => {
  let child: Child | undefined;
  let answer: unknown;
  try {
    child = await start();
    const sentUp = await up(child);
    await end(child);
    child = undefined;
    Bun.gc(true);
    child = await start();
    const sentDown = await down(child);
    answer = { up: sentUp, down: sentDown };
  } catch (error) {
    answer = { failed: String(error) };
  }
  await end(child);
  postMessage(answer);
};
