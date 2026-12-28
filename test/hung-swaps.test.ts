/**
 * Tests for the replacement of a device whose old instance hangs, or ends, before the new one
 * serves: a hot swap goes on with the new instance, and in every replacement the calls and the
 * events that come for the device from then on wait for it. With them, tests for the time in which
 * the watchdogs watch an instance, by which every other operation ends one that hangs, too.
 *
 * Racks that wait for a timer do so side by side in one test. A device runs in a child process only
 * where that changes what happens: how the rack learns that a hook has begun, what native code can
 * hold, and the way that the rack's messages take to a device.
 *
 * @decision .agents/decisions/261227_210334-hot-swaps-of-hung-devices.md#what-the-watchdogs-watch
 * @decision .agents/decisions/261227_210334-hot-swaps-of-hung-devices.md#when-the-old-instance-of-a-hot-swap-is-gone
 * @decision .agents/decisions/261227_210334-hot-swaps-of-hung-devices.md#what-the-swap-does-then
 * @decision .agents/decisions/261227_210334-hot-swaps-of-hung-devices.md#calls-and-events-once-the-old-instance-is-gone
 * @decision .agents/decisions/261227_210334-hot-swaps-of-hung-devices.md#what-still-fails-a-hot-swap
 * @decision .agents/decisions/261227_210334-hot-swaps-of-hung-devices.md#what-an-operator-sees
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type RackEvent,
  type RackHandle,
  type RackSpec,
  type SlotStatus,
  type StartOptions,
  slot,
} from "racku";
import {
  errorOf,
  type Recorder,
  type TempApp,
  tempApp,
  useRacks,
  WINDOWS,
  waitFor,
} from "./fixtures/app.ts";
import { freePort, socketTo } from "./fixtures/net.ts";
import { type BlockingPipe, blockingPipe } from "./fixtures/pipe.ts";

setDefaultTimeout(20_000);
/** Timeouts that outlast a test, so that one which has to wait for them fails. */
const LONG = { hookTimeout: 30_000, drainTimeout: 30_000 };

const startRack = useRacks();

const apps: TempApp[] = [];
const pipes: BlockingPipe[] = [];
const polls: ReturnType<typeof setInterval>[] = [];
afterEach(async () => {
  for (const poll of polls.splice(0)) clearInterval(poll);
  for (const pipe of pipes.splice(0)) await pipe.close();
  await Promise.all(apps.splice(0).map((app) => app.remove()));
});

type Form = "sled" | "chassis";

const CONNECTORS = `import { connector, rpc } from "racku";
import * as v from "valibot";

export const Work = connector("demo.work/v1", {
  version: rpc(v.undefined(), v.string()),
  inc: rpc(v.undefined(), v.number()),
  heard: rpc(v.undefined(), v.array(v.number())),
  hang: rpc(v.undefined(), v.null()),
  read: rpc(v.string(), v.string()),
  crash: rpc(v.undefined(), v.null()),
  wait: rpc(v.undefined(), v.null()),
});
export const Ask = connector("demo.ask/v1", {
  version: rpc(v.undefined(), v.string()),
  again: rpc(v.picklist(["hang", "wait"]), v.array(v.string())),
  read: rpc(v.string(), v.string()),
});
`;

/** A device that calls the engine. */
const USER = `import { readFileSync } from "node:fs";
import { device } from "racku";
import { Ask, Work } from "../connectors.ts";

export default device({
  model: "user",
  needs: { work: Work },
  provides: { ask: Ask },
  powerOn: ({ ports: { work } }) => ({
    ask: {
      version: () => work.version(undefined),
      // Calls another member as soon as the call of the first has failed.
      again: (member) =>
        work[member](undefined).then(
          () => [],
          async ({ code }) => [code, await work.version(undefined)],
        ),
      read: (path) => readFileSync(path, "utf8"),
    },
  }),
});
`;

/** The contract of the bell, apart from the others, which a test changes. */
const BELL_CONNECTOR = `import { connector, event, rpc } from "racku";
import * as v from "valibot";

export const Bell = connector("demo.bell/v1", {
  ring: rpc(v.number(), v.null()),
  rang: event(v.number()),
});
`;

/** A device whose events the engine can hear. */
const BELL = `import { device } from "racku";
import { Bell } from "../bell.ts";

export default device({
  model: "bell",
  provides: { bell: Bell },
  powerOn: ({ emit }) => ({ bell: { ring: (n) => (emit.bell.rang(n), null) } }),
});
`;

/** A step at which an instance can pause, or do something else that a test gives it. */
type Step = "load" | "powerOn" | "selfTest" | "activate" | "deactivate" | "snapshot" | "restore";

/** An engine: the code that it runs at the start of each step, and what it declares. */
interface Engine extends Partial<Record<Step, string>> {
  version?: string;
  swap?: "hot" | "cold";
  /** Whether it hands its state over, and takes one. */
  state?: boolean;
  /** Whether it hears the bell. */
  hears?: boolean;
}

/**
 * The device under test. The code of its steps can use
 * - `hang(ms)`, which blocks the thread, for good without `ms`;
 * - `hangNext()`, which does so for good once the step has answered, before the instance takes
 *   anything else;
 * - `crash()`, which ends the instance; and
 * - `pause(step)`, which waits until the test lets the instance go on, see {@link at}.
 *
 * The rack loads new firmware twice, first to read what it declares, and only the second load runs
 * the code of `load`.
 */
