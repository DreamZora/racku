import { rackSwitch, Uplink } from "racku/racks";
import { Streams } from "../../connectors.ts";
import { Stock } from "../connectors.ts";

/**
 * The switch of a shop, which offers the ports of its uplink, and the one on which that says how its
 * own connection is.
 */
export default rackSwitch({
  model: "to-stalls",
  needs: { stock: Stock, streams: Streams, beyond: Uplink },
});
