/**
 * Tests for the checks of every message from a device's thread where it arrives: the main
 * thread's of each data channel, and a Worker host's of each link and of its own data channel. A
 * message that fails is dropped, with one warning that names its sender, and the receiver serves
 * on; a malformed message no longer crashes another device or ends the rack.
 *
 * The tests reach the other end of a real link or data channel through `devices/taker.ts`, whose
 * code replaces `EventTarget.prototype.addEventListener` before its host listens on them.
 *
 * @decision .agents/decisions/261210_222556-worker-channels.md#what-is-checked-and-where
 * @decision .agents/decisions/261210_222556-worker-channels.md#what-a-failed-check-does
 * @decision .agents/decisions/261210_222556-worker-channels.md#tests
 */
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { type RackHandle, type SlotStatus, slot } from "racku";
import { buildFirmware } from "../src/firmware.ts";
import { Instance, type InstanceHost } from "../src/instance.ts";
import {
  type DataFromWorker,
  type DataToWorker,
  isDataFromWorker,
  isDataToWorker,
  isToConsumer,
  isToProvider,
  type LogNotice,
} from "../src/protocol.ts";
import { STREAM_PIECE, STREAM_WINDOW } from "../src/streams.ts";
import {
  Cli,
  FIXTURES,
  type Recorder,
  type TempApp,
  tempApp,
  useControlDir,
  useRacks,
  waitFor,
} from "./fixtures/app.ts";

const startRack = useRacks();
useControlDir();

// ---- The checks, message by message ----

/** Stands for a field that the message lacks. */
const ABSENT = Symbol("absent");

/** A copy of `message` whose `field` is `value`, or lacks it. */
function withField(message: object, field: string, value: unknown): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...message };
  if (value === ABSENT) delete copy[field];
  else copy[field] = value;
  return copy;
}

/** Copies of `message`, one with each of `values` in `field`. */
const each = (message: object, field: string, values: readonly unknown[]) =>
  values.map((value) => withField(message, field, value));

const ERROR = { code: "RACK_TIMEOUT", message: "orders.orders.place timed out after 30000 ms" };

/** Values of each field read that aren't of its type or range, such as text for a number. */
const BAD = {
  id: [-1, 1.5, 2 ** 53, Number.NaN, Number.POSITIVE_INFINITY, "1", null, ABSENT],
  text: [7, null, ["echo"], ABSENT],
  deadline: [Number.NaN, "soon", null, ABSENT],
  idle: [-1, Number.NaN, Number.NEGATIVE_INFINITY, "30000", null, ABSENT],
  slot: [null, [], ["body"], ["body", 1, 2], [7, 1], ["body", -1], ["body", "1"], "body"],
  ok: ["true", 1, null, ABSENT],
  error: [
    null,
    "failed",
    ["RACK_TIMEOUT", "timed out"],
    { code: 7, message: "seven" },
    { code: "TEST", message: { toString: 1 } },
    { code: "TEST" },
    ABSENT,
  ],
  whole: [-1, 1.5, 2 ** 53, Number.NaN, "3", null, ABSENT],
};

/** Calls as racku makes them: with a deadline, or `Infinity` for one with an input stream. */
const CALL = {
  t: "call",
  id: 1,
  member: "place",
  input: { sku: "A-1" },
  deadline: Date.now() + 30_000,
  idle: 30_000,
};
const CALLS = [
  CALL,
  {
    ...CALL,
    id: 0,
    input: { body: null },
    deadline: Number.POSITIVE_INFINITY,
    stream: ["body", 1],
  },
  { ...CALL, input: null, deadline: Number.POSITIVE_INFINITY, stream: [null, 2] },
  // Its caller set its timeout and its stream timeout to Infinity.
  { ...CALL, deadline: Number.POSITIVE_INFINITY, idle: Number.POSITIVE_INFINITY },
  // A deadline of the caller's clock that has passed long ago.
  { ...CALL, deadline: Number.NEGATIVE_INFINITY, idle: 0 },
  { ...CALL, id: Number.MAX_SAFE_INTEGER },
];

/** Malformed calls, without the `port` of a data channel's. */
const BAD_CALLS = [
  ...each(CALL, "id", BAD.id),
  ...each(CALL, "member", BAD.text),
  ...each(CALL, "deadline", BAD.deadline),
  ...each(CALL, "idle", BAD.idle),
  ...each(CALL, "stream", BAD.slot),
];

