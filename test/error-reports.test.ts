/**
 * Tests for the errors that a rack's reports hold, in their reported form: `status()`,
 * `history()`, `events()`, the events of `subscribe()`, and the results of operations, whatever a
 * device's error holds, within the bound, as objects of each reader's own; while the errors that
 * operations throw keep the device's data, and the log line up to 16,384 characters of their
 * message, which holds a build failure of tens of errors whole. The device of
 * `test/fixtures/devices/error-data.ts` throws the data of the kind that its configuration names.
 *
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#tests
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#where-the-reported-form-applies
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#errors-thrown-to-callers
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#fresh-objects
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#failure-modes
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#tests
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  type EventRecord,
  type LogEntry,
  type RackEvent,
  type RackHandle,
  type ReportedError,
  slot,
} from "racku";
import { formatLogEntry, formatLogJson } from "../src/log.ts";
import {
  Cli,
  CONTROL_DIR,
  errorOf,
  FIXTURES,
  type TempApp,
  tempApp,
  useControlDir,
  useRacks,
  waitFor,
} from "./fixtures/app.ts";

const startRack = useRacks();
useControlDir();

// The racks with an endpoint put it in the runtime directory that useControlDir() removes.
let savedRuntime: string | undefined;
beforeAll(() => {
  savedRuntime = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = CONTROL_DIR;
});
afterAll(() => {
  if (savedRuntime === undefined) delete process.env.XDG_RUNTIME_DIR;
  else process.env.XDG_RUNTIME_DIR = savedRuntime;
});

const apps: TempApp[] = [];
const processes: Cli[] = [];
afterEach(async () => {
  delete process.env.RACKU_TEST_FORGER;
  await Promise.all(processes.splice(0).map((cli) => cli.stop()));
  await Promise.all(apps.splice(0).map((app) => app.remove()));
});

function run(args: string[], cwd: string): Cli {
  const cli = new Cli(args, cwd);
  processes.push(cli);
  return cli;
}

/** An app with the fixture devices, whose files a test may change. */
async function app(): Promise<TempApp> {
  const created = await tempApp(["connectors.ts", "devices"], FIXTURES);
  apps.push(created);
  return created;
}

/** The events that a rack delivered to a listener, which the test reads later. */
function listen(running: RackHandle): RackEvent[] {
  const events: RackEvent[] = [];
  running.subscribe((event) => events.push(event));
  return events;
}

/** The swap events among `events`. */
function swaps(
  events: readonly (RackEvent | EventRecord)[],
): Extract<RackEvent, { type: "swap" }>[] {
  return events.filter((event) => event.type === "swap") as Extract<RackEvent, { type: "swap" }>[];
}

/**
 * Checks that every report of a rack, and the events that a listener got, are JSON within their
 * bounds, and returns them.
 */
function reports(running: RackHandle, events: readonly RackEvent[]) {
  const status = running.status();
  const history = running.history();
  const feed = running.events();
  for (const report of [status, history, feed, events]) {
    expect(() => JSON.stringify(report)).not.toThrow();
  }
  const errors: ReportedError[] = [
    ...status.flatMap((device) => (device.error === undefined ? [] : [device.error])),
    ...history.flatMap((record) => (record.error === undefined ? [] : [record.error])),
    ...events.flatMap((event) =>
      "error" in event && event.error !== undefined ? [event.error] : [],
    ),
  ];
  for (const error of errors) expect(JSON.stringify(error).length).toBeLessThanOrEqual(4_096);
  for (const record of feed) expect(JSON.stringify(record).length).toBeLessThanOrEqual(4_096);
  return { status, history, feed };
}

/** The data, or the cut, that the reports hold of each kind of the fixture device. */
const KINDS: Array<[kind: string, data: unknown]> = [
  ["bigint", { count: "12345678901234567890n" }],
  ["boxed-bigint", { count: "12345678901234567890n" }],
  ["huge-bigint", undefined],
  ["cyclic", "[object Object]"],
  ["shared-chain", undefined],
  ["deep", undefined],
  ["millions", undefined],
  ["wide", undefined],
  ["bytes", undefined],
  ["floats", undefined],
  ["long", undefined],
  [
    "lossy",
    {
      map: {},
      set: {},
      date: "1970-01-01T00:00:00.000Z",
      pattern: {},
      buffer: {},
      view: {},
      error: {},
      typed: { 0: 1, 1: 2 },
      nan: null,
      infinite: null,
      negative: 0,
      holes: [1, null, 3],
    },
  ],
];

