/**
 * Tests of the options that tune a rack, which its manifest and `start()` can both give: the values
 * that each takes, that each one of a manifest acts, which of two values holds and what the rack
 * logs of them as it starts, the reloads that would change them, and the example of the guide to
 * racks. What `rack()` makes of the field has its tests in test/manifest.test.ts, and the commands
 * and an executable theirs in test/cli.test.ts, test/hotplug.test.ts, and test/executable.test.ts.
 *
 * @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#tests
 */
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type RackManifest,
  type RackOptions,
  type RackSpec,
  type ReloadResult,
  rack,
  type StartOptions,
  slot,
  start,
} from "racku";
import {
  codeOf,
  errorOf,
  FIXTURES,
  Recorder,
  ROOT,
  type TempApp,
  tempApp,
  useRacks,
  waitFor,
} from "./fixtures/app.ts";

const startRack = useRacks();

const apps: TempApp[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.remove()));
});

const PROBE = { 1: slot("./devices/probe.ts") };

/** The code and the message with which `run` fails, whether it throws or rejects. */
async function refusal(run: () => unknown): Promise<string> {
  const { code, message } = await errorOf((async () => run())());
  return `${code}: ${message}`;
}

const MILLISECONDS = "a positive number of milliseconds";
const NOT_FINITE = [Number.NaN, Number.POSITIVE_INFINITY];

// @doc docs/reference/api.md#start
// @doc docs/reference/api.md#manifests
// @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#the-field
test.each<[option: keyof RackOptions, atStart: string, must: string, wrong: unknown[]]>([
  ["callTimeout", "callTimeout", MILLISECONDS, [0, -1, "5000", ...NOT_FINITE]],
  ["hookTimeout", "hookTimeout", MILLISECONDS, [0, -1, "5000", ...NOT_FINITE]],
  ["drainTimeout", "drainTimeout", MILLISECONDS, [0, -1, "5000", ...NOT_FINITE]],
  ["probation", "start option probation", "a number >= 0", [-1, "0", ...NOT_FINITE]],
  ["historyLimit", "start option historyLimit", "a positive integer", [0, 1.5, "256"]],
  ["watchdog", "start option watchdog", "0 or at least 1000 ms", [999, -1, "0", ...NOT_FINITE]],
  ["queueLimit", "start option queueLimit", "a positive integer", [0, 1.5, "10000"]],
  ["logLimit", "start option logLimit", "an integer of at least 1000", [999, 1_000.5, "1000"]],
])(
  "a wrong %s fails with RACK_MANIFEST in rack(), in start(), and at the start of a manifest made without rack()'s check",
  async (option, atStart, must, wrong) => {
    const inManifest = `RACK_MANIFEST: rack library: options.${option} must be ${must}`;
    const manifest = rack("library", { slots: {} });
    for (const value of wrong) {
      const options = { [option]: value } as RackOptions;
      for (const spec of [{ slots: {} }, { devices: ["./devices"] }] as RackSpec[]) {
        expect(await refusal(() => rack("library", { ...spec, options }))).toBe(inManifest);
      }
      expect(await refusal(() => start(manifest, options))).toBe(
        `RACK_MANIFEST: ${atStart} must be ${must}`,
      );
      expect(await refusal(() => start({ ...manifest, options }))).toBe(inManifest);
    }
  },
);

