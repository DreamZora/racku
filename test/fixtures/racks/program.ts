/**
 * Another program than a rack, which speaks plain TCP: one that listens where an uplink connects, at
 * the address of a switch that is away, or between the two; and one that connects to a switch. What
 * it does with a connection is up to the test: it can answer as no switch does, stop anywhere, say
 * nothing, or pass the connection on, and read what crosses.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#failure-modes
 * @decision .agents/decisions/261226_183908-connected-racks.md#tests
 */
import { createHash } from "node:crypto";
import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { UPGRADE_HEADERS } from "../net.ts";
import type { Side } from "./peer.ts";

/** How long a program waits for a connection, or for what comes over one, on the busiest machine. */
const WAIT_MS = 30_000;

/** What ends the head of a request, and of a response. */
const HEAD_ENDS = "\r\n\r\n";

/** Waits for what an event brings, which has been handled before the next look. */
async function waitUntil<T>(what: string, check: () => T | undefined): Promise<T> {
  const until = performance.now() + WAIT_MS;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (performance.now() > until) throw new Error(`no ${what} has come`);
    await Bun.sleep(1);
  }
}

/** One end of a TCP connection. It neither ends nor answers it until the test has it do so. */
export class Tcp {
  /** When the test got it, by `performance.now()`. */
  readonly at = performance.now();
  /** The port of this end. */
  readonly port: number;
  /** All that it has read so far, a character for each byte. */
  read = "";
  /** Resolves once the connection is over at both of its ends. */
  readonly closed: Promise<void>;
  /** The other half of a connection that is passed on, which reads what comes back. */
  other: Tcp | undefined;
  readonly #socket: Socket;
  #ended = false;
  #over = false;

  constructor(socket: Socket) {
    this.#socket = socket;
    this.port = socket.localPort as number;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.closed = promise;
    socket.on("data", (chunk: Buffer) => {
      this.read += chunk.toString("latin1");
    });
    socket.on("end", () => {
      this.#ended = true;
    });
    socket.on("close", () => {
      this.#over = true;
      resolve();
    });
    // A "close" follows each error.
    socket.on("error", () => {});
  }

  /** The head of the request, or of the response, that the other end sends first. */
  head(): Promise<string> {
    return waitUntil("head", () => {
      const end = this.read.indexOf(HEAD_ENDS);
      return end < 0 ? undefined : this.read.slice(0, end);
    });
  }

  write(bytes: Uint8Array | string): void {
    this.#socket.write(bytes);
  }

  /** Ends its side, behind the last bytes. */
  end(bytes: Uint8Array | string = ""): void {
    this.#socket.end(bytes);
  }

  /** Breaks the connection. */
  cut(): void {
    this.#socket.destroy();
  }

  /** Takes the other end's request for a WebSocket, as a server does, and sends bytes behind that. */
  async upgrade(bytes: Uint8Array = new Uint8Array()): Promise<void> {
    const key = /^sec-websocket-key: (.*)$/im.exec(await this.head())?.[1]?.trim();
    const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`);
    const lines = [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept.digest("base64")}`,
    ];
    this.write(Buffer.concat([Buffer.from(lines.join("\r\n") + HEAD_ENDS), bytes]));
  }

  /**
   * Passes the connection on to the port of a URL, with what has come so far. The end of either half
   * is that of the other.
   */
  passOn(url: string): void {
    const port = Number(new URL(url).port);
    const other = new Tcp(connect({ host: "127.0.0.1", port, allowHalfOpen: true }));
    other.write(Buffer.from(this.read, "latin1"));
    this.#pipeTo(other);
    other.#pipeTo(this);
  }

  #pipeTo(other: Tcp): void {
    this.other = other;
    this.#socket.pipe(other.#socket);
    void this.closed.then(() => other.cut());
  }

  /**
   * Resolves once the process at the other end has let go of its socket, and not only said that it
   * sends nothing more: what this end sends after that comes back as an error.
   */
  async dropped(): Promise<void> {
    await waitUntil("end", () => this.#ended || this.#over || undefined);
    await waitUntil("error", () => {
      if (!this.#over) this.#socket.write("\0");
      return this.#over || undefined;
    });
  }
}

/** A program that listens. */
export interface Program extends AsyncDisposable {
  /** Its address, for the `url` of an uplink. */
  readonly url: string;
  /** The connections that it has got so far, in their order. */
  readonly got: readonly Tcp[];
  /** The next connection, in their order. Waits for it for 30 s at most. */
  next(): Promise<Tcp>;
  /** Passes each connection that comes from now on to the port of a URL. */
  passOn(url: string): void;
  /** Stops listening. The connections that it has go on. */
  leave(): void;
  /** Stops listening, and breaks its connections. */
  [Symbol.asyncDispose](): Promise<void>;
}

/** Where a program listens, and how. */
export interface ProgramOptions {
  /** A free one by default. One that is in use is tried again and again, until it's free. */
  port?: number;
  /** A certificate and its key, in PEM, with which it speaks TLS itself. */
  tls?: { cert: string; key: string };
}

/** Starts a program at 127.0.0.1. End it with `await using`. */
export async function listenAsProgram({ port = 0, tls }: ProgramOptions = {}): Promise<Program> {
  const got: Tcp[] = [];
  let given = 0;
  let to: string | undefined;
  const take = (socket: Socket) => {
    const connection = new Tcp(socket);
    got.push(connection);
    if (to !== undefined) connection.passOn(to);
  };
  const make = (): Server =>
    tls === undefined
      ? createServer({ allowHalfOpen: true }, take)
      : createTlsServer({ allowHalfOpen: true, ...tls }, take);
  let server: Server;
  for (;;) {
    server = make();
    const listens = await new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(port, "127.0.0.1", () => resolve(true));
    });
    if (listens) break;
    await Bun.sleep(1);
  }
  return {
    url: `${tls === undefined ? "ws" : "wss"}://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    got,
    async next() {
      const next = await waitUntil("connection", () => got[given]);
      given++;
      return next;
    },
    passOn(url) {
      to = url;
    },
    leave: () => void server.close(),
    async [Symbol.asyncDispose]() {
      server.close();
      for (const connection of got) connection.cut();
      await Promise.all(got.map(({ closed }) => closed));
    },
  };
}

/** The request with which a WebSocket begins, with further lines of its head. */
export const upgradeRequest = (...lines: string[]) =>
  ["GET / HTTP/1.1", "Host: 127.0.0.1", ...UPGRADE_HEADERS, ...lines].join("\r\n") + HEAD_ENDS;

/**
 * A WebSocket message of up to 125 bytes as the bytes that carry it, for a program to send whole, or
 * a part of it.
 *
 * @param by Who sends it. Only the side that has connected masks what it sends, here with zeros.
 */
export function frameOf(message: Uint8Array, by: Side): Uint8Array {
  const head = by === "switch" ? [message.length] : [0x80 | message.length, 0, 0, 0, 0];
  return Buffer.concat([Buffer.of(0x82, ...head), message]);
}

/** Connects to the port of a URL by TCP alone, and sends bytes. Resolves once it's connected. */
export function connectByTcp(url: string, bytes: Uint8Array | string = ""): Promise<Tcp> {
  return new Promise((resolve, reject) => {
    const { port } = new URL(url);
    const socket = connect({ host: "127.0.0.1", port: Number(port) }, () => {
      const tcp = new Tcp(socket);
      tcp.write(bytes);
      resolve(tcp);
    });
    socket.once("error", reject);
  });
}
