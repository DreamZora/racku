/**
 * Tests for connected racks on connections that break, stall, or take little: what becomes of the
 * calls, the events, and the streams that were under way, and what a peer costs that doesn't read.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#calls
 * @decision .agents/decisions/261226_183908-connected-racks.md#events
 * @decision .agents/decisions/261226_183908-connected-racks.md#while-the-connection-is-down
 * @decision .agents/decisions/261226_183908-connected-racks.md#bounds
 * @decision .agents/decisions/261226_183908-connected-racks.md#failure-modes
 * @decision .agents/decisions/261226_183908-connected-racks.md#the-protocol
 * @decision .agents/decisions/261226_183908-connected-racks.md#tests
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { copyFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServedRpcMetrics } from "racku";
import { codeOf, errorOf, FIXTURES, removeDir, type TestRack } from "./fixtures/app.ts";
import { haul, read, streamsEnd, upload } from "./fixtures/racks/bytes.ts";
import { LONG, load, useLoadedRacks } from "./fixtures/racks/load.ts";
import {
  connectTo,
  type Fields,
  joinAsUplink,
  listenAsSwitch,
  type RawPeer,
} from "./fixtures/racks/peer.ts";
import { off, on, proxyTo } from "./fixtures/racks/proxy.ts";
import {
  admit,
  connected,
  consume,
  DEVICES,
  endsOf,
  heardBy,
  numbers,
  PATIENT,
  produce,
  said,
  stateOf,
  statesOf,
  stock,
  type UplinkState,
  until,
  useConnectedRacks,
} from "./fixtures/racks/racks.ts";
import { randomFrom } from "./fixtures/racks/random.ts";

// Each test starts two racks or three, in up to eight processes.
setDefaultTimeout(60_000);

const racks = useConnectedRacks();
const loaded = useLoadedRacks();
afterEach(() => {
  delete process.env.RACKU_TEST_RACKS_CERTS_MS;
  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
});

const MiB = 1024 * 1024;

/** Calls the stock beside its switch. */
const own = (warehouse: TestRack, member: string, input?: unknown) =>
  stock(warehouse, member, input, PATIENT, "stock");

/** The message of a call to the stock. */
const call = (id: number, member: string, input: unknown): Fields => ({
  t: "call",
  id,
  port: "stock",
  member,
  input,
});

