/**
 * One connection between two racks, at either end: the proofs that both know the token, before
 * anything else, then messages in both directions, and the signs that each side is still there. With
 * it, what both devices share: the bounds of a connection, and the checks of what they are given.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#the-connection
 * @decision .agents/decisions/261226_183908-connected-racks.md#the-protocol
 * @decision .agents/decisions/261226_183908-connected-racks.md#bounds
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import * as v from "valibot";
import { isConnector } from "../connector.ts";
import { RackError } from "../errors.ts";
import { isLoopback } from "../listeners.ts";
import { errorCounts } from "../metrics.ts";
import type { StreamOptions } from "../streams.ts";
import {
  type Alive,
  checkMessage,
  decodeMessage,
  encodeMessage,
  Joiner,
  MESSAGE_MAX,
  type Message,
  PROTOCOL,
  piecesOf,
  type Side,
  type Takes,
} from "./wire.ts";

/**
 * How long an uplink has to prove itself, in ms, from the start of its WebSocket. The uplink bounds
 * its whole attempt instead.
 */
export const PROVE_MS = 5_000;
/** The most bytes of a message before the other side has proved itself. */
export const UNPROVED_BYTES = 1024;
/** A side that has sent nothing for so long, in ms, says that it is there. */
export const ALIVE_MS = 5_000;
/** How many times as long a connection lasts on which nothing comes. */
const DEAD_AFTER = 3;
/**
 * How long the other side has to close a connection that one side is done with, in ms. Tests shorten
 * it, and the two times above, through the environment, which a Worker copies as it starts.
 */
export const CLOSE_MS = Number(process.env.RACKU_TEST_RACKS_CLOSE_MS) || 5_000;

/**
 * Events wait in the switch's record while so many bytes are unsent, and the pieces of streams while
 * so many of theirs are. So both keep their place in the order of all, and streams share what the
 * connection takes.
 */
export const ROOM = 1024 * 1024;
/** New calls are refused, at either end, while more bytes are unsent: the largest message. */
export const REFUSE_ABOVE = MESSAGE_MAX;
/** An answer that would take the unsent bytes beyond this fails its call, unless it is small. */
export const ANSWERS_MAX = 128 * 1024 * 1024;
/** A connection that would have more bytes unsent ends. Only small messages can bring it there. */
export const UNSENT_MAX = 256 * 1024 * 1024;
/** The most calls of an uplink, and of a connection of a switch. */
export const CALLS_MAX = 10_000;
/**
 * How long the log hears nothing more of a kind of trouble that can come any number of times, in ms.
 * Tests change it through the environment.
 */
export const WARN_EVERY_MS = Number(process.env.RACKU_TEST_RACKS_WARN_MS) || 10_000;

const TOKEN = "the token of connected racks is a text of at least 32 characters";

/**
 * The secret that both racks share. Its refusals don't quote it, as valibot's own do with a value of
 * another type.
 */
export const Token = v.pipe(v.string(TOKEN), v.minLength(32, TOKEN));

/**
 * Has the log say how many events went missing. An uplink whose connection is slower than the events
 * misses some several times a second. So those that go missing within {@link WARN_EVERY_MS} after an
 * entry come together in the next one, as that time ends.
 */
export class MissedEvents {
  readonly #say: (missed: ReadonlyMap<string, number>) => void;
  /** How many each uplink missed since the last entry, by what the log calls it. */
  #waiting = new Map<string, number>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #ended = false;

  /** @param say Writes an entry. */
  constructor(say: (missed: ReadonlyMap<string, number>) => void) {
    this.#say = say;
  }

