/**
 * Tests for the form in which each new instance of a device starts: code that the manifest or a
 * plug puts in a child process stays out of the rack's process until one of them gives its device
 * that code otherwise, whichever operation starts it, and what the rack brings back on its own
 * starts as it ran.
 *
 * Each device file writes its process id as it loads, also when the rack only reads what it needs
 * and provides, so the tests count the loads in the rack's process, which is the tests' own.
 *
 * @decision .agents/decisions/261222_235822-new-instances-in-the-declared-form.md
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rm, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { type RackHandle, type RackSpec, rack, type SlotSpec, type SlotStatus, slot } from "racku";
import { CodeForms, type FilePaths, PATHS_KEPT } from "../src/forms.ts";
import { reloadHotplug } from "../src/rack.ts";
import { errorOf, type TempApp, tempApp, useRacks, WINDOWS, waitFor } from "./fixtures/app.ts";

type Form = "sled" | "chassis";

const startRack = useRacks();

const apps: TempApp[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.remove()));
});

/** The connectors of an app; another `version` changes the contract between its devices. */
const connectors = (version = 1) => `import { connector, rpc } from "racku";
import * as v from "valibot";

const who = (id: string) => connector(id, { who: rpc(v.undefined(), v.string()) });
export const Lib = who("demo.lib/v${version}");
export const Who = who("demo.who/v1");
`;

/**
 * A device file that writes its name and its process id to the app's `loads.log` as it loads, and
 * that tells its name and its version. It can't power on while the app holds a file `no-<name>`.
 * `at` is the app's directory, for a file that isn't in a directory of the app's own.
 */
const part = (name: string, { version = 1, needs = "", gives = "Who", at = "" } = {}) => `import {
  appendFileSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { device, own } from "racku";
import { Lib, Who } from "../connectors.ts";

const app = ${at === "" ? 'join(import.meta.dir, "..")' : JSON.stringify(at)};
appendFileSync(join(app, "loads.log"), "${name} " + process.pid + "\\n");

export default device({
  model: "${name}",
  needs: { ${needs} },
  provides: { who: ${gives} },
  powerOn() {
    if (existsSync(join(app, "no-${name}"))) throw new Error("no-${name} is there");
    return { who: { who: () => "${name} ${version}" } };
  },
});
`;

/** An app of such devices, by path. */
async function app(files: Record<string, string>) {
  const created = await tempApp();
  apps.push(created);
  await created.write("connectors.ts", connectors());
  await created.write("loads.log", "");
  for (const [path, text] of Object.entries(files)) await created.write(path, text);
  return {
    ...created,
    /** Keeps a device from powering on, or lets it power on again. */
    block: (name: string) => created.write(`no-${name}`, ""),
    unblock: (name: string) => rm(join(created.dir, `no-${name}`)),
    /** How often a device's file has loaded in the rack's process, and in others. */
    async loads(name: string): Promise<{ inRack: number; elsewhere: number }> {
      const pids = (await created.read("loads.log"))
        .split("\n")
        .filter((line) => line.startsWith(`${name} `))
        .map((line) => Number(line.slice(name.length + 1)));
      const inRack = pids.filter((pid) => pid === process.pid).length;
      return { inRack, elsewhere: pids.length - inRack };
    },
  };
}
type App = Awaited<ReturnType<typeof app>>;

const statusOf = (running: RackHandle, name: string) =>
  running.status().find((status) => status.name === name) as SlotStatus;
const formOf = (running: RackHandle, name = "dev") => statusOf(running, name).form ?? "sled";
const who = (running: RackHandle, name = "dev") =>
  running.call(`${name}.who`, "who", undefined) as Promise<string>;
const summary = (results: { device: string; error?: { code: string } }[]) =>
  results.map((result) => [result.device, result.error?.code ?? null]);

/** Two devices: `low`, and above it `dev`, which needs it, from a file and in a form of its own. */
const placed = (file: string, form: Form): RackSpec => ({
  slots: {
    1: slot("./devices/low.ts", { form: "sled" }),
    2: slot(`./devices/${file}.ts`, { name: "dev", form }),
  },
});
const LIB = { needs: "lib: Lib" };
const FILES = {
  "devices/low.ts": part("low", { gives: "Lib" }),
  "devices/native.ts": part("native", LIB),
  "devices/pure.ts": part("pure", LIB),
};
/** `native.ts` with another contract between it and `low`, so that a restart of `low` takes it along. */
async function changeContract(created: App): Promise<void> {
  await created.write("connectors.ts", connectors(2));
}

