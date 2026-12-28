/**
 * Tests for the watcher that `rack dev` and an executable with `--watch` share: when a reload
 * starts, how many run, and a watch that can't start. A stub stands in for the rack, so the tests
 * see each reload that the watcher asks for.
 *
 * @decision .agents/decisions/261120_221450-watching-outside-files.md#tests
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { type LogEntry, RackError, type RackManifest, type ReloadResult } from "racku";
import {
  DEBOUNCE_MS,
  isDeviceFileOrJson,
  MAX_WAIT_MS,
  type WatchOptions,
  watchAndReload,
} from "../src/dev.ts";
import { type TempApp, tempApp, WINDOWS, waitFor } from "./fixtures/app.ts";

/** A rack that records when each reload starts, and holds them while `hold` is set. */
class StubRack {
  /** When each reload started, by `performance.now()`. */
  readonly starts: number[] = [];
  /** The most reloads that ran at once. */
  most = 0;
  hold = false;
  #running = 0;
  #held: (() => void)[] = [];

  readonly reload = async () => {
    this.starts.push(performance.now());
    this.#running++;
    this.most = Math.max(this.most, this.#running);
    if (this.hold) await new Promise<void>((resolve) => this.#held.push(resolve));
    this.#running--;
    return [];
  };

  /** Lets the reloads that wait end. */
  release(): void {
    for (const resolve of this.#held.splice(0)) resolve();
  }
}

const dirs: string[] = [];
const stops: (() => void)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/**
 * Writes a file into a watched directory, again every 500 ms until `seen` says that the watch
 * reported it: on macOS, a change made at once after a watch starts can go unreported.
 */
async function reported(dir: string, seen: () => boolean): Promise<void> {
  for (let n = 0; n < 10 && !seen(); n++) {
    await Bun.write(join(dir, "ready.json"), "{}\n");
    await waitFor(seen, 500).catch(() => undefined);
  }
  if (!seen()) throw new Error(`the watch of ${dir} reported no change`);
}

/**
 * Waits until 300 ms, longer than a reload waits after a change, have added nothing to what
 * `count` counts, such as reloads, or changes that the watch reported.
 */
async function quiet(count: () => number): Promise<void> {
  for (let last = -1; last !== count(); await Bun.sleep(300)) last = count();
}

/** Watches a new directory with a stub rack, which counts its reloads from then on. */
async function watched(
  rack: StubRack,
  options: Pick<WatchOptions, "counts" | "scope"> = {},
): Promise<{ dir: string; logs: LogEntry[] }> {
  const dir = await mkdtemp(join(tmpdir(), "racku-test-watch-"));
  dirs.push(dir);
  const logs: LogEntry[] = [];
  stops.push(
    watchAndReload(rack, {
      baseDir: dir,
      log: (entry) => logs.push(entry),
      ...options,
    }),
  );
  const { hold } = rack;
  rack.hold = false;
  await reported(dir, () => rack.starts.length > 0);
  await quiet(() => rack.starts.length);
  rack.starts.length = 0;
  rack.most = 0;
  rack.hold = hold;
  return { dir, logs };
}

// @doc docs/reference/limits.md#watching
// @doc docs/guides/running.md#hot-reload-with-rack-dev
describe("watchAndReload", () => {
  test("starts a reload within about 1 s of the first change, when changes never pause", async () => {
    const rack = new StubRack();
    const { dir } = await watched(rack);
    const first = performance.now();
    // A change every 50 ms, which is less than the 100 ms of quiet that a reload waits for.
    for (let n = 0; rack.starts.length === 0 && performance.now() - first < 5_000; n++) {
      await Bun.write(join(dir, "device.ts"), `export const n = ${n};\n`);
      await Bun.sleep(50);
    }
    expect(DEBOUNCE_MS).toBe(100);
    expect(MAX_WAIT_MS).toBe(1_000);
    expect((rack.starts[0] ?? Number.POSITIVE_INFINITY) - first).toBeLessThan(1_500);
  }, 10_000);

  test("runs one reload at a time, and changes during one start one more after it", async () => {
    const rack = new StubRack();
    rack.hold = true;
    const seen: string[] = [];
    const { dir } = await watched(rack, { counts: (path) => seen.push(path) > 0 });
    await Bun.write(join(dir, "a.ts"), "export {};\n");
    await waitFor(() => rack.starts.length === 1);
    // The watch reports each change, and its wait ends, while the reload runs. macOS reports some
    // writes twice, about 50 ms apart, and the wait begins again with the second report.
    for (const name of ["b.ts", "c.ts", "d.ts"]) {
      await Bun.write(join(dir, name), "export {};\n");
      await waitFor(() => seen.includes(name));
      await Bun.sleep(150);
    }
    await quiet(() => seen.length);
    expect(rack.starts.length).toBe(1);
    rack.release();
    await waitFor(() => rack.starts.length === 2);
    rack.release();
    await Bun.sleep(500);
    expect(rack.starts.length).toBe(2);
    expect(rack.most).toBe(1);
  }, 10_000);

  test("counts only the changes that its filter counts", async () => {
    const rack = new StubRack();
    const { dir } = await watched(rack, { counts: isDeviceFileOrJson });
    await Bun.write(join(dir, "notes.txt"), "x");
    await Bun.write(join(dir, "data", "app.db"), "x");
    await Bun.sleep(500);
    expect(rack.starts.length).toBe(0);
    await Bun.write(join(dir, "data", "settings.json"), "{}");
    await waitFor(() => rack.starts.length === 1);
  }, 10_000);

  // As under a hot-plug directory that is .rack: every path counts below it, but for the builds'.
  // @decision .agents/decisions/261217_111526-watches-of-hot-plug-directories.md#the-racks-own-builds
  test("counts no change that the rack's own builds make in .rack, also under a scope that finds it there", async () => {
    const rack = new StubRack();
    const { dir } = await watched(rack, {
      scope: (path) => path.replaceAll("\\", "/").replace(/^\.rack\/?/, "") || "",
    });
    // The first build makes the directories, before a watch that sees each build after it.
    for (const path of ["firmware/a.js", "firmware-1-1/a.js", "plugins/a.ts"]) {
      await Bun.write(join(dir, ".rack", path), "export {};\n");
    }
    await quiet(() => rack.starts.length);
    rack.starts.length = 0;
    if (!WINDOWS) await chmod(join(dir, ".rack"), 0o700);
    await Bun.write(join(dir, ".rack", "firmware-1-1", "b.js"), "export {};\n");
    await rename(
      join(dir, ".rack", "firmware-1-1", "b.js"),
      join(dir, ".rack", "firmware", "b.js"),
    );
    await rm(join(dir, ".rack", "firmware-1-1"), { recursive: true });
    await Bun.sleep(500);
    expect(rack.starts.length).toBe(0);
    await Bun.write(join(dir, ".rack", "plugins", "b.ts"), "export {};\n");
    await waitFor(() => rack.starts.length === 1);
  }, 10_000);

  // As the watch of the rack command, which sees what changes while the rack starts.
  test("a watch that begins before its rack runs applies what changes meanwhile in one reload once the rack runs, and then says that it watches", async () => {
    const rack = new StubRack();
    const dir = await mkdtemp(join(tmpdir(), "racku-test-watch-"));
    dirs.push(dir);
    const logs: LogEntry[] = [];
    const log = (entry: LogEntry) => logs.push(entry);
    const start = () => {
      const started = Promise.withResolvers<void>();
      const stop = watchAndReload(rack, { baseDir: dir, log, started: started.promise });
      stops.push(stop);
      return { started, stop };
    };
    const { started, stop } = start();
    // Each change's wait ends before the rack runs.
    for (const name of ["a.ts", "b.ts", "c.ts"]) {
      await Bun.write(join(dir, name), "export {};\n");
      await Bun.sleep(300);
    }
    expect([rack.starts.length, logs.length]).toEqual([0, 0]);
    started.resolve();
    await waitFor(() => rack.starts.length > 0);
    await Bun.sleep(300);
    expect(rack.starts.length).toBe(1);
    expect(logs.map((entry) => entry.message)).toEqual([
      `watching ${dir}${sep} for changes`,
      "reload: no firmware changed",
    ]);
    stop();
    // One that stops before the rack runs reloads nothing.
    const other = start();
    await Bun.sleep(300);
    await Bun.write(join(dir, "d.ts"), "export {};\n");
    await Bun.sleep(300);
    other.stop();
    other.started.resolve();
    await Bun.sleep(300);
    expect(rack.starts.length).toBe(1);
  }, 10_000);

  // Bun 1.4.4 on macOS reports a watched directory's own removal only to its parent's watch.
  // @decision .agents/decisions/261121_034144-watching-the-parent-directory.md
  test.each(["removed", "renamed away"])(
    "stops watching when its base directory is %s",
    async (what) => {
      const rack = new StubRack();
      const { dir, logs } = await watched(rack);
      if (what === "removed") await rm(dir, { recursive: true });
      else await rename(dir, `${dir}-moved`);
      dirs.push(`${dir}-moved`);
      const stopped = await waitFor(() =>
        logs.find((entry) => entry.message.startsWith("stopped watching")),
      );
      expect([stopped.level, stopped.message]).toEqual([
        "error",
        `stopped watching ${dir}${sep}: it was removed`,
      ]);
    },
    10_000,
  );

  // @decision .agents/decisions/261121_034144-watching-the-parent-directory.md
  test.skipIf(WINDOWS)(
    "warns when the base directory's parent can't be read, and watches the base directory anyway",
    async () => {
      const parent = await mkdtemp(join(tmpdir(), "racku-test-watch-parent-"));
      dirs.push(parent);
      const dir = join(parent, "base");
      await mkdir(dir);
      // The parent can be passed through to the base directory, but not read.
      await chmod(parent, 0o311);
      const rack = new StubRack();
      const logs: LogEntry[] = [];
      try {
        stops.push(watchAndReload(rack, { baseDir: dir, log: (entry) => logs.push(entry) }));
        expect(logs.map((entry) => entry.level)).toEqual(["warn", "info"]);
        expect(logs[0]?.message).toStartWith(`cannot watch ${parent}${sep} for the removal of`);
        await reported(dir, () => rack.starts.length > 0);
      } finally {
        await chmod(parent, 0o755);
      }
    },
    10_000,
  );

  test("logs a watch that can't start, and stops nothing", async () => {
    const rack = new StubRack();
    const logs: LogEntry[] = [];
    const missing = join(tmpdir(), `racku-test-watch-missing-${process.pid}`);
    const stop = watchAndReload(rack, { baseDir: missing, log: (entry) => logs.push(entry) });
    expect(logs.map((entry) => entry.level)).toEqual(["error"]);
    expect(logs[0]?.message).toStartWith(`cannot watch ${missing}`);
    expect(logs[0]?.message).toContain("ENOENT");
    stop();
  });

  // The message is cut before it is joined, as the line of a failed operation cuts its error's.
  // @decision .agents/decisions/261212_044259-log-entry-bounds.md#tests
  test("logs a reload that fails with at most 16,384 characters of its message, the last …", async () => {
    const dir = await mkdtemp(join(tmpdir(), "racku-test-watch-"));
    dirs.push(dir);
    const logs: LogEntry[] = [];
    const failing = {
      reload: () => Promise.reject(new RackError("RACK_SWAP_REJECTED", "f".repeat(1024 * 1024))),
    };
    stops.push(watchAndReload(failing, { baseDir: dir, log: (entry) => logs.push(entry) }));
    const find = () => logs.find((entry) => entry.message.startsWith("reload failed: "));
    await reported(dir, () => find() !== undefined);
    const failed = find() as LogEntry;
    expect(failed.level).toBe("error");
    expect(failed.message.length).toBeLessThanOrEqual("reload failed: ".length + 16_384);
    // Compared as a boolean: a failed toBe() of a text of 16,399 characters prints it whole.
    expect(failed.message === `reload failed: ${"f".repeat(16_383)}…`).toBe(true);
  }, 10_000);
});

// @doc docs/guides/running.md#hot-reload-with-rack-dev
describe("an edited manifest", () => {
  /**
   * Watches an app as `rack dev` does, with a rack that keeps the size of each manifest that it
   * gets, or `undefined`, and answers each reload with the next of `given`, and then with none.
   */
  async function dev(
    app: TempApp,
    given: (ReloadResult[] | RackError)[] = [],
  ): Promise<{ sizes: (number | undefined)[]; logs: string[] }> {
    const sizes: (number | undefined)[] = [];
    const logs: string[] = [];
    let answers: (ReloadResult[] | RackError)[] = [];
    const reload = async (manifest?: RackManifest) => {
      sizes.push(manifest?.size);
      const answer = answers.shift() ?? [];
      if (answer instanceof RackError) throw answer;
      return answer;
    };
    const manifestPath = join(app.dir, "rack.ts");
    const log = (entry: LogEntry) => logs.push(entry.message);
    stops.push(watchAndReload({ reload }, { baseDir: app.dir, manifestPath, log }));
    await reported(app.dir, () => sizes.length > 0);
    await quiet(() => sizes.length);
    sizes.length = 0;
    logs.length = 0;
    answers = given;
    return { sizes, logs };
  }

  const manifest = (size: string) => `import { readFileSync } from "node:fs";
import { rack } from "racku";

export default rack("dev", { size: ${size}, slots: {} });
`;

  test("is brought again at each change until a reload takes it in full: after one that the rack refuses, and after one in which a device fails", async () => {
    const app = await tempApp();
    dirs.push(app.dir);
    const error = { code: "RACK_HOOK_FAILED", message: "a: powerOn failed" };
    const { sizes, logs } = await dev(app, [
      new RackError("RACK_SWAP_REJECTED", "no file"),
      [{ device: "a", from: null, to: null, mode: "plug", error }] as unknown as ReloadResult[],
    ]);
    await app.write("rack.ts", manifest("7"));
    await waitFor(() => sizes.length === 1);
    for (const [index, name] of ["a.ts", "b.ts", "c.ts"].entries()) {
      await app.write(name, "export {};\n");
      await waitFor(() => sizes.length === index + 2);
    }
    expect(sizes).toEqual([7, 7, 7, undefined]);
    await waitFor(() => logs.at(-1) === "reload: no firmware changed");
    expect(logs.filter((message) => !message.startsWith("watching "))).toEqual([
      "the manifest changed; applying it",
      "reload failed: no file",
      "applying the edited manifest again",
      "applying the edited manifest again",
      "reload: no firmware changed",
      "reload: no firmware changed",
    ]);
  }, 10_000);

  // Bun keeps the error of a module that failed as it ran, so the watcher runs a copy of it.
  test.each([
    {
      what: "fails to build, as one that imports a file that isn't there",
      size: '(await import("./size.ts")).default',
      said: "firmware build failed",
      file: "size.ts",
      text: "export default 9;\n",
    },
    {
      what: "fails as it runs, as one that reads a file that isn't there",
      size: 'Number(readFileSync(new URL("./size.txt", import.meta.url), "utf8"))',
      said: "reload failed: ENOENT",
      file: "size.txt",
      text: "9",
    },
  ])(
    "that $what, applies once it is, and until then no other change does",
    async (given) => {
      const app = await tempApp();
      dirs.push(app.dir);
      const { sizes, logs } = await dev(app);
      const failures = () => logs.filter((message) => message.includes(given.said)).length;
      await app.write("rack.ts", manifest(given.size));
      await waitFor(() => failures() === 1);
      await app.write("other.ts", "export {};\n");
      await waitFor(() => failures() === 2);
      expect(sizes).toEqual([]);
      await app.write(given.file, given.text);
      await waitFor(() => sizes.length === 1);
      expect(sizes).toEqual([9]);
      const bundles = await readdir(join(app.dir, ".rack", "firmware"));
      expect(bundles.filter((name) => name.startsWith("rack-"))).toHaveLength(1);
    },
    10_000,
  );
});

// @doc docs/guides/running.md#hot-reload-with-rack-dev
test("a change during a reload that fails starts one more after it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "racku-test-watch-"));
  dirs.push(dir);
  const fail: ((error: Error) => void)[] = [];
  const reload = () => new Promise<ReloadResult[]>((_, reject) => fail.push(reject));
  stops.push(watchAndReload({ reload }, { baseDir: dir, log: () => {} }));
  await reported(dir, () => fail.length > 0);
  await Bun.write(join(dir, "b.ts"), "export {};\n");
  // The change's own wait ends while the reload runs.
  await Bun.sleep(300);
  fail[0]?.(new Error("on purpose"));
  await waitFor(() => fail.length === 2);
  fail[1]?.(new Error("on purpose"));
}, 10_000);

// The rack's log keeps an entry in the feed of recent events, and writes it to the console too.
// @doc docs/reference/reports.md#the-log
// @doc docs/guides/running.md#hot-reload-with-rack-dev
// @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#an-edited-manifest
describe("the failures of a watch", () => {
  /** What a watch has written: on the console, and of that in the feed of a rack that runs. */
  class Logs {
    readonly console: string[] = [];
    readonly feed: string[] = [];
    runs = true;

    readonly options: Pick<WatchOptions, "log" | "rackLog"> = {
      log: (entry) => this.console.push(`${entry.level} ${entry.message}`),
      rackLog: () =>
        this.runs
          ? (level, message) => {
              this.feed.push(`${level} ${message}`);
              this.console.push(`${level} ${message}`);
            }
          : undefined,
    };
  }

  /** Watches a new directory, whose reloads `reload` answers, and which has reloaded once. */
  async function watching(
    logs: Logs,
    reload: () => Promise<ReloadResult[]> = async () => [],
  ): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "racku-test-watch-"));
    dirs.push(dir);
    stops.push(watchAndReload({ reload }, { baseDir: dir, ...logs.options }));
    await reported(dir, () => logs.console.at(-1) === "info reload: no firmware changed");
    return dir;
  }

