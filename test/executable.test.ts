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
 * and so carries inside the executable, a database at a path relative to the base directory, two
 * devices of the app, `store` below `hello`, and options that only the environment gives.
 */
const RACK = `import { rack, slot } from "racku";
import { httpPanel, sqlite } from "racku/std";
import routes from "./routes.json";

const named = await Bun.file(new URL("./name.txt", import.meta.url)).text().catch(() => "world");
const { PROBATION, WATCHDOG } = process.env;

export default rack("hello", {
  options: {
    probation: PROBATION === undefined ? undefined : Number(PROBATION),
    watchdog: WATCHDOG === undefined ? undefined : Number(WATCHDOG),
  },
  slots: {
    1: sqlite({ path: "data/hello.db" }),
    2: slot("./devices/store.ts"),
    3: slot("./devices/hello.ts", { config: { name: process.env.HELLO_NAME ?? named.trim() } }),
    4: httpPanel({ port: 0, routes }),
    // Mounted only when EXTRA is set, which it isn't when the rack is compiled.
    ...(process.env.EXTRA === undefined ? {} : { 5: slot("./devices/extra.ts") }),
    // Mounted only in the slot that SPARE names, as it does when the rack is compiled.
    ...(process.env.SPARE === undefined ? {} : { [process.env.SPARE]: slot("./devices/spare.ts") }),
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

/** A device that gives nothing, until its outside file does, and that can load late, or not at all. */
const SPARE = `import { appendFileSync } from "node:fs";
import { device } from "racku";

if (process.env.SPARE_LATE !== undefined) await Bun.sleep(Number(process.env.SPARE_LATE));
if (process.env.SPARE_BROKEN !== undefined) appendFileSync("spare-loads", "x");
if (process.env.SPARE_BROKEN !== undefined) throw new Error("spare is broken");

export default device({ model: "spare", powerOn: () => ({}) });
`;

/**
 * The contracts that a device of {@link partSource} gives, or needs, by port: `one`, `own one`, or
 * `one at a.k`, which names the port that is to serve the need.
 */
type Contracts = Record<string, string>;

/**
 * A device that gives and needs contracts by their names. Over HTTP it tells which device file
 * serves each of its needs, and whether that is the packaged one. The rest of the path crashes the
 * device, for `crash`, or the provider of the need that it names.
 */
function partSource(
  model: string,
  gives: Contracts,
  needs: Contracts = {},
  from = "packaged",
): string {
  const list = (ports: Contracts, value: (contract: string) => string) =>
    Object.entries(ports)
      .map(([port, contract]) => `${port}: ${value(contract)}`)
      .join(", ");
  const contract = (text: string) => {
    const [, of = "", name = "", at] = /^(own )?(\w+)(?: at (.+))?$/.exec(text) ?? [];
    const one = `contract("${name}")`;
    if (at !== undefined) return `patched(${one}, "${at}")`;
    return of === "" ? one : `own(${one})`;
  };
  return `import { connector, device, own, patched, rpc } from "racku";
import { Http, httpHandler } from "racku/std";
import * as v from "valibot";

const contract = (name: string) => connector(\`\${name}/v1\`, { who: rpc(v.string(), v.string()) });

interface Part {
  who(ask: string): Promise<string>;
}

const crashes = (ask: string) => {
  if (ask === "crash") setTimeout(() => { throw new Error("asked to crash"); }, 0);
};
const portOf = (name: string) => ({
  who: (ask: string) => {
    crashes(ask);
    return (name.includes("-") ? "a copy of " : "") + "${model}, ${from}";
  },
});

export default device({
  model: "${model}",
  needs: { ${list(needs, contract)} },
  provides: { http: Http, ${list(gives, contract)} },
  powerOn: (ctx) => ({
    http: httpHandler(async (request) => {
      const ask = new URL(request.url).pathname.split("/")[2];
      crashes(ask ?? "");
      const answers = Object.entries(ctx.ports as Record<string, Part>).map(
        async ([need, part]) => [need, await part.who(ask === need ? "crash" : "").catch((error) => error.code)],
      );
      return Response.json(Object.fromEntries(await Promise.all(answers)));
    }),
    ${list(gives, () => "portOf(ctx.slot.name)")}
  }),
});
`;
}

/**
 * A device whose configuration names the port that serves its need. Without one, the packaged
 * source gives no needs, and fails, and the outside one needs nothing.
 */
function twinSource(from: "packaged" | "outside"): string {
  const need = '{ k: patched(contract("one"), config.at ?? "") }';
  const needs = from === "packaged" ? need : `config.at === undefined ? {} : ${need}`;
  return partSource("twin", {}, { k: "one" }, from).replace(
    'needs: { k: contract("one") },',
    `config: v.object({ at: v.optional(v.string()) }),\n  needs: (config) => (${needs}),`,
  );
}

/** What the packaged `hello` does as it becomes active: it crashes 200 ms after, when asked to. */
const CRASHES = `if (process.env.HELLO_CRASHES === "active") {
      setTimeout(() => { throw new Error("packaged crash"); }, 200);
    }`;

/** What the packaged `hello` does as it loads: it crashes 1 s after, when asked to. */
const LOADED_CRASHES = `if (process.env.HELLO_CRASHES === "loaded") {
  setTimeout(() => { throw new Error("packaged crash"); }, 1000);
}`;

