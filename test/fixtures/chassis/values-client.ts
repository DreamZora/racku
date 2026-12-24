/**
 * The consumer of the tests of what crosses a process: it calls its need, a `test.values/v1`
 * port, with inputs that it makes in its own thread, values that can't cross a process among
 * them, beside buffers that it moves or streams whose cancels it records, and answers each call's
 * outcome; and it records the events of its need. A test mounts it `sled` and `chassis` alike.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#tests
 */
import { type CallOptions, device, RackError } from "racku";
import { Values, ValuesClient } from "../connectors.ts";
import { build, summary } from "./kinds.ts";

/** What the instance received of `value`, each as `summary()` tells it. */
const received: unknown[] = [];

type AnyMethod = (input: unknown, options?: CallOptions) => Promise<unknown>;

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
  model: "values-client",
  needs: { values: Values },
  provides: { client: ValuesClient },
  powerOn(ctx) {
    ctx.on.values.value((payload) => {
      received.push(summary(payload));
    });
    return {
      client: {
        async call({ member, input, spec, move, stream, timeout }) {
          const method = (ctx.ports.values as unknown as Record<string, AnyMethod>)[member];
          if (method === undefined) throw new RackError("VALUES_NO_MEMBER", member);
          const value = spec === undefined ? input : build(spec);
          const options: CallOptions = { timeout };
          let bytes: Uint8Array<ArrayBuffer> | undefined;
          let cancelled: string | null = null;
          let pulled = 0;
          let sent: unknown = value;
          if (move) {
            bytes = new Uint8Array(16).fill(1);
            options.transfer = [bytes.buffer];
            sent = { v: value, bytes };
          }
          if (stream) {
            sent = {
              v: value,
              bytes: new ReadableStream<Uint8Array>(
                {
                  pull(controller) {
                    if (pulled++ === 4) controller.close();
                    else controller.enqueue(new Uint8Array(1024).fill(1));
                  },
                  cancel(reason) {
                    cancelled = codeOf(reason);
                  },
                },
                { highWaterMark: 0 },
              ),
            };
          }
          const extra = () => ({
            ...(move ? { detached: bytes?.buffer.detached } : {}),
            ...(stream ? { cancelled } : {}),
          });
          try {
            const result = await method(sent, options);
            // What `take` and `takeStream` answer is a summary already.
            const value = member.startsWith("take") ? result : summary(result);
            return { ok: true, value, ...extra() };
          } catch (error) {
            // A cancel of the source can arrive a moment after the result.
            if (stream) await Bun.sleep(50);
            const e = error as RackError;
            return {
              ok: false,
              code: e.code,
              message: e.message,
              ...(e.data === undefined ? {} : { data: e.data }),
              ...extra(),
            };
          }
        },
        received: () => [...received],
        spin,
      },
    };
  },
});
