/**
 * Tests for the fourth argument of `restore`, `stale`: whether another instance has gone on from
 * the state since the rack took it, which only a cold replacement that fails late brings about.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#a-state-that-another-instance-went-on-from
 * @decision .agents/decisions/261116_233956-cold-swaps-and-restarts.md#cold-swaps
 */
import { afterEach, expect, test } from "bun:test";
import { slot } from "racku";
import { type Recorder, type TempApp, tempApp, useRacks } from "./fixtures/app.ts";

const startRack = useRacks();

const apps: TempApp[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.remove()));
});

/** The connectors of the devices: `Link`, by whose version the devices of a group belong together. */
const connectors = (link: "v1" | "v2") => `import { connector, rpc } from "racku";
import * as v from "valibot";

export const Count = connector("demo.count/v1", { next: rpc(v.undefined(), v.number()) });
export const Link = connector("demo.link/${link}", { ping: rpc(v.undefined(), v.string()) });
`;

interface Version {
  v: number;
  swap?: "cold" | "hot";
  /** Whether it provides or needs `Link`. */
  link?: "provides" | "needs";
  /** The hook that throws, once it has done what it does otherwise. */
  fails?: "powerOn" | "restore" | "activate";
  /** The parameters that its `restore` takes, the context among them: 4 unless given. */
  takes?: 3 | 4;
}

/** A device that counts, hands its count over, and logs what its `restore` gets. */
function counter(model: string, options: Version): string {
  const { v, swap = "hot", link, fails, takes = 4 } = options;
  const fail = (hook: Version["fails"]) =>
    fails === hook ? `throw new Error("v${v} fails");` : "";
  return `import { device } from "racku";
import { Count, Link } from "../connectors.ts";

let n = 0;

export default device({
  model: "${model}",
  swap: "${swap}",
  needs: { ${link === "needs" ? "link: Link" : ""} },
  provides: { count: Count${link === "provides" ? ", link: Link" : ""} },
  powerOn() {
    ${fail("powerOn")}
    return { count: { next: () => ++n }${link === "provides" ? ', link: { ping: () => "here" }' : ""} };
  },
  snapshot: () => ({ n }),
  restore(ctx, state, from${takes === 4 ? ", stale" : ""}) {
    n = (state as { n: number }).n;
    ctx.log.info("restored", { v: ${v}, n, from${takes === 4 ? ", stale" : ""} });
    ${fail("restore")}
  },
  activate() {
    ${fail("activate")}
  },
});
`;
}

/** An app with a device file for each model, in `devices/`. */
async function appOf(files: Record<string, Version>): Promise<TempApp> {
  const app = await tempApp();
  apps.push(app);
  await app.write("connectors.ts", connectors("v1"));
  await put(app, files);
  return app;
}

/** Writes a version of each model's device file. */
async function put(app: TempApp, files: Record<string, Version>): Promise<void> {
  for (const [model, version] of Object.entries(files)) {
    await app.write(`devices/${model}.ts`, counter(model, version));
  }
}

/** What each `restore` got, in order, after the name and the version of its device. */
function restores(rec: Recorder): [string, unknown][] {
  return rec.logs
    .filter((entry) => entry.message === "restored")
    .map(({ device, data }) => {
      const { v, ...got } = data as { v: number };
      return [`${device} v${v}`, got];
    });
}

// @doc docs/guides/updates.md#hot-swaps-cold-swaps-and-restarts
// @doc docs/guides/devices.md#the-context
test("a cold swap that fails as the new instance activates gives the old firmware its state again as stale", async () => {
  const app = await appOf({ counter: { v: 1, swap: "cold" } });
  const { running, rec } = await startRack(
    { slots: { 1: slot("./devices/counter.ts") } },
    { baseDir: app.dir },
  );
  const from = running.status()[0]?.firmware;
  for (let i = 0; i < 3; i++) await running.call("counter.count", "next", undefined);

  await put(app, { counter: { v: 2, swap: "cold", fails: "activate" } });
  const [failed] = await running.reload();
  expect([failed?.mode, failed?.error?.code]).toEqual(["cold", "RACK_HOOK_FAILED"]);
  expect(restores(rec)).toEqual([
    ["counter v2", { n: 3, from, stale: false }],
    ["counter v1", { n: 3, from, stale: true }],
  ]);

  // The old firmware went on from it, and the next instance is the first to go on from there.
  expect(await running.call("counter.count", "next", undefined)).toBe(4);
  rec.logs.length = 0;
  await put(app, { counter: { v: 3, swap: "cold" } });
  expect((await running.reload())[0]?.error).toBeUndefined();
  expect(restores(rec)).toEqual([["counter v3", { n: 4, from, stale: false }]]);
});

