/**
 * Tests for links: calls and events between devices travel directly between their Workers, and
 * the backplane holds and switches the links when instances change.
 *
 * @decision .agents/decisions/261116_024226-backplane-links.md#links
 * @decision .agents/decisions/261116_024226-backplane-links.md#wiring-and-routing
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { type RackEvent, type RackHandle, type RackSpec, rack, slot } from "racku";
import {
  codeOf,
  errorOf,
  FIXTURES,
  type Recorder,
  type TempApp,
  tempApp,
  useRacks,
  waitFor,
} from "./fixtures/app.ts";

const startRack = useRacks();

const apps: TempApp[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.remove()));
});

/** A temporary app holding a copy of the fixture devices, with one device file edited. */
async function editedApp(path: string, from: string, to: string): Promise<TempApp> {
  const app = await tempApp(["connectors.ts", "devices"], FIXTURES);
  apps.push(app);
  const text = await app.read(path);
  if (!text.includes(from)) throw new Error(`${path} does not contain ${from}`);
  await app.write(path, text.replace(from, to));
  return app;
}

/** A temporary app holding a copy of the fixture devices, and more device files. */
async function appWith(files: Record<string, string>): Promise<TempApp> {
  const app = await tempApp(["connectors.ts", "devices"], FIXTURES);
  apps.push(app);
  for (const [path, text] of Object.entries(files)) await app.write(path, text);
  return app;
}

function count(rec: Recorder, match: (event: RackEvent) => boolean): number {
  return rec.events.filter(match).length;
}

const poweredOn = (event: RackEvent) => event.type === "power" && event.state === "on";

interface Relayed {
  ok: boolean;
  value: unknown;
  code?: string;
}

/**
 * A consumer whose call has an input that makes another call through the same need each time it is
 * read, as the rack looks for a stream in it and as the call goes out. It answers what each got.
 */
const NESTING = `import { device } from "racku";
import { Probe, Relay } from "../connectors.ts";

const outcome = (call: Promise<unknown>) => call.catch((error: { code: string }) => error.code);

export default device({
  model: "nesting",
  needs: { target: Probe },
  provides: { relay: Relay },
  powerOn: (ctx) => ({
    relay: {
      async call({ timeout }) {
        const inner: Promise<unknown>[] = [];
        const input = {
          get read() {
            const name = \`inner \${inner.length + 1}\`;
            inner.push(outcome(ctx.ports.target.echo(name, { timeout })));
            return "outer";
          },
        };
        const outer = await outcome(ctx.ports.target.echo(input, { timeout }));
        return { ok: true, value: { outer, inner: await Promise.all(inner) } };
      },
      received: () => [],
    },
  }),
});
`;

const PUMP_RACK = {
  slots: {
    1: slot("./devices/probe.ts"),
    2: slot("./devices/counter.ts"),
    3: slot("./devices/pump.ts"),
  },
};

describe("links", () => {
  // @doc docs/concepts.md#the-backplane-and-links
  // Calls and events between devices travel on links, Worker to Worker.
  // @decision .agents/decisions/261116_024226-backplane-links.md#links
  test("calls between devices complete while the rack main thread is blocked", async () => {
    const { running } = await startRack(PUMP_RACK);
    // Taken before the call: the main thread relays nothing from here until the loop ends, and
    // the device may start the moment the call goes out.
    const blockedAt = Date.now();
    const burst = running.call("pump.pump", "burst", { n: 100 }) as Promise<{
      startedAt: number;
      finishedAt: number;
    }>;
    while (Date.now() - blockedAt < 300) {
      // Busy-wait: the main thread cannot relay anything until the loop ends.
    }
    const releasedAt = Date.now();
    const { startedAt, finishedAt } = await burst;
    expect(startedAt).toBeGreaterThanOrEqual(blockedAt);
    expect(finishedAt).toBeLessThan(releasedAt);
  });

  // @decision .agents/decisions/261116_024226-backplane-links.md#events
  test("events between devices arrive while the rack main thread is blocked", async () => {
    const { running } = await startRack(PUMP_RACK);
    // Taken before the call, as above.
    const blockedAt = Date.now();
    const ping = running.call("probe.probe", "ping", { n: 1 });
    while (Date.now() - blockedAt < 300) {
      // Busy-wait: the main thread cannot relay anything until the loop ends.
    }
    const releasedAt = Date.now();
    await ping;
    const arrivals = await waitFor(async () => {
      const list = (await running.call("pump.pump", "pings", undefined)) as number[];
      return list.length > 0 && list;
    });
    expect(arrivals).toHaveLength(1);
    expect(arrivals[0] as number).toBeGreaterThanOrEqual(blockedAt);
    expect(arrivals[0] as number).toBeLessThan(releasedAt);
  });

  // Each call has an id of its own on the link, by which its result finds it.
  // @decision .agents/decisions/261116_024226-backplane-links.md#rpc
  test("a call whose input makes other calls through the same need as it is read gets its own result, and so do they", async () => {
    const app = await tempApp(["connectors.ts", "devices"], FIXTURES);
    apps.push(app);
    await app.write("devices/nesting.ts", NESTING);
    const { running } = await startRack(
      { slots: { 1: slot("./devices/probe.ts"), 2: slot("./devices/nesting.ts") } },
      { baseDir: app.dir },
    );
    const input = { member: "echo", input: null, timeout: 2_000 };
    expect(await running.call("nesting.relay", "call", input)).toEqual({
      ok: true,
      value: { outer: { read: "outer" }, inner: ["inner 1", "inner 2"] },
    });
  });

  // @doc docs/guides/updates.md#the-swap-sequence
  // Step 4: held calls go to the new instance.
  // @decision .agents/decisions/261116_024226-backplane-links.md#wiring-and-routing
  test("calls between devices during a swap without state handover all succeed", async () => {
    const { running } = await startRack(PUMP_RACK);
    const burst = running.call("pump.pump", "burst", { n: 3_000 });
    await Bun.sleep(5);
    await running.swap("probe");
    expect(await burst).toMatchObject({ startedAt: expect.any(Number) });
  });

  // @doc docs/reference/reports.md#metrics
  // `queued` counts calls waiting while the provider is swapped.
  // @decision .agents/decisions/261116_024226-backplane-links.md#in-flight-calls-holding-and-draining
  test("a held slot gets no call until the switch, and the queued calls then arrive in order", async () => {
    const { running } = await startRack(PUMP_RACK);
    // A slow call keeps the old instance draining, so the hold lasts until it ends. The hold begins
    // once the new instance has started, which a chassis instance on Windows can take longer than
    // 300 ms to do, so the call outlasts that by far.
    const slowMs = 1_000;
    const slowSentAt = performance.now();
    const slow = running.call("counter.counter", "slowInc", slowMs);
    await Bun.sleep(20);
    const pumped = running.call("pump.pump", "incs", { n: 100, gapMs: 5 }) as Promise<{
      values: number[];
      maxMs: number;
    }>;
    await Bun.sleep(20);
    const swapped = running.swap("counter");
    const queued = await waitFor(async () => {
      const pump = (await running.metrics()).devices.find((d) => d.device === "pump");
      const inc = pump?.needs.counter?.inc;
      return inc?.kind === "rpc" && inc.queued > 0 && inc.queued;
    });
    const queuedAt = performance.now();
    expect(queued).toBeGreaterThan(0);
    await swapped;
    const { values, maxMs } = await pumped;
    expect(typeof (await slow)).toBe("number");
    // Strictly increasing: no call was lost or reordered, and none reached the old instance
    // after its snapshot.
    for (let i = 1; i < values.length; i++) {
      expect(values[i] as number).toBeGreaterThan(values[i - 1] as number);
    }
    expect(await running.call("counter.counter", "get", undefined)).toMatchObject({ n: 101 });
    // A call that the metrics found queued was sent before queuedAt, and is answered only after
    // the slow call ends, slowMs after it was sent at the earliest. The bound is measured, since
    // when the hold begins depends on how long the new instance takes to start; 5 ms allow for
    // the granularity of timers.
    expect(maxMs).toBeGreaterThan(slowSentAt + slowMs - queuedAt - 5);
  });

  // @decision .agents/decisions/261116_024226-backplane-links.md#faults-and-resets
  test("calls pending on a link fail when the provider crashes, and the need relinks after the reset", async () => {
    const { running, rec } = await startRack({
      slots: {
        1: slot("./devices/probe.ts", { config: { powerOnDelayMs: 300 } }),
        3: slot("./devices/relay.ts"),
      },
    });
    const relay = (member: string, input: unknown) =>
      running.call("relay.relay", "call", { member, input }) as Promise<Relayed>;
    const pending = relay("wait", { ms: 5_000 });
    await Bun.sleep(20);
    await running.call("probe.probe", "crash", "exit").catch(() => undefined);
    expect(await pending).toMatchObject({ ok: false, code: "RACK_DEVICE_FAULT" });
    await waitFor(() => running.status()[0]?.state === "resetting");
    expect(await relay("double", 2)).toMatchObject({ ok: false, code: "RACK_LINK_DOWN" });
    await waitFor(() => count(rec, poweredOn) === 1);
    expect(await relay("double", 2)).toEqual({ ok: true, value: 4 });
  });

  // @decision .agents/decisions/261116_024226-backplane-links.md#events
  test("an instance in standby receives no events", async () => {
    const app = await editedApp(
      "devices/relay.ts",
      "provides: { relay: Relay },",
      'provides: { relay: Relay },\n  async selfTest(ctx) {\n    ctx.log.info("relay standing by");\n    await Bun.sleep(400);\n  },',
    );
    const { running, rec } = await startRack(
      { slots: { 1: slot("./devices/probe.ts"), 3: slot("./devices/relay.ts") } },
      { baseDir: app.dir },
    );
    await running.call("probe.probe", "ping", { n: 1 });
    const swapped = running.swap("relay");
    await waitFor(() => rec.logs.filter((e) => e.message === "relay standing by").length === 2);
    // The new instance subscribed in powerOn but is still in standby: the event goes to the old one.
    await running.call("probe.probe", "ping", { n: 2 });
    await swapped;
    await running.call("probe.probe", "ping", { n: 3 });
    const received = await waitFor(async () => {
      const list = (await running.call("relay.relay", "received", undefined)) as number[];
      return list.length > 0 && list;
    });
    expect(received).toEqual([3]);
  });

  // @decision .agents/decisions/261116_024226-backplane-links.md#events
  test("events that an instance emits before its activate are dropped with a warning", async () => {
    const app = await editedApp(
      "devices/probe.ts",
      "provides: { probe: Probe },",
      "provides: { probe: Probe },\n  async selfTest(ctx) {\n    await ctx.emit.probe.pinged({ n: 99 });\n  },",
    );
    const { running, rec } = await startRack(
      { slots: { 1: slot("./devices/probe.ts") } },
      { baseDir: app.dir },
    );
    const dropped = () =>
      rec.logs.filter(
        (e) => e.device === "probe" && e.message.startsWith("dropped event probe.pinged"),
      );
    expect(dropped()).toHaveLength(0);
    await running.swap("probe");
    expect(dropped()).toHaveLength(1);
  });
});

