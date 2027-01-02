/**
 * Tests for the port of a switch, which another program takes while nothing listens there: one that
 * keeps it, and the way back once it has gone; and one that takes it for a moment, and passes the
 * connection on that it got.
 *
 * The program runs as the same user, as any program that a test starts. So on Linux and macOS it
 * stands for one of another user, and on Windows, where the rack guards the port against those, for
 * one that is there although the rack couldn't take its guard.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#swaps-resets-and-stops
 * @decision .agents/decisions/261226_183908-connected-racks.md#failure-modes
 * @decision .agents/decisions/261226_221627-listener-handover.md#guards-on-windows
 * @decision .agents/decisions/261226_183908-connected-racks.md#tests
 */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { setPortGuard } from "../src/guard.ts";
import { errorOf, type TestRack } from "./fixtures/app.ts";
import { freePort } from "./fixtures/net.ts";
import { fileOf, tlsOf } from "./fixtures/racks/certificates.ts";
import { listenAsSwitch } from "./fixtures/racks/peer.ts";
import { listenAsProgram, type Program } from "./fixtures/racks/program.ts";
import {
  connected,
  endsOf,
  heardBy,
  PATIENT,
  type SwitchRack,
  stock,
  until,
  useConnectedRacks,
} from "./fixtures/racks/racks.ts";

setDefaultTimeout(60_000);

const racks = useConnectedRacks();

beforeEach(() => setPortGuard(() => ({ call: "bind", error: 10048 })));
afterEach(() => setPortGuard());

const VALUE = "a value for the two racks";

/** The state of the switch, as its rack has it. */
const switchOf = ({ running }: TestRack) =>
  running.status().find(({ name }) => name === "to-shops")?.state;

/**
 * Replaces a switch, and has a program listen at its port from when the old instance has stopped
 * listening: that one has yet to answer a call then, which the test lets it do.
 */
async function replaceWith(
  warehouse: SwitchRack,
  shop: TestRack,
): Promise<{ program: Program; swap: Promise<unknown>; goOn(): Promise<void> }> {
  const key = "under way";
  const held = stock(shop, "hold", key, PATIENT);
  await until(async () => (await endsOf(warehouse, "stock"))[key] === "held");
  const swap = warehouse.running.swap("to-shops");
  // It can fail before the test looks.
  swap.catch(() => {});
  const program = await listenAsProgram({ port: Number(new URL(warehouse.url).port) });
  return {
    program,
    swap,
    async goOn() {
      await stock(warehouse, "release", key, undefined, "stock");
      expect(await held).toBe(key);
    },
  };
}

test("a program that takes the port and keeps it learns nothing, and once it has gone a restart brings the racks together", async () => {
  const port = await freePort();
  const warehouse = await racks.warehouse({ port });
  const shop = await racks.shop(warehouse.url, { wait: 500 });
  const before = await connected(shop.running);
  const { program, swap, goOn } = await replaceWith(warehouse, shop);
  await using _ = program;
  // It plays a switch as well as it can without the token.
  await using impostor = listenAsSwitch();
  program.passOn(impostor.url);
  let over = false;
  const played = Promise.try(async () => {
    for (let i = 0; !over; await Bun.sleep(1)) {
      const peer = impostor.peers[i];
      if (peer === undefined) continue;
      i++;
      peer.sayHello();
      await peer.next("proof");
      peer.prove("the token of other racks, or one that a stranger tries");
    }
  });
  await goOn();
  const error = await errorOf(swap);
  expect([error.code, error.data]).toEqual([
    "RACK_HOOK_FAILED",
    { listener: `127.0.0.1:${port}`, cause: "EADDRINUSE", holder: "another process" },
  ]);
  await until(() => switchOf(warehouse) === "faulted");

  // The uplink goes on trying, and its calls fail once they have waited.
  const { length } = program.got;
  await until(() => program.got.length > length + 1);
  const failure = await errorOf(stock(shop, "echo", VALUE));
  expect(failure.code).toBe("RACK_LINK_DOWN");
  over = true;
  await played;
  // It has the uplink prove itself, and gets no more of it than that.
  const learned = new Set(impostor.peers.flatMap(({ came }) => came.map(({ t }) => t)));
  expect([...learned]).toEqual(["hello", "proof"]);

  program.leave();
  await warehouse.running.restart("to-shops", { cascade: false });
  for (const connection of program.got) connection.cut();
  const after = await connected(shop.running);
  expect(await stock(shop, "echo", VALUE)).toBe(VALUE);
  // The switch started anew, so that events in between may be missing. Those from now on come.
  expect(after.eventsSince).toBeGreaterThan(before.eventsSince as number);
  const last = await stock(warehouse, "move", { count: 2 }, undefined, "stock");
  await until(async () => (await heardBy(shop)).at(-1) === last);
});

test("a program that takes the port for a moment, and passes the connection on, reads nothing with TLS", async () => {
  const warehouse = await racks.warehouse({ port: await freePort(), tls: tlsOf("one") });
  const shop = await racks.shop(warehouse.url, { ca: fileOf("ca") });
  const { eventsSince } = await connected(shop.running);
  const { program, swap, goOn } = await replaceWith(warehouse, shop);
  await using _ = program;
  const it = await program.next();
  program.leave();
  await goOn();
  await swap;
  it.passOn(warehouse.url);
  expect(await connected(shop.running)).toMatchObject({ refused: {}, eventsSince });
  expect(await stock(shop, "echo", VALUE)).toBe(VALUE);
  expect(program.got).toHaveLength(1);
  const read = `${it.read}${it.other?.read}`;
  expect(read.length).toBeGreaterThan(0);
  expect(read).not.toContain(VALUE);
  expect(read).not.toContain("HTTP/1.1");
});
