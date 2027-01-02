/**
 * Worker host for one `sled` device instance.
 *
 * The rack main thread starts this module in a fresh Worker and boots it with a firmware URL.
 * The host loads the firmware, reports FRU data, and runs lifecycle hooks on request. It carries
 * the device's traffic: calls from outside the rack arrive on the data channel, and calls,
 * results, subscriptions, and events between devices travel on links that the backplane hands
 * over the control channel. The host validates RPC input and output for the ports the device
 * provides and the payloads it publishes, owns the timeouts of the calls the device makes, queues
 * calls and events while a slot is held, moves the buffers that calls and results transfer,
 * counts calls and events, and writes the messages and the data of the device's log entries within
 * their bounds.
 *
 * @decision .agents/decisions/261116_024226-backplane-links.md#links
 * @decision .agents/decisions/261116_024226-backplane-links.md#boot-and-fru
 * @decision .agents/decisions/261116_024226-backplane-links.md#rpc
 * @decision .agents/decisions/261116_024226-backplane-links.md#events
 * @decision .agents/decisions/261116_024226-backplane-links.md#in-flight-calls-holding-and-draining
 * @decision .agents/decisions/261226_001038-events-across-swaps.md#which-events-go-out
 * @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
 * @decision .agents/decisions/261226_001038-events-across-swaps.md#bounds
 * @decision .agents/decisions/261226_001038-events-across-swaps.md#the-protocol
 * @decision .agents/decisions/261116_024226-backplane-links.md#where-validation-happens
 * @decision .agents/decisions/261116_035534-call-metrics.md#counters
 * @decision .agents/decisions/261116_213839-transfer-and-shared-buffers.md#transfer
 * @decision .agents/decisions/261112_043034-device-api.md#device-context
 * @decision .agents/decisions/261117_062959-watchdog.md#two-kinds-of-watchdog
 * @decision .agents/decisions/261117_062959-watchdog.md#feeding-and-checking
 * @decision .agents/decisions/261117_063228-bounded-backlogs.md#bounded-calls
 * @decision .agents/decisions/261117_063228-bounded-backlogs.md#bounded-events
 * @decision .agents/decisions/261117_063228-bounded-backlogs.md#stale-calls
 * @decision .agents/decisions/261118_071155-backplane-streams.md#streams-in-calls
 * @decision .agents/decisions/261118_071155-backplane-streams.md#timeouts
 * @decision .agents/decisions/261118_071155-backplane-streams.md#cancellation-and-errors
 * @decision .agents/decisions/261118_071155-backplane-streams.md#swaps-and-resets
 * @decision .agents/decisions/261118_071155-backplane-streams.md#observation
 * @decision .agents/decisions/261118_070617-panels-as-devices.md#listeners
 * @decision .agents/decisions/261118_070617-panels-as-devices.md#when-listeners-listen
 * @decision .agents/decisions/261210_222347-long-timeouts.md#where-the-rack-uses-it
 * @decision .agents/decisions/261210_222347-long-timeouts.md#calls-and-streams
 * @decision .agents/decisions/261210_222556-worker-channels.md#what-is-checked-and-where
 * @decision .agents/decisions/261210_222556-worker-channels.md#what-a-failed-check-does
 * @decision .agents/decisions/261211_073412-device-log-data.md#a-devices-thread-writes-its-log-data
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
 * @decision .agents/decisions/270102_051400-answers-that-stream-as-in-buns-server.md#decision
 */
import { type ConnectorInfo, describeConnector, type EventSpec } from "./connector.ts";
import {
  type ActivateScope,
  type CallContext,
  type CallOptions,
  checkNeeds,
  type DeviceContext,
  type DeviceDefinition,
  type DeviceLog,
  type HookName,
  isDevice,
  isEvery,
  isOwn,
  isPatched,
  type LogLevel,
  type Needs,
  needConnector,
  type ReachedDevice,
  type Watchdog,
} from "./device.ts";
import {
  cutMessage,
  failureCode,
  fromWireError,
  isCloneable,
  RackError,
  toWireError,
  type WireError,
  writeLogData,
} from "./errors.ts";
import { importFirmware } from "./firmware.ts";
import { ListenerHost } from "./listeners.ts";
import { LogBudget } from "./logbudget.ts";
import {
  type CalledRpcMetrics,
  countError,
  type EmittedEventMetrics,
  errorCounts,
  type InstanceMetrics,
  type LoopMetrics,
  type NeedMetrics,
  type PortMetrics,
  type ReceivedEventMetrics,
  type ServedRpcMetrics,
  type StreamMetrics,
} from "./metrics.ts";
import { setBaseDir } from "./packaged.ts";
import {
  type AnswerMessage,
  type AttachRequest,
  type BootRequest,
  type CallResult,
  type ControlNotice,
  type ControlReply,
  type ControlRequest,
  controlPortOf,
  type DescribeRequest,
  type DrainRequest,
  type EndRequest,
  type Fru,
  type HoldEventsRequest,
  type HookRequest,
  type InjectedFault,
  isDataToWorker,
  isToConsumer,
  isToProvider,
  type LinkCall,
  type LiveRequest,
  type LogNotice,
  type Marker,
  type NeedDownRequest,
  type NeedFailRequest,
  type NeedHoldRequest,
  type NeedInfo,
  type NeedLinkRequest,
  type NeedMembersRequest,
  QUEUE_LIMIT,
  type Reservation,
  type ReserveAsk,
  SHARED_HOOKS,
  SHARED_LISTENERS,
  SHARED_LOOP,
  SHARED_SERVING,
  SHARED_WATCHDOGS,
  type ToConsumer,
  type ToProvider,
  WATCHDOG_LIMIT,
  WATCHDOG_MIN,
  WATCHDOG_RATE,
  type WatchdogNotice,
} from "./protocol.ts";
import { validate } from "./schema.ts";
import {
  cancelStreams,
  putStream,
  StreamChannel,
  type StreamReceiver,
  StreamSender,
  type StreamSlot,
  takeStream,
} from "./streams.ts";
import { armTimer, CallTimeouts, type LongTimer, type TimedCall } from "./timers.ts";
import { detach, moveInto, transferList, untransferable } from "./transfer.ts";
import { after, afterAll, forget, gather, listen, waitingOf } from "./turns.ts";

// Untyped on purpose: implementations come from device code and are checked at powerOn.
type Impl = (input: unknown, call: CallContext) => unknown;
type EventHandler = (payload: unknown, from?: string) => void | Promise<void>;
/** What a call ended with; its error is what its caller gets, as {@link failureCode} says. */
type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };

interface Booted {
  def: DeviceDefinition;
  ctx: DeviceContext;
  name: string;
}

/** A call the device made through one of its needs; `timeouts` runs its timeout. */
interface Outgoing extends TimedCall<Outgoing> {
  readonly need: NeedState;
  readonly member: string;
  readonly stats: CalledRpcMetrics;
  readonly started: number;
  readonly deadline: number;
  /** The call's timeout in ms; for a call with an input stream, it runs from that stream's end. */
  readonly ms: number;
  /** Idle timeout of the call's streams, in ms. */
  readonly idle: number;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  /** The input until the call goes out on a link. */
  input: unknown;
  /**
   * The buffers the call took from the caller, or the ones it moved into its queued input. They
   * leave with the input; any still attached when the call settles are detached.
   */
  transfer: ArrayBuffer[] | undefined;
  /** The caller's signal, which the call listens to as an `EventListenerObject` until it ends. */
  signal: AbortSignal | undefined;
  /** Shared by every call, so that listening to a signal creates no function per call. */
  readonly handleEvent: (this: Outgoing) => void;
  /** The link the call went out on, and its id there; unset while the call waits. */
  link: NeedLink | undefined;
  id: number;
  queued: boolean;
  /** The result came, or the call failed: its promise has settled. */
  settled: boolean;
  /** The input stream, from the call until it ends. */
  sender: StreamSender | undefined;
  /** Where the input stream goes in the input: a top-level key, or `null` for the input itself. */
  key: string | null;
  /** The output stream, from the result until it ends. */
  receiver: StreamReceiver | undefined;
  /** The call's streams that haven't ended; the call is unfinished until none is left. */
  streams: number;
  /** Counted as finished: it settled, and its streams ended. */
  finished: boolean;
}

/** The consumer end of a link. */
interface NeedLink {
  readonly id: number;
  readonly port: MessagePort;
  /** `<device>.<port>` at the other end, for messages. */
  readonly provider: string;
  /** The device at the other end, which a warning of a malformed message names. */
  readonly from: string;
  /** A message on the link failed its check, and the log said so. */
  warned: boolean;
  /**
   * Calls that went out on the link and that nothing has answered yet, by their id on the link. One
   * that timed out, or that was cancelled, stays until the provider has taken that.
   */
  readonly pending: Map<number, Outgoing>;
  nextId: number;
  /** Events taken off the link; the provider learns the count in batches. */
  taken: number;
  /** The provider knows that it has the need's subscriptions. */
  ready: boolean;
  /** The streams of the calls on the link, in both directions. */
  readonly streams: StreamChannel;
}

/** The calls, links, and subscriptions of one need. */
interface NeedState {
  readonly name: string;
  /** The link new calls go out on; unset while the need has no provider instance. */
  current: NeedLink | undefined;
  /** Every link of the need that may still bring results, the current one included. */
  readonly links: Map<number, NeedLink>;
  /** New calls wait in `queue` instead of going out. */
  held: boolean;
  queue: Outgoing[];
  /** Calls of the need that haven't settled, sent or queued; at most `queueLimit`. */
  unfinished: number;
  /** Event handlers by event name; a name is present while it has handlers. */
  readonly handlers: Map<string, Set<{ handler: EventHandler }>>;
  /**
   * The events that the provider at the current link was asked for: those with handlers, and those
   * without any for a moment; see {@link subscribe}.
   */
  readonly subscribed: Set<string>;
  /** A timer runs that ends the subscriptions without handlers. */
  leaving: boolean;
  readonly calls: Map<string, CalledRpcMetrics>;
  readonly events: Map<string, ReceivedEventMetrics>;
  /** For the link of an every need to one device, that device's name, which events carry. */
  readonly from?: string;
  /** For the link of an every need to one device, the every need's name. */
  readonly every?: string;
}

/**
 * An every need: the devices it reaches, and a need state for the link to each, which share the
 * declared need's handlers and counters, so that subscriptions cover every device and
 * `metrics()` counts the calls as one need's, while each device has its own bound of calls.
 *
 * @decision .agents/decisions/261121_065823-hot-plug-directories.md#every-needs
 */
interface EveryState {
  readonly name: string;
  /** The devices that it reaches, as the main thread last sent them, in slot order. */
  list: readonly ReachedDevice[];
  /** A need state for each device that it reaches, or reached while a link may bring results. */
  readonly members: Map<string, NeedState>;
  readonly changed: Set<{ handler: (list: readonly ReachedDevice[]) => unknown }>;
  /** The declared need's state, whose handlers and counters the members share. */
  readonly shared: NeedState;
}

