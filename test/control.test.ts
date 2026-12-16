/**
 * Tests for the management endpoint and `rack ctl`: a Unix socket guarded by file permissions,
 * loopback TCP guarded by a token, and the operations of the rack handle behind both.
 *
 * @decision .agents/decisions/261117_005821-management-endpoint.md#transports
 * @decision .agents/decisions/261117_005821-management-endpoint.md#the-unix-socket
 * @decision .agents/decisions/261117_005821-management-endpoint.md#the-tcp-endpoint
 * @decision .agents/decisions/261117_005821-management-endpoint.md#the-protocol
 * @decision .agents/decisions/261117_005821-management-endpoint.md#the-command
 * @decision .agents/decisions/261118_015210-ci-with-windows.md#decision
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#the-management-endpoint
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#rack-ctl-and-the-dashboards-server
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, stat, symlink, unlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import {
  type EventRecord,
  RackError,
  type RackHandle,
  type RackMetrics,
  type ReloadResult,
  type SlotStatus,
  slot,
  type UpdateRecord,
} from "racku";
import { ctlText } from "../src/commands.ts";
import { type ControlFile, controlPaths, controlTransport, openControl } from "../src/control.ts";
import { rackLog } from "../src/rack.ts";
import {
  Cli,
  CONTROL_DIR,
  errorOf,
  FIXTURES,
  ROOT,
  type TempApp,
  tempApp,
  useControlDir,
  useRacks,
} from "./fixtures/app.ts";

const startRack = useRacks();
useControlDir();

/** Windows has no Unix sockets and no file modes; tests that need them skip it. */
const WINDOWS = process.platform === "win32";

// In-process racks use the same runtime directory as the rack processes the tests start.
let savedRuntime: string | undefined;
beforeAll(() => {
  savedRuntime = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = CONTROL_DIR;
});
afterAll(() => {
  if (savedRuntime === undefined) delete process.env.XDG_RUNTIME_DIR;
  else process.env.XDG_RUNTIME_DIR = savedRuntime;
});

const apps: TempApp[] = [];
const processes: Cli[] = [];
afterEach(async () => {
  await Promise.all(processes.splice(0).map((cli) => cli.stop()));
  await Promise.all(apps.splice(0).map((app) => app.remove()));
});

const MANIFEST = `import { rack, slot } from "racku";

export default rack("ctl", { slots: { 1: slot("./devices/counter.ts") } });
`;

async function app(): Promise<TempApp> {
  const created = await tempApp(["connectors.ts", "devices"], FIXTURES);
  apps.push(created);
  await created.write("rack.ts", MANIFEST);
  return created;
}

function run(args: string[], cwd: string, env: Record<string, string> = {}): Cli {
  const cli = new Cli(args, cwd, env);
  processes.push(cli);
  return cli;
}

/**
 * A rack's status as a pattern: the watchdogs' feed times move between two reads.
 *
 * @decision .agents/decisions/261117_062959-watchdog.md#configuration-and-observation
 */
function statusOf(running: { status(): SlotStatus[] }): unknown {
  return running.status().map((device) => ({
    ...device,
    watchdogs: device.watchdogs.map((watchdog) => ({ ...watchdog, lastFed: expect.any(Number) })),
  }));
}

async function mode(path: string): Promise<string> {
  return ((await stat(path)).mode & 0o777).toString(8);
}

/** Sends one raw HTTP request, so that tests control every header, Host included. */
async function raw(url: string, request: string): Promise<number> {
  const { hostname, port } = new URL(url);
  const response = await new Promise<string>((resolve, reject) => {
    let text = "";
    Bun.connect({
      hostname,
      port: Number(port),
      socket: {
        open: (socket) => {
          socket.write(request);
        },
        data: (_socket, chunk) => {
          text += chunk.toString();
        },
        close: () => resolve(text),
        error: (_socket, error) => reject(error),
      },
    }).catch(reject);
  });
  return Number(/^HTTP\/1\.1 (\d+)/.exec(response)?.[1]);
}

/**
 * Returns a function that posts an operation to the endpoint of the rack whose base directory is
 * `dir`, over the platform's default transport: the Unix socket, or on Windows loopback TCP with
 * the token from the control file. The file is read here, so each post goes out at once.
 *
 * @decision .agents/decisions/261118_015204-windows.md#changes-to-the-repository-and-the-tests
 */
