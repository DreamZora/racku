/**
 * A device that gives the rack long texts, of the lengths and the characters that its test names,
 * for the tests of the bound of a log entry's message and of a device's texts in the rack's own
 * messages and errors.
 *
 * - `log({ length, chars, data })` logs at level `info` a message of `length` characters: `ascii`,
 *   `x` repeated; `controls`, `\u0001` repeated, which the text log writes in six characters each;
 *   or `pair`, `x` repeated with the first half of a pair of surrogates as its 16,383rd character.
 *   With `data: "beyond"`, it logs data beyond the bound of log data too. It answers `null`.
 * - `ping()` answers `"pong"`, to show that the device serves.
 * - `crash(length)` throws, in a task of its own, an error whose message has `length` characters,
 *   which ends the device's Worker, and never answers; `wait()` never answers.
 * - `starve()` stops feeding the watchdog that activate arms.
 *
 * Its configuration:
 * - `watchdog`, the length of the name of a watchdog of 1,000 ms that activate arms, `w` repeated,
 *   and feeds every 100 ms until `starve()`, or never, with `starved`;
 * - `powerOnMs`, how long powerOn takes;
 * - `failActivate`, the path of a file while which exists activate throws `MY_CODE` with a message
 *   of 1 MiB, `a` repeated: the file stays, so that the new instance of a hot swap and the old one
 *   that activates again both throw.
 *
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#tests
 */
import { existsSync } from "node:fs";
import { connector, device, RackError, rpc } from "racku";
import * as v from "valibot";

const LongText = connector("test.long-text/v1", {
  log: rpc(
    v.object({
      length: v.number(),
      chars: v.picklist(["ascii", "controls", "pair"]),
      data: v.optional(v.literal("beyond")),
    }),
    v.null(),
  ),
  ping: rpc(v.undefined(), v.literal("pong")),
  crash: rpc(v.number(), v.null()),
  wait: rpc(v.undefined(), v.null()),
  starve: rpc(v.undefined(), v.null()),
});

const Config = v.optional(
  v.object({
    watchdog: v.optional(v.number()),
    starved: v.optional(v.boolean()),
    powerOnMs: v.optional(v.number()),
    failActivate: v.optional(v.string()),
  }),
  {},
);

/** A message of `length` characters of the kind that a test names. */
function messageOf(length: number, chars: "ascii" | "controls" | "pair"): string {
  if (chars === "controls") return "\u0001".repeat(length);
  if (chars === "ascii") return "x".repeat(length);
  // The 16,383rd character is the first half of a pair, so the cut keeps 16,382.
  return `${"x".repeat(16_382)}😀${"x".repeat(length - 16_384)}`;
}

let starved = false;

export default device({
  model: "long-text",
  provides: { text: LongText },
  config: Config,
  async powerOn(ctx) {
    if (ctx.config.powerOnMs !== undefined) await Bun.sleep(ctx.config.powerOnMs);
    starved = ctx.config.starved === true;
    return {
      text: {
        log({ length, chars, data }) {
          const details = data === "beyond" ? { text: "d".repeat(5_000) } : undefined;
          ctx.log.info(messageOf(length, chars), details);
          return null;
        },
        ping: () => "pong" as const,
        crash(length) {
          setTimeout(() => {
            throw new Error("c".repeat(length));
          });
          return new Promise<null>(() => {});
        },
        wait: () => new Promise<null>(() => {}),
        starve() {
          starved = true;
          return null;
        },
      },
    };
  },
  activate(ctx, scope) {
    const failing = ctx.config.failActivate;
    if (failing !== undefined && existsSync(failing)) {
      throw new RackError("MY_CODE", "a".repeat(1024 * 1024));
    }
    if (ctx.config.watchdog === undefined) return;
    const dog = scope.watchdog(1_000, "w".repeat(ctx.config.watchdog));
    scope.every(100, () => {
      if (!starved) dog.feed();
    });
  },
});