describe("a connection that breaks", () => {
  test("again and again, under load, costs the calls and the streams that are under way, and nothing else", async () => {
    const warehouse = await loaded.warehouse();
    await using proxy = await proxyTo(warehouse.url);
    const shop = await loaded.shop(proxy.url);
    const { eventsSince } = await connected(shop.running);
    const callers = 16;
    const cuts = 15;
    const calls = await load({ warehouse, shop }, callers);
    const streams = haul(shop);
    const random = randomFrom(5);
    for (const _ of numbers(1, cuts)) {
      await calls.answers(random.below(60));
      // So that one of the two racks has more on its way than the other knows of.
      if (random.below(3) > 0) proxy.hold(random.pick(["switches", "uplinks"]));
      await Bun.sleep(random.below(20));
      proxy.cut();
      proxy.release();
    }
    const hauled = await streams.end();
    expect(hauled.wrong).toEqual([]);
    const { failed, wrong, missing, unheard } = await calls.end();
    expect({ wrong, missing, unheard }).toEqual({ wrong: [], missing: [], unheard: 0 });
    expect((await stateOf(shop.running)).eventsSince).toBe(eventsSince);
    const broke = `RACK_LINK_DOWN: the connection to ${proxy.url} broke: `;
    expect(Object.keys(failed).filter((text) => !text.startsWith(broke))).toEqual([]);
    const lost = Object.values(failed).reduce((sum, count) => sum + count, 0);
    expect(lost).toBeLessThanOrEqual(callers * cuts);
    // Whatever was on a broken connection has ended on both sides of it.
    await streamsEnd(shop);
    await streamsEnd(warehouse);
  });

  // @doc docs/guides/connected-racks.md#keeping-a-copy
  // @decision .agents/decisions/270102_043229-events-kept-by-a-switch.md#decision
  test("costs a device above that takes its time none of the events that the switch kept, nor of those that come next", async () => {
    const warehouse = await racks.warehouse();
    await using proxy = await proxyTo(warehouse.url);
    const shop = await racks.shop(proxy.url, {}, {}, { work: 0.1 });
    const { eventsSince } = await connected(shop.running);
    off(proxy);
    using witness = await joinAsUplink(warehouse.url);
    for (const _ of numbers(1, 12)) {
      const last = await own(warehouse, "move", { count: 1_000 });
      // The next ones wait until the switch has these, since it can fall behind as well.
      let n: unknown;
      while (n !== last) ({ n } = await witness.next("event"));
    }
    on(proxy);
    // The front has half a second of work once it has them, and the next ones come meanwhile.
    await until(async () => (await heardBy(shop)).length > 0);
    await own(warehouse, "move", { count: 4_000 });
    await until(async () => (await heardBy(shop)).at(-1) === 16_000);
    expect(await heardBy(shop)).toEqual(numbers(7_001, 16_000));
    expect((await stateOf(shop.running)).eventsSince).toBeGreaterThan(eventsSince as number);
  });

  test("as the switch leaves it costs the calls that it had taken, and the others go on the next one", async () => {
    const warehouse = await racks.warehouse({}, LONG);
    await using proxy = await proxyTo(warehouse.url);
    const shop = await racks.shop(proxy.url, { wait: 60_000 }, LONG);
    const { eventsSince } = await connected(shop.running);
    const taken = codeOf(stock(shop, "hold", "taken", PATIENT));
    await until(async () => (await endsOf(warehouse, "stock")).taken === "held");
    // The switch hears of these only once it has left.
    proxy.hold("uplinks");
    const others = numbers(1, 5).map(() => stock(shop, "move", { count: 1 }, PATIENT));
    await stateOf(shop.running);
    const swap = warehouse.running.swap("to-shops", `${DEVICES}/to-shops.ts`);
    await until(async () => !(await stateOf(shop.running)).connected);
    proxy.cut();
    proxy.release();
    expect(await taken).toBe("RACK_LINK_DOWN");
    await swap;
    expect(await Promise.all(others)).toEqual(numbers(1, 5));
    await until(async () => (await heardBy(shop)).length === 5);
    expect(await heardBy(shop)).toEqual(numbers(1, 5));
    expect(await own(warehouse, "move", { count: 0 })).toBe(5);
    expect(await endsOf(warehouse, "stock")).toEqual({ taken: "RACK_CANCELLED" });
    expect((await stateOf(shop.running)).eventsSince).toBe(eventsSince);
  });

  test("takes only its own calls along, beside another one that the switch has left", async () => {
    await using sw = listenAsSwitch();
    const shop = await racks.shop(sw.url);
    /** The next connection, with the event `n` as the next one. */
    const next = async (n: number) => {
      const peer = await sw.next();
      await admit(peer, { next: n });
      await connected(shop.running);
      return peer;
    };
    const first = await next(1);
    const calls = [1, 2, 3].map((n) => stock(shop, "echo", n, PATIENT));
    for (const _ of calls) await first.next("call");
    first.send({ t: "leaving", taken: 2 });

    // The third call goes with the second connection. The first one still has its two.
    const second = await next(1);
    expect(await second.next("call")).toMatchObject({ id: 4, input: 3 });
    second.socket.close(1001, "it is off for a while");
    expect(await codeOf(calls[2] as Promise<unknown>)).toBe("RACK_LINK_DOWN");
    first.send({ t: "result", id: 1, ok: true, value: "one" });
    expect(await calls[0]).toBe("one");

    // Now the first one breaks, and no call of the third one hears of that.
    const third = await next(1);
    const { since } = await stateOf(shop.running);
    const last = stock(shop, "echo", 4, PATIENT);
    const { id } = await third.next("call");
    first.socket.close(1001, "it is off for good");
    expect(await codeOf(calls[1] as Promise<unknown>)).toBe("RACK_LINK_DOWN");
    third.send({ t: "result", id, ok: true, value: "four" });
    expect(await last).toBe("four");
    expect((await stateOf(shop.running)).since).toBe(since);
  });

  test("leaves a call that is given up by then with no other one", async () => {
    await using sw = listenAsSwitch();
    const shop = await racks.shop(sw.url);
    const first = await sw.next();
    await admit(first);
    await connected(shop.running);
    const abort = new AbortController();
    const givenUp = codeOf(stock(shop, "echo", 1, { ...PATIENT, signal: abort.signal }));
    const other = stock(shop, "echo", 2, PATIENT);
    for (const _ of [1, 2]) await first.next("call");
    first.send({ t: "leaving", taken: 0 });
    const second = await sw.next();
    abort.abort();
    expect(await givenUp).toBe("RACK_CANCELLED");
    await admit(second);
    const { id, input } = await second.next("call");
    expect(input).toBe(2);
    second.send({ t: "result", id, ok: true, value: "two" });
    expect(await other).toBe("two");
    // Nothing of the other call has come to either of them. On a slow machine, a connection that has
    // been silent for 5 s says that it is alive.
    const kinds = [first, second].map(({ came }) =>
      came.map(({ t }) => t).filter((t) => t !== "alive"),
    );
    expect(kinds).toEqual([
      ["hello", "proof", "open", "call", "call"],
      ["hello", "proof", "open", "call"],
    ]);
  });
});

