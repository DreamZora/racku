/**
 * Tests for connected racks: what crosses between the rack of a switch and that of an uplink, also
 * through a rack in between; the contracts that they compare; what an uplink says of its
 * connection; and what either device does with another end that is no rack, or a hostile one.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#two-devices
 * @decision .agents/decisions/261226_183908-connected-racks.md#contracts
 * @decision .agents/decisions/261226_183908-connected-racks.md#what-crosses
 * @decision .agents/decisions/261226_183908-connected-racks.md#calls
 * @decision .agents/decisions/261226_183908-connected-racks.md#events
 * @decision .agents/decisions/261226_183908-connected-racks.md#the-connection
 * @decision .agents/decisions/261226_183908-connected-racks.md#what-an-operator-sees
 * @decision .agents/decisions/261226_183908-connected-racks.md#tests
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { type CallOptions, RackError } from "racku";
import { rackSwitch, Uplink, uplink } from "racku/racks";
import * as v from "valibot";
import { SwitchConfig } from "../src/racks/switch.ts";
import { UplinkConfig } from "../src/racks/uplink.ts";
import { codeOf, errorOf, type TestRack } from "./fixtures/app.ts";
import { freePort, rawHead, UPGRADE_HEADERS } from "./fixtures/net.ts";
import { Stock } from "./fixtures/racks/connectors.ts";
import { rowOf } from "./fixtures/racks/guide.ts";
import {
  connectTo,
  type Fields,
  joinAsUplink,
  listenAsSwitch,
  proofOf,
  type RawPeer,
  TOKEN,
} from "./fixtures/racks/peer.ts";
import { proxyTo } from "./fixtures/racks/proxy.ts";
import {
  admit,
  connected,
  consume,
  endsOf,
  heardBy,
  IN_FULL,
  move,
  numbers,
  PATIENT,
  produce,
  reportOf,
  said,
  stateOf,
  statesOf,
  stock,
  streams,
  type UplinkState,
  until,
  useConnectedRacks,
} from "./fixtures/racks/racks.ts";
import { randomFrom } from "./fixtures/racks/random.ts";

// Each test starts two racks or three, in up to eight processes.
setDefaultTimeout(60_000);

const racks = useConnectedRacks();

const KiB = 1024;
const MiB = 1024 * KiB;
/** The credit that the receiving end of a stream grants, on each part of its way. */
const WINDOW = 256 * KiB;
/** A token that isn't the one of the racks. */
const ANOTHER = "another token, which is long enough as well";
const WRONG_TOKEN = "the token of the other rack isn't this one's";

/** What a caller sees of an error. */
const seenOf = ({ code, message, data }: RackError) => ({ code, message, data });

/** A source in the test's process, which makes nothing that nobody reads. */
interface Source {
  stream: ReadableStream<Uint8Array>;
  /** The code with which its reader has given it up. */
  cancelled: Promise<string>;
}

/** What comes behind the pieces of a source: its end, an error, or nothing. */
type Behind = "end" | "nothing" | Error;

function sourceOf(pieces: Iterable<Uint8Array>, behind: Behind = "end"): Source {
  const { promise, resolve } = Promise.withResolvers<string>();
  const rest = Iterator.from(pieces);
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const { done, value } = rest.next();
        if (!done) controller.enqueue(value.slice());
        else if (behind === "end") controller.close();
        else if (behind === "nothing") return new Promise(() => {});
        else controller.error(behind);
        return undefined;
      },
      cancel: (reason) => resolve(reason instanceof RackError ? reason.code : String(reason)),
    },
    { highWaterMark: 0 },
  );
  return { stream, cancelled: promise };
}

/** The parts of `bytes`, each `size` long but the last. */
function* partsOf(bytes: Uint8Array, size: number): Generator<Uint8Array> {
  for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
}

/** Reads a stream to its end. Answers what came, and the code of the error behind it. */
async function readAll(
  stream: ReadableStream<Uint8Array>,
): Promise<{ bytes: Buffer<ArrayBuffer>; code: string | null }> {
  const parts: Uint8Array[] = [];
  let code: string | null = null;
  try {
    for await (const part of stream) parts.push(part);
  } catch (error) {
    code = error instanceof RackError ? error.code : String(error);
  }
  return { bytes: Buffer.concat(parts), code };
}

/** Sends bytes to the streamer as a stream, and reads the one that comes back. */
async function echo(rack: TestRack, bytes: Uint8Array, device?: string) {
  const { stream } = sourceOf(partsOf(bytes, 100_000));
  const back = await streams(rack, "echo", stream, undefined, device);
  return await readAll(back as ReadableStream<Uint8Array>);
}

/** Has a switch that the test plays leave a connection, after the last call that it took there. */
async function leave(peer: RawPeer, taken = 0): Promise<void> {
  peer.send({ t: "leaving", taken });
  peer.send({ t: "left" });
  expect(await peer.closed).toEqual({ code: 1000, reason: "the switch left it" });
}

/** Has such a switch end a connection without a word of that before. */
const hangUp = ({ socket }: RawPeer) => socket.close(1001, "it is off for a while");
const HUNG_UP = "it closed with 1001: it is off for a while";

/** Sends 5 MiB of a stream without credit, far more than its way holds while nobody reads. */
function flood(peer: RawPeer): void {
  const data = new Uint8Array(64 * KiB);
  for (const _ of numbers(1, 80)) peer.send({ t: "stream", k: "chunk", s: 1, data });
}
const FLOODED = "the other rack sent more of a stream than it has credit for";

/** The message of an event of the stock. */
const moved = (n: number): Fields => ({
  t: "event",
  n,
  port: "stock",
  event: "moved",
  payload: { n, what: "" },
});

