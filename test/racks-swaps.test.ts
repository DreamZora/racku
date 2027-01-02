/**
 * Tests for connected racks whose devices are replaced, restarted, and stopped while calls, events,
 * and streams go on, and for what each side knows of the other after that.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#calls
 * @decision .agents/decisions/261226_183908-connected-racks.md#events
 * @decision .agents/decisions/261226_183908-connected-racks.md#swaps-resets-and-stops
 * @decision .agents/decisions/261226_183908-connected-racks.md#a-state-that-another-instance-went-on-from
 * @decision .agents/decisions/261226_183908-connected-racks.md#what-an-operator-sees
 * @decision .agents/decisions/261226_183908-connected-racks.md#tests
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { rack, slot } from "racku";
import { codeOf, errorOf, FIXTURES, type TestRack, useRacks } from "./fixtures/app.ts";
import { read, upload } from "./fixtures/racks/bytes.ts";
import { rowOf } from "./fixtures/racks/guide.ts";
import { LOAD, LONG, load, useLoadedRacks } from "./fixtures/racks/load.ts";
import { connectTo, joinAsUplink, listenAsSwitch, TOKEN } from "./fixtures/racks/peer.ts";
import { type PriceRacks, usePriceRacks } from "./fixtures/racks/prices.ts";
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
  reportOf,
  type SwitchRack,
  said,
  stateOf,
  stock,
  until,
  useConnectedRacks,
} from "./fixtures/racks/racks.ts";

// Each test starts two racks or three, in up to eight processes.
setDefaultTimeout(60_000);

const racks = useConnectedRacks();
const loaded = useLoadedRacks();
const priceRacks = usePriceRacks();
const startRack = useRacks();
afterEach(() => {
  delete process.env.RACKU_TEST_RACKS_CLOSE_MS;
});

const MiB = 1024 * 1024;

/** A warehouse, and a shop that is connected to it, in which nothing fails for want of time. */
async function patient(): Promise<{ warehouse: SwitchRack; shop: TestRack }> {
  const warehouse = await racks.warehouse({}, LONG);
  const shop = await racks.shop(warehouse.url, { wait: 60_000 }, LONG);
  await connected(shop.running);
  return { warehouse, shop };
}

/** Calls the stock beside its switch. */
const own = (warehouse: TestRack, member: string, input?: unknown) =>
  stock(warehouse, member, input, PATIENT, "stock");

interface Pair {
  warehouse: TestRack;
  shop: TestRack;
}

const replace = ({ running }: TestRack, device: string) =>
  running.swap(device, `${LOAD}/${device}.ts`);

describe("racks under load", () => {
  const swaps: [string, (pair: Pair) => Promise<unknown>][] = [
    ["the switch is replaced", ({ warehouse }) => replace(warehouse, "to-shops")],
    ["the uplink is replaced", ({ shop }) => replace(shop, "warehouse")],
    [
      "both are replaced at once",
      ({ warehouse, shop }) =>
        Promise.all([replace(warehouse, "to-shops"), replace(shop, "warehouse")]),
    ],
    ["the provider is replaced", ({ warehouse }) => replace(warehouse, "orders")],
    ["a device above the uplink is replaced", ({ shop }) => replace(shop, "clerk")],
    [
      "the switch is replaced three times in a row",
      async ({ warehouse }) => {
        for (const _ of numbers(1, 3)) await replace(warehouse, "to-shops");
      },
    ],
  ];
  test.each(swaps)("lose nothing while %s", async (_, change) => {
    const { warehouse, shop } = await loaded.both();
    const { eventsSince } = await stateOf(shop.running);
    const calls = await load({ warehouse, shop });
    await calls.answers(100);
    await change({ warehouse, shop });
    await calls.answers(100);
    const { failed, wrong, missing } = await calls.end();
    expect({ failed, wrong, missing }).toEqual({ failed: {}, wrong: [], missing: [] });
    expect((await stateOf(shop.running)).eventsSince).toBe(eventsSince);
  });

  const restarts: [string, (pair: Pair) => Promise<unknown>][] = [
    ["the switch", ({ warehouse }) => warehouse.running.restart("to-shops")],
    ["the uplink", ({ shop }) => shop.running.restart("warehouse")],
  ];
  test.each(restarts)(
    "lose no call as %s is restarted, and no event without a word",
    async (_, restart) => {
      const { warehouse, shop } = await loaded.both();
      const { eventsSince } = await stateOf(shop.running);
      const calls = await load({ warehouse, shop });
      await calls.answers(100);
      await restart({ warehouse, shop });
      await calls.answers(100);
      // That an event is missing, though `eventsSince` has it otherwise, would be among what's wrong.
      const { failed, wrong } = await calls.end();
      expect({ failed, wrong }).toEqual({ failed: {}, wrong: [] });
      expect((await stateOf(shop.running)).eventsSince).not.toBe(eventsSince);
    },
  );
});

/** What the tags of a shop have shown. */
const shownBy = ({ running }: TestRack) =>
  running.call("tags.tags", "shown", undefined) as Promise<unknown[]>;