test("a connection that stalls is given up at both ends, and the next one misses nothing", async () => {
  process.env.RACKU_TEST_RACKS_ALIVE_MS = "500";
  const silence = "nothing came from the other rack for 1500 ms";
  const warehouse = await racks.warehouse();
  await using proxy = await proxyTo(warehouse.url);
  const shop = await racks.shop(proxy.url);
  const { eventsSince } = await connected(shop.running);
  const held = errorOf(stock(shop, "hold", "held", PATIENT));
  const input = upload();
  const uploaded = codeOf(consume(shop, { bytes: input.bytes }, PATIENT));
  await input.write(100_000);
  const { bytes } = await produce(shop, { size: MiB, chunk: 1_000, stall: true }, PATIENT);
  const product = read(bytes);
  await until(async () => (await endsOf(warehouse, "stock")).held !== undefined);

  proxy.stall();
  proxy.mend();
  await own(warehouse, "move", { count: 3 });
  const { code, message } = await held;
  expect(code).toBe("RACK_LINK_DOWN");
  // On a machine that stood still, either end may have noticed first.
  expect(message).toStartWith(`the connection to ${proxy.url} broke: `);
  expect(message).toEndWith(silence);
  expect([await uploaded, (await product).code]).toEqual(["RACK_LINK_DOWN", "RACK_LINK_DOWN"]);
  await until(async () => (await heardBy(shop)).length === 3);
  expect(await heardBy(shop)).toEqual([1, 2, 3]);
  expect((await stateOf(shop.running)).eventsSince).toBe(eventsSince);
  await until(async () => (await endsOf(warehouse, "stock")).held === "RACK_CANCELLED");
  await streamsEnd(warehouse);
  for (const [{ rec }, device] of [
    [shop, "warehouse"],
    [warehouse, "to-shops"],
  ] as const) {
    await until(() => said(rec, device, "warn").some((text) => text.endsWith(silence)));
  }
});

/** The bytes of an answer of which no system takes two, and of which the third has no room. */
const LARGE = 60_000_000;

