/**
 * Tests for listeners: the HTTP servers, WebSocket included, that devices open with
 * `ctx.serve`, and that the rack hands over across swaps.
 *
 * The TLS tests use the self-signed pairs in `fixtures/certs`, made once with
 * `openssl req -x509 -newkey rsa:2048 -nodes -keyout one.key -out one.crt -days 36500
 * -subj "/CN=one.test"`, and the same for `two`. Their keys are public; only these tests trust
 * them.
 *
 * @decision .agents/decisions/261118_070617-panels-as-devices.md#listeners
 * @decision .agents/decisions/261118_070617-panels-as-devices.md#defaults-and-bounds
 * @decision .agents/decisions/261118_070617-panels-as-devices.md#when-listeners-listen
 * @decision .agents/decisions/261118_070617-panels-as-devices.md#hot-swaps
 * @decision .agents/decisions/261118_070617-panels-as-devices.md#cold-swaps-restarts-and-resets
 * @decision .agents/decisions/261118_070617-panels-as-devices.md#port-0
 * @decision .agents/decisions/261118_070617-panels-as-devices.md#conflicts
 * @decision .agents/decisions/261118_070617-panels-as-devices.md#observation
 * @decision .agents/decisions/261118_070617-panels-as-devices.md#tests
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { connect as netConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect } from "node:tls";
import {
  fileResponse,
  type ListenerStatus,
  type RackError,
  type RackHandle,
  rack,
  type SlotStatus,
  slot,
  start,
  wholeResponse,
} from "racku";
import { buildFirmware } from "../src/firmware.ts";
import { Instance } from "../src/instance.ts";
import { ListenerHost } from "../src/listeners.ts";
import type { InheritedListener, ListenerReport, ReserveAsk } from "../src/protocol.ts";
import { errorOf, FIXTURES, useRacks, waitFor } from "./fixtures/app.ts";
import { dripResponse, rawConnection, rawHead, UPGRADE_HEADERS } from "./fixtures/net.ts";
import { blockingPipe } from "./fixtures/pipe.ts";

const startRack = useRacks();

const LINUX = process.platform === "linux";
/**
 * Whether Linux hands the connections that wait for a listener that closes to the port's other one,
 * as a step of its own in `check.yml` has it do.
 */
const MIGRATES = LINUX && readFileSync("/proc/sys/net/ipv4/tcp_migrate_req", "utf8").trim() === "1";
/** Set in that step, so that the test fails there, rather than being left out, without the setting. */
const SETTINGS = process.env.RACKU_TEST_LINUX_SETTINGS !== undefined;
const WINDOWS = process.platform === "win32";
const ONE = { cert: "certs/one.crt", key: "certs/one.key" };
const TWO = { cert: "certs/two.crt", key: "certs/two.key" };

afterEach(() => {
  delete process.env.RACKU_TEST_LISTENER;
});

/** Steers the next instance of the listener device, which copies the environment as it starts. */
function steer(value: Record<string, unknown>): void {
  process.env.RACKU_TEST_LISTENER = JSON.stringify(value);
}

const listenerRack = (config: Record<string, unknown> = {}, file = "./devices/listener.ts") => ({
  slots: { 1: slot(file, { config }) },
});

const control = (running: RackHandle, member: string, input?: unknown, device = "listener") =>
  running.call(`${device}.control`, member, input);

const urlOf = async (running: RackHandle, device = "listener") =>
  new URL((await control(running, "url", undefined, device)) as string);

const stateOf = (running: RackHandle, device = "listener") =>
  control(running, "state", undefined, device) as Promise<{
    label: string;
    served: number;
    closes: number[];
  }>;

const statusOf = (running: RackHandle, device = "listener") =>
  running.status().find((s) => s.name === device) as SlotStatus;

async function text(url: URL | string, init?: RequestInit): Promise<string> {
  const response = await fetch(url, init);
  return await response.text();
}

/** For a request to a listener with one of the tests' certificates, on a connection of its own. */
const INSECURE = { keepalive: false, tls: { rejectUnauthorized: false } };

/** A free port, which a test then asks a listener for. */
async function freePort(): Promise<number> {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const { port } = server;
  await server.stop(true);
  return port as number;
}

/** A WebSocket client with the messages it got and the code it closed with. */
async function socketTo(url: URL, path = "/ws") {
  const target = new URL(path, url);
  target.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(target.href, { tls: { rejectUnauthorized: false } } as never);
  const messages: string[] = [];
  const closed = new Promise<number>((resolve) =>
    ws.addEventListener("close", (e) => resolve(e.code)),
  );
  ws.addEventListener("message", (e) => messages.push(String(e.data)));
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  await waitFor(() => messages.length > 0);
  return { ws, messages, closed };
}

/** Sends raw request lines on a new connection and returns the response's status line. */
function rawStatus(port: number, lines: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: "127.0.0.1", port }, () => {
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    });
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk.toString();
      if (data.includes("\r\n")) {
        socket.destroy();
        resolve(data.split("\r\n")[0] as string);
      }
    });
    socket.on("error", reject);
    socket.setTimeout(5_000, () => {
      socket.destroy();
      reject(new Error("no answer"));
    });
  });
}

/** The common name of the certificate a TLS listener presents for a server name. */
function certificateOf(port: number, servername?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = tlsConnect(
      { host: "127.0.0.1", port, rejectUnauthorized: false, ...(servername ? { servername } : {}) },
      () => {
        const subject = socket.getPeerCertificate().subject as { CN?: string } | undefined;
        socket.end();
        resolve(subject?.CN ?? "");
      },
    );
    socket.on("error", reject);
  });
}

/**
 * Sends requests in a loop until `done` settles: on keep-alive connections, or on a new
 * connection each, and counts the ones that failed.
 */
