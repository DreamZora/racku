/**
 * Tests of hot-plug directories: devices that start without roots, below the host whose every
 * need reaches them, come and go with their files, and are left out when they can't run, while
 * the rest of the rack starts and reloads.
 *
 * @decision .agents/decisions/261121_065823-hot-plug-directories.md#hot-plug-directories
 * @decision .agents/decisions/261121_065823-hot-plug-directories.md#where-hot-plug-devices-go
 * @decision .agents/decisions/261121_065823-hot-plug-directories.md#the-plan-file
 * @decision .agents/decisions/261121_065823-hot-plug-directories.md#failures
 */
import { afterEach, describe, expect, test } from "bun:test";
import { renameSync } from "node:fs";
import { chmod, mkdir, realpath, rename, rm, stat, symlink, unlink } from "node:fs/promises";
import { join, relative } from "node:path";
import {
  type EventRecord,
  type RackHandle,
  type RackManifest,
  type RackSpec,
  rack,
  type SlotStatus,
  slot,
  start,
} from "racku";
import { memkv } from "racku/std";
import { compileRack } from "../src/compile.ts";
import { planRack, reloadHotplug } from "../src/rack.ts";
import {
  Cli,
  errorOf,
  Recorder,
  ROOT,
  type TempApp,
  tempApp,
  useControlDir,
  useRacks,
  WINDOWS,
  waitFor,
} from "./fixtures/app.ts";
import { part, parts, partsApp, placeWarnings, steps } from "./fixtures/parts.ts";
import { CONNECTORS, HOST, host, ONCE_FREE, tool } from "./fixtures/tools.ts";
import { typecheck } from "./fixtures/typecheck.ts";

const startRack = useRacks();
useControlDir();

const apps: TempApp[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.remove()));
});

const SPEC = { devices: ["./devices"], hotplug: ["./plugins"], roots: ["host"] };

/** An app whose host is a fixed device, with upper and lower in its hot-plug directory. */
async function hotplugApp(): Promise<TempApp> {
  const app = await tempApp();
  apps.push(app);
  await app.write("connectors.ts", CONNECTORS);
  await app.write("devices/host.ts", HOST);
  await app.write("plugins/upper.ts", tool("upper", "text.toUpperCase()"));
  await app.write("plugins/lower.ts", tool("lower", "text.toLowerCase()"));
  return app;
}

/** A tool's file `depth` directories below the app, where it imports the app's connectors. */
const toolAt = (depth: number, model: string, expression: string) =>
  tool(model, expression).replace('"../connectors.ts"', `"${"../".repeat(depth)}connectors.ts"`);

const names = (running: { status(): { name: string }[] }) => running.status().map((s) => s.name);

/** The status of the device named `name`. */
const status = (running: RackHandle, name: string) => running.status().find((s) => s.name === name);

/**
 * aux, a fixed device of the hot-plug app whose answer names its version; with `needsStore`, it
 * needs store.
 */
const aux = (version: string, needsStore = false) => `import { device } from "racku";
import { Aux${needsStore ? ", Store" : ""} } from "../connectors.ts";

export default device({
  model: "aux",${needsStore ? "\n  needs: { store: Store }," : ""}
  provides: { aux: Aux },
  powerOn: () => ({ aux: { version: () => "${version}" } }),
});
`;

/** aux at `version`, without needs, whose instances fail to power on. */
const failingAux = (version: string) =>
  aux(version).replace(
    `powerOn: () => ({ aux: { version: () => "${version}" } }),`,
    `powerOn: () => {\n    throw new Error("aux ${version} fails");\n  },`,
  );

const STORE = `import { device } from "racku";
import { Store } from "../connectors.ts";

export default device({
  model: "store",
  provides: { store: Store },
  powerOn: () => ({ store: { id: () => "store" } }),
});
`;

/** keeper, a hot-plug tool that owns a copy of aux, and answers with its version. */
const KEEPER = `import { device, own } from "racku";
import { Aux, Tool } from "../connectors.ts";

export default device({
  model: "keeper",
  needs: { aux: own(Aux) },
  provides: { tool: Tool },
  powerOn: (ctx) => ({
    tool: { run: async (text) => (await ctx.ports.aux.version(undefined)) + text },
  }),
});
`;

/** owner, a fixed device that owns a copy of aux. */
const OWNER = `import { device, own } from "racku";
import { Aux } from "../connectors.ts";

export default device({
  model: "owner",
  needs: { aux: own(Aux) },
  provides: {},
  powerOn: () => ({}),
});
`;

const AUX_SPEC = { ...SPEC, roots: ["host", "aux"] };

/** The hot-plug app with aux, at its first version, as a second root. */
async function auxApp(): Promise<TempApp> {
  const app = await hotplugApp();
  await app.write(
    "connectors.ts",
    `${CONNECTORS}
export const Aux = connector("test.aux/v1", { version: rpc(v.undefined(), v.string()) });
export const Store = connector("test.store/v1", { id: rpc(v.undefined(), v.string()) });
`,
  );
  await app.write("devices/aux.ts", aux("v1"));
  return app;
}

/** Renames aux's file to devices/aux2.ts, with the code of a new version. */
async function renameAux(app: TempApp): Promise<void> {
  await rm(join(app.dir, "devices", "aux.ts"));
  await app.write("devices/aux2.ts", aux("v2"));
}

/**
 * Gives host a need of a new fixed model, extra, so that the fixed plan changes. Its connector
 * goes in a file of its own, so that the firmware of the tools, which import connectors.ts, stays.
 */
async function needExtra(app: TempApp): Promise<void> {
  await app.write(
    "extra-connector.ts",
    `import { connector, rpc } from "racku";
import * as v from "valibot";

export const Extra = connector("test.extra/v1", { ping: rpc(v.undefined(), v.string()) });
`,
  );
  await app.write(
    "devices/host.ts",
    HOST.replace(
      "needs: { tools: every(Tool) },",
      "needs: { tools: every(Tool), extra: Extra },",
    ).replace(
      'import { Host, Tool } from "../connectors.ts";',
      'import { Host, Tool } from "../connectors.ts";\nimport { Extra } from "../extra-connector.ts";',
    ),
  );
  await app.write(
    "devices/extra.ts",
    `import { device } from "racku";
import { Extra } from "../extra-connector.ts";
export default device({ model: "extra", provides: { extra: Extra }, powerOn: () => ({ extra: { ping: () => "pong" } }) });
`,
  );
}

/** Each result of a reload as its device, its mode, and its error's code, or `null`. */
const summary = (results: { device: string; mode: string; error?: { code: string } }[]) =>
  results.map((result) => [result.device, result.mode, result.error?.code ?? null]);