/** The provider end of a link. */
interface ConsumerLink {
  readonly id: number;
  readonly port: MessagePort;
  /** The provided port the link serves. */
  readonly portName: string;
  /** Name of the consumer device. */
  readonly consumer: string;
  /** The consumer's need that the link is of. */
  readonly need: string;
  /** The need's outbox starts with the {@link early} events, when it is made for this link. */
  readonly early: boolean;
  readonly subscriptions: Set<string>;
  /** The consumer has sent its subscriptions. */
  ready: boolean;
  /** The need has turned to another port, and takes no more events of this one. */
  left: boolean;
  /** Calls from the link being served, by their id on the link. */
  readonly serving: Map<number, Served>;
  /** Events sent on the link, and how many of them the consumer reported taken. */
  sent: number;
  taken: number;
  /** The streams of the calls on the link, in both directions. */
  readonly streams: StreamChannel;
  /** A message on the link failed its check, and the log said so. */
  warned: boolean;
}

/** An event that waits for its subscribers, with a copy of its payload. */
interface QueuedEvent {
  readonly port: string;
  readonly event: string;
  readonly payload: unknown;
  readonly stats: EmittedEventMetrics;
}

/**
 * The events of a provided port for one need of a device above. It outlives the instances of that
 * device, and their links: what waits here while the device is replaced goes to its next instance.
 */
interface Outbox {
  /** What it is of: see {@link outboxKey}. */
  readonly key: string;
  readonly consumer: string;
  readonly port: string;
  /** The link on which they go out, of the instance that the rack has installed. */
  link: ConsumerLink | undefined;
  /** The device is being replaced: they wait for the instance that the rack installs. */
  held: boolean;
  /** The events that wait, in order, or `undefined` while they go out at once. */
  queue: QueuedEvent[] | undefined;
}

/** What an instance emits from its `activate` on, for the needs that get their links later. */
interface EarlyEvents {
  readonly queue: QueuedEvent[];
  /** How many more there were of each event, once `queueLimit` waited. */
  readonly lost: Map<EmittedEventMetrics, { readonly port: string; count: number }>;
  /** The keys of the outboxes that sent them: a need gets them once, whatever becomes of it. */
  readonly given: Set<string>;
}

let booted: Booted | undefined;
/** The device's needs: as its file declares them, or as computed from its configuration. */
let declared: Needs = {};
let impls = new Map<string, Map<string, Impl>>();
let scope: { controller: AbortController; cancels: Set<() => void> } | undefined;
const powered = new AbortController();
let callTimeout = 30_000;
/** The most unfinished calls of each need, and the most events waiting on each link. */
let queueLimit = QUEUE_LIMIT;
/**
 * How many events a consumer takes before it tells the provider: often enough that a consumer
 * that keeps up never reaches `queueLimit`, and at most once per 256 events.
 */
let takenBatch = 256;
/**
 * Shared with the main thread, which reads the number of calls being served and the feeds of
 * the watchdogs from it.
 */
let gauge: Int32Array<ArrayBufferLike> = new Int32Array(SHARED_WATCHDOGS + WATCHDOG_LIMIT);
/** How late the timer of the event-loop watchdog runs. */
const loop: LoopMetrics = { delayMs: 0, maxDelayMs: 0 };
/** Which device watchdog counters are in use. */
const armed: boolean[] = new Array<boolean>(WATCHDOG_LIMIT).fill(false);
/** Device watchdogs armed so far, for their default names. */
let watchdogsArmed = 0;
/** The second that runs for {@link tellArmed}: when it ends, and how many watchdogs it told of. */
const second = { ends: 0, told: 0 };
/** The timer for that second's end, while a watchdog waits for it. */
let secondTimer: Timer | undefined;
/** The device watchdogs that wait for that second to end, by their counter. */
const untold = new Map<number, WatchdogNotice>();
/** Whether this instance is the one installed in its slot. */
let installed = false;
/**
 * Whether the instance's events go out: from its `activate` on, until it ends, or until the
 * `powerOff` of one that {@link handedOver} and that another one has replaced.
 */
let emitting = false;
/** Whether the device's state has gone to the next instance, by a snapshot since the `activate`. */
let handedOver = false;
/**
 * The events of the instance until the rack has installed it, and, when a device that was there
 * before it is still to get a link to it, until the rack has settled.
 */
let early: EarlyEvents | undefined;
let since = Date.now();
/** Calls being served, from links and from outside the rack. */
let serving = 0;
/** Calls from outside the rack being served, by backplane call id. */
const external = new Map<number, Served>();
const needs = new Map<string, NeedState>();
/** The every needs, by need name. */
const everyNeeds = new Map<string, EveryState>();
const consumers = new Map<number, ConsumerLink>();
/** The outboxes of the needs that lead to the device's ports, by {@link outboxKey}. */
const outboxes = new Map<string, Outbox>();
/** The token of the last hold marker each link brought. */
const markers = new Map<number, number>();
const drains = new Set<{
  markers: Marker[];
  streams: boolean;
  first: boolean;
  resolve: () => void;
}>();
/** How many drains wait for what had come to the device as they began. */
let behind = 0;
/** The streams of calls from outside the rack, on the data channel; set at boot. */
let dataStreams: StreamChannel | undefined;
/** A message on the data channel failed its check, and the log said so. */
let malformedData = false;
/** Requests to the main thread that wait for their answers, by id. */
const asking = new Map<
  number,
  { resolve: (value: Reservation) => void; reject: (error: unknown) => void }
>();
let nextAsk = 1;
/** The device's listeners. */
const listeners = new ListenerHost({
  name: () => booted?.name ?? "device",
  queueLimit: () => queueLimit,
  ask,
  report: (reports) => post({ op: "listeners", listeners: reports }),
  log,
  note,
  count(index, requests, webSockets) {
    Atomics.store(gauge, SHARED_LISTENERS + 2 * index, requests);
    Atomics.store(gauge, SHARED_LISTENERS + 2 * index + 1, webSockets);
  },
  wake: () => checkDrains(),
  crash: () => process.exit(1),
});
const served = new Map<string, Map<string, ServedRpcMetrics>>();
const emitted = new Map<string, Map<string, EmittedEventMetrics>>();

/**
 * The instance's control port, which the Worker's first message hands over; every control
 * request, reply, answer, and notice travels on it.
 *
 * @decision .agents/decisions/261210_222556-worker-channels.md#the-control-channel
 */
let controlPort: MessagePort | undefined;

/**
 * Posts on the control port. The host posts only once it holds the port: its messages answer the
 * requests that arrive there, or come from device code, which runs only once a request there
 * loaded it.
 *
 * @throws DataCloneError when the message can't be cloned.
 */
function post(message: ControlNotice): void {
  if (controlPort === undefined) throw new Error("the Worker host holds no control port yet");
  controlPort.postMessage(message);
}

/**
 * Writes a log entry: one that the device gave `ctx.log`, or one of the host's own. Its data is
 * written here, in the device's thread, from the values themselves, by the rule of the reported
 * form within 4,096 characters of JSON, and goes as that text, or as `cut: true` without data, so
 * that the rack's main thread neither clones nor writes more than the bound; the device's
 * event-loop watchdog sees the work. The message goes as its `String()`, cut here too to 16,384
 * characters, its start with `…` last when it was longer, so that the main thread receives no more
 * of it; a message that the device joined of others is joined here first.
 *
 * @decision .agents/decisions/261211_073412-device-log-data.md#a-devices-thread-writes-its-log-data
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
 */
function entryOf(level: LogLevel, message: string, data: unknown): LogNotice {
  return { op: "log", level, message: cutMessage(String(message)), ...writeLogData(data) };
}

/**
 * Logs an entry that the device gave `ctx.log`, or one of the host's own whose number the device's
 * code decides. One past the budget of its level is dropped here.
 *
 * @decision .agents/decisions/261223_192543-log-budget.md#the-budget
 */
function log(level: LogLevel, message: string, data?: unknown): void {
  if (logBudget.drops(level)) return;
  const entry = entryOf(level, message, data);
  if (logBudget.takes(level, entry.message.length + (entry.data?.length ?? 0))) post(entry);
}

/**
 * Logs an entry of the host's own whatever the instance logged before: one that comes at most once
 * for a link or an instance, or that says what the budget drops.
 *
 * @decision .agents/decisions/261223_192543-log-budget.md#the-budget
 */
function note(level: LogLevel, message: string, data?: unknown): void {
  post(entryOf(level, message, data));
}

/** What the instance may still log. */
const logBudget = new LogBudget(note);

/**
 * Reports an error from a timer task or an event handler without crashing the device. The error's
 * message is cut before it is joined, so that a long one isn't copied whole into the entry's.
 *
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
 */
function report(where: string, error: unknown): void {
  const wire = toWireError(error);
  log("error", `${where} failed: ${cutMessage(wire.message)}`, { code: wire.code });
}

/** Runs a task, logging both synchronous throws and asynchronous rejections. */
function guarded(where: string, task: () => unknown): Promise<void> {
  try {
    return Promise.resolve(task()).then(
      () => undefined,
      (error) => report(where, error),
    );
  } catch (error) {
    report(where, error);
    return Promise.resolve();
  }
}

function failure(code: string, message: string): Outcome {
  return { ok: false, error: new RackError(code, message) };
}

/** The stream counters of an RPC member, made when one of its calls first carries a stream. */
function streamCounters(stats: { streams?: StreamMetrics }): StreamMetrics {
  stats.streams ??= { opened: 0, open: 0, bytesSent: 0, bytesReceived: 0, errors: errorCounts() };
  return stats.streams;
}

/** The streams of a port, on a link or the data channel. */
function channelOn(port: MessagePort): StreamChannel {
  return new StreamChannel((message, transfer) => port.postMessage(message, transfer ?? []));
}

/**
 * Drops a message on a link that failed its check, and warns once for the link, naming the
 * device at its other end. The receiving device serves on, and the message counts against none.
 *
 * @decision .agents/decisions/261210_222556-worker-channels.md#what-a-failed-check-does
 */
function dropMalformed(link: NeedLink | ConsumerLink, from: string): void {
  if (link.warned) return;
  link.warned = true;
  note("warn", `dropped a malformed message from ${from}`, { from });
}

/** The device that a `<device>.<port>` address names; device names hold no dot. */
function deviceOf(address: string): string {
  const dot = address.indexOf(".");
  return dot < 0 ? address : address.slice(0, dot);
}

// ---- Control channel ----

/**
 * Takes the control port from the Worker's first message, and listens on it alone. The listener
 * is added at the top level of this module, which has no top-level `await`, so it runs before any
 * device code can, and it removes itself: device code's listeners on the Worker's own channel,
 * `self.onmessage`, a listener of `message`, and `parentPort` of `node:worker_threads`, get
 * nothing of racku's, and an event that device code dispatches there reaches no listener of the
 * host. Any other first message ends the Worker with an error before the host reads a request,
 * so no firmware runs.
 *
 * @decision .agents/decisions/261210_222556-worker-channels.md#the-control-channel
 */