// The guide's example, below, has a device's hang end after the manifest's watchdog.
// @doc docs/guides/racks.md#options-that-tune-the-rack
// @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#which-value-holds
describe("an option of the manifest acts as the same one of start() does", () => {
  test("callTimeout and queueLimit", async () => {
    const options = { callTimeout: 100, queueLimit: 1 };
    const { running } = await startRack({ options, slots: PROBE });
    const slow = codeOf(running.call("probe.probe", "wait", { ms: 5_000 }));
    expect(await codeOf(running.call("probe.probe", "echo", 1))).toBe("RACK_OVERLOADED");
    expect(await slow).toBe("RACK_TIMEOUT");
  });

  // The start fails, and the log has said before which options the manifest gives.
  // @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#what-an-operator-sees
  test("hookTimeout, which the rack has logged before the device boots", async () => {
    const rec = new Recorder();
    const manifest = rack("test", {
      options: { hookTimeout: 200 },
      slots: { 1: slot("./devices/lifecycle.ts", { config: { hangAt: "powerOn" } }) },
    });
    const failed = refusal(() => start(manifest, { baseDir: FIXTURES, logger: rec.logger }));
    expect(await failed).toContain("powerOn timed out after 200 ms");
    expect(rec.hooks()[0]).toBe("lifecycle.powerOn");
    expect(rec.logs[0]?.message).toBe("the manifest's options: hookTimeout 200");
  });

  test("drainTimeout", async () => {
    const { running } = await startRack({ options: { drainTimeout: 100 }, slots: PROBE });
    const inFlight = codeOf(running.call("probe.probe", "wait", { ms: 5_000 }));
    await Bun.sleep(20);
    await running.swap("probe");
    expect(await inFlight).toBe("RACK_LINK_DOWN");
  });

  // @doc docs/guides/updates.md#fallback
  // @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#what-probation-0-switches-off
  test("probation, with 0, by which a crash right after an update resets the new firmware, and historyLimit", async () => {
    const app = await tempApp(["connectors.ts", "devices/probe.ts"], FIXTURES);
    apps.push(app);
    const { running } = await startRack(
      { options: { probation: 0, historyLimit: 1 }, slots: PROBE },
      { baseDir: app.dir },
    );
    const source = await app.read("devices/probe.ts");
    for (const answer of ["again", "at last"]) {
      await app.write("devices/probe.ts", source.replace('"done"', `"${answer}"`));
      await running.reload();
    }
    const updated = running.status()[0];
    expect(updated?.knownGood).toBe(updated?.firmware as string);
    expect(updated?.probationUntil).toBeUndefined();
    await running.call("probe.probe", "crash", "exit").catch(() => undefined);
    await waitFor(() => running.status()[0]?.crashes === 1);
    await waitFor(() => running.status()[0]?.state === "online");
    expect(await running.call("probe.probe", "wait", { ms: 1 })).toBe("at last");
    expect(running.history().map(({ cause, to }) => [cause, to])).toEqual([
      ["reload", updated?.firmware as string],
    ]);
  });

  test("logLimit", async () => {
    const { running, rec } = await startRack({
      options: { logLimit: 1_500 },
      slots: { 1: slot("./devices/chatter.ts") },
    });
    await running.call("chatter.chatter", "say", { level: "info", count: 1_501 });
    await running.stop();
    const said = rec.logs.filter((entry) => entry.device === "chatter" && entry.level === "info");
    expect(said).toHaveLength(1_500);
  });
});