function engine(app: TempApp, options: Engine): string {
  const { version = "v1", swap = "hot", state = false, hears = false, load } = options;
  const loads = `if (existsSync(join(APP, "declared"))) {
  ${load}
} else writeFileSync(join(APP, "declared"), "");`;
  const handover = `
  async snapshot() {
    ${options.snapshot ?? ""}
    return { n };
  },
  async restore(_, state) {
    ${options.restore ?? ""}
    ({ n } = state as { n: number });
  },`;
  return `import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { device } from "racku";
import { Work } from "../connectors.ts";
${hears ? 'import { Bell } from "../bell.ts";' : ""}

const APP = ${JSON.stringify(app.dir)};
const heard: number[] = [];
let n = 0;

function hang(ms = Number.POSITIVE_INFINITY): void {
  const until = performance.now() + ms;
  // Its naps leave the processor to the racks beside it.
  while (performance.now() < until) Bun.sleepSync(5);
}

async function hangNext(): Promise<void> {
  // The answer goes out in the same turn of the event loop, after a few microtasks.
  for (let turns = 0; turns < 1_000; turns++) await null;
  hang();
}

function crash(): never {
  process.exit(3);
}

async function pause(step: string): Promise<void> {
  writeFileSync(join(APP, "at-" + step), "");
  while (!existsSync(join(APP, "go-" + step))) await Bun.sleep(5);
}
${load === undefined ? "" : loads}

export default device({
  model: "engine",
  swap: ${JSON.stringify(swap)},
  ${hears ? "needs: { bell: Bell }," : ""}
  provides: { work: Work },
  async powerOn(ctx) {
    ${options.powerOn ?? ""}
    return {
      work: {
        version: () => ${JSON.stringify(version)},
        inc: () => ++n,
        heard: () => heard,
        hang: () => (hang(), null),
        read: (path) => readFileSync(path, "utf8"),
        crash,
        wait: async () => (await pause("wait"), null),
      },
    };
  },
  async selfTest() {
    ${options.selfTest ?? ""}
  },
  async activate(ctx, scope) {
    ${hears ? "ctx.on.bell.rang((n) => void heard.push(n));" : ""}
    ${options.activate ?? ""}
  },
  async deactivate() {
    ${options.deactivate ?? ""}
  },${state ? handover : ""}
});
`;
}

/** The code by which an engine waits at a step, and what it does once it may go on. */
function pausing(step: Step, then = ""): Engine {
  return { [step]: `await pause("${step}"); ${then}` };
}

const FAILS = 'throw new Error("fails on purpose");';

/**
 * The code by which an engine listens as it powers on: it answers a request with its version, and
 * runs `close` as a WebSocket closes.
 */
function listens(port: number, version: string, close = ""): string {
  return `await ctx.serve({
      port: ${port},
      fetch: (request, listener) =>
        listener.upgrade(request, { data: null }) ? undefined : new Response(${JSON.stringify(version)}),
      websocket: {
        open: (ws) => void ws.send("open"),
        message() {},
        close() {
          ${close}
        },
      },
    });`;
}

/** Sends a request to a listener: its answer, or `undefined` when there is none. */
function request(port: number, signal?: AbortSignal): Promise<string | undefined> {
  return fetch(`http://127.0.0.1:${port}/`, {
    keepalive: false,
    ...(signal ? { signal } : {}),
  }).then(
    (response) => response.text(),
    () => undefined,
  );
}

/** A rack with an engine and its user, and what the tests do with it. */
class EngineRack {
  constructor(
    readonly app: TempApp,
    readonly running: RackHandle,
    readonly rec: Recorder,
  ) {}

  get status(): SlotStatus {
    return this.statusOf("engine");
  }

  statusOf(device: string): SlotStatus {
    const status = this.running.status().find(({ name }) => name === device);
    if (status === undefined) throw new Error(`the rack has no ${device}`);
    return status;
  }

  /** Calls the engine from outside the rack: its answer, or the code of the error. */
  call(member: string, input?: unknown): Promise<unknown> {
    return outcome(this.running.call("engine.work", member, input));
  }

  /** Has the user call the engine: the version that answers, or the code of the error. */
  ask(): Promise<unknown> {
    return outcome(this.running.call("user.ask", "version", undefined));
  }

  /**
   * Has the user call a member of the engine that doesn't answer, and then, at once, once more: the
   * code of the first call's error, and the version that answers the second.
   */
  again(member: "hang" | "wait"): Promise<unknown> {
    return outcome(this.running.call("user.ask", "again", member));
  }

  /** Has the bell ring, which emits an event. */
  ring(n: number): Promise<unknown> {
    return this.running.call("bell.bell", "ring", n);
  }

  /** The events that the engine's instance has heard, once the last of them has come. */
  async heard(last: number): Promise<unknown[]> {
    let heard: unknown[] = [];
    await waitFor(async () => {
      heard = (await this.call("heard")) as unknown[];
      return heard.at(-1) === last;
    });
    return heard;
  }

  /** What a call of the user gets from the engine, and what one from outside the rack does. */
  versions(): [asked: Promise<unknown>, called: Promise<unknown>] {
    return [this.ask(), this.call("version")];
  }

  /** Writes a newer engine. */
  write(options: Engine): Promise<void> {
    return this.app.write("devices/engine.ts", engine(this.app, options));
  }

  /** Swaps to a newer engine. */
  async swap(options: Engine): Promise<void> {
    await this.write(options);
    await this.running.swap("engine");
  }

  /** Waits until an instance pauses at a step. */
  at(step: Step | "wait"): Promise<boolean> {
    return waitFor(() => existsSync(join(this.app.dir, `at-${step}`)));
  }

  /** Lets the instance go on that pauses at a step, and every later one. */
  go(step: Step | "wait"): Promise<void> {
    return this.app.write(`go-${step}`, "");
  }

  /** Waits until the rack has found the instance gone, or has ended it. */
  gone(): Promise<boolean> {
    return waitFor(() => this.faults.length > 0);
  }

  /** Has the installed instance crash, and waits until the rack knows. */
  async crash(): Promise<void> {
    const before = this.faults.length;
    void this.call("crash");
    await waitFor(() => this.faults.length > before);
  }

  /** The `fault` events: the message of each, and whether the rack was to start it again. */
  get faults(): [string, boolean][] {
    return this.rec.events
      .filter((event) => event.type === "fault")
      .map(({ error, reset }) => [error.message, reset]);
  }

  /** The `fault` and `swap` events of the engine, in order. */
  get reports(): string[] {
    const reports = this.rec.events.filter(
      (event): event is Extract<RackEvent, { type: "fault" | "swap" }> =>
        (event.type === "fault" || event.type === "swap") && event.device === "engine",
    );
    return reports.map((event) => {
      if (event.type === "fault") return event.reset ? "fault, resets" : "fault, stays down";
      return event.error === undefined ? "swap" : "swap failed";
    });
  }

  /** The log's warnings and errors that name the engine. */
  get warnings(): string[] {
    return this.rec.logs
      .filter(
        ({ level, message }) => level !== "info" && level !== "debug" && /engine/.test(message),
      )
      .map(({ message }) => message);
  }

  /** The states that the engine shows from now on, each time that it changes. */
  states(): string[] {
    const seen: string[] = [];
    const look = () => {
      const [status] = this.running.status().filter(({ name }) => name === "engine");
      if (status !== undefined && seen.at(-1) !== status.state) seen.push(status.state);
    };
    look();
    this.running.subscribe(look);
    polls.push(setInterval(look, 5));
    return seen;
  }
}

