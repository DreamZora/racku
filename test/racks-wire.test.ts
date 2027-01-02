/**
 * Tests of the messages between two connected racks: which values cross and how they arrive, the
 * bounds of a message, the errors that go without their data, the bytes and the fields that are
 * none of racku's, the pieces of a message, and the bytes of each kind of message of version 1.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#what-crosses
 * @decision .agents/decisions/261226_183908-connected-racks.md#the-protocol
 * @decision .agents/decisions/261226_183908-connected-racks.md#bounds
 */
import { describe, expect, test } from "bun:test";
import { connector, event, RackError, rpc } from "racku";
import * as v from "valibot";
import { encode } from "../src/ai/msgpack.ts";
import { describeConnector } from "../src/connector.ts";
import { toWireError, type WireError } from "../src/errors.ts";
import {
  CONTAINERS_MAX,
  checkMessage,
  DEPTH_MAX,
  decodeMessage,
  encodeMessage,
  Joiner,
  MESSAGE_MAX,
  type Message,
  PIECE,
  PROTOCOL,
  piecesOf,
  type Refusal,
  type Side,
} from "../src/racks/wire.ts";
import {
  STREAM_PIECE,
  StreamChannel,
  type StreamMessage,
  type StreamOptions,
  StreamSender,
  takeStream,
} from "../src/streams.ts";
import { randomFrom } from "./fixtures/racks/random.ts";

type Fields = Record<string, unknown>;

const answer = (value: unknown): Message => ({ t: "result", id: 1, ok: true, value });

/** What arrives of a value, through the bytes of the message that brings it. */
const crossed = (value: unknown): unknown => decodeMessage(encodeMessage(answer(value))).value;

/** The code and the message of the refusal of a value. */
function refused(value: unknown, code?: Refusal): string {
  try {
    encodeMessage(answer(value), code);
  } catch (error) {
    if (error instanceof RackError) return `${error.code}: ${error.message}`;
    throw error;
  }
  throw new Error("the value crosses");
}

/** A value written out, with all that a device can tell apart in it, but for an error's stack. */
function written(value: unknown): string {
  // JSON writes the half of a surrogate pair as its number.
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value !== "object" || value === null) return Object.is(value, -0) ? "-0" : `${value}`;
  const list = (items: Iterable<unknown>) => [...items].map(written).join(", ");
  if (Array.isArray(value)) return `[${list(value)}]`;
  const kind: string = Object.getPrototypeOf(value)?.constructor.name;
  if (value instanceof Error) return `${kind}(${list([value.name, value.message])})`;
  if (value instanceof Date) return `${kind}(${value.getTime()})`;
  if (value instanceof Map || value instanceof Set) return `${kind}(${list(value)})`;
  if (value instanceof ArrayBuffer) return `${kind}(${new Uint8Array(value).toHex()})`;
  if (ArrayBuffer.isView(value)) {
    const { buffer, byteOffset, byteLength } = value;
    return `${kind}(${new Uint8Array(buffer, byteOffset, byteLength).toHex()})`;
  }
  const entries = Object.entries(value).map(([key, item]) => `${written(key)}: ${written(item)}`);
  return `${kind === "Object" ? "" : kind}{${entries.join(", ")}}`;
}

const BYTES = Uint8Array.from({ length: 32 }, (_, index) => (index * 37) % 256).buffer;

