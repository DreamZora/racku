/**
 * Tests of the `chassis` form in a placed rack: each instance of a `chassis` device runs in a
 * child process of its own, which a Worker of the rack's process, the bridge, starts and ends.
 * They hold its status, its process group, its log, its calls, events, and streams to and from
 * `sled` devices, its crashes, the environment that its device gets, the child's first message and
 * its build, and the warning of a rack that runs as process 1, through the seams of
 * `src/chassis/entries.ts` where racku's own bridge and host never make a fault.
 *
 * The fixtures of `test/fixtures/chassis/` that abort their process refuse to in the test
 * runner's, as `test/fixtures/app.ts` says.
 *
 * @decision .agents/decisions/261210_082430-chassis-form.md#tests
 * @decision .agents/decisions/261210_142909-chassis-processes.md#tests
 * @decision .agents/decisions/261211_025602-chassis-details.md#tests
 */
import { dlopen, FFIType } from "bun:ffi";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type CalledRpcMetrics,
  type DeviceMetrics,
  type LogEntry,
  type RackEvent,
  type RackHandle,
  rack,
  type ServedRpcMetrics,
  type StartOptions,
  slot,
} from "racku";
import { httpPanel, memkv, sqlite } from "racku/std";
import { bridgeUrl, chassisStart, resetSeams, setSeams } from "../src/chassis/entries.ts";
import { bunBuild } from "../src/chassis/wire.ts";
import { LOG_MESSAGE_MAX } from "../src/errors.ts";
import { buildFirmware } from "../src/firmware.ts";
import { Instance, type InstanceHost } from "../src/instance.ts";
import type { DataToWorker, LogNotice } from "../src/protocol.ts";
import {
  Cli,
  codeOf,
  errorOf,
  FIXTURES,
  Recorder,
  ROOT,
  type TempApp,
  tempApp,
  useControlDir,
  useRacks,
  WINDOWS,
  waitFor,
} from "./fixtures/app.ts";
import { part, parts, partsApp, steps } from "./fixtures/parts.ts";
import { type BlockingPipe, blockingPipe } from "./fixtures/pipe.ts";
import { endOwned, NON_BUN, type Owned } from "./fixtures/processes.ts";

const startRack = useRacks();
useControlDir();

afterEach(() => {
  resetSeams();
});

const NATIVE = "./chassis/native.ts";

/** What the native fixture tells of where it runs. */
interface Whoami {
  pid: number;
  cwd: string;
  env: Record<string, string>;
}

const whoami = (running: RackHandle, name: string) =>
  running.call(`${name}.native`, "whoami", undefined) as Promise<Whoami>;

/** The command of a test host of `test/fixtures/chassis/host.ts` with a fault, for the seam. */
function testHost(fault: string): string[] {
  return [
    process.execPath,
    "--no-env-file",
    `--config=${join(ROOT, "src", "chassis", "empty-bunfig.toml")}`,
    join(FIXTURES, "chassis", "host.ts"),
    fault,
  ];
}

/** The log entries of a device whose message matches `pattern`. */
function entries(rec: Recorder, pattern: RegExp): LogEntry[] {
  return rec.logs.filter((entry) => pattern.test(entry.message));
}

const poweredOn = (event: RackEvent) => event.type === "power" && event.state === "on";

/** The process group of a process, on Linux and macOS, by `ps`. */
async function groupOf(pid: number): Promise<number> {
  const ps = Bun.spawn(["ps", "-o", "pgid=", "-p", String(pid)], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const text = await new Response(ps.stdout).text();
  await ps.exited;
  return Number(text.trim());
}

/** Whether a process of this id is still there, a zombie included. */
function exists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: unknown }).code !== "ESRCH";
  }
}

/**
 * The state of a process on Linux and macOS, by `/proc/<pid>/stat` or by `ps`: `Z` for a zombie,
 * which has ended and which nothing has reaped; `undefined` once the process is gone.
 */
async function stateOf(pid: number): Promise<string | undefined> {
  if (process.platform === "linux") {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ", 1)[0];
    } catch {
      // No such file: the process is gone.
      return undefined;
    }
  }
  const ps = Bun.spawn(["ps", "-o", "stat=", "-p", String(pid)], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const text = (await new Response(ps.stdout).text()).trim();
  await ps.exited;
  return text === "" ? undefined : text.slice(0, 1);
}

/** The calls of `kernel32.dll` that {@link look} makes, loaded at its first call, on Windows. */
let kernel32: ReturnType<typeof loadKernel32> | undefined;

function loadKernel32() {
  return dlopen("kernel32.dll", {
    OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.u64 },
    GetExitCodeProcess: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
    GetProcessTimes: {
      args: [FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
  }).symbols;
}

const QUERY_LIMITED_INFORMATION = 0x1000;
const STILL_ACTIVE = 259;

/**
 * On Windows, what has the id `pid` of a chassis child: no process, an exited process that
 * something holds, the child still running, or a process that started at `after` or later, which
 * took the id. Windows keeps an exited process, and its id, while any handle to it is open, so
 * `OpenProcess` finds the exited child only while something holds it.
 */
function look(pid: number, after: number): string {
  kernel32 ??= loadKernel32();
  const handle = kernel32.OpenProcess(QUERY_LIMITED_INFORMATION, 0, pid);
  if (handle === 0n) return "no process";
  try {
    const code = new Uint32Array(1);
    if (kernel32.GetExitCodeProcess(handle, code) === 0) return "a process it can't read";
    if (code[0] !== STILL_ACTIVE) return `an exited process, code ${code[0]}, held`;
    // FILETIMEs of its start, its exit, and its time in the kernel and in user mode.
    const [created, exited, kernel, user] = [
      new BigUint64Array(1),
      new BigUint64Array(1),
      new BigUint64Array(1),
      new BigUint64Array(1),
    ] as const;
    if (kernel32.GetProcessTimes(handle, created, exited, kernel, user) === 0) {
      return "a process it can't read";
    }
    // A FILETIME counts 100 ns from 1601.
    const start = Number((created[0] ?? 0n) / 10_000n) - 11_644_473_600_000;
    return start >= after ? "another process" : "the child, running";
  } finally {
    kernel32.CloseHandle(handle);
  }
}

/**
 * On Windows, what {@link look} finds at `pid` once nothing holds the child: it looks until no
 * process has the id, or another process took it, for 5 s at most, and gives what it found last.
 */
async function released(pid: number, after: number): Promise<string> {
  let seen = "";
  await waitFor(() => {
    seen = look(pid, after);
    return seen === "no process" || seen === "another process";
  }, 5_000).catch(() => undefined);
  return seen;
}

/**
 * The command of the chassis children that the rack starts now, by which {@link endOwned} knows
 * them: racku's host's, or a test host's while the seam names one.
 */
const childCommand = () => chassisStart().argv;

/**
 * Has the native device `nat` end its process: with `abort`, or on Windows with `terminate` and an
 * exit code. The process ends 1 ms after the call's answer, which on a busy machine may not have
 * crossed by then, so that the call fails with the process.
 */
async function endProcess(running: RackHandle, member: "abort" | "terminate", code?: number) {
  await running.call("nat.native", member, code).catch(() => undefined);
}

/**
 * Calls `member` of the port at `address` without waiting for the calls before, as many as 2 000 at
 * once, until `stop()`, which waits for every call to settle. A call that fails, as every call
 * does while its device resets, fails nothing else.
 */
function flowCalls(
  running: RackHandle,
  address: string,
  member: string,
): { sent: () => number; stop: () => Promise<void> } {
  let flowing = true;
  let sent = 0;
  let pending = 0;
  const flow = (async () => {
    while (flowing) {
      for (let n = 0; n < 4 && pending < 2_000; n++) {
        sent++;
        pending++;
        void running
          .call(address, member, sent)
          .catch(() => undefined)
          .finally(() => pending--);
      }
      await Bun.sleep(0);
    }
  })();
  return {
    sent: () => sent,
    async stop() {
      flowing = false;
      await flow;
      await waitFor(() => pending === 0, 35_000);
    },
  };
}

/**
 * Runs `body` with racku's bridge in the fixture bridge of `test/fixtures/chassis/bridge.ts`, with
 * the fault that the variable `variable` names, through a file in a directory of its own, which
 * it makes first when `made` says so, and removes when `body` ends. Every instance that starts
 * while the variable is set takes it: a test deletes it once the instances that it means to fault
 * have started.
 */
async function withBridge(
  variable: string,
  made: boolean,
  body: (file: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "racku-bridge-"));
  const file = join(dir, "fault");
  if (made) await Bun.write(file, "held");
  process.env[variable] = file;
  setSeams({ bridgeUrl: pathToFileURL(join(FIXTURES, "chassis", "bridge.ts")).href });
  try {
    await body(file);
  } finally {
    delete process.env[variable];
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * A `chassis` instance of `devices/taker.ts`, booted and powered on outside a rack, so that a test
 * can post on its data channel what only a defect of racku's would, with the log notices that
 * reach the main thread.
 */
async function chassisTaker(): Promise<{ instance: Instance; logs: LogNotice[] }> {
  const firmware = await buildFirmware(join(FIXTURES, "devices", "taker.ts"), FIXTURES);
  const logs: LogNotice[] = [];
  const host: InstanceHost = {
    onData: () => {},
    onLog: (_instance, notice) => logs.push(notice),
    onExit: () => {},
    onBite: () => {},
    onAsk: () => Promise.resolve({ guarded: false }),
  };
  const instance = new Instance(firmware, "taker", host, "chassis");
  try {
    await instance.boot({
      name: "taker",
      u: 1,
      config: undefined,
      baseDir: FIXTURES,
      callTimeout: 5_000,
      watchdog: 0,
      queueLimit: 100,
      logLimit: 1_000,
      timeout: 10_000,
    });
    await instance.hook("powerOn", 10_000, { listeners: [] });
  } catch (error) {
    await instance.end(5_000);
    throw error;
  }
  return { instance, logs };
}

describe("status", () => {
  // @doc docs/reference/reports.md#status
  // @doc docs/reference/api.md#the-rack-handle
  // @doc docs/guides/racks.md#placing-devices-by-hand
  // @doc docs/guides/running.md#the-processes-of-chassis-devices
  // @decision .agents/decisions/261210_082430-chassis-form.md#observation
  test("a chassis slot reports its form and its child's process id, which a restart changes, and a sled slot neither", async () => {
    const { running } = await startRack({
      slots: {
        1: slot(NATIVE, { name: "nat", form: "chassis" }),
        3: slot("./devices/probe.ts", { form: "sled" }),
      },
    });
    const [nat, probe] = running.status();
    expect(nat).toMatchObject({ name: "nat", state: "online", form: "chassis" });
    expect(nat?.pid).toBeGreaterThan(0);
    expect(nat?.pid).not.toBe(process.pid);
    expect((await whoami(running, "nat")).pid).toBe(nat?.pid as number);
    expect(probe !== undefined && ("form" in probe || "pid" in probe)).toBe(false);

    await running.restart("nat");
    const after = running.status()[0];
    expect(after).toMatchObject({ form: "chassis", state: "online" });
    expect(after?.pid).not.toBe(nat?.pid);
    expect((await whoami(running, "nat")).pid).toBe(after?.pid as number);
  });

  // @doc docs/guides/faults.md#faults-in-native-code
  // @doc docs/reference/reports.md#status
  // @decision .agents/decisions/261211_025602-chassis-details.md#a-change-of-form
  test("a faulted chassis slot keeps its form, and has no process id while no instance is installed", async () => {
    const { running, rec } = await startRack(
      { slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }) } },
      { faultInjection: true },
    );
    for (let n = 1; n <= 3; n++) {
      await running.injectFault("nat", "crash");
      await waitFor(() => rec.events.filter(poweredOn).length === n);
    }
    await running.injectFault("nat", "crash");
    await waitFor(() => running.status()[0]?.state === "faulted");
    const status = running.status()[0];
    expect(status).toMatchObject({ form: "chassis", firmware: null, crashes: 4 });
    expect(status !== undefined && "pid" in status).toBe(false);
  });
});

describe("the form at each load of a device", () => {
  /** Expects `name` to run chassis, in a child process whose start the log tells. */
  async function expectChassis(running: RackHandle, rec: Recorder, name: string): Promise<void> {
    const status = running.status().find((entry) => entry.name === name);
    expect(status).toMatchObject({ state: "online", form: "chassis" });
    const pid = status?.pid as number;
    expect(pid).toBeGreaterThan(0);
    expect(pid).not.toBe(process.pid);
    expect((await whoami(running, name)).pid).toBe(pid);
    expect(entries(rec, new RegExp(`^process ${pid} started$`))).toEqual([
      expect.objectContaining({ level: "info", device: name, data: { pid } }),
    ]);
  }

  // A reload with a manifest, as rack dev runs one, plugs the devices that the manifest adds.
  // @doc docs/reference/api.md#manifests
  // @doc docs/reference/api.md#the-rack-handle
  // @decision .agents/decisions/261210_082430-chassis-form.md#declaring-the-form
  test("a reload with a manifest that adds a chassis device starts it in a child process", async () => {
    const { running, rec } = await startRack({ slots: { 1: slot("./devices/probe.ts") } });
    const results = await running.reload(
      rack("test", {
        slots: {
          1: slot("./devices/probe.ts"),
          3: slot(NATIVE, { name: "nat", form: "chassis" }),
        },
      }),
    );
    expect(results).toEqual([expect.objectContaining({ device: "nat", from: null, mode: "plug" })]);
    expect(results[0]?.error).toBeUndefined();
    await expectChassis(running, rec, "nat");
    expect(running.status()[0]?.form).toBeUndefined();
  });

  // Any object can carry the brand of a spec, which is Symbol.for("racku.slot"), as rack() knows.
  // @decision .agents/decisions/261210_082430-chassis-form.md#declaring-the-form
  test("plug() refuses a spec that carries the brand with a form other than sled and chassis with RACK_MANIFEST, and starts nothing", async () => {
    const { running, rec } = await startRack({ slots: { 1: slot("./devices/probe.ts") } });
    const forged = {
      [Symbol.for("racku.slot")]: true,
      source: NATIVE,
      name: "nat",
      config: undefined,
      form: "process",
    } as never;
    const error = await errorOf(running.plug(3, forged));
    expect([error.code, error.message]).toEqual([
      "RACK_MANIFEST",
      'plug(): form must be "sled" or "chassis", not "process"',
    ]);
    expect(running.status().map((status) => status.name)).toEqual(["probe"]);
    expect(entries(rec, /^process \d+ started$|plugged in at/)).toEqual([]);
  });

  // @doc docs/reference/api.md#the-rack-handle
  // @decision .agents/decisions/261210_082430-chassis-form.md#declaring-the-form
  test("plug() of a chassis spec starts the device in a child process", async () => {
    const { running, rec } = await startRack({ slots: { 1: slot("./devices/probe.ts") } });
    await running.plug(3, slot(NATIVE, { name: "nat", form: "chassis" }));
    await expectChassis(running, rec, "nat");
    expect(running.status()[0]?.form).toBeUndefined();
  });

  // The rack boots a placed device without reading its firmware first, so the rollback reads the
  // firmware that the device started with.
  // @doc docs/reference/api.md#the-rack-handle
  // @decision .agents/decisions/261210_082430-chassis-form.md#declaring-the-form
  // @decision .agents/decisions/261211_025602-chassis-details.md#a-change-of-form
  test("a rollback after a swap reads the earlier firmware in a child process, and starts it in one", async () => {
    const { running, rec } = await startRack({
      slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }) },
    });
    const first = running.status()[0]?.firmware as string;
    await running.swap("nat", "./devices/probe.ts");
    expect(await running.call("nat.probe", "echo", "swapped")).toBe("swapped");
    expect(running.status()[0]?.form).toBe("chassis");
    const results = await running.rollback("nat");
    expect(results.map((result) => [result.device, result.to, result.error])).toEqual([
      ["nat", first, undefined],
    ]);
    const source = join(FIXTURES, "chassis", "native.ts");
    expect(
      entries(rec, /^process \d+ started$/).filter(
        (entry) => entry.level === "debug" && entry.device === source,
      ),
    ).toEqual([expect.objectContaining({ data: { pid: expect.any(Number) } })]);
    expect(running.status()[0]?.firmware).toBe(first);
    await expectChassis(running, rec, "nat");
  });
});

describe("process groups", () => {
  // @doc docs/reference/limits.md#chassis-devices
  // @decision .agents/decisions/261210_142909-chassis-processes.md#what-ends-with-an-instance
  // @decision .agents/decisions/261210_142909-chassis-processes.md#observation
  test.skipIf(WINDOWS)(
    "on Linux and macOS, a chassis child leads a process group of its own, which holds what its device starts and ends with its instance",
    async () => {
      const { running } = await startRack({
        slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }) },
      });
      const pid = running.status()[0]?.pid as number;
      expect(await groupOf(pid)).toBe(pid);
      const started = (await running.call("nat.native", "spawn", undefined)) as number;
      expect(await groupOf(started)).toBe(pid);
      await running.restart("nat");
      await waitFor(() => !exists(started));
    },
  );
});

