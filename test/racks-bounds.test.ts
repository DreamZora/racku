/**
 * Tests for the bounds of connected racks: how much either end takes at a time, what it does with
 * more, and the order of what goes over a connection that takes nothing for a while.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#bounds
 * @decision .agents/decisions/261226_183908-connected-racks.md#calls
 * @decision .agents/decisions/261226_183908-connected-racks.md#events
 * @decision .agents/decisions/261226_183908-connected-racks.md#the-connection
 * @decision .agents/decisions/261226_183908-connected-racks.md#tests
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { codeOf, errorOf } from "./fixtures/app.ts";
import {
  connectTo,
  type Fields,
  joinAsUplink,
  listenAsSwitch,
  type RawPeer,
  UNDEFINED,
} from "./fixtures/racks/peer.ts";
import { off, on, proxyTo } from "./fixtures/racks/proxy.ts";
import {
  admit,
  connected,
  consume,
  DEVICES,
  endsOf,
  numbers,
  PATIENT,
  reportOf,
  type SwitchRack,
  said,
  stateOf,
  stock,
  until,
  useConnectedRacks,
} from "./fixtures/racks/racks.ts";

// Each test starts a rack or two, and some send a hundred megabytes.
setDefaultTimeout(60_000);

const racks = useConnectedRacks();

const MiB = 1024 * 1024;
/**
 * The characters of a text that no connection takes at once. A message has room for it, and what may
 * wait for two of them, but not for three, however much of them the system takes: 38 MB at most.
 */
const LARGE = 60_000_000;

/** The message of a call to the stock. */
const call = (id: number, member: string, input: unknown = UNDEFINED): Fields => ({
  t: "call",
  id,
  port: "stock",
  member,
  input,
});

/** Makes a call as an uplink that has none under way, and answers its result. */
async function ask(peer: RawPeer, message: Fields): Promise<unknown> {
  peer.send(message);
  const { ok, value } = await peer.next("result");
  expect(ok).toBe(true);
  return value;
}

/** What the switch of a warehouse has logged of uplinks, whose ports are left out. */
const loggedBy = ({ rec }: SwitchRack, level: "info" | "warn") =>
  said(rec, "to-shops", level)
    .filter((text) => text !== "listening")
    .map((text) => text.replace(/127\.0\.0\.1:\d+/, "its address"));

/** Has the stock emit events. Resolves once the switch has them all, since it sent them to `witness`. */
async function emitUpTo(warehouse: SwitchRack, witness: RawPeer, count: number, size?: number) {
  const last = await stock(warehouse, "move", { count, size }, PATIENT, "stock");
  let n: unknown;
  while (n !== last) ({ n } = await witness.next("event"));
}