/** What a call gave, or the code of the error with which it failed. */
function outcome(call: Promise<unknown>): Promise<unknown> {
  return call.catch((error: { code: string }) => error.code);
}

/** Whether none of some calls has an answer, or an error, for 100 ms. */
async function unanswered(calls: Promise<unknown>[]): Promise<boolean> {
  const settled = calls.map((call) => call.then(() => false));
  return Promise.race([...settled, Bun.sleep(100).then(() => true)]);
}

/** The start of the last rack. They start one at a time, since each takes several threads. */
let starting: Promise<unknown> = Promise.resolve();

/**
 * Starts a rack with an engine and its user.
 *
 * @param extra The form of each, `sled` by default. The rack has a bell when the engine hears one.
 */
function start(
  options: Engine,
  startOptions: StartOptions,
  extra: { form?: Form; user?: Form } = {},
): Promise<EngineRack> {
  const { form = "sled", user = "sled" } = extra;
  const rack = starting.then(async () => {
    const app = await tempApp();
    apps.push(app);
    await app.write("connectors.ts", CONNECTORS);
    await app.write("devices/user.ts", USER);
    await app.write("devices/engine.ts", engine(app, options));
    const slots: RackSpec["slots"] = {
      2: slot("./devices/engine.ts", { form }),
      3: slot("./devices/user.ts", { form: user }),
    };
    if (options.hears) {
      await app.write("bell.ts", BELL_CONNECTOR);
      await app.write("devices/bell.ts", BELL);
      slots[1] = slot("./devices/bell.ts");
    }
    const { running, rec } = await startRack({ slots }, { baseDir: app.dir, ...startOptions });
    return new EngineRack(app, running, rec);
  });
  starting = rack.catch(() => undefined);
  return rack;
}

async function pipeIn(app: TempApp): Promise<BlockingPipe> {
  const pipe = await blockingPipe(app.dir);
  pipes.push(pipe);
  return pipe;
}

/** Runs cases side by side that wait for timers, and names each that fails. */
async function sideBySide(cases: Record<string, () => Promise<void>>): Promise<void> {
  const failed: string[] = [];
  const runs = Object.entries(cases).map(async ([name, run]) => {
    try {
      await run();
    } catch (error) {
      failed.push(`${name}: ${(error as Error).message}`);
    }
  });
  await Promise.all(runs);
  if (failed.length > 0) throw new Error(failed.join("\n\n"));
}

const BITE = 'engine: watchdog "event loop" was not fed for 1000 ms';
const WITHOUT_STATE = "engine: the new instance starts without the old one's state";

/** Replaces the engine alone, or with its user, whose contract with it changes. */
type Replace = (rack: EngineRack) => Promise<unknown>;
const swapEngine: Replace = (rack) => rack.running.swap("engine");
const restartEngine: Replace = (rack) => rack.running.restart("engine", { cascade: false });
const changeContract: Replace = async (rack) => {
  await rack.app.write("connectors.ts", CONNECTORS.replace("demo.work/v1", "demo.work/v2"));
  const results = await rack.running.reload();
  expect(results.map(({ device, mode, error }) => [device, mode, error])).toEqual([
    ["engine", "cold", undefined],
    ["user", "cold", undefined],
  ]);
};

