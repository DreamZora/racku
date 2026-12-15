/**
 * Helpers for the test of a message at the edge of the count of objects and keys through Bun's
 * IPC, which `count-edge-worker.ts` and `count-edge-child.ts` share: the array of numbers that
 * brings a call's or a result's count to 2^22 - 1, what a receiver reports of what arrived, and the
 * rise of a sending process's memory, read from `/proc` on Linux. No tests.
 *
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#tests
 */
import { readFileSync, writeFileSync } from "node:fs";
import { COUNT_TOO_HIGH } from "../../src/chassis/wire.ts";

/**
 * The length of a call's input that brings its count to 2^22 - 1, the edge: the call, as the
 * Worker sends it, counts 8 beside its input's indices, itself, its six keys, `t`, `id`, `member`,
 * `input`, `deadline`, and `idle`, and its input.
 */
export const CALL_EDGE = COUNT_TOO_HIGH - 1 - 8;

/**
 * The length of a result's value that brings its count to 2^22 - 1, the edge: the result, as the
 * child sends it, counts 6 beside its value's indices, itself, its four keys, `t`, `id`, `ok`, and
 * `value`, and its value.
 */
export const RESULT_EDGE = COUNT_TOO_HIGH - 1 - 6;

/** An array of the whole numbers from 0 to `length` - 1. */
export function numbers(length: number): number[] {
  const made: number[] = [];
  for (let index = 0; index < length; index++) made.push(index);
  return made;
}

/** What a receiver reports of an array that arrived: its length and its last item. */
export function seen(value: unknown): { length: number; last: unknown } | { type: string } {
  if (!Array.isArray(value)) return { type: typeof value };
  return { length: value.length, last: value[value.length - 1] };
}

/**
 * How a sending process's memory rose while it walked and sent a message, in bytes, from its
 * resident set before the walk to its peak after `send()`, and which way it was read:
 * - `reset`: the process reset its peak to its resident set through `/proc/self/clear_refs` before
 *   the walk;
 * - `unreset`: that write failed, such as under a `/proc` that a sandbox restricts, so the peak
 *   is the process's since its start, which can only overstate the rise;
 * - `none`: the process could read neither, as off Linux, and `bytes` is `null`.
 */
export interface Rise {
  way: "reset" | "unreset" | "none";
  bytes: number | null;
}

/**
 * Starts the reading of a rise: resets the process's peak where it can, and reads its resident
 * set. The function that it returns reads the peak, and gives the rise.
 */
export function riseFrom(): () => Rise {
  const reset = resetPeak();
  const before = statusField("VmRSS");
  return () => {
    const peak = statusField("VmHWM");
    if (before === undefined || peak === undefined) return { way: "none", bytes: null };
    return { way: reset ? "reset" : "unreset", bytes: peak - before };
  };
}

/** Resets this process's peak to its resident set, and says whether the write succeeded. */
function resetPeak(): boolean {
  try {
    writeFileSync("/proc/self/clear_refs", "5");
    return true;
  } catch {
    // Off Linux, or under a /proc that a sandbox restricts: the rise is read without a reset.
    return false;
  }
}

/** A field of `/proc/self/status` in bytes, or `undefined` where the process can't read it. */
function statusField(name: "VmRSS" | "VmHWM"): number | undefined {
  try {
    const match = new RegExp(`^${name}:\\s+(\\d+) kB$`, "m").exec(
      readFileSync("/proc/self/status", "utf8"),
    );
    return match === null ? undefined : Number(match[1]) * 1024;
  } catch {
    // Off Linux, there is no /proc: the rise is `none`.
    return undefined;
  }
}
