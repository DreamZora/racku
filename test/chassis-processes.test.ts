/**
 * Tests of the processes around a `chassis` child, as the decision on a chassis device's processes
 * has them: every way that an instance ends ends the processes of its child's process group, or on
 * Windows of the job object that its child makes for itself, and leaves those that left it; a cold
 * restart waits for them; no child outlives its rack, however the rack ends; the signals of a
 * terminal and of a service manager; a stopped host; a host that doesn't lead its group; a host
 * whose job object can't be made, on Windows; Bun's no-orphans mode in the rack's environment; and
 * a rack that is a subreaper.
 *
 * The device is `test/fixtures/chassis/spawner.ts`, which starts processes in the ways of
 * `test/fixtures/processes.ts`. Every process that a test starts lives a minute at most, and each
 * test ends those that still run at its end, once it read their command lines.
 *
 * @decision .agents/decisions/261210_142909-chassis-processes.md#tests
 * @decision .agents/decisions/261210_082430-chassis-form.md#tests
 * @decision .agents/decisions/261211_025602-chassis-details.md#tests
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#tests
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type RackEvent, type RackHandle, type StartOptions, slot } from "racku";
import { chassisStart, resetSeams, setSeams } from "../src/chassis/entries.ts";
import {
  Cli,
  errorOf,
  FIXTURES,
  type Recorder,
  ROOT,
  type TempApp,
  tempApp,
  useControlDir,
  useRacks,
  waitFor,
} from "./fixtures/app.ts";
import { type BlockingPipe, blockingPipe } from "./fixtures/pipe.ts";
import {
  END_OWNED_MS,
  endOwned,
  groupsOf,
  LEAVING,
  LINUX,
  NON_BUN,
  type Owned,
  own,
  processState,
  processStates,
  STAYING,
  type Started,
  type Way,
  WINDOWS,
  waitUntil,
} from "./fixtures/processes.ts";

/** The processes that the running test started, which it ends at its end if they still run. */
const owned: Owned = new Map();
const dirs: string[] = [];
const apps: TempApp[] = [];
const clis: Cli[] = [];
const pipes: BlockingPipe[] = [];
/** The reports of the running test's devices, whose processes it ends too, if they still run. */
const reports: string[] = [];

/**
 * The timeout of the hooks that end what a test left: the longest that `endOwned()` takes, past
 * Bun's default of 5 s for a hook, and 10 s for the rest of their work, which takes well under a
 * second.
 */
const ENDING_MS = END_OWNED_MS + 10_000;

// Before the racks of useRacks() stop, which Bun runs after: a process of a chassis group that a
// failed test left running would hold its instance's end, and the stop, for hookTimeout.
afterEach(async () => {
  for (const file of reports.splice(0)) ownRecords(await records(file));
  endOwned(owned);
}, ENDING_MS);

const startRack = useRacks();
useControlDir();

afterEach(async () => {
  resetSeams();
  delete process.env.RACKU_TEST_KILL_CHILD_ALONE;
  for (const cli of clis.splice(0)) await cli.stop();
  for (const pipe of pipes.splice(0)) await pipe.close();
  endOwned(owned);
  await Promise.all(apps.splice(0).map((app) => app.remove()));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}, ENDING_MS);

const SPAWNER = "./chassis/spawner.ts";
/** Every way in which the device starts a process on this system. */
const ALL: Way[] = [...STAYING, ...LEAVING];
/** The ways of the tests of a rack's end: Bun's, another program's, and through a shell. */
const SOME: Way[] = ["spawn", "non-bun", "shell"];
/**
 * The ways whose Bun processes leave a `chassis` child's group, or on Windows its job object, of
 * which those of the device outlive its instance: those started detached, or on Windows one that
 * breaks away from the job.
 */
const LEAVING_BUN: Way[] = WINDOWS ? ["breakaway"] : ["spawn+detached", "child_process+detached"];

const poweredOn = (event: RackEvent) => event.type === "power" && event.state === "on";

/**
 * The `hookTimeout` of the racks that a test starts in its process, so that an end that hangs
 * fails the test well within its timeout.
 */
const HOOK_MS = 5_000;

/** A record of the spawner's report, as `test/fixtures/chassis/spawner.ts` appends it. */
interface Entry {
  at: "load" | "powerOn" | "keep" | "hold" | "blocking";
  device: string | null;
  /** The id of the device's process: its child's for a `chassis` device. */
  pid: number;
  time: number;
  started?: Started[];
}

/** A directory of the test's own, which it removes at its end. */
async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "racku-processes-"));
  dirs.push(dir);
  return dir;
}

/** A new report in `dir`, or in a directory of the test's own, which the test's end reads. */
async function newReport(dir?: string): Promise<string> {
  const file = join(dir ?? (await scratch()), "report.jsonl");
  reports.push(file);
  return file;
}

/**
 * Owns every process of a report's records: those that the device started, and the device's own
 * process, with the command that starts a chassis child, which the command line of the rack's
 * process, for a sled device, isn't.
 */
function ownRecords(found: readonly Entry[]): void {
  for (const record of found) {
    own(owned, record.started ?? []);
    if (record.pid !== process.pid) owned.set(record.pid, chassisStart().argv);
  }
}

/**
 * The records of a report, in order, of its whole lines only: a read while a device appends a
 * record can see that record in part, as reads on Windows often do, and the next read takes it
 * whole.
 */
