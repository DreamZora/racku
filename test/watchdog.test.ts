/**
 * Tests for the watchdog: the event-loop watchdog of every device, the watchdogs that devices
 * feed from their work loops, what a bite does, and how the watchdogs are reported.
 *
 * @decision .agents/decisions/261117_062959-watchdog.md#two-kinds-of-watchdog
 * @decision .agents/decisions/261117_062959-watchdog.md#feeding-and-checking
 * @decision .agents/decisions/261117_062959-watchdog.md#biting
 * @decision .agents/decisions/261117_062959-watchdog.md#configuration-and-observation
 * @decision .agents/decisions/261224_082911-watchdogs-armed-in-a-second.md#decision
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type RackHandle, slot } from "racku";
import { checkTicks } from "../src/instance.ts";
import { crashWindow } from "../src/rack.ts";
import { LONGEST_TIMER } from "../src/timers.ts";
import {
  Cli,
  errorOf,
  type TempApp,
  tempApp,
  useControlDir,
  useRacks,
  waitFor,
} from "./fixtures/app.ts";
import { type BlockingPipe, blockingPipe } from "./fixtures/pipe.ts";

const startRack = useRacks();
useControlDir();

const apps: TempApp[] = [];
const processes: Cli[] = [];
const pipes: BlockingPipe[] = [];
afterEach(async () => {
  await Promise.all(processes.splice(0).map((cli) => cli.stop()));
  for (const pipe of pipes.splice(0)) await pipe.close();
  await Promise.all(apps.splice(0).map((app) => app.remove()));
});

/** A pipe that blocks the thread reading it until the test releases it, or the test ends. */
async function pipeIn(created: TempApp): Promise<BlockingPipe> {
  const pipe = await blockingPipe(created.dir);
  pipes.push(pipe);
  return pipe;
}

const CONNECTORS = `import { connector, rpc } from "racku";
import * as v from "valibot";

export const Probe = connector("demo.probe/v1", {
  inc: rpc(v.undefined(), v.number()),
  hang: rpc(v.picklist(["busy", "microtask"]), v.number()),
  block: rpc(v.number(), v.number()),
  read: rpc(v.string(), v.string()),
  starve: rpc(v.undefined(), v.null()),
  notes: rpc(v.undefined(), v.array(v.string())),
});
`;

/**
 * A device that can hang in every way a watchdog has to catch. `activate` is the body of its
 * `activate(ctx, scope)` hook, with `starved` and `notes` in scope.
 */
function probe(options: { activate?: string; deactivate?: string; version?: string } = {}) {
  return `import { readFileSync } from "node:fs";
import { device } from "racku";
import { Probe } from "../connectors.ts";

const VERSION = "${options.version ?? "v1"}";
let n = 0;
let starved = false;
const notes: string[] = [];

export default device({
  model: "probe",
  provides: { probe: Probe },
  powerOn: () => ({
    probe: {
      inc: () => ++n,
      hang(kind) {
        if (kind === "busy") for (;;) {}
        const spin = (): Promise<void> => Promise.resolve().then(spin);
        void spin();
        return 0;
      },
      block(ms) {
        const until = performance.now() + ms;
        while (performance.now() < until) {}
        return ms;
      },
      read: (path) => readFileSync(path, "utf8") + VERSION,
      starve() {
        starved = true;
        return null;
      },
      notes: () => notes,
    },
  }),
  activate(ctx, scope) {
${options.activate ?? ""}
  },
  async deactivate() {
${options.deactivate ?? ""}
  },
});
`;
}

/** Feeds a 1 s watchdog named "poller" every 100 ms until `starve` is called. */
const POLLER = `    const dog = scope.watchdog(1_000, "poller");
    scope.every(100, () => {
      if (!starved) dog.feed();
    });`;

async function app(device: string): Promise<TempApp> {
  const created = await tempApp();
  apps.push(created);
  await created.write("connectors.ts", CONNECTORS);
  await created.write("devices/probe.ts", device);
  return created;
}

const RACK = { slots: { 1: slot("./devices/probe.ts") } };

/** The first device's status. */
function probeStatus(running: RackHandle) {
  const [status] = running.status();
  if (status === undefined) throw new Error("the rack has no device");
  return status;
}

async function online(running: RackHandle): Promise<void> {
  await waitFor(() => probeStatus(running).state === "online", 10_000);
}