async function endpointOf(
  dir: string,
): Promise<(op: string, args: unknown[]) => Promise<Response>> {
  const paths = controlPaths(dir);
  if (!WINDOWS) {
    return (op, args) =>
      fetch(`http://localhost/v1/${op}`, {
        method: "POST",
        unix: paths.socket,
        body: JSON.stringify({ args }),
      });
  }
  const { url, token } = (await Bun.file(paths.file).json()) as ControlFile;
  return (op, args) =>
    fetch(`${url}/v1/${op}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ args }),
    });
}

describe.skipIf(WINDOWS)("the Unix socket", () => {
  // README.md, "Managing a running rack".
  // @doc docs/guides/managing.md#rack-ctl
  // @doc docs/guides/managing.md#who-can-connect
  // @doc docs/reference/reports.md#events
  // @decision .agents/decisions/261124_055114-rack-dashboard.md#the-rack-keeps-its-recent-events
  test("rack start opens a socket only its user can use, and rack ctl operates the rack through it", async () => {
    const created = await app();
    const rack = run(["start"], created.dir);
    await rack.waitFor(/control listening/);
    const paths = controlPaths(created.dir);
    expect([await mode(paths.dir), await mode(paths.socket)]).toEqual(["700", "600"]);

    const status = run(["ctl", "status"], created.dir);
    expect(await status.exited()).toBe(0);
    expect(JSON.parse(status.output)).toEqual([
      expect.objectContaining({ name: "counter", state: "online" }),
    ]);

    const restart = run(["ctl", "restart", "counter"], created.dir);
    expect(await restart.exited()).toBe(0);
    expect(JSON.parse(restart.output)).toEqual([
      expect.objectContaining({ device: "counter", mode: "restart" }),
    ]);

    const history = run(["ctl", "history", "counter"], created.dir);
    expect(await history.exited()).toBe(0);
    expect(JSON.parse(history.output)[0]).toMatchObject({ cause: "restart", ok: true });

    // The feed holds the start and the restart, numbered from 1 without gaps.
    const events = run(["ctl", "events"], created.dir);
    expect(await events.exited()).toBe(0);
    const records = JSON.parse(events.output) as { seq: number }[];
    expect(records.map((record) => record.seq)).toEqual(records.map((_, index) => index + 1));
    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "log", message: "rack ctl started" }),
        expect.objectContaining({ type: "swap", device: "counter", mode: "restart" }),
      ]),
    );
    const newest = records.at(-1) as { seq: number };
    const after = run(["ctl", "events", "--after", String(newest.seq - 1)], created.dir);
    expect(await after.exited()).toBe(0);
    expect(JSON.parse(after.output)[0]).toEqual(newest);

    const stop = run(["ctl", "stop"], created.dir);
    expect(await stop.exited()).toBe(0);
    expect(await rack.exited()).toBe(0);
    expect(existsSync(paths.socket)).toBe(false);
  });

  // @doc docs/guides/managing.md#who-can-connect
  test("a stale socket is replaced, and a second rack refuses to start while one answers", async () => {
    const created = await app();
    const spec = { slots: { 1: slot("./devices/counter.ts") } };
    const paths = controlPaths(created.dir);
    await mkdir(paths.dir, { recursive: true });
    await chmod(paths.dir, 0o755);
    await Bun.write(paths.socket, "left over by a rack that crashed\n");
    const { running } = await startRack(spec, { baseDir: created.dir, control: true });
    // The directory existed with looser permissions; the rack narrowed them.
    expect(await mode(paths.dir)).toBe("700");
    const answer = await fetch("http://localhost/v1/status", {
      method: "POST",
      unix: paths.socket,
      body: JSON.stringify({ args: [] }),
    });
    expect(await answer.json()).toEqual({ ok: true, value: statusOf(running) });
    const second = await errorOf(startRack(spec, { baseDir: created.dir, control: true }));
    expect([second.code, second.message]).toEqual([
      "RACK_MANIFEST",
      expect.stringContaining("another rack already answers"),
    ]);
  });

  // README.md, "Managing a running rack". macOS's temporary directories are such paths: /var is a
  // symlink to /private/var.
  // @doc docs/guides/managing.md#rack-ctl
  test("rack ctl finds the rack when the two reach its base directory by different paths, such as a symlink", async () => {
    const created = await app();
    const link = `${created.dir}-link`;
    await symlink(created.dir, link);
    try {
      // The rack gets its base directory through the link; rack ctl run inside it, the real path.
      const rack = run(["start", join(link, "rack.ts")], FIXTURES);
      await rack.waitFor(/control listening/);
      const inside = run(["ctl", "status"], created.dir);
      expect(await inside.exited()).toBe(0);
      expect(JSON.parse(inside.output)).toEqual([expect.objectContaining({ name: "counter" })]);
      const stop = run(["ctl", "stop", "--dir", link], FIXTURES);
      expect(await stop.exited()).toBe(0);
      expect(await rack.exited()).toBe(0);
    } finally {
      await unlink(link);
    }
  });
});

// @doc docs/guides/managing.md#who-can-connect
describe("the TCP endpoint", () => {
  test("the TCP endpoint takes requests only with the token, and refuses requests a web page sends", async () => {
    const created = await app();
    const { running } = await startRack(
      { slots: { 1: slot("./devices/counter.ts") } },
      { baseDir: created.dir, control: { port: 0 } },
    );
    const paths = controlPaths(created.dir);
    if (!WINDOWS) expect(await mode(paths.file)).toBe("600");
    const { url, token } = (await Bun.file(paths.file).json()) as ControlFile;
    const post = (op: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${url}/v1/${op}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, ...headers },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
    expect(await (await post("status", { args: [] })).json()).toEqual({
      ok: true,
      value: statusOf(running),
    });
    expect((await fetch(`${url}/v1/status`, { method: "POST", body: "{}" })).status).toBe(401);
    expect((await post("status", {}, { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await post("status", {}, { origin: "https://example.com" })).status).toBe(403);
    const host = new URL(url).host;
    const foreign = `POST /v1/status HTTP/1.1\r\nHost: rebound.example:${new URL(url).port}\r\nAuthorization: Bearer ${token}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`;
    expect(await raw(url, foreign)).toBe(403);
    const own = foreign.replace(/Host: [^\r]+/, `Host: ${host}`);
    expect(await raw(url, own)).toBe(200);
    expect(
      (await fetch(`${url}/v1/status`, { headers: { authorization: `Bearer ${token}` } })).status,
    ).toBe(405);
    expect((await post("explode", { args: [] })).status).toBe(404);
    // A name that every object has is no operation either.
    expect((await post("constructor", { args: [] })).status).toBe(404);
    // Only Bearer <token> authenticates, not the token alone.
    expect((await post("status", { args: [] }, { authorization: token })).status).toBe(401);
    expect((await post("status", "not json")).status).toBe(400);
    expect((await post("swap", { args: [] })).status).toBe(400);
    expect(await (await post("swap", { args: ["ghost"] })).json()).toEqual({
      ok: false,
      error: { code: "RACK_NO_ROUTE", message: "no device named ghost" },
    });
    await running.stop();
    expect(existsSync(paths.file)).toBe(false);
  });

  // @doc docs/reference/cli.md#flags-of-rack-ctl
  // @decision .agents/decisions/261122_011655-security-review-fixes.md#the-management-endpoint-and-rack-ctl
  test("RACK_CONTROL_TOKEN sets the token, and rack ctl reaches a rack by --url with it or --token-file", async () => {
    const created = await app();
    const secret = "s".repeat(40);
    const rack = run(["start", "--control-port", "0"], created.dir, { RACK_CONTROL_TOKEN: secret });
    await rack.waitFor(/control listening/);
    const { url, token } = (await Bun.file(controlPaths(created.dir).file).json()) as ControlFile;
    expect(token).toBe(secret);
    const byEnv = run(["ctl", "status", "--url", url], FIXTURES, { RACK_CONTROL_TOKEN: secret });
    expect(await byEnv.exited()).toBe(0);
    expect(JSON.parse(byEnv.output)[0]).toMatchObject({ name: "counter" });
    // The token file's first line is the token.
    await created.write("token", `${secret}\nthe rest is ignored\n`);
    const byFile = run(
      ["ctl", "status", "--url", url, "--token-file", join(created.dir, "token")],
      FIXTURES,
    );
    expect(await byFile.exited()).toBe(0);
    await created.write("wrong", `${"w".repeat(40)}\n`);
    const wrong = run(
      ["ctl", "status", "--url", url, "--token-file", join(created.dir, "wrong")],
      FIXTURES,
    );
    expect(await wrong.exited()).toBe(1);
    expect(wrong.output).toContain("the rack answered 401");
    const none = run(["ctl", "status", "--url", url], FIXTURES, { RACK_CONTROL_TOKEN: "" });
    expect(await none.exited()).toBe(1);
    // No token goes on the command line, where every user on the machine can read it.
    const flag = run(["ctl", "status", "--url", url, "--token", secret], FIXTURES);
    expect(await flag.exited()).toBe(2);
    expect(flag.output).toContain("--token-file <file>");
  });

  // @doc docs/guides/managing.md#who-can-connect
  // @decision .agents/decisions/261122_011655-security-review-fixes.md#the-management-endpoint-and-rack-ctl
  test("a token of fewer than 32 characters, an empty one included, fails the start, naming its source", async () => {
    const created = await app();
    const spec = { slots: { 1: slot("./devices/counter.ts") } };
    const short = await errorOf(
      startRack(spec, { baseDir: created.dir, control: { port: 0, token: "x".repeat(31) } }),
    );
    expect([short.code, short.message]).toEqual([
      "RACK_MANIFEST",
      "the management endpoint's token from control.token has 31 characters; it needs 32 or more",
    ]);
    const empty = run(["start", "--control-port", "0"], created.dir, { RACK_CONTROL_TOKEN: "" });
    expect(await empty.exited()).toBe(1);
    expect(empty.output).toContain(
      "the management endpoint's token from RACK_CONTROL_TOKEN has 0 characters; it needs 32 or more",
    );
    expect(existsSync(controlPaths(created.dir).file)).toBe(false);
  });

  // @doc docs/reference/cli.md#flags-of-rack-ctl
  // @decision .agents/decisions/261122_011655-security-review-fixes.md#the-management-endpoint-and-rack-ctl
  test("rack ctl sends a control file's token only while the process that the file names runs", async () => {
    const created = await app();
    const paths = controlPaths(created.dir);
    // What listens on the port of a rack that ended, such as another user's program.
    const heard: (string | null)[] = [];
    const taker = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        heard.push(request.headers.get("authorization"));
        return Response.json({ ok: true, value: [] });
      },
    });
    try {
      const ended = Bun.spawn([process.execPath, "-e", ""]);
      await ended.exited;
      const file: ControlFile = { url: taker.url.origin, token: "t".repeat(43), pid: ended.pid };
      await mkdir(paths.dir, { recursive: true, mode: 0o700 });
      await Bun.write(paths.file, JSON.stringify(file));
      if (!WINDOWS) await unlink(paths.socket).catch(() => undefined);
      const ctl = run(["ctl", "status"], created.dir);
      expect(await ctl.exited()).toBe(1);
      // rack ctl names the directory where it runs by its real path, as macOS gives it.
      expect(ctl.output).toContain(
        `no running rack has the base directory ${realpathSync(created.dir)}`,
      );
      expect(heard).toEqual([]);
    } finally {
      await taker.stop(true);
      await unlink(paths.file).catch(() => undefined);
    }
  });
});

// @doc docs/guides/managing.md#who-can-connect
describe("transports by platform", () => {
  test("Linux and macOS default to the Unix socket, and Windows and --control-port to TCP", () => {
    expect(controlTransport(undefined, "linux")).toBe("unix");
    expect(controlTransport(undefined, "darwin")).toBe("unix");
    expect(controlTransport(undefined, "win32")).toBe("tcp");
    expect(controlTransport(0, "linux")).toBe("tcp");
  });

  // @doc docs/reference/cli.md#environment-variables
  test("the control file lives in the user's own state directory, never in the app", () => {
    const saved = {
      local: process.env.LOCALAPPDATA,
      runtime: process.env.XDG_RUNTIME_DIR,
      state: process.env.XDG_STATE_HOME,
    };
    try {
      process.env.LOCALAPPDATA = "C:\\Users\\ada\\AppData\\Local";
      expect(controlPaths("/app", "win32").dir).toContain("racku");
      expect(controlPaths("/app", "win32").dir.startsWith(process.env.LOCALAPPDATA)).toBe(true);
      process.env.XDG_RUNTIME_DIR = "/run/user/1000";
      expect(controlPaths("/app", "linux").dir).toBe("/run/user/1000/racku");
      delete process.env.XDG_RUNTIME_DIR;
      process.env.XDG_STATE_HOME = "/var/state/ada";
      expect(controlPaths("/app", "linux").dir).toBe("/var/state/ada/racku/control");
      delete process.env.XDG_STATE_HOME;
      expect(controlPaths("/app", "linux").dir).toContain(".local/state/racku/control");
      expect(controlPaths("/app", "linux").socket).not.toContain("/app/");
      // An empty or relative variable counts as unset, so the endpoint never lands where the
      // rack happens to start.
      // @decision .agents/decisions/261122_011655-security-review-fixes.md#the-management-endpoint-and-rack-ctl
      for (const value of ["", "relative/run"]) {
        process.env.XDG_RUNTIME_DIR = value;
        process.env.XDG_STATE_HOME = value;
        expect(controlPaths("/app", "linux").dir).toBe(
          posix.join(homedir(), ".local", "state", "racku", "control"),
        );
        process.env.LOCALAPPDATA = value;
        expect(controlPaths("/app", "win32").dir).toBe(
          win32.join(homedir(), "AppData", "Local", "racku", "control"),
        );
      }
    } finally {
      if (saved.local === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = saved.local;
      if (saved.state === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = saved.state;
      process.env.XDG_RUNTIME_DIR = saved.runtime ?? CONTROL_DIR;
    }
  });
});

// @doc docs/guides/managing.md#who-can-connect
// @decision .agents/decisions/261122_011655-security-review-fixes.md#the-management-endpoint-and-rack-ctl
describe.skipIf(WINDOWS)("a private control directory", () => {
  const spec = { slots: { 1: slot("./devices/counter.ts") } };
  /** Runs `body` with the control directory under a runtime directory of its own. */
  async function withRuntime(body: (runtime: string) => Promise<void>): Promise<void> {
    const runtime = await mkdtemp(join(tmpdir(), "racku-runtime-"));
    process.env.XDG_RUNTIME_DIR = runtime;
    try {
      await body(runtime);
    } finally {
      process.env.XDG_RUNTIME_DIR = CONTROL_DIR;
      await rm(runtime, { recursive: true, force: true });
    }
  }

  test("a control directory that is a link fails the start", async () => {
    const created = await app();
    await withRuntime(async (runtime) => {
      const elsewhere = join(runtime, "elsewhere");
      await mkdir(elsewhere, { mode: 0o700 });
      await symlink(elsewhere, join(runtime, "racku"));
      const failed = await errorOf(startRack(spec, { baseDir: created.dir, control: true }));
      expect([failed.code, failed.message]).toEqual([
        "RACK_MANIFEST",
        expect.stringContaining(
          `the control directory ${join(runtime, "racku")} is a symbolic link`,
        ),
      ]);
    });
  });

  test("a control directory of another user fails the start", async () => {
    const created = await app();
    const own = process.getuid?.() as number;
    const getuid = process.getuid;
    await withRuntime(async (runtime) => {
      // The rack sees itself as another user, as when someone else made the directory first.
      process.getuid = () => own + 1;
      try {
        const failed = await errorOf(startRack(spec, { baseDir: created.dir, control: true }));
        expect([failed.code, failed.message]).toEqual([
          "RACK_MANIFEST",
          expect.stringContaining(`${join(runtime, "racku")} belongs to the user ${own}`),
        ]);
      } finally {
        process.getuid = getuid;
      }
    });
  });

  test("an earlier rack's socket that accepts but doesn't answer within 5 s fails the start", async () => {
    const created = await app();
    await withRuntime(async () => {
      const paths = controlPaths(created.dir);
      await mkdir(paths.dir, { recursive: true, mode: 0o700 });
      // Accepts every connection, and never answers.
      const silent = Bun.listen({ unix: paths.socket, socket: { data() {} } });
      try {
        const started = performance.now();
        const failed = await errorOf(startRack(spec, { baseDir: created.dir, control: true }));
        expect([failed.code, failed.message]).toEqual([
          "RACK_MANIFEST",
          `a process accepted on ${paths.socket} but didn't answer within 5 s; stop it before starting this rack`,
        ]);
        expect(performance.now() - started).toBeGreaterThan(4_500);
      } finally {
        silent.stop(true);
      }
    });
  }, 15_000);
});