  test("a reload that fails is in the feed once, until it fails for another reason or one has gone well, and on the console each time, as what the watch says otherwise", async () => {
    const logs = new Logs();
    let failure: string | undefined;
    const dir = await watching(logs, async () => {
      if (failure !== undefined) throw new RackError("RACK_SWAP_REJECTED", failure);
      return [];
    });
    const steps = ["no file", "no file", "no name", "no file", undefined, "no file"];
    for (const [step, message] of steps.entries()) {
      failure = message;
      const before = logs.console.length;
      await Bun.write(join(dir, `${step}.ts`), "export {};\n");
      await waitFor(() => logs.console.length > before);
    }
    const [none, unnamed] = ["error reload failed: no file", "error reload failed: no name"];
    expect(logs.feed).toEqual([none, unnamed, none, none]);
    // At least, since macOS can report a change twice, which brings another reload.
    expect(logs.console.filter((line) => line === none).length).toBeGreaterThanOrEqual(4);
    expect(logs.console[0]).toBe(`info watching ${dir}${sep} for changes`);
    expect(logs.console).toContain("info reload: no firmware changed");
  }, 15_000);

  test("a watch that can't start, or that stops, is in the feed too once the rack runs, and before that on the console alone", async () => {
    const missing = join(tmpdir(), `racku-test-watch-missing-${process.pid}`);
    const logs = new Logs();
    logs.runs = false;
    const started = Promise.withResolvers<void>();
    const options = { baseDir: missing, ...logs.options, started: started.promise };
    stops.push(watchAndReload(new StubRack(), options));
    const early = await watching(logs);
    await rm(early, { recursive: true });
    const stopped = (dir: string) => `error stopped watching ${dir}${sep}: it was removed`;
    await waitFor(() => logs.console.includes(stopped(early)));
    expect(logs.feed).toEqual([]);

    logs.runs = true;
    started.resolve();
    await waitFor(() => logs.feed.length === 1);
    expect(logs.feed[0]).toStartWith(`error cannot watch ${missing}${sep}: ENOENT`);
    const late = await watching(logs);
    await rm(late, { recursive: true });
    await waitFor(() => logs.feed.length === 2);
    expect(logs.feed[1]).toBe(stopped(late));
    for (const line of logs.feed)
      expect(logs.console.filter((other) => other === line)).toEqual([line]);
  }, 15_000);

  // @decision .agents/decisions/261121_034144-watching-the-parent-directory.md
  test.skipIf(WINDOWS)(
    "the warning that the base directory's parent can't be watched is in the feed too",
    async () => {
      const parent = await mkdtemp(join(tmpdir(), "racku-test-watch-parent-"));
      dirs.push(parent);
      const dir = join(parent, "base");
      await mkdir(dir);
      await chmod(parent, 0o311);
      const logs = new Logs();
      try {
        stops.push(watchAndReload(new StubRack(), { baseDir: dir, ...logs.options }));
      } finally {
        await chmod(parent, 0o755);
      }
      expect(logs.feed).toEqual([
        expect.stringContaining(`warn cannot watch ${parent}${sep} for the removal of ${dir}`),
      ]);
      expect(logs.console).toEqual([...logs.feed, `info watching ${dir}${sep} for changes`]);
    },
  );
});
