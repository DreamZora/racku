/**
 * Tests for bounded backlogs: the calls a need has unfinished, the calls from outside the rack to
 * a device, and the events that wait for a subscriber all stop at `queueLimit`; and providers
 * skip calls whose deadline has passed.
 *
 * @decision .agents/decisions/261117_063228-bounded-backlogs.md#bounded-calls
 * @decision .agents/decisions/261117_063228-bounded-backlogs.md#bounded-events
 * @decision .agents/decisions/261117_063228-bounded-backlogs.md#stale-calls
 * @decision .agents/decisions/261117_185225-outside-call-metrics.md#decision
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type RackHandle, slot } from "racku";
import { httpPanel } from "racku/std";
import { errorOf, type TempApp, tempApp, useRacks, waitFor } from "./fixtures/app.ts";

const startRack = useRacks();

const apps: TempApp[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.remove()));
});

const CONNECTORS = `import { connector, event, rpc } from "racku";
import * as v from "valibot";

export const Slow = connector("demo.slow/v1", {
  wait: rpc(v.number(), v.number()),
  block: rpc(v.number(), v.number()),
  work: rpc(v.undefined(), v.number()),
  runs: rpc(v.undefined(), v.number()),
  burst: rpc(v.number(), v.number()),
  tick: event(v.number()),
});
export const Fan = connector("demo.fan/v1", {
  fanout: rpc(v.object({ n: v.number(), ms: v.number() }), v.array(v.string())),
  retry: rpc(v.object({ n: v.number(), how: v.string() }), v.array(v.string())),
  block: rpc(v.number(), v.number()),
  received: rpc(v.undefined(), v.number()),
});
export const Churn = connector("demo.churn/v1", {
  churn: rpc(v.number(), v.array(v.array(v.string()))),
  received: rpc(v.undefined(), v.number()),
});
`;

/** A provider that answers after a while, blocks its event loop, counts work, and emits. */
function slow(extra = ""): string {
  return `import { device } from "racku";
import { Slow } from "../connectors.ts";

let runs = 0;

export default device({
  model: "slow",${extra}
  provides: { slow: Slow },
  powerOn: (ctx) => ({
    slow: {
      wait: (ms) => new Promise<number>((resolve) => setTimeout(() => resolve(ms), ms)),
      block(ms) {
        const until = performance.now() + ms;
        while (performance.now() < until) {}
        return ms;
      },
      work: () => ++runs,
      runs: () => runs,
      async burst(n) {
        for (let i = 0; i < n; i++) {
          await ctx.emit.slow.tick(i);
          await Bun.sleep(1);
        }
        return n;
      },
    },
  }),
});
`;
}

/** A consumer that fans calls out to the provider, and counts the events it takes. */
const FAN = `import { device } from "racku";
import { Fan, Slow } from "../connectors.ts";

let received = 0;

export default device({
  model: "fan",
  needs: { slow: Slow },
  provides: { fan: Fan },
  powerOn: (ctx) => ({
    fan: {
      async fanout({ n, ms }) {
        const started = performance.now();
        const calls = Array.from({ length: n }, () =>
          ctx.ports.slow.wait(ms).then(
            () => \`ok after \${Math.round(performance.now() - started)} ms\`,
            (error: { code: string }) =>
              \`\${error.code} after \${Math.round(performance.now() - started)} ms\`,
          ),
        );
        return Promise.all(calls);
      },
      // Each call takes a minute, and is given up after 10 ms, as the next one goes out, or has an
      // input that can't be cloned.
      async retry({ n, how }) {
        const codes: string[] = [];
        for (let i = 0; i < n; i++) {
          const options =
            how === "timeout" ? { timeout: 10 } : { signal: AbortSignal.timeout(10) };
          const input = how === "uncloneable" ? ((() => {}) as never) : 60_000;
          codes.push(
            await ctx.ports.slow.wait(input, options).then(
              () => "ok",
              (error: { code: string }) => error.code,
            ),
          );
        }
        return codes;
      },
      block(ms) {
        const until = performance.now() + ms;
        while (performance.now() < until) {}
        return ms;
      },
      received: () => received,
    },
  }),
  activate(ctx) {
    ctx.on.slow.tick(() => {
      received++;
    });
  },
});
`;

/** The same without the subscription. */
const DEAF = FAN.replace(/ctx\.on\.slow\.tick\(.*?\}\);/s, "");

/**
 * A consumer that subscribes to the provider's event and leaves at once, n times without a pause,
 * and then subscribes and stays. It answers with what its Worker host sent of that: during the
 * loop, and in all.
 */