// @doc docs/guides/managing.md#the-protocol
describe("the protocol", () => {
  test("operations from the endpoint and from code run one at a time, in call order", async () => {
    const created = await app();
    const { running } = await startRack(
      {
        slots: {
          1: slot("./devices/busy.ts", { config: { activateDelayMs: 150 } }),
        },
      },
      { baseDir: created.dir, control: true },
    );
    const post = await endpointOf(created.dir);
    const fromCode = running.swap("busy");
    const fromEndpoint = post("restart", ["busy"]);
    await fromCode;
    expect(((await (await fromEndpoint).json()) as { ok: boolean }).ok).toBe(true);
    expect(running.history().map((record) => record.cause)).toEqual(["restart", "swap"]);
  });

  test("plug takes its slot spec as { source, name, config }", async () => {
    const created = await app();
    const { running } = await startRack(
      { slots: { 1: slot("./devices/counter.ts") } },
      { baseDir: created.dir, control: true },
    );
    const post = await endpointOf(created.dir);
    const answer = await post("plug", [3, { source: "./devices/counter.ts", name: "second" }]);
    expect(await answer.json()).toEqual({ ok: true, value: null });
    expect(running.status().map((s) => s.name)).toEqual(["counter", "second"]);
  });

  // An agent changes a running rack through the endpoint, which so plugs chassis devices too.
  // @decision .agents/decisions/261211_025602-chassis-details.md#the-management-endpoint
  // @decision .agents/decisions/261211_025602-chassis-details.md#tests
  test("plug takes form in its slot spec: chassis plugs a device in a child process of its own, and another form fails with RACK_MANIFEST, as slot() checks it", async () => {
    const created = await app();
    const { running } = await startRack(
      { slots: { 1: slot("./devices/counter.ts") } },
      { baseDir: created.dir, control: true },
    );
    const post = await endpointOf(created.dir);
    const answer = async (spec: Record<string, unknown>) =>
      (await post("plug", [5, spec])).json() as Promise<Record<string, unknown>>;
    const source = "./devices/counter.ts";
    expect(await answer({ source, name: "second", form: "chassis" })).toEqual({
      ok: true,
      value: null,
    });
    const second = running.status().find((s) => s.name === "second");
    expect([second?.u, second?.form, second?.state]).toEqual([5, "chassis", "online"]);
    expect(second?.pid).toBeGreaterThan(0);
    expect(second?.pid).not.toBe(process.pid);
    expect(await running.call("second.counter", "inc", undefined)).toBe(1);
    const refused = (message: string) => ({
      ok: false,
      error: { code: "RACK_MANIFEST", message },
    });
    expect(await answer({ source, name: "third", form: "process" })).toEqual(
      refused('form must be "sled" or "chassis", not "process"'),
    );
    expect(await answer({ source, name: "third", form: 1 })).toEqual(
      refused('form must be "sled" or "chassis", not a number'),
    );
    expect(await answer({ name: "third", form: "chassis" })).toEqual(
      refused("plug takes { source, name?, config?, form? }"),
    );
    expect(running.status().map((s) => [s.name, s.form ?? "sled"])).toEqual([
      ["counter", "sled"],
      ["second", "chassis"],
    ]);
  });

  // @doc docs/guides/managing.md#rack-ctl
  test("rack ctl reports when no rack runs for the directory", async () => {
    const created = await app();
    const ctl = run(["ctl", "status"], created.dir);
    expect(await ctl.exited()).toBe(1);
    expect(ctl.output).toContain("no running rack has the base directory");
  });
});