// Windows takes a send of any size while less than the socket's send buffer is under way, by
// Microsoft's documentation, so that nothing of these sizes waits in a rack there.
const waits = describe.skipIf(process.platform === "win32");

waits("a connection that takes nothing for a while", () => {
  test("brings each event before the answer of its call, behind other large answers too", async () => {
    const warehouse = await loaded.warehouse();
    await using proxy = await proxyTo(warehouse.url);
    const shop = await loaded.shop(proxy.url);
    await connected(shop.running);
    proxy.hold();
    const orders = numbers(1, 80).map((n) => {
      // More together than the systems of both ends take.
      const order = { id: `order ${n}`, size: n % 5 === 0 ? 4_000_000 : 0 };
      return shop.running.call("clerk.clerk", "place", order, PATIENT);
    });
    // Those of the clerk, without the warehouse's own.
    const placed = async () => {
      const all = await warehouse.running.call("orders.orders", "all", undefined, PATIENT);
      return (all as { id: string }[]).filter(({ id }) => id !== "").length;
    };
    await until(async () => (await placed()) === orders.length);
    for (const _ of numbers(1, 4)) await proxy.pass(10_000_000);
    proxy.release();
    const answers = (await Promise.all(orders)) as { heard: boolean }[];
    expect(answers.filter(({ heard }) => !heard)).toEqual([]);
  });

  test("brings a stream whole whose source gives more once answers have used up the room", async () => {
    const warehouse = await racks.warehouse();
    await using proxy = await proxyTo(warehouse.url);
    using slow = await joinAsUplink(proxy.url);
    using other = await joinAsUplink(warehouse.url);
    // Its answer is the stream of its input, so that the test is the source.
    slow.send({ ...call(1, "echo", null), port: "streams", s: [null, 1] });
    const [, s] = (await slow.next("result")).s as [null, number];
    slow.send({ t: "stream", k: "credit", s, bytes: MiB });
    // Each is half of the one before, and goes if there is room for it. So the last one leaves less
    // room than it has taken, or would have.
    const keys = numbers(0, 11).map((n) => "x".repeat((32 * MiB) / 2 ** n));
    for (const [n, key] of keys.entries()) slow.send(call(n + 2, "hold", key));
    const held = async () => {
      const { devices } = await warehouse.running.metrics();
      return devices[0]?.provides.stock?.hold as ServedRpcMetrics;
    };
    await until(async () => (await held()).calls === keys.length);
    proxy.hold();
    for (const id of [20, 21]) slow.send(call(id, "text", LARGE));
    for (const key of keys) await own(warehouse, "release", key);
    // It gets its answer behind theirs.
    other.send(call(1, "next", 1));
    await other.next("result");
    const full = / has no room behind the /;
    // The log goes another way than the answer.
    const warned = await until(() => {
      const all = said(warehouse.rec, "to-shops", "warn");
      return all.length > 0 && all;
    });
    expect(warned).toEqual([expect.stringMatching(full)]);

    const fills = numbers(1, 4);
    for (const fill of fills) {
      slow.send({ t: "stream", k: "chunk", s: 1, data: new Uint8Array(64 * 1024).fill(fill) });
    }
    slow.send({ t: "stream", k: "end", s: 1 });
    await streamsEnd(warehouse);
    proxy.release();
    await until(() => slow.came.some(({ k }) => k === "end"));
    const pieces = slow.came.filter(({ k }) => k === "chunk").map(({ data }) => data as Uint8Array);
    const given = fills.map((fill) => Buffer.alloc(64 * 1024, fill));
    expect(Buffer.concat(pieces).equals(Buffer.concat(given))).toBe(true);
  });

  test("gives each of many streams its turn once it goes on", async () => {
    const warehouse = await racks.warehouse();
    await using proxy = await proxyTo(warehouse.url);
    using slow = await joinAsUplink(proxy.url);
    const all = numbers(1, 40);
    const pieces = 20;
    const source = { size: pieces * 50_000, chunk: 50_000 };
    for (const id of all) slow.send({ ...call(id, "produce", source), port: "streams" });
    const ids: unknown[] = [];
    for (const _ of all) ids.push(((await slow.next("result")).s as unknown[])[1]);
    proxy.hold();
    slow.send(call(41, "text", LARGE));
    slow.send(call(42, "hold", "behind it"));
    await until(async () => (await endsOf(warehouse, "stock"))["behind it"] === "held");
    for (const s of ids) slow.send({ t: "stream", k: "credit", s, bytes: MiB });
    proxy.release();
    await until(() => slow.came.filter(({ k }) => k === "end").length === all.length);
    const counts = new Map(ids.map((s) => [s, 0]));
    /** By how many pieces a stream was ahead of another one that had more to come. */
    let ahead = 0;
    for (const { k, s } of slow.came) {
      if (k !== "chunk") continue;
      counts.set(s, (counts.get(s) ?? 0) + 1);
      ahead = Math.max(ahead, Math.max(...counts.values()) - Math.min(...counts.values()));
    }
    expect([...counts.values()]).toEqual(Array(all.length).fill(pieces));
    expect(ahead).toBeLessThan(pieces / 2);
  });
});

