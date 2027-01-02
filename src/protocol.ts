/**
 * Messages exchanged between the rack main thread and the Workers that host devices, and between
 * Workers over links.
 *
 * The control channel (a `MessagePort` that the Worker's first message hands over) carries boot,
 * lifecycle hooks, link management, metrics, and logs. The Worker's own `postMessage` carries
 * nothing else of racku's: device code and its libraries can post and listen there. The data
 * channel (a `MessagePort` transferred at boot) carries calls from outside the rack. A link (one
 * `MessageChannel` per wire) carries calls, results, cancellations, subscriptions, events, and
 * hold markers between two devices. Every message is structured-cloneable; errors travel as
 * {@link WireError}.
 *
 * The receiver of each message from a device's thread checks it before it reads it, with the
 * checks here, in a realm that the sending device's code can't change.
 *
 * A `chassis` instance's Worker runs the chassis bridge instead of the Worker host: it takes the
 * same control port, data channel, and links, and relays them to the Worker host in the instance's
 * child, so that the main thread drives both forms with these messages. The bridge adds its own
 * notices, {@link BridgeNotice}, and takes {@link EndRequest}.
 *
 * @decision .agents/decisions/261210_082430-chassis-form.md#how-an-instance-runs
 * @decision .agents/decisions/261116_024226-backplane-links.md#channels
 * @decision .agents/decisions/261116_024226-backplane-links.md#links
 * @decision .agents/decisions/261226_001038-events-across-swaps.md#the-protocol
 * @decision .agents/decisions/261116_024226-backplane-links.md#rpc
 * @decision .agents/decisions/261118_071155-backplane-streams.md#transport
 * @decision .agents/decisions/261118_070617-panels-as-devices.md#listeners
 * @decision .agents/decisions/261210_222556-worker-channels.md#what-is-checked-and-where
 * @decision .agents/decisions/261210_222556-worker-channels.md#the-control-channel
 */
import { receiveMessageOnPort } from "node:worker_threads";
import type { ChassisStart } from "./chassis/entries.ts";
import type { ConnectorInfo } from "./connector.ts";
import type { HookName, LogLevel } from "./device.ts";
import { LOG_DATA_MAX, LOG_MESSAGE_MAX, type WireError } from "./errors.ts";
import type { InstanceMetrics } from "./metrics.ts";
import type { CertificateInfo } from "./reports.ts";
import { STREAM_PIECE, type StreamMessage, type StreamSlot } from "./streams.ts";

/**
 * The default of the start option `queueLimit`: the most calls a need has unfinished, sent or
 * held, and the most events that wait for one subscriber.
 *
 * @decision .agents/decisions/261117_063228-bounded-backlogs.md#bounded-calls
 */
export const QUEUE_LIMIT = 10_000;

/**
 * The memory each instance shares with the main thread, as indexes of `Int32` elements: the
 * calls the instance is serving, then the feeds of its event-loop watchdog, then one feed
 * counter for each device watchdog.
 *
 * @decision .agents/decisions/261117_062959-watchdog.md#feeding-and-checking
 */
export const SHARED_SERVING = 0;
export const SHARED_LOOP = 1;
export const SHARED_WATCHDOGS = 2;
/** Most device watchdogs an instance can have armed at once. */
export const WATCHDOG_LIMIT = 16;
/** Shortest timeout of a device watchdog, in ms; shorter ones would trip on garbage collection. */
export const WATCHDOG_MIN = 1_000;
/**
 * The most watchdogs that an instance arms in a second and of which the main thread hears at once.
 *
 * @decision .agents/decisions/261224_082911-watchdogs-armed-in-a-second.md#decision
 */
export const WATCHDOG_RATE = 100;
/** The most listeners one instance may have. */
export const LISTENER_LIMIT = 16;
/**
 * The first of two counters per listener in the shared memory: its requests in flight, then its
 * open WebSockets, as Bun counts them.
 *
 * @decision .agents/decisions/261118_070617-panels-as-devices.md#observation
 */
export const SHARED_LISTENERS = SHARED_WATCHDOGS + WATCHDOG_LIMIT;
/**
 * How many hooks the instance has begun, of every kind. Its watchdogs don't count while one runs,
 * which `hookTimeout` bounds, but do while one waits that the instance hasn't begun.
 *
 * @decision .agents/decisions/261227_210334-hot-swaps-of-hung-devices.md#what-the-watchdogs-watch
 */
export const SHARED_HOOKS = SHARED_LISTENERS + 2 * LISTENER_LIMIT;
/** Number of `Int32` elements in the shared memory of an instance. */
export const SHARED_LENGTH = SHARED_HOOKS + 1;

export type { CertificateInfo } from "./reports.ts";

/** A listener of an instance, as the Worker host reports it; its counters are shared memory. */
export interface ListenerReport {
  /** Its index among the instance's listeners, and of its counters. */
  index: number;
  url: string;
  /** It is bound and takes new connections. */
  listening: boolean;
  /** The certificates new connections get; empty without TLS. */
  certificates: CertificateInfo[];
}

/**
 * A listener of a device's earlier instance, which the next instance's listener of the same
 * declared address and order takes over.
 *
 * @decision .agents/decisions/261118_070617-panels-as-devices.md#port-0
 */
export interface InheritedListener {
  hostname: string;
  /** The port the listener declared; 0 picks a free one. */
  declared: number;
  /**
   * The order of its `serve()` call among its instance's calls that declare the same hostname
   * and port, counted as the calls are made, so also for calls made at once.
   */
  ordinal: number;
  /** The port it got. */
  port: number;
  /**
   * An instance of the device listens on that port now, at whatever host name, so no check for
   * other processes runs.
   */
  held: boolean;
}

