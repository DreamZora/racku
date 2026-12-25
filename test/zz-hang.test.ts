// The scenario of "a port that goes with a fallback holds back no own need of a device that goes back with it", again and again, with what the
// rack says when a run takes long. RUNS=<n> bun test ./test/zz-hang.test.ts
import { afterEach, test } from "bun:test";
import { type RackHandle, type RackSpec, slot } from "racku";
import { type TempApp, useRacks, waitFor } from "./fixtures/app.ts";
import { part, parts, partsApp, steps } from "./fixtures/zz-parts.ts";

const startRack = useRacks();
const apps: TempApp[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.remove()));
});
const D = part("d", { gives: "D" });
const X = part("x", { needs: ["D"] });
const spec: RackSpec = {
  slots: Object.fromEntries(["d", "e", "w", "x"].map((name, i) => [i + 1, slot(`./devices/${name}.ts`)])),
};
const LONG = 60_000;
const runs = Array.from({ length: Number(process.env.RUNS ?? 40) }, (_, i) => [i] as [number]);
test.each(runs)("run %i", async (i) => {
  const from = performance.now();
  const marks: string[] = [];
  let step = "start";
  let running: RackHandle | undefined;
  const at = () => (performance.now() - from).toFixed(0);
  const next = (name: string) => {
    marks.push(`${step} until ${at()}`);
    step = name;
  };
  const started = Date.now();
  const dump = () => {
    console.log(`SLOW run ${i} in "${step}" after ${at()} ms; ${marks.join("; ")}`);
    if (running === undefined) return;
    console.log(`  status: ${running.status().map((s) => `${s.name}:${s.state}(${s.crashes}) ${s.error?.message ?? ""}`).join(" | ")}`);
    console.log(`  history: ${running.history().map((h) => `${h.device} ${h.cause} ${h.ok}`).join("; ")}`);
    for (const e of running.events()) {
      const what = e.type === "log" ? `${e.level} ${e.message}` : e.type === "power" ? `${e.device} power ${e.state}` : `${e.type} ${"device" in e ? e.device : ""}`;
      console.log(`  ${new Date(e.time).getTime() - started} ${what.slice(0, 200)}`);
    }
  };
  const timers = [4_000, 33_000].map((ms) => setTimeout(dump, ms));
  try {
    const created = await partsApp(apps, {
      "devices/d.ts": D,
      "devices/e.ts": part("e", { gives: "E" }),
      "devices/w.ts": part("w", { owns: ["E"], calls: true }),
      "devices/x.ts": X,
    });
    ({ running } = await startRack(spec, { baseDir: created.dir, plan: false }));
    const rack = running;
    const { crash, reaches } = parts(created, rack);
    next("write");
    await created.write("devices/d.ts", part("d", { v: 2 }));
    await created.write("devices/e.ts", part("e", { v: 2, gives: "D" }));
    await created.write("devices/w.ts", part("w", { v: 2 }));
    next("reload");
    const results = steps(await rack.reload()).join(", ");
    if (results !== "w hot, e hot, d hot") throw new Error(results);
    next("reaches x");
    const first = await reaches("x");
    if (!Bun.deepEquals(first, { d: "e2" })) throw new Error(JSON.stringify(first));
    next("crash w");
    await crash("w");
    next("went back");
    const back = () => rack.history().filter(({ cause }) => cause === "fallback");
    await waitFor(() => back().length === 3, LONG);
    if (!back().every(({ ok }) => ok)) throw new Error(JSON.stringify(back()));
    next("reaches w");
    const own = await reaches("w");
    if (!Bun.deepEquals(own, { e: "e1" })) throw new Error(JSON.stringify(own));
    next("x turns");
    await waitFor(async () => Bun.deepEquals(await reaches("x"), { d: "d1" }), LONG);
    next("end");
  } catch (error) {
    console.log(`FAILED run ${i} in "${step}": ${error}`);
    dump();
    throw error;
  } finally {
    for (const timer of timers) clearTimeout(timer);
    if (performance.now() - from > 4_000) console.log(`run ${i} ended after ${at()} ms; ${marks.join("; ")}`);
  }
}, 90_000);