describe("a call to another rack", () => {
  // @doc docs/guides/connected-racks.md#what-crosses
  test("takes values of any type that crosses, which the provider's schema alone changes", async () => {
    const { shop } = await racks.both();
    const value = {
      nothing: undefined,
      numbers: [Number.NaN, -0, Number.NEGATIVE_INFINITY, 2 ** 60],
      big: 10n ** 30n,
      text: "a \ud800 on its own",
      date: new Date(5),
      map: new Map([[{ id: 1 }, new Set(["a", null])]]),
      bytes: randomFrom(1).bytes(200_000),
      view: new Float64Array([1.5, -0]),
    };
    expect(await stock(shop, "echo", value)).toStrictEqual(value);
    // The schema of `next` adds 1, and would add 2 if the uplink applied it as well.
    expect(await stock(shop, "next", 5)).toBe(6);
  });

  // @doc docs/guides/connected-racks.md#what-crosses
  test("fails as it does beside the provider, with the code, the message, and the data", async () => {
    const { warehouse, shop } = await racks.both();
    const codes: string[] = [];
    for (const [member, input] of [
      ["next", "5"],
      ["fail", { code: "SOLD_OUT", message: "none left", data: { since: new Date(5) } }],
      ["fail", { message: "an error without a code" }],
    ] as const) {
      const there = seenOf(await errorOf(stock(warehouse, member, input, undefined, "stock")));
      expect(seenOf(await errorOf(stock(shop, member, input)))).toStrictEqual(there);
      codes.push(there.code);
    }
    expect(codes).toEqual(["RACK_INVALID_INPUT", "SOLD_OUT", "RACK_DEVICE_FAULT"]);
  });

  // @doc docs/guides/connected-racks.md#what-crosses
  // @doc docs/reference/errors.md#codes
  test("fails for a value that can't cross, at its place, and the connection goes on", async () => {
    const { shop } = await racks.both();
    const before = await stateOf(shop.running);
    const input = await errorOf(stock(shop, "echo", { list: [1, /x/] }));
    expect(seenOf(input)).toEqual({
      code: "RACK_INVALID_INPUT",
      message: "the value at .list[1] is an instance of RegExp, which can't cross to another rack",
      data: undefined,
    });
    const output = await errorOf(stock(shop, "odd", { stream: false }));
    expect(seenOf(output)).toEqual({
      code: "RACK_INVALID_OUTPUT",
      message: "the value at .found is an instance of RegExp, which can't cross to another rack",
      data: undefined,
    });
    // An error still says what it has to say, without its data.
    const odd = { code: "SOLD_OUT", message: "none left", odd: true };
    const failed = await errorOf(stock(shop, "fail", odd));
    expect(seenOf(failed)).toEqual({ code: "SOLD_OUT", message: "none left", data: undefined });

    expect(await stock(shop, "next", 1)).toBe(2);
    expect(await stateOf(shop.running)).toEqual(before);
  });

  test("has the time that its caller has left", async () => {
    const { shop } = await racks.both();
    const before = Date.now();
    const deadline = (await stock(shop, "deadline", undefined, { timeout: 40_000 })) as number;
    expect(deadline).toBeGreaterThanOrEqual(before + 40_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 40_000);
    const endless = { timeout: Number.POSITIVE_INFINITY };
    expect(await stock(shop, "deadline", undefined, endless)).toBe(Number.POSITIVE_INFINITY);
  });

  test("ends at the provider as its caller times it out, or gives it up", async () => {
    const { shop } = await racks.both();
    // On a busy machine, a call can time out before the provider has begun it, and never begins.
    let late: string | undefined;
    for (let timeout = 50; late === undefined; timeout *= 2) {
      const call = codeOf(stock(shop, "hold", "late", { timeout }));
      // This thread is busy as the time ends, so that the uplink can tell its caller of it first.
      await Bun.sleep(timeout / 2);
      Bun.sleepSync(timeout);
      expect(await call).toBe("RACK_TIMEOUT");
      // The provider takes this after the word that nobody waits for the other one any more.
      ({ late } = await endsOf(shop));
    }
    // Its own clock may have told it first.
    expect(["RACK_CANCELLED", "RACK_TIMEOUT"]).toContain(late);

    const abort = new AbortController();
    const given = codeOf(stock(shop, "hold", "given up", { ...PATIENT, signal: abort.signal }));
    await until(async () => (await endsOf(shop))["given up"] === "held");
    abort.abort();
    expect(await given).toBe("RACK_CANCELLED");
    expect((await endsOf(shop))["given up"]).toBe("RACK_CANCELLED");

    // The uplink is done with both, too.
    await until(async () => {
      const { devices } = await shop.running.metrics();
      const hold = devices.find(({ device }) => device === "warehouse")?.provides.stock?.hold;
      return hold?.kind === "rpc" && hold.active === 0;
    });
  });

  test("waits for no other, and gets its own answer", async () => {
    const { shop } = await racks.both();
    const keys = numbers(1, 200).map((n) => `call ${n}`);
    const calls = keys.map((key) => stock(shop, "hold", key, PATIENT));
    await until(async () => Object.keys(await endsOf(shop)).length === keys.length);
    await Promise.all(keys.toReversed().map((key) => stock(shop, "release", key)));
    expect(await Promise.all(calls)).toEqual(keys);
  });

  // @doc docs/guides/connected-racks.md#without-a-connection
  test("waits for the first connection, with others in their order, unless it is given up", async () => {
    const port = await freePort();
    const shop = await racks.shop(`ws://127.0.0.1:${port}/`, { wait: 60_000 });
    const keys = ["first", "second", "third"];
    const calls = keys.map((key) => stock(shop, "hold", key, PATIENT));
    const abort = new AbortController();
    const given = codeOf(stock(shop, "hold", "given up", { ...PATIENT, signal: abort.signal }));
    abort.abort();
    expect(await given).toBe("RACK_CANCELLED");
    // The uplink takes this after the word that nobody waits for that call any more.
    expect((await stateOf(shop.running)).connected).toBe(false);

    await racks.warehouse({ port });
    await connected(shop.running);
    expect(Object.entries(await endsOf(shop))).toEqual(keys.map((key) => [key, "held"]));
    for (const key of keys) await stock(shop, "release", key);
    expect(await Promise.all(calls)).toEqual(keys);
  });

  // @doc docs/guides/connected-racks.md#without-a-connection
  // @doc docs/reference/limits.md#connected-racks
  test("fails once `wait` has passed, from the start or from a loss, and later ones at once", async () => {
    const failTwice = async (shop: TestRack, message: string) => {
      // Nothing but its timeout would end the second one if it waited as well.
      for (const _ of ["the first", "the second"]) {
        const error = await errorOf(stock(shop, "next", 1, PATIENT));
        expect(seenOf(error)).toEqual({ code: "RACK_LINK_DOWN", message, data: undefined });
      }
    };
    await using silent = listenAsSwitch();
    const alone = await racks.shop(silent.url, { wait: 50 });
    await failTwice(alone, `no connection to ${silent.url}: it hasn't connected yet`);
    // It has tried once, and has no answer yet.
    await silent.next();
    expect(silent.peers).toHaveLength(1);

    await using sw = listenAsSwitch();
    const shop = await racks.shop(sw.url, { wait: 300 });
    const peer = await sw.next();
    await admit(peer);
    await connected(shop.running);
    hangUp(peer);
    await until(async () => !(await stateOf(shop.running)).connected);
    await failTwice(shop, `no connection to ${sw.url}: ${HUNG_UP}`);
  });
});