/** Starts Workers with `RACKU_TEST_CRASH_AFTER_ACTIVATE_MS` set while `body` runs. */
async function crashingAfterActivate<T>(ms: number, body: () => Promise<T>): Promise<T> {
  process.env.RACKU_TEST_CRASH_AFTER_ACTIVATE_MS = String(ms);
  try {
    return await body();
  } finally {
    delete process.env.RACKU_TEST_CRASH_AFTER_ACTIVATE_MS;
  }
}

const BUSY_RACK = (activateDelayMs?: number) => ({
  slots: {
    1: slot("./devices/busy.ts", {
      config: activateDelayMs === undefined ? {} : { activateDelayMs },
    }),
    3: slot("./devices/client.ts"),
  },
});

const activations = (rec: Recorder) =>
  rec.logs.filter((e) => e.message === "busy activating").length;

describe("links through crashes and busy instances", () => {
  // @decision .agents/decisions/261116_024226-backplane-links.md#wiring-and-routing
  test("a consumer that resets during a swap of its provider ends up linked to the new instance", async () => {
    const { running, rec } = await startRack(BUSY_RACK(600));
    const before = (await running.call("client.client", "call", {})) as { by: string };
    const swapped = running.swap("busy");
    await waitFor(() => activations(rec) === 2);
    // The old instance is busy while the consumer's reset links to it.
    const spinning = running.call("busy.busy", "spin", { ms: 1_500 });
    await running.call("client.client", "crash", undefined);
    await spinning;
    await swapped;
    await waitFor(() => running.status()[1]?.state === "online");
    const now = await running.call("busy.busy", "whoami", undefined);
    expect(now).not.toBe(before.by);
    expect(await running.call("client.client", "call", { timeout: 1_000 })).toEqual({
      ok: true,
      by: now,
    });
  });

  // @decision .agents/decisions/261116_024226-backplane-links.md#wiring-and-routing
  test("a new instance that exits while the swap holds the slot is rolled back", async () => {
    const { running, rec } = await startRack(BUSY_RACK(300));
    const old = await running.call("busy.busy", "whoami", undefined);
    await crashingAfterActivate(50, async () => {
      const swapped = running.swap("busy");
      await waitFor(() => activations(rec) === 2);
      // A busy consumer keeps the hold waiting until after the new instance has exited.
      const spinning = running.call("client.client", "spin", { ms: 600 });
      expect(await codeOf(swapped)).toBe("RACK_SWAP_REJECTED");
      await spinning;
    });
    expect(running.status()[0]).toMatchObject({ state: "degraded", crashes: 0 });
    expect(await running.call("busy.busy", "whoami", undefined)).toBe(old);
    expect(await running.call("client.client", "call", { timeout: 1_000 })).toEqual({
      ok: true,
      by: old,
    });
  });

  // @decision .agents/decisions/261116_024226-backplane-links.md#faults-and-resets
  test("an instance that exits while its reset installs it is reset again, up to the crash limit", async () => {
    const { running } = await startRack(BUSY_RACK());
    await crashingAfterActivate(20, async () => {
      // A busy consumer keeps the install of the first reset waiting until it has exited.
      const spinning = running.call("client.client", "spin", { ms: 400 });
      await running.call("busy.busy", "crash", undefined);
      await spinning;
      await waitFor(() => running.status()[0]?.state === "faulted");
    });
    expect(running.status()[0]).toMatchObject({ state: "faulted", firmware: null, crashes: 4 });
  });

  // @decision .agents/decisions/261116_024226-backplane-links.md#wiring-and-routing
  test("a link that reaches a busy consumer after its request timed out still takes effect", async () => {
    const { running } = await startRack(BUSY_RACK(), { hookTimeout: 500 });
    const spinning = running.call("client.client", "spin", { ms: 1_500 });
    await Bun.sleep(20);
    await running.swap("busy");
    await spinning;
    const now = await running.call("busy.busy", "whoami", undefined);
    expect(await running.call("client.client", "call", { timeout: 1_000 })).toEqual({
      ok: true,
      by: now,
    });
  });

  // @decision .agents/decisions/261116_024226-backplane-links.md#events
  test("events held for a swap that rolled back never reach a later instance", async () => {
    const app = await tempApp(["connectors.ts", "devices"], FIXTURES);
    apps.push(app);
    const watch = (
      needs: boolean,
      restore: string,
    ) => `import { connector, device, rpc } from "racku";
import * as v from "valibot";
import { Probe } from "../connectors.ts";

const Watch = connector("test.watch/v1", { received: rpc(v.undefined(), v.array(v.number())) });
const got: number[] = [];

export default device({
  model: "watch",
  ${needs ? "needs: { probe: Probe }," : ""}
  provides: { watch: Watch },
  powerOn(ctx) {
    ${needs ? "ctx.on.probe.pinged(({ n }) => { got.push(n); });" : "void ctx;"}
    return { watch: { received: () => [...got] } };
  },
  snapshot: () => ({}),
  async restore(ctx) {
    ${restore}
  },
});
`;
    await app.write("devices/watch.ts", watch(false, ""));
    await app.write(
      "devices/watch-fails.ts",
      watch(true, 'ctx.log.info("restoring"); await Bun.sleep(300); throw new Error("no");'),
    );
    await app.write("devices/watch-ok.ts", watch(true, ""));
    const { running, rec } = await startRack(
      { slots: { 1: slot("./devices/probe.ts"), 3: slot("./devices/watch.ts") } },
      { baseDir: app.dir },
    );
    const failed = running.swap("watch", "./devices/watch-fails.ts");
    await waitFor(() => rec.logs.some((e) => e.message === "restoring"));
    // Emitted while the slot is held for a handover that will roll back.
    await running.call("probe.probe", "ping", { n: 1 });
    await running.call("probe.probe", "ping", { n: 2 });
    expect(await codeOf(failed)).toBe("RACK_HOOK_FAILED");
    await running.swap("watch", "./devices/watch-ok.ts");
    await running.call("probe.probe", "ping", { n: 3 });
    const received = await waitFor(async () => {
      const list = (await running.call("watch.watch", "received", undefined)) as number[];
      return list.length > 0 && list;
    });
    expect(received).toEqual([3]);
  });
});

interface Tick {
  by: string;
  n: number;
}

/** What a follower heard of one instance of its ticker. */
interface Run {
  by: string;
  /** The first and the last of the instance's events that it heard. */
  from: number;
  to: number;
  /** The events that don't follow the one heard before them, since one is missing or came twice. */
  breaks: number[];
  /** How many of its events came after the first one of the instance that followed it. */
  late: number;
}

/** A ticker's firmware, or a follower's, whose `activate` runs `first` and fails. */
const failing = (source: string, first = "") => `import { device } from "racku";
import base from "./${source}.ts";

export default device({
  ...base,
  async activate(ctx) {
    ${first}
    throw new Error("no");
  },
});
`;

/** Hands its state over, and answers with streams that emit an event for each of their pieces. */
const FEED = `import { connector, device, rpc, stream } from "racku";
import * as v from "valibot";
import { Ticker } from "../connectors.ts";

const by = crypto.randomUUID();
let n = 0;

export default device({
  model: "feed",
  provides: {
    ticker: Ticker,
    feed: connector("test.feed/v1", { open: rpc(v.undefined(), stream()) }),
  },
  powerOn: (ctx) => ({
    ticker: { work: () => n, crash() {} },
    feed: {
      open: () =>
        new ReadableStream({
          async pull(controller) {
            await Bun.sleep(20);
            await ctx.emit.ticker.ticked({ by, n: ++n });
            controller.enqueue(new Uint8Array(1));
          },
        }),
    },
  }),
  activate: (ctx) => ctx.emit.ticker.ticked({ by, n: ++n }),
  snapshot: () => null,
  restore() {},
});
`;

/** The ticker, which tells how often its Worker host has sent an event at the most. */
const COUNTED = `import { connector, device, rpc } from "racku";
import * as v from "valibot";
import ticker from "./ticker.ts";

const sent = new Map();
const { postMessage } = MessagePort.prototype;
MessagePort.prototype.postMessage = function (...args) {
  if (args[0]?.t === "event") sent.set(args[0].payload.n, (sent.get(args[0].payload.n) ?? 0) + 1);
  postMessage.apply(this, args);
};

export default device({
  ...ticker,
  provides: { ...ticker.provides, sent: connector("test.sent/v1", { most: rpc(v.undefined(), v.number()) }) },
  powerOn: (ctx) => ({ ...ticker.powerOn(ctx), sent: { most: () => Math.max(...sent.values()) } }),
});
`;

/** Two tickers in one, each on a port of its own, whose events come each ms, and name the port. */
const PAIR = `import { device } from "racku";
import { Ticker } from "../connectors.ts";

const id = crypto.randomUUID();

export default device({
  model: "pair",
  provides: { left: Ticker, right: Ticker },
  powerOn: () => ({ left: { work: () => 0, crash() {} }, right: { work: () => 0, crash() {} } }),
  activate(ctx, scope) {
    let n = 0;
    const tick = () => {
      n++;
      for (const side of ["left", "right"]) void ctx.emit[side].ticked({ by: side + " " + id, n });
    };
    tick();
    scope.every(1, tick);
  },
});
`;

/** The follower of two tickers, which names the need of each event before the instance. */
const BOTH = `import { device } from "racku";
import { Follower, Ticker } from "../connectors.ts";

let heard = [];

export default device({
  model: "both",
  needs: { one: Ticker, two: Ticker },
  provides: { follower: Follower },
  powerOn(ctx) {
    ctx.on.one.ticked(({ by, n }) => heard.push({ by: "one " + by, n }));
    ctx.on.two.ticked(({ by, n }) => heard.push({ by: "two " + by, n }));
    return { follower: { heard: () => heard, spin() {} } };
  },
  snapshot: () => heard,
  restore(_ctx, state) {
    heard = [...state, ...heard];
  },
});
`;

/** The contract of a follower with a device that takes a while to start. */
const SIDE = `import { connector, rpc } from "racku";
import * as v from "valibot";

export const Side = connector("test.side/v1", { ping: rpc(v.undefined(), v.undefined()) });
`;

const SLOW = `import { device } from "racku";
import { Side } from "../side.ts";

export default device({
  model: "slow",
  provides: { side: Side },
  async powerOn() {
    await Bun.sleep(100);
    return { side: { ping() {} } };
  },
});
`;

