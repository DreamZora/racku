/**
 * Tests for structured errors, their wire form, the reported form in which reports hold them, and
 * the writing of a device's log data by the same rule.
 *
 * @decision .agents/decisions/261116_024226-backplane-links.md#error-model
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#tests
 * @decision .agents/decisions/261211_073412-device-log-data.md#tests
 */
import { describe, expect, test } from "bun:test";
import {
  bigints,
  detailText,
  fromWireError,
  isCloneable,
  isRackError,
  measureLogData,
  measureReported,
  RackError,
  type ReportedWork,
  reportedError,
  reportedText,
  toWireError,
  type WireError,
  writeLogData,
  writtenData,
} from "../src/errors.ts";
import type { ReportedError } from "../src/reports.ts";

describe("RackError", () => {
  // @doc docs/reference/errors.md#rackerror
  test("is an Error with a code and data", () => {
    const error = new RackError("RACK_TIMEOUT", "took too long", { ms: 30_000 });
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("RackError");
    expect(error.code).toBe("RACK_TIMEOUT");
    expect(error.message).toBe("took too long");
    expect(error.data).toEqual({ ms: 30_000 });
  });
});

// An executable's firmware holds a copy of this module, with racku/ai.
// @decision .agents/decisions/261120_011627-single-executables.md#compiling-a-rack
describe("the errors of another copy of racku", () => {
  const load = async () => {
    // A module that Bun loads under another name, with a class of its own.
    const other = `${import.meta.dir}/../src/errors.ts?copy`;
    return (await import(other)) as typeof import("../src/errors.ts");
  };

  test("are RackErrors in each copy, which keeps their codes and data", async () => {
    const copy = await load();
    expect(copy.RackError).not.toBe(RackError);
    const theirs = new copy.RackError("ORDER_NOT_FOUND", "no order 7", { id: 7 });
    expect(Object.getPrototypeOf(theirs)).not.toBe(RackError.prototype);
    expect(theirs instanceof RackError).toBe(true);
    expect(new RackError("RACK_TIMEOUT", "late") instanceof copy.RackError).toBe(true);
    expect(isRackError(theirs)).toBe(true);
    const wire = { code: "ORDER_NOT_FOUND", message: "no order 7", data: { id: 7 } };
    expect(toWireError(theirs)).toEqual(wire);
    expect(JSON.parse(reportedText(theirs))).toEqual(wire);
    class Theirs extends copy.RackError {}
    expect(toWireError(new Theirs("OWN", "of a class of theirs"))).toEqual({
      code: "OWN",
      message: "of a class of theirs",
    });
  });

  test("aren't of a class that extends this copy's, nor is any other RackError", async () => {
    class Missing extends RackError {}
    const missing = new Missing("ORDER_NOT_FOUND", "no order 7");
    expect(missing instanceof Missing).toBe(true);
    expect(missing instanceof RackError).toBe(true);
    expect(new RackError("ORDER_NOT_FOUND", "no order 7") instanceof Missing).toBe(false);
    const copy = await load();
    expect(new copy.RackError("ORDER_NOT_FOUND", "no order 7") instanceof Missing).toBe(false);
  });

  test("are told from values that only look like them", () => {
    const mark = Symbol.for("racku.error");
    const looks = { code: "ORDER_NOT_FOUND", message: "no order 7", [mark]: true };
    const marked = Object.assign(new Error("no order 7"), looks);
    for (const value of [looks, marked, Object.create(null), () => {}, "text", null, undefined]) {
      expect(isRackError(value)).toBe(false);
    }
  });
});

describe("toWireError", () => {
  test("keeps the code, message, and data of a RackError", () => {
    const wire = toWireError(new RackError("ORDER_NOT_FOUND", "no order 7", { id: 7 }));
    expect(wire).toEqual({ code: "ORDER_NOT_FOUND", message: "no order 7", data: { id: 7 } });
  });

  test("drops data that is not structured-cloneable", () => {
    const wire = toWireError(new RackError("ORDER_NOT_FOUND", "no order 7", { retry() {} }));
    expect(wire).toEqual({ code: "ORDER_NOT_FOUND", message: "no order 7" });
    expect(Object.hasOwn(wire, "data")).toBe(false);
  });

  test("turns other errors into RACK_DEVICE_FAULT and keeps the message", () => {
    expect(toWireError(new TypeError("x is undefined"))).toEqual({
      code: "RACK_DEVICE_FAULT",
      message: "x is undefined",
    });
  });

  const thrownValues: Array<[string, unknown, string]> = [
    ["a string", "boom", "boom"],
    ["undefined", undefined, "undefined"],
    ["a number", 42, "42"],
    ["a plain object", { reason: "boom" }, "[object Object]"],
    ["an object without a prototype", Object.create(null), "[object Object]"],
  ];
  test.each(thrownValues)("converts %s without throwing", (_label, thrown, message) => {
    expect(toWireError(thrown)).toEqual({ code: "RACK_DEVICE_FAULT", message });
  });
});

