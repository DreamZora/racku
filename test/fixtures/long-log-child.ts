/**
 * A child for the test of a log notice whose message is at the bound of a log entry's message,
 * 16,384 characters, which stands for the chassis host. Its argument names the width of the
 * message's characters, `one-byte` or `two-byte`. It builds a log notice as the Worker host posts
 * it, whose message has 16,384 characters of that width, marked at both ends, and whose data is a
 * text of 4,096 characters that `writeLogData()` writes, and takes the notice as `outbound()`
 * returns it. It then says that it is ready, and once its parent's Worker answers `send`, sends
 * the notice with `process.send()`, in the host's envelope, as the host sends, and then a message
 * that says it sent it.
 *
 * It isn't a device. It exits when its channel closes, and lives 20 s at most, less than the
 * test's timeout of 30 s: bun:test runs no `finally` of a test that times out, so a child that
 * hangs ends within its test, and its Worker answers with the child's exit.
 *
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#tests
 */
import { outbound } from "../../src/chassis/relay.ts";
import { LOG_MESSAGE_MAX, writeLogData } from "../../src/errors.ts";

setTimeout(() => process.exit(70), 20_000);
process.on("disconnect", () => process.exit(0));

const send = process.send?.bind(process);
if (send === undefined) throw new Error("the child has no IPC channel");
const fill = process.argv[2] === "two-byte" ? "Ā" : "x";
const notice = {
  op: "log",
  level: "info",
  message: `<${fill.repeat(LOG_MESSAGE_MAX - 2)}>`,
  ...writeLogData("Ā".repeat(4_094)),
};
const outcome = outbound(notice, { to: "rack", requested: () => undefined });
if (outcome.act !== "send") throw new Error(`outbound() gave ${outcome.act}, not send`);
process.on("message", (word) => {
  if (word !== "send") return;
  send({ k: "control", m: outcome.message });
  send({ k: "sent" });
});
send({ k: "ready" });
