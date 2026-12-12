/**
 * Tests of the wire between a chassis bridge and its host, `src/chassis/wire.ts`: the walk that
 * finds what can't cross a process, at any depth and in every container that a structured clone
 * carries; the child's first message and its token; the envelopes that the bridge checks; the
 * ports and counters that a control request hands over; the errors of refusals; and the cut of a
 * log message too long to cross, with its note.
 *
 * @decision .agents/decisions/261210_082430-chassis-form.md#values-that-cross
 * @decision .agents/decisions/261210_082430-chassis-form.md#the-channel
 * @decision .agents/decisions/261210_082430-chassis-form.md#how-an-instance-runs
 * @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-childs-build
 * @decision .agents/decisions/261211_025602-chassis-details.md#what-the-relays-check
 * @decision .agents/decisions/261212_043208-chassis-log-data.md#a-message-too-long-to-cross
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  bunBuild,
  COUNTERS_MS,
  type CrossingRequest,
  CUT_LOG_MESSAGE_MAX,
  crossing,
  HOST_ARGUMENT,
  inputError,
  isHello,
  isToBridge,
  LOG_MESSAGE_TOO_LONG,
  MESSAGE_CUT,
  newToken,
  outputError,
  PROTOCOL,
  replyError,
  requestError,
  restorePorts,
  sameToken,
  stripPorts,
  TOKEN_VAR,
} from "../src/chassis/wire.ts";
import {
  type AttachRequest,
  type BootRequest,
  type ControlRequest,
  isControlNotice,
  type NeedLinkRequest,
  SHARED_LENGTH,
} from "../src/protocol.ts";

const ROOT = join(import.meta.dir, "..");

/** A chain of `depth` objects, each holding the next, with `bottom` in the last. */
function chain(depth: number, bottom: unknown): unknown {
  let value: unknown = bottom;
  for (let level = 0; level < depth; level++) value = { next: value };
  return value;
}

