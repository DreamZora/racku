/**
 * A program that runs a warehouse and a shop, and stops them while calls and streams go on between
 * them. It prints with which code each of these failed, and ends when nothing is left that holds it.
 *
 * Its arguments are the form of the devices, and the rack that stops first.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#swaps-resets-and-stops
 */
import { dirname } from "node:path";
import { type RackHandle, rack, type SlotSpec, slot, start } from "racku";
import { TOKEN } from "./peer.ts";

const [form, first] = process.argv.slice(2) as ["sled" | "chassis", "warehouse" | "shop"];
const device = (path: string, config?: object): SlotSpec => slot(path, { form, config });
const options = { baseDir: dirname(import.meta.dir), drainTimeout: 300 };

let url = "";
const warehouse = await start(
  rack("warehouse", {
    slots: {
      1: device("./racks/devices/stock.ts"),
      2: device("./devices/streamer.ts"),
      3: device("./racks/devices/to-shops.ts", { port: 0, token: TOKEN }),
    },
  }),
  {
    ...options,
    logger({ message, data }) {
      if (message === "listening") url = (data as { url: string }).url.replace(/^http/, "ws");
    },
  },
);
const shop = await start(
  rack("shop", {
    slots: {
      1: device("./racks/devices/warehouse.ts", { url, token: TOKEN }),
      2: device("./racks/devices/front.ts"),
    },
  }),
  { ...options, logger: () => {} },
);

const call = (port: string, member: string, input: unknown) =>
  shop.call(`warehouse.${port}`, member, input, { timeout: 600_000 });
const source = { size: 1e9, chunk: 1_000, delay: 5 };
const { bytes } = (await call("streams", "produce", source)) as { bytes: ReadableStream };
const endless = new ReadableStream({ pull: (stream) => stream.enqueue(new Uint8Array(1_000)) });
const underWay = [
  bytes.pipeTo(new WritableStream()),
  call("streams", "consume", { bytes: endless, delay: 5 }),
  call("stock", "hold", "held"),
].map((end) =>
  end.then(
    () => "no error",
    ({ code }) => code,
  ),
);
await call("stock", "move", { count: 100 });

const racks: RackHandle[] = first === "shop" ? [shop, warehouse] : [warehouse, shop];
for (const running of racks) await running.stop();
console.log(JSON.stringify(await Promise.all(underWay)));
