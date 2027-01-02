/**
 * The switch: a device that offers the ports of its needs to the uplinks of other racks.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#two-devices
 * @decision .agents/decisions/261226_183908-connected-racks.md#calls
 * @decision .agents/decisions/261226_183908-connected-racks.md#events
 * @decision .agents/decisions/261226_183908-connected-racks.md#the-connection
 * @decision .agents/decisions/261226_183908-connected-racks.md#swaps-resets-and-stops
 * @decision .agents/decisions/261226_183908-connected-racks.md#a-state-that-another-instance-went-on-from
 * @decision .agents/decisions/261226_183908-connected-racks.md#bounds
 */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import * as v from "valibot";
import { type ConnectorInfo, describeConnector } from "../connector.ts";
import {
  type CallOptions,
  type DeviceContext,
  type DeviceDefinition,
  type DeviceLog,
  device,
  type NoPorts,
  type Ports,
} from "../device.ts";
import { cutText, RackError, toWireError } from "../errors.ts";
import type { Listener } from "../listeners.ts";
import { Certificates, SampledWarnings } from "../std/listening.ts";
import {
  cancelStreams,
  putStream,
  StreamChannel,
  type StreamMessage,
  type StreamReceiver,
  StreamSender,
  type StreamSlot,
  takeStream,
} from "../streams.ts";
import {
  CALLS_MAX,
  CLOSE_MS,
  checkConnectors,
  closedWith,
  isOwnAddress,
  MissedEvents,
  namesFile,
  OTHER_TOKEN,
  REFUSE_ABOVE,
  ROOM,
  Session,
  type Socket,
  streamOptions,
  Token,
  UNSENT_MAX,
  WARN_EVERY_MS,
} from "./session.ts";
import {
  type Alive,
  type Call,
  decodeMessage,
  encodeMessage,
  PIECE,
  type Result,
  SMALL,
  type Takes,
} from "./wire.ts";

/**
 * The most events that a switch keeps: half of a rack's default `queueLimit`. What comes at once after
 * a loss then leaves room for the next events, where a device above the uplink takes its time.
 *
 * @decision .agents/decisions/270102_043229-events-kept-by-a-switch.md#decision
 */
export const EVENTS_MAX = 5_000;
/** The most bytes of the events that it keeps, unless the newest one alone has more. */
export const EVENT_BYTES_MAX = 16 * 1024 * 1024;
/** The most uplinks that it serves, beside the connections that it leaves. */
export const UPLINKS_MAX = 64;
/**
 * The most connections that haven't proved themselves. An uplink gets in for as long as fewer open
 * within its round trip.
 */
export const UNPROVED_MAX = 256;
/**
 * How often the switch looks for new certificates, in ms, as the HTTP panel does by default. Tests
 * shorten it through the environment, which a Worker copies as it starts.
 */
const CERTIFICATES_EVERY_MS = Number(process.env.RACKU_TEST_RACKS_CERTS_MS) || 60_000;

/** The configuration of a switch. */
export const SwitchConfig = v.pipe(
  v.object({
    port: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(65_535)),
    hostname: v.optional(v.pipe(v.string(), v.minLength(1)), "127.0.0.1"),
    /** Paths of PEM files, relative to the base directory. */
    tls: v.optional(v.object({ cert: v.string(), key: v.string() })),
    token: Token,
  }),
  v.check(
    ({ hostname, tls }) => tls !== undefined || isOwnAddress(hostname),
    "a switch without tls listens at a loopback address itself, such as 127.0.0.1",
  ),
);

type Ctx = DeviceContext<Ports, NoPorts, v.InferOutput<typeof SwitchConfig>>;
/** `ctx.ports` and `ctx.on` by the names that the connectors give, which no type here knows. */
type ByName<F> = Record<string, Record<string, F>>;
type Client = (input: unknown, options: CallOptions) => Promise<unknown>;
type Subscribe = (handler: (payload: unknown) => void) => () => void;

/** What a switch hands over. */
const State = v.object({
  epoch: v.string(),
  next: v.number(),
  events: v.array(v.nullable(v.instance(Uint8Array))),
  counted: v.record(v.string(), v.string()),
});