/** Sets a price, by way of the uplink or beside the provider. */
const setPrice = (
  { running }: TestRack,
  cents: number,
  device: "prices" | "warehouse" = "prices",
) => running.call(`${device}.prices`, "set", cents);

describe("a port that the switch stops offering, and offers again", () => {
  test("fails its calls meanwhile, and its events are lost, but none of the others", async () => {
    const app = await priceRacks();
    const warehouse = await app.warehouse();
    const shop = await app.shop(warehouse.url);
    const kiosk = await app.kiosk(warehouse.url);
    const { eventsSince } = await connected(shop.running);
    const without = await connected(kiosk.running, "kiosk");
    const offers = async (version: 0 | 1) => {
      await app.edit({ "to-shops": version });
      await warehouse.running.reload();
      await until(async () => {
        const { connected: there, refused } = await stateOf(shop.running);
        return there && Object.hasOwn(refused, "prices") === (version === 0);
      });
      await connected(kiosk.running, "kiosk");
      await stock(warehouse, "move", { count: 2 }, undefined, "stock");
    };
    await setPrice(shop, 1, "warehouse");

    await offers(0);
    const message = "prices.set: the switch offers no port prices";
    const refusal = { code: "RACK_NO_ROUTE", message };
    expect(await errorOf(setPrice(shop, 2, "warehouse"))).toMatchObject(refusal);
    await setPrice(warehouse, 3);
    // The next instance of the uplink refuses it as well.
    await shop.running.swap("warehouse", "./devices/warehouse.ts");
    await until(async () => (await stateOf(shop.running)).connected);
    expect(await errorOf(setPrice(shop, 4, "warehouse"))).toMatchObject(refusal);

    await offers(1);
    await setPrice(shop, 5, "warehouse");
    await until(async () => (await shownBy(shop)).length === 2);
    expect(await shownBy(shop)).toEqual([1, 5]);
    expect((await stateOf(shop.running)).eventsSince).not.toBe(eventsSince);

    // Those which never used the port have lost nothing by that, and hear nothing of it.
    for (const rack of [shop, kiosk]) {
      await until(async () => (await heardBy(rack)).length === 4);
      expect(await heardBy(rack)).toEqual(numbers(1, 4));
    }
    expect((await stateOf(kiosk.running, "kiosk")).eventsSince).toBe(without.eventsSince);
    expect(said(kiosk.rec, "kiosk", "warn")).toEqual([]);
    expect(said(warehouse.rec, "to-shops", "warn")).toEqual([]);
  });

  test("has lost events for an uplink that was away all the while, too", async () => {
    const app = await priceRacks();
    const warehouse = await app.warehouse();
    await using proxy = await proxyTo(warehouse.url);
    const shop = await app.shop(proxy.url);
    const { eventsSince } = await connected(shop.running);
    await setPrice(warehouse, 1);
    await until(async () => (await shownBy(shop)).length === 1);

    off(proxy);
    await setPrice(warehouse, 2);
    await setPrice(warehouse, 3);
    await app.edit({ "to-shops": 0 });
    await warehouse.running.reload();
    await setPrice(warehouse, 4);
    await app.edit({ "to-shops": 1 });
    await warehouse.running.reload();
    await setPrice(warehouse, 5);
    on(proxy);

    await until(async () => (await shownBy(shop)).length === 2);
    expect(await shownBy(shop)).toEqual([1, 5]);
    expect((await stateOf(shop.running)).eventsSince).not.toBe(eventsSince);
    // Two that the switch had, and one for those that it didn't count.
    const gaps = said(shop.rec, "warehouse", "warn").filter((text) => text.startsWith("missed"));
    expect(gaps).toEqual([`missed 3 events of ${proxy.url}, which its switch no longer has`]);
  });

  test("has lost events for an uplink that was replaced in between, and never saw it away", async () => {
    const app = await priceRacks();
    const warehouse = await app.warehouse();
    await using proxy = await proxyTo(warehouse.url);
    const shop = await app.shop(proxy.url);
    const { eventsSince } = await connected(shop.running);
    await setPrice(warehouse, 1);
    await until(async () => (await shownBy(shop)).length === 1);

    await app.edit({ "to-shops": 0 });
    await warehouse.running.reload();
    await until(async () => Object.hasOwn((await stateOf(shop.running)).refused, "prices"));
    await setPrice(warehouse, 2);
    off(proxy);
    await shop.running.swap("warehouse", "./devices/warehouse.ts");
    expect(Object.keys((await stateOf(shop.running)).refused)).toEqual(["prices"]);
    await app.edit({ "to-shops": 1 });
    await warehouse.running.reload();
    on(proxy);
    await connected(shop.running);
    await setPrice(warehouse, 3);

    await until(async () => (await shownBy(shop)).length === 2);
    expect(await shownBy(shop)).toEqual([1, 3]);
    expect((await stateOf(shop.running)).eventsSince).not.toBe(eventsSince);
  });

  test("brings no event of the contract that it had before", async () => {
    const app = await priceRacks();
    await app.edit({ warehouse: 2 });
    const warehouse = await app.warehouse();
    await using proxy = await proxyTo(warehouse.url);
    await app.edit({ tags: 2 });
    const shop = await app.shop(proxy.url);
    const { refused, eventsSince } = await connected(shop.running);
    expect(refused).toEqual({
      prices: "the switch offers test.prices/v1 as prices, not test.prices/v2",
    });

    off(proxy);
    await setPrice(warehouse, 1);
    await app.edit({ prices: 2, "to-shops": 2 });
    await warehouse.running.reload();
    await setPrice(warehouse, 2);
    on(proxy);

    await until(async () => (await shownBy(shop)).some((price) => typeof price === "object"));
    expect(await shownBy(shop)).toEqual([{ cents: 2 }]);
    expect((await stateOf(shop.running)).eventsSince).not.toBe(eventsSince);
  });

  test("is no matter for an uplink that gives it up itself", async () => {
    const app = await priceRacks();
    await app.edit({ kiosk: 2 });
    const warehouse = await app.warehouse();
    const kiosk = await app.kiosk(warehouse.url);
    const { refused, eventsSince } = await connected(kiosk.running, "kiosk");
    expect(Object.keys(refused)).toEqual(["prices"]);
    await app.edit({ kiosk: 0 });
    await kiosk.running.reload();
    const state = await connected(kiosk.running, "kiosk");
    expect([state.refused, state.eventsSince]).toEqual([{}, eventsSince]);
  });
});

