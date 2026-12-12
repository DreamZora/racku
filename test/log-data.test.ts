/**
 * Tests for a device's log data, which its Worker host writes in the device's thread, from the
 * values themselves, by the rule of the reported form within 4,096 characters of JSON, and posts
 * as text, or as `cut: true` without data: what the logger, a listener of `subscribe()`, the feed,
 * the text log, and `--log json` get of each kind of data, through a real rack with the device of
 * `fixtures/devices/log-data.ts`; the device's event-loop watchdog for the work that the budget
 * can't stop; and the Worker host's own entries that carry a device's error, which share the
 * bound with the listener's URL.
 *
 * @decision .agents/decisions/261211_073412-device-log-data.md#tests
 * @decision .agents/decisions/261211_073412-device-log-data.md#a-devices-thread-writes-its-log-data
 * @decision .agents/decisions/261211_073412-device-log-data.md#values-that-json-writes-otherwise-than-their-clone
 * @decision .agents/decisions/261211_073412-device-log-data.md#what-each-receiver-gets
 * @decision .agents/decisions/261211_073412-device-log-data.md#failure-modes
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  type EventRecord,
  type LogEntry,
  RackError,
  type RackEvent,
  type RackHandle,
  rack,
  slot,
  start,
} from "racku";
import { writeLogData } from "../src/errors.ts";
import { errorEntryData } from "../src/listeners.ts";
import { formatLogEntry, formatLogJson, oneLine } from "../src/log.ts";
import { errorOf, FIXTURES, type TempApp, tempApp, useRacks, waitFor } from "./fixtures/app.ts";

const startRack = useRacks();

/**
 * Measures the main thread's longest gap between the ticks of a timer of 1 ms, from now until
 * `stop()`.
 */
function gapMeter(): { stop(): number } {
  let last = performance.now();
  let longest = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 1);
  return {
    stop() {
      clearInterval(timer);
      return Math.max(longest, performance.now() - last);
    },
  };
}

/** The kinds whose data takes more than 4,096 characters as JSON, or more work than the budget. */
const BEYOND = [
  ["uint8", "a Uint8Array of 64 MiB"],
  ["float64", "a Float64Array of 64 MiB"],
  ["buffer", "a Buffer of 1 MiB"],
  ["objects", "an array of 2 million objects"],
  ["keys", "an object of 2 million keys"],
  ["bigint", "a bigint of a million bits"],
  ["shared-chain", "a cyclic array of 4,000 references to one chain of arrays 4,000 deep"],
  ["string", "a string of 8 MiB"],
  ["edge-4097", "a string whose JSON takes 4,097 characters"],
] as const;

/**
 * The kinds whose work the main thread's longest gap is measured for: unchecked, their encoding
 * on the main thread took seconds, while the device posted them in milliseconds.
 */
const MEASURED: ReadonlySet<string> = new Set(["uint8", "float64", "shared-chain", "bigint"]);

/** The kinds within the bound, and what the receivers get of each. */
const WITHIN: Array<[kind: string, label: string, data: unknown]> = [
  ["edge-4096", "a string whose JSON takes 4,096 characters", "x".repeat(4_094)],
  [
    "lossy",
    "the kinds that JSON writes with a loss",
    {
      bigint: "12345678901234567890n",
      map: {},
      set: {},
      date: "1970-01-01T00:00:00.000Z",
      nan: null,
      infinite: null,
      negative: 0,
      error: {},
      typed: { 0: 1, 1: 2 },
      pattern: {},
      buffer: {},
      view: {},
      shared: {},
      blob: {},
      file: {},
      holes: [1, null, 3],
    },
  ],
  ["throwing-getter", "an object whose getter throws", "[object Object]"],
  ["throwing-toJSON", "an object whose toJSON throws", "[object Object]"],
  ["throwing-ownKeys-trap", "a proxy whose ownKeys trap throws", "[object Object]"],
  ["throwing-toString", "cyclic data whose toString throws, as its tag", "[object Object]"],
  ["throwing-toString-in-array", "a cyclic array that holds it, as its tag", "[object Array]"],
  ["buffer-3", "a Buffer of three bytes, by its toJSON", { type: "Buffer", data: [1, 2, 3] }],
  [
    "rack-error",
    "a RackError with data, by its own fields, without its message",
    { code: "C", data: { a: 1 }, name: "RackError" },
  ],
  ["toJSON", "an object with a toJSON, as what it returns", "$1.5"],
  ["url", "a URL, which couldn't be cloned, as its text", "http://a/b"],
  ["headers", "Headers, as an object of their fields", { a: "b" }],
  ["method", "an object with a method, as its other members", { a: 1 }],
  ["proxy", "a proxy, through its traps", { a: 1 }],
  ["weak-map", "a WeakMap", {}],
  ["own-text", "cyclic data whose String() is its own, as that text", "a node"],
  [
    "fields",
    "a RegExp, a typed array, a DataView, an ArrayBuffer, a SharedArrayBuffer, a Blob, and an Error with fields of their own, with them",
    {
      pattern: { x: 1 },
      typed: { 0: 0, 1: 0, x: 1 },
      view: { x: 1 },
      buffer: { x: 1 },
      shared: { x: 1 },
      blob: { x: 1 },
      error: { code: "E" },
      plain: {},
    },
  ],
];

