/**
 * Runs the two racks of the guide to connected racks, docs/guides/connected-racks.md, as the guide has
 * them, and checks what it says of them: its files, its manifests, and its commands, what comes of
 * each, and the words that it quotes from the logs and the errors. What it says of connected racks in
 * general has tests in racks.test.ts and its neighbors too, which name its sections as well.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#two-devices
 * @decision .agents/decisions/261226_183908-connected-racks.md#contracts
 * @decision .agents/decisions/261226_183908-connected-racks.md#events
 * @decision .agents/decisions/261226_183908-connected-racks.md#the-connection
 * @decision .agents/decisions/261226_183908-connected-racks.md#while-the-connection-is-down
 * @decision .agents/decisions/261226_183908-connected-racks.md#swaps-resets-and-stops
 * @decision .agents/decisions/261226_183908-connected-racks.md#what-an-operator-sees
 * @decision .agents/decisions/261226_183908-connected-racks.md#tests
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { type AddressInfo, connect, type Socket } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { pathToFileURL } from "node:url";
import { type Connector, type ReloadResult, rack, type SlotStatus, slot } from "racku";
import { bench, stub } from "racku/bench";
import { Uplink } from "racku/racks";
import { Http, httpPanel } from "racku/std";
import { DEBOUNCE_MS } from "../src/dev.ts";
import {
  Cli,
  errorOf,
  type TempApp,
  type TestRack,
  useControlDir,
  WINDOWS,
} from "./fixtures/app.ts";
import { certificateOf, freePort } from "./fixtures/net.ts";
import {
  block,
  deviceWith,
  FILES,
  fileWith,
  manifestWith,
  rowOf,
  SHOP,
  STOCK,
  says,
  TO_SHOPS,
  table,
  UPLINK,
  useRetail,
  WAREHOUSE,
} from "./fixtures/racks/guide.ts";
import { joinAsUplink, listenAsSwitch, offerOf, TOKEN } from "./fixtures/racks/peer.ts";
import { off, on, proxyTo } from "./fixtures/racks/proxy.ts";
import {
  admit,
  connected,
  numbers,
  PATIENT,
  said,
  stateOf,
  stock,
  streams,
  until,
  useConnectedRacks,
} from "./fixtures/racks/racks.ts";
import { typecheck } from "./fixtures/typecheck.ts";

// Each test starts two racks or three, in up to eleven processes.
setDefaultTimeout(60_000);

useControlDir();
const commands: Cli[] = [];
// Before the hook of `useRetail()`: Windows removes no directory in which a program still runs.
afterEach(async () => {
  delete process.env.RACKU_TEST_RACKS_CERTS_MS;
  await Promise.all(commands.splice(0).map((command) => command.stop()));
});
const retail = useRetail();
// For its hooks too, by which no silence of a busy machine ends a connection.
const racks = useConnectedRacks();

/** Runs a command of the guide that starts a rack, or talks to one, with this repository's `rack`. */
function run(line: string, cwd: string): Cli {
  const [name, ...args] = line.split(" ");
  expect(name).toBe("rack");
  const command = new Cli(args, cwd);
  commands.push(command);
  return command;
}

/** Runs another command of the guide, with the Bun of the tests as its `bun`. */
async function sh(command: string, cwd: string, env: Record<string, string> = {}): Promise<string> {
  const PATH = `${dirname(process.execPath)}${delimiter}${process.env.PATH}`;
  return await Bun.$`${{ raw: command }}`
    .cwd(cwd)
    .env({ ...process.env, ...env, PATH })
    .text();
}

/** What a rack says of one of its devices. */
const statusOf = ({ running }: TestRack, device: string) =>
  running.status().find(({ name }) => name === device) as SlotStatus;

/** How often the devices above a device have called a member of its stock. */
async function callsOf({ running }: TestRack, member: string, device = "stock"): Promise<number> {
  const { devices } = await running.metrics();
  const counts = devices.find((of) => of.device === device)?.provides.stock?.[member];
  return counts?.kind === "rpc" ? counts.calls : Number.NaN;
}

/**
 * What the log of a switch or an uplink has beside its connections: entries of its listener, among
 * them one that only Windows has, for a port that the rack can't guard, and those of its processes in
 * the form `chassis`.
 */