async function loop(url: URL, fresh: boolean, done: Promise<unknown>) {
  let finished = false;
  void done.finally(() => {
    finished = true;
  });
  let ok = 0;
  let failed = 0;
  /** Why requests failed: an HTTP status, or the error of a connection that failed. */
  const statuses: number[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  while (!finished) {
    try {
      const response = await fetch(new URL("/who", url), fresh ? { keepalive: false } : {});
      seen.add((await response.text()).split(" ")[0] as string);
      if (response.status === 200) ok++;
      else {
        failed++;
        statuses.push(response.status);
      }
    } catch (error) {
      failed++;
      errors.push(String(error));
    }
  }
  return { ok, failed, statuses, errors, seen };
}

describe("listeners", () => {
  // @doc docs/guides/listeners.md#opening-a-listener
  test("a device serves HTTP on a listener of its own, on 127.0.0.1 by default", async () => {
    const { running, rec } = await startRack(listenerRack());
    const url = await urlOf(running);
    expect(url.hostname).toBe("127.0.0.1");
    expect(await text(new URL("/who", url))).toMatch(/^v1:\w+ 1$/);
    // Bun counts a request until its response is written; the counters catch up at once after.
    await waitFor(() => statusOf(running).listeners[0]?.requests === 0);
    // racku's ListenerStatus is the type of what status() reports of a listener.
    // @decision .agents/decisions/261124_100151-after-the-dashboard-review.md#listenerstatus-is-the-type-of-a-listeners-status
    const listeners: ListenerStatus[] = statusOf(running).listeners;
    expect(listeners).toEqual([{ url: url.href, certificates: [], requests: 0, webSockets: 0 }]);
    expect(rec.logs).toContainEqual(
      expect.objectContaining({
        device: "listener",
        message: "listening",
        data: { url: url.href },
      }),
    );
  });

  // @doc docs/guides/listeners.md#opening-a-listener
  test("routes, static responses, methods, and an error handler serve as in Bun", async () => {
    const { running } = await startRack(listenerRack());
    const url = await urlOf(running);
    expect(await text(new URL("/route/abc", url))).toBe("v1 route abc");
    expect(await text(new URL("/static", url))).toBe("static");
    expect(await text(new URL("/methods", url), { method: "POST" })).toBe("v1 post");
    const thrown = await fetch(new URL("/throw", url));
    expect([thrown.status, await thrown.text()]).toEqual([500, "handled: thrown on purpose"]);
    expect(await text(new URL("/ip", url))).toBe("127.0.0.1");
  });

  // @doc docs/guides/listeners.md#opening-a-listener
  // @decision .agents/decisions/261122_011655-security-review-fixes.md#the-http-panel-and-listeners
  test("a request reaches a route only when its normalized path fits the route, with the same params", async () => {
    const { running } = await startRack(listenerRack());
    const { port } = await urlOf(running);
    const send = async (path: string) => {
      const lines = [`GET ${path} HTTP/1.1`, `Host: 127.0.0.1:${port}`, "Connection: close"];
      return (await dripResponse(Number(port), lines, [], 10)).split("\r\n\r\n")[1];
    };
    expect(await send("/route/abc")).toBe("v1 route abc");
    expect(await send("/route/a%20b")).toBe("v1 route a b");
    // Bun routes these to /route/:name on their raw paths, which normalizing changes, so fetch
    // takes them, as it takes a path that no route matches.
    for (const path of ["/route/..", "/route/%2e", "/route/a\\..\\abc"]) {
      expect(await send(path)).toBe("not found");
    }
  });

  // @doc docs/guides/listeners.md#opening-a-listener
  test("reload() replaces the handlers and the routes, and open WebSockets stay", async () => {
    const { running } = await startRack(listenerRack());
    const url = await urlOf(running);
    const socket = await socketTo(url);
    await control(running, "reload", "v2");
    expect(await text(new URL("/who", url))).toMatch(/^v2:/);
    expect(await text(new URL("/route/x", url))).toBe("v2 route x");
    socket.ws.send("after");
    // The open WebSocket now gets the new handlers' answers.
    await waitFor(() => socket.messages.some((m) => /^v2:\w+ after$/.test(m)));
  });

  // @doc docs/guides/listeners.md#opening-a-listener
  test("idleTimeout cuts a whole exchange, and timeout() lifts it for one request", async () => {
    const { running } = await startRack(listenerRack({ idleTimeout: 1 }));
    const url = await urlOf(running);
    const [cut, lifted] = await Promise.all([
      fetch(new URL("/slow?ms=5500", url), { keepalive: false }).then(
        (r) => r.text(),
        () => "cut",
      ),
      fetch(new URL("/long?ms=5500", url), { keepalive: false }).then((r) => r.text()),
    ]);
    expect(cut).toBe("cut");
    expect(lifted).toMatch(/ long$/);
  }, 15_000);

  // @doc docs/guides/listeners.md#swaps-and-faults
  // @doc docs/guides/devices.md#the-context
  test("ctx.serve can be called in powerOn only", async () => {
    const { running } = await startRack(listenerRack({ lateServe: true }));
    expect((await stateOf(running)).label).toBe("v1 RACK_HOOK_FAILED");
  });

  // @doc docs/guides/listeners.md#swaps-and-faults
  test("a hot swap keeps serving, finishes requests in flight, and closes WebSockets with 1012", async () => {
    const { running, rec } = await startRack(listenerRack());
    const url = await urlOf(running);
    const before = (await text(new URL("/who", url))).split(" ")[0];
    const socket = await socketTo(url);
    const slow = text(new URL("/slow?ms=600", url));
    await Bun.sleep(50);
    const swapped = running.swap("listener");
    const [kept, fresh] = await Promise.all([loop(url, false, swapped), loop(url, true, swapped)]);
    await swapped;
    expect(kept.failed).toBe(0);
    // Linux and Windows can reset a connection queued for the old listener as it stops, as the
    // README says; no request fails with a status.
    expect(fresh.statuses).toEqual([]);
    expect(fresh.failed).toBeLessThanOrEqual(LINUX || WINDOWS ? 2 : 0);
    expect(await slow).toBe(`${before} slow`);
    expect(await socket.closed).toBe(1012);
    const after = (await text(new URL("/who", url))).split(" ")[0];
    expect(after).not.toBe(before);
    expect(rec.logs).toContainEqual(
      expect.objectContaining({
        device: "listener",
        message: "listener handed over",
        data: { url: url.href, from: expect.any(String), to: expect.any(String) },
      }),
    );
  });

  // @doc docs/guides/listeners.md#swaps-and-faults
  test("requests during a state handover wait for the new instance and see the restored state", async () => {
    // Bun's idle timeout, 4 s at the least, would cut a request that waits longer.
    const { running, rec } = await startRack(
      listenerRack({ snapshotMs: 5_000, idleTimeout: 1 }, "./devices/listener-state.ts"),
    );
    const url = await urlOf(running, "listener-state");
    for (let i = 0; i < 3; i++) await text(new URL("/who", url));
    const swapped = running.swap("listener-state");
    await waitFor(() =>
      rec.logs.some((e) => e.message === "hook" && e.device === "listener-state"),
    );
    const answer = await text(new URL("/who", url), { keepalive: false });
    await swapped;
    // The new instance counts on from the old one's three requests.
    expect(answer).toMatch(/^v1:\w+ 4$/);
  }, 15_000);

  // @doc docs/guides/listeners.md#swaps-and-faults
  test("a response that streams on the old instance doesn't hold a state handover", async () => {
    const { running } = await startRack(listenerRack({}, "./devices/listener-state.ts"));
    const url = await urlOf(running, "listener-state");
    const old = (await text(new URL("/who", url))).split(" ")[0];
    const response = await fetch(new URL("/stream?n=20&gap=150", url));
    const streamed = response.text();
    const started = performance.now();
    const swapped = running.swap("listener-state");
    await waitFor(async () => (await text(new URL("/who", url))).split(" ")[0] !== old, 2_500);
    expect(performance.now() - started).toBeLessThan(2_500);
    await swapped;
    const lines = (await streamed).trim().split("\n");
    expect(lines.length).toBe(20);
    expect(new Set(lines.map((line) => line.split(" ")[0]))).toEqual(new Set([old]));
  });

  test("a hot swap that fails before the switch keeps the old instance listening", async () => {
    const { running } = await startRack(listenerRack());
    const url = await urlOf(running);
    const old = (await text(new URL("/who", url))).split(" ")[0];
    steer({ fail: "selfTest" });
    const swapped = running.swap("listener");
    const fresh = loop(
      url,
      true,
      swapped.catch(() => undefined),
    );
    expect((await errorOf(swapped)).code).toBe("RACK_HOOK_FAILED");
    expect((await fresh).failed).toBe(0);
    expect((await text(new URL("/who", url))).split(" ")[0]).toBe(old);
  });

  for (const hook of ["restore", "activate"]) {
    test(`a hot swap that fails at ${hook}, after the switch, listens on the old instance again, and the requests the new one held get 503`, async () => {
      const { running, rec } = await startRack(
        listenerRack({ snapshotMs: 500 }, "./devices/listener-state.ts"),
      );
      const url = await urlOf(running, "listener-state");
      const old = (await text(new URL("/who", url))).split(" ")[0];
      steer({ fail: hook });
      const swapped = running.swap("listener-state");
      await waitFor(() =>
        rec.logs.some((e) => e.message === "hook" && e.device === "listener-state"),
      );
      // The old instance stopped listening at the switch, so these requests wait in the new one,
      // whose thread the rack ends as soon as it has refused them.
      const held = await Promise.all(
        Array.from({ length: 200 }, () => fetch(new URL("/who", url), { keepalive: false })),
      );
      expect(new Set(held.map((answer) => answer.status))).toEqual(new Set([503]));
      expect((await errorOf(swapped)).code).toBe("RACK_HOOK_FAILED");
      expect((await text(new URL("/who", url), { keepalive: false })).split(" ")[0]).toBe(old);
    });
  }

  for (const how of ["restart", "cold swap"]) {
    // @doc docs/guides/listeners.md#swaps-and-faults
    test(`a ${how} refuses connections between the stop and the start, and listens on the same port again`, async () => {
      const file = how === "restart" ? "./devices/listener.ts" : "./devices/listener-cold.ts";
      const { running, rec } = await startRack(listenerRack({}, file));
      const url = await urlOf(running);
      steer({ wait: { hook: "activate", ms: 600 } });
      const replaced =
        how === "restart"
          ? running.restart("listener", { cascade: false })
          : running.swap("listener");
      // Not before the new instance has powered on: as it does, it listens for a moment, to check
      // the port, and a connection that comes just then is reset, or comes through a second later.
      await waitFor(() => rec.logs.some((e) => e.message === "waiting in activate"));
      expect(rec.logs.some((e) => e.message === "listener closed")).toBe(true);
      expect(await fetch(new URL("/who", url), { keepalive: false }).catch(() => "refused")).toBe(
        "refused",
      );
      await replaced;
      expect(await text(new URL("/who", url), { keepalive: false })).toMatch(/^v1:/);
    });
  }

  // @doc docs/guides/listeners.md#swaps-and-faults
  test("an unplug and stop() close the WebSockets with 1001", async () => {
    const { running } = await startRack({
      slots: { 1: slot("./devices/listener.ts"), 3: slot("./devices/listener-state.ts") },
    });
    const first = await socketTo(await urlOf(running));
    const second = await socketTo(await urlOf(running, "listener-state"));
    await running.unplug("listener-state");
    expect(await second.closed).toBe(1001);
    await running.stop();
    expect(await first.closed).toBe(1001);
  });

  // @doc docs/guides/listeners.md#swaps-and-faults
  // The rack closes the WebSockets once their listener has stopped, with the device's own method
  // where it has one.
  // @decision .agents/decisions/261226_221627-listener-handover.md#failure-modes
  test("a device whose own close() of a WebSocket throws restarts, leaves the rack, and stops with it all the same", async () => {
    steer({ badClose: true });
    const { running } = await startRack(listenerRack(), { drainTimeout: 200 });
    const serves = async () => {
      expect(statusOf(running).state).toBe("online");
      await socketTo(await urlOf(running));
    };
    await serves();
    await running.restart("listener");
    await serves();
    // It can't tell that its listeners have stopped, so the rack ends it, and the swap goes on.
    // @decision .agents/decisions/261227_210334-hot-swaps-of-hung-devices.md#when-the-old-instance-of-a-hot-swap-is-gone
    await running.swap("listener");
    await serves();
    await running.unplug("listener");
    await running.plug(1, slot("./devices/listener.ts"));
    await serves();
    await running.stop();
    expect(running.status()).toEqual([]);
  });

  test("a crash and a watchdog bite end the connections, and the reset listens on the same port", async () => {
    const { running, rec } = await startRack(listenerRack(), { watchdog: 1_000 });
    const url = await urlOf(running);
    const old = (await text(new URL("/who", url))).split(" ")[0];
    const socket = await socketTo(url);
    await text(new URL("/crash", url));
    await socket.closed;
    await waitFor(async () => {
      const who = await fetch(new URL("/who", url), { keepalive: false }).then(
        (r) => r.text(),
        () => "",
      );
      return who !== "" && who.split(" ")[0] !== old;
    });
    const reset = (await text(new URL("/who", url))).split(" ")[0];
    const blocked = fetch(new URL("/block?ms=3000", url), { keepalive: false }).catch(() => "cut");
    expect(await blocked).toBe("cut");
    await waitFor(
      () => rec.logs.filter((e) => e.message.startsWith("listener crashed")).length >= 1,
    );
    await waitFor(async () => {
      const who = await fetch(new URL("/who", url), { keepalive: false }).then(
        (r) => r.text(),
        () => "",
      );
      return who !== "" && who.split(" ")[0] !== reset;
    }, 10_000);
  }, 20_000);

  // A thread that takes no message can't end itself, so the rack terminates it.
  // @doc docs/guides/listeners.md#swaps-and-faults
  // @doc docs/reference/limits.md#listeners
  // @decision .agents/decisions/261226_221627-listener-handover.md#how-an-instance-with-listeners-ends
  test("a device whose event loop never turns again is reset, and its thread isn't stuck", async () => {
    const options = { watchdog: 1_000, hookTimeout: 2_000 };
    const { running, rec } = await startRack(listenerRack(), options);
    const url = await urlOf(running);
    const old = (await text(new URL("/who", url))).split(" ")[0] as string;
    await text(new URL("/block?ms=60000", url), { keepalive: false }).catch(() => "cut");
    const who = () => text(new URL("/who", url), { keepalive: false }).catch(() => "");
    await waitFor(async () => {
      const answer = await who();
      return answer !== "" && !answer.startsWith(old);
    }, 10_000);
    expect(statusOf(running).stuck).toEqual([]);
    expect(rec.logs.map((entry) => entry.message).filter((m) => m.includes("stuck"))).toEqual([]);
  }, 20_000);

  // As with a hookTimeout of 60 ms, for which no rack of the tests starts reliably. How long the
  // thread takes to stop then is up to the system: on a busy macOS, often more than 50 ms.
  // @doc docs/reference/limits.md#listeners
  // @decision .agents/decisions/261226_221627-listener-handover.md#how-an-instance-with-listeners-ends
  test("the rack terminates such a thread before its wait for the thread's end is over, also when that is short", async () => {
    steer({ spin: { hook: "activate", ms: 60_000 } });
    const firmware = await buildFirmware(join(FIXTURES, "devices", "listener.ts"), FIXTURES);
    const host = {
      onData: () => {},
      onLog: () => {},
      onExit: () => {},
      onBite: () => {},
      onAsk: () => Promise.resolve({ guarded: false }),
    };
    const terminate = spyOn(Worker.prototype, "terminate");
    try {
      const instance = new Instance(firmware, "listener", host);
      const boot = { name: "listener", u: 1, config: undefined, baseDir: FIXTURES };
      const bounds = { callTimeout: 5_000, watchdog: 0, queueLimit: 100, logLimit: 1_000 };
      await instance.boot({ ...boot, ...bounds, timeout: 10_000 });
      await instance.hook("powerOn", 10_000, { listeners: [] });
      const activated = instance.hook("activate", 10_000).catch(() => "ended");
      await Bun.sleep(50);
      const ending = instance.end(60);
      expect(terminate).not.toHaveBeenCalled();
      await ending;
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(await activated).toBe("ended");
      await instance.closed;
    } finally {
      terminate.mockRestore();
    }
  }, 30_000);

  // @decision .agents/decisions/261226_221627-listener-handover.md#how-an-instance-with-listeners-ends
  test("no code of the device runs as the rack ends its instance, such as its own listener of the thread's exit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "racku-test-"));
    const exited = join(dir, "exited");
    try {
      steer({ exited });
      const { running } = await startRack(listenerRack());
      const url = await urlOf(running);
      await running.swap("listener");
      await running.restart("listener");
      expect(existsSync(exited)).toBe(false);
      // The end of its own that the device's code asks for does run it.
      await text(new URL("/crash", url));
      await waitFor(() => existsSync(exited));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // @doc docs/guides/listeners.md#swaps-and-faults
  test("a listener on port 0 keeps its port through swaps, restarts, resets, and fallbacks", async () => {
    const { running } = await startRack(listenerRack({ port: 0 }));
    const url = (await urlOf(running)).href;
    await running.swap("listener");
    expect((await urlOf(running)).href).toBe(url);
    await running.restart("listener", { cascade: false });
    expect((await urlOf(running)).href).toBe(url);
    // A crash on probation, right after the swap, falls back to the known-good firmware.
    await running.swap("listener");
    await text(new URL("/crash", url));
    await waitFor(async () => statusOf(running).state !== "online");
    await waitFor(
      async () => (await fetch(new URL("/who", url)).catch(() => undefined))?.status === 200,
    );
    expect((await urlOf(running)).href).toBe(url);
    await text(new URL("/crash", url));
    await waitFor(
      async () => (await fetch(new URL("/who", url)).catch(() => undefined))?.status === 200,
    );
    expect((await urlOf(running)).href).toBe(url);
  }, 20_000);

  // A change of form is a hot swap that keeps the firmware, between a Worker of the rack's process
  // and a child process of the device's own, which share the port for a moment, as two children do
  // across a hot swap.
  // @doc docs/guides/listeners.md#swaps-and-faults
  // @doc docs/guides/listeners.md#observation
  // @doc docs/guides/updates.md#changed-plans-and-edited-manifests
  // @decision .agents/decisions/261211_025602-chassis-details.md#a-change-of-form
  test("a change of form in an edited manifest hands the listener over, from the rack's process to the device's child and back, on its port", async () => {
    const placed = (form?: "sled" | "chassis") => ({
      slots: { 1: slot("./devices/listener.ts", { config: { port: 0 }, form }) },
    });
    const { running, rec } = await startRack(placed("sled"));
    const url = (await urlOf(running)).href;
    const firmware = statusOf(running).firmware;
    const who = async () =>
      (await text(new URL("/who", url), { keepalive: false })).split(" ")[0] as string;
    const sled = await who();
    const unchanged = [{ device: "listener", from: firmware, to: firmware, mode: "hot" as const }];
    expect(await running.reload(rack("test", placed("chassis")))).toEqual(unchanged);
    expect(statusOf(running).form).toBe("chassis");
    expect((await urlOf(running)).href).toBe(url);
    const chassis = await who();
    expect(chassis).not.toBe(sled);
    expect(await running.reload(rack("test", placed()))).toEqual(unchanged);
    expect("form" in statusOf(running)).toBe(false);
    expect((await urlOf(running)).href).toBe(url);
    expect([sled, chassis]).not.toContain(await who());
    const handedOver = { url, from: firmware, to: firmware };
    expect(rec.logs.filter((entry) => entry.message === "listener handed over")).toEqual([
      expect.objectContaining({ device: "listener", data: handedOver }),
      expect.objectContaining({ device: "listener", data: handedOver }),
    ]);
  });

  // @doc docs/guides/listeners.md#swaps-and-faults
  // @doc docs/guides/listeners.md#observation
  test("listeners on port 0 that serve() opens at once keep their ports, each its own, through swaps and restarts", async () => {
    const { running } = await startRack(
      listenerRack({ port: 0, tls: ONE, more: [{ port: 0 }, { port: 0 }], atOnce: true }),
    );
    const urls = () => statusOf(running).listeners.map((listener) => listener.url);
    const before = urls();
    // In the order of the serve() calls: the TLS listener, whose checks await, comes first.
    expect(before[0]).toBe((await urlOf(running)).href);
    expect(before.map((url) => new URL(url).protocol)).toEqual(["https:", "http:", "http:"]);
    expect(new Set(before.map((url) => new URL(url).port)).size).toBe(3);
    /** Every listener answers on its own port. */
    const answered = async () => {
      for (const url of before) {
        const response = await fetch(new URL("/who", url), {
          keepalive: false,
          tls: { rejectUnauthorized: false },
        });
        expect(await response.text()).toMatch(/^v1:/);
      }
    };
    await answered();
    await running.swap("listener");
    expect(urls()).toEqual(before);
    await answered();
    await running.restart("listener", { cascade: false });
    expect(urls()).toEqual(before);
    await answered();
  });

  for (const atOnce of [false, true]) {
    // @doc docs/guides/listeners.md#swaps-and-faults
    // @doc docs/guides/listeners.md#observation
    test(`listeners on port 0 keep their ports by hostname when the next instance opens them in another order, ${atOnce ? "at once" : "one after the other"}`, async () => {
      const { running } = await startRack(
        listenerRack({ port: 0, more: [{ port: 0, hostname: "0.0.0.0" }], atOnce }),
      );
      const urls = () => statusOf(running).listeners.map((listener) => listener.url);
      const before = urls();
      expect(before.map((url) => new URL(url).hostname)).toEqual(["127.0.0.1", "0.0.0.0"]);
      const [loopback, everywhere] = before.map((url) => Number(new URL(url).port)) as [
        number,
        number,
      ];
      expect(loopback).not.toBe(everywhere);
      /**
       * Which listener answers on each port, reached through 127.0.0.1, since Windows connects to
       * no 0.0.0.0: the one on 0.0.0.0 serves any host, and the one on 127.0.0.1 refuses it.
       */
      const answered = async () => {
        const lines = ["GET /who HTTP/1.1", "Host: anything.test", "Connection: close"];
        expect(await rawStatus(loopback, lines)).toStartWith("HTTP/1.1 403");
        expect(await rawStatus(everywhere, lines)).toStartWith("HTTP/1.1 200");
      };
      await answered();
      // The next instance opens the listener on 0.0.0.0 first, and status() lists it first.
      steer({ reverse: true });
      await running.swap("listener");
      expect(urls()).toEqual(before.toReversed());
      await answered();
      // The one after it opens them in the first order again, after the stop of the one before.
      steer({});
      await running.restart("listener", { cascade: false });
      expect(urls()).toEqual(before);
      await answered();
    });
  }

  // @doc docs/guides/listeners.md#swaps-and-faults
  test("a thread stuck in native code keeps its port, and status() lists its listeners", async () => {
    const dir = await mkdtemp(join(tmpdir(), "racku-test-"));
    const pipe = await blockingPipe(dir);
    try {
      steer({ jam: pipe.path });
      const { running } = await startRack(listenerRack(), { watchdog: 1_000, hookTimeout: 1_000 });
      const url = await urlOf(running);
      void fetch(new URL("/jam", url)).catch(() => undefined);
      await waitFor(() => statusOf(running).stuck.length === 1, 10_000);
      expect(statusOf(running).stuck[0]?.listeners).toEqual([
        { url: url.href, certificates: [], requests: expect.any(Number), webSockets: 0 },
      ]);
      // The system still accepts connections to the port, and nothing answers them.
      const unanswered = await Promise.race([
        fetch(new URL("/who", url), { keepalive: false }).then(
          () => "answered",
          () => "failed",
        ),
        Bun.sleep(1_000).then(() => "no answer"),
      ]);
      expect(unanswered).toBe("no answer");
      delete process.env.RACKU_TEST_LISTENER;
      expect(await pipe.release()).toBe(true);
      await waitFor(() => statusOf(running).stuck.length === 0, 10_000);
      await running.restart("listener", { cascade: false });
      expect(await text(new URL("/who", url))).toMatch(/^v1:/);
    } finally {
      await pipe.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

// As a server stops, Bun closes the connections that wait between two requests, and leaves those
// open on which a request has only begun, or none has. The connections here speak TLS, since Linux
// gives a server one that has sent nothing only after a second, and until then it closes with the
// server.
// @doc docs/guides/listeners.md#swaps-and-faults
// @decision .agents/decisions/261226_221627-listener-handover.md#requests-that-come-to-an-instance-that-has-left-service
describe("requests that are still coming as their instance leaves service", () => {
  const WHO = "GET /who HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n";
  const UPGRADE = `${["GET /ws HTTP/1.1", "Host: 127.0.0.1", ...UPGRADE_HEADERS].join("\r\n")}\r\n\r\n`;

  const switched = (rec: { logs: { message: string }[] }) =>
    waitFor(() => rec.logs.some((entry) => entry.message === "listener handed over"));

  test("the old instance answers them, and closes a WebSocket among them with 1012", async () => {
    const { running, rec } = await startRack(listenerRack({ tls: ONE }));
    const url = await urlOf(running);
    const old = (await text(new URL("/who", url), INSECURE)).split(" ")[0];
    const port = Number(url.port);
    const begun = await rawConnection(port, WHO.slice(0, 20), true);
    const silent = await rawConnection(port, "", true);
    const socket = await rawConnection(port, UPGRADE.slice(0, -2), true);
    const swapped = running.swap("listener");
    await switched(rec);
    begun.send(WHO.slice(20));
    silent.send(WHO);
    socket.send("\r\n");
    await Promise.all([begun.closed, silent.closed, socket.closed]);
    for (const { received } of [begun, silent]) {
      expect(received()).toStartWith("HTTP/1.1 200 OK\r\n");
      expect(received()).toContain(`\r\n\r\n${old} `);
    }
    expect(socket.received()).toStartWith("HTTP/1.1 101 ");
    // The device's message as it opens, then a close frame with the code 0x03f4, which is 1012.
    expect(socket.received()).toContain(`${old} open `);
    expect(socket.received()).toEndWith("\x88\x11\x03\xf4service restart");
    await swapped;
    expect((await text(new URL("/who", url), INSECURE)).split(" ")[0]).not.toBe(old);
  });

  test("the old instance answers them, too, once the calls that were in flight have ended", async () => {
    const { running, rec } = await startRack(listenerRack({ tls: ONE }));
    const url = await urlOf(running);
    const old = (await text(new URL("/who", url), INSECURE)).split(" ")[0];
    const letGo = await rawConnection(Number(url.port), "", true);
    const silent = await rawConnection(Number(url.port), "", true);
    const call = control(running, "hold");
    const swapped = running.swap("listener");
    await switched(rec);
    letGo.send(WHO.replace("/who", "/let-go"));
    await call;
    silent.send(WHO);
    await silent.closed;
    expect(silent.received()).toStartWith("HTTP/1.1 200 OK\r\n");
    expect(silent.received()).toContain(`\r\n\r\n${old} `);
    await swapped;
  });

  for (const [how, file, device] of [
    ["a hot swap", "./devices/listener-state.ts", "listener-state"],
    ["a cold swap whose drain ran out", "./devices/listener-cold.ts", "listener"],
  ] as const) {
    test(`they get 503 once the device's state goes to the next instance, in ${how}`, async () => {
      const { running, rec } = await startRack(listenerRack({ snapshotMs: 500, tls: ONE }, file), {
        drainTimeout: 200,
      });
      const url = await urlOf(running, device);
      // A hot swap that hands the state over fails when a request outlasts the drain.
      const outlasting =
        device === "listener" &&
        text(new URL("/long?ms=5000", url), INSECURE).catch(() => "cut off");
      const begun = await rawConnection(Number(url.port), WHO.slice(0, 20), true);
      const silent = await rawConnection(Number(url.port), "", true);
      const swapped = running.swap(device);
      await waitFor(() => rec.logs.some((entry) => entry.message === "hook"));
      begun.send(WHO.slice(20));
      silent.send(WHO);
      await Promise.all([begun.closed, silent.closed]);
      expect(begun.received()).toStartWith("HTTP/1.1 503 ");
      expect(silent.received()).toStartWith("HTTP/1.1 503 ");
      await swapped;
      if (outlasting !== false) expect(await outlasting).toBe("cut off");
    });
  }

  test("they get 503 as the old instance powers off, also when its drain ran out", async () => {
    steer({ wait: { hook: "powerOff", ms: 500 } });
    const { running, rec } = await startRack(listenerRack({ tls: ONE }), { drainTimeout: 200 });
    const url = await urlOf(running);
    const outlasting = text(new URL("/long?ms=5000", url), INSECURE).catch(() => "cut off");
    const silent = await rawConnection(Number(url.port), "", true);
    await waitFor(() => statusOf(running).listeners[0]?.requests === 1);
    steer({});
    const swapped = running.swap("listener");
    await waitFor(() => rec.logs.some((entry) => entry.message === "waiting in powerOff"));
    silent.send(WHO);
    await silent.closed;
    expect(silent.received()).toStartWith("HTTP/1.1 503 ");
    await swapped;
    expect(await outlasting).toBe("cut off");
  });

  // The rack's thread is busy here from the switch on, so that it learns late that the instance has
  // drained, a second after the switch, and has the instance power off later still.
  test("they get 503 from when the old instance has drained", async () => {
    const { running, rec } = await startRack(listenerRack({ tls: ONE }));
    const { port } = await urlOf(running);
    const client = Bun.spawn([process.execPath, `${FIXTURES}/late-client.ts`, port, "1500"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    const output = client.stdout.getReader();
    expect(new TextDecoder().decode((await output.read()).value)).toStartWith("connected");
    const swapped = running.swap("listener");
    await switched(rec);
    client.stdin.write("go");
    await client.stdin.flush();
    Bun.sleepSync(2_500);
    expect(new TextDecoder().decode((await output.read()).value)).toStartWith("HTTP/1.1 503 ");
    await client.stdin.end();
    await client.exited;
    await swapped;
  });

  test.skipIf(!MIGRATES && !SETTINGS)(
    "with net.ipv4.tcp_migrate_req, the new instance answers on a connection that waited for the old one's listener",
    async () => {
      expect(MIGRATES).toBe(true);
      const { running } = await startRack(listenerRack());
      const url = await urlOf(running);
      const old = (await text(new URL("/who", url))).split(" ")[0];
      const waiting = await rawConnection(Number(url.port));
      await running.swap("listener");
      waiting.send(WHO);
      await waitFor(() => waiting.received().includes("\r\n\r\nv1:"));
      expect(waiting.received()).toStartWith("HTTP/1.1 200 OK\r\n");
      expect(waiting.received()).not.toContain(`${old} `);
      waiting.close();
    },
  );

  test("a connection that stays silent holds the end of a swap for a second", async () => {
    const { running, rec } = await startRack(listenerRack({ tls: ONE }));
    const { port } = await urlOf(running);
    const silent = await rawConnection(Number(port), "", true);
    const swapped = running.swap("listener");
    await switched(rec);
    const since = performance.now();
    await swapped;
    const took = performance.now() - since;
    expect(took).toBeGreaterThan(900);
    expect(took).toBeLessThan(5_000);
    // It ends with the instance.
    await silent.closed;
    expect(silent.received()).toBe("");
  });

  test("a new instance that crashes meanwhile is brought back at once, without that wait", async () => {
    const { running, rec } = await startRack(listenerRack({ tls: ONE }));
    const url = await urlOf(running);
    const silent = await rawConnection(Number(url.port), "", true);
    steer({ crashMs: 50 });
    const swapped = running.swap("listener");
    await switched(rec);
    steer({});
    await waitFor(() => rec.logs.some((entry) => /^listener crashed/.test(entry.message)));
    const since = performance.now();
    await waitFor(() => rec.logs.some((entry) => entry.message === "listener resetting"));
    // The old instance would have waited until a second after the switch.
    expect(performance.now() - since).toBeLessThan(700);
    await Promise.all([swapped, silent.closed]);
    await waitFor(() => statusOf(running).state === "online");
    expect(await text(new URL("/who", url), INSECURE)).toStartWith("v1:");
  });

  // @decision .agents/decisions/261227_041229-crash-after-hot-swap.md#starting-again-beside-the-old-instance
  test("so is one that crashes again, whose next start waits for the old instance", async () => {
    const { running, rec } = await startRack(listenerRack({ tls: ONE }));
    const url = await urlOf(running);
    const silent = await rawConnection(Number(url.port), "", true);
    const said = (what: string) =>
      rec.logs.filter(({ message }) => message === `listener ${what}`).length;
    steer({ crashMs: 50 });
    const swapped = running.swap("listener");
    await waitFor(() => said("waits for its old instance to end before it starts again") === 1);
    const since = performance.now();
    steer({});
    await waitFor(() => said("resetting") === 2);
    // The old instance would have waited until a second after the switch.
    expect(performance.now() - since).toBeLessThan(500);
    await Promise.all([swapped, silent.closed]);
    await waitFor(() => statusOf(running).state === "online");
    expect(await text(new URL("/who", url), INSECURE)).toStartWith("v1:");
  });

  // Bun, up to 1.5.0, answers a request without a body with `204 No Content` when another thread
  // terminates the one that is taking it, and its client can't tell that from the device's answer.
  // The last part of each request here comes at another moment around the end of the old instance.
  // @decision .agents/decisions/261226_221627-listener-handover.md#how-an-instance-with-listeners-ends
  test("one that comes just as its instance ends gets the device's answer, a 503, or a closed connection", async () => {
    const { running, rec } = await startRack(listenerRack());
    const port = Number((await urlOf(running)).port);
    const turn = () => new Promise((resolve) => setImmediate(resolve));
    const answers = new Set<string>();
    for (let round = 0; round < 40; round++) {
      const begun = await rawConnection(port, WHO.slice(0, 20));
      // Time for the instance to take the connection, so that only the last part is to come.
      await Bun.sleep(5);
      const from = rec.logs.length;
      const restarted = running.restart("listener");
      while (!rec.logs.slice(from).some((entry) => entry.message === "listener closed")) {
        await turn();
      }
      const until = performance.now() + (round % 10) / 10;
      while (performance.now() < until) await turn();
      begun.send(WHO.slice(20));
      await Promise.all([begun.closed, restarted]);
      answers.add(begun.received().slice(0, "HTTP/1.1 200".length));
    }
    for (const answer of answers) expect(["HTTP/1.1 200", "HTTP/1.1 503", ""]).toContain(answer);
  }, 60_000);

  // A busy machine can take longer than the rack waits, so one restart without it is enough.
  // @decision .agents/decisions/261226_221627-listener-handover.md#how-an-instance-with-listeners-ends
  test("the thread of a sled device with listeners ends itself, and the rack terminates none", async () => {
    const { running } = await startRack({
      slots: { 1: slot("./devices/listener.ts", { form: "sled" }) },
    });
    const terminate = spyOn(Worker.prototype, "terminate");
    try {
      const terminated: number[] = [];
      while (!terminated.includes(0) && terminated.length < 5) {
        terminate.mockClear();
        await running.restart("listener");
        terminated.push(terminate.mock.calls.length);
      }
      expect(terminated).toContain(0);
    } finally {
      terminate.mockRestore();
    }
  });
});

// @doc docs/guides/listeners.md#conflicts
describe("listener conflicts", () => {
  test("two devices on one port fail with RACK_HOOK_FAILED and name the holder", async () => {
    const port = await freePort();
    const error = await errorOf(
      startRack({
        slots: {
          1: slot("./devices/listener.ts", { config: { port } }),
          3: slot("./devices/listener-state.ts", { config: { port } }),
        },
      }),
    );
    expect(error.code).toBe("RACK_HOOK_FAILED");
    expect(error.data).toMatchObject({ listener: `127.0.0.1:${port}`, holder: "listener" });
  });

  // The rack cuts the host name before it joins it into its refusal, which goes back to the
  // device's thread, as the rejection of start() holds it.
  // @doc docs/reference/reports.md#errors-in-reports
  // @doc docs/reference/limits.md#supervision-and-history
  // @decision .agents/decisions/261212_044259-log-entry-bounds.md#tests
  test("a refusal of a host name of 20,000 characters holds 16,384 of them, in its message and in data.listener", async () => {
    const port = await freePort();
    const hostname = "h".repeat(20_000);
    const error = await errorOf(
      startRack({
        slots: {
          1: slot("./devices/listener.ts", { config: { port } }),
          3: slot("./devices/listener-state.ts", { config: { port, hostname } }),
        },
      }),
    );
    expect(error.code).toBe("RACK_HOOK_FAILED");
    const host = `${"h".repeat(16_383)}…`;
    // Compared as booleans: a failed toEqual() of texts of 16,384 characters prints them whole.
    expect(
      error.message === `listener-state: ctx.serve: ${host}:${port} is taken by listener`,
    ).toBe(true);
    const { listener, holder } = error.data as { listener: string; holder: string };
    expect([listener === `${host}:${port}`, holder]).toEqual([true, "listener"]);
  });

  test("one port on two hostnames conflicts in one rack", async () => {
    const port = await freePort();
    const error = await errorOf(
      startRack({
        slots: {
          1: slot("./devices/listener.ts", { config: { port, hostname: "0.0.0.0" } }),
          3: slot("./devices/listener-state.ts", { config: { port } }),
        },
      }),
    );
    expect(error.data).toMatchObject({ holder: "listener" });
  });

  // The table refuses the second listener before anything binds its address, so ::1 needs no
  // IPv6 on the machine.
  for (const [hostname, atOnce] of [
    ["127.0.0.1", false],
    ["0.0.0.0", false],
    ["::1", false],
    ["127.0.0.1", true],
    ["::1", true],
  ] as const) {
    test(`two listeners of one device on one port conflict: 127.0.0.1 and ${hostname}, ${atOnce ? "opened at once" : "one after the other"}`, async () => {
      const port = await freePort();
      const error = await errorOf(
        startRack(listenerRack({ port, more: [{ port, hostname }], atOnce })),
      );
      expect([error.code, error.data]).toEqual([
        "RACK_HOOK_FAILED",
        { listener: `${hostname}:${port}`, holder: "listener" },
      ]);
    });
  }

  for (const reusePort of [false, true]) {
    test(`a port that another process holds ${reusePort ? "with" : "without"} reusePort fails with the holder "another process"`, async () => {
      const port = await freePort();
      const other = Bun.serve({
        hostname: "127.0.0.1",
        port,
        reusePort,
        fetch: () => new Response(),
      });
      try {
        const error = await errorOf(startRack(listenerRack({ port })));
        expect(error.code).toBe("RACK_HOOK_FAILED");
        expect(error.data).toMatchObject({
          listener: `127.0.0.1:${port}`,
          holder: "another process",
          cause: "EADDRINUSE",
        });
      } finally {
        await other.stop(true);
      }
    });
  }

  test("a second rack on the same port is refused", async () => {
    const port = await freePort();
    await startRack(listenerRack({ port }));
    const second = start(rack("second", listenerRack({ port })), {
      baseDir: FIXTURES,
      logger: () => {},
    });
    expect((await errorOf(second)).data).toMatchObject({ holder: "another process" });
  });

  // @doc docs/guides/listeners.md#swaps-and-faults
  test("a device that catches a rejected serve() still fails its powerOn", async () => {
    const port = await freePort();
    const other = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() });
    try {
      const error = await errorOf(startRack(listenerRack({ port, catchServe: true })));
      expect(error.code).toBe("RACK_HOOK_FAILED");
      expect(error.data).toMatchObject({ holder: "another process" });
    } finally {
      await other.stop(true);
    }
  });
});

// The Worker host on its own, with probes that give the ports a test picks, as the system can:
// it gives a probe the port that another probe just closed, rarely, which no test can make happen.
// @decision .agents/decisions/261118_070617-panels-as-devices.md#port-0
// @decision .agents/decisions/261118_070617-panels-as-devices.md#conflicts
describe("serve() calls in the Worker host", () => {
  /**
   * A host of listeners whose probes `probe` answers, in `powerOn`, the asks it made, and what it
   * last reported.
   */
  function hostOf(
    probe: (hostname: string, port: number) => Promise<number>,
    inherited: InheritedListener[] = [],
    queueLimit = 1,
  ) {
    const asks: ReserveAsk[] = [];
    let reports: ListenerReport[] = [];
    const host = new ListenerHost({
      name: () => "probed",
      queueLimit: () => queueLimit,
      ask: (ask) => {
        asks.push(ask);
        return Promise.resolve({ guarded: false });
      },
      report: (listeners) => {
        reports = listeners;
      },
      log: () => {},
      note: () => {},
      count: () => {},
      wake: () => {},
      crash: () => {},
      probe,
    });
    host.begin(inherited);
    return { host, asks, reported: () => reports };
  }

  /** A probe that gives the ports of `ports` in turn for port 0, and counts its probes. */
  function scripted(ports: number[]) {
    const probes = { count: 0 };
    const probe = (_hostname: string, port: number) => {
      probes.count++;
      if (port !== 0) return Promise.resolve(port);
      const next = ports.shift();
      return next === undefined ? Promise.reject(new Error("no port left")) : Promise.resolve(next);
    };
    return { probe, probes };
  }

  const urls = (host: ListenerHost) => host.reports().map((report) => [report.index, report.url]);
  const placed = (asks: ReserveAsk[]) =>
    asks.map((ask): [number, number] => [ask.ordinal, ask.port]);

  test("calls made at once take their places in the order of the calls, whichever finishes first", async () => {
    // The first call's probe answers last.
    const delays = [30, 0];
    let next = 5001;
    const { host, asks } = hostOf(async () => {
      const port = next++;
      await Bun.sleep(delays.shift() ?? 0);
      return port;
    });
    await Promise.all([host.serve({ port: 0 }), host.serve({ port: 0 })]);
    await host.end();
    expect(placed(asks)).toEqual([
      [1, 5002],
      [0, 5001],
    ]);
    expect(urls(host)).toEqual([
      [0, "http://127.0.0.1:5001/"],
      [1, "http://127.0.0.1:5002/"],
    ]);
  });

  test("of 17 calls made at once, the host itself refuses the last", async () => {
    let next = 5001;
    const { host, asks } = hostOf(async () => next++);
    const calls = Array.from({ length: 17 }, () => host.serve({ port: 0 }));
    const outcomes = await Promise.allSettled(calls);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(16);
    const last = outcomes[16] as PromiseRejectedResult;
    const error = last.reason as RackError;
    expect([error.code, error.message]).toEqual([
      "RACK_HOOK_FAILED",
      "probed: ctx.serve: an instance has at most 16 listeners",
    ]);
    expect(asks).toHaveLength(16);
    expect(await errorOf(host.end())).toBe(error);
  });

  for (const atOnce of [false, true]) {
    test(`a probe that gives the port of another listener of the instance probes again, ${atOnce ? "at once" : "one after the other"}`, async () => {
      const { host, asks } = hostOf(scripted([5001, 5001, 5002]).probe);
      if (atOnce) await Promise.all([host.serve({ port: 0 }), host.serve({ port: 0 })]);
      else for (let i = 0; i < 2; i++) await host.serve({ port: 0 });
      await host.end();
      expect(placed(asks).sort(([a], [b]) => a - b)).toEqual([
        [0, 5001],
        [1, 5002],
      ]);
      expect(urls(host)).toEqual([
        [0, "http://127.0.0.1:5001/"],
        [1, "http://127.0.0.1:5002/"],
      ]);
    });
  }

  test("a probe that gives a port that the device keeps for another listener probes again", async () => {
    const kept = { hostname: "127.0.0.1", declared: 0, ordinal: 0, port: 5001, held: false };
    const { host, asks } = hostOf(scripted([5001, 5002]).probe, [kept]);
    await host.serve({ hostname: "localhost", port: 0 });
    await host.end();
    expect(asks).toEqual([
      { kind: "reserve", hostname: "localhost", declared: 0, ordinal: 0, port: 5002 },
    ]);
  });

  // The rack ends the thread of an instance that it doesn't install as soon as the listeners have
  // stopped, and a connection whose answer Bun hasn't written by then closes without one.
  // @decision .agents/decisions/261118_070617-panels-as-devices.md#hot-swaps
  test("listeners that stop before the install have answered 503 to every request that waited for it", async () => {
    const port = await freePort();
    const { host } = hostOf(() => Promise.resolve(port), [], 100);
    await host.serve({ port: 0, fetch: () => new Response("served") });
    await host.end();
    host.listen([{ port, shared: true }]);
    const answers = Array.from({ length: 100 }, () =>
      rawStatus(port, ["GET / HTTP/1.1", "Host: 127.0.0.1"]),
    );
    await waitFor(() => host.pending === 100);
    await host.unlisten(1012);
    expect(host.pending).toBe(0);
    expect(new Set(await Promise.all(answers))).toEqual(
      new Set(["HTTP/1.1 503 Service Unavailable"]),
    );
  });

  test("a request that comes on a connection of theirs after that gets 503 too, and isn't held", async () => {
    const port = await freePort();
    const { host } = hostOf(() => Promise.resolve(port), [], 100);
    await host.serve({ port: 0, fetch: () => new Response("served") });
    await host.end();
    host.listen([{ port, shared: true }]);
    const late = await rawConnection(port, "GET / HTTP/1.1\r\n");
    // Time for the server to take the connection.
    await Bun.sleep(20);
    await host.unlisten(1012);
    late.send("Host: 127.0.0.1\r\n\r\n");
    await late.closed;
    expect(late.received()).toStartWith("HTTP/1.1 503 ");
  });

  // @decision .agents/decisions/261226_221627-listener-handover.md#the-way-back
  test("those that bind before another one fails are reported, and stop as any others", async () => {
    const [port, taken] = [await freePort(), await freePort()];
    const other = Bun.serve({
      hostname: "127.0.0.1",
      port: taken,
      reusePort: false,
      fetch: () => new Response(),
    });
    try {
      const ports = [port, taken];
      const { host, reported } = hostOf(() => Promise.resolve(ports.shift() as number), [], 100);
      for (let i = 0; i < 2; i++) await host.serve({ port: 0, fetch: () => new Response("on") });
      await host.end();
      const orders = [port, taken].map((each) => ({ port: each, shared: false }));
      expect(() => host.listen(orders)).toThrow(`127.0.0.1:${taken} did not bind`);
      expect(reported().map((report) => report.listening)).toEqual([true, false]);
      const answer = rawStatus(port, ["GET / HTTP/1.1", "Host: 127.0.0.1"]);
      await waitFor(() => host.pending === 1);
      expect(await host.unlisten(1012)).toEqual([`http://127.0.0.1:${port}/`]);
      expect(await answer).toBe("HTTP/1.1 503 Service Unavailable");
      expect(reported().map((report) => report.listening)).toEqual([false, false]);
      // One that is back in service, as the old one of a swap that failed, serves at once.
      expect(() => host.listen(orders)).toThrow("did not bind");
      expect(await text(`http://127.0.0.1:${port}/`, { keepalive: false })).toBe("on");
      await host.unlisten(1012);
    } finally {
      await other.stop(true);
    }
  });

  test("a listener whose probes give such ports 8 times in a row fails, and powerOn with it", async () => {
    const { probe, probes } = scripted(Array(9).fill(5001));
    const { host, asks } = hostOf(probe);
    await host.serve({ port: 0 });
    const error = await errorOf(host.serve({ port: 0 }));
    expect([error.code, error.message, error.data]).toEqual([
      "RACK_HOOK_FAILED",
      "probed: ctx.serve: 127.0.0.1:0 got no free port: the system gave 8 ports in a row that other listeners of the device have",
      { listener: "127.0.0.1:0" },
    ]);
    expect(probes.count).toBe(9);
    expect(placed(asks)).toEqual([[0, 5001]]);
    expect(await errorOf(host.end())).toBe(error);
  });
});

// @doc docs/guides/listeners.md#opening-a-listener
describe("listener defaults and limits", () => {
  test("a loopback listener answers 403 for another host, WebSocket upgrades included", async () => {
    const { running } = await startRack(listenerRack({ allowedHosts: ["app.test"] }));
    const { port } = await urlOf(running);
    const status = (host: string, path = "/who", extra: string[] = []) =>
      rawStatus(Number(port), [
        `GET ${path} HTTP/1.1`,
        `Host: ${host}`,
        "Connection: close",
        ...extra,
      ]);
    expect(await status("evil.test")).toStartWith("HTTP/1.1 403");
    const upgrade = [
      "Upgrade: websocket",
      "Connection: Upgrade",
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
      "Sec-WebSocket-Version: 13",
    ];
    expect(await status("evil.test", "/ws", upgrade)).toStartWith("HTTP/1.1 403");
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, "app.test"]) {
      expect(await status(host)).toStartWith("HTTP/1.1 200");
    }
    // A Host of another form than name, name:port, [ipv6], or [ipv6]:port gets 403.
    // @decision .agents/decisions/261122_011655-security-review-fixes.md#the-http-panel-and-listeners
    for (const host of [
      `127.0.0.1:${port}x`,
      "127.0.0.1:99999",
      `127.0.0.1:${port}/x`,
      "127.0.0.1@evil.test",
      "[::1",
      "127.0.0.1:",
    ]) {
      expect(await status(host)).toStartWith("HTTP/1.1 403");
    }
  });

  // Windows binds no 127.1, as Linux and macOS do; there, no listener can have that spelling.
  // @decision .agents/decisions/261122_011655-security-review-fixes.md#the-http-panel-and-listeners
  test.skipIf(WINDOWS)("every spelling of loopback gets the Host check", async () => {
    const { running } = await startRack(listenerRack({ hostname: "127.1" }));
    const { port, hostname } = await urlOf(running);
    expect(hostname).toBe("127.0.0.1");
    const status = (host: string) =>
      rawStatus(Number(port), ["GET /who HTTP/1.1", `Host: ${host}`, "Connection: close"]);
    expect(await status("evil.test")).toStartWith("HTTP/1.1 403");
    for (const host of [`127.0.0.1:${port}`, `127.1:${port}`, `LOCALHOST:${port}`]) {
      expect(await status(host)).toStartWith("HTTP/1.1 200");
    }
  });

  test("a listener on 0.0.0.0 serves any host", async () => {
    const { running } = await startRack(listenerRack({ hostname: "0.0.0.0" }));
    const { port } = await urlOf(running);
    expect(
      await rawStatus(Number(port), [
        "GET /who HTTP/1.1",
        "Host: anything.test",
        "Connection: close",
      ]),
    ).toStartWith("HTTP/1.1 200");
  });

  // @doc docs/reference/limits.md#listeners
  test("a body over 1 MiB gets 413", async () => {
    const { running } = await startRack(listenerRack());
    const { port } = await urlOf(running);
    const lines = (length: number) => [
      "POST /body HTTP/1.1",
      `Host: 127.0.0.1:${port}`,
      `Content-Length: ${length}`,
      "Connection: close",
    ];
    expect(await rawStatus(Number(port), lines(2 * 1024 * 1024))).toStartWith("HTTP/1.1 413");
    const url = await urlOf(running);
    expect(
      await text(new URL("/body", url), { method: "POST", body: new Uint8Array(512 * 1024) }),
    ).toBe(String(512 * 1024));
  });

  // @doc docs/reference/limits.md#listeners
  test("a WebSocket message over 1 MiB closes the WebSocket with 1009", async () => {
    const { running } = await startRack(listenerRack());
    const socket = await socketTo(await urlOf(running));
    socket.ws.send(new Uint8Array(1.5 * 1024 * 1024));
    expect(await socket.closed).toBe(1009);
  });

  // @doc docs/reference/limits.md#listeners
  test("a client that doesn't read is closed with 1013 once 1 MiB is unsent", async () => {
    const { running } = await startRack(listenerRack());
    const { port } = await urlOf(running);
    const client = await new Promise<Socket>((resolve, reject) => {
      const socket = netConnect({ host: "127.0.0.1", port: Number(port) }, () => {
        socket.write(
          `${[
            "GET /ws HTTP/1.1",
            `Host: 127.0.0.1:${port}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
            "Sec-WebSocket-Version: 13",
          ].join("\r\n")}\r\n\r\n`,
        );
      });
      socket.once("data", () => {
        // Reads nothing more: the server's sends pile up.
        socket.pause();
        resolve(socket);
      });
      socket.on("error", reject);
    });
    try {
      const flooded = (await control(running, "flood", {
        id: 1,
        size: 64 * 1024,
        count: 2_000,
      })) as {
        sent: number;
        closed: boolean;
      };
      expect(flooded.closed).toBe(true);
      expect(flooded.sent).toBeLessThan(2_000);
      await waitFor(async () => (await stateOf(running)).closes.includes(1013));
    } finally {
      client.destroy();
    }
  });

  // @doc docs/reference/limits.md#timeouts
  test("an idle keep-alive connection closes after idleTimeout, within Bun's steps of 4 s", async () => {
    const { running } = await startRack(listenerRack({ idleTimeout: 1 }));
    const { port } = await urlOf(running);
    const started = performance.now();
    const closedAfter = await new Promise<number>((resolve, reject) => {
      const socket = netConnect({ host: "127.0.0.1", port: Number(port) }, () => {
        socket.write(`GET /who HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
      });
      socket.on("data", () => {});
      socket.on("close", () => resolve(performance.now() - started));
      socket.on("error", reject);
    });
    expect(closedAfter).toBeGreaterThan(500);
    expect(closedAfter).toBeLessThan(6_000);
  }, 10_000);
});

describe("listener certificates", () => {
  // @doc docs/guides/listeners.md#certificates
  test("setTls() gives new connections the new certificate, and keeps the old ones open", async () => {
    const { running, rec } = await startRack(listenerRack({ tls: ONE }));
    const url = await urlOf(running);
    const port = Number(url.port);
    expect(url.protocol).toBe("https:");
    expect(await certificateOf(port)).toBe("one.test");
    expect(statusOf(running).listeners[0]?.certificates).toEqual([
      { subject: "CN=one.test", notAfter: expect.any(Number) },
    ]);
    const before = await socketTo(url);
    await control(running, "setTls", TWO);
    expect(await certificateOf(port)).toBe("two.test");
    before.ws.send("still there?");
    await waitFor(() => before.messages.some((m) => m.endsWith("still there?")));
    expect(rec.logs).toContainEqual(
      expect.objectContaining({ device: "listener", message: "certificates replaced" }),
    );
    // A pair whose key doesn't match is rejected, and the old pair stays.
    const bad = await errorOf(control(running, "setTls", { cert: ONE.cert, key: TWO.key }));
    expect(bad.code).toBe("RACK_INVALID_CONFIG");
    expect(await certificateOf(port)).toBe("two.test");
    expect(rec.logs).toContainEqual(
      expect.objectContaining({ device: "listener", message: "certificates rejected" }),
    );
    // A second setTls() closes the WebSockets of the oldest server with 1012.
    const after = await socketTo(url);
    await control(running, "setTls", ONE);
    expect(await before.closed).toBe(1012);
    expect(after.ws.readyState).toBe(WebSocket.OPEN);
  });

  // @doc docs/guides/listeners.md#certificates
  test("publish() reaches the WebSockets on both servers of a listener", async () => {
    const { running } = await startRack(listenerRack({ tls: ONE }));
    const url = await urlOf(running);
    const before = await socketTo(url);
    await control(running, "setTls", TWO);
    const after = await socketTo(url);
    expect(await control(running, "publish", { topic: "news", data: "hello" })).toBeGreaterThan(0);
    await waitFor(() => before.messages.includes("hello") && after.messages.includes("hello"));
  });

  // @doc docs/guides/listeners.md#certificates
  test("with a list of certificates, a listener picks one by server name", async () => {
    const { running } = await startRack(
      listenerRack({
        tls: [
          { ...ONE, serverName: "one.test" },
          { ...TWO, serverName: "two.test" },
        ],
      }),
    );
    const port = Number((await urlOf(running)).port);
    expect(await certificateOf(port, "one.test")).toBe("one.test");
    expect(await certificateOf(port, "two.test")).toBe("two.test");
    expect(await certificateOf(port, "other.test")).toBe("one.test");
  });

  // @doc docs/guides/listeners.md#swaps-and-faults
  // @doc docs/reference/limits.md#listeners
  test("an instance has at most 16 listeners", async () => {
    const more = Array.from({ length: 16 }, () => ({ port: 0 }));
    const error = await errorOf(startRack(listenerRack({ more })));
    expect([error.code, error.message]).toEqual([
      "RACK_HOOK_FAILED",
      "listener: ctx.serve: an instance has at most 16 listeners",
    ]);
    await startRack(listenerRack({ more: more.slice(1) }));
  });

  // @doc docs/guides/listeners.md#certificates
  test("a certificate that doesn't load fails powerOn", async () => {
    const error = await errorOf(startRack(listenerRack({ tls: { cert: ONE.cert, key: TWO.key } })));
    expect(error.code).toBe("RACK_HOOK_FAILED");
  });
});

// @doc docs/guides/listeners.md#observation
describe("listener observation", () => {
  // @doc docs/reference/reports.md#status
  test("status() reports the requests in flight and the open WebSockets", async () => {
    const { running } = await startRack(listenerRack());
    const url = await urlOf(running);
    const socket = await socketTo(url);
    const slow = text(new URL("/slow?ms=800", url));
    await waitFor(() => statusOf(running).listeners[0]?.requests === 1);
    expect(statusOf(running).listeners[0]?.webSockets).toBe(1);
    await slow;
    socket.ws.close();
    await waitFor(() => statusOf(running).listeners[0]?.webSockets === 0);
  });

  // @doc docs/reference/reports.md#the-log
  test("the log reports listener closed when a listener stops for good", async () => {
    const { running, rec } = await startRack({
      slots: { 1: slot("./devices/listener.ts"), 3: slot("./devices/listener-state.ts") },
    });
    const url = await urlOf(running, "listener-state");
    await running.unplug("listener-state");
    expect(rec.logs).toContainEqual(
      expect.objectContaining({
        device: "listener-state",
        message: "listener closed",
        data: { url: url.href },
      }),
    );
  });
});

// @decision .agents/decisions/261118_215039-content-length-for-known-sizes.md#tests

/** Sends "ping" to a TCP echo server, and resolves with what comes back. */
function echo(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    Bun.connect({
      hostname: "127.0.0.1",
      port,
      socket: {
        open(socket) {
          socket.write("ping");
        },
        data(socket, data) {
          socket.end();
          resolve(new TextDecoder().decode(data));
        },
        error(_socket, error) {
          reject(error);
        },
      },
    }).catch(reject);
  });
}

// @doc docs/guides/listeners.md#other-sockets
describe("other sockets", () => {
  test("a socket that a device opens with Bun.listen closes with its instance, and the rack doesn't hand it over", async () => {
    const { running } = await startRack({ slots: { 1: slot("./devices/raw-socket.ts") } });
    const port = (await running.call("raw-socket.raw", "port", undefined)) as number;
    expect(await echo(port)).toBe("ping");
    expect(statusOf(running, "raw-socket").listeners).toEqual([]);

    await running.swap("raw-socket");
    const next = (await running.call("raw-socket.raw", "port", undefined)) as number;
    expect(next).not.toBe(port);
    expect(await echo(next)).toBe("ping");
    expect(statusOf(running, "raw-socket").listeners).toEqual([]);
    // The old instance's server closed with its Worker; nothing moved it to the new one.
    await waitFor(async () => (await echo(port).catch(() => "refused")) === "refused");
  });
});

// @doc docs/guides/listeners.md#bodies-in-memory
describe("wholeResponse", () => {
  /** The head of a response, in lowercase, as a client gets it. */
  const headOf = async (port: number, method: string, path: string) =>
    (
      await rawHead(port, [
        `${method} ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Connection: close",
      ])
    ).toLowerCase();

  test("a body in memory keeps its Content-Length at every size, from a handler that answers after an await", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        await Bun.sleep(1);
        const url = new URL(request.url);
        const size = Number(url.searchParams.get("size") ?? 0);
        const kind = url.searchParams.get("kind");
        const bytes = new TextEncoder().encode("a".repeat(size));
        const body =
          kind === "text"
            ? "a".repeat(size)
            : kind === "buffer"
              ? bytes.buffer
              : kind === "none"
                ? null
                : bytes;
        const init = url.searchParams.has("init")
          ? { status: 201, headers: { "content-type": "application/x-test", "x-test": "yes" } }
          : undefined;
        return wholeResponse(request, body, init);
      },
    });
    try {
      // A server on a TCP port always has one.
      const port = server.port as number;
      for (const size of [15_359, 15_360]) {
        for (const [kind, type] of [
          ["bytes", "application/octet-stream"],
          ["text", "text/plain;charset=utf-8"],
        ]) {
          const head = await headOf(port, "GET", `/?size=${size}&kind=${kind}`);
          expect(head).toContain(`content-length: ${size}`);
          expect(head).toContain(`content-type: ${type}`);
          expect(head).not.toContain("transfer-encoding");
          const body = await (
            await fetch(`http://127.0.0.1:${port}/?size=${size}&kind=${kind}`)
          ).text();
          expect(body === "a".repeat(size)).toBe(true);
        }
      }
      expect(await headOf(port, "GET", "/?size=20000&kind=buffer")).toContain(
        "content-length: 20000",
      );
      const head = await headOf(port, "HEAD", "/?size=20000");
      expect(head).toContain("content-length: 20000");
      expect(head).not.toContain("transfer-encoding");
      for (const size of [100, 20_000]) {
        const named = await headOf(port, "GET", `/?size=${size}&init`);
        expect(named.startsWith("http/1.1 201")).toBe(true);
        expect(named).toContain("content-type: application/x-test");
        expect(named).toContain("x-test: yes");
        expect(named).toContain(`content-length: ${size}`);
      }
      const none = await fetch(`http://127.0.0.1:${port}/?kind=none`);
      expect([none.status, await none.text()]).toEqual([200, ""]);
    } finally {
      server.stop(true);
    }
  });

  test("a device that answers with ctx.serve after an await keeps its Content-Length", async () => {
    const { running } = await startRack(listenerRack());
    const url = await urlOf(running);
    const head = await headOf(Number(url.port), "GET", "/whole?size=20000");
    expect(head).toContain("content-length: 20000");
    expect(head).not.toContain("transfer-encoding");
    const body = new Uint8Array(
      await (await fetch(new URL("/whole?size=20000", url))).arrayBuffer(),
    );
    expect([body.byteLength, body.every((byte) => byte === 7)]).toEqual([20_000, true]);
  });
});

