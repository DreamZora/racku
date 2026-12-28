/**
 * Tests of what the guides say of `chassis` devices and no other test holds: native code that ends
 * its process, from a device of each form; the guide's calls one at a time, which find the input
 * that ended a device; a query of `sqlite` that never ends; the unplug of a device whose process is
 * stuck; buffers that move to and from a child process, a shared
 * `WebAssembly.Memory`, the shapes in which many values cross, and a call whose input takes longer
 * to cross than the call's timeout; the entries that `memkv` hands over; and the terminal that a
 * device opens.
 *
 * @decision .agents/decisions/261210_082430-chassis-form.md#what-the-form-is-for
 * @decision .agents/decisions/261210_082430-chassis-form.md#values-that-cross
 * @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#the-documentation
 */
import { CString, dlopen, FFIType, type Pointer } from "bun:ffi";
import { afterEach, describe, expect, test } from "bun:test";
import { closeSync, constants, writeSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type RackHandle, slot } from "racku";
import { sqlite } from "racku/std";
import { resetSeams, setSeams } from "../src/chassis/entries.ts";
import { COUNT_TOO_HIGH, CROSSING_BOUNDS, crossing } from "../src/chassis/wire.ts";
import memkvDevice from "../src/std/memkv.ts";
import {
  errorOf,
  FIXTURES,
  ROOT,
  type TempApp,
  tempApp,
  useRacks,
  WINDOWS,
  waitFor,
} from "./fixtures/app.ts";
import { build } from "./fixtures/chassis/kinds.ts";
import { typecheck } from "./fixtures/typecheck.ts";

const startRack = useRacks();

const apps: TempApp[] = [];
afterEach(async () => {
  resetSeams();
  await Promise.all(apps.splice(0).map((app) => app.remove()));
});

const LIBC = process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";

