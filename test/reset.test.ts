/**
 * Tests for crash detection and automatic resets.
 *
 * @decision .agents/decisions/261116_024226-backplane-links.md#faults-and-resets
 * @decision .agents/decisions/261115_222025-p0-api-details.md#resets
 */
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RackEvent, type RackHandle, slot } from "racku";
import {
  Cli,
  codeOf,
  FIXTURES,
  LATE_ERROR_CODE,
  type Recorder,
  tempApp,
  useControlDir,
  useRacks,
  waitFor,
} from "./fixtures/app.ts";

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
  // an uncaught exception ends code 0 with Bun 1.4.4 and 1.4.5, the fifth Bun bug under watch, and
  // code 1 with 1.5.0; outside bun test, the code is 1 with each, as the test under rack start
  // below holds. In Bun's default mode, a late rejection that nothing handles gives code 0 and 1
  // likewise, in a bun test process and outside it, and process.exit(3) gives code 3. Bun's report
  // of an error quotes the lines around it, which can hold another error's text, so its own line
  // names it. What a chassis device's crashes name, test/chassis.test.ts checks: "a crash by %s
  // resets a chassis device, with the detail of a sled crash".
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261216_032223-watching-a-fifth-bun-bug.md#what-racku-does
  test.each([
    ["an uncaught exception", LATE_ERROR_CODE, "throw", "error: thrown on purpose"],
    ["a rejection that nothing handles", LATE_ERROR_CODE, "reject", "error: rejected on purpose"],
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
  // uncaught exception ends exits with code 1 there, and a device's own process listeners take its
  // errors, where in a test's own process Bun's test runner calls neither listener, up to 1.5.0,
  // and gives code 0 with 1.4.4 and 1.4.5, as the bench's test of the same device and the test
  // above hold.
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
