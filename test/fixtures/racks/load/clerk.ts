import { device } from "racku";
import { Clerk, Orders } from "./connectors.ts";

/** The numbers of the orders that it has heard of, which it hands over. */
let heard: number[] = [];

/** A device above an uplink, which uses the port of the other rack as any port of its own. */
export default device({
  model: "clerk",
  needs: { orders: Orders },
  provides: { clerk: Clerk },
  powerOn(ctx) {
    ctx.on.orders.placed(({ n }) => void heard.push(n));
    return {
      clerk: {
        async place(order, { deadline, signal }) {
          const timeout = Math.max(1, deadline - Date.now());
          const { n } = await ctx.ports.orders.place(order, { timeout, signal });
          return { n, heard: heard.lastIndexOf(n) !== -1 };
        },
        heard: () => heard,
      },
    };
  },
  snapshot: () => heard,
  restore(_ctx, state) {
    heard = state as number[];
  },
});