// Every manifest of these tests gives native.ts a child process, and pure.ts the rack's.
// @doc docs/guides/updates.md#changed-plans-and-edited-manifests
describe("code that the manifest or a plug puts in a child process", () => {
  const AGAIN: [operation: string, run: (running: RackHandle, app: App) => Promise<unknown>][] = [
    ["a restart", (running) => running.restart("dev")],
    ["a swap", (running) => running.swap("dev")],
    ["a swap that names the file", (running) => running.swap("dev", "./devices/native.ts")],
    ["a reload without a manifest", (running) => running.reload()],
    [
      "a restart of its provider, whose changed contract takes it along",
      async (running, created) => {
        await changeContract(created);
        await running.restart("low");
      },
    ],
    [
      "a rollback to the firmware that failed",
      (running) => {
        const failed = running.history("dev").find(({ ok }) => !ok);
        return running.rollback("dev", { to: failed?.to as string });
      },
    ],
  ];
  test.each(AGAIN)(
    "stays out of the rack's after a change from a sled file to it failed: %s starts it in a child process",
    async (_, run) => {
      const created = await app(FILES);
      const { running } = await startRack(placed("pure", "sled"), { baseDir: created.dir });
      await created.block("native");
      const results = await running.reload(rack("test", placed("native", "chassis")));
      expect(summary(results)).toEqual([["dev", "RACK_HOOK_FAILED"]]);
      expect([await who(running), formOf(running)]).toEqual(["pure 1", "sled"]);
      await created.unblock("native");
      await run(running, created);
      expect([await who(running), formOf(running)]).toEqual(["native 1", "chassis"]);
      expect((await created.loads("native")).inRack).toBe(0);
    },
  );

  test("stays out of the rack's after a change from it to a sled file: a rollback, and a swap that names the file, edited or not, start it in a child process, until a reload that brings the manifest", async () => {
    const created = await app(FILES);
    const { running } = await startRack(placed("native", "chassis"), { baseDir: created.dir });
    const sled = rack("test", placed("pure", "sled"));
    const back: [() => Promise<unknown>, string][] = [
      [() => running.rollback("dev"), "native 1"],
      [() => running.swap("dev", "./devices/native.ts"), "native 1"],
      [
        async () => {
          await created.write("devices/native.ts", part("native", { ...LIB, version: 2 }));
          await running.swap("dev", "./devices/native.ts");
        },
        "native 2",
      ],
    ];
    for (const [run, version] of back) {
      expect(summary(await running.reload(sled))).toEqual([["dev", null]]);
      expect([await who(running), formOf(running)]).toEqual(["pure 1", "sled"]);
      await run();
      expect([await who(running), formOf(running)]).toEqual([version, "chassis"]);
    }
    expect((await created.loads("native")).inRack).toBe(0);
  });

  test("stays out of the rack's while a change from it to a sled file fails: a rollback, a swap that names the file, edited or not, and a fallback start it in a child process", async () => {
    const created = await app(FILES);
    const { running } = await startRack(placed("native", "chassis"), {
      baseDir: created.dir,
      faultInjection: true,
    });
    const edit = (version: number) =>
      created.write("devices/native.ts", part("native", { ...LIB, version }));
    await edit(2);
    expect(summary(await running.reload())).toEqual([["dev", null]]);
    await created.block("pure");
    const sled = rack("test", placed("pure", "sled"));
    expect(summary(await running.reload(sled))).toEqual([["dev", "RACK_HOOK_FAILED"]]);
    await running.rollback("dev");
    expect([await who(running), formOf(running)]).toEqual(["native 1", "chassis"]);
    await running.swap("dev", "./devices/native.ts");
    expect([await who(running), formOf(running)]).toEqual(["native 2", "chassis"]);
    await edit(3);
    await running.swap("dev", "./devices/native.ts");
    expect([await who(running), formOf(running)]).toEqual(["native 3", "chassis"]);
    expect(summary(await running.reload(sled))).toEqual([["dev", "RACK_HOOK_FAILED"]]);
    await running.injectFault("dev", "crash");
    await waitFor(() => running.history("dev").some(({ cause }) => cause === "fallback"));
    expect([await who(running), formOf(running)]).toEqual(["native 1", "chassis"]);
    expect((await created.loads("native")).inRack).toBe(0);
  });

  /** What starts the device again after a fallback to native.ts. */
  const AFTER: typeof AGAIN = [
    ["a restart", (running) => running.restart("dev")],
    ["a swap", (running) => running.swap("dev")],
    [
      "an edit and a reload without a manifest",
      async (running, created) => {
        await created.write("devices/native.ts", part("native", { ...LIB, version: 2 }));
        await running.reload();
      },
    ],
    [
      "a restart of its provider, whose changed contract takes it along",
      async (running, created) => {
        await changeContract(created);
        await running.restart("low");
      },
    ],
  ];
  // @doc docs/guides/updates.md#fallback
  test("stays out of the rack's when the device falls back to it: the fallback, a restart, a swap, an edit and a reload without a manifest, and a restart of its provider start it in a child process", async () => {
    const created = await app(FILES);
    const { running } = await startRack(placed("native", "chassis"), {
      baseDir: created.dir,
      faultInjection: true,
    });
    await running.reload(rack("test", placed("pure", "sled")));
    expect([await who(running), formOf(running)]).toEqual(["pure 1", "sled"]);
    await running.injectFault("dev", "crash");
    await waitFor(() => running.history("dev").some(({ cause }) => cause === "fallback"));
    expect([await who(running), formOf(running)]).toEqual(["native 1", "chassis"]);
    for (const [operation, run] of AFTER) {
      const { pid } = statusOf(running, "dev");
      await run(running, created);
      const status = statusOf(running, "dev");
      expect([operation, status.form, status.pid === pid]).toEqual([operation, "chassis", false]);
      expect(await who(running)).toStartWith("native ");
    }
    expect((await created.loads("native")).inRack).toBe(0);
  });

  test.each(AFTER)(
    "stays out of the rack's after a fallback to it that couldn't start: %s starts it in a child process",
    async (_, run) => {
      const created = await app(FILES);
      const { running } = await startRack(placed("native", "chassis"), {
        baseDir: created.dir,
        faultInjection: true,
      });
      await running.reload(rack("test", placed("pure", "sled")));
      await created.block("native");
      await running.injectFault("dev", "crash");
      await waitFor(() => statusOf(running, "dev").state === "faulted", 15_000);
      await created.unblock("native");
      await run(running, created);
      expect([await who(running), formOf(running)]).toEqual([
        expect.stringMatching(/^native /),
        "chassis",
      ]);
      expect((await created.loads("native")).inRack).toBe(0);
    },
    30_000,
  );

  test("stays out of the rack's when a swap names it for another device than the manifest's, also once that one left, until a reload that brings the manifest", async () => {
    const created = await app(FILES);
    const spec: RackSpec = {
      slots: {
        1: slot("./devices/low.ts", { form: "sled" }),
        2: slot("./devices/native.ts", { name: "other", form: "chassis" }),
        3: slot("./devices/pure.ts", { name: "dev", form: "sled" }),
      },
    };
    const { running } = await startRack(spec, { baseDir: created.dir });
    const { 2: _, ...without } = spec.slots as Record<number, SlotSpec>;
    for (const slots of [spec.slots, without]) {
      const manifest = rack("test", { slots } as RackSpec);
      await running.reload(manifest);
      await running.swap("dev", "./devices/native.ts");
      expect([await who(running), formOf(running)]).toEqual(["native 1", "chassis"]);
      expect(summary(await running.reload(manifest))).toEqual([["dev", null]]);
      expect([await who(running), formOf(running)]).toEqual(["pure 1", "sled"]);
    }
    expect((await created.loads("native")).inRack).toBe(0);
  });

  const LOW = slot("./devices/low.ts", { form: "sled" });
  const NATIVE = slot("./devices/native.ts", { name: "dev", form: "chassis" });
  const PURE = slot("./devices/pure.ts", { name: "dev", form: "sled" });

  // To unplug a device and plug it again changes a placed device's form without its manifest.
  test.each<[string, (running: RackHandle) => Promise<unknown>]>([
    [
      "an edited manifest",
      async (running) => {
        await running.reload(rack("test", { slots: { 1: LOW } }));
        await running.reload(rack("test", placed("pure", "sled")));
      },
    ],
    [
      "unplug()",
      async (running) => {
        await running.unplug("dev");
        await running.plug(2, PURE);
      },
    ],
  ])(
    "stays out of the rack's once its device left by %s, and came back under its name with a sled file: a rollback to its firmware, and a swap that names the file, start it in a child process",
    async (_, change) => {
      const created = await app(FILES);
      const { running } = await startRack(placed("native", "chassis"), { baseDir: created.dir });
      const native = statusOf(running, "dev").firmware as string;
      for (const back of [
        () => running.rollback("dev", { to: native }),
        () => running.swap("dev", "./devices/native.ts"),
      ]) {
        await change(running);
        expect([await who(running), formOf(running)]).toEqual(["pure 1", "sled"]);
        await back();
        expect([await who(running), formOf(running)]).toEqual(["native 1", "chassis"]);
      }
      expect((await created.loads("native")).inRack).toBe(0);
    },
  );

  const PLUGS: [
    how: string,
    taken: boolean,
    prepare: (app: App) => Promise<unknown>,
    at?: number,
  ][] = [
    [
      "since the file doesn't build",
      false,
      (created) => created.write("devices/native.ts", "export default {"),
    ],
    ["as it powered on", false, (created) => created.block("native")],
    ["since the rack has no such slot", false, async () => undefined, 99],
    ["since a device has the name", true, async () => undefined],
    [
      "since the file doesn't build, while a device has the name",
      true,
      (created) => created.write("devices/native.ts", "export default {"),
    ],
  ];
  test.each(PLUGS)(
    "stays out of the rack's after a plug of it failed %s: a rollback to its firmware, and a swap that names the file, edited since, start it in a child process",
    async (_, taken, prepare, at = 3) => {
      const created = await app(FILES);
      const { running } = await startRack({ slots: { 1: LOW } }, { baseDir: created.dir });
      if (taken) await running.plug(2, PURE);
      await prepare(created);
      expect(["RACK_SWAP_REJECTED", "RACK_HOOK_FAILED", "RACK_MANIFEST"]).toContain(
        (await errorOf(running.plug(at, NATIVE))).code,
      );
      await rm(join(created.dir, "no-native"), { force: true });
      if (!taken) await running.plug(2, PURE);
      const failed = running.history("dev").find(({ ok }) => !ok)?.to;
      if (failed) {
        await running.rollback("dev", { to: failed });
        expect([await who(running), formOf(running)]).toEqual(["native 1", "chassis"]);
        await running.rollback("dev");
        expect([await who(running), formOf(running)]).toEqual(["pure 1", "sled"]);
      }
      await created.write("devices/native.ts", part("native", { ...LIB, version: 2 }));
      await running.swap("dev", "./devices/native.ts");
      expect([await who(running), formOf(running)]).toEqual(["native 2", "chassis"]);
      expect((await created.loads("native")).inRack).toBe(0);
    },
  );

  /** What starts `dev` with f.ts's new code, from its earlier version or from pure.ts. */
  const LATER: typeof AGAIN = [
    [
      "a rollback, then a restart",
      async (running) => {
        await running.rollback("dev");
        // The manifest gave this version, and the device with it, the rack's process.
        expect([await who(running), formOf(running)]).toEqual(["f 1", "sled"]);
        await running.restart("dev");
      },
    ],
    [
      "a rollback, then a reload without a manifest",
      async (running) => {
        await running.rollback("dev");
        await running.reload();
      },
    ],
    [
      "a fallback, then a swap",
      async (running) => {
        await running.injectFault("dev", "crash");
        await waitFor(() => running.history("dev").some(({ cause }) => cause === "fallback"));
        expect([await who(running), formOf(running)]).toEqual(["f 1", "sled"]);
        await running.swap("dev");
      },
    ],
    [
      "a swap that names the file, then an edit and a restart",
      async (running, created) => {
        await running.swap("dev", "./devices/f.ts");
        expect([await who(running), formOf(running)]).toEqual(["native 1", "chassis"]);
        await created.write("devices/f.ts", part("native", { ...LIB, version: 2 }));
        await running.restart("dev");
      },
    ],
  ];
  // f.ts was dev's, in the rack's process, before it got native code, with which the manifest gives
  // it to mate, in a child process.
  test.each(LATER)(
    "stays out of the rack's when its file was another device's before, as sled: %s of that one start it in a child process",
    async (_, run) => {
      const created = await app({ ...FILES, "devices/f.ts": part("f", LIB) });
      const two = (dev: [string, Form], mate: [string, Form]): RackSpec => ({
        slots: {
          1: LOW,
          2: slot(`./devices/${dev[0]}.ts`, { name: "dev", form: dev[1] }),
          3: slot(`./devices/${mate[0]}.ts`, { name: "mate", form: mate[1] }),
        },
      });
      const { running } = await startRack(two(["f", "sled"], ["pure", "sled"]), {
        baseDir: created.dir,
        faultInjection: true,
      });
      await created.write("devices/f.ts", part("native", LIB));
      const moved = rack("test", two(["pure", "sled"], ["f", "chassis"]));
      expect(summary(await running.reload(moved))).toEqual([
        ["dev", null],
        ["mate", null],
      ]);
      await run(running, created);
      expect([await who(running), formOf(running)]).toEqual([
        expect.stringMatching(/^native /),
        "chassis",
      ]);
      expect((await created.loads("native")).inRack).toBe(0);
    },
  );

  /** A rack of `low`, and of f.ts at each of `names`. */
  const each = (names: string[], form: Form): RackSpec => ({
    slots: {
      1: LOW,
      ...Object.fromEntries(
        names.map((name, i) => [i + 2, slot("./devices/f.ts", { name, form })] as const),
      ),
    },
  });
  // The file's first version has native code, and the manifest gives its second one the rack's.
  test.each([
    ["a second device of its file, which came with the file's next version", ["one", "two"]],
    ["the only device of its file, which got a new name with the file's next version", ["two"]],
  ])(
    "stays out of the rack's when %s, as sled, goes back to it: the rollback starts it in a child process",
    async (_, names) => {
      const created = await app({ ...FILES, "devices/f.ts": part("native", LIB) });
      const { running } = await startRack(each(["one"], "chassis"), { baseDir: created.dir });
      const native = statusOf(running, "one").firmware as string;
      await created.write("devices/f.ts", part("pure", LIB));
      await running.reload(rack("test", each(names, "sled")));
      expect([await who(running, "two"), formOf(running, "two")]).toEqual(["pure 1", "sled"]);
      await running.rollback("two", { to: native });
      expect([await who(running, "two"), formOf(running, "two")]).toEqual(["native 1", "chassis"]);
      expect((await created.loads("native")).inRack).toBe(0);
    },
  );

  test("stays out of the rack's when a plug of it was refused for the name of a device that then gets the file's next version, as sled: a rollback to the plug's firmware starts it in a child process", async () => {
    const created = await app({ ...FILES, "devices/f.ts": part("native", LIB) });
    const { running } = await startRack(placed("pure", "sled"), { baseDir: created.dir });
    const plug = running.plug(3, slot("./devices/f.ts", { name: "dev", form: "chassis" }));
    expect((await errorOf(plug)).code).toBe("RACK_MANIFEST");
    const refused = running.history("dev")[0]?.to as string;
    await created.write("devices/f.ts", part("f", LIB));
    await running.reload(rack("test", placed("f", "sled")));
    expect([await who(running), formOf(running)]).toEqual(["f 1", "sled"]);
    await running.rollback("dev", { to: refused });
    expect([await who(running), formOf(running)]).toEqual(["native 1", "chassis"]);
    expect((await created.loads("native")).inRack).toBe(0);
  });

  /**
   * An app whose native.ts lies in a release, to which the link `current` leads, and `deploy`,
   * which makes the link lead to the next release, with a version of the file of its own.
   */
  async function released() {
    const created = await app(FILES);
    let release = 0;
    const deploy = async () => {
      release++;
      const version = { ...LIB, version: release, at: created.dir };
      await created.write(`releases/${release}/connectors.ts`, connectors());
      await created.write(`releases/${release}/devices/native.ts`, part("native", version));
      if (release > 1) await unlink(join(created.dir, "current"));
      const to = join(created.dir, "releases", String(release));
      await symlink(to, join(created.dir, "current"), WINDOWS ? "junction" : "dir");
    };
    await deploy();
    return { ...created, deploy };
  }
  const CURRENT = "./current/devices/native.ts";
  const FIRST = "./releases/1/devices/native.ts";

  test.each<[string, string, (running: RackHandle) => Promise<unknown>]>([
    ["a rollback", CURRENT, (running) => running.rollback("dev")],
    [
      "a fallback",
      CURRENT,
      async (running) => {
        await running.injectFault("dev", "crash");
        await waitFor(() => running.history("dev").some(({ cause }) => cause === "fallback"));
      },
    ],
    // The manifest named the file without the link.
    ["a swap that names the link", FIRST, (running) => running.swap("dev", CURRENT)],
  ])(
    "stays out of the rack's when a link to its file leads to a new release after %s: a reload without a manifest starts the release in a child process",
    async (_, given, back) => {
      const created = await released();
      const { running } = await startRack(
        { slots: { 1: LOW, 2: slot(given, { name: "dev", form: "chassis" }) } },
        { baseDir: created.dir, faultInjection: true },
      );
      await running.reload(rack("test", placed("pure", "sled")));
      await back(running);
      expect([await who(running), formOf(running)]).toEqual(["native 1", "chassis"]);
      await created.deploy();
      expect(summary(await running.reload())).toEqual([["dev", null]]);
      expect([await who(running), formOf(running)]).toEqual(["native 2", "chassis"]);
      expect((await created.loads("native")).inRack).toBe(0);
    },
  );

  // The swaps name the file by the manifest's path, or by another one.
  test.each([
    ["without the link, and then by it", FIRST, CURRENT],
    ["by the link, twice", CURRENT, FIRST],
  ])(
    "stays out of the rack's when swaps name another device's file %s, while the link leads to a new release: both start it in a child process",
    async (_, first, given) => {
      const created = await released();
      const { running } = await startRack(
        {
          slots: {
            1: LOW,
            2: slot("./devices/pure.ts", { name: "dev", form: "sled" }),
            3: slot(given, { name: "mate", form: "chassis" }),
          },
        },
        { baseDir: created.dir },
      );
      await running.swap("dev", first);
      expect([await who(running), formOf(running)]).toEqual(["native 1", "chassis"]);
      await created.deploy();
      await running.swap("dev", CURRENT);
      expect([await who(running), formOf(running)]).toEqual(["native 2", "chassis"]);
      expect((await created.loads("native")).inRack).toBe(0);
    },
  );

  test("stays out of the rack's when a contract change takes its device along as a provider, after a change to it failed", async () => {
    const both = "left: Lib, right: Who";
    const created = await app({
      "devices/left.ts": part("left", { gives: "Lib" }),
      "devices/right.ts": part("right"),
      "devices/native.ts": part("native"),
      "devices/user.ts": part("user", { needs: both }),
    });
    const spec = (file: string, form: Form): RackSpec => ({
      slots: {
        1: slot("./devices/left.ts", { form: "sled" }),
        2: slot(`./devices/${file}.ts`, { name: "right", form }),
        3: slot("./devices/user.ts", { form: "sled" }),
      },
      patch: [["user.right", "right.who"]],
    });
    const { running } = await startRack(spec("right", "sled"), { baseDir: created.dir });
    await created.block("native");
    const failed = await running.reload(rack("test", spec("native", "chassis")));
    expect(summary(failed)).toEqual([["right", "RACK_HOOK_FAILED"]]);
    await created.unblock("native");
    // Both contracts change in one edit, so that left's replacement takes right and user along.
    const changed = connectors(2).replace("demo.who/v1", "demo.who/v2");
    await created.write("connectors.ts", changed);
    expect(summary(await running.reload())).toEqual([
      ["left", null],
      ["right", null],
      ["user", null],
    ]);
    expect([await who(running, "right"), formOf(running, "right")]).toEqual([
      "native 1",
      "chassis",
    ]);
    expect((await created.loads("native")).inRack).toBe(0);
  });
});

