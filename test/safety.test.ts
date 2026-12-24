/**
 * Tests for update safety: probation with passive fallback to known-good firmware, active
 * rollback, the bounded update history, and the firmware bundles it keeps.
 *
 * @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#known-good-firmware-and-probation
 * @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#passive-fallback
 * @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#active-rollback
 * @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#update-history
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  type RackHandle,
  type RackSpec,
  type ReloadResult,
  rack,
  type SlotStatus,
  type StartOptions,
  slot,
  type UpdateCause,
  type UpdateRecord,
} from "racku";
import { reloadHotplug } from "../src/rack.ts";
import {
  codeOf,
  errorOf,
  type Recorder,
  type TempApp,
  tempApp,
  useRacks,
  useTimerWarnings,
  waitFor,
} from "./fixtures/app.ts";
import { part, parts, partsApp, placeWarnings, steps } from "./fixtures/parts.ts";
import { blockingPipe } from "./fixtures/pipe.ts";

const startRack = useRacks();
const timerWarnings = useTimerWarnings();

const apps: TempApp[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.remove()));
});

const CONNECTORS = `import { connector, rpc } from "racku";
import * as v from "valibot";

export const Count = connector("demo.count/v1", {
  inc: rpc(v.undefined(), v.object({ n: v.number(), version: v.string() })),
  crash: rpc(v.undefined(), v.undefined()),
});
export const Base = connector("demo.base/v1", { ping: rpc(v.undefined(), v.string()) });
export const Store = connector("demo.store/v1", { id: rpc(v.undefined(), v.string()) });
export const Client = connector("demo.client/v1", { seen: rpc(v.undefined(), v.string()) });
`;

/**
 * A counter whose version shows in its answers; it can crash on demand or on every inc. With
 * `labelled`, its answers add the `label` of its configuration after the version, and with `cold`,
 * it declares `swap: "cold"`.
 */
function counter(
  version: string,
  options: { crashOnInc?: boolean; needsBase?: boolean; labelled?: boolean; cold?: boolean } = {},
) {
  return `import { device } from "racku";
import { Base, Count } from "../connectors.ts";

let n = 0;

export default device({
  model: "counter",${options.cold ? '\n  swap: "cold",' : ""}${options.needsBase ? "\n  needs: { base: Base }," : ""}
  provides: { count: Count },
  powerOn: (${options.labelled ? "ctx" : ""}) => ({
    count: {
      inc: () => {
        ${options.crashOnInc ? "setTimeout(() => process.exit(3), 0);" : ""}
        return { n: ++n, version: ${options.labelled ? `"${version} " + ctx.config.label` : `"${version}"`} };
      },
      crash: () => {
        setTimeout(() => process.exit(3), 0);
      },
    },
  }),
  snapshot: () => ({ n }),
  restore(ctx, state) {
    n = (state as { n: number }).n;
  },
});
`;
}

const BASE = `import { device } from "racku";
import { Base } from "../connectors.ts";

export default device({
  model: "base",
  provides: { base: Base },
  powerOn: () => ({ base: { ping: () => "pong" } }),
});
`;

/** A store that can crash on demand; its connector file decides its contract. */
const STORE = `import { device } from "racku";
import { Count, Store } from "../connectors.ts";

const id = crypto.randomUUID();

export default device({
  model: "store",
  provides: { store: Store, count: Count },
  powerOn: () => ({
    store: { id: () => id },
    count: {
      inc: () => ({ n: 0, version: "store" }),
      crash: () => {
        setTimeout(() => process.exit(3), 0);
      },
    },
  }),
});
`;

const CLIENT = `import { device } from "racku";
import { Client, Store } from "../connectors.ts";

export default device({
  model: "client",
  needs: { store: Store },
  provides: { client: Client },
  async powerOn(ctx) {
    const seen = await ctx.ports.store.id(undefined);
    return { client: { seen: () => seen } };
  },
});
`;

/** The client with a port that makes it crash on demand, as the store's does. */
const CRASHING_CLIENT = CLIENT.replace("{ Client, Store }", "{ Client, Count, Store }")
  .replace("provides: { client: Client }", "provides: { client: Client, count: Count }")
  .replace(
    "return { client: { seen: () => seen } };",
    `const crash = () => {
      setTimeout(() => process.exit(3), 0);
    };
    const count = { inc: () => ({ n: 0, version: "client" }), crash };
    return { client: { seen: () => seen }, count };`,
  );

/**
 * Comes before the text of a device that awaits `held()`: it waits for as long as a file named
 * `hold` lies beside the device file, and writes a file named `holds` there as it waits.
 */
const HELD = `import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

async function held(): Promise<void> {
  while (existsSync(join(import.meta.dir, "hold"))) {
    writeFileSync(join(import.meta.dir, "holds"), "");
    await Bun.sleep(5);
  }
}
`;

/** A device's text whose `powerOn` awaits `held()` first. */
function heldPowerOn(text: string): string {
  const powerOn = "powerOn: () => ({";
  if (!text.includes(powerOn)) throw new Error(`no ${powerOn} in the device's text`);
  return `${HELD}${text.replace(powerOn, "powerOn: async () => (await held(), {")}`;
}

/**
 * A device's text whose `powerOn` fails once a file named `broken` lies beside the device file,
 * as one whose resource is gone: firmware built from it no longer starts then.
 */
function fragile(text: string, model: string): string {
  const powerOn = "powerOn: () => ({";
  if (!text.includes(powerOn)) throw new Error(`no ${powerOn} in the device's text`);
  return `import { existsSync } from "node:fs";
import { join } from "node:path";

function refuseIfBroken(): void {
  if (existsSync(join(import.meta.dir, "broken"))) throw new Error("${model}'s resource is gone");
}
${text.replace(powerOn, "powerOn: () => (refuseIfBroken(), {")}`;
}

async function app(files: Record<string, string>): Promise<TempApp> {
  const created = await tempApp();
  apps.push(created);
  await created.write("connectors.ts", CONNECTORS);
  for (const [path, content] of Object.entries(files)) await created.write(path, content);
  return created;
}

const COUNTER_RACK = { slots: { 1: slot("./devices/base.ts"), 2: slot("./devices/counter.ts") } };

function counterStatus(running: RackHandle) {
  return running.status().find((s) => s.name === "counter");
}

async function inc(running: RackHandle): Promise<{ n: number; version: string }> {
  return (await running.call("counter.count", "inc", undefined)) as { n: number; version: string };
}

/**
 * The status of a device each time one of its instances powers on, read in the event listener,
 * where nothing else can run between the install and the read.
 */
function poweredOn(running: RackHandle, device: string): SlotStatus[] {
  const seen: SlotStatus[] = [];
  running.subscribe((event) => {
    if (event.type !== "power" || event.state !== "on" || event.device !== device) return;
    const status = running.status().find((s) => s.name === device);
    if (status !== undefined) seen.push(status);
  });
  return seen;
}

