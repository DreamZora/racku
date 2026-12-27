import { device } from "racku";
import aiAgent from "./ai-agent.ts";

/** A version of `ai-agent` that fails to activate once all runs that its host went on with are done. */
export default device({
  ...aiAgent,
  activate: async (ctx, ports) => {
    await aiAgent.activate?.(ctx, ports);
    const { kv } = ctx.ports;
    for (;;) {
      const keys = await kv.keys("run/");
      const states = await Promise.all(keys.map((key) => kv.get(key)));
      if (states.every((state) => state?.includes('"status":"done"'))) break;
      await Bun.sleep(5);
    }
    throw new Error("this version fails late");
  },
});