/**
 * Worker to main thread: reserve a listener's address in the rack's table of listeners. The
 * Worker host asks once for each `serve()` call.
 *
 * @decision .agents/decisions/261118_070617-panels-as-devices.md#conflicts
 */
export interface ReserveAsk {
  kind: "reserve";
  hostname: string;
  /** The port the listener declared; 0 picks a free one. */
  declared: number;
  /**
   * The order of its `serve()` call among the instance's calls that declare the same hostname
   * and port, counted as the calls are made, so also for calls made at once.
   */
  ordinal: number;
  /** The port it gets. */
  port: number;
}

/** What the main thread answers a {@link ReserveAsk} with. */
export interface Reservation {
  /**
   * The rack guards the port, and this listener can't bind beside the guard, which goes as it
   * binds: a check of the port would find the guard until then.
   *
   * @decision .agents/decisions/261226_221627-listener-handover.md#guards-on-windows
   */
  guarded: boolean;
}

/** A need in FRU data: its connector, and whether it owns a copy of its provider. */
export interface NeedInfo extends ConnectorInfo {
  own: boolean;
  /**
   * The need reaches every device below that provides the connector, each on a link of its own,
   * whose need key is `<need>:<device>`.
   *
   * @decision .agents/decisions/261121_065823-hot-plug-directories.md#every-needs
   */
  every?: boolean;
  /**
   * The address that `patched()` wires the need to: `<device>.<port>`, or `<model>.<port>` in a
   * scanned rack.
   *
   * @decision .agents/decisions/261118_071513-http-panel-device.md#needs-from-configuration
   */
  patched?: string;
}

/** FRU data a Worker reports after loading its firmware. */
export interface Fru {
  model: string;
  /** The device name: the slot's name, or the model when the slot names none. */
  name: string;
  height: number;
  needs: Record<string, NeedInfo>;
  provides: Record<string, ConnectorInfo>;
  snapshot: boolean;
  restore: boolean;
  /** Start priority in a scanned rack. */
  priority: number;
  /** Whether a replacement may overlap the old and the new instance. */
  swap: "hot" | "cold";
  /** Whether the needs come from the configuration, so that other configuration gives others. */
  computedNeeds: boolean;
  /**
   * In the answer to a `describe` request: why the needs, which are empty then, couldn't be
   * computed from the configuration that the request gave.
   */
  needsError?: WireError;
}

/** Main thread to Worker: load the firmware and report FRU data. */
export interface BootRequest {
  id: number;
  op: "boot";
  /** `file:` URL of the firmware bundle. */
  firmware: string;
  /** Firmware version, exposed as `ctx.firmware`. */
  hash: string;
  /** Device file the firmware was built from, for messages. */
  source: string;
  name: string | undefined;
  u: number;
  config: unknown;
  baseDir: string;
  /** Timeout of the device's calls that set none, in ms. */
  callTimeout: number;
  /** Memory shared with the main thread, laid out as `SHARED_LENGTH` describes. */
  gauge: SharedArrayBuffer;
  /**
   * Timeout of the event-loop watchdog in ms, or 0 when watchdogs are off; the Worker host
   * feeds it often enough for that timeout.
   */
  watchdog: number;
  /** The most unfinished calls of each need, and the most events waiting on each link. */
  queueLimit: number;
  /** The most entries of one level that the instance logs in a window. */
  logLimit: number;
  port: MessagePort;
}

/**
 * Main thread to Worker: load the firmware and report what the device declares, without
 * preparing a context. Only needs that come from the configuration have it validated, and when they
 * can't be computed from it, the answer says why beside the rest. The Worker is terminated
 * afterwards.
 */
export interface DescribeRequest {
  id: number;
  op: "describe";
  /** `file:` URL of the firmware bundle. */
  firmware: string;
  /** Device file the firmware was built from, for messages. */
  source: string;
  /** The rack's base directory, which an executable's firmware names its files under. */
  baseDir: string;
  /** The configuration that needs computed from the configuration are computed from. */
  config?: unknown;
}

/** Main thread to Worker: run a lifecycle hook. */
export interface HookRequest {
  id: number;
  op: "hook";
  hook: HookName;
  /** For `restore`: the previous instance's snapshot. */
  state?: unknown;
  /** For `restore`: the previous instance's firmware version. */
  from?: string;
  /**
   * For `restore`: whether another instance has gone on from the snapshot since; `false` when left
   * out.
   *
   * @decision .agents/decisions/261226_183908-connected-racks.md#a-state-that-another-instance-went-on-from
   */
  stale?: boolean;
  /** For `powerOn`: the listeners of the device's earlier instances. */
  listeners?: InheritedListener[];
}

/**
 * Where a program listens that has joined the port of a listener which binds alone: at `::`, which
 * a bind for IPv6 only finds, or at every address, which a bind at any one of `127.0.0.0/8` finds.
 */
export type Neighbor = "::" | "127.0.0.0/8";

/**
 * How an instance binds one of its listeners, which the rack decides, since it knows the system and
 * which ports it guards.
 *
 * @decision .agents/decisions/261226_221627-listener-handover.md#which-listeners-share-their-port
 */
export interface ListenOrder {
  /** The listener's port, which no other listener of the instance has. */
  port: number;
  /** With `reusePort`, so that a listener of another instance of the device can have it too. */
  shared: boolean;
  /** For one that binds alone, where a program would be that keeps it from binding again. */
  neighbor?: Neighbor;
}

/**
 * Main thread to Worker: the instance goes into service, and binds the listeners that the request
 * names. The reply is the URLs of the ones that bound.
 *
 * @decision .agents/decisions/261118_070617-panels-as-devices.md#when-listeners-listen
 */
export interface ListenRequest {
  id: number;
  op: "listen";
  listeners: ListenOrder[];
}

/**
 * Main thread to Worker: the instance leaves service; its listeners stop listening, and its
 * WebSockets close with `code`. The reply, the URLs of the ones that stopped, confirms the stop.
 */