waits("an uplink that asks, and reads nothing", () => {
  test("is cut off once 256 MiB wait for it, and another one goes on meanwhile", async () => {
    const warehouse = await racks.warehouse();
    await using proxy = await proxyTo(warehouse.url);
    using silent = await joinAsUplink(proxy.url);
    const shop = await racks.shop(warehouse.url);
    await connected(shop.running);
    proxy.hold();
    silent.send(call(1, "text", LARGE));
    // All that comes after this event waits behind it, and counts as well.
    silent.send(call(2, "move", { count: 1 }));
    silent.send(call(3, "text", LARGE));
    // Beyond 128 MiB, only what is small goes, such as the two refusals of each of these calls: that
    // of the call, and that of the stream of its input.
    const member = "€".repeat(200);
    let id = 3;
    const cutOff = () => said(warehouse.rec, "to-shops", "warn").length > 0;
    await until(async () => {
      for (const _ of numbers(1, 2_000)) {
        id++;
        silent.send({ ...call(id, member, null), s: [null, id] });
      }
      expect(await stock(shop, "next", 1, PATIENT)).toBe(2);
      // By then 270 MB of refusals would wait beside the two answers, half of them behind the event.
      expect(id).toBeLessThan(200_000);
      return cutOff();
    });
    const reason = `the connection has more than ${256 * MiB} bytes unsent`;
    expect(
      said(warehouse.rec, "to-shops", "warn").map((text) => text.slice(-reason.length)),
    ).toEqual([reason]);
    // It gets the reason behind all that, once it reads on.
    proxy.release();
    expect(await silent.closed).toEqual({ code: 1013, reason });
    expect(await stock(shop, "next", 1)).toBe(2);
  });
});

