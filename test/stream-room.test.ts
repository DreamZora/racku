/**
 * Tests for the streams of a channel that is no link, such as the connection between two racks. It
 * doesn't always have room: they wait with their pieces, and take turns once it has some again. It can
 * end as it takes a message: they end once. And its other end may not wait for credit: a receiving end
 * says so. The tests play that other end.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#bounds
 * @decision .agents/decisions/261226_183908-connected-racks.md#the-protocol
 * @decision .agents/decisions/261118_071155-backplane-streams.md#flow-control
 */
import { afterEach, expect, jest, test } from "bun:test";
import { RackError } from "racku";
import {
  STREAM_PIECE,
  STREAM_WINDOW,
  StreamChannel,
  type StreamMessage,
  type StreamOptions,
  StreamSender,
} from "../src/streams.ts";

/** A channel that has room for `left` further pieces, and what its streams post on it. */
class Narrow {
  left = 0;
  readonly #posted: string[] = [];
  readonly channel = new StreamChannel(
    (message) => this.#post(message),
    () => this.left > 0,
  );

  #post(message: StreamMessage): void {
    if (message.k !== "chunk") {
      this.#posted.push(`${message.s} ${message.k}`);
      return;
    }
    this.left--;
    this.#posted.push(`${message.s} ${new Uint8Array(message.data)[0]}`);
  }

  /** What the streams have posted since: `<id> <first byte>` for a piece, and else `<id> <kind>`. */
  posted(): string[] {
    return this.#posted.splice(0);
  }

  /** Gives the channel room for `pieces`, and has the streams that wait go on. */
  resume(pieces: number): string[] {
    this.left = pieces;
    this.channel.resume();
    return this.posted();
  }
}

/** The options of a stream that nothing times out. */
const optionsOf = (onEnd: StreamOptions["onEnd"]): StreamOptions => ({
  idle: 60_000,
  where: "test",
  counters: { opened: 0, open: 0, bytesSent: 0, bytesReceived: 0, errors: {} },
  onEnd,
});

interface Sending {
  id: number;
  sender: StreamSender;
  /** How often its source was read. */
  reads: () => number;
  /** How it ended: the code of its error, or `undefined`. */
  ends: (string | undefined)[];
}

/**
 * Sends a stream on a channel, with credit for all of it.
 *
 * @param chunks For each chunk of the source, the first byte of each piece that it's sent in.
 */
function send(channel: StreamChannel, chunks: number[][]): Sending {
  const ends: Sending["ends"] = [];
  let reads = 0;
  const source = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const pieces = chunks[reads++];
        if (pieces === undefined) {
          controller.close();
          return;
        }
        const chunk = new Uint8Array((pieces.length - 1) * STREAM_PIECE + 1);
        for (const [i, first] of pieces.entries()) chunk[i * STREAM_PIECE] = first;
        controller.enqueue(chunk);
      },
    },
    { highWaterMark: 0 },
  );
  const options = optionsOf((error) => ends.push(error?.code));
  const sender = new StreamSender(source, "RACK_INVALID_INPUT", options);
  const id = channel.attach(sender);
  for (const _ of chunks.flat()) {
    channel.onMessage({ t: "stream", k: "credit", s: id, bytes: STREAM_PIECE });
  }
  return { id, sender, reads: () => reads, ends };
}

/** Lets every step run that waits for nothing but promises, such as the reading of a source. */
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

afterEach(() => {
  jest.useRealTimers();
});

test("a stream that finds no room keeps its piece, reads its source no further, and arrives whole", async () => {
  const narrow = new Narrow();
  const { id, reads, ends } = send(narrow.channel, [[10], [11, 12]]);
  await settle();
  expect([reads(), narrow.posted()]).toEqual([1, []]);

  expect(narrow.resume(1)).toEqual([`${id} 10`]);
  await settle();
  expect([reads(), narrow.posted()]).toEqual([2, []]);

  expect(narrow.resume(1)).toEqual([`${id} 11`]);
  await settle();
  expect([reads(), narrow.posted()]).toEqual([2, []]);

  // The end of a stream needs no room.
  expect(narrow.resume(1)).toEqual([`${id} 12`]);
  await settle();
  expect([narrow.posted(), ends, narrow.channel.open]).toEqual([[`${id} end`], [undefined], 0]);
});

test("streams that wait for room take turns, a piece each, and a new one comes after them", async () => {
  const narrow = new Narrow();
  const a = send(narrow.channel, [[10, 11, 12]]);
  const b = send(narrow.channel, [[20, 21, 22]]);
  await settle();
  // There is room again, but the streams that wait don't know yet.
  narrow.left = 1;
  const c = send(narrow.channel, [[30, 31]]);
  await settle();
  expect(narrow.posted()).toEqual([]);

  expect(narrow.resume(4)).toEqual([`${a.id} 10`, `${b.id} 20`, `${c.id} 30`, `${a.id} 11`]);
  expect(narrow.resume(9)).toEqual([`${b.id} 21`, `${c.id} 31`, `${a.id} 12`, `${b.id} 22`]);
  await settle();
  expect(narrow.posted().sort()).toEqual([`${a.id} end`, `${b.id} end`, `${c.id} end`]);
});

