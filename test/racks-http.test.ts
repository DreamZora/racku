/**
 * Tests for `http/v2` across racks: an HTTP panel in one rack, and the devices behind it in another.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#what-crosses
 * @decision .agents/decisions/261226_183908-connected-racks.md#calls
 * @decision .agents/decisions/261226_183908-connected-racks.md#events
 * @decision .agents/decisions/261226_183908-connected-racks.md#while-the-connection-is-down
 * @decision .agents/decisions/261226_183908-connected-racks.md#swaps-resets-and-stops
 * @decision .agents/decisions/261226_183908-connected-racks.md#failure-modes
 * @decision .agents/decisions/261226_183908-connected-racks.md#tests
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readlinkSync } from "node:fs";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { CalledRpcMetrics, ServedRpcMetrics } from "racku";
import { Http } from "racku/std";
import { errorOf, removeDir } from "./fixtures/app.ts";
import { rawConnection, rawStatus, socketTo, UPGRADE_HEADERS } from "./fixtures/net.ts";
import { streamsEnd } from "./fixtures/racks/bytes.ts";
import { type PanelRack, usePanelRacks, visit } from "./fixtures/racks/panels.ts";
import { joinAsUplink, listenAsSwitch, offerOf } from "./fixtures/racks/peer.ts";
import { off, on, proxyTo } from "./fixtures/racks/proxy.ts";
import { admit, numbers, said, until } from "./fixtures/racks/racks.ts";

// Each test starts two racks or three, in up to ten processes.
setDefaultTimeout(60_000);

const racks = usePanelRacks();

const MiB = 1024 * 1024;

const directories: string[] = [];
afterEach(async () => {
  for (const dir of directories.splice(0)) await removeDir(dir);
});

/** Writes a file for the devices to answer with. Its directory goes after the test. */
async function fileOf(name: string, content: string | Uint8Array): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "racku-racks-http-"));
  directories.push(dir);
  const path = join(dir, name);
  await writeFile(path, content);
  return path;
}

/** What has the device answer with a file. */
const askFor = (path: string) => `/web/file?path=${encodeURIComponent(path)}`;

/** What Bun says of how long a body is, for which a small one that streams can go either way. */
const FRAMING = ["content-length", "transfer-encoding"];

/** What a client gets, but for when it came, and how long its body said that it was. */
async function answerOf(response: Response) {
  const headers = [...response.headers].filter(
    ([name]) => name !== "date" && !FRAMING.includes(name),
  );
  const bytes = new Uint8Array(await response.arrayBuffer());
  const body =
    bytes.length > 1_000 ? [bytes.length, Bun.hash(bytes)] : new TextDecoder().decode(bytes);
  return { status: response.status, headers, body };
}

/** The counts of the requests that a device of a rack has served. */
async function requestsTo({ running }: PanelRack, name = "web"): Promise<ServedRpcMetrics> {
  const { devices } = await running.metrics();
  return devices.find(({ device }) => device === name)?.provides.http?.handle as ServedRpcMetrics;
}

/** More than a panel sends whole, and no two parts of it alike. */
const LONG_TEXT = `é€😀 ${numbers(1, 100_000).join(" ")}`;

/** A body without a length, which a client sends in chunks. */
function chunked(text: string): ReadableStream<Uint8Array> {
  let left = new TextEncoder().encode(text);
  return new ReadableStream({
    pull(controller) {
      if (left.length === 0) controller.close();
      else controller.enqueue(left.slice(0, 50_000));
      left = left.slice(50_000);
    },
  });
}

