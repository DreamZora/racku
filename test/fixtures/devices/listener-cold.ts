import { listenerDevice } from "../listener-device.ts";

/** Serves HTTP and WebSocket on listeners of its own, replaced by cold swaps with its count. */
export default listenerDevice("listener", true, "cold");