export interface UnlistenRequest {
  id: number;
  op: "unlisten";
  code: number;
  /** Refuse, and listen on, when another program would keep the instance from listening again. */
  again?: boolean;
}

/**
 * Main thread to consumer: the devices that an every need reaches now, in slot order. It comes
 * after the links of the devices that came, and before those of the devices that went are down.
 *
 * @decision .agents/decisions/261121_065823-hot-plug-directories.md#every-needs
 */
export interface NeedMembersRequest {
  id: number;
  op: "members";
  need: string;
  /** Absent when the list stays as it is, and only `leaves` has something new. */
  members?: MemberInfo[];
  /** The devices that it no longer reaches, though they stay, by name: it hears them no more. */
  leaves: string[];
}

/** One device that an every need reaches. */
export interface MemberInfo {
  name: string;
  model: string;
  firmware: string;
  hotplug: boolean;
}

/**
 * Main thread to consumer: a new link for a need, which becomes the need's current link. For an
 * every need, `need` is `<need>:<device>`, one key for each device that it reaches.
 */
export interface NeedLinkRequest {
  id: number;
  op: "link";
  need: string;
  link: number;
  end: MessagePort;
  /** `<device>.<port>` at the other end, for messages. */
  provider: string;
  /**
   * The token of the hold the provider instance is in, if any: new calls of the need wait, and a
   * hold marker with this token goes out on the link first.
   */
  hold: number | undefined;
  /**
   * The need's links that it leaves for this one, as it turns to another port: it takes no more
   * events on them. It stays on those to an earlier instance of the same device, whose port can
   * have had another name.
   */
  leaves: number[];
}

/** Main thread to consumer: queue new calls of a need, and send a hold marker on its link. */
export interface NeedHoldRequest {
  id: number;
  op: "hold";
  need: string;
  token: number;
}

/** Main thread to consumer: send the queued calls of a need on its current link. */
export interface NeedReleaseRequest {
  id: number;
  op: "release";
  need: string;
}

/** Main thread to consumer: a link of a need is down; its pending calls fail with `error`. */
export interface NeedDownRequest {
  id: number;
  op: "down";
  need: string;
  link: number;
  error: WireError;
}

/**
 * Main thread to consumer: the provider at a link had no time to finish. The link's pending calls
 * and its streams fail with `error`, and it stays for what the provider emits until it ends.
 */
export interface NeedFailRequest {
  id: number;
  op: "fail";
  need: string;
  link: number;
  error: WireError;
}

/** Main thread to provider: the provider end of a link from a consumer. */
export interface AttachRequest {
  id: number;
  op: "attach";
  link: number;
  end: MessagePort;
  /** The provided port the link serves. */
  port: string;
  /** Name of the consumer device. */
  consumer: string;
  /** The consumer's need that the link is of, `<need>:<device>` for one of an every need. */
  need: string;
  /** Whether the need's events go out on the link: the consumer instance is installed. */
  live: boolean;
  /** Whether the need's events wait: the consumer's slot is held. */
  held: boolean;
  /**
   * Whether the need gets what the instance has emitted since its `activate`: the consumer was
   * there as the rack installed it. Otherwise, its events start with the link.
   */
  early: boolean;
}

/** Main thread to provider: have the events for a consumer device wait, and send hold markers. */
export interface HoldEventsRequest {
  id: number;
  op: "holdEvents";
  consumer: string;
  token: number;
}

/**
 * Main thread to provider: the events for a consumer device go out on these links only, starting
 * with those that waited while the device was held.
 */
export interface LiveRequest {
  id: number;
  op: "live";
  consumer: string;
  links: number[];
}

/** Main thread to provider: a consumer instance is gone; abort its calls and close the link. */
export interface DropRequest {
  id: number;
  op: "drop";
  link: number;
  /** What the link's open streams fail with; `RACK_LINK_DOWN` when absent. */
  error?: WireError;
}

/** Main thread to Worker: whether the instance is the one installed in its slot. */
export interface InstalledRequest {
  id: number;
  op: "installed";
  installed: boolean;
  /**
   * Whether a device that was there before the instance is still to get a link to it, for which it
   * keeps what it has emitted since its `activate`, until a {@link SettledRequest}.
   */
  keep: boolean;
}

/** Main thread to Worker: every device that was there before the instance has its links to it. */
export interface SettledRequest {
  id: number;
  op: "settled";
}

/**
 * Main thread to Worker: reply once these hold markers arrived and no call is being served, and,
 * with `streams`, once no stream is open either.
 *
 * @decision .agents/decisions/261118_071155-backplane-streams.md#swaps-and-resets
 */
export interface DrainRequest {
  id: number;
  op: "drain";
  markers: Marker[];
  /** Wait for the open streams too: the instance retires. */
  streams: boolean;
  /** Only to have the instance know what has come to it by now: another request waits further. */
  first?: boolean;
}

/**
 * Main thread to Worker: a drain waits no longer for connections that have sent no request, since
 * the device's next start waits for the instance to end.
 *
 * @decision .agents/decisions/261226_221627-listener-handover.md#requests-that-come-to-an-instance-that-has-left-service
 * @decision .agents/decisions/261227_041229-crash-after-hot-swap.md#starting-again-beside-the-old-instance
 */
export interface HurryRequest {
  id: number;
  op: "hurry";
}

/** Main thread to Worker: reply with the call and event counters. */
export interface MetricsRequest {
  id: number;
  op: "metrics";
}

/** A fault that a test injects into a device: an uncaught exception, or a blocked event loop. */
export type InjectedFault = "crash" | "hang";

/**
 * Main thread to Worker: cause a fault on purpose, from a task of the host's own, and reply
 * once it is scheduled, before it happens.
 *
 * @decision .agents/decisions/261119_205416-injected-faults.md#protocol
 */