describe("a hot swap of a hung device", () => {
  /** Swaps from an engine that hangs, which the new one replaces once the rack has ended it. */
  async function goesOn(
    lost: string,
    options: StartOptions,
    old: Engine,
    neo: Engine,
    {
      member,
      form,
      before,
    }: { member?: string; form?: Form; before?: () => Promise<unknown> } = {},
  ): Promise<void> {
    const rack = await start(old, { ...LONG, ...options }, { form });
    const from = rack.status.firmware;
    const states = rack.states();
    await before?.();
    const called = member === undefined ? undefined : rack.call(member);
    if (member === "wait") await rack.at("wait");
    await rack.swap({ version: "v2", ...neo });
    expect(await Promise.all(rack.versions())).toEqual(["v2", "v2"]);
    if (called !== undefined) expect(await called).toBe("RACK_DEVICE_FAULT");
    expect(rack.reports).toEqual(["fault, resets", "swap"]);
    expect(rack.faults).toEqual([[lost, true]]);
    expect(rack.warnings).toEqual(old.state && neo.state ? [lost, WITHOUT_STATE] : [lost]);
    expect(states).toEqual(["online", "swapping", "online"]);
    expect(rack.status).toMatchObject({ crashes: 0, stuck: [] });
    expect(rack.status.error).toBeUndefined();
    // The history has one record of it, like that of every hot swap.
    const records = rack.running.history();
    const to = rack.status.firmware;
    expect(records.map((r) => [r.device, r.mode, r.from, r.to, r.ok, r.error])).toEqual([
      ["engine", "hot", from, to, true, undefined],
    ]);
  }

  // @doc docs/guides/updates.md#the-swap-sequence
  // @doc docs/guides/faults.md#hangs-and-watchdogs
  // @doc docs/reference/reports.md#the-log
  test("goes on with the new instance once the rack has ended the old one", () => {
    const watched = { watchdog: 1_000 };
    const unwatched = { hookTimeout: 2_000, watchdog: 0 };
    const state = true;
    const late = "engine: the old instance did not answer deactivate within 2000 ms";
    const silent = "engine: the old instance stopped answering in the state handover";
    const unconfirmed =
      "engine: the old instance did not confirm within 2000 ms that its listeners stopped";
    /** Hangs as the listeners stop, which closes the WebSocket and so runs code of the device. */
    const listening = async (handsOver: boolean) => {
      const port = await freePort();
      const old = { state: handsOver, powerOn: listens(port, "v1", "hang();") };
      const neo = { state: handsOver, powerOn: listens(port, "v2") };
      const before = () => socketTo(`http://127.0.0.1:${port}/`, "/");
      await goesOn(unconfirmed, unwatched, old, neo, { before });
    };
    return sideBySide({
      "bitten before it deactivates": () =>
        goesOn(BITE, watched, {}, { state }, { member: "hang" }),
      // A child tells up to 100 ms late that it has begun a hook.
      "bitten before it deactivates, in a child process": () =>
        goesOn(BITE, watched, {}, { state }, { member: "hang", form: "chassis" }),
      // The call keeps the drain waiting until the timer hangs the thread.
      "bitten in its drain": () =>
        goesOn(
          BITE,
          watched,
          { state, deactivate: "setTimeout(hang, 50);" },
          { state },
          { member: "wait" },
        ),
      // The watchdogs leave a hook alone that the instance has begun, however long it blocks the
      // thread. So its timeout tells, and a further request tells whether the instance still answers.
      "bitten in its snapshot once hookTimeout has passed": () =>
        goesOn(BITE, { ...unwatched, ...watched }, { state, snapshot: "hang();" }, { state }),
      "hung in its snapshot": () =>
        goesOn(silent, unwatched, { state, snapshot: "hang();" }, { state }),
      "hung in deactivate": () => goesOn(late, unwatched, { state, deactivate: "hang();" }, {}),
      "waiting for good in deactivate": () =>
        goesOn(late, unwatched, { state, deactivate: "await new Promise(() => {});" }, { state }),
      "hung as its listeners stop": () => listening(false),
      "hung as its listeners stop, before it has given its state": () => listening(true),
    });
  });

  // One that waits for something, or that is busy, can still give its state.
  // @doc docs/guides/updates.md#the-swap-sequence
  // @doc docs/guides/faults.md#hangs-and-watchdogs
  // @doc docs/reference/limits.md#supervision-and-history
  test("lets an old one that is busy hand its state over, or serve on with it", () => {
    /** Hands the state of an engine over that has counted to 1. */
    async function handsOver(
      old: Engine,
      form: Form,
      replace = (rack: EngineRack) => rack.swap({ version: "v2", state: true }),
    ): Promise<void> {
      const options = { watchdog: 1_000, ...LONG };
      const rack = await start({ state: true, ...old }, options, { form });
      expect(await rack.call("inc")).toBe(1);
      await replace(rack);
      expect(await Promise.all([rack.ask(), rack.call("inc")])).toEqual(["v2", 2]);
      expect(rack.reports).toEqual(["swap"]);
      expect(rack.warnings).toEqual([]);
    }

    /** Has a swap of an engine fail that has counted to 1. */
    async function servesOn(rack: EngineRack, code: string, message: string): Promise<void> {
      expect(await rack.call("inc")).toBe(1);
      const error = await errorOf(rack.swap({ version: "v2", state: true }));
      expect([error.code, error.message]).toEqual([code, `engine: ${message}`]);
      expect(await Promise.all(rack.versions())).toEqual(["v1", "v1"]);
      expect(await rack.call("inc")).toBe(2);
      expect(rack.reports).toEqual(["swap failed"]);
      expect(rack.status).toMatchObject({ state: "degraded", crashes: 0, stuck: [] });
    }

    const blocks = { deactivate: "hang(1_400);", snapshot: "hang(1_400);" };
    // The loop that feeds its own watchdog has stopped once it has deactivated.
    const armed = {
      activate: 'scope.every(100, scope.watchdog(1_000, "loop").feed);',
      deactivate: 'writeFileSync(join(APP, "at-deactivate"), "");',
    };
    return sideBySide({
      "whose hooks block it for longer than a watchdog waits": () => handsOver(blocks, "sled"),
      "whose hooks block it for longer than a watchdog waits, in a child process": () =>
        handsOver(blocks, "chassis"),
      "whose own watchdog waits for less than its drain takes": () =>
        handsOver(armed, "sled", async (rack) => {
          const called = rack.call("wait");
          await rack.at("wait");
          const swapped = rack.swap({ version: "v2", state: true });
          await rack.at("deactivate");
          await Bun.sleep(1_600);
          await rack.go("wait");
          await swapped;
          expect(await called).toBeNull();
        }),
      "whose snapshot throws": async () => {
        const rack = await start({ state: true, snapshot: FAILS }, LONG);
        await servesOn(rack, "RACK_HOOK_FAILED", "snapshot failed: fails on purpose");
      },
      "whose snapshot is late, but that still answers": async () => {
        const options = { ...LONG, hookTimeout: 1_000 };
        const rack = await start({ state: true, ...pausing("snapshot") }, options);
        await servesOn(rack, "RACK_HOOK_FAILED", "snapshot timed out after 1000 ms");
      },
      "whose call is late, which it finishes": async () => {
        const rack = await start({ state: true }, { ...LONG, drainTimeout: 200 });
        const called = rack.call("wait");
        await rack.at("wait");
        const late =
          "in-flight calls and waiting events did not finish within 200 ms of the state handover";
        await servesOn(rack, "RACK_SWAP_REJECTED", late);
        await rack.go("wait");
        expect(await called).toBeNull();
      },
    });
  });
});