async function records(file: string): Promise<Entry[]> {
  const text = await Bun.file(file)
    .text()
    .catch(() => "");
  return text
    .slice(0, text.lastIndexOf("\n") + 1)
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Entry);
}

/** The records of a report that match, once there are `count` of them, within `ms`. */
async function recordsOf(
  file: string,
  match: (record: Entry) => boolean,
  count: number,
  ms = 15_000,
): Promise<Entry[]> {
  let found: Entry[] = [];
  await waitFor(async () => {
    found = (await records(file)).filter(match);
    return found.length >= count;
  }, ms).catch(() => {
    throw new Error(`fewer than ${count} matching records in ${file}: ${JSON.stringify(found)}`);
  });
  return found;
}

/** Has the spawner `name` start a process in each of `ways`, and owns them. */
async function startAll(running: RackHandle, ways = ALL, name = "spawner"): Promise<Started[]> {
  const started = (await running.call(`${name}.spawner`, "start", ways)) as Started[];
  own(owned, started);
  expect(started.map((one) => one.way)).toEqual(ways);
  return started;
}

/** A process to look at, with what it is. */
interface Seen {
  what: string;
  pid: number;
}

/** The processes of `started` whose ways are among `ways`, the program of a shell included. */
function idsOf(started: readonly Started[], ways: readonly Way[]): Seen[] {
  return started
    .filter((one) => ways.includes(one.way))
    .flatMap((one) =>
      one.program === undefined
        ? [{ what: one.way, pid: one.pid }]
        : [
            { what: one.way, pid: one.pid },
            { what: `${one.way}'s program`, pid: one.program.pid },
          ],
    );
}

/**
 * Whether each process of `seen` runs, as `<what> runs` or `<what> ended`, so that a failure
 * names it.
 */
function told(seen: readonly Seen[]): string[] {
  const states = processStates(seen.map(({ pid }) => pid));
  return seen.map(({ what, pid }) => `${what} ${states.get(pid) === "running" ? "runs" : "ended"}`);
}

/** What {@link told} gives when every process of `seen` runs, or every one has ended. */
const all = (seen: readonly Seen[], state: "runs" | "ended") =>
  seen.map(({ what }) => `${what} ${state}`);

/**
 * Expects, on Linux and macOS, the processes of `started` that stay in the child's process group
 * to be in it, and those that leave it to lead a session of their own.
 */
function expectGroups(started: readonly Started[], child: number): void {
  if (WINDOWS) return;
  const staying = idsOf(started, STAYING);
  const leaving = idsOf(started, LEAVING);
  const groups = groupsOf([...staying, ...leaving].map(({ pid }) => pid));
  const where = (seen: readonly Seen[]) =>
    seen.map(({ what, pid }) => {
      const group = groups.get(pid);
      if (group === undefined) return `${what} gone`;
      if (group.pgid === child) return `${what} in the child's group`;
      if (group.pgid === pid && group.sessionLeader) return `${what} in a session of its own`;
      return `${what} in group ${group.pgid}`;
    });
  expect(where(staying)).toEqual(staying.map(({ what }) => `${what} in the child's group`));
  expect(where(leaving)).toEqual(leaving.map(({ what }) => `${what} in a session of its own`));
}

/**
 * Expects the processes of `started` that stay in the instance's process group, or its job object,
 * to have ended, and those that left it to run. On Linux and macOS, the rack waited for the group
 * before the end that the test awaited was done; on Windows, the job object that the child made for
 * itself ends the processes a moment after the child, and the rack doesn't wait for them.
 */
async function expectEnded(started: readonly Started[]): Promise<void> {
  const staying = idsOf(started, STAYING);
  const leaving = idsOf(started, LEAVING);
  if (WINDOWS) {
    await waitUntil(() => told(staying).every((line) => line.endsWith(" ended")), 10_000);
  }
  expect(told(staying)).toEqual(all(staying, "ended"));
  expect(told(leaving)).toEqual(all(leaving, "runs"));
}

/**
 * Waits until no process of `seen` runs, at most 5 s: a process whose descriptors have closed, as
 * the end of a rack's output tells, may still be exiting.
 */
async function untilEnded(seen: readonly Seen[]): Promise<void> {
  await waitUntil(() => told(seen).every((line) => line.endsWith(" ended")), 5_000);
}