// @doc docs/guides/faults.md#hangs-and-watchdogs
describe("the event-loop watchdog", () => {
  // README.md, "Hangs and watchdogs".
  test("a device whose event loop stays blocked is reset, and its calls in flight fail with RACK_DEVICE_FAULT", async () => {
    const created = await app(probe());
    const { running, rec } = await startRack(RACK, { baseDir: created.dir, watchdog: 1_000 });
    await running.call("probe.probe", "inc", undefined);
    const started = performance.now();
    const error = await errorOf(running.call("probe.probe", "hang", "busy"));
    const elapsed = performance.now() - started;
    expect([error.code, error.message]).toEqual([
      "RACK_DEVICE_FAULT",
      'probe: watchdog "event loop" was not fed for 1000 ms',
    ]);
    // Between 1 and 1.25 timeouts after the last feed, which came at most 125 ms before the hang.
    expect(elapsed).toBeGreaterThan(800);
    expect(elapsed).toBeLessThan(3_000);
    await online(running);
    // A fresh instance: its count starts again.
    expect(await running.call("probe.probe", "inc", undefined)).toBe(1);
    expect(probeStatus(running)).toMatchObject({
      crashes: 1,
      error: {
        code: "RACK_DEVICE_FAULT",
        data: { watchdog: "event loop", timeout: 1000 },
      },
    });
    expect(rec.events).toContainEqual(
      expect.objectContaining({
        type: "fault",
        device: "probe",
        reset: true,
        error: expect.objectContaining({ data: { watchdog: "event loop", timeout: 1000 } }),
      }),
    );
  });

  test("an endless chain of microtasks starves the event loop, and the watchdog resets the device", async () => {
    const created = await app(probe());
    const { running } = await startRack(RACK, { baseDir: created.dir, watchdog: 1_000 });
    await running.call("probe.probe", "hang", "microtask").catch(() => undefined);
    await waitFor(() => probeStatus(running).crashes === 1, 5_000);
    await online(running);
    expect(await running.call("probe.probe", "inc", undefined)).toBe(1);
  });

  /** Work of 20 ms per call, by eight callers, for longer than the watchdog's timeout. */
  const BUSY = { ms: 20, callers: 8, lasts: 2_500 };

  /** An `activate` whose timer counts its ticks, and keeps the longest gap between two of them. */
  const TICKER = `    let last = performance.now();
    const ticks = { count: 0, gap: 0 };
    scope.every(50, () => {
      const now = performance.now();
      ticks.count++;
      ticks.gap = Math.max(ticks.gap, now - last);
      last = now;
      notes[0] = JSON.stringify(ticks);
    });`;

  /** Checks that a device wasn't reset, and that its timer ran all the while. */
  async function ran(running: RackHandle, name: string): Promise<void> {
    const status = running.status().find((entry) => entry.name === name);
    expect(status).toMatchObject({ state: "online", crashes: 0 });
    const [noted = "{}"] = (await running.call(`${name}.probe`, "notes", undefined)) as string[];
    const { count, gap } = JSON.parse(noted);
    // A tick is late by the calls of one turn of the event loop, not by all of them.
    expect(gap).toBeLessThan(1_000);
    expect(count).toBeGreaterThan(20);
  }

  // @doc docs/reference/limits.md#queues-and-backlogs
  test("a device that works on calls without a pause isn't taken for one that hangs, and its timers run", async () => {
    const created = await app(probe({ activate: TICKER }));
    const { running } = await startRack(RACK, { baseDir: created.dir, watchdog: 1_000 });
    const until = performance.now() + BUSY.lasts;
    const caller = async () => {
      while (performance.now() < until) await running.call("probe.probe", "block", BUSY.ms);
    };
    const calls = Promise.all(Array.from({ length: BUSY.callers }, caller));
    // The rack's requests reach the device too, between two calls.
    await Bun.sleep(500);
    const asked = performance.now();
    expect((await running.metrics()).devices.map((entry) => entry.device)).toEqual(["probe"]);
    expect(performance.now() - asked).toBeLessThan(1_000);
    await calls;
    await ran(running, "probe");
  });

  // One of the two always has a message that waits: the provider a call, or the consumer a result.
  test.each([
    ["the calls of another one", { provider: BUSY.ms, consumer: 0 }],
    ["the results of another one", { provider: 0, consumer: BUSY.ms }],
  ])(
    "a device that works on %s without a pause isn't taken for one that hangs either, and its timers run",
    async (_, ms) => {
      const created = await app(probe({ activate: TICKER }));
      await created.write(
        "devices/caller.ts",
        `import { device } from "racku";
import * as v from "valibot";
import { Probe } from "../connectors.ts";

const block = (ms: number) => {
  const until = performance.now() + ms;
  while (performance.now() < until) {}
  return ms;
};
const notes: string[] = [];

export default device({
  model: "caller",
  config: v.object({ provider: v.number(), consumer: v.number() }),
  needs: { probe: Probe },
  provides: { probe: Probe },
  powerOn: ({ ports, config }) => ({
    probe: {
      async inc() {
        const until = performance.now() + ${BUSY.lasts};
        let calls = 0;
        const caller = async () => {
          while (performance.now() < until) {
            await ports.probe.block(config.provider);
            block(config.consumer);
            calls++;
          }
        };
        await Promise.all(Array.from({ length: ${BUSY.callers} }, caller));
        return calls;
      },
      hang: () => 0,
      block,
      read: () => "",
      starve: () => null,
      notes: () => notes,
    },
  }),
  activate(ctx, scope) {
${TICKER}
  },
});
`,
      );
      const { running } = await startRack(
        {
          slots: { 1: slot("./devices/probe.ts"), 2: slot("./devices/caller.ts", { config: ms }) },
        },
        { baseDir: created.dir, watchdog: 1_000 },
      );
      expect(await running.call("caller.probe", "inc", undefined)).toBeGreaterThan(50);
      await ran(running, "probe");
      await ran(running, "caller");
    },
  );
});

