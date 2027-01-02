/**
 * The racks of the guide to connected racks, docs/guides/connected-racks.md, for its tests: the
 * warehouse and the shop, with the files, the manifests, and the commands that the guide has, so that
 * the two change together. Only the addresses are others: each switch and each panel listens at a free
 * port, and each uplink connects to the one that its test names.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#tests
 */
import { afterEach, beforeEach } from "bun:test";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { RackManifest, RackSpec, StartOptions } from "racku";
import { ROOT, type TempApp, type TestRack, tempApp, useRacks } from "../app.ts";
import { TOKEN } from "./peer.ts";
import type { SwitchRack } from "./racks.ts";

const GUIDE = await Bun.file(join(ROOT, "docs", "guides", "connected-racks.md")).text();

/** The files of the guide that its later parts change, by their paths. */
export const WAREHOUSE = "retail/warehouse/rack.ts";
export const SHOP = "retail/shop/rack.ts";
export const STOCK = "retail/warehouse/devices/stock.ts";
export const TO_SHOPS = "retail/warehouse/devices/to-shops.ts";
export const UPLINK = "retail/shop/devices/warehouse.ts";

/** The addresses that the guide has, in place of which a test has others. */
const SWITCH_PORT = "port: 7000";
const SWITCH_URLS = ["ws://127.0.0.1:7000/", "wss://warehouse.example:7000/"];
const PANEL_PORT = "port: 3000";

/** The code blocks of the guide, without the indentation of a list that has them. */
const BLOCKS = [...GUIDE.matchAll(/^( *)```\w+\n([\s\S]*?)^\1```$/gm)].map(
  ([, indent = "", code = ""]) => code.replaceAll(new RegExp(`^${indent}`, "gm"), ""),
);

/** The files of the guide, by their paths, which are the first line of each. */
export const FILES: ReadonlyMap<string, string> = new Map(
  BLOCKS.flatMap((code) => {
    const path = /^\/\/ (retail\/[\w./-]+\.ts)\n/.exec(code)?.[1];
    return path === undefined ? [] : [[path, code] as const];
  }),
);

/**
 * The code of a block that is no file.
 *
 * @param has A part of it that only this block has.
 * @throws Error when no block has it, or several do.
 */
export function block(has: string): string {
  const [code, ...others] = BLOCKS.filter((code) => code.includes(has));
  if (code === undefined) throw new Error(`the guide has no code with ${has}`);
  if (others.length > 0) throw new Error(`the guide has several pieces of code with ${has}`);
  return code;
}

/**
 * A file of the guide with other code in place of some of its own.
 *
 * @param changes The code that goes, which the file has once, and what comes in its place.
 * @throws Error when the file hasn't some of the code that goes, or has it several times.
 */
export function fileWith(path: string, changes: Record<string, string>): string {
  let code = FILES.get(path) ?? "";
  for (const [from, to] of Object.entries(changes)) {
    const [before, after, ...more] = code.split(from);
    if (after === undefined || more.length > 0)
      throw new Error(`${path} doesn't have once ${from}`);
    code = before + to + after;
  }
  return code;
}

/**
 * A device file of the guide with the default export that a later part of the guide gives it.
 *
 * @param has A part of that piece which no other one has.
 * @param imports What the piece needs beside the imports of the file.
 */
export function deviceWith(path: string, has: string, ...imports: string[]): string {
  const piece = block(has);
  const code = FILES.get(path) ?? "";
  const head = [...imports, code.slice(0, code.indexOf("export default"))].join("\n");
  return head + piece.slice(piece.indexOf("export default"));
}

/** The rows of a table of the guide, each with its cells, by a cell of its head. */
export function table(head: string): string[][] {
  const lines = GUIDE.split("\n");
  const first = lines.findIndex((line) => line.startsWith("| ") && line.includes(`| ${head} |`));
  if (first < 0) throw new Error(`the guide has no table with ${head}`);
  const rows = lines.slice(first + 2);
  return rows
    .slice(
      0,
      rows.findIndex((line) => !line.startsWith("|")),
    )
    .map((line) =>
      line
        .slice(2, -2)
        .split(" | ")
        .map((cell) => cell.trim()),
    );
}

/**
 * The row of a table of the guide whose first cell is a text of a rack, with any text in place of
 * each `<name>` in it.
 *
 * @param head A cell of the table's head.
 * @throws Error when no row is, or several are.
 */