/** Whether `promise` settles within `ms`. */
async function within(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: Timer | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** A TCP port of 127.0.0.1 that nothing listened on a moment ago. */
function freePort(): number {
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = server.port;
  server.stop(true);
  return port;
}

describe("what ends with an instance", () => {
  const ENDS: [string, StartOptions, (running: RackHandle, rec: Recorder) => Promise<unknown>][] = [
    ["stop()", {}, (running) => running.stop()],
    [
      "a reset after a crash",
      { faultInjection: true },
      async (running, rec) => {
        await running.injectFault("spawner", "crash");
        await waitFor(() => rec.events.filter(poweredOn).length === 1, 10_000);
      },
    ],
    [
      "a watchdog's bite",
      { faultInjection: true, watchdog: 1_000 },
      async (running, rec) => {
        await running.injectFault("spawner", "hang");
        await waitFor(() => rec.events.filter(poweredOn).length === 1, 10_000);
      },
    ],
    // Without watchdogs, the bridge learns of the crash as it sees the child's exit, and the
    // group's kill then ends the rest.
    [
      "the child's own exit, as by a crash in native code,",
      { watchdog: 0 },
      async (running, rec) => {
        await running.call("spawner.spawner", "die", undefined);
        await waitFor(() => rec.events.filter(poweredOn).length === 1, 10_000);
        expect(running.status()[0]).toMatchObject({ state: "online", crashes: 1, stuck: [] });
      },
    ],
    ["the retirement after a hot swap", {}, (running) => running.swap("spawner")],
    ["a cold restart", {}, (running) => running.restart("spawner")],
    ["an unplug", {}, (running) => running.unplug("spawner")],
  ];

  // On Windows, those started detached end too, with the rest of the job object that the child
  // made for itself, and one that the device created with CREATE_BREAKAWAY_FROM_JOB runs on.
  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/reference/reports.md#status
  // @doc docs/guides/faults.md#faults-in-native-code
  // @doc docs/guides/running.md#the-processes-of-chassis-devices
  // @doc docs/guides/running.md#windows
  // @decision .agents/decisions/261210_142909-chassis-processes.md#what-ends-with-an-instance
  // @decision .agents/decisions/261210_142909-chassis-processes.md#observation
  // @decision .agents/decisions/261117_185131-ending-instances.md#ending-an-instance
  // @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#what-ends-with-a-chassis-instance-on-windows
  test.each(ENDS)(
    "%s ends the processes of a chassis instance's group, or on Windows its job object: Bun's, another program's, one started through a shell, and on Windows those started detached; and leaves on Linux and macOS those started detached and one that called setsid, and on Windows one that broke away from the job",
    async (_label, options, end) => {
      const { running, rec } = await startRack(
        { slots: { 1: slot(SPAWNER, { form: "chassis" }) } },
        { hookTimeout: HOOK_MS, ...options },
      );
      const child = running.status()[0]?.pid as number;
      const started = await startAll(running);
      expectGroups(started, child);
      await end(running, rec);
      expect(processState(child)).not.toBe("running");
      await expectEnded(started);
    },
    30_000,
  );

  // The rack's start fails at a device above the chassis device, which had powered on.
  // @doc docs/reference/limits.md#chassis-devices
  // @decision .agents/decisions/261210_142909-chassis-processes.md#what-ends-with-an-instance
  // @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#what-ends-with-a-chassis-instance-on-windows
  test("a failed start ends the processes of a chassis instance's group, or on Windows its job object, those started detached among them there, and leaves on Linux and macOS those started detached and one that called setsid, and on Windows one that broke away from the job", async () => {
    const report = await newReport();
    const error = await errorOf(
      startRack(
        {
          slots: {
            1: slot(SPAWNER, { form: "chassis", config: { report, start: ALL } }),
            3: slot("./devices/lifecycle.ts", { config: { failAt: "powerOn" } }),
          },
        },
        { hookTimeout: HOOK_MS },
      ),
    );
    expect(error.code).toBe("RACK_HOOK_FAILED");
    const [powered] = await recordsOf(report, (record) => record.at === "powerOn", 1);
    const started = powered?.started ?? [];
    own(owned, started);
    expect(started.map((one) => one.way)).toEqual(ALL);
    expect(processState(powered?.pid as number)).not.toBe("running");
    await expectEnded(started);
  }, 30_000);

  // New firmware on probation crashes, and the rack falls back to the firmware before it.
  // @doc docs/reference/limits.md#chassis-devices
  // @decision .agents/decisions/261210_142909-chassis-processes.md#what-ends-with-an-instance
  // @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#passive-fallback
  // @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#what-ends-with-a-chassis-instance-on-windows
  test("a fallback ends the processes of the group, or on Windows the job object, of the chassis instance on probation, those started detached among them there, and leaves on Linux and macOS those started detached and one that called setsid, and on Windows one that broke away from the job", async () => {
    const app = await tempApp(
      ["connectors.ts", "processes.ts", "idle.ts", "chassis/spawner.ts", "chassis/guard.ts"],
      FIXTURES,
    );
    apps.push(app);
    const { running } = await startRack(
      { slots: { 1: slot(SPAWNER, { form: "chassis" }) } },
      { baseDir: app.dir, faultInjection: true, hookTimeout: HOOK_MS },
    );
    const good = running.status()[0]?.firmware as string;
    const source = await app.read("chassis/spawner.ts");
    await app.write(
      "chassis/spawner.ts",
      `${source}\n(globalThis as { spawnerVersion?: number }).spawnerVersion = 2;\n`,
    );
    await running.swap("spawner");
    expect(running.status()[0]?.firmware).not.toBe(good);
    const child = running.status()[0]?.pid as number;
    const started = await startAll(running);
    expectGroups(started, child);
    await running.injectFault("spawner", "crash");
    await waitFor(() => running.history("spawner")[0]?.cause === "fallback", 15_000);
    expect(running.status()[0]).toMatchObject({ firmware: good, form: "chassis" });
    expect(processState(child)).not.toBe("running");
    await expectEnded(started);
  }, 30_000);

  // A swap reads the new firmware's FRU data in a child of its own first, which loads the file.
  // @doc docs/reference/limits.md#chassis-devices
  // @decision .agents/decisions/261210_142909-chassis-processes.md#what-ends-with-an-instance
  // @decision .agents/decisions/261211_025602-chassis-details.md#the-log
  // @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#what-ends-with-a-chassis-instance-on-windows
  test("the end of the inspection of a chassis device's file, whose top-level code starts processes, ends the processes of its child's group, or on Windows its job object, those started detached among them there, and leaves on Linux and macOS those started detached and one that called setsid, and on Windows one that broke away from the job", async () => {
    const { running, rec } = await startRack(
      { slots: { 1: slot(SPAWNER, { form: "chassis" }) } },
      { hookTimeout: HOOK_MS },
    );
    const report = await newReport();
    process.env.RACKU_TEST_SPAWN_AT_LOAD = report;
    try {
      await running.swap("spawner");
    } finally {
      delete process.env.RACKU_TEST_SPAWN_AT_LOAD;
    }
    const loads = await recordsOf(report, (record) => record.at === "load", 2);
    for (const load of loads) own(owned, load.started ?? []);
    const source = join(FIXTURES, "chassis", "spawner.ts");
    const inspected = rec.logs.filter(
      (entry) =>
        entry.level === "debug" &&
        entry.device === source &&
        /^process \d+ started$/.test(entry.message),
    );
    expect(inspected).toHaveLength(1);
    const pid = (inspected[0]?.data as { pid?: number } | undefined)?.pid as number;
    // The inspection's child and the new instance's each loaded the file.
    expect(loads.map((load) => load.pid).sort()).toEqual(
      [pid, running.status()[0]?.pid as number].sort(),
    );
    const inspection = loads.find((load) => load.pid === pid)?.started ?? [];
    expect(inspection.map((one) => one.way)).toEqual(ALL);
    expect(processState(pid)).not.toBe("running");
    await expectEnded(inspection);
  }, 30_000);
});

describe("a process of an instance's group that holds a port", () => {
  /**
   * Starts a rack whose chassis device holds `port` through a process of its group, with the
   * fixture bridge, whose kill of its child's group reaches the child alone, for the first instance
   * only, so that its process outlives the kill until the test ends it.
   */
  async function holding(port: number, report: string, hookTimeout: number) {
    process.env.RACKU_TEST_KILL_CHILD_ALONE = "1";
    setSeams({ bridgeUrl: pathToFileURL(join(FIXTURES, "chassis", "bridge.ts")).href });
    try {
      return await startRack(
        { slots: { 1: slot(SPAWNER, { form: "chassis", config: { report, hold: port } }) } },
        { hookTimeout },
      );
    } finally {
      delete process.env.RACKU_TEST_KILL_CHILD_ALONE;
    }
  }

  /** The record of each instance's process that holds the port, once there are `count`. */
  async function holders(report: string, count: number): Promise<Entry[]> {
    const found = await recordsOf(report, (record) => record.at === "hold", count);
    for (const record of found) own(owned, record.started ?? []);
    return found;
  }

  const holderOf = (record: Entry | undefined) => record?.started?.[0]?.pid as number;

  // A process that a kill doesn't end at once, which the fixture bridge stands for, holds the port
  // past the end of the instance's child; the instance's end waits for it, and the new instance,
  // which takes the port, powers on only after.
  // @doc docs/reference/limits.md#chassis-devices
  // @decision .agents/decisions/261210_142909-chassis-processes.md#what-ends-with-an-instance
  // @decision .agents/decisions/261211_025602-chassis-details.md#seams-for-tests
  // @decision .agents/decisions/261216_002012-chassis-test-faults.md#decision
  test.skipIf(WINDOWS)(
    "on Linux and macOS, a cold restart whose old chassis instance's process holds a port starts the new instance, which takes the port, only once that process has ended: at once when the kill of the group ends it, and later when it outlives the kill",
    async () => {
      const report = await newReport();
      const port = freePort();
      const { running } = await holding(port, report, 10_000);
      const [first] = await holders(report, 1);
      const child = running.status()[0]?.pid as number;
      expect(groupsOf([holderOf(first)]).get(holderOf(first))?.pgid).toBe(child);

      const restarted = running.restart("spawner");
      await waitFor(() => processState(child) !== "running", 10_000);
      await Bun.sleep(300);
      // The child ended, and the process that holds the port runs on in its group: the new
      // instance waits, and hasn't powered on.
      expect(processState(holderOf(first))).toBe("running");
      expect((await records(report)).filter((record) => record.at === "hold")).toHaveLength(1);
      const ended = Date.now();
      process.kill(holderOf(first), "SIGKILL");
      await restarted;
      const [, second] = await holders(report, 2);
      expect(second?.time).toBeGreaterThanOrEqual(ended);
      expect(second?.pid).toBe(running.status()[0]?.pid as number);
      expect(running.status()[0]).toMatchObject({ state: "online", form: "chassis", stuck: [] });

      // Without the fault, the kill of the group ends the process with the child.
      await running.restart("spawner");
      const [, , third] = await holders(report, 3);
      expect(processState(holderOf(second))).not.toBe("running");
      expect(processState(holderOf(third))).toBe("running");
      expect(running.status()[0]).toMatchObject({ state: "online", stuck: [] });
    },
    30_000,
  );

  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/reference/reports.md#status
  // @doc docs/reference/reports.md#the-log
  // @doc docs/guides/faults.md#stuck-threads
  // @decision .agents/decisions/261210_142909-chassis-processes.md#what-ends-with-an-instance
  // @decision .agents/decisions/261211_025602-chassis-details.md#stuck-instances
  // @decision .agents/decisions/261211_025602-chassis-details.md#seams-for-tests
  // @decision .agents/decisions/261216_002012-chassis-test-faults.md#decision
  test.skipIf(WINDOWS)(
    "on Linux and macOS, a chassis instance whose group has a process that doesn't end within hookTimeout of its child's end is stuck, with the child's process id, which names the group, and its device starts again once that process ends",
    async () => {
      const report = await newReport();
      const { running, rec } = await holding(freePort(), report, 1_000);
      const [first] = await holders(report, 1);
      const child = running.status()[0]?.pid as number;
      const firmware = running.status()[0]?.firmware as string;
      const error = await errorOf(running.restart("spawner"));
      expect([error.code, error.message]).toEqual([
        "RACK_DEVICE_FAULT",
        "spawner: the old instance's process did not end within 1000 ms; it is stuck",
      ]);
      expect(running.status()[0]).toMatchObject({
        state: "faulted",
        form: "chassis",
        stuck: [{ firmware, pid: child }],
      });
      // The child has ended; its id names the group that still holds the process.
      expect(processState(child)).not.toBe("running");
      expect(groupsOf([holderOf(first)]).get(holderOf(first))?.pgid).toBe(child);
      expect(
        rec.logs
          .filter((entry) => entry.message.includes("its group, did not end within"))
          .map((e) => e.data),
      ).toEqual([{ pid: child }]);
      process.kill(holderOf(first), "SIGKILL");
      await waitFor(() => running.status()[0]?.stuck.length === 0, 5_000);
      await running.restart("spawner");
      const [, second] = await holders(report, 2);
      expect(processState(holderOf(second))).toBe("running");
      expect(running.status()[0]).toMatchObject({ state: "online", stuck: [] });
    },
    30_000,
  );
});

describe("signals", () => {
  // A service manager can signal every process of a service, the rack's children included.
  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/guides/running.md#the-processes-of-chassis-devices
  // @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
  // @decision .agents/decisions/261210_082430-chassis-form.md#the-racks-life
  test.skipIf(WINDOWS)(
    "on Linux and macOS, SIGINT, SIGTERM, and SIGHUP sent to a chassis child leave its instance serving",
    async () => {
      const { running, rec } = await startRack({
        slots: { 1: slot(SPAWNER, { form: "chassis" }) },
      });
      const pid = running.status()[0]?.pid as number;
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
        process.kill(pid, signal);
        await Bun.sleep(200);
        expect(await running.call("spawner.spawner", "pid", undefined)).toBe(pid);
      }
      expect(running.status()[0]).toMatchObject({ state: "online", crashes: 0, pid });
      expect(rec.events.filter((event) => event.type === "fault")).toEqual([]);
    },
  );
});

