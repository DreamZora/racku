/**
 * Racks that connect to each other, for the tests: the warehouse, whose switch offers the ports of
 * its stock and its streamer; a shop, whose uplink provides them to the front above it; and a stall,
 * which has them through the switch of a shop in between.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#two-devices
 * @decision .agents/decisions/261226_183908-connected-racks.md#tests
 */
import { afterEach, beforeEach } from "bun:test";
import {
  type CallOptions,
  type LogEntry,
  type RackHandle,
  type RpcOutput,
  type StartOptions,
  slot,
} from "racku";
import type { Uplink } from "racku/racks";
import { type Recorder, type TestRack, useRacks, waitFor } from "../app.ts";
import { Streams } from "../connectors.ts";
import { Stock } from "./connectors.ts";
import { type Fields, offerOf, type RawPeer, TOKEN } from "./peer.ts";

/** Where the devices of these racks are, for `slot()` and `swap()`. */
export const DEVICES = "./racks/devices";

/** What an uplink says of its connection. */
export type UplinkState = RpcOutput<(typeof Uplink)["members"]["state"]>;

/** A rack with a switch. */
export interface SwitchRack extends TestRack {
  /** The address of its switch, for the `url` of an uplink. */
  url: string;
}

type Config = Record<string, unknown>;

/** Starts the racks. `config` goes over the configuration that their switch or uplink gets. */
export interface ConnectedRacks {
  /** Its switch, `to-shops`, listens at a free port unless `config` names one. */
  warehouse(config?: Config, options?: StartOptions): Promise<SwitchRack>;
  /** Its uplink, `warehouse`, connects to the switch at `url`. The front is busy with each event. */
  shop(
    url: string,
    config?: Config,
    options?: StartOptions,
    front?: { work: number },
  ): Promise<TestRack>;
  /** A shop whose switch, `to-stalls`, offers what its uplink, `warehouse`, provides. */
  between(url: string, config?: Config, options?: StartOptions): Promise<SwitchRack>;
  /** Its uplink, `shop`, connects to the switch of a shop in between, at `url`. */
  stall(url: string, config?: Config, options?: StartOptions): Promise<TestRack>;
  /** A warehouse, and a shop that is connected to it. */
  both(): Promise<{ warehouse: SwitchRack; shop: TestRack }>;
}

/** What sets how long either device waits for the other end, in ms: to prove itself, or to answer. */
const WAITS = [
  "RACKU_TEST_RACKS_PROVE_MS",
  "RACKU_TEST_RACKS_ATTEMPT_MS",
  "RACKU_TEST_RACKS_ALIVE_MS",
];

/**
 * Returns what starts the racks, as {@link useRacks} does, which also stops them after each test.
 * Their switches and uplinks give no other end up for its silence, so that a busy machine ends no
 * connection of a test; one that is about these waits sets them itself, before it starts its racks.
 * Call it at the top level of a test file.
 */
export function useConnectedRacks(): ConnectedRacks {
  beforeEach(() => {
    for (const name of WAITS) process.env[name] = "600000";
  });
  afterEach(() => {
    for (const name of WAITS) delete process.env[name];
  });
  const startRack = useRacks();
  const withUrl = (rack: TestRack, device: string): SwitchRack => ({
    ...rack,
    url: rack.rec.panelUrl(device).replace(/^http/, "ws"),
  });
  const racks: ConnectedRacks = {
    async warehouse(config, options) {
      const slots = {
        1: slot(`${DEVICES}/stock.ts`),
        2: slot("./devices/streamer.ts"),
        3: slot(`${DEVICES}/to-shops.ts`, { config: { port: 0, token: TOKEN, ...config } }),
      };
      return withUrl(await startRack({ slots }, options), "to-shops");
    },
    shop(url, config, options, front) {
      const slots = {
        1: slot(`${DEVICES}/warehouse.ts`, { config: { url, token: TOKEN, ...config } }),
        2: slot(`${DEVICES}/front.ts`, front && { config: front }),
      };
      return startRack({ slots }, options);
    },
    async between(url, config, options) {
      const slots = {
        1: slot(`${DEVICES}/warehouse.ts`, { config: { url, token: TOKEN, ...config } }),
        2: slot(`${DEVICES}/to-stalls.ts`, { config: { port: 0, token: TOKEN } }),
      };
      return withUrl(await startRack({ slots }, options), "to-stalls");
    },
    stall(url, config, options) {
      const slots = {
        1: slot(`${DEVICES}/shop.ts`, { config: { url, token: TOKEN, ...config } }),
        2: slot(`${DEVICES}/front.ts`),
      };
      // The front follows the connection before its own rack's, of which only that port tells it.
      return startRack({ slots, patch: [["front.connection", "shop.beyond"]] }, options);
    },
    async both() {
      const warehouse = await racks.warehouse();
      const shop = await racks.shop(warehouse.url);
      await connected(shop.running);
      return { warehouse, shop };
    },
  };
  return racks;
}

