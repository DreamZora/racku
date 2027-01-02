import { Uplink, uplink } from "racku/racks";
import { Streams } from "../../connectors.ts";
import { Stock } from "../connectors.ts";

/** The uplink of a stall, which provides what the shop has from the warehouse. */
export default uplink({
  model: "shop",
  provides: { stock: Stock, streams: Streams, beyond: Uplink },
});