describe("the log", () => {
  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261211_025602-chassis-details.md#the-log
  test("the log tells each child's start and exit, with its process id, and an inspection's at debug, which events() leaves out", async () => {
    const { running, rec } = await startRack({
      slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }) },
    });
    const first = running.status()[0]?.pid as number;
    expect(entries(rec, /^process \d+ started$/)).toEqual([
      expect.objectContaining({ level: "info", device: "nat", data: { pid: first } }),
    ]);

    // A swap reads the new firmware's FRU data in a child of its own first.
    await running.swap("nat");
    const second = running.status()[0]?.pid as number;
    const source = join(FIXTURES, "chassis", "native.ts");
    const inspected = entries(rec, /^process \d+ started$/).filter((e) => e.level === "debug");
    expect(inspected).toEqual([expect.objectContaining({ device: source })]);
    const inspection = (inspected[0]?.data as { pid?: number } | undefined)?.pid;
    expect([first, second]).not.toContain(inspection);
    const rest = WINDOWS ? "its job object ends the rest" : "its process group was killed";
    await waitFor(() => entries(rec, new RegExp(`^process ${first} `)).length === 2);
    expect(entries(rec, new RegExp(`^process (${first}|${inspection}) ended`))).toEqual([
      {
        time: expect.any(Number),
        level: "debug",
        device: source,
        message: `process ${inspection} ended by SIGKILL; ${rest}`,
        data: { pid: inspection, signal: "SIGKILL" },
      },
      {
        time: expect.any(Number),
        level: "info",
        device: "nat",
        message: `process ${first} ended by SIGKILL; ${rest}`,
        data: { pid: first, signal: "SIGKILL" },
      },
    ]);
    // The inspection's child ends before the swap starts the new instance's, and the old instance's
    // child ends after: never more than two at once.
    const order = (pattern: string) =>
      rec.logs.findIndex((entry) => entry.message.startsWith(pattern));
    expect(order(`process ${inspection} ended`)).toBeLessThan(order(`process ${second} started`));
    expect(order(`process ${second} started`)).toBeLessThan(order(`process ${first} ended`));
    const kept = running.events().map((record) => (record.type === "log" ? record.message : ""));
    expect(kept).toContain(`process ${second} started`);
    expect(kept.filter((message) => message.includes(`process ${inspection} `))).toEqual([]);
  });

  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/reference/reports.md#the-log
  // @doc docs/guides/running.md#the-processes-of-chassis-devices
  // @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
  // @decision .agents/decisions/261211_025602-chassis-details.md#seams-for-tests
  test("a rack that runs as process 1 warns once, at its first chassis child, and a rack of sled devices doesn't", async () => {
    setSeams({ processId: 1 });
    const warning =
      "the rack runs as process 1, so the processes of chassis devices that it ends stay zombies until it ends; run it under an init, such as docker run --init";
    const sled = await startRack({ slots: { 1: slot(NATIVE, { name: "nat" }) } });
    expect(entries(sled.rec, /process 1/)).toEqual([]);
    const { rec } = await startRack({
      slots: {
        1: slot(NATIVE, { name: "one", form: "chassis" }),
        3: slot(NATIVE, { name: "two", form: "chassis" }),
      },
    });
    expect(entries(rec, /process 1,/)).toEqual([
      { time: expect.any(Number), level: "warn", message: warning },
    ]);
  });
});