function takeControlPort(event: MessageEvent<unknown>): void {
  removeEventListener("message", takeControlPort);
  const port = controlPortOf(event.data);
  if (port === undefined) {
    throw new Error("the Worker's first message must hand over its control port");
  }
  controlPort = port;
  port.addEventListener("message", (message) => {
    const request = (message as MessageEvent<ControlRequest | AnswerMessage | EndRequest>).data;
    if (request.op === "answer") answered(request);
    else if (request.op === "end") endThread();
    else void control(request);
  });
  port.start();
}

addEventListener("message", takeControlPort);

/**
 * Ends the thread, as the rack asks of an instance with listeners. As when the rack terminates it,
 * which it does soon if this doesn't end it, no code of the device runs any more.
 *
 * @decision .agents/decisions/261226_221627-listener-handover.md#how-an-instance-with-listeners-ends
 */
function endThread(): void {
  process.removeAllListeners("exit");
  process.exit(0);
}

/** Asks the main thread, which answers on the control port. */
function ask(question: ReserveAsk): Promise<Reservation> {
  const id = nextAsk++;
  return new Promise((resolve, reject) => {
    asking.set(id, { resolve, reject });
    post({ op: "ask", id, ask: question });
  });
}

function answered(message: AnswerMessage): void {
  const waiting = asking.get(message.id);
  if (waiting === undefined) return;
  asking.delete(message.id);
  if (message.ok) waiting.resolve(message.value);
  else waiting.reject(fromWireError(message.error));
}

async function control(request: ControlRequest): Promise<void> {
  let reply: ControlReply;
  try {
    reply = { id: request.id, ok: true, value: await handle(request) };
  } catch (error) {
    reply = { id: request.id, ok: false, error: toWireError(error) };
  }
  try {
    post(reply);
  } catch {
    // A hook's result, such as snapshot state, and an error's data are device data, which can
    // pass the check of a clone and still fail to post, such as data whose getter throws when it
    // is read a second time. A failure reply then names an error, with its code and message,
    // which are text and always post.
    // @decision .agents/decisions/261210_222701-error-data-in-reports.md#impact
    const what = request.op === "hook" ? request.hook : request.op;
    const message = reply.ok
      ? `${what} returned a value that cannot be cloned`
      : `${what} failed with an error whose data cannot be cloned: ${reply.error.code}: ${reply.error.message}`;
    post({ id: request.id, ok: false, error: { code: "RACK_HOOK_FAILED", message } });
  }
}

function handle(request: ControlRequest): unknown {
  switch (request.op) {
    case "boot":
      return boot(request);
    case "describe":
      return describe(request);
    case "hook":
      return runHook(request);
    case "link":
      return linkNeed(request);
    case "hold":
      return holdNeed(request);
    case "release":
      return setHeld(need(request.need), false);
    case "down":
      return downNeed(request);
    case "fail":
      return failNeed(request);
    case "members":
      return setMembers(request);
    case "attach":
      return attach(request);
    case "holdEvents":
      return holdEvents(request);
    case "live":
      return live(request);
    case "drop":
      return drop(request.link, request.error);
    case "installed":
      installed = request.installed;
      if (installed) {
        emitting = true;
        if (!request.keep) early = undefined;
        for (const state of needStates()) tellReady(state);
        listeners.install();
      }
      return undefined;
    case "settled":
      early = undefined;
      return undefined;
    case "listen":
      return listeners.listen(request.listeners);
    case "unlisten":
      return listeners.unlisten(request.code, request.again === true);
    case "drain":
      return drain(request);
    case "hurry":
      listeners.hurry();
      return checkDrains();
    case "metrics":
      return snapshot();
    case "fault":
      return injectFault(request.kind);
  }
}

/**
 * Causes a fault on purpose, from a task of its own once the reply has gone out, through the
 * paths of a real fault: an exception that no code of the device takes, or an event loop that
 * stays blocked until the event-loop watchdog bites and the rack ends the Worker.
 *
 * @decision .agents/decisions/261119_205416-injected-faults.md#injectfault
 * @decision .agents/decisions/261216_221231-injected-crashes-and-own-listeners.md#what-an-injected-crash-does
 */
function injectFault(kind: InjectedFault): undefined {
  setTimeout(() => {
    if (kind === "crash") {
      leaveUncaught();
      throw new Error("injected crash");
    }
    for (;;) {
      // The injected hang: nothing ends this loop but the end of the Worker.
    }
  }, 0);
  return undefined;
}

/**
 * Leaves the exception that its caller throws next to no code of the device: clears the Worker's
 * capture callback, and removes the listeners of `uncaughtException`, which are all the device's.
 * Where code of the device still takes the exception, a task that follows warns and ends the
 * Worker, so that an injected crash is a crash whatever the device's code registered. A Worker
 * that the exception ends runs no later task.
 *
 * It is a function of its own so that the lines around the throw, which Bun's report of the
 * exception quotes, don't hold the text of the warning.
 *
 * @decision .agents/decisions/261216_221231-injected-crashes-and-own-listeners.md#what-an-injected-crash-does
 */
function leaveUncaught(): void {
  // Scheduled first, so that nothing that the steps below throw keeps it from running.
  setTimeout(() => {
    try {
      note(
        "warn",
        "code of the device took the injected crash, by a way that racku doesn't undo, so racku ends its Worker with exit code 1",
      );
    } catch {
      // The device's code can have replaced a built-in that posting uses. The Worker ends all the
      // same, so the crash isn't silent.
    }
    process.exit(1);
  }, 0);
  try {
    process.setUncaughtExceptionCaptureCallback(null);
  } catch {
    // The device's code can have replaced it with a function that throws, as node:domain does. The
    // exception still ends a Worker whose code has no callback.
  }
  try {
    process.removeAllListeners("uncaughtException");
  } catch {
    // As above, for a Worker whose code has no listener.
  }
}

async function boot(request: BootRequest): Promise<Fru> {
  if (booted !== undefined) throw new RackError("RACK_MANIFEST", "the instance is already booted");
  // Firmware of an executable names its files under the base directory, from the time it loads.
  // @decision .agents/decisions/261120_011627-single-executables.md#running-an-executable
  setBaseDir(request.baseDir);
  const module = (await importFirmware(request.firmware)) as { default?: unknown };
  const def = module.default;
  if (!isDevice(def)) {
    throw new RackError("RACK_MANIFEST", `${request.source} does not default-export a device()`);
  }
  const name = request.name ?? def.model;
  const config = await configFor(def, request.config, name);
  declared = needsFor(def, config, name);
  callTimeout = request.callTimeout;
  queueLimit = request.queueLimit;
  logBudget.limit = request.logLimit;
  takenBatch = Math.max(1, Math.min(256, Math.floor(queueLimit / 4)));
  gauge = new Int32Array(request.gauge);
  feedLoop(request.watchdog);
  since = Date.now();
  prepare(def);
  const ctx = makeContext(def, { name, u: request.u, config, request });
  booted = { def, ctx, name };
  const data = request.port;
  const streams = channelOn(data);
  dataStreams = streams;
  listen(data, (message) => onData(data, streams, message));
  return {
    model: def.model,
    name,
    height: def.height,
    needs: describeNeeds(declared),
    provides: describeProvides(def.provides),
    snapshot: def.snapshot !== undefined,
    restore: def.restore !== undefined,
    priority: def.priority,
    swap: def.swap,
    computedNeeds: def.needsOf !== undefined,
  };
}

async function describe(request: DescribeRequest): Promise<Fru> {
  setBaseDir(request.baseDir);
  const module = (await importFirmware(request.firmware)) as { default?: unknown };
  const def = module.default;
  if (!isDevice(def)) {
    throw new RackError("RACK_MANIFEST", `${request.source} does not default-export a device()`);
  }
  let needs = def.needs;
  let needsError: WireError | undefined;
  if (def.needsOf !== undefined) {
    // Needs computed from the configuration come from the configuration the rack gives. A scan
    // finds that by the model, which this answer tells it, so one without it answers too.
    // @decision .agents/decisions/261118_071513-http-panel-device.md#needs-from-configuration
    try {
      needs = needsFor(def, await configFor(def, request.config, def.model), def.model);
    } catch (error) {
      needsError = toWireError(error);
    }
  }
  return {
    model: def.model,
    name: def.model,
    height: def.height,
    needs: describeNeeds(needs),
    provides: describeProvides(def.provides),
    snapshot: def.snapshot !== undefined,
    restore: def.restore !== undefined,
    priority: def.priority,
    swap: def.swap,
    computedNeeds: def.needsOf !== undefined,
    needsError,
  };
}

/**
 * A device's configuration, as its schema gives it.
 *
 * @throws RackError `RACK_INVALID_CONFIG` when the schema refuses it.
 */
async function configFor(def: DeviceDefinition, given: unknown, name: string): Promise<unknown> {
  if (def.config === undefined) return given;
  const result = await validate(def.config, given);
  if (result.ok) return result.value;
  throw new RackError("RACK_INVALID_CONFIG", `${name}: invalid config: ${result.message}`);
}

function describeNeeds(needs: Needs): Record<string, NeedInfo> {
  const result: Record<string, NeedInfo> = {};
  for (const [name, need] of Object.entries(needs)) {
    const info: NeedInfo = { ...describeConnector(needConnector(need)), own: isOwn(need) };
    if (isPatched(need)) info.patched = need.address;
    if (isEvery(need)) info.every = true;
    result[name] = info;
  }
  return result;
}

/**
 * The needs of a device: as its file declares them, or as its `needs` function computes them
 * from the validated configuration.
 *
 * @throws RackError `RACK_INVALID_CONFIG` when the function fails or returns malformed needs,
 *   unless it throws a `RackError` of its own.
 */
function needsFor(def: DeviceDefinition, config: unknown, name: string): Needs {
  if (def.needsOf === undefined) return def.needs;
  try {
    return checkNeeds(def.model, def.needsOf(config));
  } catch (error) {
    if (error instanceof RackError && error.code !== "RACK_MANIFEST") throw error;
    throw new RackError("RACK_INVALID_CONFIG", `${name}: needs: ${toWireError(error).message}`);
  }
}

function describeProvides(ports: DeviceDefinition["provides"]): Record<string, ConnectorInfo> {
  const result: Record<string, ConnectorInfo> = {};
  for (const [name, c] of Object.entries(ports)) result[name] = describeConnector(c);
  return result;
}

/** Creates the state and the zeroed counters of every need and provided port. */
function prepare(def: DeviceDefinition): void {
  for (const [port, c] of Object.entries(def.provides)) {
    const calls = new Map<string, ServedRpcMetrics>();
    const events = new Map<string, EmittedEventMetrics>();
    for (const [member, spec] of Object.entries(c.members)) {
      if (spec.kind === "rpc") {
        calls.set(member, {
          kind: "rpc",
          calls: 0,
          ok: 0,
          errors: errorCounts(),
          active: 0,
          timeMs: 0,
        });
      } else {
        events.set(member, { kind: "event", emitted: 0, dropped: 0 });
      }
    }
    served.set(port, calls);
    emitted.set(port, events);
  }
  for (const [name, need] of Object.entries(declared)) {
    const c = needConnector(need);
    const state: NeedState = {
      name,
      current: undefined,
      links: new Map(),
      held: false,
      queue: [],
      unfinished: 0,
      handlers: new Map(),
      subscribed: new Set(),
      leaving: false,
      calls: new Map(),
      events: new Map(),
    };
    for (const [member, spec] of Object.entries(c.members)) {
      if (spec.kind === "rpc") {
        state.calls.set(member, {
          kind: "rpc",
          calls: 0,
          ok: 0,
          errors: errorCounts(),
          pending: 0,
          queued: 0,
          timeMs: 0,
        });
      } else {
        state.events.set(member, { kind: "event", received: 0 });
      }
    }
    needs.set(name, state);
    if (isEvery(need)) {
      everyNeeds.set(name, {
        name,
        list: [],
        members: new Map(),
        changed: new Set(),
        shared: state,
      });
    }
  }
}

