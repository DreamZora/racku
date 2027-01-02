import { device } from "racku";
import { Uplink } from "racku/racks";
import * as v from "valibot";
import { Front, Stock } from "../connectors.ts";

const heard: number[] = [];
const states: unknown[] = [];

/** A device above an uplink, which uses the port of the other rack as any port of its own. */
export default device({
  model: "front",
  /** `work` is how long it is busy with each event of the stock, in ms. */
  config: v.optional(v.object({ work: v.number() }), { work: 0 }),
  needs: { stock: Stock, connection: Uplink },
  provides: { front: Front },
  powerOn(ctx) {
    ctx.on.stock.moved(({ n }) => {
      heard.push(n);
      for (const end = performance.now() + ctx.config.work; performance.now() < end; );
    });
    ctx.on.connection.changed((state) => void states.push(state));
    return {
      front: {
        async move(input) {
          const before = heard.length;
          await ctx.ports.stock.move(input);
          return heard.length - before;
        },
        heard: () => heard,
        states: () => states,
      },
    };
  },
});