/** The error that the fixture device throws from activate, with a bigint, as answers hold it. */
const ACTIVATE = {
  code: "RACK_HOOK_FAILED",
  message: "activate failed with data",
  data: { count: "12345678901234567890n" },
};

/** A rack of the fixture device whose activate throws once each time a test arms it. */
async function armedRack(created: TempApp) {
  const armed = join(created.dir, "armed");
  const config = { failAt: "activate", kind: "bigint", armed };
  const { running } = await startRack(
    { slots: { 1: slot("./devices/error-data.ts", { name: "data", config }) } },
    { baseDir: created.dir, control: true },
  );
  const post = await endpointOf(created.dir);
  const answer = async (op: string, args: unknown[] = []) => {
    const response = await post(op, args);
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return {
    running,
    answer,
    arm: () => created.write("armed", "armed"),
    edit: async (version: number) => {
      const source = await created.read("devices/error-data.ts");
      await created.write(
        "devices/error-data.ts",
        `${source}\nexport const version = ${version};\n`,
      );
    },
  };
}

// @doc docs/guides/managing.md#the-protocol
// @doc docs/guides/managing.md#rack-ctl
describe("answers that are always JSON", () => {
  test("status, history, and a reload that ran answer their values, whatever a device's error holds", async () => {
    const created = await app();
    const { answer, arm, edit } = await armedRack(created);
    await arm();
    expect(await answer("swap", ["data"])).toEqual({
      status: 200,
      body: { ok: false, error: ACTIVATE },
    });
    const status = await answer("status");
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ ok: true, value: [{ name: "data", error: ACTIVATE }] });
    const history = await answer("history");
    expect(history.body).toMatchObject({
      ok: true,
      value: [{ device: "data", ok: false, error: ACTIVATE }],
    });
    await edit(2);
    await arm();
    // A reload that ran answers its results, its failures included, and never as failed.
    const reload = await answer("reload");
    expect(reload).toEqual({
      status: 200,
      body: {
        ok: true,
        value: [
          {
            device: "data",
            from: expect.any(String),
            to: expect.any(String),
            mode: "hot",
            error: ACTIVATE,
          },
        ],
      },
    });
  });

  test("a failed swap, plug, restart, and rollback answer HTTP 200 with their own code and message, which rack ctl prints", async () => {
    const created = await app();
    const { answer, arm, edit } = await armedRack(created);
    const failed = { status: 200, body: { ok: false, error: ACTIVATE } };
    await arm();
    expect(await answer("restart", ["data"])).toEqual(failed);
    const config = { failAt: "activate", kind: "bigint" };
    expect(
      await answer("plug", [5, { source: "./devices/error-data.ts", name: "plugged", config }]),
    ).toEqual(failed);
    await edit(2);
    expect(await answer("swap", ["data"])).toEqual({
      status: 200,
      body: { ok: true, value: null },
    });
    await arm();
    expect(await answer("rollback", ["data"])).toEqual(failed);
    await arm();
    const ctl = run(["ctl", "swap", "data"], created.dir);
    expect(await ctl.exited()).toBe(1);
    expect(ctl.output).toContain(`rack: ${ACTIVATE.code}: ${ACTIVATE.message}`);
    expect(ctl.output).not.toContain("the rack answered");
    expect(ctl.output).not.toContain("cut");
  });

  // Bun's error page and its exit code 1 came from an answer that the endpoint couldn't encode.
  test("a program that ran start({ control: true }) and a failed operation through the endpoint exits with code 0", async () => {
    const created = await app();
    await created.write(
      "program.ts",
      `import { rack, slot, start } from "racku";

const token = "t".repeat(40);
const armed = process.argv[2] as string;
let address = "";
const config = { failAt: "activate", kind: "bigint", armed };
const running = await start(rack("program", { slots: { 1: slot("./devices/error-data.ts", { name: "data", config }) } }), {
  baseDir: import.meta.dir,
  control: { port: 0, token },
  logger: (entry) => {
    if (entry.message === "control listening") address = (entry.data as { address: string }).address;
  },
});
await Bun.write(armed, "armed");
const answer = await fetch(address + "/v1/swap", {
  method: "POST",
  headers: { authorization: "Bearer " + token },
  body: JSON.stringify({ args: ["data"] }),
});
console.log("answered", answer.status, await answer.text());
await running.stop();
`,
    );
    const program = new Cli([], created.dir, {}, [
      process.execPath,
      join(created.dir, "program.ts"),
      join(created.dir, "armed"),
    ]);
    processes.push(program);
    expect(await program.exited()).toBe(0);
    expect(program.output).toContain(
      `answered 200 ${JSON.stringify({ ok: false, error: ACTIVATE })}`,
    );
  }, 30_000);
});