test("an uplink that gave a port up, and provides it again, has lost its events in between", async () => {
  const app = await priceRacks();
  await app.edit({ kiosk: 1 });
  const warehouse = await app.warehouse();
  const kiosk = await app.kiosk(warehouse.url);
  const { eventsSince } = await connected(kiosk.running, "kiosk");
  const provide = async (version: 0 | 1) => {
    await app.edit({ kiosk: version });
    await kiosk.running.reload();
    return connected(kiosk.running, "kiosk");
  };
  expect((await provide(0)).eventsSince).toBe(eventsSince);
  await setPrice(warehouse, 1);
  const again = await provide(1);
  expect(again.refused).toEqual({});
  expect(again.eventsSince).not.toBe(eventsSince);
});

describe("a switch that is replaced", () => {
  test("answers the calls that it took, and leaves the others to the next one, which runs each once", async () => {
    const warehouse = await racks.warehouse({}, LONG);
    await using proxy = await proxyTo(warehouse.url);
    const shop = await racks.shop(proxy.url, { wait: 60_000 }, LONG);
    const { eventsSince } = await connected(shop.running);
    const abort = new AbortController();
    const givenUp = codeOf(stock(shop, "hold", "given up", { ...PATIENT, signal: abort.signal }));
    const taken = ["first", "last"].map((key) => stock(shop, "hold", key, PATIENT));
    await until(async () => (await endsOf(warehouse, "stock")).last === "held");

    // The switch hears of these, and that the first call is given up, only once it has left.
    proxy.hold("uplinks");
    const onTheirWay = numbers(1, 5).map(() => stock(shop, "move", { count: 1 }, PATIENT));
    abort.abort();
    await givenUp;
    // The uplink has sent all of that before it answers this.
    await stateOf(shop.running);
    const swap = warehouse.running.swap("to-shops", `${DEVICES}/to-shops.ts`);
    await until(async () => !(await stateOf(shop.running)).connected);
    proxy.release();
    await until(async () => (await endsOf(warehouse, "stock"))["given up"] === "RACK_CANCELLED");
    expect(await own(warehouse, "move", { count: 0 })).toBe(0);

    for (const key of ["first", "last"]) await own(warehouse, "release", key);
    expect(await Promise.all(taken)).toEqual(["first", "last"]);
    expect(await Promise.all(onTheirWay)).toEqual(numbers(1, 5));
    await swap;
    // Whatever went to the next switch before this has run by now.
    expect(await stock(shop, "echo", "after it")).toBe("after it");
    expect(await endsOf(warehouse, "stock")).toEqual({
      "given up": "RACK_CANCELLED",
      first: "released",
      last: "released",
    });
    expect(await own(warehouse, "move", { count: 0 })).toBe(5);
    await until(async () => (await heardBy(shop)).length === 5);
    expect(await heardBy(shop)).toEqual(numbers(1, 5));
    expect((await stateOf(shop.running)).eventsSince).toBe(eventsSince);
  });

  test("sends all that it still has on a slow connection, and the events that are left on the next", async () => {
    const warehouse = await racks.warehouse({}, LONG);
    await using proxy = await proxyTo(warehouse.url);
    const shop = await racks.shop(proxy.url, { wait: 60_000 }, LONG);
    const { eventsSince } = await connected(shop.running);
    proxy.hold();
    // More than the systems of both ends take, so that the events, and what comes after them, wait.
    const texts = numbers(1, 12).map(() => stock(shop, "text", 4_000_000, PATIENT));
    const moved = stock(shop, "move", { count: 2_000, size: 1_000 }, PATIENT);
    const product = produce(shop, { size: 5_000_000, chunk: 50_000 }, PATIENT);
    const last = stock(shop, "hold", "last", PATIENT);
    await until(async () => (await endsOf(warehouse, "stock")).last === "held");
    const swap = warehouse.running.swap("to-shops", `${DEVICES}/to-shops.ts`);
    await until(() => warehouse.running.status()[2]?.state === "swapping");
    await own(warehouse, "release", "last");
    for (const _ of numbers(1, 6)) await proxy.pass(6_000_000);
    proxy.release();

    const lengths = (await Promise.all(texts)).map((text) => (text as string).length);
    expect(lengths).toEqual(Array(12).fill(4_000_000));
    expect(await moved).toBe(2_000);
    expect(await read((await product).bytes)).toEqual({ total: 5_000_000 });
    expect(await last).toBe("last");
    await swap;
    await until(async () => (await heardBy(shop)).length === 2_000);
    expect(await heardBy(shop)).toEqual(numbers(1, 2_000));
    expect((await stateOf(shop.running)).eventsSince).toBe(eventsSince);
  });

  test("gives its uplink the time to close a connection only from the last answer on", async () => {
    process.env.RACKU_TEST_RACKS_CLOSE_MS = "100";
    const { warehouse, shop } = await patient();
    const held = stock(shop, "hold", "held", PATIENT);
    await until(async () => (await endsOf(warehouse, "stock")).held === "held");
    const swap = warehouse.running.swap("to-shops", `${DEVICES}/to-shops.ts`);
    await until(async () => !(await stateOf(shop.running)).connected);
    await Bun.sleep(500);
    await own(warehouse, "release", "held");
    expect(await held).toBe("held");
    await swap;
  });

  // Windows takes a send of any size, as racks-bounds.test.ts says, so that nothing waits there.
  test.skipIf(process.platform === "win32")(
    "gives it that time only once a slow connection has taken the last answer",
    async () => {
      process.env.RACKU_TEST_RACKS_CLOSE_MS = "1000";
      const warehouse = await racks.warehouse({}, LONG);
      await using proxy = await proxyTo(warehouse.url);
      const shop = await racks.shop(proxy.url, { wait: 60_000 }, LONG);
      await connected(shop.running);
      proxy.hold();
      const text = stock(shop, "text", 60_000_000, PATIENT);
      const last = stock(shop, "hold", "last", PATIENT);
      const answers = Promise.all([text, last]);
      await until(async () => (await endsOf(warehouse, "stock")).last === "held");
      const swap = warehouse.running.swap("to-shops", `${DEVICES}/to-shops.ts`);
      await until(() => warehouse.running.status()[2]?.state === "swapping");
      await own(warehouse, "release", "last");
      await Bun.sleep(1_500);
      proxy.release();
      const [first, second] = (await answers) as [string, string];
      expect([first.length, second]).toEqual([60_000_000, "last"]);
      await swap;
    },
  );

  test("sends no event on a connection that it has left, though the uplink asks for them then", async () => {
    const warehouse = await racks.warehouse({}, LONG);
    using peer = await connectTo(warehouse.url);
    await peer.greet();
    await own(warehouse, "move", { count: 1 });
    peer.send({ t: "call", id: 1, port: "stock", member: "hold", input: "held" });
    await until(async () => (await endsOf(warehouse, "stock")).held === "held");
    const swap = warehouse.running.swap("to-shops", `${DEVICES}/to-shops.ts`);
    await peer.next("leaving");
    peer.send({ t: "open", after: 0 });
    // Taken after that, it has the switch answer, and then have nothing left to say.
    peer.send({ t: "cancel", id: 1 });
    await peer.next("left");
    expect(peer.came.map(({ t }) => t).slice(-3)).toEqual(["leaving", "result", "left"]);
    peer.socket.close(1000, "it is done");
    await swap;
  });

  test("cuts off an uplink that doesn't close a connection, and one that hasn't proved itself", async () => {
    process.env.RACKU_TEST_RACKS_CLOSE_MS = "100";
    const warehouse = await racks.warehouse({}, LONG);
    using stranger = await connectTo(warehouse.url);
    stranger.sayHello();
    // The switch has had that before it takes this one's call.
    using silent = await joinAsUplink(warehouse.url);
    silent.send({ t: "call", id: 1, port: "stock", member: "next", input: 1 });
    await silent.next("result");
    await warehouse.running.swap("to-shops", `${DEVICES}/to-shops.ts`);
    expect(silent.came.slice(-2)).toEqual([{ t: "leaving", taken: 1 }, { t: "left" }]);
    const reason = "the other rack didn't close a connection that this one left";
    expect(await silent.closed).toEqual({ code: 1001, reason });
    expect(await stranger.closed).toEqual({ code: 1001, reason: "the switch leaves service" });
  });
});

