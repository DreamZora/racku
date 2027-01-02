/**
 * Tests for connected racks over TLS: the certificates that an uplink takes, and those that it
 * refuses; the authorities that it trusts, whatever the environment says; certificates that change
 * while the racks run; and what a program between the two can read.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#the-connection
 * @decision .agents/decisions/261226_183908-connected-racks.md#failure-modes
 * @decision .agents/decisions/261226_183908-connected-racks.md#tests
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { copyFile, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errorOf, FIXTURES, ROOT, removeDir, TEST_FORM, type TestRack } from "./fixtures/app.ts";
import { certificateOf } from "./fixtures/net.ts";
import { type Certificate, fileOf, pemOf, tlsOf } from "./fixtures/racks/certificates.ts";
import { rowOf } from "./fixtures/racks/guide.ts";
import { TOKEN } from "./fixtures/racks/peer.ts";
import { listenAsProgram } from "./fixtures/racks/program.ts";
import {
  connected,
  consume,
  endsOf,
  heardBy,
  move,
  numbers,
  PATIENT,
  produce,
  said,
  stateOf,
  stock,
  type UplinkState,
  until,
  useConnectedRacks,
} from "./fixtures/racks/racks.ts";
import type { Answered, Asked } from "./fixtures/racks/shops.ts";

setDefaultTimeout(60_000);

const racks = useConnectedRacks();

afterEach(() => {
  delete process.env.RACKU_TEST_RACKS_CERTS_MS;
});

/** The reason of an uplink for having no connection, once its first attempt has failed. */
const failureOf = (shop: TestRack) =>
  until(async () => {
    const { connected, reason } = await stateOf(shop.running);
    expect(connected).toBe(false);
    return reason !== "it hasn't connected yet" && (reason as string);
  });

/** The warnings of an uplink, once it has one: its rack can hear of them after what it says itself. */
const warningsOf = ({ rec }: TestRack) =>
  until(() => {
    const warnings = said(rec, "warehouse", "warn");
    return warnings.length > 0 && warnings;
  });

/** What listens with a certificate, and counts the requests that it gets. */
async function serveWith(name: Certificate) {
  const served = { requests: 0, url: "", [Symbol.asyncDispose]: () => server.stop(true) };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: await pemOf(name),
    fetch() {
      served.requests++;
      return new Response("A page.\n");
    },
  });
  served.url = `wss://127.0.0.1:${server.port}/`;
  return served;
}

/** The certificates that an uplink refuses which trusts the first authority, and what it says then. */
const REFUSED: [name: Certificate, cause: RegExp][] = [
  ["expired", /expired/],
  ["early", /not yet valid/],
  ["elsewhere", /does not match|altname/],
  ["strange", /unable to|issuer/],
  ["own", /self.signed/],
];

/** What shops in a process of their own say, with further variables in its environment. */
async function shopsWith(env: Record<string, string>, asked: Omit<Asked, "form">) {
  const form = TEST_FORM === "sled" ? "sled" : "chassis";
  const child = Bun.spawn([process.execPath, join(FIXTURES, "racks", "shops.ts")], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdin: new Blob([JSON.stringify({ form, ...asked })]),
    stdout: "pipe",
  });
  const text = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  return JSON.parse(text) as Answered;
}