interface ContextInput {
  name: string;
  u: number;
  config: unknown;
  request: BootRequest;
}

function makeContext(def: DeviceDefinition, input: ContextInput): DeviceContext {
  const ports: Record<string, Record<string, unknown>> = {};
  const on: Record<string, Record<string, unknown>> = {};
  const emit: Record<string, Record<string, unknown>> = {};
  for (const [name, need] of Object.entries(declared)) {
    const c = needConnector(need);
    const every = everyNeeds.get(name);
    if (every !== undefined) {
      ports[name] = portSet(every, c);
      on[name] = everyEvents(every, c);
      continue;
    }
    const state = needs.get(name) as NeedState;
    const client: Record<string, unknown> = {};
    const events: Record<string, unknown> = {};
    for (const [member, spec] of Object.entries(c.members)) {
      if (spec.kind === "rpc") {
        const stats = state.calls.get(member) as CalledRpcMetrics;
        client[member] = (value: unknown, options?: CallOptions) =>
          callOut(state, member, stats, value, options);
      } else {
        events[member] = (handler: EventHandler) => subscribe(state, member, handler);
      }
    }
    ports[name] = Object.freeze(client);
    on[name] = Object.freeze(events);
  }
  for (const [port, c] of Object.entries(def.provides)) {
    const emitters: Record<string, unknown> = {};
    for (const [member, spec] of Object.entries(c.members)) {
      if (spec.kind === "event") {
        const stats = emitted.get(port)?.get(member) as EmittedEventMetrics;
        emitters[member] = (payload: unknown) =>
          emitOut(`${input.name}.${port}.${member}`, port, member, spec, stats, payload);
      }
    }
    emit[port] = Object.freeze(emitters);
  }
  const logger: DeviceLog = {
    debug: (message, extra) => log("debug", message, extra),
    info: (message, extra) => log("info", message, extra),
    warn: (message, extra) => log("warn", message, extra),
    error: (message, extra) => log("error", message, extra),
  };
  return Object.freeze({
    ports: Object.freeze(ports),
    on: Object.freeze(on),
    emit: Object.freeze(emit),
    serve: (options: Parameters<DeviceContext["serve"]>[0]) => listeners.serve(options),
    config: input.config,
    log: Object.freeze(logger),
    signal: powered.signal,
    slot: Object.freeze({ name: input.name, u: input.u }),
    firmware: input.request.hash,
    baseDir: input.request.baseDir,
  }) as DeviceContext;
}

function need(name: string): NeedState {
  const split = name.indexOf(":");
  if (split >= 0) return memberState(name.slice(0, split), name.slice(split + 1));
  const state = needs.get(name);
  if (state === undefined) throw new RackError("RACK_NO_ROUTE", `the device has no need ${name}`);
  return state;
}

// ---- Every needs ----
// @decision .agents/decisions/261121_065823-hot-plug-directories.md#every-needs

/** The need state of the link of an every need to one device, made on first use. */
function memberState(name: string, device: string): NeedState {
  const set = everyNeeds.get(name);
  if (set === undefined) {
    throw new RackError("RACK_NO_ROUTE", `the device has no every need ${name}`);
  }
  let state = set.members.get(device);
  if (state === undefined) {
    const { handlers, subscribed, calls, events } = set.shared;
    state = {
      name: `${name}[${device}]`,
      current: undefined,
      links: new Map(),
      held: false,
      queue: [],
      unfinished: 0,
      handlers,
      subscribed,
      leaving: false,
      calls,
      events,
      from: device,
      every: name,
    };
    set.members.set(device, state);
  }
  return state;
}

function reaches(set: EveryState, device: string): boolean {
  return set.list.some((entry) => entry.name === device);
}

/** Whether the list of an every need has the device that a state of it leads to. */
function isListed({ every, from }: NeedState): boolean {
  const set = every === undefined ? undefined : everyNeeds.get(every);
  return set === undefined || reaches(set, from as string);
}

/** Takes the devices that an every need reaches now, and tells the `changed()` handlers. */
function setMembers({ need: name, members, leaves }: NeedMembersRequest): void {
  const set = everyNeeds.get(name);
  if (set === undefined) return;
  if (members !== undefined) {
    set.list = Object.freeze(members.map((member) => Object.freeze({ ...member })));
  }
  for (const device of leaves) {
    for (const { port } of set.members.get(device)?.links.values() ?? []) {
      port.postMessage({ t: "left" } satisfies ToProvider);
    }
  }
  if (members === undefined) return;
  forgetMembers(set);
  for (const { handler } of [...set.changed]) {
    void guarded(`changed handler for ${name}`, () => handler(set.list));
  }
  for (const state of set.members.values()) tellReady(state);
}

/** Drops the need states of devices that the need no longer reaches, once their links are down. */
function forgetMembers(set: EveryState): void {
  for (const [device, state] of set.members) {
    if (state.links.size === 0 && !reaches(set, device)) set.members.delete(device);
  }
}

/** `ctx.ports.<need>` of an every need. */
function portSet(set: EveryState, c: ReturnType<typeof needConnector>): Record<string, unknown> {
  const clients = new Map<string, Readonly<Record<string, unknown>>>();
  const clientFor = (device: string) => {
    const known = clients.get(device);
    if (known !== undefined) return known;
    const methods: Record<string, unknown> = {};
    for (const [member, spec] of Object.entries(c.members)) {
      if (spec.kind !== "rpc") continue;
      const stats = set.shared.calls.get(member) as CalledRpcMetrics;
      methods[member] = (value: unknown, options?: CallOptions) => {
        if (!reaches(set, device)) {
          const message = `${set.name}[${device}].${member}: the need doesn't reach ${device} now`;
          return Promise.reject(new RackError("RACK_LINK_DOWN", message));
        }
        return callOut(memberState(set.name, device), member, stats, value, options);
      };
    }
    const client = Object.freeze(methods);
    clients.set(device, client);
    return client;
  };
  return Object.freeze({
    list: () => set.list,
    get: (device: unknown) =>
      typeof device === "string" && reaches(set, device) ? clientFor(device) : undefined,
    changed: (handler: (list: readonly ReachedDevice[]) => unknown) => {
      if (typeof handler !== "function") {
        throw new RackError("RACK_INVALID_INPUT", `${set.name}: the handler must be a function`);
      }
      const entry = { handler };
      set.changed.add(entry);
      return () => {
        set.changed.delete(entry);
      };
    },
  });
}

/** `ctx.on.<need>` of an every need: each handler gets the events of every device it reaches. */
function everyEvents(
  set: EveryState,
  c: ReturnType<typeof needConnector>,
): Record<string, unknown> {
  const events: Record<string, unknown> = {};
  for (const [member, spec] of Object.entries(c.members)) {
    if (spec.kind === "event") {
      events[member] = (handler: EventHandler) =>
        subscribe(set.shared, member, handler, set.members);
    }
  }
  return Object.freeze(events);
}

// ---- Calls the device makes ----

function callOut(
  state: NeedState,
  member: string,
  stats: CalledRpcMetrics,
  input: unknown,
  options: CallOptions = {},
): Promise<unknown> {
  const where = `${state.name}.${member}`;
  return new Promise((resolve, reject) => {
    const { timeout, signal, transfer, streamTimeout } = options;
    const valid = timeout === undefined || (typeof timeout === "number" && timeout >= 0);
    const ms = valid && timeout !== undefined ? timeout : callTimeout;
    const validIdle =
      streamTimeout === undefined || (typeof streamTimeout === "number" && streamTimeout >= 0);
    const call: Outgoing = {
      need: state,
      member,
      stats,
      started: performance.now(),
      deadline: Date.now() + ms,
      ms,
      idle: validIdle && streamTimeout !== undefined ? streamTimeout : ms,
      resolve,
      reject,
      input,
      transfer: undefined,
      timed: undefined,
      expires: 0,
      older: undefined,
      newer: undefined,
      signal: undefined,
      handleEvent: onCallAborted,
      link: undefined,
      id: 0,
      queued: false,
      settled: false,
      sender: undefined,
      key: null,
      receiver: undefined,
      streams: 0,
      finished: false,
    };
    stats.calls++;
    stats.pending++;
    state.unfinished++;
    // From here on the call owns its stream and its buffers, so they are gone whatever its
    // outcome.
    // @decision .agents/decisions/261118_071155-backplane-streams.md#streams-in-calls
    try {
      const taken = takeStream(input, "RACK_INVALID_INPUT", where);
      if (taken !== undefined) {
        call.input = taken.value;
        call.key = taken.key;
        call.sender = new StreamSender(taken.stream, "RACK_INVALID_INPUT", {
          idle: call.idle,
          where,
          counters: streamCounters(stats),
          onEnd: (error) => inputEnded(call, error),
        });
        call.streams++;
      }
    } catch (error) {
      cancelStreams(input, new RackError("RACK_CANCELLED", `${where}: the call failed`));
      settle(call, { ok: false, error });
      return;
    }
    try {
      call.transfer = transferList(transfer, where);
    } catch (error) {
      settle(call, { ok: false, error });
      return;
    }
    if (!valid) {
      settle(call, failure("RACK_INVALID_INPUT", `${where}: timeout must be >= 0 ms`));
      return;
    }
    if (!validIdle) {
      settle(call, failure("RACK_INVALID_INPUT", `${where}: streamTimeout must be >= 0 ms`));
      return;
    }
    if (signal?.aborted) {
      settle(call, failure("RACK_CANCELLED", `${where}: call cancelled`));
      return;
    }
    // A call that timed out, or that was cancelled, is finished here, but its messages wait at a
    // provider that takes none, such as one whose event loop is blocked, and it stays pending.
    if (state.unfinished > queueLimit || (state.current?.pending.size ?? 0) >= queueLimit) {
      const message = `${where}: ${state.name} has ${queueLimit} unfinished calls already`;
      settle(call, failure("RACK_OVERLOADED", message));
      return;
    }
    // A call with an input stream times out from the end of that stream.
    if (call.sender === undefined) startTimer(call);
    if (signal !== undefined) {
      // A signal aborts once, and the end of the call removes the listener: `once` would only
      // cost.
      call.signal = signal;
      signal.addEventListener("abort", call);
    }
    if (state.held) enqueue(state, call);
    else send(state, call);
  });
}

