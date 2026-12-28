/**
 * Tests for applying a changed plan, or an edited manifest, to a running rack: devices are
 * plugged, moved, rewired, replaced, and unplugged while the rest keeps running, and replaced in
 * the form that the manifest changes them to. After a change that failed, the devices stay wired
 * as they run, and sit where what they run fits.
 *
 * @decision .agents/decisions/261116_233956-cold-swaps-and-restarts.md#applying-a-changed-plan
 * @decision .agents/decisions/261211_025602-chassis-details.md#a-change-of-form
 * @decision .agents/decisions/261223_010700-where-devices-sit.md#where-they-go
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { type RackHandle, type RackSpec, rack, type SlotStatus, slot } from "racku";
import { reloadHotplug } from "../src/rack.ts";
import {
  codeOf,
  errorOf,
  type Recorder,
  type TempApp,
  tempApp,
  useRacks,
  WINDOWS,
  waitFor,
} from "./fixtures/app.ts";
import { activations, part, parts, partsApp, placeWarnings, steps } from "./fixtures/parts.ts";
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

/** @param first What its `powerOn` does first. */
function consumer(model: string, needs: Record<string, string>, first = ""): string {
  const list = Object.entries(needs)
    .map(([need, connector]) => `${need}: ${connector}`)
    .join(", ");
  return `import { existsSync, writeFileSync } from "node:fs";
import { device, own } from "racku";
import { D, E, F, Poke } from "../connectors.ts";

export default device({
  model: "${model}",
  needs: { ${list} },
  provides: { poke: Poke },
  async powerOn(ctx) {
    ${first}
    return { poke: { inc: (need) => ctx.ports[need].inc(undefined) } };
  },
});
`;
}

/** What a device's `powerOn` does to tell the test that it starts, and to wait for the file `go`. */
const STARTS = `writeFileSync(import.meta.dir + "/../starting", "");
    while (!existsSync(import.meta.dir + "/../go")) await Bun.sleep(5);`;
/** What a device's `powerOn` does so that the device ends, as a crash does, once the app has a file `crash`. */
const ENDS = `setInterval(() => {
      if (existsSync(import.meta.dir + "/../crash")) process.exit(7);
    }, 5).unref();`;
/** What a device's `powerOn` does to wait while the app has a file `stall`. */
const STALLS = 'while (existsSync(import.meta.dir + "/../stall")) await Bun.sleep(5);';

/** What a device's `powerOn` does so that each of its instances writes a file of its own for as long as it runs. */
const BEATS = `const mine = import.meta.dir + "/../beats-" + crypto.randomUUID();
    setInterval(() => writeFileSync(mine, ""), 5);`;

/** What a device's `powerOn` does so that none of its instances starts while the app has a file `down`. */
const DOWN = 'if (existsSync(import.meta.dir + "/../down")) throw new Error("down on purpose");';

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

interface Labelled {
  v?: number;
  cold?: boolean;
  refuses?: string | undefined;
  under?: boolean | "any";
  port?: string;
  first?: string;
}

/**
 * A device that answers with its version and its configured label, at its port `port`, and that
 * doesn't start with the label `refuses`, or while the app has a file named `held`. With `under`,
 * its needs, which its configuration computes, have one at the address `under` there, whose answer
 * it adds; with `any`, the need takes whichever device provides the connector. Its `powerOn` does
 * `first` before anything else.
 */