describe("a panel before a device of another rack", () => {
  test("gives a client what a panel beside the device gives it, whatever it asks", async () => {
    const [origin, edge] = await racks.both();
    const echo = (method: string, body?: () => NonNullable<RequestInit["body"]>) => {
      const headers = { host: "localhost", "x-one": "1, 2", cookie: "a=1; b=2" };
      const init = () => ({ method, headers, ...(body === undefined ? {} : { body: body() }) });
      return [200, "/web/echo?a=1&b=%20%2F&a=2", init] as const;
    };
    const asked: (readonly [status: number, path: string, init?: () => RequestInit])[] = [
      echo("GET"),
      echo("OPTIONS"),
      ...["POST", "PUT", "PATCH", "DELETE"].map((method) => echo(method, () => "é€😀 and \0")),
      echo("POST", () => ""),
      echo("POST", () => LONG_TEXT),
      echo("POST", () => chunked("a few bytes")),
      echo("POST", () => chunked(LONG_TEXT)),
      [200, "/web/greeting"],
      [200, "/web/greeting", () => ({ method: "HEAD" })],
      [200, "/web/cookies"],
      [200, "/items/a%20b%2Fc"],
      // One body that the device gives whole, one that it streams, and one that takes its time.
      [200, "/web/download?size=2000000&chunk=50000"],
      [200, "/web/download?size=20000000&chunk=50000"],
      [200, "/web/events?n=5&gap=10"],
      [404, "/web/nowhere"],
      [502, "/web/boom"],
      [502, "/web/refuse?code=WEB_REFUSED"],
      [503, "/web/refuse?code=RACK_OVERLOADED"],
      [504, "/web/refuse?code=RACK_TIMEOUT"],
      [502, "/web/bad-header"],
    ];
    for (const [status, path, init] of asked) {
      const [near, far] = await Promise.all(
        [origin, edge].map(async (rack) => answerOf(await rack.ask(path, init?.()))),
      );
      expect(near?.status).toBe(status);
      expect(far).toEqual(near);
    }
    const sent = await edge.ask("/web/echo", { method: "POST", body: chunked(LONG_TEXT) });
    expect(((await sent.json()) as { body: string }).body).toBe(LONG_TEXT);
    // A body that crosses whole keeps its length.
    expect((await edge.ask("/web/greeting")).headers.get("content-length")).toBe("5");
  });

  test("sends the files that the device names, of which nobody knows the length before the end", async () => {
    const [origin, edge] = await racks.both();
    const large = askFor(await fileOf("large.bin", Buffer.from(LONG_TEXT.repeat(5))));
    const files = [large, askFor(await fileOf("é.html", "<p>é</p>"))];
    for (const path of [...files, askFor(await fileOf("empty.txt", ""))]) {
      for (const method of ["GET", "HEAD"]) {
        const [near, far] = await Promise.all(
          [origin, edge].map(async (rack) => answerOf(await rack.ask(path, { method }))),
        );
        expect(near?.status).toBe(200);
        expect(far).toEqual(near);
      }
    }
    const lengths = [origin, edge].map(async (rack) => {
      const { headers } = await rack.ask(large, { method: "HEAD" });
      return headers.get("content-length");
    });
    expect(await Promise.all(lengths)).toEqual([`${Buffer.byteLength(LONG_TEXT) * 5}`, null]);
    // A client that asks for a part gets that from a file, and all of a stream.
    const digits = askFor(await fileOf("digits.txt", "0123456789"));
    const parts = [origin, edge].map(async (rack) => {
      const part = await rack.ask(digits, { headers: { range: "bytes=2-4" } });
      return [part.status, await part.text()];
    });
    expect(await Promise.all(parts)).toEqual([
      [206, "234"],
      [200, "0123456789"],
    ]);
    await Promise.all([streamsEnd(origin), streamsEnd(edge)]);
  });

  test("says that a file can't be read, and only the log of the rack that has it says which one", async () => {
    const [origin, edge] = await racks.both();
    const path = join(await fileOf("here.txt", "here"), "..", "gone.txt");
    const response = await edge.ask(askFor(path));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      code: "RACK_DEVICE_FAULT",
      message: "the device failed",
    });
    const text = "the file of a response can't be read";
    await until(() => said(origin.rec, "to-panels", "warn").includes(text));
    const data = origin.rec.logs.find(({ message }) => message === text)?.data;
    expect((data as { path: string }).path).toBe(path);
    await until(() => said(edge.rec, "http-panel", "warn").length > 0);
    expect(JSON.stringify(edge.rec.logs)).not.toContain("gone.txt");
  });

  test("holds the device back for a client that reads nothing, which gets all once it reads on", async () => {
    const [origin, edge] = await racks.both({ idleTimeout: 60 });
    const size = 96 * MiB;
    const client = connect(Number(edge.at.port), "127.0.0.1");
    let got = 0;
    client.on("data", (data) => {
      got += data.length;
    });
    const ended = new Promise((resolve) => client.on("close", resolve));
    const head = `GET /web/download?size=${size} HTTP/1.1\r\nHost: localhost`;
    client.write(`${head}\r\nConnection: close\r\n\r\n`);
    await until(() => got > 0);
    client.pause();
    const produced = async () => Number(await (await origin.ask("/web/produced")).text());
    const stopped = await until(async () => {
      const before = await produced();
      await Bun.sleep(200);
      return (await produced()) === before && before;
    });
    expect(stopped).toBeLessThan(size / 2);
    client.resume();
    await ended;
    expect(got).toBeGreaterThan(size);
  });

  test("holds a client back for a device that reads nothing, and answers 504", async () => {
    const size = 8 * MiB;
    const [origin, edge] = await racks.both({ idleTimeout: 1, maxBodySize: size });
    const head = ["POST /web/ignore-body HTTP/1.1", "Host: localhost", `Content-Length: ${size}`];
    const status = await rawStatus(Number(edge.at.port), head, "x".repeat(size));
    expect(status).toStartWith("HTTP/1.1 504");
    const { devices } = await edge.running.metrics();
    const sent = devices.find(({ device }) => device === "http-panel")?.needs.site_web?.handle;
    expect((sent as CalledRpcMetrics).streams?.bytesSent).toBeLessThan(size / 2);
    await Promise.all([streamsEnd(origin), streamsEnd(edge)]);
  });

  test("has the device give up what a client gives up: a call, a stream, and an upload", async () => {
    const [origin, edge] = await racks.both({ idleTimeout: 60 });
    const call = new AbortController();
    const slow = edge.ask("/web/slow", { signal: call.signal }).catch(() => "given up");
    await until(async () => (await requestsTo(origin)).active === 1);
    call.abort();
    expect(await slow).toBe("given up");
    const given = async () => {
      const { active, errors, streams } = await requestsTo(origin);
      return active === 0 && (streams?.open ?? 0) === 0 && [errors, streams?.errors];
    };
    expect(await until(given)).toEqual([{ RACK_CANCELLED: 1 }, undefined]);

    const stream = new AbortController();
    const events = await edge.ask("/web/events?n=100000&gap=10", { signal: stream.signal });
    await events.body?.getReader().read();
    stream.abort();
    expect(await until(given)).toEqual([{ RACK_CANCELLED: 1 }, { RACK_CANCELLED: 1 }]);
    expect(await (await origin.ask("/web/left")).text()).toBe("RACK_CANCELLED");

    const head = "POST /web/upload HTTP/1.1\r\nHost: localhost\r\nContent-Length: 900000\r\n\r\n";
    const upload = await rawConnection(Number(edge.at.port), head + "x".repeat(500_000));
    await until(async () => (await requestsTo(origin)).active === 1);
    upload.close();
    expect(await until(given)).toEqual([{ RACK_CANCELLED: 2 }, { RACK_CANCELLED: 2 }]);
    await Promise.all([streamsEnd(origin), streamsEnd(edge)]);
  });

  test("passes WebSockets both ways, as a panel beside the device does", async () => {
    const [origin, edge] = await racks.both();
    /** What a client gets to see, with the names that differ from panel to panel left out. */
    const talk = async ({ at }: PanelRack) => {
      const open = (name: string) => socketTo(at, `/chat?name=${name}`);
      const refused = await rawStatus(Number(at.port), [
        "GET /chat?refuse HTTP/1.1",
        "Host: localhost",
        ...UPGRADE_HEADERS,
      ]);
      const first = await socketTo(at, "/chat?name=first&protocol=chat", ["other", "chat"]);
      const bytes: number[][] = [];
      first.ws.addEventListener("message", ({ data }) => {
        if (data instanceof ArrayBuffer) bytes.push([...new Uint8Array(data)]);
      });
      first.ws.send("é€😀");
      first.ws.send(new Uint8Array([0, 1, 255]));
      first.ws.send("");
      await until(() => first.messages.length === 4);
      const id = first.messages[0]?.split(" ").at(-1) as string;
      const messages = first.messages.map((text) => text.replace(id, "its id"));
      const closed: number[] = [];
      for (const text of ["bye", "fail", "busy"]) {
        const socket = await open(text);
        socket.ws.send(text);
        closed.push(await socket.closed);
      }
      first.ws.close(4001, "done");
      const left = await until(async () => {
        const state = await (await origin.ask("/chat/state")).json();
        const { closes } = state as { closes: { socket: string; code: number }[] };
        return closes.find(({ socket }) => socket === id)?.code;
      });
      return { refused, protocol: first.ws.protocol, messages, bytes, closed, left };
    };
    const near = await talk(origin);
    expect(near).toMatchObject({
      refused: "HTTP/1.1 403 Forbidden",
      protocol: "chat",
      bytes: [[0, 1, 255]],
      closed: [4000, 1011, 1013],
      left: 4001,
    });
    expect(near.messages[1]).toEndWith(" first: é€😀");
    expect(await talk(edge)).toEqual(near);
  });
});