const RESULTS = [
  { t: "result", id: 1, ok: true, value: { id: "order-1" } },
  { t: "result", id: 2, ok: true, value: { body: null }, stream: ["body", 1] },
  { t: "result", id: 3, ok: true, value: null, stream: [null, 0] },
  { t: "result", id: 4, ok: false, error: ERROR },
  // An error's data, and fields beyond its code and message, pass unread.
  { t: "result", id: 5, ok: false, error: { ...ERROR, data: { retry: 1 }, cut: true } },
];
const BAD_RESULTS = [
  ...each(RESULTS[0] as object, "id", BAD.id),
  ...each(RESULTS[0] as object, "ok", BAD.ok),
  ...each(RESULTS[0] as object, "stream", BAD.slot),
  ...each(RESULTS[3] as object, "error", BAD.error),
];

const STREAMS = [
  { t: "stream", s: 1, k: "chunk", data: new ArrayBuffer(1) },
  { t: "stream", s: 1, k: "chunk", data: new ArrayBuffer(STREAM_PIECE) },
  { t: "stream", s: 1, k: "end" },
  { t: "stream", s: 1, k: "error", error: ERROR },
  { t: "stream", s: 0, k: "credit", bytes: STREAM_WINDOW },
  { t: "stream", s: 1, k: "credit", bytes: 1 },
  { t: "stream", s: 1, k: "credit", bytes: STREAM_PIECE },
  { t: "stream", s: 1, k: "cancel", error: { ...ERROR, data: { why: "cancelled" } } },
];
const CHUNK = STREAMS[0] as object;
const BAD_STREAMS = [
  ...each(STREAMS[2] as object, "s", BAD.id),
  ...each(STREAMS[2] as object, "k", ["pause", "chunks", 1, null, ABSENT]),
  ...each(CHUNK, "data", [
    ABSENT,
    null,
    "bytes",
    new Uint8Array(1),
    new SharedArrayBuffer(1),
    new ArrayBuffer(0),
    new ArrayBuffer(STREAM_PIECE + 1),
  ]),
  ...each(STREAMS[3] as object, "error", BAD.error),
  ...each(STREAMS[7] as object, "error", BAD.error),
  ...each(STREAMS[4] as object, "bytes", [
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    STREAM_PIECE + 1,
    "1",
    null,
    ABSENT,
  ]),
];

const CANCEL = { t: "cancel", id: 1 };
const SUB = { t: "sub", event: "placed" };
const UNSUB = { t: "unsub", event: "placed" };
const EVENT = { t: "event", event: "placed", payload: { id: "order-1" } };
const HOLD = { t: "hold", token: 3 };
const TAKEN = { t: "taken", count: 256 };

/** Messages that are no messages of any kind. */
const NOT_MESSAGES = [null, undefined, "call", 7, true, [], [{ ...CALL }], { ...CALL, t: "x" }];

/** One message of each kind that racku sends on some channel, by kind. */
const KINDS: Record<string, object> = {
  call: { ...CALL, port: "orders" },
  cancel: CANCEL,
  result: RESULTS[0] as object,
  sub: SUB,
  unsub: UNSUB,
  event: EVENT,
  hold: HOLD,
  taken: TAKEN,
  stream: STREAMS[2] as object,
};

/** The messages of every kind but `kinds`, each with the fields of its kind. */
const otherKinds = (...kinds: string[]) =>
  Object.entries(KINDS)
    .filter(([kind]) => !kinds.includes(kind))
    .map(([, message]) => message);

