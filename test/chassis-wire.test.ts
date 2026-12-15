/**
 * Tests of the wire between a chassis bridge and its host, `src/chassis/wire.ts`: the walk that
 * finds what can't cross a process, at any depth and in every container that a structured clone
 * carries, strings too long to cross among it; the child's first message and its token; the
 * envelopes that the bridge checks; the ports and counters that a control request hands over; the
 * errors of refusals; and the note of a message cut because it was too long to cross, with the
 * most characters of such a message.
 *
 * @decision .agents/decisions/261210_082430-chassis-form.md#values-that-cross
 * @decision .agents/decisions/261210_082430-chassis-form.md#the-channel
 * @decision .agents/decisions/261210_082430-chassis-form.md#how-an-instance-runs
 * @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-childs-build
 * @decision .agents/decisions/261211_025602-chassis-details.md#what-the-relays-check
 * @decision .agents/decisions/261212_043208-chassis-log-data.md#a-message-too-long-to-cross
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#tests
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  BOXED_TOO_LONG,
  bunBuild,
  COUNTERS_MS,
  type CrossingRequest,
  CUT_LOG_MESSAGE_MAX,
  crossing,
  HOST_ARGUMENT,
  inputError,
  isHello,
  isToBridge,
  MESSAGE_CUT,
  newToken,
  outputError,
  PROTOCOL,
  replyError,
  requestError,
  restorePorts,
  STRING_BOUNDS,
  STRING_TOO_LONG,
  type StringBounds,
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

  // The boxed string of 10,000,000 characters is past the bound on boxed strings, so the walk
  // refuses it now, where it passed it before that bound.
  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#boxed-strings
  test("refuses a boxed string past the boxed bound by its length, so its time doesn't grow with the string's length", () => {
    // Bun's clone keeps a String object, whose indices are its characters, and none of its
    // properties.
    const message = structuredClone({ input: Object("x".repeat(10_000_000)), n: Object(1) });
    let started = performance.now();
    expect(crossing(message)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(1000);
    // Below a bound that it doesn't reach, the walk passes it as quickly: it reads the string's
    // length, and lists none of its characters.
    started = performance.now();
    expect(crossing(message, { string: STRING_TOO_LONG, boxed: 2 ** 24 })).toEqual([]);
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

describe("crossing() and strings too long to cross a process", () => {
  // Smaller bounds, of a few thousand characters, so that no test holds a long string. The bound
  // on strings stays above the 1,024 characters of an error's message that a refusal cuts.
  const bounds: StringBounds = { string: 4_096, boxed: 2_048 };

  /** A sparse array, which the walk lists by its keys, with `item` far past its first item. */
  const sparse = (item: unknown): unknown[] => {
    const array: unknown[] = [1];
    array[10_000] = item;
    return array;
  };

  /**
   * Messages that hold `text` in each place that the walk reads a string, which Bun 1.4.4's clone
   * keeps. An error's stack is set short, since the stack that Bun writes begins with the message.
   * A `DOMException` has no own property, and no stack: its message and name are getters of its
   * prototype, which the clone keeps.
   */
  const places = (text: string): [string, unknown][] => [
    ["the message itself", text],
    ["an array's item", [1, text]],
    ["an item of a sparse array", sparse(text)],
    ["the name of an array's other property", Object.assign([1], { [text]: 1 })],
    ["the value of an array's other property", Object.assign([1], { extra: text })],
    ["the name of a sparse array's other property", Object.assign(sparse(1), { [text]: 1 })],
    ["the name of an object's property", { [text]: 1 }],
    ["the value of an object's property", { key: text }],
    ["a map's key", new Map([[text, 1]])],
    ["a map's value", new Map([["key", text]])],
    ["the name of a map's own property", Object.assign(new Map(), { [text]: 1 })],
    ["the value of a map's own property", Object.assign(new Map(), { extra: text })],
    ["a set's item", new Set([1, text])],
    ["the name of a set's own property", Object.assign(new Set(), { [text]: 1 })],
    ["the value of a set's own property", Object.assign(new Set(), { extra: text })],
    ["an error's message", Object.assign(new Error(text), { stack: "Error: short" })],
    ["an error's stack", Object.assign(new Error("short"), { stack: text })],
    ["an error's source", Object.assign(new Error("short"), { stack: "s", sourceURL: text })],
    // Places that the decision's list misses, which its bound covers: a message that holds such a
    // string anywhere can't cross.
    // @decision .agents/decisions/261212_081412-strings-across-a-process.md#the-bound-on-strings
    ["a DOMException's message", new DOMException(text, "AbortError")],
    ["a DOMException's name", new DOMException("short", text)],
    ["a regular expression's source", new RegExp(text)],
  ];

  /** The places of {@link places} at depths that a message nests them in. */
  const nested = (text: string): [string, unknown][] =>
    places(text).flatMap(([place, value]): [string, unknown][] => [
      [place, value],
      [`${place}, 5 objects deep`, chain(5, value)],
      [
        `${place}, in a call's input`,
        { t: "call", id: 1, member: "m", input: [{ list: [value] }] },
      ],
      [`${place}, in a map's value in a set`, new Set([new Map([["key", { value }]])])],
    ]);

  /**
   * A one-byte and a two-byte character: the bound counts characters as `length` counts them,
   * whatever their width.
   */
  const fills = ["x", "Ā"];

  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#the-bound-on-strings
  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#where-the-relays-check
  test("refuses a string of the bound's length, of one-byte or two-byte characters, in each place that it reads, at any depth, and in the clone", () => {
    for (const fill of fills) {
      const long = fill.repeat(bounds.string);
      for (const [place, value] of nested(long)) {
        expect({ fill, place, crosses: crossing(value, bounds) !== undefined }).toEqual({
          fill,
          place,
          crosses: false,
        });
        const clone = structuredClone(value);
        expect({ fill, place, clone: crossing(clone, bounds) !== undefined }).toEqual({
          fill,
          place,
          clone: false,
        });
      }
    }
  });

  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#the-bound-on-strings
  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#where-the-relays-check
  test("passes a string a character shorter, of one-byte or two-byte characters, in each place that it reads, at any depth, and in the clone", () => {
    for (const fill of fills) {
      const shorter = fill.repeat(bounds.string - 1);
      for (const [place, value] of nested(shorter)) {
        expect({ fill, place, buffers: crossing(value, bounds) }).toEqual({
          fill,
          place,
          buffers: [],
        });
        expect({ fill, place, clone: crossing(structuredClone(value), bounds) }).toEqual({
          fill,
          place,
          clone: [],
        });
      }
    }
  });

  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#where-the-relays-check
  test("reads the names and values of an error's own properties, which Bun 1.4.4's clone drops, in case a later Bun carries them", () => {
    /** Errors that hold `text` as an own property's name, as its value, and as their cause. */
    const errors = (text: string): Error[] => [
      Object.assign(new Error("short"), { [text]: 1 }),
      Object.assign(new Error("short"), { extra: text }),
      new Error("short", { cause: text }),
    ];
    for (const fill of fills) {
      const long = fill.repeat(bounds.string);
      for (const error of errors(long)) {
        expect(crossing(error, bounds)).toBeUndefined();
        // The walk refuses the clone exactly when the clone kept the string.
        const clone = structuredClone(error);
        const kept = Object.getOwnPropertyNames(clone).some(
          (key) => key === long || (clone as unknown as Record<string, unknown>)[key] === long,
        );
        expect(crossing(clone, bounds) === undefined).toBe(kept);
      }
      // A character shorter, it passes.
      for (const error of errors(fill.repeat(bounds.string - 1))) {
        expect(crossing(error, bounds)).toEqual([]);
      }
    }
  });

  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#boxed-strings
  test("refuses boxed strings of the boxed bound's length in all, one alone or several together, of one-byte or two-byte characters", () => {
    for (const fill of fills) {
      const boxed = (length: number): unknown => Object(fill.repeat(length));
      const refused: unknown[] = [
        boxed(bounds.boxed),
        { input: boxed(bounds.boxed) },
        [boxed(1_024), boxed(1_024)],
        { a: boxed(1_000), b: new Map([["key", boxed(1_000)]]), c: new Set([boxed(48)]) },
        chain(5, [boxed(2_000), { deeper: [boxed(48)] }]),
      ];
      for (const value of refused) {
        expect(crossing(value, bounds)).toBeUndefined();
        expect(crossing(structuredClone(value), bounds)).toBeUndefined();
      }
      const passed: unknown[] = [
        boxed(bounds.boxed - 1),
        { input: boxed(bounds.boxed - 1) },
        [boxed(1_024), boxed(1_023)],
        { a: boxed(1_000), b: new Map([["key", boxed(1_000)]]), c: new Set([boxed(47)]) },
        chain(5, [boxed(2_000), { deeper: [boxed(47)] }]),
      ];
      for (const value of passed) {
        expect(crossing(value, bounds)).toEqual([]);
        expect(crossing(structuredClone(value), bounds)).toEqual([]);
      }
    }
  });

  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#boxed-strings
  test("counts a boxed string that a message holds twice once, as Bun sends it once", () => {
    const held = Object("x".repeat(1_500));
    const message = { input: [held, { again: held }], map: new Map([[held, held]]) };
    expect(crossing(message, bounds)).toEqual([]);
    // The clone keeps the one object in each place.
    const clone = structuredClone(message);
    expect(clone.input[0]).toBe((clone.input[1] as { again: unknown }).again);
    expect(crossing(clone, bounds)).toEqual([]);
    // Two boxed strings of the same characters are two objects, which Bun sends twice.
    const twice = { input: [held, Object("x".repeat(1_500))] };
    expect(crossing(twice, bounds)).toBeUndefined();
  });

  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#the-bound-on-strings
  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#boxed-strings
  test("the two lengths are 2^28 and 2^16, which the walk takes when no bound is passed", () => {
    expect(STRING_TOO_LONG).toBe(268_435_456);
    expect(BOXED_TOO_LONG).toBe(65_536);
    expect(STRING_BOUNDS).toEqual({ string: STRING_TOO_LONG, boxed: BOXED_TOO_LONG });
    // Strings of 2^28 and 2^28 - 1 characters that concatenation makes of one of 2^20 without
    // copying it, so that the test holds 1 MiB of characters. The walk reads only their length.
    // Their checks compare booleans, which a failure prints, and not the strings.
    const powers = ["x".repeat(2 ** 20)];
    for (let power = 21; power <= 28; power++) {
      const last = powers[powers.length - 1] as string;
      powers.push(last + last);
    }
    const atBound = powers[8] as string;
    let below = "x".repeat(2 ** 20 - 1);
    for (const part of powers.slice(0, 8)) below = part + below;
    expect(atBound.length === 2 ** 28 && below.length === 2 ** 28 - 1).toBe(true);
    expect(crossing({ input: atBound }) === undefined).toBe(true);
    expect(crossing([1, atBound]) === undefined).toBe(true);
    expect(crossing(atBound) === undefined).toBe(true);
    expect(crossing({ input: below })?.length).toBe(0);
    expect(crossing(below)?.length).toBe(0);
    expect(crossing([Object("x".repeat(2 ** 16))])).toBeUndefined();
    expect(crossing([Object("x".repeat(2 ** 16 - 1))])).toEqual([]);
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

describe("the cut of a message too long to cross a process", () => {
  // No log message is cut so: the host drops a log notice whose message passes the bound of a
  // log entry's message. The note stays for the cut of an error's message.
  // @decision .agents/decisions/261212_043208-chassis-log-data.md#a-message-too-long-to-cross
  // @decision .agents/decisions/261212_044259-log-entry-bounds.md#impact
  test("keeps 1,024 characters at most, and ends with the note", () => {
    expect(CUT_LOG_MESSAGE_MAX).toBe(1_024);
    expect(MESSAGE_CUT).toBe(" (message cut: too long to cross a process)");
  });
});
