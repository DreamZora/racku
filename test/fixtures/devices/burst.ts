import { device } from "racku";
import { Burst } from "../connectors.ts";

/** The moment that the first call names, at which every call is answered. */
let moment: Promise<void> | undefined;

/** A provider whose results leave its thread together, by the thousand. */
export default device({
  model: "burst",
  provides: { burst: Burst },
  powerOn: () => ({
    burst: {
      async wait({ ms }) {
        moment ??= Bun.sleep(ms);
        await moment;
        return "done";
      },
    },
  }),
});
