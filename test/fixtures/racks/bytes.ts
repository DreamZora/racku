/**
 * Byte streams for the tests of connected racks: one that a test writes itself, one that it reads to
 * the end, and many that go up and down all the time, with an account of each at the end.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#tests
 */
import { RackError } from "racku";
import type { TestRack } from "../app.ts";
import { consume, PATIENT, produce, until } from "./racks.ts";

/** A stream that the test writes, for the input of a call. */
export interface Upload {
  bytes: ReadableStream<Uint8Array>;
  /** Writes so many bytes. Resolves once the racks have taken those before them. */
  write(size: number): Promise<void>;
  end(): Promise<void>;
}

export function upload(): Upload {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  return {
    bytes: readable,
    write: (size) => writer.write(new Uint8Array(size)),
    end: () => writer.close(),
  };
}

/** What a stream has brought. */
export interface Brought {
  total: number;
  /** The code with which it failed, if it did. */
  code?: string;
}

/** Reads a stream to its end, or until it fails. */
export async function read(bytes: ReadableStream<Uint8Array>): Promise<Brought> {
  return await sumOf(bytes, () => {});
}

const codeOf = (error: unknown) => (error instanceof RackError ? error.code : String(error));

async function sumOf(
  bytes: ReadableStream<Uint8Array>,
  each: (chunk: Uint8Array) => void,
): Promise<Brought> {
  let total = 0;
  try {
    for await (const chunk of bytes) {
      total += chunk.length;
      each(chunk);
    }
  } catch (error) {
    return { total, code: codeOf(error) };
  }
  return { total };
}

/** A source in the test's process, and how it has ended, once it has. */
interface Source {
  stream: ReadableStream<Uint8Array>;
  /** `all of it`, or the code with which its reader gave it up. */
  ended: () => string | undefined;
}

/** A source of `size` bytes of one value, which makes each chunk only when somebody reads it. */
function sourceOf(size: number, chunk: number, fill: number): Source {
  let left = size;
  let ended: string | undefined;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (left === 0) {
          ended = "all of it";
          controller.close();
          return;
        }
        const length = Math.min(chunk, left);
        left -= length;
        controller.enqueue(new Uint8Array(length).fill(fill));
      },
      cancel(reason) {
        ended = codeOf(reason);
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, ended: () => ended };
}

/** What became of the streams of a {@link Haul}. */
export interface Hauled {
  /** How many arrived whole, and how many failed with `RACK_LINK_DOWN` for their reader. */
  whole: number;
  cut: number;
  /**
   * What may never be, each in words: a stream that ended too soon, or held the bytes of another one;
   * one that failed with another code; and one whose source hasn't heard that nobody reads it.
   */
  wrong: string[];
}

/** Streams that go up and down all the time. */
export interface Haul {
  /**
   * Waits until one more has arrived whole, has no more begin, waits for those that are under way, and
   * gives the account.
   */
  end(): Promise<Hauled>;
}

/** Has so many lanes of a shop move `size` bytes up, and as many move them down, again and again. */
export function haul(shop: TestRack, lanes = 4, size = 600_000): Haul {
  const chunk = 30_000;
  const account: Hauled = { whole: 0, cut: 0, wrong: [] };
  let on = true;
  let begun = 0;
  const count = (what: string, whole: boolean, code: string | undefined) => {
    if (code === undefined && whole) account.whole++;
    else if (code === "RACK_LINK_DOWN") account.cut++;
    else account.wrong.push(`${what} ${code === undefined ? "ended too soon" : `got ${code}`}`);
  };
  const up = async (fill: number) => {
    const source = sourceOf(size, chunk, fill);
    let code: string | undefined;
    let sum = 0;
    try {
      const { sum: of, error } = await consume(shop, { bytes: source.stream }, PATIENT);
      sum = of;
      code = error ?? undefined;
    } catch (error) {
      code = codeOf(error);
    }
    count(`the upload of ${fill}`, sum === size * fill, code);
    const ended = await until(source.ended);
    // One that had given all before the connection broke has nothing to hear.
    if (ended !== "all of it" && ended !== "RACK_LINK_DOWN") {
      account.wrong.push(`the source of ${fill} heard ${ended}`);
    }
  };
  const down = async (fill: number) => {
    let sum = 0;
    let code: string | undefined;
    try {
      const { bytes } = await produce(shop, { size, chunk, fill }, PATIENT);
      ({ code } = await sumOf(bytes, (data) => {
        for (const byte of data) sum += byte;
      }));
    } catch (error) {
      code = codeOf(error);
    }
    count(`the download of ${fill}`, sum === size * fill, code);
  };
  const rows = Array.from({ length: 2 * lanes }, async (_, lane) => {
    while (on) await (lane % 2 === 0 ? up : down)((begun++ % 250) + 1);
  });
  return {
    async end() {
      const { whole } = account;
      await until(() => account.whole > whole);
      on = false;
      await Promise.all(rows);
      return account;
    },
  };
}

/** Waits until no stream of a call is open any more at any device of a rack, at either end. */
export async function streamsEnd({ running }: TestRack): Promise<void> {
  await until(async () => {
    const { devices } = await running.metrics();
    const ports = devices.flatMap(({ provides, needs }) => [
      ...Object.values(provides),
      ...Object.values(needs),
    ]);
    return ports
      .flatMap((members) => Object.values(members))
      .every((member) => member.kind !== "rpc" || (member.streams?.open ?? 0) === 0);
  });
}