function labelled(model: string, options: Labelled = {}): string {
  const { v = 1, cold = false, refuses, under = false, port = "label", first = "" } = options;
  const needs = under ? "(config) => ({ under: patched(Label, config.under) })" : "{}";
  return `import { existsSync, writeFileSync } from "node:fs";
import { device, patched } from "racku";
import { Label } from "../connectors.ts";

export default device({
  model: "${model}",
  swap: "${cold ? "cold" : "hot"}",
  needs: ${under === "any" ? "{ under: Label }" : needs},
  provides: { ${port}: Label },
  async powerOn(ctx) {
    ${first}
    const own = "${model}${v} " + ctx.config.label;
    if (ctx.config.label === ${JSON.stringify(refuses)}) throw new Error(own + " doesn't start");
    if (existsSync(new URL("../held", import.meta.url))) throw new Error(own + " is held");
    return {
      ${port}: {
        label: async () => ${under ? 'own + " over " + (await ctx.ports.under.label(undefined))' : "own"},
      },
    };
  },
});
`;
}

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

  // @doc docs/reference/api.md#the-rack-handle
  // @decision .agents/decisions/261223_052414-configurations-that-ran.md#what-stays
  test("a reload sees a changed configuration in a new object, and no change made inside the one that the rack holds, with which the next instance starts", async () => {
    const created = await app(files());
    const labelled = (config: { label: string }): RackSpec => ({
      slots: { 1: slot("./devices/label.ts", { config }) },
    });
    const held = { label: "one" };
    const { running } = await startRack(labelled(held), { baseDir: created.dir });
    const label = () => running.call("label.label", "label", undefined);
    held.label = "two";
    expect(summary(await running.reload(rack("test", labelled(held))))).toEqual([]);
    expect(await label()).toBe("one");
    await running.swap("label");
    expect(await label()).toBe("two");
    const changed = rack("test", labelled({ label: "three" }));
    expect(summary(await running.reload(changed))).toEqual([["label", "hot", null]]);
    expect(await label()).toBe("three");
  });

  // @doc docs/guides/devices.md#the-context
  // @decision .agents/decisions/261116_233956-cold-swaps-and-restarts.md#applying-a-changed-plan
  test("ctx.slot.u stays the slot in which the instance started when a manifest moves the device, until its next instance", async () => {
    const created = await app({
      "devices/label.ts": LABEL.replace("=> ctx.config.label", "=> String(ctx.slot.u)"),
    });
    const at = (u: number): RackSpec => ({
      slots: { [u]: slot("./devices/label.ts", { config: { label: "" } }) },
    });
    const { running } = await startRack(at(1), { baseDir: created.dir });
    expect(summary(await running.reload(rack("test", at(2))))).toEqual([]);
    expect(running.status().map(({ u }) => u)).toEqual([2]);
    expect(await running.call("label.label", "label", undefined)).toBe("1");
    await running.swap("label");
    expect(await running.call("label.label", "label", undefined)).toBe("2");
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

// A change gives its slots for its new firmware, and a step that fails leaves other firmware running.
// @doc docs/guides/updates.md#changed-plans-and-edited-manifests
// @decision .agents/decisions/261223_010700-where-devices-sit.md#when-the-devices-move
// @decision .agents/decisions/261223_010700-where-devices-sit.md#during-a-change
describe("where devices sit after a change", () => {
  const scanned = (roots: string[], size?: number): RackSpec => ({
    devices: ["./devices"],
    roots,
    size,
  });
  const placed = (slots: Record<number, string>, size?: number): RackSpec => ({
    size,
    slots: Object.fromEntries(
      Object.entries(slots).map(([u, name]) => [u, slot(`./devices/${name}.ts`)]),
    ),
  });
  /** Starts a rack of parts, each in `devices`. */
  const startParts = async (files: Record<string, string>, spec: RackSpec) => {
    const created = await partsApp(
      apps,
      Object.fromEntries(Object.entries(files).map(([name, text]) => [`devices/${name}.ts`, text])),
    );
    const { running, rec } = await startRack(spec, { baseDir: created.dir, plan: false });
    return { created, running, rec, ...parts(created, running) };
  };
  const D = part("d", { gives: "D" });
  const X = part("x", { needs: ["D"] });
  /** The new x that needs nothing, which a plan puts lowest, and which doesn't start. */
  const FAILS = part("x", { v: 2, priority: 10, fails: true });
  /** Starts a rack in which a step that fails then leaves `d` and `p` needing each other. */
  const startCycle = async () => {
    const started = await startParts(
      { p: part("p", { gives: "P" }), d: part("d", { gives: "D", needs: ["P"] }) },
      scanned(["p", "d"]),
    );
    const { created, running } = started;
    await created.write("devices/d.ts", part("d", { v: 2, gives: "D", fails: true }));
    await created.write("devices/p.ts", part("p", { v: 2, gives: "P", needs: ["D"] }));
    expect(steps(await running.reload())).toEqual(["d hot RACK_HOOK_FAILED", "p hot"]);
    return started;
  };
  /** Stops the rack, and names its devices in the order in which they power off. */
  const powerOffs = async (running: RackHandle, rec: Recorder) => {
    rec.events.length = 0;
    await running.stop();
    return rec.events.flatMap((event) =>
      event.type === "power" && event.state === "off" ? [event.device] : [],
    );
  };

  test("a device whose replacement fails stays above what its old firmware needs, and powers off before it", async () => {
    const { created, running, rec, sit, reaches } = await startParts(
      { d: D, x: X },
      scanned(["x", "d"]),
    );
    await created.write("devices/x.ts", FAILS);
    expect(steps(await running.reload())).toEqual(["x hot RACK_HOOK_FAILED"]);
    expect(sit()).toEqual(["U1 d", "U2 x"]);
    expect(await reaches("x")).toEqual({ d: "d1" });
    // The devices end where they were before the change, so the log says nothing of a move.
    expect(placeWarnings(rec)).toEqual([]);
    expect(await powerOffs(running, rec)).toEqual(["x", "d"]);
  });

  test("a device that a change leaves out, and that stays, sits right below the device that uses it, in a slot of its own, until a later change unplugs it", async () => {
    const { created, running, sit, reaches } = await startParts(
      { b: part("b", { gives: "B" }), d: part("d", { gives: "D", needs: ["B"] }), x: X },
      scanned(["x", "b"]),
    );
    await created.write("devices/x.ts", FAILS);
    for (let i = 0; i < 2; i++) {
      expect(steps(await running.reload())).toEqual([
        "x hot RACK_HOOK_FAILED",
        "d unplug RACK_SWAP_REJECTED",
      ]);
      expect(sit()).toEqual(["U1 b", "U2 d", "U3 x"]);
      expect([await reaches("x"), await reaches("d")]).toEqual([{ d: "d1" }, { b: "b1" }]);
    }
    await created.write("devices/x.ts", part("x", { v: 3 }));
    expect(steps(await running.reload())).toEqual(["x hot", "d unplug"]);
    expect(sit()).toEqual(["U1 b", "U2 x"]);
  });

  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261223_010700-where-devices-sit.md#observation
  test("in a rack placed by hand, a device whose replacement fails moves above what its old firmware needs, with a warning", async () => {
    const { created, running, rec, sit, reaches } = await startParts(
      { d: D, x: X },
      placed({ 1: "d", 2: "x" }),
    );
    await created.write("devices/x.ts", FAILS);
    const swapped = rack("test", placed({ 1: "x", 2: "d" }));
    expect(steps(await running.reload(swapped))).toEqual(["x hot RACK_HOOK_FAILED"]);
    expect(sit()).toEqual(["U2 d", "U3 x"]);
    expect(await reaches("x")).toEqual({ d: "d1" });
    expect(placeWarnings(rec)).toEqual(["x: U2 -> U3"]);
  });

  // @decision .agents/decisions/261223_010700-where-devices-sit.md#wires
  test("an edited manifest that puts a provider above the device that needs it fails that step, as the rack's start does, and the device turns to another provider below where there is one", async () => {
    const { running, sit, reaches } = await startParts({ d: D, x: X }, placed({ 1: "d", 2: "x" }));
    const swapped = rack("test", placed({ 1: "x", 2: "d" }));
    const [failed, ...others] = await running.reload(swapped);
    expect([others, failed?.device, failed?.error?.code, failed?.error?.message]).toEqual([
      [],
      "x",
      "RACK_MANIFEST",
      "x.d (demo.d/v1): no device below U1 provides it; d.main is above it (gravity rule)",
    ]);
    expect(sit()).toEqual(["U2 d", "U3 x"]);
    expect(await reaches("x")).toEqual({ d: "d1" });

    const two = await startParts(
      { d: D, d2: part("d2", { gives: "D" }), x: X },
      placed({ 1: "d", 2: "x", 3: "d2" }),
    );
    expect(await two.reaches("x")).toEqual({ d: "d1" });
    const turned = rack("test", placed({ 1: "d2", 2: "x", 3: "d" }));
    expect(steps(await two.running.reload(turned))).toEqual([]);
    expect(two.sit()).toEqual(["U1 d2", "U2 x", "U3 d"]);
    expect(await two.reaches("x")).toEqual({ d: "d21" });
  });

  // @doc docs/concepts.md#the-gravity-rule
  // @doc docs/design.md#the-gravity-rule
  // @doc docs/reference/limits.md#slots
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261223_010700-where-devices-sit.md#what-no-order-holds
  test("two devices that a failed step leaves needing each other both serve, with one warning that names the cycle, until a change ends it", async () => {
    const { created, running, rec, sit, reaches } = await startCycle();
    expect(steps(await running.reload())).toEqual(["d hot RACK_HOOK_FAILED"]);
    expect(steps(await running.restart("p"))).toEqual(["p restart", "d hot"]);
    expect(sit()).toEqual(["U1 d", "U2 p"]);
    expect([await reaches("p"), await reaches("d")]).toEqual([{ d: "d1" }, { p: "p2" }]);
    expect(placeWarnings(rec)).toEqual([
      "no order of slots puts every device above what it needs: d → p → d",
    ]);
    await created.write("devices/d.ts", part("d", { v: 3, gives: "D" }));
    expect(steps(await running.reload())).toEqual(["d hot"]);
    expect([await reaches("p"), await reaches("d")]).toEqual([{ d: "d3" }, {}]);
  });

  // @doc docs/reference/limits.md#slots
  // @decision .agents/decisions/261223_010700-where-devices-sit.md#what-no-order-holds
  test("of two devices that need each other, one powers off after the other, which it needs, as the rack stops", async () => {
    const { running, rec, sit, reaches } = await startCycle();
    expect(sit()).toEqual(["U1 d", "U2 p"]);
    expect(await reaches("d")).toEqual({ p: "p2" });
    expect(await powerOffs(running, rec)).toEqual(["p", "d"]);
  });

  // @doc docs/reference/limits.md#slots
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261223_010700-where-devices-sit.md#what-no-order-holds
  test("more devices than the rack holds, which a failed step leaves, run past its size, with a warning, until a change ends it", async () => {
    const { created, running, rec, sit, reaches } = await startParts(
      {
        e: part("e", { gives: "E" }),
        d: part("d", { gives: "D", needs: ["E"] }),
        x: X,
        m: part("m"),
        n: part("n"),
      },
      scanned(["x"], 3),
    );
    await created.write("devices/x.ts", FAILS);
    const wider = rack("test", scanned(["x", "m", "n"], 3));
    expect(steps(await running.reload(wider))).toEqual([
      "m plug",
      "n plug",
      "x hot RACK_HOOK_FAILED",
      "d unplug RACK_SWAP_REJECTED",
      "e unplug RACK_SWAP_REJECTED",
    ]);
    expect(sit()).toEqual(["U1 e", "U2 d", "U3 x", "U4 m", "U5 n"]);
    expect(await reaches("x")).toEqual({ d: "d1" });
    expect(placeWarnings(rec)).toEqual([
      "m: U2 -> U4",
      "n: U3 -> U5",
      "the devices end at U5, past the rack's 3U",
    ]);
    await created.write("devices/x.ts", part("x", { v: 3, priority: 10 }));
    expect(steps(await running.reload())).toEqual(["x hot", "d unplug", "e unplug"]);
    expect(sit()).toEqual(["U1 x", "U2 m", "U3 n"]);
  });

  test("in a smaller rack placed by hand, a device that stays has the others run past its size, until a later manifest unplugs it", async () => {
    const { created, running, rec, sit } = await startParts(
      { d: D, x: X, z: part("z") },
      placed({ 1: "d", 2: "x", 3: "z" }, 3),
    );
    await created.write("devices/x.ts", FAILS);
    const smaller = rack("test", placed({ 1: "x", 2: "z" }, 2));
    expect(steps(await running.reload(smaller))).toEqual([
      "x hot RACK_HOOK_FAILED",
      "d unplug RACK_SWAP_REJECTED",
    ]);
    expect(sit()).toEqual(["U1 d", "U2 x", "U3 z"]);
    expect(placeWarnings(rec)).toEqual(["the devices end at U3, past the rack's 2U"]);
    await created.write("devices/x.ts", part("x", { v: 3 }));
    // Without the manifest, no reload unplugs what it left out, which sits as any other now.
    expect(steps(await running.reload())).toEqual(["x hot"]);
    expect(sit()).toEqual(["U1 d", "U2 x", "U3 z"]);
    expect(steps(await running.reload(smaller))).toEqual(["d unplug"]);
    expect(sit()).toEqual(["U1 x", "U2 z"]);
  });

  // @doc docs/reference/limits.md#slots
  // @decision .agents/decisions/261223_010700-where-devices-sit.md#during-a-change
  test("in a rack placed by hand, an edited manifest doesn't take new firmware whose height ends past the rack's size", async () => {
    const { created, running, rec, sit, reaches } = await startParts(
      { d: D, x: X },
      placed({ 1: "d", 2: "x" }, 2),
    );
    await created.write("devices/x.ts", part("x", { v: 2, needs: ["D"], height: 2 }));
    const [result] = await running.reload(rack("test", placed({ 1: "d", 2: "x" }, 2)));
    expect(result?.error).toMatchObject({
      code: "RACK_MANIFEST",
      message: "x at U2 with height 2 exceeds the 2U rack",
    });
    expect([sit(), placeWarnings(rec)]).toEqual([["U1 d", "U2 x"], []]);
    expect(await reaches("x")).toEqual({ d: "d1" });
    // A larger rack has the room for it.
    expect(steps(await running.reload(rack("test", placed({ 1: "d", 2: "x" }, 3))))).toEqual([
      "x hot",
    ]);
  });

  test("devices that a change left out keep their places from then on, also past the rack's size", async () => {
    const { created, running, rec, sit, reaches } = await startParts(
      { d: D, e: part("e", { gives: "E" }), x: part("x", { needs: ["D", "E"] }), n: part("n") },
      scanned(["x"], 3),
    );
    await created.write("devices/x.ts", FAILS);
    await running.reload(rack("test", scanned(["x", "n"], 3)));
    const seats = sit();
    const warnings = placeWarnings(rec);
    expect(warnings.at(-1)).toBe("the devices end at U4, past the rack's 3U");
    for (let i = 0; i < 3; i++) {
      expect(steps(await running.restart("n"))).toEqual(["n restart"]);
      expect(sit()).toEqual(seats);
    }
    expect(placeWarnings(rec)).toEqual(warnings);
    expect(await reaches("x")).toEqual({ d: "d1", e: "e1" });
  });

  test("two devices that need each other and that a change leaves out both stay while another device uses one of them", async () => {
    const { created, running, sit, reaches } = await startParts(
      { p: part("p", { gives: "P" }), d: part("d", { gives: "D", needs: ["P"] }), x: X },
      scanned(["p", "d", "x"]),
    );
    await created.write("devices/d.ts", part("d", { v: 2, gives: "D", fails: true }));
    await created.write("devices/p.ts", part("p", { v: 2, gives: "P", needs: ["D"] }));
    await running.reload();
    await created.write("devices/x.ts", part("x", { v: 2, fails: true }));
    const without = rack("test", scanned(["x"]));
    expect(steps(await running.reload(without)).sort()).toEqual([
      "d unplug RACK_SWAP_REJECTED",
      "p unplug RACK_SWAP_REJECTED",
      "x hot RACK_HOOK_FAILED",
    ]);
    expect([await reaches("x"), await reaches("d")]).toEqual([{ d: "d1" }, { p: "p2" }]);
    await created.write("devices/x.ts", part("x", { v: 3 }));
    expect(steps(await running.reload(without)).sort()).toEqual(["d unplug", "p unplug", "x hot"]);
    expect(sit()).toEqual(["U1 x"]);
  });

  test("a group whose replacement fails starts its old firmware again in the order of its old needs, also where the change turned a need around", async () => {
    const { created, running, rec, sit, state, reaches } = await startParts(
      {
        b: part("b", { gives: "D" }),
        p: part("p", { gives: "P", needs: ["D"], calls: true }),
        x: part("x", { needs: ["D", "P"], calls: true }),
      },
      scanned(["x", "p"]),
    );
    expect(sit()).toEqual(["U1 b", "U2 p", "U3 x"]);
    // The new p needs the new x, where the old x needs the old p.
    await created.write("devices/b.ts", part("b", { v: 2, gives: "D2" }));
    await created.write("devices/x.ts", part("x", { v: 2, needs: ["D2"], gives: "E" }));
    await created.write("devices/p.ts", part("p", { v: 2, needs: ["D2", "E"], fails: true }));
    expect(steps(await running.reload())).toEqual([
      "b cold RACK_HOOK_FAILED",
      "x cold RACK_HOOK_FAILED",
      "p cold RACK_HOOK_FAILED",
    ]);
    expect(["b", "p", "x"].map(state)).toEqual(["degraded", "degraded", "degraded"]);
    expect(await reaches("x")).toEqual({ d: "b1", p: "p1" });
    expect(sit()).toEqual(["U1 b", "U2 p", "U3 x"]);
    expect(placeWarnings(rec)).toEqual([]);
  });

  test("a device that a change unplugs while its reset still runs starts no more, and can come back at once", async () => {
    const { created, running, rec, crash, state, finish } = await heldReload(
      part("x", { v: 2, priority: 10 }),
      part("d", { gives: "D", stalls: true }),
    );
    await created.write("stall", "");
    await crash("d");
    await waitFor(() => state("d") === "resetting");
    expect(await finish()).toEqual(["x hot", "slow hot", "d unplug"]);
    await rm(join(created.dir, "stall"));
    const back = rack("test", scanned(["x", "slow", "d"]));
    expect(steps(await running.reload(back))).toEqual(["d plug"]);
    // The instance that the reset was starting never became active.
    expect(activations(rec, "d")).toBe(2);
    expect(state("d")).toBe("online");
  });

  test("a device that owns what the change gave to two other ones, and that stays, holds back no other operation", async () => {
    const files = {
      b: part("b", { gives: "B" }),
      y: part("y", { owns: ["B"], gives: "D" }),
      w: part("w"),
      x: part("x"),
      z: part("z", { needs: ["D"] }),
    };
    const { created, running, sit, reaches } = await startParts(
      files,
      placed({ 1: "b", 2: "y", 3: "w", 4: "x", 5: "z" }),
    );
    for (const user of ["w", "x"]) {
      await created.write(`devices/${user}.ts`, part(user, { v: 2, needs: ["B"] }));
    }
    await created.write("devices/z.ts", part("z", { v: 2, fails: true }));
    const without = rack("test", placed({ 1: "b", 3: "w", 4: "x", 5: "z" }));
    expect(steps(await running.reload(without))).toEqual([
      "w hot",
      "x hot",
      "z hot RACK_HOOK_FAILED",
      "y unplug RACK_SWAP_REJECTED",
    ]);
    for (const user of ["w", "x", "y"]) expect(await reaches(user)).toEqual({ b: "b1" });
    expect(steps(await running.restart("x"))).toEqual(["x restart"]);
    // One of the two that share it leaves it, while the other one still does.
    await created.write("devices/w.ts", part("w", { v: 3 }));
    await running.swap("w");
    await created.write("devices/z.ts", part("z", { v: 3 }));
    await running.swap("z");
    expect(steps(await running.reload(without))).toEqual(["y unplug"]);
    expect(sit()).toEqual(["U1 b", "U3 w", "U4 x", "U5 z"]);
  });

  test("a device that a change leaves out serves the devices wired to it until it is unplugged: a cold swap that fails starts the old firmware, which calls it as it powers on", async () => {
    const { created, running, sit, state, reaches } = await startParts(
      { d: D, x: part("x", { needs: ["D"], cold: true, calls: true }) },
      scanned(["x"]),
    );
    await created.write("devices/x.ts", part("x", { v: 2, cold: true, fails: true }));
    expect(steps(await running.reload())).toEqual([
      "x cold RACK_HOOK_FAILED",
      "d unplug RACK_SWAP_REJECTED",
    ]);
    expect([sit(), state("x")]).toEqual([["U1 d", "U2 x"], "degraded"]);
    expect(await reaches("x")).toEqual({ d: "d1" });
  });

  /**
   * Starts a reload that leaves `d` out, and that waits for the new version of `slow` after it
   * replaced `x`, or failed to.
   */
  const heldReload = async (x: string, d = D) => {
    const started = await startParts(
      { d, x: part("x", { needs: ["D"], calls: true }), slow: part("slow", { priority: -10 }) },
      scanned(["x", "slow"]),
    );
    const { created, running, state } = started;
    const before = running.status().find((status) => status.name === "x")?.firmware;
    await created.write("devices/x.ts", x);
    await created.write("devices/slow.ts", part("slow", { v: 2, priority: -10, waits: true }));
    const reload = running.reload();
    await waitFor(() => {
      const now = running.status().find((status) => status.name === "x");
      return (
        (now?.firmware !== before || now?.state === "degraded") && state("slow") === "swapping"
      );
    });
    const finish = async () => {
      await created.write("go", "");
      return steps(await reload);
    };
    return { ...started, finish };
  };

  test("a device resets during a change that leaves out its provider, and reaches it, also as it powers on", async () => {
    const { crash, finish, reaches, crashes, state, sit } = await heldReload(FAILS);
    await crash("x");
    await waitFor(() => crashes("x") !== 0 && state("x") !== "resetting");
    expect([crashes("x"), await reaches("x")]).toEqual([1, { d: "d1" }]);
    expect(await finish()).toEqual([
      "x hot RACK_HOOK_FAILED",
      "slow hot",
      "d unplug RACK_SWAP_REJECTED",
    ]);
    expect([sit(), await reaches("x")]).toEqual([["U1 d", "U2 x", "U3 slow"], { d: "d1" }]);
  });

  test("a device falls back during a change that leaves out the provider of its earlier firmware, which then stays", async () => {
    const { crash, finish, reaches, state, sit } = await heldReload(
      part("x", { v: 2, priority: 10 }),
    );
    await crash("x");
    await waitFor(() => ["degraded", "faulted"].includes(state("x") ?? ""));
    expect([state("x"), await reaches("x")]).toEqual(["degraded", { d: "d1" }]);
    expect(await finish()).toEqual(["x hot", "slow hot", "d unplug RACK_SWAP_REJECTED"]);
    expect([sit(), await reaches("x")]).toEqual([["U1 d", "U2 x", "U3 slow"], { d: "d1" }]);
  });

  // @doc docs/guides/updates.md#fallback
  // @decision .agents/decisions/261223_010700-where-devices-sit.md#wires
  test("of devices that fall back together, one whose own copy the change unplugged takes no device that another of them used before", async () => {
    const { created, running, rec, crash, reaches, state } = await startParts(
      { d: D, y: part("y", { owns: ["D"] }), z: part("z", { needs: ["D"] }) },
      scanned(["y", "z"]),
    );
    expect([await reaches("y"), await reaches("z")]).toEqual([{ d: "y-d1" }, { d: "d1" }]);
    // The next version of d's contract, which y and z then share.
    await created.write("devices/d.ts", part("d", { v: 2, gives: "D2" }));
    for (const user of ["y", "z"]) {
      await created.write(`devices/${user}.ts`, part(user, { v: 2, needs: ["D2"] }));
    }
    expect(steps(await running.reload())).toContain("y-d unplug");
    expect([await reaches("y"), await reaches("z")]).toEqual([{ d: "d2" }, { d: "d2" }]);
    await crash("d");
    await waitFor(() => state("d") === "degraded" && state("z") !== "swapping");
    expect(await reaches("z")).toEqual({ d: "d1" });
    expect(await reaches("y")).toEqual({ d: "RACK_LINK_DOWN" });
    expect(placeWarnings(rec)).toEqual(["y fell back without a provider for y.d (demo.d/v1)"]);
    await running.reload();
    expect([await reaches("y"), await reaches("z")]).toEqual([{ d: "d2" }, { d: "d2" }]);
  });

  test("a device that a change leaves out resets after a crash while the change runs, and stays for the device that still uses it", async () => {
    const { crash, finish, reaches, crashes, state } = await heldReload(FAILS);
    await crash("d");
    await waitFor(async () => ((await reaches("x")) as { d: string }).d === "d1");
    expect(await finish()).toEqual([
      "x hot RACK_HOOK_FAILED",
      "slow hot",
      "d unplug RACK_SWAP_REJECTED",
    ]);
    expect([state("d"), crashes("d"), await reaches("x")]).toEqual(["online", 1, { d: "d1" }]);
  });

  // @doc docs/guides/updates.md#changed-plans-and-edited-manifests
  // @decision .agents/decisions/261116_233956-cold-swaps-and-restarts.md#applying-a-changed-plan
  test("a changed wire of a device that resets is reported as failed, and comes with the next reload; a device that is down starts again with its changed wire", async () => {
    const wired = (provider: string): RackSpec => ({
      slots: { 1: slot("./devices/d.ts"), 2: slot("./devices/d2.ts"), 3: slot("./devices/x.ts") },
      patch: [["x.d", `${provider}.main`]],
    });
    const { created, running, rec, state, crashes, crash, reaches } = await startParts(
      { d: D, d2: part("d2", { gives: "D" }), x: part("x", { needs: ["D"], stalls: true }) },
      wired("d"),
    );
    await created.write("stall", "");
    await crash("x");
    await waitFor(() => rec.logs.some(({ message }) => message === "held"));
    const turned = rack("test", wired("d2"));
    const results = await running.reload(turned);
    expect(results.map(({ device, error }) => [device, error?.code, error?.message])).toEqual([
      ["x", "RACK_SWAP_REJECTED", "x is resetting; try again later"],
    ]);
    await rm(join(created.dir, "stall"));
    await waitFor(() => state("x") === "online");
    expect(await reaches("x")).toEqual({ d: "d1" });
    expect(steps(await running.reload(turned))).toEqual([]);
    expect(await reaches("x")).toEqual({ d: "d21" });

    // The fourth crash within a minute.
    for (const count of [2, 3, 4]) {
      await crash("x");
      await waitFor(
        () => crashes("x") === count && state("x") === (count === 4 ? "faulted" : "online"),
      );
    }
    const without = placed({ 1: "d", 3: "x" });
    expect(steps(await running.reload(rack("test", without)))).toEqual(["d2 unplug"]);
    expect(steps(await running.restart("x"))).toEqual(["x restart"]);
    expect(await reaches("x")).toEqual({ d: "d1" });
  });

  test("a device whose new version is shorter lets the devices above it move down, and one that fails leaves them where they were", async () => {
    const tall = part("a", { height: 2, priority: 10 });
    const failing = await startParts({ a: tall, b: part("b") }, scanned(["a", "b"]));
    await failing.created.write("devices/a.ts", part("a", { v: 2, priority: 10, fails: true }));
    expect(steps(await failing.running.reload())).toEqual(["a hot RACK_HOOK_FAILED"]);
    expect(failing.sit()).toEqual(["U1 a", "U3 b"]);
    expect(placeWarnings(failing.rec)).toEqual([]);
    await failing.created.write("devices/a.ts", part("a", { v: 3, priority: 10 }));
    expect(steps(await failing.running.reload())).toEqual(["a hot"]);
    expect(failing.sit()).toEqual(["U1 a", "U2 b"]);
  });

  test("a rack placed by hand takes a manifest that fits a device's new, lower height, and refuses one that fits neither height", async () => {
    const { created, running, sit } = await startParts(
      { a: part("a", { height: 2 }), b: part("b") },
      placed({ 1: "a", 3: "b" }),
    );
    const lower = rack("test", placed({ 1: "a", 2: "b" }));
    await created.write("devices/a.ts", part("a", { v: 2, height: 2 }));
    const refused = await errorOf(running.reload(lower));
    expect([refused.code, refused.message]).toEqual([
      "RACK_SWAP_REJECTED",
      "b at U2 overlaps a at U1-U2",
    ]);
    expect(sit()).toEqual(["U1 a", "U3 b"]);
    await created.write("devices/a.ts", part("a", { v: 3 }));
    expect(steps(await running.reload(lower))).toEqual(["a hot"]);
    expect(sit()).toEqual(["U1 a", "U2 b"]);
  });
});

// @doc docs/guides/updates.md#changed-plans-and-edited-manifests
// @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md
describe("contracts that move between devices", () => {
  /** The devices that provide, each with the count above which its own start, so that they tell who counts. */
  const FROM = { a: 1e6, b: 2e6, c: 3e6, z: 4e6, w: 5e6 };
  /** The device whose count a call answered. */
  const whose = (n: unknown) =>
    Object.entries(FROM).find(([, from]) => Math.floor((n as number) / 1e6) === from / 1e6)?.[0];
  /** Two devices that use what the others provide, and whose files stay as they are. */
  const USERS = { x: { d: "D", e: "E" }, y: { d: "D" } };

  /**
   * What a device provides and needs, as its ports and needs, such as `d e < f`; `store:d` is a port
   * `store` that provides the connector of `d`. With `!`, its `powerOn` throws.
   */
  type Shape = string;
  /** The devices of a rack, from the bottom up, below the two that use them. */
  type Shapes = Partial<Record<keyof typeof FROM, Shape>>;

  /** @param first What its `powerOn` does first. */
  function provider(model: keyof typeof FROM, shape: Shape, first = ""): string {
    const [gives = "", needs = ""] = shape.replace("!", "").split("<");
    const list = (text: string, value: (letter: string) => string) =>
      text
        .split(" ")
        .filter(Boolean)
        .map((item) => {
          const [port, letter = port] = item.split(":") as [string, string?];
          return `${port}: ${value(letter.toUpperCase())}`;
        })
        .join(", ");
    return `import { existsSync, writeFileSync } from "node:fs";
import { device } from "racku";
import { D, E, F } from "../connectors.ts";

const connectors = { D, E, F };
let n = ${FROM[model]};

export default device({
  model: "${model}",
  needs: { ${list(needs, (letter) => `connectors.${letter}`)} },
  provides: { ${list(gives, (letter) => `connectors.${letter}`)} },
  async powerOn() {
    ${first}
    if (${shape.includes("!")}) throw new Error("${model} doesn't start");
    return { ${list(gives, () => "{ inc: () => ++n }")} };
  },
});
`;
  }

  /**
   * Writes the files of a rack's devices, and returns what mounts them, with the two users on top.
   * The manifest names the providers of the needs in `patch`, by `use` where it is scanned.
   *
   * @param first What the `powerOn` of a device does first.
   */
  async function edit(
    created: TempApp,
    kind: string,
    shapes: Shapes,
    patch: [string, string][] = [],
    first: Partial<Record<string, string>> = {},
  ): Promise<RackSpec> {
    for (const [name, shape] of Object.entries(shapes)) {
      await created.write(
        `devices/${name}.ts`,
        provider(name as keyof typeof FROM, shape as string, first[name]),
      );
    }
    const names = [...Object.keys(shapes), ...Object.keys(USERS)];
    if (kind === "scanned") {
      const use = patch.map(([need, port]) => [need, port.split(".")[0]]);
      return { devices: ["./devices"], roots: names, use: Object.fromEntries(use) };
    }
    const slots = names.map((name, i) => [i + 1, slot(`./devices/${name}.ts`)]);
    return { slots: Object.fromEntries(slots), patch };
  }

  /** @param first What the `powerOn` of a device does first. */
  async function startWith(
    kind: string,
    shapes: Shapes,
    patch?: [string, string][],
    probation = 0,
    first: Partial<Record<string, string>> = {},
  ) {
    const users = Object.entries(USERS).map(([name, needs]) => [
      `devices/${name}.ts`,
      consumer(name, needs, first[name]),
    ]);
    const created = await app(Object.fromEntries(users));
    const spec = await edit(created, kind, shapes, patch, first);
    const { running, rec } = await startRack(spec, {
      baseDir: created.dir,
      plan: "update",
      probation,
      faultInjection: true,
    });
    /** The devices that count for the needs `d` and `e` of `x`, and for `d` of `y`. */
    const serving = async () => {
      const by = async (user: string, need: string) =>
        whose(await running.call(`${user}.poke`, "inc", need));
      return [await by("x", "d"), await by("x", "e"), await by("y", "d")];
    };
    /** When the instance of each of the two users started. */
    const started = async () => {
      const users = (await running.metrics()).devices.filter((d) => d.device in USERS);
      return Object.fromEntries(users.map((d) => [d.device, d.since]));
    };
    const state = (name: string) => running.status().find((s) => s.name === name)?.state;
    return { created, running, rec, serving, started, state };
  }

  /** Waits for the end of the fallback that runs, at which the needs of those that run on turn. */
  async function ended(running: RackHandle) {
    // The operations of a rack run one after another, and this one changes nothing.
    await running.unplug("none").catch(() => undefined);
  }

  /** Waits until as many devices have gone back as `back` names, and checks that it names them. */
  async function wentBack(running: RackHandle, rec: Recorder, crashed: string, back: string[]) {
    const fallbacks = () => running.history().filter(({ cause }) => cause === "fallback");
    await waitFor(() => fallbacks().length >= back.length);
    expect(
      fallbacks()
        .map(({ device }) => device)
        .sort(),
    ).toEqual(back);
    expect(fallbacks().filter(({ ok }) => !ok)).toEqual([]);
    const message = `${crashed} crashed on probation; falling back to its known-good firmware`;
    const entry = rec.logs.find((entry) => entry.message === message);
    const { with: others = [] } = (entry?.data ?? {}) as { with?: string[] };
    expect([crashed, ...others].sort()).toEqual(back);
    await ended(running);
  }

  type Edit = [label: string, before: Shapes, after: Shapes, serving: string[]];
  const KINDS = ["scanned", "placed by hand"];
  const TURNS: Edit[] = [
    ["to a new device", { a: "d e" }, { a: "e", c: "d" }, ["c", "a", "c"]],
    ["to a device above", { a: "d e", b: "f" }, { a: "e", b: "f d" }, ["b", "a", "b"]],
    ["to a device below", { b: "f", a: "d e" }, { b: "f d", a: "e" }, ["b", "a", "b"]],
    ["in a chain", { a: "d", b: "e" }, { a: "f", b: "d", c: "e" }, ["b", "c", "b"]],
    [
      "to a new device that needs the old one",
      { a: "d e" },
      { a: "e", c: "d < e" },
      ["c", "a", "c"],
    ],
    [
      "to a new device that the old one then needs",
      { a: "d e" },
      { c: "d f", a: "e < f" },
      ["c", "a", "c"],
    ],
    [
      "to a new device, while another one needs what the old one gains",
      { a: "d e", z: "" },
      { a: "e f", c: "d", z: "< f" },
      ["c", "a", "c"],
    ],
    [
      "to a new device that needs a port which another device renames",
      { a: "d e", c: "f", z: "< f" },
      { a: "e", c: "web:f", z: "< f", b: "d < f" },
      ["b", "a", "b"],
    ],
    [
      "to a running device, while a new one needs what this one gains too",
      { a: "d e", b: "" },
      { a: "e", b: "d f", c: "< f" },
      ["b", "a", "b"],
    ],
  ];
  const TOGETHER: Edit[] = [
    ["two devices exchange theirs", { a: "d", b: "e" }, { a: "e", b: "d" }, ["b", "a", "b"]],
    ["a device renames the port", { a: "d e" }, { a: "store:d e" }, ["a", "a", "a"]],
    [
      "two devices rename the ports that one device uses",
      { a: "d", b: "e" },
      { a: "store:d", b: "queue:e" },
      ["a", "b", "a"],
    ],
    [
      "a running device takes it that needs what the old one gains",
      { a: "d e", b: "" },
      { a: "e f", b: "d < f" },
      ["b", "a", "b"],
    ],
  ];
  type Wires = [need: string, port: string][];
  /**
   * Who goes back with a device that crashes on probation after an edit, and who serves then the two
   * that use them, which run on.
   */
  type Crash = [
    label: string,
    before: Shapes,
    after: Shapes,
    crashed: string,
    back: string[],
    serving: string[],
    wires: [before: Wires, after: Wires],
  ];
  const MOVE: [Shapes, Shapes] = [
    { a: "d e", b: "" },
    { a: "e", b: "d" },
  ];
  const CRASHES: Crash[] = [
    [
      "a device that took a contract over goes back with the one that gave it before, which serves those that use it again",
      ...MOVE,
      "b",
      ["a", "b"],
      ["a", "a", "a"],
      [[], []],
    ],
    [
      "a device that took a contract over goes back with that one also where a device that the edit plugged uses it, which doesn't",
      { a: "d e", b: "" },
      { a: "e", b: "d", c: "< d" },
      "b",
      ["a", "b"],
      ["a", "a", "a"],
      [[], []],
    ],
    [
      "a device that gave a contract away goes back alone",
      ...MOVE,
      "a",
      ["a"],
      ["b", "a", "b"],
      [[], []],
    ],
    [
      "a device that renamed a port goes back alone, and those that use it turn with it",
      { a: "d", b: "e" },
      { a: "store:d", b: "e f" },
      "a",
      ["a"],
      ["a", "b", "a"],
      [[], []],
    ],
    [
      "each of two devices that exchanged their contracts, beside another provider of one, goes back with the other one, and each of their users finds the port that it had",
      { a: "d", b: "e", c: "d" },
      { a: "e", b: "d", c: "d" },
      "a",
      ["a", "b"],
      ["a", "b", "a"],
      [
        [
          ["x.d", "a.d"],
          ["y.d", "a.d"],
        ],
        [
          ["x.d", "b.d"],
          ["y.d", "b.d"],
        ],
      ],
    ],
  ];
  /** Applies an edit while both users call, and checks that no call fails, and that one reload does. */
  async function apply(
    kind: string,
    [, before, after, expected]: Readonly<[...Edit, ...unknown[]]>,
  ) {
    const { created, running, serving, started } = await startWith(kind, before);
    const manifest = rack("test", await edit(created, kind, after));
    const instances = await started();
    let calling = true;
    let calls = 0;
    const called = (async () => {
      for (; calling; calls++) await Promise.all([serving(), serving()]);
    })();
    await waitFor(() => calls > 0);
    const results = await running.reload(manifest);
    calling = false;
    await called;
    expect(results.filter((result) => result.error !== undefined)).toEqual([]);
    expect(await serving()).toEqual(expected);
    expect(running.status().filter((s) => s.state !== "online")).toEqual([]);
    expect(await running.reload(manifest)).toEqual([]);
    return { results, kept: Bun.deepEquals(await started(), instances) };
  }

  for (const kind of KINDS) {
    test.each(TURNS)(
      `a contract that moves %s takes one reload, and the devices that use it run on and go on calling, in a rack ${kind}`,
      async (...edit) => {
        const { results, kept } = await apply(kind, edit);
        expect(kept).toBe(true);
        expect(results.filter((result) => result.device in USERS)).toEqual([]);
      },
    );

    test.each(TOGETHER)(
      `when %s, one reload replaces the devices that use the contract together with those that provide it, with the firmware that they run, and no call fails, in a rack ${kind}`,
      async (...edit) => {
        const { results, kept } = await apply(kind, edit);
        expect(kept).toBe(false);
        const users = results.filter((result) => result.device in USERS);
        expect(users.map(({ device, mode }) => `${device} ${mode}`)).toEqual(["x cold", "y cold"]);
        expect(users.every(({ from, to }) => from === to)).toBe(true);
      },
    );

    test(`a contract whose new provider doesn't start stays where it is, and the next reload with a file that starts moves it, in a rack ${kind}`, async () => {
      const { created, running, serving } = await startWith(kind, { a: "d e" });
      const manifest = rack("test", await edit(created, kind, { a: "e", c: "d!" }));
      const results = await running.reload(manifest);
      expect(summary(results).slice(0, 2)).toEqual([
        ["c", "plug", "RACK_HOOK_FAILED"],
        ["a", "hot", "RACK_SWAP_REJECTED"],
      ]);
      expect(results[1]?.error?.message).toMatch(
        /^x\.d uses a\.d, which the new firmware does not provide; x has no new firmware to replace with it: .*(no device below U\d+ provides it|no device c)$/,
      );
      expect(running.history("a").length).toBe(1);
      expect(await serving()).toEqual(["a", "a", "a"]);
      await edit(created, kind, { a: "e", c: "d" });
      expect(summary(await running.reload(manifest)).slice(0, 2)).toEqual([
        ["c", "plug", null],
        ["a", "hot", null],
      ]);
      expect(await serving()).toEqual(["c", "a", "c"]);
    });

    test(`a device that gave its contract away and then doesn't start runs its old firmware on, while the devices that used it use the new provider, in a rack ${kind}`, async () => {
      const { created, running, serving } = await startWith(kind, { a: "d e" });
      const after = await edit(created, kind, { a: "e!", c: "d" });
      expect(summary(await running.reload(rack("test", after)))).toEqual([
        ["c", "plug", null],
        ["a", "hot", "RACK_HOOK_FAILED"],
      ]);
      expect(await serving()).toEqual(["c", "a", "c"]);
    });

    test.each([
      ["exchange their contracts", { a: "e", b: "d!" }],
      ["rename the ports that one device uses", { a: "store:d", b: "queue:e!" }],
    ] as [string, Shapes][])(
      `two devices that %s, one of which doesn't start, both serve as before, with the devices that use them, in a rack ${kind}`,
      async (_, shapes) => {
        const { created, running, serving } = await startWith(kind, { a: "d", b: "e" });
        const after = await edit(created, kind, shapes);
        expect(summary(await running.reload(rack("test", after)))).toEqual(
          ["a", "b", "x", "y"].map((name) => [name, "cold", "RACK_HOOK_FAILED"]),
        );
        expect(await serving()).toEqual(["a", "b", "a"]);
      },
    );

    // @doc docs/guides/updates.md#fallback
    // @doc docs/reference/reports.md#the-log
    // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
    test.each(CRASHES)(
      `after a reload, %s, in a rack ${kind}`,
      async (_, before, after, crashed, back, expected, [first, second]) => {
        const started = await startWith(kind, before, first, 60_000);
        const { created, running, rec, serving, state } = started;
        const manifest = rack("test", await edit(created, kind, after, second));
        const results = await running.reload(manifest);
        expect(results.filter(({ error }) => error !== undefined)).toEqual([]);
        const instances = await started.started();
        await running.injectFault(crashed, "crash");
        await wentBack(running, rec, crashed, back);
        expect(await serving()).toEqual(expected);
        expect(await started.started()).toEqual(instances);
        for (const { name } of running.status()) {
          expect([name, state(name)]).toEqual([name, name === crashed ? "degraded" : "online"]);
        }
        // The files are as they were, so a reload takes the edit again.
        expect((await running.reload(manifest)).filter(({ error }) => error)).toEqual([]);
        expect(await running.reload(manifest)).toEqual([]);
      },
    );

    // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
    test(`the devices that don't go back with one that crashes stay on probation, and go back when one of them crashes, in a rack ${kind}`, async () => {
      const started = await startWith(kind, MOVE[0], undefined, 60_000);
      const { created, running, rec, serving } = started;
      await running.reload(rack("test", await edit(created, kind, MOVE[1])));
      await running.injectFault("a", "crash");
      await wentBack(running, rec, "a", ["a"]);
      expect(await serving()).toEqual(["b", "a", "b"]);
      await running.injectFault("b", "crash");
      await waitFor(() => running.history("b")[0]?.cause === "fallback");
      await ended(running);
      expect(await serving()).toEqual(["a", "a", "a"]);
    });

    // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
    test.each<[string, string, string[], string[], string[]]>([
      ["with others", "b", ["a", "b", "x"], ["a", "c", "a"], ["a", "z", "a"]],
      ["alone", "x", ["x"], ["b", "c", "b"], ["b", "z", "b"]],
    ])(
      `a device that went back %s, and that uses the new port of one that stayed, has its old provider go back with that one too, beside another that it never used, in a rack ${kind}`,
      async (_, crashed, back, then, last) => {
        const wires = (d: string, e: string): Wires => [
          ["x.d", `${d}.d`],
          ["x.e", `${e}.e`],
          ["y.d", `${d}.d`],
        ];
        const before = { a: "d", b: "", c: "", z: "e", w: "e" };
        const started = await startWith(kind, before, wires("a", "z"), 60_000);
        const { created, running, rec, serving } = started;
        const shapes = { ...before, a: "", b: "d", c: "e", z: "" };
        const after = await edit(created, kind, shapes, wires("b", "c"));
        await created.write("devices/x.ts", plus(consumer("x", USERS.x), "height: 1"));
        const results = await running.reload(rack("test", after));
        expect(results.filter(({ error }) => error !== undefined)).toEqual([]);
        expect(await serving()).toEqual(["b", "c", "b"]);
        await running.injectFault(crashed, "crash");
        await wentBack(running, rec, crashed, back);
        expect(await serving()).toEqual(then);
        await running.injectFault("c", "crash");
        await waitFor(() => running.history("c")[0]?.cause === "fallback");
        await ended(running);
        expect(await serving()).toEqual(last);
      },
    );

    // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
    test(`a device goes back alone also after one of its probation has left, in a rack ${kind}`, async () => {
      const started = await startWith(kind, { a: "d", z: "e", b: "" }, undefined, 60_000);
      const { created, running, rec, serving } = started;
      const reload = async (shapes: Shapes) =>
        summary(await running.reload(rack("test", await edit(created, kind, shapes))));
      expect(await reload({ a: "", z: "e", b: "d" })).toEqual([
        ["b", "hot", null],
        ["a", "hot", null],
      ]);
      await rm(join(created.dir, "devices/a.ts"));
      await created.write("devices/x.ts", plus(consumer("x", USERS.x), "height: 1"));
      expect(await reload({ z: "e", b: "d" })).toEqual([
        ["x", "hot", null],
        ["a", "unplug", null],
      ]);
      await running.injectFault("x", "crash");
      await wentBack(running, rec, "x", ["x"]);
      expect(await serving()).toEqual(["b", "z", "b"]);
    });

    // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
    test(`a device that turned to a new provider, and has left, doesn't go back with that one, in a rack ${kind}`, async () => {
      const shapes: Shapes = { a: "d", z: "e", b: "" };
      const { created, running, rec } = await startWith(kind, shapes, undefined, 60_000);
      const edited = await edit(created, kind, { a: "", z: "e", b: "d" });
      await created.write("devices/y.ts", plus(consumer("y", USERS.y), "height: 1"));
      expect(summary(await running.reload(rack("test", edited)))).toEqual([
        ["b", "hot", null],
        ["y", "hot", null],
        ["a", "hot", null],
      ]);
      if (kind === "scanned") {
        await rm(join(created.dir, "devices/y.ts"));
        const roots = ["a", "z", "b", "x"];
        await running.reload(rack("test", { devices: ["./devices"], roots }));
      } else {
        await running.unplug("y");
      }
      expect(running.status().map(({ name }) => name)).not.toContain("y");
      await running.injectFault("b", "crash");
      await wentBack(running, rec, "b", ["a", "b"]);
      expect(whose(await running.call("x.poke", "inc", "d"))).toBe("a");
    });

    // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
    test(`a device that stays while others go back, and crashes meanwhile, goes back too, in a rack ${kind}`, async () => {
      const names = ["a", "b", "c", "x", "y"];
      const created = await app({
        "devices/a.ts": provider("a", "d e", STALLS),
        "devices/b.ts": provider("b", ""),
        "devices/c.ts": provider("c", ""),
        "devices/x.ts": consumer("x", USERS.x),
        "devices/y.ts": consumer("y", USERS.y),
      });
      const placed = names.map((name, i) => [i + 1, slot(`./devices/${name}.ts`)]);
      const { running } = await startRack(
        kind === "scanned"
          ? { devices: ["./devices"], roots: names }
          : { slots: Object.fromEntries(placed) },
        { baseDir: created.dir, plan: "update", probation: 60_000, faultInjection: true },
      );
      await created.write("devices/a.ts", provider("a", ""));
      await created.write("devices/b.ts", provider("b", "d"));
      await created.write("devices/c.ts", provider("c", "e", ENDS));
      const results = await running.reload();
      expect(results.filter(({ error }) => error !== undefined)).toEqual([]);
      const causes = (name: string) => running.history(name).map(({ cause }) => cause);
      const state = (name: string) => running.status().find((s) => s.name === name)?.state;

      await created.write("stall", "");
      await running.injectFault("b", "crash");
      await waitFor(() => state("a") === "swapping");
      await created.write("crash", "");
      await waitFor(() => state("c") !== "online");
      await rm(join(created.dir, "crash"));
      await rm(join(created.dir, "stall"));
      await waitFor(() => causes("a")[0] === "fallback" && causes("c")[0] === "fallback");
      await waitFor(() =>
        names.every((name) => ["online", "degraded"].includes(state(name) ?? "")),
      );
      for (const need of ["d", "e"]) {
        expect(await running.call("x.poke", "inc", need)).toBeLessThan(2e6);
      }
    });

    // Both end while the new version of `a` still starts, so each waits for its fallback.
    // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
    test.each<[string, Shapes, Shapes, Record<string, string>, string[], string[]]>([
      [
        "runs on, and finds both again at the device that gave them before",
        { a: "d e", b: "", c: "" },
        { a: "", b: "d", c: "e" },
        USERS.x,
        ["a", "b", "c"],
        ["a", "a", "a"],
      ],
      [
        "goes back once, to the device that gave both before",
        { a: "d e", b: "", c: "" },
        { a: "", b: "d", c: "e" },
        { d: "D", e: "E", again: "D" },
        ["a", "b", "c", "x"],
        ["a", "a", "a"],
      ],
      [
        "goes back once, to the devices that gave them before, one of which is one of these",
        { a: "d", b: "", c: "e" },
        { a: "", b: "d", c: "e f" },
        { d: "D", e: "E", f: "F" },
        ["a", "b", "c", "x"],
        ["a", "c", "a"],
      ],
    ])(
      `a device whose providers both crash on probation, and that calls them as it starts, %s, in a rack ${kind}`,
      async (_, before, after, needs, back, expected) => {
        const calling = (needs: Record<string, string>) =>
          Object.keys(needs)
            .map((need) => `await ctx.ports.${need}.inc(undefined);`)
            .join(" ");
        const first = { x: calling(USERS.x) };
        const started = await startWith(kind, before, undefined, 60_000, first);
        const { created, running, rec, serving, state } = started;
        const manifest = rack(
          "test",
          await edit(created, kind, after, undefined, { a: STALLS, b: ENDS, c: ENDS }),
        );
        await created.write("devices/x.ts", consumer("x", needs, calling(needs)));
        const firmware = (name: string) => running.status().find((s) => s.name === name)?.firmware;
        const old = { b: firmware("b"), c: firmware("c"), y: firmware("y") };
        await created.write("stall", "");
        const reload = running.reload(manifest);
        await waitFor(async () => firmware("b") !== old.b && firmware("c") !== old.c);
        // The replacement of `a` comes last, once `x` and `y` have turned.
        await waitFor(() => rec.logs.some(({ message }) => message === "y rewired"));
        await created.write("crash", "");
        await waitFor(() => ["b", "c"].every((name) => state(name) !== "online"));
        await rm(join(created.dir, "crash"));
        await rm(join(created.dir, "stall"));
        expect((await reload).filter(({ error }) => error !== undefined)).toEqual([]);
        const fallbacks = () => running.history().filter(({ cause }) => cause === "fallback");
        await waitFor(() => fallbacks().length >= back.length);
        await ended(running);
        const records = fallbacks().map(({ device, ok }) => [device, ok]);
        expect(records.sort()).toEqual(back.map((name) => [name, true]));
        expect(await serving()).toEqual(expected);
        expect([state("x"), state("y")]).toEqual(["online", "online"]);
      },
    );

    // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
    test.each<[string, "x" | "y", string[]]>([
      ["goes back alone", "x", ["b", "x"]],
      ["resets, since the update left it alone", "x", ["b"]],
      ["resets, and uses nothing else of that provider", "y", ["b"]],
    ])(
      `a device that %s, and whose new provider crashes as it starts, starts with the one that it had before, in a rack ${kind}`,
      async (_, user, updated) => {
        const wires = (provider: string): Wires => [
          ["x.d", user === "x" ? `${provider}.d` : "a.d"],
          ["y.d", user === "y" ? `${provider}.d` : "a.d"],
        ];
        // Once the app has a file `armed`, it has its provider crash as it starts, and calls it then.
        const calls = `if (existsSync(import.meta.dir + "/../armed")) {
      writeFileSync(import.meta.dir + "/../crash", "");
      await Bun.sleep(50);
    }
    await ctx.ports.d.inc(undefined);`;
        const before = { a: "d", b: "e" };
        const started = await startWith(kind, before, wires("a"), 60_000, { [user]: calls });
        const { created, running, rec, serving, state } = started;
        const after = await edit(created, kind, { a: "d", b: "e d" }, wires("b"), { b: ENDS });
        if (updated.includes("x")) {
          await created.write("devices/x.ts", consumer("x", { ...USERS.x, again: "E" }));
        }
        expect(summary(await running.reload(rack("test", after)))).toEqual(
          updated.map((name) => [name, "hot", null]),
        );
        expect(await serving()).toEqual(user === "x" ? ["b", "b", "a"] : ["a", "b", "b"]);
        await created.write("armed", "");
        await running.injectFault(user, "crash");
        await waitFor(() => running.history("b")[0]?.cause === "fallback");
        await waitFor(() => state(user) === (updated.includes(user) ? "degraded" : "online"));
        await ended(running);
        expect(state("b")).toBe("degraded");
        expect(await serving()).toEqual(["a", "b", "a"]);
        // `x` uses `b` for another need, so its next start waits for that one.
        const waits = rec.logs.flatMap(({ message: m }) => (m.includes(" waits for ") ? [m] : []));
        expect(waits).toEqual(user === "x" ? ["x waits for b before it starts again"] : []);
      },
    );

    // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
    test(`a fallback of two devices of which one doesn't start again leaves the devices that use them running, with the versions that crashed, in a rack ${kind}`, async () => {
      const first = { b: DOWN };
      const started = await startWith(kind, { a: "d", b: "e" }, undefined, 60_000, first);
      const { created, running, rec, serving, state } = started;
      const manifest = rack("test", await edit(created, kind, { a: "e", b: "d" }));
      expect((await running.reload(manifest)).filter(({ error }) => error)).toEqual([]);
      const instances = await started.started();
      await created.write("down", "");
      await running.injectFault("a", "crash");
      const failed = "the group did not fall back to its known-good firmware";
      await waitFor(() => rec.logs.some(({ message }) => message === failed));
      await waitFor(() =>
        ["a", "b"].every((name) => ["online", "degraded"].includes(`${state(name)}`)),
      );
      const fallbacks = running.history().filter(({ cause }) => cause === "fallback");
      expect(fallbacks.map(({ device, ok }) => [device, ok]).sort()).toEqual([
        ["a", false],
        ["b", false],
      ]);
      expect(await serving()).toEqual(["b", "a", "b"]);
      expect(await started.started()).toEqual(instances);
    });

    // @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#known-good-firmware-and-probation
    test(`new firmware whose fallback failed, and that crashes again, is known-good only after a whole probation since then, in a rack ${kind}`, async () => {
      const first = { b: DOWN };
      const started = await startWith(kind, { a: "d", b: "e" }, undefined, 2_000, first);
      const { created, running, rec } = started;
      const both = () =>
        ["a", "b"].map((name) => running.status().find((s) => s.name === name) as SlotStatus);
      const good = both().map(({ firmware }) => firmware);
      const after = await edit(created, kind, { a: "e", b: "d" });
      const results = await running.reload(rack("test", after));
      expect(results.filter(({ error }) => error !== undefined)).toEqual([]);
      const [updated] = both().map(({ firmware }) => firmware);
      /** Crashes `a`, and returns until when it is on probation once it runs again. */
      const crash = async () => {
        const crashes = () =>
          rec.events.filter((event) => event.type === "fault" && event.device === "a").length;
        const before = crashes();
        await running.injectFault("a", "crash");
        await waitFor(() => crashes() > before && both()[0]?.probationUntil !== undefined);
        await ended(running);
        return both()[0]?.probationUntil ?? 0;
      };
      await created.write("down", "");
      const until = await crash();
      expect(both().map(({ knownGood }) => knownGood)).toEqual(good);
      const last = await crash();
      expect(last).toBeGreaterThan(until);
      await waitFor(() => both()[0]?.knownGood === updated);
      expect(Date.now()).toBeGreaterThanOrEqual(last);
      const now = both();
      expect(now.map(({ knownGood }) => knownGood)).toEqual(now.map(({ firmware }) => firmware));
      expect(now.map(({ probationUntil }) => probationUntil)).toEqual([undefined, undefined]);
    }, 15_000);

    // `b` uses a port that only the new version of `c` gives, which stays on probation with them.
    // @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#passive-fallback
    // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
    test.each<[string, string, string[]]>([
      ["but go back with a third device that crashes", "c", ["a", "b", "c"]],
      ["but do after the next update of one of them", "a", ["a", "b"]],
    ])(
      `devices whose fallback failed fall back no second time when the other one crashes, %s, in a rack ${kind}`,
      async (_, crashed, back) => {
        const shapes = { a: "d", c: "", b: "e" };
        const started = await startWith(kind, shapes, undefined, 60_000, { b: DOWN });
        const { created, running, serving, state } = started;
        const after = await edit(created, kind, { a: "e", c: "f", b: "d < f" });
        const results = await running.reload(rack("test", after));
        expect(results.filter(({ error }) => error !== undefined)).toEqual([]);
        const fallbacks = () =>
          running
            .history()
            .filter(({ cause }) => cause === "fallback")
            .map(({ device, ok }) => `${device} ${ok}`)
            .sort();
        const both = () => ["a", "b"].map((name) => state(name));
        await created.write("down", "");
        await running.injectFault("a", "crash");
        await waitFor(() => fallbacks().length > 0 && both().every((now) => now !== "resetting"));
        await running.injectFault("b", "crash");
        await waitFor(() => state("b") === "resetting");
        await waitFor(() => both().every((now) => ["online", "degraded"].includes(`${now}`)));
        await ended(running);
        const failed = ["a false", "b false"];
        expect(fallbacks()).toEqual(failed);
        expect(await serving()).toEqual(["b", "a", "b"]);

        await rm(join(created.dir, "down"));
        if (crashed === "a") {
          await created.write("devices/a.ts", provider("a", "e", ENDS));
          await running.swap("a");
        }
        await running.injectFault(crashed, "crash");
        await waitFor(() => fallbacks().length >= failed.length + back.length);
        await ended(running);
        expect(fallbacks()).toEqual([...failed, ...back.map((name) => `${name} true`)].sort());
        expect(await serving()).toEqual(["a", "b", "a"]);
      },
    );

    // @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#passive-fallback
    test(`two devices that crash at once, and of which one can't go back, fall back once, in a rack ${kind}`, async () => {
      const first = { b: DOWN, y: STALLS };
      const started = await startWith(kind, { a: "d", b: "e" }, undefined, 60_000, first);
      const { created, running, serving, state } = started;
      const ends = { a: ENDS, b: ENDS };
      const after = await edit(created, kind, { a: "e", b: "d" }, undefined, ends);
      const results = await running.reload(rack("test", after));
      expect(results.filter(({ error }) => error !== undefined)).toEqual([]);
      const states = () => ["a", "b"].map((name) => state(name));
      // Both fallbacks wait for the restart of `y`.
      await created.write("stall", "");
      const restart = running.restart("y");
      await created.write("crash", "");
      await waitFor(() => states().every((now) => now === "resetting"));
      await created.write("down", "");
      await rm(join(created.dir, "crash"));
      await rm(join(created.dir, "stall"));
      await restart;
      const fallbacks = () => running.history().filter(({ cause }) => cause === "fallback");
      // Until its own turn to reset comes, the second one is `faulted`.
      const runs = (now: string | undefined) => now === "online" || now === "degraded";
      await waitFor(() => fallbacks().length > 0 && states().every(runs));
      await ended(running);
      const records = fallbacks().map(({ device, ok }) => [device, ok]);
      expect(records.sort()).toEqual(["a", "b"].map((name) => [name, false]));
      expect(await serving()).toEqual(["b", "a", "b"]);
    });

    // @decision .agents/decisions/261117_185131-ending-instances.md#ending-an-instance
    test.each([
      ["runs once after", ""],
      ["and can't start then is down for its users too", DOWN],
    ])(
      `a device that a restart brings back before it goes back alone %s, in a rack ${kind}`,
      async (_, down) => {
        const runs = `${BEATS}\n    ${ENDS}`;
        const first = { a: `${down}\n    ${runs}`, y: STALLS };
        const started = await startWith(kind, MOVE[0], undefined, 60_000, first);
        const { created, running, rec, serving, state } = started;
        const after = await edit(created, kind, MOVE[1], undefined, { a: runs });
        const ending = 'while (existsSync(import.meta.dir + "/../ending")) await Bun.sleep(5);';
        await created.write(
          "devices/a.ts",
          plus(provider("a", "e", runs), `async deactivate() {\n    ${ending}\n  }`),
        );
        const results = await running.reload(rack("test", after));
        expect(results.filter(({ error }) => error !== undefined)).toEqual([]);
        // The restart of `a` waits for the one of `y`, and the fallback for both.
        await created.write("stall", "");
        const restarts = [running.restart("y"), running.restart("a")];
        await created.write("crash", "");
        await waitFor(() => state("a") === "resetting");
        await created.write("down", "");
        await created.write("ending", "");
        await rm(join(created.dir, "crash"));
        await rm(join(created.dir, "stall"));
        await Promise.all(restarts);
        await waitFor(() => state("a") === "resetting");
        await rm(join(created.dir, "ending"));
        if (down === "") {
          await wentBack(running, rec, "a", ["a"]);
          expect(await serving()).toEqual(["b", "a", "b"]);
        } else {
          await waitFor(() => state("a") === "faulted");
          expect(await codeOf(running.call("x.poke", "inc", "e"))).toBe("RACK_LINK_DOWN");
        }
        const beats = async () =>
          (await readdir(created.dir)).filter((name) => name.startsWith("beats-"));
        await Promise.all((await beats()).map((name) => rm(join(created.dir, name))));
        await Bun.sleep(100);
        expect((await beats()).length).toBe(down === "" ? 1 : 0);
      },
    );

    // @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#passive-fallback
    test.each<[string, "a" | "b", string[], string[]]>([
      ["alone", "a", ["a"], ["b", "a", "b"]],
      ["with another", "b", ["a", "b"], ["a", "a", "a"]],
    ])(
      `a device that goes back %s keeps its known-good firmware when its probation would end while an instance of it that a restart brought back ends, in a rack ${kind}`,
      async (_, crashed, back, expected) => {
        const started = await startWith(kind, MOVE[0], undefined, 1_000, { y: STALLS });
        const { created, running, rec, serving, state } = started;
        const good = () => running.status().map(({ name, knownGood }) => [name, knownGood]);
        const before = good();
        const after = await edit(created, kind, MOVE[1]);
        const ending = 'while (existsSync(import.meta.dir + "/../ending")) await Bun.sleep(5);';
        await created.write(
          `devices/${crashed}.ts`,
          plus(
            provider(crashed, MOVE[1][crashed] as string, ENDS),
            `async deactivate() {\n    ${ending}\n  }`,
          ),
        );
        const results = await running.reload(rack("test", after));
        expect(results.filter(({ error }) => error !== undefined)).toEqual([]);
        await created.write("stall", "");
        const restarts = [running.restart("y"), running.restart(crashed)];
        await created.write("crash", "");
        await waitFor(() => state(crashed) === "resetting");
        await created.write("ending", "");
        await rm(join(created.dir, "crash"));
        await rm(join(created.dir, "stall"));
        await Promise.all(restarts);
        // The restart started the probation again.
        await Bun.sleep(1_100);
        await rm(join(created.dir, "ending"));
        await wentBack(running, rec, crashed, back);
        expect(await serving()).toEqual(expected);
        expect(good()).toEqual(before);
      },
    );

    // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
    test.each<[string, Shapes, Shapes, string[], string[]]>([
      [
        "the old instance of its earlier provider still ends",
        { a: "d e", z: "d" },
        { a: "e", z: "d" },
        ["a", "x"],
        ["a", "a", "z"],
      ],
      [
        "a device still starts that a group replaces with its earlier provider",
        { a: "d e" },
        { a: "store:d e" },
        ["a", "x"],
        ["a", "a", "a"],
      ],
    ])(
      `a device that crashes on probation while %s goes back with that provider, in a rack ${kind}`,
      async (_, before, after, back, expected) => {
        const alone = "z" in before;
        const wires: Wires = alone ? [["y.d", "z.d"]] : [];
        const started = await startWith(kind, before, [["x.d", "a.d"], ...wires], 60_000, {
          y: STALLS,
        });
        const { created, running, rec, serving, state } = started;
        if (alone) {
          // This version doesn't end while the app has the file `stall`.
          const ends = `async powerOff() {\n    ${STALLS}\n  }`;
          await created.write("devices/a.ts", plus(provider("a", before.a as string), ends));
          await running.swap("a");
        }
        const manifest = rack("test", await edit(created, kind, after, wires));
        await created.write("devices/x.ts", consumer("x", { e: "E" }, ENDS));
        const firmware = () => running.status().find(({ name }) => name === "a")?.firmware;
        const old = firmware();
        await created.write("stall", "");
        const reload = running.reload(manifest);
        await waitFor(() => ![old, null].includes(firmware() ?? null));
        await created.write("crash", "");
        await waitFor(() => state("x") !== "online");
        await rm(join(created.dir, "stall"));
        expect((await reload).filter(({ error }) => error !== undefined)).toEqual([]);
        await wentBack(running, rec, "x", back);
        expect(await serving()).toEqual(expected);
      },
    );

    // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
    test(`devices that turned to one provider after another go back to the one before the last, beside another that they never used, in a rack ${kind}`, async () => {
      const wires = (provider: string): Wires =>
        ["x", "y"].map((user) => [`${user}.d`, `${provider}.d`]);
      const before = { a: "d e", c: "", z: "d" };
      const started = await startWith(kind, before, wires("a"), 60_000);
      const { created, running, rec, serving } = started;
      const move = async (to: string, shapes: Shapes) => {
        const after = await edit(created, kind, shapes, wires(to));
        const results = await running.reload(rack("test", after));
        expect(results.filter(({ error }) => error !== undefined)).toEqual([]);
        expect(await serving()).toEqual([to, "a", to]);
      };
      // A new device is on no probation, so neither are those that turn to it.
      await move("b", { a: "e", c: "", z: "d", b: "d" });
      await move("c", { a: "e", c: "d", z: "d", b: "" });
      await running.injectFault("c", "crash");
      await wentBack(running, rec, "c", ["b", "c"]);
      expect(await serving()).toEqual(["b", "a", "b"]);
    });

    // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
    test(`devices whose fallback outlasts their probation go back to the provider that they had since then when the next one crashes too, in a rack ${kind}`, async () => {
      const wires = (provider: string): Wires =>
        ["x", "y"].map((user) => [`${user}.d`, `${provider}.d`]);
      const before = { a: "d", c: "d", z: "e", b: "" };
      const started = await startWith(kind, before, wires("a"), 3_000, { b: STALLS });
      const { created, running, rec, serving } = started;
      const move = async (shapes: Shapes) => {
        const after = await edit(created, kind, shapes, wires("b"));
        await created.write("devices/x.ts", plus(consumer("x", USERS.x), "height: 1"));
        const results = await running.reload(rack("test", after));
        expect(results.filter(({ error }) => error !== undefined)).toEqual([]);
        expect(await serving()).toEqual(["b", "z", "b"]);
      };
      // Without `a`, they go back to `c`, which they never used before.
      await move({ c: "d", z: "e", b: "d" });
      await created.write("stall", "");
      await running.injectFault("b", "crash");
      await Bun.sleep(3_100);
      await rm(join(created.dir, "stall"));
      await wentBack(running, rec, "b", ["b", "x"]);
      expect(await serving()).toEqual(["c", "z", "c"]);
      await move({ c: "", z: "e", b: "d" });
      await running.injectFault("b", "crash");
      const fallbacks = () => running.history().filter(({ cause }) => cause === "fallback");
      await waitFor(() => fallbacks().length === 5);
      const last = fallbacks().slice(0, 3);
      expect(last.map(({ device }) => device).sort()).toEqual(["b", "c", "x"]);
      await ended(running);
      expect(await serving()).toEqual(["c", "z", "c"]);
    }, 15_000);

    // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
    test(`a device that crashes while the rest of its group still starts has the provider that it had come back later, in a rack ${kind}`, async () => {
      const first = { x: ENDS, y: STALLS };
      const started = await startWith(kind, { a: "d", c: "e" }, undefined, 60_000, first);
      const { created, running, rec, serving, state } = started;
      const after = rack("test", await edit(created, kind, { a: "e", c: "d" }));
      await created.write("stall", "");
      const reload = running.reload(after);
      await waitFor(() => state("x") === "online" && state("y") === "swapping");
      await created.write("crash", "");
      await waitFor(() => running.status().find(({ name }) => name === "x")?.firmware === null);
      await rm(join(created.dir, "crash"));
      await rm(join(created.dir, "stall"));
      expect(summary(await reload)).toEqual(
        ["a", "c", "x", "y"].map((name) => [name, "cold", null]),
      );
      await waitFor(() => running.status().every(({ firmware }) => firmware !== null));
      expect(await serving()).toEqual(["c", "a", "c"]);
      await running.injectFault("a", "crash");
      await wentBack(running, rec, "a", ["a", "c"]);
      expect(await serving()).toEqual(["a", "c", "a"]);
    });

    // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
    test(`a device whose next version uses a port that its provider gained on probation goes back with that one, in a rack ${kind}`, async () => {
      const started = await startWith(kind, { a: "d e" }, undefined, 60_000);
      const { created, running, rec, serving } = started;
      const after = rack("test", await edit(created, kind, { a: "d e f" }));
      expect(summary(await running.reload(after))).toEqual([["a", "hot", null]]);
      await created.write("devices/x.ts", consumer("x", { ...USERS.x, f: "F" }));
      expect(summary(await running.reload(after))).toEqual([["x", "hot", null]]);
      expect(await running.call("x.poke", "inc", "f")).toBeNumber();
      await running.injectFault("a", "crash");
      await wentBack(running, rec, "a", ["a", "x"]);
      expect(await serving()).toEqual(["a", "a", "a"]);
    });

    // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
    test(`a device whose next version needs its contract no more goes back alone to the provider that it turned to last, in a rack ${kind}`, async () => {
      const started = await startWith(kind, { a: "d e", b: "" }, undefined, 60_000);
      const { created, running, rec, serving } = started;
      const after = rack("test", await edit(created, kind, { a: "e", b: "d" }));
      expect(summary(await running.reload(after))).toEqual([
        ["b", "hot", null],
        ["a", "hot", null],
      ]);
      await created.write("devices/x.ts", consumer("x", { e: "E" }));
      expect(summary(await running.reload(after))).toEqual([["x", "hot", null]]);
      await running.injectFault("x", "crash");
      await wentBack(running, rec, "x", ["x"]);
      expect(await serving()).toEqual(["b", "a", "b"]);
    });

    // @doc docs/guides/updates.md#fallback
    // @decision .agents/decisions/261223_010700-where-devices-sit.md#wires
    test(`a device that goes back takes the provider that the manifest names before the one that it uses, once that one gives the contract, in a rack ${kind}`, async () => {
      const wires = (d: string): Wires => ["x.d", "y.d"].map((need) => [need, `${d}.d`]);
      const before = { a: "d e", c: "" };
      const started = await startWith(kind, before, wires("a"), 60_000);
      const { created, running, rec, serving } = started;
      const after = await edit(created, kind, { ...before, c: "d!" }, wires("c"));
      expect(summary(await running.reload(rack("test", after)))).toEqual([
        ["c", "hot", "RACK_HOOK_FAILED"],
        ["x", "hot", "RACK_MANIFEST"],
        ["y", "hot", "RACK_MANIFEST"],
      ]);
      await created.write("devices/x.ts", plus(consumer("x", USERS.x), "height: 1"));
      await running.swap("x");
      await created.write("devices/c.ts", provider("c", "d"));
      await running.swap("c");
      expect(await serving()).toEqual(["a", "a", "a"]);
      await running.injectFault("x", "crash");
      await wentBack(running, rec, "x", ["x"]);
      expect(await serving()).toEqual(["c", "a", "a"]);
    });

    // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
    test(`a device that goes back with the one that crashed uses what that one gives then, and takes its old provider not along, in a rack ${kind}`, async () => {
      const wires = (d: string): Wires => ["x.d", "y.d"].map((need) => [need, `${d}.d`]);
      const started = await startWith(kind, { a: "d", b: "d e" }, wires("b"), 60_000);
      const { created, running, rec, serving } = started;
      const after = await edit(created, kind, { a: "d f", b: "e" }, wires("a"));
      await created.write("devices/x.ts", consumer("x", { ...USERS.x, f: "F" }));
      const results = await running.reload(rack("test", after));
      expect(results.filter(({ error }) => error !== undefined)).toEqual([]);
      await running.injectFault("a", "crash");
      await wentBack(running, rec, "a", ["a", "x"]);
      expect(await serving()).toEqual(["a", "b", "a"]);
    });

    // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
    test(`a device that goes back turns to another port of its new provider, which runs on, with its new configuration, where its firmware is the one that it had, in a rack ${kind}`, async () => {
      const wires = (d: string): Wires => [
        ["x.d", d],
        ["y.d", "z.d"],
      ];
      const before = { a: "d", b: "", c: "e", z: "d f < e" };
      const started = await startWith(kind, before, wires("a.d"), 60_000);
      const { created, running, rec, serving } = started;
      // The provider `z` shares the probation, since its need turns from `c` to `b`.
      const after = await edit(created, kind, { b: "e", c: "", z: "d f < e" }, [["y.d", "z.d"]]);
      const configured: RackSpec =
        after.slots === undefined
          ? { ...after, config: { z: 2 } }
          : { ...after, slots: { ...after.slots, 3: slot("./devices/z.ts", { config: 2 }) } };
      await rm(join(created.dir, "devices/a.ts"));
      await created.write("devices/x.ts", consumer("x", { ...USERS.x, d: "F" }));
      expect(summary(await running.reload(rack("test", configured)))).toEqual([
        ["b", "hot", null],
        ["z", "hot", null],
        ["x", "hot", null],
        ["c", "hot", null],
        ["a", "unplug", null],
      ]);
      await running.injectFault("x", "crash");
      await wentBack(running, rec, "x", ["x"]);
      expect(await serving()).toEqual(["z", "b", "z"]);
    });

    test(`a device whose own new version crashes goes back alone after a reload in which its provider changed, and that one serves it on, in a rack ${kind}`, async () => {
      const started = await startWith(kind, { a: "d e", b: "" }, undefined, 60_000);
      const { created, running, rec, serving } = started;
      const after = await edit(created, kind, { b: "d e" });
      await rm(join(created.dir, "devices/a.ts"));
      await created.write("devices/x.ts", plus(consumer("x", USERS.x), "height: 1"));
      expect(summary(await running.reload(rack("test", after)))).toEqual([
        ["b", "hot", null],
        ["x", "hot", null],
        ["a", "unplug", null],
      ]);
      await running.injectFault("x", "crash");
      await wentBack(running, rec, "x", ["x"]);
      expect(await serving()).toEqual(["b", "b", "b"]);
    });
  }

  describe("a contract that one edit changes and moves, with the device that uses it", () => {
    /**
     * Starts a rack in which `x` uses `a`, and edits its files so that it uses `c`, which sits below
     * `b` also where the rack plans the slots.
     */
    async function edited(kind: string, next = consumer("x", { it: "E" })) {
      const names = ["a", "c", "b", "x"];
      const created = await app({
        "devices/a.ts": provider("a", "d"),
        "devices/c.ts": plus(provider("c", "", STALLS), "priority: 1"),
        "devices/b.ts": provider("b", ""),
        "devices/x.ts": consumer("x", { it: "D" }),
      });
      const placed = names.map((name, i) => [i + 1, slot(`./devices/${name}.ts`)]);
      const { running, rec } = await startRack(
        kind === "scanned"
          ? { devices: ["./devices"], roots: names }
          : { slots: Object.fromEntries(placed) },
        { baseDir: created.dir, plan: "update", faultInjection: true },
      );
      /** The device that counts for `x`. */
      const serves = async () => whose(await running.call("x.poke", "inc", "it"));
      /** Reloads, and crashes `c` while the new version that writes `starting` waits for `go`. */
      const reloadWithCrash = async () => {
        const reload = running.reload();
        await waitFor(() => Bun.file(join(created.dir, "starting")).exists());
        // An injected crash would wait for the end of the reload.
        await created.write("crash", "");
        await waitFor(
          () => running.status().find(({ name }) => name === "c")?.state === "resetting",
        );
        await rm(join(created.dir, "crash"));
        await created.write("go", "");
        return summary(await reload);
      };
      expect(await serves()).toBe("a");
      await created.write("devices/a.ts", provider("a", ""));
      await created.write("devices/c.ts", plus(provider("c", "e", ENDS), "priority: 1"));
      await created.write("devices/x.ts", next);
      return { created, running, rec, serves, reloadWithCrash };
    }
    /** Each is replaced on its own. */
    const RESULTS = [
      ["c", "hot", null],
      ["x", "hot", null],
      ["a", "hot", null],
    ];

    // @doc docs/guides/updates.md#fallback
    // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
    test.each(
      KINDS.flatMap((kind) =>
        (
          [
            [
              "the device that uses it takes back the one that gave it before",
              "x",
              ["a", "x"],
              "a",
            ],
            ["the one that gave it before takes back no other", "a", ["a"], "c"],
            ["its new provider takes back all of them", "c", ["a", "c", "x"], "a"],
          ] as const
        ).map((crash) => [kind, ...crash] as const),
      ),
    )(
      "in a rack %s, a crash on probation of %s, so that each finds what it needs",
      async (kind, _, crashed, back, provider) => {
        const { running, rec, serves } = await edited(kind);
        expect(summary(await running.reload())).toEqual(RESULTS);
        expect(await serves()).toBe("c");
        await running.injectFault(crashed, "crash");
        await wentBack(running, rec, crashed, [...back]);
        expect(await serves()).toBe(provider);
      },
    );

    // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
    test.each(
      KINDS.flatMap((kind) => [
        [kind, "starts", "x"] as const,
        [kind, "has yet to come to", "b"] as const,
      ]),
    )(
      "in a rack %s, a new provider that crashes while the reload %s the device that is to use it goes back alone, and that device keeps its old provider, also while the new one's earlier firmware still starts",
      async (kind, _, starting) => {
        const next = consumer("x", { it: "E" }, starting === "x" ? STARTS : undefined);
        const { created, running, rec, serves, reloadWithCrash } = await edited(kind, next);
        if (starting === "b") await created.write("devices/b.ts", provider("b", "", STARTS));
        await created.write("stall", "");
        expect(await reloadWithCrash()).toEqual([
          ["c", "hot", null],
          ...(starting === "x"
            ? [
                ["x", "hot", "RACK_SWAP_REJECTED"],
                ["a", "hot", "RACK_SWAP_REJECTED"],
              ]
            : [
                ["b", "hot", null],
                ["a", "cold", "RACK_MANIFEST"],
                ["x", "cold", "RACK_MANIFEST"],
              ]),
        ]);
        await rm(join(created.dir, "stall"));
        await wentBack(running, rec, "c", ["c"]);
        expect(await serves()).toBe("a");
        expect(summary(await running.reload())).toEqual(RESULTS);
        expect(await serves()).toBe("c");
      },
    );
  });

  describe("a device that falls back alone while a reload brings the new provider of its contract", () => {
    /** `x`, which uses `d`, and whose file waits as it loads while the app has a file `loading`. */
    const user = (first?: string) =>
      `${consumer("x", { it: "D" }, first)}
while (existsSync(import.meta.dir + "/../loading")) await Bun.sleep(5);
`;
    type Files = Record<string, string>;

    /**
     * Starts a rack in which `c` serves `x`, and updates `x`. Then an edit has `a`, which starts once
     * the app has a file `go`, take the contract over, and takes back the update of `x`, which
     * crashes before `a` serves, and is back after that, while the edit's other new version waits.
     *
     * @param updated What the update of `x` updates too, such as `c`, so that it crashes with `x`.
     */
    async function edited(kind: string, before: Files, after: Files, updated: Files = {}) {
      const names = [...Object.keys(before), "x"];
      const write = async (files: Files) => {
        for (const [name, text] of Object.entries(files)) {
          await created.write(`devices/${name}.ts`, text);
        }
      };
      const mounted = (provider: string): RackSpec =>
        kind === "scanned"
          ? { devices: ["./devices"], roots: names }
          : {
              slots: Object.fromEntries(
                names.map((name, i) => [i + 1, slot(`./devices/${name}.ts`)]),
              ),
              patch: [["x.it", `${provider}.d`]],
            };
      const created = await app({});
      await write({ ...before, x: user() });
      const { running } = await startRack(mounted("c"), {
        baseDir: created.dir,
        plan: "update",
        faultInjection: true,
      });
      await write({ ...updated, x: user(ENDS) });
      expect(summary(await running.reload()).sort()).toEqual(
        [...Object.keys(updated), "x"].sort().map((name) => [name, "hot", null]),
      );

      const status = (name: string) => running.status().find((s) => s.name === name);
      const serves = async () => whose(await running.call("x.poke", "inc", "it"));
      const old = status("a")?.firmware ?? null;
      await write({ ...after, x: user() });
      await created.write("stall", "");
      const reload = running.reload(rack("test", mounted("a")));
      await waitFor(() => Bun.file(join(created.dir, "starting")).exists());
      await created.write("loading", "");
      await created.write("crash", "");
      await waitFor(() => status("x")?.state === "resetting");
      await created.write("go", "");
      await waitFor(() => ![old, null].includes(status("a")?.firmware ?? null));
      await rm(join(created.dir, "loading"));
      await waitFor(() => running.history("x")[0]?.cause === "fallback");
      const meanwhile = await serves().catch((error) => (error as { code: string }).code);
      await rm(join(created.dir, "stall"));
      const results = summary(await reload);
      expect(meanwhile).toBe("c" in updated ? "RACK_LINK_DOWN" : "c");
      return { running, serves, results };
    }

    // @doc docs/guides/updates.md#fallback
    // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
    test.each(KINDS)(
      "in a rack %s, it keeps its old one until the reload turns it, and takes that one back as the new one crashes",
      async (kind) => {
        const { running, serves, results } = await edited(
          kind,
          { a: provider("a", ""), b: provider("b", ""), c: provider("c", "d") },
          { a: provider("a", "d", STARTS), b: provider("b", "", STALLS), c: provider("c", "") },
        );
        expect(results).toEqual(["a", "b", "c"].map((name) => [name, "hot", null]));
        expect(await serves()).toBe("a");
        await running.injectFault("a", "crash");
        const back = () => running.history().filter(({ cause }) => cause === "fallback");
        await waitFor(() => back().length === 3);
        await ended(running);
        expect(back().map(({ device }) => device)).toEqual(["c", "a", "x"]);
        expect(await serves()).toBe("c");
      },
    );

    // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
    test.each(KINDS)(
      "in a rack %s, it keeps its old one until the reload turns it, also while that is down, which crashed with it",
      async (kind) => {
        const { running, serves, results } = await edited(
          kind,
          {
            a: provider("a", ""),
            b: provider("b", ""),
            c: provider("c", "d"),
            y: consumer("y", {}),
          },
          { a: provider("a", "d", STARTS), b: provider("b", "", STALLS), c: provider("c", "e") },
          { c: provider("c", "d e", ENDS), y: consumer("y", { it: "E" }) },
        );
        expect(results).toEqual(["a", "b", "c"].map((name) => [name, "hot", null]));
        expect(await serves()).toBe("a");
        await running.injectFault("a", "crash");
        await waitFor(() => running.history("a")[0]?.cause === "fallback");
        await ended(running);
        expect(await serves()).toBe("c");
      },
    );

    // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
    test.each(KINDS)(
      "in a rack %s, it keeps its old one where another device of the new one's group doesn't start",
      async (kind) => {
        const { serves, results } = await edited(
          kind,
          { a: provider("a", "e"), c: provider("c", "d"), y: consumer("y", { it: "E" }) },
          {
            a: provider("a", "d f", STARTS),
            c: provider("c", ""),
            y: consumer("y", { it: "F" }, `${STALLS}\n    throw new Error("y doesn't start");`),
          },
        );
        expect(results).toEqual([
          ["a", "cold", "RACK_HOOK_FAILED"],
          ["y", "cold", "RACK_HOOK_FAILED"],
          ["c", "hot", "RACK_SWAP_REJECTED"],
          ["x", "hot", "RACK_MANIFEST"],
        ]);
        expect(await serves()).toBe("c");
      },
    );
  });

  /**
   * What the devices below `x` provide, and what `x` needs of which of them; and, once `x` crashes,
   * who goes back, `x` included, and who serves it then.
   */
  type Step = [Shapes, need: [string, by: string] | null, back?: string[], serves?: string];
  const TAKEN_OVER: Step[] = [
    [{ a: "d" }, ["D", "a"]],
    [{ a: "", c: "d" }, ["D", "c"], ["x"], "c"],
  ];
  const TWO: Step = [{ a: "d", b: "d" }, ["D", "a"]];

  // @doc docs/guides/updates.md#fallback
  // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
  test.each(
    KINDS.flatMap((kind) =>
      (
        [
          [
            "the provider that it had last, where the one from before the first of two updates has left",
            [...TAKEN_OVER, [{ c: "e" }, ["E", "c"], ["c", "x"], "c"]],
          ],
          [
            "the provider that it had last, and not the one from before the first of two updates",
            [...TAKEN_OVER, [{ a: "", c: "e" }, ["E", "c"], ["c", "x"], "c"]],
          ],
          [
            "the provider that it had last, from versions of both that have the contract no more",
            [...TAKEN_OVER, [{ c: "" }, null, ["c", "x"], "c"]],
          ],
          [
            "its new provider, which gave the contract before, where its old one has left",
            [TWO, [{ b: "e" }, ["E", "b"], ["b", "x"], "b"]],
          ],
          [
            "its old provider, and not the new one, which gave the contract before too",
            [TWO, [{ a: "", b: "e" }, ["E", "b"], ["a", "x"], "a"]],
          ],
        ] as [string, Step[]][]
      ).map(([label, steps]) => [kind, label, steps] as const),
    ),
  )(
    "in a rack %s, a device that crashes on probation takes back %s",
    async (kind, _, [first, ...edits]) => {
      const created = await app({});
      let version = 0;
      const write = async ([gives, it]: Step): Promise<RackSpec> => {
        for (const name of Object.keys(FROM) as (keyof typeof FROM)[]) {
          const file = `devices/${name}.ts`;
          const shape = gives[name];
          if (shape === undefined) await rm(join(created.dir, file), { force: true });
          else await created.write(file, provider(name, shape));
        }
        const needs: Record<string, string> = it === null ? {} : { it: it[0] };
        await created.write("devices/x.ts", consumer("x", needs, `console.assert(${++version});`));
        const names = [...Object.keys(gives), "x"];
        // Only where more than one device gives the contract does the manifest say which.
        const port = it?.[0].toLowerCase();
        const several = Object.values(gives).filter((shape) => shape === port).length > 1;
        const wires: Wires = it !== null && several ? [["x.it", it[1]]] : [];
        if (kind === "scanned") {
          return { devices: ["./devices"], roots: names, use: Object.fromEntries(wires) };
        }
        const slots = names.map((name, i) => [i + 1, slot(`./devices/${name}.ts`)]);
        const patch = wires.map(([need, by]): Wires[number] => [need, `${by}.${port}`]);
        return { slots: Object.fromEntries(slots), patch };
      };
      const { running } = await startRack(await write(first as Step), {
        baseDir: created.dir,
        plan: "update",
        probation: 60_000,
        faultInjection: true,
      });
      const serves = async () => whose(await running.call("x.poke", "inc", "it"));
      expect(await serves()).toBe("a");
      const fallbacks = () => running.history().filter(({ cause }) => cause === "fallback");
      for (const step of edits) {
        const [, , back = [], by] = step;
        const before = fallbacks().length;
        const results = await running.reload(rack("test", await write(step)));
        expect(results.filter(({ error }) => error !== undefined)).toEqual([]);
        await running.injectFault("x", "crash");
        await waitFor(() => fallbacks().length >= before + back.length);
        const records = fallbacks();
        const devices = records.slice(0, records.length - before).map(({ device }) => device);
        expect(devices.sort()).toEqual(back);
        expect(await serves()).toBe(by);
      }
    },
  );

  // @doc docs/guides/updates.md#rollback
  test("in a rack placed by hand, rollback() of a device that exchanged its contract with another takes back both, and the devices that use them", async () => {
    const kind = "placed by hand";
    const { created, running, serving } = await startWith(kind, { a: "d", b: "e" });
    await running.reload(rack("test", await edit(created, kind, { a: "e", b: "d" })));
    expect(await serving()).toEqual(["b", "a", "b"]);
    expect(summary(await running.rollback("a"))).toEqual(
      ["a", "b", "x", "y"].map((name) => [name, "cold", null]),
    );
    expect(await serving()).toEqual(["a", "b", "a"]);
  });

  // @doc docs/guides/updates.md#rollback
  test("a rollback after a moved contract fails where devices would have to turn, and every device runs on, until the files are put back", async () => {
    const undone = async (kind: string, before: Shapes, after: Shapes, device: string) => {
      const { created, running, serving } = await startWith(kind, before);
      await running.reload(rack("test", await edit(created, kind, after)));
      const moved = await serving();
      const code = await codeOf(running.rollback(device));
      expect(await serving()).toEqual(moved);
      const back = await running.reload(rack("test", await edit(created, kind, before)));
      expect(back.filter(({ error }) => error !== undefined)).toEqual([]);
      return [code, await serving()];
    };
    const served = ["a", "b", "a"];
    expect(await undone("scanned", { a: "d", b: "e" }, { a: "e", b: "d" }, "a")).toEqual([
      "RACK_MANIFEST",
      served,
    ]);
    const plain = [
      { a: "d", b: "e" },
      { a: "", b: "e d" },
    ] as const;
    for (const kind of KINDS) {
      expect(await undone(kind, ...plain, "b")).toEqual(["RACK_SWAP_REJECTED", served]);
    }
  }, 15_000);

  test("two providers of a contract can leave it to a third one that gives its own away in the same edit", async () => {
    const before: Shapes = { a: "d", b: "d", c: "e" };
    const { created, running, serving, started } = await startWith("placed by hand", before, [
      ["x.d", "a.d"],
      ["y.d", "b.d"],
    ]);
    const instances = await started();
    const after = await edit(created, "placed by hand", { a: "f", b: "", c: "d", z: "e" });
    expect(summary(await running.reload(rack("test", after)))).toEqual([
      ["z", "plug", null],
      ["c", "hot", null],
      ["a", "hot", null],
      ["b", "hot", null],
    ]);
    expect(await serving()).toEqual(["c", "z", "c"]);
    expect(await started()).toEqual(instances);
  });

  test("no device turns while another one that uses the contract can't, such as one whose patch names the old provider", async () => {
    const { created, running, serving } = await startWith("placed by hand", { a: "d e" });
    const patch: [string, string][] = [["y.d", "a.d"]];
    const after = await edit(created, "placed by hand", { a: "e", c: "d" }, patch);
    const results = await running.reload(rack("test", after));
    expect(summary(results)).toEqual([
      ["c", "plug", null],
      ["a", "hot", "RACK_SWAP_REJECTED"],
    ]);
    expect(results[1]?.error?.message).toBe(
      "y.d uses a.d, which the new firmware does not provide; y has no new firmware to replace with it: patch y.d (demo.d/v1) -> a.d: not a demo.d/v1 port",
    );
    expect(await serving()).toEqual(["a", "a", "a"]);
  });

  /** Has a device whose `powerOn` starts with {@link DOWN} end up `faulted`. */
  async function bringDown(
    { created, running, state }: Awaited<ReturnType<typeof startWith>>,
    name: string,
  ) {
    await created.write("down", "");
    await running.injectFault(name, "crash");
    await waitFor(() => state(name) === "faulted");
    /** Lets it start again, by an operation. */
    return () => rm(join(created.dir, "down"));
  }

  test.each(KINDS)(
    "two devices exchange their contracts also while one of them is faulted, in a rack %s",
    async (kind) => {
      const first = { b: DOWN };
      const started = await startWith(kind, { a: "d", b: "e" }, undefined, 0, first);
      const { created, running, serving } = started;
      const canStart = await bringDown(started, "b");
      await canStart();
      const manifest = rack(
        "test",
        await edit(created, kind, { a: "e", b: "d" }, undefined, first),
      );
      for (const { error } of await running.reload(manifest)) expect(error).toBeUndefined();
      expect(await serving()).toEqual(["b", "a", "b"]);
    },
  );

  test("a contract stays where it is while its new provider is down, and moves with the next reload once that runs", async () => {
    const kind = "placed by hand";
    const patch: [string, string][] = [
      ["x.d", "a.d"],
      ["y.d", "a.d"],
    ];
    const started = await startWith(kind, { a: "d e", c: "d" }, patch);
    const { created, running, serving } = started;
    const c = provider("c", "d", DOWN);
    await created.write("devices/c.ts", c);
    await running.swap("c");
    const canStart = await bringDown(started, "c");
    const manifest = rack("test", await edit(created, kind, { a: "e", c: "d" }));
    await created.write("devices/c.ts", c);
    const results = await running.reload(manifest);
    expect(summary(results)).toEqual([["a", "hot", "RACK_SWAP_REJECTED"]]);
    expect(results[0]?.error?.message).toEndWith("c, which is to provide it, is down");
    await canStart();
    await running.swap("c");
    expect(await serving()).toEqual(["a", "a", "a"]);
    expect(summary(await running.reload(manifest))).toEqual([["a", "hot", null]]);
    expect(await serving()).toEqual(["c", "a", "c"]);
  });

  // A swap and a restart of the users, which take up their new files, don't turn them either. Each
  // result comes with the user that it names: those of a group name the same one.
  for (const kind of KINDS) {
    test.each<[string, Shapes, string[], [string, string][]]>([
      [
        "",
        { a: "d e", c: "d" },
        [],
        [
          ["x", "x"],
          ["y", "y"],
        ],
      ],
      [
        ", also where its device has new firmware",
        { a: "d e", c: "d" },
        ["y"],
        [
          ["y", "y"],
          ["x", "x"],
        ],
      ],
      [
        ", also where all go together",
        { a: "e", c: "d" },
        ["x", "y"],
        [
          ["a", "x"],
          ["x", "x"],
          ["y", "x"],
        ],
      ],
    ])(
      `a need that a changed manifest turns to a device that is down keeps its provider until a reload once that device runs, in a rack ${kind}%s`,
      async (_, shapes, renewed, refused) => {
        const wires = (provider: string): Wires =>
          ["x", "y"].map((x) => [`${x}.d`, `${provider}.d`]);
        const before = { a: "d e", c: "d" };
        const started = await startWith(kind, before, wires("a"), 0, { c: DOWN });
        const { created, running, serving } = started;
        const canStart = await bringDown(started, "c");
        const manifest = rack("test", await edit(created, kind, shapes, wires("c"), { c: DOWN }));
        for (const name of renewed) {
          const needs = USERS[name as keyof typeof USERS];
          await created.write(`devices/${name}.ts`, consumer(name, needs, "console.assert(true);"));
        }
        const results = await running.reload(manifest);
        expect(results.map(({ device, error }) => [device, error?.code, error?.message])).toEqual(
          refused.map(([name, user]) => [
            name,
            "RACK_SWAP_REJECTED",
            `${user}.d can't turn to c.d: c is down`,
          ]),
        );
        expect(await serving()).toEqual(["a", "a", "a"]);
        await running.restart("x");
        await running.swap("y");
        expect(await serving()).toEqual(["a", "a", "a"]);
        const again = summary(await running.reload(manifest));
        expect(again.sort()).toEqual(
          refused.map(([name]) => [name, "hot", "RACK_SWAP_REJECTED"]).sort(),
        );
        expect(await serving()).toEqual(["a", "a", "a"]);
        await canStart();
        await running.restart("c");
        for (const { error } of await running.reload(manifest)) expect(error).toBeUndefined();
        expect(await serving()).toEqual(["c", "a", "c"]);
      },
    );
  }

  // In the last case, `x` can't turn before its old provider `a` is replaced, since `c` gives what
  // only its new firmware needs, and that needs what only the new firmware of `a` gives.
  for (const kind of KINDS) {
    const next = consumer("x", USERS.x, STARTS);
    test.each<[string, Record<"a" | "c", Shape>, string, string, string[]]>([
      ["", { a: "d e", c: "d" }, next, "c.d", ["x"]],
      [", in a cold swap", { a: "d e", c: "d" }, plus(next, COLD), "c.d", ["x"]],
      [
        ", also together with its old one",
        { a: "e f", c: "e" },
        consumer("x", { d: "E", e: "E", f: "F" }, STARTS),
        "c.e",
        ["a", "x"],
      ],
    ])(
      `a device whose new provider goes down while its next instance starts keeps the one that it has until a reload once that one runs, in a rack ${kind}%s`,
      async (_, { a, c }, source, port, refused) => {
        const wires = (to: string): Wires => [
          ["x.d", to],
          ["x.e", "a.e"],
          ["y.d", "b.d"],
        ];
        const first = { c: `${DOWN}\n    ${ENDS}` };
        const before = { a: "d e", b: "d", c };
        const started = await startWith(kind, before, wires("a.d"), 0, first);
        const { created, running, state } = started;
        const serving = async () => whose(await running.call("x.poke", "inc", "d"));
        const after = await edit(created, kind, { a, b: "d", c }, wires(port), first);
        await created.write("devices/x.ts", source);
        const reload = running.reload(rack("test", after));
        await waitFor(() => existsSync(join(created.dir, "starting")));
        for (const file of ["down", "crash"]) await created.write(file, "");
        await waitFor(() => state("c") === "faulted");
        await created.write("go", "");
        expect((await reload).map(({ device, error }) => [device, error?.message])).toEqual(
          refused.map((name) => [name, `x.d can't turn to ${port}: c is down`]),
        );
        expect(await serving()).toBe("a");
        for (const file of ["down", "crash"]) await rm(join(created.dir, file));
        await running.restart("c", { cascade: false });
        const again = await running.reload(rack("test", after));
        expect(again.map(({ device, error }) => [device, error])).toEqual(
          refused.map((name) => [name, undefined]),
        );
        expect(await serving()).toBe("c");
      },
    );
  }

  // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
  test.each(KINDS)(
    "a device that resets while its provider is faulted keeps it, though the one that it had before runs, in a rack %s",
    async (kind) => {
      const shapes: Shapes = { a: "d e", c: "d" };
      const wires = (provider: string): Wires => ["x", "y"].map((x) => [`${x}.d`, `${provider}.d`]);
      const started = await startWith(kind, shapes, wires("a"), 0, { c: DOWN });
      const { created, running, rec, serving, state } = started;
      const manifest = rack("test", await edit(created, kind, shapes, wires("c"), { c: DOWN }));
      expect(await running.reload(manifest)).toEqual([]);
      expect(await serving()).toEqual(["c", "a", "c"]);
      const canStart = await bringDown(started, "c");
      await running.injectFault("x", "crash");
      await waitFor(() => rec.logs.some(({ message }) => message === "x resetting"));
      await waitFor(() => state("x") === "online");
      await ended(running);
      await canStart();
      await running.restart("c", { cascade: false });
      expect(await serving()).toEqual(["c", "a", "c"]);
    },
  );

  test.each<[string, Shapes, Shapes, string[], string[]]>([
    ["moves to a new device", { a: "d e" }, { a: "e", c: "d" }, ["a"], ["c", "a", "c"]],
    [
      "is exchanged for another one",
      { a: "d", b: "e" },
      { a: "e", b: "d" },
      ["a", "b"],
      ["b", "a", "b"],
    ],
  ])(
    "while one of the devices that use a contract resets, none of them turns or goes along as it %s, until a reload once that one runs",
    async (_, before, after, refused, expected) => {
      const kind = "placed by hand";
      const started = await startWith(kind, before, undefined, 0, { y: STALLS });
      const { created, running, serving, state } = started;
      await created.write("stall", "");
      await running.injectFault("y", "crash");
      await waitFor(() => state("y") === "resetting");
      const manifest = rack("test", await edit(created, kind, after));
      const failed = (await running.reload(manifest)).filter(({ error }) => error !== undefined);
      expect(summary(failed)).toEqual(refused.map((name) => [name, "hot", "RACK_SWAP_REJECTED"]));
      expect(failed[0]?.error?.message).toBe(
        "y.d uses a.d, which the new firmware does not provide; y has no new firmware to replace with it: y is down",
      );
      expect(await running.call("x.poke", "inc", "d")).toBeLessThan(FROM.b);
      await rm(join(created.dir, "stall"));
      await waitFor(() => state("y") === "online");
      expect((await running.reload(manifest)).filter(({ error }) => error)).toEqual([]);
      expect(await serving()).toEqual(expected);
    },
  );

  // The reset of `y` ends only once `u`, whose thread is busy, has its new link.
  test("while one of the devices that use a contract still ends its reset, though it serves again, none of them turns", async () => {
    const names = ["a", "b", "x", "y", "u"];
    const blocks = `setInterval(() => {
      const file = (name) => import.meta.dir + "/../" + name;
      if (existsSync(file("block"))) writeFileSync(file("blocked"), "");
      while (existsSync(file("block"))) Bun.sleepSync(5);
    }, 5).unref();`;
    const created = await app({
      "devices/a.ts": provider("a", "d"),
      "devices/b.ts": provider("b", ""),
      "devices/x.ts": consumer("x", USERS.y),
      "devices/y.ts": consumer("y", USERS.y),
      "devices/u.ts": consumer("u", { y: "Poke" }, blocks),
    });
    const placed = names.map((name, i) => [i + 1, slot(`./devices/${name}.ts`)]);
    const { running } = await startRack(
      { slots: Object.fromEntries(placed), patch: [["u.y", "y.poke"]] },
      { baseDir: created.dir, faultInjection: true },
    );
    const serving = async () =>
      Promise.all(
        ["x", "y"].map(async (user) => whose(await running.call(`${user}.poke`, "inc", "d"))),
      );
    const status = () => running.status().find(({ name }) => name === "y") as SlotStatus;
    await created.write("block", "");
    await waitFor(() => existsSync(join(created.dir, "blocked")));
    await running.injectFault("y", "crash");
    await waitFor(() => status().state !== "online");
    await waitFor(() => status().state === "online" && status().firmware !== null);
    await created.write("devices/a.ts", provider("a", ""));
    await created.write("devices/b.ts", provider("b", "d"));
    const results = await running.reload();
    expect(summary(results)).toEqual([
      ["b", "hot", null],
      ["a", "hot", "RACK_SWAP_REJECTED"],
    ]);
    expect(results[1]?.error?.message).toBe("y is resetting; try again later");
    expect(await serving()).toEqual(["a", "a"]);
    await rm(join(created.dir, "block"));
    await waitFor(async () => summary(await running.reload())[0]?.[2] === null);
    expect(await serving()).toEqual(["b", "b"]);
  });

  test.each(KINDS)(
    "a device whose new version uses its provider as it starts waits for the new version of that one, which is down, in a rack %s",
    async (kind) => {
      const started = await startWith(kind, { a: "d e" }, undefined, 0, { a: DOWN });
      const { created, running } = started;
      await bringDown(started, "a");
      const after = await edit(created, kind, { a: "d" });
      const calls = "await ctx.ports.d.inc(undefined);";
      await created.write("devices/x.ts", consumer("x", { d: "D" }, calls));
      expect(summary(await running.reload(rack("test", after)))).toEqual([
        ["a", "cold", null],
        ["x", "cold", null],
      ]);
      expect(await running.call("x.poke", "inc", "d")).toBeLessThan(FROM.b);
    },
  );

  // Its need `d` could turn at once, and its need `e` only with the group.
  test.each(KINDS)(
    "a device that goes along with two that are replaced together keeps its wires until they start, also when one of them doesn't, in a rack %s",
    async (kind) => {
      const wires: Wires = ["x.d", "y.d", "b.d"].map((need) => [need, "a.d"]);
      const before = { c: "d", a: "d", b: "e < d" };
      const { created, running, serving } = await startWith(kind, before, wires);
      const cold = (code: string | null) => ["a", "b", "x"].map((name) => [name, "cold", code]);
      const failing = await edit(created, kind, { c: "d", a: "e", b: "!" });
      expect(summary(await running.reload(rack("test", failing)))).toEqual(
        cold("RACK_HOOK_FAILED"),
      );
      expect(await serving()).toEqual(["a", "b", "c"]);
      const manifest = rack("test", await edit(created, kind, { c: "d", a: "e", b: "" }));
      expect(summary(await running.reload(manifest))).toEqual(cold(null));
      expect(await serving()).toEqual(["c", "a", "c"]);
      expect(await running.reload(manifest)).toEqual([]);
    },
  );

  for (const kind of KINDS) {
    test.each([
      ["moves to a new device", { a: "d e" }, { a: "e", c: "d" }, ["c", "a", "c"]],
      ["is exchanged for another one", { a: "d", b: "e" }, { a: "e", b: "d" }, ["b", "a", "b"]],
      ["gets another port", { a: "d e" }, { a: "store:d e" }, ["a", "a", "a"]],
    ] satisfies Edit[])(
      `a contract that %s doesn't wait for a user that is faulted, which starts again with its new provider, in a rack ${kind}`,
      async (_, before, after, expected) => {
        const started = await startWith(kind, before, undefined, 0, { x: DOWN });
        const { created, running, serving, state } = started;
        const canStart = await bringDown(started, "x");
        const manifest = rack("test", await edit(created, kind, after));
        const results = await running.reload(manifest);
        expect(results.filter((result) => result.error !== undefined)).toEqual([]);
        expect(state("x")).toBe("faulted");
        await canStart();
        expect(summary(await running.restart("x"))).toEqual([["x", "restart", null]]);
        expect(await serving()).toEqual(expected);
        expect(await running.reload(manifest)).toEqual([]);
      },
    );
  }

  // `x` waits for `b`, which nothing of the edits touches.
  for (const kind of KINDS) {
    test.each([
      ["moves to a new device", { a: "d", b: "e" }, { a: "", b: "e", c: "d" }, ["c", "b", "c"]],
      ["gets another port", { a: "d", b: "e" }, { a: "store:d", b: "e" }, ["a", "b", "a"]],
    ] satisfies Edit[])(
      `a contract that %s doesn't wait for a user whose reset waits for another device, and which then starts with its new provider, in a rack ${kind}`,
      async (_, before, after, expected) => {
        const first = { b: STALLS, x: "await ctx.ports.e.inc(undefined);" };
        const started = await startWith(kind, before, undefined, 0, first);
        const { created, running, rec, serving, state } = started;
        await created.write("stall", "");
        for (const name of ["b", "x"]) await running.injectFault(name, "crash");
        const waits = "x waits for b before it starts again";
        await waitFor(() => rec.logs.some(({ message }) => message === waits));
        // With an `a` that doesn't start, the reload fails, and `x` waits on.
        const failing = { ...after, a: `${after.a}!` };
        const spec = await edit(created, kind, failing, undefined, first);
        const failed = await running.reload(rack("test", spec));
        expect(failed.find(({ device }) => device === "a")?.error?.code).toBe("RACK_HOOK_FAILED");
        expect(state("x")).toBe("resetting");
        await edit(created, kind, after, undefined, first);
        const manifest = rack("test", spec);
        const results = await running.reload(manifest);
        expect(results.filter((result) => result.error !== undefined)).toEqual([]);
        expect(results.filter(({ device }) => device === "x")).toEqual([]);
        expect([state("b"), state("x")]).toEqual(["resetting", "resetting"]);
        await rm(join(created.dir, "stall"));
        await waitFor(() => state("x") === "online");
        expect(await serving()).toEqual(expected);
        expect(await running.reload(manifest)).toEqual([]);
      },
    );
  }

  test("a contract that nothing else gives stays while a user that is faulted needs it", async () => {
    const started = await startWith("placed by hand", { a: "d e" }, undefined, 0, { x: DOWN });
    const { created, running, serving } = started;
    const canStart = await bringDown(started, "x");
    await edit(created, "placed by hand", { a: "d" });
    const results = await running.reload();
    expect(summary(results)).toEqual([["a", "hot", "RACK_SWAP_REJECTED"]]);
    expect(results[0]?.error?.message).toBe(
      "x.e uses a.e, which the new firmware does not provide; x has no new firmware to replace with it: x.e (demo.e/v1): no device below U2 provides it",
    );
    await canStart();
    await running.restart("x");
    expect(await serving()).toEqual(["a", "a", "a"]);
  });

  test.each(KINDS)(
    "after a change whose new provider doesn't start, a swap and a restart keep the wires that a device has, in a rack %s",
    async (kind) => {
      const started = await startWith(kind, { a: "d e" });
      const { created, running, serving, state } = started;
      const wires = (provider: string): Wires => ["x", "y"].map((x) => [`${x}.d`, `${provider}.d`]);
      const after = await edit(created, kind, { a: "d e", c: "d!" }, wires("c"));
      expect(summary(await running.reload(rack("test", after)))).toEqual([
        ["c", "plug", "RACK_HOOK_FAILED"],
        ["x", "hot", "RACK_MANIFEST"],
        ["y", "hot", "RACK_MANIFEST"],
      ]);
      expect(summary(await running.restart("x"))).toEqual([["x", "restart", null]]);
      await running.swap("y");
      expect([state("x"), state("y")]).toEqual(["online", "online"]);
      expect(await serving()).toEqual(["a", "a", "a"]);
      // The manifest's wires come first again as soon as something gives them.
      await edit(created, kind, { a: "d e", c: "d" }, wires("c"));
      expect(summary(await running.reload(rack("test", after)))).toEqual([["c", "plug", null]]);
      expect(await serving()).toEqual(["c", "a", "c"]);
    },
  );

  test("a swap and a restart keep the provider of a need whose patch names a device above its own", async () => {
    const created = await app({
      "devices/a.ts": provider("a", "d"),
      "devices/y.ts": consumer("y", USERS.y),
      "devices/c.ts": provider("c", "d"),
    });
    const placed = (names: string[], provider: string): RackSpec => ({
      slots: Object.fromEntries(names.map((name, i) => [i + 1, slot(`./devices/${name}.ts`)])),
      patch: [["y.d", `${provider}.d`]],
    });
    const { running } = await startRack(placed(["a", "y"], "a"), { baseDir: created.dir });
    const results = await running.reload(rack("test", placed(["a", "y", "c"], "c")));
    expect(summary(results)).toEqual([
      ["c", "plug", null],
      ["y", "hot", "RACK_MANIFEST"],
    ]);
    expect(results[1]?.error?.message).toEndWith("breaks the gravity rule: U3 is not below U2");
    expect(summary(await running.restart("y"))).toEqual([["y", "restart", null]]);
    await running.swap("y");
    expect(await running.call("y.poke", "inc", "d")).toBeLessThan(FROM.b);
  });

  test("when two devices don't exchange their contracts after all, a user that is faulted has the wires that it had", async () => {
    const started = await startWith("placed by hand", { a: "d", b: "e" }, undefined, 0, {
      x: DOWN,
    });
    const { created, running, serving } = started;
    const canStart = await bringDown(started, "x");
    await edit(created, "placed by hand", { a: "e", b: "d!" });
    expect(summary(await running.reload())).toEqual([
      ["a", "cold", "RACK_HOOK_FAILED"],
      ["b", "cold", "RACK_HOOK_FAILED"],
      ["y", "cold", "RACK_HOOK_FAILED"],
    ]);
    // A wire of `x` to the port `e` that `a` was to give would refuse this one.
    await edit(created, "placed by hand", { a: "d f" });
    await running.swap("a");
    await canStart();
    await running.restart("x");
    expect(await serving()).toEqual(["a", "b", "a"]);
  });

  test("a fallback of several devices fails while one of them resets for longer than hookTimeout, and the device that crashed starts again from the firmware that it ran", async () => {
    const names = ["a", "b", "y"];
    const created = await app({
      "devices/a.ts": provider("a", "d"),
      "devices/b.ts": provider("b", ""),
      "devices/y.ts": consumer("y", USERS.y, STALLS),
    });
    const placed = names.map((name, i) => [i + 1, slot(`./devices/${name}.ts`)]);
    const { running, rec } = await startRack(
      { slots: Object.fromEntries(placed) },
      { baseDir: created.dir, probation: 60_000, hookTimeout: 500, faultInjection: true },
    );
    await created.write("devices/a.ts", provider("a", ""));
    await created.write("devices/b.ts", provider("b", "d"));
    const edited = { ...Object.fromEntries(placed), 3: slot("./devices/y.ts", { config: 2 }) };
    expect(summary(await running.reload(rack("test", { slots: edited })))).toEqual([
      ["b", "hot", null],
      ["y", "hot", null],
      ["a", "hot", null],
    ]);
    await created.write("stall", "");
    await running.injectFault("y", "crash");
    await waitFor(() => running.status().some(({ state }) => state === "resetting"));
    await running.injectFault("b", "crash");
    const failed = "the group did not fall back to its known-good firmware";
    await waitFor(() => rec.logs.some(({ message }) => message === failed));
    await rm(join(created.dir, "stall"));
    await waitFor(() => running.status().every(({ state }) => state === "online"));
    expect(await running.call("y.poke", "inc", "d")).toBeGreaterThan(FROM.b);
  });

  // @doc docs/guides/updates.md#fallback
  // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
  test.each(KINDS)(
    "a device that is faulted stays down as others go back, whose fallback its start can't fail, in a rack %s",
    async (kind) => {
      const [before, after] = MOVE;
      const started = await startWith(kind, before, undefined, 60_000, { x: DOWN });
      const { created, running, rec, serving, state } = started;
      const canStart = await bringDown(started, "x");
      const manifest = rack("test", await edit(created, kind, after));
      expect(summary(await running.reload(manifest))).toEqual([
        ["b", "hot", null],
        ["a", "hot", null],
      ]);
      const swapped = running.history("b")[0]?.to;
      await running.injectFault("b", "crash");
      await wentBack(running, rec, "b", ["a", "b"]);
      expect(state("x")).toBe("faulted");
      // It holds back no version of `b` without the port that it was to use.
      await created.write("devices/b.ts", provider("b", "f"));
      await running.swap("b");
      await canStart();
      expect(summary(await running.restart("x"))).toEqual([["x", "restart", null]]);
      expect(await serving()).toEqual(["a", "a", "a"]);
      await bringDown(started, "x");
      await edit(created, kind, after);
      expect(summary(await running.reload(manifest))).toEqual([
        ["b", "hot", null],
        ["a", "hot", null],
      ]);
      expect(running.history("b")[0]?.to).toBe(swapped as string);
      await canStart();
      expect(summary(await running.restart("x"))).toEqual([["x", "restart", null]]);
      expect(await serving()).toEqual(["b", "a", "b"]);
    },
  );

  // Its own fallback, which takes `b` along, fails while `x` can't start, with either version.
  // @doc docs/guides/updates.md#fallback
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
  test("a device that is faulted with new firmware stays down with that as its provider goes back, and takes nothing back that its earlier firmware needs", async () => {
    const names = ["a", "b", "x"];
    const created = await app({
      "devices/a.ts": provider("a", ""),
      "devices/b.ts": provider("b", "d e"),
      "devices/x.ts": consumer("x", USERS.x, DOWN),
    });
    const placed = names.map((name, i) => [i + 1, slot(`./devices/${name}.ts`)]);
    const { running, rec } = await startRack(
      { slots: Object.fromEntries(placed) },
      { baseDir: created.dir, probation: 60_000, faultInjection: true },
    );
    const states = () => running.status().map(({ state }) => state);
    const fallbacks = () =>
      running
        .history()
        .filter(({ cause }) => cause === "fallback")
        .map(({ device, ok }) => [device, ok]);
    await created.write("devices/a.ts", provider("a", "d"));
    await created.write("devices/b.ts", provider("b", ""));
    await created.write("devices/x.ts", consumer("x", { d: "D" }, DOWN));
    expect(summary(await running.reload())).toEqual([
      ["a", "hot", null],
      ["x", "hot", null],
      ["b", "hot", null],
    ]);
    await created.write("down", "");
    await running.injectFault("x", "crash");
    await waitFor(() => states()[2] === "faulted");
    await rm(join(created.dir, "down"));
    const failed = fallbacks();
    expect(failed.sort()).toEqual([
      ["b", false],
      ["x", false],
    ]);
    const updated = running.status().map(({ firmware }) => firmware);
    await running.injectFault("a", "crash");
    await waitFor(() => fallbacks().length > failed.length);
    await ended(running);
    expect(fallbacks()[0]).toEqual(["a", true]);
    expect(fallbacks().length).toBe(failed.length + 1);
    expect(running.status().map(({ firmware }) => firmware)[1]).toBe(updated[1] as string);
    expect(states()[2]).toBe("faulted");
    expect(rec.logs.filter(({ message }) => message.includes("without a provider"))).toEqual([]);
    expect(summary(await running.reload())).toEqual([["a", "hot", null]]);
    expect(summary(await running.restart("x"))).toEqual([["x", "restart", null]]);
    expect(await running.call("x.poke", "inc", "d")).toBeLessThan(FROM.b);
  });

  // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
  test.each(KINDS)(
    "what a device gave that only faulted ones use comes back as its new provider goes back, and serves them once they start again, in a rack %s",
    async (kind) => {
      const [before, after] = MOVE;
      const started = await startWith(kind, before, undefined, 60_000, { x: DOWN, y: DOWN });
      const { created, running, rec, serving, state } = started;
      await bringDown(started, "x");
      const canStart = await bringDown(started, "y");
      const manifest = rack("test", await edit(created, kind, after));
      expect((await running.reload(manifest)).filter(({ error }) => error)).toEqual([]);
      await running.injectFault("b", "crash");
      await wentBack(running, rec, "b", ["a", "b"]);
      expect([state("x"), state("y")]).toEqual(["faulted", "faulted"]);
      await canStart();
      for (const name of ["x", "y"]) {
        expect(summary(await running.restart(name))).toEqual([[name, "restart", null]]);
      }
      expect(await serving()).toEqual(["a", "a", "a"]);
    },
  );

  type Down = {
    while: string;
    /** The rack before, with the edits that it takes while `x` runs. */
    edits: Shapes[];
    /** The edit while `x` is down, and the one with its next version, which needs `needs`. */
    down: Shapes;
    next?: Shapes;
    needs?: Record<string, string>;
    crashed: string;
    back: string[];
    serving: string[];
  };
  // What a device that is down is given is no run of its own.
  // @doc docs/guides/updates.md#fallback
  // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
  for (const kind of KINDS) {
    test.each<Down>([
      {
        while: "two devices exchanged their contracts",
        edits: [{ a: "d", b: "e" }],
        down: { a: "e", b: "d" },
        crashed: "a",
        back: ["a", "b", "x"],
        serving: ["a", "b"],
      },
      {
        while: "one gave its contract to another",
        edits: [{ a: "d e", b: "" }],
        down: { a: "e", b: "d" },
        crashed: "b",
        back: ["a", "b", "x"],
        serving: ["a", "a"],
      },
      {
        while: "one gave on the contract that it had just taken over",
        edits: [
          { a: "d e", b: "" },
          { a: "e", b: "", c: "d" },
        ],
        down: { a: "e", b: "d", c: "" },
        crashed: "b",
        back: ["b", "c", "x"],
        serving: ["c", "a"],
      },
      {
        while: "one gave away the contract that its next version doesn't need",
        edits: [{ a: "d e" }],
        down: { a: "e", c: "d" },
        next: { a: "e", c: "", z: "d" },
        needs: { e: "E" },
        crashed: "x",
        back: ["a", "x"],
        serving: ["a", "a"],
      },
    ])(
      `a device that was faulted while $while goes back to the providers of its last run, in a rack ${kind}`,
      async ({ edits: [before, ...edits], down, next = down, needs = USERS.x, ...then }) => {
        const first = { x: DOWN, y: DOWN };
        const started = await startWith(kind, before as Shapes, undefined, 60_000, first);
        const { created, running, rec } = started;
        const failed = async (shapes: Shapes) => {
          const manifest = rack("test", await edit(created, kind, shapes));
          return (await running.reload(manifest)).filter(({ error }) => error !== undefined);
        };
        for (const shapes of edits) expect(await failed(shapes)).toEqual([]);
        await bringDown(started, "y");
        const canStart = await bringDown(started, "x");
        expect(await failed(down)).toEqual([]);
        await canStart();
        await created.write("devices/x.ts", consumer("x", needs));
        expect(await failed(next)).toEqual([]);
        await running.injectFault(then.crashed, "crash");
        await wentBack(running, rec, then.crashed, then.back);
        const served = ["d", "e"].map((need) => running.call("x.poke", "inc", need));
        expect((await Promise.all(served)).map((n) => Math.floor((n as number) / 1e6))).toEqual(
          then.serving.map((name) => FROM[name as keyof typeof FROM] / 1e6),
        );
      },
    );
  }

  // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
  test.each(["hot", "cold"] as const)(
    "a device that turned to a new provider goes back to that one, alone, from a version that doesn't need the contract, after a %s swap",
    async (swap) => {
      const wires = (need: string, provider: string): Wires => [[need, `${provider}.d`]];
      const kind = "placed by hand";
      const { created, running, rec } = await startWith(
        kind,
        { a: "d e", b: "d" },
        [...wires("x.d", "a"), ...wires("y.d", "a")],
        60_000,
      );
      const shapes: Shapes = { a: "e", b: "d", c: "d" };
      const turned = [...wires("x.d", "c"), ...wires("y.d", "c")];
      const moved = await running.reload(rack("test", await edit(created, kind, shapes, turned)));
      expect(moved.filter(({ error }) => error !== undefined)).toEqual([]);
      const next = consumer("x", { e: "E" });
      await created.write("devices/x.ts", swap === "cold" ? plus(next, COLD) : next);
      const after = await edit(created, kind, shapes, wires("y.d", "c"));
      expect(summary(await running.reload(rack("test", after)))).toEqual([["x", swap, null]]);
      await running.injectFault("x", "crash");
      await wentBack(running, rec, "x", ["x"]);
      expect(await running.call("x.poke", "inc", "d")).toBeGreaterThan(FROM.c);
    },
  );

  // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
  test("a device that goes back takes its earlier provider not along while the copy that its newer version owned gives the contract", async () => {
    const { created, running, rec, serving } = await startWith(
      "scanned",
      { a: "d", b: "e" },
      undefined,
      60_000,
    );
    const after = await edit(created, "scanned", { a: "", b: "e", c: "d" });
    await created.write("devices/x.ts", consumer("x", { ...USERS.x, d: "own(D)" }));
    const results = await running.reload(rack("test", after));
    expect(results.filter(({ error }) => error !== undefined)).toEqual([]);
    expect(running.status().map(({ name }) => name)).toContain("x-d");
    await running.injectFault("x", "crash");
    await wentBack(running, rec, "x", ["x"]);
    expect(await serving()).toEqual(["c", "b", "c"]);
  });

  // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
  describe("a need whose provider went back without its port", () => {
    const placed = (names: string[]): RackSpec => ({
      slots: Object.fromEntries(names.map((name, i) => [i + 1, slot(`./devices/${name}.ts`)])),
    });
    /** Starts a rack, has `a` gain the port `d`, which the new device `y` uses, and takes `a` back. */
    const lost = async (
      files: Record<string, string>,
      more: Record<string, string>,
      a: Shape,
      check: (rack: { status: (name: string) => SlotStatus }) => void = () => undefined,
    ) => {
      const created = await app(
        Object.fromEntries(
          Object.entries(files).map(([name, text]) => [`devices/${name}.ts`, text]),
        ),
      );
      const { running } = await startRack(placed(Object.keys(files)), {
        baseDir: created.dir,
        faultInjection: true,
        probation: 60_000,
      });
      const status = (name: string) =>
        running.status().find((device) => device.name === name) as SlotStatus;
      const fallbacks = () =>
        running
          .history()
          .filter(({ cause }) => cause === "fallback")
          .map(({ device }) => device);
      const crash = async (name: string) => {
        const before = fallbacks().length;
        await running.injectFault(name, "crash");
        await waitFor(() => fallbacks().length > before && status(name).state === "degraded");
      };
      for (const [name, text] of Object.entries({ ...more, a: provider("a", `${a} d`) })) {
        await created.write(`devices/${name}.ts`, text);
      }
      const edited = placed([...new Set([...Object.keys(files), ...Object.keys(more)])]);
      const results = await running.reload(rack("test", edited));
      expect(results.filter(({ error }) => error !== undefined)).toEqual([]);
      expect(await running.call("y.poke", "inc", "d")).toBeGreaterThan(FROM.a);
      check({ status });
      await crash("a");
      expect(fallbacks()).toEqual(["a"]);
      expect((await errorOf(running.call("y.poke", "inc", "d"))).code).toBe("RACK_NO_ROUTE");
      return { created, running, edited, status, fallbacks, crash };
    };

    test("leaves that one to an own need, as another device falls back and as one is plugged", async () => {
      const z = consumer("z", { e: "own(E)" });
      const { created, running, crash } = await lost(
        { a: provider("a", "e"), z },
        { z: consumer("z", {}), y: consumer("y", { d: "D" }) },
        "e",
      );
      await crash("z");
      expect(await running.call("z.poke", "inc", "e")).toBeGreaterThan(FROM.a);
      await running.unplug("z");
      await created.write("devices/z.ts", z);
      await running.plug(2, slot("./devices/z.ts"));
      expect(await running.call("z.poke", "inc", "e")).toBeGreaterThan(FROM.a);
    });

    test("leaves that one to an every need, and status() names no owner of it", async () => {
      const h = `import { device, every } from "racku";
import { E, Poke } from "../connectors.ts";

export default device({
  model: "h",
  needs: { all: every(E) },
  provides: { poke: Poke },
  powerOn: (ctx) => ({ poke: { inc: () => ctx.ports.all.list().length } }),
});
`;
      const y = consumer("y", { d: "own(D)" });
      const { running, edited, status } = await lost(
        { a: provider("a", "e"), w: counter("w", "F"), h },
        { y },
        "e",
        ({ status }) => expect(status("a").owner).toBe("y"),
      );
      const reached = () => running.call("h.poke", "inc", "");
      expect(status("a").owner).toBeUndefined();
      expect(await reached()).toBe(1);
      expect((await running.reload(rack("test", edited))).map(({ error }) => error)).toEqual([
        undefined,
      ]);
      expect([status("a").owner, await reached()]).toEqual(["y", 0]);
    });

    // `y` turns from `b` to `c` in the next edit, in which `a` changes too.
    test.each([
      ["alone, on a probation of its own", "f", "e", false],
      ["that shares the probation of its device", "", "e f", true],
    ])("takes its device back with no later version of that one, %s", async (_, a, c, shared) => {
      const { created, running, edited, status, fallbacks, crash } = await lost(
        {
          a: provider("a", "f"),
          b: provider("b", "e"),
          c: provider("c", ""),
          w: consumer("w", { f: "F" }),
        },
        { y: consumer("y", { d: "D", e: "E" }) },
        "f",
      );
      await created.write("devices/a.ts", provider("a", a, "console.assert(true);"));
      await created.write("devices/b.ts", provider("b", ""));
      await created.write("devices/c.ts", provider("c", c));
      const results = await running.reload(rack("test", edited));
      expect(summary(results).filter(([, , code]) => code !== null)).toEqual([
        ["y", "hot", "RACK_MANIFEST"],
      ]);
      const until = (name: string) => status(name).probationUntil;
      expect(until("b")).toBe(until("c") as number);
      expect(until("a") === until("c")).toBe(shared);
      await crash("a");
      expect(fallbacks()).toEqual(["a", "a"]);
      expect(await running.call("y.poke", "inc", "e")).toBeGreaterThan(FROM.c);
    });
  });

  test("reload() without a manifest loads a device's new firmware once, also when that throws as it loads, reports it in its place, and leaves the device as it is", async () => {
    const { created, running, serving } = await startWith("placed by hand", { a: "d e" });
    const loads = join(created.dir, "loads");
    const fails = `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(loads)}, "x");
throw new Error("on purpose");
`;
    await created.write("devices/a.ts", fails + provider("a", "d e"));
    await created.write("devices/y.ts", plus(consumer("y", USERS.y), "height: 1"));
    expect(summary(await running.reload())).toEqual([
      ["a", "hot", "RACK_SWAP_REJECTED"],
      ["y", "hot", null],
    ]);
    expect(await Bun.file(loads).text()).toBe("x");
    expect(await serving()).toEqual(["a", "a", "a"]);
  });

  test("a device that falls back to another file while a reload without a manifest runs counts with what that gives from then on", async () => {
    const created = await app({
      "devices/c.ts": provider("c", ""),
      "devices/a.ts": provider("a", "d"),
      "devices/b.ts": provider("b", "d", ENDS),
      "devices/y.ts": consumer("y", USERS.y),
    });
    const placed = (file: string): RackSpec => ({
      slots: {
        1: slot("./devices/c.ts"),
        2: slot(`./devices/${file}.ts`, { name: "a" }),
        3: slot("./devices/y.ts"),
      },
    });
    const { running } = await startRack(placed("a"), { baseDir: created.dir, probation: 60_000 });
    expect(summary(await running.reload(rack("test", placed("b"))))).toEqual([["a", "hot", null]]);
    await created.write("devices/c.ts", provider("c", "", STARTS));
    await created.write("devices/b.ts", provider("b", "e"));
    await created.write("devices/y.ts", plus(consumer("y", USERS.y), "height: 1"));
    const reloading = running.reload();
    await waitFor(() => existsSync(join(created.dir, "starting")));
    await created.write("crash", "");
    await waitFor(() => running.history("a")[0]?.cause === "fallback");
    await created.write("go", "");
    expect(summary(await reloading)).toEqual([
      ["c", "hot", null],
      ["y", "hot", null],
    ]);
    expect(await running.call("y.poke", "inc", "d")).toBeLessThan(FROM.b);
  });

  test("swap() of a device whose new firmware drops a port in use is refused, though another device below provides its connector", async () => {
    const created = await app({
      "devices/a.ts": provider("a", "d e"),
      "devices/c.ts": provider("c", "d"),
      "devices/y.ts": consumer("y", USERS.y),
    });
    const { running } = await startRack(
      { slots: { 1: slot("./devices/a.ts"), 3: slot("./devices/y.ts") } },
      { baseDir: created.dir },
    );
    await running.plug(2, slot("./devices/c.ts"));
    await created.write("devices/a.ts", provider("a", "e"));
    const error = await errorOf(running.swap("a"));
    expect([error.code, error.message]).toEqual([
      "RACK_SWAP_REJECTED",
      "y.d uses a.d, which the new firmware does not provide; y has no new firmware to replace with it",
    ]);
    expect(await running.call("y.poke", "inc", "d")).toBeLessThan(FROM.b);
  });

  test("swap() of a device whose new firmware needs a port that its provider gives only with a changed file is refused, and takes that one not along", async () => {
    const created = await app({
      "devices/a.ts": provider("a", "d"),
      "devices/y.ts": consumer("y", USERS.y),
    });
    const { running } = await startRack(
      { slots: { 1: slot("./devices/a.ts"), 2: slot("./devices/y.ts") } },
      { baseDir: created.dir },
    );
    await created.write("devices/a.ts", provider("a", "d e"));
    await created.write("devices/y.ts", consumer("y", USERS.x));
    const error = await errorOf(running.swap("y"));
    expect([error.code, error.message]).toEqual([
      "RACK_MANIFEST",
      "y.e (demo.e/v1): no device below U2 provides it",
    ]);
    expect(running.history("a")).toEqual([]);
    expect(summary(await running.reload())).toEqual([
      ["a", "hot", null],
      ["y", "hot", null],
    ]);
  });

  test.each([
    ["is replaced before it", "D", ["h hot", "d hot"]],
    ["changes its contract with it", "D2", ["d cold", "h cold"]],
  ] as const)(
    "in a rack placed by hand, a device shares what another one's own need gives up in the same edit, also when it %s",
    async (_, contract, expected) => {
      const created = await partsApp(apps, {
        "devices/b.ts": part("b", { gives: "B" }),
        "devices/d.ts": part("d", { gives: "D" }),
        "devices/h.ts": part("h", { needs: ["D"], owns: ["B"] }),
      });
      const names = ["b", "d", "h"];
      const slots = names.map((name, i) => [i + 1, slot(`./devices/${name}.ts`)]);
      const { running } = await startRack(
        { slots: Object.fromEntries(slots) },
        { baseDir: created.dir },
      );
      await created.write("devices/d.ts", part("d", { v: 2, gives: contract, needs: ["B"] }));
      await created.write("devices/h.ts", part("h", { v: 2, needs: [contract, "B"] }));
      expect(steps(await running.reload())).toEqual([...expected]);
      const { reaches } = parts(created, running);
      expect([await reaches("d"), await reaches("h")]).toEqual([{ b: "b1" }, { d: "d2", b: "b1" }]);
    },
  );

  test("in a rack placed by hand, a new device whose own need uses what another one shares waits until the new version of that one has given it up", async () => {
    const created = await partsApp(apps, {
      "devices/d.ts": part("d", { gives: "D" }),
      "devices/x.ts": part("x", { needs: ["D"] }),
    });
    const placed = (names: string[]): RackSpec => ({
      slots: Object.fromEntries(names.map((name, i) => [i + 1, slot(`./devices/${name}.ts`)])),
    });
    const { running } = await startRack(placed(["d", "x"]), { baseDir: created.dir });
    await created.write("devices/x.ts", part("x", { v: 2 }));
    await created.write("devices/h.ts", part("h", { owns: ["D"] }));
    expect(steps(await running.reload(rack("test", placed(["d", "x", "h"]))))).toEqual([
      "x hot",
      "h plug",
    ]);
    expect(await parts(created, running).reaches("h")).toEqual({ d: "d1" });
  });

  test("in a rack placed by hand, no device turns to one that another one's own need uses", async () => {
    const created = await partsApp(apps, {
      "devices/a.ts": part("a", { gives: "D" }),
      "devices/b.ts": part("b", { gives: "D" }),
      "devices/x.ts": part("x", { needs: ["D"] }),
      "devices/y.ts": part("y", { owns: ["D"] }),
    });
    const names = ["a", "b", "x", "y"];
    const wired = (patch: [string, string][]): RackSpec => ({
      slots: Object.fromEntries(names.map((name, i) => [i + 1, slot(`./devices/${name}.ts`)])),
      patch: [["y.d", "b.main"], ...patch],
    });
    const { running } = await startRack(wired([["x.d", "a.main"]]), { baseDir: created.dir });
    await created.write("devices/a.ts", part("a", { v: 2 }));
    const results = await running.reload(rack("test", wired([])));
    expect(steps(results)).toEqual(["a hot RACK_SWAP_REJECTED"]);
    expect(results[0]?.error?.message).toBe("y.d owns b, but x.d is wired to it too");
    expect(await parts(created, running).reaches("x")).toEqual({ d: "a1" });
  });

  // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#not-covered
  test("in a rack placed by hand, patches alone don't exchange the devices of two own needs, and take one that its user gives up at the next reload at the latest", async () => {
    const created = await partsApp(apps, {
      "devices/a.ts": part("a", { gives: "D" }),
      "devices/b.ts": part("b", { gives: "D" }),
      "devices/c.ts": part("c", { gives: "D" }),
      "devices/x.ts": part("x", { owns: ["D"] }),
      "devices/y.ts": part("y", { owns: ["D"] }),
    });
    const names = ["a", "b", "c", "x", "y"];
    const wired = (x: string, y: string) =>
      ({
        slots: Object.fromEntries(names.map((name, i) => [i + 1, slot(`./devices/${name}.ts`)])),
        patch: [
          ["x.d", `${x}.main`],
          ["y.d", `${y}.main`],
        ],
      }) satisfies RackSpec;
    const { running } = await startRack(wired("a", "b"), { baseDir: created.dir });
    const { reaches } = parts(created, running);
    const reached = async () => [await reaches("x"), await reaches("y")];
    const exchanged = await running.reload(rack("test", wired("b", "a")));
    expect(steps(exchanged)).toEqual(["x hot RACK_SWAP_REJECTED", "y hot RACK_SWAP_REJECTED"]);
    expect(exchanged[0]?.error?.message).toBe("y.d owns b, but x.d is wired to it too");
    expect(await reached()).toEqual([{ d: "a1" }, { d: "b1" }]);

    const passed = rack("test", wired("b", "c"));
    expect(steps(await running.reload(passed))).toEqual(["x hot RACK_SWAP_REJECTED"]);
    expect(await reached()).toEqual([{ d: "a1" }, { d: "c1" }]);
    expect(steps(await running.reload(passed))).toEqual([]);
    expect(await reached()).toEqual([{ d: "b1" }, { d: "c1" }]);
  });

  // `b` provides `e`, and its copy for `x` needs the port to which `a` gives another name.
  // @doc docs/guides/updates.md#hot-swaps-cold-swaps-and-restarts
  // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#not-covered
  test("a copy for a new own need that needs a port which the same edit renames comes with a second edit", async () => {
    const started = await startWith("scanned", { a: "d", b: "e < d" });
    const { created, running, serving } = started;
    const own = consumer("x", { ...USERS.x, e: "own(E)" });
    await edit(created, "scanned", { a: "store:d", b: "e < d" });
    await created.write("devices/x.ts", own);
    expect(summary(await running.reload())).toEqual([
      ...["a", "b", "y", "x"].map((name) => [name, "cold", "RACK_MANIFEST"]),
      ["x-e", "plug", "RACK_MANIFEST"],
    ]);
    expect(await serving()).toEqual(["a", "b", "a"]);
    await created.write("devices/x.ts", consumer("x", USERS.x));
    expect((await running.reload()).filter(({ error }) => error !== undefined)).toEqual([]);
    await created.write("devices/x.ts", own);
    expect(summary(await running.reload())).toEqual([
      ["x-e", "plug", null],
      ["x", "hot", null],
    ]);
    expect(await serving()).toEqual(["a", "b", "a"]);
  });

  test("a copy of a device's own follows its contract to another model, also one that names its port otherwise", async () => {
    const created = await app({
      "devices/a.ts": provider("a", "d"),
      "devices/y.ts": consumer("y", { d: "own(D)" }),
    });
    const { running } = await startRack(
      { devices: ["./devices"], roots: ["y"] },
      { baseDir: created.dir, plan: "update" },
    );
    await created.write("devices/a.ts", provider("a", "e"));
    await created.write("devices/c.ts", provider("c", "store:d"));
    expect(summary(await running.reload())).toEqual([
      ["y-d", "cold", null],
      ["y", "cold", null],
    ]);
    expect(await running.call("y.poke", "inc", "d")).toBeGreaterThan(FROM.c);
    expect(await running.reload()).toEqual([]);
  });
});

// @doc docs/guides/updates.md#changed-plans-and-edited-manifests
// @doc docs/reference/api.md#the-rack-handle
// @doc docs/reference/limits.md#supervision-and-history
// @decision .agents/decisions/261223_052414-configurations-that-ran.md#which-configuration-a-new-instance-gets
// @decision .agents/decisions/261223_052414-configurations-that-ran.md#when-a-change-is-tried-again
describe("changes of configuration", () => {
  /** The devices that `labels` names, each with its label, from the bottom up. */
  const placed = (labels: Record<string, string>): RackSpec => ({
    slots: Object.fromEntries(
      Object.entries(labels).map(([name, label], index) => [
        index + 1,
        slot(`./devices/${name}.ts`, { config: { label, under: "a.label" } }),
      ]),
    ),
  });
  const reload = async (running: RackHandle, labels: Record<string, string>) =>
    summary(await running.reload(rack("test", placed(labels))));
  const statusOf = (running: RackHandle, name: string) =>
    running.status().find((status) => status.name === name) as SlotStatus;
  /** A device's state, and what it answers. */
  const seen = async (running: RackHandle, name: string) => {
    const answer = running.call(`${name}.label`, "label", undefined);
    return [statusOf(running, name).state, await answer.catch((error) => error.code)];
  };
  /** Crashes a device, and waits until another instance serves, or the device has faulted. */
  const crash = async (running: RackHandle, name: string) => {
    const newest = running.events().at(-1)?.seq ?? 0;
    await running.injectFault(name, "crash");
    await waitFor(() => {
      const { state, firmware } = statusOf(running, name);
      const crashed = running
        .events(newest)
        .some((event) => event.type === "fault" && event.device === name);
      const serves = firmware !== null && (state === "online" || state === "degraded");
      return crashed && (serves || state === "faulted");
    }, 20_000);
  };

  test.each(["hot", "cold"] as const)(
    "a configuration with which the new instance can't start, by a %s swap, leaves the device serving with the one that it ran, which its resets keep, and each reload that brings the manifest tries it again",
    async (swap) => {
      const created = await app({
        "devices/a.ts": labelled("a", { cold: swap === "cold", refuses: "two" }),
      });
      const { running } = await startRack(placed({ a: "one" }), {
        baseDir: created.dir,
        faultInjection: true,
      });
      const failed = [["a", swap, "RACK_HOOK_FAILED"]];
      expect(await reload(running, { a: "two" })).toEqual(failed);
      expect(await seen(running, "a")).toEqual(["degraded", "a1 one"]);
      await crash(running, "a");
      expect(await seen(running, "a")).toEqual(["online", "a1 one"]);
      // A reload without a manifest compares the configurations with none.
      expect(await running.reload()).toEqual([]);
      expect(await reload(running, { a: "two" })).toEqual(failed);
      expect(await seen(running, "a")).toEqual(["degraded", "a1 one"]);
      // The configuration that runs needs no new instance, and another one replaces it.
      expect(await reload(running, { a: "one" })).toEqual([]);
      expect(await reload(running, { a: "three" })).toEqual([["a", swap, null]]);
      expect(await seen(running, "a")).toEqual(["online", "a1 three"]);
    },
  );

  test.each(["hot", "cold"] as const)(
    "after a change of configuration that failed, a restart of the device's provider with cascade starts it, by a %s swap, with the configuration that it runs, and a restart, a swap, and a rollback of the device try the new one again",
    async (swap) => {
      const of = (v: number) =>
        labelled("b", { v, cold: swap === "cold", refuses: "two", under: true });
      const created = await app({ "devices/a.ts": labelled("a"), "devices/b.ts": of(1) });
      const { running } = await startRack(placed({ a: "one", b: "one" }), {
        baseDir: created.dir,
      });
      await created.write("devices/b.ts", of(2));
      expect(summary(await running.reload())).toEqual([["b", swap, null]]);
      expect(await reload(running, { a: "one", b: "two" })).toEqual([
        ["b", swap, "RACK_HOOK_FAILED"],
      ]);
      expect(summary(await running.restart("a", { cascade: true }))).toEqual([
        ["a", "restart", null],
        ["b", swap, null],
      ]);
      expect(await seen(running, "b")).toEqual(["online", "b2 one over a1 one"]);
      for (const again of [
        () => running.restart("b"),
        () => running.swap("b"),
        () => running.rollback("b"),
      ]) {
        expect((await errorOf(again())).code).toBe("RACK_HOOK_FAILED");
        expect(await seen(running, "b")).toEqual(["degraded", "b2 one over a1 one"]);
      }
    },
  );

  // @doc docs/guides/updates.md#changed-plans-and-edited-manifests
  test("a faulted device that doesn't start either at the reload whose manifest takes its configuration back starts at a later restart", async () => {
    const created = await app({ "devices/a.ts": labelled("a", { refuses: "two" }) });
    const { running } = await startRack(placed({ a: "one" }), {
      baseDir: created.dir,
      faultInjection: true,
    });
    const failed = [["a", "hot", "RACK_HOOK_FAILED"]];
    expect(await reload(running, { a: "two" })).toEqual(failed);
    await created.write("held", "");
    await crash(running, "a");
    expect(statusOf(running, "a").state).toBe("faulted");
    expect(await reload(running, { a: "one" })).toEqual(failed);
    await rm(join(created.dir, "held"));
    expect(await reload(running, { a: "one" })).toEqual([]);
    expect(statusOf(running, "a").state).toBe("faulted");
    expect(summary(await running.restart("a"))).toEqual([["a", "restart", null]]);
    expect(await seen(running, "a")).toEqual(["online", "a1 one"]);
  });

  // Each configuration of `b` gives it a need of its own, on `a` or on `c`.
  // @doc docs/guides/devices.md#needs-from-configuration
  test("a device whose configuration computes its needs keeps them with the configuration that it runs, while a change that failed gives it others", async () => {
    const created = await app({
      "devices/a.ts": labelled("a"),
      "devices/b.ts": labelled("b", { refuses: "two", under: true }),
      "devices/c.ts": labelled("c"),
    });
    const configured = (label: string, under: string): RackSpec => ({
      slots: {
        1: slot("./devices/a.ts", { config: { label: "one" } }),
        2: slot("./devices/c.ts", { config: { label: "one" } }),
        3: slot("./devices/b.ts", { config: { label, under } }),
      },
    });
    const { running } = await startRack(configured("one", "a.label"), {
      baseDir: created.dir,
      faultInjection: true,
    });
    const edited = rack("test", configured("two", "c.label"));
    expect(summary(await running.reload(edited))).toEqual([["b", "hot", "RACK_HOOK_FAILED"]]);
    await crash(running, "b");
    expect(await seen(running, "b")).toEqual(["online", "b1 one over a1 one"]);
    const three = rack("test", configured("three", "c.label"));
    expect(summary(await running.reload(three))).toEqual([["b", "hot", null]]);
    expect(await seen(running, "b")).toEqual(["online", "b1 three over c1 one"]);
  });

  test("each reload of a scanned rack tries a configuration that failed again, and a reload of its hot-plug devices alone doesn't", async () => {
    const created = await app({ "devices/a.ts": labelled("a", { refuses: "two" }) });
    await created.write("plugins/b.ts", labelled("b"));
    const scanned = (label: string): RackSpec => ({
      devices: ["./devices"],
      hotplug: ["./plugins"],
      roots: ["a"],
      config: { a: { label }, b: { label: "one" }, c: { label: "one" } },
    });
    const { running } = await startRack(scanned("one"), { baseDir: created.dir });
    const failed = [["a", "hot", "RACK_HOOK_FAILED"]];
    expect(summary(await running.reload(rack("test", scanned("two"))))).toEqual(failed);
    await created.write("plugins/c.ts", labelled("c"));
    expect(summary(await reloadHotplug(running))).toEqual([["c", "plug", null]]);
    expect(running.history("a")).toHaveLength(1);
    expect(summary(await running.reload())).toEqual(failed);
    expect(await seen(running, "a")).toEqual(["degraded", "a1 one"]);
  });

  /** Edits the contract of `a` and `b`, and both devices, so that they are replaced together. */
  const second = async (created: TempApp, refuses?: string) => {
    await created.write("connectors.ts", CONNECTORS.replace("demo.label/v1", "demo.label/v2"));
    await created.write("devices/a.ts", labelled("a", { v: 2 }));
    await created.write("devices/b.ts", labelled("b", { v: 2, refuses, under: true }));
  };

  test("devices whose contract and configurations change together, one of which can't start, all go back to the configurations that they ran", async () => {
    const created = await app({
      "devices/a.ts": labelled("a", { refuses: "two" }),
      "devices/b.ts": labelled("b", { under: true }),
    });
    const { running } = await startRack(placed({ a: "one", b: "one" }), {
      baseDir: created.dir,
      faultInjection: true,
    });
    await second(created, "two");
    expect(await reload(running, { a: "two", b: "two" })).toEqual([
      ["a", "cold", "RACK_HOOK_FAILED"],
      ["b", "cold", "RACK_HOOK_FAILED"],
    ]);
    expect(await seen(running, "b")).toEqual(["degraded", "b1 one over a1 one"]);
    for (const name of ["a", "b"]) await crash(running, name);
    expect(await seen(running, "b")).toEqual(["online", "b1 one over a1 one"]);
  });

  // The known-good firmware of `a` doesn't start with the configuration that its new version gets.
  // @doc docs/guides/updates.md#fallback
  test("new firmware that crashes on probation falls back to the known-good firmware with the configuration that this last ran with, for one device and for devices replaced together, and the next reload tries both again", async () => {
    const created = await app({
      "devices/a.ts": labelled("a", { refuses: "two" }),
      "devices/b.ts": labelled("b", { refuses: "two", under: true }),
    });
    const { running } = await startRack(placed({ a: "one", b: "one" }), {
      baseDir: created.dir,
      faultInjection: true,
    });
    await created.write("devices/b.ts", labelled("b", { v: 2, under: true }));
    expect(await reload(running, { a: "one", b: "two" })).toEqual([["b", "hot", null]]);
    await crash(running, "b");
    expect(await seen(running, "b")).toEqual(["degraded", "b1 one over a1 one"]);
    expect(await reload(running, { a: "one", b: "two" })).toEqual([["b", "hot", null]]);
    expect(await seen(running, "b")).toEqual(["online", "b2 two over a1 one"]);
    await crash(running, "b");
    await second(created);
    const both = [
      ["a", "cold", null],
      ["b", "cold", null],
    ];
    expect(await reload(running, { a: "two", b: "two" })).toEqual(both);
    expect(await seen(running, "b")).toEqual(["online", "b2 two over a2 two"]);
    await crash(running, "a");
    expect(await seen(running, "a")).toEqual(["degraded", "a1 one"]);
    // `b` starts after `a`, which it uses.
    await waitFor(() => statusOf(running, "b").state !== "swapping");
    expect(await seen(running, "b")).toEqual(["online", "b1 one over a1 one"]);
    expect(await reload(running, { a: "two", b: "two" })).toEqual(both);
    expect(await seen(running, "b")).toEqual(["online", "b2 two over a2 two"]);
  });

  // @doc docs/guides/updates.md#fallback
  test("after a fallback, the device keeps the configuration that came back when its file is put back and a reload brings no manifest, and a restart gives it the manifest's", async () => {
    const created = await app({ "devices/a.ts": labelled("a") });
    const { running } = await startRack(placed({ a: "one" }), {
      baseDir: created.dir,
      faultInjection: true,
    });
    await created.write("devices/a.ts", labelled("a", { v: 2 }));
    expect(await reload(running, { a: "two" })).toEqual([["a", "hot", null]]);
    await crash(running, "a");
    await created.write("devices/a.ts", labelled("a"));
    expect(await running.reload()).toEqual([]);
    expect(await seen(running, "a")).toEqual(["degraded", "a1 one"]);
    expect(summary(await running.restart("a"))).toEqual([["a", "restart", null]]);
    expect(await seen(running, "a")).toEqual(["online", "a1 two"]);
  });

  // The plan of a scanned rack has the wires of the manifest's configuration.
  // @doc docs/guides/devices.md#needs-from-configuration
  test("a device that falls back with another configuration than the manifest's takes the port that this one names, alone and with its group", async () => {
    const created = await app({
      "devices/a.ts": labelled("a"),
      "devices/b.ts": labelled("b", { under: true }),
      "devices/c.ts": labelled("c"),
    });
    const scanned = (label: string, under: string): RackSpec => ({
      devices: ["./devices"],
      roots: ["a", "b", "c"],
      config: { a: { label: "one" }, b: { label, under }, c: { label: "one" } },
    });
    const { running } = await startRack(scanned("one", "a.label"), {
      baseDir: created.dir,
      plan: false,
      faultInjection: true,
    });
    const edited = rack("test", scanned("two", "c.label"));
    await created.write("devices/b.ts", labelled("b", { v: 2, under: true }));
    expect(summary(await running.reload(edited))).toEqual([["b", "hot", null]]);
    expect(await seen(running, "b")).toEqual(["online", "b2 two over c1 one"]);
    await crash(running, "b");
    expect(await seen(running, "b")).toEqual(["degraded", "b1 one over a1 one"]);
    // Now the contract between them changes too, so that they fall back together.
    await second(created);
    const results = await running.reload(edited);
    expect(results.map(({ device, error }) => [device, error]).sort()).toEqual([
      ["a", undefined],
      ["b", undefined],
      ["c", undefined],
    ]);
    expect(await seen(running, "b")).toEqual(["online", "b2 two over c1 one"]);
    await crash(running, "b");
    expect(await seen(running, "b")).toEqual(["degraded", "b1 one over a1 one"]);
  });

  // `x` starts its probation with `c`, which gains the port that it uses for `q`, so that the rack
  // keeps how `x` ran before.
  // @doc docs/guides/devices.md#needs-from-configuration
  test("a device that resets while a port that its configuration names is down goes without it, and doesn't go back to the one that its configuration before named", async () => {
    const created = await app({
      "devices/a.ts": labelled("a"),
      "devices/b.ts": labelled("b", { first: DOWN }),
      "devices/c.ts": labelled("c", { port: "other" }),
      "devices/d.ts": labelled("d"),
      "devices/x.ts": `import { device, patched } from "racku";
import { Label } from "../connectors.ts";

export default device({
  model: "x",
  needs: ({ p, q }) => ({ p: patched(Label, p), q: patched(Label, q) }),
  provides: { label: Label },
  powerOn: ({ ports: { p, q } }) => {
    const ask = (port) => port.label(undefined).catch((error) => error.code);
    return { label: { label: async () => (await ask(p)) + ", " + (await ask(q)) } };
  },
});
`,
    });
    const uses = (p: string, q: string): RackSpec => {
      const below = ["a", "b", "c", "d"].map((name) =>
        slot(`./devices/${name}.ts`, { config: { label: "one" } }),
      );
      const slots = [...below, slot("./devices/x.ts", { config: { p, q } })];
      return { slots: Object.fromEntries(slots.map((spec, i) => [i + 1, spec])) };
    };
    const { running } = await startRack(uses("a.label", "d.label"), {
      baseDir: created.dir,
      faultInjection: true,
    });
    expect(await seen(running, "x")).toEqual(["online", "a1 one, d1 one"]);
    await created.write("devices/c.ts", labelled("c"));
    const edited = rack("test", uses("b.label", "c.label"));
    expect(summary(await running.reload(edited))).toEqual([
      ["c", "hot", null],
      ["x", "hot", null],
    ]);
    expect(await seen(running, "x")).toEqual(["online", "b1 one, c1 one"]);
    await created.write("down", "");
    await crash(running, "b");
    await waitFor(() => statusOf(running, "b").state === "faulted");
    await crash(running, "x");
    expect(await seen(running, "x")).toEqual(["online", "RACK_LINK_DOWN, c1 one"]);
  });

  describe.each(["placed by hand", "scanned"] as const)("in a rack %s", (kind) => {
    /**
     * The devices that `under` names, from the bottom up, each with the address that it uses. With
     * `entry`, the manifest gives the need of `b` that device itself. With `file`, `b` has that file.
     */
    const spec = (
      label: string,
      under: Record<string, string>,
      { entry, file = "b" }: { entry?: string; file?: string } = {},
    ): RackSpec => {
      const names = Object.keys(under);
      const of = (name: string) => ({ label, under: under[name] });
      const path = (name: string) => `./devices/${name === "b" ? file : name}.ts`;
      if (kind === "scanned") {
        const config = Object.fromEntries(names.map((name) => [name, of(name)]));
        const devices = names.map((name) => slot(path(name)));
        const use: Record<string, string> = entry === undefined ? {} : { "b.under": entry };
        return { devices, roots: names, config, use };
      }
      const slots = names.map((name, index) => [index + 1, slot(path(name), { config: of(name) })]);
      const patch: [string, string][] = entry === undefined ? [] : [["b.under", `${entry}.label`]];
      return { slots: Object.fromEntries(slots), patch };
    };
    const options = { plan: false, faultInjection: true } as const;

    // The other provider of the connector isn't the one that the configuration names.
    // @doc docs/guides/updates.md#fallback
    test("a device that falls back to a configuration whose port the update took away goes without it, though another device provides the connector", async () => {
      const created = await app({
        "devices/a.ts": labelled("a"),
        "devices/c.ts": labelled("c"),
        "devices/b.ts": labelled("b", { under: true }),
      });
      const { running, rec } = await startRack(spec("one", { a: "", c: "", b: "a.label" }), {
        baseDir: created.dir,
        ...options,
      });
      await created.write("devices/b.ts", labelled("b", { v: 2, under: true }));
      const edited = rack("test", spec("one", { c: "", b: "c.label" }));
      expect(summary(await running.reload(edited))).toEqual([
        ["b", "hot", null],
        ["a", "unplug", null],
      ]);
      expect(await seen(running, "b")).toEqual(["online", "b2 one over c1 one"]);
      await crash(running, "b");
      expect(await seen(running, "b")).toEqual(["degraded", "RACK_LINK_DOWN"]);
      expect(placeWarnings(rec)).toEqual([
        "b fell back without a provider for b.under (demo.label/v1)",
      ]);
      // Once a device gives the port again, the need takes it, at the next fallback too.
      await created.write("devices/b.ts", labelled("b", { v: 3, under: true }));
      const again = rack("test", spec("one", { a: "", c: "", b: "a.label" }));
      expect(summary(await running.reload(again))).toEqual([
        ["a", "plug", null],
        ["b", "hot", null],
      ]);
      await crash(running, "b");
      expect(await seen(running, "b")).toEqual(["degraded", "b1 one over a1 one"]);
    });

    test("a device falls back to the configuration that it ran last once the device that changed with it has left the rack", async () => {
      const created = await app({
        "devices/a.ts": labelled("a"),
        "devices/c.ts": labelled("c"),
        "devices/b.ts": labelled("b", { under: true }),
      });
      const { running } = await startRack(spec("one", { a: "", c: "", b: "a.label" }), {
        baseDir: created.dir,
        ...options,
      });
      await created.write("devices/a.ts", labelled("a", { v: 2, port: "web" }));
      await running.reload(rack("test", spec("one", { a: "", c: "", b: "a.web" })));
      expect(await seen(running, "b")).toEqual(["online", "b1 one over a2 one"]);
      const left = rack("test", spec("one", { c: "", b: "c.label" }));
      expect(summary(await running.reload(left))).toEqual([
        ["b", "hot", null],
        ["a", "unplug", null],
      ]);
      await created.write("devices/b.ts", labelled("b", { v: 2, under: true }));
      expect(summary(await running.reload(left))).toEqual([["b", "hot", null]]);
      await crash(running, "b");
      expect(await seen(running, "b")).toEqual(["degraded", "b1 one over c1 one"]);
    });

    describe("a version of a device that names another port, and crashes on probation", () => {
      /**
       * Starts `b` on the port of `a`, beside `c`, with `s` above it, and replaces it by a version
       * in `file` that names the port of `c`.
       */
      const replaced = async (file: string) => {
        const created = await app({
          "devices/a.ts": labelled("a"),
          "devices/c.ts": labelled("c"),
          "devices/b.ts": labelled("b", { under: true }),
          "devices/s.ts": labelled("s", { under: true }),
        });
        const layout = { a: "", c: "", b: "a.label", s: "b.label" };
        const { running } = await startRack(spec("one", layout), {
          baseDir: created.dir,
          ...options,
        });
        const next = labelled("b", { v: 2, under: true, first: ENDS });
        await created.write(`devices/${file}.ts`, next);
        const edited = rack("test", spec("one", { ...layout, b: "c.label" }, { file }));
        expect(summary(await running.reload(edited))).toEqual([["b", "hot", null]]);
        expect(await seen(running, "b")).toEqual(["online", "b2 one over c1 one"]);
        /** Has a reload replace `name` with `source`, and `b` crash and fall back meanwhile. */
        const meanwhile = async (name: string, source: string) => {
          await created.write(`devices/${name}.ts`, source);
          const reloading = running.reload(edited);
          await waitFor(() => existsSync(join(created.dir, "starting")));
          await created.write("crash", "");
          await waitFor(() => running.history("b")[0]?.cause === "fallback");
          await rm(join(created.dir, "crash"));
          await created.write("go", "");
          return summary(await reloading);
        };
        return { created, running, meanwhile };
      };

      // @decision .agents/decisions/261223_052414-configurations-that-ran.md#when-a-change-is-tried-again
      test.each([
        ["whose file is as it was before", "b", "b1 one over c1 one"],
        ["in another file", "next", "b2 one over c1 one"],
      ])(
        "during a reload that comes to it later: it gets what the manifest gives it, %s",
        async (_, file, expected) => {
          const { created, running, meanwhile } = await replaced(file);
          if (file === "b") await created.write("devices/b.ts", labelled("b", { under: true }));
          const results = await meanwhile("a", labelled("a", { v: 2, first: STARTS }));
          expect(results).toEqual([
            ["a", "hot", null],
            ["b", "hot", null],
          ]);
          expect(await seen(running, "b")).toEqual(["online", expected]);
        },
      );

      test("during a reload that has passed it: it keeps the configuration that came back, with the port that this names", async () => {
        const { running, meanwhile } = await replaced("b");
        const results = await meanwhile("s", labelled("s", { v: 2, under: true, first: STARTS }));
        expect(results).toEqual([["s", "hot", null]]);
        expect(await seen(running, "b")).toEqual(["degraded", "b1 one over a1 one"]);
      });

      test("in another file: a restart and a swap keep the configuration that came back, with the port that this names", async () => {
        const { running } = await replaced("next");
        await crash(running, "b");
        for (const again of [() => running.restart("b"), () => running.swap("b")]) {
          await again();
          expect(await seen(running, "b")).toEqual(["online", "b1 one over a1 one"]);
        }
      });
    });

    // @doc docs/guides/updates.md#fallback
    // `c` doesn't start with the label of the edited manifests.
    // @doc docs/guides/updates.md#changed-plans-and-edited-manifests
    test("after a change whose new provider doesn't start, a swap and a restart keep the provider of a need that the manifest wires, and fail where the configuration names the new one", async () => {
      const created = await app({
        "devices/a.ts": labelled("a"),
        "devices/c.ts": labelled("c", { refuses: "two" }),
        "devices/b.ts": labelled("b", { under: true }),
      });
      const { running } = await startRack(spec("one", { a: "", b: "a.label" }), {
        baseDir: created.dir,
        ...options,
      });
      const reload = async (edited: RackSpec) =>
        summary(await running.reload(rack("test", edited))).filter(([, , code]) => code !== null);
      const failed = [
        ["c", "plug", "RACK_HOOK_FAILED"],
        ["b", "hot", "RACK_MANIFEST"],
      ];
      expect(await reload(spec("two", { a: "", c: "", b: "c.label" }))).toEqual(failed);
      expect((await errorOf(running.swap("b"))).code).toBe("RACK_MANIFEST");
      expect((await errorOf(running.restart("b"))).code).toBe("RACK_MANIFEST");
      expect(await seen(running, "b")).toEqual(["degraded", "b1 one over a1 two"]);
      const wired = spec("two", { a: "", c: "", b: "a.label" }, { entry: "c" });
      expect(await reload(wired)).toEqual(failed);
      expect(summary(await running.restart("b"))).toEqual([["b", "restart", null]]);
      await running.swap("b");
      expect(await seen(running, "b")).toEqual(["online", "b1 two over a1 two"]);
    });

    test("while the new provider is down, a swap and a restart keep the provider of a need that the manifest wires, and fail where the configuration names the new one", async () => {
      const created = await app({
        "devices/a.ts": labelled("a"),
        "devices/c.ts": labelled("c", { first: DOWN }),
        "devices/b.ts": labelled("b", { under: true }),
      });
      const { running } = await startRack(spec("one", { a: "", c: "", b: "a.label" }), {
        baseDir: created.dir,
        ...options,
      });
      await created.write("down", "");
      await crash(running, "c");
      await waitFor(() => statusOf(running, "c").state === "faulted");
      const refused = "b.under can't turn to c.label: c is down";
      const reload = async (edited: RackSpec) =>
        (await running.reload(rack("test", edited))).map(({ device, error }) => [
          device,
          error?.message,
        ]);
      expect(await reload(spec("one", { a: "", c: "", b: "c.label" }))).toEqual([["b", refused]]);
      expect((await errorOf(running.swap("b"))).message).toBe(refused);
      expect((await errorOf(running.restart("b"))).message).toBe(refused);
      expect(await seen(running, "b")).toEqual(["degraded", "b1 one over a1 one"]);
      const wired = spec("one", { a: "", c: "", b: "a.label" }, { entry: "c" });
      expect(await reload(wired)).toEqual([["b", refused]]);
      expect(summary(await running.restart("b"))).toEqual([["b", "restart", null]]);
      await running.swap("b");
      expect(await seen(running, "b")).toEqual(["online", "b1 one over a1 one"]);
      await rm(join(created.dir, "down"));
      await running.restart("c");
      expect(await reload(wired)).toEqual([]);
      expect(await seen(running, "b")).toEqual(["online", "b1 one over c1 one"]);
    });

    test("a need that the manifest itself wires keeps to the manifest through a fallback, whatever port the configuration names", async () => {
      const created = await app({
        "devices/a.ts": labelled("a"),
        "devices/c.ts": labelled("c"),
        "devices/d.ts": labelled("d"),
        "devices/b.ts": labelled("b", { under: true }),
      });
      const { running } = await startRack(
        spec("one", { a: "", c: "", b: "a.label" }, { entry: "c" }),
        {
          baseDir: created.dir,
          ...options,
        },
      );
      expect(await seen(running, "b")).toEqual(["online", "b1 one over c1 one"]);
      await created.write("devices/b.ts", labelled("b", { v: 2, under: true }));
      const edited = rack("test", spec("one", { a: "", d: "", b: "a.label" }, { entry: "d" }));
      for (const { error } of await running.reload(edited)) expect(error).toBeUndefined();
      expect(await seen(running, "b")).toEqual(["online", "b2 one over d1 one"]);
      await crash(running, "b");
      expect(await seen(running, "b")).toEqual(["degraded", "b1 one over d1 one"]);
    });

    test("a device whose need the manifest wired itself goes back to that provider once an edit has taken the entry away, with the configuration that it had there", async () => {
      const created = await app({
        "devices/a.ts": labelled("a"),
        "devices/c.ts": labelled("c"),
        "devices/b.ts": labelled("b", { under: true }),
      });
      const layout = { a: "", c: "", b: "a.label" };
      const { running } = await startRack(spec("one", layout, { entry: "c" }), {
        baseDir: created.dir,
        ...options,
      });
      expect(await seen(running, "b")).toEqual(["online", "b1 one over c1 one"]);
      await created.write("devices/b.ts", labelled("b", { v: 2, under: true }));
      await running.reload(rack("test", spec("one", layout)));
      expect(await seen(running, "b")).toEqual(["online", "b2 one over a1 one"]);
      await crash(running, "b");
      expect(await seen(running, "b")).toEqual(["degraded", "b1 one over c1 one"]);
    });

    // The second provider goes back while `b` is on probation with it alone.
    // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
    test("a device that goes back with one provider, and then with another that it turned to there, keeps the configuration from before the first update", async () => {
      const first = 'writeFileSync(new URL("../label", import.meta.url), ctx.config.label);';
      const created = await app({
        "devices/a.ts": labelled("a"),
        "devices/c.ts": counter("c", "D"),
        "devices/d.ts": counter("d", "E"),
        "devices/b.ts": labelled("b", { under: "any", first }),
      });
      const started = Bun.file(join(created.dir, "label"));
      const one = spec("one", { a: "", c: "", d: "", b: "" }, { entry: "a" });
      const { running } = await startRack(one, { baseDir: created.dir, ...options });
      await created.write("devices/c.ts", labelled("c"));
      const edited = rack("test", spec("two", { c: "", d: "", b: "" }, { entry: "c" }));
      expect((await running.reload(edited)).filter(({ error }) => error !== undefined)).toEqual([]);
      expect(await seen(running, "b")).toEqual(["online", "b1 two over c1 two"]);
      await created.write("devices/d.ts", labelled("d"));
      expect(summary(await running.reload(edited))).toEqual([["d", "hot", null]]);
      await running.injectFault("c", "crash");
      const back = (name: string) => running.history(name)[0]?.cause === "fallback";
      await waitFor(() => back("b"));
      expect(await seen(running, "b")).toEqual(["online", "b1 one over d1 two"]);
      await running.injectFault("d", "crash");
      await waitFor(() => back("d"));
      await waitFor(async () => (await seen(running, "b"))[1] === "RACK_NO_ROUTE");
      expect(await started.text()).toBe("one");
    });

    // `b` keeps its firmware: the port that its configuration names is renamed.
    // @doc docs/guides/updates.md#fallback
    test("devices replaced together fall back to the configurations from before that update, also one whose configuration alone changed, and one that proves itself keeps the new ones", async () => {
      const created = await app({
        "devices/a.ts": labelled("a"),
        "devices/b.ts": labelled("b", { under: true }),
      });
      const { running } = await startRack(spec("one", { a: "", b: "a.label" }), {
        baseDir: created.dir,
        ...options,
        probation: 1500,
      });
      await created.write("devices/a.ts", labelled("a", { v: 2, port: "web" }));
      const edited = rack("test", spec("two", { a: "", b: "a.web" }));
      await running.reload(edited);
      expect(await seen(running, "b")).toEqual(["online", "b1 two over a2 two"]);
      await crash(running, "a");
      await waitFor(() => statusOf(running, "b").state !== "swapping");
      expect(await seen(running, "b")).toEqual(["online", "b1 one over a1 one"]);
      await running.reload(edited);
      expect(await seen(running, "b")).toEqual(["online", "b1 two over a2 two"]);
      await waitFor(() => statusOf(running, "a").probationUntil === undefined, 20_000);
      // Its next version falls back to the run of now.
      await created.write("devices/b.ts", labelled("b", { v: 2, under: true }));
      expect(summary(await running.reload(edited))).toEqual([["b", "hot", null]]);
      await crash(running, "b");
      expect(await seen(running, "b")).toEqual(["degraded", "b1 two over a2 two"]);
    });

    // `b` keeps its firmware, as above, so its own crash would only have reset it.
    // @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#passive-fallback
    test("a device whose configuration alone changed comes back online with the others, also when it crashes as they fall back", async () => {
      const holds = 'while (existsSync(import.meta.dir + "/../hold")) await Bun.sleep(5);';
      const created = await app({
        "devices/a.ts": labelled("a").replace("export default", `${holds}\n\nexport default`),
        "devices/b.ts": labelled("b", { under: true, first: ENDS }),
      });
      const { running } = await startRack(spec("one", { a: "", b: "a.label" }), {
        baseDir: created.dir,
        ...options,
        probation: 60_000,
      });
      await created.write("devices/a.ts", labelled("a", { v: 2, port: "web" }));
      await running.reload(rack("test", spec("two", { a: "", b: "a.web" })));
      expect(await seen(running, "b")).toEqual(["online", "b1 two over a2 two"]);
      await created.write("hold", "");
      await running.injectFault("a", "crash");
      await waitFor(() => statusOf(running, "b").state === "swapping");
      await created.write("crash", "");
      await waitFor(() => statusOf(running, "b").firmware === null);
      await rm(join(created.dir, "crash"));
      await rm(join(created.dir, "hold"));
      await waitFor(() => running.history("b")[0]?.cause === "fallback");
      expect(await seen(running, "a")).toEqual(["degraded", "a1 one"]);
      expect(await seen(running, "b")).toEqual(["online", "b1 one over a1 one"]);
    });

    // `b` keeps its firmware, as above, so its own crash resets it. As it starts again, it has `a`
    // crash, which it calls then, and waits for it.
    // @decision .agents/decisions/261224_055131-starting-once-providers-run.md#as-several-devices-go-back
    test("a device whose configuration alone changed goes back with the others also while its reset waits for one of them", async () => {
      const calls = `if (existsSync(import.meta.dir + "/../armed")) {
      writeFileSync(import.meta.dir + "/../crash", "");
      await Bun.sleep(50);
    }
    await ctx.ports.under.label(undefined);`;
      const created = await app({
        "devices/a.ts": labelled("a"),
        "devices/b.ts": labelled("b", { under: true, first: calls }),
      });
      const { running, rec } = await startRack(spec("one", { a: "", b: "a.label" }), {
        baseDir: created.dir,
        ...options,
        probation: 60_000,
      });
      await created.write("devices/a.ts", labelled("a", { v: 2, port: "web", first: ENDS }));
      await running.reload(rack("test", spec("two", { a: "", b: "a.web" })));
      expect(await seen(running, "b")).toEqual(["online", "b1 two over a2 two"]);
      await created.write("armed", "");
      await running.injectFault("b", "crash");
      await waitFor(() => running.history("b")[0]?.cause === "fallback");
      expect(running.history().slice(0, 2)).toEqual([
        expect.objectContaining({ device: "b", cause: "fallback", ok: true }),
        expect.objectContaining({ device: "a", cause: "fallback", ok: true }),
      ]);
      expect(await seen(running, "b")).toEqual(["online", "b1 one over a1 one"]);
      const waits = "b waits for a before it starts again";
      expect(rec.logs.filter(({ message }) => message === waits)).toHaveLength(1);
    });

    // `b` keeps its firmware, as above, and `c` starts last.
    // @decision .agents/decisions/261223_052414-configurations-that-ran.md#which-configuration-a-new-instance-gets
    test("a device replaced with others that crashes while the rest of them still starts falls back with them to its configuration from before that update", async () => {
      const created = await app({
        "devices/a.ts": labelled("a"),
        "devices/b.ts": labelled("b", { under: true, first: ENDS }),
        "devices/c.ts": labelled("c", { under: true, first: STALLS }),
      });
      const { running } = await startRack(spec("one", { a: "", b: "a.label", c: "a.label" }), {
        baseDir: created.dir,
        ...options,
        probation: 60_000,
      });
      await created.write("devices/a.ts", labelled("a", { v: 2, port: "web" }));
      await created.write("stall", "");
      const edited = rack("test", spec("two", { a: "", b: "a.web", c: "a.web" }));
      const reload = running.reload(edited);
      const states = () => ["b", "c"].map((name) => statusOf(running, name).state);
      await waitFor(() => states().join(" ") === "online swapping");
      await created.write("crash", "");
      await waitFor(() => statusOf(running, "b").firmware === null);
      // @decision .agents/decisions/261227_041229-crash-after-hot-swap.md#what-an-operator-sees
      expect(states()).toEqual(["resetting", "swapping"]);
      await rm(join(created.dir, "crash"));
      await rm(join(created.dir, "stall"));
      expect(summary(await reload)).toEqual(["a", "b", "c"].map((name) => [name, "cold", null]));
      await waitFor(() => statusOf(running, "b").firmware !== null);
      expect(await seen(running, "b")).toEqual(["online", "b1 two over a2 two"]);
      await crash(running, "a");
      await waitFor(() => !states().includes("swapping"));
      expect(await seen(running, "b")).toEqual(["online", "b1 one over a1 one"]);
    });
  });

  // @doc docs/guides/updates.md#fallback
  test("in a scanned rack, a need that a use entry wires for a model by the name that the manifest gives it keeps to that entry through a fallback", async () => {
    const created = await app({
      "devices/a.ts": labelled("a"),
      "devices/c.ts": labelled("c"),
      "own/b.ts": labelled("b", { under: true }),
    });
    const config = { label: "one", under: "a.label" };
    const spec = (entry: string): RackSpec => ({
      devices: ["./devices", slot("./own/b.ts", { name: "front", config })],
      roots: ["a", "c", "front"],
      config: { a: { label: "one" }, c: { label: "one" } },
      use: { "front.under": entry },
    });
    const { running } = await startRack(spec("a"), {
      baseDir: created.dir,
      plan: false,
      faultInjection: true,
    });
    await created.write("own/b.ts", labelled("b", { v: 2, under: true }));
    const edited = rack("test", spec("c"));
    expect(summary(await running.reload(edited))).toEqual([["front", "hot", null]]);
    await crash(running, "front");
    expect(await seen(running, "front")).toEqual(["degraded", "b1 one over c1 one"]);
  });

  // @doc docs/guides/updates.md#changed-plans-and-edited-manifests
  // @doc docs/guides/updates.md#fallback
  test("after a fallback from a version in another file, a restart, a swap, and a reload without a manifest keep the file and the configuration that came back, and a reload with the manifest and a rollback try both again", async () => {
    const created = await app({
      "devices/a.ts": labelled("a", { refuses: "two" }),
      "devices/next.ts": labelled("a", { v: 2 }),
    });
    const of = (file: string, label: string): RackSpec => ({
      slots: { 1: slot(`./devices/${file}.ts`, { config: { label } }) },
    });
    const { running } = await startRack(of("a", "one"), {
      baseDir: created.dir,
      faultInjection: true,
    });
    const edited = rack("test", of("next", "two"));
    expect(summary(await running.reload(edited))).toEqual([["a", "hot", null]]);
    expect(await seen(running, "a")).toEqual(["online", "a2 two"]);
    await crash(running, "a");
    expect(await seen(running, "a")).toEqual(["degraded", "a1 one"]);
    expect(summary(await running.restart("a"))).toEqual([["a", "restart", null]]);
    await running.swap("a");
    expect(await running.reload()).toEqual([]);
    expect(await seen(running, "a")).toEqual(["online", "a1 one"]);
    for (const again of [() => running.reload(edited), () => running.rollback("a")]) {
      expect(summary(await again())).toEqual([["a", "hot", null]]);
      expect(await seen(running, "a")).toEqual(["online", "a2 two"]);
      await crash(running, "a");
      expect(await seen(running, "a")).toEqual(["degraded", "a1 one"]);
    }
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

  // The new version's configuration can't enter a child process, so the known-good firmware comes
  // back into its own only with the configuration that it had there.
  // @doc docs/guides/updates.md#fallback
  test("a version that comes with another form and configuration, and crashes on probation, falls back to the firmware, the form, and the configuration before", async () => {
    const created = await app({ "devices/keeper.ts": keeper() });
    const { running } = await startRack(placed("chassis", { label: "one" }), {
      baseDir: created.dir,
      faultInjection: true,
    });
    const before = statusOf(running).firmware;
    await created.write("devices/keeper.ts", `${keeper()}\nexport const version = 2;\n`);
    const edited = rack("test", placed("sled", { shared: new SharedArrayBuffer(8) }));
    expect(summary(await running.reload(edited))).toEqual([["keeper", "hot", null]]);
    expect((await keep(running)).pid).toBe(process.pid);
    await running.injectFault("keeper", "crash");
    await waitFor(() => statusOf(running).state === "degraded");
    const back = statusOf(running);
    expect([back.form, back.firmware]).toEqual(["chassis", before]);
    expect((await keep(running)).pid).toBe(back.pid as number);
    expect(summary(await running.reload(edited))).toEqual([["keeper", "hot", null]]);
    expect((await keep(running)).pid).toBe(process.pid);
  });

  // The keeper powers on only in the process that its configuration names.
  test.each([
    ["configuration", placed("sled", { onlyIn: 0 })],
    ["form", placed("chassis", { onlyIn: process.pid })],
  ] as const)(
    "a device that reaches its crash limit while the %s that the manifest gives it can't start stays faulted, through a restart and a swap too, until a reload whose manifest takes that back",
    async (_, edited) => {
      const created = await app({ "devices/keeper.ts": keeper() });
      const serving = placed("sled", { onlyIn: process.pid });
      const { running } = await startRack(serving, { baseDir: created.dir, faultInjection: true });
      const failed = [["keeper", "hot", "RACK_HOOK_FAILED"]];
      expect(summary(await running.reload(rack("test", edited)))).toEqual(failed);
      for (const crashes of [1, 2, 3, 4]) {
        await running.injectFault("keeper", "crash");
        const state = crashes < 4 ? "online" : "faulted";
        await waitFor(() => {
          const now = statusOf(running);
          return now.crashes === crashes && now.state === state;
        });
      }
      expect(await codeOf(running.restart("keeper"))).toBe("RACK_HOOK_FAILED");
      expect(await codeOf(running.swap("keeper"))).toBe("RACK_HOOK_FAILED");
      expect(summary(await running.reload(rack("test", edited)))).toEqual(failed);
      expect(statusOf(running).state).toBe("faulted");
      expect(summary(await running.reload(rack("test", serving)))).toEqual([
        ["keeper", "hot", null],
      ]);
      expect(await keep(running)).toEqual({ n: 1, pid: process.pid });
    },
  );

  // The fixture's guard refuses to abort the test runner's process, where the file would load if
  // the rack read it sled. A system that holds the exit back, as a handler of crash reports can,
  // fails the reading at the default hookTimeout, which lets the late exit end the child first.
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
