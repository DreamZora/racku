/**
 * Tests for the kinds of replacement: hot swaps, cold swaps that never overlap two instances,
 * restarts that drop the state and reload the direct consumers, and group replacements for
 * contract changes.
 *
 * @decision .agents/decisions/261116_233956-cold-swaps-and-restarts.md#three-ways-to-replace-an-instance
 * @decision .agents/decisions/261116_233956-cold-swaps-and-restarts.md#cold-swaps
 * @decision .agents/decisions/261116_233956-cold-swaps-and-restarts.md#restarts
 * @decision .agents/decisions/261116_233956-cold-swaps-and-restarts.md#contract-changes
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { type RackManifest, rack, type StartOptions, slot } from "racku";
import { codeOf, errorOf, type TempApp, tempApp, useRacks, waitFor } from "./fixtures/app.ts";
import { type PartOptions, part, parts, partsApp, steps } from "./fixtures/parts.ts";

const startRack = useRacks();

const apps: TempApp[] = [];
afterEach(async () => {
  setSystemTime();
  await Promise.all(apps.splice(0).map((app) => app.remove()));
});

const CONNECTORS = `import { connector, rpc } from "racku";
import * as v from "valibot";

export const Count = connector("demo.count/v1", {
  inc: rpc(v.undefined(), v.object({ n: v.number(), version: v.string() })),
});
export const Store = connector("demo.store/v1", { id: rpc(v.undefined(), v.string()) });
export const Client = connector("demo.client/v1", { seen: rpc(v.undefined(), v.string()) });
`;

/**
 * A counter that holds an exclusive lock file from powerOn to powerOff, so that two of its
 * instances can never run at the same time.
 */
function printer(options: { cold: boolean; version?: string; extra?: string }): string {
  return `import { closeSync, openSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { device } from "racku";
import { Count } from "../connectors.ts";

const VERSION = "${options.version ?? "v1"}";
let n = 0;
let lock: number | undefined;

export default device({
  model: "printer",${options.cold ? '\n  swap: "cold",' : ""}
  provides: { count: Count },
  powerOn(ctx) {
    lock = openSync(join(ctx.baseDir, "printer.lock"), "wx");
    return { count: { inc: () => ({ n: ++n, version: VERSION }) } };
  },${options.extra ?? ""}
  powerOff(ctx) {
    if (lock !== undefined) closeSync(lock);
    unlinkSync(join(ctx.baseDir, "printer.lock"));
  },
  snapshot: () => ({ n }),
  restore(ctx, state) {
    n = (state as { n: number }).n;
  },
});
`;
}

/** A store that answers with an id of its own instance, and counts. */
const STORE = `import { device } from "racku";
import { Count, Store } from "../connectors.ts";

const id = crypto.randomUUID();
let n = 0;

export default device({
  model: "store",
  provides: { store: Store, count: Count },
  powerOn: () => ({
    store: { id: () => id },
    count: { inc: () => ({ n: ++n, version: "v1" }) },
  }),
  snapshot: () => ({ n }),
  restore(ctx, state) {
    n = (state as { n: number }).n;
  },
});
`;

/** A client that reads the store's id in powerOn and reports it. */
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

async function app(files: Record<string, string>): Promise<TempApp> {
  const created = await tempApp();
  apps.push(created);
  await created.write("connectors.ts", CONNECTORS);
  for (const [path, content] of Object.entries(files)) await created.write(path, content);
  return created;
}

interface Counted {
  n: number;
  version: string;
}

