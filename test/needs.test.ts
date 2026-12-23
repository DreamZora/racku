/**
 * Tests for needs that a device computes from its configuration, and for needs that `patched()`
 * wires to an address: README.md, "Needs from configuration".
 *
 * @decision .agents/decisions/261118_071513-http-panel-device.md#needs-from-configuration
 */
import { afterEach, describe, expect, test } from "bun:test";
import { device, patched, RackError, type RackHandle, type RackSpec, rack, slot } from "racku";
import { errorOf, FIXTURES, type TempApp, tempApp, useRacks } from "./fixtures/app.ts";
import { Probe } from "./fixtures/connectors.ts";

const startRack = useRacks();

const apps: TempApp[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.remove()));
});

const A = slot("./devices/probe.ts", { name: "a" });
const B = slot("./devices/probe.ts", { name: "b" });
const picker = (config: Record<string, unknown>) => slot("./devices/picker.ts", { config });
const names = (running: RackHandle) => running.call("picker.picker", "names", undefined);

/** The schema of the configuration of the devices of {@link storesApp}, which takes no other. */
const STORES = "config: v.object({ stores: v.array(v.string()) }),";

/**
 * An app with the stores a and b, and with a device of a directory and a hot-plug device whose
 * needs are the stores that their configuration names, and which answer with what those say.
 */
async function storesApp(schema: string): Promise<TempApp> {
  const app = await tempApp();
  apps.push(app);
  await app.write(
    "connectors.ts",
    `import { connector, rpc } from "racku";
import * as v from "valibot";

export const Store = connector("demo.store/v1", { name: rpc(v.undefined(), v.string()) });
export const Names = connector("demo.names/v1", {
  names: rpc(v.undefined(), v.record(v.string(), v.string())),
});
`,
  );
  for (const name of ["a", "b"]) {
    await app.write(
      `devices/${name}.ts`,
      `import { device } from "racku";
import { Store } from "../connectors.ts";

export default device({
  model: "${name}",
  provides: { store: Store },
  powerOn: (ctx) => ({ store: { name: () => ctx.slot.name } }),
});
`,
    );
  }
  for (const [path, model] of Object.entries({
    "devices/fixed.ts": "fixed",
    "plugins/plug.ts": "plug",
  })) {
    await app.write(
      path,
      `import { device, patched } from "racku";
import * as v from "valibot";
import { Names, Store } from "../connectors.ts";

export const text = v.string();
export default device({
  model: "${model}",
  ${schema}
  needs: (config) =>
    Object.fromEntries(config.stores.map((store) => [store, patched(Store, store + ".store")])),
  provides: { names: Names },
  powerOn: (ctx) => ({
    names: {
      async names() {
        const names: Record<string, string> = {};
        for (const [need, port] of Object.entries(ctx.ports)) {
          names[need] = await port.name(undefined);
        }
        return names;
      },
    },
  }),
});
`,
    );
  }
  return app;
}

