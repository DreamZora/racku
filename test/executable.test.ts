/**
 * Tests for a rack in one executable: `rack compile` packages a small app, whose executable runs
 * its packaged devices, runs devices from files in its base directory instead, and falls back to
 * the packaged devices when those files fail.
 *
 * @decision .agents/decisions/261120_011627-single-executables.md#tests
 * @decision .agents/decisions/261120_221450-watching-outside-files.md#tests
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventRecord, SlotStatus, UpdateRecord } from "racku";
import { Cli, type TempApp, tempApp, useControlDir, WINDOWS, waitFor } from "./fixtures/app.ts";

useControlDir();

/**
 * The manifest: a name from the environment or from a file next to it, routes that it imports,
 * and so carries inside the executable, a database at a path relative to the base directory, and
 * two devices of the app, `store` below `hello`.
 */
const RACK = `import { rack, slot } from "racku";
import { httpPanel, sqlite } from "racku/std";
import routes from "./routes.json";

const named = await Bun.file(new URL("./name.txt", import.meta.url)).text().catch(() => "world");

export default rack("hello", {
  slots: {
    1: sqlite({ path: "data/hello.db" }),
    2: slot("./devices/store.ts"),
    3: slot("./devices/hello.ts", { config: { name: process.env.HELLO_NAME ?? named.trim() } }),
    4: httpPanel({ port: 0, routes }),
    // Mounted only when EXTRA is set, which it isn't when the rack is compiled.
    ...(process.env.EXTRA === undefined ? {} : { 5: slot("./devices/extra.ts") }),
  },
});
`;

/** The store: `kv/v1` in memory. */
function storeSource(more: { activate?: string } = {}): string {
  return `import { device } from "racku";
import { Kv } from "racku/std";

const values = new Map<string, string>();

export default device({
  model: "store",
  provides: { kv: Kv },
  powerOn: () => ({
    kv: {
      get: (key: string) => values.get(key) ?? null,
      set: ({ key, value }: { key: string; value: string }) => {
        values.set(key, value);
      },
      delete: (key: string) => values.delete(key),
      keys: (prefix: string) => [...values.keys()].filter((key) => key.startsWith(prefix)),
    },
  }),
  activate() {
    ${more.activate ?? ""}
  },
});
`;
}

/** What a copy of `hello` changes; tests put such copies in a base directory. */
interface HelloChanges {
  imports?: string;
  /** The device's other members, such as `selfTest`. */
  members?: string;
  activate?: string;
  /** An expression added to the greeting. */
  suffix?: string;
  config?: string;
  needs?: string;
}

/**
 * The device `hello`: it greets with a file next to its source, stores the greeting below, says
 * which copy answered, and fails with a code of its own on `/fail`.
 */
function helloSource(from: string, more: HelloChanges = {}): string {
  return `import { device, RackError } from "racku";
import { Http, httpHandler, Kv } from "racku/std";
import * as v from "valibot";
${more.imports ?? ""}
export default device({
  model: "hello",
  needs: { cache: Kv${more.needs ?? ""} },
  provides: { http: Http },
  config: ${more.config ?? "v.object({ name: v.string() })"},
  powerOn(ctx) {
    return {
      http: httpHandler(async (request) => {
        if (new URL(request.url).pathname === "/fail") {
          throw new RackError("HELLO_FAILED", "asked to fail");
        }
        const greeting = await Bun.file(new URL("./greeting.txt", import.meta.url))
          .text()
          .catch(() => "Hello");
        const text = \`\${greeting.trim()}, \${ctx.config.name}\${${more.suffix ?? '""'}}\`;
        await ctx.ports.cache.set({ key: "last", value: text });
        return Response.json({ text, from: ${JSON.stringify(from)} });
      }),
    };
  },
  ${more.members ?? ""}
  activate() {
    ${more.activate ?? ""}
  },
});
`;
}

let app: TempApp;
let exe: string;
/** The firmware hash that `rack compile` printed for each device file it packaged. */
const packagedHash = new Map<string, string>();
const bases: string[] = [];
const running: Cli[] = [];