// @doc docs/guides/updates.md#fallback
describe("passive fallback", () => {
  // README.md, "Update safety".
  test("a new instance that crashes on probation falls back to the known-good firmware", async () => {
    const created = await app({ "devices/base.ts": BASE, "devices/counter.ts": counter("v1") });
    const { running } = await startRack(COUNTER_RACK, { baseDir: created.dir });
    const v1 = counterStatus(running)?.firmware;
    await created.write("devices/counter.ts", counter("v2", { crashOnInc: true }));
    await running.reload();
    const v2 = counterStatus(running)?.firmware;
    expect(counterStatus(running)).toMatchObject({
      knownGood: v1,
      probationUntil: expect.any(Number),
    });
    await inc(running);
    await waitFor(
      () => counterStatus(running)?.firmware === v1 && counterStatus(running)?.state === "degraded",
    );
    expect(counterStatus(running)?.error?.code).toBe("RACK_DEVICE_FAULT");
    expect(await inc(running)).toEqual({ n: 1, version: "v1" });
    // The slot reports the fallback once the known-good instance is installed, and the history
    // records it once the fallback has finished, so the instance can answer a call before that.
    const newest = await waitFor(() => {
      const [record] = running.history("counter");
      return record?.cause === "fallback" && record;
    });
    expect(newest).toMatchObject({
      cause: "fallback",
      mode: "restart",
      from: v2,
      to: v1,
      ok: true,
      error: { code: "RACK_DEVICE_FAULT" },
    });
  });

  // The crash comes while the update still waits for the old instance's powerOff. The rack reset
  // the new firmware after it, and fell back only when that crashed again.
  test("a new instance that crashes before its update has ended falls back without a reset", async () => {
    const powerOff = "snapshot: () => ({ n }),";
    const created = await app({
      "devices/base.ts": BASE,
      "devices/counter.ts": `${HELD}${counter("v1").replace(powerOff, `powerOff: held,\n  ${powerOff}`)}`,
      "devices/hold": "",
    });
    const { running } = await startRack(COUNTER_RACK, { baseDir: created.dir });
    const v1 = counterStatus(running)?.firmware;
    await created.write("devices/counter.ts", counter("v2"));
    const reloading = running.reload();
    await waitFor(() => existsSync(join(created.dir, "devices/holds")));
    const v2 = counterStatus(running)?.firmware;
    expect(v2).not.toBe(v1);
    const seen = poweredOn(running, "counter");
    await running.call("counter.count", "crash", undefined);
    await waitFor(() => counterStatus(running)?.crashes === 1);
    await rm(join(created.dir, "devices/hold"));
    expect((await reloading).map(({ device, error }) => [device, error])).toEqual([
      ["counter", undefined],
    ]);
    const newest = await waitFor(() => {
      const [record] = running.history("counter");
      return record?.cause === "fallback" && record;
    });
    expect(newest).toMatchObject({ from: v2, to: v1, ok: true });
    expect(seen.map(({ firmware }) => firmware)).toEqual([v1 ?? null]);
  });

  test("an instance on probation that crashes during a swap that fails falls back", async () => {
    const created = await app({ "devices/base.ts": BASE, "devices/counter.ts": counter("v1") });
    const { running } = await startRack(COUNTER_RACK, { baseDir: created.dir });
    const v1 = counterStatus(running)?.firmware;
    await created.write("devices/counter.ts", counter("v2"));
    await running.reload();
    const v2 = counterStatus(running)?.firmware;
    await created.write("devices/hold", "");
    const failing = heldPowerOn(counter("v3")).replace("await held()", "await held(), refuse()");
    await created.write(
      "devices/counter.ts",
      `${failing}\nfunction refuse() { throw new Error("no v3"); }\n`,
    );
    const swapping = errorOf(running.swap("counter"));
    await waitFor(() => existsSync(join(created.dir, "devices/holds")));
    const seen = poweredOn(running, "counter");
    await running.call("counter.count", "crash", undefined);
    await waitFor(() => counterStatus(running)?.crashes === 1);
    await rm(join(created.dir, "devices/hold"));
    expect((await swapping).message).toContain("no v3");
    const newest = await waitFor(() => {
      const [record] = running.history("counter");
      return record?.cause === "fallback" && record;
    });
    expect(newest).toMatchObject({ from: v2, to: v1, ok: true });
    expect(newest.error?.message).toContain("exited with code 3");
    expect(seen.map(({ firmware }) => firmware)).toEqual([v1 ?? null]);
  });

  // The reload has built the file that the device ran as it started, and not the one that the
  // fallback brings back.
  test("a device that falls back to another file during a reload stays on it, and the reload applies the rest", async () => {
    const created = await app({
      "devices/base.ts": BASE,
      "devices/counter.ts": counter("v1"),
      "devices/next.ts": counter("v2"),
    });
    const { running } = await startRack(COUNTER_RACK, { baseDir: created.dir });
    await running.swap("counter", "./devices/next.ts");
    expect((await inc(running)).version).toBe("v2");
    // The base's new instance holds the reload in its powerOn until the test lets it go on.
    const powerOn = "powerOn: () => ({";
    expect(BASE).toContain(powerOn);
    await created.write(
      "devices/base.ts",
      `import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
${BASE.replace(powerOn, "powerOn: async () => (await held(), {")}
async function held() {
  writeFileSync(join(import.meta.dir, "holds"), "");
  while (!existsSync(join(import.meta.dir, "go"))) await Bun.sleep(5);
}
`,
    );
    const reloading = running.reload();
    await waitFor(() => existsSync(join(created.dir, "devices/holds")));
    await running.call("counter.count", "crash", undefined);
    await waitFor(() => running.history("counter")[0]?.cause === "fallback");
    await created.write("devices/go", "");
    expect((await reloading).map(({ device, error }) => [device, error?.code])).toEqual([
      ["base", undefined],
    ]);
    expect(counterStatus(running)).toMatchObject({
      state: "degraded",
      source: join(created.dir, "devices/counter.ts"),
    });
    expect((await inc(running)).version).toBe("v1");
  });

  // @doc docs/guides/testing.md#crashes-and-hangs
  // @decision .agents/decisions/261119_205416-injected-faults.md#tests
  test("an injected crash during probation falls back to the known-good firmware, as a real one does", async () => {
    const created = await app({ "devices/base.ts": BASE, "devices/counter.ts": counter("v1") });
    const { running } = await startRack(COUNTER_RACK, {
      baseDir: created.dir,
      faultInjection: true,
    });
    const v1 = counterStatus(running)?.firmware;
    await created.write("devices/counter.ts", counter("v2"));
    await running.reload();
    const v2 = counterStatus(running)?.firmware;
    expect(counterStatus(running)?.knownGood).toBe(v1);
    await running.injectFault("counter", "crash");
    await waitFor(
      () => counterStatus(running)?.firmware === v1 && counterStatus(running)?.state === "degraded",
    );
    // The slot reports the fallback once the known-good instance is installed, and the history
    // records it once the fallback has finished.
    const newest = await waitFor(() => {
      const [record] = running.history("counter");
      return record?.cause === "fallback" && record;
    });
    expect(newest).toMatchObject({ cause: "fallback", from: v2, to: v1 });
  });

  // Chassis, since the test runner's process calls no listener of a sled device's Worker, by the
  // fifth Bun bug.
  // @doc docs/guides/testing.md#crashes-and-hangs
  // @decision .agents/decisions/261216_221231-injected-crashes-and-own-listeners.md#tests
  test("an injected crash during probation falls back also when the update's own code takes uncaught exceptions", async () => {
    const created = await app({ "devices/base.ts": BASE, "devices/counter.ts": counter("v1") });
    const { running } = await startRack(
      {
        slots: {
          1: slot("./devices/base.ts"),
          2: slot("./devices/counter.ts", { form: "chassis" }),
        },
      },
      { baseDir: created.dir, faultInjection: true },
    );
    const v1 = counterStatus(running)?.firmware;
    const listener = 'process.on("uncaughtException", () => {});';
    await created.write("devices/counter.ts", `${counter("v2")}\n${listener}\n`);
    await running.reload();
    const v2 = counterStatus(running)?.firmware;
    expect(counterStatus(running)?.knownGood).toBe(v1);
    await running.injectFault("counter", "crash");
    const newest = await waitFor(() => {
      const [record] = running.history("counter");
      return record?.cause === "fallback" && record;
    });
    expect([newest.from, newest.to, newest.ok]).toEqual([v2 ?? "", v1 ?? "", true]);
    expect([counterStatus(running)?.firmware, counterStatus(running)?.state]).toEqual([
      v1,
      "degraded",
    ]);
  });

  test("a fallback reports the slot degraded, with the crash, from the moment the known-good instance is installed", async () => {
    const created = await app({ "devices/base.ts": BASE, "devices/counter.ts": counter("v1") });
    const { running } = await startRack(COUNTER_RACK, { baseDir: created.dir });
    const v1 = counterStatus(running)?.firmware;
    await created.write("devices/counter.ts", counter("v2", { crashOnInc: true }));
    await running.reload();
    const seen = poweredOn(running, "counter");
    await inc(running);
    await waitFor(() => seen.length > 0);
    expect(seen[0]).toMatchObject({
      firmware: v1,
      state: "degraded",
      error: { code: "RACK_DEVICE_FAULT" },
    });
  });

  test("after probation, the new firmware is known-good, and a crash resets it as usual", async () => {
    const created = await app({ "devices/base.ts": BASE, "devices/counter.ts": counter("v1") });
    const { running } = await startRack(COUNTER_RACK, { baseDir: created.dir, probation: 100 });
    await created.write("devices/counter.ts", counter("v2"));
    await running.reload();
    const v2 = counterStatus(running)?.firmware;
    await waitFor(() => counterStatus(running)?.knownGood === v2);
    expect(counterStatus(running)?.probationUntil).toBeUndefined();
    await running.call("counter.count", "crash", undefined);
    await waitFor(
      () => counterStatus(running)?.state === "online" && counterStatus(running)?.crashes === 1,
    );
    expect(counterStatus(running)?.firmware).toBe(v2);
  });

  // A timer runs a longer delay after 1 ms, which made such firmware known-good at once, so a
  // crash reset it instead of falling back.
  // @doc docs/reference/limits.md#timeouts
  // @decision .agents/decisions/261210_222347-long-timeouts.md#tests
  test("a probation longer than a timer can wait lasts: 100 ms after a reload the old firmware is still known-good, and a crash falls back", async () => {
    const created = await app({ "devices/base.ts": BASE, "devices/counter.ts": counter("v1") });
    const { running } = await startRack(COUNTER_RACK, {
      baseDir: created.dir,
      probation: 2 ** 31,
    });
    const v1 = counterStatus(running)?.firmware;
    await created.write("devices/counter.ts", counter("v2", { crashOnInc: true }));
    await running.reload();
    const v2 = counterStatus(running)?.firmware;
    await Bun.sleep(100);
    const status = counterStatus(running);
    expect(status?.knownGood).toBe(v1);
    expect(typeof status?.probationUntil).toBe("number");
    await inc(running);
    await waitFor(
      () => counterStatus(running)?.firmware === v1 && counterStatus(running)?.state === "degraded",
    );
    // The slot reports the fallback once the known-good instance is installed, and the history
    // records it once the fallback has finished.
    const newest = await waitFor(() => {
      const [record] = running.history("counter");
      return record?.cause === "fallback" && record;
    });
    expect(newest).toMatchObject({ cause: "fallback", from: v2, to: v1 });
    expect(await timerWarnings()).toEqual([]);
  });

  test("probation: 0 turns fallback off", async () => {
    const created = await app({ "devices/base.ts": BASE, "devices/counter.ts": counter("v1") });
    const { running } = await startRack(COUNTER_RACK, { baseDir: created.dir, probation: 0 });
    await created.write("devices/counter.ts", counter("v2"));
    await running.reload();
    const v2 = counterStatus(running)?.firmware;
    expect(counterStatus(running)?.knownGood).toBe(v2);
    await running.call("counter.count", "crash", undefined);
    await waitFor(
      () => counterStatus(running)?.state === "online" && counterStatus(running)?.crashes === 1,
    );
    expect(counterStatus(running)?.firmware).toBe(v2);
  });

  test("a group replaced together falls back together", async () => {
    const created = await app({ "devices/store.ts": STORE, "devices/client.ts": CLIENT });
    const { running } = await startRack(
      { slots: { 1: slot("./devices/store.ts"), 2: slot("./devices/client.ts") } },
      { baseDir: created.dir },
    );
    const before = Object.fromEntries(running.status().map((s) => [s.name, s.firmware]));
    await created.write("connectors.ts", CONNECTORS.replace("demo.store/v1", "demo.store/v2"));
    expect((await running.reload()).map((result) => result.mode)).toEqual(["cold", "cold"]);
    const updated = Object.fromEntries(running.status().map((s) => [s.name, s.firmware]));
    await running.call("store.count", "crash", undefined);
    await waitFor(() =>
      running.status().every((s) => s.firmware === before[s.name] && s.state !== "resetting"),
    );
    expect(await running.call("client.client", "seen", undefined)).toBe(
      await running.call("store.store", "id", undefined),
    );
    // The slots report the fallback as the rack installs the known-good instances, and the
    // history records the group's fallback once every member is installed, so the instances can
    // answer calls before that. Each record names the firmware that its device fell back from,
    // the crashed device's too, whose instance the crash took.
    const fallbacks = await waitFor(() => {
      const records = running.history().filter((record) => record.cause === "fallback");
      return records.length >= 2 && records;
    });
    expect(fallbacks.map((record) => [record.device, record.from, record.to, record.ok])).toEqual([
      ["client", updated.client ?? null, before.client ?? null, true],
      ["store", updated.store ?? null, before.store ?? null, true],
    ]);
  });

  test("a group fallback reports the crashed device degraded, with the crash, from the moment its known-good instance is installed", async () => {
    const created = await app({ "devices/store.ts": STORE, "devices/client.ts": CLIENT });
    const { running } = await startRack(
      { slots: { 1: slot("./devices/store.ts"), 2: slot("./devices/client.ts") } },
      { baseDir: created.dir },
    );
    const good = running.status()[0]?.firmware;
    await created.write("connectors.ts", CONNECTORS.replace("demo.store/v1", "demo.store/v2"));
    await running.reload();
    const seen = poweredOn(running, "store");
    await running.call("store.count", "crash", undefined);
    await waitFor(() => seen.length > 0);
    expect(seen[0]).toMatchObject({
      firmware: good,
      state: "degraded",
      error: { code: "RACK_DEVICE_FAULT" },
    });
  });

  // The history covers every fallback, whether it succeeded or failed. A fallback whose
  // known-good firmware failed to start left no record: the rack recorded one only when the slot
  // had an instance afterward.
  // @doc docs/guides/updates.md#history
  test("a fallback whose known-good firmware no longer starts leaves a failed record, with the error", async () => {
    const created = await app({
      "devices/base.ts": BASE,
      "devices/counter.ts": fragile(counter("v1"), "counter"),
    });
    const { running } = await startRack(COUNTER_RACK, { baseDir: created.dir });
    const v1 = counterStatus(running)?.firmware;
    await created.write("devices/counter.ts", counter("v2"));
    await running.reload();
    const v2 = counterStatus(running)?.firmware;
    await created.write("devices/broken", "");
    await running.call("counter.count", "crash", undefined);
    // The rack tries the known-good firmware up to the crash limit before the slot faults.
    const newest = await waitFor(() => {
      const [record] = running.history("counter");
      return record?.cause === "fallback" && record;
    }, 10_000);
    expect(newest).toMatchObject({
      cause: "fallback",
      mode: "restart",
      from: v2,
      to: v1,
      ok: false,
    });
    expect(newest.error?.message).toContain("counter's resource is gone");
    expect(counterStatus(running)).toMatchObject({ state: "faulted", firmware: null });
    expect(counterStatus(running)?.error).toEqual(newest.error);
  }, 15_000);

  // @doc docs/guides/updates.md#history
  test("a group fallback whose known-good firmware no longer starts leaves a failed record for each device of the group, with the error", async () => {
    const created = await app({
      "devices/store.ts": fragile(STORE, "store"),
      "devices/client.ts": CLIENT,
    });
    const { running } = await startRack(
      { slots: { 1: slot("./devices/store.ts"), 2: slot("./devices/client.ts") } },
      { baseDir: created.dir },
    );
    const good = Object.fromEntries(running.status().map((s) => [s.name, s.firmware]));
    await created.write("connectors.ts", CONNECTORS.replace("demo.store/v1", "demo.store/v2"));
    expect((await running.reload()).map((result) => result.mode)).toEqual(["cold", "cold"]);
    const updated = Object.fromEntries(running.status().map((s) => [s.name, s.firmware]));
    await created.write("devices/broken", "");
    await running.call("store.count", "crash", undefined);
    const fallbacks = await waitFor(() => {
      const records = running.history().filter((record) => record.cause === "fallback");
      return records.length >= 2 && records;
    }, 10_000);
    expect(fallbacks.map((record) => [record.device, record.from, record.to, record.ok])).toEqual([
      ["client", updated.client ?? null, good.client ?? null, false],
      ["store", updated.store ?? null, good.store ?? null, false],
    ]);
    for (const record of fallbacks) {
      expect(record.error?.message).toContain("store's resource is gone");
    }
  }, 15_000);
});