export interface FaultRequest {
  id: number;
  op: "fault";
  kind: InjectedFault;
}

/** A hold marker a drain waits for: the link it travels on, and the hold it belongs to. */
export type Marker = [link: number, token: number];

/**
 * Main thread to Worker, the Worker's first message, and the only one of racku's on the Worker's
 * own channel: the Worker's end of the instance's control port. Every control request, reply,
 * answer, and notice travels on the port from then on.
 *
 * The Worker of a `chassis` instance runs the chassis bridge, which takes the same port, and with
 * it `chassis`: how it starts the instance's child, and the build that the child must name.
 *
 * @decision .agents/decisions/261210_222556-worker-channels.md#the-control-channel
 * @decision .agents/decisions/261210_082430-chassis-form.md#how-an-instance-runs
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-childs-build
 */
export interface ControlHandOver {
  op: "control";
  port: MessagePort;
  chassis?: ChassisStart;
}

/**
 * Main thread to an instance's Worker, on the control port: the instance ends. It carries no id,
 * and gets no reply.
 * - A `sled` instance with listeners ends its thread itself, which the Worker's `close` event
 *   reports.
 * - A chassis bridge ends the instance's child, by killing its process group, or on Windows the
 *   child, and then waits for them; its notices report the child's end.
 *
 * @decision .agents/decisions/261226_221627-listener-handover.md#how-an-instance-with-listeners-ends
 * @decision .agents/decisions/261210_082430-chassis-form.md#ending-and-crashes
 * @decision .agents/decisions/261210_142909-chassis-processes.md#what-ends-with-an-instance
 */
export interface EndRequest {
  op: "end";
}

/**
 * Chassis bridge to main thread, on the control port of a `chassis` instance:
 * - `spawned`: the bridge started the instance's child, whose process id is `pid`, on Linux and
 *   macOS also the id of its process group;
 * - `exited`: the child has exited, after the bridge killed its process group, `group: "killed"`,
 *   or on Windows, where the child's job object ends the rest, `group: "job"`; or no child
 *   started, `group: "none"`. `detail` names the first cause that the bridge learned of, as the
 *   detail of a crash, and `code` or `signal` the child's own end;
 * - `ended`: no process of the child's group runs any more, and the bridge's work is done.
 *
 * Only a `chassis` instance takes them, from its bridge's Worker, which runs racku's code only;
 * `isControlNotice()` refuses them, so that nothing that a device's Worker host posts passes for
 * one.
 *
 * @decision .agents/decisions/261210_082430-chassis-form.md#observation
 * @decision .agents/decisions/261210_142909-chassis-processes.md#when-a-bridge-ends-without-ending-its-child
 * @decision .agents/decisions/261211_025602-chassis-details.md#crash-details
 */
export type BridgeNotice =
  | { op: "chassis"; kind: "spawned"; pid: number }
  | {
      op: "chassis";
      kind: "exited";
      detail: string;
      code: number | null;
      signal: string | null;
      group: "killed" | "job" | "none";
    }
  | { op: "chassis"; kind: "ended" };

/**
 * Whether a message on a `chassis` instance's control port is one of its bridge's notices: of a
 * kind that the bridge posts, with the fields of the type and the range that the bridge gives
 * them. The main thread checks one only on the control port of a `chassis` instance.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#what-the-relays-check
 */
export function isBridgeNotice(value: unknown): value is BridgeNotice {
  if (!isRecord(value) || value.op !== "chassis") return false;
  switch (value.kind) {
    case "spawned":
      return Number.isSafeInteger(value.pid) && (value.pid as number) > 0;
    case "exited":
      return (
        typeof value.detail === "string" &&
        (value.code === null || Number.isSafeInteger(value.code)) &&
        (value.signal === null || typeof value.signal === "string") &&
        (value.group === "killed" || value.group === "job" || value.group === "none")
      );
    case "ended":
      return true;
    default:
      return false;
  }
}

/**
 * The control port that the Worker's first message hands over, when the message is an object
 * whose `op` is `"control"` and whose `port` is a `MessagePort`.
 *
 * @returns The port, or `undefined` for any other message, with which the Worker host reads no
 *   request.
 * @decision .agents/decisions/261210_222556-worker-channels.md#the-control-channel
 */
export function controlPortOf(value: unknown): MessagePort | undefined {
  if (!isRecord(value) || value.op !== "control") return undefined;
  return value.port instanceof MessagePort ? value.port : undefined;
}

/** A control-channel request. */
export type ControlRequest =
  | BootRequest
  | DescribeRequest
  | HookRequest
  | NeedLinkRequest
  | NeedHoldRequest
  | NeedReleaseRequest
  | NeedDownRequest
  | NeedFailRequest
  | NeedMembersRequest
  | AttachRequest
  | HoldEventsRequest
  | LiveRequest
  | DropRequest
  | InstalledRequest
  | SettledRequest
  | DrainRequest
  | HurryRequest
  | MetricsRequest
  | FaultRequest
  | ListenRequest
  | UnlistenRequest;

/** A control-channel request before the sender numbers it. */
export type ControlPayload = ControlRequest extends infer R
  ? R extends { id: number }
    ? Omit<R, "id">
    : never
  : never;

/** A control-channel reply, matched to its request by `id`. */
export type ControlReply = { id: number; ok: true; value: unknown } | ControlFailure;

/** A failed control-channel request. */
export interface ControlFailure {
  id: number;
  ok: false;
  error: WireError;
}

/**
 * Worker to main thread: a log entry for the management bus.
 *
 * @decision .agents/decisions/261211_073412-device-log-data.md#what-the-main-thread-takes
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#what-the-main-thread-takes
 */
