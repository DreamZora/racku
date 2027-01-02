/**
 * The uplink: a device that provides, in its rack, ports that the switch of another rack offers.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#two-devices
 * @decision .agents/decisions/261226_183908-connected-racks.md#contracts
 * @decision .agents/decisions/261226_183908-connected-racks.md#calls
 * @decision .agents/decisions/261226_183908-connected-racks.md#events
 * @decision .agents/decisions/261226_183908-connected-racks.md#the-connection
 * @decision .agents/decisions/261226_183908-connected-racks.md#while-the-connection-is-down
 * @decision .agents/decisions/261226_183908-connected-racks.md#swaps-resets-and-stops
 * @decision .agents/decisions/261226_183908-connected-racks.md#a-state-that-another-instance-went-on-from
 */
import { X509Certificate } from "node:crypto";
import { resolve } from "node:path";
import * as v from "valibot";
import {
  type Connector,
  type ConnectorInfo,
  connector,
  describeConnector,
  event,
  type Members,
  rpc,
} from "../connector.ts";
import {
  type CallContext,
  type DeviceContext,
  type DeviceDefinition,
  device,
  type NoPorts,
  type Ports,
} from "../device.ts";
import { cutText, fromWireError, RackError } from "../errors.ts";
import { putStream, StreamChannel, StreamSender, type StreamSlot, takeStream } from "../streams.ts";
import { armTimer, type LongTimer } from "../timers.ts";
import {
  CALLS_MAX,
  CLOSE_MS,
  checkConnectors,
  closedWith,
  isOwnAddress,
  MissedEvents,
  namesFile,
  REFUSE_ABOVE,
  ROOM,
  Session,
  streamOptions,
  Token,
} from "./session.ts";
import {
  type Alive,
  encodeMessage,
  type Happened,
  type Message,
  type PortsOffered,
  type Result,
  type Takes,
} from "./wire.ts";

/** How long an uplink waits before it connects again, in ms: twice as long each time, up to a bound. */
const FIRST_DELAY = 100;
const LONGEST_DELAY = 2_000;
/**
 * How long an attempt to connect takes at most, in ms, from its start until the switch has named its
 * ports. Tests shorten it through the environment, which a Worker copies as it starts.
 */
const ATTEMPT_MS = Number(process.env.RACKU_TEST_RACKS_ATTEMPT_MS) || 10_000;
/** How often an uplink looks whether there is room again for the streams and calls that wait, in ms. */
const LOOK_MS = 10;
/**
 * The most connections that an uplink keeps which the switch has left, each until its last call has
 * ended. A switch leaves one as its certificate changes, and its listener closes those that it left
 * at the change before.
 */
const LEFT_MAX = 4;

/**
 * Ports, each with why its calls fail. `v.record()` would leave out those with the names of what
 * JavaScript gives every object, such as `constructor`.
 */
const Refused = v.custom<Record<string, string>>(
  (ports) =>
    typeof ports === "object" &&
    ports !== null &&
    Object.values(ports).every((why) => typeof why === "string"),
);

/** What an uplink says of its connection, in ms since 1970 where it says when. */
const State = v.object({
  connected: v.boolean(),
  /** When it connected, or when the connection broke, or the uplink started. */
  since: v.number(),
  /** Why there is no connection, or `null`. */
  reason: v.nullable(v.string()),
  /** The ports that the switch doesn't offer as this uplink provides them, each with the reason. */
  refused: Refused,
  /**
   * Since when no event has gone missing between the racks, or may have; `null` before the first
   * connection. A device that keeps a copy of what events tell it reads that anew when this changes.
   */
  eventsSince: v.nullable(v.number()),
});

/**
 * The connector `uplink/v1` of the port `uplink`, which each uplink provides beside those of its
 * spec: `state()` answers with the state of its connection, and `changed` carries that whenever it
 * changes.
 */
export const Uplink = connector("uplink/v1", {
  state: rpc(v.undefined(), State),
  changed: event(State),
});

/** What an uplink hands over. */
const Snapshot = v.object({
  url: v.string(),
  epoch: v.optional(v.string()),
  last: v.number(),
  followed: v.array(v.string()),
  eventsSince: v.nullable(v.number()),
  refused: Refused,
});