// @doc docs/guides/updates.md#fallback
describe("devices on probation together", () => {
  const SECOND_CONTRACT = CONNECTORS.replace("demo.store/v1", "demo.store/v2");

  const firmwareOf = (running: RackHandle) =>
    Object.fromEntries(running.status().map((s) => [s.name, s.firmware]));

  const statusOf = (running: RackHandle, name: string) =>
    running.status().find((s) => s.name === name);

  /**
   * Starts a base, a store, and the store's client, and changes the contract between the last
   * two, so that the reload puts them on probation together.
   *
   * @param update The files that the change writes besides the connectors.
   */
  async function changedContract(
    options: StartOptions = {},
    files: Record<string, string> = {},
    update: Record<string, string> = {},
  ) {
    const created = await app({
      // The base imports connectors of its own, so that the change leaves it alone.
      "base-connectors.ts": CONNECTORS,
      "devices/base.ts": heldPowerOn(BASE.replace("../connectors.ts", "../base-connectors.ts")),
      "devices/store.ts": STORE,
      "devices/client.ts": CRASHING_CLIENT,
      ...files,
    });
    const spec = {
      slots: {
        1: slot("./devices/base.ts"),
        2: slot("./devices/store.ts"),
        3: slot("./devices/client.ts"),
      },
    };
    const { running } = await startRack(spec, { baseDir: created.dir, ...options });
    const good = firmwareOf(running);
    await created.write("connectors.ts", SECOND_CONTRACT);
    for (const [path, content] of Object.entries(update)) await created.write(path, content);
    return { created, running, good };
  }

  /** Reloads the store and its client for the changed contract. */
  async function replaceBoth(running: RackHandle) {
    const results = await running.reload();
    expect(results.map(({ device, mode, error }) => [device, mode, error])).toEqual([
      ["store", "cold", undefined],
      ["client", "cold", undefined],
    ]);
    return firmwareOf(running);
  }

  /** Keeps the rack busy with a restart of the base, until the returned function lets it end. */
  async function keepBusy(created: TempApp, running: RackHandle) {
    await created.write("devices/hold", "");
    const restarting = running.restart("base");
    await waitFor(() => existsSync(join(created.dir, "devices/holds")));
    return async () => {
      await rm(join(created.dir, "devices/hold"));
      await restarting;
    };
  }

  /** Waits until the store and its client have fallen back together, and serve each other. */
  async function fellBack(running: RackHandle, good: Record<string, string | null>) {
    const records = await waitFor(() => {
      const found = running.history().filter((record) => record.cause === "fallback");
      return found.length >= 2 && found;
    }, 10_000);
    expect(records.map(({ device, to, ok }) => [device, to, ok])).toEqual([
      ["client", good.client ?? null, true],
      ["store", good.store ?? null, true],
    ]);
    expect(firmwareOf(running)).toEqual(good);
    expect(await running.call("client.client", "seen", undefined)).toBe(
      await running.call("store.store", "id", undefined),
    );
  }

  // The fallback waits its turn among the rack's operations, and took back firmware that had
  // come in the meantime.
  test("an update that comes before their fallback, and brings the device that crashed other firmware, stays", async () => {
    const { created, running } = await changedContract();
    const updated = await replaceBoth(running);
    const goOn = await keepBusy(created, running);
    const fixed = STORE.replace('version: "store"', 'version: "fixed"');
    await created.write("devices/store.ts", fixed);
    const fixing = running.swap("store");
    await running.call("store.count", "crash", undefined);
    await waitFor(() => statusOf(running, "store")?.state === "resetting");
    await goOn();
    await fixing;
    // An operation that comes after the fallback ends once the fallback has had its turn.
    await running.restart("base");
    expect(running.history().filter(({ cause }) => cause === "fallback")).toEqual([]);
    expect(await running.call("store.count", "inc", undefined)).toEqual({ n: 0, version: "fixed" });
    expect(statusOf(running, "client")).toMatchObject({
      firmware: updated.client,
      state: "online",
      probationUntil: statusOf(running, "store")?.probationUntil,
    });
  });

  // The update put only its own device on a new probation, so its crash took it back alone, to
  // firmware of the contract before.
  test.each(["store", "client"])(
    "after another update of the store alone, a crash of the %s takes both back",
    async (crashing) => {
      const { created, running, good } = await changedContract();
      await replaceBoth(running);
      const again = STORE.replace('version: "store"', 'version: "again"');
      await created.write("devices/store.ts", again);
      expect((await running.reload()).map(({ device, mode }) => [device, mode])).toEqual([
        ["store", "hot"],
      ]);
      await running.call(`${crashing}.count`, "crash", undefined);
      await fellBack(running, good);
    },
  );

  test("another update of one of them starts the probation of both again, and they become known-good together", async () => {
    const { created, running } = await changedContract({ probation: 2_000 });
    await replaceBoth(running);
    const first = statusOf(running, "client")?.probationUntil ?? 0;
    const again = STORE.replace('version: "store"', 'version: "again"');
    await created.write("devices/store.ts", again);
    await running.reload();
    const both = ["store", "client"];
    const [store = 0, client = 0] = both.map((name) => statusOf(running, name)?.probationUntil);
    expect(store).toBeGreaterThan(first);
    expect(client).toBe(store);
    const updated = firmwareOf(running);
    const proved = await waitFor(() => {
      const found = both.filter((name) => statusOf(running, name)?.knownGood === updated[name]);
      return found.length > 0 && found;
    });
    expect(proved).toEqual(both);
    expect(both.map((name) => statusOf(running, name)?.probationUntil)).toEqual([
      undefined,
      undefined,
    ]);
  });

  // The rack reset the store from its new firmware, whose client then ran on alone.
  test("a crash of one while the other still starts takes both back without a reset", async () => {
    const { created, running, good } = await changedContract(
      {},
      {},
      {
        "devices/store.ts": STORE.replace(
          "id: () => id",
          "id: () => { setTimeout(() => process.exit(3), 0); return id; }",
        ),
        "devices/client.ts": `${HELD}${CRASHING_CLIENT.replace("const crash", "await held();\n    const crash")}`,
        "devices/hold": "",
      },
    );
    const replacing = replaceBoth(running);
    await waitFor(() => statusOf(running, "store")?.crashes === 1);
    const seen = poweredOn(running, "store");
    await rm(join(created.dir, "devices/hold"));
    await replacing;
    await fellBack(running, good);
    expect(seen.map(({ firmware }) => firmware)).toEqual([good.store ?? null]);
  });

  test("two that crash while the rack is busy stay down until both fall back, also past the end of their probation", async () => {
    const { created, running, good } = await changedContract({ probation: 2_000 });
    await replaceBoth(running);
    const until = statusOf(running, "client")?.probationUntil ?? 0;
    const goOn = await keepBusy(created, running);
    const seen = [poweredOn(running, "store"), poweredOn(running, "client")];
    await running.call("store.count", "crash", undefined);
    await running.call("client.count", "crash", undefined);
    await waitFor(() => Date.now() > until + 100);
    for (const name of ["store", "client"]) {
      expect(statusOf(running, name)).toMatchObject({
        firmware: null,
        knownGood: good[name],
        state: "resetting",
      });
    }
    await goOn();
    await fellBack(running, good);
    expect(seen.map((statuses) => statuses.map(({ firmware }) => firmware))).toEqual([
      [good.store ?? null],
      [good.client ?? null],
    ]);
  });

  // The store's thread still blocks as its client crashes on the call that the watchdog's bite
  // failed, and the fallback failed as the store was resetting.
  test("a hang of one that takes the other down takes both back once its thread has ended", async () => {
    const pipes = await app({});
    const pipe = await blockingPipe(pipes.dir);
    try {
      const { running, good } = await changedContract(
        { watchdog: 1_000 },
        {},
        {
          "devices/store.ts": `import { readFileSync } from "node:fs";
${STORE.replace("id: () => id", `id: () => (asked++ > 0 ? readFileSync(${JSON.stringify(pipe.path)}, "utf8") : id)`)}
let asked = 0;
`,
          // Nothing takes the failure of its second call.
          "devices/client.ts": CRASHING_CLIENT.replace(
            "seen: () => seen",
            "seen: () => (void ctx.ports.store.id(undefined), seen)",
          ),
        },
      );
      await replaceBoth(running);
      await running.call("client.client", "seen", undefined);
      await waitFor(() => statusOf(running, "client")?.crashes === 1);
      expect(running.history().filter(({ cause }) => cause === "fallback")).toEqual([]);
      await pipe.release();
      await fellBack(running, good);
    } finally {
      await pipe.close();
    }
  }, 15_000);

  // The store runs its known-good firmware again, so its own crash resets it.
  describe("a crash of one while another resets from its known-good firmware", () => {
    async function crashBoth(options: StartOptions = {}) {
      const { created, running, good } = await changedContract(options, {
        "devices/store.ts": heldPowerOn(STORE),
      });
      await replaceBoth(running);
      await created.write("connectors.ts", CONNECTORS);
      const client = CRASHING_CLIENT.replace('version: "client"', 'version: "again"');
      await created.write("devices/client.ts", client);
      const updated = await replaceBoth(running);
      expect(updated.store).toBe(good.store as string);
      expect(statusOf(running, "store")?.probationUntil).toBeUndefined();
      await created.write("devices/hold", "");
      await running.call("store.count", "crash", undefined);
      await waitFor(() => existsSync(join(created.dir, "devices/holds")));
      await running.call("client.count", "crash", undefined);
      await waitFor(() => statusOf(running, "client")?.crashes === 1);
      return { created, running, good, updated };
    }

    test("takes both back once the reset has ended", async () => {
      const { created, running, good } = await crashBoth();
      await rm(join(created.dir, "devices/hold"));
      await fellBack(running, good);
    });

    test("resets it alone when the reset lasts longer than hookTimeout", async () => {
      const { created, running, updated } = await crashBoth({ hookTimeout: 1_000 });
      const [newest] = await waitFor(() => {
        const found = running.history("client").filter(({ cause }) => cause === "fallback");
        return found.length > 0 && found;
      });
      expect(newest).toMatchObject({ ok: false, error: { code: "RACK_SWAP_REJECTED" } });
      expect(newest?.error?.message).toContain("store is resetting");
      await rm(join(created.dir, "devices/hold"));
      await waitFor(() => running.status().every(({ state }) => state === "online"));
      expect(firmwareOf(running)).toEqual(updated);
    });
  });
});

