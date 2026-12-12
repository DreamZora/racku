/**
 * Tests for a device's log data, which its Worker host writes in the device's thread, from the
 * values themselves, by the rule of the reported form within 4,096 characters of JSON, and posts
 * as text, or as `cut: true` without data: what the logger, a listener of `subscribe()`, the feed,
 * the text log, and `--log json` get of each kind of data, through a real rack with the device of
 * `fixtures/devices/log-data.ts`; and the device's event-loop watchdog for the work that the
 * budget can't stop.
 *
 * @decision .agents/decisions/261211_073412-device-log-data.md#tests
 * @decision .agents/decisions/261211_073412-device-log-data.md#a-devices-thread-writes-its-log-data
 * @decision .agents/decisions/261211_073412-device-log-data.md#values-that-json-writes-otherwise-than-their-clone
 * @decision .agents/decisions/261211_073412-device-log-data.md#what-each-receiver-gets
 * @decision .agents/decisions/261211_073412-device-log-data.md#failure-modes
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  type EventRecord,
  type LogEntry,
  type RackEvent,
  type RackHandle,
  rack,
  slot,
  start,
} from "racku";
import { formatLogEntry, formatLogJson, oneLine } from "../src/log.ts";
import { errorOf, FIXTURES, useRacks, waitFor } from "./fixtures/app.ts";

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
  });

  test("a proxy whose get trap throws, for which JSON, its text, and its tag all throw: cut", async () => {
    const { entry, event, record } = await logged("throwing-get-trap");
    for (const got of [entry, event, record]) expect(written(got)).toEqual({ cut: true });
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