describe("a call, and a stream, that take longer than drainTimeout after a swap began", () => {
  test.each([
    ["the switch", "to-shops"],
    ["the uplink", "warehouse"],
  ])("fail with RACK_LINK_DOWN beside that of %s, as in one rack", async (_, device) => {
    const options = { ...LONG, drainTimeout: 500 };
    const warehouse = await racks.warehouse({}, options);
    const shop = await racks.shop(warehouse.url, { wait: 60_000 }, options);
    await connected(shop.running);
    const late = codeOf(stock(shop, "hold", "late", PATIENT));
    const source = { size: 4 * MiB, chunk: 1_000, delay: 5 };
    const product = read((await produce(shop, source, PATIENT)).bytes);
    await until(async () => (await endsOf(warehouse, "stock")).late === "held");
    const began = performance.now();
    const { running } = device === "warehouse" ? shop : warehouse;
    await running.swap(device, `${DEVICES}/${device}.ts`);
    expect(performance.now() - began).toBeGreaterThan(490);

    expect(await late).toBe("RACK_LINK_DOWN");
    expect((await product).code).toBe("RACK_LINK_DOWN");
    // Those that they go to hear of it.
    await until(async () => (await endsOf(warehouse, "stock")).late !== "held");
    await until(async () => (await reportOf(warehouse)).cancelled.length > 0);
    expect(await stock(shop, "next", 1, PATIENT)).toBe(2);
  });
});