/**
 * The newest events of a switch's ports, each as the message that carries it, and their numbers.
 * `null` stands for one that is no longer there, though others before it are.
 */
class EventRecord {
  epoch: string = randomUUID();
  /** The number of the next event, one more than that of the newest. */
  next = 1;
  /** The events that the switch counts, by `<port>.<event>`, each with the id of its connector. */
  readonly counted: Record<string, string> = {};
  readonly #kept: (Uint8Array | null)[] = [];
  #bytes = 0;

  /** The number of the oldest event that is still there, or of the next one. */
  get first(): number {
    return this.next - this.#kept.length;
  }

  /** The message of the event with the number `n`, which is still there. */
  message(n: number): Uint8Array {
    return this.#kept[n - this.first] as Uint8Array;
  }

  /** How many events are no longer there, from the number `n` on up to one that is. */
  missing(n: number): number {
    const { first } = this;
    let there = Math.max(n, first);
    while (this.#kept[there - first] === null) there++;
    return there - n;
  }

  /** Adds the message of the event with the number {@link EventRecord.next}. */
  add(message: Uint8Array): void {
    this.next++;
    this.#keep(message);
  }

  #keep(message: Uint8Array | null): void {
    const kept = this.#kept;
    kept.push(message);
    this.#bytes += message?.length ?? 0;
    while (kept.length > EVENTS_MAX || (this.#bytes > EVENT_BYTES_MAX && kept.length > 1)) {
      this.#bytes -= kept.shift()?.length ?? 0;
    }
  }

  snapshot(): unknown {
    return { epoch: this.epoch, next: this.next, events: this.#kept, counted: this.counted };
  }

  /** Goes on from the state of the instance before, unless a device of another kind had its name. */
  restore(state: unknown): void {
    if (!v.is(State, state)) return;
    this.epoch = state.epoch;
    this.next = state.next;
    const { counted } = this;
    const before = state.counted;
    // What the record has of a port that has another contract now, or that is back, is lost: uplinks
    // would take it by a contract that isn't its own, and nobody counted what came in between.
    const others = new Set(Object.keys(counted).filter((name) => counted[name] !== before[name]));
    for (const message of state.events) {
      const lost = message !== null && others.size > 0 && others.has(nameOf(message));
      this.#keep(lost ? null : message);
    }
    // Nobody counts the events of a port that the switch no longer offers, for which this one stands.
    // Uplinks pass it over, but for one that comes only once the port is back, which misses it.
    for (const name of Object.keys(before)) {
      if (Object.hasOwn(counted, name)) continue;
      const [port = "", event = ""] = name.split(".");
      this.add(encodeMessage({ t: "event", n: this.next, port, event, payload: null }));
    }
  }
}

/** The name of the event that a message carries, as {@link EventRecord.counted} has it. */
function nameOf(message: Uint8Array): string {
  const { port, event } = decodeMessage(message);
  return `${port}.${event}`;
}

/** What goes out behind events that wait in the record: an answer, or a message of its stream. */
interface Behind {
  /** The number of the last event that came before it. */
  after: number;
  bytes: Uint8Array;
  /** Whether it is a piece of a stream. */
  piece: boolean;
}

/** One connection of a switch: what an uplink asks, what it gets, and how the switch leaves it. */
class Peer {
  /** Where the connection comes from, for the log. */
  readonly from: string;
  readonly session: Session<"switch">;
  /** The switch has offered it the ports, and the log says that it is connected. */
  admitted = false;
  /** The switch takes no more calls of it. */
  leaving = false;
  /**
   * Resolves as the connection ends. The handler of its first message waits for this: as a device
   * leaves service, the rack closes each WebSocket of which no message is being handled, and the
   * switch has yet to say which calls it took, and to answer them.
   */
  readonly closed: Promise<void>;
  readonly #switch: Switch;
  readonly #resume: () => void;
  readonly #close: () => void;
  readonly #streams: StreamChannel;
  readonly #calls = new Map<number, AbortController>();
  /** The numbers of the streams that come with the inputs of calls. */
  readonly #inputs = new Set<number>();
  /** The number of the last call that the switch took. */
  #taken = 0;
  #behind: Behind[] = [];
  #behindBytes = 0;
  /** The bytes of pieces of streams among them. */
  #behindPieces = 0;
  /** The number of the next event that it gets, once it has said after which one it wants them. */
  #cursor: number | undefined;
  /** The switch has said that nothing more comes, so that the uplink closes the connection. */
  #left = false;
  #closing: ReturnType<typeof setTimeout> | undefined;

  /** @param resume Has the WebSocket read on, which the rack pauses as the switch leaves service. */
  constructor(sw: Switch, socket: Socket, from: string, resume: () => void) {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#switch = sw;
    this.#resume = resume;
    this.#close = resolve;
    this.from = from;
    this.closed = promise;
    this.#streams = new StreamChannel(
      (message) => this.#sendStream(message),
      () => this.session.pieces + this.#behindPieces < ROOM,
    );
    this.session = new Session("switch", sw.ctx.config.token, socket, {
      proved: () => sw.admit(this),
      message: (message) => this.#take(message),
      ended: (reason, code) => this.#ended(reason, code),
    });
  }

  /** The bytes that wait to go out, but for events, which the record has. */
  get #unsent(): number {
    return this.session.buffered + this.#behindBytes;
  }