describe("calls, events, and streams", () => {
  const apps: TempApp[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.remove()));
  });

  // With chassis devices at both ends, each message of the link crosses four relays: one
  // device's host and bridge, and the other's bridge and host.
  // @decision .agents/decisions/261210_082430-chassis-form.md#how-an-instance-runs
  // @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
  test.each([
    ["sled", "chassis"],
    ["chassis", "sled"],
    ["chassis", "chassis"],
  ] as const)(
    "a %s consumer calls a %s provider on a link, and takes its events",
    async (consumer, provider) => {
      const { running } = await startRack({
        slots: {
          1: slot("./devices/probe.ts", { form: provider }),
          3: slot("./devices/relay.ts", { form: consumer }),
        },
      });
      expect(running.status().map((s) => s.form ?? "sled")).toEqual([provider, consumer]);
      expect(await running.call("relay.relay", "call", { member: "double", input: 21 })).toEqual({
        ok: true,
        value: 42,
      });
      expect(
        await running.call("relay.relay", "call", { member: "echo", input: { a: [1, "b"] } }),
      ).toEqual({ ok: true, value: { a: [1, "b"] } });
      // A failure crosses with its code, its message, and its data.
      expect(
        await running.call("relay.relay", "call", {
          member: "fail",
          input: { code: "TEST_FAIL", message: "failed on purpose", data: { n: 1 } },
        }),
      ).toMatchObject({
        ok: false,
        code: "TEST_FAIL",
        message: "failed on purpose",
        data: { n: 1 },
      });
      for (let n = 1; n <= 3; n++) await running.call("probe.probe", "ping", { n });
      await waitFor(
        async () =>
          ((await running.call("relay.relay", "received", undefined)) as number[]).length === 3,
      );
      expect(await running.call("relay.relay", "received", undefined)).toEqual([1, 2, 3]);
    },
  );

  // @doc docs/guides/data.md#streams
  // @doc docs/guides/faults.md#faults-in-native-code
  // @decision .agents/decisions/261210_082430-chassis-form.md#how-an-instance-runs
  // @decision .agents/decisions/261118_071155-backplane-streams.md#streams-in-calls
  test.each([
    ["sled", "chassis"],
    ["chassis", "sled"],
    ["chassis", "chassis"],
  ] as const)(
    "a %s client streams to and from a %s streamer, and rack.call() streams to it",
    async (client, streamer) => {
      const { running } = await startRack({
        slots: {
          1: slot("./devices/streamer.ts", { form: streamer }),
          3: slot("./devices/stream-client.ts", { form: client }),
        },
      });
      const MiB = 1024 * 1024;
      const id = await running.call("stream-client.client", "upload", {
        size: 2 * MiB,
        chunk: 100 * 1024,
      });
      expect(await running.call("stream-client.client", "finished", id)).toMatchObject({
        ok: true,
        code: null,
        total: 2 * MiB,
      });
      const opened = await running.call("stream-client.client", "open", {
        args: { size: 5 * MiB, chunk: 64 * 1024 },
      });
      expect(await running.call("stream-client.client", "read", { id: opened })).toMatchObject({
        ok: true,
        code: null,
        total: 5 * MiB,
      });
      const bytes = new Blob([new Uint8Array(3 * MiB).fill(2)]).stream();
      expect(await running.call("streamer.streams", "consume", { bytes })).toMatchObject({
        total: 3 * MiB,
        sum: 6 * MiB,
      });
    },
  );

  // @decision .agents/decisions/261210_082430-chassis-form.md#how-an-instance-runs
  // @decision .agents/decisions/261116_024226-backplane-links.md#in-flight-calls-holding-and-draining
  test("calls sent in a burst before a hot swap of a chassis provider reach it in order, and the calls held for the swap the new instance", async () => {
    const { running } = await startRack({
      slots: {
        1: slot("./devices/probe.ts"),
        2: slot("./devices/counter.ts", { form: "chassis" }),
        3: slot("./devices/pump.ts"),
      },
    });
    const before = running.status()[1]?.pid;
    const slow = running.call("counter.counter", "slowInc", 200);
    await Bun.sleep(20);
    const pumped = running.call("pump.pump", "incs", { n: 100, gapMs: 5 }) as Promise<{
      values: number[];
    }>;
    await Bun.sleep(20);
    await running.swap("counter");
    const { values } = await pumped;
    expect(typeof (await slow)).toBe("number");
    // Strictly increasing: no call was lost or reordered, and the count crossed in the snapshot.
    for (let i = 1; i < values.length; i++) {
      expect(values[i] as number).toBeGreaterThan(values[i - 1] as number);
    }
    expect(await running.call("counter.counter", "get", undefined)).toMatchObject({ n: 101 });
    expect(running.status()[1]?.pid).not.toBe(before);
  });

  /**
   * Starts an emitter, in the rack's process, below a chassis listener, which counts its events by
   * instance and logs the counts as it powers off. Its events of many small objects are slow to
   * cross, so that thousands of them still wait at the listener's bridge as a request of the rack
   * comes, on the control port. They cross before it does.
   */
  async function startCrowd(options: StartOptions = {}) {
    const app = await tempApp();
    apps.push(app);
    await app.write(
      "crowd.ts",
      `import { connector, event, rpc } from "racku";
import * as v from "valibot";

export const Crowd = connector("test.crowd/v1", {
  burst: rpc(v.number(), v.undefined()),
  // Ends as the emitter deactivates, behind that many events.
  parting: rpc(v.number(), v.undefined()),
  never: rpc(v.undefined(), v.undefined()),
  came: event(v.object({ by: v.string(), parts: v.array(v.unknown()) })),
});
export const Runs = connector("test.runs/v1", {
  runs: rpc(v.undefined(), v.array(v.object({ by: v.string(), count: v.number() }))),
  // How a call that ends in a parting, and one that never does, have ended.
  ask: rpc(v.number(), v.array(v.string())),
});
`,
    );
    await app.write(
      "devices/emitter.ts",
      `import { device } from "racku";
import { Crowd } from "../crowd.ts";

const by = crypto.randomUUID();
const parts = Array.from({ length: 30 }, (_, i) => ({ a: i, b: "b", c: [i] }));
let part = () => {};

export default device({
  model: "emitter",
  provides: { crowd: Crowd },
  powerOn(ctx) {
    const burst = (count: number) => {
      for (let i = 0; i < count; i++) void ctx.emit.crowd.came({ by, parts });
    };
    return {
      crowd: {
        burst,
        parting: (count) =>
          new Promise<undefined>((resolve) => {
            part = () => resolve(void burst(count));
          }),
        never: () => new Promise<undefined>(() => {}),
      },
    };
  },
  activate: (ctx) => ctx.emit.crowd.came({ by, parts: [] }),
  deactivate: () => part(),
});
`,
    );
    await app.write(
      "devices/listener.ts",
      `import { device } from "racku";
import { Crowd, Runs } from "../crowd.ts";

const runs: { by: string; count: number }[] = [];

export default device({
  model: "listener",
  needs: { crowd: Crowd },
  provides: { runs: Runs },
  powerOn(ctx) {
    ctx.on.crowd.came(({ by }) => {
      const last = runs.at(-1);
      if (last?.by === by) last.count++;
      else runs.push({ by, count: 1 });
    });
    const ended = (call: Promise<unknown>) =>
      call.then(
        () => "ok",
        (error) => error.code as string,
      );
    const { crowd } = ctx.ports;
    const ask = (count: number) =>
      Promise.all([ended(crowd.parting(count)), ended(crowd.never(undefined))]);
    return { runs: { runs: () => runs, ask } };
  },
  powerOff: (ctx) => ctx.log.info("listener powered off", { counts: runs.map((run) => run.count) }),
});
`,
    );
    return startRack(
      {
        slots: {
          1: slot("./devices/emitter.ts"),
          3: slot("./devices/listener.ts", { form: "chassis" }),
        },
      },
      { ...options, baseDir: app.dir },
    );
  }

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#the-protocol
  test("a chassis subscriber gets all that its provider emitted before a hot swap ahead of what the next instance emits", async () => {
    const { running } = await startCrowd();
    const burst = running.call("emitter.crowd", "burst", 9_000);
    await running.swap("emitter");
    await burst;
    const runs = await waitFor(async () => {
      const runs = (await running.call("listener.runs", "runs", undefined)) as {
        count: number;
      }[];
      return runs.reduce((sum, { count }) => sum + count, 0) === 9_001 && runs;
    });
    expect(runs.map(({ count }) => count)).toEqual([9_000, 1]);
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("a chassis subscriber that is unplugged takes first what its provider had sent by then", async () => {
    const { running, rec } = await startCrowd();
    await running.call("emitter.crowd", "burst", 9_000);
    await running.unplug("listener");
    const ended = rec.logs.find(({ message }) => message === "listener powered off");
    expect(ended?.data).toEqual({ counts: [9_000] });
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#the-protocol
  test("a chassis consumer gets an answer that its provider gave behind thousands of events before drainTimeout ran out, and only the call that is still open fails", async () => {
    const { running } = await startCrowd({ drainTimeout: 50 });
    const asked = running.call("listener.runs", "ask", 9_000);
    await waitFor(async () => {
      const { parting, never } = (await running.metrics()).devices[0]?.provides.crowd ?? {};
      return [parting, never].every((member) => (member as ServedRpcMetrics)?.active === 1);
    });
    await running.restart("emitter");
    expect(await asked).toEqual(["ok", "RACK_LINK_DOWN"]);
  });

  // Bun takes at most 1,024 messages of a port in a row, so the child's host comes to the answer of
  // the drain, on the control port, before most of the results that wait on the link.
  // @decision .agents/decisions/261210_082430-chassis-form.md#how-an-instance-runs
  // @decision .agents/decisions/261116_024226-backplane-links.md#in-flight-calls-holding-and-draining
  test("a chassis provider that a hot swap retires passes on every result that it gives at the end of its drain", async () => {
    const times = 9_500;
    const { running } = await startRack({
      slots: {
        1: slot("./devices/burst.ts", { form: "chassis" }),
        2: slot("./devices/caller.ts"),
      },
    });
    const outcomes = running.call("caller.caller", "waitAll", { ms: 1_500, times });
    await waitFor(async () => {
      const { devices } = await running.metrics();
      const wait = devices[0]?.provides.burst?.wait as ServedRpcMetrics;
      return wait.active === times;
    });
    await running.swap("burst");
    expect(await outcomes).toEqual({ done: times });
  });
});

describe("standard devices", () => {
  // A hot swap of the panel hands its listener from one child's process to the next: on Linux and
  // Windows the two share the port for a moment, and on macOS the new one takes every connection
  // as it binds, as the probes of the decision on a chassis device's processes found.
  // @doc docs/reference/api.md#standard-devices
  // @doc docs/guides/racks.md#placing-devices-by-hand
  // @doc docs/guides/storage.md#memkv
  // @doc docs/guides/storage.md#sqlite
  // @doc docs/guides/listeners.md#swaps-and-faults
  // @doc docs/guides/faults.md#faults-in-native-code
  // @decision .agents/decisions/261210_082430-chassis-form.md#declaring-the-form
  // @decision .agents/decisions/261118_070617-panels-as-devices.md#hot-swaps
  test("the standard devices run chassis: the HTTP panel serves a device's routes and hands its listener over across a hot swap, memkv keeps its entries across one, and sqlite answers", async () => {
    const { running, rec } = await startRack({
      slots: {
        1: slot("./devices/web.ts", { form: "chassis" }),
        2: memkv({ form: "chassis" }),
        3: sqlite({ path: ":memory:" }, { form: "chassis" }),
        4: httpPanel({ port: 0, routes: { "/web/*": "web.http" } }, { form: "chassis" }),
      },
    });
    expect(running.status().map((status) => [status.name, status.form])).toEqual([
      ["web", "chassis"],
      ["memkv", "chassis"],
      ["sqlite", "chassis"],
      ["http-panel", "chassis"],
    ]);
    const url = running.status()[3]?.listeners[0]?.url as string;
    const greeting = async () => (await fetch(new URL("/web/greeting", url))).text();
    expect(await greeting()).toBe("hello");
    const panel = running.status()[3]?.pid;
    await running.swap("http-panel");
    expect(running.status()[3]?.pid).not.toBe(panel);
    expect(running.status()[3]?.listeners[0]?.url).toBe(url);
    expect(await greeting()).toBe("hello");
    expect(entries(rec, /^listener handed over$/)).toEqual([
      expect.objectContaining({
        device: "http-panel",
        data: { url, from: expect.any(String), to: expect.any(String) },
      }),
    ]);

    await running.call("memkv.kv", "set", { key: "kept", value: "yes" });
    const kv = running.status()[1]?.pid;
    await running.swap("memkv");
    expect(running.status()[1]?.pid).not.toBe(kv);
    expect(await running.call("memkv.kv", "get", "kept")).toBe("yes");

    const sql = (method: string, input: unknown) => running.call("sqlite.sql", method, input);
    await sql("run", { sql: "CREATE TABLE t (name TEXT)" });
    await sql("run", { sql: "INSERT INTO t (name) VALUES (?)", params: ["a"] });
    expect(await sql("query", { sql: "SELECT name FROM t" })).toEqual([{ name: "a" }]);
  });
});

describe("crashes", () => {
  // A Worker exits with code 1 after an uncaught exception, and in Bun's default mode after a late
  // rejection that nothing handles, and with code 3 after process.exit(3), in a bun test process
  // and outside it, as the device's does, which runs under bun in a process of its own.
  // @doc docs/reference/reports.md#the-log
  // @doc docs/guides/faults.md#crashes
  // @decision .agents/decisions/261211_025602-chassis-details.md#crash-details
  // @decision .agents/decisions/261216_032223-watching-a-fifth-bun-bug.md#what-racku-does
  test.each(["throw", "reject", "exit"] as const)(
    "a crash by %s resets a chassis device, with the detail of a sled crash",
    async (kind) => {
      const { running, rec } = await startRack({
        slots: { 1: slot("./devices/probe.ts", { form: "chassis" }) },
      });
      const before = running.status()[0]?.pid;
      await running.call("probe.probe", "crash", kind).catch(() => undefined);
      await waitFor(() => rec.events.filter(poweredOn).length === 1);
      const crashed = entries(rec, /^probe crashed: /);
      expect(crashed).toHaveLength(1);
      if (kind === "throw") {
        expect(crashed[0]?.message).toMatch(/^probe crashed: exited with code 1: /);
        expect(crashed[0]?.message).toContain("thrown on purpose");
      } else if (kind === "reject") {
        expect(crashed[0]?.message).toStartWith("probe crashed: exited with code 1: ");
        // Bun's report of the error quotes the lines around it, so its own line names it.
        expect(crashed[0]?.message).toContain("error: rejected on purpose");
      } else {
        expect(crashed[0]?.message).toBe("probe crashed: exited with code 3");
      }
      expect(running.status()[0]).toMatchObject({ state: "online", crashes: 1, form: "chassis" });
      expect(running.status()[0]?.pid).not.toBe(before);
      expect(await running.call("probe.probe", "echo", "back")).toBe("back");
    },
  );

  // @decision .agents/decisions/261211_025602-chassis-details.md#crash-details
  // @decision .agents/decisions/261119_205416-injected-faults.md#injectfault
  test("an injected crash resets a chassis device, as it resets a sled one", async () => {
    const { running, rec } = await startRack(
      { slots: { 1: slot("./devices/probe.ts", { form: "chassis" }) } },
      { faultInjection: true },
    );
    await running.injectFault("probe", "crash");
    await waitFor(() => rec.events.filter(poweredOn).length === 1);
    const crashed = entries(rec, /^probe crashed: /);
    expect(crashed[0]?.message).toMatch(/^probe crashed: exited with code 1: /);
    expect(crashed[0]?.message).toContain("injected crash");
    expect(await running.call("probe.probe", "echo", "back")).toBe("back");
  });

  /**
   * Injects a crash into the own-listeners device, `chassis`, with `config`, while a call to it is
   * in flight, and tells what the log and its `exit` listener hold once it serves again.
   */
  async function crashOwn(config: Record<string, unknown>) {
    const dir = await mkdtemp(join(tmpdir(), "racku-own-"));
    try {
      const exitFile = join(dir, "exit");
      const spec = { name: "own", form: "chassis", config: { ...config, exitFile } } as const;
      const { running, rec } = await startRack(
        { slots: { 1: slot("./devices/own-listeners.ts", spec) } },
        { faultInjection: true },
      );
      const inFlight = codeOf(running.call("own.echo", "wait", undefined));
      await running.injectFault("own", "crash");
      expect(await inFlight).toBe("RACK_DEVICE_FAULT");
      await waitFor(() => rec.events.filter(poweredOn).length === 1);
      expect(await running.call("own.echo", "echo", "back")).toBe("back");
      expect(running.status()[0]).toMatchObject({ state: "online", crashes: 1 });
      return {
        // What the device's code took, the follow-up's warning, and the crash, in their order.
        lines: entries(rec, /^took |^code of the device took |^own crashed: /).map(
          (entry) => entry.message,
        ),
        exit: await readFile(exitFile, "utf8"),
      };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // No warning comes where the throw ends the Worker, since a Worker that it ends runs no later
  // task. Bun's code gives that, and its documentation doesn't promise it, so a Bun release that
  // breaks it fails here.
  // @doc docs/guides/testing.md#crashes-and-hangs
  // @doc docs/reference/api.md#the-rack-handle
  // @decision .agents/decisions/261216_221231-injected-crashes-and-own-listeners.md#what-an-injected-crash-does
  test.each([
    ["a listener of uncaught exceptions", {}],
    ["a capture callback", { capture: true }],
    ["a listener, beside a capture setter that throws", { setterThrows: true }],
    [
      "no listener, but a removeAllListeners() that throws",
      { listeners: false, removalThrows: true },
    ],
  ])(
    "an injected crash ends a chassis device whose own code has %s, which takes nothing of it",
    async (_label, config) => {
      const { lines, exit } = await crashOwn(config);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toStartWith("own crashed: exited with code 1: ");
      expect(lines[0]).toContain("error: injected crash");
      expect(exit).toBe("1");
    },
  );

  // @doc docs/guides/testing.md#crashes-and-hangs
  // @doc docs/reference/api.md#the-rack-handle
  // @decision .agents/decisions/261216_221231-injected-crashes-and-own-listeners.md#what-an-injected-crash-does
  test("an injected crash that a chassis device's own code still takes, by a way that racku doesn't undo, ends the device all the same, after a warning, or without one when posting fails", async () => {
    const took = "took an uncaught exception: injected crash";
    const crashed = "own crashed: exited with code 1";
    const warned =
      "code of the device took the injected crash, by a way that racku doesn't undo, so racku ends its Worker with exit code 1";
    expect(await crashOwn({ keep: true })).toEqual({ lines: [took, warned, crashed], exit: "1" });
    expect(await crashOwn({ keep: true, mute: true })).toEqual({
      lines: [took, crashed],
      exit: "1",
    });
  });

  // A system that holds a crash's exit back, as GitHub's Ubuntu runners do, gives a bite of the
  // event-loop watchdog first; Windows gives exit code 134.
  // @doc docs/reference/reports.md#the-log
  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/reference/api.md#manifests
  // @doc docs/guides/racks.md#placing-devices-by-hand
  // @doc docs/guides/faults.md#crashes
  // @doc docs/guides/faults.md#faults-in-native-code
  // @decision .agents/decisions/261210_142909-chassis-processes.md#crashes-whose-exit-comes-late
  // @decision .agents/decisions/261211_025602-chassis-details.md#crash-details
  test("abort() in a chassis device while it serves resets its slot, and the other devices serve on", async () => {
    const { running, rec } = await startRack(
      {
        slots: {
          1: slot("./devices/probe.ts"),
          3: slot(NATIVE, { name: "nat", form: "chassis" }),
        },
      },
      { watchdog: 1_000 },
    );
    const pid = running.status()[1]?.pid as number;
    await endProcess(running, "abort");
    expect(await running.call("probe.probe", "echo", "on")).toBe("on");
    await waitFor(() => rec.events.filter(poweredOn).length === 1, 55_000);
    const error = running.status()[1]?.error?.message ?? "";
    const own = WINDOWS
      ? `nat: instance process ${pid} exited with code 134`
      : `nat: instance process ${pid} ended by SIGABRT`;
    const bite = 'nat: watchdog "event loop" was not fed for 1000 ms';
    expect([own, bite]).toContain(error);
    expect(running.status()[1]).toMatchObject({ state: "online", crashes: 1 });
    expect(await running.call("nat.native", "echo", "again")).toBe("again");
    expect(await running.call("probe.probe", "echo", "on")).toBe("on");
  }, 60_000);

  // The bridge's sends to the child can fail on its closed channel before the bridge learns of
  // the child's exit; such a failure is no cause of the bridge's, so the detail still names the
  // child's own end, or a bite where the exit comes late.
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
  // @decision .agents/decisions/261211_025602-chassis-details.md#crash-details
  test("abort() in a chassis device while calls to it flow gives the detail of its process's end, and no failure of its bridge", async () => {
    const { running, rec } = await startRack(
      {
        slots: {
          1: slot("./devices/probe.ts"),
          3: slot(NATIVE, { name: "nat", form: "chassis" }),
        },
      },
      { watchdog: 1_000 },
    );
    const flow = flowCalls(running, "nat.native", "echo");
    // Three crashes, the most that the crash limit resets, each a chance for a send of the bridge's
    // on the closed channel, which comes when Bun reports the close before the exit.
    const details: [string, number][] = [];
    try {
      for (let crash = 1; crash <= 3; crash++) {
        const pid = running.status()[1]?.pid as number;
        const before = flow.sent();
        await waitFor(() => flow.sent() > before + 500);
        // Behind the calls that wait in the child, the abort's own answer may not cross before
        // the process ends, and then fails as they do.
        await running.call("nat.native", "abort", undefined).catch(() => undefined);
        await waitFor(() => rec.events.filter(poweredOn).length === crash, 55_000);
        details.push([running.status()[1]?.error?.message ?? "", pid]);
      }
    } finally {
      await flow.stop();
    }
    for (const [detail, pid] of details) {
      const own = WINDOWS
        ? `nat: instance process ${pid} exited with code 134`
        : `nat: instance process ${pid} ended by SIGABRT`;
      expect([own, 'nat: watchdog "event loop" was not fed for 1000 ms']).toContain(detail);
    }
    expect(entries(rec, /bridge/)).toEqual([]);
    // Where exits come late, the crashes can lie farther apart than the window that counts them.
    expect(running.status()[1]?.state).toBe("online");
    expect(await running.call("nat.native", "echo", "again")).toBe("again");
    expect(await running.call("probe.probe", "echo", "on")).toBe("on");
  }, 180_000);

  // The same send, made certain: a child whose channel closes 100 ms before its exit, while calls
  // flow, has the bridge send on the closed channel through those 100 ms.
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
  // @decision .agents/decisions/261211_025602-chassis-details.md#crash-details
  // @decision .agents/decisions/261211_025602-chassis-details.md#seams-for-tests
  // @decision .agents/decisions/261216_002012-chassis-test-faults.md#decision
  test("a chassis child whose channel closes before it exits, while calls to it flow, crashes with the detail of its own end, and the bridge's sends on the closed channel fail nothing", async () => {
    setSeams({ command: testHost("close-then-exit") });
    const { running, rec } = await startRack({
      slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }) },
    });
    const pid = running.status()[0]?.pid as number;
    const flow = flowCalls(running, "nat.native", "echo");
    try {
      await waitFor(() => flow.sent() > 500);
      await running.call("nat.native", "echo", "close").catch(() => undefined);
      await waitFor(() => rec.events.filter(poweredOn).length === 1, 10_000);
    } finally {
      await flow.stop();
    }
    expect(entries(rec, /^nat crashed: /).map((entry) => entry.message)).toEqual([
      `nat crashed: process ${pid} exited with code 3`,
    ]);
    expect(entries(rec, /bridge/)).toEqual([]);
    expect(running.status()[0]).toMatchObject({ state: "online", crashes: 1 });
    expect(await running.call("nat.native", "echo", "again")).toBe("again");
  }, 60_000);

  // A system that holds the exit back, such as for 14 to 22 s on GitHub's Ubuntu runners, fails
  // the boot at the exit, within the default hookTimeout, or at its timeout past it. The default
  // lets the child end before the test does.
  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/guides/faults.md#faults-in-native-code
  // @decision .agents/decisions/261211_025602-chassis-details.md#crash-details
  test("abort() while a chassis device loads fails the start with RACK_MANIFEST, and the test runner runs on", async () => {
    const error = await errorOf(
      startRack({ slots: { 1: slot("./chassis/aborts-at-load.ts", { form: "chassis" }) } }),
    );
    expect(error.code).toBe("RACK_MANIFEST");
    const own = WINDOWS ? / exited with code 134$/ : / ended by SIGABRT$/;
    expect(own.test(error.message) || /boot timed out after 30000 ms$/.test(error.message)).toBe(
      true,
    );
  }, 60_000);

  // As above, the default hookTimeout lets a late exit end the child before the test ends.
  // @decision .agents/decisions/261211_025602-chassis-details.md#crash-details
  test("abort() in a chassis device's powerOn fails the start with RACK_HOOK_FAILED, naming the signal", async () => {
    const error = await errorOf(
      startRack({
        slots: {
          1: slot(NATIVE, { name: "nat", form: "chassis", config: { abortIn: "powerOn" } }),
        },
      }),
    );
    expect(error.code).toBe("RACK_HOOK_FAILED");
    const own = WINDOWS
      ? /^nat: powerOn failed: nat: instance process \d+ exited with code 134$/
      : /^nat: powerOn failed: nat: instance process \d+ ended by SIGABRT$/;
    expect(own.test(error.message) || /powerOn timed out after 30000 ms$/.test(error.message)).toBe(
      true,
    );
  }, 60_000);

  // Windows ends a process with a 32-bit exit code, such as an access violation's, 0xC0000005,
  // which the detail writes in hexadecimal; the child ends so through TerminateProcess, which no
  // handler of Bun's sees. Bun, up to 1.5.0, gives its low byte only, 5, so the bridge reads the
  // whole code from Windows, which agrees with Bun's low byte, without a warning. The read closes
  // its handle to the child, so once the device has powered on again, nothing in the rack's
  // process holds the exited child.
  // @doc docs/reference/reports.md#the-log
  // @doc docs/guides/running.md#windows
  // @decision .agents/decisions/261211_025602-chassis-details.md#crash-details
  // @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#the-childs-whole-exit-code-on-windows
  // @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#bounds
  test.skipIf(!WINDOWS)(
    "on Windows, a chassis child that ends with the exit code 0xC0000005 crashes with that code in hexadecimal",
    async () => {
      const { running, rec } = await startRack(
        { slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }) } },
        { watchdog: 0 },
      );
      const pid = running.status()[0]?.pid as number;
      const ending = Date.now();
      await endProcess(running, "terminate", 0xc0000005);
      await waitFor(() => rec.events.filter(poweredOn).length === 1, 10_000);
      expect(entries(rec, /^nat crashed: /).map((entry) => entry.message)).toEqual([
        `nat crashed: process ${pid} exited with code 0xC0000005`,
      ]);
      expect(
        entries(rec, new RegExp(`^process ${pid}( |:)`)).map(({ message, data }) => ({
          message,
          data,
        })),
      ).toEqual([
        { message: `process ${pid} started`, data: { pid } },
        {
          message: `process ${pid} exited with code 0xC0000005; its job object ends the rest`,
          data: { pid, code: 0xc0000005 },
        },
      ]);
      expect(["no process", "another process"]).toContain(await released(pid, ending));
    },
    20_000,
  );

  // The test bridge passes Bun's report of the child's exit on from a timer, once Bun has closed
  // its handle to the child, as a release of Bun that closed it before onExit would: the bridge's
  // read of the whole code fails, as OpenProcess finds no process with the id, or finds another
  // one, should Windows have given the id to it, so the crash names Bun's code, the low byte of
  // 0xC0000005, after the bridge's warning.
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#the-childs-whole-exit-code-on-windows
  // @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#observation
  // @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#tests
  test.skipIf(!WINDOWS)(
    "on Windows, a chassis child's exit that reaches the bridge once Bun has closed its handle to the child crashes with Bun's code, after the bridge's warning that the code may be its low byte",
    async () => {
      process.env.RACKU_TEST_LATE_EXIT = "1";
      setSeams({ bridgeUrl: pathToFileURL(join(FIXTURES, "chassis", "bridge.ts")).href });
      try {
        const { running, rec } = await startRack(
          { slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }) } },
          { watchdog: 0 },
        );
        const pid = running.status()[0]?.pid as number;
        await endProcess(running, "terminate", 0xc0000005);
        await waitFor(() => rec.events.filter(poweredOn).length === 1, 10_000);
        expect(entries(rec, /^nat crashed: /).map((entry) => entry.message)).toEqual([
          `nat crashed: process ${pid} exited with code 5`,
        ]);
        const told = entries(rec, new RegExp(`^process ${pid}( |:)`));
        expect(told.map((entry) => entry.message.replace(/error \d+$/, "error <n>"))).toEqual([
          `process ${pid} started`,
          expect.stringMatching(
            new RegExp(
              `^process ${pid}: its whole exit code wasn't read, so its code is Bun's, 5, which may be its low byte: (OpenProcess failed with error <n>|a process with its id still runs)$`,
            ),
          ),
          `process ${pid} exited with code 5; its job object ends the rest`,
        ]);
        expect(told[1]).toMatchObject({ level: "warn", device: "nat" });
        expect(told[1]?.data).toEqual(
          told[1]?.message.endsWith("still runs")
            ? { pid, code: 5, running: true }
            : { pid, code: 5, call: "OpenProcess", error: expect.any(Number) },
        );
      } finally {
        delete process.env.RACKU_TEST_LATE_EXIT;
      }
    },
    20_000,
  );

  // The test bridge passes Bun's report of the child's exit on in the same task, while Bun still
  // holds its handle to the child, with 6 in place of Bun's 5, as a release of Bun whose code agrees
  // with neither the code that Windows gives nor its low byte would: the bridge keeps the code that
  // it got, and warns with the code that Windows gave. The read closes its handle to the child on
  // this path too, so once the device has powered on again, nothing in the rack's process holds
  // the exited child.
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#the-childs-whole-exit-code-on-windows
  // @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#observation
  // @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#tests
  // @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#bounds
  test.skipIf(!WINDOWS)(
    "on Windows, a chassis child's exit that reaches the bridge with a code that agrees with neither the code that Windows gives nor its low byte crashes with that code, after the bridge's warning with the code that Windows gave",
    async () => {
      process.env.RACKU_TEST_OTHER_CODE = "6";
      setSeams({ bridgeUrl: pathToFileURL(join(FIXTURES, "chassis", "bridge.ts")).href });
      try {
        const { running, rec } = await startRack(
          { slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }) } },
          { watchdog: 0 },
        );
        const pid = running.status()[0]?.pid as number;
        const ending = Date.now();
        await endProcess(running, "terminate", 0xc0000005);
        await waitFor(() => rec.events.filter(poweredOn).length === 1, 10_000);
        expect(entries(rec, /^nat crashed: /).map((entry) => entry.message)).toEqual([
          `nat crashed: process ${pid} exited with code 6`,
        ]);
        expect(entries(rec, new RegExp(`^process ${pid}( |:)`))).toEqual([
          expect.objectContaining({ message: `process ${pid} started` }),
          {
            time: expect.any(Number),
            level: "warn",
            device: "nat",
            message: `process ${pid}: its whole exit code wasn't read, so its code is Bun's, 6, which may be its low byte: Windows gave 0xC0000005, which doesn't agree with it`,
            data: { pid, code: 6, whole: 0xc0000005 },
          },
          expect.objectContaining({
            message: `process ${pid} exited with code 6; its job object ends the rest`,
            data: { pid, code: 6 },
          }),
        ]);
        expect(["no process", "another process"]).toContain(await released(pid, ending));
      } finally {
        delete process.env.RACKU_TEST_OTHER_CODE;
      }
    },
    20_000,
  );

  // A system that holds the exit back, as GitHub's Ubuntu runners do, fails the inspection, or
  // the hook, at its timeout; the default hookTimeout lets the late exit end the child before the
  // test does.
  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/guides/faults.md#faults-in-native-code
  // @decision .agents/decisions/261210_082430-chassis-form.md#tests
  // @decision .agents/decisions/261211_025602-chassis-details.md#crash-details
  test("abort() while a swap's new file loads in a chassis child, or in the new instance's powerOn, fails the swap, naming the signal, and the old instance and the other devices serve on", async () => {
    const { running } = await startRack({
      slots: {
        1: slot("./devices/probe.ts"),
        3: slot("./devices/probe.ts", {
          name: "dev",
          form: "chassis",
          config: { abortIn: "powerOn" },
        }),
      },
    });
    const pid = running.status()[1]?.pid as number;
    const own = WINDOWS
      ? /: instance process \d+ exited with code 134$/
      : /: instance process \d+ ended by SIGABRT$/;
    // The swap reads the new file's FRU data in a child of its own first, which aborts.
    const load = await errorOf(running.swap("dev", "./chassis/aborts-at-load.ts"));
    expect(load.code).toBe("RACK_SWAP_REJECTED");
    expect(own.test(load.message) || /describe timed out after 30000 ms$/.test(load.message)).toBe(
      true,
    );
    expect(await running.call("dev.probe", "echo", "on")).toBe("on");
    // The swap's new instance aborts in its powerOn, with the slot's configuration.
    const hook = await errorOf(running.swap("dev", NATIVE));
    expect(hook.code).toBe("RACK_HOOK_FAILED");
    expect(hook.message).toStartWith("dev: powerOn ");
    expect(own.test(hook.message) || /powerOn timed out after 30000 ms$/.test(hook.message)).toBe(
      true,
    );
    expect(running.status()[1]).toMatchObject({ state: "degraded", pid, form: "chassis" });
    expect(await running.call("dev.probe", "echo", "on")).toBe("on");
    expect(await running.call("probe.probe", "echo", "on")).toBe("on");
  }, 120_000);

  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261211_025602-chassis-details.md#crash-details
  test("a child that fails to start fails the start, naming why", async () => {
    setSeams({ command: [join(FIXTURES, "chassis", "no-such-program")] });
    const error = await errorOf(
      startRack({ slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }) } }),
    );
    expect(error.code).toBe("RACK_MANIFEST");
    expect(error.message).toContain("nat: instance process failed to start: ");
  });
});