export interface LogNotice {
  op: "log";
  level: LogLevel;
  /** The entry's message, of at most {@link LOG_MESSAGE_MAX} characters, which the Worker host cut. */
  message: string;
  /**
   * The entry's data as JSON text, of at most {@link LOG_DATA_MAX} characters, which the Worker
   * host wrote in the device's thread, and of whose parsed value JSON writes no more.
   */
  data?: string;
  /** The Worker host cut the entry's data, which didn't fit the bound, and posts none. */
  cut?: true;
}

/** Worker to main thread: the device armed or cancelled one of its watchdogs. */
export interface WatchdogNotice {
  op: "watchdog";
  /** Index of the watchdog's feed counter among the device watchdogs, below `WATCHDOG_LIMIT`. */
  index: number;
  /** Name and timeout of a watchdog that was armed; absent when it was cancelled. */
  armed?: { name: string; timeout: number };
}

/** Worker to main thread: a request the main thread answers with an {@link AnswerMessage}. */
export interface AskNotice {
  op: "ask";
  id: number;
  ask: ReserveAsk;
}

/** Main thread to Worker: the answer to an {@link AskNotice}. */
export type AnswerMessage =
  | { op: "answer"; id: number; ok: true; value: Reservation }
  | { op: "answer"; id: number; ok: false; error: WireError };

/** Worker to main thread: what the instance's listeners are now. */
export interface ListenersNotice {
  op: "listeners";
  listeners: ListenerReport[];
}

/** Anything a Worker host posts on the control port. */
export type ControlNotice = ControlReply | LogNotice | WatchdogNotice | AskNotice | ListenersNotice;

const LOG_LEVELS: ReadonlySet<unknown> = new Set(["debug", "info", "warn", "error"]);

/** The highest port number. */
const PORT_MAX = 65_535;

/**
 * Whether a message on the control port is one that the Worker host posts: of a kind it posts,
 * with every field that the main thread reads of the type, and within the range, that the host
 * gives it. Code that took the port, by replacing built-ins of its Worker, can post on it too, so
 * the main thread checks each message before it reads one. A message that would make it throw,
 * read past the instance's shared counters, or touch the event-loop watchdog fails.
 *
 * The value of a reply that succeeded depends on its request; {@link isReplyValue} checks it.
 *
 * @decision .agents/decisions/261122_011655-security-review-fixes.md#code-loading-and-the-files-the-rack-writes
 * @decision .agents/decisions/261210_082430-chassis-form.md#evidence
 * @decision .agents/decisions/261210_222556-worker-channels.md#the-control-channel
 * @decision .agents/decisions/261211_073412-device-log-data.md#what-the-main-thread-takes
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#what-the-main-thread-takes
 */
export function isControlNotice(value: unknown): value is ControlNotice {
  if (!isRecord(value)) return false;
  switch (value.op) {
    case undefined:
      // A reply carries no `op` at all; one that names it as undefined would pass for a log.
      return (
        !("op" in value) &&
        Number.isSafeInteger(value.id) &&
        (value.ok === true || (value.ok === false && isWireError(value.error)))
      );
    case "log":
      return (
        LOG_LEVELS.has(value.level) &&
        typeof value.message === "string" &&
        value.message.length <= LOG_MESSAGE_MAX &&
        (value.data === undefined || isLogData(value.data)) &&
        (value.cut === undefined || value.cut === true)
      );
    case "watchdog":
      return (
        isIndex(value.index, WATCHDOG_LIMIT) &&
        (value.armed === undefined || isArmedWatchdog(value.armed))
      );
    case "ask":
      return Number.isSafeInteger(value.id) && isReserveAsk(value.ask);
    case "listeners":
      return isListenerReports(value.listeners);
    default:
      return false;
  }
}

/**
 * Whether `value`, the value of a reply that succeeded, is one that the Worker host answers a
 * request of kind `op` with. Only the values that the main thread reads are checked: it ignores
 * the values of the other requests, and hands a snapshot's state to the next instance as it is.
 * The FRU data of a boot or a describe passes here, for {@link fruProblem} to check, because the
 * host can answer with data that fails.
 *
 * @decision .agents/decisions/261210_082430-chassis-form.md#evidence
 */
export function isReplyValue(op: ControlRequest["op"], value: unknown): boolean {
  switch (op) {
    case "listen":
    case "unlisten":
      return isListOf(value, isListenerUrl);
    case "metrics":
      return isInstanceMetrics(value);
    default:
      return true;
  }
}

/**
 * What is wrong with `value` as the FRU data that a boot or a describe answers with, or
 * `undefined` when nothing is. FRU data has the types and ranges that `device()` checks, and
 * names the device `name`, or its model when `name` is `undefined`, as the Worker host names it.
 *
 * The host answers with data that fails when a device file's default export carries the device
 * brand without coming from `device()`, and code that took the control port can answer ahead of
 * the host.
 *
 * @returns The answer's fault, to follow "answered with".
 * @decision .agents/decisions/261210_082430-chassis-form.md#evidence
 */
export function fruProblem(value: unknown, name: string | undefined): string | undefined {
  if (!isRecord(value)) return "FRU data that isn't an object";
  const field = FRU_FIELDS.find(([, check]) => !check(value))?.[0];
  if (field !== undefined) return `FRU data whose ${field} is malformed`;
  const expected = name ?? (value.model as string);
  if (value.name === expected) return undefined;
  return `FRU data that names ${JSON.stringify(value.name)}, not ${JSON.stringify(expected)}`;
}