// A thread can't end while native code holds it, but the process of a `chassis` device can.
describe("a hot swap of a device that native code holds", () => {
  const BITTEN = { watchdog: 1_000, hookTimeout: 2_000 };
  const UNANSWERED = { watchdog: 0, hookTimeout: 1_500 };

  /** Swaps from an engine that native code holds, until the rack has ended that. */
  async function held(options: StartOptions, neo: Engine, old: Engine = {}, form?: Form) {
    const rack = await start(old, options, { form });
    const pipe = await pipeIn(rack.app);
    const firmware = rack.status.firmware as string;
    const read = rack.call("read", pipe.path);
    const swapped = outcome(rack.swap({ version: "v2", ...neo }));
    await rack.gone();
    expect(await read).toBe("RACK_DEVICE_FAULT");
    return { rack, pipe, firmware, swapped };
  }

  /** Lets the thread end, which the rack has found stuck. */
  async function release(rack: EngineRack, pipe: BlockingPipe): Promise<void> {
    expect(rack.status.stuck).toHaveLength(1);
    expect(await pipe.release()).toBe(true);
    await waitFor(() => rack.status.stuck.length === 0);
  }

  // @doc docs/guides/faults.md#stuck-threads
  // @doc docs/guides/faults.md#faults-in-native-code
  // @doc docs/reference/limits.md#supervision-and-history
  test("goes on beside its thread once the new one has powered on, and without its process at any time", () => {
    /** Goes on beside the thread of the old one, beside which nothing else of the device starts. */
    async function beside(options: StartOptions, neo: Engine): Promise<void> {
      const { rack, pipe, firmware, swapped } = await held(options, neo);
      await rack.go("powerOn");
      // The calls wait for the new one, and that for the thread.
      const calls = rack.versions();
      expect(await unanswered(calls)).toBe(true);
      expect(await swapped).toBeUndefined();
      expect(await Promise.all(calls)).toEqual(["v2", "v2"]);
      expect(rack.status).toMatchObject({ state: "online", crashes: 0 });
      expect(rack.status.stuck.map((stuck) => stuck.firmware)).toEqual([firmware]);
      const refused = await errorOf(rack.running.swap("engine"));
      expect(refused.code).toBe("RACK_SWAP_REJECTED");
      expect(refused.message).toContain("stuck in native code");
      await release(rack, pipe);
      await rack.swap({ version: "v3" });
      expect(await rack.ask()).toBe("v3");
    }

    /** Goes on once the process of the old one has ended, which nothing holds. */
    async function without(options: StartOptions, step?: Step): Promise<void> {
      const neo = step === undefined ? {} : pausing(step);
      const { rack, swapped } = await held(options, neo, {}, "chassis");
      if (step !== undefined) await rack.go(step);
      expect(await swapped).toBeUndefined();
      expect(await Promise.all(rack.versions())).toEqual(["v2", "v2"]);
      expect(rack.status).toMatchObject({ state: "online", crashes: 0, stuck: [] });
    }

    return sideBySide({
      "ended before the new one powers on, which then fails": async () => {
        const { rack, pipe, swapped } = await held(BITTEN, pausing("load"));
        await rack.go("load");
        expect(await swapped).toBe("RACK_SWAP_REJECTED");
        await waitFor(() => rack.status.state === "faulted");
        expect(rack.status).toMatchObject({ firmware: null, crashes: 1 });
        expect(rack.status.error?.message).toContain("stuck in native code");
        await release(rack, pipe);
        await rack.swap({ version: "v3" });
        expect(await rack.ask()).toBe("v3");
      },
      "ended while the new one powers on": () => beside(BITTEN, pausing("powerOn")),
      "ended as it is to deactivate": () => beside(UNANSWERED, {}),
      "ended before the new one powers on, in a child process": () => without(BITTEN, "load"),
      "ended while the new one powers on, in a child process": () => without(BITTEN, "powerOn"),
      "ended as it is to deactivate, in a child process": () => without(UNANSWERED),
    });
  });

  // @doc docs/guides/faults.md#stuck-threads
  test("beside the thread of the old one, a new one fails, activates, and listens as any other", () =>
    sideBySide({
      "one that fails leaves the device faulted until the thread ends": async () => {
        const { rack, pipe, swapped } = await held(UNANSWERED, { activate: FAILS });
        const calls = rack.versions();
        expect(await unanswered(calls)).toBe(true);
        expect(await swapped).toBe("RACK_HOOK_FAILED");
        expect(await Promise.all(calls)).toEqual(["RACK_LINK_DOWN", "RACK_LINK_DOWN"]);
        await waitFor(() => rack.status.state === "faulted");
        expect(rack.status).toMatchObject({ firmware: null, crashes: 1 });
        await release(rack, pipe);
        await rack.swap({ version: "v3" });
        expect(await rack.ask()).toBe("v3");
      },
      "one activates once the thread has ended, however late": async () => {
        const activate = 'writeFileSync(join(APP, "activated"), String(Date.now()));';
        const { rack, pipe, swapped } = await held({ watchdog: 1_000, ...LONG }, { activate });
        const calls = rack.versions();
        expect(await unanswered(calls)).toBe(true);
        const released = Date.now();
        expect(await pipe.release()).toBe(true);
        expect(await swapped).toBeUndefined();
        expect(Number(await rack.app.read("activated"))).toBeGreaterThanOrEqual(released);
        expect(await Promise.all(calls)).toEqual(["v2", "v2"]);
        expect(rack.status.stuck).toEqual([]);
      },
      // The new one has activated by then, and waits only for a port that it has to have alone.
      "one that serves waits for no thread that is held as its listeners stop": async () => {
        const port = await freePort();
        const app = await tempApp();
        apps.push(app);
        const pipe = await pipeIn(app);
        const powerOn = listens(port, "v1", `readFileSync(${JSON.stringify(pipe.path)});`);
        const rack = await start({ powerOn }, UNANSWERED);
        await socketTo(`http://127.0.0.1:${port}/`, "/");
        const swapped = rack.swap({ version: "v2", powerOn: listens(port, "v2") });
        await rack.gone();
        expect(await Promise.all(rack.versions())).toEqual(["v2", "v2"]);
        // The rack still waits for the thread, which it finds stuck once hookTimeout has passed.
        expect(rack.status.stuck).toEqual([]);
        await swapped;
        await release(rack, pipe);
      },
      // On Windows, the thread of the old one gets every connection for as long as it is stuck.
      ...(!WINDOWS && {
        "one listens where the thread still does": async () => {
          const port = await freePort();
          const old = { powerOn: listens(port, "v1") };
          const neo = { powerOn: listens(port, "v2"), ...pausing("selfTest") };
          const { rack, pipe, swapped } = await held(BITTEN, neo, old);
          await rack.go("selfTest");
          expect(await swapped).toBeUndefined();
          expect(await rack.ask()).toBe("v2");
          const urls = rack.status.stuck.flatMap(({ listeners }) =>
            listeners?.map(({ url }) => url),
          );
          expect(urls).toEqual([`http://127.0.0.1:${port}/`]);
          // A connection that comes to the thread's listener waits for that, or fails with it.
          expect(await waitFor(() => request(port, AbortSignal.timeout(200)))).toBe("v2");
          await release(rack, pipe);
          expect(await request(port)).toBe("v2");
        },
      }),
    }));
});