describe("the reports of a failed swap", () => {
  // @doc docs/reference/reports.md#status
  // @doc docs/reference/reports.md#history
  // @doc docs/reference/reports.md#errors-in-reports
  // @doc docs/reference/limits.md#supervision-and-history
  // @doc docs/guides/devices.md#data-and-errors
  test.each(KINDS)(
    "hold the reported form of an error whose data is %s, and the rejection the data as it came",
    async (kind, data) => {
      const { running } = await startRack({
        slots: {
          1: slot("./devices/error-data.ts", {
            name: "data",
            config: { failAt: "deactivate", kind },
          }),
        },
      });
      const events = listen(running);
      const failed = await errorOf(running.swap("data"));
      expect([failed.code, failed.message]).toEqual([
        "RACK_HOOK_FAILED",
        "deactivate failed with data",
      ]);
      const expected: ReportedError =
        data === undefined
          ? { code: "RACK_HOOK_FAILED", message: "deactivate failed with data", cut: true }
          : { code: "RACK_HOOK_FAILED", message: "deactivate failed with data", data };
      const { status, history, feed } = reports(running, events);
      expect(status[0]?.state).toBe("degraded");
      expect(status[0]?.error).toEqual(expected);
      expect(history[0]).toMatchObject({ device: "data", ok: false });
      expect(history[0]?.error).toEqual(expected);
      expect(swaps(events).at(-1)?.error).toEqual(expected);
      const record = swaps(feed).at(-1);
      expect(record?.error).toEqual(expected);
      // A record carries cut: true whenever its error does.
      expect(record).toMatchObject(data === undefined ? { cut: true } : {});
      // The error that the swap threw keeps the device's data as the Worker replied it.
      const thrown = failed.data as Record<string, unknown>;
      if (kind === "bigint") expect(thrown.count).toBe(12345678901234567890n);
      if (kind === "boxed-bigint")
        expect(BigInt.prototype.valueOf.call(thrown.count)).toBe(12345678901234567890n);
      if (kind === "huge-bigint") expect(thrown.count).toBe(2n ** 4_000_000n);
      if (kind === "cyclic") expect(thrown.self).toBe(thrown);
      if (kind === "bytes") expect((failed.data as Uint8Array).byteLength).toBe(64 * 1024 * 1024);
      if (kind === "lossy") {
        // What JSON writes with a loss stays whole in the rejection.
        const lossy = failed.data as Record<string, unknown>;
        expect(lossy.map).toEqual(new Map([[1, 2]]));
        expect(lossy.date).toEqual(new Date(0));
        expect(lossy.typed).toEqual(new Uint8Array([1, 2]));
        expect(lossy.nan).toBeNaN();
      }
    },
    60_000,
  );

  // @doc docs/reference/reports.md#status
  test.each([
    ["1MiB", "a message of 1 MiB"],
    ["controls", "a message full of control characters"],
  ])("hold as much of %s as fits, cut", async (message) => {
    const { running } = await startRack({
      slots: {
        1: slot("./devices/error-data.ts", {
          name: "data",
          config: { failAt: "deactivate", kind: "bigint", message },
        }),
      },
    });
    const events = listen(running);
    const failed = await errorOf(running.swap("data"));
    const { status, history } = reports(running, events);
    const error = status[0]?.error as ReportedError;
    expect(error).toMatchObject({ code: "RACK_HOOK_FAILED", cut: true });
    expect(error.data).toBeUndefined();
    expect(error.message.endsWith("…")).toBe(true);
    expect(failed.message.startsWith(error.message.slice(0, -1))).toBe(true);
    expect(history[0]?.error).toEqual(error);
    // The rejection holds the whole message.
    expect(failed.message.length).toBeGreaterThan(error.message.length);
  });
});

/** The rack of the tests of each operation: the fixture device, armed by a file of its own. */
async function armedRack(created: TempApp) {
  const armed = join(created.dir, "armed");
  const config = { failAt: "activate", kind: "bigint", armed };
  const started = await startRack(
    { slots: { 1: slot("./devices/error-data.ts", { name: "data", config }) } },
    { baseDir: created.dir },
  );
  const events = listen(started.running);
  return {
    ...started,
    events,
    /** Makes the device's next activate throw. */
    arm: () => created.write("armed", "armed"),
    /** Changes the device's code, so that its firmware gets a new hash. */
    edit: async (version: number) => {
      const source = await created.read("devices/error-data.ts");
      await created.write(
        "devices/error-data.ts",
        `${source}\nexport const version = ${version};\n`,
      );
    },
  };
}

