/**
 * Tests for the swap process: swap, reload, plug, unplug, state handover, and rollback.
 *
 * @decision .agents/decisions/261112_035943-hot-swap.md#the-swap-sequence
 * @decision .agents/decisions/261116_024226-backplane-links.md#in-flight-calls-holding-and-draining
 * @decision .agents/decisions/261115_222025-p0-api-details.md#rack-handle
 * @decision .agents/decisions/261115_222025-p0-api-details.md#error-codes
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { type StartOptions, slot } from "racku";
import { httpPanel } from "racku/std";
import {
  codeOf,
  errorOf,
  FIXTURES,
  type Recorder,
  type TempApp,
  tempApp,
  useRacks,
  useTimerWarnings,
  waitFor,
} from "./fixtures/app.ts";

const startRack = useRacks();
const timerWarnings = useTimerWarnings();

const apps: TempApp[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.remove()));
});

/** A temporary app holding a copy of the fixture devices. */
async function fixtureApp(): Promise<TempApp> {
  const app = await tempApp(["connectors.ts", "devices"], FIXTURES);
  apps.push(app);
  return app;
}

async function edit(app: TempApp, path: string, from: string, to: string): Promise<void> {
  const text = await app.read(path);
  if (!text.includes(from)) throw new Error(`${path} does not contain ${from}`);
  await app.write(path, text.replace(from, to));
}

interface Count {
  n: number;
  firmware: string;
  version: string;
}