describe("cold swaps", () => {
  // @doc docs/guides/updates.md#hot-swaps-cold-swaps-and-restarts
  test('a device that declares swap: "cold" stops before its new instance starts, and keeps its state', async () => {
    const cold = await app({ "devices/printer.ts": printer({ cold: true }) });
    const { running, rec } = await startRack(
      { slots: { 1: slot("./devices/printer.ts") } },
      { baseDir: cold.dir },
    );
    await running.call("printer.count", "inc", undefined);
    await running.call("printer.count", "inc", undefined);
    await cold.write("devices/printer.ts", printer({ cold: true, version: "v2" }));
    const [result] = await running.reload();
    expect([result?.device, result?.mode, result?.error]).toEqual(["printer", "cold", undefined]);
    expect(await running.call("printer.count", "inc", undefined)).toEqual({ n: 3, version: "v2" });
    expect(rec.events).toContainEqual(
      expect.objectContaining({ type: "swap", device: "printer", mode: "cold" }),
    );
  });

  test('the same device without swap: "cold" cannot be hot-swapped, and keeps serving', async () => {
    const hot = await app({ "devices/printer.ts": printer({ cold: false }) });
    const { running } = await startRack(
      { slots: { 1: slot("./devices/printer.ts") } },
      { baseDir: hot.dir },
    );
    await running.call("printer.count", "inc", undefined);
    await hot.write("devices/printer.ts", printer({ cold: false, version: "v2" }));
    const [result] = await running.reload();
    expect([result?.mode, result?.error?.code]).toEqual(["hot", "RACK_HOOK_FAILED"]);
    expect(await running.call("printer.count", "inc", undefined)).toEqual({ n: 2, version: "v1" });
  });

  test("calls that arrive during a cold swap wait for the new instance instead of failing", async () => {
    const slow = "\n  async selfTest() {\n    await Bun.sleep(150);\n  },";
    const cold = await app({ "devices/printer.ts": printer({ cold: true, extra: slow }) });
    const { running } = await startRack(
      { slots: { 1: slot("./devices/printer.ts") } },
      { baseDir: cold.dir },
    );
    await cold.write("devices/printer.ts", printer({ cold: true, version: "v2", extra: slow }));
    // The calls go on until the reload resolves, so that some arrive while the slot is cold,
    // however long the reload takes before it stops the old instance: it builds the firmware and
    // reads it in the device's form, which for a chassis device starts a child. The last call
    // arrives one sleep before the reload resolves, well after the stop, since the new instance's
    // selfTest alone takes 150 ms.
    let reloading = true;
    const reload = running.reload().finally(() => {
      reloading = false;
    });
    const calls: Promise<unknown>[] = [];
    while (reloading) {
      calls.push(running.call("printer.count", "inc", undefined));
      await Bun.sleep(10);
    }
    expect((await reload)[0]?.error).toBeUndefined();
    const counts = (await Promise.all(calls)) as Counted[];
    expect(counts.map((count) => count.n)).toEqual(
      Array.from({ length: calls.length }, (_, i) => i + 1),
    );
    expect(counts.at(-1)?.version).toBe("v2");
  });

  test("when a cold swap fails to start, the old firmware starts again from its snapshot", async () => {
    const failing =
      '\n  selfTest() {\n    if (VERSION === "v2") throw new Error("v2 is broken");\n  },';
    const cold = await app({ "devices/printer.ts": printer({ cold: true, extra: failing }) });
    const { running } = await startRack(
      { slots: { 1: slot("./devices/printer.ts") } },
      { baseDir: cold.dir },
    );
    await running.call("printer.count", "inc", undefined);
    await cold.write("devices/printer.ts", printer({ cold: true, version: "v2", extra: failing }));
    const [result] = await running.reload();
    expect([result?.mode, result?.error?.code]).toEqual(["cold", "RACK_HOOK_FAILED"]);
    expect(running.status()[0]?.state).toBe("degraded");
    expect(await running.call("printer.count", "inc", undefined)).toEqual({ n: 2, version: "v1" });
  });

  test("a cold swap that fails to start reports the slot degraded from the moment the old firmware is installed again", async () => {
    const failing =
      '\n  selfTest() {\n    if (VERSION === "v2") throw new Error("v2 is broken");\n  },';
    const cold = await app({ "devices/printer.ts": printer({ cold: true, extra: failing }) });
    const { running } = await startRack(
      { slots: { 1: slot("./devices/printer.ts") } },
      { baseDir: cold.dir },
    );
    const v1 = running.status()[0]?.firmware;
    // The status each time an instance powers on, read in the listener, where nothing else can
    // run between the install and the read.
    const seen: string[] = [];
    running.subscribe((event) => {
      if (event.type !== "power" || event.state !== "on") return;
      seen.push(`${event.firmware === v1 ? "v1" : "v2"} ${running.status()[0]?.state}`);
    });
    await cold.write("devices/printer.ts", printer({ cold: true, version: "v2", extra: failing }));
    await running.reload();
    expect(seen).toEqual(["v1 degraded"]);
  });
});

