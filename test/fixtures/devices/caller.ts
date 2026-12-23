import { device, type RackError } from "racku";
import { Burst, Caller } from "../connectors.ts";

/** Makes many calls of a burst below it at once, and blocks its thread when asked to. */
export default device({
  model: "caller",
  needs: { burst: Burst },
  provides: { caller: Caller },
  powerOn: (ctx) => ({
    caller: {
      async waitAll({ ms, times }) {
        const outcomes: Record<string, number> = {};
        const call = async () => {
          const outcome = await ctx.ports.burst
            .wait({ ms })
            .catch((error: RackError) => error.code);
          outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
        };
        await Promise.all(Array.from({ length: times }, call));
        return outcomes;
      },
      block: ({ ms }) => Bun.sleepSync(ms),
    },
  }),
});
