/**
 * A device that logs long messages, of the lengths and the characters that its test names, for
 * the tests of the bound of a log entry's message.
 *
 * - `log({ length, chars, data })` logs at level `info` a message of `length` characters: `ascii`,
 *   `x` repeated; `controls`, `\u0001` repeated, which the text log writes in six characters each;
 *   or `pair`, `x` repeated with the first half of a pair of surrogates as its 16,383rd character.
 *   With `data: "beyond"`, it logs data beyond the bound of log data too. It answers `null`.
 * - `ping()` answers `"pong"`, to show that the device serves.
 *
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#tests
 */
import { connector, device, rpc } from "racku";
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
});

/** A message of `length` characters of the kind that a test names. */
function messageOf(length: number, chars: "ascii" | "controls" | "pair"): string {
  if (chars === "controls") return "\u0001".repeat(length);
  if (chars === "ascii") return "x".repeat(length);
  // The 16,383rd character is the first half of a pair, so the cut keeps 16,382.
  return `${"x".repeat(16_382)}😀${"x".repeat(length - 16_384)}`;
}

export default device({
  model: "long-text",
  provides: { text: LongText },
  powerOn: (ctx) => ({
    text: {
      log({ length, chars, data }) {
        const details = data === "beyond" ? { text: "d".repeat(5_000) } : undefined;
        ctx.log.info(messageOf(length, chars), details);
        return null;
      },
      ping: () => "pong" as const,
    },
  }),
});
