/**
 * Tests for the `rack` command line.
 *
 * @decision .agents/decisions/261112_043034-device-api.md#command-line
 * @decision .agents/decisions/261115_222025-p0-api-details.md#command-line
 */
import { afterEach, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { lstat, rm, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { EventRecord, ReloadResult, SlotStatus } from "racku";
import { boundOf, OPERATION_TIMEOUT_MS, READ_TIMEOUT_MS, unanswered } from "../src/commands.ts";
import {
  Cli,
  FIXTURES,
  ROOT,
  type TempApp,
  tempApp,
  useControlDir,
  WINDOWS,
  waitFor,
} from "./fixtures/app.ts";

const MANIFEST = `import { rack, slot } from "racku";
import { httpPanel } from "racku/std";

export default rack("cli", {
  slots: {
    1: slot("./devices/counter.ts"),
    3: slot("./devices/web.ts"),
    4: httpPanel({ port: 0, routes: { "/web/*": "web.http" } }),
  },
});
`;

const apps: TempApp[] = [];
const processes: Cli[] = [];
useControlDir();

afterEach(async () => {
  await Promise.all(processes.splice(0).map((cli) => cli.stop()));
  await Promise.all(apps.splice(0).map((app) => app.remove()));
});

async function app(manifest = MANIFEST): Promise<TempApp> {
  const created = await tempApp(["connectors.ts", "devices"], FIXTURES);
  apps.push(created);
  await created.write("rack.ts", manifest);
  return created;
}

function run(args: string[], cwd: string, env?: Record<string, string>): Cli {
  const cli = new Cli(args, cwd, env);
  processes.push(cli);
  return cli;
}

async function greeting(url: string): Promise<string> {
  return (await fetch(new URL("/web/greeting", url))).text();
}

describe("rack start", () => {
  // @doc docs/guides/running.md#the-rack-command
  // @doc docs/guides/running.md#windows
  // @doc docs/reference/cli.md#commands
  test("starts the rack in rack.ts, serves the panel, and shuts down in order on SIGINT", async () => {
    const { dir } = await app();
    const cli = run(["start"], dir);
    const url = await cli.panelUrl();
    expect(await greeting(url)).toBe("hello");
    cli.kill("SIGINT");
    expect(await cli.exited()).toBe(0);
    const panel = cli.output.indexOf("[rack] info http-panel powered off");
    const web = cli.output.indexOf("[rack] info web powered off");
    const counter = cli.output.indexOf("[rack] info counter powered off");
    expect(panel).toBeGreaterThan(-1);
    expect(web).toBeGreaterThan(panel);
    expect(counter).toBeGreaterThan(web);
    expect(cli.output).toContain("[rack] info rack cli stopped");
  });

  // @doc docs/guides/running.md#a-layout-that-follows-data
  // @doc docs/guides/running.md#running-a-rack-from-another-program
  // @doc docs/guides/updates.md#hot-swaps-cold-swaps-and-restarts
  // @doc docs/guides/updates.md#changed-plans-and-edited-manifests
  test("rack ctl reload replaces a device whose file changed, and doesn't read an edited manifest", async () => {
    const created = await app();
    const cli = run(["start"], created.dir);
    const url = await cli.panelUrl();
    await cli.waitFor(/control listening/);
    await created.write("rack.ts", MANIFEST.replace('"/web/*"', '"/web/greeting"'));
    const reload = run(["ctl", "reload"], created.dir);
    expect(await reload.exited()).toBe(0);
    expect(JSON.parse(reload.output)).toEqual([]);
    // The panel still routes all of /web, as the manifest the rack started with says.
    expect((await fetch(new URL("/web/echo", url))).status).toBe(200);

    const source = await created.read("devices/web.ts");
    await created.write("devices/web.ts", source.replace('"hello"', '"hello again"'));
    const again = run(["ctl", "reload"], created.dir);
    expect(await again.exited()).toBe(0);
    expect(JSON.parse(again.output)).toEqual([
      expect.objectContaining({ device: "web", mode: "hot" }),
    ]);
    expect(await greeting(url)).toBe("hello again");
  });

  // Windows has no SIGTERM.
  // @decision .agents/decisions/261118_015204-windows.md#differences-the-readme-states
  test.skipIf(WINDOWS)("shuts down on SIGTERM too", async () => {
    const { dir } = await app();
    const cli = run(["start", "rack.ts"], dir);
    await cli.panelUrl();
    cli.kill("SIGTERM");
    expect(await cli.exited()).toBe(0);
  });

  // README.md, "Running a rack" and "Windows". Only Windows sends SIGBREAK.
  // @decision .agents/decisions/261118_015204-windows.md#changes-to-the-rack
  test.skipIf(!WINDOWS)(
    "on Windows, Ctrl-Break stops rack start and rack dev in order",
    async () => {
      const { dir } = await app();
      for (const command of ["start", "dev"]) {
        const cli = run([command], dir);
        await cli.panelUrl();
        cli.kill("SIGBREAK");
        expect(await cli.exited()).toBe(0);
        expect(cli.output).toContain("[rack] info rack cli stopped");
      }
    },
  );

  // @doc docs/reference/cli.md#exit-codes
  test("a second signal during shutdown exits at once with code 1", async () => {
    const created = await app(`import { rack, slot } from "racku";
export default rack("slow", {
  slots: { 1: slot("./devices/lifecycle.ts", { config: { slowDeactivateMs: 5000 } }) },
});
`);
    const cli = run(["start"], created.dir);
    await cli.waitFor(/rack slow started/);
    const startedAt = Date.now();
    cli.kill("SIGINT");
    await cli.waitFor(/"hook":"deactivate"/);
    cli.kill("SIGINT");
    expect(await cli.exited()).toBe(1);
    expect(Date.now() - startedAt).toBeLessThan(4_000);
  });

  // @doc docs/reference/cli.md#exit-codes
  test("exits with code 1 when the rack fails to start", async () => {
    const created = await app(`import { rack, slot } from "racku";
export default rack("broken", { slots: { 1: slot("./devices/missing.ts") } });
`);
    const cli = run(["start"], created.dir);
    expect(await cli.exited()).toBe(1);
    expect(cli.output).toContain("rack: RACK_MANIFEST:");
  });

  // @doc docs/reference/cli.md#exit-codes
  test("exits with code 1 when the manifest cannot be loaded", async () => {
    const { dir } = await app();
    const cli = run(["start", "nowhere.ts"], dir);
    expect(await cli.exited()).toBe(1);
    expect(cli.output).toContain("rack: cannot load");
  });

  // @doc docs/reference/cli.md#exit-codes
  test("prints usage and exits with code 2 for an unknown command", async () => {
    const { dir } = await app();
    const cli = run(["launch"], dir);
    expect(await cli.exited()).toBe(2);
    expect(cli.output).toContain("usage: rack <start|dev>");
  });
});

/** The name of the PATH variable, which Windows spells `Path`. */
const PATH = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";

/** Removes a link to a directory, and never what it points to. */
async function removeLink(path: string): Promise<void> {
  try {
    await lstat(path);
  } catch {
    // Never created: nothing links anywhere.
    return;
  }
  try {
    await unlink(path);
  } catch {
    // Windows removes a link to a directory as a directory, which rmdir does without recursing.
    await rmdir(path);
  }
}

/** A program that runs a rack and is killed in a test. */
const HOST_PROGRAM = join(FIXTURES, "host-program.ts");

describe("configuration from the program", () => {
  // @doc docs/guides/running.md#running-a-rack-from-another-program
  test("a manifest takes values from the environment that the program gives the rack", async () => {
    const created = await app(MANIFEST.replace("port: 0", "port: Number(process.env.PANEL_PORT)"));
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = String(server.port);
    await server.stop(true);
    const cli = run(["start"], created.dir, { PANEL_PORT: port });
    expect(new URL(await cli.panelUrl()).port).toBe(port);
  });
});

/**
 * A device that logs a `bigint`, a warning, circular details, details longer than the bound of a
 * device's log data, and a `Buffer`, which JSON writes by its own `toJSON`.
 */
const NOISY = `import { device } from "racku";

export default device({
  model: "noisy",
  activate(ctx) {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    ctx.log.info("big", { value: 2n ** 64n });
    ctx.log.warn("a warning");
    ctx.log.info("circular", loop);
    ctx.log.info("too much", { text: "x".repeat(5_000) });
    ctx.log.info("bytes", Buffer.from([1, 2, 3]));
    // Text that a client could choose, which would forge a line of a text log.
    ctx.log.info("forged\\n[rack] error everything failed \\u001b[31mred");
  },
});
`;

/** A rack of {@link CHATTY} alone. */
const CHATTY_MANIFEST = `import { rack, slot } from "racku";

export default rack("chatty", { slots: { 1: slot("./devices/chatty.ts") } });
`;

/** A device that logs 1,600 entries at `info` as it powers on. */
const CHATTY = `import { device } from "racku";

export default device({
  model: "chatty",
  powerOn(ctx) {
    for (let i = 0; i < 1_600; i++) ctx.log.info(\`line \${i}\`);
  },
});
`;

/**
 * A device that logs a boxed BigInt, and whose deactivate fails with data that JSON can't write,
 * which the rack's entry `<device>: deactivate failed` carries.
 */
const BOXED = `import { device, RackError } from "racku";

export default device({
  model: "boxed",
  activate(ctx) {
    ctx.log.info("boxed", { value: Object(2n ** 64n) });
  },
  deactivate() {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    throw new RackError("RACK_HOOK_FAILED", "deactivate failed with a loop", loop);
  },
});
`;

// @decision .agents/decisions/261118_173838-running-under-another-program.md#tests
describe("running under another program", () => {
  // @doc docs/guides/running.md#running-a-rack-from-another-program
  // @doc docs/reference/cli.md#flags-of-rack-start-and-rack-dev
  test("with --stop-on-stdin-close, rack start and rack dev stop in order with code 0 when their input closes", async () => {
    const { dir } = await app();
    for (const command of ["start", "dev"]) {
      const cli = run([command, "--stop-on-stdin-close"], dir);
      expect(await greeting(await cli.panelUrl())).toBe("hello");
      await cli.closeInput();
      expect(await cli.exited()).toBe(0);
      expect(cli.output).toContain("[rack] info standard input closed");
      const panel = cli.output.indexOf("[rack] info http-panel powered off");
      expect(panel).toBeGreaterThan(-1);
      expect(cli.output.indexOf("[rack] info rack cli stopped")).toBeGreaterThan(panel);
    }
  });

  // Starting a program that starts a rack takes longer than Bun's default 5 s on Windows.
  // @doc docs/guides/running.md#running-a-rack-from-another-program
  test("a rack with --stop-on-stdin-close stops in order when the program that runs it is killed", async () => {
    const { dir } = await app();
    const cli = join(ROOT, "src", "cli.ts");
    const host = new Cli([], dir, {}, [
      process.execPath,
      HOST_PROGRAM,
      cli,
      "start",
      "--stop-on-stdin-close",
    ]);
    processes.push(host);
    const pid = Number((await host.waitFor(/child pid (\d+)/))[1]);
    try {
      await host.panelUrl();
      host.process.kill("SIGKILL");
      await host.waitFor(/\[rack\] info rack cli stopped/, 20_000);
      // The rack shares the program's output, which ends once the rack has exited too.
      await host.ended;
      expect(host.output).toContain("[rack] info standard input closed");
      expect(host.output).toContain("[rack] info http-panel powered off");
    } finally {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // The rack has exited, as it should.
      }
    }
  }, 30_000);

  // @doc docs/reference/cli.md#flags-of-rack-start-and-rack-dev
  test("without --stop-on-stdin-close, closing standard input changes nothing", async () => {
    const { dir } = await app();
    const cli = new Cli(["start"], dir, {}, undefined, "pipe");
    processes.push(cli);
    const url = await cli.panelUrl();
    await cli.closeInput();
    await Bun.sleep(500);
    expect(await greeting(url)).toBe("hello");
    expect(cli.process.exitCode).toBeNull();
  });

  // @doc docs/guides/running.md#running-a-rack-from-another-program
  // @doc docs/reference/cli.md#flags-of-rack-start-and-rack-dev
  // @doc docs/reference/reports.md#the-log
  test("--log json writes each entry as one line of JSON on stdout, warnings included", async () => {
    const created = await app(
      MANIFEST.replace("4: httpPanel", '2: slot("./devices/noisy.ts"),\n    4: httpPanel'),
    );
    await created.write("devices/noisy.ts", NOISY);
    const cli = run(["start", "--log", "json"], created.dir);
    await cli.waitFor(/"message":"control listening"/);
    cli.kill("SIGINT");
    expect(await cli.exited()).toBe(0);
    const entries = cli.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    // Bun's toMatchObject writes asymmetric matchers into the object it checks, so the types are
    // checked one by one.
    for (const entry of entries) {
      expect([typeof entry.time, typeof entry.level, typeof entry.message]).toEqual([
        "number",
        "string",
        "string",
      ]);
    }
    const listening = entries.find(
      (entry) => entry.message === "listening" && entry.device === "http-panel",
    );
    expect(listening).toBeDefined();
    const url = new URL((listening?.data as { url: string } | undefined)?.url ?? "");
    expect(url.port).not.toBe("0");
    expect(entries).toContainEqual(
      expect.objectContaining({ device: "noisy", data: { value: "18446744073709551616n" } }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({ device: "noisy", level: "warn", message: "a warning" }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({ device: "noisy", message: "circular", data: "[object Object]" }),
    );
    // Details longer than the bound are cut, and a Buffer is written by its own toJSON.
    // @decision .agents/decisions/261211_073412-device-log-data.md#tests
    const tooMuch = entries.find((entry) => entry.message === "too much");
    expect(tooMuch).toEqual({
      time: tooMuch?.time,
      level: "info",
      device: "noisy",
      message: "too much",
      cut: true,
    });
    expect(entries).toContainEqual(
      expect.objectContaining({
        device: "noisy",
        message: "bytes",
        data: { type: "Buffer", data: [1, 2, 3] },
      }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({
        device: "noisy",
        message: "forged\n[rack] error everything failed \u001b[31mred",
      }),
    );
    expect(entries).toContainEqual(expect.objectContaining({ message: "rack cli started" }));
    const control = entries.find((entry) => entry.message === "control listening");
    expect(typeof (control?.data as { address?: unknown } | undefined)?.address).toBe("string");
    expect(entries).toContainEqual(expect.objectContaining({ message: "rack cli stopped" }));
  });

  // @doc docs/reference/cli.md#flags-of-rack-start-and-rack-dev
  // @doc docs/reference/reports.md#errors-in-reports
  // @decision .agents/decisions/261210_222701-error-data-in-reports.md#tests
  test("--log json writes a boxed BigInt as its digits and n, and keeps the code and message of an error whose data JSON can't write", async () => {
    const created = await app(
      MANIFEST.replace("4: httpPanel", '2: slot("./devices/boxed.ts"),\n    4: httpPanel'),
    );
    await created.write("devices/boxed.ts", BOXED);
    const cli = run(["start", "--log", "json"], created.dir);
    await cli.waitFor(/"message":"rack cli started"/);
    cli.kill("SIGINT");
    expect(await cli.exited()).toBe(0);
    const entries = cli.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(entries).toContainEqual(
      expect.objectContaining({
        device: "boxed",
        message: "boxed",
        data: { value: "18446744073709551616n" },
      }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: "boxed: deactivate failed",
        data: {
          error: {
            code: "RACK_HOOK_FAILED",
            message: "deactivate failed with a loop",
            data: "[object Object]",
          },
        },
      }),
    );
  });

  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261122_011655-security-review-fixes.md#code-loading-and-the-files-the-rack-writes
  test("a text log escapes control characters, so that each entry stays one line", async () => {
    const created = await app(
      MANIFEST.replace("4: httpPanel", '2: slot("./devices/noisy.ts"),\n    4: httpPanel'),
    );
    await created.write("devices/noisy.ts", NOISY);
    const cli = run(["start"], created.dir);
    await cli.waitFor(/control listening/);
    cli.kill("SIGINT");
    expect(await cli.exited()).toBe(0);
    const lines = cli.output.split("\n");
    expect(lines).toContain("[noisy] info forged\\n[rack] error everything failed \\u001b[31mred");
    expect(lines.some((line) => line.startsWith("[rack] error everything failed"))).toBe(false);
  });

  // @doc docs/reference/cli.md#flags-of-rack-start-and-rack-dev
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261211_073412-device-log-data.md#tests
  test("a text log writes (data cut) for details that the rack cut, and data that JSON can't write as its text in quotes", async () => {
    const created = await app(
      MANIFEST.replace("4: httpPanel", '2: slot("./devices/noisy.ts"),\n    4: httpPanel'),
    );
    await created.write("devices/noisy.ts", NOISY);
    const cli = run(["start"], created.dir);
    await cli.waitFor(/control listening/);
    cli.kill("SIGINT");
    expect(await cli.exited()).toBe(0);
    const lines = cli.output.split("\n");
    expect(lines).toContain("[noisy] info too much (data cut)");
    expect(lines).toContain('[noisy] info circular "[object Object]"');
    expect(lines).toContain('[noisy] info bytes {"type":"Buffer","data":[1,2,3]}');
    expect(lines).toContain('[noisy] info big {"value":"18446744073709551616n"}');
  });

  // @doc docs/reference/cli.md#exit-codes
  test("an unknown --log format is a usage error, with code 2", async () => {
    const { dir } = await app();
    const cli = run(["start", "--log", "xml"], dir);
    expect(await cli.exited()).toBe(2);
    expect(cli.output).toContain("usage: rack");
    expect(cli.stdout).toBe("");
  });

  // @doc docs/reference/cli.md#flags-of-rack-start-and-rack-dev
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261223_192543-log-budget.md#the-option
  test.each(["start", "dev"])(
    "rack %s takes from --log-limit how many entries of one level an instance logs in 10 seconds",
    async (command) => {
      const created = await app(CHATTY_MANIFEST);
      await created.write("devices/chatty.ts", CHATTY);
      const cli = run([command, "--log-limit", "1500"], created.dir);
      await cli.waitFor(/control listening/);
      cli.kill("SIGINT");
      expect(await cli.exited()).toBe(0);
      const lines = cli.output.split("\n").filter((line) => line.startsWith("[chatty] "));
      expect(lines.filter((line) => line.startsWith("[chatty] info line "))).toHaveLength(1_500);
      expect(lines.at(-1)).toBe(
        '[chatty] warn dropped 100 info entries {"level":"info","entries":100}',
      );
    },
  );

  // @doc docs/reference/cli.md#exit-codes
  test("a --log-limit below 1,000, or one that isn't an integer, is a usage error, with code 2", async () => {
    const { dir } = await app();
    for (const limit of ["999", "1000.5", "many"]) {
      const cli = run(["start", `--log-limit=${limit}`], dir);
      expect(await cli.exited()).toBe(2);
      expect(cli.output).toContain("[--log-limit <entries>]");
      expect(cli.stdout).toBe("");
    }
  });

  // @doc docs/reference/cli.md#flags-of-rack-start-and-rack-dev
  // @doc docs/reference/cli.md#exit-codes
  test("a stop during a shutdown that rack ctl stop began ends it at once with code 1", async () => {
    const created = await app(`import { rack, slot } from "racku";
export default rack("slow", {
  slots: { 1: slot("./devices/lifecycle.ts", { config: { slowDeactivateMs: 5000 } }) },
});
`);
    const cli = run(["start", "--stop-on-stdin-close"], created.dir);
    await cli.waitFor(/control listening/);
    const startedAt = Date.now();
    const ctl = run(["ctl", "stop"], created.dir);
    expect(await ctl.exited()).toBe(0);
    await cli.waitFor(/"hook":"deactivate"/);
    await cli.closeInput();
    expect(await cli.exited()).toBe(1);
    expect(Date.now() - startedAt).toBeLessThan(4_000);
    expect(cli.output).toContain(
      "rack: standard input closed, exiting without finishing the shutdown",
    );
  });
});

describe("the rack bin", () => {
  // In an app that depends on racku, the package's `rack` command runs the CLI.
  // @decision .agents/decisions/261118_015204-windows.md#changes-to-the-repository-and-the-tests
  // @doc README.md#quick-start
  test("runs the CLI through what bun link writes to node_modules/.bin", async () => {
    const created = await app();
    // bun link records the package in Bun's global directory: one inside the app spares the
    // user's own.
    const bunInstall = join(created.dir, ".bun");
    const env = { ...process.env, BUN_INSTALL: bunInstall };
    // The links that bun link makes into this repository.
    const links = [
      join(bunInstall, "install", "global", "node_modules", "racku"),
      join(created.dir, "node_modules", "racku"),
    ];
    try {
      expect(Bun.spawnSync([process.execPath, "link"], { cwd: ROOT, env }).exitCode).toBe(0);
      const linked = Bun.spawnSync([process.execPath, "link", "racku"], {
        cwd: created.dir,
        env,
      });
      expect(linked.exitCode).toBe(0);
      // A symlink to src/cli.ts, or on Windows a shim that runs it with bun.
      const bin = join(created.dir, "node_modules", ".bin", WINDOWS ? "rack.exe" : "rack");
      const cli = new Cli(
        [],
        created.dir,
        // The bin runs `bun` from PATH; use the Bun that runs the tests.
        { [PATH]: `${dirname(process.execPath)}${delimiter}${process.env[PATH] ?? ""}` },
        [bin, "start"],
      );
      processes.push(cli);
      const url = await cli.panelUrl();
      expect(await greeting(url)).toBe("hello");
      cli.kill("SIGINT");
      expect(await cli.exited()).toBe(0);
    } finally {
      // One by one, so that removing the app can never follow them into this repository.
      for (const link of links) await removeLink(link);
    }
  });
});

// @doc docs/guides/running.md#hot-reload-with-rack-dev
describe("rack dev", () => {
  // @doc docs/guides/running.md#running-a-rack-from-another-program
  test("swaps a device after its file changes", async () => {
    const created = await app();
    const cli = run(["dev"], created.dir);
    const url = await cli.panelUrl();
    await cli.waitFor(/watching /);
    expect(await greeting(url)).toBe("hello");

    const source = await created.read("devices/web.ts");
    await created.write("devices/web.ts", source.replace('"hello"', '"hello again"'));
    await cli.waitFor(/\[rack\] info web swapped/);
    expect(await greeting(url)).toBe("hello again");
    expect(cli.output).not.toContain("counter swapped");
  });

  // README.md, "Running a rack": rack dev applies an edited manifest without a restart.
  // @decision .agents/decisions/261116_233956-cold-swaps-and-restarts.md#applying-a-changed-plan
  // @doc docs/guides/updates.md#changed-plans-and-edited-manifests
  test("applies an edited manifest without a restart", async () => {
    const created = await app();
    const cli = run(["dev"], created.dir);
    const url = await cli.panelUrl();
    await cli.waitFor(/watching /);
    expect((await fetch(new URL("/web/echo", url))).status).toBe(200);
    // Narrow the route to one path: the panel's configuration changed, so the rack replaces the
    // panel, which keeps its port; the device keeps serving the path, and the panel stops
    // routing the rest of /web to it.
    await created.write("rack.ts", MANIFEST.replace('"/web/*"', '"/web/greeting"'));
    await cli.waitFor(/the manifest changed; applying it/);
    await cli.waitFor(/\[rack\] info http-panel swapped/);
    expect(await greeting(url)).toBe("hello");
    const echo = await fetch(new URL("/web/echo", url));
    expect([echo.status, await echo.json()]).toEqual([
      404,
      { code: "RACK_NO_ROUTE", message: "no route matches" },
    ]);
    expect(cli.output).not.toMatch(/(web|counter) swapped/);
  });

  // The manifest and the files that it names are saved one after the other, in any order.
  // @doc docs/guides/updates.md#changed-plans-and-edited-manifests
  test("applies an edited manifest that names a device file which isn't there yet, once it is", async () => {
    const created = await app();
    const cli = run(["dev"], created.dir);
    await cli.panelUrl();
    await cli.waitFor(/watching /);
    const last = '    1: slot("./devices/counter.ts"),\n';
    expect(MANIFEST).toContain(last);
    await created.write(
      "rack.ts",
      MANIFEST.replace(last, `${last}    9: slot("./devices/late.ts"),\n`),
    );
    await cli.waitFor(/reload failed: .*late\.ts/);
    await created.write(
      "devices/late.ts",
      'import { device } from "racku";\nexport default device({ model: "late", powerOn: () => ({}) });\n',
    );
    await cli.waitFor(/\[rack\] info late plugged in at U9/);
  });

  // An edited manifest is bundled before rack dev imports it again, and keeps the import.meta of
  // its own file, as it had when the rack started.
  test("applies an edited manifest that reads a file next to it", async () => {
    const manifest = (comment: string) => `import { readFileSync } from "node:fs";
import { rack, slot } from "racku";
import { httpPanel } from "racku/std";
${comment}
const routes = JSON.parse(readFileSync(new URL("./routes.json", import.meta.url), "utf8"));
const { url, dir, dirname, path, filename } = {
  url: import.meta.url,
  dir: import.meta.dir,
  dirname: import.meta.dirname,
  path: import.meta.path,
  filename: import.meta.filename,
};
console.log("import.meta", JSON.stringify({ url, dir, dirname, path, filename }));

export default rack("cli", {
  slots: {
    1: slot("./devices/counter.ts"),
    3: slot("./devices/web.ts"),
    4: httpPanel({ port: 0, routes: { [routes.web]: "web.http" } }),
  },
});
`;
    const created = await app(manifest(""));
    await created.write("routes.json", JSON.stringify({ web: "/web/*" }));
    const cli = run(["dev"], created.dir);
    const url = await cli.panelUrl();
    await cli.waitFor(/watching /);
    expect((await fetch(new URL("/web/echo", url))).status).toBe(200);

    await created.write("routes.json", JSON.stringify({ web: "/web/greeting" }));
    await created.write("rack.ts", manifest("// Edited: the routes come from routes.json."));
    await cli.waitFor(/\[rack\] info http-panel swapped|reload failed/);
    expect(cli.output).not.toContain("reload failed");
    expect((await fetch(new URL("/web/echo", url))).status).toBe(404);
    expect(await greeting(url)).toBe("hello");

    // The paths of the manifest's own file, at the start and after the edit. Compared as real
    // paths, since a temporary directory can lie behind a symlink, as on macOS.
    const source = realpathSync(join(created.dir, "rack.ts"));
    const here = [source, dirname(source), dirname(source), source, source];
    const seen = [...cli.output.matchAll(/^import\.meta (.*)$/gm)].map(([, json = ""]) => {
      const meta = JSON.parse(json) as Record<string, string>;
      const paths = [
        fileURLToPath(meta.url ?? ""),
        meta.dir,
        meta.dirname,
        meta.path,
        meta.filename,
      ];
      return paths.map((path) => realpathSync(path ?? ""));
    });
    expect(seen).toEqual([here, here]);
  });

  // @doc docs/guides/running.md#a-layout-that-follows-data
  test("doesn't read the manifest again when only a file that it reads changes", async () => {
    const created = await app(`import { readFileSync } from "node:fs";
import { rack, slot } from "racku";
import { httpPanel } from "racku/std";

const routes = JSON.parse(readFileSync(new URL("./routes.json", import.meta.url), "utf8"));

export default rack("cli", {
  slots: {
    1: slot("./devices/counter.ts"),
    3: slot("./devices/web.ts"),
    4: httpPanel({ port: 0, routes: { [routes.web]: "web.http" } }),
  },
});
`);
    await created.write("routes.json", JSON.stringify({ web: "/web/*" }));
    const cli = run(["dev"], created.dir);
    const url = await cli.panelUrl();
    await cli.waitFor(/watching /);
    expect((await fetch(new URL("/web/echo", url))).status).toBe(200);
    await created.write("routes.json", JSON.stringify({ web: "/web/greeting" }));
    await cli.waitFor(/reload: no firmware changed/);
    expect(cli.output).not.toContain("the manifest changed");
    expect((await fetch(new URL("/web/echo", url))).status).toBe(200);
  });

  // The watch began once the rack ran, so a file that changed after the rack had read it, while the
  // rest of the rack started, stayed without effect until another change came.
  test("applies what changes while the rack starts, a device file and the manifest, once the rack runs", async () => {
    const manifest = (slots: string) => `import { rack, slot } from "racku";

export default rack("cli", { slots: { ${slots} } });
`;
    // Its powerOn waits for a file in a directory whose changes don't count.
    const slow = (version: string) => `import { existsSync } from "node:fs";
import { join } from "node:path";
import { device } from "racku";

export default device({
  model: "slow",
  powerOn: async (ctx) => {
    ctx.log.info("${version} starts");
    while (!existsSync(join(ctx.baseDir, ".test", "go"))) await Bun.sleep(10);
    return {};
  },
});
`;
    const created = await app(manifest('1: slot("./devices/slow.ts")'));
    await created.write("devices/slow.ts", slow("first"));
    const cli = run(["dev"], created.dir);
    await cli.waitFor(/first starts/);
    await created.write("devices/slow.ts", slow("second"));
    await created.write(
      "rack.ts",
      manifest('1: slot("./devices/slow.ts"), 2: slot("./devices/counter.ts")'),
    );
    // Longer than a reload waits after a change, so that this one waits for the rack alone.
    await Bun.sleep(500);
    expect(cli.output).not.toMatch(/watching|the manifest changed/);
    await created.write(".test/go", "");
    await cli.waitFor(/watching .* for changes/);
    await cli.waitFor(/\[rack\] info slow swapped/);
    expect(cli.output).toContain("second starts");
    expect(cli.output).toContain("counter plugged in at U2");
  });

  test("ignores changes under node_modules and dot directories", async () => {
    const created = await app();
    const cli = run(["dev"], created.dir);
    await cli.panelUrl();
    await cli.waitFor(/watching /);
    await created.write(".cache/state.txt", "x");
    await created.write("node_modules/.scratch.txt", "x");
    await Bun.sleep(500);
    expect(cli.output).not.toContain("reload:");
    await created.write("notes.txt", "x");
    await cli.waitFor(/reload: no firmware changed/);
  });

  // Bun 1.4.4 reports the removal of a watched directory without a file name on Linux, which
  // ended rack dev at once with code 1 when its watcher took every name for a string; on macOS,
  // only the parent's watch reports it.
  // @decision .agents/decisions/261120_221450-watching-outside-files.md#failure-modes
  // @decision .agents/decisions/261121_034144-watching-the-parent-directory.md
  test("stops watching when its base directory is removed, and still stops in order", async () => {
    const created = await app();
    // Run from elsewhere, since a system may refuse to remove a process's working directory.
    const cli = run(["dev", join(created.dir, "rack.ts"), "--stop-on-stdin-close"], tmpdir());
    await cli.panelUrl();
    await cli.waitFor(/watching /);
    await rm(created.dir, { recursive: true, force: true });
    await cli.waitFor(/\[rack\] error stopped watching .*: it was removed/);
    await cli.closeInput();
    expect(await cli.exited()).toBe(0);
    expect(cli.output).toContain("rack cli stopped");
    // Longer than the wait for the log, so that a failure prints the rack's output.
  }, 30_000);

  test("reports a device that fails to build and keeps serving", async () => {
    const created = await app();
    const cli = run(["dev"], created.dir);
    const url = await cli.panelUrl();
    await cli.waitFor(/watching /);
    await created.write("devices/web.ts", "export default device({ model: ;\n");
    await cli.waitFor(/swap of web failed: firmware build failed/);
    expect(await greeting(url)).toBe("hello");
  });
});

// @doc docs/guides/racks.md#options-that-tune-the-rack
// @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#tests
describe("the options that a manifest gives", () => {
  /** A manifest, whose rack gets these options. */
  const tuned = (options: string, manifest = MANIFEST) =>
    manifest.replace(" slots: {", ` options: ${options}, slots: {`);

  /** What `rack ctl` prints for the rack of an app, parsed. */
  async function ctl<T>(dir: string, ...args: string[]): Promise<T> {
    const cli = run(["ctl", ...args], dir);
    expect(await cli.exited()).toBe(0);
    return JSON.parse(cli.output) as T;
  }

  /** The timeouts of the devices' watchdogs, each device's in a list. */
  const watchdogs = async (dir: string) =>
    (await ctl<SlotStatus[]>(dir, "status")).map((device) =>
      device.watchdogs.map(({ timeout }) => timeout),
    );

  // @doc docs/reference/cli.md#flags-of-rack-start-and-rack-dev
  // @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#which-value-holds
  test("lose to --no-watchdog and --log-limit under rack start, whose log says so, and can come from the environment", async () => {
    const options = "{ watchdog: Number(process.env.WATCHDOG), logLimit: 2_000 }";
    const created = await app(tuned(options, CHATTY_MANIFEST));
    await created.write("devices/chatty.ts", CHATTY);
    const flags = ["--no-watchdog", "--log-limit", "1500"];
    const cli = run(["start", ...flags], created.dir, { WATCHDOG: "30000" });
    await cli.waitFor(/control listening/);
    expect(await watchdogs(created.dir)).toEqual([[]]);
    expect(cli.output).toContain(
      "[rack] info the manifest's options: watchdog 30000, logLimit 2000; replaced at the start: watchdog 0, logLimit 1500 {",
    );
    const said = cli.output.split("\n").filter((line) => line.startsWith("[chatty] info line "));
    expect(said).toHaveLength(1_500);
  });

  // @doc docs/reference/cli.md#commands
  // @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#which-value-holds
  test("give rack plan its hookTimeout, and a wrong value ends rack plan and rack compile with code 1", async () => {
    const created = await app(tuned("{ hookTimeout: 300 }", CHATTY_MANIFEST));
    await created.write("devices/chatty.ts", `await Bun.sleep(60_000);\n${CHATTY}`);
    const plan = run(["plan"], created.dir);
    expect(await plan.exited()).toBe(1);
    expect(plan.output).toContain("timed out after 300 ms");
    await created.write("rack.ts", tuned("{ watchdog: 5 }"));
    for (const command of ["plan", "compile"]) {
      const cli = run([command], created.dir);
      expect(await cli.exited()).toBe(1);
      expect(cli.output).toContain("rack cli: options.watchdog must be 0 or at least 1000 ms");
    }
  });

  // @doc docs/guides/running.md#hot-reload-with-rack-dev
  // @doc docs/guides/updates.md#changed-plans-and-edited-manifests
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#an-edited-manifest
  test("hold under rack dev until it restarts: an edit of them, or a wrong value, holds back what changes after it until it is taken back, but not rack ctl reload, and the feed says so once until it changes", async () => {
    const options = "{ watchdog: 30_000 }";
    const created = await app(tuned(options));
    const { dir } = created;
    const cli = run(["dev"], dir);
    const url = await cli.panelUrl();
    await cli.waitFor(/watching /);
    expect(await watchdogs(dir)).toEqual([[30_000], [30_000], [30_000]]);
    /** Writes a file, and waits until the console says `line` once more. */
    const change = async (path: string, content: string, line: string) => {
      const count = () => cli.output.split(line).length;
      const before = count();
      await created.write(path, content);
      await waitFor(() => count() > before, 15_000);
    };
    const wrong = "reload failed: rack cli: options.watchdog must be 0 or at least 1000 ms";
    const refused =
      "reload failed: restart the rack to change its options: watchdog from 30000 to 45000";
    const swapped = (device: string) => `[rack] info ${device} swapped`;

    await change("rack.ts", tuned("{ watchdog: 5 }"), wrong);
    const narrow = MANIFEST.replace('"/web/*"', '"/web/greeting"');
    await change("rack.ts", tuned("{ watchdog: 45_000 }", narrow), refused);
    const web = (await created.read("devices/web.ts")).replace('"hello"', '"hello again"');
    await change("devices/web.ts", web, refused);
    expect([await greeting(url), cli.output.includes(swapped("web"))]).toEqual(["hello", false]);

    // The manifest that the rack holds routes all of /web still.
    expect(await ctl<ReloadResult[]>(dir, "reload")).toEqual([
      expect.objectContaining({ device: "web", mode: "hot" }),
    ]);
    expect(await greeting(url)).toBe("hello again");
    expect((await fetch(new URL("/web/echo", url))).status).toBe(200);

    await change("rack.ts", tuned(options, narrow), swapped("http-panel"));
    expect((await fetch(new URL("/web/echo", url))).status).toBe(404);

    await change("rack.ts", tuned("{ watchdog: 45_000 }", narrow), refused);
    const said = (await ctl<EventRecord[]>(dir, "events")).flatMap((event) =>
      event.type === "log" ? [event.message] : [],
    );
    expect(said.filter((message) => message.startsWith("reload"))).toEqual([
      wrong,
      refused,
      refused,
    ]);
    expect(said.filter((message) => /watching|the manifest changed/.test(message))).toEqual([]);
  }, 60_000);
});

describe("rack ctl", () => {
  // @doc docs/reference/cli.md#operations-of-rack-ctl
  // @doc docs/reference/cli.md#flags-of-rack-ctl
  // @doc docs/reference/cli.md#exit-codes
  // @decision .agents/decisions/261124_055114-rack-dashboard.md#the-rack-keeps-its-recent-events
  test("rack ctl events takes --after <seq>, a whole number of 0 or more, and no other words", async () => {
    const { dir } = await app();
    const wrong = [
      ["--after", "x"],
      ["--after", "-1"],
      ["--after", "1.5"],
      ["--after", "1e3"],
      ["--after"],
      ["counter"],
    ];
    const runs = wrong.map((args) => run(["ctl", "events", ...args], dir));
    for (const [index, ctl] of runs.entries()) {
      expect([wrong[index], await ctl.exited()]).toEqual([wrong[index], 2]);
      expect(ctl.output).toContain("rack ctl events [--after <seq>]");
    }
    // A whole number gets past the command line to the rack, of which none runs here.
    for (const after of ["0", "42"]) {
      const ctl = run(["ctl", "events", "--after", after], dir);
      expect(await ctl.exited()).toBe(1);
      expect(ctl.output).toContain("no running rack has the base directory");
    }
  });

  // @doc docs/reference/cli.md#flags-of-rack-ctl
  // @decision .agents/decisions/261122_011655-security-review-fixes.md#the-management-endpoint-and-rack-ctl
  test("rack ctl sends its operation and token to the endpoint directly, never through a proxy that HTTP_PROXY names", async () => {
    const { dir } = await app();
    const token = "t".repeat(43);
    const heard: (string | null)[] = [];
    const endpoint = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        heard.push(request.headers.get("authorization"));
        return Response.json({ ok: true, value: [] });
      },
    });
    const proxied: string[] = [];
    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        proxied.push(request.url);
        return new Response(null, { status: 502 });
      },
    });
    try {
      const through = `http://127.0.0.1:${proxy.port}`;
      const ctl = run(["ctl", "status", "--url", endpoint.url.origin], dir, {
        RACK_CONTROL_TOKEN: token,
        HTTP_PROXY: through,
        http_proxy: through,
        NO_PROXY: "",
        no_proxy: "",
      });
      expect(await ctl.exited()).toBe(0);
      expect(JSON.parse(ctl.output)).toEqual([]);
      expect(heard).toEqual([`Bearer ${token}`]);
      expect(proxied).toEqual([]);
    } finally {
      await endpoint.stop(true);
      await proxy.stop(true);
    }
  });

  // @doc docs/reference/limits.md#rack-ctl
  // @doc docs/reference/cli.md#operations-of-rack-ctl
  // @decision .agents/decisions/261124_100151-after-the-dashboard-review.md#rack-ctl-waits-within-bounds
  test("rack ctl waits within its bounds alone, past Bun's idle timeout of fetch, for a read and an operation", async () => {
    const { dir } = await app();
    // An endpoint that answers after 10 s, which Bun's idle timeout of 1 s, about 8 s in steps,
    // would have cut.
    const endpoint = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        await Bun.sleep(10_000);
        return Response.json({ ok: true, value: [] });
      },
    });
    try {
      const env = { RACK_CONTROL_TOKEN: "t".repeat(43), BUN_CONFIG_HTTP_IDLE_TIMEOUT: "1" };
      const read = run(["ctl", "status", "--url", endpoint.url.origin], dir, env);
      const operation = run(["ctl", "reload", "--url", endpoint.url.origin], dir, env);
      expect([await read.exited(), await operation.exited()]).toEqual([0, 0]);
      expect([JSON.parse(read.output), JSON.parse(operation.output)]).toEqual([[], []]);
    } finally {
      await endpoint.stop(true);
    }

    // The bounds, and what rack ctl says when the rack didn't answer within one.
    expect([boundOf("status"), boundOf("events"), boundOf("reload"), boundOf("stop")]).toEqual([
      READ_TIMEOUT_MS,
      READ_TIMEOUT_MS,
      OPERATION_TIMEOUT_MS,
      OPERATION_TIMEOUT_MS,
    ]);
    expect(unanswered("metrics", READ_TIMEOUT_MS)).toBe(
      "the rack didn't answer metrics within 60 s",
    );
    expect(unanswered("reload", OPERATION_TIMEOUT_MS)).toBe(
      "the rack didn't answer reload within 10 min; it may still run, and rack ctl history will show its outcome",
    );
  }, 30_000);
});