describe("a rack in between", () => {
  /** What the rack in between says of its own connection, as the rack behind it hears that. */
  const beyond = ({ running }: TestRack) =>
    running.call("shop.beyond", "state", undefined) as Promise<UplinkState>;
  /** Calls the stock from the rack behind it. */
  const ask = (stall: TestRack, member: string, input: unknown) =>
    stock(stall, member, input, PATIENT, "shop");

  test("that loses the one before it fails what was under way there, and nothing that comes later", async () => {
    const warehouse = await racks.warehouse();
    await using proxy = await proxyTo(warehouse.url);
    const between = await racks.between(proxy.url);
    await connected(between.running);
    const stall = await racks.stall(between.url);
    const own1 = await connected(stall.running, "shop");
    const { eventsSince } = await beyond(stall);
    const underWay = errorOf(ask(stall, "hold", "under way"));
    await until(async () => (await endsOf(warehouse, "stock"))["under way"] === "held");

    off(proxy);
    const { code, message } = await underWay;
    expect(code).toBe("RACK_LINK_DOWN");
    expect(message).toStartWith(`the connection to ${proxy.url} broke: `);
    expect((await beyond(stall)).connected).toBe(false);
    const waiting = ask(stall, "next", 1);
    await own(warehouse, "move", { count: 3 });
    on(proxy);
    expect(await waiting).toBe(2);
    await until(async () => (await heardBy(stall)).length === 3);
    expect(await heardBy(stall)).toEqual([1, 2, 3]);
    expect((await beyond(stall)).eventsSince).toBe(eventsSince);

    // That a switch beyond it started anew is for the racks behind it to hear as well.
    await warehouse.running.restart("to-shops");
    await until(async () => (await beyond(stall)).eventsSince !== eventsSince);
    expect(await stateOf(stall.running, "shop")).toEqual(own1);
  });

  test("whose connection to the one behind it breaks keeps its own, and the events", async () => {
    const warehouse = await racks.warehouse();
    const between = await racks.between(warehouse.url);
    const before = await connected(between.running);
    await using proxy = await proxyTo(between.url);
    const stall = await racks.stall(proxy.url);
    const { eventsSince } = await connected(stall.running, "shop");
    const underWay = errorOf(ask(stall, "hold", "under way"));
    await until(async () => (await endsOf(warehouse, "stock"))["under way"] === "held");

    off(proxy);
    const { code, message } = await underWay;
    expect(code).toBe("RACK_LINK_DOWN");
    expect(message).toStartWith(`the connection to ${proxy.url} broke: `);
    const waiting = ask(stall, "next", 1);
    await own(warehouse, "move", { count: 3 });
    await until(async () => (await endsOf(warehouse, "stock"))["under way"] === "RACK_CANCELLED");
    on(proxy);
    expect(await waiting).toBe(2);
    await until(async () => (await heardBy(stall)).length === 3);
    expect(await heardBy(stall)).toEqual([1, 2, 3]);
    expect((await stateOf(stall.running, "shop")).eventsSince).toBe(eventsSince);
    expect(await stateOf(between.running)).toEqual(before);
  });

  test("passes all on while either device of it is replaced", async () => {
    const warehouse = await racks.warehouse({}, LONG);
    const between = await racks.between(warehouse.url, { wait: 60_000 }, LONG);
    await connected(between.running);
    const stall = await racks.stall(between.url, { wait: 60_000 }, LONG);
    await connected(stall.running, "shop");
    const since = async () => [
      (await beyond(stall)).eventsSince,
      (await stateOf(stall.running, "shop")).eventsSince,
    ];
    const before = await since();
    let more = true;
    let answered = 0;
    const callers = numbers(1, 8).map(async () => {
      while (more) {
        await ask(stall, "move", { count: 1 });
        answered++;
      }
    });
    const goOn = async () => {
      const enough = answered + 50;
      await until(() => answered >= enough);
    };
    await goOn();
    for (const device of ["warehouse", "to-stalls"]) {
      await between.running.swap(device, `${DEVICES}/${device}.ts`);
      await goOn();
    }
    more = false;
    await Promise.all(callers);
    await until(async () => (await heardBy(stall)).length >= answered);
    expect(await heardBy(stall)).toEqual(numbers(1, answered));
    expect(await since()).toEqual(before);
  });
});