// @doc docs/reference/reports.md#the-log
// @doc docs/reference/reports.md#events
// @doc docs/reference/cli.md#flags-of-rack-start-and-rack-dev
// @doc docs/reference/limits.md#supervision-and-history
// @doc docs/reference/api.md#devices
// @doc docs/reference/api.md#logs
// @doc docs/guides/devices.md#the-context
describe("a device's log data through a real rack", () => {
  let running: RackHandle;
  const logs: LogEntry[] = [];
  const heard: RackEvent[] = [];

  beforeAll(async () => {
    running = await start(rack("test", { slots: { 1: slot("./devices/log-data.ts") } }), {
      baseDir: FIXTURES,
      logger: (entry) => logs.push(entry),
    });
    running.subscribe((event) => {
      if (event.type === "log" && event.device === "log-data") heard.push(event);
    });
  });
  afterAll(() => running.stop());

  /**
   * Has the device log data of `kind`, and returns what the logger, the listener, and the feed
   * got of it, once each has it. The device answers the call once `ctx.log` returned, and then
   * serves on.
   */
  async function logged(kind: string): Promise<{
    entry: LogEntry;
    event: RackEvent;
    record: EventRecord;
  }> {
    // `null`, or what ctx.log threw.
    expect(await running.call("log-data.logs", "log", kind)).toBeNull();
    const ofKind = (each: { type?: string; device?: string; message?: string }) =>
      each.device === "log-data" && each.message === kind;
    const entry = await waitFor(() => logs.find(ofKind));
    const event = await waitFor(() => heard.find(ofKind));
    const record = await waitFor(() =>
      running.events().find((each) => each.type === "log" && ofKind(each)),
    );
    expect(await running.call("log-data.logs", "ping", undefined)).toBe("pong");
    return { entry, event, record };
  }

  /** The fields of a log entry, an event, or a record, past those that every entry has. */
  function written(got: object): { data?: unknown; cut?: unknown } {
    const { data, cut } = got as { data?: unknown; cut?: unknown };
    return {
      ...("data" in got ? { data } : {}),
      ...("cut" in got ? { cut } : {}),
    };
  }

  test.each(BEYOND)(
    "%s: the receivers get none of %s, with cut: true, and the lines say so",
    async (kind) => {
      const gaps = gapMeter();
      const { entry, event, record } = await logged(kind);
      const longest = gaps.stop();
      for (const got of [entry, event, record]) expect(written(got)).toEqual({ cut: true });
      expect(formatLogEntry(entry)).toBe(`[log-data] info ${kind} (data cut)`);
      expect(JSON.parse(formatLogJson(entry))).toEqual({
        time: entry.time,
        level: "info",
        device: "log-data",
        message: kind,
        cut: true,
      });
      // A loose guard of the work that the device's thread does now: unchecked, the encoding of
      // 4,000,000 bytes held the main thread for 3.5 s.
      if (MEASURED.has(kind)) expect(longest).toBeLessThan(1_000);
    },
    30_000,
  );

  test.each(WITHIN)(
    "%s: the receivers get %s, as the rule writes it, and the lines write it",
    async (kind, _label, data) => {
      const { entry, event, record } = await logged(kind);
      for (const got of [entry, event]) expect(written(got)).toEqual({ data });
      const json = JSON.stringify(data);
      // A record of the feed holds 4,096 characters at most, its other fields included, so the feed
      // cuts the record of data that takes them all, by its own bound.
      if (kind === "edge-4096") expect(written(record)).toEqual({ cut: true });
      else expect(written(record)).toEqual({ data });
      // A string that the rule wrote, such as the text of cyclic data, in quotes, as any string.
      expect(formatLogEntry(entry)).toBe(`[log-data] info ${kind} ${oneLine(json)}`);
      expect(JSON.parse(formatLogJson(entry))).toEqual({
        time: entry.time,
        level: "info",
        device: "log-data",
        message: kind,
        data,
      });
    },
    30_000,
  );

  test("a function: the entry has no data, no cut, and no note in its message", async () => {
    const { entry, event, record } = await logged("function");
    for (const got of [entry, event, record]) expect(written(got)).toEqual({});
    expect(formatLogEntry(entry)).toBe("[log-data] info function");
    expect(JSON.parse(formatLogJson(entry))).toEqual({
      time: entry.time,
      level: "info",
      device: "log-data",
      message: "function",
    });
  });

  test("a proxy whose get trap throws, for which JSON, its text, and its tag all throw: cut", async () => {
    const { entry, event, record } = await logged("throwing-get-trap");
    for (const got of [entry, event, record]) expect(written(got)).toEqual({ cut: true });
    expect(formatLogEntry(entry)).toBe("[log-data] info throwing-get-trap (data cut)");
    expect(JSON.parse(formatLogJson(entry))).toEqual({
      time: entry.time,
      level: "info",
      device: "log-data",
      message: "throwing-get-trap",
      cut: true,
    });
  });

  // The error that node:fs throws for a missing file has fields of its own, which a clone drops.
  test("the error of a missing file from node:fs: by its own fields, without its message", async () => {
    const { entry } = await logged("missing-file");
    const error = entry.data as Record<string, unknown>;
    expect(error.code).toBe("ENOENT");
    expect(error.syscall).toBe("open");
    expect(typeof error.path).toBe("string");
    expect(typeof error.errno).toBe("number");
    expect("message" in error).toBe(false);
  });
});