describe("the checks of what data channels and links carry", () => {
  const checks = [
    {
      name: "a data channel, from the main thread to a Worker",
      check: isDataToWorker,
      passes: [
        ...CALLS.map((call) => ({ ...call, port: "orders", caller: "rack" })),
        CANCEL,
        { ...CANCEL, id: 0 },
        ...STREAMS,
      ],
      fails: [
        ...NOT_MESSAGES,
        ...otherKinds("call", "cancel", "stream"),
        ...BAD_CALLS.map((call) => ({ ...call, port: "orders" })),
        ...each({ ...CALL, port: "orders" }, "port", BAD.text),
        ...each(CANCEL, "id", BAD.id),
        ...BAD_STREAMS,
      ],
    },
    {
      name: "a data channel, from a Worker to the main thread",
      check: isDataFromWorker,
      passes: [...RESULTS, ...STREAMS],
      fails: [...NOT_MESSAGES, ...otherKinds("result", "stream"), ...BAD_RESULTS, ...BAD_STREAMS],
    },
    {
      name: "a link, from a consumer to its provider",
      check: isToProvider,
      passes: [
        ...CALLS,
        // The link names the port of a call, so one that the call carries passes unread.
        { ...CALL, port: 7 },
        CANCEL,
        SUB,
        UNSUB,
        { ...SUB, event: "" },
        HOLD,
        { ...HOLD, token: 0 },
        TAKEN,
        { ...TAKEN, count: 0 },
        { ...TAKEN, count: Number.MAX_SAFE_INTEGER },
        ...STREAMS,
      ],
      fails: [
        ...NOT_MESSAGES,
        ...otherKinds("call", "cancel", "sub", "unsub", "hold", "taken", "stream"),
        ...BAD_CALLS,
        ...each(CANCEL, "id", BAD.id),
        ...each(SUB, "event", BAD.text),
        ...each(UNSUB, "event", BAD.text),
        ...each(HOLD, "token", BAD.whole),
        ...each(TAKEN, "count", BAD.whole),
        ...BAD_STREAMS,
      ],
    },
    {
      name: "a link, from a provider to its consumer",
      check: isToConsumer,
      passes: [...RESULTS, EVENT, { ...EVENT, payload: undefined }, HOLD, ...STREAMS],
      fails: [
        ...NOT_MESSAGES,
        ...otherKinds("result", "event", "hold", "stream"),
        ...BAD_RESULTS,
        ...each(EVENT, "event", BAD.text),
        ...each(HOLD, "token", BAD.whole),
        ...BAD_STREAMS,
      ],
    },
  ];

  for (const { name, check, passes, fails } of checks) {
    describe(name, () => {
      test("every message that racku sends passes, at the edges of each range too, with fields beyond those read", () => {
        for (const message of passes) {
          expect({ message, passes: check(message) }).toEqual({ message, passes: true });
          expect(check({ ...message, extra: { beyond: "the fields read" } })).toBe(true);
        }
      });

      test("each malformed message fails", () => {
        for (const message of fails) {
          expect({ message, passes: check(message) }).toEqual({ message, passes: false });
        }
      });
    });
  }
});

// ---- Malformed messages on real links and data channels ----

/** A provider at the bottom and a consumer above it, both of `devices/taker.ts`. */
const PAIR = {
  slots: {
    1: slot("./devices/taker.ts", { name: "low" }),
    2: slot("./devices/taker.ts", { name: "high", config: { need: true } }),
  },
};

/** The rack's warnings and errors that it dropped a malformed message. */
const malformed = (rec: Recorder) =>
  rec.logs
    .filter((entry) => entry.message.startsWith("dropped a malformed message"))
    .map(({ level, device, message, data }) => ({ level, device, message, data }));

function statusOf(running: RackHandle, name: string): SlotStatus {
  const status = running.status().find((s) => s.name === name);
  if (status === undefined) throw new Error(`the rack has no ${name}`);
  return status;
}

/** Messages that no consumer's host sends its provider. */
const TO_PROVIDER = [
  null,
  "call",
  [CALL],
  { t: "result", id: 1, ok: true, value: null },
  { ...CALL, id: -1, member: "echo" },
  // A provider's host would destructure the slot, and crash.
  { ...CALL, id: 1_000, member: "echo", stream: null },
  { ...CALL, member: 7 },
  { t: "cancel", id: "1" },
  { t: "sub", event: null },
  { t: "hold", token: 1.5 },
  { t: "taken", count: "many" },
  { t: "stream", s: 1, k: "credit", bytes: Number.POSITIVE_INFINITY },
  { t: "stream", s: 1, k: "cancel", error: null },
];

/** Messages that no provider's host sends its consumer. */
const TO_CONSUMER = [
  null,
  "result",
  [],
  { ...CALL, member: "echo" },
  { t: "result", id: 1, ok: false, error: null },
  { t: "result", id: 1, ok: true, value: null, stream: [null] },
  { t: "event", event: 7, payload: null },
  { t: "hold", token: -1 },
  { t: "stream", s: 1, k: "chunk", data: new ArrayBuffer(0) },
  { t: "stream", s: 1, k: "error", error: { code: 7, message: "seven" } },
];

/** Messages that no Worker host sends on its data channel. */
const FROM_WORKER = [
  null,
  "result",
  [],
  { t: "call", id: 1, port: "taker", member: "echo", input: null, deadline: 0, idle: 0 },
  { t: "result", id: 1, ok: false, error: null },
  { t: "result", id: "1", ok: true, value: null },
  { t: "stream", s: 1, k: "credit", bytes: 0 },
];

