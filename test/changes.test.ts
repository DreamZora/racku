/**
 * Tests for applying a changed plan, or an edited manifest, to a running rack: devices are
 * plugged, moved, rewired, replaced, and unplugged while the rest keeps running, and replaced in
 * the form that the manifest changes them to. After a change that failed, the devices stay wired
 * as they run.
 *
 * @decision .agents/decisions/261116_233956-cold-swaps-and-restarts.md#applying-a-changed-plan
 * @decision .agents/decisions/261211_025602-chassis-details.md#a-change-of-form
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { type RackHandle, type RackSpec, rack, type SlotStatus, slot } from "racku";
import { reloadHotplug } from "../src/rack.ts";
import {
  codeOf,
  errorOf,
  type TempApp,
  tempApp,
  useRacks,
  WINDOWS,
  waitFor,
} from "./fixtures/app.ts";
import { HOST, host, CONNECTORS as TOOLS, tool } from "./fixtures/tools.ts";

const startRack = useRacks();

const apps: TempApp[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.remove()));
});

const CONNECTORS = `import { connector, rpc } from "racku";
import * as v from "valibot";

const counter = (id: string) => connector(id, { inc: rpc(v.undefined(), v.number()) });
export const D = counter("demo.d/v1");
export const E = counter("demo.e/v1");
export const F = counter("demo.f/v1");
/** Increments through one of the device's needs, named by the input. */
export const Poke = connector("demo.poke/v1", { inc: rpc(v.string(), v.number()) });
/** Reports a device's configured label. */
export const Label = connector("demo.label/v1", { label: rpc(v.undefined(), v.string()) });
/** Counts, and tells the process that counted. */
export const Keep = connector("demo.keep/v1", {
  inc: rpc(v.undefined(), v.object({ n: v.number(), pid: v.number() })),
});
`;

function counter(model: string, connector: string): string {
  return `import { device } from "racku";
import { D, E, F } from "../connectors.ts";

let n = 0;

export default device({
  model: "${model}",
  provides: { ${model}: ${connector} },
  powerOn: () => ({ ${model}: { inc: () => ++n } }),
});
`;
}

function consumer(model: string, needs: Record<string, string>): string {
  const list = Object.entries(needs)
    .map(([need, connector]) => `${need}: ${connector}`)
    .join(", ");
  return `import { device, own } from "racku";
import { D, E, F, Poke } from "../connectors.ts";

export default device({
  model: "${model}",
  needs: { ${list} },
  provides: { poke: Poke },
  powerOn: (ctx) => ({ poke: { inc: (need) => ctx.ports[need].inc(undefined) } }),
});
`;
}

/** A device's source with more in its definition, such as `COLD` or `FAILS`. */
function plus(source: string, more: string): string {
  return source.replace("  provides:", `  ${more},\n  provides:`);
}

const COLD = 'swap: "cold"';
const FAILS = 'selfTest: () => {\n    throw new Error("fails on purpose");\n  }';

/**
 * A counter that tells the process it runs in, and hands its count over through a snapshot. With
 * `onlyIn` in its configuration, it powers on only in the process of that id, such as the rack's,
 * so that no instance of it in a child process of its own starts.
 */
function keeper(swap: "hot" | "cold" = "hot"): string {
  return `import { device } from "racku";
import { Keep } from "../connectors.ts";

let n = 0;

export default device({
  model: "keeper",${swap === "cold" ? '\n  swap: "cold",' : ""}
  provides: { keep: Keep },
  powerOn(ctx) {
    const only = (ctx.config as { onlyIn?: number } | undefined)?.onlyIn;
    if (only !== undefined && only !== process.pid) {
      throw new Error("powers on only in process " + only);
    }
    return { keep: { inc: () => ({ n: ++n, pid: process.pid }) } };
  },
  snapshot: () => ({ n }),
  restore(ctx, state) {
    n = (state as { n: number }).n;
  },
});
`;
}

const LABEL = `import { device } from "racku";
import * as v from "valibot";
import { Label } from "../connectors.ts";