describe("a switch", () => {
  // @doc docs/reference/limits.md#connected-racks
  // @doc docs/guides/connected-racks.md#several-racks
  // @doc docs/guides/connected-racks.md#watching-the-connection
  test("has room for 64 uplinks, and for the next one once one of them has gone", async () => {
    const warehouse = await racks.warehouse();
    const uplinks = await Promise.all(numbers(1, 64).map(() => joinAsUplink(warehouse.url)));
    try {
      // What only looks at the port, as a scan does, doesn't hide from the log that it is full.
      (await connectTo(warehouse.url)).socket.close(1000, "");
      await until(() => loggedBy(warehouse, "warn").length > 0);
      using next = await connectTo(warehouse.url);
      await next.greet();
      expect(await next.closed).toEqual({ code: 1013, reason: "it has 64 uplinks already" });
      await until(() => loggedBy(warehouse, "warn").length > 1);
      expect(loggedBy(warehouse, "warn")).toEqual([
        "refused a connection from its address: it closed with 1000",
        "refused a connection from its address: it has 64 uplinks already",
      ]);

      const is = "the uplink at its address is";
      await until(() => loggedBy(warehouse, "info").length === 64);
      uplinks[9]?.socket.close(1000, "it is done");
      await until(() => loggedBy(warehouse, "info").length > 64);
      uplinks.push(await joinAsUplink(warehouse.url));
      await until(() => loggedBy(warehouse, "info").length > 65);
      expect(loggedBy(warehouse, "info")).toEqual([
        ...Array(64).fill(`${is} connected`),
        `${is} gone: it closed with 1000: it is done`,
        `${is} connected`,
      ]);
    } finally {
      for (const uplink of uplinks) uplink[Symbol.dispose]();
    }
  });

  // @doc docs/reference/limits.md#connected-racks
  test("has room for uplinks beside any number of connections that prove nothing", async () => {
    const { url } = await racks.warehouse();
    using before = await joinAsUplink(url);
    const ends: unknown[] = [];
    for (const batch of numbers(1, 6)) {
      // No more at once than the queue of any system takes.
      const silent = await Promise.all(numbers(1, 50).map(() => connectTo(url)));
      for (const { closed } of silent) void closed.then((how) => ends.push({ batch, ...how }));
    }
    using after = await joinAsUplink(url);
    for (const peer of [before, after]) expect(await ask(peer, call(1, "next", 1))).toBe(2);
    // It keeps 256 of them, and gives the place of the oldest one to the next that comes.
    await until(() => ends.length >= 45);
    const reason = "too many connections haven't proved themselves";
    expect(ends).toEqual(Array(45).fill({ batch: 1, code: 1013, reason }));
  });

  // @doc docs/reference/limits.md#connected-racks
  // @doc docs/guides/connected-racks.md#keeping-a-copy
  // @decision .agents/decisions/270102_043229-events-kept-by-a-switch.md#decision
  test("keeps the last 5,000 events for the uplinks that come back, and 16 MiB of them", async () => {
    const warehouse = await racks.warehouse();
    using witness = await joinAsUplink(warehouse.url);
    const emit = (count: number, size?: number) => emitUpTo(warehouse, witness, count, size);
    /** What comes for an uplink that has had the event `after` as its last one. */
    const backAfter = async (after: number) => {
      using peer = await connectTo(warehouse.url);
      await peer.greet();
      await peer.next("ports");
      peer.send({ t: "open", after });
      const { n } = await peer.next("event");
      return { missed: peer.came.find(({ t }) => t === "missed")?.count ?? 0, n };
    };
    for (const _ of numbers(1, 5)) await emit(1_000);
    expect(await backAfter(0)).toEqual({ missed: 0, n: 1 });
    await emit(1);
    expect(await backAfter(0)).toEqual({ missed: 1, n: 2 });
    expect(await backAfter(2_500)).toEqual({ missed: 0, n: 2_501 });
    // 15 of these have room, each with a few bytes around it, and none of those before them.
    await emit(17, MiB);
    expect(await backAfter(5_001)).toEqual({ missed: 2, n: 5_004 });
    // The newest one stays, however large it is.
    await emit(1, 20 * MiB);
    expect(await backAfter(5_001)).toEqual({ missed: 17, n: 5_019 });
  });

  // @doc docs/guides/connected-racks.md#watching-the-connection
  // @doc docs/reference/limits.md#connected-racks
  test("logs what its uplinks missed in one entry for a while, and the rest as it ends", async () => {
    // Longer than the test takes.
    process.env.RACKU_TEST_RACKS_WARN_MS = "600000";
    try {
      const warehouse = await racks.warehouse();
      using witness = await joinAsUplink(warehouse.url);
      // 15 of them have room, and none of the first three.
      await emitUpTo(warehouse, witness, 18, MiB);
      const missed = "events, which this switch no longer has";
      const entries = () => warehouse.rec.logs.filter(({ message }) => message.endsWith(missed));
      /** An uplink that comes back with the event `after` as its last one, and misses `count`. */
      const back = async (after: number, count: number) => {
        using peer = await connectTo(warehouse.url);
        await peer.greet();
        await peer.next("ports");
        peer.send({ t: "open", after });
        expect(await peer.next("missed")).toEqual({ t: "missed", count });
      };
      await back(0, 3);
      await until(() => entries().length > 0);
      await back(1, 2);
      await back(2, 1);
      await warehouse.running.unplug("to-shops");
      const [first, rest, ...more] = entries();
      expect(more).toEqual([]);
      expect(first?.message).toMatch(/^the uplink at 127\.0\.0\.1:\d+ missed 3 events, /);
      expect(rest?.message).toBe(`2 uplinks missed 3 ${missed}`);
      expect(Object.values(rest?.data as Record<string, number>).sort()).toEqual([1, 2]);
    } finally {
      delete process.env.RACKU_TEST_RACKS_WARN_MS;
    }
  });

  // @doc docs/reference/limits.md#connected-racks
  test("takes 10,000 calls of an uplink at a time", async () => {
    const { url } = await racks.warehouse({}, { queueLimit: 20_000 });
    using peer = await joinAsUplink(url);
    for (const id of numbers(1, 10_001)) peer.send(call(id, "hold", `call ${id}`));
    const message = "the connection to the switch to-shops has too much under way";
    const error = { code: "RACK_OVERLOADED", message };
    expect(await peer.next("result")).toEqual({ t: "result", id: 10_001, ok: false, error });
    for (const id of numbers(1, 10_000)) peer.send({ t: "cancel", id });
    for (const _ of numbers(1, 10_000)) await peer.next("result");
    expect(await ask(peer, call(10_002, "next", 1))).toBe(2);
  });
});

