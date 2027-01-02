/**
 * Tests of the MessagePack codec of the container of racku/ai: the bytes of every type and every
 * boundary between formats, interoperability with @msgpack/msgpack in both directions, the
 * bounds, hostile bytes, and the decoder of frames in a stream.
 *
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#the-container
 */
import { describe, expect, test } from "bun:test";
import { decode as referenceDecode, encode as referenceEncode } from "@msgpack/msgpack";
import { decode, encode, FrameDecoder } from "../src/ai/msgpack.ts";
import { RackError } from "../src/errors.ts";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const bytes = (text: string) => new Uint8Array(Buffer.from(text.replaceAll(" ", ""), "hex"));

function errorOf(run: () => unknown): RackError {
  try {
    run();
  } catch (error) {
    if (error instanceof RackError) return error;
    throw error;
  }
  throw new Error("expected an error");
}

const codeOf = (run: () => unknown) => errorOf(run).code;

describe("the bytes of each type", () => {
  const cases: [unknown, string][] = [
    [null, "c0"],
    [false, "c2"],
    [true, "c3"],
    [0, "00"],
    [127, "7f"],
    [128, "cc80"],
    [255, "ccff"],
    [256, "cd0100"],
    [65535, "cdffff"],
    [65536, "ce00010000"],
    [2 ** 32 - 1, "ceffffffff"],
    [2 ** 32, "cf0000000100000000"],
    [Number.MAX_SAFE_INTEGER, "cf001fffffffffffff"],
    [-1, "ff"],
    [-32, "e0"],
    [-33, "d0df"],
    [-128, "d080"],
    [-129, "d1ff7f"],
    [-32768, "d18000"],
    [-32769, "d2ffff7fff"],
    [-(2 ** 31), "d280000000"],
    [-(2 ** 31) - 1, "d3ffffffff7fffffff"],
    [Number.MIN_SAFE_INTEGER, "d3ffe0000000000001"],
    [1.5, "cb3ff8000000000000"],
    [-0, "cb8000000000000000"],
    [2 ** 53, "cb4340000000000000"],
    ["", "a0"],
    ["a", "a161"],
    ["é", "a2c3a9"],
    [new Uint8Array(0), "c400"],
    [new Uint8Array([1, 2]), "c4020102"],
    [[], "90"],
    [[1, [2]], "920191 02".replaceAll(" ", "")],
    [{}, "80"],
    [{ a: 1 }, "81a16101"],
  ];
  for (const [value, expected] of cases) {
    test(`${JSON.stringify(value) ?? String(value)} encodes as ${expected} and back`, () => {
      expect(hex(encode(value))).toBe(expected);
      const decoded = decode(bytes(expected));
      if (Object.is(value, -0)) expect(Object.is(decoded, -0)).toBe(true);
      else expect(decoded).toEqual(value);
    });
  }

  test("strings, binaries, arrays, and maps take the formats of their lengths", () => {
    const head = (value: unknown, size: number) => hex(encode(value).subarray(0, size));
    expect(head("x".repeat(31), 1)).toBe("bf");
    expect(head("x".repeat(32), 2)).toBe("d920");
    expect(head("x".repeat(255), 2)).toBe("d9ff");
    expect(head("x".repeat(256), 3)).toBe("da0100");
    expect(head("x".repeat(65535), 3)).toBe("daffff");
    expect(head("x".repeat(65536), 5)).toBe("db00010000");
    expect(head(new Uint8Array(255), 2)).toBe("c4ff");
    expect(head(new Uint8Array(256), 3)).toBe("c50100");
    expect(head(new Uint8Array(65536), 5)).toBe("c600010000");
    expect(head(new Array(15).fill(0), 1)).toBe("9f");
    expect(head(new Array(16).fill(0), 3)).toBe("dc0010");
    expect(head(new Array(65536).fill(0), 5)).toBe("dd00010000");
    const map = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}`, 0]));
    expect(head(map(15), 1)).toBe("8f");
    expect(head(map(16), 3)).toBe("de0010");
    expect(head(map(65536), 5)).toBe("df00010000");
    for (const value of [
      "x".repeat(65536),
      new Uint8Array(65536),
      new Array(65536).fill(1),
      map(65536),
    ]) {
      expect(decode(encode(value))).toEqual(value);
    }
  });

  test("the decoder reads float 32, and the other integer formats that a value can take", () => {
    expect(decode(bytes("ca3fc00000"))).toBe(1.5);
    expect(decode(bytes("cc05"))).toBe(5);
    expect(decode(bytes("cd0005"))).toBe(5);
    expect(decode(bytes("ce00000005"))).toBe(5);
    expect(decode(bytes("cf0000000000000005"))).toBe(5);
    expect(decode(bytes("d0fb"))).toBe(-5);
    expect(decode(bytes("d1fffb"))).toBe(-5);
    expect(decode(bytes("d2fffffffb"))).toBe(-5);
    expect(decode(bytes("d3fffffffffffffffb"))).toBe(-5);
    expect(decode(bytes("d90161"))).toBe("a");
    expect(decode(bytes("da000161"))).toBe("a");
    expect(decode(bytes("db0000000161"))).toBe("a");
    expect(decode(bytes("dc000101"))).toEqual([1]);
    expect(decode(bytes("dd0000000101"))).toEqual([1]);
    expect(decode(bytes("de0001a16101"))).toEqual({ a: 1 });
    expect(decode(bytes("df00000001a16101"))).toEqual({ a: 1 });
  });

  test("undefined leaves a key out of a map, and is nil in an array", () => {
    expect(decode(encode({ a: 1, b: undefined }))).toEqual({ a: 1 });
    expect(hex(encode([undefined]))).toBe("91c0");
  });
});

describe("interoperability with @msgpack/msgpack", () => {
  // A small generator, seeded, so that a failure repeats.
  function random(seed: number): () => number {
    let state = seed;
    return () => {
      state = (state * 1103515245 + 12345) % 2 ** 31;
      return state / 2 ** 31;
    };
  }
  function value(next: () => number, depth: number): unknown {
    const pick = Math.floor(next() * (depth > 3 ? 6 : 8));
    switch (pick) {
      case 0:
        return null;
      case 1:
        return next() < 0.5;
      case 2: {
        const magnitude = [2 ** 7, 2 ** 8, 2 ** 16, 2 ** 32, 2 ** 53 - 1][
          Math.floor(next() * 5)
        ] as number;
        return Math.floor(next() * magnitude) * (next() < 0.5 ? -1 : 1) || 0;
      }
      case 3:
        return (next() - 0.5) * 1e6;
      case 4:
        return Array.from({ length: Math.floor(next() * 40) }, () =>
          String.fromCodePoint(Math.floor(next() * 0xd7ff)),
        ).join("");
      case 5:
        return new Uint8Array(Math.floor(next() * 300)).map(() => Math.floor(next() * 256));
      case 6:
        return Array.from({ length: Math.floor(next() * 20) }, () => value(next, depth + 1));
      default:
        return Object.fromEntries(
          Array.from({ length: Math.floor(next() * 20) }, (_, i) => [
            `k${i}${Math.floor(next() * 1000)}`,
            value(next, depth + 1),
          ]),
        );
    }
  }

  test("values that racku encodes, @msgpack/msgpack decodes, and the other way", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const original = value(random(seed), 0);
      expect(referenceDecode(encode(original))).toEqual(original);
      expect(decode(referenceEncode(original))).toEqual(original);
    }
  });
});

// @doc docs/reference/limits.md#rackuai
describe("what the container refuses", () => {
  test("values that aren't plain data fail to encode with AI_INVALID", () => {
    for (const bad of [
      10n,
      () => 1,
      Symbol("s"),
      Number.NaN,
      Number.POSITIVE_INFINITY,
      new Date(0),
      new Map(),
      new Uint16Array(2),
      "\ud800",
      { nested: [new Set()] },
    ]) {
      expect(codeOf(() => encode(bad))).toBe("AI_INVALID");
    }
  });

  test("bytes outside the subset, or that don't hold one whole value, fail to decode with AI_INVALID", () => {
    for (const bad of [
      "c1", // never used
      "c70101aa", // ext 8
      "d401aa", // fixext 1
      "cb7ff0000000000000", // infinity
      "cf0020000000000000", // 2^53
      "d3ffdfffffffffffff", // -(2^53) - 1
      "a2c3", // a string that ends early
      "a1ff", // not UTF-8
      "dc0010", // an array of 16 entries with none of them
      "dd7fffffff", // a count beyond the bytes left
      "82a16101a16102", // a key that appears twice
      "810101", // a key that isn't a string
      "c0c0", // bytes after the value
      "",
    ]) {
      expect(codeOf(() => decode(bytes(bad)))).toBe("AI_INVALID");
    }
  });

  test("nested counts that together go beyond the bytes left fail before anything is allocated for them", () => {
    // Each of 100 arrays says that it has as many entries as bytes are left.
    const hostile = new Uint8Array(64 * 1024).fill(0xc0);
    const view = new DataView(hostile.buffer);
    for (let at = 0; at < 500; at += 5) {
      hostile[at] = 0xdd;
      view.setUint32(at + 1, hostile.length - at - 5);
    }
    // The first one can be true. The second one can't, behind whose head, at byte 10, this ends.
    const arrays = errorOf(() => decode(hostile));
    expect([arrays.code, arrays.data]).toEqual(["AI_INVALID", { offset: 10 }]);
    // Two maps of 30 entries each, the second one in the first, in 68 bytes.
    const maps = errorOf(() => decode(bytes(`de001ea0de001ea0${"c0".repeat(60)}`)));
    expect([maps.code, maps.data]).toEqual(["AI_INVALID", { offset: 7 }]);
  });

  test("nested counts that need every byte that is left decode", () => {
    expect(decode(bytes("9292c0c0c0"))).toEqual([[null, null], null]);
    expect(decode(bytes("9392c0c090c0"))).toEqual([[null, null], [], null]);
    expect(decode(bytes("82a081a0c0a16190"))).toEqual({ "": { "": null }, a: [] });
  });

  test("a __proto__ key becomes an own property, and changes no prototype", () => {
    const decoded = decode(bytes("81a95f5f70726f746f5f5f81a178c3")) as Record<string, unknown>;
    expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
    expect(Object.hasOwn(decoded, "__proto__")).toBe(true);
    expect(({} as Record<string, unknown>).x).toBeUndefined();
    expect(decoded.x).toBeUndefined();
  });

  test("decoded binaries are copies of the input", () => {
    const input = bytes("c4020102");
    const decoded = decode(input) as Uint8Array;
    input[2] = 9;
    expect([...decoded]).toEqual([1, 2]);
    expect(decoded.buffer).not.toBe(input.buffer);
  });

  test("decoded binaries are copies of a Buffer as well, whose own slice() shares its memory", () => {
    const input = Buffer.from(encode({ data: new Uint8Array([1, 2]) }));
    const { data } = decode(input) as { data: Uint8Array };
    input.fill(9);
    expect([...data]).toEqual([1, 2]);
    expect(data.constructor).toBe(Uint8Array);
    expect(data.buffer.byteLength).toBe(2);
  });

  test("a leading byte order mark stays part of a string", () => {
    expect(decode(encode("\ufeffa"))).toBe("\ufeffa");
  });

  test("the bounds of size and depth fail with AI_LIMIT", () => {
    let deep: unknown = 1;
    for (let i = 0; i < 101; i++) deep = [deep];
    expect(codeOf(() => encode(deep))).toBe("AI_LIMIT");
    expect(codeOf(() => decode(referenceEncode(deep, { maxDepth: 200 })))).toBe("AI_LIMIT");
    expect(decode(encode(deep, { maxDepth: 200 }), { maxDepth: 200 })).toEqual(deep);
    expect(codeOf(() => encode("x".repeat(100), { maxBytes: 50 }))).toBe("AI_LIMIT");
    expect(codeOf(() => decode(encode("x".repeat(100)), { maxBytes: 50 }))).toBe("AI_LIMIT");
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    expect(codeOf(() => encode(cyclic))).toBe("AI_LIMIT");
  });

  // The connection between two racks gives this bound, and the options of racku/ai have none of it.
  // @decision .agents/decisions/261226_183908-connected-racks.md#where-this-decision-changes-others
  test("a bound of the arrays and maps in a value counts each of them, and nothing else", () => {
    const value = { a: [[], {}, "x", new Uint8Array(1)], b: { c: null } };
    const bytes = encode(value);
    expect(decode(bytes, { maxContainers: 5 })).toEqual(value);
    const error = errorOf(() => decode(bytes, { maxContainers: 4 }));
    expect([error.code, error.data]).toEqual(["AI_LIMIT", { limit: "maxContainers", value: 4 }]);
    expect(decode(new Uint8Array([0x93, 0x80, 0x80, 0x80]))).toEqual([{}, {}, {}]);
  });
});

describe("frames in a stream", () => {
  const frames = [{ a: 1 }, "two", [3, { four: new Uint8Array([4]) }], null, 5.5, "x".repeat(300)];
  const joined = Buffer.concat(frames.map((frame) => encode(frame)));

  test("frames split at every byte decode to the same values", () => {
    for (let split = 0; split <= joined.length; split++) {
      const decoder = new FrameDecoder();
      const values = [
        ...decoder.push(new Uint8Array(joined.subarray(0, split))),
        ...decoder.push(new Uint8Array(joined.subarray(split))),
      ];
      decoder.end();
      expect(values).toEqual(frames);
    }
    const decoder = new FrameDecoder();
    const values: unknown[] = [];
    for (const byte of joined) values.push(...decoder.push(new Uint8Array([byte])));
    decoder.end();
    expect(values).toEqual(frames);
  });

  test("bytes that end inside a frame fail at the end with AI_INVALID", () => {
    const decoder = new FrameDecoder();
    decoder.push(new Uint8Array(joined.subarray(0, 3)));
    expect(codeOf(() => decoder.end())).toBe("AI_INVALID");
  });

  test("a frame that passes the bound before it ends fails with AI_LIMIT", () => {
    const decoder = new FrameDecoder({ maxBytes: 1000 });
    // An array that announces 100 000 entries can't fit 1 000 bytes.
    expect(codeOf(() => decoder.push(bytes("dd000186a0")))).toBe("AI_LIMIT");
    // Arrays of 900 entries each fit, but the frame they make grows past 1 000 bytes.
    const growing = new FrameDecoder({ maxBytes: 1000 });
    expect(growing.push(bytes("dc0384dc0384"))).toEqual([]);
    expect(codeOf(() => growing.push(new Uint8Array(2000).fill(1)))).toBe("AI_LIMIT");
    const deep = new FrameDecoder({ maxDepth: 3 });
    expect(codeOf(() => deep.push(bytes("91919191")))).toBe("AI_LIMIT");
  });

  test("a frame of many small values that arrives in small chunks decodes in linear time", () => {
    const big = encode(Array.from({ length: 200_000 }, (_, i) => i % 100));
    const started = performance.now();
    const decoder = new FrameDecoder();
    let values: unknown[] = [];
    for (let at = 0; at < big.length; at += 64)
      values = values.concat(decoder.push(big.subarray(at, at + 64)));
    decoder.end();
    const elapsed = performance.now() - started;
    expect(values.length).toBe(1);
    expect((values[0] as unknown[]).length).toBe(200_000);
    // A scan from the frame's start on every chunk would take minutes here.
    expect(elapsed).toBeLessThan(5_000);
  });
});