describe("the events of another rack", () => {
  // @doc docs/guides/connected-racks.md#keeping-a-copy
  test("come once and in order to each uplink, from its first connection on, before the answer of the call that caused them", async () => {
    const { warehouse, shop } = await racks.both();
    expect(await move(shop, 500)).toBe(500);
    const other = await racks.shop(warehouse.url);
    await connected(other.running);
    expect(await move(other, 300)).toBe(300);
    expect(await heardBy(other)).toEqual(numbers(501, 800));
    await until(async () => (await heardBy(shop)).length >= 800);
    expect(await heardBy(shop)).toEqual(numbers(1, 800));
  });

  test("come before that answer on a connection that takes no more, too", async () => {
    const warehouse = await racks.warehouse();
    await using proxy = await proxyTo(warehouse.url);
    const shop = await racks.shop(proxy.url);
    await connected(shop.running);
    using other = await joinAsUplink(warehouse.url);

    proxy.hold();
    // More than the system takes of a connection, so that all that comes behind waits in the switch.
    const large = stock(shop, "text", 40_000_000, PATIENT);
    const moved = move(shop, 100);
    await until(() => other.came.filter(({ t }) => t === "event").length === 100);
    // The switch has the answer of `move` before that of this, which the provider got later.
    other.send({ t: "call", id: 1, port: "stock", member: "next", input: 1 });
    expect(await other.next("result")).toEqual({ t: "result", id: 1, ok: true, value: 2 });
    proxy.release();

    expect(await moved).toBe(100);
    expect(((await large) as string).length).toBe(40_000_000);
    expect(await heardBy(shop)).toEqual(numbers(1, 100));
  });

  // @doc docs/guides/connected-racks.md#what-crosses
  // @doc docs/guides/connected-racks.md#watching-the-connection
  test("come without the one that can't cross, of which the switch warns", async () => {
    const { warehouse, shop } = await racks.both();
    const { eventsSince } = await stateOf(shop.running);
    expect(await stock(shop, "move", { count: 1, odd: true })).toBe(1);
    expect(await move(shop, 2)).toBe(2);
    expect(await heardBy(shop)).toEqual([2, 3]);
    expect((await stateOf(shop.running)).eventsSince).toBe(eventsSince);
    const warning =
      "left out an event of stock.moved: the value at .what is an instance of RegExp, which can't cross to another rack";
    const warnings = () => said(warehouse.rec, "to-shops", "warn");
    await until(() => warnings().length > 0);
    expect(warnings()).toEqual([warning]);
    expect(rowOf("Level", warning).slice(1)).toEqual(["the switch's", "warn"]);
  });
});

describe("a stream in a call to another rack", () => {
  const bytes = randomFrom(2).bytes(3 * MiB + 5);

  // @doc docs/guides/data.md#streams
  test("brings its bytes as they are, up with the input, and down with the answer", async () => {
    const { shop } = await racks.both();
    const echoed = await echo(shop, bytes);
    expect(echoed.code).toBeNull();
    expect(echoed.bytes.equals(bytes)).toBe(true);

    const input = { bytes: sourceOf(partsOf(bytes, MiB)).stream };
    const { total, sum, deadline, error } = await consume(shop, input);
    expect({ total, sum, error }).toEqual({
      total: bytes.length,
      sum: bytes.reduce((all, byte) => all + byte, 0),
      error: null,
    });
    // Its caller times it out, from the end of the stream.
    expect(deadline).toBe(Number.POSITIVE_INFINITY);

    const made = await produce(shop, { size: 250_000, chunk: 100_000, fill: 7 });
    expect(made.size).toBe(250_000);
    expect(await readAll(made.bytes)).toEqual({ bytes: Buffer.alloc(250_000, 7), code: null });
  });

  test("fails for its reader with the error of its source, behind what came before", async () => {
    const { shop } = await racks.both();
    const options = { size: 400_000, chunk: 100_000, fill: 7, failAt: 3 };
    const down = await produce(shop, options);
    expect(await readAll(down.bytes)).toEqual({
      bytes: Buffer.alloc(300_000, 7),
      code: "SOURCE_FAILED",
    });
    const torn = new RackError("TORN", "the source failed on purpose");
    const up = sourceOf(partsOf(bytes.subarray(0, 300_000), 100_000), torn);
    const { total, error } = await consume(shop, { bytes: up.stream });
    expect({ total, error }).toEqual({ total: 300_000, error: "TORN" });
  });

  test("ends at its source as the reader gives it up, or the call answers without it", async () => {
    const { warehouse, shop } = await racks.both();
    const options = { size: 200_000, chunk: 100_000, stall: true };
    const down = await produce(shop, options);
    const reader = down.bytes.getReader();
    expect((await reader.read()).value?.length).toBeGreaterThan(0);
    await reader.cancel();
    await until(async () => (await reportOf(warehouse)).cancelled.length > 0);
    expect((await reportOf(warehouse)).cancelled).toEqual(["RACK_CANCELLED"]);

    const up = sourceOf([bytes.subarray(0, 100_000)], "nothing");
    expect((await consume(shop, { bytes: up.stream, take: 1 })).chunks).toBe(1);
    expect(await up.cancelled).toBe("RACK_CANCELLED");
  });

  // @decision .agents/decisions/270102_051400-answers-that-stream-as-in-buns-server.md#decision
  test("aborts the signal of its call at the source, as in one rack, when its caller gives up, its reader leaves, or the connection breaks", async () => {
    const warehouse = await racks.warehouse();
    await using proxy = await proxyTo(warehouse.url);
    const shop = await racks.shop(proxy.url);
    await connected(shop.running);
    const follow = async (rack: TestRack, device: string, key: string, options?: CallOptions) => {
      const answer = await stock(rack, "follow", key, options, device);
      const reader = (answer as ReadableStream<Uint8Array>).getReader();
      expect((await reader.read()).value).toEqual(new Uint8Array(1));
      return reader;
    };
    const held = await follow(shop, "warehouse", "cut off");
    for (const [rack, device] of [
      [warehouse, "stock"],
      [shop, "warehouse"],
    ] as const) {
      const abort = new AbortController();
      const reader = await follow(rack, device, `given up of ${device}`, { signal: abort.signal });
      abort.abort();
      expect(await codeOf(reader.read())).toBe("RACK_CANCELLED");
      await (await follow(rack, device, `left of ${device}`)).cancel();
      const enough = new RackError("READ_ENOUGH", "the first byte is all it takes");
      await (await follow(rack, device, `read of ${device}`)).cancel(enough);
    }
    const ends = () => endsOf(warehouse, "stock");
    const open = async () => Object.values(await ends()).filter((end) => end === "held").length;
    await until(async () => (await open()) === 1);
    proxy.cut();
    expect(await codeOf(held.read())).toBe("RACK_LINK_DOWN");
    await until(async () => (await open()) === 0);
    const heard = (code: string) => `held, signal ${code}, cancel ${code}`;
    expect(await ends()).toEqual({
      "given up of stock": heard("RACK_CANCELLED"),
      "left of stock": heard("RACK_CANCELLED"),
      "read of stock": heard("READ_ENOUGH"),
      "given up of warehouse": heard("RACK_CANCELLED"),
      "left of warehouse": heard("RACK_CANCELLED"),
      "read of warehouse": heard("READ_ENOUGH"),
      // The switch, which made this call in its rack, gives up what nobody can take any more.
      "cut off": heard("RACK_CANCELLED"),
    });
  });

  test("may pause for longer than its call may take", async () => {
    const { shop } = await racks.both();
    let down: Awaited<ReturnType<typeof produce>> | undefined;
    // A machine that is too busy for the call gets more time for it, and the pause grows as well.
    for (let timeout = 100; down === undefined; timeout *= 2) {
      const input = { size: 1, chunk: 1, fill: 7, delay: 2 * timeout };
      const options = { timeout, streamTimeout: Number.POSITIVE_INFINITY };
      down = await produce(shop, input, options).catch(({ code }) => {
        expect(code).toBe("RACK_TIMEOUT");
        return undefined;
      });
    }
    expect(await readAll(down.bytes)).toEqual({ bytes: Buffer.of(7), code: null });
  });

  test("waits at its source while nobody reads it", async () => {
    const { warehouse, shop } = await racks.both();
    const chunk = 64 * KiB;
    const down = await produce(shop, { size: 16 * MiB, chunk, fill: 7 });
    const reader = down.bytes.getReader();
    const first = (await reader.read()).value as Uint8Array;
    reader.releaseLock();
    let produced = 0;
    await until(async () => {
      const before = produced;
      await Bun.sleep(50);
      ({ produced } = await reportOf(warehouse));
      return produced > 0 && produced === before;
    });
    // Each of the three parts of its way holds what its credit lets go: two links and the connection.
    expect(produced).toBeLessThanOrEqual(first.length + 3 * (WINDOW + chunk) + chunk);
    const rest = await readAll(down.bytes);
    expect({ length: first.length + rest.bytes.length, code: rest.code }).toEqual({
      length: 16 * MiB,
      code: null,
    });
  });

  test("ends with its call, at whichever step that fails", async () => {
    const { warehouse, shop } = await racks.both();
    const upload = () => sourceOf([bytes.subarray(0, 100_000)], "nothing");

    const unsent = upload();
    const odd = { bytes: unsent.stream, odd: /x/ };
    expect(await codeOf(consume(shop, odd))).toBe("RACK_INVALID_INPUT");
    expect(await unsent.cancelled).toBe("RACK_INVALID_INPUT");

    const refused = upload();
    const wrong = { bytes: refused.stream, take: "one" };
    expect(await codeOf(consume(shop, wrong))).toBe("RACK_INVALID_INPUT");
    expect(await refused.cancelled).toBe("RACK_CANCELLED");

    const given = upload();
    const abort = new AbortController();
    const options = { ...PATIENT, signal: abort.signal };
    const call = codeOf(consume(shop, { bytes: given.stream }, options));
    // The provider takes this after that call, whose input it has begun to read then.
    await streams(shop, "report");
    abort.abort();
    expect(await call).toBe("RACK_CANCELLED");
    expect(await given.cancelled).toBe("RACK_CANCELLED");
    await until(async () => (await reportOf(warehouse)).consumeErrors.length > 0);
    expect((await reportOf(warehouse)).consumeErrors).toEqual(["RACK_CANCELLED"]);

    // The answer has a stream beside something that can't cross.
    expect(await codeOf(stock(shop, "odd", { stream: true }))).toBe("RACK_INVALID_OUTPUT");
    expect((await endsOf(shop)).stream).toBe("RACK_INVALID_OUTPUT");
  });
});

