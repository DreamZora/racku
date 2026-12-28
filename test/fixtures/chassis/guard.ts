/**
 * What keeps the fixtures of the `chassis` tests from ending the test runner's own process: a
 * fixture that aborts, kills its process, or writes to the channel's descriptor, refuses to, by
 * throwing, when it
 * runs in the process whose id `app.ts` puts in `RACKU_TEST_RUNNER_PID`, as it would if a test
 * mounted it as `sled`. In a `chassis` child, the process is the child's own.
 *
 * @decision .agents/decisions/261210_082430-chassis-form.md#tests
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#tests
 */
import { dlopen, FFIType } from "bun:ffi";
import { writeSync } from "node:fs";

/** Whether the code runs in the test runner's own process, where it must not abort. */
export function inTestRunner(): boolean {
  return String(process.pid) === process.env.RACKU_TEST_RUNNER_PID;
}

/**
 * Ends the process with `process.abort()`, a crash in native code, as SIGABRT on Linux and macOS
 * and exit code 134 on Windows.
 *
 * On Linux, the process leaves no core dump, unless `dump` is true. GitHub's Ubuntu runners write
 * one of a Bun process for 20 to 60 seconds, which holds its exit back, and keeps the disk so busy
 * that a test of the next file took more than 5 seconds to remove its directory. A test of an exit
 * that comes late, in which the device's watchdog bites first, has the dump written.
 *
 * @throws Error in the test runner's own process, which it leaves running.
 * @decision .agents/decisions/261210_142909-chassis-processes.md#crashes-whose-exit-comes-late
 */
export function abortProcess({ dump = false }: { dump?: boolean } = {}): void {
  if (inTestRunner()) throw new Error("a chassis fixture refuses to abort the test runner");
  if (!dump && process.platform === "linux") {
    const { symbols } = dlopen("libc.so.6", {
      prctl: {
        args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
        returns: FFIType.i32,
      },
    });
    // PR_SET_DUMPABLE is 4: the kernel dumps no process whose value is 0, also where its
    // core_pattern pipes the dump to a program, which RLIMIT_CORE doesn't stop.
    symbols.prctl(4, 0n, 0n, 0n, 0n);
  }
  process.abort();
}

/**
 * Ends the process at once with SIGKILL, or on Windows `TerminateProcess`, as the system ends a
 * process that crashed in native code, without the core dump that can hold back the exit of
 * `abort()` for many seconds.
 *
 * @throws Error in the test runner's own process, which it leaves running.
 */
export function killProcess(): void {
  if (inTestRunner()) throw new Error("a chassis fixture refuses to kill the test runner");
  process.kill(process.pid, "SIGKILL");
}

/**
 * Ends the process on Windows with `TerminateProcess` of `kernel32.dll`, through `bun:ffi`, and
 * the exit code `code`, a 32-bit value, such as `0xC0000005`, which Windows gives a process that
 * an access violation ends.
 *
 * @throws Error in the test runner's own process, which it leaves running, and on Linux and
 *   macOS, which end processes otherwise.
 */
export function terminateProcess(code: number): void {
  if (inTestRunner()) throw new Error("a chassis fixture refuses to end the test runner");
  if (process.platform !== "win32") throw new Error("TerminateProcess is Windows' own");
  const { symbols } = dlopen("kernel32.dll", {
    GetCurrentProcess: { args: [], returns: FFIType.u64 },
    TerminateProcess: { args: [FFIType.u64, FFIType.u32], returns: FFIType.i32 },
  });
  symbols.TerminateProcess(symbols.GetCurrentProcess(), code);
}

/**
 * Writes a frame of Bun's IPC with advanced serialization to descriptor 3, the channel of a
 * `chassis` child, as code in the child that writes to the channel would: the frame's type, 2 for
 * a message, its payload's length as a 32-bit little-endian number, and the payload, which here no
 * receiver can take. `corrupt` is the version of the serialization, 14, and twelve bytes of no tag
 * that it knows, as the probes of the chassis form wrote it; `string` declares a one-byte string of
 * 2^30 - 1 characters, which Bun 1.4.4's receiver refuses before it reads the string, in a frame of
 * 14 bytes.
 *
 * @throws Error in the test runner's own process, whose descriptor 3 is no channel of a child.
 */
export function writeFrame(kind: "corrupt" | "string"): void {
  if (inTestRunner()) {
    throw new Error("a chassis fixture refuses to write to the test runner's fd 3");
  }
  const payload =
    kind === "corrupt"
      ? Uint8Array.from([0x0e, 0, 0, 0, ...new Array<number>(12).fill(0xfe)])
      : Uint8Array.from([0x0e, 0, 0, 0, 0x10, 0xff, 0xff, 0xff, 0xbf]);
  const frame = new Uint8Array(5 + payload.length);
  frame[0] = 2;
  new DataView(frame.buffer).setUint32(1, payload.length, true);
  frame.set(payload, 5);
  writeSync(3, frame);
}