describe("either end of a connection", () => {
  test("takes the number of a stream again once that one has ended", async () => {
    const warehouse = await racks.warehouse();
    using uplink = await joinAsUplink(warehouse.url);
    for (const id of [1, 2]) {
      uplink.send({ ...call(id, "consume", {}), port: "streams", s: ["bytes", 1] });
      uplink.send({ t: "stream", k: "chunk", s: 1, data: new Uint8Array(1_000 * id) });
      uplink.send({ t: "stream", k: "end", s: 1 });
      expect((await uplink.next("result")).value).toMatchObject({ total: 1_000 * id, error: null });
    }

    await using sw = listenAsSwitch();
    const shop = await racks.shop(sw.url);
    const peer = await sw.next();
    await admit(peer);
    await connected(shop.running);
    for (const size of [1_000, 2_000]) {
      const answer = produce(shop, { size, chunk: size }, PATIENT);
      const { id } = await peer.next("call");
      peer.send({ t: "result", id, ok: true, value: { size, bytes: null }, s: ["bytes", 1] });
      peer.send({ t: "stream", k: "chunk", s: 1, data: new Uint8Array(size) });
      peer.send({ t: "stream", k: "end", s: 1 });
      expect(await read((await answer).bytes)).toEqual({ total: size });
    }
  });

  test("gives a stream up for which the value beside it has no place", async () => {
    const warehouse = await racks.warehouse();
    using uplink = await joinAsUplink(warehouse.url);
    uplink.send({ ...call(1, "next", 1), s: ["bytes", 1] });
    expect(await uplink.next("result")).toMatchObject({ id: 1, ok: true, value: 2 });
    const end = await until(() => uplink.came.find(({ k }) => k === "cancel"));
    expect(end).toMatchObject({ s: 1, error: { code: "RACK_CANCELLED" } });
  });
});

test("each gap in the events changes eventsSince, however fast they come", async () => {
  await using sw = listenAsSwitch();
  const shop = await racks.shop(sw.url);
  const peer = await sw.next();
  await admit(peer);
  await connected(shop.running);
  const gaps = 50;
  for (const _ of numbers(1, gaps)) peer.send({ t: "missed", count: 1 });
  const states = await until(async () => {
    const all = await statesOf(shop);
    return all.length > gaps && all;
  });
  expect(new Set(states.map(({ eventsSince }) => eventsSince)).size).toBe(gaps + 1);
});

test("a switch whose certificate changes has room for its 64 uplinks beside the connections that it leaves", async () => {
  process.env.RACKU_TEST_RACKS_CERTS_MS = "100";
  // The uplinks that the test plays check no certificate.
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  const dir = await mkdtemp(join(tmpdir(), "racku-test-"));
  const uplinks: RawPeer[] = [];
  try {
    const put = async (name: string) => {
      for (const kind of ["crt", "key"]) {
        await copyFile(join(FIXTURES, "certs", `${name}.${kind}`), join(dir, `pair.${kind}`));
      }
    };
    await put("one");
    const tls = { cert: join(dir, "pair.crt"), key: join(dir, "pair.key") };
    const warehouse = await racks.warehouse({ tls }, LONG);
    const join64 = async () => {
      const joined = await Promise.all(numbers(1, 64).map(() => joinAsUplink(warehouse.url)));
      uplinks.push(...joined);
      return joined;
    };
    const before = await join64();
    for (const [n, peer] of before.entries()) peer.send(call(1, "hold", `call ${n}`));
    await until(async () => {
      const ends = Object.values(await endsOf(warehouse, "stock"));
      return ends.length === 64 && ends.every((end) => end === "held");
    });
    await put("two");
    for (const peer of before)
      expect(await peer.next("leaving")).toEqual({ t: "leaving", taken: 1 });
    // Each of these has the ports that the switch offers.
    await join64();
    const next = await connectTo(warehouse.url);
    uplinks.push(next);
    await next.greet();
    expect(await next.closed).toEqual({ code: 1013, reason: "it has 64 uplinks already" });
    for (const [n, peer] of before.entries()) {
      await own(warehouse, "release", `call ${n}`);
      expect(await peer.next("result")).toMatchObject({ ok: true, value: `call ${n}` });
    }
  } finally {
    for (const peer of uplinks) peer[Symbol.dispose]();
    await removeDir(dir);
  }
});