describe("the form in which a new instance starts", () => {
  test("after a change of form alone to sled, a restart starts the device in the rack's process, also when the change failed", async () => {
    const created = await app(FILES);
    for (const fails of [false, true]) {
      const { running } = await startRack(placed("pure", "chassis"), { baseDir: created.dir });
      if (fails) await created.block("pure");
      const results = await running.reload(rack("test", placed("pure", "sled")));
      expect(summary(results)).toEqual([["dev", fails ? "RACK_HOOK_FAILED" : null]]);
      expect([await who(running), formOf(running)]).toEqual(["pure 1", fails ? "chassis" : "sled"]);
      if (fails) await created.unblock("pure");
      await running.restart("dev");
      expect([await who(running), formOf(running)]).toEqual(["pure 1", "sled"]);
      await running.stop();
    }
  });

  // @doc docs/guides/updates.md#rollback
  test("a rollback starts firmware in a child process when the manifest gave it one last, and otherwise in the rack's", async () => {
    const created = await app(FILES);
    const edit = (version: number) =>
      created.write("devices/pure.ts", part("pure", { ...LIB, version }));
    for (const together of [true, false]) {
      await edit(1);
      const { running } = await startRack(placed("pure", "chassis"), { baseDir: created.dir });
      const sled = rack("test", placed("pure", "sled"));
      if (!together) expect(summary(await running.reload(sled))).toEqual([["dev", null]]);
      await edit(2);
      expect(summary(await running.reload(sled))).toEqual([["dev", null]]);
      expect([await who(running), formOf(running)]).toEqual(["pure 2", "sled"]);
      await running.rollback("dev");
      expect([await who(running), formOf(running)]).toEqual([
        "pure 1",
        together ? "chassis" : "sled",
      ]);
      await running.stop();
    }
  });

  test("after a change to chassis that failed, a reset after a crash, and the cascade of its provider's restart, keep the form that serves, and its own restart takes the new one", async () => {
    const created = await app(FILES);
    const { running } = await startRack(placed("pure", "sled"), {
      baseDir: created.dir,
      faultInjection: true,
    });
    await created.block("pure");
    const chassis = rack("test", placed("pure", "chassis"));
    expect(summary(await running.reload(chassis))).toEqual([["dev", "RACK_HOOK_FAILED"]]);
    await created.unblock("pure");
    await running.injectFault("dev", "crash");
    await waitFor(() => statusOf(running, "dev").crashes === 1 && who(running).catch(() => false));
    expect(formOf(running)).toBe("sled");
    expect(summary(await running.restart("low", { cascade: true }))).toEqual([
      ["low", null],
      ["dev", null],
    ]);
    expect([await who(running), formOf(running)]).toEqual(["pure 1", "sled"]);
    await running.restart("dev");
    expect([await who(running), formOf(running)]).toEqual(["pure 1", "chassis"]);
  });

  // The provider runs its known-good firmware again, in another form than at first.
  test("a device that falls back together with another one, while it runs its known-good firmware, keeps the form that it runs in", async () => {
    const created = await app(FILES);
    const spec = (low: Form): RackSpec => ({
      slots: {
        1: slot("./devices/low.ts", { form: low }),
        2: slot("./devices/pure.ts", { name: "dev", form: "sled" }),
      },
    });
    const { running } = await startRack(spec("sled"), {
      baseDir: created.dir,
      faultInjection: true,
    });
    const good = statusOf(running, "low").firmware;
    await changeContract(created);
    await running.reload(rack("test", spec("chassis")));
    await created.write("connectors.ts", connectors());
    await created.write("devices/pure.ts", part("pure", { ...LIB, version: 2 }));
    expect(summary(await running.reload())).toEqual([
      ["low", null],
      ["dev", null],
    ]);
    expect(statusOf(running, "low")).toMatchObject({ firmware: good, knownGood: good });
    expect([await who(running), formOf(running, "low")]).toEqual(["pure 2", "chassis"]);
    await running.injectFault("dev", "crash");
    await waitFor(() => running.history("dev")[0]?.cause === "fallback");
    expect([await who(running), formOf(running, "low")]).toEqual(["pure 1", "chassis"]);
  });

  // rack ctl reload brings no manifest either.
  test("a manifest that a reload refuses gives no form: a restart, and a reload without a manifest, start the device as the one before gave it", async () => {
    const created = await app(FILES);
    const { running } = await startRack(placed("pure", "sled"), { baseDir: created.dir });
    await created.write("devices/low.ts", "export default {");
    const refused = await errorOf(running.reload(rack("test", placed("pure", "chassis"))));
    expect(refused.code).toBe("RACK_SWAP_REJECTED");
    await created.write("devices/low.ts", FILES["devices/low.ts"]);
    await running.restart("dev");
    expect([await who(running), formOf(running)]).toEqual(["pure 1", "sled"]);
    await created.write("devices/pure.ts", part("pure", { ...LIB, version: 2 }));
    expect(summary(await running.reload())).toEqual([["dev", null]]);
    expect([await who(running), formOf(running)]).toEqual(["pure 2", "sled"]);
  });

  // @doc docs/reference/api.md#the-rack-handle
  test("a file that no manifest gave starts in the form of the device, and once it started in a child process, its new code does so too, also through a link", async () => {
    const created = await app({ ...FILES, "devices/own.ts": part("own", LIB) });
    await symlink(join(created.dir, "devices"), join(created.dir, "linked"), "junction");
    const { running } = await startRack(placed("pure", "sled"), { baseDir: created.dir });
    await running.swap("dev", "./devices/own.ts");
    expect([await who(running), formOf(running)]).toEqual(["own 1", "sled"]);
    await running.reload(rack("test", placed("native", "chassis")));
    await running.swap("dev", "./linked/own.ts");
    expect([await who(running), formOf(running)]).toEqual(["own 1", "chassis"]);
    const { inRack } = await created.loads("own");
    for (const [version, path] of [
      [2, "./linked/own.ts"],
      [3, "./devices/own.ts"],
    ] as const) {
      await running.reload(rack("test", placed("pure", "sled")));
      expect([await who(running), formOf(running)]).toEqual(["pure 1", "sled"]);
      await created.write("devices/own.ts", part("own", { ...LIB, version }));
      await running.swap("dev", path);
      expect([await who(running), formOf(running)]).toEqual([`own ${version}`, "chassis"]);
    }
    expect((await created.loads("own")).inRack).toBe(inRack);
  });

  // The file's newer code is the one that the manifest gives a child process.
  test("firmware of a file that the manifest gave its device as sled starts in the rack's process at a rollback, also once another device has the file in a child process", async () => {
    const created = await app({ ...FILES, "devices/f.ts": part("f", LIB) });
    const two = (dev: string, mate: [string, Form]): RackSpec => ({
      slots: {
        1: slot("./devices/low.ts", { form: "sled" }),
        2: slot(`./devices/${dev}.ts`, { name: "dev", form: "sled" }),
        3: slot(`./devices/${mate[0]}.ts`, { name: "mate", form: mate[1] }),
      },
    });
    const { running } = await startRack(two("f", ["pure", "sled"]), { baseDir: created.dir });
    // A swap builds the second version, from the file that the manifest gives the device.
    await created.write("devices/f.ts", part("f", { ...LIB, version: 2 }));
    await running.swap("dev");
    const second = statusOf(running, "dev").firmware as string;
    await created.write("devices/f.ts", part("native", LIB));
    expect(summary(await running.reload(rack("test", two("pure", ["f", "chassis"]))))).toEqual([
      ["dev", null],
      ["mate", null],
    ]);
    await running.rollback("dev", { to: second });
    expect([await who(running), formOf(running)]).toEqual(["f 2", "sled"]);
    expect((await created.loads("native")).inRack).toBe(0);
  });

  test("a device that an edited manifest leaves out, and that stays while another one uses it, restarts in a child process when the manifest gives another device its file with one", async () => {
    const created = await app({
      "devices/lib.ts": part("lib", { gives: "Lib" }),
      "devices/main.ts": part("main", LIB),
    });
    const spec = (name: string, form: Form): RackSpec => ({
      slots: {
        1: slot("./devices/lib.ts", { name, form }),
        2: slot("./devices/main.ts", { form: "sled" }),
      },
    });
    const { running } = await startRack(spec("lib", "sled"), { baseDir: created.dir });
    await created.write("devices/main.ts", part("main", { ...LIB, version: 2 }));
    await created.block("main");
    expect(summary(await running.reload(rack("test", spec("lib2", "chassis"))))).toEqual([
      ["lib2", null],
      ["main", "RACK_HOOK_FAILED"],
      ["lib", "RACK_SWAP_REJECTED"],
    ]);
    const { inRack } = await created.loads("lib");
    await created.write("devices/lib.ts", part("lib", { gives: "Lib", version: 2 }));
    await running.restart("lib");
    expect([await who(running, "lib"), formOf(running, "lib")]).toEqual(["lib 2", "chassis"]);
    expect((await created.loads("lib")).inRack).toBe(inRack);
  });

  test.each([
    ["chassis", "sled"],
    ["sled", "chassis"],
  ] as const)(
    "one file in two slots, %s below and %s above, keeps each slot's form through reloads, swaps, restarts, and rollbacks",
    async (low, high) => {
      const created = await app(FILES);
      const both: RackSpec = {
        slots: {
          1: slot("./devices/low.ts", { name: "low", form: low }),
          2: slot("./devices/low.ts", { name: "high", form: high }),
        },
      };
      const { running } = await startRack(both, { baseDir: created.dir });
      let version = 1;
      const edit = () =>
        created.write("devices/low.ts", part("low", { gives: "Lib", version: ++version }));
      const operations: [edits: boolean, operation: () => Promise<unknown>][] = [
        [true, () => running.reload()],
        [true, () => running.swap("low")],
        [false, () => running.swap("high")],
        [true, () => running.restart("high")],
        [false, () => running.restart("low")],
        [false, () => running.rollback("low")],
        [false, () => running.rollback("high")],
        [true, () => running.reload(rack("test", both))],
      ];
      for (const [i, [edits, operation]] of operations.entries()) {
        if (edits) await edit();
        await operation();
        expect([i, formOf(running, "low"), formOf(running, "high")]).toEqual([i, low, high]);
      }
      expect([await who(running, "low"), await who(running, "high")]).toEqual(["low 5", "low 5"]);
    },
  );
});