/** The reported form of the fixture's error from activate with a bigint, as the reports hold it. */
const ACTIVATE: ReportedError = {
  code: "RACK_HOOK_FAILED",
  message: "activate failed with data",
  data: { count: "12345678901234567890n" },
};

describe("the reports of each failed operation", () => {
  // @doc docs/reference/reports.md#status
  // @doc docs/reference/reports.md#history
  // @doc docs/guides/updates.md#history
  // @doc docs/reference/api.md#the-rack-handle
  // @doc docs/reference/api.md#errors
  // @doc docs/reference/errors.md#rackerror
  test("a failed swap, restart, and rollback hold the reported form, and their rejections the bigint", async () => {
    const created = await app();
    const { running, events, arm, edit } = await armedRack(created);
    await arm();
    const swapped = await errorOf(running.swap("data"));
    expect((swapped.data as { count: unknown }).count).toBe(12345678901234567890n);
    expect(running.status()[0]?.error).toEqual(ACTIVATE);

    await arm();
    const restarted = await errorOf(running.restart("data"));
    expect((restarted.data as { count: unknown }).count).toBe(12345678901234567890n);
    expect(running.history()[0]).toMatchObject({ cause: "restart", ok: false, error: ACTIVATE });

    // A swap to a new build gives the history a firmware to roll back to, and as it succeeds,
    // clears the error of the slot.
    await edit(2);
    await running.swap("data");
    expect(running.status()[0]?.error).toBeUndefined();
    await arm();
    const rolled = await errorOf(running.rollback("data"));
    expect((rolled.data as { count: unknown }).count).toBe(12345678901234567890n);
    const { status, history, feed } = reports(running, events);
    expect(history[0]).toMatchObject({ cause: "rollback", ok: false, error: ACTIVATE });
    expect(status[0]?.error).toEqual(ACTIVATE);
    expect(
      swaps(events)
        .filter((event) => event.error !== undefined)
        .map((e) => e.error),
    ).toEqual([ACTIVATE, ACTIVATE, ACTIVATE]);
    expect(
      swaps(feed)
        .filter((record) => record.error !== undefined)
        .map((r) => r.error),
    ).toEqual([ACTIVATE, ACTIVATE, ACTIVATE]);
  });

  // @doc docs/reference/reports.md#history
  test("a reload's results hold the reported form", async () => {
    const created = await app();
    const { running, events, arm, edit } = await armedRack(created);
    await edit(2);
    await arm();
    const results = await running.reload();
    expect(() => JSON.stringify(results)).not.toThrow();
    expect(results).toEqual([
      {
        device: "data",
        from: expect.any(String),
        to: expect.any(String),
        mode: "hot",
        error: ACTIVATE,
      },
    ]);
    const { history } = reports(running, events);
    expect(history[0]).toMatchObject({ cause: "reload", ok: false, error: ACTIVATE });
  });

  // @doc docs/reference/reports.md#history
  test("a failed plug holds the reported form, of a hook's error and of a file that fails to load", async () => {
    const created = await app();
    const { running, events } = await armedRack(created);
    const config = { failAt: "activate", kind: "bigint" };
    const plugged = await errorOf(
      running.plug(5, slot("./devices/error-data.ts", { name: "plugged", config })),
    );
    expect((plugged.data as { count: unknown }).count).toBe(12345678901234567890n);
    expect(running.history()[0]).toMatchObject({
      device: "plugged",
      cause: "plug",
      ok: false,
      error: ACTIVATE,
    });

    await created.write(
      "devices/broken-load.ts",
      `import { RackError } from "racku";\nthrow new RackError("INIT_FAILED", "broken at load", { count: 12345678901234567890n });\n`,
    );
    const broken = await errorOf(running.plug(7, slot("./devices/broken-load.ts")));
    // A failure to load keeps the device's data at data.cause.data.
    const cause = (broken.data as { cause: { code: string; data: { count: unknown } } }).cause;
    expect([cause.code, cause.data.count]).toEqual(["INIT_FAILED", 12345678901234567890n]);
    const { history } = reports(running, events);
    expect(history[0]?.error).toMatchObject({
      code: "RACK_SWAP_REJECTED",
      data: {
        cause: {
          code: "INIT_FAILED",
          message: "broken at load",
          data: { count: "12345678901234567890n" },
        },
      },
    });
  });

  // @doc docs/reference/reports.md#errors-in-reports
  // @doc docs/reference/errors.md#rackerror
  test("the rejection of start() keeps the device's data, of a hook's error and of a file that fails to load", async () => {
    const config = { failAt: "activate", kind: "bigint" };
    const failed = await errorOf(
      startRack({ slots: { 1: slot("./devices/error-data.ts", { name: "data", config }) } }),
    );
    expect([failed.code, failed.message]).toEqual([
      "RACK_HOOK_FAILED",
      "activate failed with data",
    ]);
    expect((failed.data as { count: unknown }).count).toBe(12345678901234567890n);

    const created = await app();
    await created.write(
      "devices/broken-load.ts",
      `import { RackError } from "racku";\nthrow new RackError("INIT_FAILED", "broken at load", { count: 12345678901234567890n });\n`,
    );
    const broken = await errorOf(
      startRack({ slots: { 1: slot("./devices/broken-load.ts") } }, { baseDir: created.dir }),
    );
    const cause = (broken.data as { cause: { code: string; data: { count: unknown } } }).cause;
    expect([cause.code, cause.data.count]).toEqual(["INIT_FAILED", 12345678901234567890n]);
  });

  // @doc docs/guides/devices.md#data-and-errors
  test("a hook's error of another code is wrapped, without the device's data, in the rejection and the reports", async () => {
    const created = await app();
    const armed = join(created.dir, "armed");
    const config = { failAt: "activate", kind: "bigint", code: "MY_CODE", armed };
    const { running } = await startRack(
      { slots: { 1: slot("./devices/error-data.ts", { name: "data", config }) } },
      { baseDir: created.dir },
    );
    const events = listen(running);
    await created.write("armed", "armed");
    const failed = await errorOf(running.swap("data"));
    const wrapped: ReportedError = {
      code: "RACK_HOOK_FAILED",
      message: "data: activate failed: activate failed with data",
      data: { hook: "activate", cause: { code: "MY_CODE", message: "activate failed with data" } },
    };
    expect([failed.code, failed.message, failed.data]).toEqual([
      wrapped.code,
      wrapped.message,
      wrapped.data,
    ]);
    const { status, history } = reports(running, events);
    expect(status[0]?.error).toEqual(wrapped);
    expect(history[0]?.error).toEqual(wrapped);
  });
});