describe("the devices between a panel and the one behind it", () => {
  test("cost no request, and no message of a WebSocket, as they are swapped", async () => {
    const [origin, edge] = await racks.both({ idleTimeout: 60 });
    const bytes = Buffer.from(LONG_TEXT);
    const clients = await visit(edge, { path: await fileOf("a.bin", bytes), bytes });
    await clients.answers();
    await origin.running.swap("to-panels");
    await clients.answers();
    expect(clients.got()).toEqual({ wrong: [], cut: 0 });

    // As with every cold swap, the streams of an uplink's answers end with its calls. The client knows.
    await edge.running.swap("site");
    await clients.answers();
    await Promise.all([origin.running.swap("to-panels"), edge.running.swap("site")]);
    await clients.answers();
    expect(clients.got().wrong).toEqual([]);

    // What two instances of the device itself say at once comes in any order.
    clients.atOnce(1);
    for (const name of ["web", "chat"]) {
      await clients.answers();
      await origin.running.swap(name);
    }
    await clients.answers();
    expect(await clients.end()).toEqual({ wrong: [], cut: 0 });
  });

  test("lose their connection, and a client hears that its answer isn't whole, and keeps its WebSocket", async () => {
    const origin = await racks.origin({ idleTimeout: 60 });
    await using proxy = await proxyTo(origin.url);
    const edge = await racks.edge(proxy.url, { idleTimeout: 60 });
    const near = await socketTo(origin.at, "/chat?name=near");
    const far = await socketTo(edge.at, "/chat?name=far");
    const slow = edge.ask("/web/slow");
    await until(async () => (await requestsTo(origin)).active === 1);
    const events = await edge.ask("/web/events?n=100000&gap=10");
    const body = events.body?.getReader();
    await body?.read();

    off(proxy);
    const failed = await slow;
    expect([failed.status, await failed.json()]).toEqual([
      503,
      { code: "RACK_LINK_DOWN", message: "the device is unavailable" },
    ]);
    const rest = async () => {
      while ((await body?.read())?.done === false);
      return "ended";
    };
    expect(await rest().catch(() => "broke off")).toBe("broke off");
    // Neither costs the device anything more.
    await until(async () => {
      const { active, streams } = await requestsTo(origin);
      return active === 0 && streams?.open === 0;
    });

    const waiting = edge.ask("/web/greeting");
    near.ws.send("all while it was down");
    await until(() => near.messages.includes("while it was down"));
    on(proxy);
    expect(await (await waiting).text()).toBe("hello");
    far.ws.send("all once it was up");
    await until(() => far.messages.includes("once it was up"));
    expect(far.messages.slice(1)).toEqual(["while it was down", "once it was up"]);
  });
});