describe("faults in native code", () => {
  const CONNECTORS = `import { connector, rpc } from "racku";
import * as v from "valibot";

export const Ender = connector("test.ender/v1", {
  echo: rpc(v.string(), v.string()),
  end: rpc(v.undefined(), v.undefined()),
});
`;

  /** A device whose native code ends its process, as a library that calls \`exit()\` does. */
  const ENDER = `import { dlopen, FFIType } from "bun:ffi";
import { device } from "racku";
import { terminateProcess } from "../chassis/guard.ts";
import { Ender } from "../connectors.ts";

function endProcess(): void {
  if (process.platform === "win32") return terminateProcess(3);
  const libc = dlopen(${JSON.stringify(LIBC)}, { _exit: { args: [FFIType.i32], returns: FFIType.void } });
  libc.symbols._exit(3);
}

export default device({
  model: "ender",
  provides: { ender: Ender },
  powerOn: () => ({
    ender: {
      echo: (text) => text,
      end() {
        setTimeout(endProcess, 0);
      },
    },
  }),
});
`;

  /** Runs two of the devices, \`native\` in the form of its argument, and ends \`native\`'s process. */
  const MAIN = `import { rack, slot, start } from "racku";

const form = process.argv[2] as "sled" | "chassis";
const running = await start(
  rack("native", {
    slots: {
      1: slot("./devices/ender.ts", { name: "other" }),
      2: slot("./devices/ender.ts", { name: "native", form }),
    },
  }),
  { baseDir: import.meta.dir, logger: () => {} },
);
const back = new Promise<void>((resolve) => {
  running.subscribe((event) => {
    if (event.type === "power" && event.device === "native" && event.state === "on") resolve();
  });
});
console.log("started");
await running.call("native.ender", "end", undefined).catch(() => undefined);
await back;
console.log(await running.call("other.ender", "echo", "other serves on"));
console.log(await running.call("native.ender", "echo", "native serves again"));
console.log(running.status().map((device) => \`\${device.name}: \${device.crashes}\`).join(", "));
await running.stop();
`;

  // _exit() of the system's library stands for a crash in native code, whose exit a system's
  // core-dump handler can hold back for seconds; abort() in a chassis device has tests in
  // test/chassis.test.ts.
  // @doc docs/guides/faults.md#faults-in-native-code
  // @decision .agents/decisions/261210_082430-chassis-form.md#what-the-form-is-for
  test("native code that ends its process takes the rack and its other device down from a sled device, and from a chassis device only that device, which resets", async () => {
    const app = await tempApp(["chassis/guard.ts"], FIXTURES);
    apps.push(app);
    await app.write("connectors.ts", CONNECTORS);
    await app.write("devices/ender.ts", ENDER);
    await app.write("main.ts", MAIN);
    const run = async (form: "sled" | "chassis") => {
      const child = Bun.spawn([process.execPath, "main.ts", form], {
        cwd: app.dir,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "inherit",
      });
      const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
      return { code, lines: stdout.split("\n").filter((line) => line !== "") };
    };
    expect(await run("sled")).toEqual({ code: 3, lines: ["started"] });
    expect(await run("chassis")).toEqual({
      code: 0,
      lines: ["started", "other serves on", "native serves again", "other: 0, native: 1"],
    });
  });

  const SCAN_CONNECTORS = `import { connector, rpc } from "racku";
import * as v from "valibot";

const scan = rpc(v.instance(Uint8Array), v.string());
export const Scanner = connector("test.scanner/v1", { scan });
export const Api = connector("test.scans/v1", { scan });
`;

  /** A device whose native code crashes at an image that begins with 1, and hangs at 2. */
  const SCANNER = `import { device } from "racku";
import { abortProcess, inTestRunner } from "../chassis/guard.ts";
import { Scanner } from "../connectors.ts";

export default device({
  model: "scanner",
  provides: { scanner: Scanner },
  powerOn: () => ({
    scanner: {
      scan(image) {
        if (image[0] === 1) abortProcess();
        if (image[0] === 2 && !inTestRunner()) for (;;);
        return \`scanned \${image[0]}\`;
      },
    },
  }),
});
`;

  /** The code of the guide's section on inputs that end a device, in the device that it's for. */
  const scansDevice = async () => {
    const guide = await Bun.file(join(ROOT, "docs", "guides", "faults.md")).text();
    const section = guide.split("\n## Inputs that end a device\n")[1]?.split("\n## ")[0] ?? "";
    const code = /```ts\n([\s\S]*?)```/.exec(section)?.[1];
    if (code === undefined) throw new Error("the guide has no code for inputs that end a device");
    return `import { type DeviceContext, device } from "racku";
import { Api, Scanner } from "../connectors.ts";

const needs = { scanner: Scanner };
const provides = { scans: Api };
type Context = DeviceContext<typeof needs, typeof provides, unknown>;

${code}
export default device({
  model: "scans",
  needs,
  provides,
  powerOn: (ctx) => ({ scans: { scan: (image) => scan(ctx, image) } }),
});
`;
  };

  // The process ends without a core dump, so that its exit comes before a watchdog's bite.
  // @doc docs/guides/faults.md#inputs-that-end-a-device
  // @doc docs/guides/faults.md#faults-in-native-code
  test("with one call at a time, as the guide has it, RACK_DEVICE_FAULT names the input that crashed or hung a device, where calls side by side all fail with it", async () => {
    const files = new Map([
      ["connectors.ts", SCAN_CONNECTORS],
      ["devices/scans.ts", await scansDevice()],
    ]);
    expect(await typecheck(files)).toBe("");
    const app = await tempApp(["chassis/guard.ts"], FIXTURES);
    apps.push(app);
    for (const [path, code] of files) await app.write(path, code);
    await app.write("devices/scanner.ts", SCANNER);
    const { running, rec } = await startRack(
      {
        slots: {
          1: slot("./devices/scanner.ts", { form: "chassis" }),
          2: slot("./devices/scans.ts", { form: "sled" }),
        },
      },
      { baseDir: app.dir, watchdog: 1_000 },
    );
    const outcomes = (address: string, ...images: number[]) =>
      Promise.all(
        images.map((image) =>
          running.call(address, "scan", new Uint8Array([image])).catch((error) => error.code),
        ),
      );
    const online = () => waitFor(() => running.status()[0]?.state === "online", 10_000);

    expect(await outcomes("scanner.scanner", 1, 3)).toEqual([
      "RACK_DEVICE_FAULT",
      "RACK_DEVICE_FAULT",
    ]);
    const crashes = () =>
      rec.logs.filter(({ message }) => message.startsWith("scanner crashed: process "));
    await waitFor(() => crashes().length === 1);
    await online();
    for (const image of [1, 2]) {
      const [blamed, next] = await outcomes("scans.scans", image, 3);
      expect([blamed, next]).toEqual(["RACK_DEVICE_FAULT", "RACK_LINK_DOWN"]);
      await online();
      expect(await outcomes("scans.scans", 3)).toEqual(["scanned 3"]);
    }
    expect(running.status()[0]?.crashes).toBe(3);
    const pid = /process (\d+) /.exec(crashes()[0]?.message ?? "")?.[1];
    expect(crashes()[0]?.message).toBe(
      WINDOWS
        ? `scanner crashed: process ${pid} exited with code 134`
        : `scanner crashed: process ${pid} ended by SIGABRT`,
    );
    if (!WINDOWS)
      expect(rec.logs.map(({ message }) => message)).toContainEqual(
        expect.stringMatching(`^process ${pid} ended by SIGABRT`),
      );
  }, 60_000);

  // The guide's timeout and timer, scaled to the least timeout of a watchdog. The scan hangs in
  // native code for longer than the watchdogs of the rack, 10 s by default, take to bite.
  // @doc docs/guides/faults.md#faults-in-native-code
  // @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#no-options-per-device
  test("a watchdog that a chassis device feeds from a timer, as the guide has it, ends a hang in native code, with no stuck instance, in a rack whose own watchdogs wait for longer", async () => {
    const guide = await Bun.file(join(ROOT, "docs", "guides", "faults.md")).text();
    const section = guide.split("\n## Faults in native code\n")[1]?.split("\n## ")[0] ?? "";
    const activate = /```ts\n\/\/ In devices\/scanner\.ts: [^\n]+\n([\s\S]*?)```/.exec(
      section,
    )?.[1];
    if (activate === undefined) throw new Error("the guide has no watchdog of the scanner's own");
    const app = await tempApp(["chassis/guard.ts"], FIXTURES);
    apps.push(app);
    await app.write("connectors.ts", SCAN_CONNECTORS);
    await app.write(
      "devices/scanner.ts",
      SCANNER.replace("for (;;);", "Bun.sleepSync(60_000);").replace(
        "  powerOn:",
        () => `${activate.replace("3_000", "1_000").replace("500", "250")}  powerOn:`,
      ),
    );
    const { running } = await startRack(
      { slots: { 1: slot("./devices/scanner.ts", { form: "chassis" }) } },
      { baseDir: app.dir },
    );
    const scan = (image: number) =>
      running.call("scanner.scanner", "scan", new Uint8Array([image]));
    expect((await errorOf(scan(2))).code).toBe("RACK_DEVICE_FAULT");
    await waitFor(() => running.status()[0]?.state === "online", 10_000);
    expect(running.status()[0]).toMatchObject({
      crashes: 1,
      stuck: [],
      error: { data: { watchdog: "scans", timeout: 1_000 } },
      watchdogs: [{ timeout: 10_000 }, { name: "scans", timeout: 1_000 }],
    });
    expect(await scan(3)).toBe("scanned 3");
  }, 30_000);

  // The thread of a sled device would be stuck until the query returned, as test/ending.test.ts
  // has it of a read that blocks.
  // @doc docs/guides/storage.md#sqlite
  // @doc docs/guides/faults.md#faults-in-native-code
  // @decision .agents/decisions/261210_082430-chassis-form.md#ending-and-crashes
  test("a query of a chassis sqlite that never ends is cut short by the watchdog, with no stuck instance, and the next instance answers from the database's file", async () => {
    const app = await tempApp();
    apps.push(app);
    const { running } = await startRack(
      { slots: { 1: sqlite({ path: "app.db" }, { form: "chassis" }) } },
      { baseDir: app.dir, watchdog: 1_000 },
    );
    const query = (sql: string) => running.call("sqlite.sql", "query", { sql });
    await running.call("sqlite.sql", "run", { sql: "CREATE TABLE kept (n INTEGER)" });
    await running.call("sqlite.sql", "run", { sql: "INSERT INTO kept VALUES (7)" });
    const endless =
      "WITH RECURSIVE counted(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM counted) SELECT count(*) FROM counted";
    expect((await errorOf(query(endless))).code).toBe("RACK_DEVICE_FAULT");
    await waitFor(() => running.status()[0]?.state === "online", 10_000);
    expect(running.status()[0]).toMatchObject({ form: "chassis", crashes: 1, stuck: [] });
    expect(await query("SELECT n FROM kept")).toEqual([{ n: 7 }]);
    // Before the app's directory goes: Windows keeps a file that a process holds open.
    await running.stop();
  });

  // racku's bridge in the fixture bridge, which holds back the end of its work while a file
  // exists, stands for a process that the system can't end.
  // @doc docs/guides/faults.md#stuck-threads
  // @decision .agents/decisions/261211_025602-chassis-details.md#stuck-instances
  // @decision .agents/decisions/261117_185131-ending-instances.md#stuck-threads
  test("the unplug of a chassis device whose process doesn't end within hookTimeout fails with RACK_DEVICE_FAULT, the device stays, faulted and stuck, and a second unplug removes it once the process has ended", async () => {
    const app = await tempApp();
    apps.push(app);
    await app.write("held", "");
    const held = join(app.dir, "held");
    process.env.RACKU_TEST_HOLD_ENDED = held;
    setSeams({ bridgeUrl: pathToFileURL(join(FIXTURES, "chassis", "bridge.ts")).href });
    try {
      const { running } = await startRack(
        { slots: { 1: slot("./chassis/values.ts", { name: "values", form: "chassis" }) } },
        { hookTimeout: 1_000 },
      );
      const pid = running.status()[0]?.pid as number;
      const refused = await errorOf(running.unplug("values"));
      expect(refused.code).toBe("RACK_DEVICE_FAULT");
      expect(refused.message).toStartWith(`values stays in the rack: values: process ${pid} of`);
      expect(running.status().map(({ state, stuck }) => [state, stuck.map((s) => s.pid)])).toEqual([
        ["faulted", [pid]],
      ]);
      await rm(held);
      await waitFor(() => running.status()[0]?.stuck.length === 0);
      await running.unplug("values");
      expect(running.status()).toEqual([]);
    } finally {
      delete process.env.RACKU_TEST_HOLD_ENDED;
    }
  });
});