const CHURN = `import { device } from "racku";
import { Churn, Slow } from "../connectors.ts";

let received = 0;
const sent: string[] = [];
const { postMessage } = MessagePort.prototype;
MessagePort.prototype.postMessage = function (this: MessagePort, ...args: [never]) {
  const { t } = args[0] as { t?: string };
  if (t === "sub" || t === "unsub") sent.push(t);
  postMessage.apply(this, args);
};

export default device({
  model: "churn",
  needs: { slow: Slow },
  provides: { churn: Churn },
  powerOn: (ctx) => ({
    churn: {
      async churn(n) {
        for (let i = 0; i < n; i++) {
          ctx.on.slow.tick(() => {})();
          // Which lets no timer run.
          if (i % 2 === 0) await undefined;
        }
        const looped = [...sent];
        await Bun.sleep(20);
        ctx.on.slow.tick(() => {})();
        ctx.on.slow.tick(() => {
          received++;
        });
        await Bun.sleep(20);
        return [looped, sent];
      },
      received: () => received,
    },
  }),
});
`;

/** An HTTP device that answers after 300 ms, and refuses /busy with its own limit. */
const WEB = `import { device, RackError } from "racku";
import { Http, httpHandler } from "racku/std";

export default device({
  model: "web",
  provides: { http: Http },
  powerOn: () => ({
    http: httpHandler(async (request) => {
      if (new URL(request.url).pathname === "/busy") {
        throw new RackError("RACK_OVERLOADED", "the device's own limit");
      }
      await Bun.sleep(300);
      return new Response("done");
    }),
  }),
});
`;

async function app(slowDevice = slow()): Promise<TempApp> {
  const created = await tempApp();
  apps.push(created);
  await created.write("connectors.ts", CONNECTORS);
  await created.write("devices/slow.ts", slowDevice);
  await created.write("devices/fan.ts", FAN);
  await created.write("devices/web.ts", WEB);
  return created;
}

const FANNED = { slots: { 1: slot("./devices/slow.ts"), 2: slot("./devices/fan.ts") } };

/** Outcome and timing, as "ok after 312 ms", reduced to the outcome and a coarse time. */
function outcomes(results: string[]): string[] {
  return results.map((result) => {
    const [outcome, ms] = result.split(" after ");
    return `${outcome} ${Number.parseInt(ms ?? "", 10) < 100 ? "at once" : "later"}`;
  });
}

function stateOf(running: RackHandle, name: string): string | undefined {
  return running.status().find((device) => device.name === name)?.state;
}