// @doc docs/guides/listeners.md#files
// @doc README.md#status
// @decision .agents/decisions/261119_205344-file-responses.md#tests
describe("fileResponse", () => {
  const headOf = async (port: number, method: string, path: string) =>
    (
      await rawHead(port, [
        `${method} ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Connection: close",
      ])
    ).toLowerCase();

  test("a device that answers a file through its own listener sends it from disk, with its Content-Length", async () => {
    const dir = await mkdtemp(join(tmpdir(), "racku-files-"));
    try {
      const size = 3 * 1024 * 1024;
      const path = join(dir, "photo.bin");
      await Bun.write(path, new Uint8Array(size).fill(9));
      const { running } = await startRack(listenerRack());
      const url = await urlOf(running);
      const query = `/file?path=${encodeURIComponent(path)}`;
      const head = await headOf(Number(url.port), "GET", query);
      expect(head).toContain(`content-length: ${size}`);
      // Bun would name the file on disk; fileResponse keeps the name private.
      expect(head).toContain("content-disposition: inline");
      expect(head).not.toContain("photo.bin");
      expect(head).not.toContain("transfer-encoding");
      expect(await headOf(Number(url.port), "HEAD", query)).toContain(`content-length: ${size}`);
      const body = new Uint8Array(await (await fetch(new URL(query, url))).arrayBuffer());
      expect([body.byteLength, body.every((byte) => byte === 9)]).toEqual([size, true]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("fileResponse refuses a file without a path", () => {
    let code: string | undefined;
    try {
      fileResponse(Bun.file(0));
    } catch (error) {
      code = (error as RackError).code;
    }
    expect(code).toBe("RACK_INVALID_INPUT");
  });
});