describe("what crosses a process", () => {
  const sum = (bytes: Uint8Array) => bytes.reduce((total, byte) => total + byte, 0);

  // @doc docs/guides/data.md#moving-buffers
  // @doc docs/guides/data.md#what-crosses-a-process
  // @decision .agents/decisions/261210_082430-chassis-form.md#values-that-cross
  // @decision .agents/decisions/261116_213839-transfer-and-shared-buffers.md#transfer
  test("a buffer that a call moves to a chassis device, or that a result of it moves, is detached at its sender, and its bytes arrive", async () => {
    const { running } = await startRack({
      slots: {
        1: slot("./devices/bytes.ts", { form: "chassis" }),
        3: slot("./devices/bytes-client.ts", { form: "sled" }),
      },
    });
    const size = 64 * 1024;
    // From outside the rack, and back.
    const bytes = new Uint8Array(size).fill(1);
    expect(
      await running.call("bytes.bytes", "inspect", { bytes }, { transfer: [bytes.buffer] }),
    ).toEqual({ length: size, sum: size });
    expect(bytes.buffer.detached).toBe(true);
    const make = { size, fill: 2, move: true };
    const made = (await running.call("bytes.bytes", "make", make)) as Uint8Array;
    expect([made.length, sum(made)]).toEqual([size, 2 * size]);
    expect(await running.call("bytes.bytes", "kept", undefined)).toEqual({
      length: 0,
      detached: true,
    });
    // From a sled device, and back.
    expect(await running.call("bytes-client.client", "send", { size, move: true })).toEqual({
      length: size,
      sum: size,
      detachedAtOnce: true,
    });
    expect(await running.call("bytes-client.client", "fetch", { size, move: true })).toEqual({
      length: size,
      sum: 2 * size,
    });
    expect(await running.call("bytes.bytes", "kept", undefined)).toEqual({
      length: 0,
      detached: true,
    });
  });

  // @doc docs/guides/data.md#what-crosses-a-process
  // @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
  test("a shared WebAssembly.Memory fails a call to a chassis device with RACK_INVALID_INPUT, and reaches a sled one", async () => {
    const { running } = await startRack({
      slots: {
        1: slot("./chassis/values.ts", { name: "own", form: "chassis" }),
        2: slot("./chassis/values.ts", { name: "same", form: "sled" }),
      },
    });
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    const refused = await errorOf(running.call("own.values", "take", memory));
    expect(refused.code).toBe("RACK_INVALID_INPUT");
    expect(await running.call("same.values", "take", memory)).toEqual({
      type: "WebAssembly.Memory",
    });
  });

  // On the workstation, an array of 2^22 numbers took 2.7 to 3.0 s to cross, as the decision
  // measured, so this one takes a third of a second or more.
  // @doc docs/guides/data.md#what-crosses-a-process
  // @doc docs/reference/limits.md#chassis-devices
  // @decision .agents/decisions/261215_024251-keys-across-a-process.md#a-crossing-and-the-watchdog
  test("a call to a chassis device whose input takes longer to cross than the call's timeout fails with RACK_TIMEOUT, and the device answers the next call", async () => {
    const { running } = await startRack({
      slots: { 1: slot("./chassis/values.ts", { name: "values", form: "chassis" }) },
    });
    const input = build({ kind: "array", n: 2 ** 19 });
    const late = await errorOf(running.call("values.values", "take", input, { timeout: 50 }));
    expect(late.code).toBe("RACK_TIMEOUT");
    expect(await running.call("values.values", "take", 1)).toEqual({ type: "number", value: 1 });
    expect(running.status()[0]).toMatchObject({ state: "online", crashes: 0 });
  });

  // The map that crosses with a million entries, and the streams, have tests in
  // test/chassis-values.test.ts and test/chassis.test.ts.
  // @doc docs/guides/data.md#what-crosses-a-process
  // @decision .agents/decisions/261215_024251-keys-across-a-process.md#the-documentation
  test("as many numbers as an array can't bring to a chassis device cross to it as a typed array, and as JSON text", async () => {
    const { running } = await startRack({
      slots: { 1: slot("./chassis/values.ts", { name: "values", form: "chassis" }) },
    });
    const take = (value: unknown) => running.call("values.values", "take", value);
    const numbers = new Float64Array(COUNT_TOO_HIGH).fill(7);
    const refused = await errorOf(take(new Array<number>(COUNT_TOO_HIGH).fill(7)));
    expect([refused.code, refused.message]).toEqual([
      "RACK_INVALID_INPUT",
      "values: the input holds a value that can't cross a process",
    ]);
    expect(await take(numbers)).toEqual({ type: "Float64Array" });
    const text = `[${"7,".repeat(COUNT_TOO_HIGH - 1)}7]`;
    expect(await take(text)).toEqual({
      type: "string",
      length: text.length,
      start: "[7",
      end: "7]",
    });
    expect(running.status()[0]).toMatchObject({ state: "online", crashes: 0 });
  });

  // The snapshot that memkv gives, and the walk with which the relays count it, without a rack and
  // with a small bound: a hot swap of a chassis memkv with a million entries takes seconds. A
  // snapshot that can't cross fails a chassis device's hot swap with RACK_HOOK_FAILED, and its
  // instance serves on, as test/chassis-values.test.ts has it.
  // @doc docs/guides/storage.md#memkv
  // @decision .agents/decisions/261215_024251-keys-across-a-process.md#what-counts
  test("each entry of memkv's snapshot counts 4 of a message's objects and keys, so that the snapshot of 2^20 entries can't cross a process", async () => {
    const ctx = { emit: { kv: { changed: async () => {} } } };
    const hooks = memkvDevice as unknown as {
      powerOn(ctx: unknown): {
        kv: { set(entry: { key: string; value: string }): Promise<void> };
      };
      snapshot(ctx: unknown): unknown;
    };
    const { kv } = hooks.powerOn(ctx);
    const crosses = (count: number) =>
      crossing({ id: 1, ok: true, value: hooks.snapshot(ctx) }, { ...CROSSING_BOUNDS, count }) !==
      undefined;
    // The reply that carries the snapshot counts 4 beside it, and the snapshot's array 1.
    const beside = 5;
    for (const entries of [100, 1_000]) {
      for (let n = 0; n < entries; n++) await kv.set({ key: `key ${n}`, value: "value" });
      expect(crosses(4 * entries + beside)).toBe(false);
      expect(crosses(4 * entries + beside + 1)).toBe(true);
    }
    expect(4 * 2 ** 20).toBe(COUNT_TOO_HIGH);
  });
});