describe("the device's environment", () => {
  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/guides/devices.md#the-environment
  // @doc docs/guides/devices.md#a-worker-shared-with-racku
  // @decision .agents/decisions/261210_082430-chassis-form.md#how-an-instance-runs
  // @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
  // @decision .agents/decisions/261211_025602-chassis-details.md#buns-options-in-the-child
  test("a chassis device gets the instance's environment, without the channel's variables and Bun's options, and the rack's working directory", async () => {
    const set = {
      BUN_OPTIONS: "--smol",
      BUN_INSPECT_PRELOAD: join(FIXTURES, "chassis", "no-such-preload.ts"),
      BUN_FEATURE_FLAG_NO_ORPHANS: "1",
      RACKU_TEST_CHASSIS_ENV: "reaches both forms",
    };
    Object.assign(process.env, set);
    let started: Awaited<ReturnType<typeof startRack>>;
    try {
      started = await startRack({
        slots: {
          1: slot(NATIVE, { name: "nat", form: "chassis" }),
          3: slot(NATIVE, { name: "sledded" }),
        },
      });
    } finally {
      for (const name of Object.keys(set)) delete process.env[name];
    }
    const chassis = await whoami(started.running, "nat");
    const sled = await whoami(started.running, "sledded");
    expect(chassis.pid).not.toBe(sled.pid);
    expect(chassis.cwd).toBe(sled.cwd);
    expect(chassis.cwd).toBe(process.cwd());
    const { BUN_OPTIONS, BUN_INSPECT_PRELOAD, BUN_FEATURE_FLAG_NO_ORPHANS, ...rest } = sled.env;
    expect([BUN_OPTIONS, BUN_INSPECT_PRELOAD, BUN_FEATURE_FLAG_NO_ORPHANS]).toEqual([
      set.BUN_OPTIONS,
      set.BUN_INSPECT_PRELOAD,
      set.BUN_FEATURE_FLAG_NO_ORPHANS,
    ]);
    expect(chassis.env).toEqual(rest);
    expect(chassis.env.RACKU_TEST_CHASSIS_ENV).toBe("reaches both forms");
    for (const name of [
      "RACKU_CHASSIS_TOKEN",
      "NODE_CHANNEL_FD",
      "NODE_CHANNEL_SERIALIZATION_MODE",
    ]) {
      expect(name in chassis.env).toBe(false);
    }
  });
});

describe("Bun's options in the child", () => {
  const apps: TempApp[] = [];
  const processes: Cli[] = [];

  afterEach(async () => {
    await Promise.all(processes.splice(0).map((cli) => cli.stop()));
    await Promise.all(apps.splice(0).map((app) => app.remove()));
  });

  /** A port that nothing listens on, as far as this process can tell. */
  function freePort(): number {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = server.port as number;
    server.stop(true);
    return port;
  }

  /** A preload that appends its label and its process's id to `preloads.txt`. */
  const preload = (label: string) =>
    `import { appendFileSync } from "node:fs";\nappendFileSync(new URL("./preloads.txt", import.meta.url), "${label} " + process.pid + "\\n");\n`;

  /** The lines that a device of the options fixture appended to its report. */
  async function reports(app: TempApp, name: string) {
    const text = await app.read(`reports/${name}.jsonl`).catch(() => "");
    return text
      .split("\n")
      .filter((line) => line !== "")
      .map(
        (line) =>
          JSON.parse(line) as {
            pid: number;
            env: Record<string, string | null>;
            grandchild: Record<string, string | null> | null;
          },
      );
  }

  /** Runs `rack ctl` with its arguments in the app, and gives its output once it exited with 0. */
  async function ctl(app: TempApp, ...args: string[]): Promise<string> {
    const cli = new Cli(["ctl", ...args], app.dir);
    expect(await cli.exited()).toBe(0);
    return cli.output;
  }

  // @doc docs/reference/limits.md#chassis-devices
  // @decision .agents/decisions/261211_025602-chassis-details.md#buns-options-in-the-child
  test("under rack start, with a bunfig.toml that names a preload and a .env in the rack's working directory, BUN_OPTIONS with --preload, --env-file, and --inspect and BUN_INSPECT_PRELOAD in its environment, and --preload on its command line, a chassis device starts, no preload runs in its child, neither the child nor a Bun process that its device starts gets those options, and a variable added to the .env later reaches no instance that starts later", async () => {
    const app = await tempApp(["chassis/options.ts"], FIXTURES);
    apps.push(app);
    await app.write(
      "rack.ts",
      `import { rack, slot } from "racku";

export default rack("options", {
  slots: {
    1: slot("./chassis/options.ts", { name: "chassis", form: "chassis", config: { grandchild: true } }),
    2: slot("./chassis/options.ts", { name: "sled" }),
  },
});
`,
    );
    await app.write("bunfig.toml", 'preload = ["./bunfig-preload.ts"]\n');
    await app.write(".env", "FROM_ENV_FILE=1\n");
    for (const label of ["bunfig", "options", "inspect", "command"]) {
      await app.write(`${label}-preload.ts`, preload(label));
    }
    const options = `--preload=./options-preload.ts --env-file=.env --inspect=127.0.0.1:${freePort()}`;
    const inspect = join(app.dir, "inspect-preload.ts");
    // A Bun option of the rack's command line too.
    const cli = new Cli([], app.dir, { BUN_OPTIONS: options, BUN_INSPECT_PRELOAD: inspect }, [
      process.execPath,
      "--preload=./command-preload.ts",
      join(ROOT, "src", "cli.ts"),
      "start",
    ]);
    processes.push(cli);
    await cli.waitFor(/rack options started/, 30_000);
    const status = JSON.parse(await ctl(app, "status")) as { name: string; pid?: number }[];
    const child = status.find((slot) => slot.name === "chassis")?.pid as number;
    expect(child).toBeGreaterThan(0);
    const [chassis] = await reports(app, "chassis");
    const [sled] = await reports(app, "sled");
    expect(chassis).toEqual({
      pid: child,
      env: { BUN_OPTIONS: null, BUN_INSPECT_PRELOAD: null, FROM_ENV_FILE: "1", LATER: null },
      grandchild: { BUN_OPTIONS: null, BUN_INSPECT_PRELOAD: null },
    });
    // A sled device gets the rack's environment, Bun's options included.
    expect(sled?.env).toEqual({
      BUN_OPTIONS: options,
      BUN_INSPECT_PRELOAD: inspect,
      FROM_ENV_FILE: "1",
      LATER: null,
    });
    const preloads = (await app.read("preloads.txt")).split("\n").filter((line) => line !== "");
    // The rack's own process, whose id the sled device reports, ran the preload of its working
    // directory's bunfig.toml, the one of its options, and the one of its command line.
    expect(preloads).toContain(`bunfig ${sled?.pid}`);
    expect(preloads).toContain(`options ${sled?.pid}`);
    expect(preloads).toContain(`command ${sled?.pid}`);
    expect(preloads.filter((line) => line.endsWith(` ${child}`))).toEqual([]);

    // A variable added to the .env later reaches no instance that starts later, of either form.
    await app.write(".env", "FROM_ENV_FILE=1\nLATER=1\n");
    for (const name of ["chassis", "sled"]) await ctl(app, "restart", name);
    await waitFor(
      async () =>
        (await reports(app, "chassis")).length === 2 && (await reports(app, "sled")).length === 2,
    );
    const [, restarted] = await reports(app, "chassis");
    const [, sledAgain] = await reports(app, "sled");
    expect(restarted?.pid).not.toBe(child);
    expect([restarted?.env.LATER, sledAgain?.env.LATER]).toEqual([null, null]);
    expect(
      (await app.read("preloads.txt"))
        .split("\n")
        .filter((line) => line.endsWith(` ${restarted?.pid}`)),
    ).toEqual([]);
    await ctl(app, "stop");
    expect(await cli.exited()).toBe(0);
  }, 60_000);
});

describe("the child's first message", () => {
  // @doc docs/reference/errors.md#codes
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261210_082430-chassis-form.md#the-channel
  // @decision .agents/decisions/261211_025602-chassis-details.md#the-childs-build
  test.each([
    ["another token", "wrong-token", "sent a wrong first message"],
    ["no build", "no-build", "sent a wrong first message"],
    [
      "another build",
      "other-build",
      "is of build racku@0.0.0/protocol@0/bun@other, not the rack's ",
    ],
    ["none, as the child exits first", "exit", "exited with code 1 before its first message"],
  ])(
    "a first message with %s fails the start with RACK_MANIFEST, naming it",
    async (_label, fault, detail) => {
      setSeams({ command: testHost(fault) });
      const error = await errorOf(
        startRack({ slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }) } }),
      );
      expect(error.code).toBe("RACK_MANIFEST");
      expect(error.message).toMatch(
        new RegExp(`nat: instance process \\d+ ${RegExp.escape(detail)}`),
      );
      if (fault === "other-build") expect(error.message).toEndWith(`not the rack's ${bunBuild()}`);
    },
  );

  // @decision .agents/decisions/261211_025602-chassis-details.md#the-childs-build
  // @decision .agents/decisions/261216_002012-chassis-test-faults.md#decision
  test("a first message with a field beside its token and its build passes", async () => {
    setSeams({ command: testHost("extra-field") });
    const { running } = await startRack({
      slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }) },
    });
    expect(await running.call("nat.native", "echo", "through")).toBe("through");
  });

  // The test bridge's `Bun.spawn()` calls `onExit` before it returns, as Bun's types say that it
  // may, while its child still runs: the bridge takes the exit once it has kept the child and
  // reported its process id, so the detail names the process, the log tells its start before its
  // exit, and the bridge ends its group, and on Linux and macOS waits for it. On Windows, the
  // bridge's read of the child's whole exit code comes first, before its kill of the child, and
  // finds the child running, so it warns, between the child's start and its exit.
  // @decision .agents/decisions/261216_002012-chassis-test-faults.md#decision
  // @decision .agents/decisions/261210_142909-chassis-processes.md#what-ends-with-an-instance
  // @decision .agents/decisions/261211_025602-chassis-details.md#crash-details
  // @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#tests
  test("a child's exit that Bun reports before spawn() returns fails the start naming the child's process, which the log starts before it ends, and the child no longer runs", async () => {
    process.env.RACKU_TEST_EARLY_EXIT = "3";
    setSeams({ bridgeUrl: pathToFileURL(join(FIXTURES, "chassis", "bridge.ts")).href });
    const rec = new Recorder();
    try {
      const error = await errorOf(
        startRack(
          { slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }) } },
          { logger: rec.logger },
        ),
      );
      expect(error.code).toBe("RACK_MANIFEST");
      const named = /nat: instance process (\d+) exited with code 3 before its first message/.exec(
        error.message,
      );
      expect(named).not.toBeNull();
      const pid = Number(named?.[1]);
      const at = (pattern: RegExp) => rec.logs.findIndex((entry) => pattern.test(entry.message));
      const started = at(new RegExp(`^process ${pid} started$`));
      expect(started).toBeGreaterThanOrEqual(0);
      expect(at(new RegExp(`^process ${pid} exited with code 3`))).toBeGreaterThan(started);
      if (WINDOWS) {
        const warned = at(new RegExp(`^process ${pid}: `));
        expect(rec.logs[warned]).toEqual({
          time: expect.any(Number),
          level: "warn",
          device: "nat",
          message: `process ${pid}: its whole exit code wasn't read, so its code is Bun's, 3, which may be its low byte: a process with its id still runs`,
          data: { pid, code: 3, running: true },
        });
        expect(warned).toBeGreaterThan(started);
        expect(at(new RegExp(`^process ${pid} exited with code 3`))).toBeGreaterThan(warned);
      }
      if (WINDOWS) await waitFor(() => !exists(pid), 10_000);
      else expect([undefined, "Z"]).toContain(await stateOf(pid));
    } finally {
      delete process.env.RACKU_TEST_EARLY_EXIT;
    }
  });

  // @doc docs/reference/limits.md#chassis-devices
  // @decision .agents/decisions/261210_082430-chassis-form.md#bounds
  // @decision .agents/decisions/261216_002012-chassis-test-faults.md#decision
  test("a child that sends no first message fails the rack's start at hookTimeout with RACK_MANIFEST, and a restart with RACK_SWAP_REJECTED", async () => {
    setSeams({ command: testHost("silent") });
    const error = await errorOf(
      startRack(
        { slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }) } },
        { hookTimeout: 1_000 },
      ),
    );
    expect(error.code).toBe("RACK_MANIFEST");
    expect(error.message).toEndWith("nat: boot timed out after 1000 ms");
    resetSeams();
    const { running } = await startRack(
      { slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }) } },
      { hookTimeout: 1_000 },
    );
    setSeams({ command: testHost("silent") });
    // The restart reads the firmware's FRU data in a child of its own first.
    const restart = await errorOf(running.restart("nat"));
    expect(restart.code).toBe("RACK_SWAP_REJECTED");
    expect(restart.message).toEndWith(": describe timed out after 1000 ms");
    expect(await running.call("nat.native", "echo", "on")).toBe("on");
  });

  // The test host stands for a Bun or a racku replaced under the running rack, whose children
  // are of another build than the rack's from then on.
  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/guides/running.md#the-processes-of-chassis-devices
  // @decision .agents/decisions/261211_025602-chassis-details.md#the-childs-build
  test("once a running rack's children are of another build, a restart of a chassis device fails naming both builds, a crash leaves its slot faulted at the crash limit, and the instances that run, and sled devices, serve on", async () => {
    const { running } = await startRack(
      {
        slots: {
          1: slot("./devices/probe.ts"),
          3: slot(NATIVE, { name: "nat", form: "chassis" }),
          5: slot(NATIVE, { name: "other", form: "chassis" }),
        },
      },
      { faultInjection: true },
    );
    setSeams({ command: testHost("other-build") });
    const other = `is of build racku@0.0.0/protocol@0/bun@other, not the rack's ${bunBuild()}`;
    // The restart reads the firmware's FRU data in a child of its own first.
    const restart = await errorOf(running.restart("nat"));
    expect(restart.code).toBe("RACK_SWAP_REJECTED");
    expect(restart.message).toMatch(new RegExp(`: instance process \\d+ ${RegExp.escape(other)}$`));
    expect(await running.call("nat.native", "echo", "on")).toBe("on");
    await running.injectFault("nat", "crash");
    await waitFor(() => running.status()[1]?.state === "faulted", 15_000);
    expect(running.status()[1]).toMatchObject({ crashes: 4, form: "chassis" });
    expect(running.status()[1]?.error?.message).toEndWith(other);
    expect(await running.call("other.native", "echo", "on")).toBe("on");
    await running.restart("probe");
    expect(await running.call("probe.probe", "echo", "on")).toBe("on");
  }, 30_000);
});