describe("a hot swap whose old instance crashes", () => {
  test.each([
    ["loads", "load"],
    ["powers on", "powerOn"],
    ["tests itself", "selfTest"],
    ["activates", "activate"],
  ] as [string, Step][])("goes on when it does so while the new one %s", async (_, step) => {
    const rack = await start({}, LONG);
    const states = rack.states();
    const swapped = rack.swap({ version: "v2", state: true, ...pausing(step) });
    await rack.at(step);
    await rack.crash();
    await rack.go(step);
    await swapped;
    expect(await Promise.all(rack.versions())).toEqual(["v2", "v2"]);
    expect(rack.reports).toEqual(["fault, resets", "swap"]);
    // It had no state to hand over.
    expect(rack.warnings).not.toContain(WITHOUT_STATE);
    expect(states).toEqual(["online", "swapping", "online"]);
    expect(rack.status).toMatchObject({ crashes: 0, stuck: [] });
  });

  test.each([
    ["as it deactivates", { deactivate: "crash();" }],
    ["as it finishes its calls", { deactivate: "setTimeout(crash, 50);" }],
    ["as it gives its state", { snapshot: "crash();" }],
    ["once it has given its state", { snapshot: "setTimeout(crash, 50);" }],
  ] as [string, Engine][])("goes on when it does so %s", async (what, options) => {
    const rack = await start({ state: true, ...options }, LONG);
    const given = what.startsWith("once");
    expect(await rack.call("inc")).toBe(1);
    // It holds the drain until the timer has the instance crash.
    const called = what.includes("calls") ? rack.call("wait") : undefined;
    if (called !== undefined) await rack.at("wait");
    const swapped = rack.swap({ version: "v2", state: true, ...(given && pausing("restore")) });
    await rack.gone();
    await rack.go("restore");
    await swapped;
    if (called !== undefined) expect(await called).toBe("RACK_DEVICE_FAULT");
    expect(await Promise.all(rack.versions())).toEqual(["v2", "v2"]);
    expect(await rack.call("inc")).toBe(given ? 2 : 1);
    expect(rack.reports).toEqual(["fault, resets", "swap"]);
    expect(rack.warnings.includes(WITHOUT_STATE)).toBe(!given);
    expect(rack.status).toMatchObject({ crashes: 0, stuck: [] });
  });

  test("goes on when it does so as its listeners stop", async () => {
    const port = await freePort();
    const rack = await start({ powerOn: listens(port, "v1", "crash();") }, LONG);
    const socket = await socketTo(`http://127.0.0.1:${port}/`, "/");
    await rack.swap({ version: "v2", powerOn: listens(port, "v2") });
    await socket.closed;
    expect(await Promise.all([rack.ask(), request(port)])).toEqual(["v2", "v2"]);
    expect(rack.reports).toEqual(["fault, resets", "swap"]);
    expect(rack.status).toMatchObject({ state: "online", crashes: 0, stuck: [] });
  });

  test.each([
    [
      "fails to",
      'throw new Error("only once");',
      "did not activate again: engine: activate failed: only once",
    ],
    ["crashes as it is to", "crash();", undefined],
  ])("resets the device when the new one fails, and it %s activate again", async (_, code, why) => {
    const once = `globalThis.activated = (globalThis.activated ?? 0) + 1;
    if (globalThis.activated > 1) ${code}`;
    const rack = await start({ activate: once }, LONG);
    const error = await errorOf(rack.swap({ version: "v2", activate: FAILS }));
    expect(error.message).toContain("fails on purpose");
    await waitFor(() => rack.status.state === "online");
    expect(await rack.ask()).toBe("v1");
    expect(rack.reports).toEqual(["fault, resets", "swap failed"]);
    if (why !== undefined) expect(rack.faults).toEqual([[`engine: the old instance ${why}`, true]]);
    expect(rack.status.crashes).toBe(1);
  });
});