/** The caller's signal aborted: the call fails, and so do its streams. */
function onCallAborted(this: Outgoing): void {
  const error = new RackError("RACK_CANCELLED", `${this.need.name}.${this.member}: call cancelled`);
  // The provider's call.signal aborts too, also when the result came and streams still run.
  cancelAtProvider(this, true);
  this.sender?.cancel(error);
  this.receiver?.cancel(error);
  settle(this, { ok: false, error });
}

/**
 * Starts the timeout of a call. The caller's host owns the timeout of a call on a link, which
 * it waits whole, however long.
 *
 * @decision .agents/decisions/261116_024226-backplane-links.md#rpc
 * @decision .agents/decisions/261210_222347-long-timeouts.md#calls-and-streams
 */
function startTimer(call: Outgoing): void {
  if (call.settled) return;
  timeouts.start(call, call.ms);
}

/** A call whose timeout passed fails, and is cancelled at its provider. */
function timedOut(call: Outgoing): void {
  const target = call.link?.provider ?? call.need.name;
  cancelAtProvider(call);
  settle(call, failure("RACK_TIMEOUT", `${target}.${call.member} timed out after ${call.ms} ms`));
}

/** The timeouts of the calls the device makes, one queue and one timer per timeout value. */
const timeouts = new CallTimeouts<Outgoing>(timedOut);

/** Takes a call out of its timer queue; the queue's timer, set for an older call, may stay. */
function stopTimer(call: Outgoing): void {
  timeouts.stop(call);
}

/**
 * The input stream of a call ended, failed, or was cancelled. The call's timeout runs from then.
 * A call that still waits to go out fails with the stream's error, such as `RACK_TIMEOUT` once
 * it has waited `streamTimeout`.
 *
 * @decision .agents/decisions/261118_071155-backplane-streams.md#swaps-and-resets
 */
function inputEnded(call: Outgoing, error: RackError | undefined): void {
  call.streams--;
  if (!call.settled) {
    if (error !== undefined && call.link === undefined) settle(call, { ok: false, error });
    else startTimer(call);
  }
  finishIfDone(call);
  checkDrains();
}

function outputEnded(call: Outgoing): void {
  call.streams--;
  finishIfDone(call);
  checkDrains();
}

/** Keeps a call until its need is released; `queueLimit` bounds the queue with the rest. */
function enqueue(state: NeedState, call: Outgoing): void {
  const where = `${state.name}.${call.member}`;
  try {
    // A call that goes out later still carries its input as it was when the device called, and
    // takes its buffers at once.
    if (call.transfer === undefined) call.input = structuredClone(call.input);
    else ({ value: call.input, buffers: call.transfer } = moveInto(call.input, call.transfer));
  } catch {
    // DataCloneError: the caller reports uncloneable input locally.
    settle(call, failure("RACK_INVALID_INPUT", `${where}: input cannot be cloned`));
    return;
  }
  call.queued = true;
  call.stats.queued++;
  state.queue.push(call);
}

function send(state: NeedState, call: Outgoing): void {
  const where = `${state.name}.${call.member}`;
  const link = state.current;
  if (link === undefined) {
    settle(call, failure("RACK_LINK_DOWN", `${where}: the provider is not online`));
    return;
  }
  // Taken before the input is cloned, which can run a getter of it that makes a call as well.
  const id = link.nextId++;
  const message: LinkCall = {
    t: "call",
    id,
    member: call.member,
    input: call.input,
    // The provider sees no deadline for a call with an input stream; its caller times it out.
    deadline: call.sender === undefined ? call.deadline : Number.POSITIVE_INFINITY,
    idle: call.idle,
  };
  if (call.sender !== undefined) {
    message.stream = [call.key, link.streams.attach(call.sender)] satisfies StreamSlot;
  }
  try {
    if (call.transfer === undefined) link.port.postMessage(message);
    else link.port.postMessage(message, call.transfer);
  } catch {
    // DataCloneError: the caller reports uncloneable input locally.
    settle(call, failure("RACK_INVALID_INPUT", `${where}: input cannot be cloned`));
    return;
  }
  call.input = undefined;
  call.link = link;
  call.id = id;
  link.pending.set(id, call);
}

/**
 * Cancels a call at its provider, which aborts the implementation's `call.signal`.
 *
 * @param afterResult Cancel also a call whose result came while its streams are still open.
 */
function cancelAtProvider(call: Outgoing, afterResult = false): void {
  if (call.link === undefined || call.finished) return;
  if (call.settled && !(afterResult && call.streams > 0)) return;
  call.link.port.postMessage({ t: "cancel", id: call.id } satisfies ToProvider);
}

/**
 * Settles a call once: stops its timer, counts its outcome, and resolves or rejects it. A call
 * that fails takes its input stream with it. The call stays unfinished until its streams end.
 */
function settle(call: Outgoing, outcome: Outcome): void {
  if (call.settled) return;
  call.settled = true;
  stopTimer(call);
  if (call.transfer !== undefined) detach(call.transfer);
  const { stats } = call;
  if (call.queued) {
    call.queued = false;
    stats.queued--;
    const queue = call.need.queue;
    const index = queue.indexOf(call);
    if (index >= 0) queue.splice(index, 1);
  }
  stats.timeMs += performance.now() - call.started;
  if (outcome.ok) stats.ok++;
  else {
    countError(stats.errors, failureCode(outcome.error));
    const where = `${call.need.name}.${call.member}`;
    call.sender?.cancel(new RackError("RACK_CANCELLED", `${where}: the call failed`));
  }
  finishIfDone(call);
  if (outcome.ok) call.resolve(outcome.value);
  else call.reject(outcome.error);
}

/** Counts a call as finished once it has settled and its streams have ended. */
function finishIfDone(call: Outgoing): void {
  if (call.finished || !call.settled || call.streams > 0) return;
  call.finished = true;
  call.signal?.removeEventListener("abort", call);
  call.stats.pending--;
  call.need.unfinished--;
}

/** Holds or releases a need; a release sends the queued calls on the current link in order. */
function setHeld(state: NeedState, held: boolean): void {
  state.held = held;
  if (held) return;
  const queue = state.queue;
  state.queue = [];
  for (const call of queue) {
    call.queued = false;
    call.stats.queued--;
    send(state, call);
  }
}

function linkNeed({ need: name, link: id, end, provider, hold, leaves }: NeedLinkRequest): void {
  const state = need(name);
  // What waits of the need's other links comes ahead of what this one brings. More can come on them
  // later: what a replaced instance emits until it ends, unless the need leaves its link.
  for (const { port } of state.links.values()) gather(port);
  for (const left of leaves) {
    state.links.get(left)?.port.postMessage({ t: "left" } satisfies ToProvider);
  }
  const link: NeedLink = {
    id,
    port: end,
    provider,
    from: deviceOf(provider),
    warned: false,
    pending: new Map(),
    nextId: 1,
    taken: 0,
    ready: false,
    streams: channelOn(end),
  };
  state.links.set(id, link);
  state.current = link;
  listen(end, (message) => onNeedLink(state, link, message));
  // The provider instance learns the subscriptions before any queued call reaches it.
  for (const event of state.subscribed) {
    end.postMessage({ t: "sub", event } satisfies ToProvider);
  }
  tellReady(state);
  if (hold === undefined) {
    setHeld(state, false);
    return;
  }
  // The link leads to a held instance: calls wait, and its drain finds this marker at once.
  state.held = true;
  end.postMessage({ t: "hold", token: hold } satisfies ToProvider);
}

/**
 * Tells the provider at each link of a need, once, that it has the need's subscriptions. An instance
 * in standby makes them in its hooks, so it tells that once the rack has installed it. An every need
 * tells it once its list has the device, so that the instance knows a device that it hears.
 */
function tellReady(state: NeedState): void {
  if (!installed || !isListed(state)) return;
  for (const link of state.links.values()) {
    if (link.ready) continue;
    link.ready = true;
    link.port.postMessage({ t: "ready" } satisfies ToProvider);
  }
}

function holdNeed({ need: name, token }: NeedHoldRequest): void {
  const state = need(name);
  state.held = true;
  state.current?.port.postMessage({ t: "hold", token } satisfies ToProvider);
}

function downNeed({ need: name, link: id, error }: NeedDownRequest): void {
  const state = need(name);
  const link = state.links.get(id);
  if (link === undefined) return;
  failLink(state, link, error);
  after(link.port, () => {
    state.links.delete(id);
    forget(link.port);
    link.port.close();
    markers.delete(id);
    if (state.every !== undefined) {
      const set = everyNeeds.get(state.every);
      if (set !== undefined) forgetMembers(set);
    }
    checkDrains();
  });
}

/** A provider that had no time to finish still emits until it ends, so its link stays. */
function failNeed({ need: name, link: id, error }: NeedFailRequest): void {
  const state = need(name);
  const link = state.links.get(id);
  if (link !== undefined) failLink(state, link, error);
}

/**
 * Fails what a provider that ends hasn't finished on a link. What it sent before that keeps its
 * place. The calls that it hasn't answered fail now, however much waits, and what they still send it
 * with them. The link's other streams fail with the same code, behind what waits of them.
 *
 * @decision .agents/decisions/261118_071155-backplane-streams.md#cancellation-and-errors
 */
function failLink(state: NeedState, link: NeedLink, error: WireError): void {
  if (state.current === link) state.current = undefined;
  const answered = new Set(waitingOf(link.port).map(resultId));
  for (const [call, outgoing] of [...link.pending]) {
    if (answered.has(call)) continue;
    outgoing.sender?.lost(fromWireError(error));
    settle(outgoing, { ok: false, error: fromWireError(error) });
  }
  after(link.port, () => link.streams.close(fromWireError(error)));
}

/** The id of the call that a message on a need's link answers, if it does. */
function resultId(message: unknown): number | undefined {
  return isToConsumer(message) && message.t === "result" ? message.id : undefined;
}

function onNeedLink(state: NeedState, link: NeedLink, message: unknown): void {
  // The provider's thread sends what arrives here, which a malformed message mustn't crash.
  // @decision .agents/decisions/261210_222556-worker-channels.md#what-is-checked-and-where
  if (!isToConsumer(message)) {
    dropMalformed(link, link.from);
    return;
  }
  switch (message.t) {
    case "result": {
      const call = link.pending.get(message.id);
      link.pending.delete(message.id);
      const slot = message.ok ? message.stream : undefined;
      if (call === undefined || call.settled) {
        // Nobody waits for the result any more, so its stream is cancelled at its source.
        if (slot !== undefined) {
          link.streams.refuse(slot[1], new RackError("RACK_CANCELLED", "the caller gave up"));
        }
        return;
      }
      if (!message.ok) {
        settle(call, { ok: false, error: fromWireError(message.error) });
        return;
      }
      let value = message.value;
      if (slot !== undefined) {
        const receiver = link.streams.receive(slot[1], {
          idle: call.idle,
          where: `${state.name}.${call.member}`,
          counters: streamCounters(call.stats),
          onEnd: () => outputEnded(call),
        });
        call.receiver = receiver;
        call.streams++;
        value = putStream(value, slot[0], receiver.stream);
      }
      settle(call, { ok: true, value });
      return;
    }
    case "stream":
      link.streams.onMessage(message);
      return;
    case "event":
      link.taken++;
      if (link.taken % takenBatch === 0) {
        link.port.postMessage({ t: "taken", count: link.taken } satisfies ToProvider);
      }
      deliver(state, message.event, message.payload);
      return;
    case "hold":
      markers.set(link.id, message.token);
      checkDrains();
      return;
  }
}