/** What the packaged `hello` does on `/unpack`: it fails in `racku/ai`, which its firmware holds. */
const UNPACKS = 'if (pathname === "/unpack") unpack(new Uint8Array([0xc1]));';

/** What a copy of `hello` changes; tests put such copies in a base directory. */
interface HelloChanges {
  imports?: string;
  /** What it does for more paths. */
  paths?: string;
  /** The device's other members, such as `selfTest`. */
  members?: string;
  activate?: string;
  /** An expression added to the greeting. */
  suffix?: string;
  config?: string;
  needs?: string;
  /** Whether a function computes its needs, as the instance has its configuration. */
  computesNeeds?: boolean;
}

/**
 * The device `hello`: it greets with a file next to its source, stores the greeting below, says
 * which copy answered, fails with a code of its own on `/fail`, and crashes on `/crash`.
 */
function helloSource(from: string, more: HelloChanges = {}): string {
  return `import { device, RackError } from "racku";
import { Http, httpHandler, Kv } from "racku/std";
import * as v from "valibot";
${more.imports ?? ""}
export default device({
  model: "hello",
  needs: ${more.computesNeeds ? "() => " : ""}({ cache: Kv${more.needs ?? ""} }),
  provides: { http: Http },
  config: ${more.config ?? "v.object({ name: v.string() })"},
  powerOn(ctx) {
    return {
      http: httpHandler(async (request) => {
        const { pathname } = new URL(request.url);
        if (pathname === "/fail") throw new RackError("HELLO_FAILED", "asked to fail");
        ${more.paths ?? ""}
        if (pathname === "/crash") {
          setTimeout(() => {
            throw new Error("asked to crash");
          }, 0);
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

/** A copy of `hello` that needs no store. */
function withoutCache(hello: string): string {
  return hello.replace("cache: Kv", "").replace(/await ctx\.ports\.cache\.set.*\n/, "");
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
  await app.write(
    "devices/hello.ts",
    helloSource("packaged", {
      imports: `import { unpack } from "racku/ai";\n${LOADED_CRASHES}`,
      paths: UNPACKS,
      activate: CRASHES,
      computesNeeds: true,
    }),
  );
  await app.write("devices/spare.ts", SPARE);
  const args = ["compile", "rack.ts", "--outfile", join("dist", "hello")];
  const compile = new Cli(args, app.dir, { SPARE: "5" });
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

  // @doc docs/reference/errors.md#codes-of-rackuai
  // @decision .agents/decisions/261120_011627-single-executables.md#compiling-a-rack
  test("keeps the codes of racku/ai's errors, though its firmware holds a copy of racku/ai", async () => {
    const { url } = await run(await baseDir());
    const failed = await fetch(new URL("/unpack", url));
    expect(await failed.json()).toEqual({
      code: "AI_INVALID",
      message: "the byte 0xc1 at byte 0 starts a type that the container doesn't hold",
    });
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

  // @doc docs/guides/racks.md#options-that-tune-the-rack
  // @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#what-probation-0-switches-off
  test("runs with the manifest's options, here from its environment: with a probation of 0, a file that fails at the start runs its packaged device, and one whose device keeps crashing later ends faulted", async () => {
    const dir = await baseDir({
      "devices/store.ts": `throw new Error("no load");\n${storeSource()}`,
      "devices/hello.ts": helloSource("outside"),
    });
    const { url } = await run(dir, { env: { PROBATION: "0", WATCHDOG: "30000" } });
    const devices = await ctl<SlotStatus[]>(dir, "status");
    expect(devices.map((slot) => slot.watchdogs.map(({ timeout }) => timeout))).toEqual(
      devices.map(() => [30_000]),
    );
    const store = devices.find((slot) => slot.name === "store");
    expect([store?.state, store?.packaged, store?.error?.code]).toEqual([
      "degraded",
      true,
      "RACK_MANIFEST",
    ]);
    const hello = await waitFor(async () => {
      await fetch(new URL("/crash", url), { signal: AbortSignal.timeout(500) }).catch(() => null);
      const slot = await statusOf(dir, "hello");
      return slot.state === "faulted" && slot;
    }, 20_000);
    expect([hello.crashes, hello.packaged]).toEqual([4, undefined]);
    expect(await ctl<UpdateRecord[]>(dir, "history", "hello")).toEqual([]);
  }, 60_000);

  // The packaged one computes its needs, so the rack has to read them with its configuration.
  test("falls back to a packaged device with a need that the outside file lacks", async () => {
    const hello = helloSource("outside", {
      activate: 'setTimeout(() => { throw new Error("outside crash"); }, 300);',
    });
    const dir = await baseDir({ "devices/hello.ts": withoutCache(hello) });
    const { cli, url } = await run(dir);
    await waitFor(async () => {
      const slot = await statusOf(dir, "hello");
      return slot.packaged === true && slot.state === "degraded";
    }, 15_000);
    expect(await greet(url)).toEqual({ text: "Hello, world", from: "packaged" });
    // The need had its wire as the device started, and doesn't get it only after the fallback, whose
    // end this operation, which changes nothing, waits for.
    await ctl(dir, "unplug", "none").catch(() => undefined);
    expect(cli.output).not.toContain("hello rewired");
  }, 30_000);

  test.each([
    ["the packaged one's own firmware", ""],
    ["other firmware, which gives the same", "console.assert(true);"],
  ])(
    "falls back alone when the outside file to which it is wired has %s",
    async (_, activate) => {
      const dir = await baseDir({
        "devices/store.ts": storeSource({ activate }),
        "devices/hello.ts": helloSource("outside", {
          activate: 'setTimeout(() => { throw new Error("outside crash"); }, 300);',
        }),
      });
      const { url } = await run(dir);
      const { probationUntil } = await statusOf(dir, "store");
      // The slots report the fallback as the rack installs the packaged instance, and the history
      // records it once the fallback has finished, so the instance can answer before that.
      const fallbacks = await waitFor(async () => {
        const records = await ctl<UpdateRecord[]>(dir, "history");
        const found = records.filter((record) => record.cause === "fallback");
        return found.length > 0 && found;
      }, 15_000);
      expect(fallbacks.map((record) => record.device)).toEqual(["hello"]);
      const store = await statusOf(dir, "store");
      expect([store.state, store.packaged]).toEqual(["online", undefined]);
      // Each has a probation of its own.
      expect(store.probationUntil).toBe(probationUntil);
      expect(await greet(url)).toEqual({ text: "Hello, world", from: "packaged" });
    },
    30_000,
  );

  // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
  describe("an outside file on probation whose packaged device never ran", () => {
    const EXTRA = [
      'import { connector, rpc } from "racku";',
      'import * as valibot from "valibot";',
      'const Extra = connector("extra/v1", { get: rpc(valibot.string(), valibot.string()) });',
    ].join("\n");

    /** An `activate` that crashes its device once the base directory has a file. */
    const crashesAt = (file: string) =>
      `setInterval(async () => {
      if (await Bun.file("${file}").exists()) throw new Error("outside crash");
    }, 50);`;

    /** An outside `store` that gives a port `extra` too, and one that gives this alone. */
    const STORE = `${EXTRA}\n${storeSource({ activate: crashesAt("crash-store") })
      .replace("provides: { kv: Kv }", "provides: { kv: Kv, extra: Extra }")
      .replace("kv: {", "extra: { get: (key: string) => key },\n    kv: {")}`;
    const withoutKv = STORE.replace("provides: { kv: Kv, ", "provides: { ").replace(
      /kv: \{.*?\n {4}\},\n/s,
      "",
    );
    /** An outside `spare` that gives what `store` gives in the executable. */
    const spare = storeSource({ activate: crashesAt("crash-spare") }).replace("store", "spare");

    /** Runs the rack with outside files of some devices. */
    async function runWith(outside: Record<string, string>, env: Record<string, string> = {}) {
      const dir = await baseDir(
        Object.fromEntries(Object.entries(outside).map(([n, text]) => [`devices/${n}.ts`, text])),
      );
      const { cli, url } = await run(dir, { env });
      const crash = async (name: string) => {
        if (name === "hello") await fetch(new URL("/crash", url)).catch(() => undefined);
        else await Bun.write(join(dir, `crash-${name}`), "");
      };
      /** The devices that go back after a crash of one, which leaves `count` records of fallbacks. */
      const fallbacks = async (name: string, count: number) => {
        await crash(name);
        const records = await waitFor(async () => {
          const all = await ctl<UpdateRecord[]>(dir, "history");
          const found = all.filter((record) => record.cause === "fallback");
          return found.length >= count && found;
        }, 15_000);
        expect(await greet(url)).toEqual({ text: "Hello, world", from: "packaged" });
        return records.map((record) => record.device).sort();
      };
      /** Has the rack take edited files of some devices. */
      const edit = async (files: Record<string, string>) => {
        for (const [name, source] of Object.entries(files)) {
          await Bun.write(join(dir, "devices", `${name}.ts`), source);
        }
        const results = await ctl<{ device: string; error?: unknown }[]>(dir, "reload");
        expect(results.map(({ device }) => device).sort()).toEqual(Object.keys(files).sort());
        expect(results.filter(({ error }) => error !== undefined)).toEqual([]);
      };
      return { cli, dir, url, fallbacks, edit };
    }

    test("takes back with it a device whose own outside file uses a port that only it gives, while a crash of that device takes back no other", async () => {
      const { dir, url, fallbacks, edit } = await runWith({ store: STORE });
      await edit({ hello: helloSource("outside", { imports: EXTRA, needs: ", extra: Extra" }) });
      expect((await greet(url)).from).toBe("outside");
      expect(await fallbacks("hello", 1)).toEqual(["hello"]);
      expect((await statusOf(dir, "store")).packaged).toBeUndefined();
      await ctl(dir, "swap", "hello");
      expect((await greet(url)).from).toBe("outside");
      expect(await fallbacks("store", 3)).toEqual(["hello", "hello", "store"]);
      expect((await statusOf(dir, "store")).packaged).toBe(true);
    }, 30_000);

    test("goes back with a device whose own outside file needs its contract no more", async () => {
      const { url, fallbacks, edit } = await runWith({ store: STORE });
      await edit({ hello: withoutCache(helloSource("outside")), store: withoutKv });
      expect((await greet(url)).from).toBe("outside");
      expect(await fallbacks("hello", 2)).toEqual(["hello", "store"]);
    }, 30_000);

    test("goes back too once the device crashes to which its contract moved, also after the device that uses it went back alone", async () => {
      const { url, fallbacks, edit } = await runWith({ store: STORE }, { SPARE: "1" });
      await edit({ spare, store: withoutKv, hello: helloSource("outside") });
      expect((await greet(url)).from).toBe("outside");
      expect(await fallbacks("hello", 1)).toEqual(["hello"]);
      // The packaged `hello` runs on, and turns to the `store` that comes back.
      expect(await fallbacks("spare", 3)).toEqual(["hello", "spare", "store"]);
    }, 30_000);

    // The rack starts with the contract at `spare`, which takes the packaged `store` back with it.
    test.each([
      ["has none, and runs on", "packaged", ["spare", "store"]],
      ["has one too, and goes back alone as it crashes", "outside", ["hello", "spare", "store"]],
    ])(
      "goes back with the one to which the rack's start moved its contract, whose user %s",
      async (_, from, expected) => {
        const files = { spare, store: withoutKv };
        const own = { hello: helloSource("outside") };
        const { dir, url, fallbacks } = await runWith(
          from === "outside" ? { ...files, ...own } : files,
          { SPARE: "1" },
        );
        expect((await greet(url)).from).toBe(from);
        if (from === "outside") {
          expect(await fallbacks("hello", 1)).toEqual(["hello"]);
          for (const name of ["spare", "store"]) {
            expect((await statusOf(dir, name)).packaged).toBeUndefined();
          }
        }
        expect(await fallbacks("spare", expected.length)).toEqual(expected);
      },
      30_000,
    );

    // Once the last device has started, the rack has nothing left to wait for, however long the
    // packaged firmware of an outside file takes to load: such a crash ends no start.
    test.each([
      ["from its outside file, and goes back alone", { HELLO_OUTSIDE: "1" }],
      ["from the executable, and resets up to its crash limit", { HELLO_CRASHES: "active" }],
    ])(
      "a device that crashes 200 ms after it started %s, while the packaged firmware of another one's outside file loads slowly",
      async (_, env) => {
        const activate = 'setTimeout(() => { throw new Error("outside crash"); }, 200);';
        const { cli, dir } = await runWith(
          {
            spare: SPARE.replaceAll(/^if .*\n/gm, ""),
            ...("HELLO_OUTSIDE" in env ? { hello: helloSource("outside", { activate }) } : {}),
          },
          { SPARE: "1", SPARE_LATE: "500", ...env },
        );
        const expected = "HELLO_OUTSIDE" in env ? "degraded" : "faulted";
        const hello = await waitFor(async () => {
          const slot = await statusOf(dir, "hello");
          return slot.state === expected && slot;
        }, 15_000);
        expect(hello.packaged).toBe(true);
        expect((await statusOf(dir, "spare")).packaged).toBeUndefined();
        // The rack started once.
        expect(cli.output.match(/ store powered on/g)?.length).toBe(1);
        const records = await ctl<UpdateRecord[]>(dir, "history");
        expect(records.map(({ device, cause }) => [device, cause])).toEqual(
          expected === "degraded" ? [["hello", "fallback"]] : [],
        );
      },
      30_000,
    );

    // From the boot of the first device on, a crash of any ends the start, so nothing that can take
    // long comes between that and the last power-on.
    test("a device whose module makes it crash 1 s after it loaded resets, while the packaged firmware of another one's outside file takes 1.5 s to load", async () => {
      const { cli, dir } = await runWith(
        { spare: SPARE.replaceAll(/^if .*\n/gm, "") },
        { SPARE: "1", SPARE_LATE: "1500", HELLO_CRASHES: "loaded" },
      );
      await waitFor(async () => (await statusOf(dir, "hello")).crashes > 0, 15_000);
      expect((await statusOf(dir, "spare")).packaged).toBeUndefined();
      // The rack started once.
      expect(cli.output.match(/ store powered on/g)?.length).toBe(1);
    }, 30_000);

    test("resets, as the log warns, when its packaged firmware can't be read", async () => {
      const files = { spare, store: withoutKv };
      const env = { SPARE: "1", SPARE_BROKEN: "1" };
      const { cli, dir, url } = await runWith(files, env);
      expect(cli.output).toMatch(
        /\[rack\] warn spare can't fall back to its packaged firmware: .*spare is broken/,
      );
      expect(cli.output).not.toContain("packaged firmware that no device uses");
      await Bun.write(join(dir, "crash-spare"), "");
      await waitFor(async () => (await statusOf(dir, "spare")).crashes === 1, 15_000);
      await rm(join(dir, "crash-spare"));
      await waitFor(async () => (await statusOf(dir, "spare")).state === "online", 15_000);
      expect((await statusOf(dir, "spare")).packaged).toBeUndefined();
      expect(await greet(url)).toEqual({ text: "Hello, world", from: "packaged" });
      expect(await ctl<UpdateRecord[]>(dir, "history")).toEqual([]);
    }, 30_000);

    // One that hangs holds up the start for as long as each reading of it waits.
    test("is read once for each start of the rack when it can't be read, also when the outside files don't fit", async () => {
      const [, misfit] = failures.find(
        ([how]) => how === "fails to be wired",
      ) as (typeof failures)[0];
      const { dir } = await runWith(
        { spare: SPARE.replaceAll(/^if .*\n/gm, ""), hello: helloSource("outside", misfit) },
        { SPARE: "1", SPARE_BROKEN: "1" },
      );
      expect((await statusOf(dir, "hello")).state).toBe("degraded");
      expect((await statusOf(dir, "spare")).packaged).toBeUndefined();
      // Once with both outside files, and once without the one of `hello`.
      expect(await Bun.file(join(dir, "spare-loads")).text()).toBe("xx");
    }, 30_000);
  });

  // Another device gives the contract too, so that the need finds its provider by no other rule. In
  // the second, the rack can't tell how it would run without the outside files either: the packaged
  // `spare` gives nothing that `extra` needs with its outside file, and the packaged one of `extra`
  // can't be read.
  // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
  test.each([
    ["", {}],
    [", also beside packaged firmware that can't be read", { EXTRA_BROKEN: "1" }],
  ])(
    "an outside file that gives its port another name serves its users again once it has gone back, where a use entry names it, and for an own need%s",
    async (_, env: Record<string, string>) => {
      const renamed = await tempApp();
      try {
        await renamed.write(
          "rack.ts",
          `import { rack } from "racku";
import { httpPanel } from "racku/std";

export default rack("renamed", {
  devices: ["./devices", httpPanel({ port: 0, routes: { "/*": "user.http" } })],
  roots: ["http-panel", "spare", "extra"],
  use: { "user.shared": "store", "user.mine": "store" },
});
`,
        );
        // It answers once the need that the path names has taken the value of the search.
        await renamed.write(
          "devices/user.ts",
          `import { device, own } from "racku";
import { Http, httpHandler, Kv } from "racku/std";

export default device({
  model: "user",
  needs: { shared: Kv, mine: own(Kv) },
  provides: { http: Http },
  powerOn: (ctx) => ({
    http: httpHandler(async (request) => {
      const { pathname, search } = new URL(request.url);
      const port = pathname === "/mine" ? ctx.ports.mine : ctx.ports.shared;
      await port.set({ key: "last", value: search });
      return new Response("set");
    }),
  }),
});
`,
        );
        const store = storeSource();
        const spare = store.replace('model: "store"', 'model: "spare"');
        const extra = `import { device } from "racku";
import { Commands } from "racku/std";

export default device({ model: "extra", needs: {}, powerOn: () => ({}) });
`;
        await renamed.write("devices/store.ts", store);
        await renamed.write("devices/spare.ts", spare);
        await renamed.write(
          "devices/extra.ts",
          `import { appendFileSync } from "node:fs";
if (process.env.EXTRA_BROKEN !== undefined) {
  appendFileSync("extra-loads", "x");
  throw new Error("extra is broken");
}
${extra}`,
        );
        const compile = new Cli(["compile", "rack.ts", "--outfile", "renamed"], renamed.dir);
        if ((await compile.exited()) !== 0) throw new Error(compile.output);
        const dir = await baseDir({
          "devices/store.ts": store
            .replace("provides: { kv: Kv }", "provides: { cache: Kv }")
            .replace("kv: {", "cache: {")
            .replace(
              "values.set(key, value);",
              'if (value === "?crash") setTimeout(() => { throw new Error("outside crash"); }, 0);',
            ),
          ...("EXTRA_BROKEN" in env
            ? {
                "devices/spare.ts": spare
                  .replace("{ Kv }", "{ Commands, commands, Kv }")
                  .replace("provides: { kv: Kv }", "provides: { kv: Kv, commands: Commands }")
                  .replace("kv: {", "commands: commands({}),\n    kv: {"),
                "devices/extra.ts": extra.replace("needs: {}", "needs: { commands: Commands }"),
              }
            : {}),
        });
        const executable = join(renamed.dir, WINDOWS ? "renamed.exe" : "renamed");
        const { cli, url } = await run(dir, { env }, executable);
        expect(cli.output.includes("extra can't fall back")).toBe("EXTRA_BROKEN" in env);
        const loads = Bun.file(join(dir, "extra-loads"));
        expect(await loads.text().catch(() => "")).toBe("EXTRA_BROKEN" in env ? "x" : "");
        const set = (path: string) => fetch(new URL(path, url)).then((response) => response.text());
        expect([await set("/shared"), await set("/mine")]).toEqual(["set", "set"]);
        for (const [need, back] of [
          ["shared", ["store"]],
          ["mine", ["store", "user-mine"]],
        ] as const) {
          await set(`/${need}?crash`);
          await waitFor(async () => {
            const records = await ctl<UpdateRecord[]>(dir, "history");
            return Bun.deepEquals(records.map(({ device }) => device).sort(), [...back]);
          }, 15_000);
          // The need turns at the end of the fallback, which this operation waits for.
          await ctl(dir, "unplug", "none").catch(() => undefined);
          expect([await set("/shared"), await set("/mine")]).toEqual(["set", "set"]);
        }
      } finally {
        // It runs from the app's directory, which goes with it.
        await stopRunning();
        await renamed.remove();
      }
    },
    120_000,
  );

  // More than one device gives a contract, or a copy is another file's, so that the rack finds how
  // it would run without the outside files only as a start does. A running rack that takes the same
  // files in one reload does the same after the crash.
  // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
  describe("a crash on probation takes the devices back to where a start without the outside files has them", () => {
    let parts: TempApp;

    beforeAll(async () => {
      parts = await tempApp();
      await parts.write(
        "rack.ts",
        `import { rack, slot } from "racku";
import { httpPanel } from "racku/std";

const panel = (...names: string[]) => {
  const routes = names.map((name) => [\`/\${name}/*\`, \`\${name}.http\`]);
  return httpPanel({ port: 0, routes: Object.fromEntries(routes) });
};
const more = process.env.MORE?.split(" ") ?? [];
const twin = (name: string, config: object) =>
  more.includes(name) ? [slot("./twin.ts", { name, config })] : [];

export default process.env.PLACED === undefined
  ? rack("parts", {
      devices: [
        "./devices",
        ...twin("t1", {}),
        ...twin("t2", { at: "a.k" }),
        panel("a", "e", "x", ...more),
      ],
      roots: ["http-panel", "c"],
      use: { "one/v1": "a" },
      chassis: ["./devices/f.ts"],
    })
  : rack("parts", {
      slots: {
        1: slot("./devices/a.ts"),
        2: slot("./devices/b.ts"),
        3: slot("./devices/x.ts"),
        4: slot("./devices/c.ts"),
        5: panel("a", "b", "x"),
      },
    });
`,
      );
      const packaged: Record<string, [gives: Contracts, needs?: Contracts]> = {
        a: [{ k: "one" }],
        b: [{}],
        c: [{ m: "one" }],
        x: [{}, { k: "one" }],
        e: [{}, { own: "own three", other: "five" }],
        f: [{ k: "three" }],
        g: [{ k: "four" }],
        h: [{ k: "five" }],
        y: [{}, { k: "one at a.k" }],
        z: [{}, { k: "none" }],
        p: [{ k: "seven" }],
        q: [{ k: "seven" }],
        v: [{}, { k: "one at c.n" }],
        w: [{}, { k: "seven at p.k" }],
      };
      for (const [model, [gives, needs]] of Object.entries(packaged)) {
        const fails = `if (process.env.BROKEN === "${model}") throw new Error("${model} is broken");`;
        await parts.write(`devices/${model}.ts`, `${fails}\n${partSource(model, gives, needs)}`);
      }
      await parts.write("twin.ts", twinSource("packaged"));
      const args = ["compile", "rack.ts", "--outfile", "parts"];
      const compile = new Cli(args, parts.dir, { MORE: "t1 t2" });
      if ((await compile.exited()) !== 0) throw new Error(compile.output);
    }, 120_000);

    afterAll(async () => {
      await stopRunning();
      await parts?.remove();
    });

    interface Case {
      placed?: boolean;
      /** Devices that the panel serves too, by which they come into a scanned rack. */
      more?: string;
      /** The outside files: what each device gives and needs then, and another name for it. */
      files: Record<string, [gives: Contracts, needs?: Contracts, model?: string]>;
      /** The device whose needs show the wires: what serves them before the crash, and after. */
      user: "x" | "e" | "y" | "v" | "w" | "t2";
      before: Record<string, string>;
      after: Record<string, string>;
      /** The path that crashes a device, and the devices that go back. */
      crash: string;
      back: string[];
    }

    /**
     * Runs the rack with outside files, and tells what serves the needs of a device.
     *
     * @param how.sources More outside files, by their paths, with their text.
     * @param how.broken The device whose packaged firmware doesn't load.
     */
    async function runParts({
      files,
      user,
      placed,
      more,
      sources,
      broken,
    }: Pick<Case, "files" | "user" | "placed" | "more"> & {
      sources?: Record<string, string>;
      broken?: string;
    }) {
      const outside = Object.entries(files).map(([file, [gives, needs, model = file]]) => [
        `devices/${file}.ts`,
        partSource(model, gives, needs, "outside"),
      ]);
      const dir = await baseDir({ ...Object.fromEntries(outside), ...sources });
      const executable = join(parts.dir, WINDOWS ? "parts.exe" : "parts");
      const env = {
        ...(placed ? { PLACED: "1" } : {}),
        ...(more === undefined ? {} : { MORE: more }),
        ...(broken === undefined ? {} : { BROKEN: broken }),
      };
      const { cli, url } = await run(dir, { env }, executable);
      const wires = () => fetch(new URL(`/${user}/`, url)).then((response) => response.json());
      /** Crashes a device; the devices that go back, of which there are so many. */
      const crash = async (path: string, count: number) => {
        await fetch(new URL(path, url)).catch(() => undefined);
        const records = await waitFor(async () => {
          const all = await ctl<UpdateRecord[]>(dir, "history");
          return all.length >= count && all;
        }, 15_000);
        expect(records.map(({ cause }) => cause)).toEqual(records.map(() => "fallback"));
        // Needs turn at the end of the fallback, which this operation, which changes nothing, waits
        // for.
        await ctl(dir, "unplug", "none").catch(() => undefined);
        return records.map(({ device }) => device).sort();
      };
      return { dir, cli, wires, crash };
    }

    test.each<[string, Case]>([
      [
        "a contract that moved from one device to another, in a rack placed by hand",
        {
          placed: true,
          files: { a: [{}], b: [{ k: "one" }] },
          user: "x",
          before: { k: "b, outside" },
          after: { k: "a, packaged" },
          crash: "/b/crash",
          back: ["a", "b"],
        },
      ],
      [
        "a contract that a device and its user changed, in a rack placed by hand",
        {
          placed: true,
          files: { a: [{ l: "two" }], x: [{}, { l: "two" }] },
          user: "x",
          before: { l: "a, outside" },
          after: { k: "a, packaged" },
          crash: "/a/crash",
          back: ["a", "x"],
        },
      ],
      [
        "a contract that a device and its user changed, in a scanned rack",
        {
          files: { a: [{ l: "two" }], x: [{}, { l: "two" }] },
          user: "x",
          before: { l: "a, outside" },
          after: { k: "a, packaged" },
          crash: "/a/crash",
          back: ["a", "x"],
        },
      ],
      [
        "a need that a device dropped",
        {
          files: { x: [{}] },
          user: "x",
          before: {},
          after: { k: "a, packaged" },
          crash: "/x/crash",
          back: ["x"],
        },
      ],
      [
        "a need that a device made its own",
        {
          files: { x: [{}, { k: "own one" }] },
          user: "x",
          before: { k: "a copy of a, packaged" },
          after: { k: "a, packaged" },
          crash: "/x/crash",
          back: ["x"],
        },
      ],
      [
        "the contract of an own need that moved to another file, from which the copy was made then",
        {
          files: { f: [{}], g: [{ k: "three" }] },
          user: "e",
          before: { own: "a copy of g, outside", other: "h, packaged" },
          after: { own: "a copy of f, packaged", other: "h, packaged" },
          crash: "/e/own",
          back: ["e-own"],
        },
      ],
      [
        "the contract of an own need, for which the copy was made from another packaged file",
        {
          files: { e: [{}, { own: "own four", other: "five" }] },
          user: "e",
          before: { own: "a copy of g, packaged", other: "h, packaged" },
          after: { own: "a copy of f, packaged", other: "h, packaged" },
          crash: "/e/crash",
          back: ["e", "e-own"],
        },
      ],
      [
        "the contract of an own need, for which the copy, which crashes, was made from another packaged file",
        {
          files: { e: [{}, { own: "own four", other: "five" }] },
          user: "e",
          before: { own: "a copy of g, packaged", other: "h, packaged" },
          after: { own: "a copy of f, packaged", other: "h, packaged" },
          crash: "/e/own",
          back: ["e", "e-own"],
        },
      ],
      [
        "a contract that moved, where the outside file of the device that gave it names that one anew",
        {
          files: {
            e: [{}, { own: "own three", other: "five", more: "six" }],
            g: [{ k: "four", l: "five" }],
            h: [{ k: "six" }, {}, "h2"],
          },
          user: "e",
          before: { own: "a copy of f, packaged", other: "g, outside", more: "h2, outside" },
          after: { own: "a copy of f, packaged", other: "h, packaged" },
          crash: "/e/other",
          back: ["e", "g", "h2"],
        },
      ],
      [
        "a need that names its port, to none, where the device that this names has left the rack",
        {
          more: "w",
          files: { w: [{}, { k: "seven at q.k" }] },
          user: "w",
          before: { k: "q, packaged" },
          after: { k: "RACK_LINK_DOWN" },
          crash: "/w/crash",
          back: ["w"],
        },
      ],
      // The packaged `c` gives no port of the name that `v` names.
      [
        "a need that names a port of a device which only the outside file calls so, to its packaged one",
        {
          more: "v",
          files: { c: [{ n: "one" }] },
          user: "v",
          before: { k: "c, outside" },
          after: { k: "c, packaged" },
          crash: "/v/k",
          back: ["c"],
        },
      ],
      // Nothing gives what the packaged `z` needs.
      [
        "a need that names its port, and another one then, in a rack that can't start without the outside files",
        {
          more: "y z",
          files: { y: [{}, { k: "one at c.m" }], z: [{}] },
          user: "y",
          before: { k: "c, packaged" },
          after: { k: "a, packaged" },
          crash: "/y/crash",
          back: ["y"],
        },
      ],
    ])(
      "%s",
      async (_, { crash, back, before, after, ...how }) => {
        const { files, user } = how;
        const { dir, cli, wires, crash: crashAt } = await runParts(how);
        // Everything that loads the code of a device file loads it in the form that the manifest
        // gives the file: here a child of its own each time, which the log names at debug.
        if ("f" in files) {
          const file = RegExp.escape(join(dir, "devices", "f.ts"));
          const readings = cli.output.match(
            new RegExp(`\\[${file}\\] debug process \\d+ started`, "g"),
          );
          // The outside file, and its packaged firmware.
          expect(readings?.length).toBe(2);
        }
        expect(await wires()).toEqual(before);
        expect(await crashAt(crash, back.length)).toEqual(back);
        expect(await wires()).toEqual(after);
        for (const device of back) expect((await statusOf(dir, device)).packaged).toBe(true);
        if (user !== "e") return;
        // The copy runs in the form that the manifest gives its file, also once it starts again.
        const copy = () => statusOf(dir, "e-own").then(({ form, state }) => [form, state]);
        expect((await copy())[0]).toBe("chassis");
        if ("f" in files) return;
        await ctl(dir, "restart", "e-own");
        expect(await copy()).toEqual(["chassis", "online"]);
        expect(await wires()).toEqual(after);
      },
      60_000,
    );

    test("but for one that they alone bring into a scanned rack, which goes back to its packaged firmware, until ctl reload brings its contract back", async () => {
      const files: Case["files"] = { g: [{ k: "four", l: "five" }], h: [{}] };
      const { dir, wires, crash } = await runParts({ files, user: "e" });
      expect(await wires()).toEqual({ own: "a copy of f, packaged", other: "g, outside" });
      expect(await crash("/e/other", 1)).toEqual(["g"]);
      expect((await statusOf(dir, "g")).packaged).toBe(true);
      expect(await wires()).toEqual({ own: "a copy of f, packaged", other: "RACK_NO_ROUTE" });
      await ctl(dir, "reload");
      expect(await wires()).toEqual({ own: "a copy of f, packaged", other: "g, outside" });
    }, 60_000);

    // The packaged file gives no needs for the configuration of `t1`, and those of `t2` for its own.
    test("also beside another device from the same file, whose packaged firmware can't give its needs", async () => {
      const sources = { "twin.ts": twinSource("outside") };
      const { dir, cli, wires, crash } = await runParts({
        files: {},
        sources,
        user: "t2",
        more: "t1 t2",
      });
      expect(cli.output.match(/warn \S+ can't fall back to its packaged firmware/g)).toEqual([
        "warn t1 can't fall back to its packaged firmware",
      ]);
      expect(await wires()).toEqual({ k: "a, packaged" });
      expect(await crash("/t2/crash", 1)).toEqual(["t2"]);
      expect((await statusOf(dir, "t2")).packaged).toBe(true);
      expect(await wires()).toEqual({ k: "a, packaged" });
    }, 60_000);

    // A device of the rack without the outside files can come from any file that the scan finds.
    test("and the log warns of packaged firmware that can't be read, also where no device runs its outside file", async () => {
      const { cli } = await runParts({ files: { z: [{}] }, user: "x", broken: "z" });
      expect(cli.output).toMatch(
        /warn packaged firmware that no device uses can't be read: \S*z\.ts: z is broken/,
      );
      expect(cli.output).not.toContain("can't fall back");
    }, 60_000);
  });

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

  // On Windows, a directory whose database is open can't be removed.
  // @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#which-value-holds
  // @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#an-edited-manifest
  test.skipIf(WINDOWS)(
    "runs with --no-watchdog over the manifest's watchdog, and has in its feed that it stopped watching a base directory that was removed",
    async () => {
      const dir = await baseDir();
      const token = "a token for the control port, long enough";
      const { cli } = await run(dir, {
        cwd: tmpdir(),
        env: { RACK_CONTROL_TOKEN: token, WATCHDOG: "30000" },
        flags: ["--watch", "--no-watchdog", "--control-port", "0"],
      });
      const [, address = ""] = await cli.waitFor(/control listening \{"address":"([^"]+)"/);
      await cli.waitFor(/watching .* for changes/);
      // rack ctl looks for a rack by its base directory, which is gone in the end.
      const read = async <T>(op: string): Promise<T> => {
        const response = await fetch(`${address}/v1/${op}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ args: [] }),
        });
        return ((await response.json()) as { value: T }).value;
      };
      const devices = await read<SlotStatus[]>("status");
      expect(devices.map((slot) => slot.watchdogs)).toEqual(devices.map(() => []));
      await rm(dir, { recursive: true });
      await cli.waitFor(/stopped watching/);
      const stopped = /^stopped watching \S+: it was removed$/;
      const events = await read<EventRecord[]>("events");
      expect(events.filter((event) => event.type === "log" && stopped.test(event.message))).toEqual(
        [expect.objectContaining({ level: "error" })],
      );
      expect(cli.output.split("stopped watching")).toHaveLength(2);
    },
    60_000,
  );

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
    // When asked to, it ends its process as it loads, as a crash in native code does.
    const ends = 'if (process.env.HELLO_ENDS !== undefined) process.kill(process.pid, "SIGKILL");';
    await chassisApp.write("devices/hello.ts", helloSource("packaged", { imports: ends }));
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

  // Everything that loads a device's code loads it in the device's form: once the files are built, a
  // start reads the packaged firmware of each outside file in that file's form, before any device
  // boots. For a chassis device, that is a child of its own, logged at debug with the file's path.
  // The start that then runs the packaged firmware reads it no other time.
  // @decision .agents/decisions/261210_082430-chassis-form.md#declaring-the-form
  // @decision .agents/decisions/261120_011627-single-executables.md#falling-back
  // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
  test.each(failures.filter(([, , code]) => code !== "RACK_SWAP_REJECTED"))(
    "runs the packaged firmware of a chassis device in a child when its outside file %s, which a start read in a child once, before any device booted",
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
      expect([what, readings?.length ?? 0]).toEqual([what, 1]);
      await stopInOrder(dir, cli);
    },
    60_000,
  );

  // The rack reads it in a child of its own before any device boots.
  // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
  test("starts from the outside file of a chassis device whose packaged firmware ends its process as it loads, and warns that it can't go back to it", async () => {
    const dir = await baseDir({ "devices/hello.ts": helloSource("outside") });
    const env = { ...chassisEnv, HELLO_ENDS: "1" };
    const { cli, url } = await run(dir, { env }, chassisExe);
    expect(await greet(url)).toEqual({ text: "Hello, world", from: "outside" });
    expect(cli.output).toMatch(
      /warn hello can't fall back to its packaged firmware: .*process \d+/,
    );
    const hello = await statusOf(dir, "hello");
    expect([hello.state, hello.packaged, hello.probationUntil]).toEqual([
      "online",
      undefined,
      undefined,
    ]);
    await stopInOrder(dir, cli);
  }, 60_000);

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