/** Values of every type that crosses. */
const VALUES: readonly unknown[] = [
  null,
  undefined,
  true,
  false,
  ...[0, -0, 1, -1, 1.5, 5e-324, 2 ** 31, 2 ** 53 - 1, 1 - 2 ** 53, 2 ** 53, 2 ** 64],
  ...[-(2 ** 63), Number.MAX_VALUE, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
  ...[0n, 255n, -1n, 2n ** 64n, -(2n ** 200n)],
  ...["", "stock", "\0", "é \u{1f600}", "\ufeffmark", "\ud83d", "a\ude00b"],
  ...[new Date(0), new Date(-1), new Date(1_798_342_277_427), new Date(Number.NaN)],
  new Map(),
  new Map<unknown, unknown>([
    ["b", 1],
    ["a", new Set([2])],
    [{ key: 1 }, undefined],
  ]),
  new Set(),
  new Set<unknown>(["b", "a", [1], Number.NaN]),
  ...[Error, EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError].map(
    (kind) => new kind("it went wrong"),
  ),
  new Error("half of a pair: \ud83d"),
  new ArrayBuffer(0),
  BYTES,
  ...[Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array],
  ...[Float16Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array],
  new DataView(BYTES, 3, 5),
  {},
  { b: 1, a: undefined },
  { constructor: 1, toString: 2, length: 3 },
  { "\0": ["Date", 5] },
  { "\0": 1, a: 2 },
  { "\ud800": 1 },
  JSON.parse('{ "__proto__": { "a": 1 } }'),
  [],
  [undefined, [null], "a"],
  // Of a part of the buffer, so that no more than that crosses.
].map((value) =>
  typeof value === "function" && "BYTES_PER_ELEMENT" in value
    ? new (value as Uint8ArrayConstructor)(BYTES, 8, 16 / value.BYTES_PER_ELEMENT)
    : value,
);

/** What can hold another value. */
const CONTAINERS: readonly ((value: unknown) => unknown)[] = [
  (value) => [0, value],
  (value) => ({ a: value, b: 0 }),
  (value) => new Map([[value, value]]),
  (value) => new Set([value]),
  (value) => ({ "\0": value }),
  (value) => ({ "\ud800": value, ["__proto__"]: value }),
];

describe("the values that cross", () => {
  /** What arrives other than from a structured clone, of the values that `check` got. */
  function comparison(): { check: (value: unknown) => void; differences: string[] } {
    const differences: string[] = [];
    const check = (value: unknown) => {
      const cloned = structuredClone(value);
      const expected = written(cloned);
      const arrived = written(crossed(cloned));
      if (arrived !== expected) differences.push(`${expected} arrived as ${arrived}`);
    };
    return { check, differences };
  }

  test("a value of each type arrives as a structured clone gives it, alone and inside every other", () => {
    // So the comparison tells each of them from all others.
    expect(new Set(VALUES.map(written)).size).toBe(VALUES.length);
    const { check, differences } = comparison();
    for (const value of VALUES) {
      check(value);
      for (const outer of CONTAINERS) for (const inner of CONTAINERS) check(outer(inner(value)));
    }
    expect(differences).toEqual([]);
  });

  test("so does what random values of several parts hold", () => {
    const random = randomFrom(20270101);
    const keys = ["a", "b", "\0", "\ud800", "__proto__", "1", "toString"];
    const make = (depth: number): unknown => {
      const kind = depth === 0 ? 0 : random.below(7);
      if (kind < 3) return random.pick(VALUES);
      const items = Array.from({ length: random.below(5) }, () => make(depth - 1));
      if (kind === 3) return items;
      if (kind === 4) return new Set(items);
      if (kind === 5) return new Map(items.map((item) => [make(depth - 1), item]));
      return Object.fromEntries(items.map((item) => [random.pick(keys), item]));
    };
    const { check, differences } = comparison();
    for (let index = 0; index < 3000; index++) check(make(5));
    expect(differences).toEqual([]);
  });

  // @doc docs/guides/connected-racks.md#what-crosses
  test("an error has only its name and message, an array only its elements, and one object twice arrives as two", () => {
    const error = Object.assign(new TypeError("no", { cause: new Error("why") }), { code: "E_NO" });
    const arrived = crossed(error) as Fields;
    expect(written(arrived)).toBe('TypeError("TypeError", "no")');
    expect([arrived.cause, arrived.code]).toEqual([undefined, undefined]);
    // A name of its own goes along, and what isn't text stays away.
    expect(written(crossed(new DOMException("gone", "AbortError")))).toBe(
      'Error("AbortError", "gone")',
    );
    expect(written(crossed(Object.assign(new Error("x"), { name: "constructor" })))).toBe(
      'Error("constructor", "x")',
    );
    expect(written(crossed(Object.assign(new Error("x"), { name: 5, message: {} })))).toBe(
      'Error("Error", "")',
    );

    expect(Object.keys(crossed("in stock".match(/st/)) as object)).toEqual(["0"]);
    const list = ["a", "b", "c"];
    delete list[1];
    expect([1 in list, 1 in (crossed(list) as string[])]).toEqual([false, true]);
    expect(written(crossed(list))).toBe('["a", undefined, "c"]');

    const shelf = {};
    const [first, second] = crossed([shelf, shelf]) as object[];
    expect(first === second).toBe(false);
  });

  test("a long text of halves of surrogate pairs arrives whole", () => {
    const text = `${"\ud800".repeat(20_000)}a\udfff`;
    expect(crossed(text) === text).toBe(true);
  });

  test("the value that goes stays as it is", () => {
    const value = { a: [1, 5n, { b: new Date(5) }], c: new Map([[Number.NaN, "\ud800"]]), d: 1 };
    const before = written(value);
    encodeMessage(answer(value));
    expect(written(value)).toBe(before);
  });

  test("the input of a call, the payload of an event, and an object without a prototype cross too", () => {
    const value = { at: new Date(5), count: 5n };
    const call: Message = { t: "call", id: 1, port: "stock", member: "get", input: value };
    expect(written(decodeMessage(encodeMessage(call)).input)).toBe(written(value));
    const moved: Message = { t: "event", n: 1, port: "stock", event: "moved", payload: value };
    expect(written(decodeMessage(encodeMessage(moved)).payload)).toBe(written(value));
    expect(written(crossed(Object.assign(Object.create(null), value)))).toBe(written(value));
  });
});

describe("the values that can't cross", () => {
  const OTHERS: readonly [unknown, string][] = [
    [() => {}, "is a function"],
    [Symbol("a"), "is a symbol"],
    [/a/, "is an instance of RegExp"],
    [new Blob(["a"]), "is an instance of Blob"],
    [new ReadableStream(), "is an instance of ReadableStream"],
    [new WeakMap(), "is an instance of WeakMap"],
    [Object(1), "is an instance of Number"],
    [new (class Shelf {})(), "is an instance of Shelf"],
    [new SharedArrayBuffer(1), "is an instance of SharedArrayBuffer"],
    [new Uint8Array(new SharedArrayBuffer(1)), "lies in a SharedArrayBuffer"],
    [new DataView(new SharedArrayBuffer(1)), "lies in a SharedArrayBuffer"],
  ];

  // @doc docs/guides/connected-racks.md#what-crosses
  test("a value of any other type is refused, with its place by the keys on the way to it", () => {
    for (const [value, what] of OTHERS) {
      const refusal = `${what}, which can't cross to another rack`;
      expect(refused(value)).toBe(`RACK_INVALID_INPUT: the value ${refusal}`);
      expect(refused({ shelves: [0, { found: value }] }, "RACK_INVALID_OUTPUT")).toBe(
        `RACK_INVALID_OUTPUT: the value at .shelves[1].found ${refusal}`,
      );
    }
    const place = (value: unknown) => / at (.*) is an /.exec(refused(value))?.[1];
    expect(place(new Map([["a", [/a/]]]))).toBe(".entries()[0][1][0]");
    expect(place(new Set([1, /a/]))).toBe(".entries()[1]");
    expect(place([{ "\0": /a/ }])).toBe("[0].entries()[0][1]");
    // What was passed on the way is no part of it.
    expect(place([[1], { a: new Map([[1, 2]]), b: new Date(0) }, /a/])).toBe("[2]");
  });

  test("a place keeps 200 characters of its keys", () => {
    expect(refused({ ["k".repeat(199)]: /a/ })).toContain(` at .${"k".repeat(199)} is an `);
    expect(refused({ ["k".repeat(200)]: /a/ })).toContain(` at .${"k".repeat(198)}… is an `);
  });
});

describe("the bounds of a message", () => {
  // @doc docs/reference/limits.md#connected-racks
  test("a message holds 64 MiB, and no byte more", () => {
    const around = encodeMessage(answer(new Uint8Array(PIECE))).length - PIECE;
    const most = encodeMessage(answer(new Uint8Array(MESSAGE_MAX - around)));
    expect(most.length).toBe(64 * 1024 * 1024);
    expect((decodeMessage(most).value as Uint8Array).length).toBe(MESSAGE_MAX - around);
    expect(refused(new Uint8Array(MESSAGE_MAX - around + 1))).toBe(
      "RACK_INVALID_INPUT: the value can't cross to another rack: the value takes more than 67108864 bytes",
    );
  });

  test("a value that holds a part many times over is walked through no further than a message goes", () => {
    const MiB = 1024 * 1024;
    const text = "x".repeat(MiB);
    for (const part of [text, { [text]: 1 }, new Array(MiB).fill(1)]) {
      let reads = 0;
      // Written out, it would take a gigabyte at least.
      const value = new Proxy(new Array(1024).fill(part), {
        get(target, key, receiver) {
          if (typeof key === "string" && key !== "length") reads++;
          return Reflect.get(target, key, receiver);
        },
      });
      expect(refused(value)).toBe(
        "RACK_INVALID_INPUT: the value can't cross to another rack: the value takes more than 67108864 bytes",
      );
      expect(reads).toBeLessThanOrEqual(64);
    }
  });

  // @doc docs/reference/limits.md#connected-racks
  test("a message holds 2^22 arrays and maps, its own among them, and none more", () => {
    const empties = (count: number): unknown[] => new Array(count).fill([]);
    // Beside them, the map of the message, and the array around them.
    const most = CONTAINERS_MAX - 2;
    expect((decodeMessage(encodeMessage(answer(empties(most)))).value as unknown[]).length).toBe(
      most,
    );
    const refusal =
      "the value takes more than 4194304 arrays and maps, which can't cross to another rack";
    expect(refused(empties(most + 1))).toBe(`RACK_INVALID_INPUT: ${refusal}`);
    // The slot of a stream is an array too, and the number that the messages of one have is none.
    expect(() => encodeMessage({ ...answer(empties(most)), s: [null, 1] } as Message)).toThrow(
      refusal,
    );
    const error = { code: "TORN", message: "it is torn", data: empties(most - 1) };
    const torn = decodeMessage(encodeMessage({ t: "stream", k: "error", s: 1, error })).error;
    expect(((torn as WireError).data as unknown[]).length).toBe(most - 1);
    expect(() => decodeMessage(encode(answer(empties(most + 1))))).toThrow(
      "sent bytes that aren't a message: the value holds more than 4194304 arrays and maps",
    );
  });

  // @doc docs/reference/limits.md#connected-racks
  // @doc docs/guides/connected-racks.md#what-crosses
  test("a message holds 100 levels of arrays and maps, its own among them, and none more", () => {
    const nested = (levels: number, value: unknown): unknown =>
      levels === 0 ? value : [nested(levels - 1, value)];
    const deepest = nested(DEPTH_MAX - 1, 5);
    expect(written(crossed(deepest))).toBe(written(deepest));
    const refusal = "is more than 100 arrays and maps deep, which can't cross to another rack";
    expect(refused(nested(DEPTH_MAX, 5))).toBe(
      `RACK_INVALID_INPUT: the value at ${"[0]".repeat(66)}[… ${refusal}`,
    );
    // What MessagePack lacks takes two levels, its entries one, and each of them another.
    for (const [value, levels] of [
      [5n, 2],
      [new Set([5]), 3],
      [new Map([[5, 5]]), 4],
      [{ "\0": 5 }, 4],
      [new Error("\ud800"), 4],
    ] as const) {
      const most = nested(DEPTH_MAX - 1 - levels, value);
      expect(written(crossed(most))).toBe(written(most));
      expect(refused([most])).toContain(refusal);
    }
    const circle: Fields = {};
    circle.a = circle;
    expect(refused(circle)).toContain(refusal);
    expect(() =>
      decodeMessage(encode(answer(nested(DEPTH_MAX, 5)), { maxDepth: DEPTH_MAX + 1 })),
    ).toThrow("sent bytes that aren't a message: the value nests more than 100 containers");
  });
});

describe("the errors that always go", () => {
  const CARRIERS: readonly [string, (error: WireError) => Message][] = [
    ["a call", (error) => ({ t: "result", id: 1, ok: false, error })],
    ["a stream whose source failed", (error) => ({ t: "stream", k: "error", s: 1, error })],
    ["a stream that its reader left", (error) => ({ t: "stream", k: "cancel", s: 1, error })],
  ];

  for (const [name, carry] of CARRIERS) {
    const arrived = (error: WireError, room?: number) => {
      const bytes = encodeMessage(carry(error), "RACK_INVALID_OUTPUT", room);
      return { error: decodeMessage(bytes).error as WireError, size: bytes.length };
    };

    test(`the error of ${name} keeps its data, and loses what can't cross`, () => {
      const data = { at: new Date(5), why: new Map([["a", 5n]]) };
      const error = { code: "NO_STOCK", message: "none left", data };
      expect(written(arrived(error).error)).toBe(written(error));
      expect(written(arrived({ ...error, data: { found: /a/ } }).error)).toBe(
        '{"code": "NO_STOCK", "message": "none left"}',
      );
      // A half of a surrogate pair, which UTF-8 lacks.
      const halves = { code: "NO\ud800", message: "half \udc00" };
      expect(written(arrived(halves).error)).toBe(written(halves));
      expect(written(arrived({ ...halves, data: /a/ }).error)).toBe(written(halves));
    });

    test(`the error of ${name} keeps 16,384 characters of its code and its message when its data can't cross`, () => {
      const long = { code: "C".repeat(16_385), message: "m".repeat(20_000) };
      expect(arrived(long).error).toEqual(long);
      const cut = { code: `${"C".repeat(16_383)}…`, message: `${"m".repeat(16_383)}…` };
      expect(arrived({ ...long, data: /a/ }).error).toEqual(cut);
      // Between two characters, not within one of two units.
      const pairs = { code: "C", message: `m${"\u{1f600}".repeat(10_000)}`, data: /a/ };
      expect(arrived(pairs).error.message).toBe(`m${"\u{1f600}".repeat(8_191)}…`);
    });

    test(`the error of ${name} is cut to the room that there is, and up to 2 KiB need none`, () => {
      const plain = { code: "NO_STOCK", message: "none left" };
      const sized = (size: number) => ({ ...plain, data: "d".repeat(size) });
      const most = 2048 - (arrived(sized(1000)).size - 1000);
      expect(arrived(sized(most), 0)).toEqual({ error: sized(most), size: 2048 });
      expect(arrived(sized(most + 1), 2048).error).toEqual(plain);
      expect(arrived(sized(most + 1), 2049).error).toEqual(sized(most + 1));
      // Each character takes three bytes.
      const long = { code: "€".repeat(20_000), message: "€".repeat(20_000) };
      const fits = arrived(long, 100_000);
      expect(fits.error.message).toBe(`${"€".repeat(16_383)}…`);
      const short = arrived(long, 50_000);
      expect(short.error).toEqual({ code: `${"€".repeat(99)}…`, message: `${"€".repeat(499)}…` });
      expect(short.size).toBeLessThanOrEqual(2048);
    });
  }
});

describe("bytes that no rack sends", () => {
  const AREN_T = "the other rack sent bytes that aren't a message: ";

  test("bytes that hold no message, or not all of one, or more, are refused", () => {
    const message = encodeMessage(answer({ a: [5n, "text", new Uint8Array(3)] }));
    for (let size = 0; size < message.length; size++) {
      expect(() => decodeMessage(message.subarray(0, size))).toThrow(AREN_T);
    }
    expect(() => decodeMessage(Buffer.concat([message, new Uint8Array(1)]))).toThrow(AREN_T);
    for (const value of [null, 5, "result", new Uint8Array(3), [answer(5)]]) {
      expect(() => decodeMessage(encode(value))).toThrow(AREN_T);
    }
  });

  test("a tag that stands for no value is refused", () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const tags: unknown[] = [
      ...[null, 5, "Date", {}, [], [5], ["nothing like it"], ["toString"], ["constructor", bytes]],
      ...[["number"], ["number", 5], ["number", "1"], ["number", "-0"]],
      ...[["bigint"], ["bigint", 5], ["bigint", ""], ["bigint", "-"], ["bigint", "0x1"]],
      ...[
        ["bigint", "1g"],
        ["bigint", "1 "],
        ["bigint", "1".repeat(10).toUpperCase().concat("A")],
      ],
      ...[["utf16"], ["utf16", "text"], ["utf16", bytes]],
      ...[["Date"], ["Date", "1970"], ["Date", [5]]],
      ...[["Map"], ["Map", 5], ["Map", [5]], ["Map", [[1]]], ["Map", [[1, 2, 3]]], ["Map", {}]],
      ...[["Set"], ["Set", 5], ["Set", {}]],
      ...[["Error"], ["Error", "TypeError"], ["Error", 5, "no"], ["Error", "TypeError", 5]],
      ...[["object"], ["object", {}], ["object", [["a"]]], ["object", [[5, 1]]]],
      ...[["ArrayBuffer"], ["ArrayBuffer", "text"], ["SharedArrayBuffer", bytes]],
      // MessagePack has bytes, and a view's own size isn't a part of it.
      ...[["Uint8Array", bytes], ["Int8Array"], ["Int8Array", [1]], ["Uint16Array", bytes]],
    ];
    for (const tag of tags) {
      expect(() => decodeMessage(encode(answer([{ "\0": tag }])))).toThrow(AREN_T);
    }
  });

  test("a tag stands for a value only where a device's value is", () => {
    const five = { "\0": ["bigint", "5"] };
    const message = decodeMessage(encode({ t: "result", id: five, ok: true, value: five }));
    expect(written(message)).toBe(
      '{"t": "result", "id": {"\\u0000": ["bigint", "5"]}, "ok": true, "value": 5n}',
    );
    expect(decodeMessage(encode({ t: "ports", ports: five })).ports).toEqual(five);
    // Nor does one beside other keys.
    expect(decodeMessage(encode(answer({ ...five, a: 1 }))).value).toEqual({ ...five, a: 1 });
  });

  test("messages with a few bytes changed are refused as such, or are messages still", () => {
    const random = randomFrom(20270102);
    const messages = [
      ...VALUES.map((value) => encodeMessage(answer([value, { value }]))),
      ...VERSION_1.map(([, , , bytes]) => Buffer.from(bytes, "latin1")),
    ];
    const other = new Set<string>();
    for (let index = 0; index < 20_000; index++) {
      const bytes = random.pick(messages).slice();
      for (let changes = 1 + random.below(4); changes > 0; changes--) {
        bytes[random.below(bytes.length)] = random.pick([0, 0x80, 0x90, 0xc1, 0xdd, 0xdf, 0xff]);
      }
      try {
        checkMessage(random.pick(["switch", "uplink"]), decodeMessage(bytes));
      } catch (error) {
        const { message } = error as Error;
        if (!message.startsWith("the other rack sent ")) other.add(message);
      }
    }
    expect([...other]).toEqual([]);
  });
});