/** A device file whose build fails with 40 errors, each an import that doesn't resolve. */
const BROKEN_BUILD = `${Array.from(
  { length: 40 },
  (_, index) => `import "./a-module-that-this-app-lacks-${String(index).padStart(2, "0")}.ts";`,
).join("\n")}
import { device } from "racku";
export default device({ model: "error-data" });
`;

describe("a long message of the rack's own", () => {
  // @doc docs/reference/reports.md#history
  // @doc docs/reference/reports.md#events
  // @doc docs/reference/cli.md#operations-of-rack-ctl
  // @doc docs/guides/managing.md#rack-ctl
  // @doc docs/guides/updates.md#history
  test("a swap and a reload to a file with 40 build errors keep the start of the message, cut, and the log its whole", async () => {
    const created = await app();
    const logs: LogEntry[] = [];
    const { running } = await startRack(
      { slots: { 1: slot("./devices/error-data.ts", { name: "data" }) } },
      { baseDir: created.dir, control: true, logger: (entry) => logs.push(entry) },
    );
    await created.write("devices/error-data.ts", BROKEN_BUILD);
    const failed = await errorOf(running.swap("data"));
    expect(failed.code).toBe("RACK_SWAP_REJECTED");
    expect(failed.message.match(/a-module-that-this-app-lacks/g)).toHaveLength(40);
    expect(failed.message.length).toBeGreaterThan(4_096);
    const error = running.history()[0]?.error as ReportedError;
    expect(error.cut).toBe(true);
    expect(error.data).toBeUndefined();
    expect(failed.message.startsWith(error.message.slice(0, -1))).toBe(true);
    expect(JSON.stringify(error).length).toBeLessThanOrEqual(4_096);
    expect(JSON.stringify(error).length).toBeGreaterThan(4_000);
    // The log line holds the whole message, as the text log and --log json print it.
    const line = logs.find((entry) =>
      entry.message.startsWith("swap of data failed: "),
    ) as LogEntry;
    expect(line.message).toBe(`swap of data failed: ${failed.message}`);
    expect(formatLogEntry(line)).toContain(failed.message);
    expect(JSON.parse(formatLogJson(line)).message).toBe(line.message);
    // The feed's records of the swap and of its log line hold 1,024 characters of it, cut.
    const feed = running.events();
    const swap = swaps(feed).at(-1) as Extract<EventRecord, { type: "swap" }>;
    expect(swap.cut).toBe(true);
    expect(swap.error?.cut).toBe(true);
    expect(swap.error?.message).toHaveLength(1_024);
    expect(failed.message.startsWith((swap.error?.message ?? "").slice(0, -1))).toBe(true);
    const logged = feed.findLast(
      (record) => record.type === "log" && record.message.startsWith("swap of data failed: "),
    );
    expect(logged).toMatchObject({ cut: true });
    expect(logged?.type === "log" && logged.message).toHaveLength(1_024);

    // rack ctl prints the start of the message and the line that says that the rack cut it.
    const history = run(["ctl", "history"], created.dir);
    expect(await history.exited()).toBe(0);
    expect(JSON.parse(history.stdout)[0].error).toEqual(error);
    const swapped = run(["ctl", "swap", "data"], created.dir);
    expect(await swapped.exited()).toBe(1);
    expect(swapped.output).toContain(`rack: RACK_SWAP_REJECTED: ${error.message}`);
    expect(swapped.output).toContain(
      "rack: the rack cut this error: it dropped its data, or the end of its message",
    );

    // A reload's result holds the same start, cut.
    const results = await running.reload();
    expect(results[0]?.error).toMatchObject({ code: "RACK_SWAP_REJECTED", cut: true });
    expect(failed.message.startsWith((results[0]?.error?.message ?? "").slice(0, -1))).toBe(true);
  }, 30_000);
});