describe("two racks that have a panel each", () => {
  test("get only what the device says to a WebSocket of their own, or to all", async () => {
    const origin = await racks.origin();
    const shops = await Promise.all([racks.edge(origin.url), racks.edge(origin.url)]);
    const at = [...shops, shops[0]] as [PanelRack, PanelRack, PanelRack];
    const sockets = await Promise.all(at.map((rack) => socketTo(rack.at, "/chat")));
    const [first, second, third] = sockets as [
      (typeof sockets)[0],
      (typeof sockets)[0],
      (typeof sockets)[0],
    ];
    const ids = sockets.map(({ messages }) => messages[0]?.split(" ").at(-1));
    expect(new Set(ids).size).toBe(3);
    second.ws.send(`to ${ids[0]} for the first`);
    first.ws.send(`to ${ids[1]} for the second`);
    await until(() => [first, second].every(({ messages }) => messages.length === 2));
    second.ws.send("all for all");
    await until(() => sockets.every(({ messages }) => messages.includes("for all")));
    expect(sockets.map(({ messages }) => messages.slice(1))).toEqual([
      ["for the first", "for all"],
      ["for the second", "for all"],
      ["for all"],
    ]);
    // Neither does the end of one concern the others.
    second.ws.send("bye");
    expect(await second.closed).toBe(4000);
    third.ws.send("all for those who stay");
    await until(() =>
      [first, third].every(({ messages }) => messages.at(-1) === "for those who stay"),
    );
    expect(second.messages.at(-1)).toBe("for all");
  });
});