/** The token of the endpoints that the tests of the fallbacks open. */
const TOKEN = "t".repeat(40);

// @doc docs/guides/managing.md#the-protocol
// @doc docs/reference/errors.md#codes
// @doc docs/reference/reports.md#the-log
describe("the endpoint's fallbacks", () => {
  // rack start and rack dev open their endpoint outside the rack, and log through the rack's log.
  test("the log that rack start gives its endpoint reaches the rack's logger and its feed", async () => {
    const { running, rec } = await startRack({ slots: { 1: slot("./devices/probe.ts") } });
    const message = "the management endpoint failed to answer: a defect";
    rackLog(running)("error", message);
    expect(rec.logs).toContainEqual(expect.objectContaining({ level: "error", message }));
    expect(running.events().at(-1)).toMatchObject({ type: "log", level: "error", message });
    expect(() => rackLog({} as RackHandle)).toThrow("not a rack handle");
  });

  test("a result or an error that it can't write, and an exception that leaves its handler, are answered with JSON, and logged", async () => {
    const created = await app();
    const logged: string[] = [];
    // A stand-in for a rack, whose answers only a defect of racku would give.
    const handle = {
      status: () => [{ count: 1n }],
      swap: () => Promise.reject(new RackError("RACK_HOOK_FAILED", "swap failed", { count: 1n })),
      history: () => [],
    } as unknown as RackHandle;
    const control = await openControl(handle, {
      baseDir: created.dir,
      port: 0,
      token: TOKEN,
      stop: () => {},
      log: (level, message) => logged.push(`${level}: ${message}`),
    });
    const post = async (op: string, args: unknown[] = []) => {
      const response = await fetch(`${control.address}/v1/${op}`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ args }),
      });
      return {
        status: response.status,
        type: response.headers.get("content-type"),
        body: (await response.json()) as unknown,
      };
    };
    try {
      // The operation ran: its result is answered null, cut.
      expect(await post("status")).toMatchObject({
        status: 200,
        body: { ok: true, value: null, cut: true },
      });
      expect(logged).toEqual([
        "error: the management endpoint couldn't write the result of status: JSON.stringify cannot serialize BigInt.",
      ]);
      // An error that JSON can't write, through a defect: its code and message alone, cut.
      const once = spyOn(Response, "json").mockImplementationOnce(() => {
        throw new TypeError("a defect");
      });
      let error: Awaited<ReturnType<typeof post>>;
      try {
        error = await post("swap", ["x"]);
      } finally {
        once.mockRestore();
      }
      expect(error).toMatchObject({
        status: 200,
        body: { ok: false, error: { code: "RACK_HOOK_FAILED", message: "swap failed", cut: true } },
      });
      expect(logged[1]).toBe(
        "error: the management endpoint couldn't write the error of swap: a defect",
      );
      // An exception that leaves the handler: HTTP 500 with a JSON error, not Bun's page.
      const always = spyOn(Response, "json").mockImplementation(() => {
        throw new TypeError("another defect");
      });
      let failed: Awaited<ReturnType<typeof post>>;
      try {
        failed = await post("history");
      } finally {
        always.mockRestore();
      }
      const message =
        "the management endpoint failed to answer: another defect; an operation may have run, and rack ctl history shows its outcome";
      expect(failed.status).toBe(500);
      expect(failed.type).toContain("application/json");
      expect(failed.body).toEqual({ ok: false, error: { code: "RACK_INVALID_OUTPUT", message } });
      expect(logged.slice(2)).toEqual([
        "error: the management endpoint couldn't write the result of history: another defect",
        `error: ${message}`,
      ]);
      // The endpoint answers the next request.
      expect(await post("history")).toMatchObject({ status: 200, body: { ok: true, value: [] } });
    } finally {
      await control.close();
    }
  });

  // The Unix socket is the endpoint by default on Linux and macOS, and has its own server.
  test.skipIf(WINDOWS)(
    "on the Unix socket, an exception that leaves its handler is answered with JSON, and logged",
    async () => {
      const created = await app();
      const logged: string[] = [];
      const handle = { history: () => [] } as unknown as RackHandle;
      const control = await openControl(handle, {
        baseDir: created.dir,
        stop: () => {},
        log: (level, message) => logged.push(`${level}: ${message}`),
      });
      const socket = controlPaths(created.dir).socket;
      expect(control.address).toBe(`unix:${socket}`);
      const post = async (op: string) => {
        const response = await fetch(`http://localhost/v1/${op}`, {
          method: "POST",
          unix: socket,
          body: JSON.stringify({ args: [] }),
        });
        return {
          status: response.status,
          type: response.headers.get("content-type"),
          body: (await response.json()) as unknown,
        };
      };
      try {
        const always = spyOn(Response, "json").mockImplementation(() => {
          throw new TypeError("a defect");
        });
        let failed: Awaited<ReturnType<typeof post>>;
        try {
          failed = await post("history");
        } finally {
          always.mockRestore();
        }
        const message =
          "the management endpoint failed to answer: a defect; an operation may have run, and rack ctl history shows its outcome";
        expect(failed.status).toBe(500);
        expect(failed.type).toContain("application/json");
        expect(failed.body).toEqual({ ok: false, error: { code: "RACK_INVALID_OUTPUT", message } });
        expect(logged).toEqual([
          "error: the management endpoint couldn't write the result of history: a defect",
          `error: ${message}`,
        ]);
        expect(await post("history")).toMatchObject({ status: 200, body: { ok: true, value: [] } });
      } finally {
        await control.close();
      }
    },
  );

  // start() opens the endpoint of the control option with the rack's own log.
  test("the endpoint that start() opens logs its defects in the rack's log and its feed", async () => {
    const created = await app();
    const { running, rec } = await startRack(
      { slots: { 1: slot("./devices/counter.ts") } },
      { baseDir: created.dir, control: { port: 0, token: TOKEN } },
    );
    const listening = rec.logs.find((entry) => entry.message === "control listening");
    const address = (listening?.data as { address?: string } | undefined)?.address;
    const once = spyOn(Response, "json").mockImplementationOnce(() => {
      throw new TypeError("a defect");
    });
    let answer: Response;
    try {
      answer = await fetch(`${address}/v1/status`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ args: [] }),
      });
    } finally {
      once.mockRestore();
    }
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ ok: true, value: null, cut: true });
    const message = "the management endpoint couldn't write the result of status: a defect";
    expect(rec.logs).toContainEqual(expect.objectContaining({ level: "error", message }));
    expect(running.events()).toContainEqual(
      expect.objectContaining({ type: "log", level: "error", message }),
    );
  });

  // rack start opens its endpoint outside the rack, with rackLog(); a preload gives it a defect:
  // Response.json throws once, for the first result that is a list.
  test("the endpoint that rack start opens logs its defects in the rack's log and its feed", async () => {
    const created = await app();
    await created.write(
      "defect.ts",
      `const json = Response.json.bind(Response);
let armed = true;
Response.json = ((body: unknown, init?: ResponseInit) => {
  const value = (body as { value?: unknown } | null)?.value;
  if (armed && Array.isArray(value)) {
    armed = false;
    throw new TypeError("a defect");
  }
  return json(body, init);
}) as typeof Response.json;
`,
    );
    const rack = new Cli([], created.dir, {}, [
      process.execPath,
      "--preload",
      join(created.dir, "defect.ts"),
      join(ROOT, "src", "cli.ts"),
      "start",
    ]);
    processes.push(rack);
    await rack.waitFor(/control listening/);
    const status = run(["ctl", "status"], created.dir);
    expect(await status.exited()).toBe(0);
    expect(status.stdout.trim()).toBe("null");
    expect(status.output).toContain(
      "rack: the rack ran status, but couldn't write its result; the rack's log says why",
    );
    const message = "the management endpoint couldn't write the result of status: a defect";
    await rack.waitFor(/the management endpoint couldn't write the result of status: a defect/);
    const events = run(["ctl", "events"], created.dir);
    expect(await events.exited()).toBe(0);
    expect(JSON.parse(events.stdout)).toContainEqual(
      expect.objectContaining({ type: "log", level: "error", message }),
    );
  }, 30_000);

  // @doc docs/reference/cli.md#operations-of-rack-ctl
  test("rack ctl prints the code and message of an HTTP 500, and a line on standard error for a cut result or a cut error", async () => {
    const stand = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        switch (new URL(request.url).pathname) {
          case "/v1/status":
            return Response.json(
              {
                ok: false,
                error: { code: "RACK_INVALID_OUTPUT", message: "the endpoint failed to answer" },
              },
              { status: 500 },
            );
          case "/v1/reload":
            return Response.json({ ok: true, value: null, cut: true });
          default:
            return Response.json({
              ok: false,
              error: {
                code: "RACK_SWAP_REJECTED",
                message: "the start of a long message…",
                cut: true,
              },
            });
        }
      },
    });
    try {
      const url = stand.url.origin;
      const env = { RACK_CONTROL_TOKEN: TOKEN };
      const status = run(["ctl", "status", "--url", url], FIXTURES, env);
      expect(await status.exited()).toBe(1);
      expect(status.output).toContain(
        "rack: the rack answered 500 Internal Server Error: RACK_INVALID_OUTPUT: the endpoint failed to answer",
      );
      const reload = run(["ctl", "reload", "--url", url], FIXTURES, env);
      expect(await reload.exited()).toBe(0);
      expect(reload.stdout.trim()).toBe("null");
      expect(reload.output).toContain(
        "rack: the rack ran reload, but couldn't write its result; the rack's log says why",
      );
      const swap = run(["ctl", "swap", "data", "--url", url], FIXTURES, env);
      expect(await swap.exited()).toBe(1);
      expect(swap.output).toContain("rack: RACK_SWAP_REJECTED: the start of a long message…");
      expect(swap.output).toContain(
        "rack: the rack cut this error: it dropped its data, or the end of its message",
      );
    } finally {
      await stand.stop(true);
    }
  });
});