// @doc docs/guides/racks.md#options-that-tune-the-rack
// @doc docs/reference/api.md#start
// @doc docs/reference/reports.md#the-log
// @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#which-value-holds
// @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#what-an-operator-sees
describe("which value holds, and what the rack logs as it starts", () => {
  const manifest = { callTimeout: 45_000, watchdog: 30_000 };
  const said = "the manifest's options: callTimeout 45000, watchdog 30000";

  test.each<{
    what: string;
    options?: RackOptions;
    given?: object;
    watchdogs: number[];
    logged?: [message: string, data: unknown];
  }>([
    {
      what: "the manifest's, when start() gets none",
      options: manifest,
      watchdogs: [30_000],
      logged: [said, { manifest }],
    },
    {
      what: "start()'s over the manifest's, 0 too",
      options: manifest,
      given: { watchdog: 0, callTimeout: 5_000 },
      watchdogs: [],
      logged: [
        `${said}; replaced at the start: callTimeout 5000, watchdog 0`,
        { manifest, replaced: { callTimeout: 5_000, watchdog: 0 } },
      ],
    },
    {
      what: "the manifest's, when start() gets undefined or null",
      options: manifest,
      given: { watchdog: undefined, callTimeout: null },
      watchdogs: [30_000],
      logged: [said, { manifest }],
    },
    {
      what: "each on its own, and only another value than the manifest's counts as replaced",
      options: manifest,
      given: { callTimeout: 45_000, hookTimeout: 20_000 },
      watchdogs: [30_000],
      logged: [said, { manifest }],
    },
    {
      what: "start()'s, when the manifest gives none, of which the log says nothing",
      given: { watchdog: 20_000 },
      watchdogs: [20_000],
    },
  ])("$what", async ({ options, given = {}, watchdogs, logged }) => {
    const { running, rec } = await startRack({ options, slots: PROBE }, given as StartOptions);
    expect(running.status()[0]?.watchdogs.map(({ timeout }) => timeout)).toEqual(watchdogs);
    const entries = [rec.logs, running.events().filter((event) => event.type === "log")].map(
      (log) => log.filter(({ message }) => message.includes("options")),
    );
    for (const found of entries) {
      expect(found.map(({ level, message, data }) => [level, message, data])).toEqual(
        logged === undefined ? [] : [["info", ...logged]],
      );
    }
  });
});

// @doc docs/guides/updates.md#changed-plans-and-edited-manifests
// @doc docs/reference/api.md#the-rack-handle
// @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#an-edited-manifest
describe("a reload whose manifest has other options", () => {
  // Scanned, since a reload without a manifest then plans by the one that the rack holds.
  const scanned = (options: RackOptions | undefined, ...roots: string[]) => ({
    options,
    devices: roots.map((name) => slot(`./devices/${name}.ts`)),
    roots,
  });
  /** The manifest of the running rack, edited: another device, and these options. */
  const edited = (options?: RackOptions) => rack("test", scanned(options, "probe", "counter"));
  const steps = (results: ReloadResult[]) =>
    results.map(({ device, mode, error }) => [device, mode, error]);

  test("is refused when a value that holds would change, names both values, and changes nothing", async () => {
    const options = { watchdog: 30_000, probation: 5_000 };
    const { running } = await startRack(scanned(options, "probe"), { watchdog: 0, plan: false });
    for (const [next, changes] of [
      // Another value, beside those that stay.
      [{ ...options, callTimeout: 45_000 }, "callTimeout from 30000 to 45000"],
      // An option that the edit takes out goes back to its default; watchdog is start()'s.
      [undefined, "probation from 5000 to 60000"],
      [
        { watchdog: 40_000, probation: 0, historyLimit: 9 },
        "probation from 5000 to 0, historyLimit from 256 to 9",
      ],
    ] as const) {
      expect(await refusal(() => running.reload(edited(next)))).toBe(
        `RACK_SWAP_REJECTED: restart the rack to change its options: ${changes}`,
      );
    }
    // The rack holds its own manifest still, which has no second device.
    expect(await running.reload()).toEqual([]);
    expect(running.status().map(({ name, state }) => [name, state])).toEqual([["probe", "online"]]);
    expect(running.history()).toEqual([]);
  });

  // Any object can carry a manifest's brand, and an app can hold two copies of racku.
  // @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#the-field
  test("applies with the rest of the edit when no value that holds changes, and is checked again when another copy of racku made it", async () => {
    const { running } = await startRack(scanned({ watchdog: 30_000 }, "probe"), {
      watchdog: 20_000,
      plan: false,
    });
    const wrong = { ...edited(), options: { watchdog: 5 } };
    expect(await refusal(() => running.reload(wrong))).toBe(
      "RACK_MANIFEST: rack test: options.watchdog must be 0 or at least 1000 ms",
    );
    // Another value of an option that start() gave, and a default written out.
    const next = edited({ watchdog: 40_000, historyLimit: 256 });
    expect(steps(await running.reload(next))).toEqual([["counter", "plug", undefined]]);
    // An older copy of racku knows no options, so its manifests give none.
    const { options: _, ...older } = rack("test", scanned(undefined, "probe"));
    expect(steps(await running.reload(older as RackManifest))).toEqual([
      ["counter", "unplug", undefined],
    ]);
    const started = await start(older as RackManifest, {
      baseDir: FIXTURES,
      logger: () => {},
      plan: false,
    });
    await started.stop();
  });
});