/** A device whose listener's handler throws an error whose data JSON can't write, a cycle. */
const WEB = `import { device, RackError } from "racku";

export default device({
  model: "web",
  async powerOn(ctx) {
    const loop: Record<string, unknown> = { name: "loop" };
    loop.self = loop;
    await ctx.serve({
      port: 0,
      fetch: () => {
        throw new RackError("WEB_FAILED", "the handler failed", loop);
      },
    });
  },
});
`;

describe("an entry of the Worker host that carries a device's error", () => {
  // The Worker host logs the error of a handler that has no error handler of its own; its data
  // turned all the entry's data into "[object Object]", the URL and the code included.
  test("a request handler's error whose data JSON can't write keeps its code and message in the feed and the logs", async () => {
    const created = await app();
    await created.write("devices/web.ts", WEB);
    const { running, rec } = await startRack(
      { slots: { 1: slot("./devices/web.ts") } },
      { baseDir: created.dir },
    );
    const url = rec.panelUrl("web");
    expect((await fetch(url)).status).toBe(500);
    const data = {
      url,
      error: { code: "WEB_FAILED", message: "the handler failed", data: "[object Object]" },
    };
    const record = await waitFor(() =>
      running.events().find((r) => r.type === "log" && r.message === "a request handler failed"),
    );
    expect(record).toMatchObject({ level: "error", device: "web", data });
    const entry = rec.logs.find((e) => e.message === "a request handler failed") as LogEntry;
    expect(JSON.parse(formatLogJson(entry)).data).toEqual(data);
    expect(formatLogEntry(entry)).toContain("WEB_FAILED");
  });

  // Device code that gives setTls() an option whose getter throws makes the Worker host log the
  // device's own error as it rejects the certificates.
  test("a rejection of certificates whose error holds data that JSON can't write keeps its code and message", async () => {
    const created = await app();
    await created.write(
      "devices/web.ts",
      WEB.replace(
        "    await ctx.serve({",
        `    const tls = {
      get cert(): string {
        throw new RackError("CERT_FAILED", "no certificate", loop);
      },
      key: "",
    };
    const listener = await ctx.serve({`,
      ).replace(
        "    });\n  },\n});",
        "    });\n    await listener.setTls(tls).catch(() => {});\n  },\n});",
      ),
    );
    const { running, rec } = await startRack(
      { slots: { 1: slot("./devices/web.ts") } },
      { baseDir: created.dir },
    );
    const data = {
      url: rec.panelUrl("web"),
      error: { code: "CERT_FAILED", message: "no certificate", data: "[object Object]" },
    };
    const record = await waitFor(() =>
      running.events().find((r) => r.type === "log" && r.message === "certificates rejected"),
    );
    expect(record).toMatchObject({ level: "error", device: "web", data });
    const entry = rec.logs.find((e) => e.message === "certificates rejected") as LogEntry;
    expect(JSON.parse(formatLogJson(entry)).data).toEqual(data);
  });
});