describe("malformed messages on links", () => {
  // @doc docs/reference/reports.md#the-log
  // @doc docs/reference/limits.md#dropped-messages
  test("a provider whose link carries null and malformed messages stays online with no crash, warns once naming the consumer, and serves later calls", async () => {
    const { running, rec } = await startRack(PAIR);
    expect(await running.call("high.taker", "peer", "before")).toBe("before");
    await running.call("high.taker", "post", { on: "link", messages: TO_PROVIDER });
    await waitFor(() => malformed(rec).length > 0);
    expect(await running.call("high.taker", "peer", "after")).toBe("after");
    await running.call("high.taker", "post", { on: "link", messages: [null] });
    expect(await running.call("high.taker", "peer", "again")).toBe("again");
    // Time for a second warning of the link, which mustn't come.
    await Bun.sleep(50);
    expect(malformed(rec)).toEqual([
      {
        level: "warn",
        device: "low",
        message: "dropped a malformed message from high",
        data: { from: "high" },
      },
    ]);
    expect(statusOf(running, "low")).toMatchObject({ state: "online", crashes: 0 });
    expect(statusOf(running, "high")).toMatchObject({ state: "online", crashes: 0 });
  });

  // @doc docs/reference/reports.md#the-log
  // @doc docs/reference/limits.md#dropped-messages
  test("a consumer whose provider sends null and malformed messages stays online with no crash, warns once naming the provider, and its calls succeed", async () => {
    const { running, rec } = await startRack(PAIR);
    expect(await running.call("high.taker", "peer", "before")).toBe("before");
    await running.call("low.taker", "post", { on: "link", messages: TO_CONSUMER });
    await waitFor(() => malformed(rec).length > 0);
    expect(await running.call("high.taker", "peer", "after")).toBe("after");
    await running.call("low.taker", "post", { on: "link", messages: [null] });
    expect(await running.call("high.taker", "peer", "again")).toBe("again");
    // Time for a second warning of the link, which mustn't come.
    await Bun.sleep(50);
    expect(malformed(rec)).toEqual([
      {
        level: "warn",
        device: "high",
        message: "dropped a malformed message from low",
        data: { from: "low" },
      },
    ]);
    expect(statusOf(running, "high")).toMatchObject({ state: "online", crashes: 0 });
    expect(statusOf(running, "low")).toMatchObject({ state: "online", crashes: 0 });
  });

  // @doc docs/reference/limits.md#dropped-messages
  test("each new link of a device that resets warns once more", async () => {
    const { running, rec } = await startRack(PAIR, { faultInjection: true });
    await running.call("high.taker", "post", { on: "link", messages: [null] });
    await waitFor(() => malformed(rec).length === 1);
    // A reset of the consumer links it again, and the new link has a warning of its own.
    await running.injectFault("high", "crash");
    await waitFor(
      () => statusOf(running, "high").state === "online" && statusOf(running, "high").crashes === 1,
    );
    await running.call("high.taker", "post", { on: "link", messages: [null, null] });
    await waitFor(() => malformed(rec).length === 2);
    expect(await running.call("high.taker", "peer", "after")).toBe("after");
    await Bun.sleep(50);
    expect(malformed(rec).map((entry) => entry.device)).toEqual(["low", "low"]);
    expect(statusOf(running, "low")).toMatchObject({ state: "online", crashes: 0 });
  });
});

