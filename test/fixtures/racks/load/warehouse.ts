import { uplink } from "racku/racks";
import { Streams } from "../../connectors.ts";
import { Orders } from "./connectors.ts";

/** The uplink of a shop under load, which provides what the warehouse offers. */
export default uplink({ model: "warehouse", provides: { orders: Orders, streams: Streams } });
