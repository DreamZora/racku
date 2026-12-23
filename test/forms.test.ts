/**
 * Tests of the switch of the parity run, `test/fixtures/forms.ts`, in the run's own process: the
 * values of `RACKU_TEST_FORM`, the forms that it gives the devices of a rack, of a plug, and of a
 * reload, its checks of `status()` after an operation and at the rack's `power` events, with a
 * stub of a rack's handle, the racks that `racksIn()` of `test/fixtures/app.ts` starts through it
 * in each pass, and the order in which its hooks report what the checks find, which a fixture
 * file that `bun test` runs holds.
 *
 * @decision .agents/decisions/261211_024803-chassis-parity-in-ci.md#the-switch
 * @decision .agents/decisions/261211_024803-chassis-parity-in-ci.md#tests
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type RackEvent,
  type RackHandle,
  type RackManifest,
  type RackSpec,
  rack,
  type SlotSpec,
  type SlotStatus,
  slot,
} from "racku";
import { httpPanel, memkv, sqlite } from "racku/std";
import { ROOT, racksIn } from "./fixtures/app.ts";
import {
  CheckedRack,
  checkAtEvent,
  convertPlug,
  convertRack,
  convertReload,
  Findings,
  type FormRecord,
  type Given,
  type Pass,
  readTestForm,
  sourceKey,
  wrongSlot,
} from "./fixtures/forms.ts";

const BASE = join(ROOT, "test", "fixtures");
const PASSES: Pass[] = ["chassis", "alternate"];

/** A manifest that `rack()` makes, for the tests that name a checked rack `rack`. */
const manifestOf = (spec: RackSpec): RackManifest => rack("test", spec);

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** The form that each slot's spec of a placed rack gives, by slot, `-` for none. */
function formsOf(spec: RackSpec): Record<string, string> {
  return Object.fromEntries(
    Object.entries(spec.slots ?? {}).map(([u, mounted]) => [u, mounted.form ?? "-"]),
  );
}

/** A slot of `status()`, in `form`, with an instance of `firmware` unless it is `null`. */
function slotStatus(
  u: number,
  name: string,
  form: "sled" | "chassis",
  options: { pid?: number; firmware?: string | null } = {},
): SlotStatus {
  const firmware = options.firmware === undefined ? "f1" : options.firmware;
  const status: SlotStatus = {
    name,
    model: name,
    u,
    height: 1,
    state: firmware === null ? "faulted" : "online",
    firmware,
    source: join(BASE, "devices", `${name}.ts`),
    inFlight: 0,
    crashes: 0,
    knownGood: firmware,
    watchdogs: [],
    stuck: [],
    listeners: [],
  };
  if (form === "chassis") status.form = "chassis";
  const pid = options.pid ?? (form === "chassis" && firmware !== null ? 4000 + u : undefined);
  if (pid !== undefined) status.pid = pid;
  return status;
}

/**
 * A stub of a rack's handle: `status()` answers its slots, `plug()` mounts a slot in the form
 * that its spec gives, unless `plugAs` says otherwise, and emits its `power` event, `reload()`
 * mounts a placed manifest's slots in the forms that their specs give, unless `reloadAs` says
 * otherwise for a device, and emits a `power` event for each device that it adds or whose form it
 * changes, and `emit()` delivers an event to its listeners, dropping what they throw, as the rack
 * does. A device of a spec without a name takes the name of its file.
 */
class Stub {
  slots: SlotStatus[];
  readonly plugged: Array<[number, SlotSpec]> = [];
  plugAs: "sled" | "chassis" | undefined;
  readonly reloaded: Array<RackManifest | undefined> = [];
  readonly reloadAs = new Map<string, "sled" | "chassis">();
  /** The slots at which a reload leaves devices, by name, in the place of the manifest's. */
  readonly reloadAt = new Map<string, number>();
  readonly #listeners = new Set<(event: RackEvent) => void>();
  readonly handle: RackHandle;