describe("what the bridge checks of its host", () => {
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261211_025602-chassis-details.md#what-the-relays-check
  // @decision .agents/decisions/261216_002012-chassis-test-faults.md#decision
  test("a control message of the bridge's own kind from the child is dropped with the bridge's warning, once, and the rack acts on none", async () => {
    setSeams({ command: testHost("forge") });
    const { running, rec } = await startRack({
      slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }) },
    });
    expect(await running.call("nat.native", "echo", "serves")).toBe("serves");
    const pid = running.status()[0]?.pid;
    expect(pid).toBe((await whoami(running, "nat")).pid);
    expect(pid).not.toBe(1);
    expect(running.status()[0]).toMatchObject({ state: "online", crashes: 0 });
    expect(entries(rec, /control port/)).toEqual([
      {
        time: expect.any(Number),
        level: "warn",
        device: "nat",
        message: "dropped a message on the device's control port that its Worker host doesn't send",
        data: { relay: "bridge" },
      },
    ]);
  });

  // The counterpart of "a sled device that posts the notices of a chassis bridge on its control
  // port is dropped as foreign, with one warning, and gets no process id, and nothing ends" of
  // test/control-channel.test.ts: a chassis slot reports its form and its child's process id, and
  // the log tells the child's start, whatever the device's code posts.
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261211_025602-chassis-details.md#what-the-relays-check
  // @decision .agents/decisions/261222_235446-chassis-passes-in-jobs-of-their-own.md#a-test-whose-title-names-a-form-states-it
  test("a chassis device whose code posts the notices of its bridge on its control port has them dropped, with one warning, keeps its child's process id, and nothing ends", async () => {
    const { running, rec } = await startRack({
      slots: { 1: slot("./devices/forger.ts", { form: "chassis" }) },
    });
    const pid = running.status()[0]?.pid as number;
    const notices = [
      { op: "chassis", kind: "spawned", pid: 1 },
      { op: "chassis", kind: "exited", detail: "forged", code: 0, signal: null, group: "killed" },
      { op: "chassis", kind: "ended" },
    ];
    for (const notice of notices) {
      expect(await running.call("forger.forger", "post", notice)).toBeNull();
    }
    await waitFor(() => entries(rec, /^dropped a message/).length > 0);
    await Bun.sleep(50);
    expect(
      entries(rec, /^dropped a message/).map(({ level, device, message, data }) => ({
        level,
        device,
        message,
        data,
      })),
    ).toEqual([
      {
        level: "warn",
        device: "forger",
        message: "dropped a message on the device's control port that its Worker host doesn't send",
        data: { relay: "bridge" },
      },
    ]);
    expect(running.status()[0]).toMatchObject({
      state: "online",
      crashes: 0,
      form: "chassis",
      pid,
    });
    expect(entries(rec, /^process \d+ /).map((entry) => entry.message)).toEqual([
      `process ${pid} started`,
    ]);
    expect(await running.call("forger.forger", "url", undefined)).toBeNull();
  });

  // @doc docs/reference/errors.md#codes
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261211_025602-chassis-details.md#what-the-relays-check
  // @decision .agents/decisions/261211_025602-chassis-details.md#crash-details
  test("an envelope that fails the bridge's check crashes only its instance, which resets", async () => {
    setSeams({ command: testHost("malformed") });
    const { running, rec } = await startRack({
      slots: {
        1: slot("./devices/probe.ts"),
        3: slot(NATIVE, { name: "nat", form: "chassis" }),
      },
    });
    const pid = running.status()[1]?.pid as number;
    expect(await codeOf(running.call("nat.native", "echo", "malformed"))).toBe("RACK_DEVICE_FAULT");
    await waitFor(() => rec.events.filter(poweredOn).length === 1);
    expect(entries(rec, /^nat crashed: /).map((e) => e.message)).toEqual([
      `nat crashed: process ${pid} failed: its host sent a malformed message`,
    ]);
    expect(await running.call("nat.native", "echo", "again")).toBe("again");
    expect(await running.call("probe.probe", "echo", "on")).toBe("on");
  });
});

describe("a frame that the bridge can't take", () => {
  // Under rack start: the test runner of Bun, up to 1.5.0, calls no
  // process.on("uncaughtException") of a Worker of its own process, the fifth Bun bug under watch,
  // so a rack that a test starts in its process can't show the bridge's catch, as the bench's test
  // of such a frame holds; this test holds the side of rack start, and stays there once a release
  // of Bun fixes the bug. Device code can write to its child's channel on Linux and macOS; on
  // Windows, such a write blocks, as the probes of the processes decision found.
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261210_082430-chassis-form.md#ending-and-crashes
  // @decision .agents/decisions/261210_082430-chassis-form.md#tests
  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#a-message-that-its-receiver-cant-take
  // @decision .agents/decisions/261216_032223-watching-a-fifth-bun-bug.md#what-racku-does
  test.skipIf(WINDOWS).each([
    ["a corrupt frame", "corrupt"],
    ["a frame that declares a string of 2^30 - 1 characters", "string"],
  ] as const)(
    "under rack start, %s that code in a chassis device's process writes to its channel crashes only its instance, whose detail names the bridge's failure, and the rack, which serves on, stops in order with exit code 0",
    async (_label, kind) => {
      const app = await tempApp(
        ["connectors.ts", "chassis/native.ts", "chassis/guard.ts", "devices/probe.ts"],
        FIXTURES,
      );
      try {
        const frameOnce = { path: join(app.dir, "framed"), kind };
        await app.write(
          "rack.ts",
          `import { rack, slot } from "racku";

export default rack("frames", {
  slots: {
    1: slot("./devices/probe.ts"),
    3: slot("./chassis/native.ts", {
      name: "nat",
      form: "chassis",
      config: { frameOnce: ${JSON.stringify(frameOnce)} },
    }),
  },
});
`,
        );
        const cli = new Cli(["start"], app.dir);
        try {
          await cli.waitFor(/nat crashed: /);
          await cli.waitFor(/nat powered on[^\n]*\n[\s\S]*nat powered on/);
          // The log's line ends with the crash's data, the firmware's hash.
          expect(cli.output.match(/ crashed: [^{\n]*/g)).toEqual([
            " crashed: bridge failed: TypeError: Unable to deserialize data. ",
          ]);
          const status = new Cli(["ctl", "status"], app.dir);
          expect(await status.exited()).toBe(0);
          expect(
            (JSON.parse(status.output) as { name: string; state: string; crashes: number }[]).map(
              (slot) => [slot.name, slot.state, slot.crashes],
            ),
          ).toEqual([
            ["probe", "online", 0],
            ["nat", "online", 1],
          ]);
          const stop = new Cli(["ctl", "stop"], app.dir);
          expect(await stop.exited()).toBe(0);
          expect(await cli.exited()).toBe(0);
          expect(cli.output).toContain("rack frames stopped");
        } finally {
          await cli.stop();
        }
      } finally {
        await app.remove();
      }
    },
    30_000,
  );
});

describe("what the relays check", () => {
  /** A rack of two takers, `low` the provider of `high`, each in the form that a test names. */
  const takers = (low: "sled" | "chassis", high: "sled" | "chassis") => ({
    slots: {
      1: slot("./devices/taker.ts", { name: "low", form: low }),
      2: slot("./devices/taker.ts", { name: "high", form: high, config: { need: true } }),
    },
  });

  /** Posts messages on the end of `device` that `on` names, as its code that took the end. */
  const post = (running: RackHandle, device: string, on: "data" | "link", messages: unknown[]) =>
    running.call(`${device}.taker`, "post", { on, messages });

  /** The rack's warnings and errors that a message was dropped, as the logger got them. */
  const drops = (rec: Recorder) =>
    rec.logs
      .filter((entry) => entry.message.startsWith("dropped"))
      .map(({ level, device, message, data }) => ({ level, device, message, data }));

  /** Waits for `count` drops, then for a moment, in which no other may come. */
  async function settled(rec: Recorder, count: number): Promise<void> {
    await waitFor(() => drops(rec).length >= count);
    await Bun.sleep(100);
  }

  const health = (running: RackHandle) => running.status().map((s) => [s.name, s.state, s.crashes]);
  const SERVING = [
    ["low", "online", 0],
    ["high", "online", 0],
  ];

  // Messages that no consumer's host sends its provider, and no provider's its consumer. Each
  // can cross a process, so the relays pass them unread, and their receivers check them.
  const TO_PROVIDER = [null, "call", [{ t: "call" }], { t: "call", id: -1, member: "echo" }];
  const TO_CONSUMER = [null, "result", { t: "result", id: 1, ok: false, error: null }];

  // @doc docs/reference/limits.md#dropped-messages
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261211_025602-chassis-details.md#what-the-relays-check
  test.each([
    ["a chassis provider", "chassis", "sled"],
    ["a chassis consumer", "sled", "chassis"],
  ] as const)(
    "malformed messages on a link through %s's bridge and host, each way, are dropped by their receivers with their warnings, as for sled, and both devices serve on",
    async (_label, low, high) => {
      const { running, rec } = await startRack(takers(low, high));
      expect(await running.call("high.taker", "peer", "before")).toBe("before");
      await post(running, "high", "link", TO_PROVIDER);
      await post(running, "low", "link", TO_CONSUMER);
      await settled(rec, 2);
      expect(await running.call("high.taker", "peer", "after")).toBe("after");
      expect(drops(rec)).toEqual([
        {
          level: "warn",
          device: "low",
          message: "dropped a malformed message from high",
          data: { from: "high" },
        },
        {
          level: "warn",
          device: "high",
          message: "dropped a malformed message from low",
          data: { from: "low" },
        },
      ]);
      expect(health(running)).toEqual(SERVING);
    },
  );

  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261211_025602-chassis-details.md#what-the-relays-check
  test("malformed messages that a chassis device sends on its data channel are dropped by the rack's main thread with its warning, as for sled, and the device serves on", async () => {
    const { running, rec } = await startRack({
      slots: { 1: slot("./devices/taker.ts", { form: "chassis" }) },
    });
    await post(running, "taker", "data", [null, "result", { t: "result", id: "1", ok: true }]);
    await settled(rec, 1);
    expect(await running.call("taker.taker", "echo", "served")).toBe("served");
    expect(drops(rec)).toEqual([
      {
        level: "warn",
        device: "taker",
        message: "dropped a malformed message that the device sent on its data channel",
        data: undefined,
      },
    ]);
    expect(running.status()[0]).toMatchObject({ state: "online", crashes: 0 });
  });

  // Only a defect of racku's makes the rack send one; the test sends it through the instance.
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261211_025602-chassis-details.md#what-the-relays-check
  test("a malformed message that the rack sends on a chassis device's data channel passes its bridge, and the device's Worker host drops it with its error, as for sled", async () => {
    const { instance, logs } = await chassisTaker();
    try {
      instance.post(null as unknown as DataToWorker);
      instance.post({ t: "result", id: 1, ok: true } as unknown as DataToWorker);
      await waitFor(() => logs.some((notice) => notice.message.startsWith("dropped")));
      await Bun.sleep(100);
      expect(logs.filter((notice) => notice.message.startsWith("dropped"))).toEqual([
        {
          op: "log",
          level: "error",
          message: "dropped a malformed message that the rack sent on the device's data channel",
        },
      ]);
      expect(instance.dead).toBe(false);
    } finally {
      await instance.end(5_000);
    }
  });

  // A message that holds a value that can't cross, and whose fields that a relay reads to refuse
  // it fail, is dropped by the relay that would send it, with a warning of its own.
  // @doc docs/reference/limits.md#dropped-messages
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261211_025602-chassis-details.md#the-log
  test("a chassis provider's bridge drops such a message from its consumer, and its host one that its device sends, each with the relay's warning, once for the link", async () => {
    const { running, rec } = await startRack(takers("chassis", "sled"));
    // The consumer's call: a SharedArrayBuffer crosses into the sled taker's thread as it is.
    const call = { t: "call", id: -1, member: "echo", input: new SharedArrayBuffer(8) };
    await post(running, "high", "link", [call, call]);
    const result = { t: "result", id: -1, ok: true, value: "<shared>" };
    await post(running, "low", "link", [result, result]);
    await settled(rec, 2);
    expect(drops(rec)).toEqual([
      {
        level: "warn",
        device: "low",
        message: "dropped a malformed message from high",
        data: { from: "high", relay: "bridge" },
      },
      {
        level: "warn",
        device: "low",
        message: "dropped a malformed message that the device sent to high",
        data: { to: "high", relay: "host" },
      },
    ]);
    expect(await running.call("high.taker", "peer", "after")).toBe("after");
    expect(health(running)).toEqual(SERVING);
  });

  // @doc docs/reference/limits.md#dropped-messages
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261211_025602-chassis-details.md#the-log
  test("a chassis consumer's bridge drops such a message from its provider, and its host one that its device sends on a link or on its data channel, each with the relay's warning, once", async () => {
    const { running, rec } = await startRack(takers("sled", "chassis"));
    const result = { t: "result", id: -1, ok: true, value: new SharedArrayBuffer(8) };
    await post(running, "low", "link", [result, result]);
    const call = { t: "call", id: -1, member: "echo", input: "<shared>" };
    await post(running, "high", "link", [call, call]);
    const data = { t: "result", id: -1, ok: true, value: "<shared>" };
    await post(running, "high", "data", [data, data]);
    await settled(rec, 3);
    expect(drops(rec)).toEqual([
      {
        level: "warn",
        device: "high",
        message: "dropped a malformed message from low",
        data: { from: "low", relay: "bridge" },
      },
      {
        level: "warn",
        device: "high",
        message: "dropped a malformed message that the device sent to low",
        data: { to: "low", relay: "host" },
      },
      {
        level: "warn",
        device: "high",
        message: "dropped a malformed message that the device sent on its data channel",
        data: { relay: "host" },
      },
    ]);
    expect(await running.call("high.taker", "peer", "after")).toBe("after");
    expect(health(running)).toEqual(SERVING);
  });

  // Only a defect of racku's makes the rack send one; the test sends it through the instance.
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261211_025602-chassis-details.md#the-log
  test("a chassis device's bridge drops such a message that the rack sends on its data channel, with its error, once", async () => {
    const { instance, logs } = await chassisTaker();
    try {
      const call = {
        t: "call",
        id: -1,
        port: "taker",
        member: "echo",
        input: new SharedArrayBuffer(8),
        deadline: Date.now() + 5_000,
        idle: 5_000,
        caller: "rack",
      };
      instance.post(call as unknown as DataToWorker);
      instance.post(call as unknown as DataToWorker);
      await waitFor(() => logs.some((notice) => notice.message.startsWith("dropped")));
      await Bun.sleep(100);
      expect(logs.filter((notice) => notice.message.startsWith("dropped"))).toEqual([
        {
          op: "log",
          level: "error",
          message: "dropped a malformed message that the rack sent on the device's data channel",
          data: JSON.stringify({ relay: "bridge" }),
        },
      ]);
      expect(instance.dead).toBe(false);
    } finally {
      await instance.end(5_000);
    }
  });

  // No Instance sends one; the test hands the bridge a control port of its own, as the main
  // thread does, to send what only a defect of racku's would.
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261211_025602-chassis-details.md#what-the-relays-check
  test("a chassis device's bridge drops a message on the control port that it can't act on, which only a defect of racku's sends, with its error, once", async () => {
    const worker = new Worker(bridgeUrl());
    const control = new MessageChannel();
    const notices: Record<string, unknown>[] = [];
    control.port1.addEventListener("message", (event) => {
      notices.push((event as MessageEvent<Record<string, unknown>>).data);
    });
    control.port1.start();
    worker.postMessage({ op: "control", port: control.port2, chassis: chassisStart() }, [
      control.port2,
    ]);
    try {
      await waitFor(() => notices.some((notice) => notice.kind === "spawned"));
      control.port1.postMessage(null);
      control.port1.postMessage({ op: "answer", id: 1, ok: true, value: new SharedArrayBuffer(8) });
      await waitFor(() => notices.some((notice) => notice.op === "log"));
      await Bun.sleep(100);
      expect(notices.filter((notice) => notice.op === "log")).toEqual([
        {
          op: "log",
          level: "error",
          message: "dropped a malformed message that the rack sent on the device's control port",
          data: JSON.stringify({ relay: "bridge" }),
        },
      ]);
    } finally {
      control.port1.postMessage({ op: "end" });
      await waitFor(() => notices.some((notice) => notice.kind === "ended"));
      worker.terminate();
      control.port1.close();
    }
  });

  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
  test.each([
    ["a consumer's bridge", "sled", "chassis"],
    ["a provider's host", "chassis", "sled"],
  ] as const)(
    "a taken whose count isn't valid, through %s that dropped an event, reaches the provider's host, which drops it with its warning",
    async (_label, low, high) => {
      const { running, rec } = await startRack(takers(low, high));
      // The provider's own code posts the event; a sled taker takes the buffer as it is.
      const payload = low === "sled" ? new SharedArrayBuffer(8) : "<shared>";
      await post(running, "low", "link", [{ t: "event", event: "e", payload }]);
      await waitFor(() => drops(rec).length === 1);
      await post(running, "high", "link", [{ t: "taken", count: low === "sled" ? "many" : -1 }]);
      await settled(rec, 2);
      const relay = low === "sled" ? "dropped event e from low" : "dropped event e to high";
      expect(drops(rec).map(({ device, message }) => [device, message])).toEqual([
        [low === "sled" ? "high" : "low", `${relay}: it can't cross a process`],
        ["low", "dropped a malformed message from high"],
      ]);
      expect(drops(rec)[1]?.data).toEqual({ from: "high" });
      expect(health(running)).toEqual(SERVING);
    },
  );
});

describe("stuck instances", () => {
  /**
   * Runs `body` with racku's bridge in the fixture bridge, which holds back the end of its work
   * while a file exists, and the file, which it removes when `body` ends.
   */
  const holding = (body: (held: string) => Promise<void>) =>
    withBridge("RACKU_TEST_HOLD_ENDED", true, body);

  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/reference/errors.md#codes
  // @doc docs/reference/reports.md#status
  // @doc docs/reference/api.md#the-rack-handle
  // @doc docs/guides/faults.md#stuck-threads
  // @decision .agents/decisions/261211_025602-chassis-details.md#stuck-instances
  // @decision .agents/decisions/261210_142909-chassis-processes.md#what-ends-with-an-instance
  test("a crashed chassis instance whose end outlasts hookTimeout is stuck, with its process id, and its device starts again only once it ends", async () => {
    await holding(async (held) => {
      const { running, rec } = await startRack(
        { slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }) } },
        { faultInjection: true, hookTimeout: 1_000 },
      );
      const pid = running.status()[0]?.pid as number;
      const firmware = running.status()[0]?.firmware as string;
      await running.injectFault("nat", "crash");
      await waitFor(() => running.status()[0]?.state === "faulted");
      const status = running.status()[0];
      expect(status).toMatchObject({ form: "chassis", stuck: [{ firmware, pid, listeners: [] }] });
      expect(status?.stuck[0]?.since).toBeGreaterThan(0);
      expect(status !== undefined && "pid" in status).toBe(false);
      const stuck = `nat: process ${pid} of firmware ${firmware}, or a process of its group, did not end within 1000 ms of the end of its instance; it is stuck`;
      expect(entries(rec, /it is stuck/)).toEqual([
        {
          time: expect.any(Number),
          level: "error",
          message: `${stuck}. No other instance of nat starts until it ends; ending the process by its id, or a restart of the rack, ends it.`,
          data: { pid },
        },
      ]);
      const since = new Date(status?.stuck[0]?.since as number).toISOString();
      const blocked = `nat: process ${pid} of firmware ${firmware} has been stuck since ${since}; nothing of it starts until that process and its group end, or the rack restarts`;
      expect(entries(rec, /faulted instead of resetting/).map((e) => e.message)).toEqual([
        `nat faulted instead of resetting: ${blocked}`,
      ]);
      expect(status?.error).toMatchObject({ code: "RACK_DEVICE_FAULT", message: blocked });
      const refused = await errorOf(running.swap("nat"));
      expect([refused.code, refused.message]).toEqual(["RACK_SWAP_REJECTED", blocked]);

      await rm(held);
      await waitFor(() => running.status()[0]?.stuck.length === 0);
      // The swap's inspection of the firmware ran in a child too, which the fixture held as well.
      expect(entries(rec, /^nat: the stuck process/)).toEqual([
        {
          time: expect.any(Number),
          level: "info",
          message: `nat: the stuck process of firmware ${firmware} ended`,
          data: { pid, stuckMs: expect.any(Number) },
        },
      ]);
      await running.swap("nat");
      expect(running.status()[0]).toMatchObject({ state: "online", form: "chassis" });
      expect(running.status()[0]?.pid).not.toBe(pid);
    });
  });

  // @decision .agents/decisions/261211_025602-chassis-details.md#stuck-instances
  // @decision .agents/decisions/261117_062959-watchdog.md#biting
  test("a chassis instance whose end outlasts hookTimeout after a bite faults its slot, naming its process", async () => {
    await holding(async (held) => {
      const { running, rec } = await startRack(
        { slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }) } },
        { faultInjection: true, hookTimeout: 1_000, watchdog: 1_000 },
      );
      const pid = running.status()[0]?.pid as number;
      await running.injectFault("nat", "hang");
      await waitFor(() => running.status()[0]?.state === "faulted", 10_000);
      expect(entries(rec, /^nat faulted: /)).toEqual([
        {
          time: expect.any(Number),
          level: "error",
          message:
            "nat faulted: its process did not end within 1000 ms of the watchdog, so it is stuck. A swap or a restart brings the device back once the process and its group end.",
          data: { pid },
        },
      ]);
      expect(running.status()[0]?.stuck).toEqual([
        expect.objectContaining({ pid, firmware: expect.any(String) }),
      ]);
      await rm(held);
      await waitFor(() => running.status()[0]?.stuck.length === 0);
    });
  }, 20_000);

  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/reference/errors.md#codes
  // @doc docs/guides/faults.md#stuck-threads
  // @decision .agents/decisions/261211_025602-chassis-details.md#stuck-instances
  // @decision .agents/decisions/261117_185131-ending-instances.md#stuck-threads
  test("a cold restart whose old chassis instance doesn't end within hookTimeout fails with RACK_DEVICE_FAULT, naming its process, faults the slot, and the device starts again once it ends", async () => {
    await holding(async (held) => {
      const { running, rec } = await startRack(
        { slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }) } },
        { hookTimeout: 1_000 },
      );
      // Only the instance that runs holds back its end; the restart's inspection and its new
      // instance don't.
      delete process.env.RACKU_TEST_HOLD_ENDED;
      const pid = running.status()[0]?.pid as number;
      const firmware = running.status()[0]?.firmware as string;
      const error = await errorOf(running.restart("nat"));
      expect([error.code, error.message]).toEqual([
        "RACK_DEVICE_FAULT",
        "nat: the old instance's process did not end within 1000 ms; it is stuck",
      ]);
      const status = running.status()[0];
      expect(status).toMatchObject({
        state: "faulted",
        firmware: null,
        form: "chassis",
        stuck: [{ firmware, pid, listeners: [] }],
        error: { code: "RACK_DEVICE_FAULT" },
      });
      expect(entries(rec, /its group, did not end within/).map((entry) => entry.data)).toEqual([
        { pid },
      ]);
      await rm(held);
      await waitFor(() => running.status()[0]?.stuck.length === 0);
      await running.restart("nat");
      expect(running.status()[0]).toMatchObject({ state: "online", form: "chassis" });
      expect(await running.call("nat.native", "echo", "again")).toBe("again");
    });
  });

  // @decision .agents/decisions/261210_142909-chassis-processes.md#what-ends-with-an-instance
  // @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#passive-fallback
  test("devices that fall back together after a crash of a chassis one start only once no process of its group runs any more", async () => {
    const apps: TempApp[] = [];
    await withBridge("RACKU_TEST_HOLD_ENDED", false, async (held) => {
      const created = await partsApp(apps, {
        "devices/p.ts": part("p", { gives: "D" }),
        "devices/x.ts": part("x", { needs: ["D"] }),
      });
      const chassis = slot("./devices/p.ts", { form: "chassis" });
      const { running } = await startRack(
        { slots: { 1: chassis, 2: slot("./devices/x.ts", { form: "sled" }) } },
        { baseDir: created.dir },
      );
      const { state, crash, reaches } = parts(created, running);
      await created.write("devices/p.ts", part("p", { v: 2, gives: "D2" }));
      await created.write("devices/x.ts", part("x", { v: 2, needs: ["D2"] }));
      expect(steps(await running.reload())).toEqual(["p cold", "x cold"]);
      await Bun.write(held, "held");
      await crash("p");
      await waitFor(() => state("p") === "swapping");
      // For longer than the devices take to start.
      await Bun.sleep(500);
      expect([state("p"), state("x")]).toEqual(["swapping", "swapping"]);
      await rm(held);
      await waitFor(() => state("p") === "degraded" && state("x") === "online");
      expect(await reaches("x")).toEqual({ d: "p1" });
    }).finally(() => Promise.all(apps.map((app) => app.remove())));
  });

  test("a chassis device whose process is stuck as a manifest leaves it out goes above the others until the process ends, and a later reload unplugs it", async () => {
    await holding(async (held) => {
      const other = slot(NATIVE, { name: "other", form: "sled" });
      const { running } = await startRack(
        { slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }), 2: other } },
        { hookTimeout: 1_000 },
      );
      const sit = () => running.status().map(({ u, name, state }) => `U${u} ${name} ${state}`);
      const without = rack("test", { slots: { 1: other } });
      const [stays, ...others] = await running.reload(without);
      expect([others, stays?.device, stays?.mode, stays?.error?.code]).toEqual([
        [],
        "nat",
        "unplug",
        "RACK_DEVICE_FAULT",
      ]);
      expect(sit()).toEqual(["U1 other online", "U2 nat faulted"]);
      await rm(held);
      await waitFor(() => running.status().every(({ stuck }) => stuck.length === 0));
      expect((await running.reload(without)).map(({ error }) => error)).toEqual([undefined]);
      expect(sit()).toEqual(["U1 other online"]);
    });
  });

  // While the bridge's Worker runs, only it ends the child, so that one thread kills a group, once.
  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/reference/reports.md#status
  // @decision .agents/decisions/261211_025602-chassis-details.md#a-bridge-that-doesnt-end-or-ends-too-soon
  // @decision .agents/decisions/261211_025602-chassis-details.md#stuck-instances
  test("a bridge that hasn't acted on the end of its instance within hookTimeout leaves the instance stuck, the rack kills nothing while the bridge runs, so its child runs on, and the device starts again once the bridge ends", async () => {
    await withBridge("RACKU_TEST_HOLD_END", true, async (held) => {
      const { running, rec } = await startRack(
        { slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }) } },
        { hookTimeout: 1_000 },
      );
      delete process.env.RACKU_TEST_HOLD_END;
      const pid = running.status()[0]?.pid as number;
      const firmware = running.status()[0]?.firmware as string;
      // The swap installs its new instance, and the old one's end waits for its bridge.
      await running.swap("nat");
      const status = running.status()[0];
      expect(status).toMatchObject({ state: "online", stuck: [{ firmware, pid }] });
      expect(status?.pid).not.toBe(pid);
      expect(entries(rec, /its group, did not end within/).map((entry) => entry.data)).toEqual([
        { pid },
      ]);
      await Bun.sleep(500);
      expect(exists(pid)).toBe(true);
      if (!WINDOWS) expect(await stateOf(pid)).not.toBe("Z");
      const since = new Date(status?.stuck[0]?.since as number).toISOString();
      const refused = await errorOf(running.restart("nat"));
      expect([refused.code, refused.message]).toEqual([
        "RACK_SWAP_REJECTED",
        `nat: process ${pid} of firmware ${firmware} has been stuck since ${since}; nothing of it starts until that process and its group end, or the rack restarts`,
      ]);
      await rm(held);
      await waitFor(() => running.status()[0]?.stuck.length === 0);
      await waitFor(() => !exists(pid));
      expect(entries(rec, /^nat: the stuck process/)).toEqual([
        {
          time: expect.any(Number),
          level: "info",
          message: `nat: the stuck process of firmware ${firmware} ended`,
          data: { pid, stuckMs: expect.any(Number) },
        },
      ]);
      await running.restart("nat");
      expect(running.status()[0]).toMatchObject({ state: "online", stuck: [] });
    });
  });
});

