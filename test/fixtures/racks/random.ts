/** Random numbers, bytes, and picks for the tests of connected racks. */

/** What a test draws from a seed: the same each time, so that a failure repeats. */
export interface Random {
  /** A whole number from 0 up to `limit`, which it never is. */
  below(limit: number): number;
  pick<T>(list: readonly T[]): T;
  bytes(size: number): Uint8Array<ArrayBuffer>;
}

/** @param seed Any whole number. */
export function randomFrom(seed: number): Random {
  let state = seed >>> 0;
  // Mulberry32, whose numbers pass for random ones in tests.
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return (mixed ^ (mixed >>> 14)) >>> 0;
  };
  const below = (limit: number) => Math.floor((next() / 2 ** 32) * limit);
  return {
    below,
    pick<T>(list: readonly T[]): T {
      if (list.length === 0) throw new Error("nothing to pick from");
      return list[below(list.length)] as T;
    },
    bytes: (size) => Uint8Array.from({ length: size }, () => below(256)),
  };
}
