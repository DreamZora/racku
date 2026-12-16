/**
 * The values of the tests of what crosses a process, which the devices `values.ts` and
 * `values-client.ts` make in their own threads from a {@link Spec}, since a call's input can't
 * bring one that can't cross to a `chassis` device; and a summary of a value, which a device
 * answers in place of the value, so that a test learns what arrived without the value crossing
 * back.
 *
 * @decision .agents/decisions/261210_082430-chassis-form.md#tests
 * @decision .agents/decisions/261211_025602-chassis-details.md#tests
 */

/** The smallest WebAssembly module: its magic number and its version. */
const WASM = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);

/**
 * A value that a device makes in its thread:
 * - `number`: `n`, which crosses;
 * - `shared`, `blob`, `file`, `bunfile`, and `wasm`: a `SharedArrayBuffer`, a `Blob`, a `File`, a
 *   file of `Bun.file()`, and a `WebAssembly.Module`, none of which can cross a process;
 * - `deep`: a chain of `n` nested objects, each the only key `a` of the one around it;
 * - `string`: a string of `n` characters, all `x`, flat; `boxed`: the same, boxed;
 * - `array`: an array of `n` numbers, its items `0` to `n - 1`;
 * - `keys`: an object of `n` keys `100000 + 2i`, each to `i`, which `for...in` lists all before
 *   it gives the first, as a record keyed by ids;
 * - `map`: a map of `n` numbers to numbers.
 */
export interface Spec {
  kind:
    | "number"
    | "shared"
    | "blob"
    | "file"
    | "bunfile"
    | "wasm"
    | "deep"
    | "string"
    | "boxed"
    | "array"
    | "keys"
    | "map";
  n?: number | undefined;
}

/** Makes the value that `spec` names. */
export function build(spec: Spec): unknown {
  const n = spec.n ?? 1;
  switch (spec.kind) {
    case "number":
      return n;
    case "shared":
      return new SharedArrayBuffer(8);
    case "blob":
      return new Blob(["b"]);
    case "file":
      return new File(["f"], "f.txt");
    case "bunfile":
      return Bun.file(import.meta.path);
    case "wasm":
      return new WebAssembly.Module(WASM);
    case "deep": {
      let value: unknown = {};
      for (let level = 1; level < n; level++) value = { a: value };
      return value;
    }
    case "string":
      return "x".repeat(n);
    case "boxed":
      return new String("x".repeat(n));
    case "array": {
      const array = new Array<number>(n);
      for (let index = 0; index < n; index++) array[index] = index;
      return array;
    }
    case "keys": {
      const record: Record<number, number> = {};
      for (let index = 0; index < n; index++) record[100_000 + 2 * index] = index;
      return record;
    }
    case "map": {
      const map = new Map<number, number>();
      for (let index = 0; index < n; index++) map.set(index, index);
      return map;
    }
  }
}

/**
 * What a value is, small enough to answer with: its type, and its length, size, depth, count of
 * keys, or ends, as fits it. A chain of objects, each whose only key is `a`, gives its depth, read
 * without recursion.
 */
export function summary(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    return { type: "string", length: value.length, start: value.slice(0, 2), end: value.slice(-2) };
  }
  if (typeof value !== "object" || value === null) return { type: typeof value, value };
  if (value instanceof String) return { type: "String", length: value.length };
  if (Array.isArray(value)) return { type: "Array", length: value.length, last: value.at(-1) };
  if (value instanceof Map) return { type: "Map", size: value.size };
  const type = Object.prototype.toString.call(value).slice(8, -1);
  if (type !== "Object") return { type };
  let depth = 0;
  let item: unknown = value;
  while (typeof item === "object" && item !== null && Object.keys(item).join() === "a") {
    depth++;
    item = (item as { a: unknown }).a;
  }
  if (depth > 0) return { type: "Object", depth: depth + 1 };
  return { type: "Object", keys: Object.keys(value).length };
}