describe("crossing()", () => {
  const sab = () => new SharedArrayBuffer(16);

  test("finds a SharedArrayBuffer, and a typed array, a DataView, or a subarray on one", () => {
    const shared = sab();
    for (const value of [
      shared,
      new Int32Array(shared),
      new Uint8Array(shared, 4, 4),
      new Uint8Array(shared).subarray(2, 6),
      new DataView(shared, 8),
      { input: new Float64Array(sab()) },
    ]) {
      expect(crossing(value)).toBeUndefined();
    }
  });

  test("finds a Blob, a File, and Bun.file()", () => {
    for (const value of [
      new Blob(["bytes"]),
      new File(["bytes"], "a.txt"),
      Bun.file(join(ROOT, "package.json")),
      { body: [new Blob(["nested"])] },
    ]) {
      expect(crossing(value)).toBeUndefined();
    }
  });

  test("finds them at any place that a structured clone carries, and in the clone", () => {
    const holey: unknown[] = [1];
    holey[5] = sab();
    const named: unknown[] & { extra?: unknown } = [1, 2];
    named.extra = sab();
    for (const value of [
      [1, "two", [3, [sab()]]],
      holey,
      named,
      { a: { b: { c: sab() } } },
      new Map([[sab(), "a key"]]),
      new Map([["a value", sab()]]),
      new Set([1, sab()]),
      // Bun 1.4.4's clone carries the own enumerable properties of a map and a set.
      Object.assign(new Map([["k", 1]]), { extra: sab() }),
      Object.assign(new Set([1]), { extra: new Blob(["x"]) }),
      Object.assign(new Map(), { inner: Object.assign(new Map(), { deep: new DataView(sab()) }) }),
      { t: "call", id: 1, member: "set", input: { key: "k", value: new Uint16Array(sab()) } },
    ]) {
      expect(crossing(value)).toBeUndefined();
      expect(crossing(structuredClone(value))).toBeUndefined();
    }
  });

  test("reads an error's own properties and its cause too, which Bun 1.4.4's clone drops, in case a later Bun carries them", () => {
    const withBuffer = Object.assign(new Error("with a buffer"), { buffer: sab() });
    const withCause = new Error("with a cause", { cause: new Blob(["x"]) });
    expect(crossing(withBuffer)).toBeUndefined();
    expect(crossing(withCause)).toBeUndefined();
    // A relay receives the clone: the walk refuses it exactly when the clone kept the value.
    const buffered = structuredClone(withBuffer);
    expect(crossing(buffered) === undefined).toBe(Object.hasOwn(buffered, "buffer"));
    const caused = structuredClone(withCause);
    expect(crossing(caused) === undefined).toBe(Object.hasOwn(caused, "cause"));
  });

  test("reads a boxed string's value only, so its time doesn't grow with the string's length", () => {
    // Bun's clone keeps a String object, whose indices are its characters, and none of its
    // properties.
    const message = structuredClone({ input: Object("x".repeat(10_000_000)), n: Object(1) });
    const started = performance.now();
    expect(crossing(message)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("finds them in a structured clone, as a relay receives a message", () => {
    const message = {
      t: "event",
      event: "changed",
      payload: { list: [new Map([["k", new Set([new DataView(sab())])]])] },
    };
    expect(crossing(structuredClone(message))).toBeUndefined();
    expect(crossing(structuredClone({ files: [new File(["x"], "x.txt")] }))).toBeUndefined();
  });

  test("passes primitives, dates, regular expressions, and buffers that aren't shared", () => {
    const values: unknown[] = [
      undefined,
      null,
      true,
      0,
      -0,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      10n,
      "text",
      new Date(0),
      /a+b/g,
      new ArrayBuffer(8),
      new Uint8Array(4),
      new Map([["a", 1]]),
      new Set(["b"]),
      Object(1),
      Object("boxed"),
      new Error("plain"),
      { a: [1, { b: "c" }], d: new Date(1) },
    ];
    for (const value of values) expect(crossing(value)).toBeDefined();
  });

  test("lists each ArrayBuffer once, itself or behind its views", () => {
    const first = new ArrayBuffer(8);
    const second = new ArrayBuffer(4);
    const value = {
      first,
      again: first,
      view: new Uint8Array(first, 2),
      other: new DataView(second),
      list: [second, new Int16Array(second)],
      map: new Map([[first, second]]),
    };
    const buffers = crossing(value);
    expect(buffers).toHaveLength(2);
    expect(new Set(buffers)).toEqual(new Set([first, second]));
    expect(crossing({ none: [1, 2, 3] })).toEqual([]);
    expect(crossing(new Uint8Array(first))).toEqual([first]);
  });

  test("ends on cycles", () => {
    const cycle: Record<string, unknown> = { name: "cycle" };
    cycle.self = cycle;
    cycle.list = [cycle, { back: cycle }];
    const map = new Map<unknown, unknown>();
    map.set(map, map);
    expect(crossing(cycle)).toEqual([]);
    expect(crossing(map)).toEqual([]);
    cycle.shared = sab();
    expect(crossing(cycle)).toBeUndefined();
  });

  test("walks a value nested 200 000 deep, deeper than any recursion reaches", () => {
    expect(crossing(chain(200_000, "bottom"))).toEqual([]);
    expect(crossing(chain(200_000, sab()))).toBeUndefined();
    let list: unknown = [sab()];
    for (let level = 0; level < 200_000; level++) list = [list];
    expect(crossing(list)).toBeUndefined();
  });

  test("walks a clone as deep as Bun's serializer carries, the deepest that a relay receives", () => {
    // 40 001 levels with Bun 1.4.4, counting the message's own, and a level more throws.
    expect(crossing(structuredClone(chain(40_001, sab())))).toBeUndefined();
  });

  test("walks only the items that a sparse array holds, whatever its length", () => {
    // Bun's serializer takes seconds for such an array, but the walk takes none.
    const sparse: unknown[] = [];
    sparse[2 ** 32 - 2] = sab();
    const started = performance.now();
    expect(crossing(sparse)).toBeUndefined();
    sparse[2 ** 32 - 2] = "text";
    expect(crossing(sparse)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("the child's first message and its token", () => {
  // @decision .agents/decisions/261211_025602-chassis-details.md#tests
  test("is an object whose token and build are text, whatever else it holds", () => {
    expect(isHello({ token: "t", build: "b" })).toBe(true);
    expect(isHello({ token: "t", build: "b", from: "a later version" })).toBe(true);
    for (const value of [
      { token: "t" },
      { build: "b" },
      { token: 1, build: "b" },
      { token: "t", build: null },
      { hello: "t", build: "b" },
      [{ token: "t", build: "b" }],
      "token",
      null,
      undefined,
    ]) {
      expect(isHello(value)).toBe(false);
    }
  });

  test("a token is 32 random bytes in hexadecimal, compared whole", () => {
    const token = newToken();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(newToken()).not.toBe(token);
    expect(sameToken(token, token)).toBe(true);
    expect(sameToken(token, `${token.slice(0, 63)}${token.endsWith("0") ? "1" : "0"}`)).toBe(false);
    expect(sameToken(token, token.slice(0, 32))).toBe(false);
    expect(sameToken(token, `${token}0`)).toBe(false);
    expect(sameToken(token, "")).toBe(false);
  });

  test("the build under bun names racku's version, the protocol, and Bun's revision", async () => {
    const { version } = (await Bun.file(join(ROOT, "package.json")).json()) as { version: string };
    expect(bunBuild()).toBe(`racku@${version}/protocol@${PROTOCOL}/bun@${Bun.revision}`);
    expect(Bun.revision).toMatch(/^[0-9a-f]{40}$/);
  });

  test("the constants are the decisions' own", () => {
    // @decision .agents/decisions/261210_142909-chassis-processes.md#how-an-executable-runs-as-a-host
    expect(HOST_ARGUMENT).toBe("--racku-chassis-host");
    // @decision .agents/decisions/261210_082430-chassis-form.md#how-an-instance-runs
    expect(COUNTERS_MS).toBe(100);
    expect(TOKEN_VAR).toBe("RACKU_CHASSIS_TOKEN");
  });
});

describe("isToBridge()", () => {
  const counters = () => new Int32Array(SHARED_LENGTH);

  test("passes each envelope of the host's", () => {
    const buffer = new ArrayBuffer(4);
    for (const envelope of [
      { k: "control", m: { op: "log", level: "info", message: "m" } },
      { k: "control", m: null },
      { k: "data", m: { t: "result", id: 1, ok: true, value: 1 } },
      { k: "data", m: "unread", x: [buffer] },
      { k: "link", id: 0, m: { t: "taken", count: 1 } },
      { k: "link", id: 7, m: {}, x: [buffer, new ArrayBuffer(1)] },
      { k: "counters", v: counters() },
      { k: "worker", code: 1, error: "Error: thrown on purpose" },
      { k: "worker", code: 0, error: "" },
    ]) {
      expect(isToBridge(envelope)).toBe(true);
    }
  });

  test("fails what isn't one", () => {
    const buffer = new ArrayBuffer(4);
    const holey: unknown[] = [];
    holey[1] = buffer;
    for (const envelope of [
      null,
      "control",
      [{ k: "control", m: {} }],
      {},
      { k: "hello" },
      { k: "chassis", m: {} },
      { k: "link", m: {} },
      { k: "link", id: -1, m: {} },
      { k: "link", id: 1.5, m: {} },
      { k: "link", id: "1", m: {} },
      { k: "link", id: Number.NaN, m: {} },
      { k: "link", id: 2 ** 53, m: {} },
      { k: "data", m: {}, x: buffer },
      { k: "data", m: {}, x: [new SharedArrayBuffer(4)] },
      { k: "data", m: {}, x: [new Uint8Array(4)] },
      { k: "data", m: {}, x: [buffer, buffer] },
      { k: "data", m: {}, x: holey },
      { k: "link", id: 1, m: {}, x: ["buffer"] },
      { k: "counters", v: new Int32Array(SHARED_LENGTH - 1) },
      { k: "counters", v: new Int32Array(SHARED_LENGTH + 1) },
      { k: "counters", v: new Uint32Array(SHARED_LENGTH) },
      { k: "counters", v: [...counters()] },
      { k: "counters" },
      { k: "worker", code: 1.5, error: "" },
      { k: "worker", code: "1", error: "" },
      { k: "worker", code: 1 },
      { k: "worker", code: 1, error: null },
    ]) {
      expect(isToBridge(envelope)).toBe(false);
    }
  });

  test("a control message of the bridge's own kind fails the bridge's check of it", () => {
    for (const notice of [
      { op: "chassis", kind: "spawned", pid: 4242 },
      { op: "chassis", kind: "exited", code: 1, signal: null, detail: "d", group: "killed" },
      { op: "chassis", kind: "ended" },
    ]) {
      expect(isToBridge({ k: "control", m: notice })).toBe(true);
      expect(isControlNotice(notice)).toBe(false);
    }
  });
});

describe("the ports and counters of a control request", () => {
  const ports: MessagePort[] = [];
  const port = (): MessagePort => {
    const channel = new MessageChannel();
    ports.push(channel.port1, channel.port2);
    return channel.port2;
  };
  const closeAll = () => {
    for (const each of ports.splice(0)) each.close();
  };

  const boot = (): BootRequest => ({
    id: 1,
    op: "boot",
    firmware: "file:///firmware.js",
    hash: "abc",
    source: "devices/store.ts",
    name: "store",
    u: 3,
    config: { limit: 2 },
    baseDir: "/app",
    callTimeout: 30_000,
    gauge: new SharedArrayBuffer(SHARED_LENGTH * 4),
    watchdog: 1000,
    queueLimit: 10_000,
    port: port(),
  });
  const link = (): NeedLinkRequest => ({
    id: 2,
    op: "link",
    need: "kv",
    link: 9,
    end: port(),
    provider: "memkv.kv",
    hold: undefined,
  });
  const attach = (): AttachRequest => ({
    id: 3,
    op: "attach",
    link: 10,
    end: port(),
    port: "kv",
    consumer: "orders",
    live: true,
    held: false,
  });

  test("a boot leaves its data channel and its counters with the bridge, and crosses without them", () => {
    const request = boot();
    const { message, held } = stripPorts(request);
    expect(held).toEqual({ op: "boot", data: request.port, gauge: request.gauge });
    expect("port" in message || "gauge" in message).toBe(false);
    const { port: _port, gauge: _gauge, ...rest } = request;
    expect(message).toEqual(rest);
    expect(crossing(message)).toEqual([]);
    closeAll();
  });

  test("a link and an attach request leave the link's end with the bridge", () => {
    for (const request of [link(), attach()]) {
      const { message, held } = stripPorts(request);
      expect(held).toEqual({ op: request.op, link: request.link, end: request.end });
      expect("end" in message).toBe(false);
      expect(crossing(message)).toEqual([]);
    }
    closeAll();
  });

  test("any other request crosses as it is", () => {
    const others: ControlRequest[] = [
      { id: 4, op: "hook", hook: "restore", state: { n: 1 }, from: "abc" },
      { id: 5, op: "drain", markers: [[9, 1]], streams: true },
      { id: 6, op: "down", need: "kv", link: 9, error: { code: "RACK_LINK_DOWN", message: "m" } },
      { id: 7, op: "metrics" },
    ];
    for (const request of others) {
      const { message, held } = stripPorts(request);
      expect(message).toBe(request);
      expect(held).toBeUndefined();
    }
  });

  test("the host gives a boot a new data channel and new counters, which it keeps the other end of", async () => {
    const { message } = stripPorts(boot());
    const { request, transfer, kept } = restorePorts(message);
    if (request.op !== "boot" || kept?.op !== "boot") throw new Error("expected a boot");
    ports.push(request.port, kept.data);
    expect(transfer).toEqual([request.port]);
    expect(request.gauge).toBeInstanceOf(SharedArrayBuffer);
    expect(request.gauge.byteLength).toBe(SHARED_LENGTH * Int32Array.BYTES_PER_ELEMENT);
    new Int32Array(request.gauge)[0] = 41;
    expect(kept.gauge[0]).toBe(41);
    expect(kept.gauge).toHaveLength(SHARED_LENGTH);
    const { port: _port, gauge: _gauge, ...rest } = request;
    expect(rest).toEqual(message as Omit<BootRequest, "port" | "gauge">);
    const received = new Promise((resolve) => {
      request.port.onmessage = (event) => resolve(event.data);
    });
    kept.data.postMessage({ t: "cancel", id: 1 });
    expect(await received).toEqual({ t: "cancel", id: 1 });
    closeAll();
  });

  test("the host gives a link and an attach request a new channel, by the link's id", async () => {
    for (const original of [link(), attach()]) {
      const { message } = stripPorts(original);
      const { request, transfer, kept } = restorePorts(message);
      if (request.op !== "link" && request.op !== "attach") throw new Error("expected a link");
      if (kept === undefined || kept.op === "boot") throw new Error("expected a link's end");
      ports.push(request.end, kept.end);
      expect(kept.op).toBe(original.op);
      expect(transfer).toEqual([request.end]);
      expect(kept.link).toBe(original.link);
      const { end: _end, ...rest } = request;
      expect(rest as unknown).toEqual(message);
      const received = new Promise((resolve) => {
        request.end.onmessage = (event) => resolve(event.data);
      });
      kept.end.postMessage({ t: "hold", token: 3 });
      expect(await received).toEqual({ t: "hold", token: 3 });
    }
    closeAll();
  });

  test("the host passes any other request as it is", () => {
    const request: CrossingRequest = { id: 8, op: "installed", installed: true };
    expect(restorePorts(request)).toEqual({ request, transfer: [], kept: undefined });
  });
});

describe("the errors of refusals", () => {
  test("name the place, and say that a value can't cross a process", () => {
    expect(inputError("kv")).toEqual({
      code: "RACK_INVALID_INPUT",
      message: "kv: the input holds a value that can't cross a process",
    });
    expect(outputError("store.kv")).toEqual({
      code: "RACK_INVALID_OUTPUT",
      message: "store.kv: the output holds a value that can't cross a process",
    });
    expect(requestError("store", "restore")).toEqual({
      code: "RACK_INVALID_CONFIG",
      message: "store: the restore request holds a value that can't cross a process",
    });
    // As the Worker host fails a hook whose result can't be cloned.
    expect(replyError("snapshot")).toEqual({
      code: "RACK_HOOK_FAILED",
      message: "snapshot returned a value that can't cross a process",
    });
  });
});

describe("the cut of a log message too long to cross a process", () => {
  // @decision .agents/decisions/261212_043208-chassis-log-data.md#a-message-too-long-to-cross
  test("starts at 2^24 characters, keeps 1,024 at most, and ends with the note", () => {
    expect(LOG_MESSAGE_TOO_LONG).toBe(16_777_216);
    expect(CUT_LOG_MESSAGE_MAX).toBe(1_024);
    expect(MESSAGE_CUT).toBe(" (message cut: too long to cross a process)");
  });
});
