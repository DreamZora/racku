/**
 * A program that starts a rack whose device posts malformed messages on its data channel, with no
 * top-level `await`, as `rack start` runs a rack: once a module like this one has evaluated, an
 * uncaught error of the main thread ends the process at once, with exit code 1.
 *
 * The device posts, while a call to it is in flight, a failed result for that call whose error is
 * `null`, and `null`. The program prints one line of JSON with what it saw, stops the rack, and
 * exits with code 0.
 *
 * @decision .agents/decisions/261210_222556-worker-channels.md#tests
 */
import { type LogEntry, rack, slot, start } from "racku";

const logs: LogEntry[] = [];

void start(rack("malformed", { slots: { 1: slot("./devices/taker.ts") } }), {
  baseDir: import.meta.dir,
  logger: (entry) => logs.push(entry),
}).then(async (running) => {
  const started = performance.now();
  const stalled = await running.call("taker.taker", "stall", undefined, { timeout: 500 }).then(
    () => "answered",
    (error: { code?: unknown }) => error.code,
  );
  const waited = Math.round(performance.now() - started);
  const echoed = await running.call("taker.taker", "echo", "served");
  const crashes = running.status()[0]?.crashes;
  await running.stop();
  const warnings = logs
    .filter((entry) => entry.message.startsWith("dropped"))
    .map(({ level, device, message }) => ({ level, device, message }));
  console.log(JSON.stringify({ stalled, waited, echoed, crashes, warnings }));
});