/** The fields of FRU data, each with its check. */
const FRU_FIELDS: readonly (readonly [string, (fru: Record<string, unknown>) => boolean])[] = [
  ["model", (fru) => typeof fru.model === "string" && fru.model !== ""],
  ["name", (fru) => typeof fru.name === "string"],
  ["height", (fru) => Number.isInteger(fru.height) && (fru.height as number) >= 1],
  ["needs", (fru) => isRecordOf(fru.needs, (need) => isPortInfo(need, true))],
  ["provides", (fru) => isRecordOf(fru.provides, (port) => isPortInfo(port, false))],
  ["snapshot", (fru) => typeof fru.snapshot === "boolean"],
  ["restore", (fru) => typeof fru.restore === "boolean"],
  ["priority", (fru) => Number.isSafeInteger(fru.priority)],
  ["swap", (fru) => fru.swap === "hot" || fru.swap === "cold"],
  ["computedNeeds", (fru) => typeof fru.computedNeeds === "boolean"],
  ["needsError", (fru) => fru.needsError === undefined || isWireError(fru.needsError)],
];

/**
 * Whether `value` is a log notice's data as the Worker host writes it: JSON text of at most
 * {@link LOG_DATA_MAX} characters, which `JSON.parse` takes, and of whose parsed value JSON writes
 * at most as many. So the main thread takes no more of a device's log data than the bound, whoever
 * posts the notice, and `--log json` and the feed's record write no more of it either: JSON writes
 * some parsed values longer than their text, such as a lone surrogate written raw, which it
 * escapes in six characters, or a number written with an exponent. The Worker host's text is
 * JSON's own writing, which JSON writes again in as many characters, the keys of an object perhaps
 * in another order.
 *
 * @decision .agents/decisions/261211_073412-device-log-data.md#what-the-main-thread-takes
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#what-the-main-thread-takes
 */
function isLogData(value: unknown): boolean {
  if (typeof value !== "string" || value.length > LOG_DATA_MAX) return false;
  try {
    return JSON.stringify(JSON.parse(value)).length <= LOG_DATA_MAX;
  } catch {
    // Text that JSON doesn't take isn't data that the Worker host wrote.
    return false;
  }
}

/** Whether `value` is an object, not an array, whose fields can be read. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether `value` is an object whose every field passes `check`. */
function isRecordOf(value: unknown, check: (field: unknown) => boolean): boolean {
  return isRecord(value) && Object.values(value).every(check);
}

/**
 * Whether `value` is an array whose every item passes `check`. A clone keeps the holes of an
 * array, which `every()` skips, so each item is read by its index, and a hole reads `undefined`.
 */
function isListOf(value: unknown, check: (item: unknown) => boolean): boolean {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index++) {
    if (!check(value[index])) return false;
  }
  return true;
}

/** Whether `value` is a whole number from 0 up to, but not including, `limit`. */
function isIndex(value: unknown, limit: number): boolean {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) < limit;
}

/** Whether every one of `fields` of `value` is a number. */
function hasNumbers(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return fields.every((field) => typeof value[field] === "number");
}

/**
 * Whether `value` is a {@link WireError} that a `RackError` can be made of: its message must be
 * text, which the `Error` constructor converts, and fails to for some objects.
 */
export function isWireError(value: unknown): value is WireError {
  return isRecord(value) && typeof value.code === "string" && typeof value.message === "string";
}

/** Whether `value` names a watchdog and a timeout that `scope.watchdog()` takes. */
function isArmedWatchdog(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.timeout === "number" &&
    Number.isFinite(value.timeout) &&
    value.timeout >= WATCHDOG_MIN
  );
}

/**
 * Whether `value` is a {@link ReserveAsk} for an address that `ctx.serve` takes, with the port that
 * the listener got. The host counts the order of a `serve()` call as the call is made, among at
 * most {@link LISTENER_LIMIT} calls of an instance, so the order is below that limit.
 */
function isReserveAsk(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.kind === "reserve" &&
    typeof value.hostname === "string" &&
    value.hostname !== "" &&
    isIndex(value.declared, PORT_MAX + 1) &&
    isIndex(value.ordinal, LISTENER_LIMIT) &&
    isIndex(value.port, PORT_MAX + 1) &&
    value.port !== 0
  );
}

/** Whether `value` is the URL of a listener: HTTP or HTTPS. */
function isListenerUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const protocol = URL.parse(value)?.protocol;
  return protocol === "http:" || protocol === "https:";
}

/**
 * Whether `value` lists at most {@link LISTENER_LIMIT} listeners, each a {@link ListenerReport}
 * with an index of its own, whose counters the main thread reads.
 */
function isListenerReports(value: unknown): value is ListenerReport[] {
  if (!Array.isArray(value) || value.length > LISTENER_LIMIT) return false;
  const indexes = new Set<number>();
  for (const report of value) {
    if (!isListenerReport(report) || indexes.has(report.index)) return false;
    indexes.add(report.index);
  }
  return true;
}

function isListenerReport(value: unknown): value is ListenerReport {
  return (
    isRecord(value) &&
    isIndex(value.index, LISTENER_LIMIT) &&
    isListenerUrl(value.url) &&
    typeof value.listening === "boolean" &&
    isListOf(value.certificates, isCertificateInfo)
  );
}

/**
 * Whether `value` is a certificate as `status()` shows it. Its subject can be missing: Bun reads
 * none from a certificate whose subject is empty, which names its host in its subjectAltName only.
 */
function isCertificateInfo(value: unknown): value is CertificateInfo {
  return (
    isRecord(value) &&
    (value.subject === undefined || typeof value.subject === "string") &&
    typeof value.notAfter === "number" &&
    (value.serverName === undefined || typeof value.serverName === "string")
  );
}

/** Whether `value` is a {@link ConnectorInfo}, or with `need`, a {@link NeedInfo}. */
function isPortInfo(value: unknown, need: boolean): boolean {
  if (!isRecord(value) || typeof value.id !== "string") return false;
  if (!isRecordOf(value.members, (kind) => kind === "rpc" || kind === "event")) return false;
  return (
    !need ||
    (typeof value.own === "boolean" &&
      (value.every === undefined || typeof value.every === "boolean") &&
      (value.patched === undefined || typeof value.patched === "string"))
  );
}

