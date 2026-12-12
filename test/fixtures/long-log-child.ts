/**
 * A child for the test of a log notice whose message is just below the length from which the
 * chassis host cuts it, which stands for the host. Its argument names the width of the message's
 * characters, `one-byte` or `two-byte`. It builds a log notice as the Worker host posts it, whose
 * message has 2^24 - 1 characters of that width, marked at both ends, and whose data is a text of
 * 4,096 characters that `writeLogData()` writes, and takes the notice as `outbound()` returns it.
 * It then says that it is ready, and once its parent's Worker answers `send`, sends the notice
 * with `process.send()`, in the host's envelope, as the host sends. Its next message says when
 * that `send()` started, by the child's clock, `performance.timeOrigin + performance.now()`, and
 * how long it held the child.
 *
 * It isn't a device. It exits when its channel closes, and lives 20 s at most, less than the
 * test's timeout of 30 s: bun:test runs no `finally` of a test that times out, so a child that
 * hangs ends within its test, and its Worker answers with the child's exit.
 *
 * @decision .agents/decisions/261212_043208-chassis-log-data.md#tests
 */
import { outbound } from "../../src/chassis/relay.ts";
import { LOG_MESSAGE_TOO_LONG } from "../../src/chassis/wire.ts";
import { writeLogData } from "../../src/errors.ts";

setTimeout(() => process.exit(70), 20_000);
process.on("disconnect", () => process.exit(0));

const send = process.send?.bind(process);
if (send === undefined) throw new Error("the child has no IPC channel");
const fill = process.argv[2] === "two-byte" ? "Ā" : "x";
const notice = {
  op: "log",
  level: "info",
  message: `<${fill.repeat(LOG_MESSAGE_TOO_LONG - 3)}>`,
  ...writeLogData("Ā".repeat(4_094)),
};
const outcome = outbound(notice, { to: "rack", requested: () => undefined });
if (outcome.act !== "send") throw new Error(`outbound() gave ${outcome.act}, not send`);
process.on("message", (word) => {
  if (word !== "send") return;
  const start = performance.now();
  send({ k: "control", m: outcome.message });
  const held = performance.now() - start;
  send({ k: "sent", start: performance.timeOrigin + start, held });
});
send({ k: "ready" });
