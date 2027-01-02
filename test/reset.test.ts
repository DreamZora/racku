/**
 * Tests for crash detection and automatic resets.
 *
 * @decision .agents/decisions/261116_024226-backplane-links.md#faults-and-resets
 * @decision .agents/decisions/261115_222025-p0-api-details.md#resets
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type RackEvent,
  type RackHandle,
  type RackSpec,
  rack,
  type StartOptions,
  slot,
} from "racku";
import {
  Cli,
  codeOf,
  FIXTURES,
  type Recorder,
  type TempApp,
  tempApp,
  useControlDir,
  useRacks,
  waitFor,
} from "./fixtures/app.ts";
import { type PartOptions, part, parts, partsApp, steps } from "./fixtures/parts.ts";

const startRack = useRacks();
useControlDir();

function count(rec: Recorder, match: (event: RackEvent) => boolean): number {
  return rec.events.filter(match).length;
}

const poweredOn = (event: RackEvent) => event.type === "power" && event.state === "on";

/** Makes the probe crash; a crash by exit also fails the call that caused it. */
async function crash(running: RackHandle, kind: "reject" | "throw" | "exit"): Promise<void> {
  await running.call("probe.probe", "crash", kind).catch(() => undefined);
}

// @doc docs/guides/faults.md#crashes
describe("crash resets", () => {
  test.each(["reject", "throw", "exit"] as const)(
    "a crash by %s resets the device from the same firmware",
    async (kind) => {
      const { running, rec } = await startRack({ slots: { 1: slot("./devices/probe.ts") } });
      const firmware = running.status()[0]?.firmware;
      await crash(running, kind);
      await waitFor(() => count(rec, poweredOn) === 1);
      const fault = rec.events.find((e) => e.type === "fault");
      expect(fault).toMatchObject({
        type: "fault",
        device: "probe",
        firmware,
        reset: true,
        error: { code: "RACK_DEVICE_FAULT" },
      });
      expect(running.status()[0]).toMatchObject({ state: "online", firmware, crashes: 1 });
      expect(await running.call("probe.probe", "echo", "back")).toBe("back");
    },
  );

  test("calls in flight on a crashed instance fail with RACK_DEVICE_FAULT", async () => {
    const { running, rec } = await startRack({ slots: { 1: slot("./devices/probe.ts") } });
    const inFlight = codeOf(running.call("probe.probe", "wait", { ms: 5_000 }));
    await Bun.sleep(20);
    await crash(running, "exit");
    expect(await inFlight).toBe("RACK_DEVICE_FAULT");
    await waitFor(() => count(rec, poweredOn) === 1);
  });

  test("a reset does not keep in-memory state", async () => {
    const { running, rec } = await startRack({ slots: { 1: slot("./devices/probe.ts") } });
    await codeOf(running.call("probe.probe", "wait", { ms: 5_000 }, { timeout: 20 }));
    await waitFor(
      async () =>
        ((await running.call("probe.probe", "aborts", undefined)) as string[]).length === 1,
    );
    await crash(running, "exit");
    await waitFor(() => count(rec, poweredOn) === 1);
    expect(await running.call("probe.probe", "aborts", undefined)).toEqual([]);
  });

  test("calls during a reset fail with RACK_LINK_DOWN", async () => {
    const { running, rec } = await startRack({
      slots: { 1: slot("./devices/probe.ts", { config: { powerOnDelayMs: 300 } }) },
    });
    await crash(running, "exit");
    await waitFor(() => running.status()[0]?.state === "resetting");
    expect(await codeOf(running.call("probe.probe", "echo", 1))).toBe("RACK_LINK_DOWN");
    await waitFor(() => count(rec, poweredOn) === 1);
    expect(await running.call("probe.probe", "echo", 1)).toBe(1);
  });

  // @doc docs/reference/limits.md#supervision-and-history
  // @doc docs/reference/reports.md#status
  test("more than 3 crashes within 60 seconds mark the slot faulted until a swap succeeds", async () => {
    const { running, rec } = await startRack({ slots: { 1: slot("./devices/probe.ts") } });
    for (let n = 1; n <= 3; n++) {
      await crash(running, "exit");
      await waitFor(() => count(rec, poweredOn) === n);
    }
    await crash(running, "exit");
    await waitFor(() => running.status()[0]?.state === "faulted");
    expect(
      rec.events.filter((e) => e.type === "fault").map((e) => e.type === "fault" && e.reset),
    ).toEqual([true, true, true, false]);
    expect(running.status()[0]).toMatchObject({ firmware: null, crashes: 4 });
    expect(await codeOf(running.call("probe.probe", "echo", 1))).toBe("RACK_LINK_DOWN");

    await running.swap("probe");
    expect(running.status()[0]).toMatchObject({ state: "online", crashes: 0 });
    expect(await running.call("probe.probe", "echo", 1)).toBe(1);
  });

  // A sled device's Worker runs in the rack's process, here the test runner's, which gives one that
  // an uncaught exception ends, or in Bun's default mode a rejection that nothing handles, code 1,
  // as outside bun test, and one that calls process.exit(3) code 3. Bun's report of an error quotes
  // the lines around it, which can hold another error's text, so its own line names it. What a
  // chassis device's crashes name, test/chassis.test.ts checks: "a crash by %s resets a chassis
  // device, with the detail of a sled crash".
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261216_032223-watching-a-fifth-bun-bug.md#what-racku-does
  test.each([
    ["an uncaught exception", 1, "throw", "error: thrown on purpose"],
    ["a rejection that nothing handles", 1, "reject", "error: rejected on purpose"],
    ["process.exit(3)", 3, "exit", undefined],
  ] as const)(
    "in a test's own process, a sled device's crash by %s names the exit code that Bun gives its Worker",
    async (_label, code, kind, text) => {
      const { running, rec } = await startRack({
        slots: { 1: slot("./devices/probe.ts", { form: "sled" }) },
      });
      await crash(running, kind);
      await waitFor(() => count(rec, poweredOn) === 1);
      const crashed = rec.logs.filter((entry) => entry.message.startsWith("probe crashed: "));
      const error = running.status()[0]?.error;
      expect(crashed).toHaveLength(1);
      expect(error?.code).toBe("RACK_DEVICE_FAULT");
      if (text === undefined) {
        expect(crashed[0]?.message).toBe(`probe crashed: exited with code ${code}`);
        expect(error?.message).toBe(`probe: instance exited with code ${code}`);
      } else {
        expect(crashed[0]?.message).toStartWith(`probe crashed: exited with code ${code}: `);
        expect(crashed[0]?.message).toContain(text);
        expect(error?.message).toStartWith(`probe: instance exited with code ${code}: `);
        expect(error?.message).toContain(text);
      }
    },
  );

  // The rack's process under rack start isn't a bun test process: a sled device's Worker that an
  // uncaught exception ends exits with code 1 there too, and a device's own process listeners take
  // its errors, where in a test's own process Bun's test runner calls neither listener, up to
  // 1.5.0, as the bench's test of the same device holds.
  // @doc docs/reference/reports.md#the-log
  // @doc docs/guides/testing.md#crashes-and-hangs
  // @decision .agents/decisions/261216_032223-watching-a-fifth-bun-bug.md#what-racku-does
  test("under rack start, a sled device's crash by an uncaught exception names exit code 1, and a device whose own process listeners take such an error and a rejection that nothing else handles serves on with no crash", async () => {
    const app = await tempApp(["connectors.ts", "devices/own-listeners.ts"], FIXTURES);
    try {
      const handled = {
        throwOnce: join(app.dir, "handled-thrown"),
        rejectOnce: join(app.dir, "handled-rejected"),
      };
      const bare = { listeners: false, throwOnce: join(app.dir, "bare-thrown") };
      await app.write(
        "rack.ts",
        `import { rack, slot } from "racku";

export default rack("errors", {
  slots: {
    1: slot("./devices/own-listeners.ts", { name: "handled", config: ${JSON.stringify(handled)} }),
    2: slot("./devices/own-listeners.ts", { name: "bare", config: ${JSON.stringify(bare)} }),
  },
});
`,
      );
      const cli = new Cli(["start"], app.dir);
      try {
        await cli.waitFor(/bare crashed: /);
        await cli.waitFor(/bare powered on[^\n]*\n[\s\S]*bare powered on/);
        await cli.waitFor(/took an unhandled rejection/);
        // The crash's line holds Bun's report of the error, its line breaks escaped, then the
        // crash's data, the firmware's hash.
        const crashes = cli.output.match(/^.* crashed: .*$/gm) ?? [];
        expect(crashes).toHaveLength(1);
        expect(crashes[0]).toStartWith("[rack] error bare crashed: exited with code 1: ");
        expect(crashes[0]).toContain("error: thrown on purpose");
        expect(cli.output.match(/\[handled\] info took [^\n]*/g)).toEqual([
          "[handled] info took an uncaught exception: thrown on purpose",
          "[handled] info took an unhandled rejection: rejected on purpose",
        ]);
        const status = new Cli(["ctl", "status"], app.dir);
        expect(await status.exited()).toBe(0);
        expect(
          (JSON.parse(status.output) as { name: string; state: string; crashes: number }[]).map(
            (slot) => [slot.name, slot.state, slot.crashes],
          ),
        ).toEqual([
          ["handled", "online", 0],
          ["bare", "online", 1],
        ]);
        const stop = new Cli(["ctl", "stop"], app.dir);
        expect(await stop.exited()).toBe(0);
        expect(await cli.exited()).toBe(0);
        expect(cli.output).toContain("rack errors stopped");
      } finally {
        await cli.stop();
      }
    } finally {
      await app.remove();
    }
  }, 30_000);

  // A script's process isn't a bun test process either, so there a sled device's Worker calls its
  // own listeners too, and would run on after an injected crash that they take.
  // @doc docs/guides/testing.md#crashes-and-hangs
  // @doc docs/reference/api.md#the-rack-handle
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261216_221231-injected-crashes-and-own-listeners.md#what-an-injected-crash-does
  test("outside bun test, an injected crash ends a device whose own code takes uncaught exceptions, in both forms, with exit code 1", async () => {
    const app = await tempApp(["connectors.ts", "devices/own-listeners.ts"], FIXTURES);
    const kinds = {
      listener: {},
      callback: { capture: true },
      setter: { setterThrows: true },
      kept: { keep: true },
    };
    try {
      await app.write(
        "crash.ts",
        `import { rack, slot, start } from "racku";

const kinds = ${JSON.stringify(kinds)};
const slots = {};
for (const form of ["sled", "chassis"]) {
  for (const [kind, config] of Object.entries(kinds)) {
    const name = \`\${form}-\${kind}\`;
    const exitFile = \`\${import.meta.dir}/exit-\${name}\`;
    const spec = { name, form, config: { ...config, exitFile } };
    slots[Object.keys(slots).length + 1] = slot("./devices/own-listeners.ts", spec);
  }
}
const logs = [];
const running = await start(rack("crashes", { slots }), {
  baseDir: import.meta.dir,
  faultInjection: true,
  logger: ({ device, message }) => logs.push([device, message]),
});
const told = {};
for (const { name } of running.status()) {
  const inFlight = running.call(\`\${name}.echo\`, "wait", undefined).catch((error) => error.code);
  await running.injectFault(name, "crash");
  const code = await inFlight;
  const slotOf = () => running.status().find((slot) => slot.name === name);
  while (slotOf().state !== "online" || slotOf().crashes !== 1) await Bun.sleep(5);
  const lines = logs.filter(([device, message]) => device === name || message.startsWith(name))
    .map(([, message]) => message)
    .filter((message) => /^took |^code of the device took |crashed: /.test(message));
  const exit = await Bun.file(\`\${import.meta.dir}/exit-\${name}\`).text();
  told[name] = { code, lines, exit, echo: await running.call(\`\${name}.echo\`, "echo", "back") };
}
await running.stop();
console.log(JSON.stringify(told));
`,
      );
      const script = Bun.spawn([process.execPath, "crash.ts"], {
        cwd: app.dir,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, exited] = await Promise.all([
        new Response(script.stdout).text(),
        new Response(script.stderr).text(),
        script.exited,
      ]);
      expect([exited, err]).toEqual([0, ""]);
      const told = JSON.parse(out) as Record<
        string,
        { code: string; lines: string[]; exit: string; echo: string }
      >;
      expect(Object.keys(told)).toHaveLength(8);
      for (const [name, { code, lines, exit, echo }] of Object.entries(told)) {
        expect([name, code, exit, echo]).toEqual([name, "RACK_DEVICE_FAULT", "1", "back"]);
        if (name.endsWith("kept")) {
          expect(lines).toEqual([
            "took an uncaught exception: injected crash",
            "code of the device took the injected crash, by a way that racku doesn't undo, so racku ends its Worker with exit code 1",
            `${name} crashed: exited with code 1`,
          ]);
        } else {
          expect(lines).toHaveLength(1);
          expect(lines[0]).toStartWith(`${name} crashed: exited with code 1: `);
          expect(lines[0]).toContain("error: injected crash");
        }
      }
    } finally {
      await app.remove();
    }
  }, 30_000);

  test("the crash log points into the device source through the inline source map", async () => {
    const { running, rec } = await startRack({ slots: { 1: slot("./devices/probe.ts") } });
    await crash(running, "throw");
    await waitFor(() => count(rec, poweredOn) === 1);
    const entry = rec.logs.find((e) => e.message.startsWith("probe crashed"));
    expect(entry?.message).toContain("thrown on purpose");
    // With the system's separator, \ on Windows.
    // @decision .agents/decisions/261118_015204-windows.md#differences-the-readme-states
    expect(entry?.message).toContain(join("devices", "probe.ts"));
  });

  // A failed reset keeps its error without an operation: the reports still answer, in JSON.
  // @doc docs/reference/reports.md#status
  // @doc docs/reference/reports.md#errors-in-reports
  // @decision .agents/decisions/261210_222701-error-data-in-reports.md#tests
  test("a crash whose reset fails with a bigint in its error leaves status() and history() answering", async () => {
    const dir = await mkdtemp(join(tmpdir(), "racku-armed-"));
    try {
      const armed = join(dir, "armed");
      const config = { failAt: "activate", kind: "bigint", armed };
      const { running, rec } = await startRack(
        { slots: { 1: slot("./devices/error-data.ts", { name: "data", config }) } },
        { faultInjection: true },
      );
      // The reset after the crash fails at activate, a crash more, and the next one succeeds.
      await Bun.write(armed, "armed");
      await running.injectFault("data", "crash");
      await waitFor(() => count(rec, poweredOn) === 1);
      const failed = {
        code: "RACK_HOOK_FAILED",
        message: "activate failed with data",
        data: { count: "12345678901234567890n" },
      };
      const status = running.status();
      expect(() => JSON.stringify(status)).not.toThrow();
      expect(() => JSON.stringify(running.history())).not.toThrow();
      expect(() => JSON.stringify(rec.events)).not.toThrow();
      // A reset that succeeds leaves the error of the one that failed.
      expect(status[0]).toMatchObject({ state: "online", crashes: 2, error: failed });
      const faults = rec.events.filter((event) => event.type === "fault");
      expect(faults.map((event) => event.type === "fault" && event.error)).toEqual([
        expect.objectContaining({ code: "RACK_DEVICE_FAULT" }),
        failed,
      ]);
      expect(
        running
          .events()
          .filter((record) => record.type === "fault")
          .at(-1),
      ).toMatchObject({
        error: failed,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// @doc docs/guides/faults.md#crashes
// @doc docs/reference/limits.md#supervision-and-history
// @doc docs/reference/reports.md#the-log
// @decision .agents/decisions/261224_055131-starting-once-providers-run.md#after-a-crash
describe("resets while a provider is down", () => {
  const apps: TempApp[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.remove()));
  });

  const byHand = (names: string[]) => ({
    slots: Object.fromEntries(names.map((name, i) => [i + 1, slot(`./devices/${name}.ts`)])),
  });

  /**
   * Starts a rack of `d`, whose `powerOn` waits while the app has a file `stall`, and `users` above
   * it, from the bottom up, writes that file, and crashes each of the devices in this order. The
   * app has a file `go` until then.
   *
   * @param more What the manifest says beside the devices, or in place of them.
   */
  const crashed = async (
    users: Record<string, PartOptions>,
    options: StartOptions = {},
    more: Partial<RackSpec> = {},
  ) => {
    const all = { d: { gives: "D", stalls: true } as PartOptions, ...users };
    const names = Object.keys(all);
    const created = await partsApp(
      apps,
      Object.fromEntries(Object.entries(all).map(([n, o]) => [`devices/${n}.ts`, part(n, o)])),
    );
    const spec = { ...byHand(names), ...more } as RackSpec;
    await created.write("go", "");
    const { running, rec } = await startRack(spec, { baseDir: created.dir, ...options });
    const asked = parts(created, running);
    await rm(join(created.dir, "go"));
    await created.write("stall", "");
    for (const name of names) await asked.crash(name);
    return {
      ...asked,
      created,
      running,
      rec,
      /** Lets `d` start. */
      goOn: () => rm(join(created.dir, "stall")),
    };
  };
  const WAITS = "x waits for d before it starts again";

  test("a device that crashes with its provider, and calls it as it starts, starts again once the provider runs, and the start that failed counts as no crash", async () => {
    const { rec, state, crashes, reaches, waits, goOn } = await crashed({
      x: { needs: ["D"], calls: true },
    });
    await waitFor(() => waits().length > 0);
    // For longer than the starts up to the crash limit take.
    await Bun.sleep(500);
    expect([state("d"), state("x"), crashes("x")]).toEqual(["resetting", "resetting", 0]);
    await goOn();
    await waitFor(() => state("x") === "online");
    expect(await reaches("x")).toEqual({ d: "d1" });
    expect([crashes("d"), crashes("x"), waits()]).toEqual([1, 0, [WAITS]]);
    const faults = rec.events.filter((event) => event.type === "fault" && event.device === "x");
    expect(faults).toEqual([
      expect.objectContaining({ error: expect.objectContaining({ code: "RACK_DEVICE_FAULT" }) }),
      expect.objectContaining({
        reset: true,
        error: expect.objectContaining({ code: "RACK_HOOK_FAILED" }),
      }),
    ]);
  });

  test("a device that starts without its provider serves again at once, and only when that instance crashes too, with the provider still down, does the next one wait, which counts as no crash either", async () => {
    const { created, state, crashes, crash, reaches, waits, served, goOn } = await crashed({
      x: { needs: ["D"] },
    });
    const servesAfter = (count: number, counted: number) =>
      waitFor(() => served("x") === count + 1 && crashes("x") === counted);
    await servesAfter(1, 0);
    expect(await reaches("x")).toEqual({ d: "RACK_LINK_DOWN" });
    expect(state("d")).toBe("resetting");
    // A crash counts for an instance that started once its provider ran again.
    await goOn();
    await waitFor(() => served("d") === 2);
    await crash("x");
    await servesAfter(2, 0);
    await crash("x");
    await servesAfter(3, 1);
    await created.write("stall", "");
    await crash("d");
    await crash("x");
    await servesAfter(4, 1);
    expect([state("d"), waits()]).toEqual(["resetting", []]);
    await crash("x");
    await waitFor(() => waits().length > 0);
    expect([state("x"), crashes("x")]).toEqual(["resetting", 1]);
    await goOn();
    await waitFor(() => state("x") === "online");
    expect(await reaches("x")).toEqual({ d: "d1" });
    expect([crashes("x"), waits()]).toEqual([1, [WAITS]]);
  });

  test.each<[string, PartOptions, PartOptions, unknown]>([
    ["its provider", { gives: "D" }, { needs: ["D"] }, { d: "d1" }],
    ["one that its every need reaches", { gives: "Tool" }, { host: true }, { tools: ["d"] }],
  ])(
    "a device that is plugged while %s is down, and starts without it, waits after a crash too",
    async (_, gives, needs, reached) => {
      const { created, running, state, crashes, crash, reaches, waits, served, goOn } =
        await crashed({ d: { ...gives, stalls: true } });
      await waitFor(() => state("d") === "resetting");
      await created.write("devices/x.ts", part("x", needs));
      await running.plug(2, slot("./devices/x.ts"));
      expect(state("x")).toBe("online");
      await crash("x");
      await waitFor(() => waits().length === 1);
      expect([state("x"), crashes("x"), served("x")]).toEqual(["resetting", 0, 1]);
      await goOn();
      await waitFor(() => state("x") === "online");
      expect(await reaches("x")).toEqual(reached);
    },
  );

  /** A rack placed by hand of `devices`, from the bottom up, all of which run. */
  const placed = async (devices: Record<string, PartOptions>) => {
    const created = await partsApp(
      apps,
      Object.fromEntries(Object.entries(devices).map(([n, o]) => [`devices/${n}.ts`, part(n, o)])),
    );
    const { running, rec } = await startRack(byHand(Object.keys(devices)), {
      baseDir: created.dir,
    });
    const asked = parts(created, running);
    return {
      ...asked,
      created,
      running,
      rec,
      /** Crashes a device, and returns how many crashes of its count once it serves again. */
      again: async (name: string) => {
        const before = asked.served(name);
        await asked.crash(name);
        await waitFor(() => asked.served(name) === before + 1);
        return asked.crashes(name);
      },
    };
  };

  test("a crash counts only when each device that this one uses, and that such a one uses in turn, has been up since this one last failed", async () => {
    const { again } = await placed({
      d: { gives: "D" },
      e: { needs: ["D"], gives: "E" },
      x: { needs: ["E"] },
    });
    expect(await again("d")).toBe(1);
    expect([await again("x"), await again("x")]).toEqual([0, 1]);
    expect([await again("e"), await again("e")]).toEqual([0, 1]);
    expect([await again("x"), await again("x")]).toEqual([1, 2]);
  });

  test("the first crash of a device that has started again once its provider ran doesn't count either, and the next one does", async () => {
    const { state, crashes, crash, waits, served, goOn } = await crashed({
      x: { needs: ["D"], calls: true },
    });
    await waitFor(() => waits().length === 1);
    await goOn();
    await waitFor(() => state("x") === "online");
    const count = served("x");
    await crash("x");
    await waitFor(() => served("x") === count + 1);
    expect(crashes("x")).toBe(0);
    await crash("x");
    await waitFor(() => served("x") === count + 2);
    expect(crashes("x")).toBe(1);
  });

  test("a crash counts of a device that came into the rack after its provider had crashed and served again", async () => {
    const { created, running, again } = await placed({ d: { gives: "D" } });
    await again("d");
    await created.write("devices/x.ts", part("x", { needs: ["D"] }));
    await running.plug(2, slot("./devices/x.ts"));
    expect(await again("x")).toBe(1);
  });

  test("a hot swap of a provider keeps it up, so a crash after it counts, and one after a cold swap doesn't", async () => {
    const { created, running, again } = await placed({ d: { gives: "D" }, x: { needs: ["D"] } });
    await created.write("devices/d.ts", part("d", { v: 2, gives: "D" }));
    await running.swap("d");
    expect(await again("x")).toBe(1);
    await created.write("devices/d.ts", part("d", { v: 3, gives: "D", cold: true }));
    await running.swap("d");
    expect([await again("x"), await again("x")]).toEqual([1, 2]);
  });

  test("a device that crashes with each of four others that it uses serves on", async () => {
    const letters = ["B", "D", "E", "P"] as const;
    const four = Object.fromEntries(
      letters.map((letter): [string, PartOptions] => [
        `p-${letter}`.toLowerCase(),
        { gives: letter },
      ]),
    );
    const { again, state } = await placed({ ...four, x: { needs: [...letters] } });
    for (const name of Object.keys(four))
      expect([await again(name), await again("x")]).toEqual([1, 0]);
    expect(state("x")).toBe("online");
  });

  test("a device that is plugged is no reason for a crash of a host that started before", async () => {
    const { created, running, again, reaches } = await placed({ x: { host: true } });
    await created.write("devices/d.ts", part("d", { gives: "Tool" }));
    await running.unplug("x");
    await running.plug(2, slot("./devices/x.ts"));
    await running.plug(1, slot("./devices/d.ts"));
    expect(await reaches("x")).toEqual({ tools: ["d"] });
    expect(await again("x")).toBe(1);
  });

  test("after a crash of a device whose provider has served since it started, the next start comes at once, though that one is down again", async () => {
    const { created, state, crashes, crash, waits, served, goOn } = await crashed({
      x: { needs: ["D"] },
    });
    await waitFor(() => served("x") === 2);
    await goOn();
    await waitFor(() => served("d") === 2);
    await created.write("stall", "");
    await crash("d");
    await crash("x");
    await waitFor(() => served("x") === 3);
    expect([state("d"), crashes("x"), waits()]).toEqual(["resetting", 0, []]);
    await goOn();
  });

  test("a start that fails counts as no crash when its provider was down as it began, and when that one is down as it fails", async () => {
    const { created, rec, state, crashes, crash, reaches, waits, served, goOn } = await crashed({
      x: { needs: ["D"], waits: true },
    });
    /** Until as many instances of `x` have waited in their `powerOn`, where they can crash. */
    const held = (count: number) =>
      waitFor(
        () => rec.logs.filter((e) => e.device === "x" && e.message === "held").length === count,
      );
    await held(1);
    await goOn();
    await waitFor(() => served("d") === 2);
    await crash("x");
    await held(2);
    expect([crashes("x"), waits()]).toEqual([0, []]);
    await created.write("stall", "");
    await crash("d");
    await waitFor(() => state("d") === "resetting");
    await crash("x");
    await waitFor(() => waits().length > 0);
    expect(crashes("x")).toBe(0);
    await created.write("go", "");
    await goOn();
    await waitFor(() => state("x") === "online");
    expect(await reaches("x")).toEqual({ d: "d1" });
    expect([crashes("x"), waits()]).toEqual([0, [WAITS]]);
  });

  test("a start that fails counts as a crash also when its provider goes down before the failed instance has ended", async () => {
    const { created, rec, state, crash, again } = await placed({
      e: { gives: "E" },
      d: { needs: ["E"], gives: "D", passes: true },
      x: { needs: ["D"], calls: true, blocks: 500, blocksLate: true },
    });
    // A call to `d` fails from then on, though it runs.
    for (let count = 1; count <= 3; count++) await again("e");
    await crash("e");
    await waitFor(() => state("e") === "faulted");
    await crash("x");
    const counted = () =>
      rec.logs.flatMap(({ message, data }) => (message === "x resetting" ? [data] : []));
    // The rack has the error by then, and has ended the thread before it blocked now and then.
    await waitFor(() => existsSync(join(created.dir, "blocks")) || counted().length >= 2);
    await crash("d");
    await waitFor(() => counted().length >= 2);
    expect(counted().slice(0, 2)).toEqual([{ crashes: 1 }, { crashes: 2 }]);
  });

  test("a device whose provider runs, and fails its calls since one that it uses itself is down, waits for that one", async () => {
    const { state, crashes, reaches, waits, goOn } = await crashed({
      e: { needs: ["D"], gives: "E", passes: true },
      x: { needs: ["E"], calls: true },
    });
    // It waits for `e` first when that one isn't back from its own crash as it starts.
    await waitFor(() => waits().at(-1) === WAITS);
    expect([state("e"), state("x"), crashes("x")]).toEqual(["online", "resetting", 0]);
    await goOn();
    await waitFor(() => state("x") === "online");
    expect(await reaches("x")).toEqual({ e: "e1" });
  });

  test("a device that needs two others waits until both run, and the log names those for which it waits", async () => {
    const { created, state, crashes, crash, reaches, waits, served, goOn } = await crashed({
      e: { gives: "E", waits: true },
      x: { needs: ["D", "E"], calls: true },
    });
    await waitFor(() => waits().length === 1);
    await created.write("go", "");
    await waitFor(() => served("e") === 2);
    await rm(join(created.dir, "go"));
    await crash("e");
    await waitFor(() => waits().length === 2);
    const both = "x waits for d, e before it starts again";
    expect(waits()).toEqual([both, both]);
    await goOn();
    await waitFor(() => state("d") === "online");
    expect([state("e"), state("x")]).toEqual(["resetting", "resetting"]);
    await created.write("go", "");
    await waitFor(() => state("x") === "online");
    expect(await reaches("x")).toEqual({ d: "d1", e: "e1" });
    expect([crashes("x"), waits().length]).toEqual([0, 2]);
  });

  // @doc docs/reference/limits.md#supervision-and-history
  test("a device that waits starts again after hookTimeout, while its provider is still down", async () => {
    const { created, state, crashes, waits } = await crashed(
      { x: { needs: ["D"], waits: true } },
      { hookTimeout: 800 },
    );
    await waitFor(() => waits().length === 1);
    await created.write("go", "");
    await waitFor(() => state("x") === "online");
    expect([state("d"), crashes("x"), waits()]).toEqual(["resetting", 0, [WAITS]]);
  });

  // @doc docs/reference/limits.md#supervision-and-history
  test("a device that waits, and whose start after hookTimeout fails too, waits anew, and that start counts as no crash", async () => {
    const { state, crashes, reaches, waits, goOn } = await crashed(
      { x: { needs: ["D"], calls: true } },
      { hookTimeout: 500 },
    );
    await waitFor(() => waits().length === 2);
    expect([state("x"), crashes("x"), waits()]).toEqual(["resetting", 0, [WAITS, WAITS]]);
    await goOn();
    await waitFor(() => state("x") === "online");
    expect(await reaches("x")).toEqual({ d: "d1" });
  });

  test("a device waits on while a reload is still to replace it, for hookTimeout at most", async () => {
    const hookTimeout = 800;
    const { created, running, rec, state, waits, served, goOn } = await crashed(
      { y: {}, z: {}, x: { needs: ["D"], calls: true } },
      { hookTimeout },
    );
    await waitFor(() => waits().length === 1 && served("y") === 2 && served("z") === 2);
    // Each of the first two fails after hookTimeout, and only then does the turn of `x` come.
    for (const name of ["y", "z"]) {
      await created.write(`devices/${name}.ts`, part(name, { v: 2, waits: true }));
    }
    await created.write("devices/x.ts", part("x", { v: 2, needs: ["D"], calls: true }));
    const reloading = running.reload();
    await waitFor(() => state("y") === "swapping");
    await goOn();
    await waitFor(() => served("x") === 2);
    expect([served("d"), waits()]).toEqual([2, [WAITS]]);
    expect([state("y"), state("z")]).toContain("swapping");
    const at = (message: string) => rec.logs.findLast((e) => e.message === message)?.time ?? 0;
    expect(at("x resetting") - at(WAITS)).toBeGreaterThanOrEqual(hookTimeout - 5);
    expect(steps(await reloading)).toEqual([
      "y hot RACK_HOOK_FAILED",
      "z hot RACK_HOOK_FAILED",
      "x hot",
    ]);
  });

  test("a device doesn't wait on for a reload that leaves it alone", async () => {
    const { created, running, state, waits, served, goOn } = await crashed({
      y: {},
      x: { needs: ["D"], calls: true },
    });
    await waitFor(() => waits().length === 1 && served("y") === 2);
    await created.write("devices/y.ts", part("y", { v: 2, waits: true }));
    const reloading = running.reload();
    await waitFor(() => state("y") === "swapping");
    await goOn();
    await waitFor(() => state("x") === "online");
    expect(state("y")).toBe("swapping");
    await created.write("go", "");
    expect(steps(await reloading)).toEqual(["y hot"]);
  });

  // `n` is to give what `p` gives so far, and the first step of the reload lasts until the app has a
  // file `go`.
  test.each<[string, boolean, PartOptions | undefined, string[]]>([
    ["a device that it is to plug", true, undefined, ["n plug", "p hot"]],
    ["one that it is to replace", true, { v: 2, gives: "E" }, ["c hot", "n hot", "p hot"]],
    [
      "one that it is to replace, in a rack placed by hand",
      false,
      { v: 2, gives: "E" },
      ["c hot", "n hot", "p hot"],
    ],
  ])(
    "a device waits on while a reload is still to turn a need of its to %s",
    async (_, scanned, n, results) => {
      const { created, running, rec, state, reaches, waits, served, goOn } = await crashed(
        {
          ...(n && { c: {}, n: {} }),
          p: { gives: "E" },
          x: { needs: ["D", "E"], calls: true },
        },
        { plan: false },
        scanned
          ? {
              slots: undefined,
              devices: ["./devices"],
              roots: ["d", ...(n ? ["c", "n"] : []), "p", "x"],
            }
          : {},
      );
      const others = n === undefined ? ["p"] : ["c", "n", "p"];
      await waitFor(() => waits().length === 1 && others.every((name) => served(name) === 2));
      const first = n === undefined ? "n" : "c";
      await created.write("devices/p.ts", part("p", { v: 2, gives: "B", stalls: true }));
      await created.write("devices/n.ts", part("n", n ?? { gives: "E", waits: true }));
      if (n) await created.write("devices/c.ts", part("c", { v: 2, waits: true }));
      const reloading = running.reload();
      await waitFor(() => rec.logs.some((e) => e.device === first && e.message === "held"));
      await goOn();
      await waitFor(() => state("d") === "online");
      // For longer than a start takes.
      await Bun.sleep(300);
      expect([state("p"), state("x"), served("x")]).toEqual(["online", "resetting", 1]);
      // It starts once that need has turned, while the next step, for `p`, lasts.
      await created.write("stall", "");
      await created.write("go", "");
      await waitFor(() => state("x") === "online");
      expect(state("p")).toBe("swapping");
      expect(await reaches("x")).toEqual({ d: "d1", e: n ? "n2" : "n1" });
      await goOn();
      expect(steps(await reloading)).toEqual(results);
    },
  );

  // The new `x` does without `p`, which leaves, and goes back to the old one, whose need of `E` then
  // has no provider. The new `q` gives `E`, which that need gets as the reload ends.
  test("a device waits on while a reload without a manifest is still to bring a port for a need of its that has no provider", async () => {
    const created = await partsApp(apps, {
      "devices/d.ts": part("d", { gives: "D", stalls: true }),
      "devices/p.ts": part("p", { gives: "E" }),
      "devices/q.ts": part("q", { gives: "B" }),
      "devices/x.ts": part("x", { needs: ["D", "E"], calls: true }),
    });
    const { running } = await startRack(byHand(["d", "p", "q", "x"]), { baseDir: created.dir });
    const { state, crash, crashes, reaches, waits } = parts(created, running);
    await created.write("devices/x.ts", part("x", { v: 2, needs: ["D"] }));
    const without = rack("test", byHand(["d", "q", "x"]));
    expect(steps(await running.reload(without))).toEqual(["x hot", "p unplug"]);
    await created.write("stall", "");
    for (const name of ["d", "x"]) await crash(name);
    await waitFor(() => waits().length === 1);
    await created.write("devices/x.ts", part("x", { needs: ["D", "E"], calls: true }));
    await created.write("devices/q.ts", part("q", { v: 2, gives: "E", waits: true }));
    const reloading = running.reload();
    await waitFor(() => state("q") === "swapping");
    await rm(join(created.dir, "stall"));
    await waitFor(() => state("d") === "online");
    // For longer than the starts up to the crash limit take.
    await Bun.sleep(300);
    expect([state("q"), state("x"), crashes("x")]).toEqual(["swapping", "resetting", 0]);
    await created.write("go", "");
    expect(steps(await reloading)).toEqual(["q hot"]);
    await waitFor(() => state("x") === "degraded");
    expect(await reaches("x")).toEqual({ d: "d1", e: "q2" });
  });

  // The first reload is to turn a need of `x` from `p` to `q`, whose new version fails, so `x` keeps
  // `p`. The second one has no manifest, so it turns nothing.
  test("a device doesn't wait on for a need that a reload failed to turn before, while another one that turns nothing runs", async () => {
    const created = await partsApp(apps, {
      "devices/d.ts": part("d", { gives: "D", stalls: true }),
      "devices/p.ts": part("p", { gives: "E" }),
      "devices/q.ts": part("q", { gives: "B" }),
      "devices/x.ts": part("x", { needs: ["D", "E"], calls: true }),
      "devices/z.ts": part("z"),
    });
    const spec = (to: string) => {
      const patch: [string, string][] = [["x.e", `${to}.main`]];
      return { ...byHand(["d", "p", "q", "x", "z"]), patch };
    };
    const { running } = await startRack(spec("p"), { baseDir: created.dir });
    const { state, crash, reaches, waits } = parts(created, running);
    await created.write("devices/q.ts", part("q", { v: 2, gives: "E", fails: true }));
    expect(steps(await running.reload(rack("test", spec("q"))))).toEqual([
      "q hot RACK_HOOK_FAILED",
      "x hot RACK_MANIFEST",
    ]);
    await created.write("stall", "");
    for (const name of ["d", "x"]) await crash(name);
    await waitFor(() => waits().length === 1);
    await created.write("devices/z.ts", part("z", { v: 2, waits: true }));
    const reloading = running.reload();
    await waitFor(() => state("z") === "swapping");
    await rm(join(created.dir, "stall"));
    await waitFor(() => state("x") === "online");
    expect(state("z")).toBe("swapping");
    expect(await reaches("x")).toEqual({ d: "d1", e: "p1" });
    await created.write("go", "");
    expect(steps(await reloading)).toEqual(["q hot RACK_HOOK_FAILED", "z hot"]);
  });

  // `p` and `q` exchange what they give. `w` needs what `q` gives so far, so `p` goes first, and the
  // need of `x` turns to `q` before that one gives the port.
  describe.each([
    ["placed by hand", {}],
    ["scanned", { slots: undefined, devices: ["./devices"], roots: ["d", "p", "q", "w", "x"] }],
  ])(
    "a device whose need a reload turned to a port still to come, in a rack that is %s",
    (_, more) => {
      /**
       * @param slow Whether the new `p` or the new `q` starts for as long as there is no file `go`.
       * @param fails Whether the new `q` fails then.
       */
      const turned = async (
        slow: "p" | "q",
        options: StartOptions = {},
        { before = 0, fails = false } = {},
      ) => {
        const started = await crashed(
          {
            p: { gives: "E" },
            q: { gives: "B" },
            w: { needs: ["B"] },
            x: { needs: ["D", "E"], calls: true },
          },
          { plan: false, ...options },
          more,
        );
        const { created, running, rec, state, waits, served, goOn } = started;
        await waitFor(() => waits().length > 0);
        await waitFor(() => ["p", "q", "w"].every((name) => served(name) === 2));
        await Bun.sleep(before);
        await created.write("devices/p.ts", part("p", { v: 2, gives: "B", waits: slow === "p" }));
        const q: PartOptions = { v: 2, gives: "E", waits: slow === "q", fails };
        await created.write("devices/q.ts", part("q", q));
        const reloading = running.reload();
        await waitFor(() => rec.logs.some(({ message }) => message === "x rewired"));
        await goOn();
        await waitFor(() => state("d") === "online");
        return { ...started, reloading };
      };
      const ended = async ({
        created,
        reloading,
        state,
        reaches,
      }: Awaited<ReturnType<typeof turned>>) => {
        await created.write("go", "");
        expect(steps(await reloading)).toEqual(["p hot", "q hot"]);
        await waitFor(() => state("x") === "online");
        expect(await reaches("x")).toEqual({ d: "d1", e: "q2" });
      };

      // While the new `p` starts, its old instance still gives the port.
      test.each(["q", "p"] as const)(
        "waits on until the reload has brought it, while the new %s starts",
        async (slow) => {
          const x = await turned(slow);
          // For longer than the starts up to the crash limit take.
          await Bun.sleep(300);
          expect([x.state(slow), x.state("x"), x.served("x")]).toEqual([
            "swapping",
            "resetting",
            1,
          ]);
          await ended(x);
        },
      );

      // Its wait began before the start of the new `q`, for which the reload waits as long. `q`, which
      // is swapped hot, counts as down until it gives the port.
      test("waits anew after a start that fails for want of it, once hookTimeout has passed, and neither that start counts as a crash nor the first crash once the port is there", async () => {
        const x = await turned("q", { hookTimeout: 1_500 }, { before: 500 });
        const faults = () => x.rec.events.filter((e) => e.type === "fault" && e.device === "x");
        await waitFor(() => faults().length === 3);
        expect([x.state("q"), x.state("x"), x.crashes("x")]).toEqual(["swapping", "resetting", 0]);
        expect(x.waits().at(-1)).toBe("x waits for q before it starts again");
        await ended(x);
        for (const counted of [0, 1]) {
          const before = x.served("x");
          await x.crash("x");
          expect(x.crashes("x")).toBe(counted);
          await waitFor(() => x.served("x") > before);
        }
      });

      // The first one after `d` came back doesn't count, as after any outage.
      test("starts at once as the reload ends without having brought it, and its failed starts count from then on", async () => {
        const x = await turned("q", {}, { fails: true });
        await Bun.sleep(100);
        expect([x.state("x"), x.crashes("x")]).toEqual(["resetting", 0]);
        await x.created.write("go", "");
        // A scanned rack also reports `x`, whose need can't turn as the plan has it.
        const results = steps(await x.reloading).filter((step) => !step.startsWith("x "));
        expect(results).toEqual(["p hot", "q hot RACK_HOOK_FAILED"]);
        await waitFor(() => x.state("x") === "faulted");
        expect(x.crashes("x")).toBe(4);
      });
    },
  );

  // The new `x` runs, a swap of it fails while `d` is down, and `p` and `q` exchange what they give. In
  // the second case, its thread doesn't block, since the hot swap of `q` would wait for that.
  // @decision .agents/decisions/261224_055131-starting-once-providers-run.md#when-the-old-firmware-doesnt-start-either
  test.each<[string, PartOptions]>([
    ["", {}],
    [", also when its start fails only once the port is there", { lingers: 400 }],
  ])(
    "a device on probation doesn't fall back for want of a port that a reload is still to bring%s",
    async (_, late) => {
      const x: PartOptions = { v: 2, needs: ["D", "E"], calls: true, cold: true, ...late };
      const created = await partsApp(apps, {
        "devices/d.ts": part("d", { gives: "D", stalls: true }),
        "devices/p.ts": part("p", { gives: "E" }),
        "devices/q.ts": part("q", { gives: "B" }),
        "devices/w.ts": part("w", { needs: ["B"] }),
        "devices/x.ts": part("x", { ...x, v: 1 }),
      });
      const { running, rec } = await startRack(byHand(["d", "p", "q", "w", "x"]), {
        baseDir: created.dir,
        hookTimeout: 1_500,
      });
      const { state, crash, crashes, reaches, waits } = parts(created, running);
      const firmware = () => running.status().find(({ name }) => name === "x")?.firmware;
      await created.write("devices/x.ts", part("x", x));
      await running.swap("x");
      const second = firmware();
      await created.write("stall", "");
      await crash("d");
      await created.write("devices/x.ts", part("x", { v: 3, fails: true }));
      expect(await codeOf(running.swap("x"))).toBe("RACK_HOOK_FAILED");
      await waitFor(() => waits().length === 1);
      await Bun.sleep(500);
      await created.write("devices/x.ts", part("x", x));
      await created.write("devices/p.ts", part("p", { v: 2, gives: "B" }));
      await created.write("devices/q.ts", part("q", { v: 2, gives: "E", waits: true }));
      await rm(join(created.dir, "lingers"), { force: true });
      const reloading = running.reload();
      await waitFor(() => rec.logs.some(({ message }) => message === "x rewired"));
      await rm(join(created.dir, "stall"));
      // The start that failed as the swap did, and the one once hookTimeout has passed.
      const faults = () => rec.events.filter((e) => e.type === "fault" && e.device === "x");
      if (late.lingers) await waitFor(() => existsSync(join(created.dir, "lingers")));
      else await waitFor(() => faults().length === 2);
      expect([state("d"), state("q"), state("x")]).toEqual(["online", "swapping", "resetting"]);
      await created.write("go", "");
      expect(steps(await reloading)).toEqual(["p hot", "q hot"]);
      await waitFor(() => state("x") === "online");
      expect([firmware(), await reaches("x")]).toEqual([second, { d: "d1", e: "q2" }]);
      expect([faults().length, crashes("x")]).toEqual([2, 0]);
      const events = running.events();
      const port = events.findLastIndex(
        (e) => e.type === "log" && e.device === "q" && e.message === "active",
      );
      const failed = events.findLastIndex((e) => e.type === "fault" && e.device === "x");
      expect(failed > port).toBe(late.lingers !== undefined);
    },
  );

  test("a device whose start fails while all that it uses runs starts again at once, also while a reload is still to replace it", async () => {
    const { created, running, rec, state, crash, waits, served, goOn } = await crashed({
      w: {},
      x: { needs: ["D"], stalls: true },
    });
    await goOn();
    await waitFor(() => served("w") === 2 && served("x") === 2);
    await created.write("devices/w.ts", part("w", { v: 2, waits: true }));
    await created.write("devices/x.ts", part("x", { v: 2, needs: ["D"] }));
    const reloading = running.reload();
    await waitFor(() => state("w") === "swapping");
    await created.write("stall", "");
    const held = () => rec.logs.filter((e) => e.device === "x" && e.message === "held").length;
    // The instance that runs, and then the next one as it starts.
    for (const count of [held() + 1, held() + 2]) {
      await crash("x");
      await waitFor(() => held() === count);
    }
    expect([state("w"), waits()]).toEqual(["swapping", []]);
    await goOn();
    await waitFor(() => state("x") === "online");
    await created.write("go", "");
    expect(steps(await reloading)).toEqual(["w hot", "x hot"]);
  });

  test("a device for which a reload has nothing left but a version that doesn't load starts before the reload has ended", async () => {
    const { created, running, state, waits, served, goOn } = await crashed({
      w: {},
      x: { needs: ["D"], calls: true },
      y: {},
    });
    await waitFor(() => waits().length === 1 && served("w") === 2 && served("y") === 2);
    await created.write("devices/w.ts", part("w", { v: 2, waits: true }));
    await created.write("devices/x.ts", `throw new Error("doesn't load");`);
    await created.write("devices/y.ts", part("y", { v: 2, stalls: true }));
    const reloading = running.reload();
    await waitFor(() => state("w") === "swapping");
    await goOn();
    await waitFor(() => served("d") === 2);
    await created.write("stall", "");
    await created.write("go", "");
    await waitFor(() => state("x") === "online");
    expect(state("y")).toBe("swapping");
    await goOn();
    expect(steps(await reloading)).toEqual(["w hot", "x hot RACK_SWAP_REJECTED", "y hot"]);
  });

  test("a host that waits for a hot-plug device starts once that one has left the rack", async () => {
    const tool = part("d", { gives: "Tool", stalls: true });
    const created = await partsApp(apps, {
      "devices/x.ts": part("x", { host: true, calls: true }),
      "plugins/d.ts": tool,
    });
    const { running } = await startRack(
      { devices: ["./devices"], hotplug: ["./plugins"], roots: ["x"] },
      { baseDir: created.dir, plan: false },
    );
    const { crash, crashes, state, reaches, waits } = parts(created, running);
    expect(await reaches("x")).toEqual({ tools: ["d"] });
    await created.write("stall", "");
    for (const name of ["d", "x"]) await crash(name);
    await waitFor(() => waits().length === 1);
    await rm(join(created.dir, "plugins/d.ts"));
    expect(steps(await running.reload())).toEqual(["d unplug"]);
    await waitFor(() => state("x") === "online");
    expect([crashes("x"), await reaches("x"), waits()]).toEqual([0, { tools: [] }, [WAITS]]);
  });

  test("a host that calls the devices of its every need as it starts waits for one that is down", async () => {
    const { state, crashes, reaches, waits, goOn } = await crashed({
      d: { gives: "Tool", stalls: true },
      x: { host: true, calls: true },
    });
    await waitFor(() => waits().length === 1);
    await goOn();
    await waitFor(() => state("x") === "online");
    expect(await reaches("x")).toEqual({ tools: ["d"] });
    expect([crashes("x"), waits()]).toEqual([0, [WAITS]]);
  });

  test("a provider that crashes as often as the crash limit allows takes a device that needs it as it starts down each time, and for no longer", async () => {
    const { running, rec, state, crashes, crash, reaches, waits, goOn } = await crashed({
      x: { needs: ["D"], calls: true },
    });
    await waitFor(() => waits().length === 1);
    // An instance that waits in its `powerOn` crashes, and then the next one, after which x waits on.
    for (let count = 2; count <= 3; count++) {
      await crash("d");
      await waitFor(() => crashes("d") === count);
    }
    expect(state("x")).toBe("resetting");
    await goOn();
    await waitFor(() => state("x") === "online");
    expect(await reaches("x")).toEqual({ d: "d1" });
    expect([crashes("d"), crashes("x"), waits()]).toEqual([3, 0, [WAITS]]);
    expect(running.status().map((status) => status.state)).toEqual(["online", "online"]);
    expect(rec.logs.filter(({ message }) => message === "x resetting")).toHaveLength(2);
  });

  test("each device of a chain waits for the one that it needs as it starts", async () => {
    const { state, crashes, reaches, waits, goOn } = await crashed({
      e: { needs: ["D"], gives: "E", calls: true },
      x: { needs: ["E"], calls: true },
    });
    await waitFor(() => waits().length === 2);
    expect(waits().sort()).toEqual([
      "e waits for d before it starts again",
      "x waits for e before it starts again",
    ]);
    await goOn();
    await waitFor(() => state("x") === "online");
    expect(await reaches("x")).toEqual({ e: "e1" });
    expect(["d", "e", "x"].map(crashes)).toEqual([1, 0, 0]);
    expect(waits()).toHaveLength(2);
  });

  // Its needs give hundreds of millions of ways from the last device to the first one.
  test("30 devices that each use the five below them, and that all crash, wait and come back without holding up the rack", async () => {
    const letters = ["B", "D", "E", "P", "Tool"] as const;
    const names = Array.from({ length: 30 }, (_, i) => `x${i}`);
    const below = (i: number) => names.slice(Math.max(0, i - 5), i).map((_, k) => i - 1 - k);
    const letter = (i: number) => letters[i % 5] as (typeof letters)[number];
    const created = await partsApp(
      apps,
      Object.fromEntries(
        names.map((name, i) => {
          const needs = below(i).map(letter);
          return [
            `devices/${name}.ts`,
            part(name, { gives: letter(i), needs, calls: true, stalls: i === 0 }),
          ];
        }),
      ),
    );
    const patch = names.flatMap((name, i) =>
      below(i).map((k): [string, string] => [
        `${name}.${letter(k).toLowerCase()}`,
        `${names[k]}.main`,
      ]),
    );
    const { running } = await startRack({ ...byHand(names), patch }, { baseDir: created.dir });
    const { crash, crashes, state, waits } = parts(created, running);
    await created.write("stall", "");
    for (const name of names) await crash(name);
    await waitFor(() => waits().some((message) => message.startsWith("x29 waits for ")));
    await rm(join(created.dir, "stall"));
    await waitFor(() => names.every((name) => state(name) === "online"), 30_000);
    expect(names.map(crashes)).toEqual(names.map((_, i) => (i === 0 ? 1 : 0)));
  }, 60_000);

  test("a device whose provider ends faulted starts again at once, from when on its failed starts count, and a restart of the provider brings both back", async () => {
    const { running, state, crashes, crash, reaches, waits, goOn } = await crashed({
      x: { needs: ["D"], calls: true },
      y: { needs: ["D"] },
    });
    await waitFor(() => waits().length > 0);
    for (let count = 2; count <= 4; count++) {
      await crash("d");
      await waitFor(() => crashes("d") === count);
    }
    await waitFor(() => state("x") === "faulted");
    expect([state("d"), crashes("x"), state("y")]).toEqual(["faulted", 4, "online"]);
    expect(waits()).toEqual([WAITS]);
    await goOn();
    expect(steps(await running.restart("d"))).toEqual(["d restart", "x hot", "y hot"]);
    expect(await reaches("x")).toEqual({ d: "d1" });
  });

  // The fallback of `p` takes the port with it that `x` turned to, and `c` has left the rack.
  // @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
  test("a device doesn't wait for one whose port went with a fallback", async () => {
    const created = await partsApp(apps, {
      "devices/c.ts": part("c", { gives: "D" }),
      "devices/p.ts": part("p", { gives: "E", stalls: true }),
      "devices/x.ts": part("x", { needs: ["D"], calls: true }),
    });
    const patched = (names: string[], wire: string) => ({
      ...byHand(names),
      patch: [["x.d", wire]] as [string, string][],
    });
    const { running } = await startRack(patched(["c", "p", "x"], "c.main"), {
      baseDir: created.dir,
    });
    const { state, crash, waits, served } = parts(created, running);
    await created.write("devices/p.ts", part("p", { v: 2, gives: "D" }));
    const edited = await running.reload(rack("test", patched(["p", "x"], "p.main")));
    expect(steps(edited)).toEqual(["p hot", "c unplug"]);
    const count = served("p");
    await crash("p");
    await waitFor(() => served("p") === count + 1);
    expect(state("p")).toBe("degraded");
    await created.write("stall", "");
    for (const name of ["p", "x"]) await crash(name);
    await waitFor(() => state("x") === "faulted");
    expect([state("p"), waits()]).toEqual(["resetting", []]);
    await rm(join(created.dir, "stall"));
  });

  // @decision .agents/decisions/261117_185131-ending-instances.md#stuck-threads
  test("a device starts at once when the sled device for which it waits ends faulted for a stuck thread", async () => {
    const hookTimeout = 800;
    const { rec, crash, waits, goOn } = await crashed(
      { p: { needs: ["D"], gives: "P", calls: true, blocks: 4_000 }, x: { needs: ["P"] } },
      { hookTimeout },
      {
        slots: {
          1: slot("./devices/d.ts"),
          2: slot("./devices/p.ts", { form: "sled" }),
          3: slot("./devices/x.ts"),
        },
      },
    );
    await waitFor(() => waits().includes("p waits for d before it starts again"));
    // Its wait has just begun as the provider ends faulted, so hookTimeout isn't what ends it.
    await crash("x");
    await waitFor(() => waits().includes("x waits for p before it starts again"));
    await goOn();
    const at = (message: string, after = 0) =>
      waitFor(() => rec.logs.find((e) => e.time >= after && e.message.startsWith(message))?.time);
    const faulted = await at("p faulted instead of resetting");
    expect((await at("x resetting", faulted)) - faulted).toBeLessThan(hookTimeout / 3);
  });

  // @decision .agents/decisions/261223_010700-where-devices-sit.md#what-no-order-holds
  describe("and devices need each other in a circle", () => {
    /**
     * A rack in which `p` needs `x`, `x` needs `q`, and `q` needs `p`, with their known-good
     * firmware. The new `x` needed `q` no more, so the new `p` could need `x`, until `x` alone went
     * back.
     *
     * @param q What `q` does beside that. When it gives another letter than `B`, one of `more` gives
     *   `x` that.
     * @param more The devices below the three, or between `q` and `x`.
     */
    const circle = async (
      p: PartOptions,
      q: PartOptions,
      x: PartOptions,
      more: Record<string, PartOptions> = {},
    ) => {
      const files = {
        ...more,
        p: { gives: "P" } as PartOptions,
        q: { gives: "B", ...q, needs: ["P", ...(q.needs ?? [])] } as PartOptions,
        x: { ...x, needs: ["B", ...(x.needs ?? [])], gives: "E" } as PartOptions,
      };
      const created = await partsApp(
        apps,
        Object.fromEntries(Object.entries(files).map(([n, o]) => [`devices/${n}.ts`, part(n, o)])),
      );
      await created.write("go", "");
      const { running, rec } = await startRack(
        { devices: ["./devices"], roots: Object.keys(files) },
        { baseDir: created.dir, plan: false, probation: 1_000 },
      );
      const asked = parts(created, running);
      await created.write("devices/p.ts", part("p", { ...p, v: 2, needs: ["E"], gives: "P" }));
      await created.write("devices/x.ts", part("x", { v: 2, gives: "E" }));
      expect(steps(await running.reload()).sort()).toEqual(["p hot", "x hot"]);
      await asked.crash("x");
      await waitFor(() => running.history("x")[0]?.cause === "fallback");
      await waitFor(() => running.status().every((status) => status.probationUntil === undefined));
      /** Whether each of `devices` has waited: one can log two waits before another logs its first. */
      const waited = (devices: string[]) =>
        devices.every((name) => asked.waits().some((text) => text.startsWith(`${name} waits`)));
      return { created, running, rec, waited, ...asked };
    };

    const names = ["p", "q", "x"];
    /** The devices that the rack began to start again, in this order. */
    const starts = (rec: Recorder) =>
      rec.logs.flatMap(({ message }) => /^(\w+) resetting$/.exec(message)?.[1] ?? []);

    test("they start one at a time, the one that failed first first, and one that fails goes behind the others", async () => {
      const { created, rec, state, crashes, crash, waited } = await circle(
        { calls: true },
        { calls: true },
        { stalls: true },
      );
      await created.write("stall", "");
      for (const name of ["x", "p"]) await crash(name);
      // `q` crashes once the next start of `p` has failed, so that `p` is the one that failed first.
      await waitFor(() => waited(["p"]));
      await crash("q");
      await waitFor(() => waited(["q"]));
      const before = starts(rec).length;
      // Its instance that waits in its `powerOn`, so that it is the last one to fail.
      await crash("x");
      await rm(join(created.dir, "stall"));
      await waitFor(() => names.every((name) => state(name) === "online"));
      expect(starts(rec).slice(before)).toEqual(["p", "q", "x", "p", "q"]);
      expect(names.map(crashes)).toEqual([3, 3, 3]);
    });

    test("one of which a provider has come back starts before one that failed first", async () => {
      const { created, rec, state, crashes, crash, waits } = await circle(
        { calls: true, waits: true },
        { calls: true },
        { stalls: true },
      );
      await rm(join(created.dir, "go"));
      await created.write("stall", "");
      for (const name of ["x", "p", "q"]) await crash(name);
      await waitFor(() => waits().includes("q waits for p before it starts again"));
      await created.write("go", "");
      await waitFor(() => waits().includes("p waits for x before it starts again"));
      const before = starts(rec).length;
      // Its instance that waits in its `powerOn`, so that it is the last one to fail.
      await crash("x");
      await rm(join(created.dir, "stall"));
      await waitFor(() => names.every((name) => state(name) === "online"));
      // Without that, `q` would come before `p` again once `x` runs, and end faulted.
      expect(starts(rec).slice(before)).toEqual(["q", "p", "x", "p", "q"]);
      expect(names.map(crashes)).toEqual([3, 3, 3]);
    });

    test("so does one whose provider came back while its start, which had lacked that one, still ended", async () => {
      const { created, rec, state, crash, waits } = await circle(
        { calls: true, blocks: 400 },
        { calls: true },
        { stalls: true },
      );
      await created.write("stall", "");
      for (const name of ["x", "p"]) await crash(name);
      await waitFor(() => existsSync(join(created.dir, "blocks")));
      await crash("q");
      await waitFor(() => waits().includes("q waits for p before it starts again"));
      const count = starts(rec).length;
      await rm(join(created.dir, "stall"));
      await waitFor(() => names.every((name) => state(name) === "online"));
      expect(starts(rec).slice(count)).toEqual(["p", "q"]);
    });

    // `m` and `n` exchange what they give, and `n`, whose port `q` needs then, is swapped hot.
    test("so does one to which a reload brings a port that it lacked, by a hot swap of its provider", async () => {
      const { created, running, rec, state, crash, waits } = await circle(
        { calls: true },
        { needs: ["D"], calls: true },
        { stalls: true },
        { m: { gives: "D" }, n: { gives: "Tool" }, w: { needs: ["Tool"] } },
      );
      await rm(join(created.dir, "go"));
      await created.write("stall", "");
      for (const name of ["x", "p", "q"]) await crash(name);
      await waitFor(() => waits().includes("q waits for p before it starts again"));
      await created.write("devices/m.ts", part("m", { v: 2, gives: "Tool" }));
      await created.write("devices/n.ts", part("n", { v: 2, gives: "D", waits: true }));
      const reloading = running.reload();
      await waitFor(() => state("n") === "swapping");
      const before = starts(rec).length;
      // Its instance that waits in its `powerOn`, so that it is the last one to fail.
      await crash("x");
      await rm(join(created.dir, "stall"));
      await created.write("go", "");
      // The newer version of `x`, with which the files make no circle, came while `x` started.
      expect(steps(await reloading)).toEqual(["x hot RACK_SWAP_REJECTED", "m hot", "n hot"]);
      await waitFor(() => names.every((name) => state(name) === "online"));
      expect(starts(rec).slice(before)).toEqual(["q", "p", "x", "p", "q"]);
    });

    test("of two of which a provider has come back, the one that lacks no other one starts first", async () => {
      const { created, rec, state, crash, waited } = await circle(
        { stalls: true },
        { calls: true },
        { needs: ["P"], calls: true },
      );
      await created.write("stall", "");
      for (const name of ["p", "x", "q"]) await crash(name);
      await waitFor(() => waited(["q", "x"]));
      const count = starts(rec).length;
      await rm(join(created.dir, "stall"));
      await waitFor(() => names.every((name) => state(name) === "online"));
      expect(starts(rec).slice(count)).toEqual(["q", "x"]);
    });

    test("none of them starts while the one whose turn it is waits for a device outside the circle, and all serve again once that one runs", async () => {
      const { created, rec, state, crashes, crash, waits, waited } = await circle(
        { calls: true },
        { needs: ["D"], calls: ["D"] },
        { calls: true },
        { d: { gives: "D", stalls: true } },
      );
      const before = names.map(crashes);
      await created.write("stall", "");
      for (const name of ["d", "q"]) await crash(name);
      // It uses itself too, through the other two, which run.
      await waitFor(() => waits().includes("q waits for d before it starts again"));
      for (const name of ["x", "p"]) await crash(name);
      await waitFor(() => waited(names));
      const count = starts(rec).length;
      await Bun.sleep(300);
      expect(starts(rec)).toHaveLength(count);
      await rm(join(created.dir, "stall"));
      await waitFor(() => names.every((name) => state(name) === "online"));
      expect(starts(rec).slice(count)).toEqual(["q", "x", "p"]);
      expect(names.map(crashes)).toEqual(before);
    });

    test("none starts while another one of the circle does, also one that uses that one only through a third", async () => {
      const { created, rec, state, crash, waits } = await circle(
        { calls: true },
        { waits: true },
        { needs: ["P"], calls: ["B"], stalls: true },
      );
      await rm(join(created.dir, "go"));
      await created.write("stall", "");
      const count = starts(rec).length;
      await crash("q");
      await crash("x");
      await crash("p");
      await waitFor(() => waits().includes("p waits for x before it starts again"));
      await rm(join(created.dir, "stall"));
      await waitFor(() => waits().includes("x waits for q, p before it starts again"));
      await Bun.sleep(300);
      expect(starts(rec).slice(count)).toEqual(["q", "x", "p"]);
      await created.write("go", "");
      await waitFor(() => names.every((name) => state(name) === "online"));
      expect(starts(rec).slice(count + 3)).toEqual(["x", "p"]);
    });

    test("the one whose turn it is starts once the others wait for none outside the circle, though its own wait has begun anew, and its first try from then on doesn't count", async () => {
      // No provider of `q` comes back, since it uses `d` through `m`, which runs.
      const { created, running, rec, state, crashes, crash, waits } = await circle(
        { calls: true },
        { needs: ["D"], calls: ["D"], waits: true },
        { passes: true },
        { d: { gives: "D2", stalls: true }, m: { needs: ["D2"], gives: "D", passes: true } },
      );
      const before = names.map(crashes);
      await created.write("stall", "");
      await crash("d");
      await rm(join(created.dir, "go"));
      await crash("q");
      await crash("p");
      await waitFor(() => waits().includes("p waits for q before it starts again"));
      await created.write("go", "");
      await waitFor(() => waits().some((message) => message.startsWith("q waits for ")));
      await created.write(
        "devices/p.ts",
        part("p", { v: 3, needs: ["E"], gives: "P", fails: true }),
      );
      await expect(running.swap("p")).rejects.toThrow("p3 fails");
      const count = starts(rec).length;
      await rm(join(created.dir, "stall"));
      await waitFor(() => state("p") === "online" && state("q") === "online");
      expect(starts(rec).slice(count)).toEqual(["p", "q", "p"]);
      expect(names.map(crashes)).toEqual(before);
    });

    test("so it does once one of them that started runs, for which another one waited alone", async () => {
      // `x` uses `q` through `m`, which runs.
      const { created, running, rec, state, crash, waits } = await circle(
        { calls: true },
        { gives: "D", waits: true },
        { calls: true, passes: true },
        { m: { needs: ["D"], gives: "B", passes: true } },
      );
      await rm(join(created.dir, "go"));
      for (const name of ["q", "p"]) await crash(name);
      await waitFor(() => waits().includes("p waits for q before it starts again"));
      await crash("x");
      await waitFor(() => waits().includes("x waits for q before it starts again"));
      await created.write(
        "devices/p.ts",
        part("p", { v: 3, needs: ["E"], gives: "P", fails: true }),
      );
      await expect(running.swap("p")).rejects.toThrow("p3 fails");
      const count = starts(rec).length;
      await created.write("go", "");
      await waitFor(() => names.every((name) => state(name) === "online"));
      expect(starts(rec).slice(count)).toEqual(["p", "x", "p"]);
    });

    test("those that fail with each other's calls end faulted, and don't start for ever", async () => {
      const loops = { loops: true };
      const { created, state, crash } = await circle(loops, loops, loops);
      const faulted = () => names.some((name) => state(name) === "faulted");
      await created.write("loop", "");
      // They can come to rest before, when none calls another one while that is down.
      while (!faulted()) {
        await waitFor(() => faulted() || state("x") === "online" || state("x") === "degraded");
        if (!faulted()) await crash("x");
      }
      await waitFor(() => names.every((name) => state(name) === "faulted"));
    });

    test("a crash of one counts though the others were down since it started, unless one outside was", async () => {
      const { created, state, crashes, crash, served } = await circle(
        { stalls: true },
        { needs: ["D"], stalls: true },
        {},
        { d: { gives: "D", stalls: true } },
      );
      const before = crashes("x") as number;
      const again = async (name: string) => {
        const count = served(name);
        await crash(name);
        await waitFor(() => served(name) === count + 1);
      };
      // `q`, which uses `x` through `p`, runs again, and `p` is still down.
      await again("q");
      await created.write("stall", "");
      await crash("p");
      await again("x");
      expect(crashes("x")).toBe(before + 1);
      // `x` uses `d` through `q`, and both are down.
      await crash("d");
      await crash("q");
      await again("x");
      expect([state("d"), state("q"), crashes("x")]).toEqual([
        "resetting",
        "resetting",
        before + 1,
      ]);
      await rm(join(created.dir, "stall"));
    });
  });

  test("a change that takes a device that waits out of the rack, an unplug, and the rack's stop end its wait", async () => {
    const waiting = async () => {
      const started = await crashed({ x: { needs: ["D"], calls: true } });
      await waitFor(() => started.waits().length > 0);
      return started;
    };
    const [left, unplugged, stopped] = [await waiting(), await waiting(), await waiting()];
    expect(steps(await left.running.reload(rack("test", byHand(["d"]))))).toEqual(["x unplug"]);
    await unplugged.running.unplug("x");
    for (const { running } of [left, unplugged]) {
      expect(running.status().map(({ name }) => name)).toEqual(["d"]);
    }
    await stopped.running.stop();
    const starts = ({ rec }: { rec: Recorder }) =>
      rec.logs.filter(({ message }) => message === "x resetting").length;
    expect([left, unplugged, stopped].map(starts)).toEqual([1, 1, 1]);
  });

  test.each([
    ["starts again", part("d", { gives: "D", stalls: true })],
    // It blocks its thread where it would crash.
    [
      "ends after a watchdog bit it",
      part("d", { gives: "D" }).replace("process.exit(7)", "Bun.sleepSync(2_000)"),
    ],
  ])(
    "a program that stops its rack while a device waits for one that %s ends by itself",
    async (_, d) => {
      const created = await partsApp(apps, {
        "devices/d.ts": d,
        "devices/x.ts": part("x", { needs: ["D"], calls: true }),
        "stop.ts": `import { rack, slot, start } from "racku";

const slots = { 1: slot("./devices/d.ts"), 2: slot("./devices/x.ts") };
let waits = false;
const running = await start(rack("test", { slots }), {
  baseDir: import.meta.dir,
  watchdog: 1_000,
  logger: ({ message }) => { waits ||= message.includes(" waits for "); },
});
await Bun.write("stall", "");
for (const [index, name] of ["d", "x"].entries()) {
  await Bun.write("crash-" + name, "");
  while (running.status()[index].state === "online") await Bun.sleep(5);
}
while (!waits) await Bun.sleep(5);
await running.stop();
`,
      });
      // It would go on for as long as a wait takes, 30 s unless hookTimeout says otherwise.
      const program = Bun.spawn([process.execPath, "stop.ts"], {
        cwd: created.dir,
        stdio: ["ignore", "ignore", "pipe"],
        timeout: 4_000,
      });
      expect([await new Response(program.stderr).text(), await program.exited]).toEqual(["", 0]);
    },
  );

  // @decision .agents/decisions/261224_055131-starting-once-providers-run.md#operations
  describe("an operation on a device that waits", () => {
    // @decision .agents/decisions/261117_185131-ending-instances.md#stuck-threads
    test("that is to unplug a sled device whose last thread is stuck ends its wait too, though it fails", async () => {
      const x: PartOptions = { needs: ["D"], calls: true, blocks: 4_000 };
      const { running, rec, state, waits, served, goOn } = await crashed(
        { x },
        { hookTimeout: 800 },
        { slots: { 1: slot("./devices/d.ts"), 2: slot("./devices/x.ts", { form: "sled" }) } },
      );
      await waitFor(() => waits().length === 1);
      expect(await codeOf(running.unplug("x"))).toBe("RACK_DEVICE_FAULT");
      expect(state("x")).toBe("faulted");
      await goOn();
      await waitFor(() => served("d") === 2);
      const says = () => rec.logs.filter(({ message }) => message.startsWith("x faulted instead"));
      expect([state("x"), says()]).toEqual(["faulted", []]);
    });

    test.each([
      ["hot", false],
      ["cold", true],
    ])(
      "replaces it at once, by a %s swap, and lets it wait on when its new instance can't start either",
      async (_, cold) => {
        const x: PartOptions = { needs: ["D"], calls: true, cold };
        const { created, running, state, crashes, reaches, waits, served, goOn } = await crashed({
          x,
        });
        await waitFor(() => waits().length === 1);
        await created.write("devices/x.ts", part("x", { ...x, v: 2 }));
        expect(await codeOf(running.swap("x"))).toBe("RACK_HOOK_FAILED");
        await waitFor(() => waits().length === 2);
        expect([state("x"), crashes("x")]).toEqual(["resetting", 0]);
        await created.write("devices/x.ts", part("x", { ...x, v: 3, calls: false }));
        await running.swap("x");
        expect([state("d"), state("x"), crashes("x")]).toEqual(["resetting", "online", 0]);
        await goOn();
        await waitFor(() => served("d") === 2);
        expect(await reaches("x")).toEqual({ d: "d1" });
        expect(running.history("x").map(({ mode, ok }) => [mode, ok])).toEqual([
          [cold ? "cold" : "hot", true],
          [cold ? "cold" : "hot", false],
        ]);
      },
    );

    test("also replaces it at once by a reload with its changed file, and by a rollback", async () => {
      const x: PartOptions = { needs: ["D"], calls: true };
      const { created, running, state, crash, waits, served, goOn } = await crashed(
        { x },
        { probation: 0 },
      );
      await waitFor(() => waits().length === 1);
      await created.write("devices/x.ts", part("x", { ...x, v: 2, calls: false }));
      expect(steps(await running.reload())).toEqual(["x hot"]);
      expect([state("d"), state("x")]).toEqual(["resetting", "online"]);
      await goOn();
      await waitFor(() => served("d") === 2);
      await created.write("devices/x.ts", part("x", { ...x, v: 3 }));
      await running.swap("x");
      await created.write("stall", "");
      await crash("d");
      await crash("x");
      await waitFor(() => waits().length === 2);
      await running.rollback("x");
      expect([state("d"), state("x")]).toEqual(["resetting", "online"]);
      expect(running.history("x")[0]).toMatchObject({ cause: "rollback", ok: true });
      await goOn();
    });

    test.each([
      ["placed by hand", {}],
      ["scanned", { slots: undefined, devices: ["./devices"], roots: ["d", "e", "x"] }],
    ])(
      "replaces it too when a reload brings a new file of its provider as well, in a rack that is %s",
      async (_, more) => {
        const x: PartOptions = { needs: ["E"], calls: true };
        const { created, running, state, reaches, waits, served, goOn } = await crashed(
          { e: { needs: ["D"], gives: "E", calls: true }, x },
          { plan: false },
          more,
        );
        await waitFor(() => waits().length === 2);
        await created.write("devices/e.ts", part("e", { v: 2, gives: "E" }));
        await created.write("devices/x.ts", part("x", { ...x, v: 2 }));
        expect(steps(await running.reload())).toEqual(["e hot", "x hot"]);
        expect([state("d"), served("x"), await reaches("x")]).toEqual([
          "resetting",
          2,
          { e: "e2" },
        ]);
        await goOn();
      },
    );

    test("that brings a version which starts without the provider: after a crash of that one, the next start waits, and a fallback from it comes at once", async () => {
      for (const probation of [0, 60_000]) {
        const x: PartOptions = { needs: ["D"] };
        const { created, running, state, crashes, crash, waits, served, goOn } = await crashed(
          { x },
          { probation },
        );
        await waitFor(() => served("x") === 2);
        await created.write("devices/x.ts", part("x", { ...x, v: 2 }));
        await running.swap("x");
        await crash("x");
        if (probation > 0) {
          await waitFor(() => state("x") === "degraded");
          expect([state("d"), waits()]).toEqual(["resetting", []]);
          await goOn();
        } else {
          await waitFor(() => waits().length === 1);
          expect([state("x"), crashes("x")]).toEqual(["resetting", 0]);
          await goOn();
          await waitFor(() => state("x") === "online");
        }
      }
    });

    test("that is refused, since a device that it replaces too starts just then, lets it wait on", async () => {
      const { created, running, state, reaches, waits, served, goOn } = await crashed({
        p: { gives: "E" },
        x: { needs: ["D", "E"], calls: true },
        y: { needs: ["E"], waits: true },
      });
      await waitFor(() => waits().length === 1 && served("p") === 2);
      await created.write("devices/p.ts", part("p", { v: 2, gives: "B" }));
      await created.write("devices/x.ts", part("x", { v: 2, needs: ["D", "B"] }));
      await created.write("devices/y.ts", part("y", { v: 2, needs: ["B"] }));
      const refused = ["p", "x", "y"].map((name) => `${name} cold RACK_SWAP_REJECTED`);
      expect(steps(await running.reload())).toEqual(refused);
      await waitFor(() => waits().length === 2);
      expect([state("x"), state("y")]).toEqual(["resetting", "resetting"]);
      await goOn();
      await created.write("go", "");
      await waitFor(() => state("x") === "online" && state("y") === "online");
      expect(await reaches("x")).toEqual({ d: "d1", e: "p1" });
    });

    // The new `e` needs `d` no more.
    test("that restarts it brings back those that wait for it, which start against it by themselves", async () => {
      const { created, running, state, crashes, reaches, waits, served, goOn } = await crashed({
        e: { needs: ["D"], gives: "E", calls: true },
        x: { needs: ["E"], calls: true },
        y: { needs: ["E"] },
        z: { needs: ["D", "E"], calls: true },
      });
      await waitFor(() => waits().length === 3 && served("y") === 2);
      await created.write("devices/e.ts", part("e", { v: 2, gives: "E" }));
      expect(steps(await running.restart("e"))).toEqual(["e restart", "y hot"]);
      await waitFor(() => state("x") === "online");
      expect([state("d"), crashes("x"), state("z")]).toEqual(["resetting", 0, "resetting"]);
      expect([await reaches("x"), await reaches("y")]).toEqual([{ e: "e2" }, { e: "e2" }]);
      await goOn();
      await waitFor(() => state("z") === "online");
      expect(await reaches("z")).toEqual({ d: "d1", e: "e2" });
    });

    test("a restart brings back a consumer that starts just then once it runs, but none that began to start after the new instance", async () => {
      const created = await partsApp(apps, {
        "devices/d.ts": part("d", { gives: "D", stalls: true }),
        "devices/x.ts": part("x", { needs: ["D"], waits: true }),
        "devices/y.ts": part("y", { needs: ["D"] }),
      });
      await created.write("go", "");
      const { running, rec } = await startRack(byHand(["d", "x", "y"]), { baseDir: created.dir });
      const { crash, reaches, served } = parts(created, running);
      const held = (name: string) =>
        waitFor(() => rec.logs.some((e) => e.device === name && e.message === "held"));
      await rm(join(created.dir, "go"));
      await crash("x");
      await held("x");
      await created.write("stall", "");
      const restarting = running.restart("d");
      await held("d");
      await crash("y");
      await waitFor(() => served("y") === 2);
      await rm(join(created.dir, "stall"));
      await waitFor(() => served("d") === 2);
      await created.write("go", "");
      expect(steps(await restarting)).toEqual(["d restart", "x hot"]);
      expect([await reaches("x"), await reaches("y")]).toEqual([{ d: "d1" }, { d: "d1" }]);
    });

    test("a restart leaves a consumer to its own start that began while the restart replaced another one", async () => {
      const created = await partsApp(apps, {
        "devices/d.ts": part("d", { gives: "D" }),
        "devices/x.ts": part("x", { needs: ["D"], stalls: true }),
        "devices/y.ts": part("y", { needs: ["D"], waits: true }),
      });
      await created.write("go", "");
      const { running, rec } = await startRack(byHand(["d", "x", "y"]), { baseDir: created.dir });
      const { crash, reaches, state } = parts(created, running);
      const held = (name: string) =>
        waitFor(() => rec.logs.some((e) => e.device === name && e.message === "held"));
      await rm(join(created.dir, "go"));
      await created.write("stall", "");
      const restarting = running.restart("d");
      await held("x");
      await crash("y");
      await held("y");
      await rm(join(created.dir, "stall"));
      expect(steps(await restarting)).toEqual(["d restart", "x hot"]);
      expect(state("y")).toBe("resetting");
      await created.write("go", "");
      await waitFor(() => state("y") === "online");
      expect([await reaches("x"), await reaches("y")]).toEqual([{ d: "d1" }, { d: "d1" }]);
    });

    test("a restart waits for hookTimeout at most for all the consumers that start just then, and leaves them to their own starts", async () => {
      const users = ["w", "x", "y", "z"];
      const created = await partsApp(apps, {
        "devices/d.ts": part("d", { gives: "D" }),
        ...Object.fromEntries(
          users.map((name) => [`devices/${name}.ts`, part(name, { needs: ["D"], waits: true })]),
        ),
      });
      await created.write("go", "");
      const { running, rec } = await startRack(byHand(["d", ...users]), {
        baseDir: created.dir,
        hookTimeout: 1_000,
      });
      const { crash, state, reaches } = parts(created, running);
      await rm(join(created.dir, "go"));
      for (const name of users) await crash(name);
      const held = (name: string) =>
        rec.logs.some((e) => e.device === name && e.message === "held");
      await waitFor(() => users.every(held));
      const began = Date.now();
      expect(steps(await running.restart("d"))).toEqual([
        "d restart",
        ...users.map((name) => `${name} hot RACK_SWAP_REJECTED`),
      ]);
      expect(Date.now() - began).toBeLessThan(2_500);
      await created.write("go", "");
      await waitFor(() => users.every((name) => state(name) === "online"));
      for (const name of users) expect(await reaches(name)).toEqual({ d: "d1" });
    });

    describe("so as to go back to its known-good firmware", () => {
      /** A rack whose `x` crashed on probation, and whose known-good firmware waits for `d`. */
      const goingBack = async () => {
        const x: PartOptions = { needs: ["D"], calls: true };
        const created = await partsApp(apps, {
          "devices/d.ts": part("d", { gives: "D", stalls: true }),
          "devices/x.ts": part("x", x),
        });
        const { running } = await startRack(byHand(["d", "x"]), {
          baseDir: created.dir,
          probation: 60_000,
        });
        const asked = parts(created, running);
        await created.write("devices/x.ts", part("x", { ...x, v: 2, calls: false }));
        await running.swap("x");
        await created.write("stall", "");
        for (const name of ["d", "x"]) await asked.crash(name);
        await waitFor(() => asked.waits().length === 1);
        expect(asked.state("x")).toBe("resetting");
        return {
          ...asked,
          created,
          running,
          x,
          records: () => running.history("x").map(({ cause, ok }) => `${cause} ${ok}`),
          goOn: () => rm(join(created.dir, "stall")),
        };
      };

      test("whose new instance doesn't start either has it start that firmware later all the same, and history() keeps the fallback as failed", async () => {
        const { created, running, x, state, crashes, waits, records, goOn } = await goingBack();
        await created.write("devices/x.ts", part("x", { ...x, v: 3 }));
        expect(await codeOf(running.swap("x"))).toBe("RACK_HOOK_FAILED");
        await waitFor(() => waits().length === 2);
        expect([state("x"), crashes("x")]).toEqual(["resetting", 0]);
        await goOn();
        await waitFor(() => state("x") === "online");
        const { firmware, knownGood } = running.status().find(({ name }) => name === "x") ?? {};
        expect(firmware).toBe(`${knownGood}`);
        expect(records()).toEqual(["swap false", "fallback false", "swap true"]);
      });

      // @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#update-history
      test.each<[string, (running: RackHandle) => Promise<unknown>, string]>([
        ["an unplug", (running) => running.unplug("x"), "unplug true"],
        [
          "a reload without it",
          (running) => running.reload(rack("test", byHand(["d"]))),
          "reload true",
        ],
      ])("that is %s leaves no record of the fallback", async (_, leave, record) => {
        const { running, records, waits, served, goOn } = await goingBack();
        await leave(running);
        await goOn();
        await waitFor(() => served("d") === 2);
        expect(records()).toEqual([record, "swap true"]);
        expect(waits()).toEqual([WAITS]);
      });
    });

    test("that gives it another provider starts it with that one", async () => {
      const { running, state, reaches, waits, goOn } = await crashed(
        { c: { gives: "D" }, x: { needs: ["D"], calls: true } },
        {},
        { patch: [["x.d", "d.main"]] },
      );
      await waitFor(() => waits().length === 1);
      expect(waits()).toEqual([WAITS]);
      const edited = {
        ...byHand(["d", "c", "x"]),
        patch: [["x.d", "c.main"]] as [string, string][],
      };
      expect(steps(await running.reload(rack("test", edited)))).toEqual([]);
      await waitFor(() => state("x") === "online");
      expect([state("d"), await reaches("x")]).toEqual(["resetting", { d: "c1" }]);
      await goOn();
    });
  });
});

// @doc docs/guides/testing.md#crashes-and-hangs
// @doc docs/reference/api.md#the-rack-handle
// @decision .agents/decisions/261119_205416-injected-faults.md#tests
describe("injected faults", () => {
  test("a rack refuses to inject a fault unless it starts with faultInjection", async () => {
    const { running } = await startRack({ slots: { 1: slot("./devices/probe.ts") } });
    expect(await codeOf(running.injectFault("probe", "crash"))).toBe("RACK_SWAP_REJECTED");
    expect(await running.call("probe.probe", "echo", 1)).toBe(1);
    expect(running.status()[0]?.crashes).toBe(0);
  });

  test("a rack refuses a hang while watchdogs are off, an unknown device, and an unknown kind", async () => {
    const { running } = await startRack(
      { slots: { 1: slot("./devices/probe.ts") } },
      { faultInjection: true, watchdog: 0 },
    );
    expect(await codeOf(running.injectFault("probe", "hang"))).toBe("RACK_SWAP_REJECTED");
    expect(await codeOf(running.injectFault("nobody", "crash"))).toBe("RACK_NO_ROUTE");
    expect(await codeOf(running.injectFault("probe", "melt" as "crash"))).toBe(
      "RACK_INVALID_INPUT",
    );
    expect(await running.call("probe.probe", "echo", 1)).toBe(1);
  });

  test("injected crashes beyond the crash limit leave the slot faulted, as real ones do", async () => {
    const { running, rec } = await startRack(
      { slots: { 1: slot("./devices/probe.ts") } },
      { faultInjection: true },
    );
    for (let n = 1; n <= 3; n++) {
      await running.injectFault("probe", "crash");
      await waitFor(() => count(rec, poweredOn) === n);
    }
    await running.injectFault("probe", "crash");
    await waitFor(() => running.status()[0]?.state === "faulted");
    expect(running.status()[0]).toMatchObject({ firmware: null, crashes: 4 });
    expect(await codeOf(running.injectFault("probe", "crash"))).toBe("RACK_LINK_DOWN");
  });
});