test("a stream that ends while it waits for room holds up no other one", async () => {
  const narrow = new Narrow();
  const cancelled = send(narrow.channel, [[10]]);
  const refused = send(narrow.channel, [[20]]);
  await settle();
  cancelled.sender.cancel(new RackError("RACK_CANCELLED", "the caller gave up"));
  const error = { code: "RACK_TIMEOUT", message: "the reader stopped" };
  narrow.channel.onMessage({ t: "stream", k: "cancel", s: refused.id, error });
  expect([cancelled.ends, refused.ends]).toEqual([["RACK_CANCELLED"], ["RACK_TIMEOUT"]]);
  expect(narrow.posted()).toEqual([`${cancelled.id} error`]);

  // Nothing waits any more, so the next one goes without a resume().
  narrow.left = 1;
  const next = send(narrow.channel, [[30]]);
  await settle();
  expect(narrow.posted()).toEqual([`${next.id} 30`, `${next.id} end`]);
});

const GONE = new RackError("RACK_LINK_DOWN", "the connection broke");
const CANCELLED = new RackError("RACK_CANCELLED", "the caller gave up");

/** A channel that ends as it takes a message, as a connection can, once it has taken `others`. */
function endsAfter(others: number): StreamChannel {
  let left = others;
  const channel: StreamChannel = new StreamChannel(
    () => {
      if (left-- === 0) channel.close(GONE);
    },
    () => true,
  );
  return channel;
}

test("a stream that is sent ends once, and leaves no timer behind, when its channel ends as it takes a piece, the end, or the failure of it", async () => {
  jest.useFakeTimers();
  const channels = [endsAfter(0), endsAfter(1), endsAfter(0)] as const;
  const [cut, whole, cancelled] = channels.map((channel) => send(channel, [[10]])) as Sending[];
  expect(jest.getTimerCount()).toBe(3);
  // Before it has sent anything.
  cancelled?.sender.cancel(CANCELLED);
  await settle();
  expect([cut?.ends, whole?.ends, cancelled?.ends]).toEqual([
    ["RACK_LINK_DOWN"],
    [undefined],
    ["RACK_CANCELLED"],
  ]);
  expect(channels.map(({ open }) => open)).toEqual([0, 0, 0]);
  expect(jest.getTimerCount()).toBe(0);
});

test("a stream that comes ends once, and leaves no timer behind, when its channel ends as it takes a credit for it, or its cancellation", async () => {
  jest.useFakeTimers();
  const receive = (others: number) => {
    const channel = endsAfter(others);
    const ends: Sending["ends"] = [];
    const receiver = channel.receive(
      1,
      optionsOf((error) => ends.push(error?.code)),
    );
    return { channel, ends, receiver, reader: receiver.stream.getReader() };
  };
  const first = receive(0);
  await expect(first.reader.read()).rejects.toThrow(GONE.message);

  const later = receive(1);
  later.channel.onMessage({ t: "stream", k: "chunk", s: 1, data: new ArrayBuffer(3) });
  expect((await later.reader.read()).value?.length).toBe(3);
  await expect(later.reader.read()).rejects.toThrow(GONE.message);

  const byReader = receive(1);
  await byReader.reader.cancel(CANCELLED);
  const byCall = receive(1);
  byCall.receiver.cancel(CANCELLED);
  await expect(byCall.reader.read()).rejects.toThrow(CANCELLED.message);

  const all = [first, later, byReader, byCall];
  expect(all.map(({ ends }) => ends)).toEqual([
    ["RACK_LINK_DOWN"],
    ["RACK_LINK_DOWN"],
    ["RACK_CANCELLED"],
    ["RACK_CANCELLED"],
  ]);
  expect(all.map(({ channel }) => channel.open)).toEqual([0, 0, 0, 0]);
  expect(jest.getTimerCount()).toBe(0);
});

test("a piece that comes without credit is refused, if the stream's options say so, and no other", async () => {
  /** A stream that comes, and what the other end sends of it. */
  const open = (options: Partial<StreamOptions>) => {
    const channel = new StreamChannel(() => {});
    const { stream } = channel.receive(1, { ...optionsOf(() => {}), ...options });
    const take = (size: number) => () =>
      channel.onMessage({ t: "stream", k: "chunk", s: 1, data: new ArrayBuffer(size) });
    return { reader: stream.getReader(), take, done: () => channel.close(new RackError("X", "")) };
  };
  const onExcess = () => {
    throw new Error("too much");
  };
  const { reader, take, done } = open({ onExcess });
  const sizeOf = async () => (await reader.read()).value?.length;
  // All of the window, and no byte more, until the reader has taken some of it.
  take(STREAM_WINDOW - 5)();
  take(5)();
  expect(take(1)).toThrow("too much");
  expect(await sizeOf()).toBe(STREAM_WINDOW - 5);
  take(STREAM_WINDOW - 5)();
  expect(take(1)).toThrow("too much");
  expect([await sizeOf(), await sizeOf()]).toEqual([5, STREAM_WINDOW - 5]);
  // Alone, a piece may be larger.
  take(STREAM_PIECE)();
  expect(take(1)).toThrow("too much");
  expect(await sizeOf()).toBe(STREAM_PIECE);
  done();

  // A link, whose other end always waits for credit, looks for none of it.
  const link = open({});
  for (const size of [STREAM_PIECE, STREAM_PIECE]) link.take(size)();
  expect((await link.reader.read()).value?.length).toBe(STREAM_PIECE);
  link.done();
});