/**
 * Adds a handler of an event of a need. Its provider sends the event from the first handler on, and
 * hears that the last one has left only from a timer: a loop that subscribes and leaves without a
 * pause would otherwise fill the provider's queue with that.
 *
 * @param members For an every need, the need states of the devices that it reaches. A link that is
 *   made later learns the subscriptions as it is made.
 * @returns Removes the handler.
 */
function subscribe(
  state: NeedState,
  event: string,
  handler: EventHandler,
  members?: ReadonlyMap<string, NeedState>,
): () => void {
  if (typeof handler !== "function") {
    throw new RackError(
      "RACK_INVALID_INPUT",
      `${state.name}.${event}: the handler must be a function`,
    );
  }
  // An instance that another one has replaced still emits, so it's told, too.
  // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
  const tell = (message: ToProvider) => {
    for (const { links } of members?.values() ?? [state]) {
      for (const { port } of links.values()) port.postMessage(message);
    }
  };
  const { handlers, subscribed } = state;
  let set = handlers.get(event);
  if (set === undefined) {
    set = new Set();
    handlers.set(event, set);
    if (!subscribed.has(event)) tell({ t: "sub", event });
    subscribed.add(event);
  }
  const entry = { handler };
  const own = set;
  own.add(entry);
  return () => {
    if (!own.delete(entry) || own.size > 0 || handlers.get(event) !== own) return;
    handlers.delete(event);
    if (state.leaving) return;
    state.leaving = true;
    setTimeout(() => {
      state.leaving = false;
      for (const event of subscribed) {
        if (!handlers.has(event) && subscribed.delete(event)) tell({ t: "unsub", event });
      }
    });
  };
}

function deliver(state: NeedState, event: string, payload: unknown): void {
  // The log has counted what still waited.
  if (powered.signal.aborted) return;
  const stats = state.events.get(event);
  if (stats !== undefined) stats.received++;
  const set = state.handlers.get(event);
  if (set === undefined) return;
  const from = state.from;
  for (const { handler } of [...set]) {
    void guarded(`event handler for ${state.name}.${event}`, () =>
      from === undefined ? handler(payload) : handler(payload, from),
    );
  }
}

// ---- Events the device emits ----

async function emitOut(
  where: string,
  port: string,
  event: string,
  spec: EventSpec,
  stats: EmittedEventMetrics,
  payload: unknown,
): Promise<void> {
  const result = await validate(spec.payload, payload);
  // An event payload is output of the publishing device.
  // @decision .agents/decisions/261115_222025-p0-api-details.md#device-hooks
  if (!result.ok) throw new RackError("RACK_INVALID_OUTPUT", `${where}: ${result.message}`);
  const value = result.value;
  const uncloneable = () =>
    new RackError("RACK_INVALID_OUTPUT", `${where}: payload cannot be cloned`);
  if (!emitting) {
    if (!isCloneable(value)) throw uncloneable();
    stats.emitted++;
    stats.dropped++;
    log("warn", `dropped event ${port}.${event} from an instance that is not installed`);
    return;
  }
  let sent = false;
  let copy: QueuedEvent | undefined;
  // One copy serves every queue.
  const copied = () => {
    copy ??= { port, event, payload: structuredClone(value), stats };
    return copy;
  };
  try {
    if (early !== undefined) {
      if (early.queue.length < queueLimit) early.queue.push(copied());
      else early.lost.set(stats, { port, count: (early.lost.get(stats)?.count ?? 0) + 1 });
    }
    for (const box of outboxes.values()) {
      if (box.port !== port) continue;
      if (box.queue === undefined) {
        if (box.link !== undefined && sendEvent(box.link, event, value, stats)) sent = true;
      } else if (box.queue.length < queueLimit) box.queue.push(copied());
      else stats.dropped++;
    }
  } catch {
    // DataCloneError: the payload passed validation but cannot cross threads.
    throw uncloneable();
  }
  // Nothing cloned the payload yet; an uncloneable one still fails the emit.
  if (!sent && copy === undefined && !isCloneable(value)) throw uncloneable();
  stats.emitted++;
}

/**
 * Sends an event on a link whose consumer subscribed to it.
 *
 * @returns Whether it went out, and so whether its payload was cloned.
 */
function sendEvent(
  link: ConsumerLink,
  event: string,
  payload: unknown,
  stats: EmittedEventMetrics,
): boolean {
  if (!link.subscriptions.has(event)) return false;
  // A subscriber that falls `queueLimit` events behind misses the next ones.
  if (link.sent - link.taken >= queueLimit) {
    stats.dropped++;
    return false;
  }
  link.port.postMessage({ t: "event", event, payload } satisfies ToConsumer);
  link.sent++;
  return true;
}

// ---- Links to consumers ----

function attach({
  link: id,
  end,
  port,
  consumer,
  need: name,
  live,
  held,
  early: whole,
}: AttachRequest): void {
  const link: ConsumerLink = {
    id,
    port: end,
    portName: port,
    consumer,
    need: name,
    early: whole,
    subscriptions: new Set(),
    ready: false,
    left: false,
    serving: new Map(),
    sent: 0,
    taken: 0,
    streams: channelOn(end),
    warned: false,
  };
  consumers.set(id, link);
  if (live || held) {
    const box = outboxOf(link);
    if (live) switchTo(box, link);
    if (held) holdBox(box);
  }
  listen(end, (message) => onConsumerLink(link, message), isAboutEvents);
}

const ABOUT_EVENTS: ReadonlySet<unknown> = new Set<ToProvider["t"]>([
  "sub",
  "unsub",
  "ready",
  "left",
  "taken",
]);

/**
 * Whether a message only says what a consumer takes of the events on its link. It passes the calls
 * that wait, so that what a busy device emits isn't held up, or dropped, for want of it.
 */
function isAboutEvents(message: unknown): boolean {
  return ABOUT_EVENTS.has((message as Partial<ToProvider> | null | undefined)?.t);
}

/** The device, the need, and the port that a link is of, by which an outbox outlives the link. */
function outboxKey({ consumer, need: name, portName }: ConsumerLink): string {
  return `${consumer}\n${name}\n${portName}`;
}

/** The outbox of the need that a link is of, made when there is none. */
function outboxOf(link: ConsumerLink): Outbox {
  const key = outboxKey(link);
  const known = outboxes.get(key);
  if (known !== undefined) return known;
  const { consumer, portName: port } = link;
  const queue = startOf(link, key);
  const box: Outbox = { key, consumer, port, link: undefined, held: false, queue };
  outboxes.set(key, box);
  return box;
}

/** What waits already for a need whose outbox is made. */
function startOf(link: ConsumerLink, key: string): QueuedEvent[] {
  // A new version of the device can have another need for the port. It gets what waits there, too.
  for (const { consumer, port, held, queue } of outboxes.values()) {
    if (held && queue !== undefined && consumer === link.consumer && port === link.portName) {
      return [...queue];
    }
  }
  if (early === undefined || !link.early || early.given.has(key)) return [];
  for (const [stats, { port, count }] of early.lost) {
    if (port === link.portName) stats.dropped += count;
  }
  return early.queue.filter(({ port }) => port === link.portName);
}

/** Has the events of an outbox go out on a link, once its consumer has sent its subscriptions. */
function switchTo(box: Outbox, link: ConsumerLink): void {
  if (box.link === link) return;
  box.link = link;
  box.queue ??= [];
}

function holdBox(box: Outbox): void {
  box.held = true;
  box.queue ??= [];
}

/** Sends what waits in an outbox, unless it has to wait on. */
function sendWaiting(box: Outbox | undefined): void {
  if (box === undefined) return;
  const { link, held, queue } = box;
  if (held || queue === undefined || link === undefined || !link.ready) return;
  box.queue = undefined;
  early?.given.add(box.key);
  for (const { event, payload, stats } of queue) sendEvent(link, event, payload, stats);
}

function onConsumerLink(link: ConsumerLink, message: unknown): void {
  // The consumer's thread sends what arrives here, which a malformed message mustn't crash.
  // @decision .agents/decisions/261210_222556-worker-channels.md#what-is-checked-and-where
  if (!isToProvider(message)) {
    dropMalformed(link, link.consumer);
    return;
  }
  switch (message.t) {
    case "call":
      void serve(
        { ...message, port: link.portName },
        link.streams,
        link.serving,
        (reply, transfer) =>
          transfer === undefined
            ? link.port.postMessage(reply)
            : link.port.postMessage(reply, transfer),
      );
      return;
    case "stream":
      link.streams.onMessage(message);
      return;
    case "cancel":
      cancelServed(message.id, link.serving, (reply) =>
        link.port.postMessage(reply satisfies ToConsumer),
      );
      return;
    case "sub":
      link.subscriptions.add(message.event);
      return;
    case "unsub":
      link.subscriptions.delete(message.event);
      return;
    case "ready":
      link.ready = true;
      sendWaiting(outboxes.get(outboxKey(link)));
      return;
    case "left":
      link.left = true;
      closeBox(link);
      return;
    case "hold":
      markers.set(link.id, message.token);
      checkDrains();
      return;
    case "taken":
      link.taken = Math.max(link.taken, message.count);
      return;
  }
}

function holdEvents({ consumer, token }: HoldEventsRequest): void {
  for (const link of consumers.values()) {
    if (link.consumer !== consumer) continue;
    if (!link.left) holdBox(outboxOf(link));
    link.port.postMessage({ t: "hold", token } satisfies ToConsumer);
  }
}

function live({ consumer, links }: LiveRequest): void {
  const chosen = new Map<Outbox, ConsumerLink>();
  // A need that turned away and back can have two of them for a port, of which the last one counts.
  for (const link of consumers.values()) {
    if (links.includes(link.id) && !link.left) chosen.set(outboxOf(link), link);
  }
  for (const box of outboxes.values()) {
    if (box.consumer !== consumer) continue;
    const link = chosen.get(box);
    if (link === undefined) {
      outboxes.delete(box.key);
      continue;
    }
    box.held = false;
    switchTo(box, link);
    sendWaiting(box);
  }
}

/** Ends the outbox whose events go out on a link that is gone, unless a next one is to come. */
function closeBox(link: ConsumerLink): void {
  const box = outboxes.get(outboxKey(link));
  if (box?.link !== link) return;
  box.link = undefined;
  if (!box.held) outboxes.delete(box.key);
}

function drop(id: number, error: WireError | undefined): void {
  const link = consumers.get(id);
  if (link === undefined) return;
  consumers.delete(id);
  closeBox(link);
  // The link's streams fail with the code the consumer's end got.
  // @decision .agents/decisions/261118_071155-backplane-streams.md#cancellation-and-errors
  link.streams.close(
    error === undefined
      ? new RackError("RACK_LINK_DOWN", `${link.consumer} is gone`)
      : fromWireError(error),
  );
  for (const call of link.serving.values()) {
    call.abort(new RackError("RACK_CANCELLED", "call cancelled"));
  }
  forget(link.port);
  link.port.close();
  markers.delete(id);
  checkDrains();
}