/** What an uplink says of its connection now. */
export async function stateOf(running: RackHandle, device = "warehouse"): Promise<UplinkState> {
  return (await running.call(`${device}.uplink`, "state", undefined)) as UplinkState;
}

/** Waits until an uplink has a connection, and returns what it says of it. */
export function connected(running: RackHandle, device = "warehouse"): Promise<UplinkState> {
  return until(async () => {
    const state = await stateOf(running, device);
    return state.connected && state;
  });
}

/** What the switch of a warehouse offers. */
export const IN_FULL = { stock: offerOf(Stock), streams: offerOf(Streams) };

/**
 * Has a switch that the test plays take an uplink, and offer it the ports of a warehouse, unless
 * `fields` has others.
 */
export async function admit(peer: RawPeer, fields: Fields = {}): Promise<void> {
  await peer.greet();
  peer.send({ t: "ports", epoch: "the first", next: 1, ports: IN_FULL, ...fields });
}

/** For a call that waits for something else than its answer. */
export const PATIENT: CallOptions = { timeout: 60_000 };

/**
 * Calls `<device>.stock`: that of an uplink, such as `warehouse` in a shop, or `stock` itself in the
 * warehouse.
 */
export const stock = (
  { running }: TestRack,
  member: string,
  input?: unknown,
  options?: CallOptions,
  device = "warehouse",
) => running.call(`${device}.stock`, member, input, options);

/** Calls `<device>.streams`: that of an uplink, or `streamer` itself in the warehouse. */
export const streams = (
  { running }: TestRack,
  member: string,
  input?: unknown,
  options?: CallOptions,
  device = "warehouse",
) => running.call(`${device}.streams`, member, input, options);

/** What `consume` says of the stream that it got. */
export interface Consumed {
  total: number;
  chunks: number;
  sum: number;
  deadline: number;
  error: string | null;
}

/** Has the streamer read a stream. */
export const consume = (rack: TestRack, input: unknown, options?: CallOptions) =>
  streams(rack, "consume", input, options) as Promise<Consumed>;

/** Has the streamer make a stream. */
export const produce = (rack: TestRack, input: unknown, options?: CallOptions) =>
  streams(rack, "produce", input, options) as Promise<{
    size: number;
    bytes: ReadableStream<Uint8Array>;
  }>;

/** What the streamer in the warehouse says of its streams. */
export const reportOf = (warehouse: TestRack) =>
  streams(warehouse, "report", undefined, undefined, "streamer") as Promise<{
    produced: number;
    cancelled: string[];
    consumeErrors: string[];
  }>;

/** What has become of the calls of `hold`, and of the stream of `odd`, as the provider has it. */
export const endsOf = (rack: TestRack, device?: string) =>
  stock(rack, "ends", undefined, undefined, device) as Promise<Record<string, string>>;

/** Has the front move some of its stock. Answers how many events it heard until that returned. */
export const move = ({ running }: TestRack, count: number, size?: number) =>
  running.call("front.front", "move", { count, size }, PATIENT) as Promise<number>;

/** The numbers of the events that the front has heard. */
export const heardBy = ({ running }: TestRack) =>
  running.call("front.front", "heard", undefined) as Promise<number[]>;

/** What the front has heard of the connection. */
export const statesOf = ({ running }: TestRack) =>
  running.call("front.front", "states", undefined) as Promise<UplinkState[]>;

/** Waits for what shows that a state is reached, as long as the busiest machine may take for it. */
export const until = <T>(check: () => T | undefined | false | Promise<T | undefined | false>) =>
  waitFor(check, 30_000);

/** The whole numbers from `first` to `last`. */
export const numbers = (first: number, last: number) =>
  Array.from({ length: last - first + 1 }, (_, i) => first + i);

/** The messages that a device has logged at a level, in their order. */
export function said(rec: Recorder, device: string, level: LogEntry["level"]): string[] {
  return rec.logs
    .filter((entry) => entry.device === device && entry.level === level)
    .map(({ message }) => message);
}