/** The panel of the guide's app, which asks the library for each search. */
const PANEL = `import { device } from "racku";
import { Library, Panel } from "../connectors.ts";

export default device({
  model: "http-panel",
  needs: { library: Library },
  provides: { panel: Panel },
  powerOn: (ctx) => ({ panel: { search: (words) => ctx.ports.library.search(words) } }),
});
`;

/** The device whose searches block it, one of them without an end. */
const LIBRARY = `import { device } from "racku";
import { Library } from "../connectors.ts";

export default device({
  model: "library",
  provides: { library: Library },
  powerOn: () => ({
    library: {
      search(words) {
        if (words === "everything") for (;;);
        return \`found \${words}\`;
      },
    },
  }),
});
`;

const LIBRARY_CONNECTORS = `import { connector, rpc } from "racku";
import * as v from "valibot";

const search = rpc(v.string(), v.string());
export const Library = connector("test.library/v1", { search });
export const Panel = connector("test.panel/v1", { search });
`;

// Its watchdog is cut to the least that one takes, so that the test ends soon, and its timeouts to
// ones that are past 1.25 times that by far, so that a busy machine has room.
// @doc docs/guides/racks.md#options-that-tune-the-rack
// @doc docs/guides/faults.md#hangs-and-watchdogs
test("with the options of the guide to racks, a call to a device that hangs fails with RACK_DEVICE_FAULT, once the manifest's watchdog has bitten, and the device serves again", async () => {
  const guide = await Bun.file(join(ROOT, "docs", "guides", "racks.md")).text();
  const section = guide.split("\n## Options that tune the rack\n")[1]?.split("\n## ")[0] ?? "";
  const example = /```ts\n([\s\S]*?)```/.exec(section)?.[1] ?? "";
  const app = await tempApp();
  apps.push(app);
  await app.write("connectors.ts", LIBRARY_CONNECTORS);
  await app.write("devices/library.ts", LIBRARY);
  await app.write("devices/http-panel.ts", PANEL);
  await app.write("rack.ts", example);
  await app.write("short.ts", example.replace("30_000", "1_000").replaceAll("45_000", "10_000"));
  const load = async (file: string) =>
    (await import(pathToFileURL(join(app.dir, file)).href)).default as RackManifest;

  const { options } = await load("rack.ts");
  expect(options).toEqual({ callTimeout: 45_000, hookTimeout: 45_000, watchdog: 30_000 });
  expect(options.callTimeout).toBeGreaterThan(1.25 * (options.watchdog as number));
  const short = await load("short.ts");
  expect(short.options).toEqual({ callTimeout: 10_000, hookTimeout: 10_000, watchdog: 1_000 });

  const running = await start(short, { baseDir: app.dir, logger: () => {} });
  try {
    const search = (words: string) => running.call("http-panel.panel", "search", words);
    expect(await search("rack")).toBe("found rack");
    expect(await codeOf(search("everything"))).toBe("RACK_DEVICE_FAULT");
    const library = () => running.status().find(({ name }) => name === "library");
    expect(library()?.error?.data).toEqual({ watchdog: "event loop", timeout: 1_000 });
    await waitFor(() => library()?.state === "online");
    expect(await search("rack")).toBe("found rack");
  } finally {
    await running.stop();
  }
});
