/**
 * Tests for connected racks among strangers, and on networks that fail: who comes to a switch
 * without the token, or stops halfway; what an uplink finds where its switch should be; when either
 * gives the other up, and when an uplink connects again; and what neither ever says, or lets others
 * write into its log.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#the-connection
 * @decision .agents/decisions/261226_183908-connected-racks.md#while-the-connection-is-down
 * @decision .agents/decisions/261226_183908-connected-racks.md#bounds
 * @decision .agents/decisions/261226_183908-connected-racks.md#failure-modes
 * @decision .agents/decisions/261226_183908-connected-racks.md#what-an-operator-sees
 * @decision .agents/decisions/261226_183908-connected-racks.md#tests
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { slot } from "racku";
import * as v from "valibot";
import { encode } from "../src/ai/msgpack.ts";
import { formatLogEntry } from "../src/log.ts";
import { SwitchConfig } from "../src/racks/switch.ts";
import { UplinkConfig } from "../src/racks/uplink.ts";
import { errorOf, type TestRack, useRacks } from "./fixtures/app.ts";
import { rawHead, UPGRADE_HEADERS } from "./fixtures/net.ts";
import { fileOf, pemOf } from "./fixtures/racks/certificates.ts";
import { connectTo, joinAsUplink, listenAsSwitch, RawPeer, TOKEN } from "./fixtures/racks/peer.ts";
import {
  connectByTcp,
  frameOf,
  listenAsProgram,
  type Tcp,
  upgradeRequest,
} from "./fixtures/racks/program.ts";
import {
  admit,
  connected,
  DEVICES,
  numbers,
  PATIENT,
  said,
  stateOf,
  stock,
  until,
  useConnectedRacks,
} from "./fixtures/racks/racks.ts";

setDefaultTimeout(60_000);

const racks = useConnectedRacks();
const startRack = useRacks();

/** A token that is long enough, and another one than that of the racks. */
const ANOTHER = "the token of other racks, or one that a stranger tries";
const WRONG_TOKEN = "the token of the other rack isn't this one's";
/** By how much a timer may end before its time: those of Windows have ticks of 15.6 ms. */
const EARLY = 16;

const TIMES = ["PROVE", "ALIVE", "ATTEMPT", "CLOSE", "WARN"] as const;

/** Shortens a time of the switches and uplinks that start from now on, until the test is over. */
function shorten(time: (typeof TIMES)[number], ms: number): void {
  process.env[`RACKU_TEST_RACKS_${time}_MS`] = `${ms}`;
}

afterEach(() => {
  for (const time of TIMES) delete process.env[`RACKU_TEST_RACKS_${time}_MS`];
});

/** The reason of an uplink for having no connection, once it has another one than `last`. */
const reasonAfter = (shop: TestRack, last: string | null) =>
  until(async () => {
    const { reason } = await stateOf(shop.running);
    return reason !== null && reason !== last && reason;
  });

/** How many WebSockets the switch of a warehouse has, by its rack, which learns of it with a lag. */
const webSocketsOf = ({ running }: TestRack) =>
  running.status().find(({ name }) => name === "to-shops")?.listeners[0]?.webSockets;

/**
 * The warnings of a switch about connections that it refused. On Windows it can have one more, that
 * the rack couldn't guard its port.
 */
const refusals = ({ rec }: TestRack) =>
  said(rec, "to-shops", "warn").filter((text) => text.startsWith("refused "));

/** How a switch ends a WebSocket, as the last bytes of a connection. */
const closing = (code: number, reason: string) =>
  String.fromCharCode(0x88, reason.length + 2, code >> 8, code & 0xff) + reason;

