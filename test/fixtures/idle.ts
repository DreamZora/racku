/**
 * A process that the tests of a `chassis` device's processes start, through `processes.ts`: once
 * its event loop runs, it writes its process id on its standard output, a line, and does nothing
 * more, for a minute at most. Its arguments:
 * - `listen=<port>`: it first takes the TCP port of 127.0.0.1, which it holds while it runs; when
 *   it can't, it writes `error <message>` instead of its id, and exits with code 1;
 * - `setsid`, on Linux and macOS: it first moves itself to a session and a process group of its
 *   own through `bun:ffi`, as a daemon does; when it can't, it writes `error <message>` and exits
 *   with code 1;
 * - `ready=<path>`: it also writes its process id, a line, to the file at `<path>`, as a process
 *   without a standard output to read, such as one that broke away from a job object on Windows,
 *   tells that it runs.
 *
 * It isn't a device.
 *
 * @decision .agents/decisions/261210_142909-chassis-processes.md#tests
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#tests
 */
import { dlopen, FFIType } from "bun:ffi";
import { writeFileSync, writeSync } from "node:fs";

const args = process.argv.slice(2);

/** Writes a line at once, so that an exit that follows doesn't lose it. */
function line(text: string): void {
  try {
    writeSync(1, `${text}\n`);
  } catch {
    // No standard output to write to: no one waits for the line.
  }
}

function fail(text: string): never {
  line(`error ${text}`);
  process.exit(1);
}

setTimeout(() => process.exit(0), 60_000);

if (args.includes("setsid")) {
  const libc = process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";
  const { symbols } = dlopen(libc, { setsid: { args: [], returns: FFIType.i32 } });
  if (symbols.setsid() < 0) fail("setsid() failed");
}

const port = args.find((arg) => arg.startsWith("listen="))?.slice("listen=".length);
if (port !== undefined) {
  try {
    Bun.listen({ hostname: "127.0.0.1", port: Number(port), socket: { data() {} } });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

const ready = args.find((arg) => arg.startsWith("ready="))?.slice("ready=".length);
if (ready !== undefined) {
  try {
    writeFileSync(ready, `${process.pid}\n`);
  } catch {
    // The directory is gone: no one waits for the file any more.
  }
}

line(String(process.pid));
