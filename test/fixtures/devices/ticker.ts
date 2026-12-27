import { device } from "racku";
import * as v from "valibot";
import { Ticker } from "../connectors.ts";

// Names the instance in its events, so that tests can tell the old and the new one apart.
const by = crypto.randomUUID();
let n = 0;
let timer: ReturnType<typeof setInterval> | undefined;
const deactivated = Promise.withResolvers<void>();

/**
 * Emits numbered events: `first` of them at once in `activate`, then one each ms unless `ticks` is
 * `false`, and `last` at once in `deactivate`, which logs how many there were. Each call to `work`
 * ends with one more.
 */
export default device({
  model: "ticker",
  provides: { ticker: Ticker },
  config: v.optional(
    v.object({
      first: v.optional(v.number(), 1),
      last: v.optional(v.number(), 0),
      ticks: v.optional(v.boolean(), true),
    }),
    {},
  ),
  powerOn: (ctx) => ({
    ticker: {
      async work({ ms, block, stopped }) {
        if (stopped) await deactivated.promise;
        const until = performance.now() + ms;
        while (block && performance.now() < until) {
          // Busy-wait on purpose: the Worker handles nothing else, not even the rack, until it ends.
        }
        if (!block) await Bun.sleep(ms);
        await ctx.emit.ticker.ticked({ by, n: ++n });
        return n;
      },
      crash() {
        setTimeout(() => process.exit(3), 0);
      },
    },
  }),
  activate(ctx) {
    const tick = () => ctx.emit.ticker.ticked({ by, n: ++n });
    for (let i = 0; i < ctx.config.first; i++) void tick();
    if (ctx.config.ticks) timer = setInterval(tick, 1);
  },
  deactivate(ctx) {
    deactivated.resolve();
    clearInterval(timer);
    for (let i = 0; i < ctx.config.last; i++) void ctx.emit.ticker.ticked({ by, n: ++n });
    ctx.log.info("ticker stopped", { n });
  },
});