// @doc docs/guides/faults.md#hangs-and-watchdogs
describe("device watchdogs", () => {
  // README.md, "Hangs and watchdogs".
  test("a work loop that stops feeding its watchdog gets the device reset, with the watchdog named in the error", async () => {
    const created = await app(probe({ activate: POLLER }));
    const { running } = await startRack(RACK, { baseDir: created.dir, watchdog: 1_000 });
    await running.call("probe.probe", "inc", undefined);
    // Fed for 2 s, neither watchdog bites: the Worker host feeds the event loop's too.
    await Bun.sleep(2_000);
    expect(probeStatus(running)).toMatchObject({ state: "online", crashes: 0 });
    await running.call("probe.probe", "starve", undefined);
    await waitFor(() => probeStatus(running).crashes === 1, 5_000);
    expect(probeStatus(running).error).toEqual({
      code: "RACK_DEVICE_FAULT",
      message: 'probe: watchdog "poller" was not fed for 1000 ms',
      data: { watchdog: "poller", timeout: 1000 },
    });
    await online(running);
    // The new instance arms its own watchdog and feeds it.
    expect(await running.call("probe.probe", "inc", undefined)).toBe(1);
    await Bun.sleep(1_500);
    expect(probeStatus(running)).toMatchObject({ state: "online", crashes: 1 });
  }, 15_000);

  // @doc docs/reference/limits.md#supervision-and-history
  test("scope.watchdog takes at least 1 000 ms, arms at most 16, and numbers the unnamed ones", async () => {
    const activate = `    for (const ms of [999, Number.NaN]) {
      try {
        scope.watchdog(ms);
      } catch (error) {
        notes.push(\`\${(error as Error).name}: \${(error as Error).message}\`);
      }
    }
    const dogs = [scope.watchdog(60_000), scope.watchdog(60_000, "named"), scope.watchdog(60_000)];
    for (let i = 3; i < 16; i++) dogs.push(scope.watchdog(60_000, \`extra \${i}\`));
    try {
      scope.watchdog(60_000);
    } catch (error) {
      notes.push(\`\${(error as Error).name}: \${(error as Error).message}\`);
    }
    dogs[1]?.cancel();
    dogs.push(scope.watchdog(60_000, "after cancel"));
    scope.every(100, () => {
      for (const dog of dogs) dog.feed();
    });`;
    const created = await app(probe({ activate }));
    const { running } = await startRack(RACK, { baseDir: created.dir });
    expect(await running.call("probe.probe", "notes", undefined)).toEqual([
      "RangeError: a watchdog timeout must be at least 1000 ms, got 999",
      "RangeError: a watchdog timeout must be at least 1000 ms, got NaN",
      "RangeError: at most 16 watchdogs can be armed at once",
    ]);
    const names = probeStatus(running).watchdogs.map((watchdog) => watchdog.name);
    expect(names.slice(0, 3)).toEqual(["event loop", "watchdog 1", "watchdog 3"]);
    expect(names).not.toContain("named");
    expect(names.at(-1)).toBe("after cancel");
    expect(names).toHaveLength(17);
  });

  // @doc docs/reference/limits.md#supervision-and-history
  // @decision .agents/decisions/261224_082911-watchdogs-armed-in-a-second.md#decision
  test("a device that arms and cancels watchdogs without a pause tells the rack of the first 100 in a second, and of one that stays armed as that ends", async () => {
    // The device counts what its Worker host posts on the control port, and the timers it starts.
    const activate = `    const told = { armed: 0, cancelled: 0, timers: 0 };
    const send = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (...args) {
      if (args[0]?.op === "watchdog") told[args[0].armed ? "armed" : "cancelled"]++;
      return send.apply(this, args);
    };
    const start = setTimeout;
    globalThis.setTimeout = (...args) => {
      told.timers++;
      return start(...args);
    };
    for (let i = 0; i < 10_000; i++) scope.watchdog(60_000, "job").cancel();
    scope.watchdog(60_000, "stays");
    notes.push(JSON.stringify(told));`;
    const created = await app(probe({ activate }));
    const { running } = await startRack(RACK, { baseDir: created.dir });
    expect(await running.call("probe.probe", "notes", undefined)).toEqual([
      JSON.stringify({ armed: 100, cancelled: 100, timers: 1 }),
    ]);
    const names = () => probeStatus(running).watchdogs.map((watchdog) => watchdog.name);
    await waitFor(() => names().length > 1, 5_000);
    expect(names()).toEqual(["event loop", "stays"]);
  });

  // @decision .agents/decisions/261224_082911-watchdogs-armed-in-a-second.md#decision
  test("a watchdog that waits for a second's end comes first in the next one, while the device goes on arming others", async () => {
    // The loop spans the end of a second, so the rack hears of 100 twice, of the 101st first among
    // the later ones, and of the last as the next second ends.
    const activate = `    const begun = performance.now();
    const told = [];
    const at = { waits: 0, stays: 0 };
    const send = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (...args) {
      const armed = args[0]?.op === "watchdog" ? args[0].armed : undefined;
      if (armed !== undefined) told.push(armed.name);
      if (armed?.name in at) at[armed.name] = performance.now() - begun;
      if (armed?.name === "stays") notes.push(JSON.stringify({ first: told.indexOf("waits"), told: told.length, at }));
      return send.apply(this, args);
    };
    for (let i = 0; i < 100; i++) scope.watchdog(60_000, "job").cancel();
    scope.watchdog(60_000, "waits");
    while (performance.now() < begun + 1_500) scope.watchdog(60_000, "job").cancel();
    scope.watchdog(60_000, "stays");`;
    const created = await app(probe({ activate }));
    const { running } = await startRack(RACK, { baseDir: created.dir });
    const notes = async () => (await running.call("probe.probe", "notes", undefined)) as string[];
    await waitFor(async () => (await notes()).length > 0, 5_000);
    const { first, told, at } = JSON.parse((await notes())[0] as string);
    expect({ first, told }).toEqual({ first: 100, told: 201 });
    expect(at.waits).toBeGreaterThan(990);
    expect(at.stays).toBeGreaterThan(1_990);
  });

  // @decision .agents/decisions/261224_082911-watchdogs-armed-in-a-second.md#decision
  test("a watchdog armed after 100 others in the same second bites too, and while the device blocks its event loop, only once that runs again", async () => {
    const activate = `    scope.after(50, () => {
      for (let i = 0; i < 100; i++) scope.watchdog(1_000, "job").cancel();
      scope.watchdog(1_000, "late");
      const until = performance.now() + 1_400;
      while (performance.now() < until) {}
      ctx.log.info("runs again");
    });`;
    const created = await app(probe({ activate }));
    const { running, rec } = await startRack(RACK, { baseDir: created.dir });
    await waitFor(() => probeStatus(running).crashes === 1, 5_000);
    expect(probeStatus(running).error?.data).toEqual({ watchdog: "late", timeout: 1_000 });
    const ran = rec.logs.find((entry) => entry.message === "runs again")?.time;
    expect(Date.now() - (ran ?? Number.NaN)).toBeGreaterThan(990);
  });

  // @decision .agents/decisions/261224_082911-watchdogs-armed-in-a-second.md#decision
  test("a device that cancels its watchdogs, and then blocks for longer than their timeout, isn't reset", async () => {
    const activate = `    scope.after(50, () => {
      for (let i = 0; i < 101; i++) scope.watchdog(1_000, "job").cancel();
      const until = performance.now() + 1_400;
      while (performance.now() < until) {}
      notes.push("blocked");
    });`;
    const created = await app(probe({ activate }));
    const { running } = await startRack(RACK, { baseDir: created.dir });
    await Bun.sleep(100);
    expect(await running.call("probe.probe", "notes", undefined)).toEqual(["blocked"]);
    await Bun.sleep(100);
    expect(probeStatus(running)).toMatchObject({ state: "online", crashes: 0 });
    expect(probeStatus(running).watchdogs.map((watchdog) => watchdog.name)).toEqual(["event loop"]);
  });

  // The guide's example.
  // @doc docs/reference/limits.md#supervision-and-history
  // @decision .agents/decisions/261224_082911-watchdogs-armed-in-a-second.md#decision
  test("while the device blocks its event loop, a watchdog bites that the rack knows already, such as one fed from a timer, and not one that waits", async () => {
    const activate = `    const loop = scope.watchdog(1_000, "loop");
    scope.every(250, () => loop.feed());
    scope.after(600, () => {
      for (let i = 0; i < 100; i++) scope.watchdog(1_000, "job").cancel();
      scope.watchdog(1_000, "blocking job");
      ctx.log.info("blocks");
      for (;;) {}
    });`;
    const created = await app(probe({ activate }));
    const { running, rec } = await startRack(RACK, { baseDir: created.dir });
    await waitFor(() => rec.logs.some((entry) => entry.message === "blocks"), 5_000);
    expect(probeStatus(running).watchdogs.map((watchdog) => watchdog.name)).toEqual([
      "event loop",
      "loop",
    ]);
    await waitFor(() => probeStatus(running).crashes === 1, 5_000);
    expect(probeStatus(running).error?.data).toEqual({ watchdog: "loop", timeout: 1_000 });
  });

  // @decision .agents/decisions/261224_082911-watchdogs-armed-in-a-second.md#decision
  test("the rack hears of a watchdog that waits also when the timer for the second's end runs early", async () => {
    // The device makes the first timer that its Worker host starts for a watchdog run 900 ms early.
    // Nothing waits then, and "late" waits after it, for the end of the same second.
    const activate = `    const ends = [];
    let arming = false;
    const start = setTimeout;
    globalThis.setTimeout = (task, ms, ...rest) => {
      if (arming) ends.push(performance.now() + ms);
      return start(task, arming && ends.length === 1 ? ms - 900 : ms, ...rest);
    };
    const arm = (name) => {
      arming = true;
      const watchdog = scope.watchdog(60_000, name);
      arming = false;
      return watchdog;
    };
    for (let i = 0; i < 101; i++) arm("job").cancel();
    start(() => {
      arm("late");
      notes.push(JSON.stringify({ timers: ends.length, apart: ends[1] - ends[0] }));
    }, 200);`;
    const created = await app(probe({ activate }));
    const { running } = await startRack(RACK, { baseDir: created.dir });
    const names = () => probeStatus(running).watchdogs.map((watchdog) => watchdog.name);
    await waitFor(() => names().length > 1, 5_000);
    expect(names()).toEqual(["event loop", "late"]);
    const [note] = (await running.call("probe.probe", "notes", undefined)) as string[];
    const { timers, apart } = JSON.parse(note as string);
    expect(timers).toBe(2);
    expect(Math.abs(apart)).toBeLessThan(100);
  });

  // @decision .agents/decisions/261224_082911-watchdogs-armed-in-a-second.md#decision
  test("the rack hears at once of every watchdog of a device that arms fewer than 100 in each second", async () => {
    const activate = `    let told = 0;
    const { postMessage } = MessagePort.prototype;
    MessagePort.prototype.postMessage = function (...args) {
      if (args[0]?.op === "watchdog" && args[0].armed) told++;
      return postMessage.apply(this, args);
    };
    const jobs = (count) => {
      for (let i = 0; i < count; i++) scope.watchdog(60_000, "job").cancel();
    };
    jobs(60);
    scope.after(800, () => jobs(39));
    // In the next second, though less than one after the second jobs.
    scope.after(1_200, () => {
      jobs(60);
      notes.push(String(told));
    });`;
    const created = await app(probe({ activate }));
    const { running } = await startRack(RACK, { baseDir: created.dir });
    const notes = async () => (await running.call("probe.probe", "notes", undefined)) as string[];
    await waitFor(async () => (await notes()).length > 0, 5_000);
    expect(await notes()).toEqual(["159"]);
  });

  // @decision .agents/decisions/261224_082911-watchdogs-armed-in-a-second.md#decision
  test("a device that cancels a watchdog that the rack knows, while another one waits, and then blocks for longer than its timeout isn't reset", async () => {
    const activate = `    scope.after(50, () => {
      const known = scope.watchdog(1_000, "known");
      for (let i = 0; i < 100; i++) scope.watchdog(1_000, "job").cancel();
      const waits = scope.watchdog(1_000, "waits");
      known.cancel();
      const until = performance.now() + 1_400;
      while (performance.now() < until) {}
      waits.cancel();
      notes.push("blocked");
    });`;
    const created = await app(probe({ activate }));
    const { running } = await startRack(RACK, { baseDir: created.dir });
    const notes = async () => (await running.call("probe.probe", "notes", undefined)) as string[];
    await waitFor(async () => (await notes()).length > 0, 5_000);
    expect(probeStatus(running)).toMatchObject({ state: "online", crashes: 0 });
    expect(probeStatus(running).watchdogs.map((watchdog) => watchdog.name)).toEqual(["event loop"]);
  });

  test("cancel() disarms a watchdog", async () => {
    const activate = `    scope.watchdog(1_000, "job").cancel();`;
    const created = await app(probe({ activate }));
    const { running } = await startRack(RACK, { baseDir: created.dir });
    await Bun.sleep(1_800);
    expect(probeStatus(running)).toMatchObject({ state: "online", crashes: 0 });
    expect(probeStatus(running).watchdogs.map((watchdog) => watchdog.name)).toEqual(["event loop"]);
  });

  test("watchdogs disarm when deactivate starts, so a slow deactivate during a swap doesn't trip them", async () => {
    // A deactivate that blocks the event loop longer than the watchdog's timeout: hookTimeout
    // bounds it, not the watchdog.
    const deactivate =
      "    const until = performance.now() + 1_600;\n    while (performance.now() < until) {}";
    const created = await app(probe({ activate: POLLER, deactivate }));
    const { running, rec } = await startRack(RACK, { baseDir: created.dir, watchdog: 1_000 });
    await created.write("devices/probe.ts", probe({ activate: POLLER, deactivate, version: "v2" }));
    const [result] = await running.reload();
    expect([result?.mode, result?.error]).toEqual(["hot", undefined]);
    expect(rec.events.filter((event) => event.type === "fault")).toEqual([]);
    expect(probeStatus(running)).toMatchObject({ state: "online", crashes: 0 });
  });
});