  constructor(slots: SlotStatus[]) {
    this.slots = slots;
    const refuse = () => Promise.reject(new Error("not in the stub"));
    this.handle = {
      status: () => this.slots.map((entry) => ({ ...entry })),
      subscribe: (listener) => {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
      },
      plug: async (u, spec) => {
        this.plugged.push([u, spec]);
        const name = spec.name ?? "plugged";
        const form = this.plugAs ?? spec.form ?? "sled";
        this.slots = [...this.slots, slotStatus(u, name, form, { firmware: "f9" })].sort(
          (a, b) => a.u - b.u,
        );
        this.emit({ type: "power", device: name, firmware: "f9", state: "on" });
      },
      reload: async (manifest) => {
        this.reloaded.push(manifest);
        // A reload without a manifest, or of a scanned rack, keeps the stub's slots.
        if (manifest === undefined || manifest.scan !== undefined) return [];
        const before = new Map(this.slots.map((status) => [status.name, status]));
        this.slots = manifest.slots.map(({ u, spec }) => {
          const name = spec.name ?? basename(String(spec.source), ".ts");
          const form = this.reloadAs.get(name) ?? spec.form ?? "sled";
          return slotStatus(this.reloadAt.get(name) ?? u, name, form, {
            firmware: before.get(name)?.firmware ?? "f9",
          });
        });
        for (const status of this.slots) {
          const was = before.get(status.name);
          if (was !== undefined && was.form === status.form) continue;
          this.emit({ type: "power", device: status.name, firmware: "f9", state: "on" });
        }
        return [];
      },
      stop: async () => {
        this.slots = [];
      },
      call: refuse,
      restart: refuse,
      rollback: refuse,
      history: () => [],
      events: () => [],
      swap: refuse,
      unplug: refuse,
      metrics: refuse,
      injectFault: refuse,
    };
  }

  emit(event: RackEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // The rack drops what its listeners throw.
      }
    }
  }
}

describe("the values of RACKU_TEST_FORM", () => {
  test("unset and sled give the sled pass, and chassis and alternate their passes", () => {
    expect([undefined, "sled", "chassis", "alternate"].map(readTestForm)).toEqual([
      "sled",
      "sled",
      "chassis",
      "alternate",
    ]);
  });

  test("any other value throws, naming the variable and its values", () => {
    for (const value of ["", "Chassis", "alternating", "sled "]) {
      expect(() => readTestForm(value)).toThrow(
        `RACKU_TEST_FORM must be unset, sled, chassis, or alternate, not ${JSON.stringify(value)}`,
      );
    }
  });
});

