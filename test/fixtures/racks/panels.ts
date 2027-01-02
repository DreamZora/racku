/**
 * Racks with an HTTP panel in one, and the devices behind it in the other: `web` and `chat` are in the
 * origin, whose switch, `to-panels`, offers them, and the edge has an uplink, `site`, which provides
 * both to its panel. The origin has a panel of its own too, which shows what a client gets from a panel
 * beside the device.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#two-devices
 * @decision .agents/decisions/261226_183908-connected-racks.md#tests
 */
import { type StartOptions, slot } from "racku";
import { type HttpPanelConfig, httpPanel } from "racku/std";
import { type TestRack, useRacks } from "../app.ts";
import { socketTo } from "../net.ts";
import { LONG } from "./load.ts";
import { TOKEN } from "./peer.ts";
import { connected, numbers, until, useConnectedRacks } from "./racks.ts";

/** Where the switch and the uplink of these racks are, for `slot()` and `swap()`. */
export const PANELS = "./racks/http";

/** A rack with a panel. */
export interface PanelRack extends TestRack {
  /** The address of its panel. */
  at: URL;
  /** Sends a request to its panel. */
  ask(path: string, init?: RequestInit): Promise<Response>;
}

/** The rack that has the devices. */
export interface OriginRack extends PanelRack {
  /** The address of its switch, for the `url` of an uplink. */
  url: string;
}

type PanelConfig = Partial<HttpPanelConfig>;

/** Starts the racks. `config` goes over the configuration of the rack's panel. */
export interface PanelRacks {
  origin(config?: PanelConfig, options?: StartOptions): Promise<OriginRack>;
  /** Its uplink connects to the switch at `url`. Resolves once it has. */
  edge(url: string, config?: PanelConfig, options?: StartOptions): Promise<PanelRack>;
  /** An origin, and an edge that is connected to it. */
  both(config?: PanelConfig, options?: StartOptions): Promise<[OriginRack, PanelRack]>;
}

const routesTo = (web: string, chat: string) => ({
  "/web/*": web,
  "/items/:id": web,
  "/chat": chat,
  "/chat/*": chat,
});

/**
 * Returns what starts the racks, as `useConnectedRacks()` does, whose waits for the other end hold for
 * them too. Call it at the top level of a test file.
 */
export function usePanelRacks(): PanelRacks {
  useConnectedRacks();
  const startRack = useRacks();
  const withPanel = (rack: TestRack): PanelRack => {
    const at = new URL(rack.rec.panelUrl("http-panel"));
    return { ...rack, at, ask: (path, init) => fetch(new URL(path, at), init) };
  };
  const racks: PanelRacks = {
    async origin(config, options) {
      const slots = {
        1: slot("./devices/web.ts"),
        2: slot("./devices/chat.ts"),
        3: slot(`${PANELS}/to-panels.ts`, { config: { port: 0, token: TOKEN } }),
        4: httpPanel({ port: 0, routes: routesTo("web.http", "chat.http"), ...config }),
      };
      const patch: [string, string][] = [
        ["to-panels.web", "web.http"],
        ["to-panels.chat", "chat.http"],
      ];
      const rack = await startRack({ slots, patch }, { ...LONG, ...options });
      const url = rack.rec.panelUrl("to-panels").replace(/^http/, "ws");
      return { ...withPanel(rack), url };
    },
    async edge(url, config, options) {
      const slots = {
        1: slot(`${PANELS}/site.ts`, { config: { url, token: TOKEN, wait: 60_000 } }),
        2: httpPanel({ port: 0, routes: routesTo("site.web", "site.chat"), ...config }),
      };
      const rack = await startRack({ slots }, { ...LONG, ...options });
      await connected(rack.running, "site");
      return withPanel(rack);
    },
    async both(config, options) {
      const origin = await racks.origin(config, options);
      return [origin, await racks.edge(origin.url, config, options)];
    },
  };
  return racks;
}

/** What clients of a panel have got. */
export interface Got {
  /** What went wrong, each in words. */
  wrong: string[];
  /** How many bodies broke off after their head, so that the client knows that they aren't whole. */
  cut: number;
}

/** Clients of a panel, which ask it for something, or talk to the device, all the time. */
export interface Visits {
  /** Waits until each of them has had an answer to something that it asked from now on. */
  answers(): Promise<void>;
  /** How many messages a WebSocket sends from its next round on before it waits for the answers. */
  atOnce(messages: number): void;
  /** Gives the account so far, which then starts anew. */
  got(): Got;
  /** Has them stop, and gives the rest of the account. */
  end(): Promise<Got>;
}