test("the swap of an uplink cuts the streams of answers once its calls have returned", async () => {
  const { warehouse, shop } = await patient();
  const source = { size: 4 * MiB, chunk: 1_000, delay: 5 };
  const product = read((await produce(shop, source, PATIENT)).bytes);
  const held = stock(shop, "hold", "held", PATIENT);
  await until(async () => (await endsOf(warehouse, "stock")).held === "held");
  const swap = shop.running.swap("warehouse", `${DEVICES}/warehouse.ts`);
  await until(() => shop.running.status()[0]?.state === "swapping");
  const { produced } = await reportOf(warehouse);
  await until(async () => (await reportOf(warehouse)).produced > produced + 20_000);
  await own(warehouse, "release", "held");
  expect(await held).toBe("held");
  await swap;
  const { total, code } = await product;
  expect(code).toBe("RACK_LINK_DOWN");
  expect(total).toBeGreaterThan(0);
  await until(async () => (await reportOf(warehouse)).cancelled.length > 0);
});

describe("a replacement that fails once the new instance has served", () => {
  /** How often an uplink has connected. */
  const connections = (shop: TestRack) =>
    said(shop.rec, "warehouse", "info").filter((text) => text.startsWith("connected to")).length;
  const hears = (shop: TestRack, count: number) =>
    until(async () => (await heardBy(shop)).length >= count);

  // Devices that share a contract are replaced together, and those below are in service by the time
  // that the last one fails. Alone, each of the two fails as it activates: a switch before it listens,
  // and an uplink once it has connected, though no device above has heard of it yet.
  test.each<[string, Parameters<PriceRacks["edit"]>]>([
    ["alone", [{ "to-shops": 1 }, "to-shops"]],
    ["with the others of a contract", [{ prices: 2, "to-shops": 2, tags: 2 }, "tags"]],
  ])("has the switch start anew, which was replaced %s", async (how, edit) => {
    const app = await priceRacks();
    const warehouse = await app.warehouse();
    await using proxy = await proxyTo(warehouse.url);
    const shop = await app.shop(proxy.url);
    const { eventsSince } = await connected(shop.running);
    await own(warehouse, "move", { count: 3 });
    await hears(shop, 3);

    await app.edit(...edit);
    const results = warehouse.running.reload();
    // The events of a switch that is gone wait for the one that comes into service.
    await until(() => warehouse.rec.logs.some(({ message }) => message === "to-shops powered off"));
    await own(warehouse, "move", { count: 3 });
    if (how !== "alone") await hears(shop, 6);
    off(proxy);
    await app.fail();
    expect((await results).some(({ error }) => error !== undefined)).toBe(true);
    // Had the switch gone on from the numbers of before, these would pass for some of those.
    await own(warehouse, "move", { count: 5 });
    on(proxy);

    await hears(shop, 11);
    expect(await heardBy(shop)).toEqual(numbers(1, 11));
    expect((await stateOf(shop.running)).eventsSince).not.toBe(eventsSince);
    expect(said(shop.rec, "warehouse", "warn")).toContain(
      `the switch at ${proxy.url} started anew: events in between may be missing`,
    );
  });

  // @doc docs/guides/connected-racks.md#watching-the-connection
  test.each<[string, Parameters<PriceRacks["edit"]>, number[]]>([
    ["alone", [{ warehouse: 1 }, "warehouse"], numbers(1, 3)],
    ["with the others of a contract", [{ warehouse: 2, tags: 2 }, "tags"], numbers(1, 6)],
  ])("has the uplink pass no event on again, which was replaced %s", async (_, edit, passed) => {
    const app = await priceRacks();
    const warehouse = await app.warehouse();
    await using proxy = await proxyTo(warehouse.url);
    const shop = await app.shop(proxy.url);
    const { eventsSince } = await connected(shop.running);
    await own(warehouse, "move", { count: 3 });
    await hears(shop, 3);

    await app.edit(...edit);
    const results = shop.running.reload();
    await until(() => connections(shop) === 2);
    await own(warehouse, "move", { count: 3 });
    await hears(shop, passed.length);
    off(proxy);
    await app.fail();
    expect((await results).some(({ error }) => error !== undefined)).toBe(true);
    await own(warehouse, "move", { count: 2 });
    on(proxy);

    // It goes on as at its first connection, and so without those that came meanwhile.
    await until(() => connections(shop) === 3);
    await own(warehouse, "move", { count: 3 });
    await hears(shop, passed.length + 3);
    expect(await heardBy(shop)).toEqual([...passed, 9, 10, 11]);
    expect((await stateOf(shop.running)).eventsSince).not.toBe(eventsSince);
    const warning = `events of ${proxy.url} may be missing, since another version went on with them`;
    expect(said(shop.rec, "warehouse", "warn")).toContain(warning);
    expect(rowOf("Level", warning).slice(1)).toEqual(["the uplink's", "warn"]);
  });
});