/** A scanned rack whose `main` needs `lib.ts`, and whose hot-plug devices can own copies of it. */
const scanned = (chassis: string[]): RackSpec => ({
  devices: ["./devices"],
  hotplug: ["./plugins"],
  roots: ["main"],
  chassis,
});

describe("the form in which a new instance starts in a scanned rack", () => {
  // The copy gets the firmware that the shared instance runs, not the file's, and its form. The
  // file's second version is the one that the edited manifest gives a form.
  // @doc docs/guides/hotplug.md#when-changes-apply
  test.each<[string, string[], string[], Form, Form]>([
    ["to a child process", [], ["devices/lib.ts"], "sled", "chassis"],
    ["out of a child process", ["devices/lib.ts"], [], "chassis", "sled"],
  ])(
    "after a change of a file and its form, %s, that failed, a reload of the hot-plug devices alone leaves the file's instances as they run, and a copy that it plugs starts as they run, and at a restart as the manifest gives it",
    async (_, before, after, runs, given) => {
      const created = await app({
        "devices/lib.ts": part("lib", { gives: "Lib" }),
        "devices/main.ts": part("main", LIB),
        "plugins/p.ts": part("p", { needs: "lib: own(Lib)" }),
      });
      const { running } = await startRack(scanned(before), {
        baseDir: created.dir,
        plan: "update",
      });
      await created.write("devices/lib.ts", part("lib", { gives: "Lib", version: 2 }));
      await created.block("lib");
      expect(summary(await running.reload(rack("test", scanned(after))))).toEqual([
        ["lib", "RACK_HOOK_FAILED"],
        ["p-lib", "RACK_HOOK_FAILED"],
      ]);
      await created.unblock("lib");
      const instances = () =>
        ["lib", "p-lib"].map((name) => {
          const { form, pid, firmware } = statusOf(running, name);
          return { form, pid, firmware };
        });
      const kept = instances();
      await created.write("plugins/q.ts", part("q", { needs: "lib: own(Lib)" }));
      expect(summary(await reloadHotplug(running))).toEqual([
        ["q-lib", null],
        ["q", null],
      ]);
      expect(instances()).toEqual(kept);
      const first = statusOf(running, "q-lib").firmware as string;
      expect([await who(running, "q-lib"), formOf(running, "q-lib")]).toEqual(["lib 1", runs]);
      await running.restart("q-lib");
      expect([await who(running, "q-lib"), formOf(running, "q-lib")]).toEqual(["lib 2", given]);
      await running.rollback("q-lib", { to: first });
      expect([await who(running, "q-lib"), formOf(running, "q-lib")]).toEqual(["lib 1", "chassis"]);
    },
  );

  // q's copy ran in a child process; r's is another device, of a file that the manifest now gives
  // the rack's process.
  test("a copy that a reload of the hot-plug devices alone plugs starts as the shared instance runs, whatever an earlier copy ran", async () => {
    const created = await app({
      "devices/lib.ts": part("lib", { gives: "Lib" }),
      "devices/main.ts": part("main", LIB),
      "plugins/q.ts": part("q", { needs: "lib: own(Lib)" }),
    });
    const { running } = await startRack(scanned(["devices/lib.ts"]), { baseDir: created.dir });
    expect(formOf(running, "q-lib")).toBe("chassis");
    await rm(join(created.dir, "plugins/q.ts"));
    await reloadHotplug(running);
    expect(summary(await running.reload(rack("test", scanned([]))))).toEqual([["lib", null]]);
    for (const name of ["r", "q"]) {
      await created.write(`plugins/${name}.ts`, part(name, { needs: "lib: own(Lib)" }));
      expect(summary(await reloadHotplug(running))).toEqual([
        [`${name}-lib`, null],
        [name, null],
      ]);
      expect(formOf(running, `${name}-lib`)).toBe("sled");
    }
    expect(await running.reload(rack("test", scanned([])))).toEqual([]);
  });

  test("a hot-plug device that was refused with its group is given its form: once it comes without a chassis path, a rollback to the refused firmware starts it in a child process", async () => {
    const created = await app({
      "devices/lib.ts": part("lib", { gives: "Lib" }),
      "devices/main.ts": part("main"),
    });
    const { running } = await startRack(scanned(["plugins"]), { baseDir: created.dir });
    await created.block("lib");
    await created.write("plugins/p.ts", part("p", { needs: "lib: own(Lib)" }));
    expect(summary(await reloadHotplug(running))).toEqual([
      ["p-lib", "RACK_HOOK_FAILED"],
      ["p", "RACK_SWAP_REJECTED"],
    ]);
    const refused = running.history("p")[0]?.to as string;
    await created.unblock("lib");
    await created.write("plugins/p.ts", part("p", { needs: "lib: own(Lib)", version: 2 }));
    expect(summary(await running.reload(rack("test", scanned([]))))).toEqual([
      ["p-lib", null],
      ["p", null],
    ]);
    expect([await who(running, "p"), formOf(running, "p")]).toEqual(["p 2", "sled"]);
    const { inRack } = await created.loads("p");
    await running.rollback("p", { to: refused });
    expect([await who(running, "p"), formOf(running, "p")]).toEqual(["p 1", "chassis"]);
    expect((await created.loads("p")).inRack).toBe(inRack);
  });

  test.each<[string, string[], string[], Form, Form]>([
    [
      "in a child process when a chassis path newly covers",
      [],
      ["devices/lib.ts"],
      "sled",
      "chassis",
    ],
    [
      "in the rack's process when no chassis path covers",
      ["devices/lib.ts"],
      [],
      "chassis",
      "sled",
    ],
  ])(
    "a device that a change leaves out, and that stays while another one uses it, restarts %s its file any more",
    async (_, before, after, runs, given) => {
      const created = await app({
        "devices/lib.ts": part("lib", { gives: "Lib" }),
        "devices/main.ts": part("main", LIB),
      });
      const { running } = await startRack(scanned(before), {
        baseDir: created.dir,
        plan: "update",
      });
      await created.write("devices/main.ts", part("main", { version: 2 }));
      await created.block("main");
      const { inRack } = await created.loads("lib");
      expect(summary(await running.reload(rack("test", scanned(after))))).toEqual([
        ["main", "RACK_HOOK_FAILED"],
        ["lib", "RACK_SWAP_REJECTED"],
      ]);
      expect(formOf(running, "lib")).toBe(runs);
      await running.restart("lib");
      expect([await who(running, "lib"), formOf(running, "lib")]).toEqual(["lib 1", given]);
      if (given === "chassis") expect((await created.loads("lib")).inRack).toBe(inRack);
    },
  );

  // The model's file had native code while a chassis path covered it.
  test("a copy that came once no chassis path covered its model's file any more goes back to the file's version before in a child process", async () => {
    const lib = (log: string, version: number) =>
      part("lib", { gives: "Lib", version }).replace('"lib "', `"${log} "`);
    const created = await app({
      "devices/lib.ts": lib("native", 1),
      "devices/main.ts": part("main", LIB),
    });
    const { running } = await startRack(scanned(["devices/lib.ts"]), { baseDir: created.dir });
    const native = statusOf(running, "lib").firmware as string;
    await created.write("devices/lib.ts", lib("lib", 2));
    expect(summary(await running.reload(rack("test", scanned([]))))).toEqual([["lib", null]]);
    await created.write("plugins/p.ts", part("p", { needs: "lib: own(Lib)" }));
    await reloadHotplug(running);
    for (const name of ["lib", "p-lib"]) {
      expect([await who(running, name), formOf(running, name)]).toEqual(["lib 2", "sled"]);
      await running.rollback(name, { to: native });
      expect([await who(running, name), formOf(running, name)]).toEqual(["lib 1", "chassis"]);
    }
    expect((await created.loads("native")).inRack).toBe(0);
  });

  // @doc docs/guides/updates.md#changed-plans-and-edited-manifests
  // @doc docs/guides/updates.md#rollback
  test("a hot-plug device that left and came back without a chassis path starts in the rack's process, and a rollback to its first version in a child process", async () => {
    const created = await app({
      "devices/main.ts": part("main"),
      "plugins/p.ts": part("native"),
    });
    const { running } = await startRack(scanned(["plugins"]), { baseDir: created.dir });
    const native = statusOf(running, "native").firmware as string;
    await rm(join(created.dir, "plugins/p.ts"));
    expect(summary(await reloadHotplug(running))).toEqual([["native", null]]);
    await running.reload(rack("test", scanned([])));
    // The manifest gives the new content of the file the rack's process.
    await created.write(
      "plugins/p.ts",
      part("native", { version: 2 }).replace('"native "', '"p "'),
    );
    expect(summary(await reloadHotplug(running))).toEqual([["native", null]]);
    expect([await who(running, "native"), formOf(running, "native")]).toEqual(["native 2", "sled"]);
    await running.rollback("native", { to: native });
    expect([await who(running, "native"), formOf(running, "native")]).toEqual([
      "native 1",
      "chassis",
    ]);
    expect((await created.loads("native")).inRack).toBe(0);
  });

  // The manifest's last word on the copy's file, which a chassis path covered once.
  test("a copy that a reload of the hot-plug devices alone leaves out, and that stays since its owner's new version fails, restarts in the form that the manifest last gave its file", async () => {
    const created = await app({
      "devices/lib.ts": part("lib", { gives: "Lib" }),
      "devices/main.ts": part("main"),
      "plugins/p.ts": part("p", { needs: "lib: own(Lib)" }),
    });
    const { running } = await startRack(scanned(["devices/lib.ts"]), { baseDir: created.dir });
    expect(formOf(running, "p-lib")).toBe("chassis");
    await created.write("devices/lib.ts", part("lib", { gives: "Lib", version: 2 }));
    expect(summary(await running.reload(rack("test", scanned([]))))).toEqual([["p-lib", null]]);
    await created.write("plugins/p.ts", part("p", { version: 2 }));
    await created.block("p");
    expect(summary(await reloadHotplug(running))).toEqual([
      ["p", "RACK_HOOK_FAILED"],
      ["p-lib", "RACK_SWAP_REJECTED"],
    ]);
    await created.unblock("p");
    await created.write("devices/lib.ts", part("lib", { gives: "Lib", version: 3 }));
    await running.restart("p-lib");
    expect([await who(running, "p-lib"), formOf(running, "p-lib")]).toEqual(["lib 3", "sled"]);
  });
});