// @decision .agents/decisions/261115_222025-p0-api-details.md#resets
describe("a crash during a replacement that fails", () => {
  /** A rack of `x`, which uses `d`. */
  const start = async (x: PartOptions = {}) => {
    const created = await partsApp(apps, {
      "devices/d.ts": part("d", { gives: "D" }),
      "devices/x.ts": part("x", { needs: ["D"], ...x }),
    });
    const { running } = await startRack(
      { slots: { 1: slot("./devices/d.ts"), 2: slot("./devices/x.ts") } },
      { baseDir: created.dir },
    );
    return { created, running, ...parts(created, running) };
  };

  test.each([
    ["hot", false],
    ["cold", true],
  ])(
    "the device starts again when it crashes while the new firmware of a %s swap loads",
    async (_, cold) => {
      const { created, running, state, crashes, crash, reaches } = await start();
      // Nothing gives the new firmware what it needs. The rack reads that once, so that the second
      // swap waits for `stall` only as it starts the new instance.
      const next = part("x", { v: 2, needs: ["E"], cold, stalls: "load" });
      await created.write("devices/x.ts", next);
      expect(await codeOf(running.swap("x"))).toBe("RACK_MANIFEST");
      await created.write("stall", "");
      const swapping = codeOf(running.swap("x"));
      await waitFor(() => state("x") === "swapping");
      await crash("x");
      await waitFor(() => crashes("x") === 1);
      await rm(join(created.dir, "stall"));
      expect(await swapping).toBe("RACK_MANIFEST");
      await waitFor(() => state("x") === "online");
      expect(await reaches("x")).toEqual({ d: "d1" });
    },
  );

  test("a device of a group that went back starts again when it crashes while another one still starts", async () => {
    const { created, running, state, crashes, crash, reaches } = await start({ stalls: true });
    await created.write("devices/d.ts", part("d", { v: 2, gives: "D2" }));
    await created.write("devices/x.ts", part("x", { v: 2, needs: ["D2"], fails: true }));
    await created.write("stall", "");
    const reloading = running.reload();
    // The old d serves again, and the old x waits in its powerOn.
    await waitFor(() => state("d") === "degraded");
    await crash("d");
    await waitFor(() => crashes("d") === 1);
    await rm(join(created.dir, "stall"));
    expect(steps(await reloading)).toEqual(["d cold RACK_HOOK_FAILED", "x cold RACK_HOOK_FAILED"]);
    await waitFor(() => state("d") === "online");
    expect(await reaches("x")).toEqual({ d: "d1" });
  });
});