describe("the fields of a message", () => {
  const error = { code: "NO_STOCK", message: "none left" };
  const call = { t: "call", id: 1, port: "stock", member: "get", input: 5 };
  const given = { t: "result", id: 1, ok: true, value: 5 };
  const happened = { t: "event", n: 1, port: "stock", event: "moved", payload: 5 };
  const stock = { id: "stock/v1", members: { get: "rpc" } };
  const offered = { t: "ports", epoch: "a", next: 1, ports: { stock } };
  const stream = [
    { t: "stream", s: 1, k: "chunk", data: new ArrayBuffer(1) },
    { t: "stream", s: 1, k: "chunk", data: new ArrayBuffer(STREAM_PIECE) },
    { t: "stream", s: 1, k: "end" },
    { t: "stream", s: 1, k: "error", error },
    { t: "stream", s: 1, k: "cancel", error },
    { t: "stream", s: 1, k: "credit", bytes: 1 },
    { t: "stream", s: 1, k: "credit", bytes: STREAM_PIECE },
  ];

  /** Messages that each side takes, with the least and the most that their fields may say. */
  const TAKEN: Record<Side, readonly Fields[]> = {
    switch: [
      { t: "open", after: 0 },
      call,
      { ...call, id: Number.MAX_SAFE_INTEGER, input: undefined, ms: 0.5, s: [null, 1] },
      { ...call, s: ["body", 1] },
      { t: "cancel", id: 1 },
      { t: "alive" },
      ...stream,
    ],
    uplink: [
      offered,
      { ...offered, ports: {} },
      given,
      { ...given, value: undefined, s: ["body", 1] },
      { t: "result", id: 1, ok: false, error },
      { t: "result", id: 1, ok: false, error: { ...error, data: 5 } },
      happened,
      { ...happened, payload: undefined },
      { t: "missed", count: 1 },
      { t: "leaving", taken: 0 },
      { t: "left" },
      { t: "alive" },
      ...stream,
    ],
  };

  const without = (message: Fields, field: string): Fields =>
    Object.fromEntries(Object.entries(message).filter(([key]) => key !== field));
  /** Messages with a field each that isn't one of their kind. */
  const MALFORMED: Record<Side, readonly Fields[]> = {
    switch: [
      ...[undefined, -1, 0.5, "0", 2 ** 53].map((after) => ({ t: "open", after })),
      ...[undefined, 0, 1.5, "1", 2 ** 53].map((id) => ({ ...call, id })),
      ...["port", "member"].flatMap((name) => [{ ...call, [name]: 5 }, without(call, name)]),
      without(call, "input"),
      ...[0, -1, "5", null, Number.NaN].map((ms) => ({ ...call, ms })),
      ...[5, [], ["body"], [5, 1], ["body", "1"], ["body", -1]].map((s) => ({ ...call, s })),
      ...[undefined, 0, "1"].map((id) => ({ t: "cancel", id })),
    ],
    uplink: [
      ...[undefined, 5].map((epoch) => ({ ...offered, epoch })),
      ...[undefined, 0, 1.5].map((next) => ({ ...offered, next })),
      ...[undefined, [], "stock"].map((ports) => ({ ...offered, ports })),
      ...[
        5,
        { members: {} },
        { id: 5, members: {} },
        { id: "stock/v1" },
        { id: "stock/v1", members: [] },
        { id: "stock/v1", members: { get: 5 } },
      ].map((other) => ({ ...offered, ports: { stock, other } })),
      ...[undefined, 0, "1"].map((id) => ({ ...given, id })),
      ...[undefined, 1, "true"].map((ok) => ({ ...given, ok, error })),
      without(given, "value"),
      { ...given, s: ["body"] },
      ...[undefined, 5, {}, { code: "A" }, { message: "a" }, { code: 5, message: "a" }].map(
        (wrong) => ({ t: "result", id: 1, ok: false, error: wrong }),
      ),
      ...[undefined, 0, "1"].map((n) => ({ ...happened, n })),
      ...["port", "event"].flatMap((name) => [{ ...happened, [name]: 5 }, without(happened, name)]),
      without(happened, "payload"),
      ...[undefined, 0, "1"].map((count) => ({ t: "missed", count })),
      ...[undefined, -1, "0"].map((taken) => ({ t: "leaving", taken })),
    ],
  };
  const STREAM_MALFORMED: readonly Fields[] = [
    ...[undefined, -1, "1"].map((s) => ({ t: "stream", s, k: "end" })),
    ...[undefined, 5, "pause"].map((k) => ({ t: "stream", s: 1, k })),
    ...[undefined, "text", new ArrayBuffer(0), new ArrayBuffer(STREAM_PIECE + 1)].map((data) => ({
      t: "stream",
      s: 1,
      k: "chunk",
      data,
    })),
    ...["error", "cancel"].map((k) => ({ t: "stream", s: 1, k, error: { code: "A" } })),
    ...[undefined, 0, 0.5, STREAM_PIECE + 1].map((bytes) => ({
      t: "stream",
      s: 1,
      k: "credit",
      bytes,
    })),
  ];

  for (const side of ["switch", "uplink"] as const) {
    const who = side === "switch" ? "a switch" : "an uplink";

    test(`${who} takes the messages of the other side, and ignores fields that it doesn't know`, () => {
      for (const message of TAKEN[side]) {
        expect(checkMessage(side, message) as unknown).toBe(message);
        const more = { ...message, later: 5 };
        expect(checkMessage(side, more) as unknown).toBe(more);
      }
    });

    test(`${who} refuses a message whose fields aren't those of its kind`, () => {
      for (const message of [...MALFORMED[side], ...STREAM_MALFORMED]) {
        expect(() => checkMessage(side, message)).toThrow(
          `the other rack sent a malformed message: ${message.t}`,
        );
      }
    });

    test(`${who} refuses every kind that the other side doesn't send`, () => {
      const own = TAKEN[side === "switch" ? "uplink" : "switch"].filter(
        ({ t }) => t !== "alive" && t !== "stream",
      );
      const greetings = [{ t: "hello", v: 1, nonce: new Uint8Array(32) }, { t: "proof" }];
      for (const message of [...own, ...greetings, { t: "toString" }, { t: "k".repeat(40) }]) {
        expect(() => checkMessage(side, message)).toThrow(
          `the other rack sent a message of a kind that this side doesn't take: ${message.t}`,
        );
      }
      const kind = (t: unknown) => () => checkMessage(side, { t });
      expect(kind(5)).toThrow(/take: number$/);
      expect(kind(undefined)).toThrow(/take: undefined$/);
      expect(kind("k".repeat(41))).toThrow(/take: k{39}…$/);
    });
  }
});

