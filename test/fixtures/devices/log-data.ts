/**
 * A device that logs, at level `info`, data of the kind that a call names, for the tests of a
 * device's log data, and whose activate logs arrays nested 2,000 deep and throws
 * `RACK_HOOK_FAILED` with them while a file that its configuration names exists.
 *
 * - `log(kind)` logs `dataOf(kind)` with the kind as its message, and answers `null`, or what
 *   `ctx.log` threw; `ping()` answers `"pong"`, to show that the device serves.
 * - `armed`, the path of a file, makes activate log the arrays as `m` and throw with them only
 *   while that file exists; activate removes it as it throws, so that it fails once. The test of
 *   `rack ctl` names the slot `n`, so that the feed's record of 4,096 characters holds the arrays
 *   whole with the device's name and the message.
 *
 * @decision .agents/decisions/261211_073412-device-log-data.md#tests
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { connector, device, RackError, rpc } from "racku";
import * as v from "valibot";

const LogData = connector("test.log-data/v1", {
  /** Logs data of a kind at level info, with the kind as the message. */
  log: rpc(v.string(), v.nullable(v.string())),
  /** Answers at once. */
  ping: rpc(v.undefined(), v.literal("pong")),
});

const Config = v.optional(v.object({ armed: v.optional(v.string()) }), {});

const MiB = 1024 * 1024;

/** A chain of arrays of one element each, `depth` deep. */
function chain(depth: number): unknown[] {
  let link: unknown[] = [];
  for (let level = 1; level < depth; level++) link = [link];
  return link;
}

/** An object that holds itself, whose `toString` throws. */
function untextual(): Record<string, unknown> {
  const loop: Record<string, unknown> = {
    toString() {
      throw new Error("toString");
    },
  };
  loop.self = loop;
  return loop;
}

/** An amount in cents, whose `toJSON` writes it in dollars. */
class Money {
  constructor(readonly cents: number) {}
  toJSON(): string {
    return `$${this.cents / 100}`;
  }
}

/** A node that holds itself, with a text of its own. */
class Node {
  readonly self: Node = this;
  toString(): string {
    return "a node";
  }
}

/** The error of `node:fs` for a missing file. */
function missingFile(): unknown {
  try {
    readFileSync("/nonexistent/racku-log-data");
  } catch (error) {
    return error;
  }
  return undefined;
}

/**
 * The data of each kind. Beyond the bound: `uint8`, `float64`, `buffer`, `objects`, `keys`,
 * `bigint`, `shared-chain`, `string`, and `edge-4097`; within it, `edge-4096` and the others.
 */
const KINDS: Record<string, () => unknown> = {
  uint8: () => new Uint8Array(64 * MiB),
  float64: () => new Float64Array(8 * MiB),
  buffer: () => Buffer.alloc(MiB),
  objects: () => Array.from({ length: 2_000_000 }, (_, i) => ({ i })),
  keys: () => {
    const keys: Record<string, number> = {};
    for (let index = 0; index < 2_000_000; index++) keys[`key${index}`] = index;
    return keys;
  },
  bigint: () => 2n ** 1_000_000n,
  "shared-chain": () => {
    const shared: unknown[] = [];
    shared.push(shared);
    const links = chain(4_000);
    for (let index = 0; index < 4_000; index++) shared.push(links);
    return shared;
  },
  string: () => "x".repeat(8 * MiB),
  // A string whose JSON, with its quotes, takes 4,096 characters, and one character more.
  "edge-4096": () => "x".repeat(4_094),
  "edge-4097": () => "x".repeat(4_095),
  lossy: () => ({
    bigint: 12345678901234567890n,
    map: new Map([[1, 2]]),
    set: new Set([1]),
    date: new Date(0),
    nan: Number.NaN,
    infinite: Number.POSITIVE_INFINITY,
    negative: -0,
    error: new Error("inner"),
    typed: new Uint8Array([1, 2]),
    pattern: /a/g,
    buffer: new ArrayBuffer(2),
    view: new DataView(new ArrayBuffer(2)),
    shared: new SharedArrayBuffer(2),
    blob: new Blob(["b"]),
    file: new File(["f"], "f.txt"),
    // biome-ignore lint/suspicious/noSparseArray: a hole, which JSON writes as null.
    holes: [1, , 3],
    left: undefined,
  }),
  function: () => () => 1,
  "throwing-getter": () => ({
    get broken(): never {
      throw new Error("getter");
    },
  }),
  "throwing-toJSON": () => ({
    toJSON(): never {
      throw new Error("toJSON");
    },
  }),
  "throwing-get-trap": () =>
    new Proxy(
      {},
      {
        get() {
          throw new Error("get");
        },
      },
    ),
  "throwing-ownKeys-trap": () =>
    new Proxy(
      { a: 1 },
      {
        ownKeys() {
          throw new Error("ownKeys");
        },
      },
    ),
  "throwing-toString": untextual,
  "throwing-toString-in-array": () => {
    const array: unknown[] = [untextual()];
    array.push(array);
    return array;
  },
  "buffer-3": () => Buffer.from([1, 2, 3]),
  "rack-error": () => new RackError("C", "the message", { a: 1 }),
  toJSON: () => new Money(150),
  url: () => new URL("http://a/b"),
  headers: () => new Headers({ a: "b" }),
  method: () => ({
    a: 1,
    f() {
      return 1;
    },
  }),
  proxy: () => new Proxy({ a: 1 }, {}),
  "weak-map": () => new WeakMap(),
  "own-text": () => new Node(),
  fields: () => ({
    pattern: Object.assign(/a/, { x: 1 }),
    typed: Object.assign(new Uint8Array(2), { x: 1 }),
    view: Object.assign(new DataView(new ArrayBuffer(2)), { x: 1 }),
    buffer: Object.assign(new ArrayBuffer(2), { x: 1 }),
    shared: Object.assign(new SharedArrayBuffer(2), { x: 1 }),
    blob: Object.assign(new Blob(["b"]), { x: 1 }),
    error: Object.assign(new Error("m"), { code: "E" }),
    plain: new Error("m"),
  }),
  "missing-file": missingFile,
  // A toJSON that holds the device's thread for 3 s, longer than a watchdog of 1 s.
  "slow-toJSON": () => ({
    toJSON() {
      const until = Date.now() + 3_000;
      while (Date.now() < until) {
        // Busy, as code that loops in a toJSON is.
      }
      return "late";
    },
  }),
};

export default device({
  model: "log-data",
  provides: { logs: LogData },
  config: Config,
  activate(ctx) {
    const armed = ctx.config.armed;
    if (armed === undefined || !existsSync(armed)) return;
    rmSync(armed, { force: true });
    const nested = chain(2_000);
    ctx.log.info("m", nested);
    throw new RackError("RACK_HOOK_FAILED", "nested", nested);
  },
  powerOn: (ctx) => ({
    logs: {
      log(kind) {
        const make = KINDS[kind];
        if (make === undefined) return `no kind ${kind}`;
        try {
          ctx.log.info(kind, make());
          return null;
        } catch (error) {
          return String(error);
        }
      },
      ping: () => "pong" as const,
    },
  }),
});
