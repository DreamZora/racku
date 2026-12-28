/**
 * Tests for the ports of listeners: which of them two instances of a device share, how the rack
 * guards them on Windows, and what a hot swap does where a listener binds alone.
 *
 * Most tests set the system by whose rules listeners bind, and how the rack guards a port, so that
 * they run on every system. Those that need what only Windows has say so.
 *
 * @decision .agents/decisions/261226_221627-listener-handover.md#tests
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RackError, type RackHandle, rack, type SlotStatus, slot } from "racku";
import { httpPanel } from "racku/std";
import { guardPort, PortGuards, setPortGuard } from "../src/guard.ts";
import { Instance } from "../src/instance.ts";
import { ListenerHost } from "../src/listeners.ts";
import {
  guardable,
  neighborOf,
  portOf,
  refusalOf,
  setListenerPlatform,
  sharesPort,
} from "../src/ports.ts";
import {
  Cli,
  errorOf,
  FIXTURES,
  tempApp,
  useControlDir,
  useRacks,
  waitFor,
} from "./fixtures/app.ts";
import { certificateOf, freePort, socketTo } from "./fixtures/net.ts";
import { blockingPipe } from "./fixtures/pipe.ts";

const startRack = useRacks();
useControlDir();

const MACOS = process.platform === "darwin";
const WINDOWS = process.platform === "win32";
const ONE = { cert: "certs/one.crt", key: "certs/one.key" };
const TWO = { cert: "certs/two.crt", key: "certs/two.key" };

/** Whether this machine has IPv6, on its loopback interface at least. */
const IPV6 = (() => {
  try {
    void Bun.serve({ hostname: "::1", port: 0, fetch: () => new Response() }).stop(true);
    return true;
  } catch {
    return false;
  }
})();

afterEach(() => {
  delete process.env.RACKU_TEST_LISTENER;
  setListenerPlatform();
  setPortGuard();
});

/** Steers the next instance of the listener device, which copies the environment as it starts. */
function steer(value: Record<string, unknown>): void {
  process.env.RACKU_TEST_LISTENER = JSON.stringify(value);
}

const listenerRack = (config: Record<string, unknown> = {}, file = "./devices/listener.ts") => ({
  slots: { 1: slot(file, { config }) },
});

const statusOf = (running: RackHandle, device = "listener") =>
  running.status().find((s) => s.name === device) as SlotStatus;

const setTls = (running: RackHandle, pair: typeof ONE) =>
  running.call("listener.control", "setTls", pair);

/** Which instance answers at a port, on a connection of its own. */
async function who(port: number, hostname = "127.0.0.1"): Promise<string> {
  const answer = await fetch(`http://${hostname}:${port}/who`, { keepalive: false });
  return (await answer.text()).split(" ")[0] as string;
}

/** Guards of ports that only keep what the rack does with them. */
function recordGuards(): { said: string[]; held: Set<number> } {
  const said: string[] = [];
  const held = new Set<number>();
  // On Windows, a listener shares its port only beside the guard itself.
  const guard = WINDOWS ? guardPort : () => ({ close: () => {} });
  setPortGuard((port) => {
    const real = guard(port);
    if ("call" in real) return real;
    said.push(`guard ${port}`);
    held.add(port);
    return {
      close() {
        said.push(`let go of ${port}`);
        held.delete(port);
        real.close();
      },
    };
  });
  return { said, held };
}

/** From now on, listeners bind alone, as on Windows when no port can be guarded. */
function bindAlone(): void {
  setListenerPlatform("win32");
  setPortGuard(() => ({ call: "bind", error: 10048 }));
}

/** Crashes a device until it is faulted. */
async function fault(running: RackHandle, device = "listener"): Promise<void> {
  while (statusOf(running, device).state !== "faulted") {
    await running.injectFault(device, "crash");
    await waitFor(() => statusOf(running, device).state !== "online");
    await waitFor(() => ["online", "faulted"].includes(statusOf(running, device).state), 20_000);
  }
}

/** The rules by which the listeners of a test bind. */
const RULES = [
  ["by this system's rules", () => {}],
  ["where listeners bind alone", bindAlone],
] as const;

/** Another program, which tries to listen at an address until it does. */
async function takerAt(hostname: string, port: number) {
  const child = Bun.spawn([process.execPath, `${FIXTURES}/port-taker.ts`, hostname, String(port)], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = child.stdout.getReader();
  let output = "";
  const read = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      output += new TextDecoder().decode(value);
    }
  })();
  await waitFor(() => output.includes("trying"), 10_000);
  return {
    taken: () => output.includes("taken"),
    async stop() {
      child.stdin.end();
      await child.exited;
      await read;
    },
  };
}

