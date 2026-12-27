import { device } from "racku";
import aiAgent from "./ai-agent.ts";

/** A version of `ai-agent` that takes the snapshot of its runs, and then fails to activate. */
export default device({
  ...aiAgent,
  activate: () => {
    throw new Error("this version doesn't start");
  },
});