/** A chain of arrays of one element each, `depth` deep. */
function chain(depth: number): unknown[] {
  let link: unknown[] = [];
  for (let level = 1; level < depth; level++) link = [link];
  return link;
}

/** A tuple of `N` elements, whose length counts the levels that {@link Fits} has left. */
type Levels<N extends number, L extends unknown[] = []> = L["length"] extends N
  ? L
  : Levels<N, [...L, unknown]>;

/**
 * Whether the arrays and objects of a type nest no deeper than the length of `Left`, the value
 * itself at the first level: exactly `true` or `false`, and `false` when one member of a union
 * nests deeper. Free-form data, typed `unknown`, such as an error's or a log entry's, stands
 * apart: `rack ctl` prints it compactly below the eighth level.
 */
type Fits<T, Left extends unknown[]> = false extends EachFits<T, Left> ? false : true;

/**
 * {@link Fits} for each member of a union apart, as a conditional type on a bare type parameter
 * distributes: `boolean` for a union of which some members fit and others don't, to which `true`
 * could be assigned, so {@link Fits} makes it `false`.
 */
type EachFits<T, Left extends unknown[]> = unknown extends T
  ? true
  : T extends string | number | boolean | null | undefined
    ? true
    : Left extends [unknown, ...infer Rest]
      ? T extends readonly (infer Item)[]
        ? Fits<Item, Rest>
        : false extends { [K in keyof T]-?: Fits<T[K], Rest> }[keyof T]
          ? false
          : true
      : false;