// @doc docs/guides/listeners.md#other-programs-and-the-port
// @decision .agents/decisions/261226_221627-listener-handover.md#which-listeners-share-their-port
describe("which listeners share their port", () => {
  const ONE_ADDRESS = ["127.0.0.1", "127.1", "192.0.2.7", "::1", "[::1]", "::ffff:127.0.0.1"];
  const EVERY_ADDRESS = ["0.0.0.0", "0", "::", "[::]", "0:0:0:0:0:0:0:0", "::ffff:0.0.0.0"];
  const NAMES = ["localhost", "LOCALHOST", "machine.example"];
  const ALL = [...ONE_ADDRESS, ...EVERY_ADDRESS, ...NAMES];

  /** Those of the host names that share their port. */
  const sharing = (platform: NodeJS.Platform, guarded = false) =>
    ALL.filter((hostname) => sharesPort(hostname, platform, guarded));

  test("by the system and the host name", () => {
    expect(sharing("linux")).toEqual(ALL);
    expect(sharing("darwin")).toEqual([...ONE_ADDRESS, "localhost", "LOCALHOST"]);
    // On Windows, only one whose port the rack guards, which it can't for a listener at `::`.
    expect(sharing("win32")).toEqual([]);
    const both = ["::", "[::]", "0:0:0:0:0:0:0:0"];
    expect(sharing("win32", true)).toEqual(ALL.filter((hostname) => !both.includes(hostname)));
    // Who can join elsewhere isn't known.
    expect(sharing("freebsd", true)).toEqual([]);
  });

  test("the rack guards ports on Windows alone, and not beside a listener at `::`", () => {
    expect(guardable("127.0.0.1", "win32")).toBe(true);
    expect(guardable("0.0.0.0", "win32")).toBe(true);
    expect(guardable("::", "win32")).toBe(false);
    expect(guardable("127.0.0.1", "linux")).toBe(false);
    expect(guardable("0.0.0.0", "darwin")).toBe(false);
  });

  test("where the check looks for a program that has joined the port, by the system and the host name", () => {
    const at = (platform: NodeJS.Platform) => (hostname: string) => neighborOf(hostname, platform);
    const hostnames = ["127.0.0.1", "::1", "localhost", "0.0.0.0", "::ffff:0.0.0.0", "::"];
    const loopback = "127.0.0.0/8";
    expect(hostnames.map(at("win32"))).toEqual([
      loopback,
      loopback,
      loopback,
      "::",
      "::",
      undefined,
    ]);
    // Beside `::`, only a program at `::ffff:0.0.0.0` can join there, which no bind tells of.
    expect(hostnames.map(at("darwin"))).toEqual([
      undefined,
      undefined,
      undefined,
      "::",
      undefined,
      undefined,
    ]);
    expect(hostnames.map(at("linux"))).toEqual(hostnames.map(() => undefined));
  });

  test("on macOS, no listener can have `::ffff:0.0.0.0`, at which any program can join without a sign", async () => {
    const hostname = "::ffff:0.0.0.0";
    const refused = (platform: NodeJS.Platform) =>
      [...ALL, "[::FFFF:0:0]", "0:0:0:0:0:ffff:0.0.0.0"].filter(
        (each) => refusalOf(each, platform) !== undefined,
      );
    expect(refused("darwin")).toEqual([hostname, "[::FFFF:0:0]", "0:0:0:0:0:ffff:0.0.0.0"]);
    expect([refused("linux"), refused("win32")]).toEqual([[], []]);

    setListenerPlatform("darwin");
    const port = await freePort();
    const said = `listener: ctx.serve: on macOS, a program of any user can share a port at ${hostname}; listen at 0.0.0.0 instead`;
    const failure = {
      code: "RACK_HOOK_FAILED",
      message: expect.stringContaining(said),
      data: { listener: `${hostname}:${port}` },
    };
    const told = ({ code, message, data }: Pick<RackError, "code" | "message" | "data">) => ({
      code,
      message,
      data,
    });
    expect(told(await errorOf(startRack(listenerRack({ port, hostname }))))).toEqual(failure);
    if (IPV6) {
      const any = await errorOf(startRack(listenerRack({ hostname })));
      expect(any.message).toContain(said);
    }

    const { running } = await startRack(listenerRack({ port }));
    const old = await who(port);
    const [moved] = await running.reload(rack("test", listenerRack({ port, hostname })));
    expect(told(moved?.error as RackError)).toEqual(failure);
    expect(statusOf(running)).toMatchObject({
      state: "degraded",
      listeners: [{ url: `http://127.0.0.1:${port}/` }],
    });
    expect(await who(port)).toBe(old);
  });

  // Bun shares a port by default when `NODE_UNIQUE_ID` is set, as for the workers of
  // `node:cluster`, and reads that as the process starts.
  test("a rack that a worker of node:cluster starts shares no port with another program", async () => {
    const shared = () =>
      Bun.serve({ hostname: "127.0.0.1", port: 0, reusePort: true, fetch: () => new Response() });
    const [other, control] = [shared(), shared()];
    const app = await tempApp(["connectors.ts", "listener-device.ts", "devices"], FIXTURES);
    try {
      await app.write(
        "rack.ts",
        `import { rack, slot } from "racku";
export default rack("cluster", {
  slots: { 1: slot("./devices/listener.ts", { config: { port: Number(process.env.PORT) } }) },
});
`,
      );
      const start = async (port: number, ...args: string[]) => {
        const env = { NODE_UNIQUE_ID: "1", PORT: String(port) };
        const cli = new Cli(["start", ...args], app.dir, env);
        try {
          return [await cli.exited(), cli.output];
        } finally {
          await cli.stop();
        }
      };
      const [listener, endpoint] = await Promise.all([
        start(other.port as number),
        start(0, "--control-port", String(control.port)),
      ]);
      expect(listener).toEqual([
        1,
        expect.stringContaining(`ctx.serve: 127.0.0.1:${other.port} can't be reserved`),
      ]);
      expect(endpoint).toEqual([
        1,
        expect.stringContaining("the management endpoint cannot listen"),
      ]);
    } finally {
      await Promise.all([other.stop(true), control.stop(true), app.remove()]);
    }
  }, 30_000);
});

/**
 * Set in the step of `check.yml` that gives this user such a port on Linux, so that the test fails
 * there, rather than being left out, without one.
 */
const SETTINGS = process.env.RACKU_TEST_LINUX_SETTINGS !== undefined;
/** A port that a URL leaves out, at an address at which this user can listen, if there is one. */
const OWN = (() => {
  // macOS lets any user listen below 1024 at every address only.
  const hostname = MACOS ? "0.0.0.0" : "127.0.0.1";
  for (const config of [
    { hostname, port: 443, tls: ONE },
    { hostname, port: 80 },
  ]) {
    try {
      const { port } = config;
      void Bun.serve({ hostname, port, reusePort: false, fetch: () => new Response() }).stop(true);
      return config;
    } catch {
      // Another program has it, or the system keeps it for its administrator.
    }
  }
  return undefined;
})();

// A URL leaves out port 80 for HTTP, and port 443 for HTTPS, where racku has to know them still.
// @doc docs/guides/listeners.md#swaps-and-faults
// @decision .agents/decisions/261226_221627-listener-handover.md#background
describe("a listener at its protocol's own port", () => {
  test("has that port", () => {
    const urls = ["http://0.0.0.0/", "https://[::1]/", "http://a.example:443/", "https://b:8443/"];
    expect(urls.map(portOf)).toEqual([80, 443, 443, 8443]);
  });

  test.skipIf(OWN === undefined && !SETTINGS)("a hot swap hands it over", async () => {
    expect(OWN).toBeDefined();
    const { running } = await startRack(listenerRack(OWN));
    const [before] = statusOf(running).listeners;
    expect(before?.url).toBe(`${OWN?.port === 443 ? "https" : "http"}://${OWN?.hostname}/`);
    const url = new URL("/who", before?.url.replace("0.0.0.0", "127.0.0.1"));
    const answer = async () => {
      const response = await fetch(url, { keepalive: false, tls: { rejectUnauthorized: false } });
      return (await response.text()).split(" ")[0];
    };
    const old = await answer();
    await running.swap("listener");
    expect(statusOf(running)).toMatchObject({ state: "online", listeners: [{ url: before?.url }] });
    expect(await answer()).not.toBe(old);
  });
});