describe("terminals", () => {
  const CONNECTORS = `import { connector, rpc } from "racku";
import * as v from "valibot";

export const Line = connector("test.line/v1", {
  open: rpc(v.object({ path: v.string(), noctty: v.boolean() }), v.array(v.string())),
  program: rpc(v.undefined(), v.string()),
});
`;

  /** A device that opens a terminal, as one that drives a serial port does, and starts a program. */
  const LINE = `import { closeSync, constants, openSync } from "node:fs";
import { device } from "racku";
import { Line } from "../connectors.ts";

let program: Bun.Subprocess | undefined;
let line: number | undefined;

/** Whether the process has a controlling terminal: "opened", or the code of the failure. */
function tty(): string {
  try {
    closeSync(openSync("/dev/tty", constants.O_RDWR));
    return "opened";
  } catch (error) {
    return String((error as { code?: unknown }).code);
  }
}

export default device({
  model: "line",
  provides: { line: Line },
  powerOn: () => ({
    line: {
      open({ path, noctty }) {
        program = Bun.spawn(["sleep", "60"], { stdio: ["ignore", "ignore", "ignore"] });
        const before = tty();
        line = openSync(path, constants.O_RDWR | (noctty ? constants.O_NOCTTY : 0));
        return [before, tty()];
      },
      program: () => (program?.exitCode ?? program?.signalCode ?? "runs").toString(),
    },
  }),
  powerOff() {
    if (line !== undefined) closeSync(line);
  },
});
`;

  /** A pseudoterminal: the end that this process holds, and the path of the terminal. */
  function pseudoterminal(): { end: number; path: string } {
    const { symbols: libc } = dlopen(LIBC, {
      posix_openpt: { args: [FFIType.i32], returns: FFIType.i32 },
      grantpt: { args: [FFIType.i32], returns: FFIType.i32 },
      unlockpt: { args: [FFIType.i32], returns: FFIType.i32 },
      ptsname: { args: [FFIType.i32], returns: FFIType.ptr },
    });
    const end = libc.posix_openpt(constants.O_RDWR | constants.O_NOCTTY);
    if (end < 0 || libc.grantpt(end) !== 0 || libc.unlockpt(end) !== 0) {
      throw new Error("no pseudoterminal");
    }
    return { end, path: new CString(libc.ptsname(end) as Pointer).toString() };
  }

  // Linux only: whether a terminal that a session's leader opens becomes its controlling terminal
  // is the system's own, and no one has probed macOS for it.
  // @doc docs/guides/running.md#the-processes-of-chassis-devices
  // @doc docs/reference/limits.md#chassis-devices
  // @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
  test.skipIf(process.platform !== "linux")(
    "on Linux, a chassis device has no terminal, and one that it opens becomes its process's own, whose interrupt ends the programs that the device started, unless it opens it with O_NOCTTY",
    async () => {
      const app = await tempApp();
      apps.push(app);
      await app.write("connectors.ts", CONNECTORS);
      await app.write("devices/line.ts", LINE);
      const { running } = await startRack(
        {
          slots: {
            1: slot("./devices/line.ts", { name: "with", form: "chassis" }),
            2: slot("./devices/line.ts", { name: "without", form: "chassis" }),
          },
        },
        { baseDir: app.dir },
      );
      const open = async (rack: RackHandle, name: string, noctty: boolean) => {
        const { end, path } = pseudoterminal();
        const ttys = await rack.call(`${name}.line`, "open", { path, noctty });
        return { end, ttys };
      };
      const program = (name: string) => running.call(`${name}.line`, "program", undefined);
      const guarded = await open(running, "with", true);
      const owned = await open(running, "without", false);
      try {
        expect(guarded.ttys).toEqual(["ENXIO", "ENXIO"]);
        expect(owned.ttys).toEqual(["ENXIO", "opened"]);
        // Ctrl-C at the other end of each line, as a serial line's break can give it.
        for (const { end } of [guarded, owned]) writeSync(end, "\x03");
        await waitFor(async () => (await program("without")) === "SIGINT");
        await Bun.sleep(100);
        expect(await program("with")).toBe("runs");
        expect(running.status().map(({ name, state, crashes }) => [name, state, crashes])).toEqual([
          ["with", "online", 0],
          ["without", "online", 0],
        ]);
      } finally {
        for (const { end } of [guarded, owned]) closeSync(end);
      }
    },
  );
});