// The replacement stops the old instance before it starts the new one, and `d`, which `x` calls as
// it starts, is down until the app has no file `stall`.
// @doc docs/guides/updates.md#hot-swaps-cold-swaps-and-restarts
// @decision .agents/decisions/261224_055131-starting-once-providers-run.md#when-the-old-firmware-doesnt-start-either
describe("a replacement that fails while the old firmware can't start either", () => {
  const X: PartOptions = { needs: ["D"], calls: true, cold: true };
  const start = async (x: PartOptions, d: PartOptions = {}, options: StartOptions = {}) => {
    const created = await partsApp(apps, {
      "devices/d.ts": part("d", { gives: "D", ...d }),
      "devices/x.ts": part("x", x),
    });
    await created.write("go", "");
    const { running, rec } = await startRack(
      { slots: { 1: slot("./devices/d.ts"), 2: slot("./devices/x.ts") } },
      { baseDir: created.dir, ...options },
    );
    await rm(join(created.dir, "go"));
    await created.write("stall", "");
    const goOn = () => rm(join(created.dir, "stall"));
    return { created, running, rec, goOn, ...parts(created, running) };
  };

  test.each(["a restart", "a cold swap"])(
    "%s of a device whose provider is down fails, and the device runs its old firmware again once the provider runs",
    async (kind) => {
      const { created, running, goOn, ...x } = await start(X, { stalls: true });
      await x.crash("d");
      await waitFor(() => x.state("d") === "resetting");
      if (kind === "a cold swap") await created.write("devices/x.ts", part("x", { v: 2, ...X }));
      const replacing = kind === "a restart" ? running.restart("x") : running.swap("x");
      expect(await codeOf(replacing)).toBe("RACK_HOOK_FAILED");
      await waitFor(() => x.waits().includes("x waits for d before it starts again"));
      expect([x.state("x"), x.crashes("x")]).toEqual(["resetting", 0]);
      await goOn();
      await waitFor(() => x.state("x") === "online");
      expect(await x.reaches("x")).toEqual({ d: "d1" });
      expect(running.history("x").map(({ ok }) => ok)).toEqual([false]);
    },
  );

  // The version that ran is on probation, and nothing says that it is defective.
  test("a device whose version on probation can't start again while its provider is down doesn't fall back, and runs that version once the provider runs", async () => {
    const { created, running, goOn, state, crash, waits } = await start(X, { stalls: true });
    await created.write("devices/x.ts", part("x", { v: 2, ...X }));
    await running.swap("x");
    const firmware = () => running.status().find(({ name }) => name === "x")?.firmware;
    const second = firmware();
    await crash("d");
    await created.write("devices/x.ts", part("x", { v: 3, ...X }));
    expect(await codeOf(running.swap("x"))).toBe("RACK_HOOK_FAILED");
    await waitFor(() => waits().length === 1);
    await goOn();
    await waitFor(() => state("x") === "online");
    expect(firmware()).toBe(second as string);
    expect(running.history("x").map(({ ok, cause }) => [ok, cause])).toEqual([
      [false, "swap"],
      [true, "swap"],
    ]);
  });

  test("a device whose version on probation can't start again for another reason falls back, also when its provider was down before", async () => {
    const { created, running, rec, goOn, state, crash, served, reaches } = await start(X);
    const firmware = () => running.status().find(({ name }) => name === "x")?.firmware;
    const first = firmware();
    await goOn();
    await crash("d");
    await waitFor(() => served("d") === 2);
    await created.write("devices/x.ts", part("x", { v: 2, ...X, stalls: true }));
    await running.swap("x");
    await created.write("stall", "");
    await created.write("devices/x.ts", part("x", { v: 3, ...X, fails: true }));
    const swapping = codeOf(running.swap("x"));
    // The second version starts again, and its instance crashes meanwhile.
    await waitFor(() => rec.logs.some((e) => e.device === "x" && e.message === "held"));
    await crash("x");
    expect(await swapping).toBe("RACK_HOOK_FAILED");
    await waitFor(() => state("x") === "degraded");
    expect([firmware(), await reaches("x")]).toEqual([first, { d: "d1" }]);
    // The history has a fallback once that has ended, which can be after the device serves again.
    await waitFor(() => running.history("x")[0]?.cause === "fallback");
  });

  test("a version on probation that couldn't start for want of its provider falls back once it fails for another reason", async () => {
    const { created, running, rec, goOn, state, crash, reaches, waits } = await start(X, {
      stalls: true,
    });
    const firmware = () => running.status().find(({ name }) => name === "x")?.firmware;
    const first = firmware();
    // It starts only once.
    const loaded = 'import.meta.dir + "/../started"';
    const once = `if (existsSync(${loaded})) throw new Error("starts once");\n    writeFileSync(${loaded}, "");\n`;
    const source = part("x", { v: 2, ...X });
    const called = "    return {\n      part: {";
    expect(source).toContain(called);
    await created.write("devices/x.ts", source.replace(called, `    ${once}${called}`));
    await running.swap("x");
    await crash("d");
    await created.write("devices/x.ts", part("x", { v: 3, ...X }));
    expect(await codeOf(running.swap("x"))).toBe("RACK_HOOK_FAILED");
    await waitFor(() => waits().length === 1);
    await goOn();
    await waitFor(() => state("x") === "degraded");
    expect([firmware(), await reaches("x")]).toEqual([first, { d: "d1" }]);
    await waitFor(() => running.history("x").length === 3);
    expect(running.history("x").map(({ ok, cause }) => [ok, cause])).toEqual([
      [true, "fallback"],
      [false, "swap"],
      [true, "swap"],
    ]);
    // At once, though its provider was down since its failure before.
    expect(rec.events.filter((e) => e.type === "fault" && e.device === "x")).toHaveLength(2);
  });

  test("so does one that crashes right after a later start, while the rack still installs it", async () => {
    const { created, running, goOn, state, crashes, crash, reaches, waits } = await start(X, {
      stalls: true,
    });
    const firmware = () => running.status().find(({ name }) => name === "x")?.firmware;
    const first = firmware();
    // It serves only once. Later, its thread blocks until it crashes, so the rack still waits for it
    // to answer that it serves.
    const served = 'import.meta.dir + "/../served"';
    const boom = `setImmediate(() => {
      Bun.sleepSync(100);
      throw new Error("serves once");
    })`;
    const once = `if (existsSync(${served})) ${boom};\n    writeFileSync(${served}, "");`;
    const source = part("x", { v: 2, ...X });
    const active = 'ctx.log.info("active");';
    expect(source).toContain(active);
    await created.write("devices/x.ts", source.replace(active, `${active}\n    ${once}`));
    await running.swap("x");
    await crash("d");
    await created.write("devices/x.ts", part("x", { v: 3, ...X }));
    expect(await codeOf(running.swap("x"))).toBe("RACK_HOOK_FAILED");
    await waitFor(() => waits().length === 1);
    await goOn();
    await waitFor(() => ["degraded", "faulted"].includes(state("x") as string));
    expect([state("x"), crashes("x"), firmware()]).toEqual(["degraded", 0, first as string]);
    expect(await reaches("x")).toEqual({ d: "d1" });
    await waitFor(() => running.history("x").length === 3);
    expect(running.history("x")[0]).toMatchObject({ ok: true, cause: "fallback" });
  });

  test("a version on probation that fails only for want of its provider, also after hookTimeout, doesn't fall back after another swap that fails", async () => {
    const { created, running, goOn, state, crash, waits } = await start(
      X,
      { stalls: true },
      { hookTimeout: 800 },
    );
    await goOn();
    await created.write("devices/x.ts", part("x", { v: 2, ...X }));
    await running.swap("x");
    const firmware = () => running.status().find(({ name }) => name === "x")?.firmware;
    const second = firmware();
    await created.write("stall", "");
    await crash("d");
    await created.write("devices/x.ts", part("x", { v: 3, ...X }));
    for (const count of [1, 3]) {
      expect(await codeOf(running.swap("x"))).toBe("RACK_HOOK_FAILED");
      await waitFor(() => waits().length === count + 1);
    }
    await goOn();
    await waitFor(() => state("x") === "online");
    expect(firmware()).toBe(second as string);
    expect(running.history("x").map(({ ok, cause }) => [ok, cause])).toEqual([
      [false, "swap"],
      [false, "swap"],
      [true, "swap"],
    ]);
  });

  test("a device that waits for its provider waits on after a cold swap whose new firmware doesn't even load again", async () => {
    const { created, running, goOn, state, crash, reaches, waits } = await start(X, {
      stalls: true,
    });
    for (const name of ["d", "x"]) await crash(name);
    await waitFor(() => waits().length === 1);
    // It loads for the rack to learn what it declares, and then no more.
    const loaded = 'import.meta.dir + "/../loaded"';
    const once = `if (existsSync(${loaded})) throw new Error("loads once");\nawait Bun.write(${loaded}, "");\n`;
    const source = part("x", { v: 2, ...X });
    await created.write("devices/x.ts", source.replace("const stalled", `${once}const stalled`));
    expect(await codeOf(running.swap("x"))).toBe("RACK_SWAP_REJECTED");
    await waitFor(() => waits().length === 2);
    await goOn();
    await waitFor(() => state("x") === "online");
    expect(await reaches("x")).toEqual({ d: "d1" });
  });

  test("a device that is faulted stays so after a cold swap that fails, also once its crashes are long past", async () => {
    const { created, running, state, crash, served } = await start(X);
    for (let count = 1; count <= 4; count++) {
      await waitFor(() => served("x") === count);
      await crash("x");
    }
    expect(state("x")).toBe("faulted");
    setSystemTime(Date.now() + 61_000);
    await created.write("devices/x.ts", part("x", { v: 2, ...X, fails: true }));
    expect(await codeOf(running.swap("x"))).toBe("RACK_HOOK_FAILED");
    expect(state("x")).toBe("faulted");
  });

  test.each([
    ["the first one", 1],
    ["one after hookTimeout", 2],
  ])(
    "a start of the old firmware that fails, %s, is no crash of its own when the provider was down as it began, and no reason to fall back",
    async (_, last) => {
      const waiting: PartOptions = { needs: ["D"], cold: true, waits: true };
      const x = await start(waiting, { stalls: true }, { hookTimeout: 1_500 });
      const { created, running, rec, goOn, state, crashes, crash, served, reaches } = x;
      const firmware = () => running.status().find(({ name }) => name === "x")?.firmware;
      await created.write("go", "");
      await created.write("devices/x.ts", part("x", { v: 2, ...waiting }));
      await running.swap("x");
      const second = firmware();
      await rm(join(created.dir, "go"));
      await crash("d");
      await created.write("devices/x.ts", part("x", { v: 3, cold: true, fails: true }));
      const swapping = codeOf(running.swap("x"));
      const held = () => rec.logs.filter((e) => e.device === "x" && e.message === "held").length;
      for (let count = 1; count <= last; count++) {
        await waitFor(() => held() === count);
        if (count === last) {
          await goOn();
          await waitFor(() => served("d") === 2);
        }
        await crash("x");
        if (count === 1) expect(await swapping).toBe("RACK_HOOK_FAILED");
      }
      expect(crashes("x")).toBe(0);
      await created.write("go", "");
      await waitFor(() => state("x") === "online");
      expect([firmware(), await reaches("x")]).toEqual([second, { d: "d1" }]);
    },
  );

  test.each([
    ["each of its failures counts", 1],
    ["its first failure after its provider was down doesn't count, and the next ones do", 0],
  ])(
    "a device whose old firmware fails for another reason resets, up to the crash limit: %s",
    async (_, first) => {
      const x = await start({ ...X, stalls: true });
      const { created, running, rec, goOn, state, crashes, crash, served, reaches } = x;
      if (first === 0) {
        await crash("d");
        await waitFor(() => served("d") === 2);
      }
      await created.write("devices/x.ts", part("x", { v: 2, ...X, fails: true }));
      const swapping = codeOf(running.swap("x"));
      const held = () =>
        rec.logs.filter(({ device, message }) => device === "x" && message === "held");
      // The old firmware starts again, and its instance crashes meanwhile, as do the next ones.
      for (let count = first; count <= 3; count++) {
        await waitFor(() => held().length === count - first + 1);
        await crash("x");
        await waitFor(() => crashes("x") === count);
      }
      expect(await swapping).toBe("RACK_HOOK_FAILED");
      await goOn();
      await waitFor(() => state("x") === "online");
      expect(await reaches("x")).toEqual({ d: "d1" });
    },
  );
});

