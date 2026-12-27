import { device } from "racku";
import follower from "./follower.ts";

/** The follower, replaced by cold swaps: its old instance stops before the new one starts. */
export default device({ ...follower, swap: "cold" });
