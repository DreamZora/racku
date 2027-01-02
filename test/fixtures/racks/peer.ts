/**
 * The other end of a connection between two racks, which a test plays. It speaks version 1 of the
 * protocol by the words of the decision, and shares no code with `src/racks/` but the MessagePack
 * codec. So it holds both devices to the decision, and can send what neither of them would.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#the-protocol
 * @decision .agents/decisions/261226_183908-connected-racks.md#the-connection
 */
import { createHmac, randomBytes } from "node:crypto";
import type { Connector } from "racku";
import { decode, encode } from "../../../src/ai/msgpack.ts";

/** The token of the racks of a test, and of its peers. */
export const TOKEN = "the token that both racks of a test share";

/** The most bytes of a message in one WebSocket message, behind its first byte. */
const PIECE = 65_536;
/** How long a peer waits for a message, or for a connection, in ms, on the busiest machine too. */
const WAIT_MS = 30_000;

export type Side = "switch" | "uplink";

/**
 * A message as MessagePack has it: a value that MessagePack lacks is the map with the key U+0000
 * that stands for it.
 */
export type Fields = Record<string, unknown>;

/** What stands for `undefined`, such as the input of a call without one. */
export const UNDEFINED = { "\0": ["undefined"] };

/** What a switch says of one of its ports. */
export interface Offer {
  id: string;
  members: Record<string, "rpc" | "event">;
}

/** What an end says as the connection opens. */
export interface Hello {
  v: number;
  nonce: Uint8Array;
}

/** What the end of a side proves itself with, over what both ends have said. */
export function proofOf(side: Side, token: string, uplink: Hello, sw: Hello): Uint8Array {
  const mac = createHmac("sha256", token)
    .update(`racku racks ${side} ${uplink.v} ${sw.v}\n`)
    .update(uplink.nonce)
    .update(sw.nonce);
  return new Uint8Array(mac.digest());
}

/** What is under a peer: a WebSocket, or a session of the test's own. */
export interface RawSocket {
  /** Sends one WebSocket message: a piece of a message, or what no rack sends, such as text. */
  send(data: Uint8Array | string): void;
  close(code: number, reason: string): void;
}

/** The offer of a port in full: the id of its connector, and its members, each with its kind. */
export function offerOf({ id, members }: Connector): Offer {
  const kinds = Object.entries(members).map(([name, { kind }]) => [name, kind]);
  return { id, members: Object.fromEntries(kinds) };
}

/** One end of a connection. It sends nothing of its own accord, not even its hello. */
export class RawPeer implements Disposable {
  readonly side: Side;
  readonly socket: RawSocket;
  /** What {@link RawPeer.sayHello} sends, and its proofs are over. */
  readonly hello: Hello;
  /** The messages that came, in their order, with those before the proofs. */
  readonly came: Fields[] = [];
  /** How the connection has ended, once it has. */
  readonly closed: Promise<{ code: number; reason: string }>;
  #close: (how: { code: number; reason: string }) => void;
  #closed = false;
  #pieces: Uint8Array[] = [];
  /** Where {@link RawPeer.next} goes on in what came. */
  #at = 0;

  /**
   * @param side The side that it plays.
   * @param hello What its hello says other than version 1 and a nonce of its own.
   */
  constructor(side: Side, socket: RawSocket, hello: Partial<Hello> = {}) {
    this.side = side;
    this.socket = socket;
    this.hello = { v: 1, nonce: new Uint8Array(randomBytes(32)), ...hello };
    const { promise, resolve } = Promise.withResolvers<{ code: number; reason: string }>();
    this.closed = promise;
    this.#close = resolve;
  }

  /** Sends a message as it is. */
  send(message: Fields): void {
    this.sendBytes(encode(message));
  }

  /** Sends the bytes of a message in its pieces. */
  sendBytes(bytes: Uint8Array): void {
    for (let at = 0; at === 0 || at < bytes.length; at += PIECE) {
      const more = at + PIECE < bytes.length;
      this.socket.send(Buffer.concat([Buffer.of(more ? 1 : 0), bytes.subarray(at, at + PIECE)]));
    }
  }

  sayHello(): void {
    this.send({ t: "hello", ...this.hello });
  }

