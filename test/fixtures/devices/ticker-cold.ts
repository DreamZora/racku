import { device } from "racku";
import ticker from "./ticker.ts";

/** The ticker, replaced by cold swaps: its old instance stops before the new one starts. */
export default device({ ...ticker, swap: "cold" });