describe("the pieces of a message", () => {
  const random = randomFrom(20270103);

  // @doc docs/reference/limits.md#connected-racks
  test("a message goes in pieces of 64 KiB, each but the last of them full, and arrives whole", () => {
    // One joiner takes all of them, one after the other.
    const joiner = new Joiner();
    for (const size of [0, 1, 65_535, 65_536, 65_537, 131_072, 200_000]) {
      const message = random.bytes(size);
      const pieces = [...piecesOf(message)];
      const full = Math.max(0, Math.ceil(size / 65_536) - 1);
      expect(pieces.map((piece) => [piece[0], piece.length - 1])).toEqual([
        ...new Array(full).fill([1, 65_536]),
        [0, size - full * 65_536],
      ]);
      const last = pieces.pop() as Uint8Array;
      for (const piece of pieces) expect(joiner.push(piece, size)).toBeUndefined();
      const whole = joiner.push(last, size) as Uint8Array;
      expect(Buffer.compare(whole, message)).toBe(0);
    }
  });

  test("a message that isn't whole keeps none of the bytes of the WebSocket", () => {
    const message = random.bytes(PIECE + 5);
    const [first, last] = [...piecesOf(message)] as [Uint8Array, Uint8Array];
    const joiner = new Joiner();
    joiner.push(first, MESSAGE_MAX);
    first.fill(0);
    expect(Buffer.compare(joiner.push(last, MESSAGE_MAX) as Uint8Array, message)).toBe(0);
  });

  test("a piece without its first byte, or of another size than its own, is refused", () => {
    const piece = (first: number, size: number) => {
      const bytes = new Uint8Array(size + 1);
      bytes[0] = first;
      return () => new Joiner().push(bytes, MESSAGE_MAX);
    };
    const unmarked = "the other rack sent a piece without its first byte";
    expect(() => new Joiner().push(new Uint8Array(0), MESSAGE_MAX)).toThrow(unmarked);
    expect(piece(2, 5)).toThrow(unmarked);
    const size = "the other rack sent a piece of another size than its own";
    expect(piece(1, PIECE - 1)).toThrow(size);
    expect(piece(1, PIECE + 1)).toThrow(size);
    expect(piece(0, PIECE + 1)).toThrow(size);
  });

  test("the pieces of a message that has more bytes than it may are refused as they come", () => {
    const pieces = [...piecesOf(new Uint8Array(3 * PIECE))] as [Uint8Array, Uint8Array, Uint8Array];
    const joiner = new Joiner();
    const most = 2 * PIECE;
    expect(joiner.push(pieces[0], most)).toBeUndefined();
    expect(joiner.push(pieces[1], most)).toBeUndefined();
    expect(() => joiner.push(pieces[2], most)).toThrow(
      `the other rack sent a message of more than ${most} bytes`,
    );
    expect(() => new Joiner().push(new Uint8Array([0, 1, 2]), 1)).toThrow("more than 1 bytes");
  });
});

