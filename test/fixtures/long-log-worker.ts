/**
 * A Worker for the test of a log notice whose message is just below the length from which the
 * chassis host cuts it, which stands for the bridge. Given the width of the message's characters,
 * it starts `long-log-child.ts` as the bridge starts the host's process, with Bun's IPC and
 * `serialization: "advanced"`. Once the child is ready, it tells it to send the notice, takes the
 * notice and the child's next message, ends the child, and then answers with what arrived: the
 * envelope's kind; the message's length, its characters at both ends, and the notice's level and
 * data; whether `isControlNotice()` takes the notice; the kind of the next message; how long the
 * notice took to cross, and the span that contains it; and how long the child's `send()` held the
 * child.
 *
 * It times the crossing from the start of the child's `send()`, which the child gives by its
 * clock, `performance.timeOrigin + performance.now()`, until it has the notice, by its own. Beside
 * it, it times the span from just before it tells the child to send until it has the notice, by
 * its clock alone: the crossing, and that of the few bytes that tell the child to send, with no
 * clock of the child's.
 *
 * A receiver that fails to take the notice throws as it takes it, uncaught, which ends this
 * Worker, and not the test's process, as it would end the bridge's. It isn't a device.
 *
 * @decision .agents/decisions/261212_043208-chassis-log-data.md#tests
 */
import { join } from "node:path";
import { isControlNotice } from "../../src/protocol.ts";

declare const self: Worker;

/** The characters that the answer keeps of each end of the message. */
const ENDS = 3;

self.onmessage = async (event: MessageEvent<string>) => {
  let asked: number | undefined;
  let arrived: number | undefined;
  let envelope: unknown;
  const next = Promise.withResolvers<unknown>();
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, "long-log-child.ts"), event.data],
    {
      ipc(message, subprocess) {
        if (asked === undefined) {
          if ((message as { k?: unknown }).k !== "ready") {
            next.reject(new Error("the child sent a message before it was ready"));
            return;
          }
          asked = performance.now();
          subprocess.send("send");
        } else if (arrived === undefined) {
          arrived = performance.now();
          envelope = message;
        } else {
          next.resolve(message);
        }
      },
      serialization: "advanced",
      stdio: ["ignore", "inherit", "inherit"],
    },
  );
  void child.exited.then((code) => {
    next.reject(new Error(`the child exited with code ${code} before its next message`));
  });
  let answer: unknown;
  try {
    const sent = (await next.promise) as { k?: unknown; start?: unknown; held?: unknown };
    const { k, m } = envelope as { k?: unknown; m?: Record<string, unknown> };
    const message = typeof m?.message === "string" ? m.message : undefined;
    answer = {
      kind: k,
      length: message?.length,
      head: message?.slice(0, ENDS),
      tail: message?.slice(-ENDS),
      level: m?.level,
      data: m?.data,
      taken: isControlNotice(m),
      next: sent.k,
      crossing: performance.timeOrigin + (arrived as number) - (sent.start as number),
      span: (arrived as number) - (asked as number),
      held: sent.held,
    };
  } catch (error) {
    answer = { failed: String(error) };
  }
  child.kill();
  await child.exited;
  postMessage(answer);
};
