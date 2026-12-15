/**
 * A child for the test of the serializer's cap, which stands for the chassis host, as
 * `serializer-cap-worker.ts` stands for the bridge. It says that it is ready, and then follows the
 * Worker's words:
 * - `{ k: "send" }`: it builds a result whose value holds the two strings of `pastTheCap()`, past
 *   the cap of Bun's serializer, and sends it with `process.send()`, in the host's envelope, as the
 *   host sends. It takes the error that `send()` throws as a relay does, and then sends, as its
 *   next messages, its report: the error's name, message, and code, `sendFailure()`'s verdict,
 *   and how long `send()` held the child; and the outcome that `refusal()` gives the result when
 *   `sendFailure()` takes the error for a refusal;
 * - `{ k: "next" }`: it answers `{ k: "arrived" }`, so that the Worker knows that its next message
 *   crossed.
 *
 * Its `send()` holds about 2 GiB beside the strings, so about 4 GiB of the child in all, for about
 * a second. It isn't a device. It exits when its channel closes, and lives 40 s at most, less than
 * the limit of the test's process, 50 s.
 *
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#tests
 */
import { refusal } from "../../src/chassis/relay.ts";
import { attempt, pastTheCap } from "./long-strings.ts";

setTimeout(() => process.exit(70), 40_000);
process.on("disconnect", () => process.exit(0));

const send = process.send?.bind(process);
if (send === undefined) throw new Error("the child has no IPC channel");

const toConsumer = { to: "consumer", where: ["memkv", "kv"], link: true } as const;

process.on("message", (message: { k?: unknown }) => {
  if (message.k === "next") {
    send({ k: "arrived" });
    return;
  }
  if (message.k !== "send") return;
  let result: unknown = { t: "result", id: 1, ok: true, value: pastTheCap() };
  const report = attempt(() => send({ k: "link", id: 1, m: result }));
  const outcome = report.verdict === "refused" ? refusal(result, toConsumer) : undefined;
  result = undefined;
  send({ k: "report", ...report, outcome: outcome?.act ?? null });
  if (outcome?.act === "send") send({ k: "link", id: 1, m: outcome.message });
});
send({ k: "ready" });