describe("a port of an uplink", () => {
  // @doc docs/guides/connected-racks.md#updating-either-rack
  // @doc docs/reference/errors.md#codes
  test("that the switch doesn't offer fails its calls, and the others work", async () => {
    const { url } = await racks.warehouse();
    // The uplink of a stall provides `beyond` too, which only the switch of a shop has.
    const stall = await racks.stall(url);
    const { refused } = await connected(stall.running, "shop");
    expect(refused).toEqual({ beyond: "the switch offers no port beyond" });
    const error = await errorOf(stall.running.call("shop.beyond", "state", undefined));
    expect(seenOf(error)).toEqual({
      code: "RACK_NO_ROUTE",
      message: "beyond.state: the switch offers no port beyond",
      data: undefined,
    });
    expect(await stock(stall, "next", 1, undefined, "shop")).toBe(2);
    await until(() => said(stall.rec, "shop", "warn").length > 0);
    expect(said(stall.rec, "shop", "warn")).toEqual([
      "calls of beyond fail: the switch offers no port beyond",
    ]);
  });

  // @doc docs/guides/connected-racks.md#updating-either-rack
  // @doc docs/guides/connected-racks.md#whom-the-racks-trust
  // @doc docs/reference/errors.md#codes
  test("that the switch offers with another contract fails too, until it offers that one", async () => {
    await using sw = listenAsSwitch();
    const shop = await racks.shop(sw.url);
    let eventsSince: number | null = null;
    let events = 0;
    const { moved: _, ...rest } = IN_FULL.stock.members;
    const { members } = IN_FULL.streams;
    for (const [name, offer, why] of [
      [
        "stock",
        { ...IN_FULL.stock, id: "test.stock/v2" },
        "the switch offers test.stock/v2 as stock, not test.stock/v1",
      ],
      [
        "stock",
        { ...IN_FULL.stock, members: rest },
        "test.stock/v1 of the switch has no event moved",
      ],
      [
        "streams",
        { ...IN_FULL.streams, members: { ...members, consume: "event" } },
        "test.streams/v1 of the switch has no rpc consume",
      ],
    ] as const) {
      const peer = await sw.next();
      await admit(peer, { next: events + 1, ports: { ...IN_FULL, [name]: offer } });
      const state = await connected(shop.running);
      expect(state.refused).toEqual({ [name]: why });
      ({ eventsSince } = state);
      const { stream, cancelled } = sourceOf([], "nothing");
      const refused = shop.running.call(`warehouse.${name}`, "echo", stream);
      expect(seenOf(await errorOf(refused))).toEqual({
        code: "RACK_NO_ROUTE",
        message: `${name}.echo: ${why}`,
        data: undefined,
      });
      expect(await cancelled).toBe("RACK_NO_ROUTE");
      peer.send(moved(++events));
      await leave(peer);
    }

    const last = await sw.next();
    await admit(last, { next: events + 1 });
    const state = await connected(shop.running);
    expect(state.refused).toEqual({});
    expect(state.eventsSince).toBeGreaterThan(eventsSince as unknown as number);
    last.send(moved(++events));
    const call = stock(shop, "next", 1);
    const { id, ms, ...fields } = await last.next("call");
    expect(fields).toEqual({ t: "call", port: "stock", member: "next", input: 1 });
    // No schema here looks at what the other rack answers.
    last.send({ t: "result", id, ok: true, value: "no number" });
    expect(await call).toBe("no number");
    // The events that came while the switch offered the stock in another way went nowhere.
    expect(await heardBy(shop)).toEqual([3, 4]);
    await until(() => said(shop.rec, "warehouse", "warn").length >= 3);
    expect(said(shop.rec, "warehouse", "warn")).toEqual([
      "calls of stock fail: the switch offers test.stock/v2 as stock, not test.stock/v1",
      "calls of stock fail: test.stock/v1 of the switch has no event moved",
      "calls of streams fail: test.streams/v1 of the switch has no rpc consume",
    ]);
  });
});