describe("the calls and the events that come once the old instance is gone", () => {
  /** Has the old instance crash while the new one loads, as the user waits for it. */
  async function crashes(user?: Form): Promise<void> {
    const rack = await start({}, LONG, { user });
    const called = rack.again("wait");
    await rack.at("wait");
    const swapped = rack.swap({ version: "v2", ...pausing("load") });
    await rack.at("load");
    await rack.crash();
    await rack.go("load");
    expect(await called).toEqual(["RACK_DEVICE_FAULT", "v2"]);
    await swapped;
  }

  // The device has to know that its calls wait before it learns that one has failed.
  // @doc docs/guides/updates.md#the-swap-sequence
  // @doc docs/guides/faults.md#crashes
  test("wait, also when a device calls again as soon as its call has failed", () =>
    sideBySide({
      "after a crash": () => crashes(),
      "after a crash, in a child process": () => crashes("chassis"),
      "after a bite": async () => {
        const rack = await start({}, { watchdog: 1_000, ...LONG });
        const called = rack.again("hang");
        await waitFor(() => rack.status.inFlight === 1);
        await rack.swap({ version: "v2" });
        expect(await called).toEqual(["RACK_DEVICE_FAULT", "v2"]);
      },
      "once the rack has ended one that doesn't answer": async () => {
        const options = { ...LONG, hookTimeout: 1_000, watchdog: 0 };
        const rack = await start({ deactivate: "await new Promise(() => {});" }, options);
        const called = rack.again("wait");
        await rack.at("wait");
        await rack.swap({ version: "v2" });
        expect(await called).toEqual(["RACK_DEVICE_FAULT", "v2"]);
      },
    }));

  test.each([
    ["a hot swap, after a crash", "hot", "crash", swapEngine],
    ["a hot swap, after a bite", "hot", "hang", swapEngine],
    ["a cold swap, after a crash", "cold", "crash", swapEngine],
    ["a cold swap, after a bite", "cold", "hang", swapEngine],
    ["a restart", "hot", "crash", restartEngine],
    ["a group replacement", "hot", "crash", changeContract],
  ] as [string, "hot" | "cold", "crash" | "hang", Replace][])(
    "wait for the new one from then on, in %s",
    async (what, swap, ends, replace) => {
      const old: Engine = { swap, state: true, hears: true };
      const rack = await start(old, ends === "hang" ? { ...LONG, watchdog: 1_000 } : LONG);
      const states = rack.states();
      const pauses = { ...pausing("load"), ...pausing("powerOn"), ...pausing("selfTest") };
      await rack.write({ ...old, version: "v2", ...pauses });
      const replaced = replace(rack);
      await rack.at("load");
      // The old one hears this, and the new one every event from its end on.
      await rack.ring(0);
      void rack.call(ends);
      await rack.gone();
      const calls: Promise<unknown>[] = [];
      for (const [before, step] of (["load", "powerOn", "selfTest"] as const).entries()) {
        await rack.at(step);
        await rack.ring(before + 1);
        calls.push(rack.call("version"));
        // The user's own instance ends before the new ones start, and nothing keeps it waiting.
        if (what === "a group replacement" && step === "load") {
          expect(await rack.ask()).toBe("RACK_LINK_DOWN");
        } else calls.push(rack.ask());
        expect(await unanswered(calls)).toBe(true);
        await rack.go(step);
      }
      await replaced;
      expect(new Set(await Promise.all(calls))).toEqual(new Set(["v2"]));
      expect(await rack.heard(3)).toEqual([1, 2, 3]);
      expect(rack.reports).toEqual(["fault, resets", "swap"]);
      // A restart hands no state over.
      expect(rack.warnings.slice(1)).toEqual(what === "a restart" ? [] : [WITHOUT_STATE]);
      expect(states).toEqual(["online", "swapping", "online"]);
      expect(rack.status).toMatchObject({ crashes: 0, stuck: [] });
    },
  );

  test.each([
    ["a hot swap", "hot", "selfTest"],
    ["a cold swap that has stopped nothing yet", "cold", "load"],
  ] as [string, "hot" | "cold", Step][])(
    "fail when the new one of %s does, and the device starts again",
    async (_, swap, step) => {
      const old: Engine = { swap, hears: true };
      const rack = await start(old, LONG);
      const states = rack.states();
      const neo = { ...old, version: "v2", ...pausing(step, FAILS) };
      const swapped = errorOf(rack.swap(neo));
      await rack.at(step);
      await rack.crash();
      const calls = rack.versions();
      await rack.ring(0);
      expect(await unanswered(calls)).toBe(true);
      await rack.go(step);
      expect(await Promise.all(calls)).toEqual(["RACK_LINK_DOWN", "RACK_LINK_DOWN"]);
      expect((await swapped).message).toContain("fails on purpose");
      await waitFor(() => rack.status.state === "online");
      expect(await Promise.all(rack.versions())).toEqual(["v1", "v1"]);
      // The events that waited are lost, as those are that come while a device is down.
      await rack.ring(1);
      expect(await rack.heard(1)).toEqual([1]);
      // It has nothing that serves as the swap fails, though it did as the swap began.
      expect(states).toEqual(["online", "swapping", "resetting", "online"]);
      expect(rack.reports).toEqual(["fault, resets", "swap failed"]);
      expect(rack.status).toMatchObject({ crashes: 1, stuck: [] });
    },
  );

  test("wait for the old firmware when a cold swap goes back to that", async () => {
    const old: Engine = { swap: "cold", hears: true };
    const rack = await start(old, LONG);
    const neo = { ...old, version: "v2", ...pausing("load"), powerOn: FAILS };
    const swapped = errorOf(rack.swap(neo));
    await rack.at("load");
    await rack.crash();
    const calls = rack.versions();
    await rack.ring(0);
    await rack.go("load");
    expect((await swapped).message).toContain("fails on purpose");
    expect(await Promise.all(calls)).toEqual(["v1", "v1"]);
    expect(await rack.heard(0)).toEqual([0]);
    expect(rack.status.state).toBe("degraded");
  });

  // @doc docs/guides/listeners.md#swaps-and-faults
  test("wait, too, when they are requests to a port that the two share", async () => {
    const port = await freePort();
    const rack = await start({ powerOn: listens(port, "v1") }, LONG);
    expect(await request(port)).toBe("v1");
    const neo = { powerOn: listens(port, "v2"), ...pausing("selfTest"), ...pausing("activate") };
    const swapped = rack.swap({ version: "v2", ...neo });
    await rack.at("selfTest");
    await rack.crash();
    await rack.go("selfTest");
    // The new one listens from here on, and answers once it serves.
    await rack.at("activate");
    const requests = Array.from({ length: 10 }, () => request(port));
    expect(await unanswered(requests)).toBe(true);
    await rack.go("activate");
    expect(await Promise.all(requests)).toEqual(Array(10).fill("v2"));
    await swapped;
  });

  // The swap asks for the hold more than once, and the user can confirm it only once.
  test("wait for no device that has blocked its thread since", async () => {
    const rack = await start({}, LONG);
    const pipe = await pipeIn(rack.app);
    const swapped = rack.swap({ version: "v2", ...pausing("selfTest") });
    await rack.at("selfTest");
    await rack.crash();
    const [asked, called] = rack.versions();
    expect(await unanswered([asked, called])).toBe(true);
    const read = rack.running.call("user.ask", "read", pipe.path);
    await waitFor(() => rack.statusOf("user").inFlight === 2);
    await rack.go("selfTest");
    expect(await called).toBe("v2");
    expect(await pipe.release()).toBe(true);
    expect(await asked).toBe("v2");
    await Promise.all([read, swapped]);
  });

  test.each(["hot", "cold"] as const)(
    "fail while the new one loads, in a %s swap of a device that was down before",
    async (swap) => {
      const powerOn = `if (existsSync(join(APP, "broken"))) ${FAILS}`;
      const rack = await start({ swap, state: true, powerOn }, LONG);
      await rack.app.write("broken", "");
      await rack.crash();
      await waitFor(() => rack.status.state === "faulted");
      const swapped = rack.swap({ version: "v2", swap, state: true, ...pausing("load") });
      await rack.at("load");
      expect(await Promise.all(rack.versions())).toEqual(["RACK_LINK_DOWN", "RACK_LINK_DOWN"]);
      await rack.go("load");
      await swapped;
      expect(await rack.ask()).toBe("v2");
      // It had no state left to lose.
      expect(rack.warnings).not.toContain(WITHOUT_STATE);
    },
  );
});

// The log then holds the error of the snapshot, and not that the state is lost besides.
test("a cold swap whose old instance crashes as it gives its state says so once", async () => {
  const rack = await start({ swap: "cold", state: true, snapshot: "crash();" }, LONG);
  await rack.swap({ version: "v2", swap: "cold", state: true });
  expect(await Promise.all([rack.ask(), rack.call("inc")])).toEqual(["v2", 1]);
  expect(rack.warnings.slice(1)).toEqual([
    "engine: snapshot failed; the new instance starts without it",
  ]);
});

// @doc docs/reference/reports.md#status
// @doc docs/reference/reports.md#events
describe("the crash limit during a replacement", () => {
  /** Has the engine crash as often as it may within the window, each time with a reset. */
  async function atLimit(options: Engine): Promise<EngineRack> {
    const rack = await start(options, { ...LONG, probation: 0 });
    for (let crashes = 1; crashes <= 3; crashes++) {
      await rack.crash();
      await waitFor(() => rack.status.state === "online");
      expect(rack.status.crashes).toBe(crashes);
    }
    rack.rec.events.length = 0;
    return rack;
  }

  test.each([
    ["a hot swap", swapEngine],
    ["a group replacement", changeContract],
  ] as [string, Replace][])(
    "a crash past it holds %s back no more than any other",
    async (_, replace) => {
      const rack = await atLimit({});
      const states = rack.states();
      await rack.write({ version: "v2", ...pausing("load") });
      const replaced = replace(rack);
      await rack.at("load");
      await rack.crash();
      expect(rack.status).toMatchObject({ state: "swapping", crashes: 4 });
      await rack.go("load");
      await replaced;
      expect(await rack.ask()).toBe("v2");
      expect(states).toEqual(["online", "swapping", "online"]);
      expect(rack.reports).toEqual(["fault, resets", "swap"]);
      expect(rack.status.crashes).toBe(0);
    },
  );

  test.each(["hot", "cold"] as const)("it applies once a %s swap has failed", async (swap) => {
    const rack = await atLimit({ swap });
    const states = rack.states();
    // A cold swap whose new instance fails to start goes back to the old firmware, but one whose
    // new instance doesn't even load changes nothing.
    const swapped = errorOf(rack.swap({ version: "v2", swap, ...pausing("load", FAILS) }));
    await rack.at("load");
    await rack.crash();
    const calls = rack.versions();
    await rack.go("load");
    expect((await swapped).message).toContain("fails on purpose");
    expect(await Promise.all(calls)).toEqual(["RACK_LINK_DOWN", "RACK_LINK_DOWN"]);
    await waitFor(() => rack.status.state === "faulted");
    expect(states).toEqual(["online", "swapping", "resetting", "faulted"]);
    expect(rack.reports).toEqual(["fault, resets", "swap failed", "fault, stays down"]);
    expect(rack.warnings.at(-1)).toBe("engine faulted after 4 crashes within 60 s");
    expect(rack.status).toMatchObject({ firmware: null, crashes: 4 });
  });
});