test("a cold swap that fails before the new instance activates gives the old firmware its state as it was", async () => {
  const app = await appOf({ counter: { v: 1, swap: "cold" } });
  const { running, rec } = await startRack(
    { slots: { 1: slot("./devices/counter.ts") } },
    { baseDir: app.dir },
  );
  const from = running.status()[0]?.firmware;

  await put(app, { counter: { v: 2, swap: "cold", fails: "powerOn" } });
  expect((await running.reload())[0]?.error?.code).toBe("RACK_HOOK_FAILED");
  expect(restores(rec)).toEqual([["counter v1", { n: 0, from, stale: false }]]);

  // Nor has an instance gone on from a state that it took, and then refused.
  rec.logs.length = 0;
  await put(app, { counter: { v: 3, swap: "cold", fails: "restore" } });
  expect((await running.reload())[0]?.error?.code).toBe("RACK_HOOK_FAILED");
  expect(restores(rec)).toEqual([
    ["counter v3", { n: 0, from, stale: false }],
    ["counter v1", { n: 0, from, stale: false }],
  ]);
});

// @doc docs/guides/devices.md#the-context
test("of several devices replaced together, those whose new instance had activated get their state again as stale", async () => {
  // None of them declares cold: a contract change replaces them so.
  const app = await appOf({
    low: { v: 1, link: "provides" },
    middle: { v: 1, link: "needs" },
    high: { v: 1, link: "needs" },
  });
  const { running, rec } = await startRack(
    {
      slots: {
        1: slot("./devices/low.ts"),
        2: slot("./devices/middle.ts"),
        3: slot("./devices/high.ts"),
      },
    },
    { baseDir: app.dir },
  );
  const [low, middle, high] = running.status().map((status) => status.firmware);
  await running.call("low.count", "next", undefined);

  await app.write("connectors.ts", connectors("v2"));
  await put(app, {
    low: { v: 2, link: "provides" },
    middle: { v: 2, link: "needs" },
    high: { v: 2, link: "needs", fails: "powerOn" },
  });
  const results = await running.reload();
  expect(results.map(({ device, mode, error }) => [device, mode, error?.code])).toEqual([
    ["low", "cold", "RACK_HOOK_FAILED"],
    ["middle", "cold", "RACK_HOOK_FAILED"],
    ["high", "cold", "RACK_HOOK_FAILED"],
  ]);
  expect(restores(rec)).toEqual([
    ["low v2", { n: 1, from: low, stale: false }],
    ["middle v2", { n: 0, from: middle, stale: false }],
    ["low v1", { n: 1, from: low, stale: true }],
    ["middle v1", { n: 0, from: middle, stale: true }],
    // It had failed in `powerOn`, so no instance had gone on from its state.
    ["high v1", { n: 0, from: high, stale: false }],
  ]);
});

// @doc docs/guides/devices.md#the-context
test("a hot swap that fails restores nothing: the old instance serves on from its own memory", async () => {
  const app = await appOf({ counter: { v: 1 } });
  const { running, rec } = await startRack(
    { slots: { 1: slot("./devices/counter.ts") } },
    { baseDir: app.dir },
  );
  const from = running.status()[0]?.firmware;
  await running.call("counter.count", "next", undefined);

  await put(app, { counter: { v: 2, fails: "activate" } });
  const [failed] = await running.reload();
  expect([failed?.mode, failed?.error?.code]).toEqual(["hot", "RACK_HOOK_FAILED"]);
  expect(restores(rec)).toEqual([["counter v2", { n: 1, from, stale: false }]]);
  expect(await running.call("counter.count", "next", undefined)).toBe(2);
});

test("a restore of three arguments takes a stale state as any other", async () => {
  const app = await appOf({ counter: { v: 1, swap: "cold", takes: 3 } });
  const { running, rec } = await startRack(
    { slots: { 1: slot("./devices/counter.ts") } },
    { baseDir: app.dir },
  );
  const from = running.status()[0]?.firmware;
  await running.call("counter.count", "next", undefined);

  await put(app, { counter: { v: 2, swap: "cold", fails: "activate" } });
  expect((await running.reload())[0]?.error?.code).toBe("RACK_HOOK_FAILED");
  expect(restores(rec)).toEqual([
    ["counter v2", { n: 1, from, stale: false }],
    ["counter v1", { n: 1, from }],
  ]);
  expect(await running.call("counter.count", "next", undefined)).toBe(2);
});