/**
 * The fields of an instance's metrics. The rack puts them after the device's name and firmware
 * in its own, so no other field may come along to replace those.
 */
const METRICS_FIELDS: ReadonlySet<string> = new Set(["since", "loop", "provides", "needs"]);

/** Whether `value` is an instance's metrics, as {@link InstanceMetrics} describes them. */
function isInstanceMetrics(value: unknown): value is InstanceMetrics {
  return (
    isRecord(value) &&
    Object.keys(value).every((field) => METRICS_FIELDS.has(field)) &&
    typeof value.since === "number" &&
    isRecord(value.loop) &&
    hasNumbers(value.loop, ["delayMs", "maxDelayMs"]) &&
    isRecordOf(value.provides, (port) =>
      isRecordOf(port, (member) =>
        isMemberMetrics(member, ["calls", "ok", "active", "timeMs"], ["emitted", "dropped"]),
      ),
    ) &&
    isRecordOf(value.needs, (need) =>
      isRecordOf(need, (member) =>
        isMemberMetrics(member, ["calls", "ok", "pending", "queued", "timeMs"], ["received"]),
      ),
    )
  );
}

/** Whether `value` is the counters of an RPC member, or of an event, with these numbers. */
function isMemberMetrics(
  value: unknown,
  rpc: readonly string[],
  event: readonly string[],
): boolean {
  if (!isRecord(value)) return false;
  if (value.kind === "event") return hasNumbers(value, event);
  return (
    value.kind === "rpc" &&
    hasNumbers(value, rpc) &&
    isRecordOf(value.errors, isNumber) &&
    (value.streams === undefined ||
      (isRecord(value.streams) &&
        hasNumbers(value.streams, ["opened", "open", "bytesSent", "bytesReceived"]) &&
        isRecordOf(value.streams.errors, isNumber)))
  );
}

function isNumber(value: unknown): value is number {
  return typeof value === "number";
}

/** Backplane to provider, on the data channel: a call from outside the rack. */
export interface CallToProvider {
  t: "call";
  id: number;
  port: string;
  member: string;
  input: unknown;
  /** The call's deadline, a millisecond timestamp; `Infinity` for a call with an input stream. */
  deadline: number;
  /** Idle timeout of the call's streams, in ms. */
  idle: number;
  /** Where the input carries its stream, which follows on this channel. */
  stream?: StreamSlot;
  /** Address of the caller: `rack`, for `rack.call()`. */
  caller: string;
}

/**
 * The outcome of a call, on the data channel or on a link. `stream` says where the value
 * carries its stream, which follows on the same channel.
 */
export type CallResult =
  | { t: "result"; id: number; ok: true; value: unknown; stream?: StreamSlot }
  | CallFailure;

/** A failed call. */
export interface CallFailure {
  t: "result";
  id: number;
  ok: false;
  error: WireError;
}

/** Cancels a call, on the data channel or on a link. */
export interface Cancel {
  t: "cancel";
  id: number;
}

/** Consumer to provider on a link: run an RPC member of the linked port. */
export interface LinkCall {
  t: "call";
  /** Unique per link. */
  id: number;
  member: string;
  input: unknown;
  /** The call's deadline, a millisecond timestamp; `Infinity` for a call with an input stream. */
  deadline: number;
  /** Idle timeout of the call's streams, in ms. */
  idle: number;
  /** Where the input carries its stream, which follows on the link. */
  stream?: StreamSlot;
}

/** Consumer to provider on a link: start or stop receiving an event. */
export interface Subscription {
  t: "sub" | "unsub";
  event: string;
}

/**
 * Consumer to provider on a link, once: the consumer has sent its subscriptions, and takes the
 * events that wait for its need at the provider.
 */
export interface Ready {
  t: "ready";
}

/** Consumer to provider on a link: the need has turned to another port, and takes no more events. */
export interface Left {
  t: "left";
}

/** Either direction on a link: nothing of the held kind follows until the hold ends. */
export interface HoldMarker {
  t: "hold";
  token: number;
}

/** Provider to consumer on a link: an event of the linked port. */
export interface LinkEvent {
  t: "event";
  event: string;
  payload: unknown;
}

/** What a consumer sends on a link. */
/**
 * Consumer to provider on a link: how many events the consumer's host has taken off the link,
 * so that the provider can bound the events still waiting there.
 *
 * @decision .agents/decisions/261117_063228-bounded-backlogs.md#bounded-events
 */
export interface Taken {
  t: "taken";
  count: number;
}

export type ToProvider =
  | LinkCall
  | Cancel
  | Subscription
  | Ready
  | Left
  | HoldMarker
  | Taken
  | StreamMessage;

/** What a provider sends on a link. */
export type ToConsumer = CallResult | LinkEvent | HoldMarker | StreamMessage;

/** Data-channel messages the backplane sends. */
export type DataToWorker = CallToProvider | Cancel | StreamMessage;

/** Data-channel messages a Worker sends. */
export type DataFromWorker = CallResult | StreamMessage;

/**
 * Takes what waits in a port that this thread listens on, in the order in which it was sent, for a
 * message on another port that ends what this one brings, such as the end of a link.
 *
 * Each port keeps its order, but a thread can come to a message on one port before earlier ones on
 * another: Bun takes at most 1,024 messages of a port in a row, and then what waits on the others,
 * before it takes the rest.
 *
 * @param port A started port of this thread.
 * @returns The messages, which the port's listeners then don't get. The bounds of what a link or a
 *   data channel has unfinished bound them.
 */
export function takeWaiting(port: MessagePort): unknown[] {
  const messages: unknown[] = [];
  for (;;) {
    const next = receiveMessageOnPort(port);
    if (next === undefined) return messages;
    messages.push(next.message);
  }
}

