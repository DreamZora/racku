/**
 * A device that uses a library written for `node:worker_threads`, as its code: the library posts
 * on `parentPort` as it loads, and takes each message there as one of its own, throwing on one
 * that it doesn't know. A slot that names no device has the rack name this one by its model, and
 * by its file's path until its boot answers.
 *
 * @decision .agents/decisions/261210_222556-worker-channels.md#tests
 */
import { parentPort } from "node:worker_threads";
import { connector, device, rpc } from "racku";
import * as v from "valibot";

// The library, which a message that it didn't post ends with an uncaught error.
parentPort?.on("message", (message: unknown) => {
  if ((message as { library?: unknown } | null)?.library !== "choker") {
    throw new Error("the library got a message that it doesn't know");
  }
});
parentPort?.postMessage({ library: "choker" });

const Choker = connector("test.choker/v1", {
  echo: rpc(v.unknown(), v.unknown()),
});

export default device({
  model: "choker",
  provides: { choker: Choker },
  powerOn: () => ({ choker: { echo: (input) => input } }),
});