/** Whether TLS protects what crosses to a URL, or it stays on this machine. */
function isPrivate(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  const host = hostname.replace(/^\[|\]$/g, "");
  return protocol === "wss:" || (protocol === "ws:" && isOwnAddress(host));
}

/** Whether a URL, which logs and errors show whole, has nothing but an address. */
function isPlain(url: string): boolean {
  if (!URL.canParse(url)) return true;
  const { username, password } = new URL(url);
  // `hash` is empty for a fragment without a text, too, with which no WebSocket opens.
  return username === "" && password === "" && !url.includes("#");
}

/** The configuration of an uplink. */
export const UplinkConfig = v.object({
  url: v.pipe(
    v.string(),
    v.check(
      isPrivate,
      "the URL of a switch starts with wss:, or names a loopback address itself, such as ws://127.0.0.1:7000/",
    ),
    v.check(isPlain, "the URL of a switch has no user, no password, and no fragment"),
  ),
  /** The path of a PEM file, relative to the base directory. */
  ca: v.optional(v.string()),
  /** Longer than the switch's rack takes to replace the switch: its `drainTimeout`, and 2 s. */
  wait: v.optional(v.pipe(v.number(), v.minValue(0)), 15_000),
  token: Token,
});

type Ctx = DeviceContext<NoPorts, Ports, v.InferOutput<typeof UplinkConfig>>;
/** What a port does and emits by the names that the connectors give, which no type here knows. */
type Implementation = Record<string, (input: unknown, call: CallContext) => unknown>;
type Emit = (payload: unknown) => Promise<void>;

/** Whether a text starts with a certificate that can be read. */
function holdsCertificate(pem: string): boolean {
  try {
    new X509Certificate(pem);
    return true;
  } catch {
    // Its error is OpenSSL's own, and says nothing that an operator could use.
    return false;
  }
}

/**
 * A connector with the same members, which take any value: the provider checks them, in its rack. A
 * schema that transforms a value would do so twice otherwise.
 */
function unchecked({ id, members }: Connector): Connector {
  const same: Members = {};
  for (const [name, { kind }] of Object.entries(members)) {
    same[name] = kind === "rpc" ? rpc(v.unknown(), v.unknown()) : event(v.unknown());
  }
  return connector(id, same);
}

/** What a switch lacks for a port of an uplink; `undefined` when it offers the port. */
function lacking(
  name: string,
  mine: ConnectorInfo,
  offered: Record<string, ConnectorInfo>,
): string | undefined {
  const theirs = Object.hasOwn(offered, name) ? offered[name] : undefined;
  if (theirs === undefined) return `the switch offers no port ${name}`;
  if (theirs.id !== mine.id) {
    return `the switch offers ${cutText(theirs.id, 200)} as ${name}, not ${mine.id}`;
  }
  for (const [member, kind] of Object.entries(mine.members)) {
    if (theirs.members[member] !== kind) return `${mine.id} of the switch has no ${kind} ${member}`;
  }
  return undefined;
}

/** What a call is for: a member of a port, and the id of that one's connector. */
interface Target {
  port: string;
  member: string;
  connector: string;
}

/** A call of a device above, until it has its result, or has failed. */
class Pending {
  readonly target: Target;
  /** `<port>.<member>`, for messages. */
  readonly where: string;
  /** The input without its stream. */
  readonly input: unknown;
  /** The stream of the input, and the key of the property that it is. */
  readonly stream: { sender: StreamSender; key: string | null } | undefined;
  readonly deadline: number;
  readonly result: Promise<unknown>;
  readonly succeed: (value: unknown) => void;
  /** Where the call is under way: the connection, and its number and that of its stream there. */
  on: { connection: Connection; id: number; stream: number | undefined } | undefined;
  readonly #reject: (error: RackError) => void;