// The firmware that a device falls back to can need what the newer one didn't, wherever the plan or
// an edited manifest put it since.
// @doc docs/guides/updates.md#fallback
// @decision .agents/decisions/261223_010700-where-devices-sit.md#wires
describe("what a device needs after a fallback", () => {
  /** Starts a rack of parts in `devices`, and reloads it with new versions of `x` and `others`. */
  const updated = async (
    files: Record<string, string>,
    spec: RackSpec,
    x: string,
    manifests: RackSpec[] = [],
    others: Record<string, string> = {},
  ) => {
    const created = await partsApp(
      apps,
      Object.fromEntries(Object.entries(files).map(([name, text]) => [`devices/${name}.ts`, text])),
    );
    const { running, rec } = await startRack(spec, { baseDir: created.dir, plan: false });
    for (const manifest of manifests.slice(0, -1)) await running.reload(rack("test", manifest));
    await created.write("devices/x.ts", x);
    for (const [name, text] of Object.entries(others)) {
      await created.write(`devices/${name}.ts`, text);
    }
    const last = manifests.at(-1);
    const results = steps(await running.reload(last && rack("test", last)));
    return { created, running, rec, results, ...parts(created, running) };
  };
  const D = part("d", { gives: "D" });
  const X = part("x", { needs: ["D"] });

  test("a device that falls back moves above the device that its earlier firmware needs, and reaches it", async () => {
    const { rec, results, sit, state, crash, reaches } = await updated(
      { d: D, x: X },
      { devices: ["./devices"], roots: ["x", "d"] },
      part("x", { v: 2, priority: 10 }),
    );
    expect([results, sit()]).toEqual([["x hot"], ["U1 x", "U2 d"]]);
    await crash("x");
    await waitFor(() => state("x") === "degraded" && sit()[0] === "U1 d");
    expect(sit()).toEqual(["U1 d", "U2 x"]);
    expect(await reaches("x")).toEqual({ d: "d1" });
    expect(placeWarnings(rec)).toEqual(["x: U1 -> U2", "d: U2 -> U1"]);
  });

  test("a fallback to firmware whose provider the update took away runs without it, with a warning, and its calls fail", async () => {
    const { rec, results, state, crash, reaches } = await updated(
      { d: D, x: X },
      { devices: ["./devices"], roots: ["x"] },
      part("x", { v: 2 }),
    );
    expect(results).toEqual(["x hot", "d unplug"]);
    await crash("x");
    await waitFor(() => state("x") === "degraded");
    expect(await reaches("x")).toEqual({ d: "RACK_LINK_DOWN" });
    expect(placeWarnings(rec)).toEqual(["x fell back without a provider for x.d (demo.d/v1)"]);
  });

  // @doc docs/concepts.md#the-gravity-rule
  // @doc docs/design.md#the-gravity-rule
  // @doc docs/reference/limits.md#slots
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261223_010700-where-devices-sit.md#what-no-order-holds
  test("a fallback can leave devices that need each other, or more than the rack holds, which all serve, with a warning", async () => {
    const cycle = await updated(
      { p: part("p", { gives: "P" }), x: part("x", { needs: ["P"], gives: "E" }) },
      { devices: ["./devices"], roots: ["p", "x"] },
      part("x", { v: 2, gives: "E" }),
      [],
      { p: part("p", { v: 2, needs: ["E"], gives: "P" }) },
    );
    expect(cycle.results.sort()).toEqual(["p hot", "x hot"]);
    await cycle.crash("x");
    const warned = (rec: Recorder) => waitFor(() => placeWarnings(rec).length > 0);
    await warned(cycle.rec);
    expect(placeWarnings(cycle.rec)).toEqual([
      "no order of slots puts every device above what it needs: p → x → p",
    ]);
    expect([await cycle.reaches("x"), await cycle.reaches("p")]).toEqual([
      { p: "p2" },
      { e: "x1" },
    ]);

    const full: RackSpec = {
      size: 2,
      slots: { 1: slot("./devices/x.ts"), 2: slot("./devices/y.ts") },
    };
    const tall = await updated(
      { x: part("x", { height: 2 }), y: part("y") },
      { size: 2, slots: { 1: slot("./devices/x.ts") } },
      part("x", { v: 2 }),
      [full],
    );
    expect(tall.results.sort()).toEqual(["x hot", "y plug"]);
    await tall.crash("x");
    await warned(tall.rec);
    expect([tall.sit(), placeWarnings(tall.rec)]).toEqual([
      ["U1 x", "U3 y"],
      ["y: U2 -> U3", "the devices end at U3, past the rack's 2U"],
    ]);
  });

  // A fallback waits for no operation, and brings back needs and ports that a running one doesn't
  // know of.
  // @doc docs/guides/updates.md#the-swap-sequence
  // @decision .agents/decisions/261112_035943-hot-swap.md#the-swap-sequence
  describe("beside an operation", () => {
    const placed: RackSpec = {
      slots: { 1: slot("./devices/d.ts"), 2: slot("./devices/x.ts"), 3: slot("./devices/y.ts") },
    };
    const OWN = part("x", { owns: ["D"] });
    const drops = { v: 2, waits: true };
    const uses = { ...drops, needs: ["D" as const] };
    const swap = (name: string) => (running: RackHandle) => running.swap(name);

    test.each<
      [what: string, x: string, file: [string, string], (running: RackHandle) => Promise<unknown>]
    >([
      ["a hot swap that drops the port", X, ["d", part("d", drops)], swap("d")],
      ["a cold swap that drops the port", X, ["d", part("d", { ...drops, cold: true })], swap("d")],
      ["a hot swap that uses its own device", OWN, ["y", part("y", uses)], swap("y")],
      [
        "a cold swap that uses its own device",
        OWN,
        ["y", part("y", { ...uses, cold: true })],
        swap("y"),
      ],
      [
        "a plug that uses its own device",
        OWN,
        ["z", part("z", uses)],
        (running) => running.plug(4, slot("./devices/z.ts")),
      ],
    ])(
      "a device that falls back keeps what it needs from %s meanwhile",
      async (_, x, file, start) => {
        const { created, running, rec, state, crash, reaches } = await updated(
          { d: D, x, y: part("y") },
          placed,
          part("x", { v: 2 }),
        );
        await created.write(`devices/${file[0]}.ts`, file[1]);
        const operation = start(running).catch((error) => error.code);
        await waitFor(() => rec.logs.some(({ message }) => message === "held"));
        await crash("x");
        await waitFor(() => state("x") === "degraded");
        await created.write("go", "");
        expect(await operation).toBe("RACK_SWAP_REJECTED");
        expect(await reaches("x")).toEqual({ d: "d1" });
      },
    );

    test.each<[what: string, file: [string, string], (running: RackHandle) => Promise<unknown>]>([
      ["a hot swap", ["x", part("x", { ...drops, needs: ["E"] })], swap("x")],
      ["a cold swap", ["x", part("x", { ...drops, needs: ["E"], cold: true })], swap("x")],
      [
        "a plug",
        ["z", part("z", { ...drops, needs: ["E"] })],
        (running) => running.plug(4, slot("./devices/z.ts")),
      ],
    ])(
      "%s is refused whose device needs what a fallback takes away meanwhile",
      async (_, file, start) => {
        const { created, running, rec, results, sit, state, crash, reaches } = await updated(
          { d: D, x: part("x"), y: part("y") },
          placed,
          part("x"),
          [],
          { d: part("d", { v: 2, gives: "E" }) },
        );
        expect(results).toEqual(["d hot"]);
        await created.write(`devices/${file[0]}.ts`, file[1]);
        const operation = start(running).catch((error) => error);
        await waitFor(() => rec.logs.some(({ message }) => message === "held"));
        await crash("d");
        await waitFor(() => state("d") === "degraded");
        await created.write("go", "");
        expect(await operation).toMatchObject({
          code: "RACK_SWAP_REJECTED",
          message: `${file[0]}.e needs demo.e/v1, which d.main does not provide now`,
        });
        expect(sit()).toEqual(["U1 d", "U2 x", "U3 y"]);
        expect(await reaches("x")).toEqual({});
      },
    );

    test.each([
      ["loads", "load"],
      ["powers on", true],
    ] as const)("it keeps that also while its earlier firmware %s", async (_, stalls) => {
      const { created, running, rec, state, crash, reaches } = await updated(
        { d: D, x: part("x", { needs: ["D"], stalls }), y: part("y") },
        placed,
        part("x", { v: 2 }),
      );
      await created.write("stall", "");
      await created.write("devices/d.ts", part("d", { v: 2 }));
      await crash("x");
      await waitFor(() => state("x") === "resetting");
      if (stalls === true) await waitFor(() => rec.logs.some(({ message }) => message === "held"));
      await expect(running.swap("d")).rejects.toMatchObject({ code: "RACK_SWAP_REJECTED" });
      await rm(join(created.dir, "stall"));
      await waitFor(() => state("x") === "degraded");
      expect(await reaches("x")).toEqual({ d: "d1" });
    });
  });

  test("a fallback uses the provider that the manifest gave its need last, not the one with which its firmware started", async () => {
    const files = { d: D, d2: part("d2", { gives: "D" }), x: X };
    const placed = (target?: string): RackSpec => ({
      slots: {
        1: slot("./devices/d.ts"),
        2: slot("./devices/d2.ts"),
        3: slot("./devices/x.ts"),
      },
      patch: target === undefined ? [] : [["x.d", `${target}.main`]],
    });
    const { state, crash, reaches } = await updated(files, placed("d"), part("x", { v: 2 }), [
      placed("d2"),
      placed(),
    ]);
    expect(await reaches("x")).toEqual({});
    await crash("x");
    await waitFor(() => state("x") === "degraded");
    expect(await reaches("x")).toEqual({ d: "d21" });
  });

  test("a fallback turns to the only device that provides what it needs, when its earlier provider is gone", async () => {
    const files = { d: D, d2: part("d2", { gives: "D" }), x: X };
    const placed = (provider: string): RackSpec => ({
      slots: { 1: slot(`./devices/${provider}.ts`), 2: slot("./devices/x.ts") },
    });
    const { results, state, crash, reaches } = await updated(
      files,
      placed("d"),
      part("x", { v: 2 }),
      [placed("d2")],
    );
    expect(results).toEqual(["d2 plug", "x hot", "d unplug"]);
    await crash("x");
    await waitFor(() => state("x") === "degraded");
    expect(await reaches("x")).toEqual({ d: "d21" });
  });

  test("a group falls back together also where its update renamed the port that they share, or turned a need around", async () => {
    const renamed = await updated(
      { d: D, x: X },
      { devices: ["./devices"], roots: ["x"] },
      part("x", { v: 2, needs: ["D2"] }),
      [],
      { d: part("d", { v: 2, gives: "D2", port: "store" }) },
    );
    expect(renamed.results).toEqual(["d cold", "x cold"]);
    expect(await renamed.reaches("x")).toEqual({ d: "d2" });
    await renamed.crash("x");
    await waitFor(() => renamed.state("x") === "degraded");
    expect(await renamed.reaches("x")).toEqual({ d: "d1" });

    const turned = await updated(
      {
        b: part("b", { gives: "D" }),
        p: part("p", { gives: "P", needs: ["D"], calls: true }),
        x: part("x", { needs: ["D", "P"], calls: true }),
      },
      { devices: ["./devices"], roots: ["x", "p"] },
      part("x", { v: 2, needs: ["D2"], gives: "E" }),
      [],
      {
        b: part("b", { v: 2, gives: "D2" }),
        p: part("p", { v: 2, needs: ["D2", "E"] }),
      },
    );
    expect(turned.results).toEqual(["b cold", "x cold", "p cold"]);
    await turned.crash("x");
    await waitFor(() => turned.state("x") === "degraded" && turned.sit()[1] === "U2 p");
    expect(turned.sit()).toEqual(["U1 b", "U2 p", "U3 x"]);
    expect(await turned.reaches("x")).toEqual({ d: "b1", p: "p1" });
  });

  test("a device that the manifest leaves out, and that stays, still falls back with those that its contract change replaced with it", async () => {
    const placed: RackSpec["slots"] = {
      2: slot("./devices/x.ts"),
      3: slot("./devices/y.ts"),
    };
    const { created, running, results, state, crash, reaches } = await updated(
      { d: D, x: X, y: part("y", { needs: ["D"] }) },
      { slots: { 1: slot("./devices/d.ts"), ...placed } },
      part("x", { v: 2, needs: ["D2"] }),
      [],
      { d: part("d", { v: 2, gives: "D2" }), y: part("y", { v: 2, needs: ["D2"] }) },
    );
    expect(results).toEqual(["d cold", "x cold", "y cold"]);
    await created.write("devices/x.ts", part("x", { v: 3 }));
    expect(steps(await running.reload(rack("test", { slots: placed })))).toEqual([
      "x hot",
      "y hot RACK_MANIFEST",
      "d unplug RACK_SWAP_REJECTED",
    ]);
    await crash("y");
    await waitFor(() => state("y") === "degraded");
    expect([await reaches("x"), await reaches("y")]).toEqual([{ d: "d1" }, { d: "d1" }]);
  });

  // @decision .agents/decisions/261223_010700-where-devices-sit.md#during-a-change
  test("a device whose unplug is refused, or that a manifest leaves out and that stays, is still on probation, and falls back when it crashes", async () => {
    const start = () =>
      updated(
        { d: D, x: X },
        { slots: { 1: slot("./devices/d.ts"), 2: slot("./devices/x.ts") } },
        X,
        [],
        { d: part("d", { v: 2, gives: "D" }) },
      );
    const refused = await start();
    expect(refused.results).toEqual(["d hot"]);
    expect(await codeOf(refused.running.unplug("d"))).toBe("RACK_SWAP_REJECTED");
    await refused.crash("d");
    await waitFor(() => refused.state("d") === "degraded");
    expect(await refused.reaches("x")).toEqual({ d: "d1" });

    const stays = await start();
    await stays.created.write("devices/x.ts", part("x", { v: 2, fails: true }));
    const without = rack("test", { slots: { 2: slot("./devices/x.ts") } });
    expect(steps(await stays.running.reload(without))).toEqual([
      "x hot RACK_HOOK_FAILED",
      "d unplug RACK_SWAP_REJECTED",
    ]);
    await stays.crash("d");
    await waitFor(() => stays.state("d") === "degraded");
    expect(await stays.reaches("x")).toEqual({ d: "d1" });
  });

  test("a fallback takes no device that another device's own need took over, and an own need none that another need uses; neither holds back another operation", async () => {
    const B = part("b", { gives: "B" });
    const shares = part("x", { needs: ["B"] });
    const owns = part("x", { owns: ["B"] });
    const placed: RackSpec = {
      slots: {
        1: slot("./devices/b.ts"),
        2: slot("./devices/x.ts"),
        3: slot("./devices/y.ts"),
      },
    };
    const created = await partsApp(apps, {
      "devices/b.ts": B,
      "devices/x.ts": shares,
      "devices/y.ts": part("y"),
    });
    const { running, rec } = await startRack(placed, { baseDir: created.dir });
    const { crash, state, reaches } = parts(created, running);
    await created.write("devices/x.ts", part("x", { v: 2 }));
    await created.write("devices/y.ts", part("y", { v: 2, owns: ["B"] }));
    expect(steps(await running.reload())).toEqual(["x hot", "y hot"]);
    await crash("x");
    await waitFor(() => state("x") === "degraded");
    expect([await reaches("x"), await reaches("y")]).toEqual([
      { b: "RACK_LINK_DOWN" },
      { b: "b1" },
    ]);
    expect(steps(await running.restart("y"))).toEqual(["y restart"]);
    expect(placeWarnings(rec)).toEqual(["x fell back without a provider for x.b (demo.b/v1)"]);

    // In a scanned rack, the plan gives the new x the shared b, which y uses too.
    const scanned = await updated(
      { b: B, x: owns, y: part("y", { needs: ["B"] }) },
      { devices: ["./devices"], roots: ["x", "y"] },
      part("x", { v: 2, needs: ["B"] }),
    );
    expect(scanned.results).toEqual(["x hot", "x-b unplug"]);
    await scanned.crash("x");
    await waitFor(() => scanned.state("x") === "degraded");
    expect([await scanned.reaches("x"), await scanned.reaches("y")]).toEqual([
      { b: "RACK_LINK_DOWN" },
      { b: "b1" },
    ]);
    expect(steps(await scanned.running.restart("y"))).toEqual(["y restart"]);
  });

  test("a fallback to a shared need turns to the shared device, and to the copy of its newer version only when nothing else provides the connector", async () => {
    const files = { b: part("b", { gives: "B" }), x: part("x", { needs: ["B"] }) };
    const owns = part("x", { v: 2, owns: ["B"] });
    const y = part("y", { needs: ["B"] });
    const shared = await updated(
      { ...files, y },
      { devices: ["./devices"], roots: ["x", "y"] },
      owns,
    );
    expect(await shared.reaches("x")).toEqual({ b: "x-b1" });
    await shared.crash("x");
    await waitFor(() => shared.state("x") === "degraded");
    expect(await shared.reaches("x")).toEqual({ b: "b1" });

    const alone = await updated(files, { devices: ["./devices"], roots: ["x"] }, owns);
    expect(alone.results).toEqual(["x-b plug", "x hot", "b unplug"]);
    await alone.crash("x");
    await waitFor(() => alone.state("x") === "degraded");
    expect(await alone.reaches("x")).toEqual({ b: "x-b1" });
  });

  test("a copy stays its owner's while that runs earlier firmware without the own need, so that nothing else turns to the copy", async () => {
    const { created, running, results, state, crash } = await updated(
      { b: part("b", { gives: "B" }), x: part("x") },
      { devices: ["./devices"], hotplug: ["./plugins"], roots: ["b", "x"] },
      part("x", { v: 2, owns: ["B"] }),
    );
    expect(results).toEqual(["x-b plug", "x hot"]);
    await crash("x");
    await waitFor(() => state("x") === "degraded");
    expect(running.status().find(({ name }) => name === "x-b")?.owner).toBe("x");
    // The connector has two providers now, and one of them is a copy.
    await created.write("plugins/t.ts", part("t", { needs: ["B"] }));
    expect(steps(await reloadHotplug(running))).toEqual(["t plug"]);
    expect(await running.call("t.part", "reaches", undefined)).toEqual({ b: "b1" });
  });
});

