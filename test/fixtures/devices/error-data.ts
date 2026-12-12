/**
 * A device whose hook throws a `RackError` with data, a code, and a message of the kinds that its
 * configuration names, for the tests of the reported form of errors.
 *
 * - `failAt` names the hook that throws, and `kind` the data: see {@link dataOf}.
 * - `code` is `RACK_HOOK_FAILED` by default, the one code whose data the rack passes on.
 * - `message` is `short`, `1MiB`, of a mebibyte, or `controls`, full of control characters.
 * - `armed`, the path of a file, makes the hook throw only while that file exists; the hook
 *   removes it as it throws, so that it fails once. A test arms it before the operation that it
 *   makes fail, and the instance that a failed replacement starts again doesn't fail too.
 *
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#tests
 */
import { existsSync, rmSync } from "node:fs";
import { device, RackError } from "racku";
import * as v from "valibot";
import { Hook } from "../connectors.ts";

/** The kinds of data, which {@link dataOf} makes. */
const KINDS = [
  "bigint",
  "boxed-bigint",
  "huge-bigint",
  "cyclic",
  "shared-chain",
  "deep",
  "millions",
  "wide",
  "bytes",
  "floats",
  "long",
  "lossy",
  "getter-twice",
] as const;

const Config = v.optional(
  v.object({
    failAt: v.optional(Hook),
    kind: v.optional(v.picklist(KINDS)),
    code: v.optional(v.string()),
    message: v.optional(v.picklist(["short", "1MiB", "controls"])),
    armed: v.optional(v.string()),
  }),
  {},
);

type Kind = (typeof KINDS)[number];

/** A chain of arrays of one element each, `depth` deep. */
function chain(depth: number): unknown[] {
  let link: unknown[] = [];
  for (let level = 1; level < depth; level++) link = [link];
  return link;
}

/**
 * The data of a kind:
 * - `bigint`, `{ count: 12345678901234567890n }`, and `boxed-bigint`, the same boxed;
 * - `huge-bigint`, a `bigint` of 4 million bits;
 * - `cyclic`, an object that holds itself;
 * - `shared-chain`, an array that holds itself first, then 4 000 references to one chain of
 *   arrays 4 000 deep;
 * - `deep`, arrays nested 39 998 deep: as deep as a Worker posts, deeper than JSON writes a
 *   report that holds them;
 * - `millions`, 2 million numbers; `wide`, an object of 2 million keys;
 * - `bytes`, a `Uint8Array` of 64 MiB; `floats`, a `Float64Array` of 64 MiB;
 * - `long`, a string of 10 000 characters, longer than the bound;
 * - `lossy`, the kinds that JSON writes with a loss;
 * - `getter-twice`, an object whose getter throws when it is read a second time, which the
 *   Worker host's check reads once, and its post again.
 */
function dataOf(kind: Kind | undefined): unknown {
  switch (kind) {
    case undefined:
      return undefined;
    case "bigint":
      return { count: 12345678901234567890n };
    case "boxed-bigint":
      return { count: Object(12345678901234567890n) };
    case "huge-bigint":
      return { count: 2n ** 4_000_000n };
    case "cyclic": {
      const loop: Record<string, unknown> = { name: "loop" };
      loop.self = loop;
      return loop;
    }
    case "shared-chain": {
      const shared: unknown[] = [];
      shared.push(shared);
      const links = chain(4_000);
      for (let index = 0; index < 4_000; index++) shared.push(links);
      return shared;
    }
    case "deep":
      return chain(39_998);
    case "millions":
      return Array.from({ length: 2_000_000 }, (_, index) => index);
    case "wide": {
      const wide: Record<string, number> = {};
      for (let index = 0; index < 2_000_000; index++) wide[`key${index}`] = index;
      return wide;
    }
    case "bytes":
      return new Uint8Array(64 * 1024 * 1024);
    case "floats":
      return new Float64Array(8 * 1024 * 1024);
    case "long":
      return { text: "x".repeat(10_000) };
    case "lossy":
      return {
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
        negative: -0,
        // biome-ignore lint/suspicious/noSparseArray: a hole, which JSON writes as null.
        holes: [1, , 3],
      };
    case "getter-twice": {
      let reads = 0;
      return {
        get once() {
          reads++;
          if (reads > 1) throw new Error("read twice");
          return reads;
        },
      };
    }
  }
}

function messageOf(kind: "short" | "1MiB" | "controls" | undefined, hook: string): string {
  if (kind === "1MiB") return `${hook}: ${"m".repeat(1024 * 1024)}`;
  if (kind === "controls") return `${hook}: ${"\u0001\u001b[2J\n".repeat(2_000)}`;
  return `${hook} failed with data`;
}

/** Throws at `hook` when the configuration says so, and the arming file, if any, exists. */
function fail(config: v.InferOutput<typeof Config>, hook: v.InferOutput<typeof Hook>): void {
  if (config.failAt !== hook) return;
  if (config.armed !== undefined) {
    if (!existsSync(config.armed)) return;
    rmSync(config.armed, { force: true });
  }
  throw new RackError(
    config.code ?? "RACK_HOOK_FAILED",
    messageOf(config.message, hook),
    dataOf(config.kind),
  );
}

export default device({
  model: "error-data",
  config: Config,
  powerOn(ctx) {
    fail(ctx.config, "powerOn");
    return {};
  },
  selfTest: (ctx) => fail(ctx.config, "selfTest"),
  activate: (ctx) => fail(ctx.config, "activate"),
  deactivate: (ctx) => fail(ctx.config, "deactivate"),
  powerOff: (ctx) => fail(ctx.config, "powerOff"),
});