/** The ticker, with that contract, so that a change of it replaces the two as one group. */
const SIDED = `import { device } from "racku";
import { Side } from "../side.ts";
import ticker from "./ticker.ts";

export default device({
  ...ticker,
  provides: { ...ticker.provides, side: Side },
  powerOn: (ctx) => ({ ...ticker.powerOn(ctx), side: { ping() {} } }),
});
`;

/** The follower, which needs that contract, too, with `need` for its events. */
const tied = (need: string, more = "") => `import { device, every } from "racku";
import { Ticker } from "../connectors.ts";
import { Side } from "../side.ts";
import follower from "./follower.ts";

export default device({ ...follower, needs: { ticker: ${need}, side: Side },${more} });
`;

/** The follower, replaced by cold swaps, whose need has another name. */
const RENAMED = `import { device } from "racku";
import { Ticker } from "../connectors.ts";
import follower from "./follower-cold.ts";

export default device({
  ...follower,
  needs: { source: Ticker },
  powerOn: (ctx) => follower.powerOn({ ...ctx, on: { ticker: ctx.on.source } }),
});
`;

/** A follower of every ticker below it. */
const EVERY = `import { device, every } from "racku";
import { Ticker } from "../connectors.ts";
import follower from "./follower.ts";

export default device({ ...follower, needs: { ticker: every(Ticker) } });
`;

/** The follower's first version, which hears nothing yet. */
const IDLE = `import { device } from "racku";
import follower from "./follower-cold.ts";

export default device({
  ...follower,
  needs: {},
  powerOn: () => ({ follower: { heard: () => [], spin() {} } }),
});
`;

/** The follower, which subscribes behind thousands of calls to a ticker that the first one blocks. */
const BEHIND = `import { device } from "racku";
import follower from "./follower.ts";

let take;

export default device({
  ...follower,
  powerOn: (ctx) =>
    follower.powerOn({ ...ctx, on: { ticker: { ticked: (handler) => (take = handler) } } }),
  activate(ctx) {
    void ctx.ports.ticker.work({ ms: 300, block: true });
    for (let i = 0; i < 3_000; i++) void ctx.ports.ticker.work({ ms: 0, block: true });
    ctx.on.ticker.ticked(take);
  },
});
`;

/** The follower, which subscribes only once `spin` is called. */
const LATE = `import { device } from "racku";
import follower from "./follower.ts";

export default device({
  ...follower,
  powerOn(ctx) {
    let take;
    const on = { ticker: { ticked: (handler) => (take = handler) } };
    const port = follower.powerOn({ ...ctx, on }).follower;
    return { follower: { ...port, spin: () => void ctx.on.ticker.ticked(take) } };
  },
});
`;

/** The follower, whose `activate` crashes the ticker, and ends once the next one answers. */
const CRASHES = `import { device } from "racku";
import follower from "./follower.ts";

export default device({
  ...follower,
  async activate(ctx) {
    const answers = () => ctx.ports.ticker.work({ ms: 0 }).then(() => true, () => false);
    ctx.ports.ticker.crash(undefined).catch(() => {});
    while (await answers()) await Bun.sleep(1);
    while (!(await answers())) await Bun.sleep(1);
  },
});
`;

/** A ticker that doesn't start again once there is a file `down` beside it. */
const GOES_DOWN = `import { existsSync } from "node:fs";
import { device } from "racku";
import ticker from "./ticker.ts";

export default device({
  ...ticker,
  activate(ctx) {
    if (existsSync(import.meta.dir + "/down")) throw new Error("the ticker is down");
    ticker.activate(ctx);
  },
});
`;

/** The contract of a device that answers how often the payload of its event was copied. */
const COPIED = `import { connector, event, rpc } from "racku";
import * as v from "valibot";

export const Copied = connector("test.copied/v1", {
  emit: rpc(v.undefined(), v.number()),
  emitted: event(v.any()),
});
`;

const COPYING = `import { device } from "racku";
import { Copied } from "../copied.ts";

export default device({
  model: "copying",
  provides: { copied: Copied },
  powerOn: (ctx) => ({
    copied: {
      async emit() {
        let copies = 0;
        await ctx.emit.copied.emitted({ get copied() { return ++copies; } });
        return copies;
      },
    },
  }),
});
`;

const HEARING = `import { device, every } from "racku";
import { Copied } from "../copied.ts";

export default device({
  model: "hearing",
  needs: { copied: every(Copied) },
  powerOn: (ctx) => void ctx.on.copied.emitted(() => {}),
});
`;

/** Takes 1 ms for each event of one ticker, and takes its handler off the other in `deactivate`. */
const LEAVER = `import { writeFileSync } from "node:fs";
import { connector, device, rpc } from "racku";
import * as v from "valibot";
import { Ticker } from "../connectors.ts";

let taken = 0;
let leave;
let off = false;

export default device({
  model: "leaver",
  needs: { kept: Ticker, left: Ticker },
  provides: { leaver: connector("test.leaver/v1", { hold: rpc(v.number(), v.undefined()) }) },
  powerOn(ctx) {
    ctx.on.kept.ticked(() => {
      taken++;
      if (off) writeFileSync(ctx.baseDir + "/late", "");
      const until = performance.now() + 1;
      while (performance.now() < until);
    });
    leave = ctx.on.left.ticked(() => {});
    return { leaver: { hold: (ms) => Bun.sleep(ms) } };
  },
  deactivate: () => leave(),
  powerOff(ctx) {
    off = true;
    ctx.log.info("leaver powered off", { taken });
  },
});
`;

/** Takes its handler off and puts it on again when it's told to, and answers what it has heard. */
const TURNER = `import { connector, device, rpc } from "racku";
import * as v from "valibot";
import { Ticker } from "../connectors.ts";

let heard = 0;

export default device({
  model: "turner",
  needs: { ticker: Ticker },
  provides: {
    turner: connector("test.turner/v1", {
      turn: rpc(v.undefined(), v.undefined()),
      heard: rpc(v.undefined(), v.number()),
    }),
  },
  powerOn(ctx) {
    const listen = () => ctx.on.ticker.ticked(() => void heard++);
    let stop = listen();
    return {
      turner: {
        async turn() {
          stop();
          // Long enough for the provider to be told of each.
          await Bun.sleep(5);
          stop = listen();
        },
        heard: () => heard,
      },
    };
  },
});
`;

/** Passes on each event after 100 ms, and waits in `hook` for those that it has begun with. */
const waiter = (hook: "powerOff" | "snapshot") => `import { device } from "racku";
import { Ticker } from "../connectors.ts";

let began = 0;
let ended = 0;
const running = new Set();

export default device({
  model: "waiter",
  needs: { source: Ticker },
  provides: { ticker: Ticker },
  powerOn(ctx) {
    const pass = async ({ by, n }) => {
      began++;
      await Bun.sleep(100);
      await ctx.emit.ticker.ticked({ by: "passed " + by, n });
      ended++;
    };
    ctx.on.source.ticked((tick) => {
      const passing = pass(tick).finally(() => running.delete(passing));
      running.add(passing);
    });
    return { ticker: { work: () => 0, crash() {} } };
  },
  ${hook === "snapshot" ? "snapshot: () => Promise.all(running).then(() => null),\n  restore() {}," : ""}
  async powerOff(ctx) {
    ${hook === "powerOff" ? "await Promise.all(running);" : ""}
    ctx.log.info("waiter powered off", { began, ended });
  },
});
`;

/**
 * The ticker, which says farewell in `powerOff`: with three events, 10 ms apart, once the app has no
 * file `wait`.
 */
const parting = (more = "") => `import { existsSync } from "node:fs";
import { device } from "racku";
import ticker from "./ticker.ts";

const by = "farewell of " + crypto.randomUUID();

export default device({
  ...ticker,
  ${more}
  async powerOff(ctx) {
    while (existsSync(ctx.baseDir + "/wait")) await Bun.sleep(5);
    for (let n = 1; n <= 3; n++) {
      await ctx.emit.ticker.ticked({ by, n });
      await Bun.sleep(10);
    }
  },
});
`;

/** Has a device hand its state over in a hot swap, though it has none. */
const HANDOVER = "snapshot: (ctx) => null,\n  restore() {},";

/**
 * Collects events, 1 ms for each, logs how many it has every 20 ms, and the rest in `powerOff`, once
 * `first` has run.
 */
const collector = (first = "") => `import { device } from "racku";
import { Ticker } from "../connectors.ts";

let batch = 0;
let taken = 0;

const write = (ctx) => {
  if (batch > 0) ctx.log.info("wrote", { events: batch });
  batch = 0;
};

export default device({
  model: "collector",
  needs: { ticker: Ticker },
  powerOn(ctx) {
    ctx.on.ticker.ticked(() => {
      batch++;
      taken++;
      const until = performance.now() + 1;
      while (performance.now() < until);
    });
  },
  activate: (ctx, scope) => scope.every(20, () => write(ctx)),
  async powerOff(ctx) {
    ${first}
    write(ctx);
    ctx.log.info("collector powered off", { taken });
  },
});
`;

/** Counts each event 30 ms after it came, and hands its count over once it has counted them all. */
const TALLY = `import { connector, device, rpc } from "racku";
import * as v from "valibot";
import { Ticker } from "../connectors.ts";

let counted = 0;
const running = new Set();

export default device({
  model: "tally",
  needs: { ticker: Ticker },
  provides: { tally: connector("test.tally/v1", { counted: rpc(v.undefined(), v.number()) }) },
  powerOn(ctx) {
    ctx.on.ticker.ticked(() => {
      const counting = Bun.sleep(30).then(() => {
        counted++;
        running.delete(counting);
      });
      running.add(counting);
    });
    return { tally: { counted: () => counted } };
  },
  async snapshot() {
    await Promise.all(running);
    return counted;
  },
  restore: (_, state) => void (counted += state),
});
`;

/** Takes 1 ms for each event, and never ends one of its hooks. */
const hanging = (hook: string) => `import { device } from "racku";
import { Ticker } from "../connectors.ts";

export default device({
  model: "hanging",
  needs: { ticker: Ticker },
  powerOn(ctx) {
    ctx.on.ticker.ticked(() => {
      const until = performance.now() + 1;
      while (performance.now() < until);
    });
  },
  ${hook}: () => new Promise(() => {}),
});
`;