describe("the events that a switch keeps go to the next instance", () => {
  test.each([
    ["5,000 of them", Array(5).fill({ count: 1_010 }), 50, 5_000],
    ["16 MiB of them", [{ count: 17, size: MiB }], 2, 15],
    ["a larger one alone", [{ count: 3 }, { count: 1, size: 20 * MiB }], 3, 1],
  ])("in full: %s", async (_, moves, missed, kept) => {
    const warehouse = await racks.warehouse({}, LONG);
    const before = await joinAsUplink(warehouse.url);
    for (const move of moves) {
      const last = await own(warehouse, "move", move);
      let n: unknown;
      while (n !== last) ({ n } = await before.next("event"));
    }
    before.socket.close(1000, "it is done");
    await warehouse.running.swap("to-shops", `${DEVICES}/to-shops.ts`);

    using after = await connectTo(warehouse.url);
    await after.greet();
    const { epoch, next } = await after.next("ports");
    expect([epoch, next]).toEqual([
      before.came.find(({ t }) => t === "ports")?.epoch,
      missed + kept + 1,
    ]);
    after.send({ t: "open", after: 0 });
    expect(await after.next("missed")).toEqual({ t: "missed", count: missed });
    for (const n of numbers(missed + 1, missed + kept))
      expect((await after.next("event")).n).toBe(n);
  });
});

