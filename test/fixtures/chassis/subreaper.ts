/**
 * A preload for a `rack` process of the tests, on Linux: it makes the process a subreaper, through
 * `prctl(PR_SET_CHILD_SUBREAPER)` of `bun:ffi`, as a service manager or a container's init can be,
 * so that the processes of its children's groups that a kill ends become its own children, which
 * Bun doesn't reap.
 *
 * @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
 * @decision .agents/decisions/261210_142909-chassis-processes.md#tests
 */
import { dlopen, FFIType } from "bun:ffi";

const PR_SET_CHILD_SUBREAPER = 36;
const { symbols } = dlopen("libc.so.6", {
  prctl: {
    args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
    returns: FFIType.i32,
  },
});
if (symbols.prctl(PR_SET_CHILD_SUBREAPER, 1n, 0n, 0n, 0n) !== 0) {
  throw new Error("prctl(PR_SET_CHILD_SUBREAPER) failed");
}