// @doc docs/guides/updates.md#the-swap-sequence
describe("swap", () => {
  // @doc docs/reference/api.md#the-rack-handle
  // @doc docs/guides/testing.md#swaps
  test("replaces the instance and hands in-memory state over", async () => {
    const { running, rec } = await startRack({ slots: { 1: slot("./devices/counter.ts") } });
    for (let i = 0; i < 3; i++) await running.call("counter.counter", "inc", undefined);
    await running.swap("counter");
    expect(((await running.call("counter.counter", "get", undefined)) as Count).n).toBe(3);
    // The file didn't change, and the swap replaced the instance all the same.
    const [record] = running.history("counter");
    expect(record).toMatchObject({ mode: "hot", cause: "swap", ok: true });
    expect(record?.to).toBe(record?.from ?? "");
    expect(rec.events.map((e) => (e.type === "power" ? `${e.type}:${e.state}` : e.type))).toEqual([
      "power:on",
      "power:off",
      "swap",
    ]);
    expect(running.status()[0]?.state).toBe("online");
  });

  // @doc docs/reference/api.md#the-rack-handle
  // @doc docs/guides/devices.md#a-device-file
  test("module state belongs to one instance: two devices of one file count apart", async () => {
    const { running } = await startRack({
      slots: {
        1: slot("./devices/counter.ts", { name: "a" }),
        2: slot("./devices/counter.ts", { name: "b" }),
      },
    });
    const count = async (name: string) =>
      ((await running.call(`${name}.counter`, "get", undefined)) as Count).n;
    for (let i = 0; i < 3; i++) await running.call("a.counter", "inc", undefined);
    await running.call("b.counter", "inc", undefined);
    expect([await count("a"), await count("b")]).toEqual([3, 1]);
    // The new instance of a hot swap has a module of its own, which restore fills...
    await running.swap("a");
    expect(await count("a")).toBe(3);
    // ...and one that starts without a snapshot starts it anew.
    await running.restart("a");
    expect([await count("a"), await count("b")]).toEqual([0, 1]);
  });

  test("swaps to another device file under the same name", async () => {
    const app = await fixtureApp();
    await app.write(
      "devices/counter-v2.ts",
      (await app.read("devices/counter.ts")).replace('"v1"', '"v2"'),
    );
    const { running, rec } = await startRack(
      { slots: { 1: slot("./devices/counter.ts") } },
      { baseDir: app.dir },
    );
    await running.call("counter.counter", "inc", undefined);
    const before = running.status()[0]?.firmware;
    // A relative path names a file of the base directory, and the promise resolves with nothing.
    expect(await running.swap("counter", "./devices/counter-v2.ts")).toBeUndefined();
    const after = (await running.call("counter.counter", "get", undefined)) as Count;
    expect(after).toMatchObject({ n: 1, version: "v2" });
    expect(after.firmware).not.toBe(before as string);
    // README.md, "Windows": the rack reports paths with the system's separator, \ on Windows,
    // though the path that swap() was given uses /.
    // @decision .agents/decisions/261118_015204-windows.md#differences-the-readme-states
    expect(running.status()[0]?.source).toBe(join(app.dir, "devices", "counter-v2.ts"));
    expect(rec.events.at(-1)).toMatchObject({
      type: "swap",
      action: "swap",
      from: before,
      to: after.firmware,
    });
  });

  // @doc docs/reference/api.md#the-rack-handle
  test("a failing selfTest rolls back: the old instance keeps serving and the slot is degraded", async () => {
    const app = await fixtureApp();
    const broken = (await app.read("devices/counter.ts")).replace(
      "snapshot:",
      'selfTest() { throw new Error("not ready"); },\n  snapshot:',
    );
    await app.write("devices/counter-broken.ts", broken);
    const { running, rec } = await startRack(
      { slots: { 1: slot("./devices/counter.ts") } },
      { baseDir: app.dir },
    );
    await running.call("counter.counter", "inc", undefined);
    const firmware = running.status()[0]?.firmware;

    const error = await errorOf(running.swap("counter", "./devices/counter-broken.ts"));
    expect(error.code).toBe("RACK_HOOK_FAILED");
    expect(error.message).toContain("not ready");

    const status = running.status()[0];
    expect(status).toMatchObject({
      state: "degraded",
      firmware,
      error: { code: "RACK_HOOK_FAILED" },
    });
    expect(await running.call("counter.counter", "get", undefined)).toMatchObject({
      n: 1,
      firmware,
    });
    expect(rec.events.at(-1)).toMatchObject({ type: "swap", error: { code: "RACK_HOOK_FAILED" } });

    await running.swap("counter");
    expect(running.status()[0]?.state).toBe("online");
  });

  test("a failure after the handover reactivates the old instance", async () => {
    const app = await fixtureApp();
    const broken = (await app.read("devices/lifecycle.ts")).replace(
      'await step(ctx, "activate");',
      'await step(ctx, "activate");\n    throw new Error("cannot activate");',
    );
    await app.write("devices/lifecycle-broken.ts", broken);
    const { running, rec } = await startRack(
      { slots: { 1: slot("./devices/lifecycle.ts") } },
      { baseDir: app.dir },
    );
    expect(await codeOf(running.swap("lifecycle", "./devices/lifecycle-broken.ts"))).toBe(
      "RACK_HOOK_FAILED",
    );
    const hooks = rec.logs
      .filter((e) => e.message === "hook")
      .map((e) => e.data as { hook: string; instance: string });
    const original = hooks[0]?.instance;
    expect(hooks.filter((h) => h.instance === original).map((h) => h.hook)).toEqual([
      "powerOn",
      "selfTest",
      "activate",
      "deactivate",
      "activate",
    ]);
    expect(running.status()[0]?.state).toBe("degraded");
  });

  // @decision .agents/decisions/261112_035943-hot-swap.md#the-swap-sequence
  test("runs the new instance's powerOn and selfTest before the old one deactivates", async () => {
    const { running, rec } = await startRack({ slots: { 1: slot("./devices/lifecycle.ts") } });
    await running.swap("lifecycle");
    const hooks = rec.logs
      .filter((e) => e.message === "hook")
      .map((e) => e.data as { hook: string; instance: string });
    const [old] = hooks;
    const sequence = hooks
      .slice(3)
      .map((h) => `${h.instance === old?.instance ? "old" : "new"}.${h.hook}`);
    expect(sequence).toEqual([
      "new.powerOn",
      "new.selfTest",
      "old.deactivate",
      "new.activate",
      "old.powerOff",
    ]);
  });

  test("rejects a swap that removes a port another device uses", async () => {
    const { running } = await startRack({
      slots: { 1: slot("./devices/probe.ts"), 3: slot("./devices/relay.ts") },
    });
    const error = await errorOf(running.swap("probe", "./devices/counter.ts"));
    expect(error.code).toBe("RACK_SWAP_REJECTED");
    expect(error.message).toContain("relay.target uses probe.probe");
    expect(await running.call("relay.relay", "call", { member: "double", input: 2 })).toEqual({
      ok: true,
      value: 4,
    });
  });

  // A route is a need of the panel, so its port is a port another device uses.
  // @decision .agents/decisions/261118_071513-http-panel-device.md#needs-from-configuration
  // @doc docs/guides/http.md#routes
  test("rejects a swap that removes a port a panel route uses", async () => {
    const { running } = await startRack({
      slots: {
        1: slot("./devices/web.ts"),
        2: httpPanel({ port: 0, routes: { "/web/*": "web.http" } }),
      },
    });
    const error = await errorOf(running.swap("web", "./devices/probe.ts"));
    expect(error.code).toBe("RACK_SWAP_REJECTED");
    expect(error.message).toContain("http-panel.web_http uses web.http");
  });

  // @doc docs/reference/errors.md#codes
  test("rejects unknown device names with RACK_NO_ROUTE", async () => {
    const { running } = await startRack({ slots: { 1: slot("./devices/probe.ts") } });
    expect(await codeOf(running.swap("ghost"))).toBe("RACK_NO_ROUTE");
    expect(await codeOf(running.unplug("ghost"))).toBe("RACK_NO_ROUTE");
  });

  test("a device file that fails to build is rejected with RACK_SWAP_REJECTED", async () => {
    const { running } = await startRack({ slots: { 1: slot("./devices/probe.ts") } });
    expect(await codeOf(running.swap("probe", "./devices/missing.ts"))).toBe("RACK_SWAP_REJECTED");
    expect(running.status()[0]?.state).toBe("degraded");
    expect(await running.call("probe.probe", "echo", 1)).toBe(1);
  });

  test("requests are make before break: calls in flight finish on the old instance", async () => {
    const { running, rec } = await startRack({ slots: { 1: slot("./devices/probe.ts") } });
    // The call outlasts the start of the new instance by far, which a chassis instance can take
    // longer than 300 ms to do on a busy machine.
    const inFlight = running.call("probe.probe", "wait", { ms: 1_000 });
    let finished = false;
    void inFlight.then(() => {
      finished = true;
    });
    await Bun.sleep(20);
    const swapped = running.swap("probe");
    // The new instance serves new calls while the old one still holds the first call.
    await waitFor(() => rec.events.some((e) => e.type === "power" && e.state === "on"));
    expect(await running.call("probe.probe", "echo", 2)).toBe(2);
    expect(finished).toBe(false);
    expect(await inFlight).toBe("done");
    await swapped;
    expect(running.status()[0]?.state).toBe("online");
  });

  test("calls still running on a retired instance fail after drainTimeout", async () => {
    const { running } = await startRack(
      { slots: { 1: slot("./devices/probe.ts") } },
      { drainTimeout: 100 },
    );
    const inFlight = codeOf(running.call("probe.probe", "wait", { ms: 5_000 }));
    await Bun.sleep(20);
    await running.swap("probe");
    expect(await inFlight).toBe("RACK_LINK_DOWN");
  });

  test("no call is lost while the slot is paused for a state handover", async () => {
    const { running } = await startRack({ slots: { 1: slot("./devices/counter.ts") } });
    const calls: Promise<unknown>[] = [];
    const swapped = running.swap("counter");
    for (let i = 0; i < 200; i++) {
      calls.push(running.call("counter.counter", "inc", undefined));
      if (i % 20 === 0) await Bun.sleep(1);
    }
    await Promise.all([swapped, ...calls]);
    expect(((await running.call("counter.counter", "get", undefined)) as Count).n).toBe(200);
  });

  test("a handover whose in-flight calls outlast drainTimeout rolls back", async () => {
    const { running } = await startRack(
      { slots: { 1: slot("./devices/counter.ts") } },
      { drainTimeout: 100 },
    );
    // The drain begins once the new instance has started, which a chassis instance can take longer
    // than 300 ms to do on a busy machine, so the call outlasts that and the drain by far.
    const slow = running.call("counter.counter", "slowInc", 1_000);
    await Bun.sleep(20);
    const error = await errorOf(running.swap("counter"));
    expect(error.code).toBe("RACK_SWAP_REJECTED");
    expect(error.message).toContain("did not finish within 100 ms");
    expect(await slow).toBe(1);
    expect(running.status()[0]?.state).toBe("degraded");
    expect(await running.call("counter.counter", "inc", undefined)).toBe(2);
  });

  // Bun hands the messages of one port on in runs of at most 1,024, so the old instance reads the
  // drain, on the control port, while calls from outside the rack still wait on the data channel.
  test("a state handover waits for calls that go on after their callers gave them up, also those that the old instance takes last", async () => {
    const app = await fixtureApp();
    // The calls pile up while the old instance's event loop is blocked, before the handover.
    await edit(
      app,
      "devices/counter.ts",
      "  snapshot:",
      '  deactivate(ctx) {\n    ctx.log.info("deactivates");\n    Bun.sleepSync(500);\n  },\n  snapshot:',
    );
    const { running, rec } = await startRack(
      { slots: { 1: slot("./devices/counter.ts") } },
      { baseDir: app.dir },
    );
    const swapped = running.swap("counter");
    await waitFor(() => rec.logs.some((entry) => entry.message === "deactivates"));
    const quick = Array.from({ length: 3_000 }, () =>
      running.call("counter.counter", "inc", undefined),
    );
    const givenUp = Array.from({ length: 5 }, () =>
      codeOf(running.call("counter.counter", "slowInc", 400, { signal: AbortSignal.timeout(10) })),
    );
    expect(await Promise.all(givenUp)).toEqual(Array(5).fill("RACK_CANCELLED"));
    await Promise.all([swapped, ...quick]);
    // The state that was handed over holds what each call did, those of the five included.
    expect(((await running.call("counter.counter", "get", undefined)) as Count).n).toBe(3_005);
    expect(running.status()[0]?.state).toBe("online");
  });

  // A timer runs a longer delay after 1 ms, which failed such a handover, and cut the calls of
  // such a retirement.
  // @doc docs/reference/limits.md#timeouts
  // @decision .agents/decisions/261210_222347-long-timeouts.md#tests
  test("a drainTimeout longer than a timer can wait lets a call of 300 ms in flight answer, at a state handover and at a retirement", async () => {
    const { running } = await startRack(
      { slots: { 1: slot("./devices/counter.ts"), 3: slot("./devices/probe.ts") } },
      { drainTimeout: 2 ** 31 },
    );
    const slow = running.call("counter.counter", "slowInc", 300);
    await Bun.sleep(20);
    await running.swap("counter");
    expect(await slow).toBe(1);
    expect(await running.call("counter.counter", "inc", undefined)).toBe(2);
    const inFlight = running.call("probe.probe", "wait", { ms: 300 });
    await Bun.sleep(20);
    await running.swap("probe");
    expect(await inFlight).toBe("done");
    expect(running.status().map((status) => status.state)).toEqual(["online", "online"]);
    expect(await timerWarnings()).toEqual([]);
  });

  test("management operations run one at a time in call order", async () => {
    const { running, rec } = await startRack({ slots: { 1: slot("./devices/counter.ts") } });
    await Promise.all([running.swap("counter"), running.swap("counter"), running.swap("counter")]);
    const swaps = rec.events.filter((e) => e.type === "swap");
    expect(swaps).toHaveLength(3);
    expect(swaps.every((e) => e.type === "swap" && e.error === undefined)).toBe(true);
  });
});

