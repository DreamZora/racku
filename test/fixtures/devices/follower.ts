import { device } from "racku";
import * as v from "valibot";
import { Follower, Ticker } from "../connectors.ts";

function spin(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // Busy-wait on purpose: the Worker handles nothing else, not even the rack, until it ends.
  }
}

let heard: { by: string; n: number }[] = [];

/**
 * Records the events of the ticker, in the order in which they come, and takes `each` ms for one. It
 * hands what it has heard over to its next instance, and logs the last of it as it powers off, for
 * which it takes `off` ms.
 */
export default device({
  model: "follower",
  needs: { ticker: Ticker },
  provides: { follower: Follower },
  config: v.optional(
    v.object({ each: v.optional(v.number(), 0), off: v.optional(v.number(), 0) }),
    {},
  ),
  powerOn(ctx) {
    ctx.on.ticker.ticked((tick) => {
      heard.push(tick);
      spin(ctx.config.each);
    });
    return { follower: { heard: () => heard, spin: ({ ms }) => spin(ms) } };
  },
  async powerOff(ctx) {
    if (ctx.config.off > 0) await Bun.sleep(ctx.config.off);
    ctx.log.info("follower powered off", { last: heard.at(-1)?.n });
  },
  snapshot: () => heard,
  restore(_ctx, state) {
    heard = [...(state as typeof heard), ...heard];
  },
});