describe("an uplink", () => {
  test("tries again whatever it finds, after twice as long each time and up to 2 s, and says what was wrong", async () => {
    const warehouse = await racks.warehouse();
    await using elsewhere = await listenAsProgram();
    await using impostor = listenAsSwitch();
    await using address = await listenAsProgram();
    const shop = await racks.shop(address.url, { wait: 600_000 });
    const call = stock(shop, "next", 1, PATIENT);

    const answer = (head: string, body: string) => (it: Tcp) =>
      it.end(`HTTP/1.1 ${head}\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    const finds: [reason: RegExp, act: (it: Tcp) => void | Promise<void>][] = [
      [/^Connection ended/, (it) => it.end()],
      [/\b302\b/, answer(`302 Found\r\nLocation: ${elsewhere.url.replace("ws:", "http:")}`, "")],
      [/\b401\b/, answer('401 Unauthorized\r\nWWW-Authenticate: Basic realm="here"', "")],
      [/\b200\b/, answer("200 OK", "<html></html>")],
      [/response/, (it) => it.end("This is no HTTP.\r\n\r\n")],
      [
        new RegExp(`^${WRONG_TOKEN}$`),
        async (it) => {
          it.passOn(impostor.url);
          const peer = await impostor.next();
          peer.sayHello();
          await peer.next("proof");
          peer.prove(ANOTHER);
        },
      ],
    ];
    const reasons: string[] = [];
    /** From when something was wrong until the next attempt, in ms. */
    const waits: number[] = [];
    for (const [reason, act] of finds) {
      const it = await address.next();
      await it.head();
      const before = performance.now();
      await act(it);
      reasons.push(await reasonAfter(shop, reasons.at(-1) ?? "it hasn't connected yet"));
      expect(reasons.at(-1)).toMatch(reason);
      await until(() => address.got.length > reasons.length);
      waits.push((address.got[reasons.length] as Tcp).at - before);
    }
    const warnings = () => said(shop.rec, "warehouse", "warn");
    await until(() => warnings().length >= reasons.length);
    expect(warnings()).toEqual(
      reasons.map((reason) => `no connection to ${address.url}: ${reason}`),
    );
    // It follows nobody to another address.
    expect(elsewhere.got).toEqual([]);
    for (const [i, ms] of [100, 200, 400, 800, 1_600, 2_000].entries()) {
      expect(waits[i]).toBeGreaterThanOrEqual(ms - EARLY);
    }

    /** Breaks the connection that is there, or under way, and returns how long the next one takes. */
    const waitAfterCut = async () => {
      const { length } = address.got;
      const cut = performance.now();
      address.got.at(-1)?.cut();
      await until(() => address.got.length > length);
      return (address.got[length] as Tcp).at - cut;
    };
    /** The shortest of some waits, of which a machine that stands still makes a few longer. */
    const shortest = async (ms: number, waited: number[], again: () => Promise<number>) => {
      while (Math.min(...waited) > ms && waited.length < 5) waited.push(await again());
      return Math.min(...waited);
    };
    expect(await shortest(2_600, waits.slice(-1), waitAfterCut)).toBeLessThan(2_600);
    // The call has waited all the while for the switch.
    address.passOn(warehouse.url);
    address.got.at(-1)?.passOn(warehouse.url);
    expect(await call).toBe(2);
    // After a connection, the first wait is as short as at the start.
    const afterAnother = async () => {
      await connected(shop.running);
      return waitAfterCut();
    };
    expect(await shortest(1_000, [], afterAnother)).toBeLessThan(1_000);
  });

  test("makes one attempt at a time, however much waits for it, and ends the last one as it stops", async () => {
    const warehouse = await racks.warehouse();
    await using address = await listenAsProgram();
    const shop = await racks.shop(address.url, { wait: 600_000 });
    const first = await address.next();
    const ask = () => numbers(1, 50).map((n) => stock(shop, "next", n, PATIENT));
    const answers = numbers(2, 51);

    const early = ask();
    // It has all those calls by now.
    expect((await stateOf(shop.running)).connected).toBe(false);
    first.passOn(warehouse.url);
    expect(await Promise.all(early)).toEqual(answers);
    expect(address.got).toHaveLength(1);

    const cut = performance.now();
    first.cut();
    await until(async () => !(await stateOf(shop.running)).connected);
    // Nor does a call have it connect sooner after a loss.
    const late = ask();
    const second = await address.next();
    expect(second.at - cut).toBeGreaterThanOrEqual(100 - EARLY);
    second.passOn(warehouse.url);
    expect(await Promise.all(late)).toEqual(answers);
    second.cut();

    const third = await address.next();
    await shop.running.stop();
    await third.dropped();
    expect(address.got).toHaveLength(3);
  });

  test("gives up what takes its connection and says nothing, at any step, and lets go of the socket", async () => {
    shorten("ATTEMPT", 400);
    shorten("CLOSE", 200);
    const reason = "the switch didn't answer within 400 ms";
    const { hello } = new RawPeer("switch", { send() {}, close() {} });
    const message = Buffer.concat([Buffer.of(0), encode({ t: "hello", ...hello })]);
    const greeting = frameOf(message, "switch");
    const tls = await pemOf("one");
    /** What the program does with an attempt, before it says nothing more. */
    type Silence = (it: Tcp) => unknown;
    const silences: [protocol: "ws:" | "wss:", speaksTls: boolean, act: Silence][] = [
      ["ws:", false, () => {}],
      ["wss:", false, () => {}],
      ["wss:", true, (it) => it.head()],
      ["ws:", false, (it) => it.upgrade()],
      ["ws:", false, (it) => it.upgrade(greeting.subarray(0, 20))],
      ["ws:", false, (it) => it.upgrade(greeting)],
    ];
    const giveUp = async ([protocol, speaksTls, act]: (typeof silences)[number]) => {
      await using address = await listenAsProgram(speaksTls ? { tls } : {});
      const url = address.url.replace(/^wss?:/, protocol);
      const shop = await racks.shop(url, protocol === "wss:" ? { ca: fileOf("ca") } : {});
      for (;;) {
        // A machine that stands still can end an attempt before the program has come so far.
        const it = await address.next();
        const dropped = it.dropped();
        const acted = Promise.try(act, it).then(() => true);
        if (await Promise.race([acted, dropped.then(() => false)])) {
          await dropped;
          break;
        }
      }
      expect(await reasonAfter(shop, "it hasn't connected yet")).toBe(reason);
    };
    const proveAlone = async () => {
      await using sw = listenAsSwitch();
      await racks.shop(sw.url);
      for (;;) {
        const peer = await sw.next();
        const proved = await peer.greet().then(
          () => true,
          () => false,
        );
        expect(await peer.closed).toEqual({ code: 4013, reason });
        if (proved) break;
      }
    };
    await Promise.all([...silences.map(giveUp), proveAlone()]);
  });
});

describe("a switch", () => {
  test("ends a connection that hasn't proved itself in time, however far it has come, and no other", async () => {
    shorten("PROVE", 400);
    const warehouse = await racks.warehouse();
    // Once more when the machine stands still for longer than that just then.
    const join = () => joinAsUplink(warehouse.url).catch(() => undefined);
    using uplink = await until(join);
    const reason = "it didn't prove itself within 400 ms";
    const silences: ((hello: Uint8Array) => Uint8Array)[] = [
      () => new Uint8Array(),
      (hello) => hello,
      (hello) => hello.subarray(0, 30),
    ];
    const ends = silences.map(async (part) => {
      const it = await connectByTcp(warehouse.url, upgradeRequest());
      const write = (data: Uint8Array | string) =>
        it.write(part(frameOf(data as Uint8Array, "uplink")));
      new RawPeer("uplink", { send: write, close() {} }).sayHello();
      await until(() => it.read.endsWith(closing(1008, reason)));
      expect(performance.now() - it.at).toBeGreaterThanOrEqual(400 - EARLY);
      it.end();
      await it.closed;
    });
    await Promise.all(ends);
    uplink.send({ t: "call", id: 1, port: "stock", member: "next", input: 1 });
    expect(await uplink.next("result")).toEqual({ t: "result", id: 1, ok: true, value: 2 });
    await until(() => webSocketsOf(warehouse) === 1);
  });

  test("takes no ping before a proof, since Bun keeps its answers for whoever doesn't read them", async () => {
    const warehouse = await racks.warehouse();
    const ping = Buffer.of(0x89, 0x80, 0, 0, 0, 0);
    const stranger = await connectByTcp(warehouse.url, upgradeRequest());
    await stranger.head();
    stranger.write(ping);
    const reason = "the other rack sent a ping before its proof";
    await until(() => stranger.read.endsWith(closing(1002, reason)));
    stranger.end();
    await stranger.closed;

    await using between = await listenAsProgram();
    between.passOn(warehouse.url);
    const shop = await racks.shop(between.url);
    const { since } = await connected(shop.running);
    between.got[0]?.other?.write(ping);
    expect(await stock(shop, "next", 1)).toBe(2);
    expect((await stateOf(shop.running)).since).toBe(since);
  });

  test("takes an uplink while strangers hold every place, and keep coming", async () => {
    const warehouse = await racks.warehouse();
    const strangers = new Set<RawPeer>();
    const ends = new Set<string>();
    let came = 0;
    let over = false;
    const comeAgain = async () => {
      while (!over) {
        const stranger = await connectTo(warehouse.url);
        came++;
        strangers.add(stranger);
        if (over) stranger.socket.close(1000, "");
        const { code, reason } = await stranger.closed;
        strangers.delete(stranger);
        if (!over) ends.add(`${code}: ${reason}`);
      }
    };
    // 44 more than there are places, so that as many always look for a new one.
    const flood: Promise<void>[] = [];
    while (flood.length < 300) {
      // No more at once than the queue of any system takes.
      flood.push(...numbers(1, 50).map(comeAgain));
      await until(() => came >= flood.length);
    }
    const shop = await racks.shop(warehouse.url);
    const { since } = await connected(shop.running);
    const before = came;
    while (came < before + 600) expect(await stock(shop, "next", 1)).toBe(2);
    expect((await stateOf(shop.running)).since).toBe(since);
    over = true;
    for (const { socket } of strangers) socket.close(1000, "");
    await Promise.all(flood);
    expect([...ends]).toEqual(["1013: too many connections haven't proved themselves"]);
    await until(() => webSocketsOf(warehouse) === 1);
  });

  test("takes nothing but a WebSocket that no page opens, and believes no name in a request", async () => {
    const warehouse = await racks.warehouse();
    const forwarded = ["X-Forwarded-For: 192.0.2.1", "Forwarded: for=192.0.2.1"];
    const stranger = await connectByTcp(warehouse.url, upgradeRequest(...forwarded));
    await stranger.head();
    stranger.cut();
    await until(() => refusals(warehouse).length > 0);
    const from = `refused a connection from 127.0.0.1:${stranger.port}: `;
    expect(refusals(warehouse)[0]).toStartWith(from);

    const { port } = new URL(warehouse.url);
    const answerTo = async (request: string, ...lines: string[]) => {
      const head = await rawHead(Number(port), [request, ...lines]);
      return Number(head.split(" ")[1]);
    };
    const own = `Host: 127.0.0.1:${port}`;
    const page = `Origin: http://127.0.0.1:${port}`;
    for (const path of ["/", "/racks?of=shops", "//127.0.0.1/"]) {
      const get = `GET ${path} HTTP/1.1`;
      expect(await answerTo(get, own)).toBe(426);
      expect(await answerTo(get, own, page)).toBe(403);
      expect(await answerTo(get, own, page, ...UPGRADE_HEADERS)).toBe(403);
      expect(await answerTo(get, own, "Origin: null", ...UPGRADE_HEADERS)).toBe(403);
      expect(await answerTo(get, own, ...UPGRADE_HEADERS)).toBe(101);
      // A name that a page has led to this address.
      expect(await answerTo(get, "Host: page.example", ...UPGRADE_HEADERS)).toBe(403);
    }
    const post = ["POST / HTTP/1.1", own, "Content-Length: 0"] as const;
    expect(await answerTo(...post)).toBe(426);
    expect(await answerTo(...post, page)).toBe(403);
  });
});

test("connections that never ask for a WebSocket keep no uplink out, and end by themselves, as an attempt does after 10 s", async () => {
  delete process.env.RACKU_TEST_RACKS_ATTEMPT_MS;
  const warehouse = await racks.warehouse();
  const shop = await racks.shop(warehouse.url);
  const { since } = await connected(shop.running);
  await using silent = await listenAsProgram();
  const waiting = await racks.shop(silent.url);

  const starts = ["", "GET / HTTP/1.1\r\n", upgradeRequest().slice(0, -2)];
  const strangers: Tcp[] = [];
  while (strangers.length < 300) {
    // No more at once than the queue of any system takes.
    const more = numbers(1, 50).map((n) => connectByTcp(warehouse.url, starts[n % 3]));
    strangers.push(...(await Promise.all(more)));
  }
  const late = await racks.shop(warehouse.url);
  await connected(late.running);
  for (const rack of [shop, late]) expect(await stock(rack, "next", 1)).toBe(2);
  await until(() => webSocketsOf(warehouse) === 2);

  const reason = "the switch didn't answer within 10000 ms";
  expect(await reasonAfter(waiting, "it hasn't connected yet")).toBe(reason);
  // After the idle time of any listener, which is 10 s by default.
  await Promise.all(strangers.map(({ closed }) => closed));
  for (const rack of [shop, late]) expect(await stock(rack, "next", 1)).toBe(2);
  // It has had its connection all along, for longer than an attempt may take.
  expect((await stateOf(shop.running)).since).toBe(since);
  expect(refusals(warehouse)).toEqual([]);
});

test("either end gives the other up that stops in the middle of a message", async () => {
  shorten("ALIVE", 1_000);
  const reason = "nothing came from the other rack for 3000 ms";
  const begun = Buffer.concat([Buffer.of(1), Buffer.alloc(65_536)]);
  const stopAtSwitch = async () => {
    const warehouse = await racks.warehouse();
    const before = performance.now();
    const peer = await joinAsUplink(warehouse.url);
    peer.socket.send(begun);
    expect(await peer.closed).toEqual({ code: 1001, reason });
    expect(performance.now() - before).toBeGreaterThanOrEqual(3_000 - EARLY);
  };
  const stopAtUplink = async () => {
    await using sw = listenAsSwitch();
    const shop = await racks.shop(sw.url);
    const first = await sw.next();
    await admit(first);
    const held = errorOf(stock(shop, "hold", "its answer", PATIENT));
    await first.next("call");
    first.socket.send(begun);
    expect(await first.closed).toEqual({ code: 4001, reason });
    expect((await held).message).toBe(`the connection to ${sw.url} broke: ${reason}`);
    await admit(await sw.next());
    await connected(shop.running);
  };
  await Promise.all([stopAtSwitch(), stopAtUplink()]);
});

describe("an address that needs no TLS", () => {
  const taken = (schema: v.GenericSchema, config: object) =>
    v.safeParse(schema, { port: 7000, token: TOKEN, ...config }).success;

  test("is a loopback address itself at a switch, and nothing that stands for one", async () => {
    const own = ["127.0.0.1", "127.255.0.9", "::1", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1"];
    for (const hostname of own) expect(taken(SwitchConfig, { hostname })).toBe(true);
    const names = [
      "localhost",
      "LOCALHOST",
      "localhost.",
      "127.0.0.1.",
      "127.0.0.1.example",
      " ::1",
      "[::1]",
    ];
    // Some programs read these as 127.0.0.1, and others as something else, or as a name.
    const short = ["127.1", "0x7f.0.0.1", "0177.0.0.1", "127.0.0.010", "2130706433", "::127.0.0.1"];
    const others = ["0.0.0.0", "::", "::1%lo", "::2", "::ffff:0.0.0.0", "128.0.0.1", "192.0.2.1"];
    for (const hostname of [...names, ...short, ...others]) {
      expect([hostname, taken(SwitchConfig, { hostname })]).toEqual([hostname, false]);
    }
    const error = await errorOf(racks.warehouse({ hostname: "127.1" }));
    expect(error.code).toBe("RACK_INVALID_CONFIG");
  });

  test("is one for an uplink once the URL is read, as its connection goes there", async () => {
    const others = [
      "localhost",
      "localhost.",
      "127.0.0.1.example",
      "0",
      "0.0.0.0",
      "[::]",
      "[::2]",
    ];
    const hidden = [
      "[::ffff:192.0.2.1]",
      "192.0.2.1",
      "[::1].example",
      "[::1%25lo]",
      "%00127.0.0.1",
    ];
    for (const host of [...others, ...hidden]) {
      const url = `ws://${host}:7000/`;
      expect([url, taken(UplinkConfig, { url })]).toEqual([url, false]);
    }
    const error = await errorOf(racks.shop("ws://localhost:7000/"));
    expect(error.code).toBe("RACK_INVALID_CONFIG");

    const { url } = await racks.warehouse();
    const { port } = new URL(url);
    // A URL has one reading of these, unlike a host name of its own.
    const shops = ["127.1", "0x7f000001", "2130706433", "127.0.0.1."].map(async (host) => {
      const shop = await racks.shop(`ws://${host}:${port}/`);
      await connected(shop.running);
      expect(await stock(shop, "next", 1)).toBe(2);
    });
    await Promise.all(shops);
  });
});

describe("the log", () => {
  test("of a switch has one warning of each kind of refusal in a while, with how many there were", async () => {
    const every = 300;
    shorten("WARN", every);
    const { url, rec } = await racks.warehouse();
    const began = performance.now();
    let times = 0;
    /** A stranger tries a token, and another one leaves with words of its own. */
    const intrude = async () => {
      const guess = await connectTo(url);
      guess.sayHello();
      await guess.next("hello");
      guess.prove(ANOTHER);
      await guess.closed;
      const visitor = await connectTo(url);
      visitor.socket.close(4000, "bye\r\n[to-shops] error \u001b[31mit burns\u2028");
      await visitor.closed;
      times++;
    };
    const warnings = (reason: string) =>
      rec.logs.filter(({ level, message }) => level === "warn" && message.includes(reason));
    const kinds = [WRONG_TOKEN, "it closed with 4000: bye"];
    while (kinds.some((kind) => warnings(kind).length < 3)) await intrude();
    // The while of the last ones is over after this, so that each of these goes to the log.
    await Bun.sleep(every + EARLY);
    await intrude();
    for (const kind of kinds) {
      const counted = () =>
        warnings(kind).map(({ data }) => 1 + ((data as { since?: number })?.since ?? 0));
      await until(() => counted().reduce((sum, n) => sum + n, 0) === times);
      const most = Math.floor((performance.now() - began) / every) + 1;
      expect(counted().length).toBeLessThanOrEqual(most);
    }
    // Whatever a stranger says, it's one line, and its own.
    for (const entry of rec.logs) {
      const line = formatLogEntry(entry);
      expect(line.replace(/[^\p{Cc}\p{Zl}\p{Zp}]/gu, "")).toBe("");
    }
  });

  test("of an uplink names each port that the switch lacks once, whatever its name, and so does its state", async () => {
    const warehouse = await racks.warehouse();
    await using address = await listenAsProgram();
    address.passOn(warehouse.url);
    const config = { url: address.url, token: TOKEN };
    const device = "odd-names";
    const shop = await startRack({ slots: { 1: slot(`${DEVICES}/${device}.ts`, { config }) } });
    const names = ["constructor", "hasOwnProperty", "prototype", "toString"];
    const lacks = (name: string) => `the switch offers no port ${name}`;
    for (const _ of ["the first connection", "the second one", "the third one"]) {
      const { refused } = await connected(shop.running, device);
      expect(Object.entries(refused)).toEqual(names.map((name) => [name, lacks(name)]));
      for (const name of names) {
        const error = await errorOf(shop.running.call(`${device}.${name}`, "next", 1));
        expect(error.code).toBe("RACK_NO_ROUTE");
        expect(error.message).toBe(`${name}.next: ${lacks(name)}`);
      }
      expect(await stock(shop, "next", 1, undefined, device)).toBe(2);
      address.got.at(-1)?.cut();
      await until(async () => !(await stateOf(shop.running, device)).connected);
    }
    // Each loss has a warning behind those of the connection before.
    const warnings = () => said(shop.rec, device, "warn");
    await until(() => warnings().filter((text) => text.startsWith("no connection")).length >= 3);
    expect(warnings().filter((text) => text.startsWith("calls of "))).toEqual(
      names.map((name) => `calls of ${name} fail: ${lacks(name)}`),
    );
  });

  test("of either, and its reports and errors, hold neither the token nor a value that crosses", async () => {
    const warehouse = await racks.warehouse();
    const shop = await racks.shop(warehouse.url);
    const stranger = await racks.shop(warehouse.url, { token: ANOTHER, wait: 0 });
    await connected(shop.running);
    await reasonAfter(stranger, "it hasn't connected yet");
    const value = "a value for the warehouse alone";
    expect(await stock(shop, "echo", value)).toBe(value);
    const errors = await Promise.all([
      errorOf(stock(stranger, "echo", value)),
      errorOf(stock(shop, "echo", [value, /x/])),
      errorOf(stock(shop, "fail", { message: "no", data: value, odd: true })),
      errorOf(stock(shop, "hold", value, { timeout: 50 })),
      errorOf(racks.warehouse({ hostname: "localhost" })),
      errorOf(racks.shop("ws://localhost:7000/")),
    ]);
    const reports: unknown[] = errors.map(({ code, message, data }) => ({ code, message, data }));
    for (const { running, rec } of [warehouse, shop, stranger]) {
      reports.push(rec.logs, rec.events, running.status(), running.history(), running.events());
      reports.push(running.metrics());
    }
    for (const { running } of [shop, stranger]) reports.push(await stateOf(running));
    const all = JSON.stringify(reports);
    for (const secret of [TOKEN, ANOTHER, value]) expect(all).not.toContain(secret);
  });
});