/**
 * racku's own reports, which `rack ctl` prints, nest eight levels at most, so that it prints them
 * as `JSON.stringify(value, null, 2)` does. The type check fails when one comes to nest deeper,
 * such as one kind of the records of `events()`, a union.
 *
 * @decision .agents/decisions/261211_073412-device-log-data.md#what-rack-ctl-prints
 */
const REPORTS_FIT: [
  Fits<SlotStatus[], Levels<8>>,
  Fits<RackMetrics, Levels<8>>,
  Fits<UpdateRecord[], Levels<8>>,
  Fits<EventRecord[], Levels<8>>,
  Fits<ReloadResult[], Levels<8>>,
] = [true, true, true, true, true];

/**
 * The deepest of them take all eight levels: `status()` down to the certificates of a stuck
 * thread's listeners, and `metrics()` down to the error codes of a member's streams.
 */
const DEEPEST: [Fits<SlotStatus[], Levels<7>>, Fits<RackMetrics, Levels<7>>] = [false, false];

/**
 * The records of `events()` as they would be if a field nine levels deep came to the records of
 * one kind, `power`, alone: {@link Fits} holds them too deep for eight levels, though the other
 * kinds fit.
 */
type DeeperPower =
  | Exclude<EventRecord, { type: "power" }>
  | (Extract<EventRecord, { type: "power" }> & { deeper: [[[[[[[number]]]]]]] });

/**
 * Whether two types are the same, compared whole and not member by member, so that `boolean` is
 * neither `true` nor `false`.
 */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/**
 * So the type check of {@link REPORTS_FIT} fails for a report of which one kind nests deeper. It
 * compares the results with {@link Same}, since `false` and `true` could each be assigned to the
 * `boolean` that a {@link Fits} that distributed over the union would give.
 */
const ONE_KIND_DEEPER: [
  Same<Fits<DeeperPower[], Levels<8>>, false>,
  Same<Fits<DeeperPower[], Levels<9>>, true>,
] = [true, true];