describe("the forms that the switch gives", () => {
  test.each(PASSES)(
    "in the %s pass, a placed rack's specs are made again with the form of their places, and keep their sources, names, and configurations",
    (pass) => {
      const config = { n: 1 };
      const spec: RackSpec = {
        slots: {
          3: slot("./devices/relay.ts"),
          1: slot("./devices/probe.ts", { name: "p", config }),
        },
        patch: [["relay.target", "p.probe"]],
      };
      const { spec: converted, given } = convertRack(spec, pass, BASE);
      expect(formsOf(converted)).toEqual({
        1: "chassis",
        3: pass === "chassis" ? "chassis" : "sled",
      });
      expect(converted.slots?.[1]).toMatchObject({
        source: "./devices/probe.ts",
        name: "p",
        config,
      });
      expect(converted.patch).toEqual(spec.patch);
      expect(given).toEqual({
        kind: "placed",
        slots: new Map([
          [1, { form: "chassis", source: join(BASE, "devices", "probe.ts"), name: "p" }],
          [
            3,
            {
              form: pass === "chassis" ? "chassis" : "sled",
              source: join(BASE, "devices", "relay.ts"),
              name: undefined,
            },
          ],
        ]),
      });
      // The rack's own manifest takes the specs, which carry their forms.
      expect(
        rack("test", converted).slots.map((entry): string | undefined => entry.spec.form),
      ).toEqual(Object.values(formsOf(converted)));
    },
  );

  test.each(PASSES)(
    "in the %s pass, the standard devices' specs get forms too, with their sources",
    (pass) => {
      const port = 0;
      const spec: RackSpec = {
        slots: { 1: memkv(), 2: sqlite({ path: ":memory:" }), 4: httpPanel({ port, routes: {} }) },
      };
      const { spec: converted } = convertRack(spec, pass, BASE);
      expect(formsOf(converted)).toEqual(
        pass === "chassis"
          ? { 1: "chassis", 2: "chassis", 4: "chassis" }
          : { 1: "chassis", 2: "sled", 4: "chassis" },
      );
      for (const u of [1, 2, 4] as const) {
        expect(String(converted.slots?.[u]?.source)).toBe(String(spec.slots?.[u]?.source));
        expect(converted.slots?.[u]?.config).toBe(spec.slots?.[u]?.config);
      }
    },
  );

  test("the alternating pass gives chassis and sled in turn, by the order of the slots from the lowest", () => {
    const of = (...us: number[]) =>
      formsOf(
        convertRack(
          { slots: Object.fromEntries(us.map((u) => [u, slot(`./devices/d${u}.ts`)])) },
          "alternate",
          BASE,
        ).spec,
      );
    expect(of(1, 3)).toEqual({ 1: "chassis", 3: "sled" });
    expect(of(1, 2, 4)).toEqual({ 1: "chassis", 2: "sled", 4: "chassis" });
    expect(of(7)).toEqual({ 7: "chassis" });
  });

  test.each(PASSES)(
    "in the %s pass, a scanned rack gets the chassis path . and chassis specs",
    (pass) => {
      const spec: RackSpec = {
        devices: ["./devices", slot("./devices/probe.ts", { name: "p" }), memkv()],
        roots: ["p"],
      };
      const { spec: converted, given } = convertRack(spec, pass, BASE);
      expect(given).toEqual({ kind: "scanned" });
      expect(converted).toMatchObject({ chassis: ["."], roots: ["p"] });
      expect(
        converted.devices?.map((entry) => (typeof entry === "string" ? entry : entry.form)),
      ).toEqual(["./devices", "chassis", "chassis"]);
    },
  );

  test.each(PASSES)(
    "in the %s pass, a rack that states a form stays as its test wrote it, and isn't checked",
    (pass) => {
      const states: RackSpec[] = [
        {
          slots: { 1: slot("./devices/probe.ts", { form: "sled" }), 2: slot("./devices/relay.ts") },
        },
        { slots: { 1: slot("./devices/probe.ts", { form: "chassis" }) } },
        { devices: ["./devices"], chassis: ["devices/probe.ts"] },
        // An empty list states sled, where rack() makes the same manifest of it as of none.
        { devices: ["./devices"], chassis: [] },
        { devices: [slot("./devices/probe.ts", { form: "sled" })] },
      ];
      for (const spec of states)
        expect(convertRack(spec, pass, BASE)).toEqual({ spec, given: undefined });
    },
  );

  test.each(PASSES)(
    "in the %s pass, a spec that the manifest refuses is left as it is, so that the rack refuses it as on sled",
    (pass) => {
      const refused: RackSpec[] = [
        { slots: { 1: "./devices/probe.ts" as unknown as SlotSpec } },
        { slots: { 0: slot("./devices/probe.ts") } },
        { slots: { 1: slot("./devices/probe.ts") }, chassis: ["."] } as unknown as RackSpec,
        { devices: [] },
      ];
      for (const spec of refused) {
        expect(convertRack(spec, pass, BASE)).toEqual({ spec, given: undefined });
        expect(() => rack("test", spec)).toThrow();
      }
    },
  );

  test.each(PASSES)(
    "in the %s pass, a plug into a placed rack takes the form of its place among the rack's slots, and one into a scanned rack chassis",
    (pass) => {
      const spec = slot("./devices/counter.ts", { name: "c" });
      const below = convertPlug(1, spec, pass, "placed", [2, 4], BASE);
      expect([below.spec, below.given]).toEqual([
        expect.objectContaining({ form: "chassis", name: "c" }),
        { form: "chassis", source: join(BASE, "devices", "counter.ts"), name: "c" },
      ]);
      const between = convertPlug(3, spec, pass, "placed", [2, 4], BASE);
      expect((between.spec as SlotSpec).form).toBe(pass === "chassis" ? "chassis" : "sled");
      const scanned = convertPlug(3, spec, pass, "scanned", [1, 2, 4, 5], BASE);
      expect([(scanned.spec as SlotSpec).form, scanned.given]).toEqual(["chassis", "chassis"]);
      const stated = slot("./devices/counter.ts", { form: "sled" });
      expect(convertPlug(1, stated, pass, "placed", [], BASE)).toEqual({
        spec: stated,
        given: "stated",
      });
      expect(convertPlug(1, "x", pass, "placed", [], BASE)).toEqual({
        spec: "x",
        given: undefined,
      });
    },
  );

  test("a reload that moves a device that runs, adds one below it, and keeps another by its name with another source: the devices that run keep their forms, and the new ones take the forms of their places", () => {
    // In the alternating pass, p ran chassis in U1 and q sled in U2.
    const records = new Map<string, FormRecord>([
      ["p", { form: "chassis", source: join(BASE, "devices", "p.ts"), name: undefined }],
      ["q", { form: "sled", source: join(BASE, "devices", "q.ts"), name: "q" }],
    ]);
    const manifest = rack("test", {
      slots: {
        1: slot("./devices/n.ts"),
        2: slot("./devices/p.ts"),
        3: slot("./devices/q2.ts", { name: "q" }),
        5: slot("./devices/m.ts"),
      },
    });
    const forms = (pass: Pass) => {
      const converted = convertReload(manifest, pass, records, BASE);
      if (converted.given === undefined || converted.given === "stated") throw new Error("left");
      return (converted.manifest as typeof manifest).slots.map((entry) => [
        entry.u,
        entry.spec.form,
      ]);
    };
    // By their places, the forms would be chassis, sled, chassis, and sled.
    expect(forms("alternate")).toEqual([
      [1, "chassis"],
      [2, "chassis"],
      [3, "sled"],
      [5, "sled"],
    ]);
    // In the chassis pass, the devices that run are chassis, and so is every new one.
    for (const record of records.values()) record.form = "chassis";
    expect(forms("chassis").map(([, form]) => form)).toEqual(Array(4).fill("chassis"));
    // A manifest that states a form, or that isn't one, stays as it is.
    const stated = rack("test", { slots: { 1: slot("./devices/p.ts", { form: "chassis" }) } });
    expect(convertReload(stated, "alternate", records, BASE)).toEqual({
      manifest: stated,
      given: "stated",
    });
    expect(convertReload({}, "alternate", records, BASE)).toEqual({
      manifest: {},
      given: undefined,
    });
    // A scanned manifest is chassis throughout, with the rest of it kept.
    const scanned = convertReload(
      rack("test", {
        devices: ["./devices"],
        hotplug: ["./plugins"],
        roots: ["p"],
        use: {},
        config: { p: 1 },
      }),
      "alternate",
      records,
      BASE,
    );
    expect(scanned.given).toEqual({ kind: "scanned" });
    expect((scanned.manifest as typeof manifest).scan).toMatchObject({
      devices: ["./devices"],
      hotplug: ["plugins"],
      chassis: ["."],
      roots: ["p"],
      config: { p: 1 },
    });
  });

  test("a source resolves against the base directory, and a file: URL to its path", () => {
    const path = join(BASE, "devices", "p.ts");
    expect(sourceKey("./devices/p.ts", BASE)).toBe(path);
    expect(sourceKey(pathToFileURL(path), ROOT)).toBe(path);
  });
});

