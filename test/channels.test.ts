/**
 * Tests for the channels between a device's thread and the rest of the rack.
 *
 * - Every message from a device's thread is checked where it arrives: at the main thread, each
 *   message of a data channel, and at a Worker host, each message of a link and of its own data
 *   channel. A message that fails is dropped, with one warning that names its sender, and the
 *   receiver serves on; a malformed message no longer crashes another device or ends the rack.
 *   The tests reach the other end of a real link or data channel through `devices/taker.ts`,
 *   whose code replaces `EventTarget.prototype.addEventListener` before its host listens on them.
 * - racku's control traffic travels on a port that the Worker's first message hands over, so the
 *   Worker's own channel, and `parentPort`, carry nothing of racku's, and the main thread drops
 *   what device code posts there. `test/control-channel.test.ts` holds the checks of the port.
 *
 * @decision .agents/decisions/261210_222556-worker-channels.md#what-is-checked-and-where
 * @decision .agents/decisions/261210_222556-worker-channels.md#what-a-failed-check-does
 * @decision .agents/decisions/261210_222556-worker-channels.md#the-control-channel
 * @decision .agents/decisions/261210_222556-worker-channels.md#tests
 */
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type RackHandle, type SlotStatus, slot } from "racku";
import { memkv } from "racku/std";
import { buildFirmware } from "../src/firmware.ts";
import { type Form, Instance, type InstanceHost } from "../src/instance.ts";
import {
  type ControlPayload,
  type DataFromWorker,
  type DataToWorker,
  isDataFromWorker,
  isDataToWorker,
  isToConsumer,
  isToProvider,
  type LinkCall,
  type LogNotice,
  QUEUE_LIMIT,
  SHARED_LENGTH,
  type ToConsumer,
  type ToProvider,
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
    // An array is no error, also when it carries an error's fields.
    Object.assign(["RACK_TIMEOUT"], ERROR),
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
  // With an error, so that only the check of `ok` fails it.
  ...each(RESULTS[3] as object, "ok", BAD.ok),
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
const READY = { t: "ready" };
const LEFT = { t: "left" };
const EVENT = { t: "event", event: "placed", payload: { id: "order-1" } };
const HOLD = { t: "hold", token: 3 };
const TAKEN = { t: "taken", count: 256 };

/** Messages that are no messages of any kind: arrays among them, also ones with a kind's fields. */
const NOT_MESSAGES = [
  null,
  undefined,
  "call",
  7,
  true,
  [],
  [{ ...CALL }],
  Object.assign([], CANCEL),
  Object.assign([], STREAMS[2]),
  { ...CALL, t: "x" },
];

/** One message of each kind that racku sends on some channel, by kind. */
const KINDS: Record<string, object> = {
  call: { ...CALL, port: "orders" },
  cancel: CANCEL,
  result: RESULTS[0] as object,
  sub: SUB,
  unsub: UNSUB,
  ready: READY,
  left: LEFT,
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
        READY,
        LEFT,
        HOLD,
        { ...HOLD, token: 0 },
        TAKEN,
        { ...TAKEN, count: 0 },
        { ...TAKEN, count: Number.MAX_SAFE_INTEGER },
        ...STREAMS,
      ],
      fails: [
        ...NOT_MESSAGES,
        ...otherKinds(
          ...["call", "cancel", "sub", "unsub", "ready", "left", "hold", "taken", "stream"],
        ),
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

/** An instance of a fixture device that a test runs without a rack, and what it reported. */
interface Lone {
  instance: Instance;
  logs: LogNotice[];
  data: DataFromWorker[];
  exits: string[];
}

/**
 * Boots an instance of `devices/<model>.ts`, named by its model, and runs its `powerOn`.
 *
 * @param onLog Runs after each log notice of the instance is recorded.
 */
async function powerOn(
  model: string,
  onLog?: (instance: Instance, notice: LogNotice) => void,
  form?: Form,
): Promise<Lone> {
  const firmware = await buildFirmware(join(FIXTURES, "devices", `${model}.ts`), FIXTURES);
  const lone: Omit<Lone, "instance"> = { logs: [], data: [], exits: [] };
  const host: InstanceHost = {
    onData: (_instance, message) => lone.data.push(message),
    onLog: (instance, notice) => {
      lone.logs.push(notice);
      onLog?.(instance, notice);
    },
    onExit: (_instance, _deliberate, detail) => lone.exits.push(detail),
    onBite: () => {},
    onAsk: () => Promise.resolve({ guarded: false }),
  };
  const instance = new Instance(firmware, model, host, form);
  try {
    await instance.boot({
      name: model,
      u: 1,
      config: undefined,
      baseDir: FIXTURES,
      callTimeout: 5_000,
      watchdog: 0,
      queueLimit: QUEUE_LIMIT,
      logLimit: 1_000,
      timeout: 10_000,
    });
    await instance.hook("powerOn", 10_000, { listeners: [] });
  } catch (error) {
    await instance.end(5_000);
    throw error;
  }
  return { instance, ...lone };
}

/** A call from outside the rack, as the backplane posts it on a data channel. */
const outsideCall = (id: number, port: string, member: string, input: unknown) =>
  ({
    t: "call",
    id,
    port,
    member,
    input,
    deadline: Date.now() + 5_000,
    idle: 5_000,
    caller: "rack",
  }) as const;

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
  // A host that took the truthy ok for true would read the slot, and crash.
  { t: "result", id: 1, ok: 1, error: ERROR, stream: null },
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
  // The backplane would take the truthy ok for true, read the slot, and throw.
  { t: "result", id: 1, ok: 1, error: ERROR, stream: null },
  { t: "result", id: "1", ok: true, value: null },
  { t: "stream", s: 1, k: "credit", bytes: 0 },
];

describe("malformed messages on links", () => {
  // @doc docs/guides/devices.md#a-worker-shared-with-racku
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

describe("what a consumer tells a provider of its events", () => {
  // So it knows each device that it hears.
  // @doc docs/guides/hotplug.md#every-needs
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#the-protocol
  test("an every need takes the events of a device once its list has that one, and tells its provider so once", async () => {
    const { instance } = await powerOn("spy");
    const request = (message: ControlPayload, transfer?: Bun.Transferable[]) =>
      instance.request(message, 5_000, undefined, transfer);
    const { port1: end, port2 } = new MessageChannel();
    const told: string[] = [];
    const settled = async () => {
      await instance.metrics(5_000);
      await Bun.sleep(20);
      return told;
    };
    try {
      end.addEventListener("message", (event) => {
        told.push((event as MessageEvent<ToProvider>).data.t);
      });
      end.start();
      await request({ op: "installed", installed: true, keep: false });
      const link = { need: "stores:memkv", link: 1, hold: undefined, leaves: [] };
      await request({ op: "link", ...link, end: port2, provider: "memkv.kv" }, [port2]);
      expect(await settled()).toEqual([]);
      const members = [{ name: "memkv", model: "memkv", firmware: "1", hotplug: false }];
      await request({ op: "members", need: "stores", members, leaves: [] });
      await request({ op: "members", need: "stores", members, leaves: [] });
      expect(await settled()).toEqual(["ready"]);
    } finally {
      end.close();
      await instance.end(5_000);
    }
  });

  // A need that turned away and back gets one before the provider has read that it left the first.
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#the-protocol
  test("a provider keeps its events for a need that gets another link to the same port, until that link is ready", async () => {
    const { instance, data } = await powerOn("ticker");
    const request = (message: ControlPayload, transfer?: Bun.Transferable[]) =>
      instance.request(message, 5_000, undefined, transfer);
    const links = [1, 2].map((link) => {
      const { port1: end, port2: other } = new MessageChannel();
      const got: number[] = [];
      end.addEventListener("message", (event) => {
        const message = (event as MessageEvent<ToConsumer>).data;
        if (message.t === "event") got.push((message.payload as { n: number }).n);
      });
      end.start();
      const need = { port: "ticker", consumer: "follower", need: "ticker" };
      return {
        got,
        end,
        attach: () =>
          request(
            { op: "attach", link, end: other, ...need, live: true, held: false, early: false },
            [other],
          ),
        ready() {
          end.postMessage({ t: "sub", event: "ticked" } satisfies ToProvider);
          end.postMessage({ t: "ready" } satisfies ToProvider);
        },
      };
    });
    const [first, second] = links as [(typeof links)[0], (typeof links)[0]];
    let calls = 0;
    /** Has the ticker emit one event, and answers what each link has brought since. */
    const emitted = async () => {
      const id = ++calls;
      instance.post(outsideCall(id, "ticker", "work", { ms: 0 }));
      await waitFor(() => data.some((message) => message.t === "result" && message.id === id));
      await Bun.sleep(20);
      return links.map(({ got }) => [...got]);
    };
    try {
      await request({ op: "installed", installed: true, keep: false });
      await first.attach();
      first.ready();
      expect(await emitted()).toEqual([[1], []]);
      await second.attach();
      expect(await emitted()).toEqual([[1], []]);
      second.ready();
      expect(await emitted()).toEqual([[1], [2, 3]]);
    } finally {
      for (const { end } of links) end.close();
      await instance.end(5_000);
    }
  });
});

describe("the end of a link", () => {
  // Bun takes at most 1,024 messages of a port in a row, so a busy thread comes to the end of a
  // link, on its control port, before the rest of what the provider sent on the link.
  // @decision .agents/decisions/261116_024226-backplane-links.md#wiring-and-routing
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#the-protocol
  test.each([
    ["sled", "the link went down", "down"],
    ["chassis", "the link went down", "down"],
    ["sled", "drainTimeout ran out", "fail"],
    ["chassis", "drainTimeout ran out", "fail"],
  ] as const)(
    "a %s consumer takes every result that its provider sent before %s",
    async (form, _, op) => {
      const times = 3_000;
      const { instance, data } = await powerOn("caller", undefined, form);
      const request = (message: ControlPayload, transfer?: Bun.Transferable[]) =>
        void instance.request(message, 5_000, undefined, transfer).catch(() => undefined);
      const { port1: end, port2 } = new MessageChannel();
      try {
        const calls: number[] = [];
        end.addEventListener("message", (event) => {
          const message = (event as MessageEvent<LinkCall>).data;
          if (message.t === "call") calls.push(message.id);
        });
        end.start();
        const link = { need: "burst", link: 1 };
        const provider = "burst.burst";
        request({ op: "link", ...link, end: port2, provider, hold: undefined, leaves: [] }, [
          port2,
        ]);
        instance.post(outsideCall(1, "caller", "waitAll", { ms: 0, times }));
        await waitFor(() => calls.length === times);
        // The provider answers all of them and ends, while the device's thread does nothing else.
        instance.post(outsideCall(2, "caller", "block", { ms: 200 }));
        for (const id of calls) end.postMessage({ t: "result", id, ok: true, value: "done" });
        const error = { code: "RACK_LINK_DOWN", message: "the provider has ended" };
        request({ op, ...link, error });
        const answer = await waitFor(() =>
          data.find((message) => message.t === "result" && message.id === 1),
        );
        expect(answer).toMatchObject({ ok: true, value: { done: times } });
      } finally {
        end.close();
        await instance.end(5_000);
      }
    },
  );

  // @decision .agents/decisions/261117_062959-watchdog.md#implementation
  test.each(["sled", "chassis"] as const)(
    "a %s provider starts none of the calls that still wait once its consumer's link is dropped",
    async (form) => {
      const { instance } = await powerOn("caller", undefined, form);
      const { port1: end, port2 } = new MessageChannel();
      const started = async () => {
        const block = (await instance.metrics(5_000)).provides.caller?.block;
        return block !== undefined && "calls" in block ? block.calls : undefined;
      };
      try {
        let answers = 0;
        end.addEventListener("message", () => answers++);
        end.start();
        await instance.request(
          {
            op: "attach",
            link: 1,
            end: port2,
            port: "caller",
            consumer: "gone",
            need: "caller",
            live: true,
            held: false,
            early: true,
          },
          5_000,
          undefined,
          [port2],
        );
        for (let id = 1; id <= 8; id++) {
          const deadline = Date.now() + 5_000;
          end.postMessage({
            t: "call",
            id,
            member: "block",
            input: { ms: 100 },
            deadline,
            idle: 5_000,
          } satisfies LinkCall);
        }
        await waitFor(() => answers > 0);
        // The drop comes on the control port, and gets its turn between two of the calls.
        await instance.request({ op: "drop", link: 1, error: undefined }, 5_000);
        const calls = await started();
        expect(calls).toBeLessThan(8);
        await Bun.sleep(300);
        expect(await started()).toBe(calls);
      } finally {
        end.close();
        await instance.end(5_000);
      }
    },
  );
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
    const { instance, logs, data, exits } = await powerOn("taker");
    try {
      const malformedToWorker = [
        null,
        "call",
        { t: "result", id: 1, ok: true, value: null },
        { ...CALL, port: "taker", member: "echo", stream: null },
        { ...CALL, member: "echo" },
        { t: "stream", s: 1, k: "chunk", data: new ArrayBuffer(STREAM_PIECE + 1) },
      ];
      for (const message of malformedToWorker) instance.post(message as DataToWorker);
      const call = outsideCall(7, "taker", "echo", "served");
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

// A throw there is a fault of racku's own code, which the relay reports as uncaught, and it hands
// on the messages after it.
// @decision .agents/decisions/261210_222556-worker-channels.md#what-a-failed-check-does
describe("a throw of the main thread while it handles a data channel's message that passed", () => {
  /** Runs `fixtures/throwing-host.ts`, whose entry module awaits or ends at once, by `mode`. */
  async function throwing(mode: "await" | "none") {
    const program = Bun.spawn([process.execPath, join(FIXTURES, "throwing-host.ts"), mode], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      program.exited,
      new Response(program.stdout).text(),
      new Response(program.stderr).text(),
    ]);
    return { code, stdout: stdout.trim(), reported: stderr.includes("the host threw on purpose") };
  }

  test("in a program whose entry module still awaits, as a test file's does, is reported, the next messages are handled, and the program exits with code 1 when its await ends", async () => {
    expect(await throwing("await")).toEqual({
      code: 1,
      // The two messages after the throw: a result that the device made, and its call's.
      stdout: JSON.stringify({ after: [101, 1] }),
      reported: true,
    });
  }, 30_000);

  test("in a program whose entry module has ended, as under rack start, is reported, and ends the program at once with exit code 1", async () => {
    expect(await throwing("none")).toEqual({ code: 1, stdout: "", reported: true });
  }, 30_000);
});

// ---- The Worker's own channel and the control port ----

/** The warnings that the main thread dropped what device code posted on its Worker's channel. */
const foreign = (rec: Recorder) =>
  rec.logs
    .filter(
      (entry) =>
        entry.message === "dropped a message that the device posted on its Worker's channel",
    )
    .map(({ level, device }) => ({ level, device }));

/** What the spy's listeners on its Worker's own channel got. */
const spied = (rec: Recorder) =>
  rec.logs.filter((entry) => entry.message === "spy got a message").map((entry) => entry.data);

describe("the Worker's own channel", () => {
  // @doc docs/guides/devices.md#a-worker-shared-with-racku
  test("a device that listens on it with self.onmessage, a listener, and parentPort gets nothing of racku's, through boot, links, a hot swap, metrics, its listeners, and injectFault()", async () => {
    const { running, rec } = await startRack(
      { slots: { 1: memkv(), 2: slot("./devices/spy.ts") } },
      { faultInjection: true },
    );
    // A link to memkv, with a call, an event, and an every need's members.
    expect(await running.call("spy.spy", "store", { key: "k", value: "v" })).toBe("v");
    await waitFor(
      async () => ((await running.call("spy.spy", "changes", undefined)) as string[]).length > 0,
    );
    expect(await running.call("spy.spy", "stores", undefined)).toEqual(["memkv"]);
    const url = (await running.call("spy.spy", "url", undefined)) as string;
    expect(await (await fetch(url)).text()).toBe("spy");
    expect(await running.call("spy.spy", "count", undefined)).toBe(1);
    expect(await running.call("spy.spy", "workerData", undefined)).toBeNull();
    // A hot swap hands over the state and the listener.
    await running.swap("spy");
    expect(await running.call("spy.spy", "count", undefined)).toBe(2);
    expect(await running.call("spy.spy", "url", undefined)).toBe(url);
    expect((await running.metrics()).devices.map((entry) => entry.device)).toEqual([
      "memkv",
      "spy",
    ]);
    await running.injectFault("spy", "crash");
    await waitFor(
      () => statusOf(running, "spy").state === "online" && statusOf(running, "spy").crashes === 1,
    );
    expect(await running.call("spy.spy", "count", undefined)).toBe(1);
    // A stop unbinds the listener, and powers the device off.
    await running.stop();
    expect(spied(rec)).toEqual([]);
    expect(foreign(rec)).toEqual([]);
  }, 15_000);

  // @doc docs/guides/devices.md#a-worker-shared-with-racku
  // @doc docs/reference/reports.md#the-log
  // @doc docs/reference/limits.md#dropped-messages
  test("what a device posts there in the host's shapes is dropped with one warning in all: no request settles early, its watchdogs stay checked, and no address is reserved", async () => {
    const { running, rec } = await startRack({
      slots: { 1: memkv(), 2: slot("./devices/spy.ts", { config: { forge: true } }) },
    });
    // A forged failure of the powerOn request that waited for the host's reply failed nothing.
    expect(statusOf(running, "spy").state).toBe("online");
    const url = (await running.call("spy.spy", "url", undefined)) as string;
    expect(new URL(url).port).not.toBe("1");
    expect(statusOf(running, "spy").listeners.map((listener) => listener.url)).toEqual([url]);
    // The forged cancel left the device's watchdog checked.
    await waitFor(() => statusOf(running, "spy").watchdogs.length === 2);
    expect(statusOf(running, "spy").watchdogs.map(({ name, timeout }) => [name, timeout])).toEqual([
      ["event loop", 10_000],
      ["spy loop", 5_000],
    ]);
    expect(foreign(rec)).toEqual([{ level: "warn", device: "spy" }]);
    // The next instance takes over the listener's own port, which the forged ask didn't replace.
    await running.swap("spy");
    expect(await running.call("spy.spy", "url", undefined)).toBe(url);
    expect(foreign(rec)).toEqual([
      { level: "warn", device: "spy" },
      { level: "warn", device: "spy" },
    ]);
    expect(spied(rec)).toEqual([]);
  }, 15_000);

  test("an event that device code dispatches on its Worker's global in the shape of a request reaches no listener of racku's, and nothing is logged", async () => {
    const { running, rec } = await startRack({
      slots: { 1: memkv(), 2: slot("./devices/spy.ts") },
    });
    const url = (await running.call("spy.spy", "url", undefined)) as string;
    const before = rec.logs.length;
    // A fault, a deactivate, metrics, an install, and an answer, which the host would act on.
    await running.call("spy.spy", "dispatch", undefined);
    // Time for the crash that the host would have scheduled.
    await Bun.sleep(100);
    expect(await (await fetch(url)).text()).toBe("spy");
    expect(await running.call("spy.spy", "count", undefined)).toBe(1);
    expect(statusOf(running, "spy")).toMatchObject({ state: "online", crashes: 0 });
    expect(rec.logs.slice(before)).toEqual([]);
  });

  // @doc docs/guides/devices.md#a-worker-shared-with-racku
  // @doc docs/reference/reports.md#the-log
  test("a library that posts through parentPort as its device loads, and throws on messages that it doesn't know, starts and serves, and the warning names the device file while it loads", async () => {
    const { running, rec } = await startRack({ slots: { 1: slot("./devices/choker.ts") } });
    expect(await running.call("choker.choker", "echo", "served")).toBe("served");
    expect(statusOf(running, "choker")).toMatchObject({ state: "online", crashes: 0 });
    // The rack names a device without a slot name by its file's path until its boot answers.
    expect(foreign(rec)).toEqual([
      { level: "warn", device: join(FIXTURES, "devices", "choker.ts") },
    ]);
  });

  // @doc docs/reference/reports.md#the-log
  test("a library's post as the rack loads a named device's file only to read what it declares, before a swap, names the file's path", async () => {
    const { running, rec } = await startRack({
      slots: { 1: slot("./devices/choker.ts", { name: "named" }) },
    });
    await running.swap("named");
    expect(await running.call("named.choker", "echo", "served")).toBe("served");
    // The first instance, the one that the swap only inspects, and the one that it installs.
    expect(foreign(rec)).toEqual([
      { level: "warn", device: "named" },
      { level: "warn", device: join(FIXTURES, "devices", "choker.ts") },
      { level: "warn", device: "named" },
    ]);
  });
});

describe("the control port", () => {
  test.each([
    ["without a port", { op: "control" }],
    ["whose port isn't a MessagePort", { op: "control", port: { postMessage: "no" } }],
  ])(
    "a Worker host whose first message hands over no control port, %s, ends with an error and a close, and runs no firmware",
    async (_, first) => {
      const worker = new Worker(new URL("../src/worker.ts", import.meta.url).href);
      const events: string[] = [];
      const messages: unknown[] = [];
      worker.addEventListener("message", (event) => messages.push((event as MessageEvent).data));
      worker.addEventListener("error", () => events.push("error"));
      const closed = new Promise<void>((resolve) => {
        worker.addEventListener("close", () => {
          events.push("close");
          resolve();
        });
      });
      worker.postMessage(first);
      // A boot of a device whose library posts on the Worker's own channel as it loads.
      const data = new MessageChannel();
      const source = join(FIXTURES, "devices", "choker.ts");
      worker.postMessage(
        {
          id: 1,
          op: "boot",
          firmware: pathToFileURL(source).href,
          hash: "unbuilt",
          source,
          name: undefined,
          u: 1,
          config: undefined,
          baseDir: FIXTURES,
          callTimeout: 5_000,
          gauge: new SharedArrayBuffer(SHARED_LENGTH * Int32Array.BYTES_PER_ELEMENT),
          watchdog: 0,
          queueLimit: 100,
          logLimit: 1_000,
          port: data.port2,
        },
        [data.port2],
      );
      await closed;
      // Time for what a firmware that ran would have posted.
      await Bun.sleep(100);
      expect(events).toEqual(["error", "close"]);
      expect(messages).toEqual([]);
      data.port1.close();
    },
  );

  test("what the Worker posted on its control port before its end, and the main thread would handle after it, is dropped", async () => {
    const { instance, logs, data, exits } = await powerOn("forger");
    const log = { op: "log", level: "info", message: "posted before the end" };
    instance.post(outsideCall(1, "forger", "post", log));
    const until = Date.now() + 300;
    while (Date.now() < until) {
      // Busy on purpose: the Worker posts the log and the call's result meanwhile, and the main
      // thread handles neither of them before the instance ends.
    }
    instance.terminate();
    await Bun.sleep(100);
    expect(logs.map((notice) => notice.message)).not.toContain("posted before the end");
    expect(data).toEqual([]);
    expect(exits).toEqual(["terminated by the rack"]);
    await instance.end(5_000);
  });

  test("what the relay hands on of the control port after the instance's end, in the run that ended it, is dropped, though the port's close comes too late for it", async () => {
    // The host ends the instance as it takes the first of two log entries.
    const { instance, logs, exits } = await powerOn("forger", (lone, notice) => {
      if (notice.message === "first") lone.terminate();
    });
    try {
      for (const [id, message] of [
        [1, "first"],
        [2, "second"],
      ] as const) {
        instance.post(outsideCall(id, "forger", "post", { op: "log", level: "info", message }));
      }
      const until = Date.now() + 300;
      while (Date.now() < until) {
        // Busy on purpose: the Worker posts both entries meanwhile, so that the main thread takes
        // both off the port before the relay runs, and the second one's task comes after the end.
      }
      await waitFor(() => exits.length > 0, 3_000);
      // Time for the second entry, which mustn't come.
      await Bun.sleep(100);
      // The first entry shows that the forger posts on the port while the instance lives.
      const entries = logs.map((notice) => notice.message);
      expect(entries.filter((message) => message === "first" || message === "second")).toEqual([
        "first",
      ]);
      expect(exits).toEqual(["terminated by the rack"]);
    } finally {
      await instance.end(5_000);
    }
  });
});