describe("a bridge that ends too soon", () => {
  const TOO_SOON = /^process \d+: its bridge ended /;
  const NAT = { slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }) } };

  // A host that can't run when its channel closes, a stopped one or one that ignores the close,
  // outlives the bridge's Worker until the rack's main thread kills its group.
  // @doc docs/reference/reports.md#the-log
  // @doc docs/reference/limits.md#chassis-devices
  // @decision .agents/decisions/261210_142909-chassis-processes.md#when-a-bridge-ends-without-ending-its-child
  // @decision .agents/decisions/261210_142909-chassis-processes.md#tests
  // @decision .agents/decisions/261211_025602-chassis-details.md#a-bridge-that-doesnt-end-or-ends-too-soon
  // @decision .agents/decisions/261211_025602-chassis-details.md#crash-details
  test.skipIf(WINDOWS).each([
    ["ignores its channel's close", "ignore-close"],
    ["is stopped", "stopped"],
  ] as const)(
    "on Linux and macOS, once a chassis bridge's Worker ends before it reported its child's exit, while the child's host %s, the rack kills the child's group and warns, the child stays a zombie, and the device starts again",
    async (_label, host) => {
      await withBridge("RACKU_TEST_BRIDGE_EXIT", false, async (trigger) => {
        if (host === "ignore-close") setSeams({ command: testHost("ignore-close") });
        const { running, rec } = await startRack(NAT, { hookTimeout: 5_000, watchdog: 0 });
        const pid = running.status()[0]?.pid as number;
        const started = (await running.call("nat.native", "spawn", undefined)) as number;
        const left: Owned = new Map([
          [pid, childCommand()],
          [started, NON_BUN],
        ]);
        try {
          if (host === "stopped") process.kill(pid, "SIGSTOP");
          await Bun.write(trigger, "");
          await waitFor(() => rec.events.filter(poweredOn).length === 1, 10_000);
          expect(entries(rec, TOO_SOON)).toEqual([
            {
              time: expect.any(Number),
              level: "warn",
              device: "nat",
              message: `process ${pid}: its bridge ended before it reported the process's exit, so the rack killed the process's group, and waits for the group to end`,
              data: { pid },
            },
          ]);
          expect(entries(rec, /^nat crashed: /).map((entry) => entry.message)).toEqual([
            "nat crashed: bridge exited with code 7",
          ]);
          expect(running.status()[0]).toMatchObject({ state: "online", crashes: 1, stuck: [] });
          expect(running.status()[0]?.pid).not.toBe(pid);
          // No thread of the rack reaps a child whose bridge's Worker has ended.
          expect(await stateOf(pid)).toBe("Z");
          await waitFor(async () => [undefined, "Z"].includes(await stateOf(started)));
          left.delete(started);
          expect(await running.call("nat.native", "echo", "again")).toBe("again");
        } finally {
          endOwned(left);
        }
      });
    },
    15_000,
  );

  // The bridge kills the group as it sees the child's exit, and reports the exit after; a process
  // that such a kill doesn't end at once, which the fixture bridge stands for, runs on.
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261211_025602-chassis-details.md#a-bridge-that-doesnt-end-or-ends-too-soon
  // @decision .agents/decisions/261216_002012-chassis-test-faults.md#decision
  test.skipIf(WINDOWS)(
    "on Linux and macOS, once a chassis bridge's Worker ends after it reported its child's exit, before a process of the child's group ended, the rack kills nothing and warns, and the device starts again only once the group has ended",
    async () => {
      await withBridge("RACKU_TEST_BRIDGE_EXIT_REPORTED", false, async (trigger) => {
        const { running, rec } = await startRack(NAT, { hookTimeout: 10_000, watchdog: 0 });
        const pid = running.status()[0]?.pid as number;
        const started = (await running.call("nat.native", "spawn", undefined)) as number;
        const left: Owned = new Map([[started, NON_BUN]]);
        try {
          await Bun.write(trigger, "");
          await waitFor(() => entries(rec, TOO_SOON).length === 1, 10_000);
          expect(entries(rec, TOO_SOON)).toEqual([
            {
              time: expect.any(Number),
              level: "warn",
              device: "nat",
              message: `process ${pid}: its bridge ended after it killed the process's group, before the group ended; the rack waits for the group to end`,
              data: { pid },
            },
          ]);
          expect(entries(rec, /^nat crashed: /).map((entry) => entry.message)).toEqual([
            `nat crashed: process ${pid} ended by SIGKILL`,
          ]);
          // The rack killed nothing: the process of the group runs on, and the device waits.
          await Bun.sleep(300);
          expect([undefined, "Z"]).not.toContain(await stateOf(started));
          expect(rec.events.filter(poweredOn)).toEqual([]);
          expect(running.status()[0]?.state).toBe("resetting");
          const ended = Date.now();
          process.kill(started, "SIGKILL");
          left.delete(started);
          await waitFor(() => rec.events.filter(poweredOn).length === 1, 10_000);
          const restarted = entries(rec, /^process \d+ started$/).at(-1);
          expect(restarted?.time).toBeGreaterThanOrEqual(ended);
          expect(running.status()[0]).toMatchObject({ state: "online", crashes: 1, stuck: [] });
          expect(await running.call("nat.native", "echo", "again")).toBe("again");
        } finally {
          endOwned(left);
        }
      });
    },
    20_000,
  );

  // The rack acts only on an id that names a child's group, never on its own process or group.
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261211_025602-chassis-details.md#a-bridge-that-doesnt-end-or-ends-too-soon
  // @decision .agents/decisions/261211_025602-chassis-details.md#seams-for-tests
  test.skipIf(WINDOWS)(
    "on Linux and macOS, the rack ends nothing and waits for nothing for a bridge that ended too soon whose child's id it takes for its own, and warns",
    async () => {
      await withBridge("RACKU_TEST_BRIDGE_EXIT", false, async (trigger) => {
        setSeams({ command: testHost("ignore-close") });
        const { running, rec } = await startRack(NAT, { hookTimeout: 5_000, watchdog: 0 });
        const pid = running.status()[0]?.pid as number;
        const left: Owned = new Map([[pid, childCommand()]]);
        try {
          setSeams({ processId: pid });
          await Bun.write(trigger, "");
          await waitFor(() => rec.events.filter(poweredOn).length === 1, 10_000);
          expect(entries(rec, TOO_SOON)).toEqual([
            {
              time: expect.any(Number),
              level: "warn",
              device: "nat",
              message: `process ${pid}: its bridge ended too soon, and the rack ends nothing and waits for nothing, since the id may name its own process or process group`,
              data: { pid },
            },
          ]);
          // The child runs on, as its host ignores its channel's close: nothing killed it.
          expect([undefined, "Z"]).not.toContain(await stateOf(pid));
          expect(running.status()[0]).toMatchObject({ state: "online", crashes: 1 });
        } finally {
          endOwned(left);
        }
      });
    },
    15_000,
  );

  // @doc docs/reference/reports.md#the-log
  // @doc docs/reference/limits.md#chassis-devices
  // @decision .agents/decisions/261211_025602-chassis-details.md#a-bridge-that-doesnt-end-or-ends-too-soon
  // @decision .agents/decisions/261211_025602-chassis-details.md#crash-details
  test.skipIf(!WINDOWS).each([
    ["ends itself", "racku"],
    ["ignores its channel's close, still runs after that, and the test ends it", "ignore-close"],
  ] as const)(
    "on Windows, once a chassis bridge's Worker ends before it reported its child's exit, the rack ends nothing and warns, and the device starts again, while the child's host %s",
    async (_label, host) => {
      await withBridge("RACKU_TEST_BRIDGE_EXIT", false, async (trigger) => {
        if (host === "ignore-close") setSeams({ command: testHost("ignore-close") });
        const { running, rec } = await startRack(NAT, { hookTimeout: 5_000, watchdog: 0 });
        const pid = running.status()[0]?.pid as number;
        // Only by its command line: Windows can give the id of an ended child to another process.
        const left: Owned = new Map([[pid, childCommand()]]);
        try {
          await Bun.write(trigger, "");
          await waitFor(() => rec.events.filter(poweredOn).length === 1, 10_000);
          expect(entries(rec, TOO_SOON)).toEqual([
            {
              time: expect.any(Number),
              level: "warn",
              device: "nat",
              message: `process ${pid}: its bridge ended before it reported the process's exit; the process's host ends itself, and the job objects end the rest`,
              data: { pid },
            },
          ]);
          expect(entries(rec, /^nat crashed: /).map((entry) => entry.message)).toEqual([
            "nat crashed: bridge exited with code 7",
          ]);
          expect(running.status()[0]).toMatchObject({ state: "online", crashes: 1, stuck: [] });
          expect(running.status()[0]?.pid).not.toBe(pid);
          if (host === "ignore-close") {
            // Its host ignores its channel's close, so it still runs, and its id is its own.
            expect(exists(pid)).toBe(true);
            process.kill(pid);
          }
          await waitFor(() => !exists(pid));
          left.delete(pid);
          expect(await running.call("nat.native", "echo", "again")).toBe("again");
        } finally {
          endOwned(left);
        }
      });
    },
    15_000,
  );

  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261211_025602-chassis-details.md#a-bridge-that-doesnt-end-or-ends-too-soon
  test.skipIf(!WINDOWS)(
    "on Windows, a chassis bridge's Worker that ends after it reported its child's exit leaves no warning, and the device starts again",
    async () => {
      await withBridge("RACKU_TEST_BRIDGE_EXIT_REPORTED", false, async (trigger) => {
        const { running, rec } = await startRack(NAT, { hookTimeout: 5_000, watchdog: 0 });
        const pid = running.status()[0]?.pid as number;
        await Bun.write(trigger, "");
        await waitFor(() => rec.events.filter(poweredOn).length === 1, 10_000);
        expect(entries(rec, /^nat crashed: /).map((entry) => entry.message)).toEqual([
          expect.stringMatching(
            new RegExp(`^nat crashed: process ${pid} (exited with code|ended by) `),
          ),
        ]);
        expect(entries(rec, TOO_SOON)).toEqual([]);
        expect(running.status()[0]).toMatchObject({ state: "online", crashes: 1, stuck: [] });
        expect(await running.call("nat.native", "echo", "again")).toBe("again");
      });
    },
    15_000,
  );

  // The details decision takes it that nothing in the rack's process holds a Windows child's
  // process once the bridge's Worker that started it has ended, so that Windows can give the
  // child's id to another process, which an end or a wait by that id would then reach; no probe had
  // measured it. This answers it in the Windows job of check.yml: Windows keeps an exited process,
  // and its id, while any handle to it is open, so OpenProcess finds the exited child only while
  // something holds it. If something does, a new decision restores the main thread's end of the
  // child, as the decision's record has it.
  // @decision .agents/decisions/261211_025602-chassis-details.md#a-bridge-that-doesnt-end-or-ends-too-soon
  // @decision .agents/decisions/261211_025602-chassis-details.md#decision-process
  test.skipIf(!WINDOWS)(
    "on Windows, nothing in the rack's process holds a chassis child's process once its bridge's Worker has ended before it saw the child's exit",
    async () => {
      await withBridge("RACKU_TEST_BRIDGE_EXIT", false, async (trigger) => {
        const { running, rec } = await startRack(NAT, { hookTimeout: 5_000, watchdog: 0 });
        const pid = running.status()[0]?.pid as number;
        const triggered = Date.now();
        await Bun.write(trigger, "");
        await waitFor(() => rec.events.filter(poweredOn).length === 1, 10_000);
        const seen = await released(pid, triggered);
        if (seen === "the child, running") process.kill(pid);
        expect(["no process", "another process"]).toContain(seen);
      });
    },
    20_000,
  );
});

