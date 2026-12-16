/**
 * The provider of the tests of what crosses a process: it takes inputs and answers what they are,
 * makes in its own thread values that can't cross a process, and returns or emits them, with
 * buffers that it moves or streams whose cancels it records, fails with errors that hold them, and
 * holds one in its snapshot when its configuration names it. A test mounts it `sled` and
 * `chassis` alike.
 *
 * Its configuration, all optional: `snapshot`, the value that its snapshot returns.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#tests
 */
import { device, RackError } from "racku";
import * as v from "valibot";
import { ValueSpec, Values } from "../connectors.ts";
import { build, summary } from "./kinds.ts";

/** The codes with which the sources of the instance's output streams were cancelled. */
const cancelled: string[] = [];
/** The buffer that the instance moved last. */
let moved: ArrayBuffer | undefined;

function codeOf(reason: unknown): string {
  return reason instanceof RackError ? reason.code : String(reason);
}

function spin(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // Busy on purpose: the event loop gets no turn.
  }
}

export default device({
  model: "values",
  provides: { values: Values },
  config: v.optional(v.looseObject({ snapshot: v.optional(ValueSpec) })),
  powerOn: (ctx) => ({
    values: {
      take: (input) => summary(input),
      async takeStream({ v: value, bytes }) {
        let read = 0;
        for await (const chunk of bytes) read += chunk.byteLength;
        return { v: summary(value), read };
      },
      make({ spec, move }, call) {
        const value = build(spec);
        if (!move) return value;
        const bytes = new Uint8Array(16).fill(1);
        moved = bytes.buffer;
        call.transfer(bytes.buffer);
        return { v: value, bytes };
      },
      makeStream(spec) {
        let pulled = 0;
        return {
          v: build(spec),
          bytes: new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                if (pulled++ === 4) controller.close();
                else controller.enqueue(new Uint8Array(1024).fill(1));
              },
              cancel(reason) {
                cancelled.push(codeOf(reason));
              },
            },
            { highWaterMark: 0 },
          ),
        };
      },
      seen: () => ({ cancelled: [...cancelled], detached: moved?.detached ?? null }),
      async emit({ spec, times }) {
        for (let count = 0; count < (times ?? 1); count++) {
          await ctx.emit.values.value(build(spec));
        }
      },
      fail({ data, codeLength, messageLength }) {
        const code = codeLength === undefined ? "VALUES_FAILED" : "C".repeat(codeLength);
        const message =
          messageLength === undefined ? "failed on purpose" : "m".repeat(messageLength);
        throw new RackError(code, message, data === undefined ? undefined : { v: build(data) });
      },
      async slow(ms) {
        await Bun.sleep(ms);
        return "slow";
      },
      spin,
      throwLong(length) {
        setTimeout(() => {
          throw new Error("e".repeat(length));
        }, 0);
      },
    },
  }),
  snapshot: (ctx) => (ctx.config?.snapshot === undefined ? {} : build(ctx.config.snapshot)),
  restore() {},
});