describe("bounded calls", () => {
  // @doc docs/guides/faults.md#overload
  test("a need at queueLimit refuses more calls at once with RACK_OVERLOADED, and takes calls again as others finish", async () => {
    const created = await app();
    const { running } = await startRack(FANNED, { baseDir: created.dir, queueLimit: 3 });
    const first = await running.call("fan.fan", "fanout", { n: 5, ms: 300 });
    expect(outcomes(first as string[])).toEqual([
      "ok later",
      "ok later",
      "ok later",
      "RACK_OVERLOADED at once",
      "RACK_OVERLOADED at once",
    ]);
    const again = await running.call("fan.fan", "fanout", { n: 3, ms: 10 });
    expect((again as string[]).every((result) => result.startsWith("ok"))).toBe(true);
    const [provider, fan] = (await running.metrics()).devices;
    expect(fan?.needs.slow?.wait).toMatchObject({
      calls: 8,
      ok: 6,
      errors: { RACK_OVERLOADED: 2 },
    });
    // The refused calls never reached the provider.
    expect(provider?.provides.slow?.wait).toMatchObject({ calls: 6, ok: 6 });
  });

  // @doc docs/guides/http.md#requests
  test("calls from outside the rack are bounded per device, and the HTTP panel answers RACK_OVERLOADED with 503", async () => {
    const created = await app();
    const { running, rec } = await startRack(
      {
        slots: {
          1: slot("./devices/slow.ts"),
          3: slot("./devices/web.ts"),
          4: httpPanel({ port: 0, routes: { "/*": "web.http" } }),
        },
      },
      { baseDir: created.dir, queueLimit: 2 },
    );
    const calls = [1, 2, 3].map(() =>
      running.call("slow.slow", "wait", 300).then(
        () => "ok",
        (error: { code: string }) => error.code,
      ),
    );
    expect(await Promise.all(calls)).toEqual(["ok", "ok", "RACK_OVERLOADED"]);
    expect(await running.call("slow.slow", "wait", 1)).toBe(1);
    // The refused call never reached a device, so no device counted it; the rack did.
    const { devices, outside } = await running.metrics();
    expect(devices[0]?.provides.slow?.wait).toMatchObject({ calls: 3, ok: 3, errors: {} });
    expect(outside.ports["slow.slow"]?.wait).toMatchObject({
      calls: 4,
      ok: 3,
      errors: { RACK_OVERLOADED: 1 },
    });
    const url = rec.panelUrl();
    const answers = await Promise.all(
      [1, 2, 3].map(async () => {
        const response = await fetch(new URL("/slow", url));
        const body =
          response.status === 200 ? "" : ((await response.json()) as { code: string }).code;
        return `${response.status} ${body}`.trim();
      }),
    );
    // The panel's need to web.http is bounded like any need. Which request the server takes
    // last is up to the connections, not to the order of fetch.
    expect(answers.sort()).toEqual(["200", "200", "503 RACK_OVERLOADED"]);
    // A device's own limit gets the same answer.
    const busy = await fetch(new URL("/busy", url));
    const { code } = (await busy.json()) as { code: string };
    expect([busy.status, code]).toEqual([503, "RACK_OVERLOADED"]);
    // Both refusals count among the calls of the panel's need, which are calls between devices.
    const after = await running.metrics();
    expect(
      after.devices.find((d) => d.device === "http-panel")?.needs.web_http?.handle,
    ).toMatchObject({
      calls: 4,
      ok: 2,
      errors: { RACK_OVERLOADED: 2 },
    });
    expect(after.outside.ports["web.http"]).toBeUndefined();
  });

  // @doc docs/guides/faults.md#overload
  test.each([
    ["time out", "timeout", "RACK_TIMEOUT"],
    ["are cancelled", "signal", "RACK_CANCELLED"],
  ])(
    "calls that %s count toward the limit while their provider takes none",
    async (_, how, code) => {
      const created = await app();
      const options = { baseDir: created.dir, queueLimit: 3, drainTimeout: 100 };
      const { running } = await startRack(FANNED, options);
      const blocked = running.call("slow.slow", "block", 1_000);
      expect(await running.call("fan.fan", "retry", { n: 5, how })).toEqual([
        ...[code, code, code],
        ...["RACK_OVERLOADED", "RACK_OVERLOADED"],
      ]);
      await blocked;
      // The provider has taken them by then, though those that were cancelled run on there.
      await waitFor(async () => {
        const results = await running.call("fan.fan", "fanout", { n: 3, ms: 10 });
        return (results as string[]).every((result) => result.startsWith("ok"));
      });
    },
  );

  // @doc docs/guides/faults.md#overload
  test("calls from outside the rack that time out count toward the limit while the device takes none", async () => {
    const created = await app();
    const { running } = await startRack(FANNED, { baseDir: created.dir, queueLimit: 3 });
    const wait = async (ms: number, timeout: number) =>
      running.call("slow.slow", "wait", ms, { timeout }).then(
        () => "ok",
        (error: { code: string }) => error.code,
      );
    const blocked = running.call("slow.slow", "block", 1_000);
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push(await wait(60_000, 10));
    expect(codes).toEqual(["RACK_TIMEOUT", "RACK_TIMEOUT", "RACK_OVERLOADED", "RACK_OVERLOADED"]);
    await blocked;
    await waitFor(async () => (await wait(1, 1_000)) === "ok");
  });

  test("calls that are given up make room for others at a provider that runs, also where it goes on with them", async () => {
    const created = await app();
    const options = { baseDir: created.dir, queueLimit: 10, drainTimeout: 100 };
    const { running } = await startRack(FANNED, options);
    const between = running.call(
      "fan.fan",
      "retry",
      { n: 25, how: "timeout" },
      { timeout: 20_000 },
    );
    const outside = [];
    for (let i = 0; i < 25; i++) {
      const call = running.call("slow.slow", "wait", 60_000, { timeout: 10 });
      outside.push(await errorOf(call).then((error) => error.code));
    }
    expect(new Set(outside)).toEqual(new Set(["RACK_TIMEOUT"]));
    expect(new Set((await between) as string[])).toEqual(new Set(["RACK_TIMEOUT"]));
  });

  test("calls that never go out, since their input can't be cloned, don't count toward the limit", async () => {
    const created = await app();
    const { running } = await startRack(FANNED, { baseDir: created.dir, queueLimit: 3 });
    const codes = await running.call("fan.fan", "retry", { n: 5, how: "uncloneable" });
    expect(new Set(codes as string[])).toEqual(new Set(["RACK_INVALID_INPUT"]));
    const [after] = (await running.call("fan.fan", "fanout", { n: 1, ms: 1 })) as string[];
    expect(after).toStartWith("ok");
  });

  test("calls held while their provider swaps count toward the limit, and the ones beyond it fail with RACK_OVERLOADED", async () => {
    const cold = (ms: number) =>
      `\n  swap: "cold",\n  async selfTest() {\n    await Bun.sleep(${ms});\n  },`;
    const created = await app(slow(cold(600)));
    const { running, rec } = await startRack(FANNED, { baseDir: created.dir, queueLimit: 2 });
    // Other code, so other firmware: the reload swaps the device.
    await created.write("devices/slow.ts", slow(cold(601)));
    const reload = running.reload();
    // The old instance is off: calls to slow are held until the new one is active.
    await waitFor(
      () =>
        rec.events.some(
          (event) => event.type === "power" && event.device === "slow" && event.state === "off",
        ),
      5_000,
    );
    const outside = Array.from({ length: 4 }, () =>
      running.call("slow.slow", "wait", 10).then(
        () => "ok",
        (error: { code: string }) => error.code,
      ),
    );
    const held = await running.call("fan.fan", "fanout", { n: 4, ms: 10 });
    const codes = ["ok", "ok", "RACK_OVERLOADED", "RACK_OVERLOADED"];
    expect((held as string[]).map((result) => result.split(" after ")[0])).toEqual(codes);
    expect(await Promise.all(outside)).toEqual(codes);
    expect((await reload)[0]?.error).toBeUndefined();
    expect(stateOf(running, "slow")).toBe("online");
  });

  // @doc docs/reference/api.md#start
  test("queueLimit is 10 000 by default", async () => {
    const created = await app();
    const { running } = await startRack(FANNED, { baseDir: created.dir });
    const calls = Array.from({ length: 10_001 }, () =>
      running.call("slow.slow", "wait", 500).then(
        () => "ok",
        (error: { code: string }) => error.code,
      ),
    );
    const results = await Promise.all(calls);
    expect(results.filter((result) => result === "ok")).toHaveLength(10_000);
    expect(results.at(-1)).toBe("RACK_OVERLOADED");
  });

  test("the start option queueLimit is a positive integer", async () => {
    const created = await app();
    const error = await errorOf(startRack(FANNED, { baseDir: created.dir, queueLimit: 0 }));
    expect([error.code, error.message]).toEqual([
      "RACK_MANIFEST",
      "start option queueLimit must be a positive integer",
    ]);
  });
});