// @doc docs/guides/faults.md#hangs-and-watchdogs
describe("biting", () => {
  // README.md, "Hangs and watchdogs".
  // @doc docs/guides/updates.md#fallback
  test("a device that hangs on probation falls back to its known-good firmware", async () => {
    const created = await app(probe());
    const { running } = await startRack(RACK, { baseDir: created.dir, watchdog: 1_000 });
    const good = probeStatus(running).firmware;
    const hangs = "    scope.after(50, () => {\n      for (;;) {}\n    });";
    await created.write("devices/probe.ts", probe({ activate: hangs, version: "v2" }));
    const [result] = await running.reload();
    expect(result?.error).toBeUndefined();
    // status() shows the fallback's instance as the rack installs it, and the history records
    // the fallback once the install is done, so the test waits for the record.
    await waitFor(() => running.history("probe")[0]?.cause === "fallback", 5_000);
    expect(probeStatus(running)).toMatchObject({
      state: "degraded",
      firmware: good,
      knownGood: good,
      error: { data: { watchdog: "event loop", timeout: 1000 } },
    });
    expect(running.history("probe")[0]).toMatchObject({
      cause: "fallback",
      to: good,
      error: { data: { watchdog: "event loop", timeout: 1000 } },
    });
    expect(await running.call("probe.probe", "inc", undefined)).toBe(1);
  });

  test("a device that hangs again after every reset ends up faulted", async () => {
    const hangs = "    scope.after(50, () => {\n      for (;;) {}\n    });";
    const created = await app(probe({ activate: hangs }));
    const { running, rec } = await startRack(RACK, { baseDir: created.dir, watchdog: 1_000 });
    await waitFor(() => probeStatus(running).state === "faulted", 15_000);
    const faults = rec.events.filter((event) => event.type === "fault");
    expect(faults.map((event) => event.type === "fault" && event.reset)).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(probeStatus(running).crashes).toBe(4);
  }, 20_000);

  test("a Worker stuck in native code faults its slot once hookTimeout passes, and a swap brings the device back", async () => {
    const created = await app(probe());
    const pipe = await pipeIn(created);
    const { running, rec } = await startRack(RACK, {
      baseDir: created.dir,
      watchdog: 1_000,
      hookTimeout: 1_000,
    });
    // Reading a pipe that nothing writes to blocks the Worker's thread inside a system call.
    const read = running.call("probe.probe", "read", pipe.path);
    expect((await errorOf(read)).code).toBe("RACK_DEVICE_FAULT");
    expect(probeStatus(running).state).toBe("resetting");
    await waitFor(() => probeStatus(running).state === "faulted", 5_000);
    expect(rec.logs.map((entry) => entry.message)).toContainEqual(
      expect.stringContaining("its thread is stuck in native code"),
    );
    // The thread returns once the pipe is released, but the slot stays faulted.
    await pipe.release();
    await Bun.sleep(300);
    expect(probeStatus(running).state).toBe("faulted");
    await running.swap("probe");
    expect(probeStatus(running).state).toBe("online");
    expect(await running.call("probe.probe", "inc", undefined)).toBe(1);
  }, 15_000);

  test("an update stuck in native code on probation doesn't become known-good while the rack waits for it", async () => {
    const created = await app(probe());
    const pipe = await pipeIn(created);
    // Probation would end during the wait for the stuck thread: at 1.5 s, between the bite
    // after 1 to 1.25 s and the end of hookTimeout after 2 to 2.25 s.
    const { running } = await startRack(RACK, {
      baseDir: created.dir,
      watchdog: 1_000,
      hookTimeout: 1_000,
      probation: 1_500,
    });
    const good = probeStatus(running).firmware;
    const stuck = `    scope.after(50, () => readFileSync(${JSON.stringify(pipe.path)}));`;
    await created.write("devices/probe.ts", probe({ activate: stuck, version: "v2" }));
    await running.reload();
    await waitFor(() => probeStatus(running).state === "faulted", 5_000);
    expect(probeStatus(running).knownGood).toBe(good);
    await pipe.release();
  }, 15_000);

  // @doc docs/guides/faults.md#crashes
  // @doc docs/reference/reports.md#status
  test("the window of the crash limit is 60 s, or four times the longest watchdog timeout", () => {
    expect([crashWindow(0), crashWindow(10_000), crashWindow(15_000)]).toEqual([
      60_000, 60_000, 60_000,
    ]);
    expect(crashWindow(20_000)).toBe(80_000);
  });

  // @doc docs/reference/limits.md#supervision-and-history
  // @doc docs/reference/reports.md#status
  // @decision .agents/decisions/261224_082911-watchdogs-armed-in-a-second.md#decision
  test("a watchdog of 20 s widens the window of the crash limit once the rack knows it, and not while it waits", async () => {
    // Each instance crashes 50 ms after it armed one, past 100 others or not.
    const crashes = (others: number) => `    scope.after(0, () => {
      for (let i = 0; i < ${others}; i++) scope.watchdog(1_000, "job").cancel();
      scope.watchdog(20_000, "long job");
      setTimeout(() => { throw new Error("a crash"); }, 50);
    });`;
    const windows = [0, 100].map(async (others) => {
      const created = await app(probe({ activate: crashes(others) }));
      const { running, rec } = await startRack(RACK, { baseDir: created.dir });
      await waitFor(() => probeStatus(running).state === "faulted", 10_000);
      const messages = rec.logs.map((entry) => entry.message);
      return messages.filter((message) => message.includes(" faulted after "));
    });
    expect(await Promise.all(windows)).toEqual([
      ["probe faulted after 4 crashes within 80 s"],
      ["probe faulted after 4 crashes within 60 s"],
    ]);
  }, 20_000);
});