describe("the rack's end", () => {
  /** A temporary app with the spawner and what it imports. */
  async function spawnerApp(): Promise<TempApp> {
    const app = await tempApp(
      ["connectors.ts", "processes.ts", "idle.ts", "chassis/spawner.ts", "chassis/guard.ts"],
      FIXTURES,
    );
    apps.push(app);
    return app;
  }

  /** A slot of the spawner, its configuration written as JSON. */
  interface Spec {
    name: string;
    chassis: boolean;
    config: object;
  }

  /** Writes the app's manifest, a rack named `ends`, with the spawner in each slot. */
  async function writeRack(app: TempApp, slots: { [u: number]: Spec }): Promise<void> {
    const lines = Object.entries(slots).map(
      ([u, spec]) =>
        `    ${u}: slot("./chassis/spawner.ts", ${JSON.stringify({
          name: spec.name,
          ...(spec.chassis ? { form: "chassis" } : {}),
          config: spec.config,
        })}),`,
    );
    await app.write(
      "rack.ts",
      `import { rack, slot } from "racku";\n\nexport default rack("ends", {\n  slots: {\n${lines.join("\n")}\n  },\n});\n`,
    );
  }

  /**
   * Runs `rack start` in the app, without watchdogs, so that a blocked device isn't bitten. Started
   * `detached`, on Linux and macOS, it runs in a session of its own, which a Ctrl-C to the test
   * runner's terminal doesn't reach, so it also stops as its standard input closes, which only the
   * test runner holds: when the runner ends, however it ends.
   */
  function startCli(app: TempApp, detached = false): Cli {
    const args = ["start", "--no-watchdog"];
    if (detached && !WINDOWS) args.push("--stop-on-stdin-close");
    const cli = new Cli(args, app.dir, {}, undefined, undefined, detached);
    clis.push(cli);
    return cli;
  }

  /** The chassis children of a report's `powerOn` records, and the processes that they started. */
  function chassisOf(found: readonly Entry[]): Seen[] {
    return found.flatMap((record) => [
      { what: `${record.device}'s process`, pid: record.pid },
      ...idsOf(record.started ?? [], STAYING).map(({ what, pid }) => ({
        what: `${record.device}'s ${what}`,
        pid,
      })),
    ]);
  }

  /** What {@link chassisOf} names for a device that started a process in each way of `SOME`. */
  const namesOf = (device: string) => [
    `${device}'s process`,
    ...SOME.flatMap((way) =>
      way === "shell"
        ? [`${device}'s shell`, `${device}'s shell's program`]
        : [`${device}'s ${way}`],
    ),
  ];

  const CASES = [
    ["is killed", "idle"],
    ["is killed", "blocked in native code"],
    ["a second signal ends", "idle"],
    ["a second signal ends", "blocked in native code"],
    ["fails to start", "idle"],
    ["fails to start", "blocked in native code"],
  ] as const;

  // The device `one` is idle, or blocked in native code; `two` is a second chassis device, and
  // `keeper` a sled device, whose process, out of the reach of the rack's job object on Windows,
  // outlives the rack.
  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/guides/faults.md#faults-in-native-code
  // @doc docs/guides/running.md#the-processes-of-chassis-devices
  // @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
  // @decision .agents/decisions/261210_142909-chassis-processes.md#tests
  // @decision .agents/decisions/261210_082430-chassis-form.md#tests
  test.each(CASES)(
    "a rack that %s, with a chassis device's Worker %s, leaves no chassis child and no process of a chassis group, and a sled device's process runs on",
    async (how, worker) => {
      const app = await spawnerApp();
      const report = await newReport(app.dir);
      const blocked = worker === "blocked in native code";
      let block: object = {};
      if (blocked) {
        const pipe = await blockingPipe(app.dir);
        pipes.push(pipe);
        block = {
          block: { path: pipe.path, after: how === "fails to start" ? "powerOn" : "activate" },
        };
      }
      const two: Spec = { name: "two", chassis: true, config: { report, start: SOME } };
      if (how === "fails to start") {
        // The rack ends the devices that powered on, the keeper's deactivate taking a while, and
        // then `one`, which failed its powerOn and blocked.
        await writeRack(app, {
          1: two,
          3: {
            name: "keeper",
            chassis: false,
            config: { report, keep: true, slowDeactivateMs: 300 },
          },
          5: {
            name: "one",
            chassis: true,
            config: { report, start: SOME, failPowerOn: true, ...block },
          },
        });
      } else {
        // The keeper's deactivate holds the stop that a first signal starts.
        await writeRack(app, {
          1: two,
          3: { name: "one", chassis: true, config: { report, start: SOME, ...block } },
          5: {
            name: "keeper",
            chassis: false,
            config: { report, keep: true, slowDeactivateMs: 30_000 },
          },
        });
      }
      const cli = startCli(app);
      const expected = blocked ? 4 : 3;
      if (how === "fails to start") {
        expect(await cli.exited()).toBe(1);
        expect(cli.output).toContain("powerOn failed on purpose");
      }
      const found = await recordsOf(report, () => true, expected);
      ownRecords(found);
      if (blocked) expect(found.some((record) => record.at === "blocking")).toBe(true);
      if (how === "is killed") {
        await cli.waitFor(/rack ends started/);
        cli.kill("SIGKILL");
        await cli.exited();
      } else if (how === "a second signal ends") {
        await cli.waitFor(/rack ends started/);
        cli.kill("SIGINT");
        await cli.waitFor(/\[keeper\] info hook \{"hook":"deactivate"\}/);
        cli.kill("SIGINT");
        expect(await cli.exited()).toBe(1);
        expect(cli.output).toContain("SIGINT again, exiting without finishing the shutdown");
      }
      const chassis = chassisOf(found.filter((record) => record.at === "powerOn"));
      expect(chassis.map(({ what }) => what)).toEqual([...namesOf("two"), ...namesOf("one")]);
      // Every process that holds the rack's output, every chassis child and what it started, ends.
      const ended = await within(cli.ended, 15_000);
      await untilEnded(chassis);
      expect(told(chassis)).toEqual(all(chassis, "ended"));
      expect(ended).toBe(true);
      const kept = idsOf(found.find((record) => record.at === "keep")?.started ?? [], [
        WINDOWS ? "spawn+detached" : "spawn",
      ]);
      expect(kept).toHaveLength(1);
      expect(told(kept)).toEqual(all(kept, "runs"));
    },
    60_000,
  );

  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/guides/running.md#the-rack-command
  // @doc docs/guides/running.md#the-processes-of-chassis-devices
  // @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
  // @decision .agents/decisions/261210_142909-chassis-processes.md#tests
  // @decision .agents/decisions/261210_082430-chassis-form.md#tests
  // On Windows, SIGINT is Ctrl+C and SIGBREAK Ctrl+Break on the rack's console, whose events every
  // process on it receives, the chassis children and what their devices start included.
  test.each(WINDOWS ? (["SIGINT", "SIGBREAK"] as const) : (["SIGINT"] as const))(
    "%s to the rack's process group, as a terminal's Ctrl-C sends it, or on Windows on its console, stops the rack in order, with every chassis device's deactivate, and no child outlives it",
    async (signal) => {
      const app = await spawnerApp();
      const report = await newReport(app.dir);
      await writeRack(app, {
        1: { name: "two", chassis: true, config: { report, start: SOME } },
        3: { name: "one", chassis: true, config: { report, start: SOME, slowDeactivateMs: 1_000 } },
      });
      const cli = startCli(app, true);
      await cli.waitFor(/rack ends started/);
      const found = await recordsOf(report, (record) => record.at === "powerOn", 2);
      ownRecords(found);
      cli.signalGroup(signal);
      await cli.waitFor(/\[one\] info hook \{"hook":"deactivate"\}/);
      const chassis = chassisOf(found);
      expect(chassis.map(({ what }) => what)).toEqual([...namesOf("two"), ...namesOf("one")]);
      if (!WINDOWS) {
        // The signal reached the rack's group, and no process of a chassis group: those that don't
        // ignore it, such as sleep, run on while the stop goes on.
        expect(told(chassis)).toEqual(all(chassis, "runs"));
      }
      expect(await cli.exited()).toBe(0);
      expect(await within(cli.ended, 15_000)).toBe(true);
      await untilEnded(chassis);
      expect(told(chassis)).toEqual(all(chassis, "ended"));
      const hooks = [...cli.output.matchAll(/\[(\w+)\] info hook \{"hook":"(\w+)"\}/g)]
        .map((match) => `${match[1]}.${match[2]}`)
        .filter((hook) => /\.(deactivate|powerOff)$/.test(hook));
      expect(hooks).toEqual(["one.deactivate", "one.powerOff", "two.deactivate", "two.powerOff"]);
      expect(cli.output).not.toContain("crashed");
      expect(cli.output).toContain("rack ends stopped");
    },
    60_000,
  );

  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/guides/running.md#the-processes-of-chassis-devices
  // @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
  // @decision .agents/decisions/261210_142909-chassis-processes.md#tests
  test.skipIf(WINDOWS)(
    "on Linux and macOS, a chassis child whose host is stopped when its rack is killed is still there, and ends with its group once it continues",
    async () => {
      const app = await spawnerApp();
      const report = await newReport(app.dir);
      await writeRack(app, { 1: { name: "one", chassis: true, config: { report, start: SOME } } });
      const cli = startCli(app);
      await cli.waitFor(/rack ends started/);
      const found = await recordsOf(report, (record) => record.at === "powerOn", 1);
      ownRecords(found);
      const child = found[0]?.pid as number;
      process.kill(child, "SIGSTOP");
      cli.kill("SIGKILL");
      await cli.exited();
      await Bun.sleep(500);
      const chassis = chassisOf(found);
      expect(chassis.map(({ what }) => what)).toEqual(namesOf("one"));
      expect(told(chassis)).toEqual(all(chassis, "runs"));
      expect(await within(cli.ended, 100)).toBe(false);
      process.kill(child, "SIGCONT");
      expect(await within(cli.ended, 15_000)).toBe(true);
      await untilEnded(chassis);
      expect(told(chassis)).toEqual(all(chassis, "ended"));
    },
    60_000,
  );

  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/guides/running.md#the-processes-of-chassis-devices
  // @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
  // @decision .agents/decisions/261210_142909-chassis-processes.md#tests
  test.skipIf(!LINUX)(
    "on Linux, a rack that is a subreaper keeps the processes of an ended chassis instance as its zombies, and the device starts again",
    async () => {
      const app = await spawnerApp();
      const report = await newReport(app.dir);
      await writeRack(app, { 1: { name: "one", chassis: true, config: { report, start: SOME } } });
      const cli = new Cli([], app.dir, {}, [
        process.execPath,
        "--preload",
        join(FIXTURES, "chassis", "subreaper.ts"),
        join(ROOT, "src", "cli.ts"),
        "start",
        "--no-watchdog",
      ]);
      clis.push(cli);
      await cli.waitFor(/rack ends started/);
      const [first] = await recordsOf(report, (record) => record.at === "powerOn", 1);
      ownRecords(first === undefined ? [] : [first]);
      const restart = new Cli(["ctl", "restart", "one"], app.dir);
      expect(await restart.exited()).toBe(0);
      const ended = idsOf(first?.started ?? [], STAYING);
      expect(ended.map(({ what }) => `one's ${what}`)).toEqual(namesOf("one").slice(1));
      const states = processStates(ended.map(({ pid }) => pid));
      const groups = groupsOf(ended.map(({ pid }) => pid));
      expect(
        ended.map(({ what, pid }) => `${what} ${states.get(pid)} of ${groups.get(pid)?.ppid}`),
      ).toEqual(ended.map(({ what }) => `${what} zombie of ${cli.process.pid}`));
      const [, second] = await recordsOf(report, (record) => record.at === "powerOn", 2);
      ownRecords(second === undefined ? [] : [second]);
      const status = new Cli(["ctl", "status"], app.dir);
      expect(await status.exited()).toBe(0);
      expect(JSON.parse(status.output)).toEqual([
        expect.objectContaining({ name: "one", state: "online", pid: second?.pid }),
      ]);
      expect(cli.output).not.toContain("process 1,");
      const stop = new Cli(["ctl", "stop"], app.dir);
      expect(await stop.exited()).toBe(0);
      expect(await cli.exited()).toBe(0);
      expect(await within(cli.ended, 15_000)).toBe(true);
    },
    60_000,
  );
});

