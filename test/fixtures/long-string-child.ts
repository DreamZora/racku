/**
 * A child for the tests of strings at the edge of the bounds through Bun's IPC, which stands for
 * the chassis host, as `long-string-worker.ts` stands for the bridge. It says that it is ready,
 * and then follows the Worker's words, in order:
 * - a message on a link, `{ k: "link", id, m }`, whose `m` is a call as `outbound()` returns it:
 *   it notes when the call arrived, by its clock, `performance.timeOrigin + performance.now()`,
 *   and what its input holds, and answers with both once the next message, `{ k: "next" }`,
 *   arrives;
 * - `{ k: "send", round }`: it builds a result whose value holds the round's strings, takes it as
 *   `outbound()` returns it toward the consumer, as the host sends a result, and sends it with
 *   `process.send()`, in the host's envelope. Its next message says when that `send()` started,
 *   by its clock, how long it held the child, and what `outbound()` gave the same result with a
 *   character more, which the walk refuses.
 *
 * The round `long` holds a one-byte string of 2^28 - 1 characters, marked at both ends, and the
 * round `boxed`, boxed strings of 2^16 - 1 characters in all. It drops each string once it has
 * sent or noted it, so that it holds at most one at a time.
 *
 * It isn't a device. It exits when its channel closes. Its Worker kills it once the round has
 * taken 50 s, less than the tests' timeout of 60 s, so that a child that hangs ends within its
 * test. On its own, it lives 50 s at most, in case its Worker can't, such as when a `send()` holds
 * the Worker's thread.
 *
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#tests
 */
import { type Outcome, outbound } from "../../src/chassis/relay.ts";
import { BOXED_TOO_LONG, STRING_TOO_LONG } from "../../src/chassis/wire.ts";
import { boxed, longer, marked, seen, summary } from "./long-strings.ts";

setTimeout(() => process.exit(70), 50_000);
process.on("disconnect", () => process.exit(0));

const send = process.send?.bind(process);
if (send === undefined) throw new Error("the child has no IPC channel");

const toConsumer = { to: "consumer", where: ["memkv", "kv"], link: true } as const;
let noted: { at: number; seen: unknown } | undefined;

process.on("message", (message: { k?: unknown; round?: unknown; m?: unknown }) => {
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
  Bun.gc(true);
  let value: string | unknown[] | undefined =
    message.round === "long" ? marked(STRING_TOO_LONG - 1) : boxed(BOXED_TOO_LONG - 1);
  const result = (held: unknown) => ({ t: "result", id: 2, ok: true, value: held });
  const refused = summary(outbound(result(longer(value)), toConsumer));
  let outcome: Outcome | undefined = outbound(result(value), toConsumer);
  if (outcome.act !== "send") throw new Error(`outbound() gave ${outcome.act}, not send`);
  const start = performance.now();
  send({ k: "link", id: 1, m: outcome.message });
  const held = performance.now() - start;
  value = undefined;
  outcome = undefined;
  send({ k: "sent", start: performance.timeOrigin + start, held, refused });
});
send({ k: "ready" });