describe("a crash under load", () => {
  test.each([
    ["the switch", "to-shops"],
    ["the uplink", "warehouse"],
  ])("of %s fails the calls under way, and no event comes twice", async (_, device) => {
    const callers = 16;
    const { warehouse, shop } = await loaded.both({ faultInjection: true });
    const { eventsSince } = await stateOf(shop.running);
    const calls = await load({ warehouse, shop }, callers);
    await calls.answers(100);
    // Of the others, none may be under way in the very moment of the crash.
    const endless = { id: "endless", endless: true };
    const held = codeOf(shop.running.call("warehouse.orders", "place", endless, PATIENT));
    await until(async () => {
      const all = await warehouse.running.call("orders.orders", "all", undefined);
      return (all as { id: string }[]).some(({ id }) => id === endless.id);
    });
    const { running } = device === "warehouse" ? shop : warehouse;
    await running.injectFault(device, "crash");
    expect(await held).toBe(device === "warehouse" ? "RACK_DEVICE_FAULT" : "RACK_LINK_DOWN");
    await calls.answers(100);
    const { failed, wrong } = await calls.end();
    expect(wrong).toEqual([]);
    expect((await stateOf(shop.running)).eventsSince).not.toBe(eventsSince);
    const codes = Object.keys(failed).map((text) => text.slice(0, text.indexOf(":")));
    if (device === "to-shops") {
      // Those that came after it wait for the next connection.
      for (const code of codes) expect(code).toBe("RACK_LINK_DOWN");
      expect(Object.values(failed).reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(callers);
    } else {
      for (const code of codes) expect(["RACK_LINK_DOWN", "RACK_DEVICE_FAULT"]).toContain(code);
    }
  });
});

/** The manifest of a shop, for a rack that gets another one while it runs. */
const shopOf = (url: string, token = TOKEN) =>
  rack("test", {
    slots: {
      1: slot(`${DEVICES}/warehouse.ts`, { config: { url, token } }),
      2: slot(`${DEVICES}/front.ts`),
    },
  });

describe("an uplink whose manifest changes", () => {
  test("gets the events of another switch from then on, and says that others may be missing", async () => {
    const [first, second] = [await racks.warehouse(), await racks.warehouse()];
    const shop = await racks.shop(first.url);
    const { eventsSince } = await connected(shop.running);
    await own(first, "move", { count: 2 });
    await until(async () => (await heardBy(shop)).length === 2);
    await own(second, "move", { count: 5 });
    await shop.running.reload(shopOf(second.url));
    expect((await connected(shop.running)).eventsSince).not.toBe(eventsSince);
    await own(second, "move", { count: 1 });
    await until(async () => (await heardBy(shop)).length === 3);
    expect(await heardBy(shop)).toEqual([1, 2, 6]);
    await until(() => said(first.rec, "to-shops", "info").some((text) => text.includes("is gone")));
  });

  test("has no connection until the switch has its new token too, and misses nothing", async () => {
    const warehouse = await racks.warehouse();
    const shop = await racks.shop(warehouse.url);
    const { eventsSince } = await connected(shop.running);
    await own(warehouse, "move", { count: 1 });
    await until(async () => (await heardBy(shop)).length === 1);
    const token = "another token that both racks have from now on";
    const slots = {
      1: slot(`${DEVICES}/stock.ts`),
      2: slot("./devices/streamer.ts"),
      3: slot(`${DEVICES}/to-shops.ts`, { config: { port: 0, token } }),
    };
    await warehouse.running.reload(rack("test", { slots }));
    await own(warehouse, "move", { count: 2 });
    const refusal = "it closed with 1008: the token of the other rack isn't this one's";
    await until(async () => (await stateOf(shop.running)).reason === refusal);
    await shop.running.reload(shopOf(warehouse.url, token));
    expect((await connected(shop.running)).eventsSince).toBe(eventsSince);
    await until(async () => (await heardBy(shop)).length === 3);
    expect(await heardBy(shop)).toEqual([1, 2, 3]);
  });
});

describe("a device of a running rack gives way", () => {
  test("to an uplink of its name, and comes back, and neither takes the state of the other", async () => {
    const warehouse = await loaded.warehouse();
    const config = { url: warehouse.url, token: TOKEN, wait: 60_000 };
    const clerk = slot(`${LOAD}/clerk.ts`);
    const without = { 1: slot(`${LOAD}/orders.ts`, { name: "warehouse" }), 2: clerk };
    const withUplink = { 1: slot(`${LOAD}/warehouse.ts`, { config }), 2: clerk };
    const shop = await startRack({ slots: without }, LONG);
    const place = async (id: string) => {
      const order = (await shop.running.call("clerk.clerk", "place", { id }, PATIENT)) as object;
      return order as { n: number; heard: boolean };
    };
    expect(await place("first")).toEqual({ n: 1, heard: true });
    expect(await place("second")).toEqual({ n: 2, heard: true });
    for (const round of ["once", "again"]) {
      const before = Date.now();
      await shop.running.reload(rack("test", { slots: withUplink }));
      const { eventsSince } = await connected(shop.running);
      expect(eventsSince).toBeGreaterThanOrEqual(before);
      const { n, heard } = await place(round);
      const all = await warehouse.running.call("orders.orders", "all", undefined);
      expect([heard, (all as { id: string }[])[n - 1]?.id]).toEqual([true, round]);
      await shop.running.reload(rack("test", { slots: without }));
      expect(await place("a new first one")).toEqual({ n: 1, heard: true });
    }
    expect(said(shop.rec, "warehouse", "warn")).toEqual([]);
  });

  test("to a switch of its name, which starts anew", async () => {
    const slots = (third: ReturnType<typeof slot>) => ({
      1: slot(`${DEVICES}/stock.ts`),
      2: slot("./devices/streamer.ts"),
      3: third,
    });
    const device = slot(`${LOAD}/orders.ts`, { name: "to-shops" });
    const warehouse = await startRack({ slots: slots(device) }, LONG);
    await warehouse.running.call("to-shops.orders", "place", { id: "an order" });
    const sw = slot(`${DEVICES}/to-shops.ts`, { config: { port: 0, token: TOKEN } });
    await warehouse.running.reload(rack("test", { slots: slots(sw) }));
    const shop = await racks.shop(warehouse.rec.panelUrl("to-shops").replace(/^http/, "ws"));
    await connected(shop.running);
    expect(await stock(shop, "next", 1)).toBe(2);
  });
});

describe("a switch that goes", () => {
  const sw = slot(`${DEVICES}/to-shops.ts`, { config: { port: 0, token: TOKEN } });
  test.each<[string, (rack: TestRack) => Promise<unknown>, (rack: TestRack) => Promise<TestRack>]>([
    ["with its rack", ({ running }) => running.stop(), () => racks.warehouse({}, LONG)],
    [
      "alone",
      ({ running }) => running.unplug("to-shops"),
      async (rack) => {
        await rack.running.plug(3, sw);
        return rack;
      },
    ],
  ])("%s answers what it took, and its uplinks go on with the next one", async (_, end, begin) => {
    const first = await racks.warehouse({}, LONG);
    await using proxy = await proxyTo(first.url);
    const shop = await racks.shop(proxy.url, { wait: 60_000 }, LONG);
    const { eventsSince } = await connected(shop.running);
    const input = upload();
    const taken = consume(shop, { bytes: input.bytes }, PATIENT);
    await input.write(100_000);
    const product = read((await produce(shop, { size: 2 * MiB, chunk: 50_000 }, PATIENT)).bytes);
    await own(first, "move", { count: 3 });
    const ended = end(first);
    await until(async () => !(await stateOf(shop.running)).connected);
    const waiting = stock(shop, "next", 1, PATIENT);
    await input.write(200_000);
    await input.end();
    expect(await taken).toMatchObject({ total: 300_000, error: null });
    expect(await product).toEqual({ total: 2 * MiB });
    await ended;
    await until(async () => (await heardBy(shop)).length === 3);

    const next = await begin(first);
    proxy.turnTo(next.rec.panelUrl("to-shops"));
    expect(await waiting).toBe(2);
    expect((await stateOf(shop.running)).eventsSince).not.toBe(eventsSince);
    expect(said(shop.rec, "warehouse", "warn")).toEqual([
      `the switch at ${proxy.url} started anew: events in between may be missing`,
    ]);
    const gone = said(first.rec, "to-shops", "info").filter((text) => text.includes(" is gone: "));
    expect(gone.map((text) => text.replace(/^.* is gone: /, ""))).toEqual([
      "it closed with 1000: the switch left it",
    ]);
  });
});

describe("an uplink that goes", () => {
  test.each<[string, (rack: TestRack) => Promise<unknown>]>([
    ["with its rack", ({ running }) => running.stop()],
    [
      "alone",
      async ({ running }) => {
        await running.unplug("front");
        await running.unplug("warehouse");
      },
    ],
  ])("%s tells the switch, and its calls and streams end at their providers", async (_, end) => {
    const warehouse = await racks.warehouse();
    const shop = await racks.shop(warehouse.url, {}, { drainTimeout: 300 });
    const other = await racks.shop(warehouse.url);
    await connected(shop.running);
    await connected(other.running);
    const held = codeOf(stock(shop, "hold", "held", PATIENT));
    const input = upload();
    const uploaded = codeOf(consume(shop, { bytes: input.bytes }, PATIENT));
    await input.write(100_000);
    const { bytes } = await produce(shop, { size: MiB, chunk: 1_000, stall: true }, PATIENT);
    const product = read(bytes);
    await until(async () => (await endsOf(warehouse, "stock")).held === "held");
    await end(shop);
    expect(await Promise.all([held, uploaded])).toEqual(["RACK_LINK_DOWN", "RACK_LINK_DOWN"]);
    expect((await product).code).toBe("RACK_LINK_DOWN");

    await until(async () => (await endsOf(warehouse, "stock")).held !== "held");
    await until(async () => {
      const { cancelled, consumeErrors } = await reportOf(warehouse);
      return cancelled.length > 0 && consumeErrors.length > 0;
    });
    // The providers can hear of it before the switch's log does.
    const gone = await until(() => {
      const ends = said(warehouse.rec, "to-shops", "info").filter((text) =>
        / is gone: /.test(text),
      );
      return ends.length > 0 && ends;
    });
    expect(gone.map((text) => text.replace(/^.* is gone: /, ""))).toEqual([
      "it closed with 1000: the uplink stopped",
    ]);
    expect(await stock(other, "next", 1)).toBe(2);
  });
});

test.each([
  ["sled", "warehouse"],
  ["sled", "shop"],
  ["chassis", "warehouse"],
  ["chassis", "shop"],
])(
  "a program with both racks, %s, ends once they have stopped under way, the %s first",
  async (form, first) => {
    const program = Bun.spawn([process.execPath, join(FIXTURES, "racks", "ends.ts"), form, first], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      program.exited,
      new Response(program.stdout).text(),
      new Response(program.stderr).text(),
    ]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(stdout)).toEqual(Array(3).fill("RACK_LINK_DOWN"));
  },
);

test("an uplink that has left service connects no more as the switch leaves it", async () => {
  await using sw = listenAsSwitch();
  const slots = {
    1: slot(`${DEVICES}/leaves-aloud.ts`, { config: { url: sw.url, token: TOKEN } }),
  };
  const shop = await startRack({ slots }, LONG);
  const old = await sw.next();
  await admit(old);
  await connected(shop.running);
  const call = stock(shop, "next", 1, PATIENT);
  const { id } = await old.next("call");
  const swap = shop.running.swap("warehouse", `${DEVICES}/leaves-aloud.ts`);
  await until(() => said(shop.rec, "warehouse", "info").includes("out of service"));
  old.send({ t: "leaving", taken: id });
  // Much longer than an uplink waits before it connects again.
  await Bun.sleep(500);
  expect(sw.peers.length).toBe(1);
  old.send({ t: "result", id, ok: true, value: 2 });
  old.send({ t: "left" });
  expect(await call).toBe(2);
  await swap;
  await admit(await sw.next());
  await connected(shop.running);
});
