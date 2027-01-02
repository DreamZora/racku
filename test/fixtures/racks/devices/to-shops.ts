import { rackSwitch } from "racku/racks";
import { Streams } from "../../connectors.ts";
import { Stock } from "../connectors.ts";

/** The switch of the warehouse. */
export default rackSwitch({ model: "to-shops", needs: { stock: Stock, streams: Streams } });