/** What the ends of a stream post: from a source that gives `chunks`, and then ends or fails. */
async function posted(
  chunks: Uint8Array[],
  failure?: RackError,
  read: (stream: ReadableStream<Uint8Array>) => Promise<unknown> = (stream) => stream.bytes(),
): Promise<Record<StreamMessage["k"], StreamMessage[]>> {
  const messages = { chunk: [], end: [], error: [], credit: [], cancel: [] } as Record<
    StreamMessage["k"],
    StreamMessage[]
  >;
  const ended: Promise<void>[] = [];
  const options = (): StreamOptions => {
    const { promise, resolve } = Promise.withResolvers<void>();
    ended.push(promise);
    const counters = { opened: 0, open: 0, bytesSent: 0, bytesReceived: 0, errors: {} };
    return { idle: 60_000, where: "stock.take", counters, onEnd: () => resolve() };
  };
  const source = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks.shift();
      if (chunk !== undefined) controller.enqueue(chunk);
      else if (failure !== undefined) controller.error(failure);
      else controller.close();
    },
  });
  // Each end gets a message from its bytes, and once it has gone out, as from another rack.
  const pass = (to: () => StreamChannel) => (message: StreamMessage) => {
    messages[message.k].push(message);
    const arrived = decodeMessage(encodeMessage(message)) as unknown as StreamMessage;
    queueMicrotask(() => to().onMessage(arrived));
  };
  const sending = new StreamChannel(pass(() => receiving));
  const receiving: StreamChannel = new StreamChannel(pass(() => sending));
  const id = sending.attach(new StreamSender(source, "RACK_INVALID_INPUT", options()));
  const { stream } = receiving.receive(id, options());
  await read(stream).catch(() => {});
  await Promise.all(ended);
  return messages;
}