describe("a host that doesn't lead its process group", () => {
  // The starter leads a group of its own, as the test starts it detached, so that nothing of the
  // test's group is at stake.
  // @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
  // @decision .agents/decisions/261210_142909-chassis-processes.md#tests
  test.skipIf(WINDOWS)(
    "on Linux and macOS, a chassis host started without detached exits with code 1 before it runs a device, and as its channel closes, ends alone: its starter's process group runs on",
    async () => {
      const command = [process.execPath, join(FIXTURES, "chassis", "starter.ts")];
      const starter = Bun.spawn(command, {
        stdio: ["ignore", "pipe", "inherit"],
        detached: true,
      });
      owned.set(starter.pid, command);
      const lines: Record<string, unknown>[] = [];
      const reading = (async () => {
        let text = "";
        for await (const chunk of starter.stdout) {
          text += new TextDecoder().decode(chunk);
          for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n")) {
            lines.push(JSON.parse(text.slice(0, end)) as Record<string, unknown>);
            text = text.slice(end + 1);
          }
        }
      })();
      try {
        // The host's exit and its channel's close come in either order.
        await waitFor(
          () =>
            lines.some((line) => "code" in line) && lines.some((line) => "disconnected" in line),
          15_000,
        );
        const { host, sleeper } = lines[0] as { host: number; sleeper: number };
        owned.set(sleeper, NON_BUN);
        expect(lines.slice(1)).toEqual(
          expect.arrayContaining([
            { disconnected: true },
            {
              code: 1,
              stderr: "racku: a chassis host runs only at the head of a process group of its own",
            },
          ]),
        );
        expect(processState(host)).not.toBe("running");
        await Bun.sleep(200);
        const states = processStates([starter.pid, sleeper]);
        expect([states.get(starter.pid), states.get(sleeper)]).toEqual(["running", "running"]);
        expect(groupsOf([sleeper]).get(sleeper)?.pgid).toBe(starter.pid);
      } finally {
        try {
          process.kill(-starter.pid, "SIGKILL");
        } catch {
          // The group has ended already.
        }
        await starter.exited;
        await reading;
      }
    },
    20_000,
  );
});