export default device({
  model: "label",
  config: v.object({ label: v.string() }),
  provides: { label: Label },
  powerOn: (ctx) => ({ label: { label: () => ctx.config.label } }),
});
`;

async function app(files: Record<string, string>): Promise<TempApp> {
  const created = await tempApp();
  apps.push(created);
  await created.write("connectors.ts", CONNECTORS);
  for (const [path, content] of Object.entries(files)) await created.write(path, content);
  return created;
}

/** A, B, and C over D, E, and F: A owns D and F, B shares E, C shares E and owns F. */
function scannedFiles(): Record<string, string> {
  return {
    "devices/a.ts": consumer("a", { d: "own(D)", f: "own(F)" }),
    "devices/b.ts": consumer("b", { e: "E" }),
    "devices/c.ts": consumer("c", { e: "E", f: "own(F)" }),
    "devices/d.ts": counter("d", "D"),
    "devices/e.ts": counter("e", "E"),
    "devices/f.ts": counter("f", "F"),
  };
}

const SCANNED = { devices: ["./devices"], roots: ["a", "b", "c"] };

function summary(results: { device: string; mode: string; error?: { code: string } }[]) {
  return results.map((result) => [result.device, result.mode, result.error?.code ?? null]);
}

// @doc docs/guides/updates.md#changed-plans-and-edited-manifests
describe("changed plans", () => {
  test("under rack dev, reload plugs, replaces, and unplugs instances to follow a changed plan", async () => {
    const created = await app(scannedFiles());
    const { running } = await startRack(SCANNED, { baseDir: created.dir, plan: "update" });
    await running.call("a.poke", "inc", "f");
    // b now also needs the shared d, and c shares f instead of owning a copy.
    await created.write("devices/b.ts", consumer("b", { e: "E", d: "D" }));
    await created.write("devices/c.ts", consumer("c", { e: "E", f: "F" }));
    expect(summary(await running.reload())).toEqual([
      ["d", "plug", null],
      ["f", "plug", null],
      ["b", "hot", null],
      ["c", "hot", null],
      ["c-f", "unplug", null],
    ]);
    expect(running.status().map((s) => s.name)).toEqual([
      "a-d",
      "a-f",
      "d",
      "e",
      "f",
      "a",
      "b",
      "c",
    ]);
    expect([
      await running.call("b.poke", "inc", "d"),
      await running.call("c.poke", "inc", "f"),
    ]).toEqual([1, 1]);
    // a's own copy of f kept running, and kept its count.
    expect(await running.call("a.poke", "inc", "f")).toBe(2);
    const plan = await created.read("test.plan");
    expect(plan).toContain("\nU5 f f -\n");
    expect(plan).not.toContain("c-f");
  });

  test("a changed use entry rewires needs without restarting their devices", async () => {
    const created = await app({ ...scannedFiles(), "devices/e2.ts": counter("e2", "E") });
    const first = { ...SCANNED, use: { "demo.e/v1": "e" } };
    const { running, rec } = await startRack(first, { baseDir: created.dir, plan: false });
    await running.call("b.poke", "inc", "e");
    const results = await running.reload(rack("test", { ...SCANNED, use: { "demo.e/v1": "e2" } }));
    expect(summary(results)).toEqual([
      ["e2", "plug", null],
      ["e", "unplug", null],
    ]);
    expect([
      await running.call("b.poke", "inc", "e"),
      await running.call("c.poke", "inc", "e"),
    ]).toEqual([1, 2]);
    // The recorder listens from the end of start(), so b powering on again would show here.
    const restartsOfB = rec.events.filter(
      (event) => event.type === "power" && "device" in event && event.device === "b",
    );
    expect(restartsOfB).toEqual([]);
  });

  // A device that a changed plan leaves out stays while a device whose replacement failed still
  // uses it. It kept its slot, which the plan had given to a device that stays, so two devices sat
  // in one slot, and the device that uses it sat in it, not above it.
  test("a device that a changed plan leaves out, which a device that failed to replace still uses, stays at a slot of its own below that device, above what it uses", async () => {
    const created = await app({
      "devices/e.ts": counter("e", "E"),
      "devices/d.ts": `import { device } from "racku";
import { D, E } from "../connectors.ts";

let n = 0;