  #ended(reason: string, code: number): void {
    clearTimeout(this.#closing);
    this.#behind = [];
    this.#behindBytes = 0;
    this.#behindPieces = 0;
    const error = new RackError(
      "RACK_LINK_DOWN",
      `the connection to the other rack ended: ${reason}`,
    );
    for (const call of this.#calls.values()) call.abort(error);
    this.#streams.close(error);
    this.#switch.gone(this, reason, code);
    this.#close();
  }

  #take(message: Exclude<Takes["switch"], Alive>): void {
    switch (message.t) {
      case "open":
        if (this.leaving) return;
        if (this.#cursor !== undefined || message.after >= this.#switch.record.next) {
          throw new Error("the other rack asked for events out of turn");
        }
        this.#cursor = message.after + 1;
        this.feed();
        return;
      case "call":
        // The uplink sends it again on its next connection.
        if (this.leaving) return;
        if (message.id <= this.#taken) {
          throw new Error("the other rack sent a call without a new number");
        }
        if (message.s !== undefined && this.#inputs.has(message.s[1])) {
          throw new Error("the other rack sent two streams with one number");
        }
        this.#taken = message.id;
        void this.#call(message);
        return;
      case "cancel":
        this.#calls.get(message.id)?.abort(new RackError("RACK_CANCELLED", "the caller gave up"));
        return;
      case "stream":
        this.#streams.onMessage(message);
        return;
    }
  }