const Stock = connector("stock/v1", {
  get: rpc(v.string(), v.number()),
  moved: event(v.string()),
});
const body = takeStream({ name: "a", body: new ReadableStream() }, "", "");
const noStock = new RackError("NO_STOCK", "none left", { sku: 5 });
const whole = await posted([new Uint8Array([1, 2, 3])]);
const broken = await posted([], noStock);
const left = await posted([], undefined, (stream) => stream.cancel(noStock));

const BOTH: readonly Side[] = ["switch", "uplink"];

/**
 * A message of each kind of version 1, the sides that take it after the proofs, and its bytes, a
 * character for each. What the rest of racku gives for a field is made by that, so that no change
 * there alters a message unnoticed.
 */
const VERSION_1: readonly [
  name: string,
  takers: readonly Side[],
  message: Message | undefined,
  bytes: string,
][] = [
  [
    "a hello",
    [],
    { t: "hello", v: PROTOCOL, nonce: new Uint8Array(32).fill(7) },
    `\x83\xa1t\xa5hello\xa1v\x01\xa5nonce\xc4\x20${"\x07".repeat(32)}`,
  ],
  [
    "a proof",
    [],
    { t: "proof", mac: new Uint8Array(32).fill(9) },
    `\x82\xa1t\xa5proof\xa3mac\xc4\x20${"\x09".repeat(32)}`,
  ],
  [
    "the ports of a switch",
    ["uplink"],
    { t: "ports", epoch: "a5", next: 300, ports: { stock: describeConnector(Stock) } },
    "\x84\xa1t\xa5ports\xa5epoch\xa2a5\xa4next\xcd\x01\x2c\xa5ports\x81" +
      "\xa5stock\x82\xa2id\xa8stock/v1\xa7members\x82\xa3get\xa3rpc\xa5moved\xa5event",
  ],
  ["an open", ["switch"], { t: "open", after: 299 }, "\x82\xa1t\xa4open\xa5after\xcd\x01\x2b"],
  [
    "a call",
    ["switch"],
    { t: "call", id: 1, port: "stock", member: "get", input: "a" },
    "\x85\xa1t\xa4call\xa2id\x01\xa4port\xa5stock\xa6member\xa3get\xa5input\xa1a",
  ],
  [
    "a call with a time left and a stream",
    ["switch"],
    {
      t: "call",
      id: 2,
      port: "stock",
      member: "take",
      input: body?.value,
      ms: 1500,
      s: [body?.key ?? null, 1],
    },
    "\x87\xa1t\xa4call\xa2id\x02\xa4port\xa5stock\xa6member\xa4take" +
      "\xa5input\x82\xa4name\xa1a\xa4body\xc0\xa2ms\xcd\x05\xdc\xa1s\x92\xa4body\x01",
  ],
  ["a cancelled call", ["switch"], { t: "cancel", id: 2 }, "\x82\xa1t\xa6cancel\xa2id\x02"],
  [
    "a result",
    ["uplink"],
    { t: "result", id: 1, ok: true, value: 5 },
    "\x84\xa1t\xa6result\xa2id\x01\xa2ok\xc3\xa5value\x05",
  ],
  [
    "a result that is a stream",
    ["uplink"],
    { t: "result", id: 1, ok: true, value: null, s: [null, 1] },
    "\x85\xa1t\xa6result\xa2id\x01\xa2ok\xc3\xa5value\xc0\xa1s\x92\xc0\x01",
  ],
  [
    "a result with an error",
    ["uplink"],
    { t: "result", id: 1, ok: false, error: toWireError(noStock) },
    "\x84\xa1t\xa6result\xa2id\x01\xa2ok\xc2\xa5error\x83" +
      "\xa4code\xa8NO_STOCK\xa7message\xa9none left\xa4data\x81\xa3sku\x05",
  ],
  [
    "an event",
    ["uplink"],
    { t: "event", n: 300, port: "stock", event: "moved", payload: "a" },
    "\x85\xa1t\xa5event\xa1n\xcd\x01\x2c\xa4port\xa5stock\xa5event\xa5moved\xa7payload\xa1a",
  ],
  [
    "a count of missed events",
    ["uplink"],
    { t: "missed", count: 5 },
    "\x82\xa1t\xa6missed\xa5count\x05",
  ],
  [
    "a switch that leaves",
    ["uplink"],
    { t: "leaving", taken: 2 },
    "\x82\xa1t\xa7leaving\xa5taken\x02",
  ],
  ["a connection that the switch has left", ["uplink"], { t: "left" }, "\x81\xa1t\xa4left"],
  [
    "the credit for a stream's start",
    BOTH,
    whole.credit[0],
    "\x84\xa1t\xa6stream\xa1k\xa6credit\xa1s\x01\xa5bytes\xce\x00\x04\x00\x00",
  ],
  [
    "a piece of a stream",
    BOTH,
    whole.chunk[0],
    "\x84\xa1t\xa6stream\xa1k\xa5chunk\xa1s\x01\xa4data\xc4\x03\x01\x02\x03",
  ],
  [
    "the credit for a piece that its reader took",
    BOTH,
    whole.credit[1],
    "\x84\xa1t\xa6stream\xa1k\xa6credit\xa1s\x01\xa5bytes\x03",
  ],
  ["the end of a stream", BOTH, whole.end[0], "\x83\xa1t\xa6stream\xa1k\xa3end\xa1s\x01"],
  [
    "a stream whose source failed",
    BOTH,
    broken.error[0],
    "\x84\xa1t\xa6stream\xa1k\xa5error\xa1s\x01\xa5error\x83" +
      "\xa4code\xa8NO_STOCK\xa7message\xa9none left\xa4data\x81\xa3sku\x05",
  ],
  [
    "a stream that its reader cancelled",
    BOTH,
    left.cancel[0],
    "\x84\xa1t\xa6stream\xa1k\xa6cancel\xa1s\x01\xa5error\x83" +
      "\xa4code\xa8NO_STOCK\xa7message\xa9none left\xa4data\x81\xa3sku\x05",
  ],
  ["a sign of life", BOTH, { t: "alive" }, "\x81\xa1t\xa5alive"],
];