// @doc docs/reference/api.md#the-rack-handle
describe("plug and unplug", () => {
  test("plug powers a device on and wires it to the devices below", async () => {
    const { running, rec } = await startRack({ slots: { 1: slot("./devices/probe.ts") } });
    await running.plug(3, slot("./devices/relay.ts"));
    expect(await running.call("relay.relay", "call", { member: "double", input: 4 })).toEqual({
      ok: true,
      value: 8,
    });
    expect(running.status().map((s) => s.name)).toEqual(["probe", "relay"]);
    expect(rec.events.at(-1)).toMatchObject({
      type: "swap",
      action: "plug",
      device: "relay",
      from: null,
    });
  });

  test.each([
    ["an occupied slot", 1, "./devices/counter.ts", "RACK_MANIFEST"],
    ["a duplicate name", 5, "./devices/probe.ts", "RACK_MANIFEST"],
    ["a need with no provider below", 1, "./devices/relay.ts", "RACK_MANIFEST"],
    ["a slot outside the rack", 99, "./devices/counter.ts", "RACK_MANIFEST"],
    ["a file that fails to build", 5, "./devices/missing.ts", "RACK_SWAP_REJECTED"],
  ])("plug rejects %s", async (_label, u, source, code) => {
    const { running } = await startRack({ slots: { 1: slot("./devices/probe.ts") } });
    expect(await codeOf(running.plug(u, slot(source)))).toBe(code);
    expect(running.status().map((s) => s.name)).toEqual(["probe"]);
  });

  test("unplug powers a device off and removes it", async () => {
    const { running, rec } = await startRack({
      slots: { 1: slot("./devices/probe.ts"), 3: slot("./devices/relay.ts") },
    });
    await running.unplug("relay");
    expect(running.status().map((s) => s.name)).toEqual(["probe"]);
    expect(await codeOf(running.call("relay.relay", "received", undefined))).toBe("RACK_NO_ROUTE");
    expect(rec.events.at(-1)).toMatchObject({ type: "swap", action: "unplug", to: null });
  });

  test("unplug rejects a device that others still use", async () => {
    const { running } = await startRack({
      slots: { 1: slot("./devices/probe.ts"), 3: slot("./devices/relay.ts") },
    });
    const error = await errorOf(running.unplug("probe"));
    expect(error.code).toBe("RACK_SWAP_REJECTED");
    expect(error.message).toContain("still used by relay.target");
  });
});