  /** @throws RackError `RACK_INVALID_INPUT` for an input with more than one stream. */
  constructor(target: Target, input: unknown, deadline: number) {
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    this.target = target;
    this.where = `${target.port}.${target.member}`;
    this.deadline = deadline;
    this.result = promise;
    this.succeed = resolve;
    this.#reject = reject;
    const taken = takeStream(input, "RACK_INVALID_INPUT", this.where);
    this.input = taken === undefined ? input : taken.value;
    if (taken !== undefined) {
      const options = streamOptions(this.where, () => {});
      const sender = new StreamSender(taken.stream, "RACK_INVALID_INPUT", options);
      this.stream = { sender, key: taken.key };
    }
  }

  /** Fails the call, and ends the stream of its input. */
  fail(error: RackError): void {
    this.stream?.sender.cancel(error);
    this.#reject(error);
  }
}

/** One WebSocket to the switch, from the attempt to connect until it's over. */
class Connection {
  /** The calls under way here, by their numbers. */
  readonly calls = new Map<number, Pending>();
  /** The switch takes no more calls here, but answers those that it took. */
  left = false;
  readonly #client: SwitchClient;
  readonly #streams: StreamChannel;
  /** The numbers of the streams that come with the results of calls. */
  readonly #outputs = new Set<number>();
  readonly #deadline: ReturnType<typeof setTimeout>;
  #ws: WebSocket | undefined;
  #session: Session<"uplink"> | undefined;
  #over = false;
  #look: ReturnType<typeof setTimeout> | undefined;