// ---- Calls the device serves ----

function onData(data: MessagePort, streams: StreamChannel, message: unknown): void {
  // Only the main thread posts here, so a message that fails is a fault of racku's, which mustn't
  // crash the device and count against it.
  // @decision .agents/decisions/261210_222556-worker-channels.md#what-a-failed-check-does
  if (!isDataToWorker(message)) {
    if (malformedData) return;
    malformedData = true;
    note("error", "dropped a malformed message that the rack sent on the device's data channel");
    return;
  }
  if (message.t === "call") {
    void serve(message, streams, external, (reply, transfer) =>
      transfer === undefined ? data.postMessage(reply) : data.postMessage(reply, transfer),
    );
  } else if (message.t === "stream") {
    streams.onMessage(message);
  } else {
    cancelServed(message.id, external, (reply) => data.postMessage(reply));
  }
}

/**
 * Cancels a call that is being served, at its caller's word. The caller gets an answer at once,
 * which tells it that the call was taken, since the implementation can go on for long, or for
 * good. What that one returns later finds nobody who waits for it, but a drain waits for it.
 *
 * @decision .agents/decisions/261117_063228-bounded-backlogs.md#bounded-calls
 */
function cancelServed(
  id: number,
  registry: ReadonlyMap<number, Served>,
  reply: (result: CallResult) => void,
): void {
  const call = registry.get(id);
  if (call === undefined) return;
  const error = new RackError("RACK_CANCELLED", "call cancelled");
  call.abort(error);
  reply({ t: "result", id, ok: false, error: toWireError(error) });
}

/** A call that is being served, or whose streams go on after its result. */
interface Served {
  /** Ends it early. */
  abort(reason: RackError): void;
}

/** A call to serve, from a link or from outside the rack. */
interface Incoming {
  id: number;
  port: string;
  member: string;
  input: unknown;
  deadline: number;
  idle: number;
  stream?: StreamSlot;
}

/**
 * Serves one call. It counts as being served, for drains and `status()`, until its result is
 * sent, and as active until its streams have ended too.
 */
async function serve(
  message: Incoming,
  channel: StreamChannel,
  registry: Map<number, Served>,
  reply: (result: CallResult, transfer: ArrayBuffer[] | undefined) => void,
): Promise<void> {
  const state = booted;
  if (state === undefined) return;
  const { id, port, member, deadline, idle } = message;
  const address = `${state.name}.${port}.${member}`;
  const stats = served.get(port)?.get(member);
  const started = performance.now();
  const controller = new AbortController();
  let receiver: StreamReceiver | undefined;
  let sender: StreamSender | undefined;
  const call: Served = {
    abort(reason) {
      if (controller.signal.aborted) return;
      // The `signal` first, as in Bun's server: an implementation that hears so there can still close
      // the stream that it makes, which would throw once that is cancelled.
      controller.abort(reason);
      receiver?.cancel(reason);
      sender?.cancel(reason);
    },
  };
  registry.set(id, call);
  serving++;
  Atomics.add(gauge, SHARED_SERVING, 1);
  if (stats !== undefined) {
    stats.calls++;
    stats.active++;
  }
  /** The call's streams that haven't ended. */
  let open = 0;
  let answered = false;
  let complete = false;
  const finishIfDone = () => {
    if (complete || !answered || open > 0) return;
    complete = true;
    // A cancel that comes later finds nothing to abort.
    if (registry.get(id) === call) registry.delete(id);
    if (stats !== undefined) stats.active--;
  };
  let input = message.input;
  // The receiving end opens before anything awaits, so the stream's first piece finds it.
  if (message.stream !== undefined) {
    const [key, streamId] = message.stream;
    if (stats === undefined) {
      channel.refuse(streamId, new RackError("RACK_NO_ROUTE", `${address} is not an RPC member`));
    } else {
      receiver = channel.receive(streamId, {
        idle,
        where: address,
        counters: streamCounters(stats),
        onEnd: () => {
          open--;
          finishIfDone();
          checkDrains();
        },
      });
      open++;
      input = putStream(input, key, receiver.stream);
    }
  }
  // A call with an input stream has no deadline here; its caller cancels it. The signal aborts at
  // the caller's whole deadline, however far.
  // @decision .agents/decisions/261210_222347-long-timeouts.md#calls-and-streams
  const timer = armTimer(deadline - Date.now(), () =>
    call.abort(new RackError("RACK_TIMEOUT", `${address}: deadline passed`)),
  );
  /** Buffers the implementation moves with the result; created when it lists one. */
  let moving: Set<ArrayBuffer> | undefined;
  let sent = false;
  const context: CallContext = {
    signal: controller.signal,
    deadline,
    transfer(...buffers: ArrayBuffer[]) {
      if (sent) {
        throw new RackError("RACK_INVALID_OUTPUT", `${address}: the result was already sent`);
      }
      // Check every buffer first, so a list that throws records none of them.
      for (const buffer of buffers) {
        const reason = untransferable(buffer);
        if (reason !== undefined) {
          throw new RackError("RACK_INVALID_OUTPUT", `${address}: transfer: ${reason}`);
        }
      }
      for (const buffer of buffers) {
        moving ??= new Set();
        moving.add(buffer);
      }
    },
  };
  let result: CallResult;
  /** What the implementation returned, so a result that fails can cancel its streams. */
  let returned: unknown;
  try {
    // Its caller has given up already: the call waited past its deadline.
    if (Date.now() >= deadline) {
      throw new RackError(
        "RACK_TIMEOUT",
        `${address}: the deadline passed before the call started`,
      );
    }
    const spec = state.def.provides[port]?.members[member];
    const impl = impls.get(port)?.get(member);
    if (spec?.kind !== "rpc" || impl === undefined) {
      throw new RackError("RACK_NO_ROUTE", `${address} is not an RPC member`);
    }
    const parsed = await validate(spec.input, input);
    if (!parsed.ok) throw new RackError("RACK_INVALID_INPUT", `${address}: ${parsed.message}`);
    returned = await impl(parsed.value, context);
    const output = await validate(spec.output, returned);
    if (!output.ok) throw new RackError("RACK_INVALID_OUTPUT", `${address}: ${output.message}`);
    returned = output.value;
    const taken = takeStream(output.value, "RACK_INVALID_OUTPUT", address);
    if (taken === undefined) {
      result = { t: "result", id, ok: true, value: output.value };
    } else {
      // A caller that gave the call up gets no stream; its source is cancelled.
      if (controller.signal.aborted) throw abortReason(controller.signal, address);
      sender = new StreamSender(taken.stream, "RACK_INVALID_OUTPUT", {
        idle,
        where: address,
        counters: streamCounters(stats ?? {}),
        onCancel: (reason) => controller.abort(reason),
        onEnd: () => {
          open--;
          // An input stream lasts as long as the output stream that reads it.
          receiver?.cancel(new RackError("RACK_CANCELLED", `${address}: the output stream ended`));
          finishIfDone();
          checkDrains();
        },
      });
      open++;
      const slot: StreamSlot = [taken.key, channel.attach(sender)];
      result = { t: "result", id, ok: true, value: taken.value, stream: slot };
    }
  } catch (error) {
    // A result that fails takes the streams it would have carried.
    const failed = new RackError("RACK_CANCELLED", `${address}: the call failed`);
    cancelStreams(returned, failed, () => controller.abort(failed));
    result = { t: "result", id, ok: false, error: toWireError(error) };
  } finally {
    timer?.clear();
  }
  sent = true;
  // Only a result that succeeded carries the buffers, and sending it detaches them.
  const transfer = result.ok && moving !== undefined ? [...moving] : undefined;
  try {
    reply(answerTo(result, controller.signal), transfer);
  } catch {
    // DataCloneError: the provider reports uncloneable output, or a listed buffer that got
    // detached after it was listed.
    result = {
      t: "result",
      id,
      ok: false,
      error: { code: "RACK_INVALID_OUTPUT", message: `${address}: output cannot be cloned` },
    };
    sender?.cancel(new RackError("RACK_CANCELLED", `${address}: the call failed`));
    try {
      reply(answerTo(result, controller.signal), undefined);
    } catch {
      // The link is closed: its consumer is gone and nobody waits for the result.
    }
  }
  // A failed call does not carry the buffers, yet they are gone all the same.
  if (!result.ok && moving !== undefined) detach([...moving]);
  // An input stream never outlives a result that carries no stream.
  if (!result.ok || result.stream === undefined) {
    receiver?.cancel(
      new RackError(
        "RACK_CANCELLED",
        `${address}: the call returned before it read all of its input`,
      ),
    );
  }
  serving--;
  Atomics.sub(gauge, SHARED_SERVING, 1);
  if (stats !== undefined) {
    stats.timeMs += performance.now() - started;
    if (result.ok) stats.ok++;
    else countError(stats.errors, result.error.code);
  }
  answered = true;
  finishIfDone();
  checkDrains();
}

/**
 * What the caller hears of a call's result. A call that fails once its deadline has passed has timed
 * out, whatever its implementation made of that, such as the `RACK_CANCELLED` of a call of its own
 * that had the `signal`: the caller's timer, which would say so, can come later than the deadline
 * here. The provider's counters keep the error that the implementation failed with.
 *
 * @decision .agents/decisions/261116_024226-backplane-links.md#rpc
 */
function answerTo(result: CallResult, signal: AbortSignal): CallResult {
  if (result.ok) return result;
  const reason: unknown = signal.reason;
  const late = reason instanceof RackError && reason.code === "RACK_TIMEOUT";
  return late ? { ...result, error: toWireError(reason) } : result;
}

/** The reason an aborted call's signal carries, as a `RackError`. */
function abortReason(signal: AbortSignal, address: string): RackError {
  const reason: unknown = signal.reason;
  return reason instanceof RackError
    ? reason
    : new RackError("RACK_CANCELLED", `${address}: call cancelled`);
}

// ---- Draining and metrics ----

function drain({ markers: expected, streams, first = false }: DrainRequest): Promise<void> {
  const needed = [...needStates()].flatMap((state) => [...state.links.values()]);
  const ports = [...consumers.values(), ...needed].map((link) => link.port);
  return new Promise((resolve) => {
    // What has come by now is handled first. No marker follows it on a link whose other end has
    // gone, nor on any link as the device is unplugged, or the rack stops.
    // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
    behind++;
    afterAll(ports, () => {
      behind--;
      drains.add({ markers: expected, streams, first, resolve });
      checkDrains();
    });
  });
}

/**
 * Says how many events the device leaves as it has powered off, when the rack didn't wait until it
 * had taken all that had come to it. One that it no longer wants doesn't count.
 *
 * @decision .agents/decisions/261226_001038-events-across-swaps.md#what-operators-see
 */
function noteUntaken(): void {
  if (behind === 0) return;
  let count = 0;
  for (const { links, handlers } of needStates()) {
    for (const { port } of links.values()) {
      for (const message of waitingOf(port)) {
        if (isToConsumer(message) && message.t === "event" && handlers.has(message.event)) count++;
      }
    }
  }
  if (count === 0) return;
  note("warn", `dropped ${count} events not taken within drainTimeout`, { events: count });
}