describe("fromWireError", () => {
  test("revives a RackError after the wire form crosses a message port", async () => {
    const { port1, port2 } = new MessageChannel();
    try {
      const received = new Promise<WireError>((resolve) => {
        port2.onmessage = (message) => resolve(message.data);
      });
      port1.postMessage(toWireError(new RackError("ORDER_NOT_FOUND", "no order 7", { id: 7 })));
      const revived = fromWireError(await received);

      expect(revived).toBeInstanceOf(RackError);
      expect(revived.code).toBe("ORDER_NOT_FOUND");
      expect(revived.message).toBe("no order 7");
      expect(revived.data).toEqual({ id: 7 });
    } finally {
      port1.close();
      port2.close();
    }
  });
});

describe("isRackError", () => {
  test("accepts only RackError instances", () => {
    expect(isRackError(new RackError("RACK_TIMEOUT", "late"))).toBe(true);
    expect(isRackError(fromWireError({ code: "RACK_TIMEOUT", message: "late" }))).toBe(true);
    expect(isRackError(new Error("late"))).toBe(false);
    expect(isRackError({ code: "RACK_TIMEOUT", message: "late" })).toBe(false);
  });
});

describe("isCloneable", () => {
  test("accepts structured-cloneable values", () => {
    const values = [null, "text", 1, { list: [1, 2] }, new Uint8Array([1]), new Map([[1, 2]])];
    for (const value of values) expect(isCloneable(value)).toBe(true);
  });

  test("rejects functions, symbols, and objects that hold them", () => {
    for (const value of [() => 1, Symbol("s"), { run: () => 1 }]) {
      expect(isCloneable(value)).toBe(false);
    }
  });
});

// ---- The reported form ----

/** The reported form's text of an error, with what it is as an object, its work, and its time. */
function reported(error: unknown): {
  text: string;
  form: ReportedError;
  work: ReportedWork;
  ms: number;
} {
  const started = performance.now();
  const { text, work } = measureReported(error);
  const ms = performance.now() - started;
  return { text, form: JSON.parse(text) as ReportedError, work, ms };
}

/** A chain of arrays of one element each, `depth` deep. */
function chain(depth: number): unknown[] {
  let link: unknown[] = [];
  for (let level = 1; level < depth; level++) link = [link];
  return link;
}

/** An array that holds itself first, then `count` of `element`. */
function cycleFirst(count: number, element: unknown): unknown[] {
  const array: unknown[] = [];
  array.push(array);
  for (let index = 0; index < count; index++) array.push(element);
  return array;
}

function cyclic(): Record<string, unknown> {
  const loop: Record<string, unknown> = { name: "loop" };
  loop.self = loop;
  return loop;
}

function wide(keys: number): Record<string, number> {
  const object: Record<string, number> = {};
  for (let index = 0; index < keys; index++) object[`key${index}`] = index;
  return object;
}