describe("an uplink", () => {
  // @doc docs/guides/connected-racks.md#watching-the-connection
  // @doc docs/reference/limits.md#connected-racks
  test("logs what it missed at once, and what it misses in the next moments in one entry after them", async () => {
    process.env.RACKU_TEST_RACKS_WARN_MS = "1000";
    try {
      await using sw = listenAsSwitch();
      const shop = await racks.shop(sw.url);
      const peer = await sw.next();
      await admit(peer);
      const before = await connected(shop.running);
      for (const count of [3, 4, 5]) peer.send({ t: "missed", count });
      const entries = () => said(shop.rec, "warehouse", "warn");
      await until(() => entries().length > 1);
      expect(entries()).toEqual(
        [3, 9].map(
          (count) => `missed ${count} events of ${sw.url}, which its switch no longer has`,
        ),
      );
      const { eventsSince } = await stateOf(shop.running);
      expect(eventsSince).toBeGreaterThan(before.eventsSince as number);
    } finally {
      delete process.env.RACKU_TEST_RACKS_WARN_MS;
    }
  });

  // @doc docs/reference/limits.md#connected-racks
  test("has 10,000 calls at a time", async () => {
    // Neither rack refuses any of them itself.
    const options = { queueLimit: 20_000 };
    const { url } = await racks.warehouse({}, options);
    const shop = await racks.shop(url, {}, options);
    await connected(shop.running);
    const abort = new AbortController();
    const held = numbers(1, 10_000).map((n) =>
      codeOf(stock(shop, "hold", `call ${n}`, { ...PATIENT, signal: abort.signal })),
    );
    const { code, message } = await errorOf(stock(shop, "next", 1, PATIENT));
    expect(code).toBe("RACK_OVERLOADED");
    expect(message).toBe(`10000 calls to ${url} are under way, or wait for a connection`);
    abort.abort();
    expect(new Set(await Promise.all(held))).toEqual(new Set(["RACK_CANCELLED"]));
    expect(await stock(shop, "next", 1)).toBe(2);
  });
});

/** The bytes of a stream that the tests send, and of each of its chunks, and what each byte is. */
const SIZE = 32 * MiB;
const CHUNK = 64 * 1024;
const FILL = 7;

/** Lets the other end send all of a stream, which its window would have wait much sooner. */
function grant(peer: RawPeer, s: unknown): void {
  for (let bytes = 0; bytes <= SIZE; bytes += 4 * CHUNK) {
    peer.send({ t: "stream", k: "credit", s, bytes: 4 * CHUNK });
  }
}

/** Waits until the source of a stream makes no more, and answers how many bytes that were. */
async function restOf(produced: () => number | Promise<number>): Promise<number> {
  let before = 0;
  return await until(async () => {
    const now = await produced();
    const rests = now >= MiB && now === before;
    before = now;
    if (!rests) await Bun.sleep(50);
    return rests && now;
  });
}

/** Whether a stream has come whole, once it has come to its end. */
async function isWhole(peer: RawPeer, s: unknown): Promise<boolean> {
  const came = () => peer.came.filter((message) => message.t === "stream" && message.s === s);
  await until(() => came().at(-1)?.k === "end");
  const pieces = came().flatMap(({ data }) => (data instanceof Uint8Array ? [data] : []));
  return Buffer.concat(pieces).equals(Buffer.alloc(SIZE, FILL));
}

// Windows takes a send of any size while less than the socket's send buffer is under way, by
// Microsoft's documentation, so that nothing of these sizes waits in a rack there.
const waits = describe.skipIf(process.platform === "win32");