// @doc docs/reference/cli.md#operations-of-rack-ctl
// @decision .agents/decisions/261211_073412-device-log-data.md#what-rack-ctl-prints
// @decision .agents/decisions/261211_073412-device-log-data.md#tests
describe("what rack ctl prints", () => {
  test("rack ctl history and rack ctl events print data nested 2,000 deep as JSON that parses to the endpoint's answer, at most ten times as long", async () => {
    const created = await app();
    const armed = join(created.dir, "armed");
    // The slot's short name, and the entry's short message, leave the feed's record of 4,096
    // characters room for the arrays whole.
    const { running } = await startRack(
      { slots: { 1: slot("./devices/log-data.ts", { name: "n", config: { armed } }) } },
      { baseDir: created.dir, control: true },
    );
    await created.write("armed", "armed");
    // The device's activate logs the arrays, and throws RACK_HOOK_FAILED with them.
    expect((await errorOf(running.swap("n"))).code).toBe("RACK_HOOK_FAILED");
    const nested = JSON.stringify(chain(2_000));
    const error = running.history()[0]?.error;
    expect(error).toMatchObject({ code: "RACK_HOOK_FAILED", message: "nested" });
    expect(JSON.stringify(error?.data)).toBe(nested);
    const record = running.events().find((each) => each.type === "log" && each.device === "n");
    expect(JSON.stringify(record?.type === "log" ? record.data : undefined)).toBe(nested);
    // The rack has nothing more to report once the swap failed.
    await Bun.sleep(100);
    const post = await endpointOf(created.dir);
    for (const op of ["history", "events"]) {
      const answer = (await (await post(op, [])).json()) as { ok: boolean; value: unknown };
      expect(answer.ok).toBe(true);
      const ctl = run(["ctl", op], created.dir);
      expect(await ctl.exited()).toBe(0);
      const compact = JSON.stringify(answer.value);
      expect(JSON.stringify(JSON.parse(ctl.stdout))).toBe(compact);
      expect(ctl.stdout.length).toBeLessThanOrEqual(10 * compact.length);
    }
  });

  test("its printer prints 300 records of such data, and racku's own reports as JSON.stringify(value, null, 2) does", () => {
    expect(REPORTS_FIT).toEqual([true, true, true, true, true]);
    expect(DEEPEST).toEqual([false, false]);
    expect(ONE_KIND_DEEPER).toEqual([true, true]);
    const record: UpdateRecord = {
      seq: 1,
      time: 1_765_000_000_000,
      device: "n",
      mode: "hot",
      cause: "swap",
      from: "aaaa1111",
      to: "bbbb2222",
      ok: false,
      error: { code: "RACK_HOOK_FAILED", message: "nested", data: chain(2_000) },
    };
    const history = Array.from({ length: 300 }, (_, index) => ({ ...record, seq: 300 - index }));
    const compact = JSON.stringify(history);
    const printed = ctlText(JSON.parse(compact));
    expect(JSON.stringify(JSON.parse(printed))).toBe(compact);
    expect(printed.length).toBeLessThan(18 * compact.length);
    // Each record, its error, and the levels of its data down to the eighth, one to a line: the
    // data is at the fourth level, and its arrays from the ninth on are written compactly.
    expect(printed.startsWith('[\n  {\n    "seq": 300,\n')).toBe(true);
    const levels = [4, 5, 6, 7, 8].map((level) => `${"  ".repeat(level - 1)}[`);
    expect(printed.includes(`"data": [\n${levels.slice(1).join("\n")}\n${"  ".repeat(8)}[[[`)).toBe(
      true,
    );

    const certificate = { subject: "CN=one.test", serverName: "one.test", notAfter: 1 };
    const listener = {
      url: "https://127.0.0.1:3443/",
      certificates: [certificate],
      requests: 1,
      webSockets: 0,
    };
    const status: SlotStatus[] = [
      {
        name: "panel",
        model: "http-panel",
        u: 1,
        height: 1,
        state: "degraded",
        firmware: "aaaa1111",
        source: "/srv/app/devices/panel.ts",
        packaged: true,
        inFlight: 1,
        crashes: 1,
        owner: "web",
        hotplug: true,
        knownGood: "aaaa1111",
        probationUntil: 2,
        watchdogs: [{ name: "event loop", timeout: 10_000, lastFed: 3 }],
        stuck: [{ firmware: "bbbb2222", since: 4, listeners: [listener] }],
        error: { code: "RACK_DEVICE_FAULT", message: "crashed", data: { at: [1] }, cut: true },
        listeners: [listener],
      },
    ];
    const streams = { opened: 1, open: 0, bytesSent: 2, bytesReceived: 3, errors: { E: 1 } };
    const metrics: RackMetrics = {
      devices: [
        {
          device: "panel",
          firmware: "aaaa1111",
          since: 5,
          loop: { delayMs: 0.5, maxDelayMs: 1.5 },
          provides: {
            http: {
              handle: {
                kind: "rpc",
                calls: 2,
                ok: 1,
                errors: { RACK_TIMEOUT: 1 },
                active: 0,
                timeMs: 3,
                streams,
              },
              served: { kind: "event", emitted: 1, dropped: 0 },
            },
          },
          needs: {
            web: {
              handle: {
                kind: "rpc",
                calls: 1,
                ok: 1,
                errors: {},
                pending: 0,
                queued: 0,
                timeMs: 1,
                streams,
              },
              changed: { kind: "event", received: 2 },
            },
          },
        },
      ],
      outside: {
        ports: {
          "panel.http": {
            handle: {
              kind: "rpc",
              calls: 1,
              ok: 1,
              errors: {},
              pending: 0,
              queued: 0,
              timeMs: 1,
              streams,
            },
          },
        },
        unrouted: 0,
      },
    };
    for (const report of [status, metrics]) {
      expect(ctlText(report)).toBe(JSON.stringify(report, null, 2));
    }
  });
});

describe.skipIf(!WINDOWS)("Windows defaults", () => {
  // README.md, "Managing a running rack". Runs only in CI's Windows job.
  // @doc docs/guides/running.md#windows
  // @doc docs/guides/managing.md#who-can-connect
  test("on Windows, rack start listens on loopback TCP, writes its control file under %LOCALAPPDATA%, and rack ctl reaches it", async () => {
    const saved = process.env.LOCALAPPDATA;
    const local = join(CONTROL_DIR, "LocalAppData");
    process.env.LOCALAPPDATA = local;
    try {
      const created = await app();
      const rack = run(["start"], created.dir, { LOCALAPPDATA: local });
      await rack.waitFor(/control listening/);
      expect(rack.output).toMatch(/control listening .*http:\/\/127\.0\.0\.1:\d+/);
      const paths = controlPaths(created.dir);
      expect(paths.file.startsWith(join(local, "racku", "control"))).toBe(true);
      const { url } = (await Bun.file(paths.file).json()) as ControlFile;
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const status = run(["ctl", "status"], created.dir, { LOCALAPPDATA: local });
      expect(await status.exited()).toBe(0);
      expect(JSON.parse(status.output)).toEqual([
        expect.objectContaining({ name: "counter", state: "online" }),
      ]);
      const stop = run(["ctl", "stop"], created.dir, { LOCALAPPDATA: local });
      expect(await stop.exited()).toBe(0);
      expect(await rack.exited()).toBe(0);
      expect(existsSync(paths.file)).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = saved;
    }
  });
});
