/**
 * Tests for a rack in one executable: `rack compile` packages a small app, whose executable runs
 * its packaged devices, runs devices from files in its base directory instead, and falls back to
 * the packaged devices when those files fail; and a second app, whose executable runs its
 * `chassis` devices in child processes that it starts as itself.
 *
 * @decision .agents/decisions/261120_011627-single-executables.md#tests
 * @decision .agents/decisions/261120_221450-watching-outside-files.md#tests
 * @decision .agents/decisions/261210_082430-chassis-form.md#tests
 * @decision .agents/decisions/261210_142909-chassis-processes.md#tests
 * @decision .agents/decisions/261211_025602-chassis-details.md#tests
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventRecord, SlotStatus, UpdateRecord } from "racku";
import {
  Cli,
  FIXTURES,
  ROOT,
  removeDir,
  type TempApp,
  tempApp,
  useControlDir,
  WINDOWS,
  waitFor,
} from "./fixtures/app.ts";
import {
  END_OWNED_MS,
  endOwned,
  LEAVING,
  LINUX,
  MACOS,
  type Owned,
  own,
  processStates,
  STAYING,
  type Started,
  type Way,
  waitUntil,
} from "./fixtures/processes.ts";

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
  await Promise.all(bases.splice(0).map(removeDir));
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

/** The ways in which an outside copy of `hello` fails while the rack starts, with their codes. */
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

  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261223_192543-log-budget.md#the-option
  test("takes --log-limit, as rack start does", async () => {
    const chatty = 'selfTest(ctx) { for (let i = 0; i < 1_600; i++) ctx.log.info("line " + i); },';
    const dir = await baseDir({ "devices/hello.ts": helloSource("outside", { members: chatty }) });
    const { cli } = await run(dir, { flags: ["--log-limit", "1500"] });
    const lines = cli.output.split("\n").filter((line) => line.startsWith("[hello] info line "));
    expect(lines).toHaveLength(1_500);
    const wrong = new Cli([], dir, {}, [exe, "--base-dir", dir, "--log-limit", "999"]);
    expect(await wrong.exited()).toBe(2);
    expect(wrong.output).toContain("[--log-limit <entries>]");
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

/**
 * The manifest of the chassis app: `store`, `hello`, `probe`, and the HTTP panel run chassis, and
 * `sled`, a second probe, sled. With `SET_BE_BUN`, it puts `BUN_BE_BUN`, which makes an executable
 * run as Bun, in the environment that the instances get. The probes take the test's Bun and
 * `idle.ts` from the environment.
 */
const CHASSIS_RACK = `import { rack, slot } from "racku";
import { httpPanel } from "racku/std";

if (process.env.SET_BE_BUN !== undefined) process.env.BUN_BE_BUN = "1";
const probe = { bun: process.env.TEST_BUN ?? "", idle: process.env.TEST_IDLE ?? "" };

export default rack("chassis", {
  slots: {
    1: slot("./devices/store.ts", { form: "chassis" }),
    2: slot("./devices/hello.ts", { config: { name: "world" }, form: "chassis" }),
    3: slot("./devices/probe.ts", { name: "probe", config: probe, form: "chassis" }),
    4: slot("./devices/probe.ts", { name: "sled", config: probe }),
    5: httpPanel(
      { port: 0, routes: { "/probe/*": "probe.http", "/sled/*": "sled.http", "/*": "hello.http" } },
      { form: "chassis" },
    ),
  },
});
`;

/**
 * The device of the chassis app's probes, which answers under `/<name>/`:
 * - `env`: its process's id, and what its environment holds of Bun's options, of the `.env`, and of
 *   `BUN_BE_BUN`; with `?grandchild`, also what a Bun process that it starts with `Bun.spawn`
 *   without `env` sees of Bun's options and of the channel's token;
 * - `self`: what the file at `process.execPath`, which is the executable, did when the device ran
 *   it without `env`, with `ctl status` for its rack;
 * - `start`: the processes that it started in each way of `test/fixtures/processes.ts` that
 *   `STAYING` and `LEAVING` name, each Bun process with the test's Bun and `idle.ts`;
 * - `crash`: it crashes, with an uncaught error;
 * - anything else: its process's id, and `process.execPath`.
 */
function probeSource(): string {
  return `import { device } from "racku";
import { Http, httpHandler } from "racku/std";
import * as v from "valibot";
import { LEAVING, STAYING, startIn } from ${JSON.stringify(join(FIXTURES, "processes.ts"))};

const NAMES = ["BUN_OPTIONS", "BUN_INSPECT_PRELOAD", "FROM_ENV_FILE", "LATER", "BUN_BE_BUN"];
const SEEN = "process.stdout.write(JSON.stringify({ BUN_OPTIONS: process.env.BUN_OPTIONS ?? null, BUN_INSPECT_PRELOAD: process.env.BUN_INSPECT_PRELOAD ?? null, token: process.env.RACKU_CHASSIS_TOKEN !== undefined }))";

/** Runs a command to its end without env, as device code that passes none does. */
async function withoutEnv(command: string[]) {
  const run = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    run.exited,
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

export default device({
  model: "probe",
  provides: { http: Http },
  config: v.object({ bun: v.string(), idle: v.string() }),
  powerOn(ctx) {
    const { bun, idle } = ctx.config;
    return {
      http: httpHandler(async (request) => {
        const url = new URL(request.url);
        const what = url.pathname.split("/")[2];
        if (what === "env") {
          const env = Object.fromEntries(NAMES.map((name) => [name, process.env[name] ?? null]));
          const grandchild = url.searchParams.has("grandchild")
            ? JSON.parse((await withoutEnv([bun, "-e", SEEN])).stdout)
            : null;
          return Response.json({ pid: process.pid, env, grandchild });
        }
        if (what === "self") {
          const ran = await withoutEnv([process.execPath, "ctl", "status", "--base-dir", ctx.baseDir]);
          return Response.json({ execPath: process.execPath, ...ran });
        }
        if (what === "start") {
          const ways = [...STAYING, ...LEAVING];
          const started = await Promise.all(ways.map((way) => startIn(way, { program: [bun, idle] })));
          return Response.json({ pid: process.pid, started });
        }
        if (what === "crash") {
          setTimeout(() => {
            throw new Error("asked to crash");
          });
          return new Response("crashing");
        }
        return Response.json({ pid: process.pid, execPath: process.execPath });
      }),
    };
  },
});
`;
}

/**
 * Whether two paths name one file, by its device and its number there: on Windows, the temporary
 * directory's path can hold a short name, such as `RUNNER~1`, where `process.execPath` gives the
 * long one, which `realpathSync()` doesn't give.
 */
function sameFile(a: string, b: string): boolean {
  const [x, y] = [statSync(a, { bigint: true }), statSync(b, { bigint: true })];
  return x.ino !== 0n && x.dev === y.dev && x.ino === y.ino;
}

/**
 * Stops the rack that an executable runs for `dir` in order, and waits for its exit: its bridges
 * wait for their children, whose working directory is the base directory's, so that the test's end
 * can remove it on Windows.
 */
async function stopInOrder(dir: string, cli: Cli): Promise<void> {
  await ctl(dir, "stop");
  expect(await cli.exited()).toBe(0);
}

/** What the probe at `/<name>/env` answers. */
interface ProbeEnv {
  pid: number;
  env: Record<string, string | null>;
  grandchild: {
    BUN_OPTIONS: string | null;
    BUN_INSPECT_PRELOAD: string | null;
    token: boolean;
  } | null;
}

/** What a probe answers at `path`, under the panel at `url`. */
async function probe<T>(url: string, path: string): Promise<T> {
  const response = await fetch(new URL(path, url));
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return (await response.json()) as T;
}

/** The processes that the running test started, which it ends at its end if they still run. */
const owned: Owned = new Map();

/**
 * The processes of `started` whose ways are among `ways`, the program of a shell included, each
 * with what it is, so that a failure names it.
 */
function idsOf(started: readonly Started[], ways: readonly Way[]): [string, number][] {
  return started
    .filter((one) => ways.includes(one.way))
    .flatMap((one): [string, number][] =>
      one.program === undefined
        ? [[one.way, one.pid]]
        : [
            [one.way, one.pid],
            [`${one.way}'s program`, one.program.pid],
          ],
    );
}

/** Whether each process runs, as `<what> runs` or `<what> ended`. */
function told(seen: readonly [string, number][]): string[] {
  const states = processStates(seen.map(([, pid]) => pid));
  return seen.map(([what, pid]) => `${what} ${states.get(pid) === "running" ? "runs" : "ended"}`);
}

/** What `rack compile` printed of each device file that it packaged: its path and its hash. */
function packagedLines(output: string): string[] {
  return output.match(/^packaged .+ \S+$/gm) ?? [];
}

/** The builds that an executable holds, as `rack compile` writes them, in its bytes as text. */
function buildsIn(text: string): string[] {
  return [...new Set(text.match(/racku@[^/\s"]+\/protocol@\d+\/compile@[0-9a-f-]{36}/g) ?? [])];
}

/** The build that `rack compile` wrote into the executable at `file`, which holds only that one. */
async function buildOf(file: string): Promise<string> {
  const builds = buildsIn(Buffer.from(await Bun.file(file).arrayBuffer()).toString("latin1"));
  expect(builds.length).toBe(1);
  return builds[0] as string;
}

/**
 * A copy of the executable at `file`, at `to`, whose build, which `rack compile` wrote into it, is
 * another, as a new compile of the same app gives; the builds before and after.
 */
async function withAnotherBuild(file: string, to: string): Promise<{ from: string; to: string }> {
  const bytes = Buffer.from(await Bun.file(file).arrayBuffer());
  const text = bytes.toString("latin1");
  const builds = buildsIn(text);
  expect(builds.length).toBe(1);
  const from = builds[0] as string;
  const other = `${from.slice(0, -36)}${crypto.randomUUID()}`;
  for (let at = text.indexOf(from); at !== -1; at = text.indexOf(from, at + 1)) {
    bytes.write(other, at, "latin1");
  }
  await Bun.write(to, bytes);
  await chmod(to, 0o755);
  return { from, to: other };
}

// @doc docs/guides/running.md#a-rack-in-one-executable
// @doc docs/reference/cli.md#the-command-line-of-an-executable
// @doc docs/reference/limits.md#executables
// @decision .agents/decisions/261210_082430-chassis-form.md#executables-and-the-bench
// @decision .agents/decisions/261210_082430-chassis-form.md#tests
// @decision .agents/decisions/261210_142909-chassis-processes.md#how-an-executable-runs-as-a-host
// @decision .agents/decisions/261210_142909-chassis-processes.md#tests
// @decision .agents/decisions/261211_025602-chassis-details.md#tests
describe("a chassis device in an executable", () => {
  let chassisApp: TempApp;
  let chassisExe: string;
  /** What the compile of the chassis app printed of each device file that it packaged. */
  let chassisPackaged: string[];
  /** The environment of the chassis app's executable: the test's Bun and `idle.ts`. */
  const chassisEnv = { TEST_BUN: process.execPath, TEST_IDLE: join(FIXTURES, "idle.ts") };

  beforeAll(async () => {
    chassisApp = await tempApp();
    await chassisApp.write("rack.ts", CHASSIS_RACK);
    await chassisApp.write("devices/store.ts", storeSource());
    await chassisApp.write("devices/hello.ts", helloSource("packaged"));
    await chassisApp.write("devices/probe.ts", probeSource());
    const compile = new Cli(["compile", "rack.ts", "--outfile", "chassis"], chassisApp.dir);
    if ((await compile.exited()) !== 0) throw new Error(compile.output);
    await compile.ended;
    chassisPackaged = packagedLines(compile.output);
    chassisExe = join(chassisApp.dir, WINDOWS ? "chassis.exe" : "chassis");
  }, 120_000);

  afterEach(async () => {
    await stopRunning();
    endOwned(owned);
  }, END_OWNED_MS + 10_000);

  afterAll(async () => {
    await chassisApp?.remove();
  });

  // @doc docs/reference/reports.md#status
  // @doc docs/reference/reports.md#the-log
  test("runs each chassis device in a child process that it starts as itself, from its packaged firmware or its outside file, at its start, at a swap, and at a reload that takes it back to its packaged firmware, and ends each as it stops", async () => {
    const dir = await baseDir({ "devices/hello.ts": helloSource("outside") });
    const { cli, url } = await run(dir, { env: chassisEnv }, chassisExe);
    expect(await greet(url)).toEqual({ text: "Hello, world", from: "outside" });
    const devices = await ctl<SlotStatus[]>(dir, "status");
    expect(devices.map((slot) => [slot.name, slot.state, slot.form, slot.packaged])).toEqual([
      ["store", "online", "chassis", true],
      ["hello", "online", "chassis", undefined],
      ["probe", "online", "chassis", true],
      ["sled", "online", undefined, true],
      ["http-panel", "online", "chassis", true],
    ]);
    const children = devices.flatMap((slot) => (slot.pid === undefined ? [] : [slot.pid]));
    expect(new Set(children).size).toBe(4);
    expect(children).not.toContain(cli.process.pid);
    expect(devices[3]?.pid).toBeUndefined();
    // The probe answers from its child, which is the executable's file, as is the sled probe's
    // process, the executable's own.
    const answer = await probe<{ pid: number; execPath: string }>(url, "/probe/pid");
    expect(answer.pid).toBe(devices[2]?.pid as number);
    expect([answer.execPath, sameFile(answer.execPath, chassisExe)]).toEqual([
      answer.execPath,
      true,
    ]);
    const rackOwn = await probe<{ pid: number; execPath: string }>(url, "/sled/pid");
    expect(rackOwn.pid).toBe(cli.process.pid);
    // Each child runs the host, with its argument alone; Windows gives another process's command
    // line only through a query of PowerShell, which the tests of rack start need, not this one.
    for (const pid of children) {
      if (LINUX) {
        const line = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").slice(0, -1);
        expect([sameFile(line[0] ?? "", chassisExe), ...line.slice(1)]).toEqual([
          true,
          "--racku-chassis-host",
        ]);
      } else if (MACOS) {
        const line = Bun.spawnSync(["ps", "-o", "args=", "-p", String(pid)]).stdout.toString();
        const [program = "", ...args] = line.trim().split(" ");
        expect([sameFile(program, chassisExe), ...args]).toEqual([true, "--racku-chassis-host"]);
      }
      expect(cli.output).toContain(`info process ${pid} started {"pid":${pid}}`);
    }
    // A swap starts the outside file's new firmware in a new child, and ends the old one.
    await Bun.write(join(dir, "devices", "hello.ts"), helloSource("edited"));
    await ctl(dir, "swap", "hello");
    expect(await greet(url)).toEqual({ text: "Hello, world", from: "edited" });
    const swapped = await statusOf(dir, "hello");
    expect([swapped.form, children.includes(swapped.pid as number)]).toEqual(["chassis", false]);
    children.push(swapped.pid as number);
    // Without its outside file, a reload takes it back to its packaged firmware, in a new child.
    await rm(join(dir, "devices", "hello.ts"));
    await ctl(dir, "reload");
    expect(await greet(url)).toEqual({ text: "Hello, world", from: "packaged" });
    const back = await statusOf(dir, "hello");
    expect([back.form, back.packaged, children.includes(back.pid as number)]).toEqual([
      "chassis",
      true,
      false,
    ]);
    children.push(back.pid as number);
    await ctl(dir, "stop");
    expect(await cli.exited()).toBe(0);
    const ended = WINDOWS ? "its job object ends the rest" : "its process group was killed";
    for (const pid of children) {
      expect(cli.output).toContain(`info process ${pid} ended by SIGKILL; ${ended}`);
    }
    expect([...processStates(children).values()]).toEqual(children.map(() => "gone"));
  }, 60_000);

  // On a system whose core-dump handler holds a crash's exit back, as GitHub's Ubuntu runners do,
  // the device's event-loop watchdog bites first, and the fallback follows the bite.
  // @doc docs/guides/updates.md#fallback
  // @decision .agents/decisions/261210_142909-chassis-processes.md#crashes-whose-exit-comes-late
  test("falls back to the packaged firmware, in a new child, when an outside file's chassis device aborts in native code on probation", async () => {
    const dir = await baseDir({
      "devices/hello.ts": helloSource("outside", {
        activate: "setTimeout(() => process.abort(), 300);",
      }),
    });
    const { cli, url } = await run(dir, { env: chassisEnv }, chassisExe);
    const [, first = ""] = await cli.waitFor(
      new RegExp(
        `\\[${RegExp.escape(join(dir, "devices", "hello.ts"))}\\] info process (\\d+) started`,
      ),
    );
    await cli.waitFor(
      /hello crashed on probation; falling back to its known-good firmware/,
      30_000,
    );
    const hello = await waitFor(async () => {
      const slot = await statusOf(dir, "hello");
      return slot.packaged === true && slot.state === "degraded" && slot;
    }, 15_000);
    expect(hello.form).toBe("chassis");
    expect(hello.pid).toBeGreaterThan(0);
    expect(hello.pid).not.toBe(Number(first));
    expect(hello.error?.message).toMatch(
      new RegExp(
        `process ${first} (ended by SIGABRT|exited with code 134)|watchdog "event loop" was not fed`,
      ),
    );
    expect(await greet(url)).toEqual({ text: "Hello, world", from: "packaged" });
    const record = await waitFor(async () => {
      const [newest] = await ctl<UpdateRecord[]>(dir, "history", "hello");
      return newest?.cause === "fallback" && newest;
    }, 15_000);
    expect(record.to).toBe(hello.firmware);
    await stopInOrder(dir, cli);
  }, 60_000);

  // Everything that loads a device's code loads it in the device's form: a start whose wiring
  // doesn't fit reads the packaged firmware of each outside file in that file's form, which for a
  // chassis device is a child of its own, logged at debug with the file's path, before the
  // packaged firmware takes the outside file's place. The other failures need no such reading.
  // @decision .agents/decisions/261210_082430-chassis-form.md#declaring-the-form
  // @decision .agents/decisions/261120_011627-single-executables.md#falling-back
  test.each(failures.filter(([, , code]) => code !== "RACK_SWAP_REJECTED"))(
    "runs the packaged firmware of a chassis device in a child when its outside file %s, and reads it in a child where the wiring doesn't fit",
    async (what, changes, code) => {
      const dir = await baseDir({ "devices/hello.ts": helloSource("outside", changes) });
      const { cli, url } = await run(dir, { env: chassisEnv }, chassisExe);
      expect(await greet(url)).toEqual({ text: "Hello, world", from: "packaged" });
      expect(cli.output).toContain("hello runs its packaged firmware: ");
      const hello = await statusOf(dir, "hello");
      expect([hello.state, hello.packaged, hello.form, hello.error?.code]).toEqual([
        "degraded",
        true,
        "chassis",
        code,
      ]);
      expect(hello.pid).toBeGreaterThan(0);
      expect(hello.pid).not.toBe(cli.process.pid);
      const records = await ctl<UpdateRecord[]>(dir, "history", "hello");
      expect(records.map(({ mode, cause, to, ok }) => ({ mode, cause, to, ok }))).toEqual([
        { mode: "restart", cause: "fallback", to: hello.firmware, ok: true },
      ]);
      const file = RegExp.escape(join(dir, "devices", "hello.ts"));
      const readings = cli.output.match(
        new RegExp(`\\[${file}\\] debug process \\d+ started`, "g"),
      );
      expect([what, readings?.length ?? 0]).toEqual([what, what === "fails to be wired" ? 1 : 0]);
      await stopInOrder(dir, cli);
    },
    60_000,
  );

  // @doc docs/reference/cli.md#environment-variables
  test("a process that a chassis device starts from the executable's file without env, which the channel's token reaches, runs as the executable", async () => {
    const dir = await baseDir();
    const { cli, url } = await run(dir, { env: chassisEnv }, chassisExe);
    const self = await probe<{ execPath: string; code: number; stdout: string; stderr: string }>(
      url,
      "/probe/self",
    );
    expect([self.code, self.stderr]).toEqual([0, ""]);
    expect([self.execPath, sameFile(self.execPath, chassisExe)]).toEqual([self.execPath, true]);
    const listed = JSON.parse(self.stdout) as SlotStatus[];
    expect(listed.map((slot) => slot.name)).toEqual([
      "store",
      "hello",
      "probe",
      "sled",
      "http-panel",
    ]);
    // The token's variable reaches what the device starts with Bun.spawn without env, so it no
    // longer makes an executable run as a host.
    const seen = await probe<ProbeEnv>(url, "/probe/env?grandchild");
    expect(seen.grandchild?.token).toBe(true);
    await stopInOrder(dir, cli);
  }, 60_000);

  // Given by hand, without a channel, the host exits before it loads anything: the rack of the
  // base directory that the rest of its command line names would have written its database there.
  // @doc docs/reference/cli.md#exit-codes
  // @doc docs/reference/cli.md#environment-variables
  test("runs the host only for the argument first, exactly, which by hand exits with code 1 and one line, before it loads anything, and is a usage error anywhere else", async () => {
    const where = await baseDir();
    const refusal =
      "racku: a chassis host runs only as the child of a chassis bridge, over its channel";
    for (const env of [{}, { RACKU_CHASSIS_TOKEN: "f".repeat(64) }] as Record<string, string>[]) {
      const host = new Cli([], where, env, [exe, "--racku-chassis-host", "--base-dir", where]);
      running.push(host);
      expect(await host.exited()).toBe(1);
      await host.ended;
      expect([host.stdout, host.output.trim()]).toEqual(["", refusal]);
    }
    // With a channel, as a bridge gives it, but without the token of that channel.
    const env = { ...process.env };
    delete env.RACKU_CHASSIS_TOKEN;
    const tokenless = Bun.spawn([exe, "--racku-chassis-host", "--base-dir", where], {
      cwd: where,
      env,
      ipc() {},
      serialization: "advanced",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const [code, out, err] = await Promise.all([
      tokenless.exited,
      new Response(tokenless.stdout).text(),
      new Response(tokenless.stderr).text(),
    ]);
    expect([code, out, err.trim()]).toEqual([
      1,
      "",
      "racku: a chassis host runs only with the token of its bridge's channel",
    ]);
    expect(readdirSync(where)).toEqual([]);
    const wrong = [
      ["--racku-chassis-host=1"],
      ["--base-dir", where, "--racku-chassis-host"],
      ["--base-dir", "--racku-chassis-host"],
      ["--base-dir=--racku-chassis-host"],
      ["ctl", "status", "--racku-chassis-host"],
      ["ctl", "status", "--base-dir=--racku-chassis-host"],
      ["ctl", "swap", "--racku-chassis-host"],
      ["ctl", "rollback", "hello", "--to=--racku-chassis-host"],
      ["dashboard", "--racku-chassis-host"],
    ];
    const runs = wrong.map((args) => new Cli([], where, {}, [exe, ...args]));
    running.push(...runs);
    for (const [index, cli] of runs.entries()) {
      expect([wrong[index], await cli.exited()]).toEqual([wrong[index], 2]);
      expect(cli.output).toContain("usage: ");
      expect(cli.output).not.toContain("--racku-chassis-host");
    }
    expect(readdirSync(where)).toEqual([]);
  }, 60_000);

  // A second compile of the chassis app packages its firmware under the same hashes as the first:
  // only the build tells its executable apart, as it tells apart a file that replaced the
  // executable while its rack runs.
  // @doc docs/reference/limits.md#chassis-devices
  // @decision .agents/decisions/261211_025602-chassis-details.md#the-childs-build
  test("each compile writes into its executable a build of its own, after racku's version and the protocol's, also a compile of the same app whose firmware has the same hashes", async () => {
    const { version } = (await Bun.file(join(ROOT, "package.json")).json()) as { version: string };
    const shape = new RegExp(
      `^racku@${RegExp.escape(version)}/protocol@\\d+/compile@[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`,
    );
    const again = join(chassisApp.dir, WINDOWS ? "again.exe" : "again");
    try {
      const compile = new Cli(["compile", "rack.ts", "--outfile", "again"], chassisApp.dir);
      if ((await compile.exited()) !== 0) throw new Error(compile.output);
      await compile.ended;
      expect(chassisPackaged.map((line) => line.replace(/ \S+$/, ""))).toEqual([
        "packaged devices/store.ts",
        "packaged devices/hello.ts",
        "packaged devices/probe.ts",
        expect.stringMatching(/http-panel\.ts$/),
      ]);
      expect(packagedLines(compile.output)).toEqual(chassisPackaged);
      const builds = [await buildOf(exe), await buildOf(chassisExe), await buildOf(again)];
      expect(builds.map((build) => shape.test(build))).toEqual([true, true, true]);
      expect(new Set(builds).size).toBe(3);
    } finally {
      await rm(again, { force: true });
    }
  }, 120_000);

  // The executable reads neither file where it starts, as bun would, and no .env for --env-file
  // in BUN_OPTIONS: so no instance of either form sees the .env's variables.
  // @doc docs/reference/limits.md#chassis-devices
  // @decision .agents/decisions/261211_025602-chassis-details.md#buns-options-in-the-child
  // @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
  test("with a bunfig.toml that names a preload and a .env where it starts, BUN_OPTIONS with --preload, --env-file, and --inspect and BUN_INSPECT_PRELOAD in its environment, and BUN_BE_BUN in the instances', its chassis devices start, no preload runs in their children, neither they nor a Bun process that a device starts gets those options, and a variable added to the .env later reaches no instance that starts later", async () => {
    const started = await baseDir({
      "bunfig.toml": 'preload = ["./bunfig-preload.ts"]\n',
      ".env": "FROM_ENV_FILE=1\n",
    });
    for (const label of ["bunfig", "options", "inspect"]) {
      await Bun.write(
        join(started, `${label}-preload.ts`),
        `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(join(started, "preloads.txt"))}, "${label} " + process.pid + "\\n");\n`,
      );
    }
    const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = free.port as number;
    await free.stop(true);
    const options = `--preload=./options-preload.ts --env-file=.env --inspect=127.0.0.1:${port}`;
    const inspect = join(started, "inspect-preload.ts");
    const dir = await baseDir();
    const { cli, url } = await run(
      dir,
      {
        cwd: started,
        env: { ...chassisEnv, BUN_OPTIONS: options, BUN_INSPECT_PRELOAD: inspect, SET_BE_BUN: "1" },
      },
      chassisExe,
    );
    const devices = await ctl<SlotStatus[]>(dir, "status");
    expect(devices.map((slot) => [slot.name, slot.state, slot.form])).toEqual([
      ["store", "online", "chassis"],
      ["hello", "online", "chassis"],
      ["probe", "online", "chassis"],
      ["sled", "online", undefined],
      ["http-panel", "online", "chassis"],
    ]);
    const chassis = await probe<ProbeEnv>(url, "/probe/env?grandchild");
    const sled = await probe<ProbeEnv>(url, "/sled/env");
    expect(chassis).toEqual({
      pid: devices[2]?.pid as number,
      env: {
        BUN_OPTIONS: null,
        BUN_INSPECT_PRELOAD: null,
        FROM_ENV_FILE: null,
        LATER: null,
        BUN_BE_BUN: null,
      },
      grandchild: { BUN_OPTIONS: null, BUN_INSPECT_PRELOAD: null, token: true },
    });
    // A sled device gets the rack's environment, Bun's options included.
    expect(sled).toEqual({
      pid: cli.process.pid,
      env: {
        BUN_OPTIONS: options,
        BUN_INSPECT_PRELOAD: inspect,
        FROM_ENV_FILE: null,
        LATER: null,
        BUN_BE_BUN: "1",
      },
      grandchild: null,
    });
    const children = devices.flatMap((slot) => (slot.pid === undefined ? [] : [slot.pid]));
    const preloads = async () =>
      (
        await Bun.file(join(started, "preloads.txt"))
          .text()
          .catch(() => "")
      )
        .split("\n")
        .filter((line) => line !== "");
    // The rack's own process ran the preload of BUN_OPTIONS, and none of its children ran one.
    expect(await preloads()).toContain(`options ${cli.process.pid}`);
    expect(
      (await preloads()).filter((line) => children.some((pid) => line.endsWith(` ${pid}`))),
    ).toEqual([]);

    await Bun.write(join(started, ".env"), "FROM_ENV_FILE=1\nLATER=1\n");
    for (const name of ["probe", "sled"]) await ctl(dir, "restart", name);
    const restarted = await probe<ProbeEnv>(url, "/probe/env");
    const sledAgain = await probe<ProbeEnv>(url, "/sled/env");
    expect(restarted.pid).not.toBe(chassis.pid);
    expect([restarted.env.LATER, sledAgain.env.LATER]).toEqual([null, null]);
    expect((await preloads()).filter((line) => line.endsWith(` ${restarted.pid}`))).toEqual([]);
    await stopInOrder(dir, cli);
  }, 60_000);

  // The details decision has this test on Linux, which lets a rename replace a file that runs, as
  // an installer does. A copy whose bytes differ in their build alone stands for a new compile of
  // the app, which the build tells apart.
  // @doc docs/reference/limits.md#chassis-devices
  // @decision .agents/decisions/261211_025602-chassis-details.md#the-childs-build
  test.skipIf(!LINUX)(
    "once the executable's file is replaced by one of another build while its rack runs, a restart of a chassis device fails naming both builds, a crash leaves its slot faulted at the crash limit, and the instances that run, and sled devices, serve on",
    async () => {
      const dir = await baseDir();
      const copy = join(dir, "bin", "chassis");
      await mkdir(join(dir, "bin"));
      await copyFile(chassisExe, copy);
      await chmod(copy, 0o755);
      const { url } = await run(dir, { env: chassisEnv }, copy);
      const before = await probe<{ pid: number }>(url, "/probe/pid");
      const builds = await withAnotherBuild(copy, `${copy}.new`);
      await rename(`${copy}.new`, copy);
      const other = `is of build ${builds.to}, not the rack's ${builds.from}`;
      const restart = new Cli([], dir, {}, [exe, "ctl", "restart", "probe", "--base-dir", dir]);
      expect(await restart.exited()).toBe(1);
      expect(restart.output).toMatch(
        new RegExp(`RACK_SWAP_REJECTED: .*instance process \\d+ ${RegExp.escape(other)}$`, "m"),
      );
      expect((await probe<{ pid: number }>(url, "/probe/pid")).pid).toBe(before.pid);
      await probe<unknown>(url, "/probe/crash").catch(() => undefined);
      const probed = await waitFor(async () => {
        const slot = await statusOf(dir, "probe");
        return slot.state === "faulted" && slot;
      }, 30_000);
      expect([probed.crashes, probed.form]).toEqual([4, "chassis"]);
      expect(probed.error?.message).toEndWith(other);
      expect(await greet(url)).toEqual({ text: "Hello, world", from: "packaged" });
      expect((await probe<{ pid: number }>(url, "/sled/pid")).pid).toBeGreaterThan(0);
    },
    60_000,
  );

  // On Linux and macOS the host kills its process group as its channel closes, and on Windows ends
  // its own process, whose job object, which an executable's host makes too, ends the rest.
  // @doc docs/reference/limits.md#chassis-devices
  // @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
  // @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#what-ends-with-a-chassis-instance-on-windows
  test("when the executable is killed, its chassis children end, with the processes of their groups, or on Windows their job objects, and those that left run on", async () => {
    const dir = await baseDir();
    // The processes that the device starts have its child's working directory, the executable's,
    // which Windows doesn't let the test remove while one that left runs there.
    const { cli, url } = await run(dir, { env: chassisEnv, cwd: tmpdir() }, chassisExe);
    const { pid, started } = await probe<{ pid: number; started: Started[] }>(url, "/probe/start");
    own(owned, started);
    owned.set(pid, [chassisExe, "--racku-chassis-host"]);
    expect(started.map((one) => one.way)).toEqual([...STAYING, ...LEAVING]);
    const staying = idsOf(started, STAYING);
    const leaving = idsOf(started, LEAVING);
    expect(told(staying)).toEqual(staying.map(([what]) => `${what} runs`));
    await cli.stop();
    await waitUntil(
      () => told([["child", pid], ...staying]).every((line) => line.endsWith(" ended")),
      10_000,
    );
    expect(told([["child", pid], ...staying])).toEqual([
      "child ended",
      ...staying.map(([what]) => `${what} ended`),
    ]);
    expect(told(leaving)).toEqual(leaving.map(([what]) => `${what} runs`));
  }, 60_000);

  // @decision .agents/decisions/261211_025602-chassis-details.md#what-a-chassis-path-covers
  test("runs each device of a scanned rack, own copies included, in the form that its chassis paths and specs give it under rack start, a standard device sled under . unless its spec gives chassis", async () => {
    const scanned = await tempApp();
    try {
      await scanned.write(
        "rack.ts",
        `import { rack } from "racku";
import { httpPanel, memkv } from "racku/std";

export default rack("paths", {
  devices: [
    "./devices",
    httpPanel({ port: 0, routes: { "/*": "hello.http" } }),
    memkv({ name: "cache", form: "chassis" }),
  ],
  chassis: JSON.parse(process.env.CHASSIS_PATHS ?? "[]"),
  roots: ["http-panel", "cache"],
  use: { "kv/v1": "store" },
  config: { hello: { name: "world" } },
});
`,
      );
      await scanned.write("devices/store.ts", storeSource());
      // Beside the shared store, hello owns a copy of it.
      await scanned.write(
        "devices/hello.ts",
        helloSource("packaged", {
          imports: 'import { own } from "racku";',
          needs: ", copy: own(Kv)",
        }),
      );
      const compile = new Cli(["compile", "rack.ts", "--outfile", "paths"], scanned.dir);
      if ((await compile.exited()) !== 0) throw new Error(compile.output);
      const executable = join(scanned.dir, WINDOWS ? "paths.exe" : "paths");
      const formsOf = (devices: SlotStatus[]) =>
        Object.fromEntries(devices.map((slot) => [slot.name, slot.form ?? "sled"]));
      // The standard devices lie outside the app's files, which . covers: the panel runs sled, and
      // the memkv() whose spec gives chassis runs chassis.
      const cases: [string[], Record<string, string>][] = [
        [
          ["devices/hello.ts"],
          {
            store: "sled",
            "hello-copy": "sled",
            hello: "chassis",
            "http-panel": "sled",
            cache: "chassis",
          },
        ],
        [
          ["."],
          {
            store: "chassis",
            "hello-copy": "chassis",
            hello: "chassis",
            "http-panel": "sled",
            cache: "chassis",
          },
        ],
      ];
      for (const [paths, forms] of cases) {
        const env = { CHASSIS_PATHS: JSON.stringify(paths) };
        const underBun = new Cli(["start"], scanned.dir, env);
        running.push(underBun);
        await underBun.waitFor(/rack paths started/, 30_000);
        const status = new Cli(["ctl", "status"], scanned.dir);
        expect(await status.exited()).toBe(0);
        expect([paths, formsOf(JSON.parse(status.stdout) as SlotStatus[])]).toEqual([paths, forms]);
        const stop = new Cli(["ctl", "stop"], scanned.dir);
        expect(await stop.exited()).toBe(0);
        expect(await underBun.exited()).toBe(0);

        const dir = await baseDir();
        await run(dir, { env }, executable);
        expect([paths, formsOf(await ctl<SlotStatus[]>(dir, "status"))]).toEqual([paths, forms]);
        await ctl(dir, "stop");
      }
    } finally {
      // It runs from the app's directory, which goes with it.
      await stopRunning();
      await scanned.remove();
    }
  }, 120_000);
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

  // The manifest, the Worker host, the chassis bridge, and each device are an entry of the build,
  // of which Bun by itself finds the common directory of eight at most.
  test("packages a rack of ten devices, whose executable runs each of them", async () => {
    const large = await tempApp();
    try {
      const names = Array.from({ length: 10 }, (_, index) => `d${index + 1}`);
      const slots = names.map((name, index) => `${index + 1}: slot("./devices/${name}.ts")`);
      await large.write(
        "rack.ts",
        `import { rack, slot } from "racku";

export default rack("large", { slots: { ${slots.join(", ")} } });
`,
      );
      for (const name of names) {
        await large.write(
          `devices/${name}.ts`,
          `import { device } from "racku";

export default device({ model: "${name}", powerOn: () => ({}) });
`,
        );
      }
      const compile = new Cli(["compile", "rack.ts", "--outfile", "large"], large.dir);
      if ((await compile.exited()) !== 0) throw new Error(compile.output);
      const dir = await baseDir();
      const executable = join(large.dir, WINDOWS ? "large.exe" : "large");
      const cli = new Cli([], dir, {}, [executable, "--base-dir", dir]);
      running.push(cli);
      await cli.waitFor(/control listening/);
      const devices = await ctl<SlotStatus[]>(dir, "status");
      expect(devices.map((slot) => [slot.name, slot.state, slot.packaged])).toEqual(
        names.map((name) => [name, "online", true]),
      );
    } finally {
      // It runs from the app's directory, which goes with it.
      await stopRunning();
      await large.remove();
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
