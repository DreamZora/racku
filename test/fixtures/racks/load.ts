/**
 * Connected racks under load: a warehouse that takes orders, and a shop whose clerk, and whose
 * callers, place them all the time. An account at the end says which orders failed, ran twice, or
 * never ran though they were answered, and which events didn't come, or not once and in order.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#tests
 */
import { RackError, type StartOptions, slot } from "racku";
import { type TestRack, useRacks } from "../app.ts";
import { TOKEN } from "./peer.ts";
import { connected, PATIENT, type SwitchRack, stateOf, until, useConnectedRacks } from "./racks.ts";

/** Where the devices of these racks are, for `slot()` and `swap()`. */
export const LOAD = "./racks/load";

/**
 * The waits of racks in which nothing may fail for want of time: each is longer than any machine of
 * the tests takes for a swap.
 */
export const LONG: StartOptions = {
  callTimeout: 60_000,
  hookTimeout: 60_000,
  drainTimeout: 60_000,
};

type Config = Record<string, unknown>;

/** Starts the racks. `config` goes over the configuration that their switch or uplink gets. */
export interface LoadedRacks {
  /** `orders`, of which one of its own comes every 5 ms; `streamer`; and the switch, `to-shops`. */
  warehouse(config?: Config, options?: StartOptions): Promise<SwitchRack>;
  /** Its uplink, `warehouse`, connects to the switch at `url`; `clerk` is above it. */
  shop(url: string, config?: Config, options?: StartOptions): Promise<TestRack>;
  /** A warehouse, and a shop that is connected to it. */
  both(options?: StartOptions): Promise<{ warehouse: SwitchRack; shop: TestRack }>;
}

/**
 * Returns what starts the racks, as `useConnectedRacks()` does, whose waits for the other end hold
 * for them too. Call it at the top level of a test file.
 */
export function useLoadedRacks(): LoadedRacks {
  useConnectedRacks();
  const startRack = useRacks();
  const racks: LoadedRacks = {
    async warehouse(config, options) {
      const slots = {
        1: slot(`${LOAD}/orders.ts`, { config: { every: 5 } }),
        2: slot("./devices/streamer.ts"),
        3: slot(`${LOAD}/to-shops.ts`, { config: { port: 0, token: TOKEN, ...config } }),
      };
      const rack = await startRack({ slots }, { ...LONG, ...options });
      return { ...rack, url: rack.rec.panelUrl("to-shops").replace(/^http/, "ws") };
    },
    shop(url, config, options) {
      const slots = {
        1: slot(`${LOAD}/warehouse.ts`, { config: { url, token: TOKEN, wait: 60_000, ...config } }),
        2: slot(`${LOAD}/clerk.ts`),
      };
      return startRack({ slots }, { ...LONG, ...options });
    },
    async both(options) {
      const warehouse = await racks.warehouse({}, options);
      const shop = await racks.shop(warehouse.url, {}, options);
      await connected(shop.running);
      return { warehouse, shop };
    },
  };
  return racks;
}

/** What became of the orders of a load, and of their events. */
export interface Account {
  /** How many orders were answered. */
  answered: number;
  /** How many failed, by the code and the message. */
  failed: Record<string, number>;
  /**
   * What may never be, each in words: an order that ran twice, or was answered and never ran; an
   * event that came twice, or after a later one; and one that never came, though the uplink says
   * that none has gone missing since.
   */
  wrong: string[];
  /** The numbers of the events that never came. */
  missing: number[];
  /**
   * How many orders of the clerk were answered before it had heard of them, which happens only while
   * the switch leaves a connection, or the clerk itself is replaced.
   */
  unheard: number;
}

/** Callers that place orders all the time. */
export interface Load {
  /** Waits until so many more orders have been answered. */
  answers(more: number): Promise<void>;
  /** Has the callers stop, each with the order that it has under way, and gives the account. */
  end(): Promise<Account>;
}

/** An order, as the provider has it. */
interface Placed {
  id: string;
  at: number;
}

/** The loads so far, so that no two orders have one id. */
let loads = 0;

/** What an order with this number in its caller's row asks for: most are short, some take a while. */
const ORDERS = [{}, { ms: 2 }, {}, { size: 20_000 }, { ms: 10 }, {}, { size: 200 }] as const;

/**
 * Has callers place orders, each the next one once it has the answer to the one before, until the
 * load's end. Half of them call the clerk, and half the uplink, from outside the rack.
 */
export async function load(
  { warehouse, shop }: { warehouse: TestRack; shop: TestRack },
  callers = 16,
): Promise<Load> {
  const name = `load ${++loads}`;
  const failed: Record<string, number> = {};
  /** The number that each answered order got. */
  const numbers = new Map<string, number>();
  let unheard = 0;
  let on = true;
  const place = async (port: string, order: { id: string }): Promise<number> => {
    const answer = await shop.running.call(port, "place", order, PATIENT);
    const { n, heard } = answer as { n: number; heard?: boolean };
    numbers.set(order.id, n);
    if (heard === false) unheard++;
    return n;
  };
  // All events from that of this order on have to come.
  const first = await place("clerk.clerk", { id: `${name}, the first` });
  const rows = Array.from({ length: callers }, async (_, caller) => {
    const port = caller % 2 === 0 ? "clerk.clerk" : "warehouse.orders";
    for (let row = 0; on; row++) {
      const order = { id: `${name}, ${caller}.${row}`, ...ORDERS[(caller + row) % ORDERS.length] };
      try {
        await place(port, order);
        await Bun.sleep(1);
      } catch (error) {
        const what = error instanceof RackError ? `${error.code}: ${error.message}` : `${error}`;
        failed[what] = (failed[what] ?? 0) + 1;
        // While a device is down, its calls can fail at once.
        await Bun.sleep(10);
      }
    }
  });
  return {
    async answers(more) {
      const enough = numbers.size + more;
      await until(() => numbers.size >= enough);
    },
    async end() {
      on = false;
      await Promise.all(rows);
      // Its event comes behind all that are still on their way, and before its answer.
      const last = await place("clerk.clerk", { id: `${name}, the last` });
      const { eventsSince } = await stateOf(shop.running);
      const heard = (await shop.running.call("clerk.clerk", "heard", undefined)) as number[];
      const all = (await warehouse.running.call("orders.orders", "all", undefined)) as Placed[];
      const wrong: string[] = [];
      const ran = Map.groupBy(all.slice(first - 1, last), ({ id }) => id);
      // Those that the warehouse has placed itself.
      ran.delete("");
      for (const [id, runs] of ran) {
        if (runs.length > 1) wrong.push(`the order ${id} ran ${runs.length} times`);
      }
      for (const [id, n] of numbers) {
        if (all[n - 1]?.id !== id) wrong.push(`the order ${id} got the number ${n} of another one`);
      }
      const came = new Set(heard);
      const missing: number[] = [];
      for (let n = first; n <= last; n++) if (!came.has(n)) missing.push(n);
      for (const n of missing) {
        const unsaid = ((all[n - 1] as Placed).at - (eventsSince ?? 0)) as number;
        if (unsaid > 0)
          wrong.push(`the event ${n} is missing since ${unsaid} ms after eventsSince`);
      }
      for (const [index, n] of heard.entries()) {
        const before = heard[index - 1] ?? 0;
        if (n <= before) wrong.push(`the event ${n} came after ${before}`);
      }
      return { answered: numbers.size, failed, wrong, missing, unheard };
    },
  };
}
