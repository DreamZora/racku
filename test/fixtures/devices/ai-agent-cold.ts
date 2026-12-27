import { device } from "racku";
import aiAgent from "./ai-agent.ts";

/** The device `ai-agent`, replaced by cold swaps: its old instance stops before the new one starts. */
export default device({ ...aiAgent, swap: "cold" });