// @doc docs/guides/connected-racks.md#watching-the-connection
// @doc docs/guides/connected-racks.md#keeping-a-copy
test("the state of an uplink follows its connection, and says since when no event is missing", async () => {
  await using sw = listenAsSwitch();
  const began = Date.now();
  const shop = await racks.shop(sw.url);
  const states = [await stateOf(shop.running)];
  const since = expect.any(Number);
  const reason = "it hasn't connected yet";
  const gone = { connected: false, since, reason, refused: {}, eventsSince: null };
  expect(states).toEqual([gone]);

  /** What the uplink says once the switch has done something. Its front hears the same, once. */
  const after = async (act: () => void | Promise<void>): Promise<UplinkState> => {
    const last = states.at(-1) as UplinkState;
    const before = Date.now();
    await act();
    // It has heard all but the first one, from before it was there.
    const heard = await until(async () => {
      const all = await statesOf(shop);
      return all.length >= states.length && all;
    });
    const state = await stateOf(shop.running);
    expect(heard.slice(states.length - 1)).toEqual([state]);
    if (state.connected === last.connected) expect(state.since).toBe(last.since);
    else expect(state.since).toBeGreaterThanOrEqual(before);
    states.push(state);
    return state;
  };

  const first = await sw.next();
  const { eventsSince, ...there } = await after(() => admit(first, { next: 8 }));
  expect(there).toEqual({ connected: true, since, reason: null, refused: {} });
  expect(eventsSince).toBeGreaterThanOrEqual(began);
  expect(await after(() => hangUp(first))).toEqual({ ...gone, reason: HUNG_UP, eventsSince });
  // That it fails again in the same way is no news.
  hangUp(await sw.next());

  // The uplink has all events of a switch that goes on with the same ones.
  const second = await sw.next();
  const back = await after(() => admit(second, { next: 8 }));
  expect(back).toEqual({ ...there, since, eventsSince });
  expect(await second.next("open")).toEqual({ t: "open", after: 7 });
  // The switch no longer has some of them.
  const missed = await after(() => second.send({ t: "missed", count: 3 }));
  expect(missed.eventsSince).toBeGreaterThan(eventsSince as number);
  second.send(moved(11));
  await until(async () => (await heardBy(shop)).length > 0);
  expect(await heardBy(shop)).toEqual([11]);
  expect((await after(() => hangUp(second))).eventsSince).toBe(missed.eventsSince);

  // It has none of a switch that started anew, and wants them from the first one on.
  const third = await sw.next();
  const anew = await after(() => admit(third, { epoch: "the second", next: 8 }));
  expect(anew.eventsSince).toBeGreaterThan(missed.eventsSince as number);
  expect(await third.next("open")).toEqual({ t: "open", after: 0 });
  for (const n of numbers(1, 7)) third.send(moved(n));
  await until(async () => (await heardBy(shop)).length >= 8);
  await after(() => hangUp(third));
  // One that has fewer than before went back in time, such as with its whole machine.
  const fourth = await sw.next();
  const earlier = await after(() => admit(fourth, { epoch: "the second", next: 5 }));
  expect(earlier.eventsSince).toBeGreaterThan(anew.eventsSince as number);
  expect(await fourth.next("open")).toEqual({ t: "open", after: 4 });

  const { url } = sw;
  await until(() => said(shop.rec, "warehouse", "info").length >= 4);
  expect(said(shop.rec, "warehouse", "info")).toEqual(Array(4).fill(`connected to ${url}`));
  const lost = `no connection to ${url}: ${HUNG_UP}`;
  const started = `the switch at ${url} started anew: events in between may be missing`;
  expect(said(shop.rec, "warehouse", "warn")).toEqual([
    lost,
    `missed 3 events of ${url}, which its switch no longer has`,
    lost,
    started,
    lost,
    started,
  ]);
});

// @doc docs/guides/connected-racks.md#watching-the-connection
test("the log of an uplink warns of a loss, but of a switch that leaves only once `wait` has passed", async () => {
  /**
   * What the log has of a switch that leaves twice, and misses two attempts each time, and then
   * breaks a connection: `count` warnings at least.
   */
  const logOf = async (wait: number, count: number) => {
    await using sw = listenAsSwitch();
    const shop = await racks.shop(sw.url, { wait });
    for (const _ of ["the first time", "the second time"]) {
      const peer = await sw.next();
      await admit(peer);
      await connected(shop.running);
      await leave(peer);
      // These come 100 ms after that, and 200 ms after the other one.
      hangUp(await sw.next());
      hangUp(await sw.next());
    }
    const last = await sw.next();
    await admit(last);
    await connected(shop.running);
    hangUp(last);
    await until(async () => !(await stateOf(shop.running)).connected);
    const logged = (level: "info" | "warn") =>
      said(shop.rec, "warehouse", level).map((text) => text.replace(sw.url, "it"));
    await until(() => logged("warn").length >= count);
    return { infos: logged("info"), warnings: logged("warn") };
  };
  const [back, late] = await Promise.all([logOf(600_000, 1), logOf(150, 3)]);
  const left = "no connection to it: the switch left the last one";
  const lost = `no connection to it: ${HUNG_UP}`;
  const round = ["connected to it", left, lost];
  expect(back).toEqual({ infos: [...round, ...round, "connected to it"], warnings: [lost] });
  // The second attempt fails as the first one did, but after that time.
  expect(late.warnings).toEqual([lost, lost, lost]);
});

// @doc docs/guides/connected-racks.md#without-a-connection
// @doc docs/guides/connected-racks.md#keeping-a-copy
// @doc docs/reference/errors.md#codes
test("a connection that breaks ends the calls and the streams on it, and the next one misses no event", async () => {
  const { url, ...warehouse } = await racks.warehouse();
  await using proxy = await proxyTo(url);
  const shop = await racks.shop(proxy.url);
  const { eventsSince } = await connected(shop.running);
  const held = errorOf(stock(shop, "hold", "under way", PATIENT));
  await until(async () => (await endsOf(shop))["under way"] === "held");
  const down = await produce(shop, { size: 200_000, chunk: 100_000, stall: true });
  const up = sourceOf([new Uint8Array(100_000)], "nothing");
  const consumed = codeOf(consume(shop, { bytes: up.stream }));
  // The provider takes this after that call, whose input it has begun to read then.
  await streams(shop, "report");

  proxy.cut();
  const { code, message } = await held;
  expect(code).toBe("RACK_LINK_DOWN");
  expect(message).toStartWith(`the connection to ${proxy.url} broke: `);
  expect(await consumed).toBe("RACK_LINK_DOWN");
  expect((await readAll(down.bytes)).code).toBe("RACK_LINK_DOWN");
  expect(await up.cancelled).toBe("RACK_LINK_DOWN");
  // What it misses meanwhile comes as it is back, before any other event, or call.
  await stock(warehouse, "move", { count: 100 }, undefined, "stock");
  await until(async () => (await heardBy(shop)).length >= 100);
  expect(await move(shop, 1)).toBe(1);
  expect(await heardBy(shop)).toEqual(numbers(1, 101));
  expect(await stateOf(shop.running)).toMatchObject({ connected: true, eventsSince });
  // The other rack has ended its part of it all.
  await until(async () => (await endsOf(shop))["under way"] === "RACK_CANCELLED");
  const ends = await until(async () => {
    const { cancelled, consumeErrors } = await reportOf(warehouse);
    return cancelled.length > 0 && consumeErrors.length > 0 && { cancelled, consumeErrors };
  });
  expect(ends).toEqual({ cancelled: ["RACK_CANCELLED"], consumeErrors: ["RACK_CANCELLED"] });
  const gone = /^the uplink at 127\.0\.0\.1:\d+ is gone: it closed with 1006/;
  await until(() => said(warehouse.rec, "to-shops", "warn").some((text) => gone.test(text)));
});