// @doc docs/reference/api.md#the-rack-handle
// @doc docs/guides/running.md#hot-reload-with-rack-dev
// @doc docs/guides/updates.md#hot-swaps-cold-swaps-and-restarts
describe("reload", () => {
  test("swaps only the devices whose firmware changed and keeps their state", async () => {
    const app = await fixtureApp();
    const { running } = await startRack(
      { slots: { 1: slot("./devices/counter.ts"), 2: slot("./devices/probe.ts") } },
      { baseDir: app.dir },
    );
    await running.call("counter.counter", "inc", undefined);
    const [counter, probe] = running.status();
    expect(await running.reload()).toEqual([]);
    // A change to a comment alone leaves the bundle, so the firmware, as it was.
    await edit(
      app,
      "devices/counter.ts",
      "hot reload edit this line",
      "hot reload change this line",
    );
    expect(await running.reload()).toEqual([]);

    await edit(app, "devices/counter.ts", '"v1"', '"v2"');
    const results = await running.reload();
    const after = (await running.call("counter.counter", "get", undefined)) as Count;
    expect(results).toEqual([
      { device: "counter", from: counter?.firmware ?? null, to: after.firmware, mode: "hot" },
    ]);
    expect(after).toMatchObject({ n: 1, version: "v2" });
    expect(running.status()[1]?.firmware).toBe(probe?.firmware as string);
  });

  // @decision .agents/decisions/261112_035943-hot-swap.md#firmware
  test("editing a shared file swaps every device that bundles it", async () => {
    const app = await fixtureApp();
    const { running } = await startRack(
      { slots: { 1: slot("./devices/probe.ts"), 3: slot("./devices/relay.ts") } },
      { baseDir: app.dir },
    );
    await edit(
      app,
      "connectors.ts",
      "pinged: event(",
      "touched: event(v.object({})),\n  pinged: event(",
    );
    const results = await running.reload();
    expect(results.map((r) => [r.device, r.error])).toEqual([
      ["probe", undefined],
      ["relay", undefined],
    ]);
  });

  test("reports a device that fails to build and still swaps the others", async () => {
    const app = await fixtureApp();
    const { running } = await startRack(
      { slots: { 1: slot("./devices/counter.ts"), 2: slot("./devices/lifecycle.ts") } },
      { baseDir: app.dir },
    );
    await edit(app, "devices/counter.ts", "let n = 0;", "let n = ;");
    await edit(app, "devices/lifecycle.ts", "let ticks = 0;", "let ticks = 1;");
    const results = await running.reload();
    expect(results.map((r) => [r.device, r.to === null, r.error?.code])).toEqual([
      ["counter", true, "RACK_SWAP_REJECTED"],
      ["lifecycle", false, undefined],
    ]);
    expect(running.status()[0]?.state).toBe("degraded");
    expect(await running.call("counter.counter", "inc", undefined)).toBe(1);
  });
});

