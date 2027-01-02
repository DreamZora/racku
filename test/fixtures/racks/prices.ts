/**
 * Connected racks that share a contract which changes: a warehouse, whose switch offers its prices
 * beside its stock, and a shop, whose tags show them. An edit gives a device another version of the
 * contract, or has it fail once it has served.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#contracts
 * @decision .agents/decisions/261226_183908-connected-racks.md#a-state-that-another-instance-went-on-from
 */
import { afterEach } from "bun:test";
import { slot } from "racku";
import { FIXTURES, type TempApp, type TestRack, tempApp, useRacks } from "../app.ts";
import { LONG } from "./load.ts";
import { TOKEN } from "./peer.ts";
import { type SwitchRack, useConnectedRacks } from "./racks.ts";

/** A version of the contract, or 0 for a switch or an uplink that has the stock alone. */
type Version = 0 | 1 | 2;

const CONNECTORS = `import { connector, event, rpc } from "racku";
import * as v from "valibot";

const set = rpc(v.number(), v.undefined());
const Price = v.object({ cents: v.number() });

export const Prices1 = connector("test.prices/v1", { set, changed: event(v.number()) });
export const Prices2 = connector("test.prices/v2", { set, changed: event(Price) });

/** What each \`changed\` brought, in their order. */
export const Tags = connector("test.tags/v1", { shown: rpc(v.undefined(), v.array(v.any())) });
`;

/** The ports of a switch or of an uplink. */
const ports = (version: Version) =>
  `{ stock: Stock${version === 0 ? "" : `, prices: Prices${version}`} }`;

/** The uplink of either shop. */
const uplinkOf = (model: string) => (version: Version) =>
  `import { uplink } from "racku/racks";
import { Prices1, Prices2 } from "../connectors.ts";
import { Stock } from "../racks/connectors.ts";

export default uplink({ model: "${model}", provides: ${ports(version)} });
`;

/** The devices, each by the name of its file. */
const DEVICES = {
  prices: (version: Version) => `import { device } from "racku";
import { Prices${version} } from "../connectors.ts";

export default device({
  model: "prices",
  provides: { prices: Prices${version} },
  powerOn: ({ emit }) => ({
    prices: {
      set: (cents) => void emit.prices.changed(${version === 1 ? "cents" : "{ cents }"}),
    },
  }),
});
`,
  "to-shops": (version: Version) => `import { rackSwitch } from "racku/racks";
import { Prices1, Prices2 } from "../connectors.ts";
import { Stock } from "../racks/connectors.ts";

export default rackSwitch({ model: "to-shops", needs: ${ports(version)} });
`,
  /** The uplink of the shop. */
  warehouse: uplinkOf("warehouse"),
  /** The uplink of the kiosk. */
  kiosk: uplinkOf("kiosk"),
  /** What uses the prices: in the shop, those of its uplink. */
  tags: (version: Version) => `import { device } from "racku";
import { Prices${version}, Tags } from "../connectors.ts";

const shown: unknown[] = [];

export default device({
  model: "tags",
  needs: { prices: Prices${version} },
  provides: { tags: Tags },
  powerOn(ctx) {
    ctx.on.prices.changed((price) => void shown.push(price));
    return { tags: { shown: () => shown } };
  },
});
`,
} satisfies Record<string, (version: Version) => string>;

type Device = keyof typeof DEVICES;

/** The same device, whose \`activate\` fails, once the test has said so. */
const failing = (source: string) => `${source.replace("export default", "const real =")}
export default {
  ...real,
  async activate(ctx, scope) {
    await real.activate?.(ctx, scope);
    while (!(await Bun.file(\`\${import.meta.dir}/../fail\`).exists())) await Bun.sleep(5);
    throw new Error("it fails late");
  },
};
`;

/** The racks of one app, whose devices have version 1 until the test edits them. */
export interface PriceRacks {
  /**
   * Gives devices another version, of which one may fail late. A rack takes the edits as it reloads,
   * and replaces the devices together whose contract changes.
   */
  edit(versions: Partial<Record<Device, Version>>, late?: Device): Promise<void>;
  /** Has the device that is to fail late do so. */
  fail(): Promise<void>;
  /** `stock`; `prices`; the switch, `to-shops`; and above it `tags` of its own. */
  warehouse(): Promise<SwitchRack>;
  /** Its uplink, `warehouse`, connects to the switch at `url`; above it, `front` and `tags`. */
  shop(url: string): Promise<TestRack>;
  /** A shop without tags, whose uplink, `kiosk`, has the stock alone until the test edits it. */
  kiosk(url: string): Promise<TestRack>;
}

/**
 * Returns what makes an app and its racks, which end with the test, as `useConnectedRacks()` does.
 * Call it at the top level of a test file.
 */
export function usePriceRacks(): () => Promise<PriceRacks> {
  useConnectedRacks();
  const startRack = useRacks();
  const apps: TempApp[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.remove()));
  });
  return async () => {
    const app = await tempApp(
      ["racks/connectors.ts", "racks/devices/stock.ts", "racks/devices/front.ts"],
      FIXTURES,
    );
    apps.push(app);
    await app.write("connectors.ts", CONNECTORS);
    const edit: PriceRacks["edit"] = async (versions, late) => {
      for (const [name, version] of Object.entries(versions)) {
        const source = DEVICES[name as Device](version);
        await app.write(`devices/${name}.ts`, name === late ? failing(source) : source);
      }
    };
    await edit({ prices: 1, "to-shops": 1, warehouse: 1, kiosk: 0, tags: 1 });
    const options = { ...LONG, baseDir: app.dir };
    return {
      edit,
      fail: () => app.write("fail", ""),
      async warehouse() {
        const slots = {
          1: slot("./racks/devices/stock.ts"),
          2: slot("./devices/prices.ts"),
          3: slot("./devices/to-shops.ts", { config: { port: 0, token: TOKEN } }),
          4: slot("./devices/tags.ts"),
        };
        const rack = await startRack({ slots }, options);
        return { ...rack, url: rack.rec.panelUrl("to-shops").replace(/^http/, "ws") };
      },
      shop(url) {
        const slots = {
          1: slot("./devices/warehouse.ts", { config: { url, token: TOKEN } }),
          2: slot("./racks/devices/front.ts"),
          3: slot("./devices/tags.ts"),
        };
        return startRack({ slots }, options);
      },
      kiosk(url) {
        const slots = {
          1: slot("./devices/kiosk.ts", { config: { url, token: TOKEN } }),
          2: slot("./racks/devices/front.ts"),
        };
        return startRack({ slots }, options);
      },
    };
  };
}