describe("a host whose job object can't be made", () => {
  /** The library that the test host's fault `no-job` names, which no system has. */
  const NO_SUCH_LIBRARY = "racku-test-no-such-library.dll";

  // The test host passes racku's host the name of a library that doesn't exist for its job object,
  // so that racku's own dlopen fails, and its own fallback and warning run: the processes of the
  // device then end as Bun's job objects end them, those that a Bun process started without
  // detached, while the program that a shell started, and one started detached, run on, which the
  // test's end ends.
  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#a-host-whose-job-object-cant-be-made
  // @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#observation
  // @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#tests
  test.skipIf(!WINDOWS)(
    "on Windows, a chassis host whose job object can't be made warns once, with the call that failed and its error, runs its device, and at the instance's end the processes that Bun processes started without detached end, while the program that a shell started and a process started detached run on",
    async () => {
      setSeams({
        command: [
          process.execPath,
          "--no-env-file",
          `--config=${join(ROOT, "src", "chassis", "empty-bunfig.toml")}`,
          join(FIXTURES, "chassis", "host.ts"),
          "no-job",
        ],
      });
      const { running, rec } = await startRack(
        { slots: { 1: slot(SPAWNER, { form: "chassis" }) } },
        { hookTimeout: HOOK_MS },
      );
      const child = running.status()[0]?.pid as number;
      expect(await running.call("spawner.spawner", "pid", undefined)).toBe(child);
      const warnings = rec.logs.filter((entry) =>
        entry.message.startsWith(`process ${child}: its job object`),
      );
      expect(warnings).toHaveLength(1);
      const error = (warnings[0]?.data as { error?: unknown } | undefined)?.error;
      expect(typeof error === "string" && error.includes(NO_SUCH_LIBRARY)).toBe(true);
      // Before the boot answered, so under the path of the device's file.
      expect(warnings[0]).toEqual({
        time: expect.any(Number),
        level: "warn",
        device: join(FIXTURES, "chassis", "spawner.ts"),
        message: `process ${child}: its job object couldn't be made, so the processes that its device starts through other programs, and those started detached, can outlive the instance: dlopen failed: ${error}`,
        data: { pid: child, call: "dlopen", error },
      });
      const started = await startAll(running, ["spawn", "non-bun", "shell", "spawn+detached"]);
      await running.stop();
      expect(processState(child)).not.toBe("running");
      const ending = idsOf(started, ["spawn", "non-bun", "shell"]).filter(
        ({ what }) => what !== "shell's program",
      );
      // Bun's job objects end them a moment after the child, which the rack doesn't wait for.
      await waitUntil(() => told(ending).every((line) => line.endsWith(" ended")), 10_000);
      expect(told(idsOf(started, ["spawn", "non-bun", "shell", "spawn+detached"]))).toEqual([
        "spawn ended",
        "non-bun ended",
        "shell ended",
        "shell's program runs",
        "spawn+detached runs",
      ]);
    },
    30_000,
  );
});

