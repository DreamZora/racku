/**
 * Tests of every needs: a need for every device below that provides a connector, by name, which
 * follows the devices that come, go, and swap, and whose events carry the emitter's name.
 *
 * @decision .agents/decisions/261121_065823-hot-plug-directories.md#every-needs
 */
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { connector, event, rack, rpc, slot } from "racku";
import { bench, stub } from "racku/bench";
import * as v from "valibot";
import { codeOf, errorOf, type TempApp, useRacks, waitFor } from "./fixtures/app.ts";
import { HOST, host, ONCE_FREE, tool, toolApp } from "./fixtures/tools.ts";

const startRack = useRacks();

const apps: TempApp[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.remove()));
});

// @doc docs/guides/hotplug.md#every-needs
describe("every needs in a rack placed by hand", () => {
  test("reach every device below that provides the connector, in slot order, and call each by name", async () => {
    const app = await toolApp(apps);
    const { running } = await startRack(
      {
        slots: {
          1: slot("./devices/upper.ts"),
          2: slot("./devices/lower.ts"),
          3: slot("./devices/host.ts"),
          4: slot("./devices/twice.ts"),
        },
      },
      { baseDir: app.dir },
    );
    const h = host(running);
    // twice sits above the host, so the need doesn't reach it.
    expect(await h.names()).toEqual(["upper", "lower"]);
    expect(await h.run("upper", "Hi")).toBe("HI");
    expect(await h.run("lower", "Hi")).toBe("hi");
    expect(await codeOf(h.run("twice", "Hi"))).toBe("NO_TOOL");
    // Events arrive with the name of the device that emitted them.
    await waitFor(async () => ((await h.heard()) as string[]).length === 2);
    expect(await h.heard()).toEqual(["upper:HI", "lower:hi"]);
    // metrics() counts the calls of the need as one need's.
    const metrics = await running.metrics();
    const needs = metrics.devices.find((d) => d.device === "host")?.needs.tools;
    expect((needs?.run as { calls: number } | undefined)?.calls).toBe(2);
  });

  test("follow plug(), unplug(), and swaps below, and tell changed() each time", async () => {
    const app = await toolApp(apps);
    const { running } = await startRack(
      { slots: { 1: slot("./devices/upper.ts"), 3: slot("./devices/host.ts") } },
      { baseDir: app.dir },
    );
    const h = host(running);
    expect(await h.names()).toEqual(["upper"]);
    const before = await h.changes();
    await running.plug(2, slot("./devices/lower.ts"));
    expect(await h.names()).toEqual(["upper", "lower"]);
    expect(await h.run("lower", "Hi")).toBe("hi");
    expect(await h.changes()).toBe(before + 1);
    // A swap to other firmware keeps the name, and changed() reports the new firmware.
    const old = await h.firmware("upper");
    await app.write("devices/upper.ts", tool("upper", '"<" + text.toUpperCase() + ">"'));
    await running.swap("upper");
    expect(await h.run("upper", "Hi")).toBe("<HI>");
    expect(await h.firmware("upper")).not.toBe(old);
    expect(await h.changes()).toBe(before + 2);
    await running.unplug("upper");
    expect(await h.names()).toEqual(["lower"]);
    expect(await codeOf(h.run("upper", "Hi"))).toBe("NO_TOOL");
    expect(await h.changes()).toBe(before + 3);
    // The host kept running through all of it.
    expect(running.status().find((s) => s.name === "host")?.state).toBe("online");
  });

  // @doc docs/guides/hotplug.md#when-changes-apply
  // @decision .agents/decisions/261116_024226-backplane-links.md#in-flight-calls-holding-and-draining
  test("have the calls that wait at a busy device answered as it's unplugged", async () => {
    const app = await toolApp(apps);
    // Its thread handles nothing else, not even the rack, until the app holds a file named free.
    const run = `(() => {
          while (!require("node:fs").existsSync(ctx.baseDir + "/free")) Bun.sleepSync(5);
          return text;
        })()`;
    await app.write("devices/busy.ts", tool("busy", run));
    const { running } = await startRack(
      { slots: { 1: slot("./devices/busy.ts"), 3: slot("./devices/host.ts") } },
      { baseDir: app.dir },
    );
    // More than Bun hands out in a row, so that most still wait in the port as the device drains.
    const count = 6_000;
    const flooded = running.call("host.host", "flood", { tool: "busy", count, timeout: 10_000 });
    // The host has made the calls once it answers another one.
    expect(await host(running).names()).toEqual(["busy"]);
    const unplugged = running.unplug("busy");
    await waitFor(async () => ((await host(running).names()) as string[]).length === 0);
    await app.write("free", "");
    await unplugged;
    const { codes } = (await flooded) as { codes: string[] };
    expect(codes.filter((code) => code !== "ok")).toEqual([]);
    expect(codes).toHaveLength(count);
  }, 15_000);

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#which-events-go-out
  test("bring what a device emits in its activate, as it's plugged in, swapped, and restarted", async () => {
    const app = await toolApp(apps);
    const activate = `
  activate: (ctx) => ctx.emit.tool.ran({ text: "here" }),`;
    await app.write("devices/upper.ts", tool("upper", "text.toUpperCase()", activate));
    const { running, rec } = await startRack(
      { slots: { 2: slot("./devices/lower.ts"), 3: slot("./devices/host.ts") } },
      { baseDir: app.dir },
    );
    const h = host(running);
    const heard = (count: number) =>
      waitFor(async () => ((await h.heard()) as string[]).length === count);
    await running.plug(1, slot("./devices/upper.ts"));
    await heard(1);
    await running.swap("upper");
    await heard(2);
    await running.restart("upper");
    await heard(3);
    expect(await h.heard()).toEqual(["upper:here", "upper:here", "upper:here"]);
    expect(rec.logs.filter((e) => e.message.startsWith("dropped event"))).toEqual([]);
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#which-events-go-out
  test("bring what a device emits in its activate when the swap that starts it gives it the connector", async () => {
    const app = await toolApp(apps);
    const upper = await app.read("devices/upper.ts");
    await app.write(
      "devices/upper.ts",
      'import { device } from "racku";\n\nexport default device({ model: "upper" });\n',
    );
    const { running } = await startRack(
      { slots: { 1: slot("./devices/upper.ts"), 3: slot("./devices/host.ts") } },
      { baseDir: app.dir },
    );
    const h = host(running);
    expect(await h.names()).toEqual([]);
    const activate = 'activate: (ctx) => ctx.emit.tool.ran({ text: "here" }),\n  powerOn:';
    await app.write("devices/upper.ts", upper.replace("powerOn:", activate));
    await running.swap("upper");
    await waitFor(async () => ((await h.heard()) as string[]).length === 1);
    expect(await h.heard()).toEqual(["upper:here"]);
    expect(await h.names()).toEqual(["upper"]);
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("bring what a replaced device emits as the calls that it took end, also when its new version gives the port another name", async () => {
    const app = await toolApp(apps);
    const upper = tool("upper", "(await Bun.sleep(300), text)");
    await app.write("devices/upper.ts", upper);
    const { running } = await startRack(
      { slots: { 1: slot("./devices/upper.ts"), 3: slot("./devices/host.ts") } },
      { baseDir: app.dir },
    );
    const call = running.call("upper.tool", "run", "from before");
    await Bun.sleep(50);
    await app.write(
      "devices/upper.ts",
      upper.replaceAll("tool: ", "kit: ").replace("emit.tool", "emit.kit"),
    );
    await running.swap("upper");
    expect(await call).toBe("from before");
    await host(running).run("upper", "from now on");
    await waitFor(async () => ((await host(running).heard()) as string[]).length === 2);
    expect(await host(running).heard()).toEqual(["upper:from before", "upper:from now on"]);
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#which-events-go-out
  test("while the device above them is busy, a device that is plugged in serves, and hears its own needs once it has crashed and reset", async () => {
    const app = await toolApp(apps);
    await app.write(
      "devices/counter.ts",
      `import { existsSync, writeFileSync } from "node:fs";
import { device } from "racku";
import { Tool } from "../connectors.ts";

let heard = 0;

export default device({
  model: "counter",
  needs: { from: Tool },
  provides: { tool: Tool },
  powerOn(ctx) {
    ctx.on.from.ran(() => {
      heard++;
    });
    const again = existsSync(ctx.baseDir + "/crashed");
    return { tool: { run: (what) => String(what === "again" ? again : heard) } };
  },
  // Its first instance crashes.
  activate(ctx) {
    if (existsSync(ctx.baseDir + "/crashed")) return;
    writeFileSync(ctx.baseDir + "/crashed", "");
    setTimeout(() => process.exit(3), 50);
  },
});
`,
    );
    const { running } = await startRack(
      { slots: { 1: slot("./devices/lower.ts"), 3: slot("./devices/host.ts") } },
      { baseDir: app.dir, watchdog: 0 },
    );
    const busy = host(running).busy();
    const plugged = running.plug(2, slot("./devices/counter.ts"));
    const counter = (what: string) =>
      running.call("counter.tool", "run", what).catch(() => undefined);
    const hears = async (count: string) => {
      await running.call("lower.tool", "run", "x");
      await waitFor(async () => (await counter("heard")) === count);
    };
    try {
      await waitFor(async () => (await counter("again")) === "true", 20_000);
      await hears("1");
    } finally {
      await app.write("free", "");
    }
    await Promise.all([busy, plugged]);
    await hears("2");
    expect(await host(running).names()).toEqual(["lower", "counter"]);
  }, 30_000);

  test("a device that provides the connector on several ports isn't reached, and the log warns", async () => {
    const app = await toolApp(apps);
    await app.write(
      "devices/both.ts",
      `import { device } from "racku";
import { Tool } from "../connectors.ts";
const impl = { run: (text: string) => text };
export default device({ model: "both", provides: { a: Tool, b: Tool }, powerOn: () => ({ a: impl, b: impl }) });
`,
    );
    const { running, rec } = await startRack(
      {
        slots: {
          1: slot("./devices/both.ts"),
          2: slot("./devices/upper.ts"),
          3: slot("./devices/host.ts"),
        },
      },
      { baseDir: app.dir },
    );
    expect(await host(running).names()).toEqual(["upper"]);
    expect(rec.logs.map((entry) => entry.message)).toContain(
      "host.tools doesn't reach both, which provides test.tool/v1 on several ports",
    );
  });

  // @doc docs/guides/hotplug.md#every-needs
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("hear a device that is unplugged until it powers off, after they have lost it from their list", async () => {
    const app = await toolApp(apps);
    const bye = '\n  deactivate: (ctx) => ctx.emit.tool.ran({ text: "bye" }),';
    await app.write("devices/upper.ts", tool("upper", "text", bye));
    const { running } = await startRack(
      { slots: { 1: slot("./devices/upper.ts"), 3: slot("./devices/host.ts") } },
      { baseDir: app.dir },
    );
    await running.unplug("upper");
    const heard = await waitFor(async () => {
      const events = (await host(running).heard()) as string[];
      return events.length > 0 && events;
    });
    expect(heard).toEqual(["unknown upper:bye"]);
  });

  // @doc docs/guides/hotplug.md#every-needs
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("hear nothing more of a device that stays, but that they no longer reach: one that gives the connector on a second port, or that moves above the host", async () => {
    const app = await toolApp(apps);
    const manifest = (upper: number) => ({
      slots: {
        1: slot("./devices/lower.ts"),
        5: slot("./devices/host.ts"),
        [upper]: slot("./devices/upper.ts"),
      },
    });
    const { running } = await startRack(manifest(3), { baseDir: app.dir });
    const h = host(running);
    const emit = (device: string) => running.call(`${device}.tool`, "run", "a");
    const heard = async (count: number) =>
      waitFor(async () => {
        const events = (await h.heard()) as string[];
        return events.length >= count && events.sort();
      });
    await Promise.all([emit("lower"), emit("upper")]);
    expect(await heard(2)).toEqual(["lower:a", "upper:A"]);
    const second = tool("lower", "text")
      .replace("{ tool: Tool }", "{ tool: Tool, second: Tool }")
      .replace("=> ({", "=> ({ second: { run: (text) => text },");
    await app.write("devices/lower.ts", second);
    await running.swap("lower");
    await running.reload(rack("test", manifest(7)));
    expect(await h.names()).toEqual([]);
    await Promise.all([emit("lower"), emit("upper")]);
    await running.plug(3, slot("./devices/twice.ts"));
    await emit("twice");
    expect(await heard(3)).toEqual(["lower:a", "twice:aa", "upper:A"]);
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("are told once, before it unplugs a busy device, what an edited manifest that moves and brings others leaves them", async () => {
    const app = await toolApp(apps);
    await app.write("devices/busy.ts", tool("busy", ONCE_FREE));
    await app.write("devices/owned.ts", tool("owned", "text"));
    // It leaves, too, and owned, which no every need reached for as long as it was there, stays.
    await app.write(
      "devices/owner.ts",
      `import { device, own } from "racku";
import { Tool } from "../connectors.ts";

export default device({ model: "owner", needs: { tool: own(Tool) } });
`,
    );
    const at = (name: string) => slot(`./devices/${name}.ts`);
    const { running } = await startRack(
      {
        slots: { 1: at("lower"), 2: at("busy"), 3: at("owned"), 4: at("owner"), 5: at("host") },
        patch: [["owner.tool", "owned.tool"]],
      },
      { baseDir: app.dir },
    );
    const h = host(running);
    expect(await h.names()).toEqual(["lower", "busy"]);
    const changes = await h.changes();
    const call = running.call("busy.tool", "run", "last", { timeout: 10_000 });
    const reload = running.reload(
      rack("test", {
        slots: { 1: at("upper"), 2: at("owned"), 3: at("host"), 4: at("twice"), 6: at("lower") },
      }),
    );
    // The change ends once busy has answered, which it unplugs last.
    await waitFor(async () => (await h.changes()) > changes);
    expect(await h.names()).toEqual(["upper", "owned"]);
    for (const device of ["twice", "lower", "upper"])
      await running.call(`${device}.tool`, "run", "a");
    await waitFor(async () => ((await h.heard()) as string[]).length === 1);
    await app.write("free", "");
    await Promise.all([reload, call]);
    expect(await h.names()).toEqual(["upper", "owned"]);
    expect(await h.heard()).toEqual(["upper:A", "unknown busy:last"]);
    expect(await h.changes()).toBe(changes + 1);
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("of a host that starts again while an edited manifest moves and brings others reach what lay below it before, and nothing that comes above it", async () => {
    const app = await toolApp(apps);
    const crash = `if (existsSync(ctx.baseDir + "/crash")) {
        unlinkSync(ctx.baseDir + "/crash");
        throw new Error("the host crashes");
      }`;
    await app.write(
      "devices/host.ts",
      HOST.replace("{ existsSync }", "{ existsSync, unlinkSync }").replace(
        "powerOn(ctx) {",
        `powerOn(ctx) {\n    setInterval(() => {\n      ${crash}\n    }, 5);`,
      ),
    );
    const waits = `import { existsSync } from "node:fs";
import { device } from "racku";

export default device({
  model: "last",
  async powerOn(ctx) {
    while (!existsSync(ctx.baseDir + "/free")) await Bun.sleep(5);
  },
});
`;
    await app.write("devices/last.ts", waits);
    const at = (name: string) => slot(`./devices/${name}.ts`);
    const { running, rec } = await startRack(
      { slots: { 1: at("lower"), 2: at("upper"), 5: at("host") } },
      { baseDir: app.dir },
    );
    const h = host(running);
    const started = (device: string) =>
      rec.logs.filter(({ message }) => message === `${device} powered on`).length;
    // The change goes on until `last`, which it brings after the others, powers on.
    const reload = running.reload(
      rack("test", {
        slots: { 1: at("lower"), 3: at("host"), 4: at("twice"), 5: at("upper"), 6: at("last") },
      }),
    );
    await waitFor(() => started("twice") === 1);
    await app.write("crash", "");
    await waitFor(() => started("host") === 2);
    const reached = await waitFor(() => h.names().catch(() => undefined));
    expect(reached).toEqual(["lower", "upper"]);
    await app.write("free", "");
    await reload;
    expect(await h.names()).toEqual(["lower"]);
  });

  // Before the unplugs, the host's list has lost all that was to leave.
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("hear nothing more of a device that was to leave, and that stays above them after all, since another one went back to firmware that uses it", async () => {
    const app = await toolApp(apps);
    await app.write("devices/busy.ts", tool("busy", ONCE_FREE));
    const user = (needs: string, crash: string) => `import { existsSync } from "node:fs";
import { device } from "racku";
import { Tool } from "../connectors.ts";

void Tool;

export default device({
  model: "user",
  needs: { ${needs} },
  activate(ctx) {
    setInterval(() => {
      if (${crash}) throw new Error("the user crashes");
    }, 5);
  },
});
`;
    await app.write("devices/user.ts", user("tool: Tool", "false"));
    const at = (name: string) => slot(`./devices/${name}.ts`);
    const { running } = await startRack(
      {
        slots: { 1: at("upper"), 2: at("busy"), 3: at("host"), 4: at("user") },
        patch: [["user.tool", "upper.tool"]],
      },
      { baseDir: app.dir },
    );
    const h = host(running);
    expect(await h.names()).toEqual(["upper", "busy"]);
    const changes = await h.changes();
    const devices = () => running.status().map(({ name, state }) => `${name} ${state}`);
    await app.write("devices/user.ts", user("", 'existsSync(ctx.baseDir + "/crash")'));
    const call = running.call("busy.tool", "run", "last", { timeout: 10_000 });
    const reload = running.reload(rack("test", { slots: { 1: at("host"), 2: at("user") } }));
    // It waits for busy, which it unplugs first, as the user crashes and goes back.
    await waitFor(async () => ((await h.names()) as string[]).length === 0);
    await app.write("crash", "");
    await waitFor(() => devices().includes("user degraded"));
    await app.write("free", "");
    const steps = (await reload).map(({ device, mode, error }) =>
      [device, mode, ...(error ? [error.code] : [])].join(" "),
    );
    expect(steps).toEqual(["user hot", "busy unplug", "upper unplug RACK_SWAP_REJECTED"]);
    await call;
    expect(devices()).toEqual(["host online", "upper online", "user degraded"]);
    await running.call("upper.tool", "run", "a");
    // What upper sent has come once the rack has its counters.
    await running.metrics();
    expect(await h.heard()).toEqual(["unknown busy:last"]);
    expect(await h.changes()).toBe(changes + 1);
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("of a host that an edited manifest leaves out reach the others until its last call has ended", async () => {
    const app = await toolApp(apps);
    const waits = `run: async ({ tool, text }) => {
          while (!existsSync(ctx.baseDir + "/free")) await Bun.sleep(5);`;
    await app.write(
      "devices/host.ts",
      HOST.replace("run: async ({ tool, text }) => {", waits).replace(
        "powerOn(ctx) {",
        'deactivate: (ctx) => ctx.log.info("the host stops"),\n  powerOn(ctx) {',
      ),
    );
    const at = (name: string) => slot(`./devices/${name}.ts`);
    const { running, rec } = await startRack(
      { slots: { 1: at("lower"), 2: at("host") } },
      { baseDir: app.dir },
    );
    const call = host(running).run("lower", "FROM THE HOST");
    const reload = running.reload(rack("test", { slots: { 1: at("upper") } }));
    await waitFor(() => rec.logs.some(({ message }) => message === "the host stops"));
    await app.write("free", "");
    expect(await call).toBe("from the host");
    await reload;
    expect(running.status().map(({ name }) => name)).toEqual(["upper"]);
  });

  // The fallback of `x` brings the lists up to date while the swap of `lower` goes on.
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("hear nothing more of an earlier instance either, once they no longer reach its device", async () => {
    const app = await toolApp(apps);
    await app.write("devices/lower.ts", tool("lower", ONCE_FREE));
    await app.write(
      "devices/x.ts",
      'import { device } from "racku";\nexport default device({ model: "x" });\n',
    );
    const at = (name: string) => slot(`./devices/${name}.ts`);
    const { running } = await startRack(
      { slots: { 1: at("lower"), 2: at("upper"), 3: at("x"), 5: at("host") } },
      { baseDir: app.dir },
    );
    const h = host(running);
    const crashes = `import { existsSync } from "node:fs";
import { device } from "racku";

export default device({
  model: "x",
  activate(ctx) {
    setInterval(() => {
      if (existsSync(ctx.baseDir + "/crash")) throw new Error("x crashes");
    }, 5);
  },
});
`;
    await app.write("devices/x.ts", crashes);
    await running.swap("x");
    const call = running.call("lower.tool", "run", "last", { timeout: 10_000 });
    const second = tool("lower", "text")
      .replace("{ tool: Tool }", "{ tool: Tool, second: Tool }")
      .replace("=> ({", "=> ({ second: { run: (text) => text },");
    await app.write("devices/lower.ts", second);
    const firmware = () => running.status().find(({ name }) => name === "lower")?.firmware;
    const before = firmware();
    const swap = running.swap("lower");
    await waitFor(() => firmware() !== before);
    await app.write("crash", "");
    await waitFor(async () => ((await h.names()) as string[]).join() === "upper");
    await app.write("free", "");
    expect(await call).toBe("last");
    await swap;
    await running.call("upper.tool", "run", "a");
    await waitFor(async () => ((await h.heard()) as string[]).length > 0);
    expect(await h.heard()).toEqual(["upper:A"]);
  });

  test("a patch for an every need fails the manifest", async () => {
    const app = await toolApp(apps);
    const error = await errorOf(
      startRack(
        {
          slots: { 1: slot("./devices/upper.ts"), 2: slot("./devices/host.ts") },
          patch: [["host.tools", "upper.tool"]],
        },
        { baseDir: app.dir },
      ),
    );
    expect([error.code, error.message]).toEqual([
      "RACK_MANIFEST",
      expect.stringContaining("host.tools is an every need"),
    ]);
  });

  // @doc docs/reference/limits.md#hot-plug-devices
  test("calls to one device wait for its own bound, and calls to the others go on", async () => {
    const app = await toolApp(apps);
    // A tool that answers no call, and ends each one only when the call is cancelled.
    await app.write(
      "devices/stuck.ts",
      `import { device } from "racku";
import { Tool } from "../connectors.ts";
export default device({
  model: "stuck",
  provides: { tool: Tool },
  powerOn: () => ({
    tool: {
      run: (_text, call) =>
        new Promise<string>((_resolve, reject) => {
          call.signal.addEventListener("abort", () => reject(call.signal.reason));
        }),
    },
  }),
});
`,
    );
    const { running } = await startRack(
      {
        slots: {
          1: slot("./devices/stuck.ts"),
          2: slot("./devices/upper.ts"),
          3: slot("./devices/host.ts"),
        },
      },
      { baseDir: app.dir, queueLimit: 2 },
    );
    // Of three calls at once to stuck, two wait until the host's timeout ends them, and the
    // third finds stuck's bound full; a call to upper meanwhile has a bound of its own.
    const flooded = await running.call("host.host", "flood", {
      tool: "stuck",
      count: 3,
      other: "upper",
    });
    expect(flooded).toEqual({
      codes: ["RACK_TIMEOUT", "RACK_TIMEOUT", "RACK_OVERLOADED"],
      answer: "HI",
    });
  }, 15_000);
});

// @doc docs/guides/hotplug.md#every-needs
describe("every needs in a scanned rack", () => {
  test("place what they reach below the device, start nothing, and see devices that the plan starts", async () => {
    const app = await toolApp(apps);
    const scanned = (roots: string[]) =>
      startRack({ devices: ["./devices"], roots }, { baseDir: app.dir, plan: false });
    // The tools are neither roots nor needed, so the every need reaches none of them.
    const alone = await scanned(["host"]);
    expect(await host(alone.running).names()).toEqual([]);
    await alone.running.stop();
    const all = await scanned(["host", "upper", "twice"]);
    expect(all.running.status().map((s) => s.name)).toEqual(["twice", "upper", "host"]);
    expect(await host(all.running).names()).toEqual(["twice", "upper"]);
  });

  test("a device that the every need reaches and that needs the host is a cycle", async () => {
    const app = await toolApp(apps);
    await app.write(
      "devices/loop.ts",
      tool("loop", "text", "\n  needs: { host: Host },").replace(
        'import { Tool } from "../connectors.ts";',
        'import { Host, Tool } from "../connectors.ts";',
      ),
    );
    const error = await errorOf(
      startRack(
        { devices: ["./devices"], roots: ["host", "loop"] },
        { baseDir: app.dir, plan: false },
      ),
    );
    expect([error.code, error.message]).toEqual(["RACK_MANIFEST", "cycle: host → loop → host"]);
  });

  test("a use entry for an every need fails the manifest", async () => {
    const app = await toolApp(apps);
    const error = await errorOf(
      startRack(
        { devices: ["./devices"], roots: ["host"], use: { "host.tools": "upper" } },
        { baseDir: app.dir, plan: false },
      ),
    );
    expect(error.message).toContain("use host.tools: an every need reaches every provider");
  });

  test("a reload that adds a root plugs it below the host, whose every need then reaches it", async () => {
    const app = await toolApp(apps);
    const spec = (roots: string[]) => ({ devices: ["./devices"], roots });
    const { running } = await startRack(spec(["host", "upper"]), { baseDir: app.dir, plan: false });
    expect(await host(running).names()).toEqual(["upper"]);
    await running.reload(rack("test", spec(["host", "upper", "lower"])));
    expect(await host(running).names()).toEqual(["lower", "upper"]);
    expect(await host(running).run("lower", "Hi")).toBe("hi");
  });
});

// @doc docs/guides/testing.md#stubs
describe("every needs on the bench", () => {
  // The connector of the tools, as the fixture's connectors.ts defines it.
  const Tool = connector("test.tool/v1", {
    run: rpc(v.string(), v.string()),
    ran: event(v.object({ text: v.string() })),
  });

  test("take their stubs by the names of the devices that they reach", async () => {
    const app = await toolApp(apps);
    await using b = await bench(join(app.dir, "devices", "host.ts"), {
      needs: {
        tools: {
          upper: stub(Tool, { run: (text) => text.toUpperCase() }),
          lower: stub(Tool, { run: (text) => text.toLowerCase() }),
        },
      },
    });
    expect(await b.call("host", "names", undefined)).toEqual(["upper", "lower"]);
    expect(await b.call("host", "run", { tool: "lower", text: "Hi" })).toBe("hi");
    expect(b.needs.tools.lower.calls.map((call) => [call.member, call.input])).toEqual([
      ["run", "Hi"],
    ]);
    // An event from a stub reaches the host with the stub's device name.
    await b.needs.tools.upper.emit.ran({ text: "X" });
    await waitFor(async () =>
      ((await b.call("host", "heard", undefined)) as string[]).includes("upper:X"),
    );
  });

  test("refuse one stub for an every need, and a name that isn't a device name", async () => {
    const app = await toolApp(apps);
    const source = join(app.dir, "devices", "host.ts");
    const one = await errorOf(bench(source, { needs: { tools: stub(Tool, {}) } }));
    expect(one.message).toBe(
      "bench: host.tools is an every need, and options.needs.tools gives its stubs by device name",
    );
    const named = await errorOf(bench(source, { needs: { tools: { "no.dots": stub(Tool, {}) } } }));
    expect(named.message).toBe(
      'bench: options.needs.tools names "no.dots", which isn\'t a device name',
    );
  });
});