describe("stale calls", () => {
  // @doc docs/guides/faults.md#overload
  test("a provider answers a call whose deadline passed while it waited with RACK_TIMEOUT, without running it", async () => {
    const created = await app();
    const { running } = await startRack(FANNED, { baseDir: created.dir });
    const blocked = running.call("slow.slow", "block", 500);
    const late = await errorOf(running.call("slow.slow", "work", undefined, { timeout: 100 }));
    expect(late.code).toBe("RACK_TIMEOUT");
    await blocked;
    expect(await running.call("slow.slow", "runs", undefined)).toBe(0);
    const [provider] = (await running.metrics()).devices;
    expect(provider?.provides.slow?.work).toMatchObject({
      calls: 1,
      ok: 0,
      errors: { RACK_TIMEOUT: 1 },
    });
  });
});

/** How the provider counts its events, and how many of them reached the named devices in all. */
async function counted(running: RackHandle, fans: string[]) {
  // The answer to a call comes behind the events that the provider sent before it.
  for (const name of fans) await running.call(`${name}.fan`, "fanout", { n: 1, ms: 0 });
  let received = 0;
  const [provider, ...above] = (await running.metrics()).devices;
  for (const { needs } of above) {
    const tick = needs.slow?.tick;
    if (tick?.kind === "event" && "received" in tick) received += tick.received;
  }
  const tick = provider?.provides.slow?.tick;
  if (tick?.kind !== "event" || !("emitted" in tick)) throw new Error("no counters of tick");
  return { emitted: tick.emitted, dropped: tick.dropped, received };
}