// What a rack keeps of the forms doesn't grow with the updates that it goes through.
// @doc docs/reference/limits.md#chassis-devices
// @decision .agents/decisions/261222_235822-new-instances-in-the-declared-form.md#failure-modes-and-observation
describe("the record of the forms", () => {
  const at = (real: string, named = real): FilePaths => [named, real];
  const sled = { form: "sled", file: at("mine.ts") } as const;

  test(`holds the last ${PATHS_KEPT} paths of files that were given a child process, for every device`, () => {
    const forms = new CodeForms();
    for (let i = 0; i < PATHS_KEPT; i++) forms.give("a", "chassis", at(`${i}.ts`));
    forms.give("a", "chassis", at("0.ts"));
    // Two paths, so that 1.ts and 2.ts go.
    forms.give("a", "chassis", at("new.ts", "link/new.ts"));
    forms.give("a", "sled", at("4.ts"));
    const files = ["0.ts", "1.ts", "2.ts", "3.ts", "4.ts", "new.ts", "link/new.ts", "other.ts"];
    const chosen = files.map((file) => forms.choose("b", sled, at(file), `hash of ${file}`, true));
    expect(files.filter((_, i) => chosen[i] === "chassis")).toEqual([
      "0.ts",
      "3.ts",
      "4.ts",
      "new.ts",
      "link/new.ts",
    ]);
  });

  test("forgets the devices that left the rack, and the firmware that the rack no longer holds", () => {
    const forms = new CodeForms();
    for (const name of ["a", "b"]) {
      for (const hash of ["old", "new"]) forms.give(name, "sled", at("f.ts"), `${name} ${hash}`);
    }
    // Of the firmware that it forgot, the file alone tells the form.
    forms.give("c", "chassis", at("f.ts"));
    forms.keep((device) => device === "a", new Set(["a new", "b new"]));
    const known = (name: string, hash: string) => forms.choose(name, sled, at("f.ts"), hash, true);
    expect([known("a", "a old"), known("a", "a new"), known("b", "b new")]).toEqual([
      "chassis",
      "sled",
      "chassis",
    ]);
  });
});