waits("a connection that takes nothing for a while", () => {
  test("gets all in the order of the switch, but for what the reader of a stream says", async () => {
    const warehouse = await racks.warehouse();
    await using proxy = await proxyTo(warehouse.url);
    using slow = await joinAsUplink(proxy.url);
    using other = await joinAsUplink(warehouse.url);
    proxy.hold();
    slow.send(call(1, "text", LARGE));
    slow.send(call(2, "move", { count: 1, size: LARGE }));
    slow.send(call(3, "next", 1));
    await other.next("event");
    // The event waits behind the first answer, and the other answers behind the event.
    slow.send({ ...call(4, "consume", {}), port: "streams", s: ["bytes", 1] });
    slow.send({ t: "stream", k: "chunk", s: 1, data: new Uint8Array(1_000) });
    const error = { code: "TORN", message: "the source failed on purpose" };
    slow.send({ t: "stream", k: "error", s: 1, error });
    await until(async () => (await reportOf(warehouse)).consumeErrors.length > 0);
    // Each provider has answered what the slow one asked before it answers this.
    await ask(other, { ...call(1, "report"), port: "streams" });
    await ask(other, call(2, "next", 1));

    // Now the event is on its way, and the answers wait until enough of it has gone.
    await proxy.pass(LARGE + MiB);
    slow.send(call(5, "hold", "the last one"));
    await until(async () => (await endsOf(warehouse, "stock"))["the last one"] === "held");
    await ask(other, call(3, "release", "the last one"));
    await ask(other, call(4, "next", 1));
    proxy.release();
    await until(() => slow.came.at(-1)?.id === 5);
    expect(slow.came.slice(3).map(({ t, k, id, n }) => [t, k ?? id ?? n])).toEqual([
      ["result", 1],
      // The window of the stream, and what its reader has taken.
      ["stream", "credit"],
      ["stream", "credit"],
      ["event", 1],
      ["result", 2],
      ["result", 3],
      ["result", 4],
      ["result", 5],
    ]);
  });

  // @doc docs/reference/limits.md#connected-racks
  test("fails an answer for which the switch has no room, and no other, and new calls", async () => {
    const warehouse = await racks.warehouse();
    await using proxy = await proxyTo(warehouse.url);
    using slow = await joinAsUplink(proxy.url);
    proxy.hold();
    slow.send(call(1, "text", LARGE));
    // The other answers wait behind this event, and count as well.
    slow.send(call(2, "move", { count: 1 }));
    for (const id of [3, 4]) slow.send(call(id, "text", LARGE));
    for (const id of [5, 6]) slow.send(call(id, "hold", `call ${id}`));
    await until(() => loggedBy(warehouse, "warn").length > 0);
    slow.send(call(7, "next", 1));
    // As the provider hears of this, the switch has had that call.
    slow.send({ t: "cancel", id: 6 });
    await until(async () => (await endsOf(warehouse, "stock"))["call 6"] === "RACK_CANCELLED");
    await stock(warehouse, "release", "call 5", undefined, "stock");

    proxy.release();
    const results: Record<number, unknown> = {};
    for (const _ of numbers(1, 7)) {
      const { id, value, error } = await slow.next("result");
      const { code, message } = (error ?? {}) as { code?: string; message?: string };
      results[id as number] = code === undefined ? value : [code, message?.replace(/\d{8,}/g, "…")];
    }
    const text = "an answer of … bytes has no room behind the … that wait";
    expect(results).toEqual({
      1: "x".repeat(LARGE),
      2: 1,
      3: "x".repeat(LARGE),
      4: ["RACK_LINK_DOWN", `the call has run, but ${text} on the connection to the other rack`],
      5: "call 5",
      6: ["RACK_CANCELLED", expect.any(String)],
      7: ["RACK_OVERLOADED", "the connection to the switch to-shops has too much under way"],
    });
    expect(loggedBy(warehouse, "warn").map((line) => line.replace(/\d{8,}/g, "…"))).toEqual([
      `${text} for the uplink at its address`,
    ]);
  });

  for (const head of ["an answer", "an answer and an event"]) {
    test(`has the switch read 1 MiB of a stream while it waits behind ${head}`, async () => {
      const warehouse = await racks.warehouse();
      await using proxy = await proxyTo(warehouse.url);
      using slow = await joinAsUplink(proxy.url);
      using other = await joinAsUplink(warehouse.url);
      const input = { size: SIZE, chunk: CHUNK, fill: FILL };
      slow.send({ ...call(1, "produce", input), port: "streams" });
      const [, s] = (await slow.next("result")).s as [string, number];
      proxy.hold();
      slow.send(call(2, "text", LARGE));
      if (head.endsWith("event")) slow.send(call(3, "move", { count: 1 }));
      slow.send(call(4, "hold", "behind it"));
      await until(async () => (await endsOf(warehouse, "stock"))["behind it"] === "held");
      // The switch has those answers before it has this one.
      await ask(other, call(1, "next", 1));
      grant(slow, s);
      // Beside that much, what the source has made is under way in the rack of the switch.
      expect(await restOf(async () => (await reportOf(warehouse)).produced)).toBeLessThan(2 * MiB);
      proxy.release();
      expect(await isWhole(slow, s)).toBe(true);
    });
  }

  test("has the uplink read 1 MiB of a stream while it waits behind a call", async () => {
    await using sw = listenAsSwitch();
    await using proxy = await proxyTo(sw.url);
    const shop = await racks.shop(proxy.url);
    const peer = await sw.next();
    await admit(peer);
    await connected(shop.running);
    let produced = 0;
    const source = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (produced === SIZE) return controller.close();
          produced += CHUNK;
          controller.enqueue(new Uint8Array(CHUNK).fill(FILL));
        },
      },
      { highWaterMark: 0 },
    );
    const upload = consume(shop, { bytes: source }, PATIENT);
    const { id, s } = (await peer.next("call")) as { id: number; s: [string, number] };
    proxy.hold("uplinks");
    const large = codeOf(stock(shop, "release", "x".repeat(LARGE), PATIENT));
    // It has sent that call before it answers this one.
    await stateOf(shop.running);
    grant(peer, s[1]);
    expect(await restOf(() => produced)).toBeLessThan(2 * MiB);
    proxy.release();
    expect(await isWhole(peer, s[1])).toBe(true);
    peer.send({ t: "result", id, ok: true, value: "all of it" });
    expect((await upload) as unknown).toBe("all of it");
    peer.socket.close(1001, "the test is over");
    expect(await large).toBe("RACK_LINK_DOWN");
  });

  // @doc docs/reference/limits.md#connected-racks
  test("fails new calls at the uplink, too, while more than 64 MiB wait there", async () => {
    const { url } = await racks.warehouse();
    await using proxy = await proxyTo(url);
    const shop = await racks.shop(proxy.url);
    await connected(shop.running);
    proxy.hold("uplinks");
    // There is no call of such a name to release, so that it has an answer at once.
    const large = "x".repeat(LARGE);
    const calls = [1, 2].map(() => stock(shop, "release", large, PATIENT));
    const { code, message } = await errorOf(stock(shop, "next", 1, PATIENT));
    expect(code).toBe("RACK_OVERLOADED");
    expect(message).toBe(`the connection to ${proxy.url} has too much unsent`);
    proxy.release();
    await Promise.all(calls);
    expect(await stock(shop, "next", 1)).toBe(2);
  });

  // @doc docs/reference/limits.md#connected-racks
  test("sends all calls that waited for a connection, in their order, however much they hold", async () => {
    const warehouse = await racks.warehouse();
    await using proxy = await proxyTo(warehouse.url);
    const shop = await racks.shop(proxy.url);
    await connected(shop.running);
    off(proxy);
    await until(async () => !(await stateOf(shop.running)).connected);
    // There is no call of such a name to release, so that each has an answer at once.
    const large = "x".repeat(LARGE);
    const answered: number[] = [];
    const calls = numbers(1, 3).map(async (n) => {
      await stock(shop, "release", large, PATIENT);
      answered.push(n);
    });
    // The uplink has them all before it answers this one.
    await stateOf(shop.running);
    on(proxy);
    await Promise.all(calls);
    expect(answered).toEqual([1, 2, 3]);
  });

  test("sends them in their order, too, when the switch leaves while some still wait for room", async () => {
    const warehouse = await racks.warehouse();
    await using proxy = await proxyTo(warehouse.url);
    const shop = await racks.shop(proxy.url, { wait: 60_000 });
    await connected(shop.running);
    off(proxy);
    await until(async () => !(await stateOf(shop.running)).connected);
    const large = "x".repeat(LARGE);
    const answered: number[] = [];
    const calls = numbers(1, 3).map(async (n) => {
      await stock(shop, "release", large, PATIENT);
      answered.push(n);
    });
    await stateOf(shop.running);
    // The switch gets a part of the first one alone, and the uplink has no room for the last.
    proxy.hold("uplinks");
    const part = proxy.pass(MiB);
    on(proxy);
    await part;
    const swap = warehouse.running.swap("to-shops", `${DEVICES}/to-shops.ts`);
    await until(async () => !(await stateOf(shop.running)).connected);
    proxy.release();
    await swap;
    await Promise.all(calls);
    expect(answered).toEqual([1, 2, 3]);
  });
});