// @doc docs/guides/devices.md#needs-from-configuration
describe("needs from configuration", () => {
  test("a device's needs can come from its configuration, and patched() wires each to its address", async () => {
    const { running } = await startRack({
      slots: { 1: A, 2: B, 3: picker({ targets: ["b", "a"] }) },
    });
    expect(await names(running)).toEqual({ a: "a", b: "b" });
  });

  test("needs from configuration without patched() are wired as any need", async () => {
    const plain = picker({ targets: ["x"], wire: false });
    const ambiguous = await errorOf(startRack({ slots: { 1: A, 2: B, 3: plain } }));
    expect(ambiguous.message).toContain("picker.x (test.probe/v1) is ambiguous: a.probe, b.probe");
    const { running } = await startRack({ slots: { 1: A, 3: plain } });
    expect(await names(running)).toEqual({ x: "a" });
  });

  test("a patch in the manifest wins over patched()", async () => {
    const { running } = await startRack({
      slots: { 1: A, 2: B, 3: picker({ targets: ["a"] }) },
      patch: [["picker.a", "b.probe"]],
    });
    expect(await names(running)).toEqual({ a: "b" });
  });

  test("a reload with new configuration wires the needs the device computes from it", async () => {
    const placed = (targets: string[]) => ({ slots: { 1: A, 2: B, 3: picker({ targets }) } });
    const { running } = await startRack(placed(["a"]));
    expect(await names(running)).toEqual({ a: "a" });
    const results = await running.reload(rack("test", placed(["a", "b"])));
    expect(results.map((result) => [result.device, result.error])).toEqual([["picker", undefined]]);
    expect(await names(running)).toEqual({ a: "a", b: "b" });
  });

  test("a needs function that throws, or returns something that isn't needs, fails with RACK_INVALID_CONFIG", async () => {
    const thrown = await errorOf(startRack({ slots: { 1: picker({ fail: true }) } }));
    expect(thrown.code).toBe("RACK_INVALID_CONFIG");
    expect(thrown.message).toContain("no needs today");
    const bad = await errorOf(startRack({ slots: { 1: picker({ bad: true }) } }));
    expect(bad.code).toBe("RACK_INVALID_CONFIG");
    expect(bad.message).toContain("needs.x");
  });

  test("in a scanned rack, patched() pulls in the model its address names, unless a use entry for the need picks another", async () => {
    const app = await tempApp(["connectors.ts", "devices/probe.ts", "devices/picker.ts"], FIXTURES);
    apps.push(app);
    const scanned = (use: Record<string, string>) =>
      startRack(
        {
          devices: ["./devices", slot("./devices/probe.ts", { name: "other" })],
          roots: ["picker"],
          config: { picker: { targets: ["other"] } },
          use,
        },
        { baseDir: app.dir, plan: false },
      );
    const pulled = await scanned({});
    expect(pulled.running.status().map((s) => s.name)).toEqual(["other", "picker"]);
    expect(await names(pulled.running)).toEqual({ other: "other" });
    // A use entry keyed by the connector id doesn't change a need that patched() wires.
    const byConnector = await scanned({ "test.probe/v1": "probe" });
    expect(await names(byConnector.running)).toEqual({ other: "other" });
    const byNeed = await scanned({ "picker.other": "probe" });
    expect(await names(byNeed.running)).toEqual({ other: "probe" });
  });

  // The rack learns the model, by which `config` names the configuration, from a first reading of the
  // file, in which these needs can't be computed yet: with a schema, that refuses it, and without
  // one, the function fails.
  test.each([
    ["sled", "a schema that takes no other"],
    ["sled", "no schema"],
    ["chassis", "a schema that takes no other"],
  ])(
    "in a scanned rack, a %s device of a directory, and of a hot-plug directory, whose needs only the configuration in config can give, has them, with %s",
    async (form, schema) => {
      const app = await storesApp(schema === "no schema" ? "" : STORES);
      const spec = (stores: string[]): RackSpec => ({
        devices: ["./devices"],
        roots: ["fixed"],
        hotplug: ["./plugins"],
        config: { fixed: { stores }, plug: { stores: ["b"] } },
        chassis: form === "chassis" ? ["."] : [],
      });
      const { running, rec } = await startRack(spec(["a"]), { baseDir: app.dir, plan: "update" });
      const names = (name: string) => running.call(`${name}.names`, "names", undefined);
      expect(running.status().map((status) => status.name)).toEqual(["a", "fixed"]);
      expect(await names("fixed")).toEqual({ a: "a" });
      // A hot-plug device pulls no model in, so the plan has none for its need yet.
      expect(
        rec.logs.filter(({ level }) => level === "warn").map(({ message }) => message),
      ).toEqual([expect.stringMatching(/^plugins.plug\.ts left out: /)]);
      const results = await running.reload(rack("test", spec(["b"])));
      expect(results.map(({ device, mode, error }) => [device, mode, error?.message])).toEqual([
        ["b", "plug", undefined],
        ["plug", "plug", undefined],
        ["fixed", "hot", undefined],
        ["a", "unplug", undefined],
      ]);
      expect([await names("fixed"), await names("plug")]).toEqual([{ b: "b" }, { b: "b" }]);
    },
  );

  // A file that a directory holds and a spec also names is one model, in either order.
  test("in a scanned rack, the configuration of a spec gives the needs of its file's device, also when a directory holds the file, and config wins over it", async () => {
    const app = await storesApp(STORES);
    const spec = slot("./devices/fixed.ts", { config: { stores: ["a"] } });
    const named = slot("./devices/fixed.ts", { name: "fixed", config: { stores: ["a"] } });
    for (const [devices, config, store] of [
      [["./devices", spec], {}, "a"],
      [[spec, "./devices"], {}, "a"],
      [["./devices", named], {}, "a"],
      [["./devices", spec], { fixed: { stores: ["b"] } }, "b"],
    ] as const) {
      const { running } = await startRack(
        { devices, roots: ["fixed"], config },
        { baseDir: app.dir, plan: false },
      );
      expect(running.status().map((status) => status.name)).toEqual([store, "fixed"]);
      expect(await running.call("fixed.names", "names", undefined)).toEqual({ [store]: store });
      await running.stop();
    }
  });

  test("in a scanned rack, a device whose needs can't be computed without a configuration fails the start when config gives it none, and a hot-plug device is left out", async () => {
    const app = await storesApp(STORES);
    const refused = await errorOf(
      startRack({ devices: ["./devices"], roots: ["fixed"] }, { baseDir: app.dir, plan: false }),
    );
    expect(refused.code).toBe("RACK_MANIFEST");
    expect(refused.message).toContain("fixed.ts: fixed: invalid config: ");
    const { running, rec } = await startRack(
      {
        devices: ["./devices/a.ts"].map((file) => slot(file)),
        hotplug: ["./plugins"],
        roots: ["a"],
      },
      { baseDir: app.dir, plan: false },
    );
    expect(running.status().map((status) => status.name)).toEqual(["a"]);
    expect(rec.logs.filter(({ level }) => level === "warn").map(({ message }) => message)).toEqual([
      expect.stringMatching(/^plugins.plug\.ts left out: .*plug: invalid config: /),
    ]);
  });

  test("patched() takes a <device>.<port> address", () => {
    expect(patched(Probe, "a.probe")).toMatchObject({ connector: Probe, address: "a.probe" });
    for (const address of ["a", "a.b.c", ".probe", "a."]) {
      expect(() => patched(Probe, address)).toThrow(RackError);
    }
  });

  test("device() keeps a needs function for boot, and declares no needs of its own", () => {
    const def = device({ model: "m", needs: () => ({ p: Probe }) });
    expect(Object.keys(def.needs)).toEqual([]);
    expect(def.needsOf?.(undefined)).toEqual({ p: Probe });
  });
});
