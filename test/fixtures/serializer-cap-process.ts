/**
 * The process of the test of the serializer's cap, apart from the test's, so that what `send()`
 * holds, about 4 GiB at a time, stays out of the test's process. Its main thread starts
 * `serializer-cap-worker.ts`, which stands for the bridge, writes the Worker's answer to its
 * output as one line of JSON, and exits.
 *
 * It isn't a device. It lives 50 s at most, less than the test's timeout of 60 s, and writes
 * `{ "failed": ... }` then: bun:test runs no `finally` of a test that times out, so a process that
 * hangs ends within its test, and its children with their channels.
 *
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#tests
 */
import { join } from "node:path";

setTimeout(() => {
  console.log(JSON.stringify({ failed: "the process of the test timed out after 50 s" }));
  process.exit(70);
}, 50_000);

const worker = new Worker(join(import.meta.dir, "serializer-cap-worker.ts"));
const answer = await new Promise<unknown>((resolve) => {
  worker.addEventListener("message", (event) => resolve((event as MessageEvent).data));
  worker.addEventListener("error", (event) => {
    resolve({ failed: `the Worker failed: ${(event as ErrorEvent).message}` });
  });
  worker.addEventListener("close", () =>
    resolve({ failed: "the Worker ended before it answered" }),
  );
  worker.postMessage("run");
});
console.log(JSON.stringify(answer));
worker.terminate();
process.exit(0);