// @doc docs/reference/reports.md#the-log
// @doc docs/guides/devices.md#the-context
test("the device's event-loop watchdog bites a toJSON that loops, the rack resets the device, and neither the main thread nor another device is held", async () => {
  const { running, rec } = await startRack(
    {
      slots: {
        1: slot("./devices/log-data.ts", { name: "slow" }),
        2: slot("./devices/log-data.ts", { name: "other" }),
      },
    },
    { watchdog: 1_000 },
  );
  const slow = () => running.status().find((device) => device.name === "slow");
  const gaps = gapMeter();
  // The data's toJSON holds the device's thread for 3 s, inside the call of ctx.log.
  const held = errorOf(running.call("slow.logs", "log", "slow-toJSON"));
  await Bun.sleep(200);
  const asked = performance.now();
  expect(await running.call("other.logs", "ping", undefined)).toBe("pong");
  expect(performance.now() - asked).toBeLessThan(500);
  // Still held, and not bitten yet.
  expect(slow()?.crashes).toBe(0);
  const fault = await waitFor(
    () => rec.events.find((event) => event.type === "fault" && event.device === "slow"),
    10_000,
  );
  expect(fault).toMatchObject({
    reset: true,
    error: { code: "RACK_DEVICE_FAULT", data: { watchdog: "event loop", timeout: 1_000 } },
  });
  expect((await held).code).toBe("RACK_DEVICE_FAULT");
  await waitFor(() => slow()?.state === "online", 10_000);
  expect(slow()?.crashes).toBe(1);
  expect(await running.call("slow.logs", "ping", undefined)).toBe("pong");
  expect(gaps.stop()).toBeLessThan(1_000);
}, 30_000);

/**
 * A device whose listener's handler throws a `RackError` of the kind that the request's path
 * names: `big`, with data beyond the bound; `long`, with a message of 5,000 characters.
 */
const WEB = `import { device, RackError } from "racku";

export default device({
  model: "web",
  async powerOn(ctx) {
    await ctx.serve({
      port: 0,
      fetch: (request) => {
        if (new URL(request.url).pathname === "/big") {
          throw new RackError("WEB_FAILED", "the handler failed", { text: "x".repeat(10_000) });
        }
        throw new RackError("WEB_FAILED", "m".repeat(5_000));
      },
    });
  },
});
`;

/**
 * A device that gives its listener certificates whose `cert` throws a `RackError` with a message
 * of 5,000 characters, so that the Worker host rejects them.
 */
const CERTS = `import { device, RackError } from "racku";

export default device({
  model: "web",
  async powerOn(ctx) {
    const listener = await ctx.serve({ port: 0, fetch: () => new Response("ok") });
    const tls = {
      get cert(): string {
        throw new RackError("CERT_FAILED", "m".repeat(5_000));
      },
      key: "",
    };
    await listener.setTls(tls).catch(() => {});
  },
});
`;