describe("the checks", () => {
  test("a slot that reports another form, a chassis slot that runs an instance without a pid, and a sled slot with one are wrong, naming the slot, its form, and the form recorded", () => {
    expect(wrongSlot(slotStatus(1, "a", "sled"), "chassis")).toBe(
      'slot U1 "a" reports sled, where chassis is recorded',
    );
    expect(wrongSlot(slotStatus(3, "b", "chassis"), "sled")).toBe(
      'slot U3 "b" reports chassis, where sled is recorded',
    );
    const pidless = slotStatus(1, "a", "chassis");
    delete pidless.pid;
    expect(wrongSlot(pidless, "chassis")).toBe(
      'slot U1 "a" reports chassis, as recorded, and runs an instance without a pid',
    );
    expect(wrongSlot(slotStatus(2, "c", "sled", { pid: 77 }), "sled")).toBe(
      'slot U2 "c" reports sled, as recorded, with pid 77',
    );
    // As the switch gave them: a chassis slot with no instance has no pid.
    expect(wrongSlot(slotStatus(1, "a", "chassis"), "chassis")).toBeUndefined();
    expect(wrongSlot(slotStatus(1, "a", "chassis", { firmware: null }), "chassis")).toBeUndefined();
    expect(wrongSlot(slotStatus(1, "a", "sled"), "sled")).toBeUndefined();
  });

  test("at a power event, a slot that status() lacks, or whose firmware isn't the event's, is wrong too", () => {
    const slots = [slotStatus(1, "a", "chassis"), slotStatus(3, "b", "sled", { firmware: "f2" })];
    expect(checkAtEvent(slots, { device: "c", firmware: "f1" }, "chassis")).toBe(
      'status() lacks the slot of "c", whose instance of firmware f1 powered on',
    );
    expect(checkAtEvent(slots, { device: "b", firmware: "f3" }, "sled")).toBe(
      'slot U3 "b" reports firmware f2, where the power event has f3',
    );
    expect(checkAtEvent(slots, { device: "b", firmware: "f3" }, "chassis")).toBe(
      'slot U3 "b" reports firmware f2, where the power event has f3, and reports sled, where chassis is recorded',
    );
    expect(checkAtEvent(slots, { device: "a", firmware: "f1" }, "chassis")).toBeUndefined();
  });

  /** A rack of a stub through the switch, as `useFormSwitch()` starts one. */
  function checked(pass: Pass, slots: SlotStatus[], given: Given) {
    const stub = new Stub(slots);
    const findings = new Findings();
    const rack = new CheckedRack(stub.handle, pass, given, BASE, findings, "rack 1");
    return { stub, findings, rack };
  }

  const placed = (...slots: Array<[number, "sled" | "chassis", string]>): Given => ({
    kind: "placed",
    slots: new Map(
      slots.map(([u, form, name]) => [
        u,
        { form, source: join(BASE, "devices", `${name}.ts`), name: undefined },
      ]),
    ),
  });

  test.each(PASSES)(
    "in the %s pass, a status as the switch gave it passes the check after the start, and one whose slot reports another form throws, naming it",
    (pass) => {
      const given = placed([1, "chassis", "a"], [3, pass === "chassis" ? "chassis" : "sled", "b"]);
      const second = pass === "chassis" ? "chassis" : "sled";
      const good = checked(
        pass,
        [slotStatus(1, "a", "chassis"), slotStatus(3, "b", second)],
        given,
      );
      good.rack.started(given);
      expect([...good.rack.records.keys()]).toEqual(["a", "b"]);
      const bad = checked(pass, [slotStatus(1, "a", "sled"), slotStatus(3, "b", second)], given);
      expect(() => bad.rack.started(given)).toThrow(
        `the ${pass} pass: rack 1, after the start:\n  slot U1 "a" reports sled, where chassis is recorded`,
      );
    },
  );

  test.each(PASSES)(
    "in the %s pass, a power event whose slot reports another form, lacks from status(), or has another firmware leaves a finding, and one as the switch gave it none",
    (pass) => {
      const given = placed([1, "chassis", "a"]);
      const { stub, findings, rack } = checked(pass, [slotStatus(1, "a", "chassis")], given);
      rack.started(given);
      stub.emit({ type: "power", device: "a", firmware: "f1", state: "on" });
      stub.emit({ type: "power", device: "a", firmware: "f1", state: "off" });
      expect(findings.empty).toBe(true);
      stub.slots = [slotStatus(1, "a", "sled")];
      stub.emit({ type: "power", device: "a", firmware: "f1", state: "on" });
      stub.slots = [];
      stub.emit({ type: "power", device: "a", firmware: "f1", state: "on" });
      stub.slots = [slotStatus(1, "a", "chassis", { firmware: "f2" })];
      stub.emit({ type: "power", device: "a", firmware: "f3", state: "on" });
      expect(findings.take()).toEqual([
        'rack 1: at a power event, slot U1 "a" reports sled, where chassis is recorded (and 2 later checks found it wrong)',
      ]);
      expect(findings.empty).toBe(true);
      // Each finding is kept for its device, the first of them with the number of later ones.
      stub.slots = [];
      stub.emit({ type: "power", device: "a", firmware: "f1", state: "on" });
      expect(findings.take()).toEqual([
        'rack 1: at a power event, status() lacks the slot of "a", whose instance of firmware f1 powered on',
      ]);
      stub.slots = [slotStatus(1, "a", "chassis", { firmware: "f2" })];
      stub.emit({ type: "power", device: "a", firmware: "f3", state: "on" });
      expect(findings.take()).toEqual([
        'rack 1: at a power event, slot U1 "a" reports firmware f2, where the power event has f3',
      ]);
    },
  );

  test("the check when the test ends keeps what it finds for every slot of a rack that still runs, and a stopped rack has none", async () => {
    const given = placed([1, "chassis", "a"], [3, "sled", "b"]);
    const { stub, findings, rack } = checked(
      "alternate",
      [slotStatus(1, "a", "chassis"), slotStatus(3, "b", "sled")],
      given,
    );
    rack.started(given);
    stub.slots = [slotStatus(1, "a", "chassis"), slotStatus(3, "b", "chassis")];
    rack.checkAtEnd();
    expect(findings.take()).toEqual([
      'rack 1: when the test ended, slot U3 "b" reports chassis, where sled is recorded',
    ]);
    await stub.handle.stop();
    rack.checkAtEnd();
    expect(findings.empty).toBe(true);
  });

  test("a device that no record names yet is checked when its plug resolves, not at its power event", async () => {
    const given = placed([2, "chassis", "a"], [4, "sled", "b"]);
    const slots = () => [slotStatus(2, "a", "chassis"), slotStatus(4, "b", "sled")];
    // Below a, the plug takes chassis; a stub that mounts it sled fails the plug's check.
    const wrong = checked("alternate", slots(), given);
    wrong.rack.started(given);
    wrong.stub.plugAs = "sled";
    await expect(wrong.rack.handle.plug(1, slot("./devices/c.ts", { name: "c" }))).rejects.toThrow(
      'the alternate pass: rack 1, after plug(1):\n  slot U1 "c" reports sled, where chassis is recorded',
    );
    expect(wrong.stub.plugged.map(([u, spec]) => [u, spec.form])).toEqual([[1, "chassis"]]);
    expect(wrong.findings.empty).toBe(true);
    // Between them, it takes sled, which the stub gives it, and the check passes.
    const right = checked("alternate", slots(), given);
    right.rack.started(given);
    await right.rack.handle.plug(3, slot("./devices/d.ts", { name: "d" }));
    expect(right.stub.plugged.map(([u, spec]) => [u, spec.form])).toEqual([[3, "sled"]]);
    expect(right.rack.records.get("d")?.form).toBe("sled");
    expect(right.findings.empty).toBe(true);
  });

  test("an unplug event without an error drops the device's record, so that a device plugged under its name in another form is checked when its plug resolves; one with an error keeps it", async () => {
    const given = placed([2, "chassis", "a"], [4, "sled", "b"]);
    const { stub, findings, rack } = checked(
      "alternate",
      [slotStatus(2, "a", "chassis"), slotStatus(4, "b", "sled")],
      given,
    );
    rack.started(given);
    const unplugged = (error?: { code: string; message: string }): RackEvent => ({
      type: "swap",
      device: "b",
      action: "unplug",
      mode: "unplug",
      from: "f1",
      to: null,
      ...(error === undefined ? {} : { error }),
    });
    stub.emit(unplugged({ code: "RACK_SWAP_REJECTED", message: "in use" }));
    expect(rack.records.get("b")?.form).toBe("sled");
    stub.slots = [slotStatus(2, "a", "chassis")];
    stub.emit(unplugged());
    expect(rack.records.has("b")).toBe(false);
    // b comes back below a, where it takes chassis: its power event finds no record of sled.
    await rack.handle.plug(1, slot("./devices/b.ts", { name: "b" }));
    expect(findings.empty).toBe(true);
    expect(rack.records.get("b")?.form).toBe("chassis");
    // With the record kept, the same plug's power event would have been checked against sled.
    const kept = checked(
      "alternate",
      [slotStatus(2, "a", "chassis"), slotStatus(4, "b", "sled")],
      given,
    );
    kept.rack.started(given);
    kept.stub.emit(unplugged({ code: "RACK_SWAP_REJECTED", message: "in use" }));
    kept.stub.slots = [slotStatus(2, "a", "chassis")];
    await kept.rack.handle.plug(1, slot("./devices/b.ts", { name: "b" }));
    expect(kept.findings.take()).toEqual([
      'rack 1: at a power event, slot U1 "b" reports chassis, where sled is recorded',
    ]);
  });

  // The rack started in the forms of the pass, so a test of a change of form would check another
  // change than its title says.
  // @decision .agents/decisions/261222_235446-chassis-passes-in-jobs-of-their-own.md#a-test-whose-title-names-a-form-states-it
  test("a plug that states a form, in a rack whose start stated none, fails before it plugs, saying where to state it", async () => {
    const given = placed([1, "chassis", "a"]);
    const { stub, rack } = checked("chassis", [slotStatus(1, "a", "chassis")], given);
    rack.started(given);
    await expect(
      rack.handle.plug(2, slot("./devices/s.ts", { name: "s", form: "sled" })),
    ).rejects.toThrow(
      "the chassis pass: rack 1: plug(2) states a form, and the rack's start stated none, so its devices run in the forms of the pass. State the form where the rack starts: form in a slot's spec, such as \"sled\", or chassis in a scanned rack's, where [] states sled",
    );
    expect(stub.plugged).toEqual([]);
  });

  /** The given of a placed rack of `p` in U1, `chassis`, unnamed, and `q` in U2, `sled`, named. */
  const pq: Given = {
    kind: "placed",
    slots: new Map([
      [1, { form: "chassis", source: join(BASE, "devices", "p.ts"), name: undefined }],
      [2, { form: "sled", source: join(BASE, "devices", "q.ts"), name: "q" }],
    ]),
  };
  const pqSlots = () => [slotStatus(1, "p", "chassis"), slotStatus(2, "q", "sled")];

  test("in the alternating pass, a reload that moves a device that runs, adds one below it, keeps another by its name, and adds one above them records the forms of the new ones by their places, keeps the others', and checks every slot", async () => {
    const { stub, findings, rack } = checked("alternate", pqSlots(), pq);
    rack.started(pq);
    await rack.handle.reload(
      manifestOf({
        slots: {
          1: slot("./devices/n.ts"),
          2: slot("./devices/p.ts"),
          3: slot("./devices/q2.ts", { name: "q" }),
          5: slot("./devices/m.ts"),
        },
      }),
    );
    expect(stub.reloaded[0]?.slots.map((entry) => [entry.u, entry.spec.form])).toEqual([
      [1, "chassis"],
      [2, "chassis"],
      [3, "sled"],
      [5, "sled"],
    ]);
    expect([...rack.records.entries()].map(([name, record]) => [name, record.form]).sort()).toEqual(
      [
        ["m", "sled"],
        ["n", "chassis"],
        ["p", "chassis"],
        ["q", "sled"],
      ],
    );
    expect(findings.empty).toBe(true);
  });

  test("a reload after which devices sit at other slots than the manifest's, as after a failed step, records each device's form by its spec's name or file", async () => {
    const { stub, findings, rack } = checked("alternate", pqSlots(), pq);
    rack.started(pq);
    for (const [name, u] of Object.entries({ q: 1, n: 2, p: 3 })) stub.reloadAt.set(name, u);
    await rack.handle.reload(
      manifestOf({
        slots: {
          1: slot("./devices/p.ts"),
          2: slot("./devices/q.ts", { name: "q" }),
          3: slot("./devices/n.ts"),
        },
      }),
    );
    const forms = [...rack.records.entries()].map(([name, record]) => [name, record.form]);
    expect(Object.fromEntries(forms)).toEqual({ p: "chassis", q: "sled", n: "chassis" });
    expect(findings.empty).toBe(true);
  });

  test("a reload whose device runs in another form than the switch gave it throws after reload(manifest), naming the slot, and reload() without a manifest checks every slot too", async () => {
    const wrong = checked("alternate", pqSlots(), pq);
    wrong.rack.started(pq);
    wrong.stub.reloadAs.set("n", "sled");
    await expect(
      wrong.rack.handle.reload(
        manifestOf({
          slots: {
            1: slot("./devices/n.ts"),
            2: slot("./devices/p.ts"),
            3: slot("./devices/q.ts", { name: "q" }),
          },
        }),
      ),
    ).rejects.toThrow(
      'the alternate pass: rack 1, after reload(manifest):\n  slot U1 "n" reports sled, where chassis is recorded',
    );
    const kept = checked("alternate", pqSlots(), pq);
    kept.rack.started(pq);
    await kept.rack.handle.reload();
    expect(kept.stub.reloaded).toEqual([undefined]);
    kept.stub.slots = [slotStatus(1, "p", "sled"), slotStatus(2, "q", "sled")];
    await expect(kept.rack.handle.reload()).rejects.toThrow(
      'the alternate pass: rack 1, after reload():\n  slot U1 "p" reports sled, where chassis is recorded',
    );
  });

  // @decision .agents/decisions/261222_235446-chassis-passes-in-jobs-of-their-own.md#a-test-whose-title-names-a-form-states-it
  test("a reload whose manifest states a form, in a rack whose start stated none, fails before it reloads, a scanned rack included, and the switch still checks the rack", async () => {
    const late = (what: string) =>
      `the chassis pass: rack 1: ${what} states a form, and the rack's start stated none`;
    const given = placed([1, "chassis", "p"]);
    const placedRack = checked("chassis", [slotStatus(1, "p", "chassis")], given);
    placedRack.rack.started(given);
    const stated = manifestOf({ slots: { 1: slot("./devices/p.ts", { form: "sled" }) } });
    await expect(placedRack.rack.handle.reload(stated)).rejects.toThrow(
      late("the manifest of reload()"),
    );
    expect(placedRack.stub.reloaded).toEqual([]);
    placedRack.stub.slots = [slotStatus(1, "p", "sled")];
    placedRack.rack.checkAtEnd();
    expect(placedRack.findings.take()).toEqual([
      'rack 1: when the test ended, slot U1 "p" reports sled, where chassis is recorded',
    ]);

    // In a scanned rack, every device is chassis to the switch, whatever it records.
    const scanned = checked("chassis", [slotStatus(1, "x", "chassis")], { kind: "scanned" });
    scanned.rack.started({ kind: "scanned" });
    scanned.stub.slots = [slotStatus(1, "x", "sled")];
    scanned.stub.emit({ type: "power", device: "x", firmware: "f1", state: "on" });
    expect(scanned.findings.take()).toEqual([
      'rack 1: at a power event, slot U1 "x" reports sled, where chassis is recorded',
    ]);
    for (const spec of [
      { devices: ["./devices"], chassis: ["devices/x.ts"] },
      { devices: [slot("./devices/x.ts", { form: "sled" })] },
    ]) {
      await expect(scanned.rack.handle.reload(manifestOf(spec))).rejects.toThrow(
        late("the manifest of reload()"),
      );
    }
    expect(scanned.stub.reloaded).toEqual([]);
  });

  test("the handle keeps the rack's other members, those keyed by symbols included", () => {
    const key = Symbol("member");
    const given = placed([1, "chassis", "a"]);
    const stub = new Stub([slotStatus(1, "a", "chassis")]);
    const handle = { ...stub.handle, [key]: () => "kept" } as RackHandle;
    const wrapped = new CheckedRack(handle, "chassis", given, BASE, new Findings(), "rack 1")
      .handle;
    expect((wrapped as unknown as Record<symbol, () => string>)[key]?.()).toBe("kept");
    expect(wrapped.status).toBe(handle.status);
    expect(wrapped.plug).not.toBe(handle.plug);
    expect(Object.isFrozen(wrapped)).toBe(true);
  });
});