describe("Bun's no-orphans mode", () => {
  // In no-orphans mode, a Bun process that the device starts would carry the mode too, and end
  // when its parent, the child, ends. On Windows, such a process outlives its instance only when
  // it broke away from the job object that the child made for itself.
  // @doc docs/reference/limits.md#chassis-devices
  // @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
  // @decision .agents/decisions/261211_025602-chassis-details.md#buns-options-in-the-child
  // @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#tests
  test.each([
    ["BUN_FEATURE_FLAG_NO_ORPHANS", "1"],
    ["BUN_OPTIONS", "--no-orphans"],
  ])(
    "a rack whose environment has %s=%s starts its chassis children without Bun's no-orphans mode: a Bun process that a device starts detached, or on Windows one that breaks away from the job, outlives its instance",
    async (name, value) => {
      process.env[name] = value;
      let started: Awaited<ReturnType<typeof startRack>>;
      try {
        started = await startRack(
          { slots: { 1: slot(SPAWNER, { form: "chassis" }) } },
          { hookTimeout: HOOK_MS },
        );
      } finally {
        delete process.env[name];
      }
      const { running } = started;
      const child = running.status()[0]?.pid as number;
      const leaving = await startAll(running, LEAVING_BUN);
      await running.restart("spawner");
      expect(processState(child)).not.toBe("running");
      // A process in the mode ends within milliseconds of its parent's end.
      await Bun.sleep(500);
      const seen = idsOf(leaving, LEAVING_BUN);
      expect(told(seen)).toEqual(all(seen, "runs"));
    },
    30_000,
  );
});