test("a device whose instance on probation crashes during a hot swap falls back past the new one, too, when that fails", () => {
  /**
   * Brings `v2`, which crashes on its probation while `v3` tests itself.
   *
   * @param fails Whether `v3` fails then, or crashes on a probation of its own.
   * @param back The devices that fall back, which share the probation.
   */
  async function fallsBack(update: Replace, fails: boolean, back: string[]): Promise<void> {
    const rack = await start({}, LONG);
    await rack.write({ version: "v2" });
    await update(rack);
    const neo = { version: "v3", ...pausing("selfTest", fails ? FAILS : "") };
    const swapped = outcome(rack.swap(neo));
    await rack.at("selfTest");
    await rack.crash();
    await rack.go("selfTest");
    expect(await swapped).toBe(fails ? "RACK_HOOK_FAILED" : undefined);
    if (!fails) {
      expect(await rack.ask()).toBe("v3");
      expect(rack.status.state).toBe("online");
      expect(rack.status.probationUntil).toBeNumber();
      await rack.crash();
    }
    const fallen = () => rack.running.history().filter(({ cause }) => cause === "fallback");
    await waitFor(() => fallen().some(({ device }) => device === "engine"));
    expect(await rack.ask()).toBe("v1");
    expect(rack.status.state).toBe("degraded");
    const devices = fallen().map(({ device }) => device);
    expect(devices.sort()).toEqual(back);
  }

  const both = ["engine", "user"];
  return sideBySide({
    "alone, and the next one fails": () => fallsBack(swapEngine, true, ["engine"]),
    "alone, and the next one crashes": () => fallsBack(swapEngine, false, ["engine"]),
    "with others, and the next one fails": () => fallsBack(changeContract, true, both),
    "with others, and the next one crashes": () => fallsBack(changeContract, false, both),
  });
});

test("whatever stops a hung device waits for the watchdog and not for hookTimeout, and says when its state is lost", () => {
  const options = { watchdog: 1_000, ...LONG };
  const unplug: Replace = async ({ running }) => {
    await running.unplug("user");
    await running.unplug("engine");
  };
  const stop: Replace = ({ running }) => running.stop();

  /** Runs an operation once the engine hangs, or while it does so in its drain. */
  async function ends(
    operate: Replace,
    old: Engine,
    { member = "hang", lost = false, starts = true } = {},
  ): Promise<void> {
    const rack = await start({ state: true, ...old }, options);
    const called = rack.call(member);
    if (member === "wait") await rack.at("wait");
    await rack.write({ version: "v2", swap: old.swap, state: true });
    await operate(rack);
    expect(await called).toBe("RACK_DEVICE_FAULT");
    expect(rack.warnings.filter((message) => message === BITE)).toEqual([BITE]);
    expect(rack.warnings.includes(WITHOUT_STATE)).toBe(lost);
    // Nothing starts it again after it has left, or once the rack stops.
    expect(rack.faults).toEqual(starts ? [[BITE, true]] : []);
    if (starts) expect(await rack.ask()).toBe("v2");
  }

  /** Runs an operation once the engine hangs, right after a hot swap of it has failed. */
  async function endsAfterFailure(operate: Replace, form: Form): Promise<void> {
    const rack = await start({}, options, { form });
    const error = await errorOf(rack.swap({ version: "v2", activate: FAILS }));
    expect(error.message).toContain("fails on purpose");
    void rack.call("hang");
    await operate(rack);
    expect(rack.warnings.filter((message) => message === BITE)).toEqual([BITE]);
  }

  const drains = { deactivate: "setTimeout(hang, 50);" };
  return sideBySide({
    "a cold swap": () => ends(swapEngine, { swap: "cold" }, { lost: true }),
    "a group replacement": () => ends(changeContract, {}, { lost: true }),
    // A restart hands no state over.
    "a restart": () => ends(restartEngine, {}),
    "an unplug, in its drain": () => ends(unplug, drains, { member: "wait", starts: false }),
    "stop()": () => ends(stop, {}, { starts: false }),
    "an unplug after a failed swap": () => endsAfterFailure(unplug, "sled"),
    "stop() after a failed swap, in a child process": () => endsAfterFailure(stop, "chassis"),
    // `powerOff` waits behind the loop. A child tells up to 100 ms late that it has begun a hook,
    // which the rack must not take for the next one.
    "a cold swap between two hooks, in a child process": async () => {
      const old: Engine = { swap: "cold", state: true, snapshot: "void hangNext();" };
      const rack = await start(old, options, { form: "chassis" });
      expect(await rack.call("inc")).toBe(1);
      await rack.swap({ version: "v2", swap: "cold", state: true });
      expect(await Promise.all([rack.ask(), rack.call("inc")])).toEqual(["v2", 2]);
      expect(rack.warnings).toEqual([BITE, "engine: powerOff failed"]);
    },
    // It hands no state over, so it finishes its calls once the calls have switched.
    "a hot swap whose new instance serves meanwhile, and that faults nothing": async () => {
      const rack = await start(drains, options);
      const called = rack.call("wait");
      await rack.at("wait");
      let ended = false;
      const swapped = rack.swap({ version: "v2" }).then(() => {
        ended = true;
      });
      await waitFor(async () => (await rack.ask()) === "v2");
      expect(ended).toBe(false);
      await swapped;
      expect(await called).toBe("RACK_DEVICE_FAULT");
      expect(rack.reports).toEqual(["swap"]);
      expect(rack.warnings).toEqual([BITE]);
      expect(rack.status).toMatchObject({ state: "online", crashes: 0, stuck: [] });
    },
  });
});