describe("log entries across a process", () => {
  /** A device's log entries whose message starts with `start`, as each receiver got them. */
  function logged(
    rec: Recorder,
    seen: RackEvent[],
    running: RackHandle,
    device: string,
    start: string,
  ) {
    const pick = (entry: { device?: string; message: string; data?: unknown; cut?: true }) =>
      entry.device === device && entry.message.startsWith(start);
    const shape = ({ message, data, cut }: { message: string; data?: unknown; cut?: true }) => ({
      message,
      data,
      cut,
    });
    return {
      logger: rec.logs.filter(pick).map(shape),
      listener: seen.flatMap((event) =>
        event.type === "log" && pick(event) ? [shape(event)] : [],
      ),
      feed: running
        .events()
        .flatMap((record) => (record.type === "log" && pick(record) ? [shape(record)] : [])),
    };
  }

  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261212_043208-chassis-log-data.md#tests
  // @decision .agents/decisions/261212_044259-log-entry-bounds.md#tests
  test("a chassis device's entries carry what a sled device's carry: its data as JSON writes it, and its message cut to 16,384 characters", async () => {
    const { running, rec } = await startRack({
      slots: {
        1: slot(NATIVE, { name: "nat", form: "chassis" }),
        3: slot(NATIVE, { name: "sledded" }),
      },
    });
    const seen: RackEvent[] = [];
    running.subscribe((event) => {
      seen.push(event);
    });
    for (const name of ["nat", "sledded"]) {
      await running.call(`${name}.native`, "logKinds", undefined);
      await running.call(`${name}.native`, "log", { length: 64 * 1024 * 1024, char: "a" });
      await running.call(`${name}.native`, "log", { length: 16_384, char: "b" });
    }
    await waitFor(() => logged(rec, seen, running, "nat", "b").logger.length === 1);
    const kinds = logged(rec, seen, running, "nat", "kind ");
    expect(kinds).toEqual(logged(rec, seen, running, "sledded", "kind "));
    expect(kinds.logger).toHaveLength(10);
    for (const receiver of [kinds.logger, kinds.listener, kinds.feed]) {
      expect(receiver.filter((entry) => entry.message.endsWith(" with x"))).toEqual(
        receiver
          .filter((entry) => entry.message.endsWith(" with x"))
          .map((entry) => ({ ...entry, data: { x: 1 }, cut: undefined })),
      );
      expect(receiver.filter((entry) => !entry.message.endsWith(" with x"))).toEqual(
        receiver
          .filter((entry) => !entry.message.endsWith(" with x"))
          .map((entry) => ({ ...entry, data: {}, cut: undefined })),
      );
    }
    const long = logged(rec, seen, running, "nat", "a").logger;
    expect(long.map((entry) => [entry.message.length, entry.message.at(-1)])).toEqual([
      [16_384, "…"],
    ]);
    expect(long).toEqual(logged(rec, seen, running, "sledded", "a").logger);
    const whole = logged(rec, seen, running, "nat", "b").logger;
    expect(whole).toEqual([{ message: "b".repeat(16_384), data: undefined, cut: undefined }]);
    expect(whole).toEqual(logged(rec, seen, running, "sledded", "b").logger);
  });

  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261212_044259-log-entry-bounds.md#the-chassis-form
  // @decision .agents/decisions/261212_043208-chassis-log-data.md#a-log-notice-that-cant-cross
  test("a log notice whose message has 16,385 characters is dropped by a chassis device's host, with its warning, once, as the main thread drops it for a sled device", async () => {
    const { running, rec } = await startRack({
      slots: {
        1: slot("./devices/forger.ts", { name: "cf", form: "chassis" }),
        3: slot("./devices/forger.ts", { name: "sf" }),
      },
    });
    const post = (device: string, message: string) =>
      running.call(`${device}.forger`, "post", { op: "log", level: "info", message });
    for (const device of ["cf", "sf"]) {
      await post(device, "x".repeat(16_384));
      await post(device, "y".repeat(16_385));
      await post(device, "y".repeat(16_385));
    }
    await waitFor(() => entries(rec, /^dropped a message on/).length === 2);
    expect(await running.call("cf.forger", "url", undefined)).toBeNull();
    const warning =
      "dropped a message on the device's control port that its Worker host doesn't send";
    expect(entries(rec, /^dropped a message/)).toEqual([
      {
        time: expect.any(Number),
        level: "warn",
        device: "cf",
        message: warning,
        data: { relay: "host" },
      },
      { time: expect.any(Number), level: "warn", device: "sf", message: warning },
    ]);
    expect(rec.logs.filter((entry) => entry.message.startsWith("y"))).toEqual([]);
    expect(rec.logs.filter((entry) => entry.message.startsWith("x")).map((e) => e.device)).toEqual([
      "cf",
      "sf",
    ]);
    expect(running.status().map((s) => [s.state, s.crashes])).toEqual([
      ["online", 0],
      ["online", 0],
    ]);
  });

  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261212_043208-chassis-log-data.md#tests
  test("a log notice whose data holds a SharedArrayBuffer is dropped by a chassis device's host, with its warning, once, as the main thread drops it for a sled device", async () => {
    const { running, rec } = await startRack({
      slots: {
        1: slot("./devices/forger.ts", { name: "cf", form: "chassis" }),
        3: slot("./devices/forger.ts", { name: "sf" }),
      },
    });
    for (const device of ["cf", "sf"]) {
      for (let n = 0; n < 2; n++) {
        await running.call(`${device}.forger`, "post", {
          op: "log",
          level: "info",
          message: "shared",
          data: "<shared>",
        });
      }
    }
    await waitFor(() => entries(rec, /^dropped a message on/).length === 2);
    expect(await running.call("cf.forger", "url", undefined)).toBeNull();
    const warning =
      "dropped a message on the device's control port that its Worker host doesn't send";
    expect(entries(rec, /^dropped a message/)).toEqual([
      {
        time: expect.any(Number),
        level: "warn",
        device: "cf",
        message: warning,
        data: { relay: "host" },
      },
      { time: expect.any(Number), level: "warn", device: "sf", message: warning },
    ]);
    expect(entries(rec, /^shared$/)).toEqual([]);
    expect(running.status().map((s) => [s.state, s.crashes])).toEqual([
      ["online", 0],
      ["online", 0],
    ]);
  });

  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261210_222556-worker-channels.md#the-control-channel
  test("what a chassis device posts on its Worker's own channel is dropped by its host, with the main thread's warning, once", async () => {
    const { running, rec } = await startRack({
      slots: {
        1: slot("./devices/poster.ts", { name: "cp", form: "chassis" }),
        3: slot("./devices/poster.ts", { name: "sp" }),
      },
    });
    for (const device of ["cp", "sp"]) {
      await running.call(`${device}.counter`, "inc", undefined);
      await running.call(`${device}.counter`, "slowInc", 0);
    }
    await waitFor(() => entries(rec, /^dropped a message that the device posted/).length === 2);
    expect(await running.call("cp.counter", "inc", undefined)).toBe(3);
    const warning = "dropped a message that the device posted on its Worker's channel";
    expect(entries(rec, /^dropped a message/)).toEqual([
      {
        time: expect.any(Number),
        level: "warn",
        device: "cp",
        message: warning,
        data: { relay: "host" },
      },
      { time: expect.any(Number), level: "warn", device: "sp", message: warning },
    ]);
  });

  // The host cuts its Worker's uncaught error before it reports the Worker's end, and the bridge
  // each cause that it names, so that the crash's text reaches the main thread within the bound of
  // a log entry's message, and the main thread passes it on as it came to the calls in flight.
  // Bun's IPC carries a report of 2^28 characters, so either cut holds that bound: this holds the
  // two together. A report that only the host's cut lets cross holds 2^30 characters, 1 GiB.
  // @decision .agents/decisions/261212_044259-log-entry-bounds.md#the-chassis-form
  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#an-error-whose-message-cant-cross
  test("a chassis device whose Worker ends with an uncaught error of 2^28 characters fails its calls in flight with the detail of its Worker's end, cut to 16,384 characters, and crashes with it", async () => {
    const { running, rec } = await startRack({
      slots: { 1: slot("./chassis/values.ts", { name: "cp", form: "chassis" }) },
    });
    const inFlight = errorOf(running.call("cp.values", "slow", 60_000));
    await waitFor(() => running.status()[0]?.inFlight === 1);
    await running.call("cp.values", "throwLong", 2 ** 28);
    const error = await inFlight;
    // Small facts of the long message, so that a failure doesn't print it.
    const prefix = "cp: instance exited with code 1: ";
    expect([error.code, error.message.startsWith(prefix)]).toEqual(["RACK_DEVICE_FAULT", true]);
    expect([error.message.length - prefix.length, error.message.at(-1)]).toEqual([
      LOG_MESSAGE_MAX,
      "…",
    ]);
    await waitFor(() => rec.events.filter(poweredOn).length === 1, 25_000);
    const crashed = entries(rec, /^cp crashed: /).map((entry) => entry.message);
    expect(
      crashed.map((message) => [
        message.startsWith("cp crashed: exited with code 1: "),
        message.at(-1),
      ]),
    ).toEqual([[true, "…"]]);
    expect(running.status()[0]?.error).toMatchObject({
      code: "RACK_DEVICE_FAULT",
      message: expect.stringMatching(/^cp: instance exited with code 1: /),
    });
    expect(await running.call("cp.values", "take", 1)).toEqual({ type: "number", value: 1 });
  }, 30_000);
});

describe("values that can't cross", () => {
  // @doc docs/reference/errors.md#codes
  // @doc docs/guides/data.md#sharing-buffers
  // @decision .agents/decisions/261210_082430-chassis-form.md#values-that-cross
  test("a call whose input, or a result whose value, holds a SharedArrayBuffer fails at once, and the chassis device serves on", async () => {
    const { running } = await startRack({
      slots: {
        1: slot(NATIVE, { name: "nat", form: "chassis" }),
        3: slot(NATIVE, { name: "sledded" }),
      },
    });
    const input = await errorOf(
      running.call("nat.native", "echo", { buffer: new SharedArrayBuffer(8) }),
    );
    expect([input.code, input.message]).toEqual([
      "RACK_INVALID_INPUT",
      "nat: the input holds a value that can't cross a process",
    ]);
    const output = await errorOf(running.call("nat.native", "shared", undefined));
    expect([output.code, output.message]).toEqual([
      "RACK_INVALID_OUTPUT",
      "nat: the output holds a value that can't cross a process",
    ]);
    // Between threads of the rack's process, the buffer is shared.
    expect(await running.call("sledded.native", "shared", undefined)).toEqual({
      buffer: expect.any(SharedArrayBuffer),
    });
    expect(await running.call("nat.native", "echo", "on")).toBe("on");
    expect(running.status()[0]).toMatchObject({ state: "online", crashes: 0 });
  });

  // @doc docs/reference/errors.md#codes
  // @decision .agents/decisions/261210_082430-chassis-form.md#values-that-cross
  test("a boot whose configuration holds a SharedArrayBuffer fails the start with RACK_INVALID_CONFIG", async () => {
    const config = { buffer: new SharedArrayBuffer(8) };
    const error = await errorOf(
      startRack({ slots: { 1: slot(NATIVE, { name: "nat", form: "chassis", config }) } }),
    );
    expect([error.code, error.message]).toEqual([
      "RACK_INVALID_CONFIG",
      "nat: the boot request holds a value that can't cross a process",
    ]);
  });
});