// ---- Checks of what data channels and links carry ----
// Each part of racku that reads a message from a device's thread checks it first: the main
// thread what a data channel brings, and a Worker host what each of its links brings, and its
// own data channel. A message passes when it is an object of a kind that racku sends on that
// channel in that direction, and each field that racku reads of it has the type and the range
// that racku gives it. What racku doesn't read, such as a call's input, a result's value, an
// event's payload, and an error's data, passes unread, as do fields beyond those read.
// @decision .agents/decisions/261210_222556-worker-channels.md#what-is-checked-and-where

/**
 * Whether a message on an instance's data channel, as the main thread receives it from the
 * instance's Worker, is one that the Worker host sends: a `result` or a `stream` message.
 *
 * @decision .agents/decisions/261210_222556-worker-channels.md#what-is-checked-and-where
 */
export function isDataFromWorker(value: unknown): value is DataFromWorker {
  if (!isRecord(value)) return false;
  switch (value.t) {
    case "result":
      return isResult(value);
    case "stream":
      return isStreamMessage(value);
    default:
      return false;
  }
}

/**
 * Whether a message on an instance's data channel, as its Worker host receives it from the main
 * thread, is one that the backplane sends: a `call`, which names its port, a `cancel`, or a
 * `stream` message.
 *
 * @decision .agents/decisions/261210_222556-worker-channels.md#what-is-checked-and-where
 */
export function isDataToWorker(value: unknown): value is DataToWorker {
  if (!isRecord(value)) return false;
  switch (value.t) {
    case "call":
      return isCall(value) && typeof value.port === "string";
    case "cancel":
      return isWhole(value.id);
    case "stream":
      return isStreamMessage(value);
    default:
      return false;
  }
}

/**
 * Whether a message on a link, as the provider's Worker host receives it from the consumer, is
 * one that a consumer's host sends: a `call`, a `cancel`, a `sub` or an `unsub`, a `ready` or a
 * `left`, a `hold` marker, a count of `taken` events, or a `stream` message. The link names the
 * port of a call, so a `port` that the call carries isn't read.
 *
 * @decision .agents/decisions/261210_222556-worker-channels.md#what-is-checked-and-where
 */
export function isToProvider(value: unknown): value is ToProvider {
  if (!isRecord(value)) return false;
  switch (value.t) {
    case "call":
      return isCall(value);
    case "cancel":
      return isWhole(value.id);
    case "sub":
    case "unsub":
      return typeof value.event === "string";
    case "ready":
    case "left":
      return true;
    case "hold":
      return isWhole(value.token);
    case "taken":
      return isWhole(value.count);
    case "stream":
      return isStreamMessage(value);
    default:
      return false;
  }
}

/**
 * Whether a message on a link, as the consumer's Worker host receives it from the provider, is
 * one that a provider's host sends: a `result`, an `event`, a `hold` marker, or a `stream`
 * message.
 *
 * @decision .agents/decisions/261210_222556-worker-channels.md#what-is-checked-and-where
 */
export function isToConsumer(value: unknown): value is ToConsumer {
  if (!isRecord(value)) return false;
  switch (value.t) {
    case "result":
      return isResult(value);
    case "event":
      return typeof value.event === "string";
    case "hold":
      return isWhole(value.token);
    case "stream":
      return isStreamMessage(value);
    default:
      return false;
  }
}

/**
 * Whether `value` is a safe integer of at least 0, as the ids of calls and streams, the tokens
 * of holds, and the counts of taken events are: each counts up from 1 or from 0.
 */
function isWhole(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/**
 * Whether `value` has the fields of a call that a provider's host reads. A deadline is a time on
 * the clock of the thread that made the call, which the receiver can't judge, so every number
 * but `NaN` passes, `Infinity` included, which a call with an input stream carries; the idle
 * timeout of its streams is at least 0, and `Infinity` when its caller set it so.
 */
function isCall(value: Record<string, unknown>): boolean {
  return (
    isWhole(value.id) &&
    typeof value.member === "string" &&
    typeof value.deadline === "number" &&
    !Number.isNaN(value.deadline) &&
    typeof value.idle === "number" &&
    value.idle >= 0 &&
    (value.stream === undefined || isSlot(value.stream))
  );
}

/** Whether `value` has the fields of a call's result that its caller's end reads. */
function isResult(value: Record<string, unknown>): boolean {
  if (!isWhole(value.id)) return false;
  if (value.ok === true) return value.stream === undefined || isSlot(value.stream);
  return value.ok === false && isWireError(value.error);
}

/** Whether `value` is a {@link StreamSlot}: a key, which is text or `null`, and a stream id. */
export function isSlot(value: unknown): value is StreamSlot {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    (typeof value[0] === "string" || value[0] === null) &&
    isWhole(value[1])
  );
}

/**
 * Whether `value` has the fields of a {@link StreamMessage} that the other end of its stream
 * reads. A sending end sends pieces of 1 byte to {@link STREAM_PIECE}, and a receiving end grants
 * the window when the stream opens and then the size of each piece that its reader takes, so a
 * chunk and a credit both lie in that range.
 */
export function isStreamMessage(value: Record<string, unknown>): boolean {
  if (!isWhole(value.s)) return false;
  switch (value.k) {
    case "chunk":
      return (
        value.data instanceof ArrayBuffer &&
        value.data.byteLength >= 1 &&
        value.data.byteLength <= STREAM_PIECE
      );
    case "end":
      return true;
    case "error":
    case "cancel":
      return isWireError(value.error);
    case "credit":
      return (
        Number.isInteger(value.bytes) &&
        (value.bytes as number) >= 1 &&
        (value.bytes as number) <= STREAM_PIECE
      );
    default:
      return false;
  }
}
