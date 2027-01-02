import { uplink } from "racku/racks";
import { Stock } from "../connectors.ts";

/** An uplink with ports that have the names of what every object in JavaScript has. */
export default uplink({
  model: "odd-names",
  provides: {
    stock: Stock,
    constructor: Stock,
    hasOwnProperty: Stock,
    prototype: Stock,
    toString: Stock,
  },
});
