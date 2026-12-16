/**
 * A device file whose top level aborts its process, as a native extension that crashes while it
 * loads would: the rack inspects or boots it, and the load fails. It refuses to abort the test
 * runner's process.
 */
import { device } from "racku";
import { Native } from "../connectors.ts";
import { abortProcess } from "./guard.ts";

abortProcess();

export default device({
  model: "loader",
  provides: { native: Native },
  powerOn: () => ({
    native: {
      echo: (input) => input,
      abort() {},
      frame() {},
      terminate() {},
      whoami: () => ({ pid: process.pid, cwd: process.cwd(), env: {} }),
      spawn: () => 0,
      log() {},
      logKinds() {},
      shared: () => null,
      ping() {},
    },
  }),
});