// The racks that useRacks() starts in a pass, through racksIn() with the pass that RACKU_TEST_FORM
// sets: real racks, whose devices run in the forms that the switch gives them.
describe("racks that the switch starts", () => {
  const inSled = racksIn("sled");
  const inChassis = racksIn("chassis");
  const inAlternate = racksIn("alternate");

  /** Each slot's form as `status()` reports it, and whose process runs its instance. */
  const formsRun = (running: RackHandle) =>
    running
      .status()
      .map((status) => [
        status.u,
        status.form ?? "sled",
        status.pid === undefined
          ? "no pid"
          : status.pid > 0 && status.pid !== process.pid
            ? "a child"
            : `pid ${status.pid}`,
      ]);

  test("racksIn() starts a rack's devices as its test gives them on sled, chassis in the chassis pass, and chassis and sled in turn in the alternating pass, and a call crosses each rack's link", async () => {
    const pair: RackSpec = {
      slots: { 1: slot("./devices/probe.ts"), 3: slot("./devices/relay.ts") },
    };
    const sled = await inSled(pair);
    const chassis = await inChassis(pair);
    const alternate = await inAlternate(pair);
    expect(formsRun(sled.running)).toEqual([
      [1, "sled", "no pid"],
      [3, "sled", "no pid"],
    ]);
    expect(formsRun(chassis.running)).toEqual([
      [1, "chassis", "a child"],
      [3, "chassis", "a child"],
    ]);
    expect(formsRun(alternate.running)).toEqual([
      [1, "chassis", "a child"],
      [3, "sled", "no pid"],
    ]);
    for (const { running } of [sled, chassis, alternate]) {
      expect(await running.call("relay.relay", "call", { member: "double", input: 21 })).toEqual({
        ok: true,
        value: 42,
      });
    }
  });
});