export default device({
  model: "d",
  needs: { e: E },
  provides: { d: D },
  powerOn: () => ({ d: { inc: () => ++n } }),
});
`,
      "devices/x.ts": consumer("x", { d: "D" }),
    });
    const { running } = await startRack(
      { devices: ["./devices"], roots: ["x"] },
      { baseDir: created.dir, plan: false },
    );
    const slots = () => running.status().map((s) => [s.name, s.u]);
    expect(slots()).toEqual([
      ["e", 1],
      ["d", 2],
      ["x", 3],
    ]);
    // The new x needs nothing, and fails to start, so the old one runs on, wired to d, and d to e.
    await rm(join(created.dir, "devices", "d.ts"));
    await created.write(
      "devices/x.ts",
      `import { device } from "racku";
import { Poke } from "../connectors.ts";

export default device({
  model: "x",
  provides: { poke: Poke },
  powerOn: () => {
    throw new Error("the new x fails");
  },
});
`,
    );
    expect(summary(await running.reload())).toEqual([
      ["x", "hot", "RACK_HOOK_FAILED"],
      ["d", "unplug", "RACK_SWAP_REJECTED"],
      ["e", "unplug", "RACK_SWAP_REJECTED"],
    ]);
    expect(slots()).toEqual([
      ["e", 1],
      ["d", 2],
      ["x", 3],
    ]);
    expect(await running.call("x.poke", "inc", "d")).toBe(1);
  });
});

// A change that failed, or a fallback, leaves the plan with wires for firmware that doesn't run.
// @doc docs/guides/updates.md#hot-swaps-cold-swaps-and-restarts
// @doc docs/guides/updates.md#rollback
// @decision .agents/decisions/261116_233956-cold-swaps-and-restarts.md#restarts
// @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#active-rollback
describe.each(["hot", "cold"] as const)("wires after a change that failed, %s", (swap) => {
  const x = (needs: Record<string, string>) =>
    swap === "cold" ? plus(consumer("x", needs), COLD) : consumer("x", needs);
  /** A new version of a device, which is the same but for its firmware's hash. */
  const next = (source: string) => `${source}\nexport const version = 2;\n`;
  /** The counter of `d`, with another port and another contract than `counter("d", "D")` has. */
  const other = counter("e", "E").replace('model: "e"', 'model: "d"');

  async function scanned(files: Record<string, string>, roots: string[]) {
    const created = await app(files);
    const { running } = await startRack(
      { devices: ["./devices"], roots },
      { baseDir: created.dir, plan: false, faultInjection: true },
    );
    return { created, running };
  }

  /** `x` and `y` share `d`, and a new `x` that has a copy of its own fails to start. */
  async function withACopy() {
    const { created, running } = await scanned(
      {
        "devices/d.ts": counter("d", "D"),
        "devices/x.ts": x({ d: "D" }),
        "devices/y.ts": consumer("y", { d: "D" }),
      },
      ["x", "y"],
    );
    await created.write("devices/x.ts", next(x({ d: "D" })));
    expect(summary(await running.reload())).toEqual([["x", swap, null]]);
    await created.write("devices/x.ts", plus(x({ d: "own(D)" }), FAILS));
    expect(summary(await running.reload())).toEqual([
      ["x-d", "plug", null],
      ["x", swap, "RACK_HOOK_FAILED"],
    ]);
    return running;
  }

  /** `x` uses `d` and `f`, and a new `d` whose port has another name fails to start. */
  async function withAnotherPort() {
    const { created, running } = await scanned(
      {
        "devices/d.ts": counter("d", "D"),
        "devices/f.ts": counter("f", "F"),
        "devices/x.ts": x({ d: "D", f: "F" }),
      },
      ["x"],
    );
    await created.write("devices/x.ts", next(x({ d: "D", f: "F" })));
    expect(summary(await running.reload())).toEqual([["x", swap, null]]);
    await created.write("devices/d.ts", plus(other, FAILS));
    await created.write("devices/x.ts", x({ d: "E", f: "F" }));
    expect(summary(await running.reload())).toEqual([
      ["d", "cold", "RACK_HOOK_FAILED"],
      ["x", "cold", "RACK_HOOK_FAILED"],
    ]);
    return running;
  }

  test("a restart reloads a consumer against the provider that it uses, not against the copy of the version that failed", async () => {
    const running = await withACopy();
    expect(summary(await running.restart("d"))).toEqual([
      ["d", "restart", null],
      ["x", swap, null],
      ["y", "hot", null],
    ]);
    expect(await running.call("x.poke", "inc", "d")).toBe(1);
    expect(await running.call("y.poke", "inc", "d")).toBe(2);
  });

  test("a rollback leaves a device with the provider that it uses, not with the copy of the version that failed", async () => {
    const running = await withACopy();
    expect(summary(await running.rollback("x"))).toEqual([["x", swap, null]]);
    expect(await running.call("x.poke", "inc", "d")).toBe(1);
    expect(await running.call("y.poke", "inc", "d")).toBe(2);
  });

  test("a restart reloads a consumer whose other provider was to get a port of another name, and failed", async () => {
    const running = await withAnotherPort();
    expect(summary(await running.restart("f"))).toEqual([
      ["f", "restart", null],
      ["x", swap, null],
    ]);
    expect(await running.call("x.poke", "inc", "d")).toBe(1);
  });

  test("a rollback takes a device back whose provider was to get a port of another name, and failed", async () => {
    const running = await withAnotherPort();
    expect(summary(await running.rollback("x"))).toEqual([["x", swap, null]]);
    expect(await running.call("x.poke", "inc", "d")).toBe(1);
  });

  test("a restart reloads a consumer that fell back to firmware whose other provider is gone", async () => {
    const { created, running } = await scanned(
      {
        "devices/d.ts": counter("d", "D"),
        "devices/f.ts": counter("f", "F"),
        "devices/x.ts": x({ d: "D", f: "F" }),
      },
      ["x"],
    );
    await created.write("devices/x.ts", x({ f: "F" }));
    expect(summary(await running.reload())).toEqual([
      ["x", swap, null],
      ["d", "unplug", null],
    ]);
    await running.injectFault("x", "crash");
    await waitFor(() => running.history()[0]?.cause === "fallback");
    expect(summary(await running.restart("f"))).toEqual([
      ["f", "restart", null],
      ["x", swap, null],
    ]);
    expect(await running.call("x.poke", "inc", "f")).toBe(1);
    expect((await errorOf(running.call("x.poke", "inc", "d"))).code).toBe("RACK_LINK_DOWN");
  });
});

// @doc docs/guides/updates.md#changed-plans-and-edited-manifests
describe("edited manifests", () => {
  const files = () => ({
    "devices/d.ts": counter("d", "D"),
    "devices/e.ts": counter("e", "E"),
    "devices/x.ts": consumer("x", { d: "D" }),
    "devices/y.ts": consumer("y", { e: "E" }),
    "devices/label.ts": LABEL,
  });

  test("an edited manifest plugs new devices, moves others, and unplugs removed ones while the rack runs", async () => {
    const created = await app(files());
    const { running } = await startRack(
      { slots: { 1: slot("./devices/d.ts"), 3: slot("./devices/x.ts") } },
      { baseDir: created.dir },
    );
    await running.call("x.poke", "inc", "d");
    const edited: RackSpec = {
      slots: {
        1: slot("./devices/d.ts"),
        2: slot("./devices/e.ts"),
        4: slot("./devices/x.ts"),
        5: slot("./devices/y.ts"),
      },
    };
    expect(summary(await running.reload(rack("test", edited)))).toEqual([
      ["e", "plug", null],
      ["y", "plug", null],
    ]);
    expect(running.status().map((s) => `U${s.u} ${s.name}`)).toEqual([
      "U1 d",
      "U2 e",
      "U4 x",
      "U5 y",
    ]);
    // x moved to U4 without a restart: its provider kept its count.
    expect(await running.call("x.poke", "inc", "d")).toBe(2);
    expect(await running.call("y.poke", "inc", "e")).toBe(1);
    const shrunk = await running.reload(
      rack("test", { slots: { 1: slot("./devices/d.ts"), 4: slot("./devices/x.ts") } }),
    );
    expect(summary(shrunk)).toEqual([
      ["y", "unplug", null],
      ["e", "unplug", null],
    ]);
  });

  // @doc docs/reference/api.md#the-rack-handle
  test("a changed configuration replaces the device, and a changed patch rewires without a restart", async () => {
    const created = await app(files());
    const labelled = (label: string, target: string): RackSpec => ({
      slots: {
        1: slot("./devices/d.ts", { name: "d1" }),
        2: slot("./devices/d.ts", { name: "d2" }),
        3: slot("./devices/label.ts", { config: { label } }),
        4: slot("./devices/x.ts"),
      },
      patch: [["x.d", `${target}.d`]],
    });
    const { running } = await startRack(labelled("one", "d1"), { baseDir: created.dir });
    await running.call("x.poke", "inc", "d");
    await running.call("x.poke", "inc", "d");
    expect(summary(await running.reload(rack("test", labelled("two", "d2"))))).toEqual([
      ["label", "hot", null],
    ]);
    expect(await running.call("label.label", "label", undefined)).toBe("two");
    // x now reaches d2, which has not counted yet; x itself was not replaced.
    expect(await running.call("x.poke", "inc", "d")).toBe(1);
  });

  test("a manifest edit that needs a restart is refused, and the rack keeps running", async () => {
    const created = await app(files());
    const placed = { slots: { 1: slot("./devices/d.ts") } };
    const { running } = await startRack(placed, { baseDir: created.dir });
    const renamed = await errorOf(running.reload(rack("other", placed)));
    expect([renamed.code, renamed.message]).toEqual([
      "RACK_SWAP_REJECTED",
      "restart the rack to rename it",
    ]);
    const scanned = await errorOf(running.reload(rack("test", { devices: ["./devices"] })));
    expect(scanned.message).toBe("restart the rack to switch between slots and scanned devices");
    expect(running.status().map((s) => s.state)).toEqual(["online"]);
  });

  test("a refused manifest leaves the rack the one that it runs: its size, and a scanned rack's roots", async () => {
    const created = await app({ ...files(), ...scannedFiles() });
    const placed = await startRack(
      { slots: { 1: slot("./devices/d.ts") } },
      { baseDir: created.dir },
    );
    const small = rack("test", {
      size: 2,
      slots: { 1: slot("./devices/d.ts"), 2: slot("./devices/later.ts") },
    });
    expect((await errorOf(placed.running.reload(small))).code).toBe("RACK_SWAP_REJECTED");
    await placed.running.plug(9, slot("./devices/e.ts"));
    expect(placed.running.status().map((s) => `U${s.u} ${s.name}`)).toEqual(["U1 d", "U9 e"]);

    const { running } = await startRack(
      { devices: ["./devices"], roots: ["b"] },
      { baseDir: created.dir, plan: false },
    );
    const wider = rack("test", { devices: ["./devices"], roots: ["b", "c"] });
    await created.write("devices/broken.ts", "export default {");
    expect((await errorOf(running.reload(wider))).code).toBe("RACK_MANIFEST");
    await rm(join(created.dir, "devices/broken.ts"));
    expect(summary(await running.reload())).toEqual([]);
    expect(running.status().some((s) => s.name === "c")).toBe(false);
    await running.reload(wider);
    expect(running.status().some((s) => s.name === "c")).toBe(true);
  });

  test("a manifest edit that leaves a need without a provider is reported, and the rack keeps running", async () => {
    const created = await app(files());
    const { running } = await startRack(
      { slots: { 1: slot("./devices/d.ts"), 3: slot("./devices/x.ts") } },
      { baseDir: created.dir },
    );
    const results = await running.reload(rack("test", { slots: { 3: slot("./devices/x.ts") } }));
    const failed = [
      ["x", "hot", "RACK_MANIFEST"],
      ["d", "unplug", "RACK_SWAP_REJECTED"],
    ];
    expect(summary(results)).toEqual(failed);
    expect(await running.call("x.poke", "inc", "d")).toBe(1);
    // The history holds the steps that failed too, as reload() reports them.
    // @doc docs/guides/updates.md#history
    // @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#update-history
    expect(summary(running.history().toReversed())).toEqual(failed);
    expect(running.status().map((s) => [s.name, s.error?.code])).toEqual([
      ["d", undefined],
      ["x", "RACK_MANIFEST"],
    ]);
  });
});

// A change of form alone keeps the firmware, so reload() reports it as a replacement whose
// firmware stays the same, and the history records the same firmware before and after.
// @doc docs/reference/reports.md#status
// @doc docs/reference/api.md#the-rack-handle
// @doc docs/guides/updates.md#changed-plans-and-edited-manifests
// @doc docs/guides/running.md#a-layout-that-follows-data
// @decision .agents/decisions/261210_082430-chassis-form.md#declaring-the-form
// @decision .agents/decisions/261211_025602-chassis-details.md#a-change-of-form
// @decision .agents/decisions/261211_025602-chassis-details.md#tests
describe("changes of form", () => {
  /**
   * A rack of the keeper alone, in `form`, with `config`. Each rack starts with its form stated, so
   * that the passes of the parity run leave it as it is.
   */
  const placed = (form?: "sled" | "chassis", config?: unknown): RackSpec => ({
    slots: { 1: slot("./devices/keeper.ts", { name: "keeper", config, form }) },
  });
  const keep = (running: RackHandle) =>
    running.call("keeper.keep", "inc", undefined) as Promise<{ n: number; pid: number }>;
  const statusOf = (running: RackHandle, name = "keeper") =>
    running.status().find((status) => status.name === name) as SlotStatus;
  /** Each device's form as `status()` reports it, `sled` for one that reports none. */
  const forms = (running: RackHandle) =>
    Object.fromEntries(running.status().map((status) => [status.name, status.form ?? "sled"]));

  test("an edited manifest that changes a device's form replaces it by a hot swap, from sled to chassis and back, with its state handed over and its firmware kept", async () => {
    const created = await app({ "devices/keeper.ts": keeper() });
    const { running } = await startRack(placed("sled"), { baseDir: created.dir });
    const firmware = statusOf(running).firmware;
    expect(await keep(running)).toEqual({ n: 1, pid: process.pid });

    const toChassis = await running.reload(rack("test", placed("chassis")));
    expect(toChassis).toEqual([{ device: "keeper", from: firmware, to: firmware, mode: "hot" }]);
    const chassis = statusOf(running);
    expect([chassis.form, chassis.state, chassis.firmware]).toEqual([
      "chassis",
      "online",
      firmware,
    ]);
    expect(chassis.pid).toBeGreaterThan(0);
    expect(chassis.pid).not.toBe(process.pid);
    expect(await keep(running)).toEqual({ n: 2, pid: chassis.pid as number });

    const toSled = await running.reload(rack("test", placed()));
    expect(toSled).toEqual([{ device: "keeper", from: firmware, to: firmware, mode: "hot" }]);
    const sled = statusOf(running);
    expect([sled.state, "form" in sled, "pid" in sled]).toEqual(["online", false, false]);
    expect(await keep(running)).toEqual({ n: 3, pid: process.pid });
    const records = running.history("keeper");
    expect(records.map((r) => [r.cause, r.mode, r.from, r.to, r.ok])).toEqual([
      ["reload", "hot", firmware, firmware, true],
      ["reload", "hot", firmware, firmware, true],
    ]);
  });

  test('a device that declares swap: "cold" changes its form by a cold swap, with its state handed over', async () => {
    const created = await app({ "devices/keeper.ts": keeper("cold") });
    const { running } = await startRack(placed("sled"), { baseDir: created.dir });
    expect(await keep(running)).toEqual({ n: 1, pid: process.pid });
    expect(summary(await running.reload(rack("test", placed("chassis"))))).toEqual([
      ["keeper", "cold", null],
    ]);
    const chassis = statusOf(running);
    expect(chassis.form).toBe("chassis");
    expect(chassis.pid).not.toBe(process.pid);
    expect(await keep(running)).toEqual({ n: 2, pid: chassis.pid as number });
    expect(summary(await running.reload(rack("test", placed())))).toEqual([
      ["keeper", "cold", null],
    ]);
    expect("form" in statusOf(running)).toBe(false);
    expect(await keep(running)).toEqual({ n: 3, pid: process.pid });
  });

  // The keeper's configuration lets it power on only in the rack's process, so its instance in a
  // child fails powerOn: by a hot swap before the switch, and by a cold swap after the old instance
  // stopped, which starts the old firmware again in the form that it ran in.
  // @doc docs/reference/limits.md#chassis-devices
  // @decision .agents/decisions/261222_235822-new-instances-in-the-declared-form.md#which-form-a-new-instance-starts-in
  test.each(["hot", "cold"] as const)(
    "a change of form whose new instance can't start, by a %s swap, leaves the device serving in its form, which its resets keep, and each reload that brings the manifest, each swap, and each restart tries it again, and fails",
    async (swap) => {
      const created = await app({ "devices/keeper.ts": keeper(swap) });
      const config = { onlyIn: process.pid };
      const sled = rack("test", placed(undefined, config));
      const chassis = rack("test", placed("chassis", config));
      const { running } = await startRack(placed("sled", config), {
        baseDir: created.dir,
        faultInjection: true,
      });
      expect(await keep(running)).toEqual({ n: 1, pid: process.pid });
      const results = await running.reload(chassis);
      expect(summary(results)).toEqual([["keeper", swap, "RACK_HOOK_FAILED"]]);
      expect(results[0]?.error?.message).toContain(`powers on only in process ${process.pid}`);
      const failed = statusOf(running);
      expect([failed.state, "form" in failed, "pid" in failed]).toEqual(["degraded", false, false]);
      expect(await keep(running)).toEqual({ n: 2, pid: process.pid });
      // A swap and a restart start the form that the manifest gives, and fail as the reload did; a
      // reset after a crash starts the form that serves.
      expect(await codeOf(running.swap("keeper"))).toBe("RACK_HOOK_FAILED");
      expect(await keep(running)).toEqual({ n: 3, pid: process.pid });
      // A restart hands no state over, also when it brings the old instance's firmware back.
      expect(await codeOf(running.restart("keeper"))).toBe("RACK_HOOK_FAILED");
      expect(await keep(running)).toEqual({ n: 1, pid: process.pid });
      const still = statusOf(running);
      expect([still.state, "form" in still]).toEqual(["degraded", false]);
      await running.injectFault("keeper", "crash");
      await waitFor(() => statusOf(running).crashes === 1 && statusOf(running).state === "online");
      expect("form" in statusOf(running)).toBe(false);
      expect(await keep(running)).toEqual({ n: 1, pid: process.pid });
      // A reload without a manifest compares the devices with none, and one that brings the
      // manifest tries the change again, until the manifest gives the form that serves.
      expect(await running.reload()).toEqual([]);
      expect(summary(await running.reload(chassis))).toEqual([
        ["keeper", swap, "RACK_HOOK_FAILED"],
      ]);
      expect(await running.reload(sled)).toEqual([]);
      expect("form" in statusOf(running)).toBe(false);
      expect(await keep(running)).toEqual({ n: 2, pid: process.pid });
    },
  );

  // The fixture's guard refuses to abort the test runner's process, where the file would load if
  // the rack read it sled. A system that holds the exit back, as GitHub's Ubuntu runners do, fails
  // the reading at the default hookTimeout, which lets the late exit end the child first.
  // @decision .agents/decisions/261210_082430-chassis-form.md#declaring-the-form
  test("a change of form reads the new firmware in the new form: a file whose loading aborts its process fails the change, naming the signal, and the device serves on in its form", async () => {
    const { running } = await startRack({
      slots: { 1: slot("./devices/probe.ts", { name: "dev", form: "sled" }) },
    });
    const results = await running.reload(
      rack("test", {
        slots: { 1: slot("./chassis/aborts-at-load.ts", { name: "dev", form: "chassis" }) },
      }),
    );
    expect(summary(results)).toEqual([["dev", "hot", "RACK_SWAP_REJECTED"]]);
    const own = WINDOWS
      ? /: instance process \d+ exited with code 134$/
      : /: instance process \d+ ended by SIGABRT$/;
    const message = results[0]?.error?.message ?? "";
    expect(own.test(message) || /describe timed out after 30000 ms$/.test(message)).toBe(true);
    expect("form" in statusOf(running, "dev")).toBe(false);
    expect(await running.call("dev.probe", "echo", "on")).toBe("on");
  }, 120_000);

  // The scan read the host's file before, so the rack starts the new instance without reading it
  // again, and the boot, whose configuration can't cross a process, fails.
  // @doc docs/reference/limits.md#chassis-devices
  test("a change of form that fails, as for a configuration that holds a SharedArrayBuffer, is tried again by each reload of a scanned rack, and not by a reload of its hot-plug devices alone", async () => {
    const created = await tempApp();
    apps.push(created);
    await created.write("connectors.ts", TOOLS);
    await created.write("devices/host.ts", HOST);
    await created.write("plugins/upper.ts", tool("upper", "text.toUpperCase()"));
    const config = { shared: new SharedArrayBuffer(8) };
    const scanned = (chassis: string[]): RackSpec => ({
      devices: [slot("./devices/host.ts", { config })],
      hotplug: ["./plugins"],
      roots: ["host"],
      chassis,
    });
    const { running } = await startRack(scanned([]), { baseDir: created.dir });
    const failures = () => running.history("host").filter((record) => !record.ok).length;
    expect(summary(await running.reload(rack("test", scanned(["devices"]))))).toEqual([
      ["host", "hot", "RACK_INVALID_CONFIG"],
    ]);
    expect(forms(running)).toEqual({ upper: "sled", host: "sled" });
    expect(await host(running).run("upper", "hi")).toBe("HI");
    expect(failures()).toBe(1);
    await created.write("plugins/lower.ts", tool("lower", "text.toLowerCase()"));
    expect(summary(await reloadHotplug(running))).toEqual([["lower", "plug", null]]);
    expect(failures()).toBe(1);
    expect(forms(running)).toEqual({ lower: "sled", upper: "sled", host: "sled" });
    expect(summary(await running.reload())).toEqual([["host", "hot", "RACK_INVALID_CONFIG"]]);
    expect(failures()).toBe(2);
    expect(await host(running).run("lower", "Hi")).toBe("hi");
  });

  // @doc docs/guides/racks.md#the-plan-file
  test("a scanned rack that gains a chassis path replaces only the instances that it covers, own copies included, and leaves the plan file as it is", async () => {
    const created = await app(scannedFiles());
    const { running } = await startRack(
      { ...SCANNED, chassis: [] },
      { baseDir: created.dir, plan: "update" },
    );
    const planFile = join(created.dir, "test.plan");
    const plan = [await created.read("test.plan"), (await stat(planFile)).mtimeMs];
    const pokes = async () => [
      await running.call("a.poke", "inc", "d"),
      await running.call("a.poke", "inc", "f"),
      await running.call("c.poke", "inc", "f"),
      await running.call("b.poke", "inc", "e"),
    ];
    expect(await pokes()).toEqual([1, 1, 1, 1]);
    const results = await running.reload(rack("test", { ...SCANNED, chassis: ["devices/f.ts"] }));
    expect(summary(results)).toEqual([
      ["a-f", "hot", null],
      ["c-f", "hot", null],
    ]);
    expect(forms(running)).toEqual({
      "a-d": "sled",
      "a-f": "chassis",
      "c-f": "chassis",
      e: "sled",
      a: "sled",
      b: "sled",
      c: "sled",
    });
    // The copies of f start again in their children, without a state to hand over, while the
    // other instances run on.
    expect(await pokes()).toEqual([2, 1, 1, 2]);
    expect([await created.read("test.plan"), (await stat(planFile)).mtimeMs]).toEqual(plan);
  });

  // The provider's new contract takes its consumer along, as a group replaced cold, and each
  // starts in the form that the edited manifest gives it.
  test("a contract change replaces the provider and its consumer as a group, each in the form that the edited manifest changes it to", async () => {
    const created = await app({
      "devices/d.ts": counter("d", "D"),
      "devices/x.ts": consumer("x", { d: "D" }),
    });
    const devices = (form: "sled" | "chassis"): RackSpec => ({
      slots: { 1: slot("./devices/d.ts", { form }), 3: slot("./devices/x.ts", { form }) },
    });
    const { running } = await startRack(devices("sled"), { baseDir: created.dir });
    expect(await running.call("x.poke", "inc", "d")).toBe(1);
    await created.write("connectors.ts", CONNECTORS.replace("demo.d/v1", "demo.d/v2"));
    expect(summary(await running.reload(rack("test", devices("chassis"))))).toEqual([
      ["d", "cold", null],
      ["x", "cold", null],
    ]);
    expect(forms(running)).toEqual({ d: "chassis", x: "chassis" });
    expect(await running.call("x.poke", "inc", "d")).toBe(1);
  });
});