describe("malformed messages on data channels", () => {
  // @doc docs/reference/reports.md#the-log
  // @doc docs/reference/limits.md#dropped-messages
  test("the main thread drops what fails on a device's data channel, with one warning that names the device", async () => {
    const { running, rec } = await startRack({ slots: { 1: slot("./devices/taker.ts") } });
    await running.call("taker.taker", "post", { on: "data", messages: FROM_WORKER });
    await running.call("taker.taker", "post", { on: "data", messages: [null] });
    expect(await running.call("taker.taker", "echo", "served")).toBe("served");
    await Bun.sleep(50);
    expect(malformed(rec)).toEqual([
      {
        level: "warn",
        device: "taker",
        message: "dropped a malformed message that the device sent on its data channel",
        data: undefined,
      },
    ]);
    expect(statusOf(running, "taker")).toMatchObject({ state: "online", crashes: 0 });
  });

  // @doc docs/reference/reports.md#the-log
  // @doc docs/reference/limits.md#dropped-messages
  test("a rack started without a pending top-level await runs on when its device's data channel carries null, and a failed result with an error of null for a call in flight", async () => {
    // A rack started from this file would run on in any case, since the test file awaits.
    const program = Bun.spawn([process.execPath, join(FIXTURES, "malformed-data.ts")], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      program.exited,
      new Response(program.stdout).text(),
      new Response(program.stderr).text(),
    ]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    const report = JSON.parse(stdout.trim().split("\n").at(-1) ?? "null") as {
      stalled: unknown;
      waited: number;
      echoed: unknown;
      crashes: unknown;
      warnings: unknown;
    };
    expect(report.stalled).toBe("RACK_TIMEOUT");
    // The call failed at its timeout, of 500 ms, not when the result came.
    expect(report.waited).toBeGreaterThanOrEqual(450);
    expect(report.echoed).toBe("served");
    expect(report.crashes).toBe(0);
    expect(report.warnings).toEqual([
      {
        level: "warn",
        device: "taker",
        message: "dropped a malformed message that the device sent on its data channel",
      },
    ]);
  }, 30_000);

  describe("under rack start", () => {
    const apps: TempApp[] = [];
    const processes: Cli[] = [];

    afterEach(async () => {
      await Promise.all(processes.splice(0).map((cli) => cli.stop()));
      await Promise.all(apps.splice(0).map((app) => app.remove()));
    });

    test("a device whose data channel carries null and a failed result with an error of null leaves the rack serving, and it stops in order with exit code 0", async () => {
      const created = await tempApp(["connectors.ts", "devices"], FIXTURES);
      apps.push(created);
      const messages = [null, { t: "result", id: 1, ok: false, error: null }];
      await created.write(
        "rack.ts",
        `import { rack, slot } from "racku";
import { httpPanel } from "racku/std";

export default rack("malformed", {
  slots: {
    1: slot("./devices/taker.ts", { config: { afterActivate: ${JSON.stringify(messages)} } }),
    3: slot("./devices/web.ts"),
    4: httpPanel({ port: 0, routes: { "/web/*": "web.http" } }),
  },
});
`,
      );
      const cli = new Cli(["start"], created.dir);
      processes.push(cli);
      const url = await cli.panelUrl();
      await cli.waitFor(
        /\[taker\] warn dropped a malformed message that the device sent on its data channel/,
      );
      expect(await (await fetch(new URL("/web/greeting", url))).text()).toBe("hello");
      cli.kill("SIGINT");
      expect(await cli.exited()).toBe(0);
      expect(cli.output).toContain("[rack] info taker powered off");
      expect(cli.output).toContain("[rack] info rack malformed stopped");
      expect(cli.output.match(/dropped a malformed message/g)).toHaveLength(1);
    }, 30_000);
  });

  // @doc docs/reference/reports.md#the-log
  // @doc docs/reference/limits.md#dropped-messages
  test("a malformed message that the rack posts on a host's data channel leaves the device online, and the host logs one error", async () => {
    const firmware = await buildFirmware(join(FIXTURES, "devices/taker.ts"), FIXTURES);
    const logs: LogNotice[] = [];
    const data: DataFromWorker[] = [];
    const exits: string[] = [];
    const host: InstanceHost = {
      onData: (_instance, message) => data.push(message),
      onLog: (_instance, notice) => logs.push(notice),
      onExit: (_instance, _deliberate, detail) => exits.push(detail),
      onBite: () => {},
      onAsk: () => Promise.resolve(undefined),
    };
    const instance = new Instance(firmware, "taker", host);
    try {
      await instance.boot({
        name: "taker",
        u: 1,
        config: undefined,
        baseDir: FIXTURES,
        callTimeout: 5_000,
        watchdog: 0,
        queueLimit: 100,
        timeout: 10_000,
      });
      await instance.hook("powerOn", 10_000, { listeners: [] });
      const malformedToWorker = [
        null,
        "call",
        { t: "result", id: 1, ok: true, value: null },
        { ...CALL, port: "taker", member: "echo", stream: null },
        { ...CALL, member: "echo" },
        { t: "stream", s: 1, k: "chunk", data: new ArrayBuffer(STREAM_PIECE + 1) },
      ];
      for (const message of malformedToWorker) instance.post(message as DataToWorker);
      const call = {
        t: "call",
        id: 7,
        port: "taker",
        member: "echo",
        input: "served",
        deadline: Date.now() + 5_000,
        idle: 5_000,
        caller: "rack",
      } as const;
      instance.post(call);
      await waitFor(() => data.length > 0);
      instance.post(null as unknown as DataToWorker);
      instance.post({ ...call, id: 8 });
      await waitFor(() => data.length > 1);
      expect(data).toEqual([
        { t: "result", id: 7, ok: true, value: "served" },
        { t: "result", id: 8, ok: true, value: "served" },
      ]);
      expect(logs.filter((notice) => notice.message.startsWith("dropped"))).toEqual([
        {
          op: "log",
          level: "error",
          message: "dropped a malformed message that the rack sent on the device's data channel",
        },
      ]);
      expect(exits).toEqual([]);
      expect(instance.dead).toBe(false);
    } finally {
      await instance.end(5_000);
    }
  });
});