// @doc docs/guides/updates.md#hot-swaps-cold-swaps-and-restarts
describe("restarts", () => {
  const RACK = { slots: { 1: slot("./devices/store.ts"), 2: slot("./devices/client.ts") } };

  test("restart starts a device from scratch, and its direct consumers reload against it", async () => {
    const created = await app({ "devices/store.ts": STORE, "devices/client.ts": CLIENT });
    const { running } = await startRack(RACK, { baseDir: created.dir });
    await running.call("store.count", "inc", undefined);
    const results = await running.restart("store");
    expect(results.map((result) => [result.device, result.mode, result.error])).toEqual([
      ["store", "restart", undefined],
      ["client", "hot", undefined],
    ]);
    // The store lost its count, and the client's powerOn saw the new store.
    expect(await running.call("store.count", "inc", undefined)).toEqual({ n: 1, version: "v1" });
    expect(await running.call("client.client", "seen", undefined)).toBe(
      await running.call("store.store", "id", undefined),
    );
  });

  test("restart with cascade: false leaves the consumers running", async () => {
    const created = await app({ "devices/store.ts": STORE, "devices/client.ts": CLIENT });
    const { running } = await startRack(RACK, { baseDir: created.dir });
    const before = await running.call("client.client", "seen", undefined);
    const results = await running.restart("store", { cascade: false });
    expect(results.map((result) => result.device)).toEqual(["store"]);
    expect(await running.call("client.client", "seen", undefined)).toBe(before);
    expect(await running.call("store.store", "id", undefined)).not.toBe(before);
  });

  test("a restart that fails to start brings the old firmware back without state", async () => {
    const created = await app({ "devices/store.ts": STORE, "devices/client.ts": CLIENT });
    const { running } = await startRack(RACK, { baseDir: created.dir });
    await running.call("store.count", "inc", undefined);
    await created.write(
      "devices/store.ts",
      STORE.replace(
        "  powerOn: () => ({",
        '  powerOn: () => {\n    throw new Error("broken");\n  },\n  unused: () => ({',
      ),
    );
    const error = await errorOf(running.restart("store"));
    expect(error.code).toBe("RACK_HOOK_FAILED");
    expect(running.status()[0]?.state).toBe("degraded");
    expect(await running.call("store.count", "inc", undefined)).toEqual({ n: 1, version: "v1" });
  });
});