// @doc docs/guides/faults.md#hangs-and-watchdogs
describe("configuration and observation", () => {
  // README.md, "Hangs and watchdogs".
  // @doc docs/reference/reports.md#status
  test("status() lists each device's watchdogs, and metrics() its event-loop delay", async () => {
    const activate = `    const dog = scope.watchdog(5_000, "poller");
    scope.every(100, () => dog.feed());`;
    const created = await app(probe({ activate }));
    const { running } = await startRack(RACK, { baseDir: created.dir, watchdog: 2_000 });
    const before = Date.now();
    await Bun.sleep(1_500);
    const watchdogs = probeStatus(running).watchdogs;
    expect(watchdogs.map(({ name, timeout }) => [name, timeout])).toEqual([
      ["event loop", 2000],
      ["poller", 5000],
    ]);
    // The event loop's watchdog is checked every 500 ms: its last feed is recent.
    expect(watchdogs[0]?.lastFed).toBeGreaterThanOrEqual(before);
    await running.call("probe.probe", "block", 400);
    // The late tick runs after the call returns; give it the time to.
    await Bun.sleep(300);
    const [entry] = (await running.metrics()).devices;
    expect(entry?.loop.maxDelayMs).toBeGreaterThanOrEqual(100);
    expect(entry?.loop.delayMs).toBeGreaterThanOrEqual(0);
  });

  test("watchdog: 0 turns off every watchdog, and a hung device then holds its calls until they time out", async () => {
    const activate = `    scope.watchdog(1_000, "never fed");`;
    const created = await app(probe({ activate }));
    // Stopping waits for the hung device's hooks and calls: keep those waits short.
    const { running } = await startRack(RACK, {
      baseDir: created.dir,
      watchdog: 0,
      hookTimeout: 1_000,
      drainTimeout: 1_000,
    });
    const error = await errorOf(running.call("probe.probe", "hang", "busy", { timeout: 1_500 }));
    expect(error.code).toBe("RACK_TIMEOUT");
    expect(probeStatus(running)).toMatchObject({ state: "online", crashes: 0, watchdogs: [] });
  });

  // @doc docs/reference/limits.md#timeouts
  test("a timeout longer than four of a timer's longest delays doesn't bite soon after a hang", async () => {
    // About 116 days. A quarter of it is longer than a timer can wait, and a timer given such a
    // delay runs after 1 ms, so a timer that waited a quarter for each check would bite within
    // milliseconds.
    const long = 10_000_000_000;
    const created = await app(probe({ activate: `    scope.watchdog(${long}, "long");` }));
    const { running } = await startRack(RACK, { baseDir: created.dir, watchdog: long });
    expect(await running.call("probe.probe", "block", 300)).toBe(300);
    await Bun.sleep(100);
    expect(probeStatus(running)).toMatchObject({ state: "online", crashes: 0 });
    expect(probeStatus(running).watchdogs.map(({ name, timeout }) => [name, timeout])).toEqual([
      ["event loop", long],
      ["long", long],
    ]);
  });

  // @doc docs/reference/limits.md#timeouts
  // @doc docs/guides/faults.md#hangs-and-watchdogs
  // @decision .agents/decisions/261210_222347-long-timeouts.md#tests
  test("every check of a watchdog waits a quarter of its timeout, in ticks that a timer can wait", () => {
    // Up to four of a timer's longest delays, a quarter passes in one tick, as it always did.
    expect(checkTicks(10_000)).toEqual({ ticks: 1, every: 2_500 });
    expect(checkTicks(4 * LONGEST_TIMER)).toEqual({ ticks: 1, every: LONGEST_TIMER });
    expect(checkTicks(10_000_000_000)).toEqual({ ticks: 2, every: 1_250_000_000 });
    const timeouts = [1_000, 4 * LONGEST_TIMER + 4, 1e12, 3.3e14, Number.MAX_SAFE_INTEGER];
    for (const timeout of timeouts) {
      const { ticks, every } = checkTicks(timeout);
      expect(Number.isInteger(ticks) && ticks >= 1).toBe(true);
      expect(every).toBeLessThanOrEqual(LONGEST_TIMER);
      // Four checks span the timeout, so the watchdog bites between 1 and 1.25 times it.
      expect(Math.abs(4 * ticks * every - timeout) / timeout).toBeLessThan(1e-9);
    }
    // A timer drops a delay's fraction, so each tick is a whole number of milliseconds, rounded
    // up: four checks span at least the timeout, and less than 4 ms more for each tick of a
    // quarter, where a fraction dropped would let a watchdog bite before its timeout.
    for (const timeout of [1_001, 1_003.6, 1e12]) {
      const { ticks, every } = checkTicks(timeout);
      expect(Number.isInteger(every)).toBe(true);
      expect(every).toBeLessThanOrEqual(LONGEST_TIMER);
      expect(4 * ticks * every).toBeGreaterThanOrEqual(timeout);
      expect(4 * ticks * every - timeout).toBeLessThan(4 * ticks);
    }
    expect(checkTicks(1_001)).toEqual({ ticks: 1, every: 251 });
    expect(checkTicks(1_003.6)).toEqual({ ticks: 1, every: 251 });
  });

  // @doc docs/reference/api.md#start
  test("the start option watchdog is 0 or at least 1 000 ms", async () => {
    const created = await app(probe());
    const error = await errorOf(startRack(RACK, { baseDir: created.dir, watchdog: 500 }));
    expect([error.code, error.message]).toEqual([
      "RACK_MANIFEST",
      "start option watchdog must be 0 or at least 1000 ms",
    ]);
  });

  test("rack start --no-watchdog turns off every watchdog", async () => {
    const created = await app(probe());
    await created.write(
      "rack.ts",
      'import { rack, slot } from "racku";\n\nexport default rack("probe", { slots: { 1: slot("./devices/probe.ts") } });\n',
    );
    const watched = new Cli(["start"], created.dir);
    processes.push(watched);
    await watched.waitFor(/control listening/);
    const on = new Cli(["ctl", "status"], created.dir);
    expect(await on.exited()).toBe(0);
    expect(JSON.parse(on.output)[0].watchdogs).toEqual([
      { name: "event loop", timeout: 10000, lastFed: expect.any(Number) },
    ]);
    const stop = new Cli(["ctl", "stop"], created.dir);
    expect(await stop.exited()).toBe(0);
    expect(await watched.exited()).toBe(0);
    const unwatched = new Cli(["start", "--no-watchdog"], created.dir);
    processes.push(unwatched);
    await unwatched.waitFor(/control listening/);
    const off = new Cli(["ctl", "status"], created.dir);
    expect(await off.exited()).toBe(0);
    expect(JSON.parse(off.output)[0].watchdogs).toEqual([]);
  });
});