export function rowOf(head: string, text: string): string[] {
  const [row, ...others] = table(head).filter(([cell = ""]) => {
    const parts = cell.slice(1, -1).split(/<\w+>/);
    return new RegExp(`^${parts.map(RegExp.escape).join(".+")}$`).test(text);
  });
  if (row === undefined) throw new Error(`the guide has no row with ${head} for: ${text}`);
  if (others.length > 0) throw new Error(`the guide has several rows with ${head} for: ${text}`);
  return row;
}

/** What the guide says somewhere, in one piece. */
export const says = (text: string): boolean => GUIDE.replaceAll(/\s+/g, " ").includes(text);

/** The devices that a piece of a manifest puts into slots, by their numbers. */
function slotsIn(code: string): Map<string, string> {
  const indent = /^( *)\d+: /m.exec(code)?.[1];
  const slots = new Map<string, string>();
  let slot: string | undefined;
  for (const line of code.split("\n")) {
    if (indent === undefined || !line.startsWith(indent) || line === "") slot = undefined;
    else slot = /^(\d+): /.exec(line.slice(indent.length))?.[1] ?? slot;
    if (slot !== undefined) slots.set(slot, `${slots.get(slot) ?? ""}${line}\n`);
  }
  return slots;
}

/**
 * A manifest of the guide with other pieces of it: those that name slots take the place of what it has
 * there, and the others go beside its slots.
 */
export function manifestWith(path: string, ...pieces: string[]): string {
  const code = FILES.get(path) ?? "";
  const slots = slotsIn(code);
  const beside: string[] = [];
  for (const piece of pieces) {
    const own = slotsIn(piece);
    if (own.size === 0) beside.push(piece);
    for (const [slot, text] of own) slots.set(slot, text);
  }
  const head = code.slice(0, code.indexOf("  slots: {\n"));
  return `${head}  slots: {\n${[...slots.values()].join("")}  },\n${beside.join("")}});\n`;
}

/** The two racks of the guide, in an app of a test's own. */
export interface Retail {
  app: TempApp;
  /**
   * Starts the rack of a manifest, which is that of the guide unless the test has written another one
   * to its path. Each start reads it anew.
   *
   * @param port Where the switch listens, by default at a free port.
   */
  warehouse(options?: StartOptions, port?: number): Promise<SwitchRack>;
  /** @param url The address of the switch. */
  shop(url: string, options?: StartOptions): Promise<TestRack>;
  /** Starts a rack of the test's own, with a directory of the app as its base directory. */
  other(dir: string, spec: RackSpec): Promise<TestRack>;
}

/**
 * Returns what makes an app with the files of the guide, whose racks stop after each test, and which is
 * gone then. Each test has the token of the guide, `SHOPS_TOKEN`, in its environment, as the guide's
 * `.env` sets it. Call it at the top level of a test file.
 */
export function useRetail(): () => Promise<Retail> {
  beforeEach(() => {
    process.env.SHOPS_TOKEN = TOKEN;
  });
  const startRack = useRacks();
  const apps: TempApp[] = [];
  afterEach(async () => {
    delete process.env.SHOPS_TOKEN;
    await Promise.all(apps.splice(0).map((app) => app.remove()));
  });

  let starts = 0;
  /** Starts the rack of a manifest through the switch of `forms.ts`, as `rack start` would. */
  const startFrom = async (app: TempApp, path: string, code: string, options?: StartOptions) => {
    // A copy beside it, since a module is read only once.
    const copy = path.replace(/\.ts$/, `-${++starts}.ts`);
    await app.write(copy, code);
    const file = join(app.dir, copy);
    const loaded = (await import(pathToFileURL(file).href)) as { default: RackManifest };
    const { size, slots, patch, options: own } = loaded.default;
    return startRack(
      { size, slots: Object.fromEntries(slots.map(({ u, spec }) => [u, spec])), patch },
      { baseDir: dirname(file), ...own, ...options },
    );
  };

  return async () => {
    const app = await tempApp();
    apps.push(app);
    for (const [path, code] of FILES) await app.write(path, code);
    return {
      app,
      async warehouse(options, port = 0) {
        const code = (await app.read(WAREHOUSE)).replaceAll(SWITCH_PORT, `port: ${port}`);
        const started = await startFrom(app, WAREHOUSE, code, options);
        const url = started.rec.panelUrl("to-shops").replace(/^http/, "ws");
        return { ...started, url: url.replace("0.0.0.0", "127.0.0.1") };
      },
      async shop(url, options) {
        let code = (await app.read(SHOP)).replaceAll(PANEL_PORT, "port: 0");
        for (const own of SWITCH_URLS) code = code.replaceAll(own, url);
        return startFrom(app, SHOP, code, options);
      },
      other: (dir, spec) => startRack(spec, { baseDir: join(app.dir, dir) }),
    };
  };
}