// @doc docs/guides/updates.md#hot-swaps-cold-swaps-and-restarts
describe("contract changes", () => {
  const RACK = { slots: { 1: slot("./devices/store.ts"), 2: slot("./devices/client.ts") } };

  test("a contract change replaces the provider and its consumers together", async () => {
    const created = await app({ "devices/store.ts": STORE, "devices/client.ts": CLIENT });
    const { running } = await startRack(RACK, { baseDir: created.dir });
    await running.call("store.count", "inc", undefined);
    await created.write("connectors.ts", CONNECTORS.replace("demo.store/v1", "demo.store/v2"));
    const results = await running.reload();
    expect(results.map((result) => [result.device, result.mode, result.error])).toEqual([
      ["store", "cold", undefined],
      ["client", "cold", undefined],
    ]);
    // The store kept its count through the group's snapshot and restore.
    expect(await running.call("store.count", "inc", undefined)).toEqual({ n: 2, version: "v1" });
    expect(await running.call("client.client", "seen", undefined)).toBe(
      await running.call("store.store", "id", undefined),
    );
  });

  // Each member of the group reads its new firmware, and starts, in the form that the manifest gives.
  // @decision .agents/decisions/261210_082430-chassis-form.md#declaring-the-form
  test("a contract change replaces chassis members of the group in their form, and the provider's state crosses with it", async () => {
    const created = await app({ "devices/store.ts": STORE, "devices/client.ts": CLIENT });
    const { running, rec } = await startRack(
      {
        slots: {
          1: slot("./devices/store.ts", { form: "chassis" }),
          2: slot("./devices/client.ts", { form: "chassis" }),
        },
      },
      { baseDir: created.dir },
    );
    const before = running.status().map((status) => status.pid);
    await running.call("store.count", "inc", undefined);
    await created.write("connectors.ts", CONNECTORS.replace("demo.store/v1", "demo.store/v2"));
    const results = await running.reload();
    expect(results.map((result) => [result.device, result.mode, result.error])).toEqual([
      ["store", "cold", undefined],
      ["client", "cold", undefined],
    ]);
    expect(await running.call("store.count", "inc", undefined)).toEqual({ n: 2, version: "v1" });
    expect(await running.call("client.client", "seen", undefined)).toBe(
      await running.call("store.store", "id", undefined),
    );
    // Each new firmware was read in a child of its own, whose entries are at debug.
    const inspected = rec.logs.filter(
      (entry) => entry.level === "debug" && /^process \d+ started$/.test(entry.message),
    );
    expect(inspected.map((entry) => basename(entry.device ?? "")).sort()).toEqual([
      "client.ts",
      "store.ts",
    ]);
    const after = running.status();
    expect(after.map((status) => status.form)).toEqual(["chassis", "chassis"]);
    for (const [index, status] of after.entries()) {
      expect(status.pid).toBeGreaterThan(0);
      expect([process.pid, before[index]]).not.toContain(status.pid);
    }
  });

  test("a contract change that a consumer's firmware does not follow is refused, and nothing stops", async () => {
    const created = await app({ "devices/store.ts": STORE, "devices/client.ts": CLIENT });
    const { running } = await startRack(RACK, { baseDir: created.dir });
    const before = await running.call("store.store", "id", undefined);
    await created.write(
      "devices/store.ts",
      STORE.replace(
        'import { Count, Store } from "../connectors.ts";',
        'import { connector, rpc } from "racku";\nimport * as v from "valibot";\nimport { Count } from "../connectors.ts";\n\nconst Store = connector("demo.store/v2", { id: rpc(v.undefined(), v.string()) });',
      ),
    );
    const [result] = await running.reload();
    expect([result?.device, result?.error?.code]).toEqual(["store", "RACK_SWAP_REJECTED"]);
    expect(result?.error?.message).toContain("client.store needs demo.store/v1");
    expect(result?.error?.message).toContain("client has no new firmware to replace with it");
    expect(await running.call("store.store", "id", undefined)).toBe(before);
  });

  /**
   * The connectors `demo.left` and `demo.right`, each at a version, `demo.new`, and
   * `demo.answer`, on which each device below answers with its text and those of its providers.
   */
  const contracts = (left: string, right: string) => `import { connector, rpc } from "racku";
import * as v from "valibot";

const answer = { ask: rpc(v.undefined(), v.string()) };
export const Left = connector("demo.left/${left}", answer);
export const Right = connector("demo.right/${right}", answer);
export const New = connector("demo.new/v1", answer);
export const Answer = connector("demo.answer/v1", answer);
`;
  const answering = (model: string, gives: string, needs: string[], text = model) =>
    `import { device } from "racku";
import { Answer, Left, New, Right } from "../contracts.ts";

const connectors = { Answer, Left, New, Right };
export default device({
  model: "${model}",
  needs: { ${needs.map((need) => `${need.toLowerCase()}: connectors.${need}`).join(", ")} },
  provides: { main: connectors.${gives} },
  powerOn: (ctx) => ({
    main: {
      ask: async () =>
        ["${text}"${needs.map((need) => `, await ctx.ports.${need.toLowerCase()}.ask(undefined)`).join("")}].join(" "),
    },
  }),
});
`;
  /** @param moved The devices whose files are in `moved/`. */
  const placedRack = (names: string[], moved: string[] = []) => ({
    slots: Object.fromEntries(
      names.map((name, i) => [
        i + 1,
        slot(`./${moved.includes(name) ? "moved" : "devices"}/${name}.ts`),
      ]),
    ),
  });
  const scannedRack = (names: string[], moved: string[] = []) => ({
    devices: ["./devices", ...(moved.length > 0 ? ["./moved"] : [])],
    roots: names,
  });

  // One edit of a shared connector file can change both. Each provider's group waited for the
  // other's then, and the rack ran the old firmware until a restart.
  test.each([
    ["placed by hand", placedRack],
    ["scanned", scannedRack],
  ])(
    "contracts of two providers that change together, with a consumer of both, replace all three as one group, in a rack %s",
    async (_, layout) => {
      const created = await app({
        "contracts.ts": contracts("v1", "v1"),
        "devices/left.ts": answering("left", "Left", []),
        "devices/right.ts": answering("right", "Right", []),
        "devices/user.ts": answering("user", "Answer", ["Left", "Right"]),
      });
      const { running } = await startRack(layout(["left", "right", "user"]), {
        baseDir: created.dir,
        plan: "update",
      });
      const all = [
        ["left", "cold", undefined],
        ["right", "cold", undefined],
        ["user", "cold", undefined],
      ];
      const reload = async (manifest?: RackManifest) =>
        (await running.reload(manifest)).map(({ device, mode, error }) => [device, mode, error]);
      const ask = () => running.call("user.main", "ask", undefined);
      await created.write("contracts.ts", contracts("v2", "v2"));
      expect(await reload()).toEqual(all);
      expect(await ask()).toBe("user left right");
      expect(await reload()).toEqual([]);

      // Also when one of the providers fails to start: the whole group runs on as it was.
      await created.write("contracts.ts", contracts("v3", "v3"));
      const broken = answering("right", "Right", []).replace("(ctx) => (", "(ctx) => ctx.no ?? (");
      await created.write("devices/right.ts", broken.replace("ctx.no", "(ctx as any).no.such"));
      const failed = await running.reload();
      expect(failed.map((result) => [result.device, result.error?.code])).toEqual([
        ["left", "RACK_HOOK_FAILED"],
        ["right", "RACK_HOOK_FAILED"],
        ["user", "RACK_HOOK_FAILED"],
      ]);
      expect(await ask()).toBe("user left right");

      // And when one of them newly needs the contract of the other, which sits below it.
      await created.write("devices/right.ts", answering("right", "Right", ["Left"], "right2"));
      expect(await reload()).toEqual(all);
      expect(await ask()).toBe("user left right2 left");

      // And when the manifest gives both of them other files.
      await created.write("contracts.ts", contracts("v5", "v5"));
      for (const [name, port] of [
        ["left", "Left"],
        ["right", "Right"],
      ] as const) {
        await rm(join(created.dir, `devices/${name}.ts`));
        await created.write(`moved/${name}.ts`, answering(name, port, [], `${name}3`));
      }
      const moved = rack("test", layout(["left", "right", "user"], ["left", "right"]));
      expect(await reload(moved)).toEqual(all);
      expect(await ask()).toBe("user left3 right3");
    },
  );

  // The group's new slots put the old user below the old provider. In the order of those slots,
  // the provider stopped first, and a call of the user to it waited until a timeout.
  test.each([
    ["placed by hand", placedRack],
    ["scanned", scannedRack],
  ])(
    "a contract change that turns a need around stops the need's old user before its old provider, in a rack %s",
    async (_, layout) => {
      const ask = "ctx.ports.left.ask(undefined)";
      const created = await app({
        "contracts.ts": contracts("v1", "v1"),
        "devices/left.ts": answering("left", "Left", []),
        // It asks the device below only once it stops, for a call that came before.
        "devices/right.ts": `const stopping = Promise.withResolvers<void>();
${answering("right", "Right", ["Left"])
  .replace(ask, `stopping.promise.then(() => ${ask})`)
  .replace("powerOn:", "deactivate: () => stopping.resolve(),\n  powerOn:")}`,
        "devices/user.ts": answering("user", "Answer", ["Left", "Right"]),
      });
      const { running } = await startRack(layout(["left", "right", "user"]), {
        baseDir: created.dir,
        plan: "update",
        // A call that waits for the old provider fails before the test's own time runs out.
        drainTimeout: 1_000,
      });
      const last = running.call("right.main", "ask", undefined).catch((error) => error.code);
      await created.write("contracts.ts", contracts("v2", "v2"));
      await created.write("devices/left.ts", answering("left", "Left", ["Right"]));
      await created.write("devices/right.ts", answering("right", "Right", [], "right2"));
      const results = await running.reload(rack("test", layout(["right", "left", "user"])));
      expect(results.map((result) => [result.device, result.mode, result.error])).toEqual([
        ["right", "cold", undefined],
        ["left", "cold", undefined],
        ["user", "cold", undefined],
      ]);
      expect(await last).toBe("right left");
      expect(await running.call("user.main", "ask", undefined)).toBe("user left right2 right2");
    },
  );

  test("a new device that needs a changed contract, and that a consumer of that contract needs, waits until the contract has changed", async () => {
    const created = await app({
      "contracts.ts": contracts("v1", "v1"),
      "devices/left.ts": answering("left", "Left", []),
      "devices/user.ts": answering("user", "Answer", ["Left"]),
    });
    const { running } = await startRack(scannedRack(["user"]), {
      baseDir: created.dir,
      plan: "update",
    });
    const ask = () => running.call("user.main", "ask", undefined);
    await created.write("contracts.ts", contracts("v2", "v1"));
    await created.write("devices/added.ts", answering("added", "New", ["Left"]));
    await created.write("devices/user.ts", answering("user", "Answer", ["Left", "New"]));
    const failed = await running.reload();
    expect(failed.map((result) => [result.device, result.mode, result.error?.code])).toEqual([
      ["left", "cold", "RACK_MANIFEST"],
      ["user", "cold", "RACK_MANIFEST"],
      ["added", "plug", "RACK_MANIFEST"],
    ]);
    expect(await ask()).toBe("user left");
    // The contract first, then the new device.
    await created.write("devices/user.ts", answering("user", "Answer", ["Left"], "user2"));
    expect((await running.reload()).map((result) => result.error)).toEqual([undefined, undefined]);
    await created.write("devices/user.ts", answering("user", "Answer", ["Left", "New"]));
    expect((await running.reload()).map((result) => result.error)).toEqual([undefined, undefined]);
    expect(await ask()).toBe("user left added left");
  });
});