describe("a rack in between", () => {
  // @doc docs/guides/connected-racks.md#several-racks
  test("passes calls, errors, cancellations, events, and streams on, as one rack does", async () => {
    const warehouse = await racks.warehouse();
    const between = await racks.between(warehouse.url);
    await connected(between.running);
    const stall = await racks.stall(between.url);
    await connected(stall.running, "shop");
    expect(await stock(stall, "next", 5, undefined, "shop")).toBe(6);
    const failure = { code: "SOLD_OUT", message: "none left", data: { since: new Date(5) } };
    const error = await errorOf(stock(stall, "fail", failure, undefined, "shop"));
    expect(seenOf(error)).toStrictEqual(failure);

    const abort = new AbortController();
    const options = { ...PATIENT, signal: abort.signal };
    const given = codeOf(stock(stall, "hold", "given up", options, "shop"));
    await until(async () => (await endsOf(stall, "shop"))["given up"] === "held");
    abort.abort();
    expect(await given).toBe("RACK_CANCELLED");
    expect((await endsOf(stall, "shop"))["given up"]).toBe("RACK_CANCELLED");

    expect(await move(stall, 500)).toBe(500);
    expect(await heardBy(stall)).toEqual(numbers(1, 500));
    const bytes = randomFrom(3).bytes(2 * MiB);
    const back = await echo(stall, bytes, "shop");
    expect(back.code).toBeNull();
    expect(back.bytes.equals(bytes)).toBe(true);
  });

  // @doc docs/guides/connected-racks.md#several-racks
  test("lets the racks behind it hear how its own connection is", async () => {
    const warehouse = await racks.warehouse();
    await using proxy = await proxyTo(warehouse.url);
    const between = await racks.between(proxy.url);
    await connected(between.running);
    const stall = await racks.stall(between.url);
    await connected(stall.running, "shop");
    const beyond = () => stall.running.call("shop.beyond", "state", undefined);
    const before = await stateOf(between.running);
    expect(await beyond()).toEqual(before);

    proxy.cut();
    const [lost, back] = await until(async () => {
      const last = (await statesOf(stall)).slice(-2);
      return last[0]?.connected === false && last[1]?.connected === true && last;
    });
    expect(lost?.reason).not.toBe(before.reason);
    expect(back).toEqual(await stateOf(between.running));
    expect(await beyond()).toEqual(back);
    // No event went missing there, and the connection of the stall itself went on.
    expect([lost?.eventsSince, back?.eventsSince]).toEqual([
      before.eventsSince,
      before.eventsSince,
    ]);
    expect(said(stall.rec, "shop", "warn")).toEqual([]);
  });
});

/** What a peer does that no rack does, and the reason for which the other end closes. */
type Wrong = [reason: string, act: (peer: RawPeer) => void];

/** What neither end takes from a rack that has proved itself. */
const WRONG_AT_BOTH: readonly Wrong[] = [
  ["the other rack sent text", ({ socket }) => socket.send("text")],
  [
    "the other rack sent bytes that aren't a message: ",
    (peer) => peer.sendBytes(Uint8Array.of(0xc1)),
  ],
  [
    "the other rack sent a message of a kind that this side doesn't take: hello",
    (peer) => peer.sayHello(),
  ],
];

describe("a switch", () => {
  test("is for no page, and for nothing but WebSockets", async () => {
    const { port } = new URL((await racks.warehouse()).url);
    const headOf = (...lines: string[]) =>
      rawHead(Number(port), ["GET / HTTP/1.1", `Host: 127.0.0.1:${port}`, ...lines]);
    const page = await headOf(...UPGRADE_HEADERS, `Origin: http://127.0.0.1:${port}`);
    expect(page).toStartWith("HTTP/1.1 403 ");
    const plain = await headOf();
    expect(plain).toStartWith("HTTP/1.1 426 ");
    expect(plain.toLowerCase()).toContain("\r\nupgrade: websocket");
    expect(await headOf(...UPGRADE_HEADERS)).toStartWith("HTTP/1.1 101 ");
  });

  // @doc docs/guides/connected-racks.md#the-token
  // @doc docs/guides/connected-racks.md#watching-the-connection
  test("tells a stranger nothing, and both logs why", async () => {
    // So that the log has one warning of each kind, however long this takes.
    process.env.RACKU_TEST_RACKS_WARN_MS = "600000";
    try {
      const { warehouse, shop } = await racks.both();
      const warnings = () => said(warehouse.rec, "to-shops", "warn");
      // What only looks at the port, as a scan does, doesn't hide the other token from the log.
      (await connectTo(warehouse.url)).socket.close(1000, "");
      await until(() => warnings().length > 0);

      using stranger = await connectTo(warehouse.url);
      stranger.sayHello();
      await stranger.next("hello");
      // What happens there meanwhile is for uplinks with the token alone.
      expect(await move(shop, 3)).toBe(3);
      stranger.prove(ANOTHER);
      expect(await stranger.closed).toEqual({ code: 1008, reason: WRONG_TOKEN });
      expect(stranger.came.map(({ t }) => t)).toEqual(["hello"]);

      const other = await racks.shop(warehouse.url, { token: ANOTHER, wait: 0 });
      const why = `no connection to ${warehouse.url}: it closed with 1008: ${WRONG_TOKEN}`;
      await until(() => said(other.rec, "warehouse", "warn").length > 0);
      expect(said(other.rec, "warehouse", "warn")).toEqual([why]);
      expect((await errorOf(stock(other, "next", 1))).message).toBe(why);

      await until(() => warnings().length > 1);
      const from = /^refused a connection from 127\.0\.0\.1:\d+: /;
      for (const warning of warnings()) expect(warning).toMatch(from);
      expect(warnings().map((warning) => warning.replace(from, ""))).toEqual([
        "it closed with 1000",
        WRONG_TOKEN,
      ]);
    } finally {
      delete process.env.RACKU_TEST_RACKS_WARN_MS;
    }
  });

  test("refuses a call of what it doesn't offer, with the stream of its input", async () => {
    const { url } = await racks.warehouse();
    using peer = await joinAsUplink(url);
    const long = "x".repeat(300);
    const names = [
      ["nothing", "next", "nothing.next"],
      ["stock", "nothing", "stock.nothing"],
      // An event is there, but it takes no call.
      ["stock", "moved", "stock.moved"],
      ["constructor", "name", "constructor.name"],
      ["stock", long, `stock.${long.slice(0, 193)}…`],
    ] as const;
    for (const [i, [port, member, where]] of names.entries()) {
      const id = i + 1;
      peer.send({ t: "call", id, port, member, input: {}, s: ["bytes", id] });
      const error = { code: "RACK_NO_ROUTE", message: `the switch to-shops offers no ${where}` };
      expect(await peer.next("stream")).toEqual({ t: "stream", k: "cancel", s: id, error });
      expect(await peer.next("result")).toEqual({ t: "result", id, ok: false, error });
    }
    peer.send({ t: "call", id: 9, port: "stock", member: "next", input: 1 });
    expect(await peer.next("result")).toEqual({ t: "result", id: 9, ok: true, value: 2 });
  });

  test("ends the connection of an uplink that breaks the protocol, and no other", async () => {
    const { warehouse, shop } = await racks.both();
    const before = await stateOf(shop.running);
    const held = stock(shop, "hold", "all the while", PATIENT);
    const call = { t: "call", port: "stock", member: "next", input: 1 };
    const consume = { t: "call", port: "streams", member: "consume", input: {}, s: ["bytes", 1] };
    const wrong: Wrong[] = [
      ...WRONG_AT_BOTH,
      // No event has come so far, and it has to say only once which ones it wants.
      ["the other rack asked for events out of turn", (peer) => peer.send({ t: "open", after: 1 })],
      [
        "the other rack asked for events out of turn",
        (peer) => {
          for (const after of [0, 0]) peer.send({ t: "open", after });
        },
      ],
      [
        "the other rack sent a call without a new number",
        (peer) => {
          for (const id of [2, 2]) peer.send({ ...call, id });
        },
      ],
      [
        "the other rack sent two streams with one number",
        (peer) => {
          for (const id of [1, 2]) peer.send({ ...consume, id });
        },
      ],
      [
        FLOODED,
        (peer) => {
          // Nobody takes what comes back.
          const echo = { ...consume, member: "echo", input: null, s: [null, 1] };
          peer.send({ ...echo, id: 1 });
          flood(peer);
        },
      ],
      ["the other rack sent a malformed message: call", (peer) => peer.send({ t: "call" })],
    ];
    for (const [reason, act] of wrong) {
      using peer = await connectTo(warehouse.url);
      await peer.greet();
      await peer.next("ports");
      act(peer);
      const closed = await peer.closed;
      expect(closed.code).toBe(1002);
      expect(closed.reason).toStartWith(reason);
    }
    using large = await connectTo(warehouse.url);
    large.socket.send(new Uint8Array(64 * KiB + 2));
    // Bun closes with 1009 once it has read how large that is. The rest, which it never reads, can
    // have the system reset the connection before the peer hears of it.
    expect([1009, 1006]).toContain((await large.closed).code);

    await stock(shop, "release", "all the while");
    expect(await held).toBe("all the while");
    expect(await stateOf(shop.running)).toEqual(before);
  });
});