beforeAll(async () => {
  app = await tempApp();
  await app.write("rack.ts", RACK);
  await app.write("routes.json", JSON.stringify({ "/*": "hello.http" }));
  await app.write("devices/store.ts", storeSource());
  await app.write("devices/hello.ts", helloSource("packaged"));
  const compile = new Cli(["compile", "rack.ts", "--outfile", join("dist", "hello")], app.dir);
  if ((await compile.exited()) !== 0) throw new Error(compile.output);
  exe = join(app.dir, "dist", WINDOWS ? "hello.exe" : "hello");
  for (const [, file = "", hash = ""] of compile.output.matchAll(/^packaged (\S+) (\S+)$/gm)) {
    packagedHash.set(file, hash);
  }
}, 120_000);

/** Stops the executables that the test ran: Windows deletes no executable while it runs. */
async function stopRunning(): Promise<void> {
  await Promise.all(running.splice(0).map((cli) => cli.stop()));
}

afterEach(async () => {
  await stopRunning();
  await Promise.all(bases.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

afterAll(async () => {
  await app?.remove();
});

/** A base directory for one run of the executable, with the files given. */
async function baseDir(files: Record<string, string> = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "racku-test-base-"));
  bases.push(dir);
  for (const [path, content] of Object.entries(files)) await Bun.write(join(dir, path), content);
  return dir;
}

/**
 * Runs an executable for a base directory, in that directory unless `cwd` names another; its
 * panel's URL once its rack started.
 */
async function run(
  dir: string,
  options: {
    env?: Record<string, string>;
    input?: "pipe" | "console";
    flags?: string[];
    cwd?: string;
  } = {},
  executable = exe,
): Promise<{ cli: Cli; url: string }> {
  const command = [executable, "--base-dir", dir, ...(options.flags ?? [])];
  const cli = new Cli([], options.cwd ?? dir, options.env ?? {}, command, options.input);
  running.push(cli);
  const url = await cli.panelUrl();
  await cli.waitFor(/control listening/);
  return { cli, url };
}

/**
 * Runs `<executable> ctl` for a base directory, and returns what it printed, parsed. Any
 * executable reaches the rack that runs for the directory.
 */
async function ctl<T>(dir: string, ...args: string[]): Promise<T> {
  const cli = new Cli([], dir, {}, [exe, "ctl", ...args, "--base-dir", dir]);
  const code = await cli.exited();
  await cli.ended;
  if (code !== 0) throw new Error(`ctl ${args.join(" ")} exited with ${code}: ${cli.output}`);
  return JSON.parse(cli.stdout) as T;
}

async function statusOf(dir: string, name: string): Promise<SlotStatus> {
  const found = (await ctl<SlotStatus[]>(dir, "status")).find((slot) => slot.name === name);
  if (found === undefined) throw new Error(`no device ${name}`);
  return found;
}

async function greet(url: string): Promise<{ text: string; from: string }> {
  return (await fetch(url).then((response) => response.json())) as { text: string; from: string };
}

// @doc docs/guides/running.md#a-rack-in-one-executable
// @doc docs/reference/cli.md#the-command-line-of-an-executable
// @doc docs/reference/reports.md#status
// @doc docs/reference/limits.md#executables
// @doc docs/guides/updates.md#fallback
describe("an executable from rack compile", () => {
  test("runs its packaged devices with the environment it starts in, under its base directory", async () => {
    const dir = await baseDir();
    // routes.json isn't in the base directory: the manifest imported it, so the executable has it.
    const { url } = await run(dir, { env: { HELLO_NAME: "Ada" } });
    expect(await greet(url)).toEqual({ text: "Hello, Ada", from: "packaged" });
    const devices = await ctl<SlotStatus[]>(dir, "status");
    expect(devices.map((slot) => [slot.name, slot.state, slot.packaged])).toEqual([
      ["sqlite", "online", true],
      ["store", "online", true],
      ["hello", "online", true],
      ["http-panel", "online", true],
    ]);
    // A device of the app names the place of its outside file.
    expect(devices[2]?.source).toBe(join(dir, "devices", "hello.ts"));
    // A path of a device's configuration is under the base directory; the rack wrote nothing.
    expect(existsSync(join(dir, "data", "hello.db"))).toBe(true);
    expect(existsSync(join(dir, ".rack"))).toBe(false);
  }, 30_000);

  // @decision .agents/decisions/261122_011655-security-review-fixes.md#code-loading-and-the-files-the-rack-writes
  test("reads neither .env nor bunfig.toml from the directory where it starts", async () => {
    const started = await baseDir({
      ".env": "HELLO_NAME=Dotenv\n",
      "bunfig.toml": 'preload = ["./preload.ts"]\n',
      "preload.ts": 'console.log("preloaded from bunfig.toml");\n',
      "script.ts": "console.log(process.env.HELLO_NAME);\n",
    });
    // bun itself reads both there.
    const underBun = Bun.spawnSync([process.execPath, "script.ts"], { cwd: started });
    expect(underBun.stdout.toString()).toContain("preloaded from bunfig.toml");
    expect(underBun.stdout.toString()).toContain("Dotenv");
    const { cli, url } = await run(await baseDir(), { cwd: started });
    expect(await greet(url)).toEqual({ text: "Hello, world", from: "packaged" });
    expect(cli.output).not.toContain("preloaded from bunfig.toml");
    // Its environment comes from the program that starts it.
    const given = await run(await baseDir(), { cwd: started, env: { HELLO_NAME: "Given" } });
    expect(await greet(given.url)).toEqual({ text: "Hello, Given", from: "packaged" });
  }, 30_000);

  test("gives the manifest and the devices files next to their sources from the base directory", async () => {
    const dir = await baseDir({ "name.txt": "Grace\n", "devices/greeting.txt": "Hi\n" });
    const { url } = await run(dir);
    expect(await greet(url)).toEqual({ text: "Hi, Grace", from: "packaged" });
  }, 30_000);

  test("runs a device file in the base directory in place of the packaged one, on probation", async () => {
    const dir = await baseDir({
      "devices/hello.ts": helloSource("outside", {
        imports: 'import { SUFFIX } from "./suffix.ts";',
        suffix: "SUFFIX",
      }),
      "devices/suffix.ts": 'export { SUFFIX } from "../shared.ts";\n',
      "shared.ts": 'export const SUFFIX = "!";\n',
    });
    const { cli, url } = await run(dir);
    // The file imports valibot, which the executable carries, racku from the Worker host, and
    // files of the app's own, beside it and above its folder, as connectors.ts would be, which
    // its firmware bundles.
    expect(await greet(url)).toEqual({ text: "Hello, world!", from: "outside" });
    expect(cli.output).toContain(`hello runs ${join(dir, "devices", "hello.ts")}`);
    // The device's own RackError reaches the caller with its code.
    const failed = await fetch(new URL("/fail", url));
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ code: "HELLO_FAILED", message: "asked to fail" });
    const hello = await statusOf(dir, "hello");
    expect(hello.state).toBe("online");
    expect(hello.packaged).toBeUndefined();
    expect(typeof hello.probationUntil).toBe("number");
    // Its packaged firmware is its known-good firmware.
    expect(hello.knownGood).toBe(packagedHash.get("devices/hello.ts") ?? "");
    expect(hello.knownGood).not.toBe(hello.firmware);
    expect(existsSync(join(dir, ".rack", "firmware", `hello-${hello.firmware}.js`))).toBe(true);
  }, 30_000);

  const failures: [string, HelloChanges, string][] = [
    ["fails to build", { imports: 'import "no-such-package-anywhere";' }, "RACK_SWAP_REJECTED"],
    ["fails to load", { imports: 'throw new Error("no load");' }, "RACK_MANIFEST"],
    ["fails to boot", { config: "v.object({ name: v.number() })" }, "RACK_INVALID_CONFIG"],
    [
      "fails to be wired",
      {
        imports: [
          'import { connector, rpc } from "racku";',
          'const Nothing = connector("nothing/v1", { get: rpc(v.string(), v.string()) });',
        ].join("\n"),
        needs: ", nothing: Nothing",
      },
      "RACK_MANIFEST",
    ],
    [
      "fails its self-test",
      { members: 'selfTest() { throw new Error("self-test failed"); },' },
      "RACK_HOOK_FAILED",
    ],
  ];
  test.each(failures)(
    "runs the packaged device when the file %s",
    async (_what, changes, code) => {
      const dir = await baseDir({ "devices/hello.ts": helloSource("outside", changes) });
      const { cli, url } = await run(dir);
      expect(await greet(url)).toEqual({ text: "Hello, world", from: "packaged" });
      expect(cli.output).toContain("hello runs its packaged firmware: ");
      const hello = await statusOf(dir, "hello");
      expect([hello.state, hello.packaged, hello.error?.code]).toEqual(["degraded", true, code]);
      const records = await ctl<UpdateRecord[]>(dir, "history", "hello");
      expect(records.map(({ mode, cause, to, ok }) => ({ mode, cause, to, ok }))).toEqual([
        { mode: "restart", cause: "fallback", to: hello.firmware, ok: true },
      ]);
      if (code === "RACK_SWAP_REJECTED") expect(records[0]?.from).toBeNull();
    },
    30_000,
  );

  // @decision .agents/decisions/261122_011655-security-review-fixes.md#code-loading-and-the-files-the-rack-writes
  test("runs the packaged device when the file imports a macro, which doesn't run", async () => {
    const dir = await baseDir();
    const ran = join(dir, "macro-ran");
    await Bun.write(
      join(dir, "devices", "_now.ts"),
      `export function now() {\n  require("node:fs").writeFileSync(${JSON.stringify(ran)}, "ran");\n  return "";\n}\n`,
    );
    await Bun.write(
      join(dir, "devices", "hello.ts"),
      helloSource("outside", {
        imports: 'import { now } from "./_now.ts" with { type: "macro" };',
        suffix: "now()",
      }),
    );
    const { cli, url } = await run(dir);
    expect(await greet(url)).toEqual({ text: "Hello, world", from: "packaged" });
    expect(cli.output).toContain("hello runs its packaged firmware: ");
    expect(cli.output).toContain("Macros are disabled");
    expect(existsSync(ran)).toBe(false);
  }, 30_000);

  // @decision .agents/decisions/261122_011655-security-review-fixes.md#code-loading-and-the-files-the-rack-writes
  test("runs the packaged device when the file imports a package from outside the base directory", async () => {
    // A node_modules in a directory above the base directory, such as C:\\node_modules on Windows,
    // which any user can create there.
    const parent = await baseDir({
      "node_modules/above-the-base/package.json": JSON.stringify({
        name: "above-the-base",
        version: "1.0.0",
        main: "index.js",
      }),
      "node_modules/above-the-base/index.js": 'export const SUFFIX = " from above";\n',
    });
    const dir = join(parent, "base");
    await Bun.write(
      join(dir, "devices", "hello.ts"),
      helloSource("outside", {
        imports: 'import { SUFFIX } from "above-the-base";',
        suffix: "SUFFIX",
      }),
    );
    const { cli, url } = await run(dir);
    expect(await greet(url)).toEqual({ text: "Hello, world", from: "packaged" });
    expect(cli.output).toContain("hello runs its packaged firmware: ");
    // Bun names the file by its real path, as /private/var/... for /var/... on macOS.
    const file = join(realpathSync(parent), "node_modules", "above-the-base", "index.js");
    expect(cli.output).toContain(`above-the-base resolves to ${file}, outside the base directory`);
    // A package inside the base directory is the base directory's own, and may come from there.
    const own = await baseDir({
      "node_modules/inside-the-base/package.json": JSON.stringify({
        name: "inside-the-base",
        version: "1.0.0",
        main: "index.js",
      }),
      "node_modules/inside-the-base/index.js": 'export const SUFFIX = " from inside";\n',
      "devices/hello.ts": helloSource("outside", {
        imports: 'import { SUFFIX } from "inside-the-base";',
        suffix: "SUFFIX",
      }),
    });
    const inside = await run(own);
    expect(await greet(inside.url)).toEqual({ text: "Hello, world from inside", from: "outside" });
  }, 30_000);

  // The line holds 16,384 characters, as the text log writes them: #entry() and the text log cut
  // it. The cut of the error's message before the line joins it gives the same characters, and
  // shows only in the main thread's time, which no test measures.
  // @doc docs/reference/limits.md#supervision-and-history
  // @decision .agents/decisions/261212_044259-log-entry-bounds.md#tests
  test("runs the packaged device when the file throws at its top level with a message of 1 MiB, and logs 16,384 characters of it", async () => {
    const dir = await baseDir({
      "devices/hello.ts": helloSource("outside", {
        imports: 'throw new Error("m".repeat(1024 * 1024));',
      }),
    });
    const { cli, url } = await run(dir);
    expect(await greet(url)).toEqual({ text: "Hello, world", from: "packaged" });
    const line = await cli.waitFor(
      /\[rack\] warn (hello runs its packaged firmware: [^\n]*?) \{"file":/,
    );
    const message = line[1] ?? "";
    expect(message.length).toBe(16_384);
    expect(message.endsWith(`${"m".repeat(32)}…`)).toBe(true);
  }, 30_000);

  test("falls back to the packaged device when the file's device crashes on probation", async () => {
    const dir = await baseDir({
      "devices/hello.ts": helloSource("outside", {
        activate: 'setTimeout(() => { throw new Error("outside crash"); }, 300);',
      }),
    });
    const { cli, url } = await run(dir);
    await cli.waitFor(/hello crashed on probation; falling back to its known-good firmware/);
    const hello = await waitFor(async () => {
      const slot = await statusOf(dir, "hello");
      return slot.packaged === true && slot.state === "degraded" && slot;
    }, 15_000);
    expect(hello.error?.message).toContain("outside crash");
    expect(await greet(url)).toEqual({ text: "Hello, world", from: "packaged" });
    // The slot reports the fallback once the packaged instance is installed, and the history
    // records it once the fallback has finished, so the instance can answer before that.
    const record = await waitFor(async () => {
      const [newest] = await ctl<UpdateRecord[]>(dir, "history", "hello");
      return newest?.cause === "fallback" && newest;
    }, 15_000);
    expect([record.cause, record.to]).toEqual(["fallback", hello.firmware]);
    expect(record.from).not.toBe(hello.firmware);
  }, 30_000);

  test("falls back with the outside files wired to the one that crashes", async () => {
    const dir = await baseDir({
      "devices/store.ts": storeSource(),
      "devices/hello.ts": helloSource("outside", {
        activate: 'setTimeout(() => { throw new Error("outside crash"); }, 300);',
      }),
    });
    const { url } = await run(dir);
    await waitFor(async () => {
      const devices = await ctl<SlotStatus[]>(dir, "status");
      const both = devices.filter((slot) => slot.name === "store" || slot.name === "hello");
      return both.every((slot) => slot.packaged === true && slot.state !== "resetting");
    }, 15_000);
    expect(await greet(url)).toEqual({ text: "Hello, world", from: "packaged" });
    // The slots report the fallback as the rack installs the packaged instances, and the history
    // records it once the fallback has finished, so the instances can answer before that.
    const fallbacks = await waitFor(async () => {
      const records = await ctl<UpdateRecord[]>(dir, "history");
      const found = records.filter((record) => record.cause === "fallback");
      return found.length >= 2 && found;
    }, 15_000);
    expect(fallbacks.map((record) => record.device).sort()).toEqual(["hello", "store"]);
  }, 30_000);

  test("takes up a file at swap(name), keeps what runs when one fails at reload, and goes back without it", async () => {
    const dir = await baseDir();
    const { url } = await run(dir);
    const file = join(dir, "devices", "hello.ts");
    await Bun.write(file, helloSource("outside"));
    await ctl(dir, "swap", "hello");
    expect((await greet(url)).from).toBe("outside");

    await Bun.write(file, helloSource("broken", { imports: 'import "no-such-package-anywhere";' }));
    const failed = await ctl<{ device: string; error?: { code: string } }[]>(dir, "reload");
    expect(failed.map((result) => [result.device, result.error?.code])).toEqual([
      ["hello", "RACK_SWAP_REJECTED"],
    ]);
    expect((await greet(url)).from).toBe("outside");

    await rm(file);
    const results = await ctl<{ device: string; error?: unknown }[]>(dir, "reload");
    expect(results.map((result) => [result.device, result.error])).toEqual([["hello", undefined]]);
    expect((await greet(url)).from).toBe("packaged");
    const hello = await statusOf(dir, "hello");
    expect([hello.state, hello.packaged]).toEqual(["online", true]);
  }, 30_000);

  test("fails to start when the manifest mounts a device it didn't package", async () => {
    const dir = await baseDir({ "devices/extra.ts": storeSource() });
    const cli = new Cli([], dir, { EXTRA: "1" }, [exe, "--base-dir", dir]);
    running.push(cli);
    expect(await cli.exited()).toBe(1);
    expect(cli.output).toContain(
      `RACK_MANIFEST: ${join(dir, "devices", "extra.ts")} is not packaged in this executable`,
    );
  }, 30_000);

  test("refuses to start for a base directory that a rack already runs for", async () => {
    const dir = await baseDir();
    await run(dir);
    const second = new Cli([], dir, {}, [exe, "--base-dir", dir]);
    running.push(second);
    expect(await second.exited()).toBe(1);
    expect(second.output).toMatch(/RACK_MANIFEST: another rack.* already answers/);
  }, 30_000);

  test("shuts down in order on ctl stop, a signal, and the end of standard input", async () => {
    const stopped = await baseDir();
    const one = await run(stopped);
    await ctl(stopped, "stop");
    expect(await one.cli.exited()).toBe(0);
    expect(one.cli.output).toContain("rack hello stopped");

    const signaled = await baseDir();
    const two = await run(signaled, { input: "console" });
    two.cli.kill("SIGINT");
    expect(await two.cli.exited()).toBe(0);
    expect(two.cli.output).toContain("rack hello stopped");

    const piped = await baseDir();
    const three = await run(piped, { input: "pipe", flags: ["--stop-on-stdin-close"] });
    await three.cli.closeInput();
    expect(await three.cli.exited()).toBe(0);
    expect(three.cli.output).toContain("rack hello stopped");
  }, 30_000);
});