// @doc docs/guides/updates.md#rollback
describe("active rollback", () => {
  test("rollback goes back to the firmware before the current one, keeping the state", async () => {
    const created = await app({ "devices/base.ts": BASE, "devices/counter.ts": counter("v1") });
    const { running } = await startRack(COUNTER_RACK, { baseDir: created.dir });
    const v1 = counterStatus(running)?.firmware;
    await inc(running);
    await created.write("devices/counter.ts", counter("v2"));
    await running.reload();
    const v2 = counterStatus(running)?.firmware;
    expect(await inc(running)).toEqual({ n: 2, version: "v2" });
    const results = await running.rollback("counter");
    expect(results.map((result) => [result.device, result.from, result.to, result.mode])).toEqual([
      ["counter", v2 ?? null, v1 ?? null, "hot"],
    ]);
    expect(await inc(running)).toEqual({ n: 3, version: "v1" });
    expect(running.history("counter")[0]).toMatchObject({
      cause: "rollback",
      from: v2,
      to: v1,
      ok: true,
    });
    // A rollback to the known-good firmware starts no probation.
    expect(counterStatus(running)?.probationUntil).toBeUndefined();
  });

  // A restart whose build comes out the same, as one of a device whose file and the modules it
  // imports are unchanged, or a reload that changes only the configuration, records the same
  // firmware before and after. rollback() took the newest record that ended at the current
  // firmware, so it aimed at that same firmware, and refused with "already runs firmware".
  // @decision .agents/decisions/261211_025602-chassis-details.md#a-change-of-form
  test("after a restart, rollback goes back to the firmware before the current one, past the restart's record", async () => {
    const created = await app({ "devices/base.ts": BASE, "devices/counter.ts": counter("v1") });
    const { running } = await startRack(COUNTER_RACK, { baseDir: created.dir });
    const v1 = counterStatus(running)?.firmware ?? null;
    await created.write("devices/counter.ts", counter("v2"));
    await running.reload();
    const v2 = counterStatus(running)?.firmware ?? null;
    const restarted = await running.restart("counter");
    expect(restarted.map((result) => [result.device, result.from, result.to])).toEqual([
      ["counter", v2, v2],
    ]);
    const results = await running.rollback("counter");
    expect(results.map((result) => [result.device, result.from, result.to, result.mode])).toEqual([
      ["counter", v2, v1, "hot"],
    ]);
    expect((await inc(running)).version).toBe("v1");
    const records = running.history("counter").slice(0, 2);
    expect(records.map((record) => [record.cause, record.from, record.to, record.ok])).toEqual([
      ["rollback", v2, v1, true],
      ["restart", v2, v2, true],
    ]);
  });

  // rollback() passes over a record by its firmware, not by its cause. A restart rebuilds the
  // device from its file, so one after an edit that changed its build changes the firmware, and
  // rollback() undoes it as any other update, to the firmware that ran before it.
  // @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#active-rollback
  // @decision .agents/decisions/261211_025602-chassis-details.md#a-change-of-form
  test("after a restart that rebuilt an edited file, rollback goes back to the firmware before the restart", async () => {
    const created = await app({ "devices/base.ts": BASE, "devices/counter.ts": counter("v1") });
    const { running } = await startRack(COUNTER_RACK, { baseDir: created.dir });
    await created.write("devices/counter.ts", counter("v2"));
    await running.reload();
    const v2 = counterStatus(running)?.firmware ?? null;
    await created.write("devices/counter.ts", counter("v3"));
    const restarted = await running.restart("counter");
    const v3 = counterStatus(running)?.firmware ?? null;
    expect(v3).not.toBe(v2);
    expect(restarted.map((result) => [result.device, result.from, result.to])).toEqual([
      ["counter", v2, v3],
    ]);
    expect((await inc(running)).version).toBe("v3");
    const results = await running.rollback("counter");
    expect(results.map((result) => [result.device, result.from, result.to, result.mode])).toEqual([
      ["counter", v3, v2, "hot"],
    ]);
    expect((await inc(running)).version).toBe("v2");
  });

  // @decision .agents/decisions/261211_025602-chassis-details.md#a-change-of-form
  test("after a reload that changes only the configuration, rollback goes back to the firmware before the current one, and keeps the configuration", async () => {
    const created = await app({
      "devices/base.ts": BASE,
      "devices/counter.ts": counter("v1", { labelled: true }),
    });
    const labelled = (label: string): RackSpec => ({
      slots: {
        1: slot("./devices/base.ts"),
        2: slot("./devices/counter.ts", { config: { label } }),
      },
    });
    const { running } = await startRack(labelled("first"), { baseDir: created.dir });
    const v1 = counterStatus(running)?.firmware ?? null;
    await created.write("devices/counter.ts", counter("v2", { labelled: true }));
    await running.reload();
    const v2 = counterStatus(running)?.firmware ?? null;
    const reloaded = await running.reload(rack("test", labelled("second")));
    expect(reloaded.map((result) => [result.device, result.from, result.to])).toEqual([
      ["counter", v2, v2],
    ]);
    expect((await inc(running)).version).toBe("v2 second");
    const results = await running.rollback("counter");
    expect(results.map((result) => [result.device, result.from, result.to, result.mode])).toEqual([
      ["counter", v2, v1, "hot"],
    ]);
    // A rollback restores code only: the earlier firmware runs with the configuration that the
    // manifest gives now.
    expect((await inc(running)).version).toBe("v1 second");
    expect(running.history("counter")[0]).toMatchObject({
      cause: "rollback",
      from: v2,
      to: v1,
      ok: true,
    });
  });

  test("rollback with to goes back to any firmware the history keeps", async () => {
    const created = await app({ "devices/base.ts": BASE, "devices/counter.ts": counter("v1") });
    const { running } = await startRack(COUNTER_RACK, { baseDir: created.dir });
    const v1 = counterStatus(running)?.firmware as string;
    for (const version of ["v2", "v3"]) {
      await created.write("devices/counter.ts", counter(version));
      await running.reload();
    }
    await running.rollback("counter", { to: v1 });
    expect((await inc(running)).version).toBe("v1");
    const missing = await errorOf(running.rollback("counter", { to: "nope0000" }));
    expect([missing.code, missing.message]).toEqual([
      "RACK_SWAP_REJECTED",
      "firmware nope0000 of counter is no longer kept",
    ]);
  });

  // @doc docs/reference/errors.md#codes
  // @decision .agents/decisions/261124_100151-after-the-dashboard-review.md#rollback-and-restart-check-their-options
  test("rollback and restart refuse options of the wrong kind with RACK_INVALID_INPUT, before they do anything", async () => {
    const created = await app({ "devices/base.ts": BASE, "devices/counter.ts": counter("v1") });
    const { running } = await startRack(COUNTER_RACK, { baseDir: created.dir });
    const history = running.history();
    const events = running.events();
    const wrong = [
      running.rollback("counter", { to: 12345 as unknown as string }),
      running.rollback("counter", { to: "f".repeat(129) }),
      running.rollback("counter", "v1" as unknown as { to?: string }),
      running.restart("counter", { cascade: "false" as unknown as boolean }),
      running.restart("counter", null as unknown as { cascade?: boolean }),
    ];
    for (const attempt of wrong) expect((await errorOf(attempt)).code).toBe("RACK_INVALID_INPUT");
    // Nothing happened: no update, no record in the feed, and no error on the device.
    expect(running.history()).toEqual(history);
    expect(running.events()).toEqual(events);
    expect(counterStatus(running)?.error).toBeUndefined();
    // A to of the right kind that the rack doesn't keep fails as before.
    const unknown = await errorOf(running.rollback("counter", { to: "f".repeat(128) }));
    expect(unknown.code).toBe("RACK_SWAP_REJECTED");
  });

  test("rolling back a device of a group replacement takes the whole group back", async () => {
    const created = await app({ "devices/store.ts": STORE, "devices/client.ts": CLIENT });
    const { running } = await startRack(
      { slots: { 1: slot("./devices/store.ts"), 2: slot("./devices/client.ts") } },
      { baseDir: created.dir },
    );
    const before = running.status().map((s) => s.firmware);
    await created.write("connectors.ts", CONNECTORS.replace("demo.store/v1", "demo.store/v2"));
    await running.reload();
    const results = await running.rollback("store");
    expect(results.map((result) => [result.device, result.mode])).toEqual([
      ["store", "cold"],
      ["client", "cold"],
    ]);
    expect(running.status().map((s) => s.firmware)).toEqual(before);
    expect(await running.call("client.client", "seen", undefined)).toBe(
      await running.call("store.store", "id", undefined),
    );
  });

  // A group's fallback records the firmware that each device fell back from, the crashed device's
  // too, as a single device's fallback does, so a rollback undoes it with its group. Its record of
  // the crashed device had no from, so the rollback of either device failed.
  // @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#update-history
  test("rolling back a device of a group that fell back takes the whole group back to the firmware that it fell back from", async () => {
    const created = await app({ "devices/store.ts": STORE, "devices/client.ts": CLIENT });
    const { running } = await startRack(
      { slots: { 1: slot("./devices/store.ts"), 2: slot("./devices/client.ts") } },
      { baseDir: created.dir },
    );
    const before = running.status().map((s) => s.firmware);
    await created.write("connectors.ts", CONNECTORS.replace("demo.store/v1", "demo.store/v2"));
    await running.reload();
    const updated = running.status().map((s) => s.firmware);
    await running.call("store.count", "crash", undefined);
    await waitFor(
      () => running.history().filter((record) => record.cause === "fallback").length >= 2,
    );
    expect(running.status().map((s) => s.firmware)).toEqual(before);
    const results = await running.rollback("client");
    expect(results.map((result) => [result.device, result.mode, result.to])).toEqual([
      ["store", "cold", updated[0] ?? null],
      ["client", "cold", updated[1] ?? null],
    ]);
    expect(running.status().map((s) => s.firmware)).toEqual(updated);
    expect(await running.call("client.client", "seen", undefined)).toBe(
      await running.call("store.store", "id", undefined),
    );
  });

  // A restart of the store rebuilds its unchanged file, and reloads the client from the firmware
  // that it runs, so both devices get a record that kept the firmware after the group's records.
  // rollback() passes over them to the group replacement, and takes the whole group back.
  // @decision .agents/decisions/261211_025602-chassis-details.md#a-change-of-form
  test("after a restart of its provider, rolling back a device of a group replacement takes the whole group back", async () => {
    const created = await app({ "devices/store.ts": STORE, "devices/client.ts": CLIENT });
    const { running } = await startRack(
      { slots: { 1: slot("./devices/store.ts"), 2: slot("./devices/client.ts") } },
      { baseDir: created.dir },
    );
    const before = running.status().map((s) => s.firmware);
    await created.write("connectors.ts", CONNECTORS.replace("demo.store/v1", "demo.store/v2"));
    await running.reload();
    const [store = null, client = null] = running.status().map((s) => s.firmware);
    const restarted = await running.restart("store");
    expect(restarted.map((result) => [result.device, result.from, result.to])).toEqual([
      ["store", store, store],
      ["client", client, client],
    ]);
    const results = await running.rollback("store");
    expect(results.map((result) => [result.device, result.mode])).toEqual([
      ["store", "cold"],
      ["client", "cold"],
    ]);
    expect(running.status().map((s) => s.firmware)).toEqual(before);
    expect(await running.call("client.client", "seen", undefined)).toBe(
      await running.call("store.store", "id", undefined),
    );
  });

  test("a rollback to firmware with other needs than the running plan is refused", async () => {
    const created = await app({ "devices/base.ts": BASE, "devices/counter.ts": counter("v1") });
    const { running } = await startRack(COUNTER_RACK, { baseDir: created.dir });
    await created.write("devices/counter.ts", counter("v2", { needsBase: true }));
    await running.reload();
    const v2 = counterStatus(running)?.firmware;
    const error = await errorOf(running.rollback("counter"));
    expect(error.code).toBe("RACK_SWAP_REJECTED");
    expect(error.message).toContain("has other needs than the running plan");
    expect(counterStatus(running)?.firmware).toBe(v2);
  });
});