// @doc docs/guides/listeners.md#other-programs-and-the-port
// @decision .agents/decisions/261226_221627-listener-handover.md#guards-on-windows
describe("the guards of ports", () => {
  const cold = (config: Record<string, unknown>) =>
    listenerRack(config, "./devices/listener-cold.ts");
  /** Another program with a port of its own. */
  const foreign = async () => {
    const fetch = () => new Response();
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, reusePort: false, fetch });
    return {
      port: server.port as number,
      [Symbol.asyncDispose]: () => server.stop(true),
    };
  };

  test("each stays while its port has one of the rack's devices, and goes for a listener at `::`", () => {
    setListenerPlatform("win32");
    const said: string[] = [];
    let full = false;
    setPortGuard((port) => {
      if (full) return { call: "bind", error: 10048 };
      said.push(`guard ${port}`);
      return { close: () => void said.push(`let go of ${port}`) };
    });
    const failed: unknown[] = [];
    const guards = new PortGuards((device, port, call) => failed.push([device, port, call]));
    expect(guards.guard("a", "127.0.0.1", 1)).toBe(true);
    expect(guards.guard("a", "0.0.0.0", 1)).toBe(true);
    expect(guards.guard("a", "127.0.0.1", 2)).toBe(true);
    // Another device takes the port over, with its guard.
    expect(guards.guard("b", "127.0.0.1", 1)).toBe(true);
    expect(said.splice(0)).toEqual(["guard 1", "guard 2"]);
    guards.keep(new Set([1, 9]));
    expect([guards.has(1), guards.has(2)]).toEqual([true, false]);
    expect(said.splice(0)).toEqual(["let go of 2"]);
    expect(guards.guard("b", "::", 1)).toBe(false);
    expect(guards.has(1)).toBe(false);
    expect(said.splice(0)).toEqual(["let go of 1"]);
    // One that fails is tried again for the next listener that binds.
    full = true;
    expect(guards.guard("b", "127.0.0.1", 3)).toBe(false);
    expect(failed).toEqual([["b", 3, { call: "bind", error: 10048 }]]);
    full = false;
    expect(guards.guard("b", "127.0.0.1", 3)).toBe(true);
    expect(guards.guard("c", "127.0.0.1", 4)).toBe(true);
    guards.clear();
    expect(said).toEqual(["guard 3", "guard 4", "let go of 3", "let go of 4"]);
  });

  test("the rack guards a port through swaps, restarts, and crashes, also while its device is faulted, until the device leaves", async () => {
    setListenerPlatform("win32");
    const { said, held } = recordGuards();
    const port = await freePort();
    const { running, rec } = await startRack(listenerRack({ port }), { faultInjection: true });
    const first = await who(port);
    await running.swap("listener");
    await running.restart("listener", { cascade: false });
    await fault(running);
    expect([...held]).toEqual([port]);
    // A program of the rack's own user can listen beside the guard, and a start checks for one.
    const fetch = () => new Response();
    const other = Bun.serve({ hostname: "127.0.0.1", port, reusePort: false, fetch });
    const { message } = await errorOf(running.restart("listener", { cascade: false }));
    await other.stop(true);
    expect(message).toContain(`127.0.0.1:${port} can't be reserved`);
    await running.restart("listener", { cascade: false });
    expect(await who(port)).not.toBe(first);
    expect(said.splice(0)).toEqual([`guard ${port}`]);
    await running.unplug("listener");
    expect(said).toEqual([`let go of ${port}`]);
    expect(
      rec.logs.filter((entry) => entry.level === "warn" && /guard/.test(entry.message)),
    ).toEqual([]);
  }, 60_000);

  test("a hot swap that drops a port, a plug that fails, and a stop let go of the guards", async () => {
    setListenerPlatform("win32");
    const { said, held } = recordGuards();
    const [port, next, plugged] = [await freePort(), await freePort(), await freePort()];
    const { running } = await startRack(listenerRack({ port }));
    await running.reload(rack("test", listenerRack({ port: next })));
    // The old instance held its port until it ended.
    await waitFor(() => !held.has(port));
    expect(said.splice(0)).toEqual([`guard ${port}`, `guard ${next}`, `let go of ${port}`]);
    steer({ fail: "activate" });
    const spec = slot("./devices/listener-state.ts", { config: { port: plugged } });
    const failed = running.plug(3, spec);
    expect((await errorOf(failed)).code).toBe("RACK_HOOK_FAILED");
    await waitFor(() => !held.has(plugged));
    expect([...held]).toEqual([next]);
    await running.stop();
    expect(held.size).toBe(0);
  });

  test("a plug that fails leaves neither a guard nor the port that its device got", async () => {
    setListenerPlatform("win32");
    const { held } = recordGuards();
    const { running } = await startRack(listenerRack());
    const guards = [...held];
    steer({ fail: "activate" });
    const plug = () => running.plug(3, slot("./devices/listener-state.ts"));
    const { message } = await errorOf(plug());
    const port = Number(/ at http:\/\/127\.0\.0\.1:(\d+)\/$/.exec(message)?.[1]);
    // Another program takes the port, so the next plug has to get another one.
    const other = Bun.serve({
      hostname: "127.0.0.1",
      port,
      reusePort: false,
      fetch: () => new Response(),
    });
    try {
      steer({});
      await plug();
      const url = statusOf(running, "listener-state").listeners[0]?.url as string;
      expect(portOf(url)).not.toBe(port);
      expect([...held].sort()).toEqual([...guards, portOf(url)].sort());
    } finally {
      await other.stop(true);
    }
  });

  test("a start that fails lets go of the guards", async () => {
    setListenerPlatform("win32");
    const { said, held } = recordGuards();
    const [port, taken] = [await freePort(), await freePort()];
    const other = Bun.serve({
      hostname: "127.0.0.1",
      port: taken,
      reusePort: false,
      fetch: () => new Response(),
    });
    try {
      // The first device listens by the time that the second one can't.
      const started = startRack({
        slots: {
          1: slot("./devices/listener.ts", { config: { port } }),
          3: slot("./devices/listener-state.ts", { config: { port: taken } }),
        },
      });
      expect((await errorOf(started)).data).toMatchObject({ holder: "another process" });
      expect(said).toEqual([`guard ${port}`, `let go of ${port}`]);
      expect(held.size).toBe(0);
    } finally {
      await other.stop(true);
    }
  });

  test("a device that takes the port of a faulted one takes its guard over", async () => {
    setListenerPlatform("win32");
    const { said, held } = recordGuards();
    const port = await freePort();
    const { running } = await startRack(listenerRack({ port }), { faultInjection: true });
    await fault(running);
    await running.plug(3, slot("./devices/listener-state.ts", { config: { port } }));
    expect(await who(port)).toMatch(/^v1:/);
    await running.unplug("listener");
    expect([said.splice(0), [...held]]).toEqual([[`guard ${port}`], [port]]);
    await running.unplug("listener-state");
    expect(said).toEqual([`let go of ${port}`]);
  }, 60_000);

  test("a device that takes the port of a faulted one and leaves again leaves the guard to it", async () => {
    setListenerPlatform("win32");
    const { said, held } = recordGuards();
    const port = await freePort();
    const { running } = await startRack(listenerRack({ port }), { faultInjection: true });
    await fault(running);
    await running.plug(3, slot("./devices/listener-state.ts", { config: { port } }));
    await running.unplug("listener-state");
    expect([said.splice(0), [...held]]).toEqual([[`guard ${port}`], [port]]);
    await running.unplug("listener");
    expect(said).toEqual([`let go of ${port}`]);
  }, 60_000);

  test("a crash of the old instance leaves the guard of a port that the new one is still to reserve", async () => {
    setListenerPlatform("win32");
    const { said } = recordGuards();
    const [port, next] = [await freePort(), await freePort()];
    const { running, rec } = await startRack(listenerRack({ port, more: [{ port: next }] }));
    steer({ wait: { hook: "serve", ms: 500 } });
    const swapped = running.swap("listener");
    await waitFor(() => rec.logs.some((entry) => entry.message === "waiting in serve"));
    await fetch(`http://127.0.0.1:${port}/crash`).catch(() => undefined);
    await waitFor(() => rec.logs.some((entry) => /^listener crashed/.test(entry.message)));
    await swapped;
    expect(statusOf(running).listeners).toHaveLength(2);
    expect(said).toEqual([`guard ${port}`, `guard ${next}`]);
  });

  // @decision .agents/decisions/261117_185131-ending-instances.md#stuck-threads
  test("a port that a sled device's stuck thread still has stays guarded until the thread ends", async () => {
    setListenerPlatform("win32");
    const { said } = recordGuards();
    const [port, next] = [await freePort(), await freePort()];
    const at = (port: number) => ({
      slots: { 1: slot("./devices/listener.ts", { config: { port }, form: "sled" as const }) },
    });
    const dir = await mkdtemp(join(tmpdir(), "racku-test-"));
    const pipe = await blockingPipe(dir);
    try {
      steer({ jam: pipe.path, jamIn: "powerOff" });
      const { running } = await startRack(at(port), { hookTimeout: 1_000 });
      steer({});
      await running.reload(rack("test", at(next)));
      expect(statusOf(running).state).toBe("online");
      expect(statusOf(running).stuck).toHaveLength(1);
      expect(said.splice(0)).toEqual([`guard ${port}`, `guard ${next}`]);
      expect(await pipe.release()).toBe(true);
      await waitFor(() => said.length > 0);
      expect([said, statusOf(running).stuck]).toEqual([[`let go of ${port}`], []]);
    } finally {
      await pipe.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  // A contract changes between the two, so that they are replaced together, and the upper one fails.
  test("devices that go back together find the ports guarded that they had", async () => {
    setListenerPlatform("win32");
    const { said } = recordGuards();
    const [port, next, above] = [await freePort(), await freePort(), await freePort()];
    const app = await tempApp();
    const write = async (version: number, listen: number) => {
      const contract = `import { connector, device, rpc } from "racku";
        import * as v from "valibot";
        const Thing = connector("test.thing/v${version}", { get: rpc(v.undefined(), v.string()) });`;
      await app.write(
        "lower.ts",
        `${contract}
        export default device({
          model: "lower",
          provides: { thing: Thing },
          async powerOn(ctx) {
            await ctx.serve({ port: ${listen}, fetch: () => new Response("v${version}") });
            return { thing: { get: () => "v${version}" } };
          },
        });`,
      );
      await app.write(
        "upper.ts",
        `${contract}
        export default device({
          model: "upper",
          needs: { thing: Thing },
          async powerOn(ctx) {
            await ctx.serve({ port: ${above}, fetch: () => new Response() });
            if (${version} === 2) throw new Error("the upper one fails on purpose");
          },
        });`,
      );
    };
    try {
      await write(1, port);
      const { running } = await startRack(
        { slots: { 1: slot("./lower.ts"), 2: slot("./upper.ts") } },
        { baseDir: app.dir },
      );
      expect(said.splice(0)).toEqual([`guard ${port}`, `guard ${above}`]);
      await write(2, next);
      const results = await running.reload();
      expect(results.map(({ error }) => error?.message)).toEqual(
        Array(2).fill(expect.stringContaining("the upper one fails on purpose")),
      );
      expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("v1");
      // Only the port that the group no longer has is let go of, once it has gone back.
      expect(said).toEqual([`guard ${next}`, `let go of ${next}`]);
      await running.stop();
    } finally {
      await app.remove();
    }
  });

  // Another program has the port of the second listener that the failing change adds, so that the
  // device has reserved the first one's by then.
  test("a cold swap that drops a port lets go of its guard, and one that fails doesn't", async () => {
    setListenerPlatform("win32");
    const { said } = recordGuards();
    const [port, next] = [await freePort(), await freePort()];
    const { running } = await startRack(cold({ port }));
    await using other = await foreign();
    const more = [{ port: other.port }];
    const [failed] = await running.reload(rack("test", cold({ port: next, more })));
    expect([failed?.mode, failed?.error?.code]).toEqual(["cold", "RACK_HOOK_FAILED"]);
    expect(said.splice(0)).toEqual([`guard ${port}`]);
    await running.reload(rack("test", cold({ port: next })));
    expect(said).toEqual([`guard ${next}`, `let go of ${port}`]);
  });

  // Another listener stands for the guard, beside which none can bind at `::`.
  test.skipIf(!IPV6)(
    "a cold swap moves a listener to `::` beside the rack's own guard, which stays until it binds",
    async () => {
      setListenerPlatform("win32");
      const said: string[] = [];
      setPortGuard((port) => {
        const fetch = () => new Response();
        const guard = Bun.serve({ hostname: "::1", port, reusePort: false, fetch });
        said.push(`guard ${port}`);
        return {
          close() {
            said.push(`let go of ${port}`);
            void guard.stop(true);
          },
        };
      });
      const port = await freePort();
      const { running } = await startRack(cold({ port }));
      const old = await who(port);
      await using other = await foreign();
      const more = [{ port: other.port }];
      const [failed] = await running.reload(rack("test", cold({ port, hostname: "::", more })));
      expect(failed?.error?.message).toContain(`127.0.0.1:${other.port} can't be reserved`);
      expect(said).toEqual([`guard ${port}`]);
      const [moved] = await running.reload(rack("test", cold({ port, hostname: "::" })));
      expect([moved?.mode, moved?.error]).toEqual(["cold", undefined]);
      expect(await who(port, "[::1]")).not.toBe(old);
      expect(said).toEqual([`guard ${port}`, `let go of ${port}`]);
    },
  );

  test.skipIf(!IPV6)(
    "a guard makes way for a listener that moves to `::`, and comes back when the move fails",
    async () => {
      setListenerPlatform("win32");
      const { said } = recordGuards();
      const port = await freePort();
      const at = (hostname: string) =>
        listenerRack({ port, hostname }, "./devices/listener-state.ts");
      const { running } = await startRack(at("127.0.0.1"));
      const old = await who(port);
      // The listeners switch before `restore`.
      steer({ fail: "restore" });
      const [failed] = await running.reload(rack("test", at("::")));
      expect(failed?.error?.code).toBe("RACK_HOOK_FAILED");
      expect(await who(port)).toBe(old);
      expect(said.splice(0)).toEqual([`guard ${port}`, `let go of ${port}`, `guard ${port}`]);
      steer({});
      await running.reload(rack("test", at("::")));
      expect(await who(port, "[::1]")).not.toBe(old);
      expect(said.splice(0)).toEqual([`let go of ${port}`]);
      await running.reload(rack("test", at("127.0.0.1")));
      const { listeners } = statusOf(running, "listener-state");
      expect(listeners[0]?.url).toBe(`http://127.0.0.1:${port}/`);
      expect(said).toEqual([`guard ${port}`]);
    },
  );

  // The guard is no socket of another user's here, so this looks at the one address at which it
  // keeps the rack's own user off, too.
  test.skipIf(!WINDOWS)(
    "on Windows, no program can listen at `::` on the port of a device, also while the device is faulted, until it leaves",
    async () => {
      const port = await freePort();
      const { running } = await startRack(listenerRack({ port }), { faultInjection: true });
      const join = (reusePort: boolean) => {
        try {
          void Bun.serve({ hostname: "::", port, reusePort, fetch: () => new Response() }).stop(
            true,
          );
          return "joined";
        } catch (error) {
          return (error as { code?: string }).code;
        }
      };
      expect([join(true), join(false)]).toEqual(["EADDRINUSE", "EADDRINUSE"]);
      await fault(running);
      expect([join(true), join(false)]).toEqual(["EADDRINUSE", "EADDRINUSE"]);
      await running.unplug("listener");
      expect([join(true), join(false)]).toEqual(["joined", "joined"]);
    },
    60_000,
  );
});

// @doc docs/guides/listeners.md#other-programs-and-the-port
// @decision .agents/decisions/261226_221627-listener-handover.md#the-switch-in-a-hot-swap
describe("a hot swap where listeners bind alone", () => {
  test("no other program can share the port, and a hot swap hands the listener over", async () => {
    bindAlone();
    const port = await freePort();
    const { running, rec } = await startRack(listenerRack({ port }));
    const url = `http://127.0.0.1:${port}`;
    expect(() =>
      Bun.serve({ hostname: "127.0.0.1", port, reusePort: true, fetch: () => new Response() }),
    ).toThrow(/in use/);
    const old = await who(port);
    const socket = await socketTo(url);
    const slow = fetch(`${url}/slow?ms=600`).then((answer) => answer.text());
    await Bun.sleep(50);
    await running.swap("listener");
    expect(await who(port)).not.toBe(old);
    expect(await slow).toBe(`${old} slow`);
    expect(await socket.closed).toBe(1012);
    expect(rec.logs).toContainEqual(
      expect.objectContaining({
        device: "listener",
        message: "listener handed over",
        data: { url: `${url}/`, from: expect.any(String), to: expect.any(String) },
      }),
    );
    // The rack tried to guard the port each time that a listener was about to bind there alone.
    const warned = {
      level: "warn",
      device: "listener",
      message: `the rack can't guard port ${port}: bind failed with error 10048; a hot swap leaves it free for a moment, and any program can take it while nothing of the rack listens`,
      data: { port },
    };
    expect(rec.logs.filter((entry) => /can't guard/.test(entry.message))).toEqual([
      expect.objectContaining(warned),
      expect.objectContaining(warned),
    ]);
  });

  for (const hook of ["restore", "activate"]) {
    // @decision .agents/decisions/261226_221627-listener-handover.md#the-way-back
    test(`one that fails at ${hook} has the old instance listen again, and serve on with its state`, async () => {
      bindAlone();
      const port = await freePort();
      const { running } = await startRack(listenerRack({ port }, "./devices/listener-state.ts"));
      const old = await who(port);
      steer({ fail: hook });
      expect((await errorOf(running.swap("listener-state"))).code).toBe("RACK_HOOK_FAILED");
      expect(statusOf(running, "listener-state").state).toBe("degraded");
      const answer = await fetch(`http://127.0.0.1:${port}/who`, { keepalive: false });
      expect([answer.status, await answer.text()]).toEqual([200, `${old} 2`]);
      steer({});
      await running.swap("listener-state");
      expect(statusOf(running, "listener-state").state).toBe("online");
      expect(await who(port)).not.toBe(old);
    });
  }

  // @decision .agents/decisions/261226_221627-listener-handover.md#failure-modes
  test("a program that takes the port in the gap leaves the device faulted, and a restart brings it back once the program is gone", async () => {
    bindAlone();
    const port = await freePort();
    const { running } = await startRack(listenerRack({ port }));
    const taker = await takerAt("127.0.0.1", port);
    let error: RackError | undefined;
    // It tries all the time, and gets the port in one of the first gaps.
    for (let swaps = 0; swaps < 200 && error === undefined; swaps++) {
      await running.swap("listener").catch((failure: RackError) => {
        error = failure;
      });
    }
    expect([error?.code, error?.data]).toEqual([
      "RACK_HOOK_FAILED",
      { listener: `127.0.0.1:${port}`, cause: "EADDRINUSE", holder: "another process" },
    ]);
    await waitFor(() => statusOf(running).state === "faulted", 30_000);
    expect(taker.taken()).toBe(true);
    expect(await who(port)).toBe("the");
    await taker.stop();
    await running.restart("listener", { cascade: false });
    expect(await who(port)).toMatch(/^v1:/);
  }, 60_000);
});

// @doc docs/guides/listeners.md#swaps-and-faults
// @decision .agents/decisions/261226_221627-listener-handover.md#the-way-back
describe("a hot swap whose listeners wait for a thread to end", () => {
  /** Resolves as the old instance takes its snapshot, right after its listeners stopped. */
  const switched = (rec: { logs: { message: string }[] }) =>
    waitFor(() => rec.logs.some((entry) => entry.message === "hook"));

  for (const [rule, set] of RULES) {
    test(`the old instance serves on when the new one keeps its thread busy after the switch, ${rule}`, async () => {
      set();
      const port = await freePort();
      const { running, rec } = await startRack(
        listenerRack({ port }, "./devices/listener-state.ts"),
        { hookTimeout: 6_000 },
      );
      const old = await who(port);
      steer({ spin: { hook: "restore", ms: 30_000 } });
      const swapped = errorOf(running.swap("listener-state"));
      await switched(rec);
      const since = performance.now();
      expect((await swapped).message).toContain("restore");
      // 6 s for `restore`, one for the new instance to answer the requests that it holds, and what
      // its busy thread takes to end, which was up to 2 s on macOS. Another `hookTimeout` instead
      // of that one second would make it 12 s and more.
      expect(performance.now() - since).toBeLessThan(11_000);
      expect(statusOf(running, "listener-state")).toMatchObject({ state: "degraded", stuck: [] });
      expect(await who(port)).toBe(old);
    }, 30_000);
  }

  // The old instance's thread is busy, and the watchdog bites it as the new one loads, which checks
  // its port as soon as it has.
  for (const [rule, set] of RULES) {
    test(`a hot swap goes on when the old instance's thread is still to end as the new one opens its listener, ${rule}`, async () => {
      set();
      const port = await freePort();
      const { running, rec } = await startRack(listenerRack({ port }), { watchdog: 1_000 });
      // The rack knows the firmware from now on, so that the next swap loads it only once.
      await running.swap("listener");
      const old = await who(port);
      const dir = await mkdtemp(join(tmpdir(), "racku-test-"));
      try {
        void fetch(`http://127.0.0.1:${port}/block?ms=60000`).catch(() => undefined);
        const loads = join(dir, "loads");
        steer({ loads });
        const swapped = running.swap("listener");
        await waitFor(() => rec.logs.some((entry) => /watchdog/.test(entry.message)), 10_000);
        await writeFile(loads, "");
        await swapped;
        expect(statusOf(running).state).toBe("online");
        expect(await who(port)).not.toBe(old);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }, 30_000);
  }

  // Linux spreads the connections over the two listeners, and macOS gives them to the newest one,
  // here the old instance's. Windows gives them to the oldest, whose thread is busy.
  test.skipIf(WINDOWS)(
    "where listeners share their port, the old instance answers again before the new one has stopped its own",
    async () => {
      const port = await freePort();
      const { running, rec } = await startRack(
        listenerRack({ port }, "./devices/listener-state.ts"),
      );
      const old = await who(port);
      // The new instance's thread is busy for longer than the rack waits for it to stop.
      steer({ fail: "restore", busyMs: 2_000 });
      const requests = spyOn(Instance.prototype, "request");
      const asked: Promise<unknown>[] = [];
      try {
        const swapped = errorOf(running.swap("listener-state"));
        await switched(rec);
        const answers: string[] = [];
        while (answers.length === 0) {
          const answer = who(port).then((text) => answers.push(text));
          asked.push(answer.catch(() => undefined));
          await Bun.sleep(20);
        }
        const stops = requests.mock.calls.flatMap(([{ op }], i) =>
          op === "unlisten" ? [requests.mock.results[i]?.value as Promise<unknown>] : [],
        );
        expect(answers[0]).toBe(old);
        expect(stops.map((stop) => Bun.peek.status(stop))).toEqual(["fulfilled", "pending"]);
        expect((await swapped).message).toContain("restore failed on purpose");
      } finally {
        requests.mockRestore();
      }
      await Promise.all(asked);
    },
  );

  // The rack's thread is busy from when it asks the new instance to listen until that is too late,
  // and gives up before it hears that the new one does. That one takes a while to end.
  test("where listeners bind alone, the old instance listens again once a new one has stopped that the rack didn't know to listen", async () => {
    bindAlone();
    const port = await freePort();
    const { running } = await startRack(listenerRack({ port }, "./devices/listener-state.ts"), {
      hookTimeout: 1_000,
    });
    const old = await who(port);
    steer({ endMs: 700 });
    const requests = spyOn(Instance.prototype, "request");
    try {
      const swapped = errorOf(running.swap("listener-state"));
      while (!requests.mock.calls.some(([request]) => request.op === "listen")) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      Bun.sleepSync(1_500);
      expect((await swapped).message).toContain("listen timed out");
    } finally {
      requests.mockRestore();
    }
    expect(statusOf(running, "listener-state")).toMatchObject({ state: "degraded", stuck: [] });
    expect(await who(port)).toBe(old);
  });

  // Native code holds the new instance's thread as the rack asks it to end.
  test("where listeners bind alone, the old instance of a sled device listens again once the new one has stopped, however long its thread takes to end", async () => {
    bindAlone();
    const port = await freePort();
    const spec = slot("./devices/listener-state.ts", { config: { port }, form: "sled" });
    const { running, rec } = await startRack({ slots: { 1: spec } });
    const old = await who(port);
    steer({ fail: "restore", endMs: 2_000 });
    const swapped = errorOf(running.swap("listener-state"));
    await switched(rec);
    const since = performance.now();
    while ((await who(port).catch(() => undefined)) !== old) await Bun.sleep(5);
    expect(performance.now() - since).toBeLessThan(1_500);
    await swapped;
    expect(performance.now() - since).toBeGreaterThan(1_900);
    expect(statusOf(running, "listener-state")).toMatchObject({ state: "degraded", stuck: [] });
  });

  // A thread that a system call holds ends only with the process, which a `chassis` device has.
  // @decision .agents/decisions/261226_221627-listener-handover.md#failure-modes
  for (const form of ["sled", "chassis"] as const) {
    test(`where listeners bind alone, a new instance of a ${form} device that native code holds after the switch ${form === "sled" ? "keeps the port, and leaves the device faulted until its thread ends" : "ends with its child, and the old one serves on"}`, async () => {
      bindAlone();
      const dir = await mkdtemp(join(tmpdir(), "racku-test-"));
      const pipe = await blockingPipe(dir);
      try {
        const port = await freePort();
        const spec = slot("./devices/listener-state.ts", { config: { port }, form });
        const { running } = await startRack({ slots: { 1: spec } }, { hookTimeout: 1_000 });
        const old = await who(port);
        steer({ jam: pipe.path, jamIn: "restore" });
        expect((await errorOf(running.swap("listener-state"))).message).toContain("restore");
        steer({});
        if (form === "chassis") {
          expect(statusOf(running, "listener-state")).toMatchObject({
            state: "degraded",
            stuck: [],
          });
          expect(await who(port)).toBe(old);
          return;
        }
        await waitFor(() => statusOf(running, "listener-state").state === "faulted", 10_000);
        expect(statusOf(running, "listener-state").stuck).toHaveLength(1);
        expect(await pipe.release()).toBe(true);
        await waitFor(() => statusOf(running, "listener-state").stuck.length === 0, 10_000);
        await running.restart("listener-state", { cascade: false });
        expect(await who(port)).not.toBe(old);
      } finally {
        await pipe.close();
        await rm(dir, { recursive: true, force: true });
      }
    }, 30_000);
  }

  // The watchdog bites the old instance while the new one tests itself.
  for (const [form, ends, what] of [
    ["sled", true, "goes on once that instance's thread has ended"],
    ["sled", false, "fails after hookTimeout, and leaves the device faulted"],
    ["chassis", false, "goes on once that instance's child has ended"],
  ] as const) {
    test(`where listeners bind alone, a hot swap of a ${form} device whose old instance native code holds ${what}`, async () => {
      bindAlone();
      const dir = await mkdtemp(join(tmpdir(), "racku-test-"));
      const pipe = await blockingPipe(dir);
      try {
        const port = await freePort();
        steer({ jam: pipe.path });
        const { running, rec } = await startRack(
          { slots: { 1: slot("./devices/listener.ts", { config: { port }, form }) } },
          { watchdog: 1_000, hookTimeout: ends ? 10_000 : 3_000 },
        );
        const old = await who(port);
        steer({ wait: { hook: "selfTest", ms: 2_500 } });
        const swapped = running.swap("listener").then(
          () => undefined,
          (error: RackError) => error,
        );
        await waitFor(() => rec.logs.some((entry) => entry.message === "waiting in selfTest"));
        const since = performance.now();
        void fetch(`http://127.0.0.1:${port}/jam`).catch(() => undefined);
        await waitFor(() => rec.logs.some((entry) => /watchdog/.test(entry.message)));
        if (ends) {
          // Until the new instance has tested itself, and waits for the port.
          await Bun.sleep(3_000 - (performance.now() - since));
          expect(await pipe.release()).toBe(true);
        }
        if (ends || form === "chassis") {
          expect(await swapped).toBeUndefined();
          expect(statusOf(running)).toMatchObject({ state: "online", stuck: [] });
          expect(await who(port)).not.toBe(old);
          return;
        }
        const error = await swapped;
        expect(error?.code).toBe("RACK_SWAP_REJECTED");
        expect(error?.message).toContain("stuck");
        await waitFor(() => statusOf(running).state === "faulted");
        expect(statusOf(running).stuck).toHaveLength(1);
      } finally {
        await pipe.close();
        await rm(dir, { recursive: true, force: true });
      }
    }, 30_000);
  }
});

// On macOS, a program at `::` can join a listener at `0.0.0.0`. Elsewhere, one that takes IPv6
// connections only stands for it here: the check finds it too, though it wouldn't be in the way.
// @doc docs/guides/listeners.md#other-programs-and-the-port
// @decision .agents/decisions/261226_221627-listener-handover.md#the-check-before-the-old-instance-stops
describe.skipIf(!IPV6)("a program that has joined the port of a listener that binds alone", () => {
  const joinAt = (port: number) =>
    Bun.serve({
      hostname: "::",
      ipv6Only: !MACOS,
      port,
      reusePort: false,
      fetch: () => new Response("joined"),
    });
  /** By the rules of macOS there, and elsewhere by those of Windows without a guard. */
  const alone = MACOS ? () => {} : bindAlone;
  const refusal = (port: number) => ({
    code: "RACK_HOOK_FAILED",
    message: `listener: another process listens on port ${port} beside 0.0.0.0:${port}, and could keep it from listening again; end that process, or move the listener with a restart`,
    data: { listener: `0.0.0.0:${port}`, cause: "EADDRINUSE", holder: "another process" },
  });

  test("a hot swap is refused before anything stops, and works once the program is gone", async () => {
    alone();
    const port = await freePort();
    const { running } = await startRack(listenerRack({ port, hostname: "0.0.0.0" }));
    const old = await who(port);
    const joined = joinAt(port);
    try {
      const { code, message, data } = await errorOf(running.swap("listener"));
      expect({ code, message, data }).toEqual(refusal(port));
      expect(statusOf(running)).toMatchObject({ state: "degraded", error: refusal(port) });
      expect(await who(port)).toBe(old);
    } finally {
      await joined.stop(true);
    }
    await running.swap("listener");
    expect(statusOf(running).state).toBe("online");
    expect(await who(port)).not.toBe(old);
  });

  test("a hot swap that would move the listener is refused too, and a restart moves it", async () => {
    alone();
    const [port, next] = [await freePort(), await freePort()];
    const { running } = await startRack(listenerRack({ port, hostname: "0.0.0.0" }));
    const joined = joinAt(port);
    try {
      const at = rack("test", listenerRack({ port: next, hostname: "0.0.0.0" }));
      const [moved] = await running.reload(at);
      expect(moved?.error).toMatchObject(refusal(port));
      await running.restart("listener");
      expect(statusOf(running)).toMatchObject({
        state: "online",
        listeners: [{ url: `http://0.0.0.0:${next}/` }],
      });
      expect(await who(next)).toMatch(/^v1:/);
    } finally {
      await joined.stop(true);
    }
  });

  // @doc docs/guides/listeners.md#certificates
  // @decision .agents/decisions/261226_221627-listener-handover.md#settls
  test("setTls() is refused, and the listener goes on with its certificates", async () => {
    alone();
    const port = await freePort();
    const config = { port, hostname: "0.0.0.0", tls: ONE };
    const { running, rec } = await startRack(listenerRack(config));
    const joined = joinAt(port);
    try {
      const { code, message, data } = await errorOf(setTls(running, TWO));
      expect({ code, message, data }).toEqual(refusal(port));
      expect(await certificateOf(port)).toBe("one.test");
    } finally {
      await joined.stop(true);
    }
    expect(rec.logs).toContainEqual(
      expect.objectContaining({ level: "error", message: "certificates rejected" }),
    );
    await setTls(running, TWO);
    expect(await certificateOf(port)).toBe("two.test");
  });

  // @doc docs/guides/http.md#certificates
  // @decision .agents/decisions/261226_221627-listener-handover.md#failure-modes
  test("the HTTP panel keeps its old certificates, and tries the changed ones at each check until the program is gone", async () => {
    alone();
    const port = await freePort();
    const dir = await mkdtemp(join(tmpdir(), "racku-test-"));
    const tls = { cert: join(dir, "panel.crt"), key: join(dir, "panel.key") };
    const put = (name: string) =>
      Promise.all([
        copyFile(`${FIXTURES}/certs/${name}.crt`, tls.cert),
        copyFile(`${FIXTURES}/certs/${name}.key`, tls.key),
      ]);
    try {
      await put("one");
      const config = { hostname: "0.0.0.0", port, tls, certificateCheck: 1, routes: {} };
      const { rec } = await startRack({ slots: { 1: httpPanel(config) } });
      const said = (message: string) => rec.logs.filter((entry) => entry.message === message);
      const joined = joinAt(port);
      try {
        await put("two");
        await waitFor(() => said("certificates rejected").length >= 2);
        expect(await certificateOf(port)).toBe("one.test");
      } finally {
        await joined.stop(true);
      }
      await waitFor(() => said("certificates replaced").length === 1);
      expect(await certificateOf(port)).toBe("two.test");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

// @doc docs/guides/listeners.md#certificates
// @decision .agents/decisions/261226_221627-listener-handover.md#settls
describe("setTls() where a listener binds alone", () => {
  test("certificates that don't load are refused while the listener goes on, and others replace its own", async () => {
    bindAlone();
    const port = await freePort();
    const { running } = await startRack(listenerRack({ port, tls: ONE }));
    const mixed = setTls(running, { cert: TWO.cert, key: ONE.key });
    expect((await errorOf(mixed)).code).toBe("RACK_INVALID_CONFIG");
    expect(await certificateOf(port)).toBe("one.test");
    await setTls(running, TWO);
    expect(await certificateOf(port)).toBe("two.test");
    expect(statusOf(running).state).toBe("online");
  });

  test("a listener that loses its port to another program meanwhile ends its instance", async () => {
    const said: string[] = [];
    const say = (level: string, message: string) => void said.push(`${level}: ${message}`);
    const host = new ListenerHost({
      name: () => "lost",
      queueLimit: () => 1,
      ask: () => Promise.resolve({ guarded: false }),
      report: () => {},
      log: say,
      note: say,
      count: () => {},
      wake: () => {},
      crash: () => void said.push("the crash"),
    });
    const pair = async (name: string) => ({
      cert: await Bun.file(`${FIXTURES}/certs/${name}.crt`).text(),
      key: await Bun.file(`${FIXTURES}/certs/${name}.key`).text(),
    });
    host.begin([]);
    const listener = await host.serve({
      port: 0,
      tls: await pair("one"),
      fetch: () => new Response(),
    });
    await host.end();
    const { port } = listener;
    host.listen([{ port, shared: false }]);
    // Another program takes the port between the stop of the old server and the bind of the next.
    let taken: Bun.Server<undefined> | undefined;
    const serve = Bun.serve;
    const servers = spyOn(Bun, "serve").mockImplementation(((options: { port?: number }) => {
      if (options.port !== port) return serve(options as never);
      servers.mockRestore();
      taken = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("taken") });
      return serve(options as never);
    }) as never);
    try {
      const error = await errorOf(listener.setTls(await pair("two")));
      expect([error.code, error.data]).toEqual([
        "RACK_HOOK_FAILED",
        { listener: `127.0.0.1:${port}`, cause: "EADDRINUSE", holder: "another process" },
      ]);
      expect(said).toEqual([
        expect.stringMatching(
          `^error: https://127.0.0.1:${port}/ lost its port while its certificates changed: `,
        ),
        "the crash",
        "error: certificates rejected",
      ]);
    } finally {
      servers.mockRestore();
      await taken?.stop(true);
    }
  });
});

// @doc docs/guides/listeners.md#swaps-and-faults
// @decision .agents/decisions/261226_221627-listener-handover.md#another-host-name-on-the-same-port
describe("a listener that moves to another host name on its port", () => {
  // By the rules of macOS, a listener at one address shares its port, and one at `0.0.0.0` doesn't.
  const mixed = ["by the rules of macOS", () => setListenerPlatform("darwin")] as const;
  for (const [rule, set] of [...RULES, mixed]) {
    test(`a hot swap moves it, and moves it back, ${rule}`, async () => {
      set();
      const port = await freePort();
      const { running } = await startRack(listenerRack({ port }));
      const seen = [await who(port)];
      for (const hostname of ["0.0.0.0", "127.0.0.1"]) {
        const moved = await running.reload(rack("test", listenerRack({ port, hostname })));
        expect(moved.map(({ mode, error }) => [mode, error])).toEqual([["hot", undefined]]);
        expect(statusOf(running)).toMatchObject({
          state: "online",
          listeners: [{ url: `http://${hostname}:${port}/` }],
        });
        seen.push(await who(port));
      }
      expect(new Set(seen).size).toBe(3);
    });

    test.skipIf(!IPV6)(
      `a hot swap to an address that another program has fails, and the old listener goes on, ${rule}`,
      async () => {
        set();
        const port = await freePort();
        const other = Bun.serve({
          hostname: "::1",
          port,
          reusePort: false,
          fetch: () => new Response("other"),
        });
        try {
          const { running } = await startRack(listenerRack({ port }));
          const old = await who(port);
          const [moved] = await running.reload(
            rack("test", listenerRack({ port, hostname: "::1" })),
          );
          expect([moved?.error?.code, moved?.error?.data]).toEqual([
            "RACK_HOOK_FAILED",
            { listener: `::1:${port}`, cause: "EADDRINUSE", holder: "another process" },
          ]);
          expect(statusOf(running)).toMatchObject({
            state: "degraded",
            listeners: [{ url: `http://127.0.0.1:${port}/` }],
          });
          expect(await who(port)).toBe(old);
        } finally {
          await other.stop(true);
        }
      },
    );
  }
});