describe("a certificate", () => {
  test("lets the uplink in that an authority in `ca` has signed, or that is there itself", async () => {
    const shops = (
      [
        ["one", "ca"],
        ["own", "own"],
      ] as const
    ).map(async ([name, ca]) => {
      const warehouse = await racks.warehouse({ tls: tlsOf(name) });
      const shop = await racks.shop(warehouse.url, { ca: fileOf(ca) });
      await connected(shop.running);
      expect(await stock(shop, "next", 1)).toBe(2);
      expect(await move(shop, 3)).toBe(3);
    });
    await Promise.all(shops);
  });

  test("ends each attempt that doesn't hold, before anything else crosses, and every error says why", async () => {
    const refuse = async (name: Certificate, cause: RegExp, ca?: string) => {
      await using address = await serveWith(name);
      const shop = await racks.shop(address.url, { wait: 0, ...(ca && { ca }) });
      const reason = await failureOf(shop);
      expect(reason).toMatch(cause);
      const text = `no connection to ${address.url}: ${reason}`;
      expect(await warningsOf(shop)).toEqual([text]);
      const error = await errorOf(stock(shop, "next", 1));
      expect([error.code, error.message]).toEqual(["RACK_LINK_DOWN", text]);
      expect(address.requests).toBe(0);
    };
    await Promise.all([
      ...REFUSED.map(([name, cause]) => refuse(name, cause, fileOf("ca"))),
      // Without `ca`, nobody that Bun trusts has signed it.
      refuse("one", /unable to|issuer/),
    ]);
  });

  // @doc docs/guides/connected-racks.md#watching-the-connection
  test("that only one end has is no way in, and the reason is one that the guide lists", async () => {
    const offers = await racks.warehouse({ tls: tlsOf("one") });
    const lacks = await racks.warehouse();
    const plain = racks.shop(offers.url.replace("wss:", "ws:"), { wait: 0 });
    const secure = racks.shop(lacks.url.replace("ws:", "wss:"), { wait: 0, ca: fileOf("ca") });
    for (const shop of await Promise.all([plain, secure])) {
      const [, wrong] = rowOf("What is wrong", await failureOf(shop));
      expect(wrong).toMatch(/the switch has (`tls`|no `tls`)/);
    }
  });

  // @doc docs/guides/connected-racks.md#whom-the-racks-trust
  test("has to hold with NODE_TLS_REJECT_UNAUTHORIZED=0 in the environment, too", async () => {
    const shops: Asked["shops"] = {};
    await using stack = new AsyncDisposableStack();
    for (const [name] of REFUSED) {
      const { url } = stack.use(await serveWith(name));
      shops[name] = { url, ca: fileOf("ca") };
    }
    const url = (shops.expired as { url: string }).url.replace("wss:", "https:");
    const env = { NODE_TLS_REJECT_UNAUTHORIZED: "0" };
    const answered = await shopsWith(env, { shops, url });
    for (const [name, cause] of REFUSED) expect(answered.shops[name]).toMatch(cause);
    // It has any other client of Bun take them all.
    expect(answered.fetched).toBe(200);
  });
});

describe("the authorities that an uplink trusts", () => {
  test("are those in `ca` alone, or without it those of the environment", async () => {
    const warehouse = await racks.warehouse({ tls: tlsOf("one") });
    await using strange = await serveWith("strange");
    const shops: Asked["shops"] = {
      "without-ca": { url: warehouse.url },
      "with-another-ca": { url: warehouse.url, ca: fileOf("strange-ca") },
      "with-its-own-ca": { url: strange.url, ca: fileOf("ca") },
    };
    const url = warehouse.url.replace("wss:", "https:");
    const refused = expect.stringMatching(/unable to|issuer/);
    const dir = await mkdtemp(join(tmpdir(), "racku-test-"));
    try {
      // An authority is found there by the hash of its name, as `openssl x509 -hash` gives it.
      await copyFile(fileOf("ca"), join(dir, "a50152a7.0"));
      const environments: Record<string, string>[] = [
        { NODE_EXTRA_CA_CERTS: fileOf("ca") },
        { SSL_CERT_FILE: fileOf("ca") },
        { SSL_CERT_DIR: dir },
      ];
      const answers = environments.map(async (env) => {
        const answered = await shopsWith(env, { shops, url });
        expect({ env, ...answered }).toEqual({
          env,
          shops: { "without-ca": null, "with-another-ca": refused, "with-its-own-ca": refused },
          fetched: 426,
        });
      });
      await Promise.all(answers);
    } finally {
      await removeDir(dir);
    }
  });

  test("have to be in a file that holds them, which the next attempt reads anew", async () => {
    const warehouse = await racks.warehouse({ tls: tlsOf("one") });
    const dir = await mkdtemp(join(tmpdir(), "racku-test-"));
    try {
      const ca = await Bun.file(fileOf("ca")).text();
      const { key } = await pemOf("one");
      const contents: Record<string, string | undefined> = {
        "missing.pem": undefined,
        "empty.pem": "",
        "key.pem": key,
        "half.pem": ca.slice(0, ca.length / 2),
        "text.pem": "-----BEGIN CERTIFICATE-----\nnone\n-----END CERTIFICATE-----\n",
      };
      await mkdir(join(dir, "folder.pem"));
      const shopWith = (file: string) =>
        racks.shop(warehouse.url, { ca: join(dir, file), wait: 0 });
      const shops = Object.entries(contents).map(async ([file, content]) => {
        const path = join(dir, file);
        if (content !== undefined) await Bun.write(path, content);
        const shop = await shopWith(file);
        const reason = await failureOf(shop);
        expect(reason).toMatch(
          content === undefined ? /^ca can't be read: / : /^ca holds no certificate$/,
        );
        const text = `no connection to ${warehouse.url}: ${reason}`;
        expect(await warningsOf(shop)).toEqual([text]);
        expect((await errorOf(stock(shop, "next", 1))).message).toBe(text);
        // The racks behind this one hear the reason as well.
        expect(reason).not.toContain(file);
        expect(reason).not.toContain(dir);
        await Bun.write(path, ca);
        await connected(shop.running);
      });
      const folder = async () => {
        const reason = await failureOf(await shopWith("folder.pem"));
        expect(reason).toStartWith("ca can't be read: ");
        expect(reason).not.toContain(dir);
      };
      await Promise.all([...shops, folder()]);
    } finally {
      await removeDir(dir);
    }
  });
});

