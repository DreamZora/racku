import { rackSwitch } from "racku/racks";
import { Streams } from "../../connectors.ts";
import { Orders } from "./connectors.ts";

/** The switch of a warehouse under load. */
export default rackSwitch({ model: "to-shops", needs: { orders: Orders, streams: Streams } });
