import { uplink } from "racku/racks";
import { Streams } from "../../connectors.ts";
import { Stock } from "../connectors.ts";

/** The uplink of a shop, or of a stall behind one, which provides what the warehouse offers. */
export default uplink({ model: "warehouse", provides: { stock: Stock, streams: Streams } });