test("an uplink connects through no proxy that the environment names", async () => {
  const plain = await racks.warehouse();
  const secret = await racks.warehouse({ tls: tlsOf("one") });
  await using proxy = await listenAsProgram();
  const through = proxy.url.replace("ws:", "http:");
  const env: Record<string, string> = {};
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
    env[name] = through;
    env[name.toLowerCase()] = through;
  }
  const shops: Asked["shops"] = {
    plain: { url: plain.url },
    secret: { url: secret.url, ca: fileOf("ca") },
  };
  const asked = shopsWith(
    { ...env, NO_PROXY: "", no_proxy: "" },
    { shops, url: plain.url.replace("ws:", "http:") },
  );
  // Any other client of Bun does.
  const fetched = await proxy.next();
  expect(await fetched.head()).toStartWith(`GET ${plain.url.replace("ws:", "http:")} HTTP/1.1`);
  fetched.end("HTTP/1.1 204 No Content\r\n\r\n");
  expect(await asked).toEqual({ shops: { plain: null, secret: null }, fetched: 204 });
  expect(proxy.got).toHaveLength(1);
});

test("certificates that change twice under load cost only the call that outlasts both changes", async () => {
  process.env.RACKU_TEST_RACKS_CERTS_MS = "100";
  const dir = await mkdtemp(join(tmpdir(), "racku-test-"));
  let over = false;
  try {
    const [cert, key, ca] = [join(dir, "cert.pem"), join(dir, "key.pem"), join(dir, "ca.pem")];
    const put = async (name: Certificate) => {
      const pem = await pemOf(name);
      await Bun.write(cert, pem.cert);
      await Bun.write(key, pem.key);
    };
    const trust = async (name: "ca" | "strange-ca") =>
      Bun.write(ca, await Bun.file(fileOf(name)).text());
    await put("one");
    await trust("ca");
    const warehouse = await racks.warehouse({ tls: { cert, key } });
    const shop = await racks.shop(warehouse.url, { ca });
    const start = await connected(shop.running);
    const presented = () => certificateOf(Number(new URL(warehouse.url).port));
    /** Waits until new connections get a certificate, and the uplink has one of them. */
    const changed = async (name: Certificate, { since }: UplinkState) => {
      // While the listener changes, there can be none.
      await until(async () => (await presented().catch(() => "")) === `racks ${name}`);
      return until(async () => {
        const state = await connected(shop.running);
        return state.since !== since && state;
      });
    };
    /** Makes a call that the provider holds until the test releases it. */
    const hold = async (key: string) => {
      const answer = stock(shop, "hold", key, PATIENT);
      // It can fail before the test looks.
      answer.catch(() => {});
      await until(async () => (await endsOf(warehouse, "stock"))[key] === "held");
      return { answer };
    };
    const release = (key: string) => stock(warehouse, "release", key, undefined, "stock");

    const calls = numbers(1, 8).map(async (n) => {
      while (!over) expect(await stock(shop, "next", n, PATIENT)).toBe(n + 1);
    });
    const events = Promise.try(async () => {
      let last = 0;
      while (!over) {
        last = (await stock(warehouse, "move", { count: 3 }, PATIENT, "stock")) as number;
        // So that the switch has room for all that come while the uplink is away.
        await Bun.sleep(2);
      }
      return last;
    });
    const once = await hold("across one change");
    const twice = await hold("across both");
    const size = 2 * 1024 * 1024;
    const reader = (await produce(shop, { size, chunk: 50_000 })).bytes.getReader();
    let down = (await reader.read()).value?.length ?? 0;
    const rest = Promise.withResolvers<void>();
    let pieces = 0;
    const upload = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (pieces++ > 0) await rest.promise;
        controller.enqueue(new Uint8Array(50_000));
        if (pieces === 2) controller.close();
      },
    });
    const consumed = consume(shop, { bytes: upload }, PATIENT);

    await put("two");
    const second = await changed("two", start);
    await release("across one change");
    expect(await once.answer).toBe("across one change");
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      down += next.value.length;
    }
    expect(down).toBe(size);
    rest.resolve();
    expect((await consumed).total).toBe(100_000);

    const again = await hold("across the next one");
    // The next certificate has another authority. The uplink reads that for its next connection.
    await trust("strange-ca");
    await put("strange");
    const third = await changed("strange", second);
    expect((await errorOf(twice.answer)).code).toBe("RACK_LINK_DOWN");
    await release("across the next one");
    expect(await again.answer).toBe("across the next one");

    // A certificate without its key changes nothing. On a machine that stands still between the two
    // writes of a pair above, the switch has seen one before.
    const errors = () => said(warehouse.rec, "to-shops", "error");
    const { length } = errors();
    await Bun.write(cert, (await pemOf("three")).cert);
    await until(() => errors().length > length);
    expect(new Set(errors())).toEqual(new Set(["certificates rejected"]));
    expect(await presented()).toBe("racks strange");
    expect((await stateOf(shop.running)).since).toBe(third.since);
    await trust("ca");
    await put("three");
    const { eventsSince } = await changed("three", third);

    over = true;
    await Promise.all(calls);
    const last = await events;
    await until(async () => (await heardBy(shop)).length >= last);
    expect(await heardBy(shop)).toEqual(numbers(1, last));
    expect(eventsSince).toBe(start.eventsSince);
    expect(said(shop.rec, "warehouse", "warn")).toEqual([]);
  } finally {
    over = true;
    await removeDir(dir);
  }
});

test("a program between the racks reads all but the token without TLS, and nothing with it", async () => {
  const value = "a value for the two racks";
  const readBetween = async (config: Record<string, unknown>, ca: Record<string, unknown>) => {
    const warehouse = await racks.warehouse(config);
    await using between = await listenAsProgram();
    between.passOn(warehouse.url);
    const url = between.url.replace("ws:", new URL(warehouse.url).protocol);
    const shop = await racks.shop(url, ca);
    await connected(shop.running);
    expect(await stock(shop, "echo", value)).toBe(value);
    const [it] = between.got;
    return `${it?.read}${it?.other?.read}`;
  };
  const plain = await readBetween({}, {});
  expect(plain).toContain(value);
  expect(plain).not.toContain(TOKEN);
  const secret = await readBetween({ tls: tlsOf("one") }, { ca: fileOf("ca") });
  expect(secret).not.toContain(value);
  expect(secret).not.toContain("HTTP/1.1");
});
