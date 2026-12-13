/**
 * Helpers for the tests of strings at the edge of the bounds through Bun's IPC, which
 * `long-string-worker.ts` and `long-string-child.ts` share: the strings that they send, what a
 * receiver reports of what arrived, and what an outcome of `outbound()` was; and for the test of
 * the serializer's cap, which `serializer-cap-worker.ts` and `serializer-cap-child.ts` share: its
 * message, and a `send()` timed and taken as a relay takes its error. No tests.
 *
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#tests
 */
import { type Outcome, sendFailure } from "../../src/chassis/relay.ts";

/** The characters that a report keeps of each end of a long string. */
const ENDS = 3;

/**
 * A flat one-byte string of `length` characters, `<` first, `>` last, and `x` between them, which
 * the serializer copies without first joining it, as it would join a string made by concatenation.
 * It collects the bytes that it made the string of before it returns, so that `send()` holds no
 * more than the string beside its serializer's buffer.
 */
export function marked(length: number): string {
  let bytes: Buffer | undefined = Buffer.alloc(length, "x");
  bytes[0] = "<".charCodeAt(0);
  bytes[length - 1] = ">".charCodeAt(0);
  const text = bytes.toString("latin1");
  bytes = undefined;
  Bun.gc(true);
  return text;
}

/** Boxed strings of `length` characters in all: two, of `x` and of `y`. */
export function boxed(length: number): unknown[] {
  const half = Math.ceil(length / 2);
  return [Object("x".repeat(half)), Object("y".repeat(length - half))];
}

/**
 * The same strings with a character more: a string made by concatenation, which copies nothing,
 * or a third boxed string, of one character.
 */
export function longer(value: string | unknown[]): string | unknown[] {
  return typeof value === "string" ? `${value}x` : [...value, Object("z")];
}

/** What a receiver reports of the strings that arrived: their lengths, and a string's ends. */
export function seen(value: unknown): unknown {
  if (typeof value === "string") {
    return { length: value.length, head: value.slice(0, ENDS), tail: value.slice(-ENDS) };
  }
  if (Array.isArray(value)) {
    return { boxed: value.map((item) => (item instanceof String ? item.length : typeof item)) };
  }
  return { type: typeof value };
}

/** What an outcome of `outbound()` was, and the code of the error that it sends or posts back. */
export function summary(outcome: Outcome): { act: string; code: unknown } {
  const failure =
    outcome.act === "send" ? outcome.message : outcome.act === "back" ? outcome.back[0] : undefined;
  return { act: outcome.act, code: (failure as { error?: { code?: unknown } })?.error?.code };
}

/**
 * The strings of the test of the serializer's cap: two two-byte strings of 2^29 - 1 characters,
 * of different characters, so that the serializer shares neither, 2^31 - 4 bytes, past its cap of
 * 2^31 - 1 bytes once the message's other bytes are counted. Each lies past the bound on strings,
 * so the test sends them without the walk, as only `send()` would meet them.
 */
export function pastTheCap(): string[] {
  return ["Ā".repeat(2 ** 29 - 1), "ā".repeat(2 ** 29 - 1)];
}

/** What a timed `send()` threw, as a relay takes it, and how long it held its thread. */
export interface Attempt {
  /** The error's name, message, and code, or `null` when `send()` threw nothing. */
  thrown: { name: unknown; message: unknown; code: unknown } | null;
  /** What `sendFailure()` makes of the error, or `sent`. */
  verdict: string;
  /** How long `send()` held its thread, in ms. */
  held: number;
}

/** Runs `send`, a call of `send()`, timing it, and takes its error as a relay does. */
export function attempt(send: () => void): Attempt {
  const start = performance.now();
  try {
    send();
    return { thrown: null, verdict: "sent", held: performance.now() - start };
  } catch (error) {
    const held = performance.now() - start;
    const { name, message, code } = error as { name?: unknown; message?: unknown; code?: unknown };
    return { thrown: { name, message, code }, verdict: sendFailure(error), held };
  }
}