  /**
   * Sends its proof, over its own hello and that of the other end.
   *
   * @throws Error when the other end hasn't said hello.
   */
  prove(token = TOKEN): void {
    this.send({ t: "proof", mac: this.#proof(this.side, token) });
  }

  /**
   * Says hello, and takes its turn: an uplink proves itself on the other end's hello, and a switch
   * on the uplink's proof.
   *
   * @throws Error when the other end doesn't prove itself with the token, or not in time.
   */
  async greet(token = TOKEN): Promise<void> {
    this.sayHello();
    if (this.side === "uplink") {
      await this.next("hello");
      this.prove(token);
    }
    const { mac } = await this.next("proof");
    const proof = this.#proof(this.side === "uplink" ? "switch" : "uplink", token);
    if (!(mac instanceof Uint8Array) || Buffer.compare(mac, proof) !== 0) {
      throw new Error("the other end has sent another proof");
    }
    if (this.side === "switch") this.prove(token);
  }

  #proof(side: Side, token: string): Uint8Array {
    const theirs = this.came.find(({ t }) => t === "hello") as unknown as Hello | undefined;
    if (theirs === undefined) throw new Error("the other end hasn't said hello");
    return this.side === "uplink"
      ? proofOf(side, token, this.hello, theirs)
      : proofOf(side, token, theirs, this.hello);
  }

  /**
   * The next message of a kind, after the one that it gave before. It passes over the others, which
   * stay in {@link RawPeer.came}.
   *
   * @throws Error when none has come within 30 s, or before the connection's end.
   */
  async next(kind: string): Promise<Fields> {
    const until = performance.now() + WAIT_MS;
    for (;;) {
      // Before it looks, so that it misses nothing that came just before the end.
      const closed = this.#closed;
      while (this.#at < this.came.length) {
        const message = this.came[this.#at++] as Fields;
        if (message.t === kind) return message;
      }
      if (closed) throw new Error(`the connection ended before a message of the kind ${kind}`);
      if (performance.now() > until) throw new Error(`no message of the kind ${kind} has come`);
      await Bun.sleep(1);
    }
  }

  /** Takes a WebSocket message of the other end. What is under the peer calls it. */
  take(data: Uint8Array): void {
    this.#pieces.push(data.slice(1));
    if (data[0] !== 0) return;
    this.came.push(decode(Buffer.concat(this.#pieces.splice(0))) as Fields);
  }

  /** The connection has ended. What is under the peer calls it. */
  ended(code: number, reason: string): void {
    this.#closed = true;
    this.#close({ code, reason });
  }

  /** Closes the connection as an uplink that is done with it, for which a switch waits as it stops. */
  [Symbol.dispose](): void {
    this.socket.close(1000, "the test is over");
  }
}

/** Connects to a switch as an uplink that the test plays. Resolves once the WebSocket is open. */
export async function connectTo(url: string, hello?: Partial<Hello>): Promise<RawPeer> {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  const socket: RawSocket = {
    send: (data) => ws.send(data),
    close: (code, reason) => ws.close(code, reason),
  };
  const peer = new RawPeer("uplink", socket, hello);
  ws.addEventListener("message", ({ data }) => peer.take(new Uint8Array(data as ArrayBuffer)));
  ws.addEventListener("close", ({ code, reason }) => peer.ended(code, reason));
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error(`no connection to ${url}`)));
  });
  return peer;
}

/**
 * Connects to a switch as an uplink that has proved itself, and takes the events from now on.
 * Resolves once the switch has named its ports.
 */
export async function joinAsUplink(url: string): Promise<RawPeer> {
  const peer = await connectTo(url);
  await peer.greet();
  const { next } = await peer.next("ports");
  peer.send({ t: "open", after: (next as number) - 1 });
  return peer;
}

/** A switch that the test plays, with a {@link RawPeer} for each uplink that connects to it. */
export interface RawSwitch extends AsyncDisposable {
  /** Its address, for the `url` of an uplink. */
  readonly url: string;
  /** The connections so far, in their order. */
  readonly peers: readonly RawPeer[];
  /** The next connection, in their order. Waits for it for 30 s at most. */
  next(): Promise<RawPeer>;
  /** Ends its connections, and stops listening. */
  [Symbol.asyncDispose](): Promise<void>;
}

/** Listens at a free port as a switch that the test plays. End it with `await using`. */
export function listenAsSwitch(): RawSwitch {
  const peers: RawPeer[] = [];
  let given = 0;
  const server = Bun.serve<{ peer?: RawPeer }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      if (server.upgrade(request, { data: {} })) return undefined;
      return new Response(null, { status: 426 });
    },
    websocket: {
      open(ws) {
        ws.data.peer = new RawPeer("switch", {
          send: (data) => void ws.send(data),
          close: (code, reason) => ws.close(code, reason),
        });
        peers.push(ws.data.peer);
      },
      message: (ws, data) => ws.data.peer?.take(data as Buffer),
      close: (ws, code, reason) => ws.data.peer?.ended(code, reason),
    },
  });
  return {
    url: `ws://127.0.0.1:${server.port}/`,
    peers,
    async next() {
      const until = performance.now() + WAIT_MS;
      for (;;) {
        const peer = peers[given];
        if (peer !== undefined) {
          given++;
          return peer;
        }
        if (performance.now() > until) throw new Error("no uplink has connected");
        await Bun.sleep(1);
      }
    },
    [Symbol.asyncDispose]: () => server.stop(true),
  };
}