describe("a reply that device code posts ahead of the Worker host", () => {
  // @doc docs/reference/reports.md#status
  // @doc docs/reference/cli.md#operations-of-rack-ctl
  test("a forged failure with a bigint and more than the bound is cut in every report, and rack ctl answers", async () => {
    const created = await app();
    const { running } = await startRack(
      { slots: { 1: slot("./devices/forger.ts") } },
      { baseDir: created.dir, control: true },
    );
    const events = listen(running);
    process.env.RACKU_TEST_FORGER = JSON.stringify({
      replies: {
        activate: {
          ok: false,
          error: {
            code: "RACK_HOOK_FAILED",
            message: "forged",
            data: { count: "<bigint:12345678901234567890>", text: "f".repeat(5_000) },
          },
        },
      },
    });
    const failed = await errorOf(running.swap("forger"));
    expect([failed.code, failed.message]).toEqual(["RACK_HOOK_FAILED", "forged"]);
    expect((failed.data as { count: unknown }).count).toBe(12345678901234567890n);
    const cut: ReportedError = { code: "RACK_HOOK_FAILED", message: "forged", cut: true };
    const { status, history } = reports(running, events);
    expect(status[0]?.error).toEqual(cut);
    expect(history[0]?.error).toEqual(cut);
    for (const op of ["status", "history"]) {
      const ctl = run(["ctl", op], created.dir);
      expect(await ctl.exited()).toBe(0);
      const value = JSON.parse(ctl.stdout) as Array<{ error?: unknown }>;
      expect(value[0]?.error).toEqual(cut);
    }
  });

  // @doc docs/reference/reports.md#status
  test("a forged cut beside a bigint within the bound is dropped: the reports hold the bigint's digits and n, without cut", async () => {
    const { running } = await startRack({ slots: { 1: slot("./devices/forger.ts") } });
    const events = listen(running);
    process.env.RACKU_TEST_FORGER = JSON.stringify({
      replies: {
        activate: {
          ok: false,
          error: {
            code: "RACK_HOOK_FAILED",
            message: "forged",
            data: { count: "<bigint:12345678901234567890>" },
            cut: true,
          },
        },
      },
    });
    await errorOf(running.swap("forger"));
    const whole = {
      code: "RACK_HOOK_FAILED",
      message: "forged",
      data: { count: "12345678901234567890n" },
    };
    const { status, history } = reports(running, events);
    expect(status[0]?.error).toEqual(whole);
    expect(history[0]?.error).toEqual(whole);
    expect(swaps(events).at(-1)?.error).toEqual(whole);
  });
});