  add(uplink: string, count: number): void {
    this.#waiting.set(uplink, (this.#waiting.get(uplink) ?? 0) + count);
    if (this.#timer === undefined) this.#tell();
  }

  /** Writes what has yet to be said, as the device leaves service, and from then on, each at once. */
  end(): void {
    this.#ended = true;
    clearTimeout(this.#timer);
    this.#tell();
  }

  #tell(): void {
    this.#timer = undefined;
    if (this.#waiting.size === 0) return;
    const missed = this.#waiting;
    this.#waiting = new Map();
    this.#say(missed);
    if (!this.#ended) this.#timer = setTimeout(() => this.#tell(), WARN_EVERY_MS);
  }
}

/**
 * Whether a host is an address of this machine itself, such as `127.0.0.1` or `::1`, without the
 * brackets of a URL, in which nothing can listen. `localhost` is none: it can stand for both, and
 * what listens at the other address could pass a connection on, and read it, or the name could lead
 * elsewhere.
 */
export function isOwnAddress(host: string): boolean {
  return isLoopback(host) && isIP(host) !== 0;
}

/**
 * Checks the ports that a switch or an uplink is given.
 *
 * @param what What holds them, for the message.
 * @throws RackError `RACK_MANIFEST` for anything but an object of connectors.
 */
export function checkConnectors(what: string, ports: unknown): void {
  if (typeof ports === "object" && ports !== null && Object.values(ports).every(isConnector)) {
    return;
  }
  throw new RackError("RACK_MANIFEST", `${what} must be an object of connectors`);
}

/**
 * Whether an answer names a file of its own rack by the path, as `fileResponse()` gives it through
 * `http/v2`. In another rack, that path means nothing, or another file.
 *
 * @param connector The id of the connector whose member has answered.
 * @decision .agents/decisions/261226_183908-connected-racks.md#what-crosses
 */
export function namesFile(
  connector: string,
  answer: unknown,
): answer is { body: { file: unknown } } {
  if (connector !== "http/v2") return false;
  const body = (answer as { body?: unknown } | null | undefined)?.body;
  return typeof body === "object" && body !== null && Object.hasOwn(body, "file");
}

/** Why a connection has ended, from the code and the reason of its WebSocket's end. */
export function closedWith(code: number, reason: string): string {
  return `it closed with ${code}${reason === "" ? "" : `: ${reason}`}`;
}

/**
 * The options of a stream between the racks. Its call times it out, and counts it, in the rack of
 * each end, so this part of its way does neither. A piece that comes without credit ends the
 * connection, since nothing else would bound what waits here for a reader.
 *
 * @param where The member whose call carries the stream, for messages.
 * @param onEnd Runs once the stream has ended, however it did.
 * @decision .agents/decisions/261226_183908-connected-racks.md#the-protocol
 */
export function streamOptions(where: string, onEnd: () => void): StreamOptions {
  const counters = { opened: 0, open: 0, bytesSent: 0, bytesReceived: 0, errors: errorCounts() };
  const onExcess = () => {
    throw new Error("the other rack sent more of a stream than it has credit for");
  };
  return { idle: Number.POSITIVE_INFINITY, where, counters, onEnd, onExcess };
}

/** The most bytes of a reason in the close frame of a WebSocket. */
const REASON_BYTES = 123;

/** A reason cut, between two characters, to what a close frame has room for. */
function shortReason(reason: string): string {
  let text = "";
  let bytes = 0;
  for (const character of reason) {
    bytes += Buffer.byteLength(character);
    if (bytes > REASON_BYTES) break;
    text += character;
  }
  return text;
}

/** The WebSocket under a session, at either end. */
export interface Socket {
  /** @returns `false` when the WebSocket takes nothing more. */
  send(bytes: Uint8Array): boolean;
  /** The bytes that the system hasn't taken yet. */
  buffered(): number;
  close(code: number, reason: string): void;
}

/** What a session tells its owner. */
export interface SessionEvents<S extends Side> {
  /** Both sides have proved that they know the token. */
  proved(): void;
  /** A message, whose fields have been checked. What this throws ends the session, as the reason. */
  message(message: Exclude<Takes[S], Alive>): void;
  /**
   * The session has ended. Comes once.
   *
   * @param code What the WebSocket was closed with: 1000 by an uplink that is done with it.
   */
  ended(reason: string, code: number): void;
}

/** The reason for which a connection ends whose other side proves itself with another token. */
export const OTHER_TOKEN = "the token of the other rack isn't this one's";

/**
 * One end of a connection. It sends its hello as it is made, and its owner passes on what the
 * WebSocket brings, with {@link Session.receive}, and its end, with {@link Session.lost}.
 */
export class Session<S extends Side> {
  // Read for each session, so that a test can shorten them for one.
  readonly #aliveMs = Number(process.env.RACKU_TEST_RACKS_ALIVE_MS) || ALIVE_MS;
  readonly #proveMs = Number(process.env.RACKU_TEST_RACKS_PROVE_MS) || PROVE_MS;
  readonly #side: S;
  readonly #token: string;
  readonly #socket: Socket;
  readonly #events: SessionEvents<S>;
  readonly #nonce = randomBytes(32);
  readonly #joiner = new Joiner();
  /** How many bytes the socket got. */
  #given = 0;
  /** The pieces of streams that it hasn't sent yet: where each ends in what it got, and its size. */
  readonly #pieces: { end: number; size: number }[] = [];
  #pieceBytes = 0;
  #theirs: { nonce: Uint8Array; version: number } | undefined;
  #proved = false;
  #done = false;
  #lastIn = performance.now();
  #lastOut = performance.now();
  readonly #beats: ReturnType<typeof setInterval>;
  readonly #deadline: ReturnType<typeof setTimeout> | undefined;

  /**
   * @param side The side that this end is.
   * @param token The secret that the other side has to know.
   */
  constructor(side: S, token: string, socket: Socket, events: SessionEvents<S>) {
    this.#side = side;
    this.#token = token;
    this.#socket = socket;
    this.#events = events;
    if (side === "switch") {
      this.#deadline = setTimeout(
        () => this.end(`it didn't prove itself within ${this.#proveMs} ms`, 1008),
        this.#proveMs,
      );
    }
    this.#beats = setInterval(() => this.#beat(), this.#aliveMs / 5);
    // Each side at once, so that an uplink's proof comes one round trip after its connection opened.
    this.send({ t: "hello", v: PROTOCOL, nonce: this.#nonce });
  }

  /** Whether the session has ended. */
  get done(): boolean {
    return this.#done;
  }

  /** Whether both sides have proved themselves. */
  get proved(): boolean {
    return this.#proved;
  }

  /** The bytes that wait to go out. */
  get buffered(): number {
    return this.#socket.buffered();
  }

  /**
   * How many bytes an answer may take.
   *
   * @param more What waits beside the bytes that the socket has.
   */
  room(more = 0): number {
    return ANSWERS_MAX - this.buffered - more;
  }

  /**
   * Sends a message. An error in it goes as short as there is room for.
   *
   * @throws RackError `RACK_INVALID_INPUT` for one with a value that can't cross.
   */
  send(message: Message): void {
    this.sendBytes(encodeMessage(message, "RACK_INVALID_INPUT", this.room()));
  }

  /** Sends a message that is encoded already. */
  sendBytes(bytes: Uint8Array): void {
    if (this.#done || !this.holds(bytes.length)) return;
    this.#lastOut = performance.now();
    for (const piece of piecesOf(bytes)) {
      if (!this.#socket.send(piece)) return;
      this.#given += piece.length;
    }
  }

  /** Sends a piece of a stream, which {@link Session.pieces} counts until the socket has sent it. */
  sendPiece(bytes: Uint8Array): void {
    this.sendBytes(bytes);
    this.#pieces.push({ end: this.#given, size: bytes.length });
    this.#pieceBytes += bytes.length;
  }

  /** The bytes of pieces of streams that the socket hasn't sent yet. */
  get pieces(): number {
    // Too few by the frames around what waits, so that a piece counts a moment longer at most.
    const sent = this.#given - this.buffered;
    let gone = 0;
    for (const { end, size } of this.#pieces) {
      if (end > sent) break;
      this.#pieceBytes -= size;
      gone++;
    }
    if (gone > 0) this.#pieces.splice(0, gone);
    return this.#pieceBytes;
  }

  /** Whether so many bytes more may wait. Ends the session when they may not. */
  holds(more: number): boolean {
    if (this.buffered + more <= UNSENT_MAX) return true;
    this.end(`the connection has more than ${UNSENT_MAX} bytes unsent`, 1013);
    return false;
  }

  /** Takes what the WebSocket brought. A message that the side doesn't take ends the session. */
  receive(data: unknown): void {
    if (this.#done) return;
    this.#lastIn = performance.now();
    try {
      if (typeof data === "string") throw new Error("the other rack sent text");
      const piece = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
      const bytes = this.#joiner.push(piece, this.#proved ? MESSAGE_MAX : UNPROVED_BYTES);
      if (bytes === undefined) return;
      const message = decodeMessage(bytes);
      if (!this.#proved) {
        this.#prove(message);
        return;
      }
      const checked = checkMessage(this.#side, message);
      if (checked.t !== "alive") this.#events.message(checked as Exclude<Takes[S], Alive>);
    } catch (error) {
      this.end((error as Error).message, 1002);
    }
  }

  /**
   * Ends the session, and closes the WebSocket.
   *
   * @param reason Why, which the other side gets too, as much of it as a close frame holds.
   * @param code The code to close with, as the switch would: 1000 when this side is done with it.
   */
  end(reason: string, code = 1000): void {
    if (this.#done) return;
    this.#stop();
    this.#socket.close(code, shortReason(reason));
    this.#events.ended(reason, code);
  }

  /** The WebSocket has closed, with `code`, or has gone. */
  lost(reason: string, code: number): void {
    if (this.#done) return;
    this.#stop();
    this.#events.ended(reason, code);
  }

  #stop(): void {
    this.#done = true;
    clearTimeout(this.#deadline);
    clearInterval(this.#beats);
  }

  #beat(): void {
    const now = performance.now();
    const dead = DEAD_AFTER * this.#aliveMs;
    if (now - this.#lastIn >= dead) {
      this.end(`nothing came from the other rack for ${dead} ms`, 1001);
    } else if (this.#proved && now - this.#lastOut >= this.#aliveMs) this.send({ t: "alive" });
  }

  /** What `side` proves itself with: over its name, and what both sides have said until then. */
  #mac(side: Side, theirs: { nonce: Uint8Array; version: number }): Buffer {
    const mine = { nonce: this.#nonce, version: PROTOCOL };
    const [uplink, sw] = this.#side === "uplink" ? [mine, theirs] : [theirs, mine];
    return createHmac("sha256", this.#token)
      .update(`racku racks ${side} ${uplink.version} ${sw.version}\n`)
      .update(uplink.nonce)
      .update(sw.nonce)
      .digest();
  }

  /** Takes the hello of the other side, and then its proof: the uplink proves itself first. */
  #prove({ t, v: version, nonce, mac }: Record<string, unknown>): void {
    const theirs = this.#theirs;
    if (t === "hello" && theirs === undefined) {
      // This version is the first, so that both sides speak it, whatever later one the other names.
      if (!Number.isSafeInteger(version) || (version as number) < 1) {
        throw new Error("the other rack named no version");
      }
      if (!(nonce instanceof Uint8Array) || nonce.length !== 32) {
        throw new Error("the other rack sent no nonce");
      }
      this.#theirs = { nonce, version: version as number };
      if (this.#side === "uplink") {
        this.send({ t: "proof", mac: this.#mac("uplink", this.#theirs) });
      }
      return;
    }
    if (t !== "proof" || theirs === undefined) {
      throw new Error("the other rack sent something else before its proof");
    }
    const proof = this.#mac(this.#side === "switch" ? "uplink" : "switch", theirs);
    if (
      !(mac instanceof Uint8Array) ||
      mac.length !== proof.length ||
      !timingSafeEqual(mac, proof)
    ) {
      this.end(OTHER_TOKEN, 1008);
      return;
    }
    this.#proved = true;
    clearTimeout(this.#deadline);
    if (this.#side === "switch") this.send({ t: "proof", mac: this.#mac("switch", theirs) });
    this.#events.proved();
  }
}