// A change of form keeps the firmware. A rollback restores code only, and starts it in the form that
// the manifest gives the device, and a fallback starts the known-good firmware as it ran.
// @doc docs/guides/updates.md#fallback
// @doc docs/guides/updates.md#rollback
// @doc docs/guides/updates.md#changed-plans-and-edited-manifests
// @decision .agents/decisions/261211_025602-chassis-details.md#a-change-of-form
// @decision .agents/decisions/261211_025602-chassis-details.md#tests
// @decision .agents/decisions/261222_235822-new-instances-in-the-declared-form.md#which-form-a-new-instance-starts-in
describe("changes of form", () => {
  /**
   * The counter's rack, with the counter in `form`. Each rack starts with its form stated, so that
   * the passes of the parity run leave it as it is.
   */
  const formRack = (form?: "sled" | "chassis"): RackSpec => ({
    slots: { 1: slot("./devices/base.ts"), 2: slot("./devices/counter.ts", { form }) },
  });
  const rows = (results: ReloadResult[]) =>
    results.map((result) => [result.device, result.from, result.to, result.mode]);
  /** Expects the counter to run chassis, in a child of its own, whose process id is new. */
  const expectChassis = (running: RackHandle, before?: number) => {
    const status = counterStatus(running);
    expect(status?.form).toBe("chassis");
    expect(status?.pid).toBeGreaterThan(0);
    expect([process.pid, before]).not.toContain(status?.pid);
  };

  test("a change of form alone of a device on its known-good firmware starts no probation, a reload of its file starts the new firmware in the form that the manifest gave last, and a change of form alone of a device on probation starts its probation again", async () => {
    const created = await app({ "devices/base.ts": BASE, "devices/counter.ts": counter("v1") });
    const { running } = await startRack(formRack("sled"), { baseDir: created.dir });
    const v1 = counterStatus(running)?.firmware ?? null;
    expect(rows(await running.reload(rack("test", formRack("chassis"))))).toEqual([
      ["counter", v1, v1, "hot"],
    ]);
    expectChassis(running);
    expect(counterStatus(running)?.knownGood).toBe(v1);
    expect(counterStatus(running)?.probationUntil).toBeUndefined();
    await created.write("devices/counter.ts", counter("v2"));
    await running.reload();
    const v2 = counterStatus(running)?.firmware ?? null;
    expect(v2).not.toBe(v1);
    expectChassis(running);
    const first = counterStatus(running)?.probationUntil as number;
    expect(typeof first).toBe("number");
    await Bun.sleep(5);
    expect(rows(await running.reload(rack("test", formRack())))).toEqual([
      ["counter", v2, v2, "hot"],
    ]);
    expect(counterStatus(running)?.form).toBeUndefined();
    expect(counterStatus(running)?.knownGood).toBe(v1);
    expect(counterStatus(running)?.probationUntil).toBeGreaterThan(first);
  });

  // A restart rebuilds the device from its file, which holds v2 throughout, so the restart keeps
  // the firmware once the device runs v2 again.
  test("after a change of form alone, and after a restart, rollback without to starts the firmware that the device ran before its current one, in the form that the manifest gave the device last", async () => {
    const created = await app({ "devices/base.ts": BASE, "devices/counter.ts": counter("v1") });
    const { running } = await startRack(formRack("sled"), { baseDir: created.dir });
    const v1 = counterStatus(running)?.firmware ?? null;
    await created.write("devices/counter.ts", counter("v2"));
    await running.reload();
    const v2 = counterStatus(running)?.firmware ?? null;
    expect(await inc(running)).toEqual({ n: 1, version: "v2" });
    expect(rows(await running.reload(rack("test", formRack("chassis"))))).toEqual([
      ["counter", v2, v2, "hot"],
    ]);
    expect(await inc(running)).toEqual({ n: 2, version: "v2" });
    const changed = counterStatus(running)?.pid;
    expect(rows(await running.rollback("counter"))).toEqual([["counter", v2, v1, "hot"]]);
    expectChassis(running, changed);
    expect(await inc(running)).toEqual({ n: 3, version: "v1" });
    await running.rollback("counter", { to: v2 as string });
    expect(rows(await running.restart("counter"))).toEqual([["counter", v2, v2, "restart"]]);
    const restarted = counterStatus(running)?.pid;
    expect(rows(await running.rollback("counter"))).toEqual([["counter", v2, v1, "hot"]]);
    expectChassis(running, restarted);
    expect((await inc(running)).version).toBe("v1");
    const records = running.history("counter").slice(0, 5);
    expect(records.map((record) => [record.cause, record.from, record.to, record.ok])).toEqual([
      ["rollback", v2, v1, true],
      ["restart", v2, v2, true],
      ["rollback", v1, v2, true],
      ["rollback", v2, v1, true],
      ["reload", v2, v2, true],
    ]);
  });

  test.each([
    ["sled", "chassis"],
    ["chassis", "sled"],
  ] as const)(
    "after an update that changes a device's file, and its form from %s to %s, a crash on probation falls back to the earlier firmware in the form that it ran in, and the next reload of the manifest tries both again",
    async (before, after) => {
      const created = await app({ "devices/base.ts": BASE, "devices/counter.ts": counter("v1") });
      const { running } = await startRack(formRack(before), { baseDir: created.dir });
      const v1 = counterStatus(running)?.firmware ?? null;
      await created.write("devices/counter.ts", counter("v2", { crashOnInc: true }));
      const results = await running.reload(rack("test", formRack(after)));
      const v2 = counterStatus(running)?.firmware ?? null;
      expect(rows(results)).toEqual([["counter", v1, v2, "hot"]]);
      expect(counterStatus(running)?.form ?? "sled").toBe(after);
      expect(counterStatus(running)?.knownGood).toBe(v1);
      await inc(running).catch(() => undefined);
      await waitFor(
        () =>
          counterStatus(running)?.firmware === v1 && counterStatus(running)?.state === "degraded",
      );
      expect(counterStatus(running)?.form ?? "sled").toBe(before);
      expect(await inc(running)).toEqual({ n: 1, version: "v1" });
      const newest = await waitFor(() => {
        const [record] = running.history("counter");
        return record?.cause === "fallback" && record;
      });
      expect([newest.mode, newest.from, newest.to, newest.ok]).toEqual(["restart", v2, v1, true]);
      expect(rows(await running.reload(rack("test", formRack(after))))).toEqual([
        ["counter", v1, v2, "hot"],
      ]);
      expect(counterStatus(running)?.form ?? "sled").toBe(after);
    },
  );

  // Its form alone changed since, so the known-good firmware ran in the new one last.
  test("after a change of form alone, a crash on probation of a later update falls back in the new form", async () => {
    const created = await app({ "devices/base.ts": BASE, "devices/counter.ts": counter("v1") });
    const { running } = await startRack(formRack("sled"), { baseDir: created.dir });
    const v1 = counterStatus(running)?.firmware ?? null;
    await running.reload(rack("test", formRack("chassis")));
    await created.write("devices/counter.ts", counter("v2", { crashOnInc: true }));
    await running.reload();
    const updated = counterStatus(running)?.pid;
    await inc(running).catch(() => undefined);
    await waitFor(
      () => counterStatus(running)?.firmware === v1 && counterStatus(running)?.state === "degraded",
    );
    expectChassis(running, updated);
  });

  // The devices that a cold replacement starts run chassis too: in a rollback of a device that
  // declares swap: "cold", in a fallback of a group, and in the restart of a cold consumer that a
  // restart of its provider takes along.
  test('a rollback of a chassis device that declares swap: "cold" starts the earlier firmware chassis', async () => {
    const created = await app({
      "devices/base.ts": BASE,
      "devices/counter.ts": counter("v1", { cold: true }),
    });
    const { running } = await startRack(formRack("chassis"), { baseDir: created.dir });
    const v1 = counterStatus(running)?.firmware ?? null;
    await created.write("devices/counter.ts", counter("v2", { cold: true }));
    await running.reload();
    const v2 = counterStatus(running)?.firmware ?? null;
    expectChassis(running);
    const updated = counterStatus(running)?.pid;
    expect(rows(await running.rollback("counter"))).toEqual([["counter", v2, v1, "cold"]]);
    expectChassis(running, updated);
    expect(await inc(running)).toEqual({ n: 1, version: "v1" });
  });

  test("a group of chassis devices replaced together falls back together, each chassis", async () => {
    const created = await app({ "devices/store.ts": STORE, "devices/client.ts": CLIENT });
    const { running } = await startRack(
      {
        slots: {
          1: slot("./devices/store.ts", { form: "chassis" }),
          2: slot("./devices/client.ts", { form: "chassis" }),
        },
      },
      { baseDir: created.dir },
    );
    const before = Object.fromEntries(running.status().map((s) => [s.name, s.firmware]));
    await created.write("connectors.ts", CONNECTORS.replace("demo.store/v1", "demo.store/v2"));
    expect((await running.reload()).map((result) => result.mode)).toEqual(["cold", "cold"]);
    const updated = running.status().map((s) => s.pid);
    await running.call("store.count", "crash", undefined);
    await waitFor(() =>
      running.status().every((s) => s.firmware === before[s.name] && s.state !== "resetting"),
    );
    for (const status of running.status()) {
      expect([status.name, status.form]).toEqual([status.name, "chassis"]);
      expect(status.pid).toBeGreaterThan(0);
      expect([process.pid, ...updated]).not.toContain(status.pid);
    }
    expect(await running.call("client.client", "seen", undefined)).toBe(
      await running.call("store.store", "id", undefined),
    );
  });

  test('a restart of a device restarts its chassis consumer that declares swap: "cold" chassis', async () => {
    const created = await app({
      "devices/base.ts": BASE,
      "devices/counter.ts": counter("v1", { needsBase: true, cold: true }),
    });
    const { running } = await startRack(formRack("chassis"), { baseDir: created.dir });
    const v1 = counterStatus(running)?.firmware ?? null;
    const before = counterStatus(running)?.pid;
    expect(await inc(running)).toEqual({ n: 1, version: "v1" });
    const results = await running.restart("base");
    expect(rows(results).slice(1)).toEqual([["counter", v1, v1, "cold"]]);
    expectChassis(running, before);
    expect(await inc(running)).toEqual({ n: 2, version: "v1" });
  });
});