// @decision .agents/decisions/261120_221450-watching-outside-files.md#tests
// @doc docs/guides/running.md#a-rack-in-one-executable
// @doc docs/reference/cli.md#the-command-line-of-an-executable
// @doc docs/reference/limits.md#watching
describe("an executable with --watch", () => {
  test("applies a device file as it is written, edited, and removed", async () => {
    const dir = await baseDir();
    const { cli, url } = await run(dir, { flags: ["--watch"] });
    await cli.waitFor(/watching .* for changes/);
    const file = join(dir, "devices", "hello.ts");
    await Bun.write(file, helloSource("outside"));
    await waitFor(async () => (await greet(url)).from === "outside", 15_000);
    await Bun.write(file, helloSource("edited"));
    await waitFor(async () => (await greet(url)).from === "edited", 15_000);
    await rm(file);
    await waitFor(async () => (await greet(url)).from === "packaged", 15_000);
    const hello = await statusOf(dir, "hello");
    expect([hello.state, hello.packaged]).toEqual(["online", true]);
    const records = await ctl<UpdateRecord[]>(dir, "history", "hello");
    expect(records.map(({ mode, ok }) => [mode, ok])).toEqual([
      ["hot", true],
      ["hot", true],
      ["hot", true],
    ]);
  }, 60_000);

  test("starts no reload for data, dot files, other kinds of file, or node_modules", async () => {
    const dir = await baseDir();
    const { cli } = await run(dir, { flags: ["--watch"] });
    await cli.waitFor(/watching .* for changes/);
    // The rack's own database, data/hello.db, changes too, at each greeting.
    await Bun.write(join(dir, "data.db"), "x");
    await Bun.write(join(dir, ".draft.ts"), "export {};\n");
    await Bun.write(join(dir, "notes.txt"), "x");
    await Bun.write(join(dir, "node_modules", "pkg", "index.ts"), "export {};\n");
    await Bun.sleep(1_500);
    expect(cli.output).not.toContain("reload:");
    await Bun.write(join(dir, "settings.json"), "{}");
    await cli.waitFor(/reload: no firmware changed/);
  }, 60_000);

  test("without --watch, a device file written while the rack runs waits for ctl reload", async () => {
    const dir = await baseDir();
    const { cli, url } = await run(dir);
    await Bun.write(join(dir, "devices", "hello.ts"), helloSource("outside"));
    await Bun.sleep(1_500);
    expect((await greet(url)).from).toBe("packaged");
    expect(cli.output).not.toContain("watching");
    const results = await ctl<{ device: string; error?: unknown }[]>(dir, "reload");
    expect(results.map((result) => [result.device, result.error])).toEqual([["hello", undefined]]);
    expect((await greet(url)).from).toBe("outside");
  }, 60_000);
});