// @doc docs/guides/hotplug.md#hot-plug-directories
// @doc docs/guides/hotplug.md#when-changes-apply
// @doc docs/guides/hotplug.md#when-a-hot-plug-device-fails
// @doc README.md#status
// @doc docs/guides/hotplug.md#watching-hot-plug-devices
describe("hot-plug directories", () => {
  test("their devices start without roots, below the host that reaches them, and the plan file records the fixed instances alone", async () => {
    const app = await hotplugApp();
    const { running, rec } = await startRack(SPEC, { baseDir: app.dir });
    expect(running.status().map((s) => [s.u, s.name, s.hotplug ?? false])).toEqual([
      [1, "lower", true],
      [2, "upper", true],
      [3, "host", false],
    ]);
    expect(await host(running).names()).toEqual(["lower", "upper"]);
    expect(await host(running).run("upper", "Hi")).toBe("HI");
    expect((await app.read("test.plan")).split("\n").slice(2)).toEqual(["U1 host host -", ""]);
    expect(rec.logs.map((entry) => entry.message)).toContain(
      "hot-plug directory plugins/ holds 2 device files",
    );
  });

  test("a reload plugs the device of a new file, swaps a changed one, and unplugs a removed one, and the plan file stays as it is", async () => {
    const app = await hotplugApp();
    const { running } = await startRack(SPEC, { baseDir: app.dir, plan: "update" });
    const planFile = join(app.dir, "test.plan");
    const plan = [await app.read("test.plan"), (await stat(planFile)).mtimeMs];
    await app.write("plugins/twice.ts", tool("twice", "text + text"));
    const plugged = await running.reload();
    expect(plugged.map((result) => [result.device, result.mode, result.error ?? null])).toEqual([
      ["twice", "plug", null],
    ]);
    expect(await host(running).names()).toEqual(["lower", "twice", "upper"]);
    expect(await host(running).run("twice", "ab")).toBe("abab");
    await app.write("plugins/lower.ts", tool("lower", '"_" + text.toLowerCase()'));
    await running.reload();
    expect(await host(running).run("lower", "Hi")).toBe("_hi");
    await rm(join(app.dir, "plugins", "upper.ts"));
    const unplugged = await running.reload();
    expect(unplugged.map((result) => [result.device, result.mode])).toEqual([["upper", "unplug"]]);
    expect(await host(running).names()).toEqual(["lower", "twice"]);
    expect(names(running)).toEqual(["lower", "twice", "host"]);
    expect([await app.read("test.plan"), (await stat(planFile)).mtimeMs]).toEqual(plan);
    expect(running.status().find((s) => s.name === "host")?.state).toBe("online");
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#which-events-go-out
  test("a reload plugs several devices in below a host that is busy, and waits for it only at its end", async () => {
    const app = await hotplugApp();
    const { running, rec } = await startRack(SPEC, { baseDir: app.dir, plan: false, watchdog: 0 });
    const busy = host(running).busy();
    const models = ["one", "three", "two"];
    for (const model of models) await app.write(`plugins/${model}.ts`, tool(model, "text"));
    const reload = running.reload();
    try {
      const plugs = () => rec.events.filter((e) => e.type === "swap" && e.action === "plug");
      await waitFor(() => plugs().length === 3, 20_000);
      for (const model of models) expect(await running.call(`${model}.tool`, "run", "x")).toBe("x");
    } finally {
      await app.write("free", "");
    }
    await busy;
    expect(steps(await reload).sort()).toEqual(["one plug", "three plug", "two plug"]);
    expect(((await host(running).names()) as string[]).sort()).toEqual([
      "lower",
      ...models,
      "upper",
    ]);
  }, 30_000);

  // @doc docs/guides/hotplug.md#when-changes-apply
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#which-events-go-out
  test.each([
    ["replaces by a hot swap", ""],
    ["replaces by a cold swap", '\n  swap: "cold",'],
    ["fails to replace", '\n  activate() {\n    throw new Error("no");\n  },'],
  ])(
    "a host that the same reload %s hears what a new device emits in its activate",
    async (_, more) => {
      const app = await hotplugApp();
      // It hands what it has heard over, so that it doesn't matter which instance heard it.
      const hands = (extra: string) =>
        HOST.replace(
          'model: "host",',
          `model: "host",
  snapshot: () => heard,
  restore: (_ctx, state) => {
    heard.unshift(...(state as string[]));
  },${extra}`,
        );
      await app.write("devices/host.ts", hands(more.includes("cold") ? more : ""));
      const { running, rec } = await startRack(SPEC, { baseDir: app.dir, plan: false });
      const activate = `
  activate: (ctx) => ctx.emit.tool.ran({ text: "here" }),`;
      await app.write("plugins/upper2.ts", tool("upper2", "text", activate));
      await app.write(
        "devices/host.ts",
        `${hands(more)}\n// Its next version.\nconsole.debug("");\n`,
      );
      expect(steps(await running.reload()).sort()).toEqual([
        more.includes("throw") ? "host hot RACK_HOOK_FAILED" : `host ${more ? "cold" : "hot"}`,
        "upper2 plug",
      ]);
      await waitFor(async () => ((await host(running).heard()) as string[]).length > 0);
      expect(await host(running).heard()).toEqual(["upper2:here"]);
      expect(rec.logs.filter((e) => e.message.startsWith("dropped event"))).toEqual([]);
    },
  );

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#which-events-go-out
  test("a host that crashes after it heard what a new device emitted in its activate doesn't hear it again, while the reload goes on", async () => {
    const app = await hotplugApp();
    const crashes = `const crash = import.meta.dir + "/../crash";
setInterval(() => {
  if (!existsSync(crash)) return;
  rmSync(crash);
  process.exit(7);
}, 5).unref();
`;
    const next = HOST.replace("import { existsSync }", "import { existsSync, rmSync }").replace(
      "const heard:",
      `${crashes}\nconst heard:`,
    );
    const last = (waits: string) => `import { existsSync } from "node:fs";
import { device } from "racku";
import { Host } from "../connectors.ts";

export default device({
  model: "last",
  needs: { host: Host },
  async powerOn(ctx) {
    ${waits}
  },
});
`;
    await app.write("devices/last.ts", last(""));
    const { running, rec } = await startRack(
      { ...SPEC, roots: ["last"] },
      { baseDir: app.dir, plan: false },
    );
    expect(names(running)).toEqual(["lower", "upper", "host", "last"]);
    const activate = `
  activate: (ctx) => ctx.emit.tool.ran({ text: "here" }),`;
    await app.write("plugins/more.ts", tool("more", "text", activate));
    await app.write("devices/host.ts", next);
    await app.write(
      "devices/last.ts",
      last('while (!existsSync(ctx.baseDir + "/free")) await Bun.sleep(5);'),
    );
    const reload = running.reload();
    try {
      await waitFor(async () => ((await host(running).heard()) as string[]).length === 1);
      const started = () =>
        rec.events.filter((e) => e.type === "power" && e.device === "host" && e.state === "on");
      const before = started().length;
      await app.write("crash", "");
      await waitFor(() => started().length > before);
      expect(status(running, "last")?.state).toBe("swapping");
      await host(running).run("more", "again");
      await waitFor(async () => ((await host(running).heard()) as string[]).length > 0);
      expect(await host(running).heard()).toEqual(["more:again"]);
    } finally {
      await app.write("free", "");
    }
    expect(steps(await reload).sort()).toEqual(["host hot", "last hot", "more plug"]);
  }, 30_000);

  test("a file that can't run is left out with a log entry, and the rest of the rack starts", async () => {
    const app = await hotplugApp();
    await app.write("plugins/broken.ts", "export default device({");
    await app.write("plugins/plain.ts", "export default 42;\n");
    await app.write("plugins/host.ts", tool("host", "text"));
    await app.write("plugins/twin-a.ts", tool("twin", "text"));
    await app.write("plugins/twin-b.ts", tool("twin", "text"));
    await app.write(
      "plugins/needy.ts",
      tool("needy", "text", "\n  needs: { other: Host },").replace(
        'import { Tool } from "../connectors.ts";',
        'import { Host, Tool } from "../connectors.ts";',
      ),
    );
    await app.write(
      "plugins/greedy.ts",
      tool("greedy", "text", "\n  needs: { tools: every(Tool) },").replace(
        'import { device } from "racku";',
        'import { device, every } from "racku";',
      ),
    );
    await app.write(
      "plugins/failing.ts",
      `import { device } from "racku";
import { Tool } from "../connectors.ts";

export default device({
  model: "failing",
  provides: { tool: Tool },
  powerOn() {
    throw new Error("no power");
  },
});
`,
    );
    await app.write(
      "plugins/refusing.ts",
      tool("refusing", "text", '\n  selfTest() { throw new Error("not ready"); },'),
    );
    // A macro would run in the rack's process as the file builds, so the build refuses it.
    // @decision .agents/decisions/261122_011655-security-review-fixes.md#code-loading-and-the-files-the-rack-writes
    await app.write("plugins/_now.ts", "export function now() {\n  return 1;\n}\n");
    await app.write(
      "plugins/timed.ts",
      tool("timed", "text").replace(
        'import { device } from "racku";',
        'import { device } from "racku";\nimport { now } from "./_now.ts" with { type: "macro" };\nnow();',
      ),
    );
    const { running, rec } = await startRack(SPEC, { baseDir: app.dir });
    expect(names(running)).toEqual(["lower", "upper", "host"]);
    expect(await host(running).names()).toEqual(["lower", "upper"]);
    const warnings = rec.logs.filter((entry) => entry.level === "warn").map((e) => e.message);
    const leftOut = (file: string, reason: string) =>
      expect(warnings).toContainEqual(
        expect.stringMatching(
          new RegExp(`^${RegExp.escape(join("plugins", file))} left out: .*${reason}`),
        ),
      );
    leftOut("broken.ts", "");
    leftOut("plain.ts", "");
    leftOut("host.ts", "model host is the model of");
    leftOut("twin-a.ts", "another hot-plug file declares model twin too");
    leftOut("twin-b.ts", "another hot-plug file declares model twin too");
    leftOut("needy.ts", "it needs host, which sits above host");
    leftOut("greedy.ts", "is an every need, which a hot-plug device can't have");
    leftOut("failing.ts", "no power");
    leftOut("refusing.ts", "not ready");
    leftOut("timed.ts", "Macros are disabled");
  });

  test("a file whose loading ends its Worker is left out, and a fixed file that does so fails the start", async () => {
    const app = await hotplugApp();
    const exiting = (model: string) => `${tool(model, "text")}process.exit(3);\n`;
    await app.write("plugins/exiting.ts", exiting("exiting"));
    const { running, rec } = await startRack(SPEC, { baseDir: app.dir });
    expect(names(running)).toEqual(["lower", "upper", "host"]);
    expect(await host(running).run("upper", "Hi")).toBe("HI");
    expect(rec.logs.filter((entry) => entry.level === "warn").map((e) => e.message)).toContainEqual(
      expect.stringMatching(
        new RegExp(
          `^${RegExp.escape(join("plugins", "exiting.ts"))} left out: .*exited with code 3`,
        ),
      ),
    );

    await app.write("devices/exiting.ts", exiting("fixed"));
    const error = await errorOf(startRack(SPEC, { baseDir: app.dir }));
    expect(error.code).toBe("RACK_MANIFEST");
    expect(error.message).toContain("exited with code 3");
  });

  // Bun's bundler kept where the link led first, so a reload swapped nothing, and left out the new
  // place's files as missing from the old one.
  // @doc docs/guides/hotplug.md#when-changes-apply
  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
  test("after a hot-plug directory's link changes, a reload applies the files where it leads then", async () => {
    const app = await tempApp();
    apps.push(app);
    await app.write("connectors.ts", CONNECTORS);
    await app.write("devices/host.ts", HOST);
    await app.write("first/lower.ts", tool("lower", "text.toLowerCase()"));
    await app.write("first/upper.ts", tool("upper", "text.toUpperCase()"));
    await app.write("second/twice.ts", tool("twice", "text + text"));
    await app.write("second/upper.ts", tool("upper", 'text.toUpperCase() + "!"'));
    const link = (target: string) =>
      symlink(join(app.dir, target), join(app.dir, "plugins"), WINDOWS ? "junction" : "dir");
    await link("first");
    const { running, rec } = await startRack(SPEC, { baseDir: app.dir });
    expect(names(running)).toEqual(["lower", "upper", "host"]);
    expect(await host(running).run("upper", "Hi")).toBe("HI");
    await unlink(join(app.dir, "plugins"));
    await link("second");
    expect(summary(await running.reload()).sort()).toEqual([
      ["lower", "unplug", null],
      ["twice", "plug", null],
      ["upper", "hot", null],
    ]);
    expect(names(running)).toEqual(["twice", "upper", "host"]);
    expect(await host(running).run("upper", "Hi")).toBe("HI!");
    expect(await host(running).run("twice", "Hi")).toBe("HiHi");
    expect(rec.logs.filter((entry) => entry.message.includes("left out"))).toEqual([]);
  });

  // The scan of the outer directory found the file, and that of the inner one found it again, so
  // that it was left out as a second file of its model.
  // @doc docs/guides/hotplug.md#hot-plug-directories
  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#hot-plug-directories
  test("a hot-plug directory can lie in another, and a file that both hold is one device", async () => {
    const app = await hotplugApp();
    await app.write("plugins/more/twice.ts", toolAt(2, "twice", "text + text"));
    await app.write("plugins/.extra/third.ts", toolAt(2, "third", "text"));
    const { running, rec } = await startRack(
      { ...SPEC, hotplug: ["./plugins", "./plugins/more", "./plugins/.extra"] },
      { baseDir: app.dir },
    );
    expect(names(running)).toEqual(["lower", "third", "twice", "upper", "host"]);
    expect(await host(running).run("twice", "Hi")).toBe("HiHi");
    expect(rec.logs.filter((entry) => entry.message.includes("left out"))).toEqual([]);
  });

  test("a file that is left out runs at the reload after it is fixed", async () => {
    const app = await hotplugApp();
    await app.write("plugins/twice.ts", "export default device({");
    const { running } = await startRack(SPEC, { baseDir: app.dir });
    expect(await host(running).names()).toEqual(["lower", "upper"]);
    await app.write("plugins/twice.ts", tool("twice", "text + text"));
    await running.reload();
    expect(await host(running).names()).toEqual(["lower", "twice", "upper"]);
  });

  // A hot-plug file that fails at a reload, with no operation of a user, leaves the reports
  // answering, in JSON.
  // @doc docs/reference/reports.md#errors-in-reports
  // @decision .agents/decisions/261210_222701-error-data-in-reports.md#tests
  test("a file that fails to load or to plug at a reload, with a bigint in its error, leaves status() and history() answering", async () => {
    const app = await hotplugApp();
    const { running, rec } = await startRack(SPEC, { baseDir: app.dir });
    const thrown =
      'new RackError("RACK_HOOK_FAILED", "failed with data", { count: 12345678901234567890n })';
    // One fails as it loads, and is left out before it plugs; the other fails in activate.
    await app.write("plugins/broken.ts", `import { RackError } from "racku";\nthrow ${thrown};\n`);
    await app.write(
      "plugins/active.ts",
      tool("active", "text")
        .replace('import { device } from "racku";', 'import { device, RackError } from "racku";')
        .replace("  powerOn:", `  activate() {\n    throw ${thrown};\n  },\n  powerOn:`),
    );
    const results = await running.reload();
    const failed = {
      code: "RACK_HOOK_FAILED",
      message: "failed with data",
      data: { count: "12345678901234567890n" },
    };
    expect(results).toEqual([
      { device: "active", from: null, to: expect.any(String), mode: "plug", error: failed },
    ]);
    for (const report of [running.status(), running.history(), running.events(), rec.events]) {
      expect(() => JSON.stringify(report)).not.toThrow();
    }
    expect(running.history()[0]).toMatchObject({
      device: "active",
      cause: "reload",
      error: failed,
    });
    expect(names(running)).toEqual(["lower", "upper", "host"]);
    expect(rec.logs.map((entry) => entry.message)).toContainEqual(
      expect.stringMatching(
        new RegExp(`^${RegExp.escape(join("plugins", "broken.ts"))} left out: .*failed with data`),
      ),
    );
  });

  test("a changed file that doesn't build keeps its device on the firmware it runs, degraded", async () => {
    const app = await hotplugApp();
    const { running } = await startRack(SPEC, { baseDir: app.dir });
    await app.write("plugins/upper.ts", "export default device({");
    const results = await running.reload();
    expect(results.map((result) => [result.device, result.error?.code ?? null])).toEqual([
      ["upper", "RACK_SWAP_REJECTED"],
    ]);
    expect(running.status().find((s) => s.name === "upper")?.state).toBe("degraded");
    expect(await host(running).run("upper", "Hi")).toBe("HI");
  });

  // @doc docs/reference/limits.md#hot-plug-devices
  test("hot-plug devices that don't fit the rack are left out, last in order first", async () => {
    const app = await hotplugApp();
    const { running, rec } = await startRack({ ...SPEC, size: 2 }, { baseDir: app.dir });
    expect(names(running)).toEqual(["lower", "host"]);
    expect(rec.logs.map((entry) => entry.message)).toContainEqual(
      expect.stringContaining(
        `${join("plugins", "upper.ts")} left out: the rack has no room for it`,
      ),
    );
  });

  test("the reload of hot-plug devices alone, which the watch of rack start runs, leaves the fixed devices on their firmware", async () => {
    const app = await hotplugApp();
    const { running } = await startRack(SPEC, { baseDir: app.dir });
    const firmware = () => running.status().find((s) => s.name === "host")?.firmware;
    const before = firmware();
    await app.write(
      "devices/host.ts",
      HOST.replace("let changes = 0;", "let changes = 0;\nconst edited = 1;\nvoid edited;"),
    );
    await app.write("plugins/twice.ts", tool("twice", "text + text"));
    await reloadHotplug(running);
    expect(await host(running).names()).toEqual(["lower", "twice", "upper"]);
    expect(firmware()).toBe(before);
    await running.reload();
    expect(firmware()).not.toBe(before);
  });

  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
  test("the reload of hot-plug devices alone applies the change of a hot-plug file that a spec in devices names too, and leaves the spec's device on its firmware", async () => {
    const app = await hotplugApp();
    const devices = ["./devices", slot("./plugins/upper.ts", { name: "shout" })];
    const { running } = await startRack(
      { ...SPEC, devices, roots: ["host", "shout"] },
      { baseDir: app.dir },
    );
    const first = status(running, "upper")?.firmware;
    expect(status(running, "shout")?.firmware).toBe(first);
    await app.write("plugins/upper.ts", tool("upper", 'text.toUpperCase() + "!"'));
    expect(summary(await reloadHotplug(running))).toEqual([["upper", "hot", null]]);
    expect(status(running, "shout")?.firmware).toBe(first);
    expect(status(running, "upper")?.firmware).not.toBe(first);
  });

  test("a hot-plug device's priority sets where it comes in the host's order", async () => {
    const app = await hotplugApp();
    await app.write("plugins/zeta.ts", tool("zeta", "text", "\n  priority: 10,"));
    const { running } = await startRack(SPEC, { baseDir: app.dir });
    expect(await host(running).names()).toEqual(["zeta", "lower", "upper"]);
  });

  // The plan patches every need of its devices, but not one that a swap or a restart adds, which
  // took the one device below that provided its connector, a hot-plug device too, whose later
  // changes and whose unplug then failed, since the host used it.
  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#hot-plug-directories
  test.each([
    ["swap", (running: RackHandle) => running.swap("host")],
    ["restart", (running: RackHandle) => running.restart("host")],
  ])(
    "a need that a %s adds to a fixed device is wired to no hot-plug device: it fails while only one provides it, and takes a fixed device beside one",
    async (_, update) => {
      const app = await auxApp();
      await app.write(
        "plugins/both.ts",
        tool("both", "text")
          .replace("{ Tool }", "{ Aux, Tool }")
          .replace("provides: { tool: Tool }", "provides: { tool: Tool, aux: Aux }")
          .replace("tool: {\n", 'aux: { version: () => "hot-plug" },\n    tool: {\n'),
      );
      const adding = HOST.replace("{ Host, Tool }", "{ Aux, Host, Tool }")
        .replace("needs: { tools: every(Tool) },", "needs: { tools: every(Tool), aux: Aux },")
        .replace(
          "names: () =>",
          "names: async () => [await ctx.ports.aux.version(undefined)],\n        others: () =>",
        );
      for (const roots of [["host"], ["host", "aux"]]) {
        await app.write("devices/host.ts", HOST);
        const { running } = await startRack({ ...SPEC, roots }, { baseDir: app.dir, plan: false });
        expect(names(running)).toEqual([...roots.slice(1), "both", "lower", "upper", "host"]);
        await app.write("devices/host.ts", adding);
        if (roots.length === 1) {
          const error = await errorOf(update(running));
          expect(error.code).toBe("RACK_MANIFEST");
          expect(error.message).toContain("host.aux (test.aux/v1): no device below U4 provides it");
          expect(await host(running).names()).toEqual(["both", "lower", "upper"]);
        } else {
          await update(running);
          expect(await host(running).names()).toEqual(["v1"]);
        }
        await running.stop();
      }
    },
  );

  test("a hot-plug device that crashes fails only the calls to it", async () => {
    const app = await hotplugApp();
    const { running } = await startRack(SPEC, { baseDir: app.dir, faultInjection: true });
    await running.injectFault("upper", "crash");
    expect(await host(running).run("lower", "Hi")).toBe("hi");
    // The crash comes after injectFault() returns; the reset brings upper back.
    await waitFor(() => {
      const upper = running.status().find((s) => s.name === "upper");
      return upper?.crashes === 1 && upper.state === "online";
    });
    expect(await host(running).run("upper", "Hi")).toBe("HI");
    expect(running.status().find((s) => s.name === "host")?.state).toBe("online");
  });

  test("under rack start, a changed fixed plan stops reload(), and not the reloads of hot-plug devices alone", async () => {
    const app = await hotplugApp();
    const { running } = await startRack(SPEC, { baseDir: app.dir, plan: true });
    // host needs a new fixed device now, so the fixed plan no longer fits the plan file.
    await app.write(
      "devices/host.ts",
      HOST.replace(
        "needs: { tools: every(Tool) },",
        "needs: { tools: every(Tool), extra: Extra },",
      ).replace(
        'import { Host, Tool } from "../connectors.ts";',
        'import { Extra, Host, Tool } from "../connectors.ts";',
      ),
    );
    await app.write(
      "connectors.ts",
      `${CONNECTORS}\nexport const Extra = connector("test.extra/v1", { ping: rpc(v.undefined(), v.string()) });\n`,
    );
    await app.write(
      "devices/extra.ts",
      `import { device } from "racku";
import { Extra } from "../connectors.ts";
export default device({ model: "extra", provides: { extra: Extra }, powerOn: () => ({ extra: { ping: () => "pong" } }) });
`,
    );
    const refused = await errorOf(running.reload());
    expect([refused.code, refused.message]).toEqual([
      "RACK_SWAP_REJECTED",
      expect.stringContaining("test.plan no longer fits the devices"),
    ]);
    await app.write("plugins/twice.ts", tool("twice", "text + text"));
    await reloadHotplug(running);
    expect(await host(running).names()).toEqual(["lower", "twice", "upper"]);
  });

  // The reload of hot-plug devices alone gives each fixed device its slot's file, as it gives it
  // its slot's firmware and form. It took the file from the models of the last full scan, so it
  // replaced a fixed device whose file differed from that model's: here after a full reload that
  // the plan file refused, whose scan found aux in devices/aux2.ts.
  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
  test("after a full reload that the plan file refuses, the reload of hot-plug devices alone replaces no fixed device whose file was renamed", async () => {
    const app = await auxApp();
    const { running } = await startRack(AUX_SPEC, { baseDir: app.dir, plan: true });
    const auxStatus = () => running.status().find((s) => s.name === "aux");
    const before = auxStatus();
    await renameAux(app);
    await needExtra(app);
    const refused = await errorOf(running.reload());
    expect([refused.code, refused.message]).toEqual([
      "RACK_SWAP_REJECTED",
      expect.stringContaining("test.plan no longer fits the devices"),
    ]);
    await app.write("plugins/twice.ts", tool("twice", "text + text"));
    expect(summary(await reloadHotplug(running))).toEqual([["twice", "plug", null]]);
    expect(await host(running).names()).toEqual(["lower", "twice", "upper"]);
    expect([auxStatus()?.source, auxStatus()?.firmware]).toEqual([
      before?.source,
      before?.firmware,
    ]);
    expect(await running.call("aux.aux", "version", undefined)).toBe("v1");
  });

  // A rollback gives the slot the file of the firmware that it installs, which the reload of
  // hot-plug devices alone keeps: from the models of the last full scan, it put back the file that
  // the scan found, and undid the rollback.
  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
  test("after a rollback to the firmware of a file that the scan no longer finds, the reload of hot-plug devices alone keeps the rollback", async () => {
    const app = await auxApp();
    const { running } = await startRack(AUX_SPEC, { baseDir: app.dir });
    const auxStatus = () => running.status().find((s) => s.name === "aux");
    const before = auxStatus();
    await renameAux(app);
    expect(summary(await running.reload())).toEqual([["aux", "hot", null]]);
    expect(auxStatus()?.source).toBe(join(app.dir, "devices", "aux2.ts"));
    expect(await running.call("aux.aux", "version", undefined)).toBe("v2");
    await running.rollback("aux");
    expect([auxStatus()?.source, auxStatus()?.firmware]).toEqual([
      before?.source,
      before?.firmware,
    ]);
    await app.write("plugins/twice.ts", tool("twice", "text + text"));
    expect(summary(await reloadHotplug(running))).toEqual([["twice", "plug", null]]);
    expect([auxStatus()?.source, auxStatus()?.firmware]).toEqual([
      before?.source,
      before?.firmware,
    ]);
    expect(await running.call("aux.aux", "version", undefined)).toBe("v1");
  });

  // A full reload that failed before it adopted its target left the models of its scan to the
  // reload of hot-plug devices alone, which placed the hot-plug devices around the running plan
  // with them. When the scan had lost a model of that plan, that reload failed with a TypeError,
  // without a code, and plugged nothing, so a changed fixed plan stopped the watch's reloads.
  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
  test("after a full reload that the plan file refuses, whose scan lost a model of the running plan, the reload of hot-plug devices alone plugs, and leaves the fixed devices as they are", async () => {
    const app = await auxApp();
    await app.write("devices/aux.ts", aux("v1", true));
    await app.write("devices/store.ts", STORE);
    const { running } = await startRack(AUX_SPEC, { baseDir: app.dir, plan: true });
    const fixed = () =>
      running
        .status()
        .filter((s) => s.hotplug !== true)
        .map((s) => [s.name, s.source, s.firmware]);
    const before = fixed();
    expect(before.map(([name]) => name).sort()).toEqual(["aux", "host", "store"]);
    await rm(join(app.dir, "devices", "store.ts"));
    await app.write("devices/aux.ts", aux("v2"));
    const refused = await errorOf(running.reload());
    expect([refused.code, refused.message]).toEqual([
      "RACK_SWAP_REJECTED",
      expect.stringContaining("test.plan no longer fits the devices: store is gone"),
    ]);
    await app.write("plugins/twice.ts", tool("twice", "text + text"));
    expect(summary(await reloadHotplug(running))).toEqual([["twice", "plug", null]]);
    expect(await host(running).names()).toEqual(["lower", "twice", "upper"]);
    expect(fixed()).toEqual(before);
    expect(await running.call("aux.aux", "version", undefined)).toBe("v1");
    expect(await running.call("store.store", "id", undefined)).toBe("store");
  });

  // The copies of fixed models that hot-plug devices own are hot-plug instances, which the reload
  // of hot-plug devices alone compares with the models of the last full scan: those of a full
  // reload that the plan file refused gave keeper's copy of aux the renamed file, which it swapped
  // in, while the fixed aux kept its own.
  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
  test("after a full reload that the plan file refuses, the reload of hot-plug devices alone leaves a copy of a fixed model that a hot-plug device owns as it is", async () => {
    const app = await auxApp();
    await app.write("plugins/keeper.ts", KEEPER);
    const { running } = await startRack(AUX_SPEC, { baseDir: app.dir, plan: true });
    const copy = () => running.status().find((s) => s.name === "keeper-aux");
    const before = copy();
    expect(before?.hotplug).toBe(true);
    expect(await host(running).run("keeper", "!")).toBe("v1!");
    await renameAux(app);
    await needExtra(app);
    const refused = await errorOf(running.reload());
    expect(refused.message).toContain("test.plan no longer fits the devices");
    await app.write("plugins/twice.ts", tool("twice", "text + text"));
    expect(summary(await reloadHotplug(running))).toEqual([["twice", "plug", null]]);
    expect([copy()?.source, copy()?.firmware]).toEqual([before?.source, before?.firmware]);
    expect(await host(running).run("keeper", "!")).toBe("v1!");
  });

  // @doc docs/guides/updates.md#history
  // @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#update-history
  test("a hot-plug device whose copy of a fixed model fails to plug is in the history beside the copy", async () => {
    const app = await auxApp();
    const powerOn = "powerOn: () => ({";
    expect(aux("v1")).toContain(powerOn);
    await app.write(
      "devices/aux.ts",
      `import { existsSync } from "node:fs";
import { join } from "node:path";
${aux("v1").replace(powerOn, "powerOn: () => (refuse(), {")}
function refuse() {
  if (existsSync(join(import.meta.dir, "broken"))) throw new Error("aux is broken");
}
`,
    );
    const { running } = await startRack(AUX_SPEC, { baseDir: app.dir });
    await app.write("devices/broken", "");
    await app.write("plugins/keeper.ts", KEEPER);
    const failed = [
      ["keeper-aux", "plug", "RACK_HOOK_FAILED"],
      ["keeper", "plug", "RACK_SWAP_REJECTED"],
    ];
    expect(summary(await reloadHotplug(running))).toEqual(failed);
    expect(summary(running.history().toReversed())).toEqual(failed);
  });

  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#failures
  test("a hot-plug device that fails to plug takes the copy of a fixed model that it owns with it", async () => {
    const app = await auxApp();
    const { running } = await startRack(AUX_SPEC, { baseDir: app.dir });
    const names = () => running.status().map(({ name }) => name);
    const before = names();
    const powerOn = "powerOn: (ctx) => (";
    expect(KEEPER).toContain(powerOn);
    await app.write(
      "plugins/keeper.ts",
      `${KEEPER.replace(powerOn, `${powerOn}refuse(), `)}
function refuse() {
  throw new Error("keeper is broken");
}
`,
    );
    expect(summary(await reloadHotplug(running))).toEqual([
      ["keeper-aux", "plug", null],
      ["keeper", "plug", "RACK_HOOK_FAILED"],
    ]);
    expect(names()).toEqual(before);
  });

  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#failures
  // @decision .agents/decisions/261112_035942-rack-architecture.md#gravity-rule
  test("the copies of a hot-plug device that fails to plug leave from the top down, so that each still reaches those below it", async () => {
    const app = await auxApp();
    await app.write("devices/store.ts", STORE);
    const provides = "provides: { aux: Aux },";
    const owning = aux("v1", true)
      .replace("{ device }", "{ device, own }")
      .replace("store: Store }", "store: own(Store) }");
    expect(owning).toContain(provides);
    await app.write(
      "devices/aux.ts",
      owning.replace(
        provides,
        `${provides}
  powerOff: async (ctx) => ctx.log.info("leaves " + (await ctx.ports.store.id(undefined))),`,
      ),
    );
    const { running, rec } = await startRack(AUX_SPEC, { baseDir: app.dir });
    await app.write(
      "plugins/keeper.ts",
      KEEPER.replace("needs:", "activate: () => {\n    throw 0;\n  },\n  needs:"),
    );
    expect(summary(await reloadHotplug(running))).toEqual([
      ["keeper-aux-store", "plug", null],
      ["keeper-aux", "plug", null],
      ["keeper", "plug", "RACK_HOOK_FAILED"],
    ]);
    const leaves = rec.logs.filter(({ message }) => message.startsWith("leaves"));
    expect(leaves.map(({ device, message }) => [device, message])).toEqual([
      ["keeper-aux", "leaves store"],
    ]);
  });

  // A full reload that adopted its plan in part, here since the new aux failed to start, recorded
  // as the fixed plan every instance that ran, hot-plug devices too, at the slots that hot-plug
  // devices move them to. So the reload of hot-plug devices alone left out those that ran, as
  // taking the names of other instances, and failed with a TypeError, without a code, once the
  // file of one was gone.
  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
  test("after a full reload that adopts its plan in part, the reload of hot-plug devices alone plugs and unplugs them, and leaves out none that runs", async () => {
    const app = await auxApp();
    const { running, rec } = await startRack(AUX_SPEC, { baseDir: app.dir });
    const leftOut = () => rec.logs.filter((entry) => entry.message.includes(" left out: "));
    await app.write("devices/aux.ts", failingAux("v2"));
    expect(summary(await running.reload())).toEqual([["aux", "hot", "RACK_HOOK_FAILED"]]);
    await app.write("plugins/twice.ts", tool("twice", "text + text"));
    expect(summary(await reloadHotplug(running))).toEqual([["twice", "plug", null]]);
    await rm(join(app.dir, "plugins", "upper.ts"));
    expect(summary(await reloadHotplug(running))).toEqual([["upper", "unplug", null]]);
    expect(await host(running).names()).toEqual(["lower", "twice"]);
    expect(leftOut()).toEqual([]);
    expect(await running.call("aux.aux", "version", undefined)).toBe("v1");
  });

  // A device that the full reload was to unplug stays while aux, whose replacement failed, still
  // uses it, so the plan that runs holds an instance whose file the scan no longer finds. The
  // reload of hot-plug devices alone placed them with the models of that scan alone, and failed
  // with a TypeError, without a code.
  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
  test("after a full reload that adopts its plan in part and keeps a device whose file is gone, the reload of hot-plug devices alone plugs and unplugs them", async () => {
    const app = await auxApp();
    await app.write("devices/aux.ts", aux("v1", true));
    await app.write("devices/store.ts", STORE);
    const { running, rec } = await startRack(AUX_SPEC, { baseDir: app.dir, plan: false });
    await rm(join(app.dir, "devices", "store.ts"));
    await app.write("devices/aux.ts", failingAux("v2"));
    expect(summary(await running.reload())).toEqual([
      ["aux", "hot", "RACK_HOOK_FAILED"],
      ["store", "unplug", "RACK_SWAP_REJECTED"],
    ]);
    await rm(join(app.dir, "plugins", "upper.ts"));
    await app.write("plugins/twice.ts", tool("twice", "text + text"));
    expect(summary(await reloadHotplug(running))).toEqual([
      ["twice", "plug", null],
      ["upper", "unplug", null],
    ]);
    expect(await host(running).names()).toEqual(["lower", "twice"]);
    expect(rec.logs.filter((entry) => entry.message.includes(" left out: "))).toEqual([]);
    expect(running.status().map((s) => [s.name, s.u])).toEqual([
      ["store", 1],
      ["aux", 2],
      ["lower", 3],
      ["twice", 4],
      ["host", 5],
    ]);
    expect(await running.call("aux.aux", "version", undefined)).toBe("v1");
    expect(await running.call("store.store", "id", undefined)).toBe("store");
  });

  // A reload of hot-plug devices alone compared every instance of a fixed file with one build of
  // it, the firmware of the file's first fixed instance, so after a rollback of one instance it
  // swapped another to that firmware: here it took owner's copy of aux forward again to v2.
  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
  test("after a rollback of an instance of a fixed file, the reload of hot-plug devices alone replaces no instance of that file", async () => {
    const app = await auxApp();
    await app.write("devices/owner.ts", OWNER);
    const { running } = await startRack(
      { ...SPEC, roots: ["host", "aux", "owner"] },
      { baseDir: app.dir },
    );
    const firmware = () => ["aux", "owner-aux"].map((name) => status(running, name)?.firmware);
    const version = (name: string) => running.call(`${name}.aux`, "version", undefined);
    const [v1] = firmware();
    await app.write("devices/aux.ts", aux("v2"));
    expect(summary(await running.reload())).toEqual([
      ["aux", "hot", null],
      ["owner-aux", "hot", null],
    ]);
    const [v2] = firmware();
    await running.rollback("owner-aux");
    expect(firmware()).toEqual([v2, v1]);
    await app.write("plugins/twice.ts", tool("twice", "text + text"));
    expect(summary(await reloadHotplug(running))).toEqual([["twice", "plug", null]]);
    expect(firmware()).toEqual([v2, v1]);
    expect([await version("aux"), await version("owner-aux")]).toEqual(["v2", "v1"]);
  });

  // The copies of fixed models that hot-plug devices own keep their firmware at a reload of
  // hot-plug devices alone too, which compared keeper's copy of aux with the firmware of the fixed
  // aux, and so swapped it to the firmware that aux was rolled back to.
  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
  test("after a rollback of a fixed device, the reload of hot-plug devices alone leaves a copy of its model that a hot-plug device owns on its firmware", async () => {
    const app = await auxApp();
    await app.write("plugins/keeper.ts", KEEPER);
    const { running } = await startRack(AUX_SPEC, { baseDir: app.dir });
    await app.write("devices/aux.ts", aux("v2"));
    expect(summary(await running.reload())).toEqual([
      ["aux", "hot", null],
      ["keeper-aux", "hot", null],
    ]);
    const copy = status(running, "keeper-aux")?.firmware;
    expect(await host(running).run("keeper", "!")).toBe("v2!");
    await running.rollback("aux");
    expect(await running.call("aux.aux", "version", undefined)).toBe("v1");
    await app.write("plugins/twice.ts", tool("twice", "text + text"));
    expect(summary(await reloadHotplug(running))).toEqual([["twice", "plug", null]]);
    expect(status(running, "keeper-aux")?.firmware).toBe(copy);
    expect(await host(running).run("keeper", "!")).toBe("v2!");
    expect(await running.call("aux.aux", "version", undefined)).toBe("v1");
  });

  // A copy of a fixed model that a hot-plug device owns keeps its file with its firmware at a
  // reload of hot-plug devices alone: that reload gave it the file of its model at the last full
  // scan, which a later restart of the copy would build.
  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
  test("after a rollback of a copy of a fixed model that a hot-plug device owns, the reload of hot-plug devices alone keeps its file and its firmware", async () => {
    const app = await auxApp();
    await app.write("plugins/keeper.ts", KEEPER);
    const { running } = await startRack(AUX_SPEC, { baseDir: app.dir });
    const copy = () => status(running, "keeper-aux");
    const before = copy();
    await renameAux(app);
    expect(summary(await running.reload())).toEqual([
      ["aux", "hot", null],
      ["keeper-aux", "hot", null],
    ]);
    expect(copy()?.source).toBe(join(app.dir, "devices", "aux2.ts"));
    await running.rollback("keeper-aux");
    expect([copy()?.source, copy()?.firmware]).toEqual([before?.source, before?.firmware]);
    await app.write("plugins/twice.ts", tool("twice", "text + text"));
    expect(summary(await reloadHotplug(running))).toEqual([["twice", "plug", null]]);
    expect([copy()?.source, copy()?.firmware]).toEqual([before?.source, before?.firmware]);
    expect(await host(running).run("keeper", "!")).toBe("v1!");
  });

  // A contract change also takes along the devices that a changed one waits for, and so the reload
  // of hot-plug devices alone gave keeper's copy of aux the firmware that the fixed aux was rolled
  // back to, which alone has the member that keeper's new version needs.
  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
  test("after a rollback of a fixed device, the reload of hot-plug devices alone leaves a copy of its model on its firmware when its owner's new version needs what only the fixed device gives, and that version fails until a full reload", async () => {
    const app = await auxApp();
    await app.write(
      "connectors.ts",
      `${await app.read("connectors.ts")}export const Older = connector("test.aux/v1", {
  version: rpc(v.undefined(), v.string()),
  older: rpc(v.undefined(), v.string()),
});
`,
    );
    const older = (version: string) =>
      aux(version)
        .replaceAll("Aux", "Older")
        .replace("aux: { version", 'aux: { older: () => "", version');
    await app.write("devices/aux.ts", older("v1"));
    await app.write("plugins/keeper.ts", KEEPER);
    const { running } = await startRack(AUX_SPEC, { baseDir: app.dir });
    await app.write("devices/aux.ts", aux("v2"));
    await running.reload();
    await running.rollback("aux");
    const versions = async () => [
      await running.call("aux.aux", "version", undefined),
      await host(running).run("keeper", "!"),
    ];
    expect(await versions()).toEqual(["v1", "v2!"]);
    await app.write("plugins/keeper.ts", KEEPER.replaceAll("Aux", "Older"));
    expect(summary(await reloadHotplug(running))).toEqual([["keeper", "hot", "RACK_MANIFEST"]]);
    expect(await versions()).toEqual(["v1", "v2!"]);
    await app.write("devices/aux.ts", older("v3"));
    await running.reload();
    expect(await versions()).toEqual(["v3", "v3!"]);
  });

  test("rack plan lists the hot-plug devices with their slots, and the files left out", async () => {
    const app = await hotplugApp();
    await app.write("plugins/broken.ts", "export default device({");
    const report = await planRack(rack("test", SPEC), { baseDir: app.dir }, false);
    expect(report.text.split("\n").slice(2)).toEqual(["U1 host host -", ""]);
    expect(report.hotplug).toEqual(["U1 lower lower -", "U2 upper upper -"]);
    expect(report.leftOut.map((entry) => entry.path)).toEqual([join("plugins", "broken.ts")]);
  });
});

/** Each device's form, by name, as `status()` reports it: `chassis` only with its process's id. */
function forms(running: RackHandle): Record<string, string> {
  return Object.fromEntries(
    running
      .status()
      .map((s) => [
        s.name,
        s.form === undefined ? "sled" : (s.pid ?? 0) > 0 ? s.form : `${s.form} without a pid`,
      ]),
  );
}

// A reload that fails in part, a rollback, and a fallback leave other firmware running than the
// plan's, and each later reload of the hot-plug devices alone places them around what runs.
// @doc docs/guides/hotplug.md#where-hot-plug-devices-go
// @decision .agents/decisions/261223_010700-where-devices-sit.md#where-they-go
// @decision .agents/decisions/261223_010700-where-devices-sit.md#what-the-rack-records
describe("where hot-plug devices sit when other firmware runs than the plan's", () => {
  /** A rack of parts whose host reaches two hot-plug devices, `lower` and `upper`. */
  const startHost = async (
    files: Record<string, string> = {},
    spec: { roots?: string[]; size?: number } = {},
  ) => {
    const app = await partsApp(apps, {
      "devices/host.ts": part("host", { host: true }),
      "plugins/lower.ts": part("lower", { gives: "Tool" }),
      "plugins/upper.ts": part("upper", { gives: "Tool" }),
      ...files,
    });
    const { running, rec } = await startRack(
      { ...SPEC, ...spec },
      { baseDir: app.dir, plan: false },
    );
    /** Reloads the hot-plug devices alone, as rack start does when their files change. */
    const alone = async () => steps(await reloadHotplug(running));
    return { app, running, rec, alone, ...parts(app, running) };
  };
  const TWICE = part("twice", { gives: "Tool" });
  /** What has a tool say that it stops, and stop only once the app holds a file named `free`. */
  const STOPS_ONCE_FREE = `
  powerOff: async (ctx) => {
    ctx.log.info("the copy stops");
    ${ONCE_FREE.replace("return text;", "")};
  },`;

  test("a host whose new version has no every need, and doesn't start, stays above its hot-plug devices, and reaches the ones that come later", async () => {
    const { app, running, alone, sit, reaches } = await startHost();
    await app.write("devices/host.ts", part("host", { v: 2, fails: true }));
    expect(steps(await running.reload())).toEqual(["host hot RACK_HOOK_FAILED"]);
    expect(sit()).toEqual(["U1 lower", "U2 upper", "U3 host"]);
    expect(await reaches("host")).toEqual({ tools: ["lower", "upper"] });
    await app.write("plugins/twice.ts", TWICE);
    expect(await alone()).toEqual(["twice plug"]);
    expect(sit()).toEqual(["U1 lower", "U2 twice", "U3 upper", "U4 host"]);
    expect(await reaches("host")).toEqual({ tools: ["lower", "twice", "upper"] });
  });

  test("a host that resets as such a reload ends reaches its hot-plug devices once it runs again", async () => {
    const { app, running, crash, state, sit, reaches } = await startHost(
      { "devices/slow.ts": part("slow", { priority: -10 }) },
      { roots: ["host", "slow"] },
    );
    await app.write("devices/host.ts", part("host", { v: 2, fails: true }));
    await app.write("devices/slow.ts", part("slow", { v: 2, priority: -10, waits: true }));
    const reload = running.reload();
    await waitFor(() => state("host") === "degraded" && state("slow") === "swapping");
    await crash("host");
    await app.write("go", "");
    await reload;
    await waitFor(() => state("host") === "online");
    await waitFor(async () => {
      const { tools } = (await reaches("host")) as { tools: string[] };
      return tools.length === 2;
    });
    // The change's plan has slow above the new host, which needs nothing below it.
    expect(sit()).toEqual(["U1 slow", "U2 lower", "U3 upper", "U4 host"]);
  });

  test("a hot-plug device whose new version provides another connector, and doesn't start, stays below the host that reaches it", async () => {
    const { app, running, alone, sit, reaches } = await startHost();
    await app.write("plugins/upper.ts", part("upper", { v: 2, gives: "P", fails: true }));
    for (const reload of [async () => steps(await running.reload()), alone]) {
      expect(await reload()).toEqual(["upper hot RACK_HOOK_FAILED"]);
      expect(sit()).toEqual(["U1 lower", "U2 upper", "U3 host"]);
      expect(await reaches("host")).toEqual({ tools: ["lower", "upper"] });
    }
  });

  test("a hot-plug device that is rolled back to a version which the host should reach moves below the host", async () => {
    const { app, running, rec, sit, reaches } = await startHost();
    await app.write("plugins/upper.ts", part("upper", { v: 2, gives: "P" }));
    expect(steps(await running.reload())).toEqual(["upper hot"]);
    expect(sit()).toEqual(["U1 lower", "U2 host", "U3 upper"]);
    expect(await reaches("host")).toEqual({ tools: ["lower"] });
    await running.rollback("upper");
    expect(sit()).toEqual(["U1 lower", "U2 upper", "U3 host"]);
    expect(await reaches("host")).toEqual({ tools: ["lower", "upper"] });
    expect(placeWarnings(rec)).toEqual(["host: U2 -> U3", "upper: U3 -> U2"]);
  });

  test("hot-plug devices come and go beside a device that a change left out, and that stays", async () => {
    const { app, running, alone, sit, reaches } = await startHost(
      {
        "devices/b.ts": part("b", { gives: "B" }),
        "devices/d.ts": part("d", { gives: "D", needs: ["B"] }),
        "devices/x.ts": part("x", { needs: ["D"] }),
      },
      { roots: ["host", "b", "x"] },
    );
    expect(sit()).toEqual(["U1 b", "U2 lower", "U3 upper", "U4 host", "U5 d", "U6 x"]);
    await app.write("devices/x.ts", part("x", { v: 2, priority: 10, fails: true }));
    expect(steps(await running.reload())).toEqual([
      "x hot RACK_HOOK_FAILED",
      "d unplug RACK_SWAP_REJECTED",
    ]);
    await app.write("plugins/twice.ts", TWICE);
    expect(await alone()).toEqual(["twice plug"]);
    await unlink(join(app.dir, "plugins/upper.ts"));
    expect(await alone()).toEqual(["upper unplug"]);
    expect(await alone()).toEqual([]);
    expect(await reaches("host")).toEqual({ tools: ["lower", "twice"] });
    expect(await reaches("x")).toEqual({ d: "d1" });
    expect(running.status().length).toBe(6);
  });

  test("a hot-plug device takes the slot that a fixed device which failed to plug leaves free", async () => {
    const { app, running, alone, reaches } = await startHost(
      { "devices/a.ts": part("a", { priority: 10 }) },
      { roots: ["a", "host"], size: 5 },
    );
    await app.write("devices/b.ts", part("b", { priority: 5, fails: true }));
    const wider = rack("test", { ...SPEC, roots: ["a", "b", "host"], size: 5 });
    expect(steps(await running.reload(wider))).toEqual(["b plug RACK_HOOK_FAILED"]);
    await app.write("plugins/twice.ts", TWICE);
    expect(await alone()).toEqual(["twice plug"]);
    expect(await reaches("host")).toEqual({ tools: ["lower", "twice", "upper"] });
  });

  test("two fixed devices that need each other leave the hot-plug devices beside them where they belong, and their reloads change nothing", async () => {
    const { app, running, rec, alone, sit, reaches } = await startHost(
      {
        "devices/p.ts": part("p", { gives: "P" }),
        "devices/d.ts": part("d", { gives: "D", needs: ["P"] }),
        "plugins/upper.ts": part("upper", { gives: "Tool", needs: ["D"] }),
      },
      { roots: ["p", "d", "host"] },
    );
    await app.write("devices/d.ts", part("d", { v: 2, gives: "D", fails: true }));
    await app.write("devices/p.ts", part("p", { v: 2, gives: "P", needs: ["D"] }));
    const results = steps(await running.reload());
    expect(results).toContain("d hot RACK_HOOK_FAILED");
    expect(results).toContain("p hot");
    for (let i = 0; i < 2; i++) expect(await alone()).toEqual([]);
    expect(await reaches("host")).toEqual({ tools: ["lower", "upper"] });
    const order = sit().map((device) => device.replace(/^U\d+ /, ""));
    expect(order.indexOf("d")).toBeLessThan(order.indexOf("upper"));
    expect(order.indexOf("upper")).toBeLessThan(order.indexOf("host"));
    expect(placeWarnings(rec).filter((text) => text.startsWith("no order"))).toEqual([
      "no order of slots puts every device above what it needs: d → p → d",
    ]);
  });

  test("a fixed device that fell back to firmware whose provider is gone has no reload of the hot-plug devices alone report anything of it", async () => {
    const { app, running, alone, crash, state, reaches } = await startHost(
      { "devices/d.ts": part("d", { gives: "D" }), "devices/x.ts": part("x", { needs: ["D"] }) },
      { roots: ["host", "x"] },
    );
    await app.write("devices/x.ts", part("x", { v: 2 }));
    expect(steps(await running.reload())).toEqual(["x hot", "d unplug"]);
    await crash("x");
    // The record of a fallback comes after its instance serves.
    await waitFor(() => running.history()[0]?.mode === "restart");
    expect(state("x")).toBe("degraded");
    const records = running.history().length;
    expect(await alone()).toEqual([]);
    expect(running.history().length).toBe(records);
    await app.write("plugins/twice.ts", TWICE);
    expect(await alone()).toEqual(["twice plug"]);
    expect(await reaches("x")).toEqual({ d: "RACK_LINK_DOWN" });
  });

  test("a hot-plug device that falls back takes no other hot-plug device as its provider, so that each still comes and goes on its own", async () => {
    const { app, running, alone, crash, state, reaches } = await startHost(
      {
        "devices/b.ts": part("b", { gives: "B" }),
        "plugins/lower.ts": part("lower", { gives: "Tool", needs: ["B"] }),
      },
      { roots: ["host", "b"] },
    );
    await app.write("plugins/lower.ts", part("lower", { v: 2, gives: "Tool" }));
    await app.write("plugins/other.ts", part("other", { gives: "B" }));
    const without = rack("test", { ...SPEC, roots: ["host"] });
    expect(steps(await running.reload(without)).sort()).toEqual([
      "b unplug",
      "lower hot",
      "other plug",
    ]);
    await crash("lower");
    await waitFor(() => state("lower") === "degraded");
    expect(await reaches("lower")).toEqual({ b: "RACK_LINK_DOWN" });
    await unlink(join(app.dir, "plugins/other.ts"));
    expect(await alone()).toEqual(["lower hot", "other unplug"]);
  });

  test("a device that crashes again while its host takes in its fallback resets again", async () => {
    const { app, running, crash, crashes, state, reaches } = await startHost({
      "devices/host.ts": part("host", { host: true, busy: 300 }),
    });
    await app.write("plugins/upper.ts", part("upper", { v: 2, gives: "Tool" }));
    expect(steps(await running.reload())).toEqual(["upper hot"]);
    await crash("upper");
    await waitFor(() => state("upper") === "degraded");
    await crash("upper");
    await waitFor(() => crashes("upper") === 2 && state("upper") !== "resetting");
    expect(running.status().find(({ name }) => name === "upper")?.firmware).not.toBeNull();
    expect(await reaches("host")).toEqual({ tools: ["lower", "upper"] });
  });

  test("a host learns at once, while a reload runs, that a hot-plug device fell back to firmware without the connector", async () => {
    const { app, running, alone, crash, state, reaches } = await startHost(
      { "devices/slow.ts": part("slow", { priority: -10 }), "plugins/upper.ts": part("upper") },
      { roots: ["host", "slow"] },
    );
    await app.write("plugins/upper.ts", part("upper", { v: 2, gives: "Tool" }));
    expect(await alone()).toEqual(["upper hot"]);
    expect(await reaches("host")).toEqual({ tools: ["lower", "upper"] });
    await app.write("devices/slow.ts", part("slow", { v: 2, priority: -10, waits: true }));
    const reload = running.reload();
    await waitFor(() => state("slow") === "swapping");
    await crash("upper");
    await waitFor(() => running.history()[0]?.mode === "restart");
    expect(await reaches("host")).toEqual({ tools: ["lower"] });
    expect(state("slow")).toBe("swapping");
    await app.write("go", "");
    expect(steps(await reload)).toEqual(["slow hot"]);
  });

  test("a host reaches no copy whose owner fell back to firmware without the own need", async () => {
    const { app, running, crash, state, sit, reaches } = await startHost(
      {
        "devices/base.ts": part("base", { gives: "Tool" }),
        "devices/x.ts": part("x", { needs: ["Tool"] }),
        "devices/y.ts": part("y", { needs: ["Tool"] }),
      },
      { roots: ["host", "x", "y"] },
    );
    await app.write("devices/x.ts", part("x", { v: 2, owns: ["Tool"] }));
    expect(steps(await running.reload())).toEqual(["x-tool plug", "x hot"]);
    const tools = { tools: ["base", "lower", "upper"] };
    expect(await reaches("host")).toEqual(tools);
    await crash("x");
    await waitFor(() => state("x") === "degraded");
    expect(sit().some((seat) => seat.endsWith(" x-tool"))).toBe(true);
    await running.restart("y");
    expect(await reaches("host")).toEqual(tools);
  });

  // @doc docs/reference/limits.md#slots
  // @decision .agents/decisions/261223_010700-where-devices-sit.md#what-no-order-holds
  test("while fixed devices end past the rack's size, the hot-plug devices change, come, and go in the slots up to that end", async () => {
    const { app, running, rec, alone, reaches } = await startHost(
      {
        "devices/e.ts": part("e", { gives: "E" }),
        "devices/d.ts": part("d", { gives: "D", needs: ["E"] }),
        "devices/x.ts": part("x", { needs: ["D"] }),
        "devices/m.ts": part("m"),
        "devices/n.ts": part("n"),
      },
      { roots: ["host", "x"], size: 6 },
    );
    await app.write("devices/x.ts", part("x", { v: 2, priority: 10, fails: true }));
    await running.reload(rack("test", { ...SPEC, roots: ["host", "x", "m", "n"], size: 6 }));
    expect(running.status().length).toBe(8);
    expect(placeWarnings(rec).at(-1)).toBe("the devices end at U8, past the rack's 6U");
    expect(await alone()).toEqual([]);
    await app.write("plugins/lower.ts", part("lower", { v: 2, gives: "Tool" }));
    expect(await alone()).toEqual(["lower hot"]);
    await unlink(join(app.dir, "plugins/upper.ts"));
    expect(await alone()).toEqual(["upper unplug"]);
    expect(await reaches("host")).toEqual({ tools: ["lower"] });
    expect(await reaches("x")).toEqual({ d: "d1" });
  });

  // The plan has room for the copy, since x's new version is lower. As that one fails, the old one
  // fills the rack together with the rest.
  // @decision .agents/decisions/261223_010700-where-devices-sit.md#what-no-order-holds
  test("a reload doesn't warn that the devices end past the rack's size for a copy that leaves again, since its owner doesn't start", async () => {
    const { app, running, rec } = await startHost(
      { "devices/x.ts": part("x", { height: 3 }), "devices/b.ts": part("b", { gives: "B" }) },
      { roots: ["host", "x"], size: 6 },
    );
    await app.write("devices/x.ts", part("x", { v: 2, fails: true }));
    await app.write("plugins/owner.ts", part("owner", { owns: ["B"], fails: true }));
    expect(steps(await running.reload()).sort()).toEqual([
      "owner plug RACK_HOOK_FAILED",
      "owner-b plug",
      "x hot RACK_HOOK_FAILED",
    ]);
    expect(placeWarnings(rec)).toEqual([]);
    expect(running.status().map(({ name, height }) => [name, height])).toContainEqual(["x", 3]);
  });

  // While that reload runs, its plan has the host below the devices that it runs with.
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("a host whose new version has no every need, and doesn't start, goes on reaching and hearing its hot-plug devices while the reload unplugs another one that is busy", async () => {
    const app = await hotplugApp();
    await app.write("plugins/busy.ts", tool("busy", ONCE_FREE));
    const { running } = await startRack(SPEC, { baseDir: app.dir, plan: false });
    const h = host(running);
    expect(await h.names()).toEqual(["busy", "lower", "upper"]);
    const changes = await h.changes();
    const call = running.call("busy.tool", "run", "last", { timeout: 10_000 });
    await unlink(join(app.dir, "plugins/busy.ts"));
    await app.write(
      "devices/host.ts",
      HOST.replace("needs: { tools: every(Tool) },", "").replace(
        "powerOn(ctx) {",
        'powerOn(ctx) {\n    throw new Error("the host fails");',
      ),
    );
    const reload = running.reload();
    await waitFor(async () => (await h.changes()) > changes);
    expect(await h.names()).toEqual(["lower", "upper"]);
    expect(await h.run("lower", "FROM THE HOST")).toBe("from the host");
    await running.call("upper.tool", "run", "from outside");
    await waitFor(async () => ((await h.heard()) as string[]).length === 2);
    await app.write("free", "");
    expect(steps(await reload).sort()).toEqual(["busy unplug", "host hot RACK_HOOK_FAILED"]);
    expect(await call).toBe("last");
    expect(names(running)).toEqual(["lower", "upper", "host"]);
    expect(await h.names()).toEqual(["lower", "upper"]);
    expect(await h.changes()).toBe(changes + 1);
  });

  // The reload unplugs the copy that it had plugged in for bad, which no every need reaches.
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("a host is told once of a reload that plugs one device in, and unplugs another, while a third, which owns a copy, doesn't start", async () => {
    const app = await hotplugApp();
    const { running } = await startRack(SPEC, { baseDir: app.dir, plan: false });
    const h = host(running);
    expect(await h.names()).toEqual(["lower", "upper"]);
    const changes = await h.changes();
    await app.write("devices/base.ts", tool("base", "text"));
    const bad = tool(
      "bad",
      "text",
      "\n  needs: { base: own(Tool) },\n  activate: () => { throw 0 },",
    );
    await app.write("plugins/bad.ts", bad.replace("{ device }", "{ device, own }"));
    await app.write("plugins/more.ts", tool("more", "text"));
    await unlink(join(app.dir, "plugins/upper.ts"));
    expect(steps(await running.reload()).sort()).toEqual([
      "bad plug RACK_HOOK_FAILED",
      "bad-base plug",
      "more plug",
      "upper unplug",
    ]);
    expect(((await h.names()) as string[]).sort()).toEqual(["lower", "more"]);
    expect(await h.changes()).toBe(changes + 1);
  });

  // The copy, which no every need reaches, is all that the reload unplugs.
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test.each([
    ["its owner no longer needs", "", "owner hot", "owner-base unplug"],
    [
      "came with a device that doesn't start",
      "\n  activate: () => { throw 0 },",
      "owner plug RACK_HOOK_FAILED",
      "owner-base plug",
    ],
  ])(
    "a host reaches and hears what a reload plugs in before the reload unplugs a copy that %s",
    async (_, fails, ofOwner, ofCopy) => {
      const app = await hotplugApp();
      const owner = tool("owner", "text", `\n  needs: { base: own(Tool) },${fails}`);
      const owning = owner.replace("{ device }", "{ device, own }");
      await app.write("devices/base.ts", tool("base", "text", STOPS_ONCE_FREE));
      if (fails === "") await app.write("plugins/owner.ts", owning);
      const { running, rec } = await startRack(SPEC, { baseDir: app.dir, plan: false });
      const h = host(running);
      const changes = await h.changes();
      await app.write("plugins/owner.ts", fails === "" ? tool("owner", "text") : owning);
      const greets = '\n  activate: (ctx) => ctx.emit.tool.ran({ text: "hello" }),';
      await app.write("plugins/more.ts", tool("more", "text", greets));
      const reload = running.reload();
      await waitFor(() => rec.logs.some(({ message }) => message === "the copy stops"));
      expect(await h.names()).toContain("more");
      expect(await h.run("more", "a")).toBe("a");
      await waitFor(async () => ((await h.heard()) as string[]).length === 2);
      expect(await h.heard()).toEqual(["more:hello", "more:a"]);
      await app.write("free", "");
      expect(steps(await reload).sort()).toEqual(["more plug", ofOwner, ofCopy].sort());
      expect(await h.changes()).toBe(changes + 1);
    },
  );

  // d's old firmware, which stays as the new one fails, needs the host, so upper, which needs d, ends
  // above the host that it was plugged in below.
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test.each([
    ["", "nothing"],
    [", while it unplugs another one that is busy", "busy"],
    [", while it unplugs the copy of one that doesn't start", "copy"],
  ])(
    "a host neither lists nor hears a device that the reload plugs in below it, and then moves above it%s",
    async (_, goes) => {
      const unplugs = goes === "busy";
      const app = await hotplugApp();
      await unlink(join(app.dir, "plugins/upper.ts"));
      if (unplugs) await app.write("plugins/busy.ts", tool("busy", ONCE_FREE));
      const d = (needs: string, fails = "") => `import { device } from "racku";
import { D, Host } from "../connectors.ts";

export default device({
  model: "d",
  needs: { ${needs} },
  provides: { d: D },
  powerOn() {
    ${fails}
    return { d: { answer: () => "d" } };
  },
});
`;
      await app.write(
        "connectors.ts",
        `${CONNECTORS}\nexport const D = connector("test.d/v1", { answer: rpc(v.undefined(), v.string()) });\n`,
      );
      await app.write("devices/d.ts", d("host: Host"));
      await app.write("devices/base.ts", tool("base", "text", STOPS_ONCE_FREE));
      const { running, rec } = await startRack(
        { ...SPEC, roots: ["d", "host"] },
        { baseDir: app.dir, plan: false },
      );
      expect(names(running)).toEqual([...(unplugs ? ["busy"] : []), "lower", "host", "d"]);
      await app.write("devices/d.ts", d("", 'throw new Error("d fails");'));
      const upper = tool(
        "upper",
        "text.toUpperCase()",
        `
  needs: { d: D },
  activate: (ctx) => ctx.emit.tool.ran({ text: "here" }),`,
      );
      await app.write("plugins/upper.ts", upper.replace("{ Tool }", "{ D, Tool }"));
      const changes = (await host(running).changes()) + (unplugs ? 1 : 0);
      const call = unplugs && running.call("busy.tool", "run", "last", { timeout: 10_000 });
      if (unplugs) await unlink(join(app.dir, "plugins/busy.ts"));
      if (goes === "copy") {
        const needs = "\n  needs: { base: own(Tool) },\n  activate: () => { throw 0 },";
        const owner = tool("owner", "text", needs).replace("{ device }", "{ device, own }");
        await app.write("plugins/owner.ts", owner);
      }
      const reload = running.reload();
      if (goes === "nothing") await reload;
      if (goes === "copy") {
        await waitFor(() => rec.logs.some(({ message }) => message === "the copy stops"));
      }
      await waitFor(async () => (await host(running).changes()) === changes);
      expect(await host(running).names()).toEqual(["lower"]);
      await running.call("upper.tool", "run", "above");
      // An event of lower's comes after all that the host could have heard of upper.
      await host(running).run("lower", "BELOW");
      await waitFor(async () => ((await host(running).heard()) as string[]).length > 0);
      await app.write("free", "");
      const ends = ["d hot RACK_HOOK_FAILED", "upper plug"];
      if (goes === "copy") ends.push("owner plug RACK_HOOK_FAILED", "owner-base plug");
      expect(steps(await reload).sort()).toEqual(
        (unplugs ? ["busy unplug", ...ends] : ends).sort(),
      );
      await call;
      expect(names(running)).toEqual(["lower", "host", "d", "upper"]);
      expect(await host(running).names()).toEqual(["lower"]);
      expect(await host(running).heard()).toEqual([
        "lower:below",
        ...(unplugs ? ["unknown busy:last"] : []),
      ]);
      expect(await host(running).changes()).toBe(changes);
    },
  );

  // By the slots of the reload, upper lies above the host, which its new version needs. As that one
  // fails, the devices end in another order than before, of which the host is told once.
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("a host that a reload replaces goes on reaching and hearing a device whose own new version, which the reload puts above it, fails", async () => {
    const app = await hotplugApp();
    await rename(join(app.dir, "plugins/upper.ts"), join(app.dir, "devices/upper.ts"));
    const spec = { ...SPEC, roots: ["host", "upper"] };
    const { running } = await startRack(spec, { baseDir: app.dir, plan: false });
    const h = host(running);
    expect(await h.names()).toEqual(["upper", "lower"]);
    const next = `import { existsSync } from "node:fs";
import { device } from "racku";
import { Host } from "../connectors.ts";

export default device({
  model: "upper",
  needs: { host: Host },
  async powerOn(ctx) {
    while (!existsSync(ctx.baseDir + "/free")) await Bun.sleep(5);
    throw new Error("upper fails");
  },
});
`;
    await app.write("devices/upper.ts", next);
    const before = status(running, "host")?.firmware;
    await app.write("devices/host.ts", HOST.replace("never", "never again"));
    const reload = running.reload();
    await waitFor(() => status(running, "host")?.firmware !== before);
    await waitFor(() => status(running, "upper")?.state === "swapping");
    expect(await h.names()).toEqual(["upper", "lower"]);
    expect(await h.run("upper", "from the host")).toBe("FROM THE HOST");
    expect(await h.changes()).toBe(0);
    await app.write("free", "");
    expect(steps(await reload).sort()).toEqual(["host hot", "upper hot RACK_HOOK_FAILED"]);
    expect(names(running)).toEqual(["lower", "upper", "host"]);
    expect(await h.names()).toEqual(["lower", "upper"]);
    expect(await h.heard()).toEqual(["upper:FROM THE HOST"]);
    expect(await h.changes()).toBe(1);
  });

  // above, which needs the host, is replaced after it. pair owns a copy of base, pair-base, which no
  // every need reaches, also while the reload leaves both out.
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("a host that a reload replaces goes on reaching and hearing the devices that the reload leaves out, until it unplugs them", async () => {
    const app = await hotplugApp();
    const above = (waits = "") => `import { existsSync } from "node:fs";
import { device } from "racku";
import { Host } from "../connectors.ts";

export default device({
  model: "above",
  needs: { host: Host },
  async powerOn(ctx) {
    ${waits}
  },
});
`;
    const last = (text: string) => `text === "last" ? ${ONCE_FREE} : ${text}`;
    await app.write("devices/above.ts", above());
    await app.write("devices/base.ts", tool("base", "text"));
    await app.write("plugins/lower.ts", tool("lower", last("text.toLowerCase()")));
    const pair = tool("pair", "text", "\n  needs: { base: own(Tool) },");
    await app.write("plugins/pair.ts", pair.replace("{ device }", "{ device, own }"));
    const { running } = await startRack(
      { ...SPEC, roots: ["above", "host"] },
      { baseDir: app.dir, plan: false },
    );
    const h = host(running);
    expect(names(running)).toEqual(["lower", "pair-base", "pair", "upper", "host", "above"]);
    expect(await h.names()).toEqual(["lower", "pair", "upper"]);
    const call = running.call("lower.tool", "run", "last", { timeout: 10_000 });
    const before = status(running, "host")?.firmware;
    await app.write("devices/host.ts", HOST.replace("never", "never again"));
    await app.write(
      "devices/above.ts",
      above('while (!existsSync(ctx.baseDir + "/go")) await Bun.sleep(5);'),
    );
    await unlink(join(app.dir, "plugins/lower.ts"));
    await unlink(join(app.dir, "plugins/pair.ts"));
    const reload = running.reload();
    await waitFor(() => status(running, "host")?.firmware !== before);
    await waitFor(() => status(running, "above")?.state === "swapping");
    expect(await h.names()).toEqual(["lower", "pair", "upper"]);
    expect(status(running, "pair-base")?.owner).toBe("pair");
    expect(await h.run("lower", "FROM THE HOST")).toBe("from the host");
    expect(await h.changes()).toBe(0);
    await app.write("go", "");
    await waitFor(async () => (await h.changes()) === 1);
    expect(await h.names()).toEqual(["upper"]);
    await app.write("free", "");
    expect(steps(await reload).sort()).toEqual([
      "above hot",
      "host hot",
      "lower unplug",
      "pair unplug",
      "pair-base unplug",
    ]);
    expect(await call).toBe("last");
    expect(await h.heard()).toEqual(["lower:from the host", "unknown lower:last"]);
    expect(await h.changes()).toBe(1);
  });
});

// @doc docs/reference/api.md#manifests
// @doc docs/guides/hotplug.md#hot-plug-directories
// @doc docs/guides/racks.md#scanned-racks
// @decision .agents/decisions/261210_082430-chassis-form.md#declaring-the-form
// @decision .agents/decisions/261211_025602-chassis-details.md#what-a-chassis-path-covers
// @decision .agents/decisions/261211_025602-chassis-details.md#tests
describe("hot-plug directories that a chassis path covers", () => {
  // The guard of the fixtures that abort refuses to abort the test runner's process, where a file
  // read sled would run; in a child of its own, the file aborts the child. A system that holds the
  // exit back, as a handler of crash reports can, fails the reading at the default hookTimeout.
  // @doc docs/reference/limits.md#chassis-devices
  test("their files run chassis, each read in a child of its own, a reload plugs a new one chassis, reading only it, and one that aborts while the rack reads it is left out", async () => {
    const app = await hotplugApp();
    await app.write(
      "chassis/guard.ts",
      await Bun.file(join(ROOT, "test", "fixtures", "chassis", "guard.ts")).text(),
    );
    await app.write(
      "plugins/aborting.ts",
      tool("aborting", "text").replace(
        'import { Tool } from "../connectors.ts";',
        'import { abortProcess } from "../chassis/guard.ts";\nimport { Tool } from "../connectors.ts";\n\nabortProcess();',
      ),
    );
    const { running, rec } = await startRack(
      { ...SPEC, chassis: ["plugins"] },
      { baseDir: app.dir },
    );
    expect(forms(running)).toEqual({ lower: "chassis", upper: "chassis", host: "sled" });
    expect(await host(running).run("upper", "Hi")).toBe("HI");
    // The children that read the files, at debug, name each file.
    const readings = () =>
      rec.logs
        .filter((entry) => entry.level === "debug" && /^process \d+ started$/.test(entry.message))
        .map((entry) => relative(join(app.dir, "plugins"), entry.device ?? ""))
        .sort();
    expect(readings()).toEqual(["aborting.ts", "lower.ts", "upper.ts"]);
    const aborted = WINDOWS ? "exited with code 134" : "ended by SIGABRT";
    const file = join(app.dir, "plugins", "aborting.ts");
    expect(rec.logs.filter((entry) => entry.level === "warn").map((e) => e.message)).toContainEqual(
      expect.stringMatching(
        new RegExp(
          `^${RegExp.escape(join("plugins", "aborting.ts"))} left out: ${RegExp.escape(file)}: (instance process \\d+ ${aborted}|describe timed out after 30000 ms)$`,
        ),
      ),
    );
    await rm(file);
    await app.write("plugins/twice.ts", tool("twice", "text + text"));
    const plugged = await running.reload();
    expect(plugged.map((result) => [result.device, result.mode, result.error ?? null])).toEqual([
      ["twice", "plug", null],
    ]);
    expect(forms(running)).toEqual({
      lower: "chassis",
      twice: "chassis",
      upper: "chassis",
      host: "sled",
    });
    expect(await host(running).run("twice", "ab")).toBe("abab");
    expect(readings()).toEqual(["aborting.ts", "lower.ts", "twice.ts", "upper.ts"]);
  }, 120_000);

  // Every model of a file has the file's form, and a file is the one that its real path names, so
  // a spec in devices that reaches a hot-plug file through a symbolic link gives it its form too.
  // @decision .agents/decisions/261211_025602-chassis-details.md#forms-in-a-scanned-rack
  test("a hot-plug file that a spec in devices gives chassis, by its path or through a symbolic link, runs chassis, as the spec's model does", async () => {
    const app = await hotplugApp();
    await mkdir(join(app.dir, "links"));
    await symlink(join(app.dir, "plugins", "upper.ts"), join(app.dir, "links", "upper.ts"));
    for (const source of ["./plugins/upper.ts", "./links/upper.ts"]) {
      const { running } = await startRack(
        {
          ...SPEC,
          devices: ["./devices", slot(source, { name: "big", form: "chassis" })],
          roots: ["host", "big"],
        },
        { baseDir: app.dir, plan: false },
      );
      expect([source, forms(running)]).toEqual([
        source,
        { lower: "sled", upper: "chassis", big: "chassis", host: "sled" },
      ]);
      expect(await host(running).run("upper", "Hi")).toBe("HI");
      await running.stop();
    }
  });

  // The spec names the file through the link too. The reload of hot-plug devices alone, which
  // scans no devices, took the form of the file that the spec named at the last full scan, and so
  // ran the file of the new release in the rack's process.
  // @decision .agents/decisions/261211_025602-chassis-details.md#forms-in-a-scanned-rack
  // @decision .agents/decisions/261222_235822-new-instances-in-the-declared-form.md#hot-plug-files-and-chassis-paths
  test("a hot-plug file that a spec in devices gives chassis stays chassis once the hot-plug directory is a symbolic link that leads to a new release, at the reload of hot-plug devices alone too", async () => {
    const app = await tempApp();
    apps.push(app);
    await app.write("connectors.ts", CONNECTORS);
    await app.write("devices/host.ts", HOST);
    const lead = async (release: number) => {
      const upper = toolAt(2, "upper", `text + "${release}"`);
      await app.write(`releases/${release}/upper.ts`, upper);
      if (release > 1) await unlink(join(app.dir, "plugins"));
      const to = join(app.dir, "releases", String(release));
      await symlink(to, join(app.dir, "plugins"), WINDOWS ? "junction" : "dir");
    };
    await lead(1);
    const { running } = await startRack(
      {
        ...SPEC,
        devices: ["./devices", slot("./plugins/upper.ts", { name: "big", form: "chassis" })],
        roots: ["host", "big"],
      },
      { baseDir: app.dir },
    );
    const both = { upper: "chassis", big: "chassis", host: "sled" };
    expect(forms(running)).toEqual(both);
    for (const [release, reload] of [
      [2, () => reloadHotplug(running)],
      [3, () => running.reload()],
    ] as const) {
      await lead(release);
      await reload();
      expect(await host(running).run("upper", "Hi")).toBe(`Hi${release}`);
      expect([release, forms(running)]).toEqual([release, both]);
    }
  });

  // A chassis path covers a hot-plug file by the path through which the rack found it, wherever the
  // directory leads, beside its real path, by which it covers every other file.
  // @decision .agents/decisions/261222_235822-new-instances-in-the-declared-form.md#hot-plug-files-and-chassis-paths
  // @decision .agents/decisions/261211_025602-chassis-details.md#a-chassis-path-that-covers-nothing
  test("for a hot-plug directory that is a symbolic link, a chassis path that is the directory, holds it, or lies in it covers its files, inside the base directory and outside it, and so does the path where the link leads inside, without a warning", async () => {
    const app = await tempApp();
    const elsewhere = await tempApp();
    apps.push(app, elsewhere);
    for (const { write } of [app, elsewhere]) {
      await write("connectors.ts", CONNECTORS);
      await write("real-plugins/upper.ts", tool("upper", "text.toUpperCase()"));
    }
    await app.write("devices/host.ts", HOST);
    for (const [place, paths] of [
      [app.dir, ["plugins", "plugins/upper.ts", "real-plugins", "."]],
      [elsewhere.dir, ["plugins", "plugins/upper.ts", "."]],
    ] as const) {
      const type = WINDOWS ? "junction" : "dir";
      await symlink(join(place, "real-plugins"), join(app.dir, "plugins"), type);
      for (const chassis of [[], ...paths.map((path) => [path])]) {
        const { running, rec } = await startRack({ ...SPEC, chassis }, { baseDir: app.dir });
        expect([place, chassis, forms(running)]).toEqual([
          place,
          chassis,
          {
            upper: chassis.length === 0 ? "sled" : "chassis",
            host: chassis[0] === "." ? "chassis" : "sled",
          },
        ]);
        expect(await host(running).run("upper", "Hi")).toBe("HI");
        const warnings = rec.logs.filter((entry) => entry.message.startsWith("chassis path "));
        expect(warnings).toEqual([]);
        await running.stop();
      }
      await unlink(join(app.dir, "plugins"));
    }
  });

  // The key of a file in node_modules starts with ~/, and the app's own chassis paths cover no such
  // file by its key.
  // @decision .agents/decisions/261222_235822-new-instances-in-the-declared-form.md#hot-plug-files-and-chassis-paths
  test("for a hot-plug directory inside node_modules, a chassis path that is the directory, holds it, or lies in it covers its files", async () => {
    const app = await tempApp();
    apps.push(app);
    await app.write("connectors.ts", CONNECTORS);
    await app.write("devices/host.ts", HOST);
    await app.write("node_modules/acme/connectors.ts", CONNECTORS);
    await app.write("node_modules/acme/plugins/upper.ts", tool("upper", "text.toUpperCase()"));
    const hotplug = ["./node_modules/acme/plugins"];
    for (const [path, form] of [
      ["devices/none", "sled"],
      ["node_modules/acme/plug", "sled"],
      ["node_modules/acme/plugins", "chassis"],
      ["node_modules/acme/plugins/upper.ts", "chassis"],
      ["node_modules", "chassis"],
      [".", "chassis"],
    ] as const) {
      const { running, rec } = await startRack(
        { ...SPEC, hotplug, chassis: [path] },
        { baseDir: app.dir },
      );
      expect([path, forms(running)]).toEqual([
        path,
        { upper: form, host: path === "." ? "chassis" : "sled" },
      ]);
      expect(await host(running).run("upper", "Hi")).toBe("HI");
      const warnings = rec.logs.filter((entry) => entry.message.startsWith("chassis path "));
      expect(warnings.map((entry) => entry.data)).toEqual(form === "sled" ? [{ path }] : []);
      await running.stop();
    }
  });

  // The cover through the directory is the hot-plug device's alone.
  // @decision .agents/decisions/261222_235822-new-instances-in-the-declared-form.md#hot-plug-files-and-chassis-paths
  test("a spec in devices gives a file its own form beside the hot-plug device that a chassis path covers through a directory that is a symbolic link, and a reload replaces neither", async () => {
    const app = await tempApp();
    apps.push(app);
    await app.write("connectors.ts", CONNECTORS);
    await app.write("devices/host.ts", HOST);
    await app.write("real-plugins/upper.ts", tool("upper", "text.toUpperCase()"));
    const type = WINDOWS ? "junction" : "dir";
    await symlink(join(app.dir, "real-plugins"), join(app.dir, "plugins"), type);
    const spec: RackSpec = {
      ...SPEC,
      devices: ["./devices", slot("./real-plugins/upper.ts", { name: "big", form: "sled" })],
      roots: ["host", "big"],
      chassis: ["plugins"],
    };
    const { running } = await startRack(spec, { baseDir: app.dir, plan: false });
    const both = { upper: "chassis", big: "sled", host: "sled" };
    expect(forms(running)).toEqual(both);
    for (let i = 0; i < 2; i++) expect(await running.reload(rack("test", spec))).toEqual([]);
    expect(forms(running)).toEqual(both);
  });

  test(". runs the fixed devices and the hot-plug devices chassis", async () => {
    const app = await hotplugApp();
    const { running } = await startRack({ ...SPEC, chassis: ["."] }, { baseDir: app.dir });
    expect(forms(running)).toEqual({ lower: "chassis", upper: "chassis", host: "chassis" });
    expect(await host(running).names()).toEqual(["lower", "upper"]);
    expect(await host(running).run("lower", "Hi")).toBe("hi");
  });

  // Their files can come later.
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261211_025602-chassis-details.md#a-chassis-path-that-covers-nothing
  test("a chassis path that is a hot-plug directory, lies in one, or holds one doesn't warn while it covers nothing, and a mistyped one warns once", async () => {
    const app = await tempApp();
    apps.push(app);
    await app.write("connectors.ts", CONNECTORS);
    await app.write("devices/host.ts", HOST);
    const { running, rec } = await startRack(
      {
        ...SPEC,
        hotplug: ["./plugins", "./extra/more"],
        chassis: ["plugins", "plugins/sub", "extra", "plugin"],
      },
      { baseDir: app.dir },
    );
    const warnings = () =>
      rec.logs.filter((entry) => entry.message.startsWith("chassis path ")).map((e) => e.data);
    expect(warnings()).toEqual([{ path: "plugin" }]);
    await app.write("plugins/upper.ts", tool("upper", "text.toUpperCase()"));
    await running.reload();
    expect(forms(running)).toEqual({ upper: "chassis", host: "sled" });
    expect(warnings()).toEqual([{ path: "plugin" }]);
    // `.` holds every hot-plug directory, so it doesn't warn either while it covers no file, here
    // with no file of the app but in an empty hot-plug directory: memkv's lies in racku.
    const empty = await tempApp();
    apps.push(empty);
    const dot = await startRack(
      { devices: [memkv()], roots: ["memkv"], hotplug: ["./plugins"], chassis: ["."] },
      { baseDir: empty.dir },
    );
    expect(forms(dot.running)).toEqual({ memkv: "sled" });
    expect(
      dot.rec.logs.filter((entry) => entry.message.startsWith("chassis path ")).map((e) => e.data),
    ).toEqual([]);
  });
});

// @doc docs/guides/hotplug.md#hot-plug-directories
describe("hot-plug directories in the manifest", () => {
  test("a directory outside the base directory, or one that overlaps a devices directory, fails the manifest", async () => {
    expect(() => rack("test", { ...SPEC, hotplug: ["../plugins"] })).toThrow(
      "must be a relative path inside the base directory",
    );
    const app = await hotplugApp();
    const overlap = await errorOf(
      startRack({ ...SPEC, hotplug: ["./devices/more"] }, { baseDir: app.dir }),
    );
    expect([overlap.code, overlap.message]).toEqual([
      "RACK_MANIFEST",
      "hotplug directory devices/more overlaps the devices directory ./devices",
    ]);
  });

  test("a root or a use entry that names a hot-plug model fails the manifest, and a missing directory holds no devices", async () => {
    const app = await hotplugApp();
    const used = await errorOf(
      startRack({ ...SPEC, use: { "test.tool/v1": "upper" } }, { baseDir: app.dir }),
    );
    expect([used.code, used.message]).toEqual([
      "RACK_MANIFEST",
      "use test.tool/v1: upper is a hot-plug model, which the manifest can't name",
    ]);
    const root = await errorOf(
      startRack({ ...SPEC, roots: ["host", "upper"] }, { baseDir: app.dir }),
    );
    expect([root.code, root.message]).toEqual([
      "RACK_MANIFEST",
      "root upper is not a scanned device model",
    ]);
    const { running, rec } = await startRack(
      { ...SPEC, hotplug: ["./more"] },
      { baseDir: app.dir },
    );
    expect(names(running)).toEqual(["host"]);
    expect(rec.logs.map((entry) => entry.message)).toContain(
      "hot-plug directory more/ doesn't exist",
    );
  });

  test("rack compile refuses a manifest with hot-plug directories", async () => {
    const app = await hotplugApp();
    const error = await errorOf(compileRack(join(app.dir, "rack.ts"), rack("app", SPEC)));
    expect([error.code, error.message]).toEqual([
      "RACK_MANIFEST",
      "rack.ts has hot-plug directories, which an executable doesn't run; run the rack with rack start",
    ]);
  });
});

// @doc docs/guides/hotplug.md#when-changes-apply
// @doc docs/guides/running.md#hot-plug-directories-under-rack-start
describe("the rack command with hot-plug directories", () => {
  const running: Cli[] = [];
  afterEach(async () => {
    await Promise.all(running.splice(0).map((cli) => cli.stop()));
  });

  test("rack dev applies the changes of hot-plug files with the rest, and leaves the plan file as it is", async () => {
    const app = await hotplugApp();
    await app.write(
      "rack.ts",
      `import { rack } from "racku";\n\nexport default rack("app", ${JSON.stringify(SPEC)});\n`,
    );
    const cli = new Cli(["dev"], app.dir);
    running.push(cli);
    await cli.waitFor(/watching .* for changes/);
    const plan = await app.read("app.plan");
    await app.write("plugins/twice.ts", tool("twice", "text + text"));
    await cli.waitFor(/twice plugged in at U/);
    await rm(join(app.dir, "plugins", "lower.ts"));
    await cli.waitFor(/lower unplugged/);
    expect(await app.read("app.plan")).toBe(plan);
    expect(cli.process.exitCode).toBeNull();
  }, 30_000);

  test("rack start watches the hot-plug directories, and applies their changes alone", async () => {
    const app = await hotplugApp();
    await app.write(
      "rack.ts",
      `import { rack } from "racku";\n\nexport default rack("app", ${JSON.stringify(SPEC)});\n`,
    );
    const cli = new Cli(["start"], app.dir);
    running.push(cli);
    await cli.waitFor(/watching the hot-plug directories plugins\/ for changes/);
    // A fixed device's file changes too, which waits for rack ctl reload.
    await app.write(
      "devices/host.ts",
      HOST.replace("let changes = 0;", "let changes = 0;\nconst edited = 1;\nvoid edited;"),
    );
    await app.write("plugins/twice.ts", tool("twice", "text + text"));
    await cli.waitFor(/twice plugged in at U/);
    // Reloads run one at a time, so once a later file's device is plugged in, the reload before
    // it has ended.
    await app.write("plugins/third.ts", tool("third", "text"));
    await cli.waitFor(/third plugged in at U/);
    expect(cli.output).not.toContain("host swapped");
    await rm(join(app.dir, "plugins", "upper.ts"));
    await cli.waitFor(/upper unplugged/);
    expect(cli.process.exitCode).toBeNull();
  }, 30_000);
  /** Writes the app's manifest, a scanned rack with `spec`. */
  const manifest = (app: TempApp, spec: object) =>
    app.write(
      "rack.ts",
      `import { rack } from "racku";\n\nexport default rack("app", ${JSON.stringify(spec)});\n`,
    );
  // The watch began once the rack ran, so it saw no file that came while the rack started.
  test("rack start plugs in the device of a hot-plug file that comes while the rack starts, once it runs", async () => {
    const app = await hotplugApp();
    await manifest(app, { ...SPEC, roots: ["host", "slow"] });
    // Its powerOn waits for a file outside the hot-plug directory.
    await app.write(
      "devices/slow.ts",
      `import { existsSync } from "node:fs";
import { join } from "node:path";
import { device } from "racku";

export default device({
  model: "slow",
  powerOn: async (ctx) => {
    ctx.log.info("slow starts");
    while (!existsSync(join(ctx.baseDir, "go"))) await Bun.sleep(10);
    return {};
  },
});
`,
    );
    const cli = new Cli(["start"], app.dir);
    running.push(cli);
    await cli.waitFor(/slow starts/);
    await app.write("plugins/twice.ts", tool("twice", "text + text"));
    await Bun.sleep(500);
    await app.write("go", "");
    await cli.waitFor(/watching the hot-plug directories plugins\/ for changes/);
    await cli.waitFor(/twice plugged in at U/);
    expect(cli.process.exitCode).toBeNull();
  }, 30_000);

  // The watch passed over every path with a part named node_modules, or that starts with a dot,
  // before it asked whether the path lay in a hot-plug directory, so it saw no change in one that
  // lies in node_modules, or under such a name. Below a hot-plug directory, such parts keep a
  // change from counting, as for rack dev.
  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
  test("rack start watches a hot-plug directory that lies in node_modules, or under a name that starts with a dot", async () => {
    const app = await hotplugApp();
    await manifest(app, { ...SPEC, hotplug: ["node_modules/acme/plugins", ".plugins"] });
    // The directories are there before the watch starts, as installed ones are.
    await app.write("node_modules/acme/plugins/README.md", "Plugins of acme.\n");
    await app.write("node_modules/acme/plugins/node_modules/dep/README.md", "A dependency.\n");
    await app.write("node_modules/acme/plugins/.cache/README.md", "A cache.\n");
    await app.write(".plugins/README.md", "More plugins.\n");
    const cli = new Cli(["start"], app.dir);
    running.push(cli);
    await cli.waitFor(
      /watching the hot-plug directories node_modules\/acme\/plugins\/, \.plugins\/ for changes/,
    );
    await app.write("node_modules/acme/plugins/node_modules/dep/index.js", "export {};\n");
    await app.write("node_modules/acme/plugins/.cache/state.json", "{}\n");
    await Bun.sleep(500);
    await app.write("node_modules/acme/plugins/twice.ts", toolAt(3, "twice", "text + text"));
    await cli.waitFor(/twice plugged in at U/);
    await app.write(".plugins/third.ts", toolAt(1, "third", "text"));
    await cli.waitFor(/third plugged in at U/);
    // The changes below the hot-plug directory started no reload of their own.
    expect(cli.output).not.toContain("reload: no firmware changed");
    expect(cli.process.exitCode).toBeNull();
  }, 30_000);

  // The watch took a changed path as below the first listed directory that holds it, so a
  // node_modules or a dot name on the way to a directory that lies in that one hid its changes.
  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
  test("rack start watches a hot-plug directory that lies in the node_modules, or under a dot name, of another", async () => {
    const app = await hotplugApp();
    const inner = ["plugins/node_modules/acme/devices", "plugins/.extra"];
    await manifest(app, { ...SPEC, hotplug: ["plugins", ...inner] });
    for (const dir of inner) await app.write(`${dir}/README.md`, "More plugins.\n");
    const cli = new Cli(["start"], app.dir);
    running.push(cli);
    await cli.waitFor(/watching the hot-plug directories .* for changes/);
    await app.write(`${inner[0]}/twice.ts`, toolAt(4, "twice", "text + text"));
    await cli.waitFor(/twice plugged in at U/);
    await app.write(`${inner[1]}/third.ts`, toolAt(2, "third", "text"));
    await cli.waitFor(/third plugged in at U/);
    expect(cli.process.exitCode).toBeNull();
  }, 30_000);

  // Bun's recursive watch reports a change in a directory that a symbolic link leads to by the
  // path where the link leads, which the watch didn't count.
  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
  test("rack start watches a hot-plug directory that is, or lies under, a symbolic link, or a junction on Windows, that leads within the base directory, a link made after the start too", async () => {
    const app = await tempApp();
    apps.push(app);
    await app.write("connectors.ts", CONNECTORS);
    await app.write("devices/host.ts", HOST);
    await app.write("real-plugins/upper.ts", toolAt(1, "upper", "text.toUpperCase()"));
    await app.write("vendor/plugins/lower.ts", toolAt(2, "lower", "text.toLowerCase()"));
    const link = (target: string, path: string) =>
      symlink(join(app.dir, target), join(app.dir, path), WINDOWS ? "junction" : "dir");
    await link("real-plugins", "plugins");
    await link("vendor", "ext");
    await manifest(app, { ...SPEC, hotplug: ["plugins", "ext/plugins", "late"] });
    const cli = new Cli(["start"], app.dir);
    running.push(cli);
    await cli.waitFor(
      /watching the hot-plug directories plugins\/, ext\/plugins\/, late\/ for changes/,
    );
    await app.write("plugins/twice.ts", toolAt(1, "twice", "text + text"));
    await cli.waitFor(/twice plugged in at U/);
    await app.write("ext/plugins/third.ts", toolAt(2, "third", "text"));
    await cli.waitFor(/third plugged in at U/);
    await mkdir(join(app.dir, "real-late"));
    await link("real-late", "late");
    await Bun.sleep(500);
    await app.write("late/fourth.ts", toolAt(1, "fourth", "text"));
    await cli.waitFor(/fourth plugged in at U/);
    expect(cli.process.exitCode).toBeNull();
  }, 60_000);

  // While the real path of a hot-plug directory can't be read, the watch knows the directory by
  // the manifest's path alone, and Bun reports the changes in it by the path where a link leads.
  // The watch read that path again only at a change on the way to the manifest's path, which the
  // directory made after the start below a link, or where a link leads, never brings.
  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
  test("rack start watches a hot-plug directory made after the start below a link, or where a link leads", async () => {
    const app = await tempApp();
    apps.push(app);
    await app.write("connectors.ts", CONNECTORS);
    await app.write("devices/host.ts", HOST);
    await mkdir(join(app.dir, "vendor"));
    const link = (target: string, path: string) =>
      symlink(join(app.dir, target), join(app.dir, path), WINDOWS ? "junction" : "dir");
    await link("vendor", "ext");
    // plugins leads to real-plugins, which comes later.
    await link("real-plugins", "plugins");
    await manifest(app, { ...SPEC, hotplug: ["plugins", "ext/plugins"] });
    const cli = new Cli(["start"], app.dir);
    running.push(cli);
    await cli.waitFor(/watching the hot-plug directories plugins\/, ext\/plugins\/ for changes/);
    await mkdir(join(app.dir, "ext", "plugins"));
    await Bun.sleep(500);
    await app.write("ext/plugins/third.ts", toolAt(2, "third", "text"));
    await cli.waitFor(/third plugged in at U/);
    await mkdir(join(app.dir, "real-plugins"));
    await Bun.sleep(500);
    await app.write("plugins/twice.ts", toolAt(1, "twice", "text + text"));
    await cli.waitFor(/twice plugged in at U/);
    expect(cli.process.exitCode).toBeNull();
  }, 60_000);

  // A change that names a hot-plug directory itself, or the path where a link leads it, counted
  // only with a device file's name, so a link made to a directory that holds device files, a link
  // removed, and a directory moved away applied nothing until another change came.
  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#failures
  test("rack start plugs the devices of a hot-plug directory that a link made after the start leads to, and unplugs those of one whose link is removed, or that is moved away", async () => {
    const app = await tempApp();
    apps.push(app);
    await app.write("connectors.ts", CONNECTORS);
    await app.write("devices/host.ts", HOST);
    await app.write("real-plugins/upper.ts", toolAt(1, "upper", "text.toUpperCase()"));
    await app.write("other/lower.ts", toolAt(1, "lower", "text.toLowerCase()"));
    await app.write("real-late/third.ts", toolAt(1, "third", "text"));
    const link = (target: string, path: string) =>
      symlink(join(app.dir, target), join(app.dir, path), WINDOWS ? "junction" : "dir");
    await link("real-plugins", "plugins");
    await manifest(app, { ...SPEC, hotplug: ["plugins", "late", "other"] });
    const cli = new Cli(["start"], app.dir);
    running.push(cli);
    await cli.waitFor(/watching the hot-plug directories plugins\/, late\/, other\/ for changes/);
    await link("real-late", "late");
    await cli.waitFor(/third plugged in at U/);
    await unlink(join(app.dir, "plugins"));
    await cli.waitFor(/upper unplugged/);
    await rename(join(app.dir, "other"), join(app.dir, "other.old"));
    await cli.waitFor(/lower unplugged/);
    expect(cli.process.exitCode).toBeNull();
  }, 60_000);

  /** A symbolic link at `path`, or a junction on Windows, that leads to `target`. */
  const link = (target: string, path: string) =>
    symlink(target, path, WINDOWS ? "junction" : "dir");

  /** The app of a host alone, and a directory outside it, whose hot-plug files stand by themselves. */
  async function appAndOutside(): Promise<[TempApp, TempApp]> {
    const [app, outside] = await Promise.all([tempApp(), tempApp()]);
    apps.push(app, outside);
    for (const { write } of [app, outside]) await write("connectors.ts", CONNECTORS);
    await app.write("devices/host.ts", HOST);
    return [app, outside];
  }

  /** Starts a command that watches, and waits until it does. */
  async function watching(command: "start" | "dev", app: TempApp): Promise<Cli> {
    const cli = new Cli([command], app.dir);
    running.push(cli);
    await cli.waitFor(/watching .* for changes/);
    return cli;
  }

  /**
   * Writes a hot-plug file until the watch has applied it, and so sees the changes after it: on
   * macOS, one made at once after a watch starts is sometimes lost.
   */
  async function applied(cli: Cli, app: TempApp, path: string, model: string): Promise<void> {
    const plugged = new RegExp(`${model} plugged in at U`);
    const code = toolAt(path.split("/").length - 1, model, "text");
    for (let n = 0; n < 10 && !plugged.test(cli.output); n++) {
      await app.write(path, code);
      await cli.waitFor(plugged, 1_500).catch(() => undefined);
    }
    await cli.waitFor(plugged, 1);
  }

  /** Runs `rack ctl` against the app's rack, and returns what it printed. */
  async function ctl(app: TempApp, ...args: string[]): Promise<string> {
    const cli = new Cli(["ctl", ...args], app.dir);
    running.push(cli);
    expect([await cli.exited(), args]).toEqual([0, args]);
    await cli.ended;
    return cli.output;
  }

  /** The warnings that hot-plug directories lead out of the base directory, as `<dir>: <place>`. */
  const ledOut = (output: string) =>
    [
      ...output.matchAll(
        /hot-plug directory (\S+)\/ leads out of the base directory, to (.*?), where/g,
      ),
    ].map(([, dir, place]) => `${dir}: ${place}`);

  /** Longer than a watch takes to apply a change that it sees. */
  const BEYOND = 1_500;

  /**
   * Waits until no reload runs or is due any more, and returns how much a command has printed by
   * then. A write during a reload brings one more, which finds nothing new when the first took it
   * along, and the first can run as the watch starts, since rack dev writes its plan file then.
   */
  async function rested(cli: Cli): Promise<number> {
    await Bun.sleep(BEYOND);
    return cli.output.length;
  }

  // No watch sees a place outside the base directory, so the scan that brings its devices says so.
  // @doc docs/guides/hotplug.md#hot-plug-directories
  // @doc docs/guides/hotplug.md#watching-hot-plug-devices
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261217_111526-watches-of-hot-plug-directories.md#a-hot-plug-directory-that-a-link-leads-out-of-the-base-directory
  test("rack start warns once of a hot-plug directory that a link leads out of the base directory, and applies its changes at the next reload", async () => {
    const [app, outside] = await appAndOutside();
    await outside.write("plugs/upper.ts", tool("upper", "text.toUpperCase()"));
    await outside.write("late/fifth.ts", tool("fifth", "text"));
    await app.write("more/README.md", "More plugins.\n");
    await app.write("vendor/README.md", "Plugins of others.\n");
    await link(join(outside.dir, "plugs"), join(app.dir, "vendor", "plugins"));
    await manifest(app, { ...SPEC, hotplug: ["vendor/plugins", "more", "late"] });
    const cli = await watching("start", app);
    const plugs = `vendor/plugins: ${await realpath(join(outside.dir, "plugs"))}`;
    expect(ledOut(cli.output)).toEqual([plugs]);
    // It prints JSON, in which a path of Windows has its separators escaped.
    const events = JSON.parse(await ctl(app, "events")) as EventRecord[];
    const messages = events.map((event) => (event.type === "log" ? event.message : ""));
    expect(ledOut(messages.join("\n"))).toEqual([plugs]);
    await applied(cli, app, "more/first.ts", "first");
    await outside.write("plugs/twice.ts", tool("twice", "text + text"));
    await Bun.sleep(BEYOND);
    expect(cli.output).not.toContain("twice plugged in");
    expect(await ctl(app, "reload")).toContain("twice");
    expect(cli.output).toContain("twice plugged in at U");
    // A change that the watch sees applies those that it doesn't.
    await outside.write("plugs/third.ts", tool("third", "text"));
    await app.write("more/fourth.ts", tool("fourth", "text"));
    await cli.waitFor(/third plugged in at U/);
    await cli.waitFor(/fourth plugged in at U/);
    // A path on the way that goes and comes back leads there still.
    renameSync(join(app.dir, "vendor"), join(app.dir, "vendor.old"));
    renameSync(join(app.dir, "vendor.old"), join(app.dir, "vendor"));
    await cli.waitFor(/reload: no firmware changed/);
    expect(ledOut(cli.output)).toEqual([plugs]);
    // A link out that comes counts, and the scan warns before the reload plugs its devices.
    await link(join(outside.dir, "late"), join(app.dir, "late"));
    await cli.waitFor(/fifth plugged in at U/);
    const late = `late: ${await realpath(join(outside.dir, "late"))}`;
    expect(ledOut(cli.output)).toEqual([plugs, late]);
    expect(cli.output.indexOf("hot-plug directory late/")).toBeLessThan(
      cli.output.indexOf("fifth plugged in"),
    );
    expect(cli.process.exitCode).toBeNull();
  }, 60_000);

  // The place comes outside the base directory, so no watch sees it come.
  // @decision .agents/decisions/261217_111526-watches-of-hot-plug-directories.md#failure-modes
  test("rack ctl reload warns of a place outside the base directory that a link led to before it was there, and of the new place of a link outside, before it applies their files", async () => {
    const [app, outside] = await appAndOutside();
    await app.write("more/README.md", "More plugins.\n");
    await link(join(outside.dir, "plugs"), join(app.dir, "plugins"));
    await outside.write("first/upper.ts", tool("upper", "text.toUpperCase()"));
    await outside.write("second/upper.ts", tool("upper", 'text.toUpperCase() + "!"'));
    await outside.write("second/third.ts", tool("third", "text"));
    await link(join(outside.dir, "first"), join(outside.dir, "current"));
    await link(join(outside.dir, "current"), join(app.dir, "linked"));
    await manifest(app, { ...SPEC, hotplug: ["plugins", "linked", "more"] });
    const cli = await watching("start", app);
    const place = async (dir: string) => realpath(join(outside.dir, dir));
    const first = `linked: ${await place("first")}`;
    expect(ledOut(cli.output)).toEqual([first]);
    await applied(cli, app, "more/first.ts", "first");
    await outside.write("plugs/twice.ts", tool("twice", "text + text"));
    await unlink(join(outside.dir, "current"));
    await link(join(outside.dir, "second"), join(outside.dir, "current"));
    await Bun.sleep(BEYOND);
    expect(cli.output).not.toContain("twice plugged in");
    expect(ledOut(cli.output)).toEqual([first]);
    const before = cli.output.length;
    await ctl(app, "reload");
    const applying = cli.output.slice(before);
    expect(ledOut(applying)).toEqual([
      `plugins: ${await place("plugs")}`,
      `linked: ${await place("second")}`,
    ]);
    const last = applying.lastIndexOf("leads out of the base directory");
    for (const done of ["twice plugged in", "third plugged in", "upper swapped"]) {
      expect([done, applying.indexOf(done) > last]).toEqual([done, true]);
    }
    expect(cli.process.exitCode).toBeNull();
  }, 60_000);

  // @decision .agents/decisions/261217_111526-watches-of-hot-plug-directories.md#a-hot-plug-directory-that-a-link-leads-out-of-the-base-directory
  test("start() warns of a hot-plug directory that leads out of the base directory, in the log and in events(), again only once a scan found it elsewhere or not at all, and rack plan warns on its standard error", async () => {
    const [app, outside] = await appAndOutside();
    await outside.write("plugs/upper.ts", tool("upper", "text.toUpperCase()"));
    await link(join(outside.dir, "plugs"), join(app.dir, "plugins"));
    const place = await realpath(join(outside.dir, "plugs"));
    const { running: started, rec } = await startRack(SPEC, { baseDir: app.dir, plan: false });
    const warnings = () =>
      rec.logs.filter((entry) => entry.message.includes("leads out of the base directory"));
    expect(warnings()).toEqual([
      {
        time: expect.any(Number),
        level: "warn",
        message: `hot-plug directory plugins/ leads out of the base directory, to ${place}, where no watch sees a change: its changes apply at the next reload, such as rack ctl reload`,
        data: { dir: "plugins", place },
      },
    ]);
    expect(JSON.stringify(started.events())).toContain("leads out of the base directory");
    await started.reload();
    expect(warnings()).toHaveLength(1);
    // A manifest without the directory finds it nowhere, and so does a link that leads nowhere.
    await started.reload(rack("test", { ...SPEC, hotplug: [] }));
    expect(warnings()).toHaveLength(1);
    await started.reload(rack("test", SPEC));
    expect(warnings()).toHaveLength(2);
    await rename(place, `${place}.old`);
    await started.reload();
    await rename(`${place}.old`, place);
    await started.reload();
    expect(warnings()).toHaveLength(3);
    await started.stop();
    await manifest(app, SPEC);
    const plan = new Cli(["plan"], app.dir);
    running.push(plan);
    expect(await plan.exited()).toBe(0);
    await plan.ended;
    expect(ledOut(plan.output)).toEqual([`plugins: ${place}`]);
    expect(ledOut(plan.stdout)).toEqual([]);
  }, 30_000);

  // rack dev's watch passed over node_modules and dot names on the way to a hot-plug directory too.
  // @doc docs/reference/cli.md#flags-of-rack-start-and-rack-dev
  // @doc docs/guides/running.md#hot-reload-with-rack-dev
  // @decision .agents/decisions/261217_111526-watches-of-hot-plug-directories.md#what-the-watches-of-rack-start-and-rack-dev-count
  test("rack dev watches a hot-plug directory in node_modules, under a dot name, or that a link leads to there, one that an edited manifest adds too, and elsewhere passes over both", async () => {
    const app = await hotplugApp();
    const hotplug = ["node_modules/acme/plugins", ".plugins", "linked", "late"];
    await app.write("node_modules/acme/plugins/README.md", "Plugins of acme.\n");
    await app.write("node_modules/acme/plugins/node_modules/dep/README.md", "A dependency.\n");
    await app.write("node_modules/other/README.md", "Another package.\n");
    await app.write(".plugins/.cache/README.md", "A cache.\n");
    await app.write(".real/README.md", "The place of a link.\n");
    await app.write(".late/fifth.ts", toolAt(1, "fifth", "text"));
    await app.write(".added/README.md", "Later.\n");
    await link(join(app.dir, ".real"), join(app.dir, "linked"));
    await manifest(app, { ...SPEC, hotplug });
    const cli = await watching("dev", app);
    await applied(cli, app, ".plugins/first.ts", "first");
    await app.write("node_modules/acme/plugins/twice.ts", toolAt(3, "twice", "text + text"));
    await cli.waitFor(/twice plugged in at U/);
    await app.write("linked/third.ts", toolAt(1, "third", "text"));
    await cli.waitFor(/third plugged in at U/);
    const before = await rested(cli);
    await app.write("node_modules/acme/plugins/node_modules/dep/index.js", "export {};\n");
    await app.write("node_modules/other/index.js", "export {};\n");
    await app.write(".plugins/.cache/state.json", "{}\n");
    await app.write(".added/fourth.ts", toolAt(1, "fourth", "text"));
    await rested(cli);
    expect(cli.output.slice(before)).toBe("");
    // Any file counts, as elsewhere under rack dev.
    await app.write(".plugins/notes.txt", "A note.\n");
    await waitFor(() => cli.output.slice(before).includes("reload: no firmware changed"));
    await link(join(app.dir, ".late"), join(app.dir, "late"));
    await cli.waitFor(/fifth plugged in at U/);
    await unlink(join(app.dir, "late"));
    await cli.waitFor(/fifth unplugged/);
    // A fixed device's file, outside the hot-plug directories, counts as before.
    await app.write(
      "devices/host.ts",
      HOST.replace("let changes = 0;", "let changes = 0;\nconst edited = 1;\nvoid edited;"),
    );
    await cli.waitFor(/host swapped/);
    await manifest(app, { ...SPEC, hotplug: [".added"] });
    await cli.waitFor(/fourth plugged in at U/);
    await app.write(".added/sixth.ts", toolAt(1, "sixth", "text"));
    await cli.waitFor(/sixth plugged in at U/);
    expect(cli.process.exitCode).toBeNull();
  }, 60_000);

  // @decision .agents/decisions/261217_111526-watches-of-hot-plug-directories.md#tests
  test("under rack dev, a hot-plug device under a dot name that a chassis path covers comes in a child process with its file", async () => {
    const app = await hotplugApp();
    await app.write(".plugins/README.md", "More plugins.\n");
    await manifest(app, { ...SPEC, hotplug: [".plugins"], chassis: ["."] });
    const cli = await watching("dev", app);
    await applied(cli, app, ".plugins/first.ts", "first");
    const devices = JSON.parse(await ctl(app, "status")) as { name: string; form: string }[];
    expect(devices.map(({ name, form }) => [name, form]).sort()).toEqual([
      ["first", "chassis"],
      ["host", "chassis"],
    ]);
  }, 60_000);

  // Only a directory that can't be read fails a reload of the hot-plug devices as a whole, and on
  // Windows a directory's mode doesn't keep it from being read.
  // @doc docs/guides/hotplug.md#watching-hot-plug-devices
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#an-edited-manifest
  test.skipIf(WINDOWS)(
    "rack start runs with the manifest's options, and the feed has a failing reload of the hot-plug devices once, and again after one that went well",
    async () => {
      const app = await hotplugApp();
      await manifest(app, { ...SPEC, options: { watchdog: 30_000 } });
      // The directory is there before the watch starts: Bun's watch ends, on Linux, when one
      // comes that can't be read.
      const closed = join(app.dir, "plugins", "closed");
      await mkdir(closed);
      const cli = await watching("start", app);
      const devices = JSON.parse(await ctl(app, "status")) as SlotStatus[];
      expect(devices.map(({ watchdogs }) => watchdogs[0]?.timeout)).toEqual(
        devices.map(() => 30_000),
      );
      const failure = /reload failed: cannot scan \S+\/plugins\/closed: EACCES/;
      /** Changes a file below the hot-plug directory until the console says so once more. */
      const fails = async () => {
        const count = () => cli.output.split(failure).length;
        const before = count();
        for (let n = 0; n < 10 && count() === before; n++) {
          await app.write("plugins/notes.json", `${n}`);
          await waitFor(() => count() > before, 1_500).catch(() => undefined);
        }
        expect(count()).toBeGreaterThan(before);
      };
      try {
        await chmod(closed, 0);
        await fails();
        await fails();
        await chmod(closed, 0o755);
        await applied(cli, app, "plugins/twice.ts", "twice");
        await chmod(closed, 0);
        await fails();
      } finally {
        await chmod(closed, 0o755);
      }
      const events = JSON.parse(await ctl(app, "events")) as EventRecord[];
      const reloads = events.flatMap((event) =>
        event.type === "log" && event.message.startsWith("reload") ? [event.message] : [],
      );
      expect(reloads).toEqual([expect.stringMatching(failure), expect.stringMatching(failure)]);
    },
    60_000,
  );

  // Each build writes in .rack, so a watch that counted that reloaded without end.
  // @doc docs/reference/limits.md#watching
  // @decision .agents/decisions/261217_111526-watches-of-hot-plug-directories.md#the-racks-own-builds
  test.each([[["plugins", ".rack"]], [[".rack/plugins"]]])(
    "the rack's own builds bring no reload under rack start and rack dev when the hot-plug directories are %j",
    async (hotplug) => {
      await Promise.all(
        (["start", "dev"] as const).map(async (command) => {
          const app = await hotplugApp();
          await app.write(".rack/plugins/README.md", "Plugins beside the firmware.\n");
          await manifest(app, { ...SPEC, hotplug });
          const cli = await watching(command, app);
          await applied(cli, app, ".rack/plugins/first.ts", "first");
          const before = await rested(cli);
          const [dir] = hotplug as [string];
          await app.write(`${dir}/twice.ts`, toolAt(dir.split("/").length, "twice", "text"));
          await cli.waitFor(/twice plugged in at U/);
          await Bun.sleep(2 * BEYOND);
          expect([command, cli.output.slice(before)]).toEqual([
            command,
            expect.not.stringContaining("reload: no firmware changed"),
          ]);
        }),
      );
    },
    60_000,
  );
});

// @doc docs/guides/hotplug.md#extension-points
// @doc docs/guides/hotplug.md#commands
// @doc docs/guides/hotplug.md#where-hot-plug-devices-go
describe("the tools app of the hot-plug guide", () => {
  /** The files of the guide's app, as its code blocks give them. */
  const guideFiles = async () => {
    const guide = await Bun.file(join(ROOT, "docs", "guides", "hotplug.md")).text();
    const files = new Map<string, string>();
    for (const [, code = ""] of guide.matchAll(/```ts\n([\s\S]*?)```/g)) {
      const path = /^\/\/ (tools\/[\w./-]+\.ts)\n/.exec(code)?.[1];
      if (path !== undefined) files.set(path, code);
    }
    return files;
  };

  test("type-checks", async () => {
    const files = await guideFiles();
    expect([...files.keys()].sort()).toEqual([
      "tools/connectors.ts",
      "tools/devices/tools.ts",
      "tools/plugins/exclaim.ts",
      "tools/plugins/upper.ts",
      "tools/rack.ts",
    ]);
    expect(await typecheck(files)).toBe("");
  }, 60_000);

  test("runs its transforms as a pipeline, lists and runs its devices' commands, and plugs in a new one", async () => {
    const app = await tempApp();
    apps.push(app);
    for (const [path, code] of await guideFiles()) {
      await app.write(path, code.replace("port: 3000", "port: 0"));
    }
    const rec = new Recorder();
    const imported = (await import(join(app.dir, "tools", "rack.ts"))) as { default: RackManifest };
    const running = await start(imported.default, {
      baseDir: join(app.dir, "tools"),
      logger: rec.logger,
    });
    try {
      expect(running.status().map((s) => `U${s.u} ${s.name}`)).toEqual([
        "U1 exclaim",
        "U2 upper",
        "U3 tools",
        "U4 http-panel",
      ]);
      expect((await app.read("tools/tools.plan")).split("\n").slice(2)).toEqual([
        "U1 tools tools -",
        "U2 http-panel http-panel - tools_http=tools.http",
        "",
      ]);
      const url = rec.panelUrl();
      const post = (path: string, body: string) => fetch(`${url}${path}`, { method: "POST", body });
      expect(await (await post("tools", "hi")).text()).toBe("HI!");
      expect(await (await fetch(`${url}tools`)).json()).toEqual([
        { device: "upper", commands: [{ name: "shout", description: "Upper-cases a text" }] },
      ]);
      const shout = await post("tools/upper/shout", JSON.stringify({ text: "hey" }));
      expect(await shout.json()).toBe("HEY");
      // A new file runs at the next reload, which the watch of rack start or rack dev starts.
      await app.write(
        "tools/plugins/twice.ts",
        `import { device } from "racku";
import { Transform } from "../connectors.ts";

export default device({
  model: "twice",
  provides: { transform: Transform },
  powerOn: () => ({ transform: { apply: (text) => text + text } }),
});
`,
      );
      await running.reload();
      expect(await (await post("tools", "ab")).text()).toBe("AB!AB!");
    } finally {
      await running.stop();
    }
  });
});