// @doc docs/guides/updates.md#history
describe("update history", () => {
  // @doc docs/reference/reports.md#history
  test("history lists every update newest first, for the rack or one device, within historyLimit", async () => {
    const created = await app({ "devices/base.ts": BASE, "devices/counter.ts": counter("v1") });
    const { running } = await startRack(COUNTER_RACK, { baseDir: created.dir, historyLimit: 3 });
    for (const version of ["v2", "v3", "v4"]) {
      await created.write("devices/counter.ts", counter(version));
      await running.reload();
    }
    await running.swap("base");
    // The record types are part of the package's API.
    const all: UpdateRecord[] = running.history();
    const causes: UpdateCause[] = all.map((record) => record.cause);
    expect(causes).toEqual(["swap", "reload", "reload"]);
    expect(all.map((record) => [record.device, record.cause, record.mode])).toEqual([
      ["base", "swap", "hot"],
      ["counter", "reload", "hot"],
      ["counter", "reload", "hot"],
    ]);
    expect(all[0]?.seq).toBeGreaterThan(all[1]?.seq as number);
    expect(running.history("base")).toHaveLength(1);
  });

  // @doc docs/reference/reports.md#history
  test("cause names the operation: a device that reload() plugs or unplugs has the cause reload", async () => {
    const created = await app({ "devices/base.ts": BASE, "devices/counter.ts": counter("v1") });
    const base = { 1: slot("./devices/base.ts") };
    const { running } = await startRack({ slots: base }, { baseDir: created.dir });
    await running.reload(rack("test", COUNTER_RACK));
    await running.plug(3, slot("./devices/counter.ts", { name: "other" }));
    await running.unplug("other");
    await running.reload(rack("test", { slots: base }));
    expect(running.history().map((record) => [record.device, record.mode, record.cause])).toEqual([
      ["counter", "unplug", "reload"],
      ["other", "unplug", "unplug"],
      ["other", "plug", "plug"],
      ["counter", "plug", "reload"],
    ]);
  });

  // @doc docs/reference/limits.md#supervision-and-history
  test("the rack deletes the firmware bundles it built once nothing needs them", async () => {
    const created = await app({ "devices/base.ts": BASE, "devices/counter.ts": counter("v1") });
    const firmwareDir = join(created.dir, ".rack", "firmware");
    const { running } = await startRack(COUNTER_RACK, {
      baseDir: created.dir,
      historyLimit: 1,
      probation: 0,
    });
    await created.write(".rack/firmware/other-rack-0000.js", "// built by another rack\n");
    for (const version of ["v2", "v3", "v4", "v5"]) {
      await created.write("devices/counter.ts", counter(version));
      await running.reload();
    }
    const bundles = (await readdir(firmwareDir)).sort();
    const counters = bundles.filter((name) => name.startsWith("counter-"));
    // v5 runs; v4 is in the one kept record. v1 to v3 are gone.
    expect(counters).toHaveLength(2);
    expect(bundles).toContain("other-rack-0000.js");
  });

  // @decision .agents/decisions/261122_011655-security-review-fixes.md#code-loading-and-the-files-the-rack-writes
  test("the other files that a firmware's build wrote go with it, unless firmware that stays wrote them too", async () => {
    // Each version imports a file, which the build writes beside the bundle.
    const filed = (version: string, file: string) =>
      counter(version).replace(
        'import { Base, Count } from "../connectors.ts";',
        `import { Base, Count } from "../connectors.ts";\nimport data from "./${file}" with { type: "file" };\nexport const DATA = data;`,
      );
    const created = await app({
      "devices/base.ts": BASE,
      "devices/counter.ts": filed("v1", "one.txt"),
      "devices/one.txt": "the first file",
      "devices/two.txt": "the second file",
    });
    const firmwareDir = join(created.dir, ".rack", "firmware");
    const { running } = await startRack(COUNTER_RACK, {
      baseDir: created.dir,
      historyLimit: 1,
      probation: 0,
    });
    const files = async (prefix: string) =>
      (await readdir(firmwareDir)).filter((name) => name.startsWith(prefix));
    expect(await files("one-")).toHaveLength(1);
    // v2 imports the same file as v1, and v3 another one.
    for (const [version, file] of [
      ["v2", "one.txt"],
      ["v3", "two.txt"],
      ["v4", "two.txt"],
    ] as const) {
      await created.write("devices/counter.ts", filed(version, file));
      await running.reload();
    }
    // v4 runs and v3 is in the one kept record; both import two.txt, and v1 and v2 one.txt.
    expect(await files("counter-")).toHaveLength(2);
    expect(await files("one-")).toEqual([]);
    expect(await files("two-")).toHaveLength(1);
  });
});
