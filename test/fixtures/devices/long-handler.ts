/**
 * A device whose handler of the probe's `pinged` event throws an error whose message has as many
 * characters as the event's `n`, for the test of the Worker host's own entry, `event handler for
 * probe.pinged failed: <message>`, which the host cuts to the bound of a log entry's message.
 *
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#tests
 */
import { device } from "racku";
import { Probe } from "../connectors.ts";

export default device({
  model: "long-handler",
  needs: { probe: Probe },
  powerOn(ctx) {
    ctx.on.probe.pinged(({ n }) => {
      throw new Error("e".repeat(n));
    });
    return {};
  },
});