  constructor(client: SwitchClient) {
    this.#client = client;
    this.#streams = new StreamChannel(
      (message) => {
        if (message.k === "chunk") this.#session?.sendPiece(encodeMessage(message));
        else this.send(message);
      },
      () => this.#hasRoom(),
    );
    // Bun's client has no timeout of its own, for any step of an attempt.
    this.#deadline = setTimeout(
      () => this.end(`the switch didn't answer within ${ATTEMPT_MS} ms`, 1013),
      ATTEMPT_MS,
    );
  }

  /** Connects. What fails ends the connection, and never this. */
  async open(): Promise<void> {
    const { baseDir, config } = this.#client.ctx;
    let ca: string | undefined;
    if (config.ca !== undefined) {
      try {
        ca = await Bun.file(resolve(baseDir, config.ca)).text();
      } catch (error) {
        // Without the path, which comes behind a comma: other racks can hear of this as well.
        this.end(`ca can't be read: ${(error as Error).message.split(", ")[0]}`);
      }
      // Bun's client would say only that it failed to connect.
      if (ca !== undefined && !holdsCertificate(ca)) this.end("ca holds no certificate");
      if (this.#over) return;
    }
    const ws = new WebSocket(config.url, {
      // Said outright, since NODE_TLS_REJECT_UNAUTHORIZED=0 turns it off otherwise.
      tls: { rejectUnauthorized: true, ...(ca === undefined ? {} : { ca }) },
      perMessageDeflate: false,
    });
    ws.binaryType = "arraybuffer";
    this.#ws = ws;
    let why = "";
    let closing: ReturnType<typeof setTimeout> | undefined;
    ws.onopen = () => {
      const socket = {
        send(bytes: Uint8Array) {
          if (ws.readyState !== WebSocket.OPEN) return false;
          ws.send(bytes);
          return true;
        },
        buffered: () => ws.bufferedAmount,
        close(code: number, reason: string) {
          // A client may say only 1000, and the codes from 3000 on.
          ws.close(code === 1000 ? code : code + 3000, reason);
          // Bun's client waits without end for the other side to close as well.
          closing = setTimeout(() => ws.terminate(), CLOSE_MS);
        },
      };
      this.#session = new Session("uplink", config.token, socket, {
        proved() {},
        message: (message) => this.#take(message),
        ended: (reason) => this.#ended(reason),
      });
    };
    ws.onmessage = ({ data }) => {
      this.#session?.receive(data);
      this.#streams.resume();
    };
    ws.onerror = (error) => {
      // Without Bun's own start of the text, which names the URL again.
      const text = (error as ErrorEvent).message ?? "";
      why = text.replace(/^WebSocket connection to '[^']*' failed: /, "");
    };
    ws.onclose = ({ code, reason }) => {
      clearTimeout(closing);
      const text = reason === "" && why !== "" ? why : closedWith(code, reason);
      if (this.#session === undefined) this.#ended(text);
      else this.#session.lost(text, code);
    };
  }

  /** The bytes that wait to go out. */
  get unsent(): number {
    return this.#session?.buffered ?? 0;
  }

  /** The switch has named its ports, and so the attempt has succeeded. */
  succeeded(): void {
    clearTimeout(this.#deadline);
  }

  /** Sends a message, unless the connection is over. */
  send(message: Message): void {
    this.#session?.send(message);
  }

  /** Sends a call with its number. One whose input can't cross fails. */
  call(pending: Pending, id: number): void {
    const { input, deadline, stream } = pending;
    const { port, member } = pending.target;
    const number = stream === undefined ? undefined : this.#streams.attach(stream.sender);
    const s: StreamSlot | undefined =
      number === undefined ? undefined : [stream?.key ?? null, number];
    const ms = Number.isFinite(deadline) ? Math.max(1, deadline - Date.now()) : undefined;
    pending.on = { connection: this, id, stream: number };
    this.calls.set(id, pending);
    try {
      this.send({ t: "call", id, port, member, input, ms, s });
    } catch (error) {
      this.calls.delete(id);
      // The switch knows of neither the call nor its stream, so it hears of no end.
      stream?.sender.lost(error as RackError);
      pending.fail(error as RackError);
    }
  }

  /** The caller has given a call up. */
  cancel(id: number): void {
    if (this.calls.delete(id)) this.send({ t: "cancel", id });
  }

  /** Gives back the calls after the one numbered `taken`, of which the switch has started nothing. */
  leave(taken: number): Pending[] {
    this.left = true;
    const untaken: Pending[] = [];
    for (const [id, pending] of this.calls) {
      if (id <= taken) continue;
      this.calls.delete(id);
      const stream = pending.on?.stream;
      if (stream !== undefined) this.#streams.forgetSender(stream);
      pending.on = undefined;
      untaken.push(pending);
    }
    return untaken;
  }

  /**
   * Ends the connection, or the attempt.
   *
   * @param code As the switch would close it: 1000 when this side is done with it.
   */
  end(reason: string, code = 1000): void {
    if (this.#session === undefined) {
      this.#ws?.terminate();
      this.#ended(reason);
    } else this.#session.end(reason, code);
  }

  #ended(reason: string): void {
    if (this.#over) return;
    this.#over = true;
    clearTimeout(this.#deadline);
    clearTimeout(this.#look);
    const error = new RackError(
      "RACK_LINK_DOWN",
      `the connection to ${this.#client.ctx.config.url} broke: ${reason}`,
    );
    this.#streams.close(error);
    for (const pending of this.calls.values()) pending.fail(error);
    this.calls.clear();
    this.#client.ended(this, reason);
  }

  #hasRoom(): boolean {
    const session = this.#session;
    if (session === undefined || session.pieces < ROOM) return true;
    // Bun's client doesn't say when it has sent what waited.
    this.#look ??= setTimeout(() => {
      this.#look = undefined;
      this.#streams.resume();
    }, LOOK_MS);
    return false;
  }

  #take(message: Exclude<Takes["uplink"], Alive>): void {
    switch (message.t) {
      case "ports":
        this.#client.offered(this, message);
        return;
      case "result":
        this.#result(message);
        return;
      case "stream":
        this.#streams.onMessage(message);
        return;
      case "event":
        this.#client.event(this, message);
        return;
      case "missed":
        this.#client.missed(this, message.count);
        return;
      case "leaving":
        this.#client.leaving(this, message.taken);
        return;
      case "left":
        if (!this.left) throw new Error("the other rack ended a connection out of turn");
        this.end("the switch left it");
        return;
    }
  }

  #result(message: Result): void {
    const { id } = message;
    const slot = message.ok ? message.s : undefined;
    if (slot !== undefined && this.#outputs.has(slot[1])) {
      throw new Error("the other rack sent two streams with one number");
    }
    const pending = this.calls.get(id);
    this.calls.delete(id);
    let error: RackError;
    if (pending === undefined) error = new RackError("RACK_CANCELLED", "the caller gave up");
    else if (!message.ok) error = fromWireError(message.error);
    else if (namesFile(pending.target.connector, message.value)) {
      // The panel here would open that path on this machine, and send what it finds.
      const text = "the other rack answered with the path of a file, which means nothing here";
      error = new RackError("RACK_INVALID_OUTPUT", `${pending.where}: ${text}`);
    } else {
      pending.succeed(
        slot === undefined ? message.value : this.#withStream(pending, message.value, slot),
      );
      return;
    }
    if (slot !== undefined) this.#streams.refuse(slot[1], error);
    pending?.fail(error);
  }

  #withStream({ where }: Pending, value: unknown, [key, number]: StreamSlot): unknown {
    this.#outputs.add(number);
    const options = streamOptions(where, () => this.#outputs.delete(number));
    return putStream(value, key, this.#streams.receive(number, options).stream);
  }
}