describe("the Worker host's own entries that carry a device's error", () => {
  const apps: TempApp[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.remove()));
  });

  /** The data of the `a request handler failed` entry for a request to `path`, and its record. */
  async function failedRequest(path: string) {
    const created = await tempApp();
    apps.push(created);
    await created.write("devices/web.ts", WEB);
    const { running, rec } = await startRack(
      { slots: { 1: slot("./devices/web.ts") } },
      { baseDir: created.dir },
    );
    const url = rec.panelUrl("web");
    expect((await fetch(new URL(path, url))).status).toBe(500);
    const entry = await waitFor(() =>
      rec.logs.find((each) => each.message === "a request handler failed"),
    );
    const record = await waitFor(() =>
      running
        .events()
        .find((each) => each.type === "log" && each.message === "a request handler failed"),
    );
    return { url, entry, record };
  }

  // @doc docs/reference/reports.md#the-log
  test("a request handler's error whose data is beyond the bound keeps the URL, the code, and the message, and the error's cut: true", async () => {
    const { url, entry, record } = await failedRequest("/big");
    const data = {
      url,
      error: { code: "WEB_FAILED", message: "the handler failed", cut: true },
    };
    for (const got of [entry, record]) {
      expect(got).toMatchObject({ level: "error", device: "web", data });
      expect("cut" in got).toBe(false);
    }
  });

  // @doc docs/reference/reports.md#the-log
  test("a request handler's error whose message takes 5,000 characters keeps the URL, the code, and the start of the message, within 4,096 characters", async () => {
    const { url, entry } = await failedRequest("/long");
    const data = entry.data as { url: string; error: Record<string, unknown> };
    expect(data.url).toBe(url);
    expect(data.error.code).toBe("WEB_FAILED");
    expect(data.error.cut).toBe(true);
    expect("data" in data.error).toBe(false);
    const message = data.error.message as string;
    expect(message).toMatch(/^m+…$/);
    expect(JSON.stringify(data).length).toBeLessThanOrEqual(4_096);
    // As much of the message as fits.
    expect(JSON.stringify(data).length).toBeGreaterThan(4_080);
    expect("cut" in entry).toBe(false);
  });

  // @doc docs/reference/reports.md#the-log
  test("a rejection of certificates whose error's message takes 5,000 characters keeps the URL, the code, and the start of the message, within 4,096 characters", async () => {
    const created = await tempApp();
    apps.push(created);
    await created.write("devices/web.ts", CERTS);
    const { rec } = await startRack(
      { slots: { 1: slot("./devices/web.ts") } },
      { baseDir: created.dir },
    );
    const entry = await waitFor(() =>
      rec.logs.find((each) => each.message === "certificates rejected"),
    );
    expect(entry).toMatchObject({ level: "error", device: "web" });
    expect("cut" in entry).toBe(false);
    const data = entry.data as { url: string; error: Record<string, unknown> };
    expect(data.url).toBe(rec.panelUrl("web"));
    expect(data.error.code).toBe("CERT_FAILED");
    expect(data.error.cut).toBe(true);
    expect(data.error.message).toMatch(/^m+…$/);
    expect(JSON.stringify(data).length).toBeLessThanOrEqual(4_096);
    // As much of the message as fits.
    expect(JSON.stringify(data).length).toBeGreaterThan(4_080);
  });

  // The function that makes the data of such an entry, which racku's entry points don't export.
  test("the URL of such an entry is cut to 1,024 characters, and its error keeps its code and the start of its message", () => {
    const url = `http://127.0.0.1:8080/${"p".repeat(2_000 - 22)}`;
    expect(url).toHaveLength(2_000);
    const data = errorEntryData(url, new RackError("WEB_FAILED", "m".repeat(5_000)));
    expect(data.url).toBe(`${url.slice(0, 1_023)}…`);
    expect(data.error.code).toBe("WEB_FAILED");
    expect(data.error.cut).toBe(true);
    expect(data.error.message).toMatch(/^m+…$/);
    expect(data.error.message.length).toBeGreaterThan(2_000);
    const text = JSON.stringify(data);
    expect(text.length).toBeLessThanOrEqual(4_096);
    // The Worker host writes it as it is: the entry keeps its data, and carries no cut.
    expect(writeLogData(data)).toEqual({ data: text });
    // A URL that fits stays whole.
    const short = errorEntryData("http://127.0.0.1:8080/", new RackError("WEB_FAILED", "m"));
    expect(short).toEqual({
      url: "http://127.0.0.1:8080/",
      error: { code: "WEB_FAILED", message: "m" },
    });
  });
});