describe("bounded events", () => {
  test("a device that subscribes and leaves over and over without a pause asks its provider once, and one that stays gets the events", async () => {
    const created = await app();
    await created.write("devices/churn.ts", CHURN);
    const { running } = await startRack(
      { slots: { 1: slot("./devices/slow.ts"), 2: slot("./devices/churn.ts") } },
      { baseDir: created.dir },
    );
    expect(await running.call("churn.churn", "churn", 1_000)).toEqual([
      ["sub"],
      ["sub", "unsub", "sub"],
    ]);
    expect(await running.call("slow.slow", "burst", 5)).toBe(5);
    await waitFor(async () => (await running.call("churn.churn", "received", undefined)) === 5);
  });

  // @doc docs/guides/faults.md#overload
  test("a subscriber queueLimit events behind misses the next ones, counted as dropped, while one that keeps up gets them all", async () => {
    const created = await app();
    const { running } = await startRack(
      {
        slots: {
          1: slot("./devices/slow.ts"),
          2: slot("./devices/fan.ts", { name: "fast" }),
          3: slot("./devices/fan.ts", { name: "lazy" }),
        },
      },
      { baseDir: created.dir, queueLimit: 20 },
    );
    // lazy's event loop is busy for 1.5 s, so it takes no events while the 200 go out.
    const blocked = running.call("lazy.fan", "block", 1_500);
    await Bun.sleep(50);
    expect(await running.call("slow.slow", "burst", 200)).toBe(200);
    await blocked;
    await waitFor(
      async () => (await running.call("lazy.fan", "received", undefined)) === 20,
      2_000,
    );
    expect(await running.call("fast.fan", "received", undefined)).toBe(200);
    const [provider] = (await running.metrics()).devices;
    expect(provider?.provides.slow?.tick).toEqual({ kind: "event", emitted: 200, dropped: 180 });
  });

  // @doc docs/guides/faults.md#overload
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#the-protocol
  test("a provider hears what a subscriber has taken ahead of the calls that wait there, and drops nothing for one that keeps up", async () => {
    const created = await app();
    // This one emits, and then lets the device's thread go on only once there is a file named free.
    const blocks = `async block(n) {
        for (let i = 0; i < n; i++) await ctx.emit.slow.tick(i);
        while (!require("node:fs").existsSync(ctx.baseDir + "/free")) Bun.sleepSync(5);
        return n;
      },
      async burst(n) {`;
    await created.write("devices/slow.ts", slow().replace("async burst(n) {", blocks));
    const { running } = await startRack(FANNED, { baseDir: created.dir, queueLimit: 100 });
    const calls = [running.call("slow.slow", "block", 90)];
    for (let i = 0; i < 40; i++) calls.push(running.call("slow.slow", "burst", 1));
    await waitFor(async () => (await running.call("fan.fan", "received", undefined)) === 90);
    // By then, the word of it waits at a provider in a child process, too.
    await Bun.sleep(50);
    await created.write("free", "");
    await Promise.all(calls);
    expect(await counted(running, ["fan"])).toEqual({ emitted: 130, dropped: 0, received: 130 });
  });

  // @doc docs/guides/faults.md#overload
  // @doc docs/reference/reports.md#metrics
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#bounds
  test.each([
    ["a subscriber", FAN, 20],
    ["a device that doesn't subscribe", DEAF, 0],
  ])(
    "a provider keeps queueLimit events for %s while that is replaced, and counts the next ones as dropped",
    async (_, fan, received) => {
      const created = await app();
      const { running } = await startRack(FANNED, { baseDir: created.dir, queueLimit: 20 });
      // The new version has the provider emit after the old one has stopped, and before the rack has
      // installed it.
      const activate =
        '  swap: "cold",\n  async activate(ctx) {\n    await ctx.ports.slow.burst(50);';
      await created.write("devices/fan.ts", fan.replace("  activate(ctx) {", activate));
      await running.swap("fan");
      expect(await counted(running, ["fan"])).toEqual({ emitted: 50, dropped: 30, received });
    },
  );

  // @decision .agents/decisions/261226_001038-events-across-swaps.md#bounds
  test.each([
    ["without a device above", FAN, [], { dropped: 0, received: 0 }],
    ["with three subscribers", FAN, ["fan-1", "fan-2", "fan-3"], { dropped: 30, received: 60 }],
    ["with one that doesn't subscribe", DEAF, ["fan"], { dropped: 10, received: 0 }],
  ])(
    "a new instance keeps queueLimit events until the rack has installed it, and counts each of the next ones as dropped for each device above, %s",
    async (_, fan, fans, counts) => {
      const created = await app();
      await created.write("devices/fan.ts", fan);
      const { running } = await startRack(
        {
          slots: {
            1: slot("./devices/slow.ts"),
            ...Object.fromEntries(
              fans.map((name, i) => [2 + i, slot("./devices/fan.ts", { name })] as const),
            ),
          },
        },
        { baseDir: created.dir, queueLimit: 20 },
      );
      const activate = `
  async activate(ctx) {
    for (let i = 0; i < 30; i++) await ctx.emit.slow.tick(i);
  },`;
      await created.write("devices/slow.ts", slow(activate));
      await running.swap("slow");
      expect(await counted(running, fans)).toEqual({ emitted: 30, ...counts });
    },
  );
});