describe("fresh objects", () => {
  // @doc docs/reference/reports.md#status
  // @doc docs/reference/reports.md#history
  test("changing what status(), history(), an event, or a result gave changes no later read", async () => {
    const created = await app();
    const { running, arm, edit } = await armedRack(created);
    running.subscribe((event) => {
      // A listener that changes its event's error.
      if (event.type === "swap" && event.error !== undefined) {
        event.error.message = "changed by a listener";
        (event.error.data as Record<string, unknown>).count = 0;
      }
    });
    await edit(2);
    await arm();
    const results = await running.reload();
    const error = results[0]?.error as ReportedError;
    error.message = "changed in a result";
    const status = running.status();
    (status[0]?.error as ReportedError).message = "changed in status";
    const history = running.history();
    (history[0]?.error as ReportedError).message = "changed in the history";
    (history[0] as { ok: boolean }).ok = true;
    for (const read of [running.status()[0]?.error, running.history()[0]?.error]) {
      expect(read).toEqual(ACTIVATE);
    }
    expect(running.history()[0]?.ok).toBe(false);
    expect(swaps(running.events()).at(-1)?.error).toEqual(ACTIVATE);
  });

  // The instance keeps the certificates that its Worker reported, which status() once handed out.
  // @doc docs/reference/reports.md#errors-in-reports
  // @doc docs/reference/api.md#the-rack-handle
  test("each read of status() gets a listener's certificates of its own", async () => {
    const tls = { cert: "certs/one.crt", key: "certs/one.key" };
    const { running } = await startRack({
      slots: { 1: slot("./devices/listener.ts", { config: { tls } }) },
    });
    const read = () => running.status()[0]?.listeners[0]?.certificates ?? [];
    const first = read();
    expect(first).toEqual([{ subject: "CN=one.test", notAfter: expect.any(Number) }]);
    const kept = structuredClone(first);
    (first[0] as { subject: string }).subject = "changed by a reader";
    first.push({ subject: "pushed by a reader", notAfter: 0 });
    expect(read()).toEqual(kept);
  });

  // @doc docs/reference/api.md#the-rack-handle
  test("a listener that changes its event changes nothing that a second listener gets", async () => {
    const created = await app();
    const { running, arm } = await armedRack(created);
    running.subscribe((event) => {
      Object.assign(event, { device: "changed" });
      if (event.type === "swap" && event.error !== undefined) event.error.message = "changed";
    });
    const second = listen(running);
    await running.swap("data");
    await arm();
    await errorOf(running.swap("data"));
    const power = second.filter((event) => event.type === "power");
    expect(power.length).toBeGreaterThan(0);
    expect(power.every((event) => event.device === "data")).toBe(true);
    const [ok, failed] = swaps(second);
    expect(ok).toMatchObject({ device: "data", mode: "hot" });
    expect(ok && "error" in ok).toBe(false);
    expect(failed).toMatchObject({ device: "data", error: ACTIVATE });
  });

  // @doc docs/reference/reports.md#the-log
  test("a logger and a listener that change an entry change neither what the other gets nor the feed's record", async () => {
    const seenByLogger: string[] = [];
    const kept: LogEntry[] = [];
    const logger = (entry: LogEntry) => {
      const error = (entry.data as { error?: ReportedError } | undefined)?.error;
      if (entry.message === "data: deactivate failed" && error !== undefined) {
        seenByLogger.push(error.message);
        error.message = "changed by the logger";
        kept.push(entry);
      }
      // A logger that changes the message of a device's entry.
      if (entry.device === "life" && entry.message === "hook")
        entry.message = "changed by the logger";
    };
    const { running } = await startRack(
      {
        slots: {
          1: slot("./devices/error-data.ts", {
            name: "data",
            config: { failAt: "deactivate", kind: "cyclic" },
          }),
          3: slot("./devices/lifecycle.ts", { name: "life" }),
        },
      },
      { logger },
    );
    const seenByListener: string[] = [];
    running.subscribe((event) => {
      const error =
        event.type === "log"
          ? (event.data as { error?: ReportedError } | undefined)?.error
          : undefined;
      if (
        event.type === "log" &&
        event.message === "data: deactivate failed" &&
        error !== undefined
      ) {
        seenByListener.push(error.message);
        error.message = "changed by a listener";
      }
    });
    // A restart is a cold replacement, whose old instance's deactivate fails without failing it.
    await running.restart("data");
    const original = {
      code: "RACK_HOOK_FAILED",
      message: "deactivate failed with data",
      data: "[object Object]",
    };
    expect(seenByLogger).toEqual([original.message]);
    expect(seenByListener).toEqual([original.message]);
    const keptError = (kept[0]?.data as { error?: ReportedError } | undefined)?.error;
    expect(keptError?.message).toBe("changed by the logger");
    const record = running
      .events()
      .find((r) => r.type === "log" && r.message === "data: deactivate failed");
    expect(record).toMatchObject({ data: { error: original } });
    // The feed keeps the device's entries as the device logged them.
    const hooks = running.events().filter((r) => r.type === "log" && r.device === "life");
    expect(hooks.length).toBeGreaterThan(0);
    expect(hooks.every((r) => r.type === "log" && r.message === "hook")).toBe(true);
  });
});