const ASIDE = /^(listen|process \d|the rack can't guard port )/;

/** The warnings of a warehouse's switch about its connections. */
const warnedBy = ({ rec }: TestRack) =>
  said(rec, "to-shops", "warn").filter((text) => !ASIDE.test(text));

/** How often an uplink has connected, as its log says. */
const openedBy = ({ rec }: TestRack) =>
  said(rec, "warehouse", "info").filter((text) => text.startsWith("connected to ")).length;

/** What the panel of a shop answers with at a path, such as the stock. */
const pageOf = (shop: TestRack, path = "/stock", init?: RequestInit) =>
  fetch(new URL(path, shop.rec.panelUrl()), init);

/** What the shop shows of the stock: how many there are of each item. */
async function shownBy(shop: TestRack): Promise<Record<string, number>> {
  const items = (await (await pageOf(shop)).json()) as { sku: string; count: number }[];
  return Object.fromEntries(items.map(({ sku, count }) => [sku, count]));
}

/** Orders something in the shop, as its customers do. */
const order = (shop: TestRack, name: string, sku: string, count: number) =>
  pageOf(shop, `/orders/${name}`, { method: "PUT", body: JSON.stringify({ sku, count }) });

/** Takes something in the warehouse itself. */
const take = (warehouse: TestRack, name: string, sku: string, count: number) =>
  stock(warehouse, "take", { order: name, sku, count }, undefined, "stock");

/** The shop of the guide with its shelf, and with the orders above it. */
const SHOP_WITH_SHELF = manifestWith(SHOP, block('slot("./devices/shelf.ts")'), block("patch: ["));
/** The shop of the guide, whose uplink doesn't wait for a connection for long. */
const IMPATIENT_SHOP = fileWith(SHOP, { "token:": "wait: 100, token:" });

// @doc docs/guides/connected-racks.md#connecting-two-racks
// @doc docs/guides/connected-racks.md#the-token
test("the racks of the guide start with its commands, and a token that its command makes, and the shop answers with the stock of the warehouse", async () => {
  delete process.env.SHOPS_TOKEN;
  const { app } = await retail();
  const token = (await sh(block("bun -e"), app.dir)).trim();
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  await app.write(".env", block("SHOPS_TOKEN=").replace("<the token>", token));
  const [first = "", second = "", ask, answer = ""] = block("curl").split("\n");
  await app.write(WAREHOUSE, fileWith(WAREHOUSE, { "port: 7000": "port: 0" }));
  const warehouse = run(first, app.dir);
  const [, at = ""] = await warehouse.waitFor(/\[to-shops\] info listening \{"url":"http([^"]+)"/);
  await app.write(SHOP, fileWith(SHOP, { "://127.0.0.1:7000/": at, "port: 3000": "port: 0" }));
  const shop = run(second, app.dir);
  expect(ask).toBe("curl 127.0.0.1:3000/stock");
  const response = await fetch(new URL("/stock", await shop.panelUrl()));
  expect(`# ${await response.text()}`).toBe(answer);
  expect(shop.output).toContain(`[warehouse] info connected to ws${at}`);
  await warehouse.waitFor(/\[to-shops\] info the uplink at 127\.0\.0\.1:\d+ is connected/);
});

// @doc docs/guides/connected-racks.md#connecting-two-racks
test("scanned racks take both devices: the switch as a root, and the uplink for the device that needs it, each with the `config` of its model", async () => {
  const { other } = await retail();
  const there = await other("retail/warehouse", {
    devices: ["./devices"],
    roots: ["to-shops"],
    config: { "to-shops": { port: 0, token: TOKEN } },
  });
  const url = there.rec.panelUrl("to-shops").replace("http", "ws");
  const panel = httpPanel({ port: 0, routes: { "/stock": "web.http" } });
  const here = await other("retail/shop", {
    devices: [slot("./devices/warehouse.ts"), slot("./devices/web.ts"), panel],
    roots: ["http-panel"],
    config: { warehouse: { url, token: TOKEN } },
  });
  expect(await shownBy(here)).toEqual({ bolt: 40, nut: 25 });
});

// @doc docs/guides/connected-racks.md#connecting-two-racks
test("a device above an uplink runs on the bench without another rack, with a stub for each port of the uplink", async () => {
  const { app } = await retail();
  const { Stock } = (await import(
    pathToFileURL(join(app.dir, "retail", "connectors.ts")).href
  )) as { Stock: Connector };
  const items = [{ sku: "bolt", count: 40 }];
  const state = { connected: true, since: 1, reason: null, refused: {}, eventsSince: 1 };
  const warehouse = stub(Stock, { list: () => items });
  await using shelf = await bench(join(app.dir, "retail", "shop", "devices", "shelf.ts"), {
    baseDir: join(app.dir, "retail", "shop"),
    needs: { warehouse, uplink: stub(Uplink, { state: () => state }) },
  });
  const list = () => shelf.call("stock", "list", undefined);
  expect([await list(), await list()]).toEqual([items, items]);
  expect(warehouse.calls).toHaveLength(1);
  state.eventsSince = 2;
  expect(await list()).toEqual(items);
  expect(warehouse.calls).toHaveLength(2);
});

// @doc docs/guides/connected-racks.md#the-token
test("neither rack starts without a token, or with a short one; one from a file serves as well; and with another one they don't connect, as both logs say", async () => {
  const { app, warehouse, shop } = await retail();
  for (const token of [undefined, "x".repeat(31)]) {
    if (token === undefined) delete process.env.SHOPS_TOKEN;
    else process.env.SHOPS_TOKEN = token;
    for (const start of [warehouse, () => shop("ws://127.0.0.1:1/")]) {
      const { code, message } = await errorOf(start());
      expect(code).toBe("RACK_INVALID_CONFIG");
      expect(message).toContain("at least 32 characters");
    }
  }

  const secret = join(app.dir, "shops-token");
  await Bun.write(secret, `${TOKEN}\n`);
  const [, fromFile = ""] = block("// In a manifest:").split("\n");
  const token = fromFile.slice(0, -1).replace('"/run/secrets/shops-token"', JSON.stringify(secret));
  await app.write(WAREHOUSE, fileWith(WAREHOUSE, { "token: process.env.SHOPS_TOKEN": token }));
  const there = await warehouse();
  process.env.SHOPS_TOKEN = TOKEN;
  await connected((await shop(there.url)).running);

  process.env.SHOPS_TOKEN = `${TOKEN} but not quite`;
  const stranger = await shop(there.url);
  const why = "the token of the other rack isn't this one's";
  const refused = await until(() => warnedBy(there)[0]);
  expect(refused).toMatch(new RegExp(`^refused a connection from 127\\.0\\.0\\.1:\\d+: ${why}$`));
  const lost = await until(() => said(stranger.rec, "warehouse", "warn")[0]);
  expect(lost).toBe(`no connection to ${there.url}: it closed with 1008: ${why}`);
  rowOf("What is wrong", `it closed with 1008: ${why}`);
});

/** A rack with all devices of the guide, whose uplink connects to its own switch. */
const ALL_IN_ONE = `import { rack, slot } from "racku";
import { httpPanel } from "racku/std";

const port = Number(process.env.SHOPS_PORT);
const token = process.env.SHOPS_TOKEN;
export default rack("all-in-one", {
  slots: {
    1: slot("./warehouse/devices/stock.ts"),
    2: slot("./warehouse/devices/to-shops.ts", { config: { port, token } }),
    3: slot("./shop/devices/warehouse.ts", { config: { url: \`ws://127.0.0.1:\${port}/\`, token } }),
    4: slot("./shop/devices/web.ts"),
    5: httpPanel({ port: 0, routes: { "/stock": "web.http" } }),
  },
  patch: [["web.stock", "warehouse.stock"]],
});
`;

// @doc docs/guides/connected-racks.md#the-token
test("connected racks work in an executable, which takes the token from its environment, and not from a `.env`", async () => {
  const { app } = await retail();
  const dir = join(app.dir, "retail");
  await app.write("retail/rack.ts", ALL_IN_ONE);
  const environment = { SHOPS_PORT: `${await freePort()}`, SHOPS_TOKEN: TOKEN };
  const compile = new Cli(["compile", "rack.ts", "--outfile", "one"], dir, environment);
  commands.push(compile);
  if ((await compile.exited()) !== 0) throw new Error(compile.output);
  await app.write("retail/.env", `SHOPS_TOKEN=${TOKEN}\n`);

  delete process.env.SHOPS_TOKEN;
  const start = (env: Record<string, string>) => {
    const executable = new Cli([], dir, env, [join(dir, WINDOWS ? "one.exe" : "one")], "console");
    commands.push(executable);
    return executable;
  };
  const without = start({ SHOPS_PORT: environment.SHOPS_PORT });
  expect(await without.exited()).not.toBe(0);
  await without.ended;
  expect(without.output).toContain("at least 32 characters");
  const url = await start(environment).panelUrl();
  expect(await (await fetch(new URL("/stock", url))).json()).toContainEqual({
    sku: "bolt",
    count: 40,
  });
});

/**
 * Makes a certificate for 127.0.0.1 with the command of the guide, in a directory of an app. The
 * command needs a configuration, which OpenSSL has on Linux, on macOS, and in Git Bash. Another one
 * that a test finds on Windows may have none, so it gets one there.
 */
async function certify(app: TempApp, dir: string, name: string): Promise<void> {
  const cwd = join(app.dir, dir);
  await mkdir(cwd, { recursive: true });
  const config = join(app.dir, "openssl.cnf");
  await Bun.write(config, "[ req ]\ndistinguished_name = name\n[ name ]\n");
  const command = block("openssl req")
    .replace("DNS:warehouse.example", "IP:127.0.0.1")
    .replace("CN=warehouse.example", `CN=${name}`);
  await sh(command, cwd, WINDOWS ? { OPENSSL_CONF: config } : {});
}

const NO_OPENSSL = Bun.which("openssl") === null;

// @doc docs/guides/connected-racks.md#beyond-one-machine
// @doc docs/guides/connected-racks.md#whom-the-racks-trust
test.skipIf(NO_OPENSSL)(
  "with the certificate that the command of the guide makes, a shop connects that names it as `ca`, and no other; and a renewed one reaches both racks without a restart, or a call that fails",
  async () => {
    process.env.RACKU_TEST_RACKS_CERTS_MS = "50";
    const { app, warehouse, shop } = await retail();
    await certify(app, "retail/warehouse", "one.example");
    await app.write(WAREHOUSE, manifestWith(WAREHOUSE, block('tls: { cert: "cert.pem"')));
    const beyond = manifestWith(SHOP, block('ca: "warehouse.pem"'));
    await app.write(SHOP, beyond);
    const ca = await app.read("retail/warehouse/cert.pem");
    await app.write("retail/shop/warehouse.pem", ca);
    const there = await warehouse();
    expect(there.url).toStartWith("wss://");
    const here = await shop(there.url);
    await connected(here.running);

    await app.write(SHOP, beyond.replace(/ *ca: .*\n/, ""));
    const without = await shop(there.url);
    const refused = await until(() => said(without.rec, "warehouse", "warn")[0]);
    const why = "TLS handshake failed: self signed certificate";
    expect(refused).toBe(`no connection to ${there.url}: ${why}`);
    rowOf("What is wrong", why);

    await certify(app, "renewed", "two.example");
    await app.write("retail/shop/warehouse.pem", ca + (await app.read("renewed/cert.pem")));
    let going = true;
    const calls = (async () => {
      let count = 0;
      for (; going; count++) await stock(here, "list", undefined, PATIENT);
      return count;
    })();
    for (const file of ["cert.pem", "key.pem"]) {
      await app.write(`retail/warehouse/${file}`, await app.read(`renewed/${file}`));
    }
    await until(() => openedBy(here) === 2);
    going = false;
    expect(await calls).toBeGreaterThan(0);
    expect(await certificateOf(Number(new URL(there.url).port))).toBe("two.example");
    expect(said(here.rec, "warehouse", "warn")).toEqual([]);
  },
);

/** A proxy that ends TLS, and gives a switch what comes as a request of another `Host`. */
async function tlsProxy(app: TempApp, url: string, host: string) {
  const [cert, key] = await Promise.all([app.read("proxy/cert.pem"), app.read("proxy/key.pem")]);
  const sockets = new Set<Socket>();
  const server = createTlsServer({ cert, key }, (from) => {
    const to = connect(Number(new URL(url).port), "127.0.0.1");
    for (const [socket, other] of [
      [from, to],
      [to, from],
    ] as const) {
      sockets.add(socket);
      socket.on("close", () => other.destroy());
      // A "close" follows each error.
      socket.on("error", () => {});
    }
    from.once("data", (head) => {
      to.write(head.toString("latin1").replace(/^Host: .*$/im, `Host: ${host}`), "latin1");
      from.pipe(to);
      to.pipe(from);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `wss://127.0.0.1:${(server.address() as AddressInfo).port}/racks/warehouse`,
    async [Symbol.asyncDispose]() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// @doc docs/guides/connected-racks.md#beyond-one-machine
test.skipIf(NO_OPENSSL)(
  "a proxy that ends TLS serves in front of a switch on loopback, at any path, when it passes on a `Host` with the switch's address, or localhost",
  async () => {
    const { app, warehouse, shop } = await retail();
    const there = await warehouse();
    await certify(app, "proxy", "proxy.example");
    await app.write("retail/shop/warehouse.pem", await app.read("proxy/cert.pem"));
    await app.write(SHOP, manifestWith(SHOP, block('ca: "warehouse.pem"')));
    const { host, port } = new URL(there.url);
    for (const name of [host, `localhost:${port}`]) {
      await using proxy = await tlsProxy(app, there.url, name);
      const here = await shop(proxy.url);
      expect(await stock(here, "list", undefined, PATIENT)).toHaveLength(2);
      await here.running.stop();
    }
    await using proxy = await tlsProxy(app, there.url, "warehouse.example");
    const here = await shop(proxy.url);
    const why = "Expected 101 status code: 403";
    const refused = await until(() => said(here.rec, "warehouse", "warn")[0]);
    expect(refused).toBe(`no connection to ${proxy.url}: ${why}`);
    rowOf("What is wrong", why);
  },
);

// @doc docs/guides/connected-racks.md#what-crosses
// @doc docs/guides/connected-racks.md#cost-and-bounds
// @doc docs/guides/data.md#sharing-buffers
test("each value of the guide's table comes out as the guide says, or fails its call", async () => {
  const { shop } = await racks.both();
  const echo = (value: unknown) => stock(shop, "echo", value, PATIENT);
  const refused = async (value: unknown) => {
    const { code, message } = await errorOf(echo(value));
    expect(code).toBe("RACK_INVALID_INPUT");
    return message;
  };
  const rows: Record<string, () => Promise<void>> = {
    async "An `Error` in a value"() {
      const error = Object.assign(new TypeError("none left", { cause: "a fire" }), { sku: "bolt" });
      const { came } = (await echo({ came: error })) as { came: TypeError };
      expect(came).toBeInstanceOf(TypeError);
      expect([came.name, came.message]).toEqual(["TypeError", "none left"]);
      expect(Object.keys(came)).not.toContain("sku");
      expect(came.cause).toBeUndefined();
    },
    async "An array with holes, or with properties of its own"() {
      const list = Object.assign([1, 2, 3], { sku: "bolt" });
      delete list[1];
      const came = (await echo(list)) as unknown[];
      expect(Object.entries(came)).toEqual([
        ["0", 1],
        ["1", undefined],
        ["2", 3],
      ]);
    },
    async "An object that occurs twice in a value"() {
      const item = { sku: "bolt" };
      const [first, second] = (await echo([item, item])) as object[];
      expect([first, second]).toEqual([item, item]);
      expect(first).not.toBe(second as object);
    },
    async "Two views of one buffer"() {
      const buffer = Uint8Array.of(1, 2, 3, 4).buffer;
      const views = [new Uint8Array(buffer, 0, 2), new Uint8Array(buffer, 2, 2)];
      const came = (await echo(views)) as Uint8Array[];
      expect(came).toEqual(views);
      expect(came.map(({ buffer }) => buffer.byteLength)).toEqual([2, 2]);
      expect(came[0]?.buffer).not.toBe(came[1]?.buffer);
    },
    async "A `SharedArrayBuffer`, a `Blob`, a `RegExp`, and a value that holds itself"() {
      const ring: unknown[] = [];
      ring.push(ring);
      for (const value of [new SharedArrayBuffer(8), new Blob(["bolt"]), /bolt/, ring]) {
        await refused({ value });
      }
    },
    async "A value of more than 64 MiB, or nested about 100 levels deep"() {
      let deep: unknown = "bolt";
      for (let level = 0; level < 100; level++) deep = [deep];
      expect(await refused(deep)).toContain("is more than 100 arrays and maps deep");
      const large = await refused(new Uint8Array(64 * 1024 * 1024));
      expect(large).toContain("takes more than 67108864 bytes");
      expect(await echo("bolt")).toBe("bolt");
    },
  };
  expect(Object.keys(rows)).toEqual(table("In another rack").map(([cell = ""]) => cell));
  for (const check of Object.values(rows)) await check();

  const quoted =
    "the value at .list[1] is an instance of RegExp, which can't cross to another rack";
  expect(says(`such as \`${quoted}\``)).toBe(true);
  expect(await refused({ list: [1, /bolt/] })).toBe(quoted);
});

// @doc docs/guides/connected-racks.md#connecting-two-racks
// @doc docs/guides/connected-racks.md#without-a-connection
test("either rack can start first: the calls of the shop wait for the warehouse, each for its own timeout at most, and once `wait` is over they fail and say why", async () => {
  const { app, warehouse, shop } = await retail();
  const port = await freePort();
  const here = await shop(`ws://127.0.0.1:${port}/`);
  const page = pageOf(here);
  expect((await errorOf(stock(here, "list", undefined, { timeout: 50 }))).code).toBe(
    "RACK_TIMEOUT",
  );
  await until(() => statusOf(here, "warehouse").inFlight === 1);
  await warehouse({}, port);
  expect((await page).status).toBe(200);

  await app.write(SHOP, IMPATIENT_SHOP);
  const nowhere = `ws://127.0.0.1:${await freePort()}/`;
  const alone = await shop(nowhere);
  const { code, message } = await until(async () => {
    const error = await errorOf(stock(alone, "list", undefined, PATIENT));
    // Until the first attempt has failed, which takes about 2 s on Windows, it says another reason.
    return !error.message.includes("hasn't connected yet") && error;
  });
  expect(code).toBe("RACK_LINK_DOWN");
  expect(says(`such as \`${message.replace(nowhere, "ws://127.0.0.1:7000/")}\``)).toBe(true);
  rowOf("What is wrong", message.replace(`no connection to ${nowhere}: `, ""));
});

// @doc docs/guides/connected-racks.md#without-a-connection
test("an order whose connection breaks before its answer comes is asked for once more, and taken once", async () => {
  const { app, warehouse, shop } = await retail();
  await app.write(SHOP, SHOP_WITH_SHELF);
  const there = await warehouse();
  await using proxy = await proxyTo(there.url);
  const here = await shop(proxy.url);
  await connected(here.running);
  // The warehouse takes the order, and the answer stays on its way.
  proxy.hold();
  const answer = order(here, "41", "bolt", 5);
  const bolts = { sku: "bolt", count: 35 };
  const list = () => stock(there, "list", undefined, undefined, "stock") as Promise<unknown[]>;
  await until(async () => Bun.deepEquals((await list())[0], bolts));
  proxy.release();
  proxy.cut();
  expect(await (await answer).json()).toEqual(bolts);
  expect(await callsOf(there, "take")).toBe(2);
  expect((await list())[0]).toEqual(bolts);
});

// @doc docs/guides/connected-racks.md#without-a-connection
test("a rack doesn't start with a device that asks the other rack in `powerOn`, unless a connection comes in time", async () => {
  const { app, warehouse, shop } = await retail();
  const asks = fileWith("retail/shop/devices/web.ts", {
    "powerOn: (ctx) => ({":
      "async powerOn(ctx) {\nawait ctx.ports.stock.list(undefined);\nreturn {",
    "  }),\n});": "};\n},\n});",
  });
  await app.write("retail/shop/devices/web.ts", asks);
  await app.write(SHOP, IMPATIENT_SHOP);
  const { code, message } = await errorOf(shop(`ws://127.0.0.1:${await freePort()}/`));
  expect(code).toBe("RACK_HOOK_FAILED");
  expect(message).toStartWith("web: powerOn failed: no connection to ws://127.0.0.1:");

  await app.write(SHOP, fileWith(SHOP, {}));
  const port = await freePort();
  const starting = shop(`ws://127.0.0.1:${port}/`);
  await warehouse({}, port);
  expect(await shownBy(await starting)).toEqual({ bolt: 40, nut: 25 });
});

// @doc docs/guides/connected-racks.md#keeping-a-copy
test("the shelf reads the stock once, follows its events, serves while the warehouse is away, and reads anew when events may be missing", async () => {
  const { app, warehouse, shop } = await retail();
  await app.write(SHOP, SHOP_WITH_SHELF);
  const there = await warehouse();
  await using proxy = await proxyTo(there.url);
  const here = await shop(proxy.url);
  const { eventsSince } = await connected(here.running);
  expect(await shownBy(here)).toEqual({ bolt: 40, nut: 25 });

  // What an order of this shop changes is there as it returns, and what others change comes too.
  for (const n of numbers(1, 10)) {
    await order(here, `${n}`, "bolt", 1);
    expect(await shownBy(here)).toEqual({ bolt: 40 - n, nut: 25 });
  }
  await take(there, "another shop's", "nut", 5);
  await until(async () => (await shownBy(here)).nut === 20);

  // A connection that breaks costs nothing.
  proxy.cut();
  await until(() => openedBy(here) === 2);
  await take(there, "a third shop's", "nut", 5);
  await until(async () => (await shownBy(here)).nut === 15);
  expect(await stateOf(here.running)).toMatchObject({ connected: true, eventsSince });
  expect(await callsOf(there, "list")).toBe(1);

  await there.running.stop();
  await until(async () => !(await stateOf(here.running)).connected);
  expect(await shownBy(here)).toEqual({ bolt: 30, nut: 15 });
  // The next one has forgotten all orders, as the guide's own does, which keeps them in memory.
  const again = await warehouse({}, Number(new URL(there.url).port));
  await until(async () => (await shownBy(here)).bolt === 40);
  expect((await stateOf(here.running)).eventsSince).toBeGreaterThan(eventsSince as number);
  await shownBy(here);
  expect(await callsOf(again, "list")).toBe(1);
});

// @doc docs/guides/connected-racks.md#keeping-a-copy
test("the shelf keeps what an event has brought when an answer of `list` comes after it that is older", async () => {
  const { app, warehouse, shop } = await retail();
  await app.write(SHOP, SHOP_WITH_SHELF);
  // This stock reads what it answers with, and then waits until an order has changed it.
  const waits = fileWith(STOCK, {
    "const orders =": "const taken = Promise.withResolvers<void>();\nconst orders =",
    "list: () => [...counts].map(([sku, count]) => ({ sku, count })),": `async list() {
        const items = [...counts].map(([sku, count]) => ({ sku, count }));
        await taken.promise;
        return items;
      },`,
    "await ctx.emit.stock.changed({ sku, count: left - count });":
      "await ctx.emit.stock.changed({ sku, count: left - count });\ntaken.resolve();",
  });
  await app.write(STOCK, waits);
  const there = await warehouse();
  const here = await shop(there.url);
  await connected(here.running);
  const shown = shownBy(here);
  await until(async () => (await callsOf(there, "list")) === 1);
  await take(there, "another shop's", "bolt", 5);
  expect(await shown).toEqual({ bolt: 35, nut: 25 });
});

// @doc docs/guides/connected-racks.md#keeping-a-copy
test("the shelf reads the stock once for all who ask before it has it, and again after a read that failed", async () => {
  const { app, warehouse, shop } = await retail();
  await app.write(SHOP, SHOP_WITH_SHELF);
  // This stock waits before each answer, and has none the first time.
  const waits = fileWith(STOCK, {
    "const orders =": "let asked = 0;\nconst orders =",
    "list: () => [...counts].map(([sku, count]) => ({ sku, count })),": `async list() {
        const first = asked++ === 0;
        await Bun.sleep(300);
        if (first) throw new Error("not yet");
        return [...counts].map(([sku, count]) => ({ sku, count }));
      },`,
  });
  await app.write(STOCK, waits);
  const there = await warehouse();
  const here = await shop(there.url);
  await connected(here.running);
  /** What 20 calls at once come to. */
  const ask = async () => {
    const calls = numbers(1, 20).map(() => stock(here, "list", undefined, PATIENT, "shelf"));
    return new Set((await Promise.allSettled(calls)).map(({ status }) => status));
  };
  expect(await ask()).toEqual(new Set(["rejected"]));
  expect(await callsOf(there, "list")).toBe(1);
  expect(await ask()).toEqual(new Set(["fulfilled"]));
  expect(await callsOf(there, "list")).toBe(2);
  expect(await shownBy(here)).toEqual({ bolt: 40, nut: 25 });
  expect(await callsOf(there, "list")).toBe(2);
});

/** A device that says how the connection is, with the code of the guide. */
const BELL = `import { device } from "racku";
import { Uplink } from "racku/racks";

export default device({
  model: "bell",
  needs: { uplink: Uplink },
  powerOn(ctx) {
${block("needs: { uplink: Uplink }`")}
    return {};
  },
});
`;

// @doc docs/guides/connected-racks.md#watching-the-connection
// @doc docs/guides/connected-racks.md#keeping-a-copy
// @doc docs/guides/connected-racks.md#updating-either-rack
test("the port `uplink`, both logs with the entries that the guide lists, `status()`, and `metrics()` say how the connection is", async () => {
  const { app, warehouse, shop } = await retail();
  await app.write("retail/shop/devices/bell.ts", BELL);
  await app.write(SHOP, manifestWith(SHOP, '4: slot("./devices/bell.ts"),'));
  const there = await warehouse();
  await using proxy = await proxyTo(there.url);
  const here = await shop(proxy.url);
  const state = await connected(here.running);
  expect(Object.keys(state).map((key) => `\`${key}\``)).toEqual(
    table("Meaning").map(([cell = ""]) => cell),
  );
  await until(() => statusOf(there, "to-shops").listeners[0]?.webSockets === 1);
  expect(statusOf(here, "warehouse").state).toBe("online");
  await pageOf(here);
  expect(await callsOf(here, "list", "warehouse")).toBe(1);

  // What the guide says of each replacement, of a loss, and of events that the switch has dropped.
  await there.running.swap("to-shops");
  await until(() => openedBy(here) === 2);
  proxy.cut();
  await until(() => openedBy(here) === 3);
  await there.running.restart("to-shops");
  await until(() => openedBy(here) === 4);
  proxy.hold();
  for (const n of numbers(1, 3)) await take(there, `${n}`, `${n}`.repeat(6 * 1024 * 1024), 0);
  proxy.release();
  proxy.cut();
  await until(() => openedBy(here) === 5);
  // A shop with a port that the switch doesn't offer, and one with another token.
  await app.write(
    UPLINK,
    fileWith(UPLINK, { "{ stock: Stock }": "{ stock: Stock, more: Stock }" }),
  );
  await app.write(SHOP, manifestWith(SHOP, 'patch: [["web.stock", "warehouse.stock"]],'));
  process.env.SHOPS_TOKEN = `${TOKEN} but not quite`;
  const stranger = await shop(there.url);
  process.env.SHOPS_TOKEN = TOKEN;
  const wanting = await shop(there.url);
  await connected(wanting.running);

  /** The levels at which each entry of the guide's table has come. */
  const seen = () => {
    const levels: Record<string, string[]> = {};
    for (const { rec } of [there, here, stranger, wanting]) {
      for (const { device = "", level, message } of rec.logs) {
        if (!/^(warehouse|to-shops)$/.test(device) || ASIDE.test(message)) continue;
        const [entry = "", side] = rowOf("Level", message);
        expect(side).toBe(device === "warehouse" ? "the uplink's" : "the switch's");
        levels[entry] = [...new Set([...(levels[entry] ?? []), level])].sort();
      }
    }
    return levels;
  };
  // racks.test.ts and racks-swaps.test.ts show the other two.
  const elsewhere = /^`(left out an event of |events of <url> may be missing)/;
  const listed = Object.fromEntries(
    table("Level")
      .filter(([entry = ""]) => !elsewhere.test(entry))
      .map(([entry, , level = ""]) => [entry, level.match(/info|warn/g)?.sort()]),
  );
  await until(() => Bun.deepEquals(seen(), listed)).catch(() => {});
  expect(seen()).toEqual(listed as Record<string, string[]>);

  await there.running.stop();
  await until(async () => !(await stateOf(here.running)).connected);
  expect(statusOf(here, "warehouse").state).toBe("online");
  const bell = said(here.rec, "bell", "info");
  expect(bell).toContain("the warehouse is away: the switch left the last one");
  expect(bell).toContain("the warehouse is back");
});

// @doc docs/guides/connected-racks.md#watching-the-connection
test("an address that takes the connection and says nothing is given up, with the reason that the guide lists", async () => {
  process.env.RACKU_TEST_RACKS_ATTEMPT_MS = "100";
  const { warehouse, shop } = await retail();
  await using proxy = await proxyTo((await warehouse()).url);
  proxy.stall();
  const here = await shop(proxy.url);
  const lost = await until(() => said(here.rec, "warehouse", "warn")[0]);
  const why = "the switch didn't answer within 100 ms";
  expect(lost).toBe(`no connection to ${proxy.url}: ${why}`);
  rowOf("What is wrong", why.replace("100", "10000"));
});

/** A stream of a test, which writes its pieces as it goes. */
function source(): { stream: ReadableStream<Uint8Array>; write(text: string): void; end(): void } {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  return {
    stream: readable,
    write: (text) => void writer.write(new TextEncoder().encode(text)),
    // The swap of an uplink has ended the stream by then, which the writer learns too.
    end: () => void writer.close().catch(() => {}),
  };
}

/** Sends a stream to the other rack, which sends it back, and reads that a piece at a time. */
async function echoed(shop: TestRack) {
  const { stream, ...up } = source();
  const down = (await streams(shop, "echo", stream, PATIENT)) as ReadableStream<Uint8Array>;
  const reader = down.getReader();
  const read = async () => {
    const { done, value } = await reader.read();
    return done ? undefined : new TextDecoder().decode(value);
  };
  up.write("one");
  expect(await read()).toBe("one");
  return { ...up, read };
}

// @doc docs/guides/connected-racks.md#updating-either-rack
test("a swap of the switch waits for the streams on it, while new calls wait for `wait` at most, and one of the uplink ends them", async () => {
  const warehouse = await racks.warehouse({}, { drainTimeout: 60_000 });
  const shop = await racks.shop(warehouse.url, { wait: 100 });
  await connected(shop.running);
  const first = await echoed(shop);
  const swap = warehouse.running.swap("to-shops");
  const failure = await errorOf(until(async () => void (await stock(shop, "echo", "bolt"))));
  expect(failure.code).toBe("RACK_LINK_DOWN");
  // An attempt to connect again may have failed by then.
  expect(failure.message).toMatch(/: (the switch left the last one|Failed to connect)$/);
  first.write("two");
  expect(await first.read()).toBe("two");
  first.end();
  expect(await first.read()).toBeUndefined();
  await swap;
  await connected(shop.running);

  const second = await echoed(shop);
  await shop.running.swap("warehouse");
  expect((await errorOf(second.read())).code).toBe("RACK_LINK_DOWN");
  await connected(shop.running);
  expect(await stock(shop, "echo", "bolt")).toBe("bolt");
  second.end();
});

/** A device that keeps the events of the other rack, and lists them in place of the stock. */
const LEDGER = `import { device } from "racku";
import { Stock } from "../../connectors.ts";

export default device({
  model: "ledger",
  needs: { warehouse: Stock },
  provides: { stock: Stock },
  powerOn(ctx) {
    const heard: { sku: string; count: number }[] = [];
    ctx.on.warehouse.changed((item) => void heard.push(item));
    return { stock: { list: () => heard, take: (order) => ctx.ports.warehouse.take(order) } };
  },
});
`;

// @doc docs/guides/connected-racks.md#updating-either-rack
test("orders go on while the switch is swapped, and then the uplink: each is taken once, and its event comes once", async () => {
  const { app, warehouse, shop } = await retail();
  await app.write(STOCK, fileWith(STOCK, { '["bolt", 40]': '["bolt", 1_000_000]' }));
  await app.write("retail/shop/devices/ledger.ts", LEDGER);
  await app.write(SHOP, manifestWith(SHOP, '4: slot("./devices/ledger.ts"),'));
  const there = await warehouse();
  const here = await shop(there.url);
  await connected(here.running);
  const ledger = (member: string, input?: unknown) =>
    stock(here, member, input, PATIENT, "ledger") as Promise<unknown>;
  const left: unknown[] = [];
  let going = true;
  const orders = (async () => {
    while (going)
      left.push(await ledger("take", { order: `${left.length}`, sku: "bolt", count: 1 }));
  })();
  const more = async () => {
    const before = left.length;
    await until(() => left.length > before);
  };
  await more();
  await there.running.swap("to-shops");
  await more();
  await here.running.swap("warehouse");
  await more();
  going = false;
  await orders;
  expect(left).toEqual(numbers(1, left.length).map((n) => ({ sku: "bolt", count: 1_000_000 - n })));
  await until(async () => ((await ledger("list")) as unknown[]).length >= left.length);
  expect(await ledger("list")).toEqual(left);
  expect(warnedBy(there)).toEqual([]);
  expect(said(here.rec, "warehouse", "warn")).toEqual([]);
});

/** The shared file with a later version of the contract beside the first. */
const withStock = (version: number) => `${FILES.get("retail/connectors.ts")}
export const Stock${version} = connector("stock/v${version}", { count: rpc(v.string(), v.number()) });
`;
/** The switch of the guide that offers both. */
const TWO_VERSIONS = deviceWith(
  TO_SHOPS,
  "stock2: Stock2 }",
  'import { Stock2 } from "../../connectors.ts";',
);

// @doc docs/guides/connected-racks.md#updating-either-rack
test("a switch that offers two versions of a contract serves the shops of both, and a port that it doesn't offer fails its own calls alone", async () => {
  const { app, warehouse, shop } = await retail();
  await app.write("retail/connectors.ts", withStock(2));
  await app.write(TO_SHOPS, TWO_VERSIONS);
  const both = fileWith(STOCK, {
    "import { Stock }": "import { Stock, Stock2 }",
    "provides: { stock: Stock }": "provides: { stock: Stock, stock2: Stock2 }",
    "  powerOn: (ctx) => ({":
      "  powerOn: (ctx) => ({\nstock2: { count: (sku) => counts.get(sku) ?? 0 },",
  });
  await app.write(STOCK, both);
  const there = await warehouse();
  const old = await shop(there.url);
  const later = fileWith(UPLINK, {
    "import { Stock }": "import { Stock, Stock2 }",
    "{ stock: Stock }": "{ stock: Stock, stock2: Stock2, stock3: Stock2 }",
  });
  await app.write(UPLINK, later);
  const updated = await shop(there.url);
  const count = (port: string) =>
    updated.running.call(`warehouse.${port}`, "count", "nut", PATIENT);
  expect(await count("stock2")).toBe(25);
  expect(await shownBy(old)).toEqual({ bolt: 40, nut: 25 });
  expect(await shownBy(updated)).toEqual({ bolt: 40, nut: 25 });
  const { code, message } = await errorOf(count("stock3"));
  expect(code).toBe("RACK_NO_ROUTE");
  expect(message).toBe("stock3.count: the switch offers no port stock3");
});

// @doc docs/guides/connected-racks.md#updating-either-rack
test("a change of the file that both racks import applies under `rack dev` at `rack ctl reload`", async () => {
  const { app } = await retail();
  await app.write(WAREHOUSE, fileWith(WAREHOUSE, { "port: 7000": "port: 0" }));
  const warehouse = run("rack dev retail/warehouse/rack.ts", app.dir);
  await warehouse.waitFor(/rack warehouse started/);
  let version = 1;
  // Windows says that the directory of the devices has changed as the rack first reads its new files.
  // The reload for that comes right after the start, and may take a change along. Then the next one
  // shows whom it waits for.
  const results = await until(async () => {
    await app.write("retail/connectors.ts", withStock(++version));
    // Longer than the watch waits after a change that it hears of.
    await Bun.sleep(3 * DEBOUNCE_MS);
    const ctl = run("rack ctl reload --dir retail/warehouse", app.dir);
    expect(await ctl.exited()).toBe(0);
    await ctl.ended;
    const reloaded = JSON.parse(ctl.stdout) as ReloadResult[];
    return reloaded.length > 0 && reloaded;
  });
  expect(results.map(({ device, mode }) => [device, mode])).toEqual([
    ["stock", "hot"],
    ["to-shops", "cold"],
  ]);
});

// @doc docs/guides/connected-racks.md#updating-either-rack
test("a reload puts an uplink in the place of a device that has moved to another rack, and the devices above it go on", async () => {
  const { app, warehouse, other } = await retail();
  await app.write("retail/shop/devices/stock.ts", fileWith(STOCK, {}));
  const above = {
    2: slot("./devices/web.ts"),
    3: httpPanel({ port: 0, routes: { "/stock": "web.http" } }),
  };
  const here = await other("retail/shop", { slots: { 1: slot("./devices/stock.ts"), ...above } });
  const there = await warehouse();
  await take(there, "41", "bolt", 5);
  const shown: (number | undefined)[] = [];
  let going = true;
  const visits = (async () => {
    while (going) shown.push((await shownBy(here)).bolt);
  })();
  await until(() => shown.length > 0);
  const uplink = slot("./devices/warehouse.ts", { config: { url: there.url, token: TOKEN } });
  // useRacks() names each rack so, and a rack keeps its name.
  await here.running.reload(rack("test", { slots: { 1: uplink, ...above } }));
  await until(() => shown.at(-1) === 35);
  going = false;
  await visits;
  expect([...new Set(shown)]).toEqual([40, 35]);
  expect(here.running.status().map(({ name }) => name)).toEqual(["warehouse", "web", "http-panel"]);
});

const IMPORTS_HTTP = 'import { Http } from "racku/std";';
/** The switch and the uplink of the guide with the \`http/v2\` port of the warehouse. */
const WITH_HTTP = {
  toShops: deviceWith(TO_SHOPS, "needs: { stock: Stock, http: Http }", IMPORTS_HTTP),
  uplink: deviceWith(UPLINK, "provides: { stock: Stock, http: Http }", IMPORTS_HTTP),
  shop: manifestWith(SHOP, block('"/warehouse/*"')),
};

/** A device with pages: it answers a POST with its body, and a GET with a file, and echoes. */
const PAGES = `import { device, fileResponse } from "racku";
import { Http, httpHandler } from "racku/std";

export default device({
  model: "pages",
  provides: { http: Http },
  powerOn: (ctx) => ({
    http: httpHandler(
      {
        async fetch(request, server) {
          if (server.upgrade(request)) return undefined;
          if (request.method === "GET") return fileResponse(\`\${ctx.baseDir}/rack.ts\`);
          return new Response(\`\${new URL(request.url).pathname}: \${await request.text()}\`);
        },
        websocket: { message: (ws, data) => void ws.send(\`\${data} again\`) },
      },
      ctx.emit.http,
    ),
  }),
});
`;

// @doc docs/guides/connected-racks.md#an-http-panel-in-front-of-another-rack
// @doc docs/guides/http.md#mounting-the-panel
// @doc docs/guides/http.md#requests
// @doc docs/guides/listeners.md#files
test("a panel in front of a device of another rack passes on requests, files, and WebSockets, and answers with 503 once `wait` has passed without a connection", async () => {
  const { app, warehouse, shop } = await retail();
  await app.write("retail/warehouse/devices/pages.ts", PAGES);
  await app.write(TO_SHOPS, WITH_HTTP.toShops);
  await app.write(UPLINK, WITH_HTTP.uplink);
  const manifest = fileWith(WAREHOUSE, {
    '2: slot("./devices/to-shops.ts"':
      '2: slot("./devices/pages.ts"),\n3: slot("./devices/to-shops.ts"',
  });
  await app.write(WAREHOUSE, manifest);
  await app.write(SHOP, WITH_HTTP.shop.replace("token:", "wait: 100, token:"));
  const there = await warehouse();
  const here = await shop(there.url);
  await connected(here.running);
  const things = "/warehouse/things";
  // So long that the panel passes it on as a stream.
  const upload = "bolts and nuts, ".repeat(30_000);
  const posted = await pageOf(here, things, { method: "POST", body: upload });
  expect((await posted.text()) === `${things}: ${upload}`).toBe(true);
  const file = await pageOf(here, things);
  expect(file.headers.get("content-length")).toBeNull();
  expect(await file.text()).toBe(await app.read(WAREHOUSE));

  {
    // Another uplink hears what goes to the browsers of this one.
    using peer = await joinAsUplink(there.url);
    const ws = new WebSocket(new URL(things, here.rec.panelUrl()).href.replace("http", "ws"));
    const came = new Promise((resolve) => {
      ws.addEventListener("message", ({ data }) => resolve(data));
    });
    await new Promise((resolve) => ws.addEventListener("open", resolve));
    ws.send("bolt");
    expect(await came).toBe("bolt again");
    const { port, event, payload } = await peer.next("event");
    expect({ port, event, payload }).toMatchObject({
      port: "http",
      event: "send",
      payload: { data: "bolt again" },
    });
    ws.close();
  }

  await there.running.stop();
  await until(async () => (await pageOf(here, things)).status === 503);
  expect((await pageOf(here)).status).toBe(503);
});

// @doc docs/guides/connected-racks.md#what-crosses
// @doc docs/guides/connected-racks.md#whom-the-racks-trust
// SECURITY.md says the same of an uplink.
test("an uplink passes on an answer that no schema takes, and refuses only one that names a file, which the panel above would send", async () => {
  const { app, shop } = await retail();
  await app.write(UPLINK, WITH_HTTP.uplink);
  await app.write(SHOP, WITH_HTTP.shop);
  await using sw = listenAsSwitch();
  const here = await shop(sw.url);
  const peer = await sw.next();
  const members = { list: "rpc", take: "rpc", changed: "event" } as const;
  await admit(peer, { ports: { stock: { id: "stock/v1", members }, http: offerOf(Http) } });
  const answer = async (value: unknown) => {
    const { id } = await peer.next("call");
    peer.send({ t: "result", id, ok: true, value });
  };

  const list = stock(here, "list", undefined, PATIENT);
  await answer("neither an array nor an item");
  expect(await list).toBe("neither an array nor an item");
  const page = pageOf(here, "/warehouse/things");
  await answer({ status: 200, headers: [], body: { file: join(app.dir, SHOP) } });
  expect((await page).status).toBe(502);
  expect(await (await page).text()).toContain("RACK_INVALID_OUTPUT");
});

/** The shelf of a rack behind another one, with the code that the guide has for it. */
function shelfBehind(): string {
  const [follow = "", ask = ""] = block("beyond ??=").split("\n\n");
  const first = "const { eventsSince: since } = await ctx.ports.uplink.state(undefined);";
  return fileWith("retail/shop/devices/shelf.ts", {
    "uplink: Uplink }": "uplink: Uplink, beyond: Uplink }",
    "(since: number | null)": "(since: string | null)",
    "    ctx.on.warehouse.changed": `${follow}\n    ctx.on.warehouse.changed`,
    [first]: ask,
  });
}

// @doc docs/guides/connected-racks.md#several-racks
test("a copy in the last of three racks goes on without the first one, and is read anew when events went missing on either connection", async () => {
  const { app, warehouse, shop, other } = await retail();
  const imports = ['import { Uplink } from "racku/racks";'];
  await app.write(
    "retail/shop/devices/to-stalls.ts",
    deviceWith(TO_SHOPS, 'model: "to-stalls"', ...imports),
  );
  const switchSlot = '4: slot("./devices/to-stalls.ts", { config: { port: 0, token: "TOKEN" } }),';
  await app.write(SHOP, manifestWith(SHOP, switchSlot.replace("TOKEN", TOKEN)));
  await app.write("retail/stall/devices/shop.ts", deviceWith(UPLINK, 'model: "shop"', ...imports));
  await app.write("retail/stall/devices/shelf.ts", shelfBehind());

  const there = await warehouse();
  await using proxy = await proxyTo(there.url);
  const between = await shop(proxy.url);
  await connected(between.running);
  await using behind = await proxyTo(between.rec.panelUrl("to-stalls").replace("http", "ws"));
  const stall = await other("retail/stall", {
    slots: {
      1: slot("./devices/shop.ts", { config: { url: behind.url, token: TOKEN } }),
      2: slot("./devices/shelf.ts"),
    },
    patch: [
      ["shelf.uplink", "shop.uplink"],
      ["shelf.beyond", "shop.beyond"],
    ],
  });
  const bolts = async () => {
    const items = await stock(stall, "list", undefined, PATIENT, "shelf");
    return (items as { sku: string; count: number }[]).find(({ sku }) => sku === "bolt")?.count;
  };
  const shows = (count: number) => until(async () => (await bolts()) === count);
  await shows(40);
  await take(there, "another shop's", "bolt", 5);
  await shows(35);

  await there.running.stop();
  await until(async () => !(await stateOf(between.running)).connected);
  expect(await bolts()).toBe(35);
  // The next one has forgotten the order, and says so to nobody but the uplink in between.
  const again = await warehouse({}, Number(new URL(there.url).port));
  await shows(40);

  await take(again, "another shop's", "bolt", 1);
  await shows(39);
  off(behind);
  await take(again, "a third shop's", "bolt", 1);
  await between.running.restart("to-stalls");
  on(behind);
  await shows(38);
});

// @doc docs/guides/connected-racks.md#several-racks
test("each of two switches takes the racks that have its own token, and gives them its own ports", async () => {
  const { app, warehouse, shop } = await retail();
  const PARTNERS = "a token that the partners of the warehouse share";
  await app.write(
    "retail/warehouse/devices/to-partners.ts",
    fileWith(TO_SHOPS, { '"to-shops"': '"to-partners"', "stock: Stock": "leftovers: Stock" }),
  );
  const second = `3: slot("./devices/to-partners.ts", { config: { port: 0, token: "${PARTNERS}" } }),`;
  await app.write(WAREHOUSE, manifestWith(WAREHOUSE, second));
  const there = await warehouse();
  const toPartners = there.rec.panelUrl("to-partners").replace("http", "ws");
  expect(await shownBy(await shop(there.url))).toEqual({ bolt: 40, nut: 25 });
  const stranger = await shop(toPartners);
  const refused = await until(() => said(stranger.rec, "warehouse", "warn")[0]);
  expect(refused).toEndWith("the token of the other rack isn't this one's");

  process.env.SHOPS_TOKEN = PARTNERS;
  await app.write(UPLINK, fileWith(UPLINK, { "stock: Stock": "stock: Stock, leftovers: Stock" }));
  await app.write(SHOP, manifestWith(SHOP, 'patch: [["web.stock", "warehouse.leftovers"]],'));
  const partner = await shop(toPartners);
  expect(await shownBy(partner)).toEqual({ bolt: 40, nut: 25 });
  expect((await errorOf(stock(partner, "list"))).code).toBe("RACK_NO_ROUTE");
});

// @doc docs/guides/connected-racks.md#several-racks
test("a call that goes round between two racks goes on after its caller has given up", async () => {
  const { app, other } = await retail();
  const files = {
    "ball.ts": `import { connector, rpc } from "racku";
import * as v from "valibot";
export const Ball = connector("ball/v1", { pass: rpc(v.undefined(), v.undefined()) });`,
    "switch.ts": `import { rackSwitch } from "racku/racks";
import { Ball } from "./ball.ts";
export default rackSwitch({ model: "switch", needs: { ball: Ball } });`,
    "other.ts": `import { uplink } from "racku/racks";
import { Ball } from "./ball.ts";
export default uplink({ model: "other", provides: { ball: Ball } });`,
    "player.ts": `import { device } from "racku";
import { Ball } from "./ball.ts";
export default device({
  model: "player",
  needs: { other: Ball },
  provides: { ball: Ball },
  powerOn: (ctx) => ({
    ball: { pass: (input, { signal }) => ctx.ports.other.pass(input, { signal }) },
  }),
});`,
  };
  for (const [path, code] of Object.entries(files)) await app.write(path, code);
  const ports = [await freePort(), await freePort()] as const;
  const [first, second] = await Promise.all(
    ports.map((port, i) => {
      const url = `ws://127.0.0.1:${ports[1 - i]}/`;
      return other(".", {
        slots: {
          1: slot("./other.ts", { config: { url, token: TOKEN } }),
          2: slot("./player.ts"),
          3: slot("./switch.ts", { config: { port, token: TOKEN } }),
        },
        patch: [["switch.ball", "player.ball"]],
      });
    }),
  );
  if (first === undefined || second === undefined) throw new Error("no racks");
  await Promise.all([first, second].map(({ running }) => connected(running, "other")));
  const passes = async () => {
    const { devices } = await first.running.metrics();
    const pass = devices.find(({ device }) => device === "player")?.provides.ball?.pass;
    return pass?.kind === "rpc" ? pass.calls : Number.NaN;
  };
  const caller = new AbortController();
  const call = first.running.call("player.ball", "pass", undefined, {
    ...PATIENT,
    signal: caller.signal,
  });
  await until(async () => (await passes()) > 10);
  caller.abort();
  expect((await errorOf(call)).code).toBe("RACK_CANCELLED");
  // The players pass the signal on, which goes round behind the call, and never comes up with it.
  const given = await passes();
  await until(async () => (await passes()) > 2 * given + 100);
});

/** What both devices of a rack in between need beside their own imports. */
const IMPORTS_UPLINK = 'import { Uplink } from "racku/racks";';

test("the code of the guide type-checks, each of its later pieces in the file that it is for", async () => {
  const [, tokenFromFile = ""] = block("// In a manifest:").split("\n");
  const variants: Record<string, Record<string, string>> = {
    first: { "retail/shop/devices/bell.ts": BELL },
    token: {
      [WAREHOUSE]: fileWith(WAREHOUSE, {
        "token: process.env.SHOPS_TOKEN": tokenFromFile.slice(0, -1),
      }),
    },
    tls: {
      [WAREHOUSE]: manifestWith(WAREHOUSE, block('tls: { cert: "cert.pem"')),
      [SHOP]: manifestWith(SHOP, block('ca: "warehouse.pem"')),
    },
    shelf: { [SHOP]: SHOP_WITH_SHELF },
    versions: { "retail/connectors.ts": withStock(2), [TO_SHOPS]: TWO_VERSIONS },
    panel: { [TO_SHOPS]: WITH_HTTP.toShops, [UPLINK]: WITH_HTTP.uplink, [SHOP]: WITH_HTTP.shop },
    row: {
      [TO_SHOPS]: deviceWith(TO_SHOPS, 'model: "to-stalls"', IMPORTS_UPLINK),
      [UPLINK]: deviceWith(UPLINK, 'model: "shop", provides', IMPORTS_UPLINK),
    },
  };
  const files = Object.entries(variants).flatMap(([name, changed]) =>
    Object.entries({ ...Object.fromEntries(FILES), ...changed }).map(
      ([path, code]) => [`${name}/${path}`, code] as const,
    ),
  );
  expect(await typecheck(new Map(files))).toBe("");
});