/** The data that the tests give errors, by kind, as the fixture device throws it, and more. */
const KINDS: Array<[string, () => unknown]> = [
  ["a bigint", () => ({ count: 12345678901234567890n })],
  ["a boxed BigInt", () => ({ count: Object(12345678901234567890n) })],
  ["a bigint of millions of bits", () => ({ count: 2n ** 4_000_000n })],
  ["cyclic data", cyclic],
  ["a cyclic array that shares one chain thousands deep", () => cycleFirst(4_000, chain(4_000))],
  ["data deeper than JSON writes, under the clone's limit", () => chain(39_998)],
  ["data of millions of values", () => Array.from({ length: 2_000_000 }, (_, index) => index)],
  ["an object of 2 million keys", () => wide(2_000_000)],
  ["a Uint8Array of 64 MiB", () => new Uint8Array(64 * 1024 * 1024)],
  ["a Float64Array of 64 MiB", () => new Float64Array(8 * 1024 * 1024)],
  ["data longer than the bound", () => ({ text: "x".repeat(10_000) })],
  ["a forged Symbol.toStringTag", () => ({ [Symbol.toStringTag]: "BigInt" })],
  // biome-ignore lint/suspicious/noSparseArray: a hole, which JSON writes as null.
  ["a sparse array", () => [1, , 3, new Array(1e9)]],
  ["-0", () => -0],
  [
    "an object of thousands of members that JSON leaves out",
    () =>
      Object.fromEntries(Array.from({ length: 10_000 }, (_, index) => [`k${index}`, undefined])),
  ],
  ["a key of a million characters", () => ({ ["k".repeat(1_000_000)]: 1 })],
  [
    "a getter that throws",
    () => ({
      get broken() {
        throw new Error("getter");
      },
    }),
  ],
  [
    "a toJSON that throws",
    () => ({
      toJSON() {
        throw new Error("toJSON");
      },
    }),
  ],
  [
    "an array whose element has no conversion to text, in a cycle",
    () => {
      const array: unknown[] = [Object.create(null)];
      array.push(array);
      return array;
    },
  ],
  [
    "a revoked proxy",
    () => {
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      return proxy;
    },
  ],
];

/** The messages that the tests give errors. */
const MESSAGES: Array<[string, string]> = [
  ["a message of 1 MiB", "m".repeat(1024 * 1024)],
  ["a message full of control characters", "\u0001\u001b[2J\n".repeat(2_000)],
  ["a message of characters outside the BMP", "😀".repeat(3_000)],
];