/**
 * Has clients ask a panel for short answers and long ones, upload, and download, and others talk to
 * the device over WebSockets, one of which has the device say things to all of them.
 *
 * @param file A file of the rack that has the devices, for some of them to ask for.
 */
export async function visit(
  { at, ask }: PanelRack,
  file: { path: string; bytes: Uint8Array },
): Promise<Visits> {
  const sockets = await Promise.all(numbers(0, 3).map((i) => socketTo(at, `/chat?name=${i}`)));
  let account: Got = { wrong: [], cut: 0 };
  const rounds: number[] = [];
  const lanes: Promise<void>[] = [];
  let going = true;
  let atOnce = 10;
  /** Goes round again and again. What a round answers with, or fails with, has gone wrong. */
  const go = (what: string, round: (n: number) => Promise<string | undefined>) => {
    const lane = rounds.push(0) - 1;
    const run = async () => {
      for (let n = 0; going; n++) {
        const why = await round(n).catch((error: unknown) => String(error));
        if (why !== undefined) account.wrong.push(`${what}, round ${n}: ${why}`);
        rounds[lane] = n + 1;
      }
    };
    lanes.push(run());
  };
  /** Sends a request, and holds the answer to a text, or to bytes. */
  const hold = async (path: string, init: RequestInit, whole: string | Uint8Array) => {
    const response = await ask(path, init);
    let got: Uint8Array;
    try {
      got = new Uint8Array(await response.arrayBuffer());
    } catch {
      account.cut++;
      return undefined;
    }
    const wanted = typeof whole === "string" ? new TextEncoder().encode(whole) : whole;
    if (response.status === 200 && Buffer.compare(got, wanted) === 0) return undefined;
    const begin = new TextDecoder().decode(got.subarray(0, 200));
    return `${response.status} with ${got.length} bytes: ${begin}`;
  };

  for (const i of numbers(1, 2)) {
    go("a request", (n) => hold(`/items/${i}.${n}`, {}, `{"id":"${i}.${n}"}`));
    // Above the panel's threshold, from which on a body streams.
    const body = new Uint8Array(600_000);
    go("an upload", () => hold("/web/upload", { method: "POST", body }, "600000"));
    const events = numbers(0, 19).map((n) => `data: ${n}\n\n`);
    go("a stream of events", () => hold("/web/events?n=20&gap=2", {}, events.join("")));
    const path = `/web/file?path=${encodeURIComponent(file.path)}`;
    go("a file", () => hold(path, {}, file.bytes));
  }

  /** What was said to all: how much, and what each of the WebSockets has got of it. */
  let said = 0;
  const heard = sockets.map((): string[] => []);
  for (const [i, { ws }] of sockets.entries()) {
    const answers: string[] = [];
    const toAll = heard[i] as string[];
    ws.addEventListener("message", ({ data }) => {
      const answer = / \d: (.*)$/.exec(String(data))?.[1];
      if (answer === undefined) toAll.push(String(data));
      else answers.push(answer);
    });
    if (i === 0) {
      go("what the device says to all", async () => {
        ws.send(`all ${said++}`);
        await until(() => toAll.length === said);
        return undefined;
      });
      continue;
    }
    go("a WebSocket", async (n) => {
      const sent = numbers(1, atOnce).map((k) => `${n}.${k}`);
      for (const text of sent) ws.send(text);
      await until(() => answers.length >= sent.length);
      const got = answers.splice(0);
      return got.join() === sent.join() ? undefined : `sent ${sent}, and got ${got}`;
    });
  }

  const got = () => {
    const before = account;
    account = { wrong: [], cut: 0 };
    return before;
  };
  return {
    async answers() {
      // The round that a lane is in may have begun before.
      const from = rounds.map((n) => n + 2);
      await until(() => rounds.every((n, lane) => n >= (from[lane] as number)));
    },
    atOnce(messages) {
      atOnce = messages;
    },
    got,
    async end() {
      going = false;
      await Promise.all(lanes);
      const all = numbers(0, said - 1).join();
      for (const [i, toAll] of heard.entries()) {
        await until(() => toAll.length >= said);
        if (toAll.join() !== all) account.wrong.push(`WebSocket ${i} got ${toAll} of ${said}`);
      }
      return got();
    },
  };
}