/**
 * Resolves the drains whose markers arrived, once no call is being served, and once no stream is
 * open for a drain that waits for streams too.
 */
function checkDrains(): void {
  // A drain waits for the requests that the device's listeners are handling, as for calls.
  // @decision .agents/decisions/261118_070617-panels-as-devices.md#when-listeners-listen
  if (drains.size === 0 || serving > 0 || listeners.handling > 0) return;
  let streaming: boolean | undefined;
  for (const entry of [...drains]) {
    if (entry.streams) {
      // A response that still streams counts as an open stream, and so does, for a moment, a
      // connection that has sent no request yet.
      streaming ??= openStreams() > 0 || listeners.pending > 0 || listeners.expecting;
      if (streaming) continue;
    }
    // A link that closed brings no marker, and no call either.
    if (entry.markers.every(([link, token]) => markers.get(link) === token || !hasLink(link))) {
      drains.delete(entry);
      if (!entry.first) listeners.refuse();
      entry.resolve();
    }
  }
}

/** Streams open at this instance, in calls it makes and calls it serves, in both directions. */
function openStreams(): number {
  let count = dataStreams?.open ?? 0;
  for (const link of consumers.values()) count += link.streams.open;
  for (const state of needStates()) {
    for (const link of state.links.values()) count += link.streams.open;
  }
  return count;
}

function hasLink(id: number): boolean {
  if (consumers.has(id)) return true;
  for (const state of needStates()) if (state.links.has(id)) return true;
  return false;
}

/** Every need state with links: the declared needs', and those of every needs' devices. */
function* needStates(): Generator<NeedState> {
  yield* needs.values();
  for (const set of everyNeeds.values()) yield* set.members.values();
}

function snapshot(): InstanceMetrics {
  const provides: Record<string, PortMetrics> = {};
  const needed: Record<string, NeedMetrics> = {};
  const def = booted?.def;
  for (const [port, c] of Object.entries(def?.provides ?? {})) {
    const members: PortMetrics = {};
    for (const member of Object.keys(c.members)) {
      const stats = served.get(port)?.get(member) ?? emitted.get(port)?.get(member);
      if (stats !== undefined) members[member] = stats;
    }
    provides[port] = members;
  }
  for (const [name, state] of needs) {
    const members: NeedMetrics = {};
    const need = declared[name];
    for (const member of Object.keys(need === undefined ? {} : needConnector(need).members)) {
      const stats = state.calls.get(member) ?? state.events.get(member);
      if (stats !== undefined) members[member] = stats;
    }
    needed[name] = members;
  }
  return { since, loop: { ...loop }, provides, needs: needed };
}

// ---- Watchdogs ----

/**
 * Feeds the event-loop watchdog from a timer, which runs only while the event loop does, and
 * measures how late each tick runs. Ticks come at least 8 times per timeout, between 100 ms and
 * 1 s apart, so each of the main thread's checks, 4 per timeout, sees a feed. Without watchdogs
 * the timer still measures the delay, once a second.
 */
function feedLoop(timeout: number): void {
  const interval = timeout > 0 ? Math.min(1_000, Math.max(100, timeout / 8)) : 1_000;
  let expected = performance.now() + interval;
  const tick = () => {
    const now = performance.now();
    const delay = Math.round(Math.max(0, now - expected) * 10) / 10;
    loop.delayMs = delay;
    if (delay > loop.maxDelayMs) loop.maxDelayMs = delay;
    Atomics.add(gauge, SHARED_LOOP, 1);
    expected = now + interval;
    setTimeout(tick, interval);
  };
  setTimeout(tick, interval);
}

/**
 * Tells the main thread of a watchdog that the device armed: at once, or, past
 * {@link WATCHDOG_RATE} in a second, as the second ends, unless the device has cancelled it by
 * then. So a device that arms and cancels watchdogs without a pause can't fill the main thread's
 * memory with its messages.
 *
 * @decision .agents/decisions/261224_082911-watchdogs-armed-in-a-second.md#decision
 */
function tellArmed(notice: WatchdogNotice): void {
  const now = performance.now();
  if (now >= second.ends) startSecond();
  if (second.told < WATCHDOG_RATE) {
    second.told++;
    post(notice);
    return;
  }
  untold.set(notice.index, notice);
  secondTimer ??= setTimeout(() => {
    secondTimer = undefined;
    if (untold.size > 0) startSecond();
  }, second.ends - now);
}

/** Starts a second, first of all with the watchdogs that waited for the last one to end. */
function startSecond(): void {
  clearTimeout(secondTimer);
  secondTimer = undefined;
  second.ends = performance.now() + 1_000;
  second.told = untold.size;
  for (const notice of untold.values()) post(notice);
  untold.clear();
}

/** Arms a device watchdog for `scope.watchdog()`; see {@link ActivateScope.watchdog}. */
function armWatchdog(ms: number, name: string | undefined, cancels: Set<() => void>): Watchdog {
  const index = armed.indexOf(false);
  if (index === -1) {
    throw new RangeError(`at most ${WATCHDOG_LIMIT} watchdogs can be armed at once`);
  }
  armed[index] = true;
  watchdogsArmed++;
  const label = name === undefined ? `watchdog ${watchdogsArmed}` : String(name);
  let cancelled = false;
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    armed[index] = false;
    cancels.delete(cancel);
    // At once, whatever the second holds: one that the device has cancelled must not bite.
    if (!untold.delete(index)) post({ op: "watchdog", index });
  };
  cancels.add(cancel);
  tellArmed({ op: "watchdog", index, armed: { name: label, timeout: ms } });
  return Object.freeze({
    feed() {
      if (!cancelled) Atomics.add(gauge, SHARED_WATCHDOGS + index, 1);
    },
    cancel,
  });
}

// ---- Lifecycle hooks ----

async function runHook(request: HookRequest): Promise<unknown> {
  const state = booted;
  if (state === undefined) throw new RackError("RACK_HOOK_FAILED", "the instance is not booted");
  const { def, ctx } = state;
  Atomics.add(gauge, SHARED_HOOKS, 1);
  switch (request.hook) {
    case "powerOn": {
      listeners.begin(request.listeners ?? []);
      let result: unknown;
      try {
        result = await def.powerOn?.(ctx);
      } catch (error) {
        await listeners.end().catch(() => {
          // powerOn failed already, and its own error is the one the rack reports.
        });
        throw error;
      }
      // A powerOn in which a serve() rejected fails, even if the device caught the rejection.
      // @decision .agents/decisions/261118_070617-panels-as-devices.md#listeners
      await listeners.end();
      impls = checkImpls(state, result);
      return undefined;
    }
    case "selfTest":
      await def.selfTest?.(ctx);
      return undefined;
    case "activate":
      stopScope();
      handedOver = false;
      if (!installed) {
        emitting = true;
        early ??= { queue: [], lost: new Map(), given: new Set() };
      }
      await def.activate?.(ctx, startScope());
      return undefined;
    case "deactivate":
      stopScope();
      await def.deactivate?.(ctx);
      return undefined;
    case "snapshot":
      // One that fails, or that ends too late, has the rack activate the device again.
      handedOver = true;
      listeners.refuse();
      return await def.snapshot?.(ctx);
    case "restore":
      await def.restore?.(ctx, request.state, request.from ?? "", request.stale === true);
      return undefined;
    case "powerOff":
      stopScope();
      listeners.refuse();
      // The next instance has the state, such as the sockets, and speaks for the device by now.
      // @decision .agents/decisions/261226_001038-events-across-swaps.md#which-events-go-out
      if (handedOver && !installed) emitting = false;
      try {
        await def.powerOff?.(ctx);
      } finally {
        // It takes events until here, such as while its powerOff waits for something.
        noteUntaken();
        powered.abort(new RackError("RACK_LINK_DOWN", `${state.name} powered off`));
        logBudget.finish();
      }
      return undefined;
    default:
      throw new RackError(
        "RACK_HOOK_FAILED",
        `unknown hook ${String((request as { hook: HookName }).hook)}`,
      );
  }
}

function checkImpls(state: Booted, result: unknown): Map<string, Map<string, Impl>> {
  const checked = new Map<string, Map<string, Impl>>();
  for (const [port, c] of Object.entries(state.def.provides)) {
    const impl = (result as Record<string, Record<string, unknown> | undefined> | undefined)?.[
      port
    ];
    const members = new Map<string, Impl>();
    for (const [member, spec] of Object.entries(c.members)) {
      if (spec.kind !== "rpc") continue;
      const fn = impl?.[member];
      if (typeof fn !== "function") {
        throw new RackError(
          "RACK_HOOK_FAILED",
          `powerOn of ${state.name} returned no implementation for ${port}.${member}`,
        );
      }
      members.set(member, fn.bind(impl) as Impl);
    }
    checked.set(port, members);
  }
  return checked;
}

function startScope(): ActivateScope {
  const controller = new AbortController();
  const cancels = new Set<() => void>();
  scope = { controller, cancels };
  const check = (ms: number) => {
    if (!(typeof ms === "number" && Number.isFinite(ms) && ms >= 0)) {
      throw new RangeError(`timer interval must be a non-negative number, got ${String(ms)}`);
    }
  };
  // A delay longer than a timer can wait, such as a task every 30 days, waits in full.
  // @decision .agents/decisions/261210_222347-long-timeouts.md#where-the-rack-uses-it
  return Object.freeze({
    signal: controller.signal,
    every(ms: number, task: () => void | Promise<void>) {
      check(ms);
      if (controller.signal.aborted) return () => {};
      let timer: LongTimer | undefined;
      let stopped = false;
      const run = async () => {
        await guarded("scheduled task", task);
        if (!stopped) timer = armTimer(ms, run);
      };
      timer = armTimer(ms, run);
      const cancel = () => {
        stopped = true;
        timer?.clear();
        cancels.delete(cancel);
      };
      cancels.add(cancel);
      return cancel;
    },
    after(ms: number, task: () => void | Promise<void>) {
      check(ms);
      if (controller.signal.aborted) return () => {};
      const timer = armTimer(ms, () => {
        cancels.delete(cancel);
        void guarded("scheduled task", task);
      });
      const cancel = () => {
        timer?.clear();
        cancels.delete(cancel);
      };
      cancels.add(cancel);
      return cancel;
    },
    watchdog(ms: number, name?: string): Watchdog {
      if (!(typeof ms === "number" && Number.isFinite(ms) && ms >= WATCHDOG_MIN)) {
        throw new RangeError(
          `a watchdog timeout must be at least ${WATCHDOG_MIN} ms, got ${String(ms)}`,
        );
      }
      if (controller.signal.aborted) return Object.freeze({ feed() {}, cancel() {} });
      return armWatchdog(ms, name, cancels);
    },
  });
}

function stopScope(): void {
  if (scope === undefined) return;
  const { controller, cancels } = scope;
  scope = undefined;
  for (const cancel of [...cancels]) cancel();
  controller.abort(new RackError("RACK_LINK_DOWN", "deactivated"));
}