/** Takes 1 ms for each event, and answers how its call to the ticker ended, and after how many. */
const ASKER = `import { connector, device, rpc } from "racku";
import * as v from "valibot";
import { Ticker } from "../connectors.ts";

let heard = 0;

export default device({
  model: "asker",
  needs: { ticker: Ticker },
  provides: {
    asker: connector("test.asker/v1", {
      ask: rpc(v.undefined(), v.object({ code: v.string(), heard: v.number() })),
      heard: rpc(v.undefined(), v.number()),
    }),
  },
  powerOn(ctx) {
    ctx.on.ticker.ticked(() => {
      heard++;
      const until = performance.now() + 1;
      while (performance.now() < until);
    });
    const ended = (code) => ({ code, heard });
    return {
      asker: {
        ask: () =>
          ctx.ports.ticker.work({ ms: 60_000 }).then(() => ended("ok"), (error) => ended(error.code)),
        heard: () => heard,
      },
    };
  },
});
`;

/** Passes calls on to the ticker below it, over its link. */
const CALLER = `import { connector, device, rpc } from "racku";
import * as v from "valibot";
import { Ticker } from "../connectors.ts";

export default device({
  model: "caller",
  needs: { ticker: Ticker },
  provides: { caller: connector("test.caller/v1", { work: rpc(v.any(), v.number()) }) },
  powerOn: (ctx) => ({ caller: { work: (input) => ctx.ports.ticker.work(input) } }),
});
`;

/** What the follower heard of each instance, in the order in which their first events came. */
async function heardBy(running: RackHandle, follower = "follower"): Promise<Run[]> {
  const heard = (await running.call(`${follower}.follower`, "heard", undefined)) as Tick[];
  const runs: Run[] = [];
  for (const { by, n } of heard) {
    const run = runs.find((run) => run.by === by);
    if (run === undefined) {
      runs.push({ by, from: n, to: n, breaks: [], late: 0 });
      continue;
    }
    if (n !== run.to + 1) run.breaks.push(n);
    if (run !== runs.at(-1)) run.late++;
    run.to = n;
  }
  return runs;
}

/** How many events each instance of the ticker had emitted as it stopped, in order. */
const stopped = (rec: Recorder) =>
  rec.logs.filter((e) => e.message === "ticker stopped").map((e) => (e.data as { n: number }).n);

/** Waits until the follower has heard `more` events of the last of `count` instances. */
const heardOf = (running: RackHandle, count: number, more = 10) =>
  waitFor(async () => {
    const runs = await heardBy(running);
    return runs.length === count && (runs.at(-1)?.to ?? 0) >= more && runs;
  });

/** How many events the devices of a rack have received. */
const received = async (running: RackHandle) =>
  (await running.metrics()).devices
    .flatMap(({ needs }) => Object.values(needs).flatMap((members) => Object.values(members)))
    .reduce((sum, member) => sum + (member.kind === "event" ? member.received : 0), 0);

/**
 * Replaces a ticker, and waits until the first events of the new one have reached the devices above
 * it. The new one can answer the rack before it reads that a device above is ready for them, since a
 * thread takes its ports in no fixed order. But it sends them in a row, so once one of them has been
 * taken, its next answer comes behind them all.
 */
const swapTicker = async (running: RackHandle, name = "ticker") => {
  const before = await received(running);
  await running.swap(name);
  await waitFor(async () => (await received(running)) > before);
  await running.metrics();
};

/** Whose events the follower heard, in order: a ticker's, or its farewell. */
const speakers = async (running: RackHandle): Promise<string[]> =>
  (await heardBy(running)).map(({ by }) => (by.startsWith("farewell") ? "farewell" : "ticker"));

/** Both instances run as a hot swap ends, so the farewell comes on either side of the next one. */
const EITHER = ["ticker, ticker, farewell", "ticker, farewell, ticker"];

/** How many events each ticker counts as dropped, from the bottom of the rack up. */
const droppedBy = async (running: RackHandle) =>
  (await running.metrics()).devices.flatMap(({ provides }) => {
    const ticked = provides.ticker?.ticked;
    return ticked?.kind === "event" ? [ticked.dropped] : [];
  });

/** How many events the collector has written. */
const written = (rec: Recorder) =>
  rec.logs
    .filter(({ message }) => message === "wrote")
    .reduce((sum, { data }) => sum + (data as { events: number }).events, 0);

/** Has the asker call the ticker, and waits until the ticker has the call. */
const asking = async (running: RackHandle) => {
  const asked = running.call("asker.asker", "ask", undefined) as Promise<{
    code: string;
    heard: number;
  }>;
  await waitFor(async () => {
    const { devices } = await running.metrics();
    const work = devices.find(({ device }) => device === "ticker")?.provides.ticker?.work;
    return work?.kind === "rpc" && work.active === 1;
  });
  return { asked };
};

/** Has `count` events emitted, which wait at a follower that is busy with those before them. */
const emitted = (running: RackHandle, count: number) =>
  Promise.all(
    Array.from({ length: count }, () => running.call("ticker.ticker", "work", { ms: 0 })),
  );

/** Keeps 50 calls waiting at a ticker, each of which blocks it for 5 ms and then emits. */
function keepBusy(running: RackHandle, name = "ticker") {
  let going = true;
  const calls = { served: 0, last: 0 };
  const callers = Promise.all(
    Array.from({ length: 50 }, async () => {
      while (going) {
        const answer = await running.call(`${name}.ticker`, "work", { ms: 5, block: true });
        calls.served++;
        calls.last = answer as number;
      }
    }),
  );
  // Of a test that fails before it stops them, the rack's end does.
  callers.catch(() => undefined);
  return {
    /** How many calls have ended, and the number of the last one's event. */
    calls,
    /** Ends it, and answers the number of the last event. */
    async stop() {
      going = false;
      await callers;
      return calls.last;
    },
  };
}

