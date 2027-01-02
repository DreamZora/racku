import { device } from "racku";
import * as v from "valibot";
import { Orders } from "./connectors.ts";

/** All orders, which it hands over, so that a swap of it loses no account of them. */
let all: { id: string; at: number }[] = [];

/** The provider of the racks under load. With `every`, it places one of its own every so many ms. */
export default device({
  model: "orders",
  provides: { orders: Orders },
  config: v.optional(v.object({ every: v.optional(v.number()) }), {}),
  powerOn: ({ emit }) => ({
    orders: {
      async place({ id, ms = 0, size = 0, endless = false }, { signal }) {
        const n = all.push({ id, at: Date.now() });
        void emit.orders.placed({ n, id });
        if (ms > 0) await Bun.sleep(ms);
        if (endless) await new Promise((gone) => signal.addEventListener("abort", gone));
        return { n, text: "x".repeat(size) };
      },
      all: () => all,
    },
  }),
  activate({ config, emit }, scope) {
    if (config.every === undefined) return;
    scope.every(config.every, () => {
      void emit.orders.placed({ n: all.push({ id: "", at: Date.now() }), id: "" });
    });
  },
  snapshot: () => all,
  restore(_ctx, state) {
    // A device of another kind may have had its name before.
    if (Array.isArray(state)) all = state;
  },
});
