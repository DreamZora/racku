import { uplink } from "racku/racks";
import { Stock } from "../connectors.ts";

const warehouse = uplink({ model: "warehouse", provides: { stock: Stock } });

/** The uplink of a shop that logs when it has left service, as no other device tells. */
export default {
  ...warehouse,
  async deactivate(...args: Parameters<NonNullable<typeof warehouse.deactivate>>) {
    await warehouse.deactivate?.(...args);
    args[0].log.info("out of service");
  },
};