/** What an instance of an uplink holds: its connection, and what it knows of the switch's events. */
class SwitchClient {
  readonly ctx: Ctx;
  readonly #ports: Ports;
  readonly #events = new Map<string, Emit>();
  /** The name of the numbers of the switch's events, and the number of the last one that came. */
  #epoch: string | undefined;
  #last = 0;
  /** The ports whose events have gone on to the devices above, up to that one. */
  #followed: string[] = [];
  #eventsSince: number | null = null;
  /** What the devices above missed, for the log. */
  readonly #missed = new MissedEvents((missed) => {
    for (const [url, count] of missed) {
      this.ctx.log.warn(`missed ${count} events of ${url}, which its switch no longer has`);
    }
  });
  /** The ports that the switch lacked as the last connection opened, each with the reason. */
  #refused: Record<string, string> = {};
  #since = Date.now();
  #reason: string | null = "it hasn't connected yet";
  /** The one that has yet to open, the one that takes calls, and with them those that are left. */
  #attempt: Connection | undefined;
  #current: Connection | undefined;
  readonly #connections = new Set<Connection>();
  #delay = FIRST_DELAY;
  #retry: ReturnType<typeof setTimeout> | undefined;
  /** Calls wait for a connection until this timer fires, and fail at once after that. */
  #waitTimer: LongTimer | undefined;
  #callsWait = true;
  readonly #waiting = new Set<Pending>();
  /** Looks whether the connection has room for those of them that it had none for. */
  #look: ReturnType<typeof setTimeout> | undefined;
  /** The calls that wait, or are under way. */
  #calls = 0;
  /** The number of the next call, on whichever connection. */
  #nextId = 1;
  /** The switch left the last connection, and so is most likely being replaced. */
  #leftBySwitch = false;
  /** The log has a warning that there is no connection. */
  #warned = false;
  #running = false;
  #closed = false;

  constructor(ctx: Ctx, ports: Ports) {
    this.ctx = ctx;
    this.#ports = ports;
    const emit = ctx.emit as unknown as Record<string, Record<string, Emit>>;
    for (const [port, { members }] of Object.entries(ports)) {
      for (const member of Object.keys(members)) {
        const emits = emit[port]?.[member];
        if (emits !== undefined) this.#events.set(`${port}.${member}`, emits);
      }
    }
  }

  // ---- What the devices above see ----

  state(): v.InferOutput<typeof State> {
    return {
      connected: this.#current !== undefined,
      since: this.#since,
      reason: this.#reason,
      refused: this.#refused,
      eventsSince: this.#eventsSince,
    };
  }

  #tell(): void {
    const { uplink } = this.ctx.emit as unknown as { uplink: { changed: Emit } };
    void uplink.changed(this.state());
  }

  /** Events may be missing before now. */
  #renewEvents(): void {
    // Always another value, since a device above looks only whether it has changed.
    this.#eventsSince = Math.max(Date.now(), (this.#eventsSince ?? 0) + 1);
  }

  /** Makes a call in the other rack. */
  async call(target: Target, input: unknown, call: CallContext): Promise<unknown> {
    if (this.#calls >= CALLS_MAX) {
      const text = `${CALLS_MAX} calls to ${this.ctx.config.url} are under way, or wait for a connection`;
      throw new RackError("RACK_OVERLOADED", text);
    }
    const pending = new Pending(target, input, call.deadline);
    const giveUp = () => {
      this.#waiting.delete(pending);
      pending.on?.connection.cancel(pending.on.id);
      // When its time is over, the caller can hear so from here before it notices itself.
      pending.fail(call.signal.reason as RackError);
    };
    call.signal.addEventListener("abort", giveUp, { once: true });
    this.#calls++;
    try {
      if (call.signal.aborted) giveUp();
      else this.#place(pending);
      return await pending.result;
    } finally {
      this.#calls--;
    }
  }

  /**
   * Sends a call, or has it wait for a connection.
   *
   * @param waited Whether it has waited already. Any other goes behind those that still wait.
   */
  #place(pending: Pending, waited = false): void {
    const connection = this.#current;
    const { url } = this.ctx.config;
    const { port } = pending.target;
    if (connection === undefined) {
      if (!this.#callsWait || this.#closed) {
        pending.fail(new RackError("RACK_LINK_DOWN", `no connection to ${url}: ${this.#reason}`));
        return;
      }
      this.#waiting.add(pending);
      this.#dial();
    } else if (Object.hasOwn(this.#refused, port)) {
      const text = `${pending.where}: ${this.#refused[port]}`;
      pending.fail(new RackError("RACK_NO_ROUTE", text));
    } else if (connection.unsent > REFUSE_ABOVE) {
      pending.fail(
        new RackError("RACK_OVERLOADED", `the connection to ${url} has too much unsent`),
      );
    } else if (!waited && this.#waiting.size > 0) this.#waiting.add(pending);
    else connection.call(pending, this.#nextId++);
  }

  /**
   * Places the calls that wait, in their order: a connection is there, or none is to come in time. A
   * connection that has too much unsent refuses only new calls: these go out as it takes them, since
   * they came over a while, and only the loss has them go at once.
   */
  #placeWaiting(): void {
    clearTimeout(this.#look);
    for (const pending of [...this.#waiting]) {
      if (this.#current !== undefined && this.#current.unsent > REFUSE_ABOVE) {
        // Bun's client doesn't say when it has sent what waited.
        this.#look = setTimeout(() => this.#placeWaiting(), LOOK_MS);
        return;
      }
      this.#waiting.delete(pending);
      this.#place(pending, true);
    }
  }

  // ---- Connecting ----

  /** The device is in service: it connects, and connects again, until {@link SwitchClient.stop}. */
  start(): void {
    this.#running = true;
    this.#startWait();
    this.#dial();
  }

  /** The device leaves service, and connects only for the calls that it still has. */
  stop(): void {
    this.#running = false;
    this.#missed.end();
  }

  /** Ends every connection, and fails every call. */
  close(): void {
    this.#closed = true;
    const reason = "the uplink stopped";
    for (const connection of this.#connections) connection.end(reason);
    this.#reason = reason;
    clearTimeout(this.#retry);
    this.#waitTimer?.clear();
    this.#placeWaiting();
  }

  get #wanted(): boolean {
    return !this.#closed && (this.#running || this.#waiting.size > 0);
  }

  #startWait(): void {
    this.#callsWait = true;
    this.#waitTimer?.clear();
    this.#waitTimer = armTimer(this.ctx.config.wait, () => {
      this.#callsWait = false;
      this.#placeWaiting();
    });
  }

  #dial(): void {
    if (!this.#wanted || this.#retry !== undefined) return;
    if (this.#attempt !== undefined || this.#current !== undefined) return;
    this.#attempt = new Connection(this);
    this.#connections.add(this.#attempt);
    void this.#attempt.open();
  }

  /** A connection is over, or an attempt: one that the switch left has its successor already. */
  ended(connection: Connection, reason: string): void {
    this.#connections.delete(connection);
    if (connection === this.#current) this.#lose(reason);
    else if (connection === this.#attempt) this.#down(reason);
  }

  #lose(reason: string): void {
    this.#current = undefined;
    this.#since = Date.now();
    this.#startWait();
    this.#down(reason);
  }

  /** There is no connection, or still none: the next attempt comes in a while. */
  #down(reason: string): void {
    this.#attempt = undefined;
    const news = reason !== this.#reason;
    this.#reason = reason;
    // That a device which leaves service has no connection is no news to anyone.
    if (!this.#wanted) return;
    const expected = this.#leftBySwitch && this.#callsWait;
    if (news || !(expected || this.#warned)) {
      const text = `no connection to ${this.ctx.config.url}: ${reason}`;
      this.ctx.log[expected ? "info" : "warn"](text);
    }
    if (!expected) this.#warned = true;
    if (news) this.#tell();
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      this.#dial();
    }, this.#delay);
    this.#delay = Math.min(LONGEST_DELAY, this.#delay * 2);
  }

  // ---- What the switch says ----

  /** The switch has named its ports, and where its events are. */
  offered(connection: Connection, { epoch, next, ports }: PortsOffered): void {
    if (connection !== this.#attempt) {
      throw new Error("the other rack offered its ports out of turn");
    }
    const { log, config } = this.ctx;
    const before = this.#refused;
    const refused: Record<string, string> = {};
    for (const [name, port] of Object.entries(this.#ports)) {
      const why = lacking(name, describeConnector(port), ports);
      if (why === undefined) continue;
      refused[name] = why;
      if (before[name] !== why) log.warn(`calls of ${name} fail: ${why}`);
    }
    this.#refused = refused;
    const followed = Object.keys(this.#ports).filter((name) => !Object.hasOwn(refused, name));
    // Until now, the events of a port went nowhere that the switch didn't offer, or that the
    // instance before didn't provide.
    const back = followed.some((name) => !this.#followed.includes(name));
    this.#followed = followed;
    let after = next - 1;
    if (this.#epoch === epoch && this.#last < next) {
      after = this.#last;
      if (back) this.#renewEvents();
    } else {
      if (this.#epoch !== undefined) {
        // All that a switch has which started anew is new. One of the same name, but with fewer
        // events than before, went back in time, such as with its whole machine, and only what
        // comes next is new.
        if (this.#epoch !== epoch) after = 0;
        log.warn(`the switch at ${config.url} started anew: events in between may be missing`);
      }
      this.#renewEvents();
    }
    this.#epoch = epoch;
    this.#last = after;
    connection.send({ t: "open", after });
    connection.succeeded();
    this.#attempt = undefined;
    this.#current = connection;
    this.#waitTimer?.clear();
    this.#delay = FIRST_DELAY;
    this.#leftBySwitch = false;
    this.#warned = false;
    this.#since = Date.now();
    this.#reason = null;
    log.info(`connected to ${config.url}`);
    this.#tell();
    this.#placeWaiting();
  }

  /** The switch takes no more calls on a connection. Those that it didn't take go on the next one. */
  leaving(connection: Connection, taken: number): void {
    if (connection !== this.#current || taken >= this.#nextId) {
      throw new Error("the other rack left a connection out of turn");
    }
    const untaken = connection.leave(taken);
    this.#leftBySwitch = true;
    this.#lose("the switch left the last one");
    // They came before those that still waited for room.
    const later = [...this.#waiting];
    this.#waiting.clear();
    for (const pending of [...untaken, ...later]) this.#place(pending);
    const [oldest, ...others] = [...this.#connections].filter(({ left }) => left);
    if (others.length < LEFT_MAX) return;
    oldest?.end(`the switch has left ${LEFT_MAX} others since`, 1013);
  }

  event(connection: Connection, { n, port, event, payload }: Happened): void {
    if (connection !== this.#current || n !== this.#last + 1) {
      throw new Error("the other rack sent an event out of turn");
    }
    this.#last = n;
    if (!Object.hasOwn(this.#refused, port)) void this.#events.get(`${port}.${event}`)?.(payload);
  }

  missed(connection: Connection, count: number): void {
    if (connection !== this.#current) throw new Error("the other rack missed events out of turn");
    this.#last += count;
    this.#renewEvents();
    this.#missed.add(this.ctx.config.url, count);
    this.#tell();
  }

  // ---- What the next instance goes on from ----

  snapshot(): v.InferOutput<typeof Snapshot> {
    return {
      url: this.ctx.config.url,
      epoch: this.#epoch,
      last: this.#last,
      followed: this.#followed,
      eventsSince: this.#eventsSince,
      refused: this.#refused,
    };
  }

  /** Goes on from the state of the instance before, unless a device of another kind had its name. */
  restore(state: unknown, stale: boolean): void {
    if (!v.is(Snapshot, state)) return;
    const { url } = this.ctx.config;
    this.#eventsSince = state.eventsSince;
    // Another address is another switch, and its events have other numbers.
    if (state.url !== url) return;
    if (stale) {
      // The other instance passed events on, which would come a second time.
      this.ctx.log.warn(`events of ${url} may be missing, since another version went on with them`);
      return;
    }
    this.#epoch = state.epoch;
    this.#last = state.last;
    this.#followed = state.followed;
    this.#refused = state.refused;
  }
}

/** What {@link uplink} makes an uplink of. */
export interface UplinkSpec<P extends Ports> {
  /** Model name of the device. */
  model: string;
  /** The ports that it provides, each under the name that it has at the switch. */
  provides: P;
}

/**
 * Makes a device that provides ports of another rack, which the switch there offers, as if their
 * device were in this one. Export it as the default export of a device file, with the connectors that
 * the racks share. It also provides {@link Uplink} as `uplink`, which says how the connection is.
 *
 * Its configuration: `url`, the switch's address, with `wss:` beyond loopback; `ca`, the path of a PEM
 * file with the authorities that may have signed the switch's certificate, in place of those that Bun
 * trusts; `wait`, how long calls wait for a connection, 15,000 ms by default; and `token`, the
 * switch's. It is replaced by a cold swap.
 *
 * Beside what the provider answers, its calls fail with `RACK_LINK_DOWN` when the connection breaks,
 * though the provider may have run them, and when none comes within `wait`; with `RACK_NO_ROUTE` for a
 * port that the switch doesn't offer as it is here; with `RACK_OVERLOADED` when too much is under way;
 * and with `RACK_INVALID_INPUT` and `RACK_INVALID_OUTPUT` for a value that can't cross.
 *
 * @param spec Its model, and the ports that it provides.
 * @returns The device definition.
 * @throws RackError `RACK_MANIFEST` when a field is malformed, or a port has the name `uplink`; the
 *   device then fails to boot.
 */
export function uplink<P extends Ports>({
  model,
  provides,
}: UplinkSpec<P>): DeviceDefinition<NoPorts, Ports, typeof UplinkConfig> {
  checkConnectors(`uplink ${model}: provides`, provides);
  if (Object.hasOwn(provides, "uplink")) {
    throw new RackError(
      "RACK_MANIFEST",
      `uplink ${model}: provides.uplink is a port that every uplink has already`,
    );
  }
  const ports: Ports = { uplink: Uplink };
  for (const [name, port] of Object.entries(provides)) ports[name] = unchecked(port);
  let client: SwitchClient;
  return device<NoPorts, Ports, typeof UplinkConfig>({
    model,
    provides: ports,
    config: UplinkConfig,
    swap: "cold",
    powerOn(ctx) {
      client = new SwitchClient(ctx, provides);
      const implementations: Record<string, Implementation> = {
        uplink: { state: () => client.state() },
      };
      for (const [port, { id, members }] of Object.entries(provides)) {
        const implementation: Implementation = {};
        for (const [member, { kind }] of Object.entries(members)) {
          if (kind !== "rpc") continue;
          const target = { port, member, connector: id };
          implementation[member] = (input, call) => client.call(target, input, call);
        }
        implementations[port] = implementation;
      }
      return implementations;
    },
    restore: (_ctx, state, _from, stale) => client.restore(state, stale),
    activate: () => client.start(),
    deactivate: () => client.stop(),
    snapshot() {
      // First, since an event that came after it would come to the next instance as well.
      client.close();
      return client.snapshot();
    },
    powerOff: () => client.close(),
  });
}