// @doc docs/guides/faults.md#crashes
// @doc docs/guides/updates.md#fallback
// @decision .agents/decisions/261227_041229-crash-after-hot-swap.md#tests
describe("a new instance that crashes right after its hot swap", () => {
  const PROBE = "devices/probe.ts";

  /** A probe whose `wait` answers once `go` has been called, however long a test takes until then. */
  async function gatedApp() {
    const app = await fixtureApp();
    const answers = 'resolve("done")';
    const gate = `setInterval(() => existsSync(join(ctx.baseDir, "go")) && ${answers}, 5)`;
    await edit(app, PROBE, `setTimeout(() => ${answers}, ms)`, gate);
    const imports = [
      '{ existsSync, rmSync, writeFileSync } from "node:fs"',
      '{ join } from "node:path"',
    ];
    await edit(
      app,
      PROBE,
      "import",
      `${imports.map((what) => `import ${what};\n`).join("")}import`,
    );
    return { app, go: () => app.write("go", "") };
  }

  /**
   * A probe whose new instance crashes, or hangs, as it does in `double` for 0, while the old one
   * still answers a call. The new one's `double` gives three times the number. `ended` lists what
   * has ended since, in order.
   */
  async function crashed(options: StartOptions = {}, how = "crash") {
    const { app, go } = await gatedApp();
    const { running, rec } = await startRack(
      { slots: { 1: slot(`./${PROBE}`) } },
      { baseDir: app.dir, ...options },
    );
    const good = running.status()[0]?.firmware;
    const ended: string[] = [];
    const call = running.call("probe.probe", "wait", { ms: 0 }).finally(() => ended.push("call"));
    await edit(app, PROBE, "n * 2", "(n === 0 ? (() => { for (;;); })() : n * 3)");
    const swapped = running.swap("probe").finally(() => ended.push("swap"));
    const doubled = () => running.call("probe.probe", "double", 1);
    await waitFor(async () => (await doubled()) === 3);
    if (how === "hang") void codeOf(running.call("probe.probe", "double", 0));
    else {
      expect(await codeOf(running.call("probe.probe", "crash", "exit"))).toBe("RACK_DEVICE_FAULT");
      expect(running.status()[0]).toMatchObject({ state: "resetting", firmware: null });
    }
    return { app, running, rec, good, go, call, swapped, ended, doubled };
  }

  /** The states of the power events in `rec`, in order. */
  const power = (rec: Recorder) => rec.events.flatMap((e) => (e.type === "power" ? [e.state] : []));

  /** How often the log says that a device waits for its old instance. */
  const waits = ({ logs }: Recorder) =>
    logs.filter(({ message }) =>
      /^\w+ waits for its old instance to end before it starts again$/.test(message),
    ).length;

  test("falls back at once, beside the old instance, which still answers", async () => {
    const { running, rec, good, go, call, swapped, ended, doubled } = await crashed();
    await waitFor(() => running.status()[0]?.state === "degraded");
    expect(running.status()[0]).toMatchObject({ firmware: good, crashes: 1 });
    expect(await doubled()).toBe(2);
    expect(ended).toEqual([]);
    expect(waits(rec)).toBe(0);
    await go();
    expect(await call).toBe("done");
    await swapped;
    expect(running.history("probe").map(({ cause, ok }) => [cause, ok])).toEqual([
      ["fallback", true],
      ["swap", true],
    ]);
    expect(running.status()[0]).toMatchObject({ state: "degraded", firmware: good });
    // Nothing waits for the old instance once it has ended.
    for (const crashes of [2, 3]) {
      await codeOf(running.call("probe.probe", "crash", "exit"));
      await waitFor(() => running.status()[0]?.firmware !== null);
      expect(running.status()[0]).toMatchObject({ state: "online", crashes });
    }
    expect(waits(rec)).toBe(0);
  });

  test("falls back beside the old instance, too, when a watchdog bites", async () => {
    const { running, good, go, call, swapped, ended } = await crashed({ watchdog: 1_000 }, "hang");
    await waitFor(() => running.status()[0]?.state === "degraded");
    expect(running.status()[0]).toMatchObject({ firmware: good, crashes: 1 });
    expect(ended).toEqual([]);
    await go();
    expect(await call).toBe("done");
    await swapped;
  });

  test("resets at once with probation off, and only once the old instance has ended when it crashes again", async () => {
    const { running, rec, go, call, swapped, ended, doubled } = await crashed({ probation: 0 });
    await waitFor(() => running.status()[0]?.state === "online");
    expect(await doubled()).toBe(3);
    expect(ended).toEqual([]);
    await codeOf(running.call("probe.probe", "crash", "exit"));
    rec.events.length = 0;
    // Longer than a start takes.
    await Bun.sleep(300);
    expect(running.status()[0]).toMatchObject({ state: "resetting", crashes: 2 });
    expect(waits(rec)).toBe(1);
    await go();
    expect(await call).toBe("done");
    await swapped;
    await waitFor(() => power(rec).length === 2);
    expect(power(rec)).toEqual(["off", "on"]);
    expect(await doubled()).toBe(3);
  });

  test("starts again once the old instance has ended when it can't start beside it", async () => {
    const { app, go } = await gatedApp();
    const probe = await app.read(PROBE);
    // Only one instance of the first version can run, though it doesn't say so.
    await edit(
      app,
      PROBE,
      "async powerOn(ctx) {",
      `powerOff: ({ baseDir }) => rmSync(join(baseDir, "lock")),
  async powerOn(ctx) {
    const lock = join(ctx.baseDir, "lock");
    if (existsSync(lock)) throw new Error("another instance has the lock");
    writeFileSync(lock, "");`,
    );
    const { running, rec } = await startRack(
      { slots: { 1: slot(`./${PROBE}`) } },
      { baseDir: app.dir },
    );
    const good = running.status()[0]?.firmware;
    const call = running.call("probe.probe", "wait", { ms: 0 });
    await app.write(PROBE, probe.replace("n * 2", "n * 3"));
    const swapped = running.swap("probe");
    await waitFor(async () => (await running.call("probe.probe", "double", 1)) === 3);
    await codeOf(running.call("probe.probe", "crash", "exit"));
    await waitFor(() => running.status()[0]?.crashes === 2);
    await waitFor(() => waits(rec) === 1);
    await go();
    expect(await call).toBe("done");
    await swapped;
    await waitFor(() => running.status()[0]?.state === "degraded");
    expect(running.status()[0]).toMatchObject({ firmware: good, crashes: 2 });
    expect(await running.call("probe.probe", "double", 1)).toBe(2);
    expect(rec.events.filter(({ type }) => type === "fault")).toHaveLength(2);
  });

  test("an operation that comes meanwhile waits until the old instance has ended", async () => {
    const { app, running, go, call, swapped, ended, doubled } = await crashed();
    await edit(app, PROBE, "n * 3", "n * 4");
    const next = running.swap("probe").finally(() => ended.push("next"));
    // Longer than a swap takes.
    await Bun.sleep(300);
    expect(ended).toEqual([]);
    await go();
    await Promise.all([call, swapped, next]);
    expect(ended).toEqual(["call", "swap", "next"]);
    expect(await doubled()).toBe(4);
  });

  test("so does stop()", async () => {
    const { running, go, call, swapped, ended } = await crashed();
    await waitFor(() => running.status()[0]?.state === "degraded");
    const stopped = running.stop().finally(() => ended.push("stop"));
    await Bun.sleep(100);
    expect(ended).toEqual([]);
    await go();
    expect(await call).toBe("done");
    await Promise.all([swapped, stopped]);
    expect(ended).toEqual(["call", "swap", "stop"]);
  });

  test("goes back to firmware that declares cold only once the old instance has ended", async () => {
    const { app, go } = await gatedApp();
    const probe = await app.read(PROBE);
    const version = (n: number, cold = false) =>
      app.write(
        PROBE,
        probe
          .replace("n * 2", `n * ${n}`)
          .replace('model: "probe",', `model: "probe",${cold ? ' swap: "cold",' : ""}`),
      );
    await version(1, true);
    const { running, rec } = await startRack(
      { slots: { 1: slot(`./${PROBE}`) } },
      { baseDir: app.dir },
    );
    const cold = running.status()[0]?.firmware;
    await version(2);
    await running.swap("probe");
    const call = running.call("probe.probe", "wait", { ms: 0 });
    await version(3);
    const swapped = running.swap("probe");
    await waitFor(async () => (await running.call("probe.probe", "double", 1)) === 3);
    await codeOf(running.call("probe.probe", "crash", "exit"));
    rec.events.length = 0;
    // Longer than a start takes.
    await Bun.sleep(300);
    expect(running.status()[0]).toMatchObject({ state: "resetting", crashes: 1 });
    expect(waits(rec)).toBe(1);
    await go();
    expect(await call).toBe("done");
    await swapped;
    await waitFor(() => power(rec).length === 2);
    expect(power(rec)).toEqual(["off", "on"]);
    expect(running.status()[0]).toMatchObject({ state: "degraded", firmware: cold });
  });

  describe("above a device that it uses", () => {
    const CONTRACTS = `import { connector, rpc } from "racku";
import * as v from "valibot";

const members = {
  say: rpc(v.undefined(), v.string()),
  wait: rpc(v.undefined(), v.string()),
  crash: rpc(v.undefined(), v.null()),
};
export const A = connector("test.a/v1", members);
export const B = connector("test.b/v1", members);
export const C = connector("test.c/v1", members);
`;

    /**
     * A device whose `say` answers its version, and whose `wait` does once the test has written `go`.
     *
     * @param first What its `powerOn` does first.
     */
    const part = (version: string, needs: string, provides: string, first = "") =>
      `import { existsSync } from "node:fs";
import { join } from "node:path";
import { device } from "racku";
import { A, B, C } from "./contracts.ts";

const provides = { ${provides} };
export default device({
  model: "part",
  needs: { ${needs} },
  provides,
  async powerOn(ctx) {
    const until = async (there, file) => {
      while (existsSync(join(ctx.baseDir, file)) !== there) await Bun.sleep(5);
    };
    ${first}
    const port = {
      say: () => "${version}",
      wait: () => until(true, "go").then(() => "${version}"),
      crash: () => process.exit(3),
    };
    return Object.fromEntries(Object.keys(provides).map((name) => [name, port]));
  },
});
`;

    /**
     * `p`, whose start waits while there is a file `hold`, and `c` above it, whose first version has a
     * call in flight, and runs `first` as it starts. `change` brings `c`'s next version.
     */
    async function pair(
      first: string,
      change: (app: TempApp) => Promise<void>,
      how: "swap" | "reload",
    ) {
      const app = await tempApp();
      apps.push(app);
      await app.write("contracts.ts", CONTRACTS);
      await app.write("p.ts", part("p1", "", "a: A", 'await until(false, "hold");'));
      await app.write("c.ts", part("c1", "a: A", "c: C", first));
      const { running, rec } = await startRack(
        { slots: { 1: slot("./p.ts", { name: "p" }), 2: slot("./c.ts", { name: "c" }) } },
        { baseDir: app.dir },
      );
      const ended: string[] = [];
      const call = running.call("c.c", "wait", undefined).finally(() => ended.push("call"));
      await change(app);
      const changed = how === "swap" ? running.swap("c") : running.reload();
      const says = (port: string) => running.call(port, "say", undefined);
      await waitFor(async () => (await says("c.c")) === "c2");
      const crash = (port: string) => codeOf(running.call(port, "crash", undefined));
      const status = () => running.status().find(({ name }) => name === "c");
      return { app, running, rec, ended, call, changed, says, crash, status };
    }

    // @decision .agents/decisions/261224_055131-starting-once-providers-run.md#after-a-crash
    test.each([
      ["a start that fails", "await ctx.ports.a.say();"],
      ["an instance that crashes", ""],
    ])("%s for want of that one isn't its only start beside the old instance", async (_, first) => {
      const { app, rec, ended, call, changed, says, crash, status } = await pair(
        first,
        (app) => app.write("c.ts", part("c2", "a: A", "c: C")),
        "swap",
      );
      await app.write("hold", "");
      await crash("p.a");
      await crash("c.c");
      if (first === "") {
        await waitFor(() => status()?.state === "degraded");
        await crash("c.c");
      }
      const message = "c waits for p before it starts again";
      await waitFor(() => rec.logs.some((entry) => entry.message === message));
      await rm(join(app.dir, "hold"));
      await waitFor(() => status()?.firmware !== null);
      expect(await says("c.c")).toBe("c1");
      expect(status()?.crashes).toBe(0);
      expect(ended).toEqual([]);
      expect(waits(rec)).toBe(0);
      await app.write("go", "");
      expect(await call).toBe("c1");
      await changed;
    });

    // @decision .agents/decisions/261227_041229-crash-after-hot-swap.md#starting-again-beside-the-old-instance
    test("a start that began while that one was down, and fails once it runs again, isn't its only start beside the old instance, either", async () => {
      const first = `await ctx.ports.a.say().catch(async (error) => {
      await Bun.write(join(ctx.baseDir, "failing"), "");
      while ((await ctx.ports.a.say().catch(() => "")) === "") await Bun.sleep(5);
      throw error;
    });`;
      const { app, rec, ended, call, changed, says, crash, status } = await pair(
        first,
        (app) => app.write("c.ts", part("c2", "a: A", "c: C")),
        "swap",
      );
      await app.write("hold", "");
      await crash("p.a");
      await crash("c.c");
      await waitFor(() => Bun.file(join(app.dir, "failing")).exists());
      await rm(join(app.dir, "hold"));
      await waitFor(() => status()?.firmware !== null);
      expect(await says("c.c")).toBe("c1");
      expect(rec.logs.filter(({ message }) => message === "c resetting")).toHaveLength(2);
      expect(status()?.crashes).toBe(0);
      expect(ended).toEqual([]);
      expect(waits(rec)).toBe(0);
      await app.write("go", "");
      expect(await call).toBe("c1");
      await changed;
    });

    test("waits for the old instance after an update that changed their contract, also when it goes back alone", async () => {
      const { app, running, rec, ended, call, changed, says, crash, status } = await pair(
        "",
        async (app) => {
          await app.write("p.ts", part("p2", "", "a: A, b: B"));
          await app.write("c.ts", part("c2", "a: A, b: B", "c: C"));
        },
        "reload",
      );
      await crash("c.c");
      expect(status()).toMatchObject({ state: "resetting", firmware: null });
      await waitFor(() => waits(rec) === 1);
      // Longer than a start takes.
      await Bun.sleep(300);
      expect(status()).toMatchObject({ state: "resetting", firmware: null, crashes: 1 });
      expect(ended).toEqual([]);
      await app.write("go", "");
      expect(await call).toBe("c1");
      await changed;
      await waitFor(() => status()?.state === "degraded");
      expect([await says("p.a"), await says("c.c")]).toEqual(["p2", "c1"]);
      expect(running.history("c")[0]).toMatchObject({ cause: "fallback", ok: true });
    });
  });
});