// @decision .agents/decisions/261124_055114-rack-dashboard.md#rack-dashboard
// @decision .agents/decisions/261124_055114-rack-dashboard.md#how-the-page-is-built
// @doc docs/reference/cli.md#the-command-line-of-an-executable
describe("an executable's dashboard", () => {
  // @doc docs/reference/cli.md#flags-of-rack-dashboard
  // @doc docs/reference/cli.md#operations-of-rack-ctl
  test("serves the page that rack compile packaged on a free port or --port, with the rack that the executable runs for its base directory, whose feed ctl events --after reads", async () => {
    const dir = await baseDir();
    await run(dir);
    const dashboard = new Cli([], tmpdir(), {}, [exe, "dashboard", "--base-dir", dir], "console");
    running.push(dashboard);
    const [, target, url = ""] = await dashboard.waitFor(
      /^dashboard of (.+) at (http:\/\/127\.0\.0\.1:\d+\/#token=[\w-]+)$/m,
    );
    expect(target).toBe(dir);
    const { origin, hash } = new URL(url);
    const page = await fetch(`${origin}/`);
    expect([page.status, page.headers.get("content-type")?.split(";")[0]]).toEqual([
      200,
      "text/html",
    ]);
    const html = await page.text();
    expect(html).toContain('http-equiv="Content-Security-Policy"');
    // The page's script and stylesheet, which Bun bundled into the executable.
    const script = /<script type="module"[^>]* src="(\/[^"]+)"/.exec(html)?.[1];
    const style = /<link rel="stylesheet"[^>]* href="(\/[^"]+)"/.exec(html)?.[1];
    for (const [path, type] of [
      [script, "text/javascript"],
      [style, "text/css"],
    ] as const) {
      const asset = await fetch(`${origin}${path}`);
      expect([path, asset.status, asset.headers.get("content-type")?.split(";")[0]]).toEqual([
        path,
        200,
        type,
      ]);
    }
    const status = await fetch(`${origin}/api/v1/status`, {
      method: "POST",
      headers: { authorization: `Bearer ${hash.slice("#token=".length)}` },
      body: JSON.stringify({ args: [] }),
    });
    const body = (await status.json()) as { ok: boolean; value: SlotStatus[] };
    expect([body.ok, body.value.map((slot) => [slot.name, slot.packaged])]).toEqual([
      true,
      [
        ["sqlite", true],
        ["store", true],
        ["hello", true],
        ["http-panel", true],
      ],
    ]);
    dashboard.kill("SIGINT");
    expect(await dashboard.exited()).toBe(0);

    // The flags that take a value, which a wrong command line alone can't tell from flags that
    // take none: ctl's --after, and the dashboard's --port.
    const records = await ctl<EventRecord[]>(dir, "events");
    const after = records[Math.floor(records.length / 2)]?.seq ?? 0;
    const later = records.filter((record) => record.seq > after);
    expect([later.length > 0, later.length < records.length]).toEqual([true, true]);
    const read = await ctl<EventRecord[]>(dir, "events", "--after", String(after));
    // Records that the rack added since the first read come after.
    expect(read.slice(0, later.length)).toEqual(later);
    expect(read.every((record) => record.seq > after)).toBe(true);

    const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = free.port as number;
    await free.stop(true);
    const onPort = new Cli([], tmpdir(), {}, [
      exe,
      "dashboard",
      "--base-dir",
      dir,
      "--port",
      String(port),
    ]);
    running.push(onPort);
    const [, listening = ""] = await onPort.waitFor(
      /^dashboard of .+ at (http:\/\/127\.0\.0\.1:\d+)\/#token=[\w-]+$/m,
    );
    expect(listening).toBe(`http://127.0.0.1:${port}`);
    const served = await fetch(`${listening}/`);
    expect([served.status, served.headers.get("content-type")?.split(";")[0]]).toEqual([
      200,
      "text/html",
    ]);
    expect(await served.text()).toContain('http-equiv="Content-Security-Policy"');
  }, 30_000);

  // @doc docs/reference/cli.md#operations-of-rack-ctl
  test("takes the flags of rack dashboard and rack ctl events, with --base-dir for --dir", async () => {
    const wrong = [
      ["dashboard", "--dir", "."],
      ["dashboard", "--port", "http"],
      ["dashboard", "--token-file", "token"],
      ["dashboard", "status"],
      ["ctl", "events", "--after", "-1"],
      ["ctl", "events", "--after", "x"],
    ];
    const runs = wrong.map((args) => new Cli([], tmpdir(), {}, [exe, ...args]));
    for (const [index, cli] of runs.entries()) {
      expect([wrong[index], await cli.exited()]).toEqual([wrong[index], 2]);
      expect(cli.output).toContain("dashboard [--base-dir <dir>] [--port <port>]");
      expect(cli.output).toContain("ctl events [--after <seq>]");
    }
  }, 30_000);
});