/** A value of each kind that MessagePack lacks, and the bytes of what its tag holds. */
const VERSION_1_VALUES: readonly [value: unknown, bytes: string][] = [
  [undefined, "\x91\xa9undefined"],
  [Number.NaN, "\x92\xa6number\xa3NaN"],
  [Number.NEGATIVE_INFINITY, "\x92\xa6number\xa9-Infinity"],
  [255n, "\x92\xa6bigint\xa2ff"],
  [-16n, "\x92\xa6bigint\xa3-10"],
  ["a\ud83d", "\x92\xa5utf16\xc4\x04a\x00\x3d\xd8"],
  [new Date(300), "\x92\xa4Date\xcd\x01\x2c"],
  [new Date(Number.NaN), "\x92\xa4Date\xc0"],
  [new Map([["a", 1]]), "\x92\xa3Map\x91\x92\xa1a\x01"],
  [new Set(["a", 1]), "\x92\xa3Set\x92\xa1a\x01"],
  [new TypeError("no"), "\x93\xa5Error\xa9TypeError\xa2no"],
  [{ "\0": 1, a: 2 }, "\x92\xa6object\x92\x92\xa1\x00\x01\x92\xa1a\x02"],
  [new Uint8Array([1, 2]).buffer, "\x92\xabArrayBuffer\xc4\x02\x01\x02"],
  [new Uint16Array([1, 2]), "\x92\xabUint16Array\xc4\x04\x01\x00\x02\x00"],
  [new DataView(new ArrayBuffer(1)), "\x92\xa8DataView\xc4\x01\x00"],
];

describe("the bytes of version 1", () => {
  const encoded = (message: Message) => Buffer.from(encodeMessage(message)).toString("latin1");

  for (const [name, takers, message, bytes] of VERSION_1) {
    test(name, () => {
      expect(encoded(message as Message)).toBe(bytes);
      const arrived = decodeMessage(Buffer.from(bytes, "latin1"));
      expect(written(arrived)).toBe(written(message));
      for (const side of takers) expect(checkMessage(side, arrived) as unknown).toBe(arrived);
    });
  }

  test("the values that MessagePack lacks", () => {
    for (const [value, bytes] of VERSION_1_VALUES) {
      const message = `\x84\xa1t\xa6result\xa2id\x01\xa2ok\xc3\xa5value\x81\xa1\x00${bytes}`;
      expect(encoded(answer(value))).toBe(message);
      const arrived = decodeMessage(Buffer.from(message, "latin1")).value;
      expect(written(arrived)).toBe(written(value));
    }
  });
});