describe("the reported form of an error", () => {
  // @doc docs/reference/reports.md#errors-in-reports
  // @doc docs/reference/limits.md#supervision-and-history
  // @decision .agents/decisions/261210_222701-error-data-in-reports.md#the-reported-form-of-an-error
  // @decision .agents/decisions/261210_222701-error-data-in-reports.md#the-bound
  test.each(KINDS)("never throws, and holds at most 4,096 characters, for %s", (_kind, data) => {
    for (const error of [
      new RackError("RACK_HOOK_FAILED", "activate failed", data()),
      { code: "RACK_HOOK_FAILED", message: "activate failed", data: data() },
    ]) {
      const { text, form } = reported(error);
      expect(text.length).toBeLessThanOrEqual(4_096);
      expect(form.code).toBe("RACK_HOOK_FAILED");
      expect(form.message).toBe("activate failed");
      expect(JSON.stringify(form)).toBe(text);
      // Given its own output, it returns the same, its cut included.
      expect(reportedText(form)).toBe(text);
      expect(reportedText(reportedError(form))).toBe(text);
    }
  });

  // @doc docs/reference/reports.md#errors-in-reports
  // @decision .agents/decisions/261210_222701-error-data-in-reports.md#what-the-rule-writes
  test("writes a bigint, boxed or not, as its digits and n, and what else JSON writes as JSON writes it", () => {
    const written = (data: unknown) => reportedError(new RackError("X", "m", data)).data;
    expect(written({ count: 12345678901234567890n })).toEqual({ count: "12345678901234567890n" });
    expect(written({ count: Object(12345678901234567890n) })).toEqual({
      count: "12345678901234567890n",
    });
    expect(written(Object(-7n))).toBe("-7n");
    expect(
      written({
        map: new Map([[1, 2]]),
        set: new Set([1]),
        date: new Date(0),
        pattern: /a/g,
        buffer: new ArrayBuffer(2),
        view: new DataView(new ArrayBuffer(2)),
        error: new Error("inner"),
        typed: new Uint8Array([1, 2]),
        nan: Number.NaN,
        infinite: Number.POSITIVE_INFINITY,
        below: Number.NEGATIVE_INFINITY,
        negative: -0,
        // biome-ignore lint/suspicious/noSparseArray: a hole, which JSON writes as null.
        holes: [1, , 3],
        left: undefined,
        boxed: [Object("text"), Object(2), Object(false)],
      }),
    ).toEqual({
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
      below: null,
      negative: 0,
      holes: [1, null, 3],
      boxed: ["text", 2, false],
    });
    // A forged tag isn't a boxed BigInt, which BigInt.prototype.valueOf tells.
    expect(written({ [Symbol.toStringTag]: "BigInt" })).toEqual({});
    // Data that JSON can't write even so is written as its String(), or its tag when that throws.
    expect(written(cyclic())).toBe("[object Object]");
    const array: unknown[] = ["x"];
    array.push(array);
    expect(written(array)).toBe("x,");
    const broken: unknown[] = [Object.create(null)];
    broken.push(broken);
    expect(written(broken)).toBe("[object Array]");
    // Only code in the rack's process gives data without a text, which is left out, and cut.
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(reportedError(new RackError("X", "m", proxy))).toEqual({
      code: "X",
      message: "m",
      cut: true,
    });
  });

  // The text that the rule makes element by element matches String() on these samples.
  // @decision .agents/decisions/261210_222701-error-data-in-reports.md#the-bound
  test("makes the text of data that JSON can't write as String() does", () => {
    const loop = (...elements: unknown[]) => {
      const array: unknown[] = [...elements];
      array.push(array);
      return array;
    };
    const x = [1];
    const samples: unknown[][] = [
      loop("x"),
      loop(null, undefined, "s", true, [[null], [undefined, "t"]], [true]),
      loop([], [[]], [[], []]),
      loop(new Date(0), 12345678901234567890n, -0, Number.NaN),
      loop(x, x, [x, [x]]),
      loop(Object(5n), Object("boxed"), new Uint8Array([1, 2]), new BigInt64Array([3n])),
      // A typed array's text is made element by element, as join makes it.
      loop(
        new Float64Array([-0, Number.NaN, 1.5, -1.2345678901234567e-308, Number.NEGATIVE_INFINITY]),
        new Float32Array([0.1]),
        new BigUint64Array([18446744073709551615n]),
        new Uint8Array(0),
        [new Int16Array([-32768, 32767])],
      ),
    ];
    for (const sample of samples) {
      expect(reportedError(new RackError("X", "m", sample)).data).toBe(String(sample));
    }
    // A thrown value that isn't an Error becomes RACK_DEVICE_FAULT with its text as its message,
    // as toWireError makes it.
    for (const thrown of [
      "boom",
      undefined,
      42,
      { reason: "boom" },
      Object.create(null),
      [1, [2]],
    ]) {
      expect(reportedError(thrown)).toEqual(toWireError(thrown));
    }
    expect(reportedError(new TypeError("x is undefined"))).toEqual({
      code: "RACK_DEVICE_FAULT",
      message: "x is undefined",
    });
  });

  // @doc docs/reference/reports.md#errors-in-reports
  // @doc docs/reference/limits.md#supervision-and-history
  // @decision .agents/decisions/261210_222701-error-data-in-reports.md#the-bound
  test("a longer error loses its data, then the end of its message, with cut: true", () => {
    const { form } = reported(
      new RackError("RACK_HOOK_FAILED", "short", { text: "x".repeat(5_000) }),
    );
    expect(form).toEqual({ code: "RACK_HOOK_FAILED", message: "short", cut: true });
    // An error that fits keeps its data whole, and has no cut.
    const fits = reportedError(
      new RackError("RACK_HOOK_FAILED", "short", { text: "x".repeat(4_000) }),
    );
    expect(fits).toEqual({
      code: "RACK_HOOK_FAILED",
      message: "short",
      data: { text: "x".repeat(4_000) },
    });
    // An error that came cut stays cut.
    expect(reportedError({ code: "X", message: "m", cut: true })).toEqual({
      code: "X",
      message: "m",
      cut: true,
    });
    for (const [_label, message] of MESSAGES) {
      const {
        text,
        form: cut,
        work,
      } = reported(new RackError("RACK_HOOK_FAILED", message, { a: 1 }));
      expect(text.length).toBeLessThanOrEqual(4_096);
      // It reads the message only as far as the bound: the JSON of the whole would pass it.
      expect(work.longest).toBeLessThanOrEqual(6 * 4_096 + 100);
      expect(cut.cut).toBe(true);
      expect(cut.data).toBeUndefined();
      expect(cut.message.endsWith("…")).toBe(true);
      expect(message.startsWith(cut.message.slice(0, -1))).toBe(true);
      // As much as fits: one character more would pass the bound.
      const longer = `${message.slice(0, cut.message.length)}…`;
      expect(JSON.stringify({ ...cut, message: longer }).length).toBeGreaterThan(4_096);
      // No cut falls between the two halves of a character outside the BMP.
      const last = cut.message.charCodeAt(cut.message.length - 2);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
      expect(reportedText(cut)).toBe(text);
    }
  });

  // Only code in the rack's process gives an error whose own parts throw as they are read.
  // @decision .agents/decisions/261210_222701-error-data-in-reports.md#the-reported-form-of-an-error
  test("never throws for an error whose own parts throw: its form is RACK_DEVICE_FAULT, cut", () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const message = new RackError("RACK_HOOK_FAILED", "m");
    Object.defineProperty(message, "message", {
      get() {
        throw new Error("message getter");
      },
    });
    for (const error of [
      proxy,
      {
        get code(): string {
          throw new Error("code getter");
        },
        message: "m",
      },
      message,
    ]) {
      expect(reportedText(error)).toBe('{"code":"RACK_DEVICE_FAULT","message":"","cut":true}');
    }
  });

  // @doc docs/reference/reports.md#errors-in-reports
  // @doc docs/reference/limits.md#supervision-and-history
  // @decision .agents/decisions/261210_222701-error-data-in-reports.md#the-bound
  test("a code of thousands of characters is cut to 256 when the error doesn't fit without its data", () => {
    const code = "C".repeat(5_000);
    const { text, form } = reported(new RackError(code, "the message", { a: 1 }));
    expect(form.code).toBe(`${"C".repeat(255)}…`);
    expect(form.message).toBe("the message");
    expect(form.cut).toBe(true);
    expect(text.length).toBeLessThanOrEqual(4_096);
    // With a long message too, the message keeps more than half of the bound.
    const both = reportedError(new RackError(code, "m".repeat(10_000)));
    expect(both.code).toHaveLength(256);
    expect(both.message.length).toBeGreaterThan(2_048);
    expect(JSON.stringify(both).length).toBeLessThanOrEqual(4_096);
    // A code that fits without the data stays whole.
    expect(
      reportedError(new RackError("D".repeat(3_000), "m", { text: "x".repeat(2_000) })),
    ).toEqual({ code: "D".repeat(3_000), message: "m", cut: true });
    const pair = "😀".repeat(200);
    const cutPair = reportedError(new RackError(`${pair}x`, "m".repeat(5_000)));
    expect(cutPair.code.length).toBeLessThanOrEqual(256);
    expect(cutPair.code.charCodeAt(cutPair.code.length - 2)).not.toBe(0xd83d);
  });

  // @doc docs/reference/reports.md#errors-in-reports
  // @decision .agents/decisions/261210_222701-error-data-in-reports.md#the-bound
  // @decision .agents/decisions/261210_222701-error-data-in-reports.md#tests
  test.each([
    ["an array of 2 million objects", () => Array.from({ length: 2_000_000 }, (_, i) => ({ i }))],
    ["an object of 2 million keys", () => wide(2_000_000)],
    ["a Uint8Array of 64 MiB", () => new Uint8Array(64 * 1024 * 1024)],
    ["a Float64Array of 64 MiB", () => new Float64Array(8 * 1024 * 1024)],
    ["a bigint of a million bits", () => 2n ** 1_000_000n],
    ["a boxed bigint of a million bits", () => Object(2n ** 1_000_000n)],
    ["a boxed String of 8 MiB", () => Object("s".repeat(8 * 1024 * 1024))],
    [
      "a cyclic array whose cycle comes first, then 2 million strings",
      () => cycleFirst(2_000_000, "s"),
    ],
    [
      "a cyclic array of 4,000 references to one chain of arrays 4,000 deep",
      () => cycleFirst(4_000, chain(4_000)),
    ],
    // String() of the typed array made 24 characters an element before the budget could stop.
    [
      "a cyclic array that holds a Float64Array of 4,000 elements",
      () => cycleFirst(1, new Float64Array(4_000).fill(-1.2345678901234567e-308)),
    ],
    [
      "a cyclic array that holds a BigInt64Array of 4,000 elements",
      () => cycleFirst(1, new BigInt64Array(4_000).fill(-(2n ** 63n))),
    ],
  ])("the work stays within the budget for %s", (_shape, make) => {
    const data = make();
    const { text, form, work, ms } = reported(new RackError("RACK_HOOK_FAILED", "failed", data));
    expect(form).toEqual({ code: "RACK_HOOK_FAILED", message: "failed", cut: true });
    expect(text.length).toBeLessThanOrEqual(4_096);
    // About 4,096 values at most, and texts of at most about six times the bound.
    expect(work.visits).toBeLessThanOrEqual(4_200);
    expect(work.longest).toBeLessThanOrEqual(6 * 4_096 + 100);
    // A loose guard for the work that the count can't see, such as JSON's enumeration of keys.
    expect(ms).toBeLessThan(1_000);
  });
});

