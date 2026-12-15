/**
 * A child for the test of a message at the edge of the count of objects and keys through Bun's
 * IPC, which stands for the chassis host, as `count-edge-worker.ts` stands for the bridge. It says
 * that it is ready, and then follows the Worker's words, in order:
 * - a message on a link, `{ k: "link", id, m }`, whose `m` is a call as `outbound()` returns it:
 *   it notes when the call arrived, by its clock, `performance.timeOrigin + performance.now()`,
 *   and its input's length and last item, and answers with them once the next message,
 *   `{ k: "next" }`, arrives;
 * - `{ k: "send" }`: it takes what `outbound()` gives a result whose value is an array of numbers
 *   one longer than the edge, which the walk refuses, and then sends the result at the edge, whose
 *   count is 2^22 - 1, as `outbound()` returns it toward the consumer, as the host sends a result,
 *   with `process.send()`, in the host's envelope. It walks and sends a clone of the result, as a
 *   relay receives a message through a port. Its next message says when the walk started, by its
 *   clock, how long the walk and `send()` held the child, how its memory rose, as `riseFrom()`
 *   reads it, and what `outbound()` gave the longer result.
 *
 * It isn't a device. It exits when its channel closes, and lives 40 s at most, less than the limit
 * of the test's process, 50 s.
 *
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#tests
 */
import { type Outcome, outbound } from "../../src/chassis/relay.ts";
import { numbers, RESULT_EDGE, riseFrom, seen } from "./count-edge.ts";
import { summary } from "./long-strings.ts";

setTimeout(() => process.exit(70), 40_000);
process.on("disconnect", () => process.exit(0));

const send = process.send?.bind(process);
if (send === undefined) throw new Error("the child has no IPC channel");

const toConsumer = { to: "consumer", where: ["memkv", "kv"], link: true } as const;
let noted: { at: number; seen: unknown } | undefined;

process.on("message", (message: { k?: unknown; m?: unknown }) => {
  const at = performance.timeOrigin + performance.now();
  if (message.k === "link") {
    noted = { at, seen: seen((message.m as { input?: unknown }).input) };
    return;
  }
  if (message.k === "next") {
    send({ k: "arrived", ...noted });
    noted = undefined;
    return;
  }
  if (message.k !== "send") return;
  const result = (value: unknown) => ({ t: "result", id: 2, ok: true, value });
  let value: number[] | undefined = numbers(RESULT_EDGE + 1);
  const refused = summary(outbound(result(value), toConsumer));
  value.pop();
  let cloned: unknown = structuredClone(result(value));
  value = undefined;
  Bun.gc(true);
  const rise = riseFrom();
  const start = performance.now();
  let outcome: Outcome | undefined = outbound(cloned, toConsumer);
  const walked = performance.now();
  if (outcome.act !== "send") throw new Error(`outbound() gave ${outcome.act}, not send`);
  send({ k: "link", id: 1, m: outcome.message });
  const sent = performance.now();
  const rose = rise();
  cloned = undefined;
  outcome = undefined;
  send({
    k: "sent",
    start: performance.timeOrigin + start,
    walk: walked - start,
    send: sent - walked,
    rise: rose,
    refused,
  });
});
send({ k: "ready" });