describe("an uplink", () => {
  // @doc docs/guides/connected-racks.md#the-token
  test("gives an impostor neither its token nor a call", async () => {
    await using sw = listenAsSwitch();
    const shop = await racks.shop(sw.url);
    const call = stock(shop, "echo", "for the warehouse alone", PATIENT);
    const impostor = await sw.next();
    impostor.sayHello();
    await impostor.next("proof");
    impostor.prove(ANOTHER);
    expect(await impostor.closed).toEqual({ code: 4008, reason: WRONG_TOKEN });
    const [hello, proof, ...more] = impostor.came;
    expect(hello).toEqual({ t: "hello", v: 1, nonce: expect.any(Uint8Array) });
    const mac = proofOf("uplink", TOKEN, hello as never, impostor.hello);
    expect(proof).toEqual({ t: "proof", mac });
    expect(more).toEqual([]);

    // The call has waited for the switch that knows the token.
    const other = await sw.next();
    await admit(other);
    const { id, input } = await other.next("call");
    expect(input).toBe("for the warehouse alone");
    other.send({ t: "result", id, ok: true, value: "from the warehouse" });
    expect(await call).toBe("from the warehouse");
    // It goes once, whatever connection comes next.
    await leave(other, id as number);
    const third = await sw.next();
    await admit(third);
    await connected(shop.running);
    const next = errorOf(stock(shop, "echo", "another one"));
    expect((await third.next("call")).input).toBe("another one");
    hangUp(third);
    expect((await next).code).toBe("RACK_LINK_DOWN");
  });

  test("says nothing of a call that it can't send, and takes no stream for one that is given up", async () => {
    await using sw = listenAsSwitch();
    const shop = await racks.shop(sw.url);
    const peer = await sw.next();
    await admit(peer);
    await connected(shop.running);
    const odd = { bytes: sourceOf([], "nothing").stream, odd: /x/ };
    expect(await codeOf(consume(shop, odd))).toBe("RACK_INVALID_INPUT");

    const abort = new AbortController();
    const options = { ...PATIENT, signal: abort.signal };
    const given = codeOf(streams(shop, "produce", { size: 1, chunk: 1 }, options));
    const { id } = await peer.next("call");
    abort.abort();
    expect(await given).toBe("RACK_CANCELLED");
    expect(await peer.next("cancel")).toEqual({ t: "cancel", id });
    // The answer was on its way already.
    peer.send({ t: "result", id, ok: true, value: {}, s: ["bytes", 1] });
    const error = { code: "RACK_CANCELLED", message: "the caller gave up" };
    expect(await peer.next("stream")).toEqual({ t: "stream", k: "cancel", s: 1, error });
    const kinds = peer.came.map(({ t }) => t);
    expect(kinds).toEqual(["hello", "proof", "open", "call", "cancel", "stream"]);
  });

  // @doc docs/reference/limits.md#connected-racks
  test("keeps four connections that the switch has left, and ends the oldest one for the next", async () => {
    await using sw = listenAsSwitch();
    const shop = await racks.shop(sw.url);
    const left: { peer: RawPeer; id: unknown; call: Promise<unknown> }[] = [];
    for (const n of numbers(1, 5)) {
      const peer = await sw.next();
      await admit(peer);
      await connected(shop.running);
      const call = stock(shop, "hold", `call ${n}`, PATIENT);
      if (n === 1) void call.catch(() => {});
      const { id } = await peer.next("call");
      peer.send({ t: "leaving", taken: id });
      left.push({ peer, id, call });
    }
    const [oldest, ...others] = left;
    const reason = "the switch has left 4 others since";
    expect(await oldest?.peer.closed).toEqual({ code: 4013, reason });
    expect(seenOf(await errorOf(oldest?.call as Promise<unknown>))).toEqual({
      code: "RACK_LINK_DOWN",
      message: `the connection to ${sw.url} broke: ${reason}`,
      data: undefined,
    });
    for (const { peer, id } of others) peer.send({ t: "result", id, ok: true, value: "done" });
    expect(await Promise.all(others.map(({ call }) => call))).toEqual(Array(4).fill("done"));
  });

  test("ends a connection on which the switch breaks the protocol, and connects again", async () => {
    await using sw = listenAsSwitch();
    const shop = await racks.shop(sw.url);
    const wrong: Wrong[] = [
      ...WRONG_AT_BOTH,
      [
        "the other rack offered its ports out of turn",
        (peer) => peer.send({ t: "ports", epoch: "the first", next: 1, ports: IN_FULL }),
      ],
      ["the other rack sent an event out of turn", (peer) => peer.send(moved(2))],
      // It has sent no call yet.
      [
        "the other rack left a connection out of turn",
        (peer) => peer.send({ t: "leaving", taken: 1 }),
      ],
      ["the other rack ended a connection out of turn", (peer) => peer.send({ t: "left" })],
      // It has left that connection already.
      [
        "the other rack left a connection out of turn",
        (peer) => {
          for (const taken of [0, 0]) peer.send({ t: "leaving", taken });
        },
      ],
      [
        "the other rack sent an event out of turn",
        (peer) => {
          peer.send({ t: "leaving", taken: 0 });
          peer.send(moved(1));
        },
      ],
      ["the other rack sent a malformed message: event", (peer) => peer.send({ t: "event" })],
    ];
    for (const [reason, act] of wrong) {
      const peer = await sw.next();
      await admit(peer);
      await peer.next("open");
      act(peer);
      const closed = await peer.closed;
      expect(closed.code).toBe(4002);
      expect(closed.reason).toStartWith(reason);
    }
    // Before it has offered its ports, it has none of the rest to say.
    const early = await sw.next();
    await early.greet();
    early.send({ t: "missed", count: 1 });
    const missed = "the other rack missed events out of turn";
    expect(await early.closed).toEqual({ code: 4002, reason: missed });

    const made = { size: 1, chunk: 1 };
    const hasty = await sw.next();
    await admit(hasty);
    const unread = produce(shop, made);
    const { id } = await hasty.next("call");
    hasty.send({ t: "result", id, ok: true, value: {}, s: ["bytes", 1] });
    const { bytes } = await unread;
    flood(hasty);
    expect(await hasty.closed).toEqual({ code: 4002, reason: FLOODED });
    expect((await readAll(bytes)).code).toBe("RACK_LINK_DOWN");

    const last = await sw.next();
    await admit(last);
    const calls = Promise.allSettled([produce(shop, made), produce(shop, made)]);
    for (const _ of ["the first", "the second"]) {
      const { id } = await last.next("call");
      last.send({ t: "result", id, ok: true, value: {}, s: ["bytes", 1] });
    }
    const twice = "the other rack sent two streams with one number";
    expect(await last.closed).toEqual({ code: 4002, reason: twice });
    expect((await calls).map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
  });
});

describe("the configuration", () => {
  const TLS = { cert: "cert.pem", key: "key.pem" };
  const SHORT = "the token of connected racks is a text of at least 32 characters";

  /** The messages with which a schema refuses a value. */
  const issuesOf = (schema: v.GenericSchema, value: unknown) =>
    v.safeParse(schema, value).issues?.map(({ message }) => message) ?? [];

  // @doc docs/guides/connected-racks.md#beyond-one-machine
  // @doc docs/reference/api.md#rackuracks
  test("of a switch has TLS for any address but a loopback one itself", () => {
    const at = (hostname: string, tls?: object) =>
      issuesOf(SwitchConfig, { port: 7000, token: TOKEN, hostname, ...(tls && { tls }) });
    expect(v.parse(SwitchConfig, { port: 7000, token: TOKEN }).hostname).toBe("127.0.0.1");
    for (const own of ["127.0.0.1", "127.8.9.10", "::1"]) expect(at(own)).toEqual([]);
    for (const other of ["localhost", "0.0.0.0", "::", "192.168.1.2", "warehouse.example"]) {
      expect(at(other)).toEqual([
        "a switch without tls listens at a loopback address itself, such as 127.0.0.1",
      ]);
      expect(at(other, TLS)).toEqual([]);
    }
  });

  // @doc docs/guides/connected-racks.md#beyond-one-machine
  // @doc docs/reference/api.md#rackuracks
  test("of an uplink names a switch beyond loopback with wss, and nothing but its address", () => {
    const to = (url: string) => issuesOf(UplinkConfig, { url, token: TOKEN });
    for (const url of [
      "ws://127.0.0.1:7000/",
      "ws://[::1]:7000",
      "wss://localhost/",
      "wss://warehouse.example:7000/racks?of=shops",
    ]) {
      expect(to(url)).toEqual([]);
    }
    for (const url of [
      "ws://localhost:7000/",
      "ws://192.168.1.2:7000/",
      "ws://warehouse.example/",
      "http://127.0.0.1:7000/",
      "127.0.0.1:7000",
    ]) {
      expect(to(url)).toEqual([
        "the URL of a switch starts with wss:, or names a loopback address itself, such as ws://127.0.0.1:7000/",
      ]);
    }
    for (const url of [
      "wss://me@host/",
      "wss://:secret@host/",
      "ws://127.0.0.1:7000/#secret",
      "ws://127.0.0.1:7000/#",
    ]) {
      expect(to(url)).toEqual(["the URL of a switch has no user, no password, and no fragment"]);
    }
    const url = "ws://127.0.0.1:7000/";
    expect(v.parse(UplinkConfig, { url, token: TOKEN }).wait).toBe(15_000);
    expect(issuesOf(UplinkConfig, { url, token: TOKEN, wait: -1 })).toHaveLength(1);
  });

  // @doc docs/guides/connected-racks.md#the-token
  // @doc docs/reference/api.md#rackuracks
  test("of either has a token of 32 characters at least, which no refusal quotes", async () => {
    for (const token of ["x".repeat(31), 12_345_678, undefined]) {
      expect(issuesOf(SwitchConfig, { port: 7000, token })).toEqual([SHORT]);
      expect(issuesOf(UplinkConfig, { url: "ws://127.0.0.1:7000/", token })).toEqual([SHORT]);
    }
    expect(issuesOf(SwitchConfig, { port: 7000, token: "x".repeat(32) })).toEqual([]);
    const { message } = await errorOf(racks.warehouse({ token: 12_345_678 }));
    expect(message).toContain(SHORT);
    expect(message).not.toContain("12345678");
  });
});

// @doc docs/guides/connected-racks.md#updating-either-rack
// @doc docs/reference/api.md#rackuracks
test("rackSwitch() and uplink() take connectors alone, and make devices that swap cold", async () => {
  const refusalOf = (make: () => unknown) => errorOf(Promise.try(make)).then(seenOf);
  const model = "m";
  const wrong = { stock: "test.stock/v1" } as never;
  expect(await refusalOf(() => rackSwitch({ model, needs: wrong }))).toMatchObject({
    code: "RACK_MANIFEST",
    message: "switch m: needs must be an object of connectors",
  });
  expect(await refusalOf(() => uplink({ model, provides: wrong }))).toMatchObject({
    code: "RACK_MANIFEST",
    message: "uplink m: provides must be an object of connectors",
  });
  expect(await refusalOf(() => uplink({ model, provides: { uplink: Uplink } }))).toMatchObject({
    code: "RACK_MANIFEST",
    message: "uplink m: provides.uplink is a port that every uplink has already",
  });
  expect(rackSwitch({ model, needs: { stock: Stock } }).swap).toBe("cold");
  expect(uplink({ model, provides: { stock: Stock } }).swap).toBe("cold");
});