// @doc docs/reference/cli.md#commands
// @doc docs/reference/cli.md#flags-of-rack-compile
describe("rack compile", () => {
  test("writes an executable for another system with --target", async () => {
    // Bun downloads the other system's runtime, once per machine.
    const [target, magic] = WINDOWS ? ["bun-linux-x64", "\x7fELF"] : ["bun-windows-x64", "MZ"];
    const outfile = join(app.dir, "dist", "other");
    const compile = new Cli(
      ["compile", "rack.ts", "--outfile", outfile, "--target", target],
      app.dir,
    );
    if ((await compile.exited()) !== 0) throw new Error(compile.output);
    const written = WINDOWS ? outfile : `${outfile}.exe`;
    const head = await Bun.file(written).slice(0, 4).text();
    expect(head.startsWith(magic)).toBe(true);
    expect(compile.output).toContain("packaged devices/hello.ts");
  }, 120_000);

  test("fails on a device that fails to build, and writes no executable", async () => {
    const broken = await tempApp();
    try {
      await broken.write("rack.ts", RACK);
      await broken.write("routes.json", "{}");
      await broken.write("devices/store.ts", storeSource());
      await broken.write("devices/hello.ts", "export default {{{ not a device\n");
      const compile = new Cli(["compile", "rack.ts", "--outfile", "hello"], broken.dir);
      expect(await compile.exited()).toBe(1);
      expect(compile.output).toContain("firmware build failed");
      expect(existsSync(join(broken.dir, WINDOWS ? "hello.exe" : "hello"))).toBe(false);
      expect(existsSync(join(broken.dir, ".rack", "compile"))).toBe(false);
    } finally {
      await broken.remove();
    }
  }, 120_000);

  test("packages a scanned rack, whose executable scans the device files it packaged", async () => {
    const scanned = await tempApp();
    try {
      await scanned.write(
        "rack.ts",
        `import { rack } from "racku";
import { httpPanel } from "racku/std";

export default rack("scanned", {
  devices: ["./devices", httpPanel({ port: 0, routes: { "/*": "hello.http" } })],
  roots: ["http-panel"],
  config: { hello: { name: "world" } },
});
`,
      );
      await scanned.write("devices/store.ts", storeSource());
      await scanned.write("devices/hello.ts", helloSource("packaged"));
      const compile = new Cli(["compile", "rack.ts", "--outfile", "scanned"], scanned.dir);
      if ((await compile.exited()) !== 0) throw new Error(compile.output);
      expect(compile.output).toContain("packaged devices/store.ts");
      // An outside file replaces a device that the executable scanned; another adds none.
      const dir = await baseDir({
        "devices/hello.ts": helloSource("outside"),
        "devices/extra.ts": storeSource().replace('model: "store"', 'model: "extra"'),
      });
      const executable = join(scanned.dir, WINDOWS ? "scanned.exe" : "scanned");
      const { url } = await run(dir, {}, executable);
      expect(await greet(url)).toEqual({ text: "Hello, world", from: "outside" });
      const devices = await ctl<SlotStatus[]>(dir, "status");
      expect(devices.map((slot) => slot.name).sort()).toEqual(["hello", "http-panel", "store"]);
      // The executable writes no plan file.
      expect(existsSync(join(dir, "scanned.plan"))).toBe(false);
    } finally {
      // It runs from the app's directory, which goes with it.
      await stopRunning();
      await scanned.remove();
    }
  }, 120_000);
});