describe("the files of a rack", () => {
  /** Another path of a file, which takes the system some ms to follow. */
  async function longWayTo(file: string): Promise<string> {
    const dir = dirname(file);
    let path = file;
    for (const n of numbers(1, 16)) {
      const next = join(dir, `link-${n}`);
      await symlink(`${dir}/${"links/../".repeat(350)}${basename(path)}`, next);
      path = next;
    }
    await mkdir(join(dir, "links"));
    return path;
  }

  // Only Linux says which files a process has open.
  test.skipIf(process.platform !== "linux")(
    "are open no longer than the connection of the uplink that asked for them",
    async () => {
      const origin = await racks.origin();
      // The switch reads them, in the process of the rack, or in its own.
      const sw = origin.running.status().find(({ name }) => name === "to-panels");
      const fds = `/proc/${sw?.pid ?? process.pid}/fd`;
      const open = (files: string[]) =>
        readdirSync(fds).filter((fd) => {
          try {
            return files.includes(readlinkSync(join(fds, fd)));
          } catch {
            // It has closed since.
            return false;
          }
        }).length;
      const files: string[] = [];
      const input = { method: "GET", headers: [], params: {}, body: null };
      let left = 0;
      for (const round of numbers(1, 12)) {
        const file = await fileOf("file.bin", new Uint8Array(MiB));
        const far = await longWayTo(file);
        using peer = await joinAsUplink(origin.url);
        const ask = (id: number, path: string) => {
          const url = `http://localhost${askFor(path)}`;
          peer.send({ t: "call", id, port: "web", member: "handle", input: { ...input, url } });
        };
        // The answer comes behind what the connections before this one have left to do, though the
        // last of it can take a moment longer.
        ask(1, far);
        await peer.next("result");
        if (open(files.slice(0, -1)) > 0) left++;
        files.push(file);
        // As the connection ends, the switch reads some files, and has yet to open the others.
        for (const id of numbers(2, 21)) ask(id, file);
        for (const id of numbers(22, 41)) ask(id, far);
        const { s } = (await peer.next("result")) as { s: [string, number] };
        if (round % 2 === 0) {
          peer.send({ t: "stream", k: "credit", s: s[1], bytes: 262_144 });
          await peer.next("stream");
        }
        peer.socket.close(1000, "gone");
        await peer.closed;
      }
      // Without an end of its own, one stays open until the garbage collector comes by.
      expect(left).toBeLessThan(3);
      await until(() => open(files) === 0);
    },
  );

  const SECRET = "what no other rack may have";

  test("stay in it when another rack answers with the path of one, alone, beside a stream, or to an upload", async () => {
    const file = await fileOf("own.txt", SECRET);
    await using sw = listenAsSwitch();
    const starting = racks.edge(sw.url, { idleTimeout: 60 });
    const peer = await sw.next();
    await admit(peer, { ports: { web: offerOf(Http), chat: offerOf(Http) } });
    const edge = await starting;
    const value = { status: 200, headers: [["x-one", "1"]], body: { file } };
    const message =
      "web.handle: the other rack answered with the path of a file, which means nothing here";
    const refused = async (response: Response) => {
      expect(response.status).toBe(502);
      const text = await response.text();
      expect(text).not.toContain(SECRET);
      expect(JSON.parse(text)).toEqual({
        code: "RACK_INVALID_OUTPUT",
        message: "the device's answer isn't valid",
      });
    };

    const alone = edge.ask("/web/alone");
    peer.send({ t: "result", id: (await peer.next("call")).id, ok: true, value });
    await refused(await alone);

    const beside = edge.ask("/web/beside");
    peer.send({ t: "result", id: (await peer.next("call")).id, ok: true, value, s: ["more", 7] });
    await refused(await beside);
    expect(await peer.next("stream")).toEqual({
      t: "stream",
      k: "cancel",
      s: 7,
      error: { code: "RACK_INVALID_OUTPUT", message },
    });

    // The client sends no more than half of its body before the answer comes.
    const head = ["POST /web/up HTTP/1.1", "Host: localhost", "Content-Length: 1000000"];
    const begin = `${head.join("\r\n")}\r\n\r\n${"x".repeat(500_000)}`;
    const upload = await rawConnection(Number(edge.at.port), begin);
    const { id, s } = (await peer.next("call")) as { id: number; s: [string, number] };
    expect(s[0]).toBe("body");
    peer.send({ t: "stream", k: "credit", s: s[1], bytes: 262_144 });
    expect(await peer.next("stream")).toMatchObject({ k: "chunk", s: s[1] });
    peer.send({ t: "result", id, ok: true, value });
    await until(() => upload.received().includes("RACK_INVALID_OUTPUT"));
    expect(upload.received()).toStartWith("HTTP/1.1 502");
    expect(upload.received()).not.toContain(SECRET);
    upload.close();
    await streamsEnd(edge);

    // It is the uplink that refuses it, for a device of any kind.
    const given = { method: "GET", url: "http://localhost/", headers: [], params: {}, body: null };
    const direct = errorOf(edge.running.call("site.web", "handle", given));
    peer.send({ t: "result", id: (await peer.next("call")).id, ok: true, value });
    expect(await direct).toMatchObject({ code: "RACK_INVALID_OUTPUT", message });
    expect(JSON.stringify(peer.came)).not.toContain(SECRET);
  });
});