describe("the counters", () => {
  /** The metrics of one device. */
  async function metricsOf(running: RackHandle, name: string): Promise<DeviceMetrics> {
    const found = (await running.metrics()).devices.find((entry) => entry.device === name);
    if (found === undefined) throw new Error(`no metrics for ${name}`);
    return found;
  }

  /** Each device's calls in flight, as `status()` counts them. */
  const inFlight = (running: RackHandle) =>
    running.status().map((status): [string, number] => [status.name, status.inFlight]);

  // The counterpart of "active and pending count calls in flight, which status() counts as well",
  // which the parity run leaves out: the counters that status() reads lag by up to 100 ms, plus the
  // time that the messages before them take to cross.
  // @doc docs/reference/reports.md#metrics
  // @decision .agents/decisions/261211_025602-chassis-details.md#bounds
  // @decision .agents/decisions/261211_024803-chassis-parity-in-ci.md#the-tests-left-out
  test("active and pending count a chassis device's calls in flight, which status() counts as well once the counters' lag has passed", async () => {
    const { running } = await startRack({
      slots: {
        1: slot("./devices/probe.ts", { form: "chassis" }),
        3: slot("./devices/relay.ts", { form: "chassis" }),
      },
    });
    const pending = running.call("relay.relay", "call", { member: "wait", input: { ms: 1_000 } });
    const probe = await waitFor(async () => {
      const found = await metricsOf(running, "probe");
      const wait = found.provides.probe?.wait;
      return wait?.kind === "rpc" && wait.active === 1 && found;
    });
    expect(probe.provides.probe?.wait).toMatchObject({ calls: 1, active: 1 });
    expect((await metricsOf(running, "relay")).needs.target?.wait).toMatchObject({ pending: 1 });
    // The probe serves a call from another device, the relay one from outside the rack.
    await waitFor(() => JSON.stringify(inFlight(running)) === '[["probe",1],["relay",1]]');
    await pending;
    expect((await metricsOf(running, "probe")).provides.probe?.wait).toMatchObject({
      active: 0,
      ok: 1,
    });
    await waitFor(() => inFlight(running).every(([, calls]) => calls === 0));
    expect(running.status().map((status) => status.form)).toEqual(["chassis", "chassis"]);
  });

  // The counterpart of "the streams counters, and active and pending while a stream is open",
  // which the parity run leaves out: status() reads counters that wait behind the stream's chunks.
  // @doc docs/reference/reports.md#metrics
  // @decision .agents/decisions/261211_025602-chassis-details.md#bounds
  // @decision .agents/decisions/261211_024803-chassis-parity-in-ci.md#the-tests-left-out
  test("the streams counters of chassis devices, and active and pending while a stream is open, which status() counts once the counters' lag has passed", async () => {
    const KiB = 1024;
    const MiB = 1024 * KiB;
    const WINDOW = 256 * KiB;
    const { running } = await startRack({
      slots: {
        1: slot("./devices/streamer.ts", { form: "chassis" }),
        3: slot("./devices/stream-client.ts", { form: "chassis" }),
      },
    });
    const opened = await running.call("stream-client.client", "open", {
      args: { size: MiB, chunk: 64 * KiB },
    });
    await Bun.sleep(100);
    const called = () =>
      metricsOf(running, "stream-client").then((m) => m.needs.streams?.produce as CalledRpcMetrics);
    const servedOf = () =>
      metricsOf(running, "streamer").then((m) => m.provides.streams?.produce as ServedRpcMetrics);
    expect(await called()).toMatchObject({
      calls: 1,
      ok: 1,
      pending: 1,
      streams: { opened: 1, open: 1 },
    });
    expect(await servedOf()).toMatchObject({
      calls: 1,
      ok: 1,
      active: 1,
      streams: { opened: 1, open: 1 },
    });
    // The call has its result, so status() counts it no more once the counters' lag has passed.
    await waitFor(() => running.status().find((s) => s.name === "streamer")?.inFlight === 0);
    await running.call("stream-client.client", "read", { id: opened, cancelAt: 4 });
    await waitFor(async () => (await servedOf()).active === 0);
    const after = await called();
    expect(after).toMatchObject({
      pending: 0,
      streams: { opened: 1, open: 0, bytesSent: 0, errors: { RACK_CANCELLED: 1 } },
    });
    expect(after.streams?.bytesReceived).toBeGreaterThanOrEqual(4 * 64 * KiB);
    expect(after.streams?.bytesReceived).toBeLessThanOrEqual(4 * 64 * KiB + WINDOW);
    const served = await servedOf();
    expect(served.streams).toMatchObject({
      opened: 1,
      open: 0,
      bytesReceived: 0,
      errors: { RACK_CANCELLED: 1 },
    });
    expect(served.streams?.bytesSent).toBeGreaterThanOrEqual(4 * 64 * KiB);
    expect(served.streams?.bytesSent).toBeLessThanOrEqual(4 * 64 * KiB + WINDOW);
    // Calls from outside the rack count their streams too.
    const { bytes } = (await running.call("streamer.streams", "produce", {
      size: MiB,
      chunk: 64 * KiB,
    })) as { bytes: ReadableStream<Uint8Array> };
    const outside = () =>
      running.metrics().then((m) => m.outside.ports["streamer.streams"]?.produce);
    expect(await outside()).toMatchObject({ pending: 1, streams: { opened: 1, open: 1 } });
    let received = 0;
    for await (const chunk of bytes) received += chunk.byteLength;
    expect(received).toBe(MiB);
    expect(await outside()).toMatchObject({
      pending: 0,
      streams: { opened: 1, open: 0, bytesReceived: MiB, bytesSent: 0 },
    });
    expect(running.status().map((status) => status.form)).toEqual(["chassis", "chassis"]);
  });

  // @doc docs/reference/limits.md#chassis-devices
  // @decision .agents/decisions/261210_082430-chassis-form.md#how-an-instance-runs
  test("a chassis device that idles is fed by its counters, which its child sends every 100 ms: its shortest watchdog doesn't bite", async () => {
    const { running, rec } = await startRack(
      { slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }) } },
      { watchdog: 1_000 },
    );
    const fed = running.status()[0]?.watchdogs[0]?.lastFed as number;
    await Bun.sleep(3_000);
    expect(rec.events.filter((event) => event.type === "fault")).toEqual([]);
    expect(running.status()[0]?.watchdogs[0]?.lastFed).toBeGreaterThan(fed);
    expect(await running.call("nat.native", "echo", "awake")).toBe("awake");
  });
});

describe("hangs and crashes in native code", () => {
  const apps: TempApp[] = [];
  const pipes: BlockingPipe[] = [];

  afterEach(async () => {
    for (const pipe of pipes.splice(0)) await pipe.close();
    await Promise.all(apps.splice(0).map((app) => app.remove()));
  });

  const CONNECTORS = `import { connector, rpc } from "racku";
import * as v from "valibot";

export const Jam = connector("test.chassis-jam/v1", {
  inc: rpc(v.undefined(), v.number()),
  read: rpc(v.string(), v.string()),
  version: rpc(v.undefined(), v.string()),
});
`;

  /**
   * A device that blocks in native code by reading a pipe that nothing writes to, whose `activate`
   * runs `activate`, with `scope` and the fixtures' `abortProcess()` in scope.
   */
  function jam(options: { version?: string; activate?: string } = {}): string {
    return `import { readFileSync } from "node:fs";
import { device } from "racku";
import { abortProcess } from "../chassis/guard.ts";
import { Jam } from "../connectors.ts";

const VERSION = ${JSON.stringify(options.version ?? "v1")};
let n = 0;

export default device({
  model: "jam",
  provides: { jam: Jam },
  powerOn: () => ({
    jam: {
      inc: () => ++n,
      // Reading a pipe that nothing writes to blocks the device's thread inside a system call.
      read: (path) => readFileSync(path, "utf8"),
      version: () => VERSION,
    },
  }),
  activate(_ctx, scope) {
    void abortProcess;
    void scope;
    ${options.activate ?? ""}
  },
});
`;
  }

  /** A temporary app with the jam device, which the tests change, and the fixtures' guard. */
  async function jamApp(): Promise<TempApp> {
    const app = await tempApp(["chassis/guard.ts"], FIXTURES);
    apps.push(app);
    await app.write("connectors.ts", CONNECTORS);
    await app.write("devices/jam.ts", jam());
    return app;
  }

  /** A pipe in the app, which the test releases, or which the test's end releases. */
  async function pipeIn(app: TempApp): Promise<BlockingPipe> {
    const pipe = await blockingPipe(app.dir);
    pipes.push(pipe);
    return pipe;
  }

  const JAM = { slots: { 1: slot("./devices/jam.ts", { form: "chassis" }) } };
  const BITE = { code: "RACK_DEVICE_FAULT", data: { watchdog: "event loop", timeout: 1000 } };

  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/reference/api.md#manifests
  // @doc docs/guides/racks.md#placing-devices-by-hand
  // @doc docs/guides/faults.md#hangs-and-watchdogs
  // @doc docs/guides/faults.md#stuck-threads
  // @doc docs/guides/faults.md#faults-in-native-code
  // @decision .agents/decisions/261210_082430-chassis-form.md#ending-and-crashes
  // @decision .agents/decisions/261210_082430-chassis-form.md#tests
  test("a chassis device blocked in native code is bitten, its process is killed, and its slot serves again, with no stuck instance", async () => {
    const app = await jamApp();
    const pipe = await pipeIn(app);
    const { running, rec } = await startRack(JAM, {
      baseDir: app.dir,
      watchdog: 1_000,
      hookTimeout: 1_000,
    });
    const pid = running.status()[0]?.pid as number;
    const read = await errorOf(running.call("jam.jam", "read", pipe.path));
    expect(read.code).toBe("RACK_DEVICE_FAULT");
    await waitFor(() => rec.events.filter(poweredOn).length === 1, 5_000);
    expect(running.status()[0]).toMatchObject({
      state: "online",
      form: "chassis",
      crashes: 1,
      stuck: [],
      error: BITE,
    });
    expect(running.status()[0]?.pid).not.toBe(pid);
    expect(exists(pid)).toBe(false);
    // Nothing reads the pipe any more: the process that blocked on it ended.
    expect(await pipe.release()).toBe(false);
    expect(await running.call("jam.jam", "inc", undefined)).toBe(1);
  }, 15_000);

  // The counterpart of "a thread stuck in native code keeps its port, and status() lists its
  // listeners", which the parity run leaves out: the bite kills the child, which frees the port.
  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/guides/listeners.md#swaps-and-faults
  // @decision .agents/decisions/261210_082430-chassis-form.md#ending-and-crashes
  // @decision .agents/decisions/261211_024803-chassis-parity-in-ci.md#the-tests-left-out
  test("a chassis device blocked in native code is bitten, and its next instance listens on its port again", async () => {
    const dir = await mkdtemp(join(tmpdir(), "racku-test-"));
    const pipe = await blockingPipe(dir);
    try {
      process.env.RACKU_TEST_LISTENER = JSON.stringify({ jam: pipe.path });
      const { running, rec } = await startRack(
        { slots: { 1: slot("./devices/listener.ts", { form: "chassis" }) } },
        { watchdog: 1_000, hookTimeout: 1_000 },
      );
      const url = new URL((await running.call("listener.control", "url", undefined)) as string);
      const pid = running.status()[0]?.pid as number;
      const listeners = running.status()[0]?.listeners;
      expect(listeners?.map((listener) => listener.url)).toEqual([url.href]);
      void fetch(new URL("/jam", url)).catch(() => undefined);
      await waitFor(() => rec.events.filter(poweredOn).length === 1, 10_000);
      delete process.env.RACKU_TEST_LISTENER;
      expect(running.status()[0]).toMatchObject({
        state: "online",
        form: "chassis",
        crashes: 1,
        stuck: [],
        error: BITE,
      });
      expect(running.status()[0]?.pid).not.toBe(pid);
      expect(exists(pid)).toBe(false);
      // Nothing reads the pipe any more: the process that blocked on it ended.
      expect(await pipe.release()).toBe(false);
      const who = await fetch(new URL("/who", url));
      expect(await who.text()).toMatch(/^v1:/);
      expect(running.status()[0]?.listeners.map((listener) => listener.url)).toEqual([url.href]);
    } finally {
      delete process.env.RACKU_TEST_LISTENER;
      await pipe.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  // @decision .agents/decisions/261210_082430-chassis-form.md#tests
  // @decision .agents/decisions/261117_185131-ending-instances.md#failed-hot-swaps
  test("a hot swap whose new chassis instance blocks in native code in activate fails, the old instance serves on, and the next swap isn't refused", async () => {
    const app = await jamApp();
    const pipe = await pipeIn(app);
    const { running } = await startRack(JAM, { baseDir: app.dir, hookTimeout: 1_000 });
    const pid = running.status()[0]?.pid as number;
    await app.write(
      "devices/jam.ts",
      jam({ version: "v2", activate: `readFileSync(${JSON.stringify(pipe.path)});` }),
    );
    const error = await errorOf(running.swap("jam"));
    expect([error.code, error.message]).toEqual([
      "RACK_HOOK_FAILED",
      "jam: activate timed out after 1000 ms",
    ]);
    expect(await running.call("jam.jam", "version", undefined)).toBe("v1");
    expect(running.status()[0]).toMatchObject({ state: "degraded", pid, stuck: [] });
    expect(await pipe.release()).toBe(false);
    await app.write("devices/jam.ts", jam({ version: "v3" }));
    await running.swap("jam");
    expect(await running.call("jam.jam", "version", undefined)).toBe("v3");
    expect(running.status()[0]).toMatchObject({ state: "online", stuck: [] });
  }, 15_000);

  // A system that holds a crash's exit back, as GitHub's Ubuntu runners do, gives a bite of the
  // event-loop watchdog first, which falls back as well; the default hookTimeout lets the late
  // exit end the child within the instance's end. Windows gives exit code 134.
  // @doc docs/guides/updates.md#fallback
  // @doc docs/guides/faults.md#faults-in-native-code
  // @decision .agents/decisions/261210_082430-chassis-form.md#tests
  // @decision .agents/decisions/261210_142909-chassis-processes.md#crashes-whose-exit-comes-late
  // @decision .agents/decisions/261211_025602-chassis-details.md#a-change-of-form
  test("new firmware on probation whose chassis process aborts in native code falls back to the firmware before it, in the device's form", async () => {
    const app = await jamApp();
    const { running } = await startRack(JAM, { baseDir: app.dir, watchdog: 1_000 });
    const good = running.status()[0]?.firmware as string;
    await app.write(
      "devices/jam.ts",
      jam({ version: "v2", activate: "scope.after(50, abortProcess);" }),
    );
    const [result] = await running.reload();
    expect(result?.error).toBeUndefined();
    await waitFor(() => running.history("jam")[0]?.cause === "fallback", 55_000);
    expect(running.status()[0]).toMatchObject({
      state: "degraded",
      form: "chassis",
      firmware: good,
      knownGood: good,
    });
    const own = WINDOWS
      ? /^jam: instance process \d+ exited with code 134$/
      : /^jam: instance process \d+ ended by SIGABRT$/;
    const message = running.status()[0]?.error?.message ?? "";
    expect(
      own.test(message) || message === 'jam: watchdog "event loop" was not fed for 1000 ms',
    ).toBe(true);
    expect(await running.call("jam.jam", "version", undefined)).toBe("v1");
  }, 60_000);

  // The counterpart of "an update stuck in native code on probation doesn't become known-good
  // while the rack waits for it", which the parity run leaves out: the bite kills the child, and
  // the crash on probation falls back.
  // @doc docs/guides/updates.md#fallback
  // @doc docs/guides/faults.md#faults-in-native-code
  // @decision .agents/decisions/261210_082430-chassis-form.md#ending-and-crashes
  // @decision .agents/decisions/261211_024803-chassis-parity-in-ci.md#the-tests-left-out
  test("an update on probation whose chassis instance blocks in native code is bitten, and the device falls back to the firmware before it", async () => {
    const app = await jamApp();
    const pipe = await pipeIn(app);
    const { running } = await startRack(JAM, {
      baseDir: app.dir,
      watchdog: 1_000,
      hookTimeout: 1_000,
    });
    const good = running.status()[0]?.firmware as string;
    await app.write(
      "devices/jam.ts",
      jam({
        version: "v2",
        activate: `scope.after(50, () => readFileSync(${JSON.stringify(pipe.path)}));`,
      }),
    );
    const [result] = await running.reload();
    expect(result?.error).toBeUndefined();
    await waitFor(() => running.history("jam")[0]?.cause === "fallback", 10_000);
    expect(running.status()[0]).toMatchObject({
      state: "degraded",
      form: "chassis",
      firmware: good,
      knownGood: good,
      stuck: [],
      error: BITE,
    });
    // Nothing reads the pipe any more: the process that blocked on it ended.
    expect(await pipe.release()).toBe(false);
    expect(await running.call("jam.jam", "version", undefined)).toBe("v1");
  }, 15_000);

  // @decision .agents/decisions/261210_082430-chassis-form.md#tests
  // @decision .agents/decisions/261119_205416-injected-faults.md#injectfault
  test("an injected hang of a chassis device is bitten, and its slot resets, as a sled one's", async () => {
    const { running, rec } = await startRack(
      { slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }) } },
      { faultInjection: true, watchdog: 1_000 },
    );
    const pid = running.status()[0]?.pid as number;
    await running.injectFault("nat", "hang");
    await waitFor(() => rec.events.filter(poweredOn).length === 1, 10_000);
    expect(rec.events.filter((event) => event.type === "fault")).toEqual([
      expect.objectContaining({ device: "nat", reset: true, error: expect.objectContaining(BITE) }),
    ]);
    expect(running.status()[0]).toMatchObject({ state: "online", crashes: 1, stuck: [] });
    expect(running.status()[0]?.pid).not.toBe(pid);
    expect(await running.call("nat.native", "echo", "again")).toBe("again");
  }, 15_000);

  // @decision .agents/decisions/261210_082430-chassis-form.md#the-racks-life
  // @decision .agents/decisions/261210_082430-chassis-form.md#tests
  test.skipIf(WINDOWS)(
    "on Linux and macOS, a chassis device whose process is stopped is bitten, the stopped process is killed, and the slot resets",
    async () => {
      const { running, rec } = await startRack(
        { slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }) } },
        { watchdog: 1_000 },
      );
      const pid = running.status()[0]?.pid as number;
      const left: Owned = new Map([[pid, childCommand()]]);
      try {
        process.kill(pid, "SIGSTOP");
        await waitFor(() => rec.events.filter(poweredOn).length === 1, 10_000);
        expect(rec.events.filter((event) => event.type === "fault")).toEqual([
          expect.objectContaining({
            device: "nat",
            reset: true,
            error: expect.objectContaining(BITE),
          }),
        ]);
        expect(
          entries(rec, new RegExp(`^process ${pid} ended`)).map((entry) => entry.message),
        ).toEqual([`process ${pid} ended by SIGKILL; its process group was killed`]);
        expect(exists(pid)).toBe(false);
        left.delete(pid);
        expect(running.status()[0]).toMatchObject({ state: "online", crashes: 1, stuck: [] });
        expect(await running.call("nat.native", "echo", "again")).toBe("again");
      } finally {
        endOwned(left);
      }
    },
    15_000,
  );

  // The counters that the host sends supervise the host, on every system.
  // @doc docs/reference/limits.md#chassis-devices
  // @decision .agents/decisions/261210_082430-chassis-form.md#the-racks-life
  // @decision .agents/decisions/261211_025602-chassis-details.md#seams-for-tests
  test("a chassis device whose host stops sending its counters is bitten, and its slot resets", async () => {
    setSeams({ command: testHost("stop-counters") });
    const { running, rec } = await startRack(
      { slots: { 1: slot(NATIVE, { name: "nat", form: "chassis" }) } },
      { watchdog: 1_000 },
    );
    const pid = running.status()[0]?.pid as number;
    expect(await running.call("nat.native", "echo", "stop-counters")).toBe("stop-counters");
    await waitFor(() => rec.events.filter(poweredOn).length === 1, 10_000);
    expect(rec.events.filter((event) => event.type === "fault")).toEqual([
      expect.objectContaining({ device: "nat", reset: true, error: expect.objectContaining(BITE) }),
    ]);
    expect(running.status()[0]).toMatchObject({ state: "online", crashes: 1, stuck: [] });
    expect(running.status()[0]?.pid).not.toBe(pid);
    expect(await running.call("nat.native", "echo", "again")).toBe("again");
  }, 15_000);
});