describe("events when a device that emits is replaced", () => {
  // @doc docs/guides/updates.md#what-a-hot-swap-hands-over
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test.each([
    ["hot", "./devices/ticker.ts"],
    ["cold", "./devices/ticker-cold.ts"],
  ])(
    "a subscriber gets each event of both instances once, in order, across a %s swap, from the new one's activate on",
    async (_, file) => {
      const { running, rec } = await startRack({
        slots: { 1: slot(file, { name: "ticker" }), 3: slot("./devices/follower.ts") },
      });
      for (let i = 0; i < 3; i++) await running.swap("ticker");
      const runs = await heardOf(running, 4);
      expect(runs.map(({ breaks, late }) => ({ breaks, late }))).toEqual(
        Array.from({ length: 4 }, () => ({ breaks: [], late: 0 })),
      );
      // The follower started after the first instance, and before each of the others.
      expect(runs.slice(1).map((run) => run.from)).toEqual([1, 1, 1]);
      expect(runs.slice(0, 3).map((run) => run.to)).toEqual(stopped(rec));
    },
  );

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("a subscriber that is busy as the switch comes, or that thousands of events of the old instance wait for, misses none", async () => {
    const { running, rec } = await startRack({
      slots: {
        1: slot("./devices/ticker.ts", { config: { last: 3_000 } }),
        3: slot("./devices/follower.ts", { config: { each: 0.05 } }),
      },
    });
    const spinning = running.call("follower.follower", "spin", { ms: 300 });
    await Bun.sleep(50);
    await running.swap("ticker");
    await spinning;
    const [old, now] = await heardOf(running, 2);
    expect(old).toMatchObject({ to: stopped(rec)[0], breaks: [], late: 0 });
    expect(now).toMatchObject({ from: 1, breaks: [] });
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("a subscriber gets what the new instance emits from its activate on after a crash", async () => {
    const { running } = await startRack({
      slots: { 1: slot("./devices/ticker.ts"), 3: slot("./devices/follower.ts") },
    });
    await heardOf(running, 1);
    await running.call("ticker.ticker", "crash", undefined).catch(() => undefined);
    const runs = await heardOf(running, 2);
    expect(runs).toMatchObject([
      { breaks: [], late: 0 },
      { from: 1, breaks: [] },
    ]);
  });

  // @doc docs/guides/updates.md#what-a-hot-swap-hands-over
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("a subscriber gets what the old instance emits after the switch, as the calls that it took end", async () => {
    const { running, rec } = await startRack({
      slots: { 1: slot("./devices/ticker.ts"), 3: slot("./devices/follower.ts") },
    });
    await heardOf(running, 1);
    // They end some time after the switch, which soon follows `deactivate`.
    const calls = [300, 400, 500].map((ms) =>
      running.call("ticker.ticker", "work", { ms, stopped: true }),
    );
    await running.swap("ticker");
    await Promise.all(calls);
    const runs = await waitFor(async () => {
      const runs = await heardBy(running);
      return runs[0]?.late === 3 && runs;
    });
    const [n] = stopped(rec);
    expect(await Promise.all(calls)).toEqual([1, 2, 3].map((more) => (n as number) + more));
    expect(runs).toMatchObject([
      { to: (n as number) + 3, breaks: [] },
      { from: 1, breaks: [] },
    ]);
  });

  // @decision .agents/decisions/261227_041229-crash-after-hot-swap.md#what-stays
  test("a subscriber gets each event once, in order, when the new instance crashes and the next one starts beside the old one, which answers the calls that it took", async () => {
    const app = await appWith({ "devices/caller.ts": CALLER });
    const { running, rec } = await startRack(
      {
        slots: {
          1: slot("./devices/ticker.ts"),
          3: slot("./devices/follower.ts"),
          5: slot("./devices/caller.ts"),
        },
      },
      { baseDir: app.dir },
    );
    await heardOf(running, 1);
    const calls = [500, 700].map((ms) =>
      running.call("caller.caller", "work", { ms, stopped: true }),
    );
    const swapped = running.swap("ticker");
    await heardOf(running, 2);
    await running.call("ticker.ticker", "crash", undefined).catch(() => undefined);
    await heardOf(running, 3);
    await swapped;
    const runs = await waitFor(async () => {
      const runs = await heardBy(running);
      return runs[0]?.late === 2 && runs;
    });
    const [n] = stopped(rec);
    expect(await Promise.all(calls)).toEqual([1, 2].map((more) => (n as number) + more));
    expect(runs).toMatchObject([
      { to: (n as number) + 2, breaks: [] },
      { from: 1, breaks: [], late: 0 },
      { from: 1, breaks: [] },
    ]);
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("a subscriber that subscribes only after the switch gets what the old instance emits from then on, too", async () => {
    const app = await appWith({ "devices/late.ts": LATE });
    const quiet = { config: { first: 0, ticks: false } };
    const { running, rec } = await startRack(
      { slots: { 1: slot("./devices/ticker.ts", quiet), 3: slot("./devices/late.ts") } },
      { baseDir: app.dir },
    );
    const calls = [300, 400].map((ms) =>
      running.call("ticker.ticker", "work", { ms, stopped: true }),
    );
    const swapped = running.swap("ticker");
    await waitFor(() => rec.events.some((e) => e.type === "power" && e.state === "on"));
    await running.call("follower.follower", "spin", { ms: 0 });
    await Promise.all([swapped, ...calls]);
    expect(await heardOf(running, 1, 2)).toMatchObject([{ from: 1, to: 2, breaks: [] }]);
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#which-events-go-out
  test("a subscriber gets no event of an instance that is never installed, since its activate failed, and goes on hearing the old one", async () => {
    const emits = 'await ctx.emit.ticker.ticked({ by: "failed", n: 1 });';
    const app = await appWith({ "devices/ticker-fails.ts": failing("ticker", emits) });
    const { running, rec } = await startRack(
      { slots: { 1: slot("./devices/ticker.ts"), 3: slot("./devices/follower.ts") } },
      { baseDir: app.dir },
    );
    expect(await codeOf(running.swap("ticker", "./devices/ticker-fails.ts"))).toBe(
      "RACK_HOOK_FAILED",
    );
    // The old instance goes on with its activate, and counts on from where it stopped.
    const [n] = stopped(rec);
    const runs = await heardOf(running, 1, (n as number) + 10);
    expect(runs).toMatchObject([{ breaks: [], late: 0 }]);
    expect(rec.logs.filter((e) => e.message.startsWith("dropped event"))).toEqual([]);
  });

  // @doc docs/guides/updates.md#what-a-hot-swap-hands-over
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("a subscriber gets what a stream of the old instance emits after a state handover, between the events of the new one", async () => {
    const app = await appWith({ "devices/feed.ts": FEED });
    const { running } = await startRack(
      { slots: { 1: slot("./devices/feed.ts"), 3: slot("./devices/follower.ts") } },
      { baseDir: app.dir },
    );
    const bytes = await running.call("feed.feed", "open", undefined);
    const reader = (bytes as ReadableStream<Uint8Array>).getReader();
    let reads = true;
    const reading = (async () => {
      while (reads) await reader.read();
      await reader.cancel();
    })();
    await heardOf(running, 1, 3);
    // It ends once the old instance has, which goes on with the stream.
    const swapping = running.swap("feed");
    const runs = await waitFor(async () => {
      const runs = await heardBy(running);
      return (runs[0]?.late ?? 0) >= 3 && runs;
    });
    reads = false;
    await Promise.all([reading, swapping]);
    expect(runs).toMatchObject([{ breaks: [] }, { from: 1, breaks: [] }]);
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test.each([
    ["two ports", "right"],
    ["one port", "left"],
  ])(
    "two needs of a device that lead to %s of another get its events each, across swaps of both, beside a third device's",
    async (_, side) => {
      const app = await appWith({ "devices/pair.ts": PAIR, "devices/both.ts": BOTH });
      const { running } = await startRack(
        {
          slots: {
            1: slot("./devices/pair.ts"),
            3: slot("./devices/both.ts"),
            4: slot("./devices/follower.ts"),
          },
          patch: [
            ["both.one", "pair.left"],
            ["both.two", `pair.${side}`],
            ["follower.ticker", "pair.right"],
          ],
        },
        { baseDir: app.dir },
      );
      for (const name of ["pair", "both", "pair"]) await running.swap(name);
      const heard = async (follower: string, count: number) => {
        const runs = await waitFor(async () => {
          const runs = await heardBy(running, follower);
          return runs.length === count && runs.slice(-2).every(({ to }) => to >= 10) && runs;
        });
        expect(runs.flatMap(({ breaks }) => breaks)).toEqual([]);
        // The devices were there before the second instance, and the third.
        expect(runs.slice(count / 3).map(({ from }) => from)).toEqual(
          Array.from({ length: (count / 3) * 2 }, () => 1),
        );
        // Without the name of the instance.
        return runs.map(({ by }) => by.split(" ").slice(0, -1).join(" ")).sort();
      };
      expect(await heard("both", 6)).toEqual([
        ...["one left", "one left", "one left"],
        ...[`two ${side}`, `two ${side}`, `two ${side}`],
      ]);
      expect(await heard("follower", 3)).toEqual(["right", "right", "right"]);
    },
  );

  // @doc docs/guides/updates.md#what-a-hot-swap-hands-over
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test.each([
    ["hot", "./devices/follower.ts"],
    ["cold", "./devices/follower-cold.ts"],
  ])(
    "a subscriber that is replaced itself gets each event once, in order, across a %s swap",
    async (_, file) => {
      const { running, rec } = await startRack({
        slots: { 1: slot("./devices/ticker.ts"), 3: slot(file, { name: "follower" }) },
      });
      for (let i = 0; i < 3; i++) await running.swap("follower");
      const now = (await running.call("ticker.ticker", "work", { ms: 0 })) as number;
      expect(await heardOf(running, 1, now)).toMatchObject([{ breaks: [], late: 0 }]);
      expect(rec.logs.filter((e) => e.message.startsWith("dropped event"))).toEqual([]);
    },
  );

  // @doc docs/guides/updates.md#what-a-hot-swap-hands-over
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test.each([
    ["hot", "./devices/follower.ts"],
    ["cold", "./devices/follower-cold.ts"],
  ])(
    "a subscriber that %s swaps replace several times in a row, while calls wait at its provider, misses none of their events",
    async (_, file) => {
      const { running } = await startRack({
        slots: { 1: slot("./devices/ticker.ts"), 3: slot(file, { name: "follower" }) },
      });
      await heardOf(running, 1);
      const busy = keepBusy(running);
      for (let i = 0; i < 3; i++) await running.swap("follower");
      const last = await busy.stop();
      expect(await heardOf(running, 1, last)).toMatchObject([{ breaks: [], late: 0 }]);
    },
  );

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("a subscriber that the restart of its provider replaces as well misses none, while calls to the provider keep coming", async () => {
    const { running } = await startRack({
      slots: { 1: slot("./devices/ticker.ts"), 3: slot("./devices/follower.ts") },
    });
    await heardOf(running, 1);
    const busy = keepBusy(running);
    const results = await running.restart("ticker");
    expect(results.map(({ device, mode }) => `${device} ${mode}`)).toEqual([
      "ticker restart",
      "follower hot",
    ]);
    const last = await busy.stop();
    expect(await heardOf(running, 2, last)).toMatchObject([
      { breaks: [], late: 0 },
      { from: 1, breaks: [] },
    ]);
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test.each([
    ["hot", "./devices/follower.ts"],
    ["cold", "./devices/follower-cold.ts"],
  ])(
    "a slow subscriber that a %s swap replaces takes first what its provider had sent before a crash",
    async (_, file) => {
      const app = await appWith({ "devices/goes-down.ts": GOES_DOWN });
      const { running } = await startRack(
        {
          slots: {
            1: slot("./devices/goes-down.ts", { name: "ticker", config: { first: 500 } }),
            3: slot(file, { name: "follower", config: { each: 1 } }),
          },
        },
        { baseDir: app.dir },
      );
      await running.swap("ticker");
      await Bun.write(`${app.dir}/devices/down`, "");
      await running.call("ticker.ticker", "crash", undefined).catch(() => undefined);
      // No next instance of the ticker has a link then, behind whose marker the events would come.
      await waitFor(() => running.status().some(({ state }) => state === "faulted"));
      await running.swap("follower");
      expect(await heardOf(running, 2, 500)).toMatchObject([
        { breaks: [], late: 0 },
        { from: 1, breaks: [], late: 0 },
      ]);
    },
  );

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test.each([
    ["is unplugged", (running: RackHandle) => running.unplug("follower")],
    ["stops with the rack", (running: RackHandle) => running.stop()],
  ])(
    "a slow subscriber that %s takes first what has come by then",
    async (_, end) => {
      const { running, rec } = await startRack({
        slots: {
          1: slot("./devices/ticker.ts", { config: { first: 9_000 } }),
          3: slot("./devices/follower.ts", { config: { each: 0.05 } }),
        },
      });
      await running.swap("ticker");
      // The event of this call follows the others, and all have reached the follower's port once
      // the ticker answers the rack, which it does behind them.
      const sent = await running.call("ticker.ticker", "work", { ms: 0 });
      await running.metrics();
      await end(running);
      const ended = rec.logs.find(({ message }) => message === "follower powered off")?.data;
      expect((ended as { last: number } | undefined)?.last).toBeGreaterThanOrEqual(sent as number);
      // The ticker goes on meanwhile, and nobody waits for what comes then.
      expect(rec.logs.filter(({ message }) => message.startsWith("dropped"))).toEqual([]);
    },
    15_000,
  );

  // @doc docs/guides/updates.md#what-a-hot-swap-hands-over
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-still-misses
  test("a subscriber misses what it hasn't taken within drainTimeout as it's unplugged, while a swap that hands its state over fails then, and it misses nothing", async () => {
    const { running, rec } = await startRack(
      {
        slots: {
          1: slot("./devices/ticker.ts", { config: { first: 500, ticks: false } }),
          3: slot("./devices/follower.ts", { config: { each: 1, off: 50 } }),
        },
      },
      { drainTimeout: 100 },
    );
    await running.swap("ticker");
    expect(await errorOf(running.swap("follower"))).toMatchObject({
      code: "RACK_SWAP_REJECTED",
      message:
        "follower: in-flight calls and waiting events did not finish within 100 ms of the state handover",
    });
    expect(await heardOf(running, 1, 500)).toMatchObject([{ from: 1, breaks: [], late: 0 }]);
    await swapTicker(running);
    await running.unplug("follower");
    const ended = rec.logs.find(({ message }) => message === "follower powered off")?.data;
    const { last } = ended as { last: number };
    expect(last).toBeLessThan(500);
    const events = 500 - last;
    const message = `dropped ${events} events not taken within drainTimeout`;
    const entry = rec.logs.find((entry) => entry.message.startsWith("dropped"));
    expect(entry).toMatchObject({ level: "warn", device: "follower", message, data: { events } });
  });

  // @doc docs/guides/updates.md#what-a-hot-swap-hands-over
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#which-events-go-out
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#alternatives
  test.each([
    ["is replaced by a hot swap, and waits in powerOff", "swap", "powerOff"],
    ["restarts, and waits in powerOff", "restart", "powerOff"],
    ["is unplugged, and waits in powerOff", "unplug", "powerOff"],
    ["hands its state over in a hot swap, and waits in snapshot", "swap", "snapshot"],
  ] as const)(
    "a device that %s for its async handlers ends each that had begun, and the one above it hears what they emit",
    async (_, way, hook) => {
      const app = await appWith({ "devices/waiter.ts": waiter(hook), "devices/every.ts": EVERY });
      const { running, rec } = await startRack(
        {
          slots: {
            1: slot("./devices/ticker.ts", { config: { first: 50, ticks: false } }),
            2: slot("./devices/waiter.ts"),
            3: slot("./devices/every.ts", { name: "follower" }),
          },
        },
        { baseDir: app.dir },
      );
      await swapTicker(running);
      await running[way]("waiter");
      const ended = rec.logs.find(({ message }) => message === "waiter powered off")?.data;
      expect(ended).toEqual({ began: 50, ended: 50 });
      const passed = await waitFor(async () =>
        (await heardBy(running)).find(({ by, to }) => by.startsWith("passed") && to === 50),
      );
      expect(passed).toMatchObject({ from: 1, breaks: [] });
      expect(rec.logs.filter(({ message }) => message.startsWith("dropped"))).toEqual([]);
    },
  );

  // @doc docs/guides/devices.md#hooks
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test.each([
    ["is replaced by a hot swap", (running: RackHandle) => running.swap("collector")],
    ["restarts", (running: RackHandle) => running.restart("collector")],
    ["is unplugged", (running: RackHandle) => running.unplug("collector")],
    ["stops with the rack", (running: RackHandle) => running.stop()],
  ])(
    "a device that collects events, writes them from a timer, and writes the rest in powerOff, loses none as it %s",
    async (_, end) => {
      const app = await appWith({ "devices/collector.ts": collector() });
      const { running, rec } = await startRack(
        {
          slots: {
            1: slot("./devices/ticker.ts", { config: { first: 300, ticks: false } }),
            3: slot("./devices/collector.ts"),
          },
        },
        { baseDir: app.dir },
      );
      await swapTicker(running);
      await end(running);
      expect(written(rec)).toBe(300);
    },
  );

  // Events still come to its handler while powerOff waits.
  // @doc docs/guides/devices.md#hooks
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test.each([
    ["once drainTimeout has run out", { first: 1_000, ticks: false }, 100, "unplug"],
    ["as it's unplugged above a device that goes on emitting", {}, 10_000, "unplug"],
    ["as it stops with the rack", {}, 10_000, "stop"],
  ] as const)(
    "a device that writes the rest of a batch as the last step of powerOff loses none that it takes meanwhile, %s",
    async (_, config, drainTimeout, end) => {
      const waits = 'ctx.log.info("powering off", { taken });\n    await Bun.sleep(50);';
      const app = await appWith({ "devices/collector.ts": collector(waits) });
      const { running, rec } = await startRack(
        {
          slots: {
            1: slot("./devices/ticker.ts", { config }),
            3: slot("./devices/collector.ts"),
          },
        },
        { baseDir: app.dir, drainTimeout },
      );
      await swapTicker(running);
      await (end === "stop" ? running.stop() : running.unplug("collector"));
      const taken = (message: string) => {
        const entry = rec.logs.find((entry) => entry.message === message);
        return (entry?.data as { taken: number } | undefined)?.taken ?? -1;
      };
      expect(taken("collector powered off")).toBeGreaterThan(taken("powering off"));
      if ("first" in config) expect(taken("collector powered off")).toBeLessThan(config.first);
      expect(written(rec)).toBe(taken("collector powered off"));
    },
  );

  // @doc docs/guides/updates.md#what-a-hot-swap-hands-over
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test.each([
    ["hot", TALLY],
    ["cold", TALLY.replace("needs:", 'swap: "cold",\n  needs:')],
  ])(
    "a device that hands its state over in a %s swap, and waits in snapshot for its async handlers, hands over what they did",
    async (_, tally) => {
      const app = await appWith({ "devices/tally.ts": tally });
      const { running } = await startRack(
        {
          slots: {
            1: slot("./devices/ticker.ts", { config: { first: 50, ticks: false } }),
            3: slot("./devices/tally.ts"),
          },
        },
        { baseDir: app.dir },
      );
      await running.swap("ticker");
      await running.swap("tally");
      expect(await running.call("tally.tally", "counted", undefined)).toBe(50);
    },
  );

  // The follower's need is an every need here, so that the ticker can be unplugged, too. The file
  // keeps the ticker in its powerOff until the call has failed.
  // @doc docs/guides/updates.md#what-a-hot-swap-hands-over
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#which-events-go-out
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#the-protocol
  test.each([
    ["is replaced by a hot swap", "", (running: RackHandle) => running.swap("ticker")],
    [
      "is replaced by a cold swap",
      'swap: "cold",',
      (running: RackHandle) => running.swap("ticker"),
    ],
    ["restarts", "", (running: RackHandle) => running.restart("ticker")],
    ["is unplugged", "", (running: RackHandle) => running.unplug("ticker")],
  ])(
    "a device that %s fails a call that outlasts drainTimeout then, and is still heard in its powerOff",
    async (_, more, end) => {
      const app = await appWith({
        "devices/parting.ts": parting(more),
        "devices/every.ts": EVERY,
        wait: "",
      });
      const quiet = { config: { first: 0, ticks: false } };
      const { running, rec } = await startRack(
        {
          slots: {
            1: slot("./devices/parting.ts", { name: "ticker", ...quiet }),
            3: slot("./devices/every.ts", { name: "follower" }),
          },
        },
        { baseDir: app.dir, drainTimeout: 100 },
      );
      const call = codeOf(running.call("ticker.ticker", "work", { ms: 60_000 }));
      const ending = end(running);
      expect(await call).toBe("RACK_LINK_DOWN");
      expect(await speakers(running)).toEqual([]);
      await rm(join(app.dir, "wait"));
      await ending;
      expect(await heardOf(running, 1, 3)).toMatchObject([{ from: 1, to: 3, breaks: [], late: 0 }]);
      expect(rec.logs.filter((e) => e.message.startsWith("dropped event"))).toEqual([]);
    },
  );

  // The file keeps the device in its powerOff until the call has failed.
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#the-protocol
  test("a device's call that the ticker hasn't answered within drainTimeout fails then, while the ticker still runs its powerOff", async () => {
    const app = await appWith({
      "devices/parting.ts": parting(),
      "devices/asker.ts": ASKER,
      wait: "",
    });
    const quiet = { config: { first: 0, ticks: false } };
    const { running } = await startRack(
      {
        slots: {
          1: slot("./devices/parting.ts", { name: "ticker", ...quiet }),
          3: slot("./devices/asker.ts"),
        },
      },
      { baseDir: app.dir, drainTimeout: 100 },
    );
    const { asked } = await asking(running);
    const swapped = running.swap("ticker");
    expect(await asked).toEqual({ code: "RACK_LINK_DOWN", heard: 0 });
    await rm(join(app.dir, "wait"));
    await swapped;
    await waitFor(async () => (await running.call("asker.asker", "heard", undefined)) === 3);
  });

  // Both instances run then, so only the file says which of the two is heard first.
  // @doc docs/guides/updates.md#what-a-hot-swap-hands-over
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#which-events-go-out
  test("a device is heard in its powerOff in a hot swap, also after its next instance", async () => {
    const app = await appWith({ "devices/parting.ts": parting(), wait: "" });
    const { running, rec } = await startRack(
      {
        slots: {
          1: slot("./devices/parting.ts", { name: "ticker", config: { ticks: false } }),
          3: slot("./devices/follower.ts"),
        },
      },
      { baseDir: app.dir },
    );
    const swapped = running.swap("ticker");
    await waitFor(async () => (await speakers(running)).includes("ticker"));
    await rm(join(app.dir, "wait"));
    await swapped;
    await waitFor(async () => (await speakers(running)).length === 2);
    expect((await speakers(running)).join(", ")).toBe("ticker, farewell");
    expect(rec.logs.filter((e) => e.message.startsWith("dropped event"))).toEqual([]);
  });

  // The next instance speaks for a device that has handed its state over.
  // @doc docs/guides/updates.md#what-a-hot-swap-hands-over
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#which-events-go-out
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-operators-see
  test.each([
    ["hands its state over isn't heard in its powerOff in a hot swap", HANDOVER, "ticker", 3],
    [
      "hands its state over is heard in its snapshot in a hot swap, before its next instance",
      HANDOVER.replace("null", 'ctx.emit.ticker.ticked({ by: "farewell", n: 1 })'),
      "farewell, ticker",
      3,
    ],
    [
      "hands its state over is heard in its powerOff in a cold swap, before its next instance",
      `swap: "cold",\n  ${HANDOVER}`,
      "farewell, ticker",
      0,
    ],
  ])("a device that %s", async (_, more, expected, drops) => {
    const app = await appWith({ "devices/parting.ts": parting(more) });
    const { running, rec } = await startRack(
      {
        slots: {
          1: slot("./devices/parting.ts", { name: "ticker", config: { ticks: false } }),
          3: slot("./devices/follower.ts"),
        },
      },
      { baseDir: app.dir },
    );
    await running.swap("ticker");
    await waitFor(async () => (await speakers(running)).includes("ticker"));
    // What the ticker sent has come once the rack has its counters.
    await running.metrics();
    expect((await speakers(running)).join(", ")).toBe(expected);
    const dropped = rec.logs.filter((e) => e.message.startsWith("dropped event"));
    expect(dropped.map(({ level, device, message }) => `${level} ${device}: ${message}`)).toEqual(
      Array.from(
        { length: drops },
        () => "warn ticker: dropped event ticker.ticked from an instance that is not installed",
      ),
    );
  });

  // The old instance is heard as it activates again, too.
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#which-events-go-out
  test.each([
    [
      "it restarts",
      (running: RackHandle) => running.restart("ticker"),
      ["ticker, farewell, ticker"],
    ],
    [
      "a version that takes no state over replaces it in a hot swap",
      (running: RackHandle) => running.swap("ticker", "./devices/parting-plain.ts"),
      EITHER,
    ],
  ])(
    "a device whose hot swap fails once it has handed its state over is heard in its powerOff as %s",
    async (_, end, orders) => {
      const app = await appWith({
        "devices/parting.ts": parting(HANDOVER),
        "devices/parting-fails.ts": failing("parting"),
        "devices/parting-plain.ts": parting(),
      });
      const { running, rec } = await startRack(
        {
          slots: {
            1: slot("./devices/parting.ts", { name: "ticker", config: { ticks: false } }),
            3: slot("./devices/follower.ts"),
          },
        },
        { baseDir: app.dir },
      );
      expect(await codeOf(running.swap("ticker", "./devices/parting-fails.ts"))).toBe(
        "RACK_HOOK_FAILED",
      );
      await end(running);
      await waitFor(async () => (await speakers(running)).length === 3);
      expect(orders).toContain((await speakers(running)).join(", "));
      expect(rec.logs.filter((e) => e.message.startsWith("dropped event"))).toEqual([]);
    },
  );

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#which-events-go-out
  test("a device whose snapshot ended too late for a hot swap is heard in its powerOff as a version that takes no state over replaces it", async () => {
    const app = await appWith({
      "devices/parting.ts": parting(`async snapshot(ctx) {
    while (!require("node:fs").existsSync(ctx.baseDir + "/free")) await Bun.sleep(5);
    ctx.log.info("the snapshot ends");
    return null;
  },
  restore() {},`),
      "devices/parting-plain.ts": parting(),
    });
    const { running, rec } = await startRack(
      {
        slots: {
          1: slot("./devices/parting.ts", { name: "ticker", config: { ticks: false } }),
          3: slot("./devices/follower.ts"),
        },
      },
      { baseDir: app.dir, hookTimeout: 500 },
    );
    expect(await codeOf(running.swap("ticker"))).toBe("RACK_HOOK_FAILED");
    await app.write("free", "");
    await waitFor(() => rec.logs.some(({ message }) => message === "the snapshot ends"));
    await running.swap("ticker", "./devices/parting-plain.ts");
    await waitFor(async () => (await speakers(running)).length === 3);
    expect(EITHER).toContain((await speakers(running)).join(", "));
    expect(rec.logs.filter((e) => e.message.startsWith("dropped event"))).toEqual([]);
  });

  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-operators-see
  test.each(["deactivate", "powerOff"])(
    "the log has the failure of a %s that never ends, and no count of the events that the device hasn't taken",
    async (hook) => {
      const app = await appWith({ "devices/hanging.ts": hanging(hook) });
      const { running, rec } = await startRack(
        {
          slots: {
            1: slot("./devices/ticker.ts", { config: { first: 1_000, ticks: false } }),
            3: slot("./devices/hanging.ts"),
          },
        },
        { baseDir: app.dir, drainTimeout: 100, hookTimeout: 300 },
      );
      await running.swap("ticker");
      await running.unplug("hanging");
      const said = rec.logs.filter(({ level }) => level === "warn" || level === "error");
      expect(said.map(({ message }) => message)).toEqual([`hanging: ${hook} failed`]);
    },
  );

  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-operators-see
  test.each([
    ["", 0],
    [", while it serves a call from outside the rack for longer,", 5_000],
  ])(
    "the events that a device hasn't taken within drainTimeout%s don't count those that it no longer wants",
    async (_, ms) => {
      const app = await appWith({ "devices/leaver.ts": LEAVER });
      const ticker = (first: number) => ({ config: { first, ticks: false } });
      const { running, rec } = await startRack(
        {
          slots: {
            1: slot("./devices/ticker.ts", { name: "one", ...ticker(1_000) }),
            2: slot("./devices/ticker.ts", { name: "two", ...ticker(300) }),
            3: slot("./devices/leaver.ts"),
          },
          patch: [
            ["leaver.kept", "one.ticker"],
            ["leaver.left", "two.ticker"],
          ],
        },
        { baseDir: app.dir, drainTimeout: 100 },
      );
      const held = running.call("leaver.leaver", "hold", ms).catch(({ code }) => code);
      await swapTicker(running, "one");
      await swapTicker(running, "two");
      await running.unplug("leaver");
      expect(await held).toBe(ms > 0 ? "RACK_LINK_DOWN" : undefined);
      const ended = rec.logs.find(({ message }) => message === "leaver powered off")?.data;
      const { taken } = ended as { taken: number };
      expect(taken).toBeLessThan(1_000);
      const dropped = rec.logs.filter(({ message }) => message.startsWith("dropped"));
      expect(dropped.map(({ data }) => data)).toEqual([{ events: 1_000 - taken }]);
    },
  );

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("a device takes no event any more once it has powered off", async () => {
    const app = await appWith({ "devices/leaver.ts": LEAVER });
    const { running } = await startRack(
      {
        slots: {
          1: slot("./devices/ticker.ts", { config: { first: 1_000, ticks: false } }),
          3: slot("./devices/leaver.ts"),
        },
      },
      { baseDir: app.dir, drainTimeout: 100 },
    );
    // The rack hears of it late, and ends the device's thread later still.
    running.subscribe((event) => {
      if (event.type === "log" && event.message === "leaver powered off") Bun.sleepSync(100);
    });
    await swapTicker(running);
    await running.unplug("leaver");
    expect(await Bun.file(`${app.dir}/late`).exists()).toBe(false);
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#the-protocol
  test("a subscriber that takes its handler off, and puts it on again, while its provider is busy hears on", async () => {
    const app = await appWith({ "devices/turner.ts": TURNER });
    const { running } = await startRack(
      {
        slots: {
          1: slot("./devices/ticker.ts", { config: { ticks: false } }),
          3: slot("./devices/turner.ts"),
        },
      },
      { baseDir: app.dir },
    );
    const heard = async () => (await running.call("turner.turner", "heard", undefined)) as number;
    const busy = keepBusy(running);
    await waitFor(() => busy.calls.served > 0);
    await running.call("turner.turner", "turn", undefined);
    await busy.stop();
    // All that the ticker has sent has come once each device has answered the rack.
    await running.metrics();
    const before = await heard();
    await emitted(running, 1);
    await waitFor(async () => (await heard()) === before + 1);
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#the-protocol
  test("a subscriber that was replaced hears its provider again before the calls that wait at that one are served", async () => {
    const { running } = await startRack({
      slots: { 1: slot("./devices/ticker.ts"), 3: slot("./devices/follower.ts") },
    });
    await heardOf(running, 1);
    const busy = keepBusy(running);
    await waitFor(() => busy.calls.served > 0);
    await running.swap("follower");
    const { served, last } = busy.calls;
    await heardOf(running, 1, last);
    // If its subscriptions waited their turn, 49 calls would be served before them.
    expect(busy.calls.served - served).toBeLessThan(25);
    await busy.stop();
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("a call to a subscriber keeps its place among the events that wait there as their provider is replaced", async () => {
    const { running } = await startRack({
      slots: {
        1: slot("./devices/ticker.ts"),
        3: slot("./devices/follower.ts", { config: { each: 0.5 } }),
      },
    });
    await emitted(running, 500);
    const heard = running.call("follower.follower", "heard", undefined);
    await emitted(running, 3_000);
    await running.swap("ticker");
    expect((await heard) as Tick[]).toBeArray();
    expect(((await heard) as Tick[]).length).toBeLessThan(2_000);
  });

  // @doc docs/guides/updates.md#what-a-hot-swap-hands-over
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("a call that a provider hasn't answered fails as it ends, ahead of the events that wait, which still come", async () => {
    const app = await appWith({ "devices/asker.ts": ASKER });
    const { running } = await startRack(
      { slots: { 1: slot("./devices/ticker.ts"), 3: slot("./devices/asker.ts") } },
      { baseDir: app.dir },
    );
    const { asked } = await asking(running);
    await emitted(running, 1_000);
    await running.call("ticker.ticker", "crash", undefined).catch(() => undefined);
    const { code, heard } = await asked;
    expect(code).toBe("RACK_DEVICE_FAULT");
    expect(heard).toBeLessThan(500);
    await waitFor(async () => {
      const heard = (await running.call("asker.asker", "heard", undefined)) as number;
      return heard >= 1_000;
    });
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test.each([
    ["hot", "follower"],
    ["cold", "follower-cold"],
  ])(
    "a subscriber whose %s swap fails gets each event once, in order, with its old firmware",
    async (_, file) => {
      const app = await appWith({ "devices/follower-fails.ts": failing(file) });
      const { running, rec } = await startRack(
        {
          slots: {
            1: slot("./devices/ticker.ts"),
            3: slot(`./devices/${file}.ts`, { name: "follower" }),
          },
        },
        { baseDir: app.dir },
      );
      await heardOf(running, 1);
      expect(await codeOf(running.swap("follower", "./devices/follower-fails.ts"))).toBe(
        "RACK_HOOK_FAILED",
      );
      const now = (await running.call("ticker.ticker", "work", { ms: 0 })) as number;
      expect(await heardOf(running, 1, now)).toMatchObject([{ breaks: [], late: 0 }]);
      expect(rec.logs.filter((e) => e.message.startsWith("dropped event"))).toEqual([]);
    },
  );

  // The provider learns of the switch before it has read as far as the subscription.
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#the-protocol
  test("a subscriber's new version that subscribes behind thousands of calls to its busy provider misses nothing that waited for it", async () => {
    const app = await appWith({ "devices/behind.ts": BEHIND });
    const { running } = await startRack(
      { slots: { 1: slot("./devices/ticker.ts"), 3: slot("./devices/follower.ts") } },
      { baseDir: app.dir },
    );
    await heardOf(running, 1);
    await running.swap("follower", "./devices/behind.ts");
    const now = (await running.call("ticker.ticker", "work", { ms: 0 })) as number;
    expect(await heardOf(running, 1, now)).toMatchObject([{ breaks: [], late: 0 }]);
  });

  // The old instance is there until the new one is, and hears nothing of the provider's next one.
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("a subscriber whose provider crashes while it is replaced hears the provider's next instance from its activate on", async () => {
    const app = await appWith({ "devices/crashes.ts": CRASHES });
    const { running } = await startRack(
      { slots: { 1: slot("./devices/ticker.ts"), 3: slot("./devices/follower.ts") } },
      { baseDir: app.dir },
    );
    await heardOf(running, 1);
    await running.swap("follower", "./devices/crashes.ts");
    expect(await heardOf(running, 2)).toMatchObject([
      { breaks: [], late: 0 },
      { from: 1, breaks: [] },
    ]);
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("a subscriber's new version whose need has another name gets what waited for the earlier one", async () => {
    const app = await appWith({ "devices/renamed.ts": RENAMED });
    const { running } = await startRack(
      {
        slots: {
          1: slot("./devices/ticker.ts"),
          3: slot("./devices/follower-cold.ts", { name: "follower" }),
        },
      },
      { baseDir: app.dir },
    );
    await heardOf(running, 1);
    await running.swap("follower", "./devices/renamed.ts");
    const now = (await running.call("ticker.ticker", "work", { ms: 0 })) as number;
    expect(await heardOf(running, 1, now)).toMatchObject([{ breaks: [], late: 0 }]);
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-still-misses
  test("a device that a reload plugs in hears a new one below it from then on, and one that was there from its activate on", async () => {
    const app = await appWith({ "devices/every.ts": EVERY });
    const host = slot("./devices/every.ts", { name: "host" });
    const { running } = await startRack({ slots: { 5: host } }, { baseDir: app.dir });
    const added = { 1: slot("./devices/ticker.ts"), 3: slot("./devices/follower.ts") };
    await running.reload(rack("test", { slots: { ...added, 5: host } }));
    const [plugged] = await heardOf(running, 1);
    expect(plugged?.from).toBeGreaterThan(1);
    const heard = await waitFor(async () => {
      const runs = await heardBy(running, "host");
      return runs.length > 0 && runs;
    });
    expect(heard).toMatchObject([{ from: 1, breaks: [] }]);
  });

  // @doc docs/guides/updates.md#what-a-hot-swap-hands-over
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test.each([
    ["a need", "Ticker"],
    ["an every need", "every(Ticker)"],
  ])(
    "a subscriber that is replaced as one group with the provider of %s hears each instance from its activate on, also as the group fails and goes back",
    async (_, need) => {
      const app = await appWith({
        "side.ts": SIDE,
        "devices/sided.ts": SIDED,
        "devices/tied.ts": tied(need),
      });
      const { running } = await startRack(
        { slots: { 1: slot("./devices/sided.ts"), 3: slot("./devices/tied.ts") } },
        { baseDir: app.dir },
      );
      await heardOf(running, 1);
      const reload = async () =>
        (await running.reload())
          .map(({ device, mode, error }) => `${device} ${mode} ${error?.code ?? "ok"}`)
          .sort();
      await app.write("side.ts", SIDE.replace("test.side/v1", "test.side/v2"));
      const fails = 'activate() {\n    throw new Error("no");\n  },';
      await app.write("devices/tied.ts", tied(need, `\n  ${fails}`));
      expect(await reload()).toEqual([
        "follower cold RACK_HOOK_FAILED",
        "ticker cold RACK_HOOK_FAILED",
      ]);
      await heardOf(running, 2);
      await app.write("devices/tied.ts", tied(need));
      expect(await reload()).toEqual(["follower cold ok", "ticker cold ok"]);
      expect(await heardOf(running, 3)).toMatchObject([
        { breaks: [], late: 0 },
        { from: 1, breaks: [], late: 0 },
        { from: 1, breaks: [] },
      ]);
    },
  );

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("a subscriber that is replaced as one group with a device that takes a while to start misses none of its provider, which stays", async () => {
    const app = await appWith({
      "side.ts": SIDE,
      "devices/slow.ts": SLOW,
      "devices/tied.ts": tied("Ticker"),
    });
    const { running } = await startRack(
      {
        slots: {
          1: slot("./devices/ticker.ts"),
          2: slot("./devices/slow.ts"),
          3: slot("./devices/tied.ts"),
        },
      },
      { baseDir: app.dir },
    );
    await heardOf(running, 1);
    await app.write("side.ts", SIDE.replace("test.side/v1", "test.side/v2"));
    const results = await running.reload();
    expect(results.map(({ device, mode }) => `${device} ${mode}`).sort()).toEqual([
      "follower cold",
      "slow cold",
    ]);
    const now = (await running.call("ticker.ticker", "work", { ms: 0 })) as number;
    expect(await heardOf(running, 1, now)).toMatchObject([{ breaks: [], late: 0 }]);
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#bounds
  test("a version with a new need that fails to start has its provider keep nothing for it, and the next one hears only what comes from then on", async () => {
    const app = await appWith({
      "devices/idle.ts": IDLE,
      "devices/fails.ts": failing("follower-cold"),
    });
    const { running } = await startRack(
      {
        slots: {
          1: slot("./devices/ticker.ts"),
          3: slot("./devices/idle.ts", { name: "follower" }),
        },
      },
      { baseDir: app.dir, queueLimit: 20 },
    );
    expect(await codeOf(running.swap("follower", "./devices/fails.ts"))).toBe("RACK_HOOK_FAILED");
    const dropped = await droppedBy(running);
    // It emits five times as many from now on as may wait for a device.
    const before = (await running.call("ticker.ticker", "work", { ms: 200 })) as number;
    expect(await droppedBy(running)).toEqual(dropped);
    await running.swap("follower", "./devices/follower-cold.ts");
    const [run] = await heardOf(running, 1, before + 10);
    expect(run?.from).toBeGreaterThan(before);
  });

  // @doc docs/reference/reports.md#metrics
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#bounds
  test("a rack's start counts no event as dropped, however many a device emits before those above it start", async () => {
    const { running } = await startRack(
      {
        slots: {
          1: slot("./devices/ticker.ts", { config: { first: 3_000 } }),
          3: slot("./devices/follower.ts"),
        },
      },
      { queueLimit: 1_000 },
    );
    const [run] = await heardOf(running, 1, 3_010);
    expect(run?.breaks).toEqual([]);
    expect(await droppedBy(running)).toEqual([0]);
  });

  // What an instance keeps of its events for the links to come is a copy of each.
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#bounds
  test("a device keeps no event for later links once the rack has plugged it in, or swapped it", async () => {
    const app = await appWith({
      "copied.ts": COPIED,
      "devices/copying.ts": COPYING,
      "devices/hearing.ts": HEARING,
    });
    const { running } = await startRack(
      { slots: { 5: slot("./devices/hearing.ts") } },
      { baseDir: app.dir },
    );
    const copies = () => running.call("copying.copied", "emit", undefined);
    await running.plug(1, slot("./devices/copying.ts"));
    expect(await copies()).toBe(1);
    await running.swap("copying");
    expect(await copies()).toBe(1);
  });

  /** A follower wired to `ticker`, `one` or `two`, of which `one` has this file. */
  const wired = (ticker: string, file = "./devices/ticker.ts"): RackSpec => ({
    slots: {
      1: slot(file, { name: "one" }),
      2: slot("./devices/ticker.ts", { name: "two" }),
      3: slot("./devices/follower.ts"),
    },
    patch: [["follower.ticker", `${ticker}.ticker`]],
  });

  // @doc docs/guides/updates.md#what-a-hot-swap-hands-over
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("a need that turns to another provider gets what waits of the earlier one, and nothing that it emits once it knows", async () => {
    const { running } = await startRack(wired("one"));
    await heardOf(running, 1);
    const spinning = running.call("follower.follower", "spin", { ms: 300 });
    await Bun.sleep(100);
    // The follower takes no event from before this one until after the turn.
    const waiting = (await running.call("one.ticker", "work", { ms: 0 })) as number;
    await running.reload(rack("test", wired("two")));
    await spinning;
    const [one, two] = await heardOf(running, 2, waiting + 100);
    expect(one?.breaks).toEqual([]);
    expect(one?.to).toBeGreaterThanOrEqual(waiting);
    expect(two?.breaks).toEqual([]);
    const later = (await running.call("one.ticker", "work", { ms: 0 })) as number;
    const [now] = await heardOf(running, 2, (two?.to ?? 0) + 50);
    expect(now?.to).toBeLessThan(later);
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("a need that has turned to another provider doesn't hear the earlier one again as a swap of its device fails", async () => {
    const app = await appWith({ "devices/follower-fails.ts": failing("follower") });
    const { running } = await startRack(wired("one"), { baseDir: app.dir });
    await heardOf(running, 1);
    await running.reload(rack("test", wired("two")));
    // By its answer, the earlier provider has taken word of the turn.
    await running.call("one.ticker", "work", { ms: 0 });
    const [one] = await heardOf(running, 2);
    expect(await codeOf(running.swap("follower", "./devices/follower-fails.ts"))).toBe(
      "RACK_HOOK_FAILED",
    );
    const now = (await running.call("two.ticker", "work", { ms: 50 })) as number;
    expect(await heardOf(running, 2, now)).toMatchObject([
      { to: one?.to, breaks: [] },
      { breaks: [], late: 0 },
    ]);
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("a need that turns away from a busy provider, right after its device was replaced, has heard what that one emitted until then, and hears no more once it can know", async () => {
    const { running } = await startRack(wired("one"));
    await heardOf(running, 1);
    const busy = keepBusy(running, "one");
    await waitFor(() => busy.calls.served > 0);
    await running.swap("follower");
    await waitFor(() => busy.calls.served > 10);
    const { last } = busy.calls;
    await running.reload(rack("test", wired("two")));
    const turned = busy.calls.last;
    await busy.stop();
    const [one, two] = await heardOf(running, 2);
    expect(one?.breaks).toEqual([]);
    expect(one?.to).toBeGreaterThanOrEqual(last);
    // If the word of the turn waited behind the calls, it would emit for 49 of them before.
    expect(one?.to).toBeLessThan(turned + 25);
    expect(two?.breaks).toEqual([]);
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  test("a need that turns to another port of the same device hears that one, and no longer the earlier one", async () => {
    const app = await appWith({ "devices/pair.ts": PAIR });
    const wired = (side: string): RackSpec => ({
      slots: { 1: slot("./devices/pair.ts"), 3: slot("./devices/follower.ts") },
      patch: [["follower.ticker", `pair.${side}`]],
    });
    const { running } = await startRack(wired("left"), { baseDir: app.dir });
    await heardOf(running, 1);
    await running.reload(rack("test", wired("right")));
    // Each event of the one has one of the other with the same number.
    const runs = await waitFor(async () => {
      const [left, right] = await heardBy(running);
      return left && right && right.to > left.to + 50 && [left, right];
    });
    expect(runs.map(({ by, breaks }) => `${by.split(" ")[0]} ${breaks}`)).toEqual([
      "left ",
      "right ",
    ]);
  });

  // @doc docs/reference/reports.md#metrics
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#bounds
  test("nothing waits for a need that turned away, or for a device that was unplugged, and nothing counts as dropped for them", async () => {
    // While it's replaced, more events come than may wait for a device.
    const slow = `import { device } from "racku";
import follower from "./follower-cold.ts";

export default device({ ...follower, activate: () => Bun.sleep(200) });
`;
    const app = await appWith({ "devices/follower-slow.ts": slow });
    const { running } = await startRack(wired("one"), { baseDir: app.dir, queueLimit: 20 });
    await heardOf(running, 1);
    await running.reload(rack("test", wired("two")));
    const [before] = await droppedBy(running);
    await running.swap("follower", "./devices/follower-slow.ts");
    await running.call("one.ticker", "work", { ms: 100 });
    expect((await droppedBy(running))[0]).toBe(before);
    await running.unplug("follower");
    const unplugged = await droppedBy(running);
    await running.call("one.ticker", "work", { ms: 100 });
    expect(await droppedBy(running)).toEqual(unplugged);
  });

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#the-protocol
  test("a provider sends an event once to a need that has turned away from it and back", async () => {
    const app = await appWith({ "devices/counted.ts": COUNTED });
    const counted = (ticker: string) => wired(ticker, "./devices/counted.ts");
    const { running } = await startRack(counted("one"), { baseDir: app.dir });
    for (const ticker of ["two", "one", "two", "one"]) {
      await running.reload(rack("test", counted(ticker)));
    }
    const now = (await running.call("one.ticker", "work", { ms: 0 })) as number;
    await waitFor(async () => {
      const runs = await heardBy(running);
      return runs.some(({ to }) => to >= now) && runs;
    });
    expect(await running.call("one.sent", "most", undefined)).toBe(1);
  });
});