  /** Makes a call below, and answers it. What fails is the answer, and never this. */
  async #call({ id, port, member, input: given, ms, s: slot }: Call): Promise<void> {
    const where = `${port}.${member}`;
    const abort = new AbortController();
    let upload: StreamReceiver | undefined;
    let download: StreamSender | undefined;
    /** Resolves once the stream of the answer has ended. */
    let sent: Promise<void> | undefined;
    let answer: unknown;
    try {
      const { ctx, offered } = this.#switch;
      const target = offered.get(where);
      if (target === undefined) {
        throw new RackError(
          "RACK_NO_ROUTE",
          `the switch ${ctx.slot.name} offers no ${cutText(where, 200)}`,
        );
      }
      if (this.#calls.size >= CALLS_MAX || this.#unsent > REFUSE_ABOVE) {
        throw new RackError(
          "RACK_OVERLOADED",
          `the connection to the switch ${ctx.slot.name} has too much under way`,
        );
      }
      this.#calls.set(id, abort);
      let input = given;
      if (slot !== undefined) {
        const [key, number] = slot;
        this.#inputs.add(number);
        upload = this.#streams.receive(
          number,
          streamOptions(where, () => this.#inputs.delete(number)),
        );
        input = putStream(input, key, upload.stream);
      }
      answer = await target.client(input, {
        timeout: ms ?? Number.POSITIVE_INFINITY,
        streamTimeout: Number.POSITIVE_INFINITY,
        signal: abort.signal,
      });
      if (namesFile(target.connector, answer)) answer = await withBytes(answer, ctx.log);
      // Nobody would read its stream, or end it.
      if (this.session.done) throw new RackError("RACK_LINK_DOWN", "the connection ended");
      const taken = takeStream(answer, "RACK_INVALID_OUTPUT", where);
      if (taken === undefined) this.#answer({ t: "result", id, ok: true, value: answer });
      else {
        const { promise, resolve } = Promise.withResolvers<void>();
        sent = promise;
        download = new StreamSender(
          taken.stream,
          "RACK_INVALID_OUTPUT",
          streamOptions(where, () => resolve()),
        );
        const s: StreamSlot = [taken.key, this.#streams.attach(download)];
        this.#answer({ t: "result", id, ok: true, value: taken.value, s });
      }
    } catch (error) {
      const failure = toWireError(error);
      const end = new RackError(failure.code, failure.message);
      // An answer that fails takes its stream along, whether that waits to go or is still in it.
      cancelStreams(answer, end);
      download?.lost(end);
      if (upload === undefined && slot !== undefined) this.#streams.refuse(slot[1], end);
      this.#answer({ t: "result", id, ok: false, error: failure });
    }
    // As within a rack, the stream of an input lasts no longer than the answer, and its stream.
    await sent;
    upload?.cancel(new RackError("RACK_CANCELLED", `${where}: the call has ended`));
    this.#calls.delete(id);
    this.#finish();
  }

  /**
   * Sends an answer.
   *
   * @throws RackError `RACK_INVALID_OUTPUT` for a value that can't cross, and `RACK_LINK_DOWN` for an
   *   answer without room, so that one large answer costs no other call anything. An error never
   *   throws.
   */
  #answer(message: Result): void {
    if (this.session.done) return;
    const room = this.session.room(this.#behindBytes);
    const bytes = encodeMessage(message, "RACK_INVALID_OUTPUT", room);
    if (bytes.length > Math.max(room, SMALL)) {
      const text = `an answer of ${bytes.length} bytes has no room behind the ${this.#unsent} that wait`;
      this.#switch.warn("room", `${text} for the uplink at ${this.from}`);
      throw new RackError(
        "RACK_LINK_DOWN",
        `the call has run, but ${text} on the connection to the other rack`,
      );
    }
    this.#send(bytes, false);
  }

  /**
   * Sends a message of a stream: what the sender of one says in its place behind the events, and what
   * the reader of one says at once. A piece has room whatever waits, since a stream without one of its
   * pieces would end as if it were whole, and {@link StreamChannel} keeps those that wait few.
   */
  #sendStream(message: StreamMessage): void {
    const room = this.session.room(this.#behindBytes);
    const bytes = encodeMessage(message, "RACK_INVALID_OUTPUT", room);
    if (message.k === "credit" || message.k === "cancel") this.session.sendBytes(bytes);
    else this.#send(bytes, message.k === "chunk");
  }

  /**
   * Sends what comes from below, behind the events that came before it. So a caller hears an event that
   * its call caused before the answer, as in one rack, however slow the connection is.
   */
  #send(bytes: Uint8Array, piece: boolean): void {
    const { next } = this.#switch.record;
    const waits = this.#cursor !== undefined && this.#cursor < next;
    if (!waits && this.#behind.length === 0) {
      this.#hand(bytes, piece);
      return;
    }
    if (!this.session.holds(this.#behindBytes + bytes.length)) return;
    this.#behind.push({ after: next - 1, bytes, piece });
    this.#behindBytes += bytes.length;
    if (piece) this.#behindPieces += bytes.length;
  }

  #hand(bytes: Uint8Array, piece: boolean): void {
    if (piece) this.session.sendPiece(bytes);
    else this.session.sendBytes(bytes);
  }

