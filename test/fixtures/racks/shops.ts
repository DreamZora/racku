/**
 * Shops in a process of their own, since Bun reads some variables of its environment only as it
 * starts. It reads what it is asked as JSON from its standard input, starts an uplink for each shop,
 * and waits until each is connected, or has failed to. Then it writes what it answers as JSON.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#tests
 */
import { join } from "node:path";
import { rack, type SlotSpec, slot, start } from "racku";
import type { Form } from "../forms.ts";
import { TOKEN } from "./peer.ts";
import type { UplinkState } from "./racks.ts";

/** What the process is asked. */
export interface Asked {
  /** The form of its devices. */
  form: Form;
  /** What the configuration of each shop's uplink has beside the token, by the shop's name. */
  shops: Record<string, { url: string; ca?: string }>;
  /** What it fetches itself. */
  url: string;
}

/** What it answers. */
export interface Answered {
  /** Why each shop has no connection, by its name, or `null` for one that has. */
  shops: Record<string, string | null>;
  /** The status that `fetch()` got, which goes by the same variables, or the code of its error. */
  fetched: number | string;
}

if (import.meta.main) {
  const { form, shops, url } = (await Bun.stdin.json()) as Asked;
  const slots: Record<number, SlotSpec> = {};
  for (const [i, [name, config]] of Object.entries(shops).entries()) {
    const options = { name, form, config: { token: TOKEN, ...config } };
    slots[i + 1] = slot("./racks/devices/warehouse.ts", options);
  }
  const baseDir = join(import.meta.dir, "..");
  const running = await start(rack("shops", { slots }), { baseDir, logger: () => {} });
  const answered: Answered = { shops: {}, fetched: 0 };
  for (const name of Object.keys(shops)) {
    let state: UplinkState;
    do {
      await Bun.sleep(5);
      state = (await running.call(`${name}.uplink`, "state", undefined)) as UplinkState;
    } while (state.reason === "it hasn't connected yet");
    answered.shops[name] = state.reason;
  }
  answered.fetched = await fetch(url).then(
    ({ status }) => status,
    (error: { code: string }) => error.code,
  );
  await running.stop();
  process.stdout.write(JSON.stringify(answered));
}