describe("the order of the reports", () => {
  test("a finding at an event fails its test once its racks have stopped and the file's own hook ran, a check after the start fails its test at once, and a finding of a test whose own hook threw fails the run from afterAll, while the next test passes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "racku-test-"));
    dirs.push(dir);
    const journal = join(dir, "journal");
    const env: Record<string, string | undefined> = { ...process.env, RACKU_TEST_JOURNAL: journal };
    delete env.RACKU_TEST_FORM;
    const run = Bun.spawn([process.execPath, "test", "./test/fixtures/form-reports.ts"], {
      cwd: ROOT,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      run.exited,
      new Response(run.stdout).text(),
      new Response(run.stderr).text(),
    ]);
    expect([code, stdout.includes("(fail)")]).toEqual([1, false]);
    expect((await readFile(journal, "utf8")).split("\n")).toEqual([
      "stop (event)",
      "hook (event)",
      "stop (start)",
      "hook (start)",
      "stop (hook)",
      "hook (hook)",
      "stop (next)",
      "hook (next)",
      "",
    ]);
    // Bun prints each failure's error before the line that names its test.
    const failures = stderr.split(/^\(fail\) /m);
    const failed = (title: string) =>
      failures.findIndex((part, index) => index > 0 && part.startsWith(title));
    const event = failed(
      "a power event for a slot in another form fails the test once its racks have stopped",
    );
    expect(failures[event - 1]).toContain(
      'rack 1: at a power event, slot U1 "dev" reports sled, where chassis is recorded (and 1 later check found it wrong)',
    );
    const start = failed("a check after the start fails the test at once");
    expect(failures[start - 1]).toContain(
      'the chassis pass: rack 1, after the start:\n  slot U1 "dev" reports sled, where chassis is recorded',
    );
    const hook = failed("a finding of a test whose own hook throws fails the run from afterAll");
    expect(failures[hook - 1]).toContain("the file's own afterEach hook failed");
    expect(failures[hook - 1]).not.toContain("reports sled");
    expect(failed("the next test, whose rack runs as the switch gave it, passes")).toBe(-1);
    // The finding of the test whose own hook threw comes from the switch's afterAll hook.
    const all = failures.findIndex((part) => part.startsWith("(unnamed)"));
    expect(all).toBeGreaterThan(0);
    expect(failures[all - 1]).toContain(
      'which tests whose afterEach hooks threw left:\n  rack 1: at a power event, slot U1 "dev" reports sled',
    );
    expect(stderr).toMatch(/^ 1 pass$/m);
  });
});