  /** Sends what waits, as far as the connection takes it: events, what is behind them, and streams. */
  feed(): void {
    const { session } = this;
    while (!session.done && session.buffered < ROOM) {
      const head = this.#behind[0];
      if (head !== undefined && (this.#cursor === undefined || head.after < this.#cursor)) {
        this.#behind.shift();
        this.#behindBytes -= head.bytes.length;
        if (head.piece) this.#behindPieces -= head.bytes.length;
        this.#hand(head.bytes, head.piece);
      } else if (this.#cursor !== undefined && this.#cursor < this.#switch.record.next) {
        this.#sendEvent(this.#cursor);
      } else break;
    }
    this.#streams.resume();
    this.#finish();
  }

  #sendEvent(cursor: number): void {
    const { record, missed } = this.#switch;
    const count = record.missing(cursor);
    if (count === 0) {
      this.#cursor = cursor + 1;
      this.session.sendBytes(record.message(cursor));
      return;
    }
    missed.add(this.from, count);
    this.#cursor = cursor + count;
    this.session.send({ t: "missed", count });
  }

  /**
   * Has the uplink go on with another connection: this one lasts until it has the answers to the calls
   * that the switch took.
   */
  part(why: string): void {
    // The rack paused it, if the switch leaves service. It reads on, for the credit, the pieces, and
    // the cancellations that those calls need.
    this.#resume();
    if (this.leaving) return;
    this.leaving = true;
    if (!this.session.proved) {
      this.session.end(why, 1001);
      return;
    }
    // The next connection gets the events from here on.
    this.#cursor = undefined;
    this.session.send({ t: "leaving", taken: this.#taken });
    this.feed();
  }

  /**
   * Says that nothing more comes, once the switch has answered the last call on a connection that it
   * leaves. The uplink closes it then: closed here, it would lose what is still on its way, since this
   * device ends with it.
   */
  #finish(): void {
    const { session } = this;
    if (!this.leaving || this.#calls.size > 0 || this.#behind.length > 0) return;
    if (!this.#left) {
      this.#left = true;
      session.send({ t: "left" });
    }
    if (session.done || session.buffered > 0) return;
    this.#closing ??= setTimeout(
      () => session.end("the other rack didn't close a connection that this one left", 1001),
      CLOSE_MS,
    );
  }
}

/** Why a switch refuses an uplink that proved itself. */
const FULL = `it has ${UPLINKS_MAX} uplinks already`;
/** The refusals that the log keeps apart from all others, of which a scan of the port makes many. */
const APART: ReadonlySet<string> = new Set([OTHER_TOKEN, FULL]);

/** What an instance of a switch holds. */
class Switch {
  readonly ctx: Ctx;
  readonly record = new EventRecord();
  /** What an uplink can call, by `<port>.<member>`, with the id of its connector. */
  readonly offered = new Map<string, { client: Client; connector: string }>();
  readonly #ports: Record<string, ConnectorInfo> = {};
  readonly #peers = new Set<Peer>();
  /** Those of them that haven't proved themselves, in the order in which they came. */
  readonly #unproved = new Set<Peer>();
  readonly #warnings = new SampledWarnings(WARN_EVERY_MS);
  /** What its uplinks missed, for the log. */
  readonly missed = new MissedEvents((missed) => {
    const [from] = missed.keys();
    const who = missed.size === 1 ? `the uplink at ${from}` : `${missed.size} uplinks`;
    const count = [...missed.values()].reduce((sum, each) => sum + each, 0);
    this.ctx.log.warn(
      `${who} missed ${count} events, which this switch no longer has`,
      missed.size === 1 ? undefined : Object.fromEntries(missed),
    );
  });