describe("the rule that the log and the feed share", () => {
  // @decision .agents/decisions/261210_222701-error-data-in-reports.md#what-the-rule-writes
  test("bigints writes a boxed BigInt as its digits and n, and leaves a forged tag to JSON", () => {
    expect(JSON.stringify({ n: 1n, boxed: Object(1n) }, bigints)).toBe('{"n":"1n","boxed":"1n"}');
    expect(JSON.stringify({ forged: { [Symbol.toStringTag]: "BigInt" } }, bigints)).toBe(
      '{"forged":{}}',
    );
    expect(detailText(cyclic())).toBe("[object Object]");
    expect(detailText(Object.create(null))).toBe("[object Object]");
  });

  // @decision .agents/decisions/261210_222701-error-data-in-reports.md#rackuai
  test("writtenData gives the data as JSON parses it back, and data that JSON can't write as its text", () => {
    expect(writtenData({ count: 1n, boxed: Object(2n), date: new Date(0) })).toEqual({
      count: "1n",
      boxed: "2n",
      date: "1970-01-01T00:00:00.000Z",
    });
    expect(writtenData(cyclic())).toBe("[object Object]");
    expect(writtenData(() => 1)).toBeUndefined();
  });
});

describe("a device's log data", () => {
  // @decision .agents/decisions/261211_073412-device-log-data.md#a-devices-thread-writes-its-log-data
  // @decision .agents/decisions/261211_073412-device-log-data.md#bounds
  test.each([
    ["a Uint8Array of 64 MiB", () => new Uint8Array(64 * 1024 * 1024)],
    ["a Float64Array of 64 MiB", () => new Float64Array(8 * 1024 * 1024)],
    [
      "a Buffer of 1 MiB, which its toJSON makes an array of bytes",
      () => Buffer.alloc(1024 * 1024),
    ],
    ["an array of 2 million objects", () => Array.from({ length: 2_000_000 }, (_, i) => ({ i }))],
    ["an object of 2 million keys", () => wide(2_000_000)],
    ["a bigint of a million bits", () => 2n ** 1_000_000n],
    [
      "a cyclic array of 4,000 references to one chain of arrays 4,000 deep",
      () => cycleFirst(4_000, chain(4_000)),
    ],
    ["a string of 8 MiB", () => "x".repeat(8 * 1024 * 1024)],
  ])("is cut, within the budget, for %s", (_shape, make) => {
    const data = make();
    const started = performance.now();
    const { written, work } = measureLogData(data);
    const ms = performance.now() - started;
    expect(written).toEqual({ cut: true });
    // About 4,096 values at most, and texts of at most about six times the bound.
    expect(work.visits).toBeLessThanOrEqual(4_200);
    expect(work.longest).toBeLessThanOrEqual(6 * 4_096 + 100);
    // A loose guard for the work that the count can't see: the Buffer's toJSON, and JSON's
    // enumeration of keys.
    expect(ms).toBeLessThan(1_000);
  });

  // @decision .agents/decisions/261211_073412-device-log-data.md#a-devices-thread-writes-its-log-data
  test("goes as its JSON text within 4,096 characters, is cut beyond them, and never throws", () => {
    expect(writeLogData({ count: 1n, boxed: Object(2n) })).toEqual({
      data: '{"count":"1n","boxed":"2n"}',
    });
    // A string whose JSON, with its quotes, takes 4,096 characters fits; one character more doesn't.
    const fits = "x".repeat(4_094);
    expect(writeLogData(fits)).toEqual({ data: JSON.stringify(fits) });
    expect(writeLogData(`${fits}x`)).toEqual({ cut: true });
    // Characters that JSON escapes count as JSON writes them.
    expect(writeLogData("\u0001".repeat(1_000))).toEqual({ cut: true });
    expect(writeLogData(cyclic())).toEqual({ data: '"[object Object]"' });
    expect(writeLogData(null)).toEqual({ data: "null" });
    // Data of which JSON writes nothing leaves the entry without data, and without cut.
    for (const nothing of [undefined, () => 1, Symbol("s")])
      expect(writeLogData(nothing)).toEqual({});
    // Data without a text, which only code in the device's thread gives, is cut.
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(writeLogData(proxy)).toEqual({ cut: true });
  });

  // A device's own typed array, unlike a clone, can have a length of its own, or a class whose
  // getter gives less; read so, 4,000,000 bytes held the device's thread for 1.5 to 1.9 s while
  // JSON enumerated their indices.
  // @decision .agents/decisions/261211_073412-device-log-data.md#a-devices-thread-writes-its-log-data
  // @decision .agents/decisions/261211_073412-device-log-data.md#bounds
  test("charges a typed array each of its elements, whatever its own length or its class's says", () => {
    class Shorter extends Uint8Array {}
    Object.defineProperty(Shorter.prototype, "length", { get: () => 0 });
    const own = Object.defineProperty(new Uint8Array(4_000_000), "length", { value: 0 });
    const shorter = new Shorter(4_000_000);
    expect([own.length, shorter.length]).toEqual([0, 0]);
    for (const data of [own, shorter, { own }]) {
      const started = performance.now();
      const { written, work } = measureLogData(data);
      const ms = performance.now() - started;
      expect(written).toEqual({ cut: true });
      // Cut as the typed array pays, before JSON enumerates its indices.
      expect(work.visits).toBeLessThanOrEqual(2);
      expect(ms).toBeLessThan(1_000);
    }
    // So does an error's data, which the Worker host's own entries write from the device's error.
    expect(measureReported(new RackError("C", "m", { shorter })).work.visits).toBeLessThan(3);
    // In a text, String() joins every element, so the typed array pays for each there too.
    expect(writeLogData(cycleFirst(1, own))).toEqual({ cut: true });
    const small = Object.defineProperty(new Uint8Array([1, 2, 3]), "length", { value: 0 });
    for (const typed of [small, new Shorter([4, 5])]) {
      const loop = cycleFirst(1, typed);
      expect(writeLogData(loop)).toEqual({ data: JSON.stringify(String(loop)) });
    }
    // A DataView has no elements, so one with a field named length pays for that field alone.
    const view = Object.assign(new DataView(new ArrayBuffer(2)), { length: 1_000_000_000 });
    expect(writeLogData(view)).toEqual({ data: '{"length":1000000000}' });
    expect(writeLogData(cycleFirst(1, view))).toEqual({ data: '",[object DataView]"' });
  });

  // The Worker host's own entries share the bound of log data with an error in its reported form.
  // @decision .agents/decisions/261211_073412-device-log-data.md#a-devices-thread-writes-its-log-data
  test("an error made within less than the bound loses its data first, then a long code, then the end of its message", () => {
    const max = 3_053;
    expect(reportedError(new RackError("C", "m", { a: 1 }), max)).toEqual({
      code: "C",
      message: "m",
      data: { a: 1 },
    });
    expect(reportedError(new RackError("C", "m", { text: "x".repeat(3_100) }), max)).toEqual({
      code: "C",
      message: "m",
      cut: true,
    });
    const text = reportedText(new RackError("C".repeat(5_000), "m".repeat(5_000)), max);
    expect(text.length).toBeLessThanOrEqual(max);
    expect(text.length).toBeGreaterThan(max - 10);
    const cut = JSON.parse(text) as ReportedError;
    expect(cut.code).toBe(`${"C".repeat(255)}…`);
    expect(cut.message).toMatch(/^m+…$/);
    expect(cut.cut).toBe(true);
    // A bound past the reports' own is the reports' own.
    expect(reportedText(new RackError("C", "m".repeat(5_000)), 10_000)).toBe(
      reportedText(new RackError("C", "m".repeat(5_000))),
    );
  });
});