  /** Subscribes to the events of all needs, too. */
  constructor(ctx: Ctx, needs: Ports) {
    this.ctx = ctx;
    const clients = ctx.ports as unknown as ByName<Client>;
    const on = ctx.on as unknown as ByName<Subscribe>;
    for (const [port, need] of Object.entries(needs)) {
      this.#ports[port] = describeConnector(need);
      for (const [member, { kind }] of Object.entries(need.members)) {
        if (kind === "event") {
          this.record.counted[`${port}.${member}`] = need.id;
          on[port]?.[member]?.((payload) => this.#event(port, member, payload));
          continue;
        }
        const client = clients[port]?.[member];
        if (client !== undefined) {
          this.offered.set(`${port}.${member}`, { client, connector: need.id });
        }
      }
    }
  }

  /** Logs a warning that others can cause any number of, one of its kind in a while. */
  warn(kind: string, message: string): void {
    this.#warnings.warn(this.ctx.log, kind, message, {});
  }

  /** Takes a connection, which has yet to prove itself. */
  connect(socket: Socket, from: string, resume: () => void): Peer {
    if (this.#unproved.size >= UNPROVED_MAX) {
      // An uplink proves itself within a round trip, so those that only hold their places go first.
      const [oldest] = this.#unproved;
      oldest?.session.end("too many connections haven't proved themselves", 1013);
    }
    const peer = new Peer(this, socket, from, resume);
    this.#peers.add(peer);
    this.#unproved.add(peer);
    return peer;
  }

  /** Offers the ports to an uplink that has proved itself. */
  admit(peer: Peer): void {
    this.#unproved.delete(peer);
    let uplinks = 0;
    for (const { admitted, leaving } of this.#peers) if (admitted && !leaving) uplinks++;
    if (uplinks >= UPLINKS_MAX) {
      peer.session.end(FULL, 1013);
      return;
    }
    peer.admitted = true;
    const { epoch, next } = this.record;
    peer.session.send({ t: "ports", epoch, next, ports: this.#ports });
    this.ctx.log.info(`the uplink at ${peer.from} is connected`);
  }

  /** A connection has ended. */
  gone(peer: Peer, reason: string, code: number): void {
    this.#peers.delete(peer);
    this.#unproved.delete(peer);
    if (peer.admitted) {
      // An uplink closes with 1000 when it is done with a connection. Any other end is a loss.
      const level = code === 1000 ? "info" : "warn";
      this.ctx.log[level](`the uplink at ${peer.from} is gone: ${reason}`);
    } else if (!peer.leaving) {
      this.warn(
        APART.has(reason) ? reason : "others",
        `refused a connection from ${peer.from}: ${reason}`,
      );
    }
  }

  /** Passes an event of a need on to every uplink. */
  #event(port: string, event: string, payload: unknown): void {
    const { record } = this;
    let message: Uint8Array;
    try {
      message = encodeMessage({ t: "event", n: record.next, port, event, payload });
    } catch (error) {
      const where = `${port}.${event}`;
      this.warn(where, `left out an event of ${where}: ${toWireError(error).message}`);
      return;
    }
    record.add(message);
    for (const peer of this.#peers) peer.feed();
  }

  /** Leaves every connection, so that each uplink goes on with another one. */
  leave(why: string): void {
    for (const peer of this.#peers) peer.part(why);
  }
}

/**
 * An answer with the bytes of the file that it names, as a stream.
 *
 * @throws RackError `RACK_DEVICE_FAULT` for a file that can't be read, which only the log here names.
 */
async function withBytes(answer: { body: { file: unknown } }, log: DeviceLog): Promise<object> {
  const path = answer.body.file;
  const unreadable = (error: unknown): RackError => {
    log.warn("the file of a response can't be read", { path, cause: toWireError(error).message });
    return new RackError("RACK_DEVICE_FAULT", "the file of the response can't be read");
  };
  try {
    if (typeof path !== "string" || !isAbsolute(path)) throw new Error("no absolute path");
    if (!(await stat(path)).isFile()) throw new Error("not a file");
    await access(path, constants.R_OK);
  } catch (error) {
    throw unreadable(error);
  }
  const reader = Bun.file(path).stream().getReader();
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (error) {
          controller.error(unreadable(error));
        }
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  return { ...answer, body };
}

/** What the listener of a switch keeps of a WebSocket. */
interface SocketData {
  from: string;
  peer?: Peer;
  /** The handler of its first message waits for its end. */
  held?: boolean;
}

/** What {@link rackSwitch} makes a switch of. */
export interface SwitchSpec<N extends Ports> {
  /** Model name of the device. */
  model: string;
  /** The ports that it offers, each under the name of its need. */
  needs: N;
}

/**
 * Makes a device that offers the ports of its needs to the racks whose uplinks connect to it. Export
 * it as the default export of a device file, with the connectors that the racks share.
 *
 * Its configuration: `port` and `hostname`, `127.0.0.1` by default, where it listens; `tls`, `{ cert,
 * key }`, the paths of PEM files, which it needs beyond loopback; and `token`, the secret of at least
 * 32 characters that every uplink has to know. It is replaced by a cold swap.
 *
 * @param spec Its model, and its needs, which are connectors themselves.
 * @returns The device definition.
 * @throws RackError `RACK_MANIFEST` when a field is malformed; the device then fails to boot.
 */
export function rackSwitch<N extends Ports>({
  model,
  needs,
}: SwitchSpec<N>): DeviceDefinition<Ports, NoPorts, typeof SwitchConfig> {
  checkConnectors(`switch ${model}: needs`, needs);
  let sw: Switch;
  let listener: Listener;
  let certificates: Certificates | undefined;
  return device<Ports, NoPorts, typeof SwitchConfig>({
    model,
    needs,
    config: SwitchConfig,
    swap: "cold",
    async powerOn(ctx) {
      sw = new Switch(ctx, needs);
      const { port, hostname, tls } = ctx.config;
      if (tls !== undefined) certificates = await Certificates.load(ctx, [tls]);
      listener = await ctx.serve<SocketData>({
        port,
        hostname,
        ...(certificates === undefined ? {} : { tls: certificates.tls }),
        fetch(request, server) {
          // A page of a browser could otherwise connect to a switch of its own machine.
          if (request.headers.has("origin")) {
            return new Response("A switch serves no pages.\n", { status: 403 });
          }
          const address = server.requestIP(request);
          const host = address?.family === "IPv6" ? `[${address.address}]` : address?.address;
          const from = address === null ? "an unknown address" : `${host}:${address.port}`;
          if (server.upgrade(request, { data: { from } })) return undefined;
          return new Response("This is a switch, to which uplinks of other racks connect.\n", {
            status: 426,
            headers: { upgrade: "websocket" },
          });
        },
        websocket: {
          maxPayloadLength: PIECE + 1,
          // Above what a session lets wait, and the frames around it, so that its reason comes.
          maxBuffered: UNSENT_MAX + 1024 * 1024,
          open(ws) {
            const socket: Socket = {
              send: (bytes) => ws.sendBinary(bytes) !== 0,
              buffered: () => ws.getBufferedAmount(),
              close: (code, reason) => ws.close(code, reason),
            };
            ws.data.peer = sw.connect(socket, ws.data.from, () => ws.resume());
          },
          message({ data: socket }, data) {
            socket.peer?.session.receive(data);
            if (socket.held) return undefined;
            socket.held = true;
            return socket.peer?.closed;
          },
          ping({ data: { peer } }) {
            // Bun answers it, and keeps up to 16 MiB of answers for a stranger who reads none.
            if (peer?.session.proved === false) {
              peer.session.end("the other rack sent a ping before its proof", 1002);
            }
          },
          drain: (ws) => ws.data.peer?.feed(),
          close: (ws, code, reason) => ws.data.peer?.session.lost(closedWith(code, reason), code),
        },
      });
      return {};
    },
    restore(_ctx, state, _from, stale) {
      // The other instance can have given the next numbers to events of its own.
      if (!stale) sw.record.restore(state);
    },
    activate(_ctx, scope) {
      if (certificates === undefined) return;
      const pair = certificates;
      scope.every(CERTIFICATES_EVERY_MS, async () => {
        // The listener closes the connections of the old certificate as it changes once more.
        if (await pair.check(listener)) sw.leave("the switch has a new certificate");
      });
    },
    deactivate() {
      sw.leave("the switch leaves service");
      sw.missed.end();
    },
    snapshot: () => sw.record.snapshot(),
  });
}
