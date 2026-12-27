/**
 * Call and event counters that `rack.metrics()` returns. Each instance's Worker host keeps them
 * for its device from boot until the instance exits.
 *
 * @decision .agents/decisions/261116_035534-call-metrics.md#reading
 */
import { cutText, RACK_CODES, REPORTED_CODE_MAX } from "./errors.ts";

/**
 * Counters of the byte streams that one RPC member's calls carried, at one end of them.
 *
 * @decision .agents/decisions/261118_071155-backplane-streams.md#observation
 */
export interface StreamMetrics {
  /** Streams that the member's calls carried, in both directions. */
  opened: number;
  /** Of them, the ones that haven't ended yet. */
  open: number;
  /** Bytes this side sent on them. */
  bytesSent: number;
  /** Bytes this side received on them. */
  bytesReceived: number;
  /** Streams that failed or were cancelled, by error code, as {@link countError} keeps them. */
  errors: Record<string, number>;
}

/** Counters of one RPC member of a provided port: the calls the device served. */
export interface ServedRpcMetrics {
  kind: "rpc";
  /** Calls received, including calls from `rack.call`. */
  calls: number;
  /** Calls that succeeded. */
  ok: number;
  /** Failed calls by error code, as {@link countError} keeps them. */
  errors: Record<string, number>;
  /** Calls received and not finished yet: not answered, or answered with streams still open. */
  active: number;
  /** Total time from receipt to reply of the answered calls, in milliseconds. */
  timeMs: number;
  /** The streams of the member's calls; present once a call carried one. */
  streams?: StreamMetrics;
}

/** Counters of one event member of a provided port. */
export interface EmittedEventMetrics {
  kind: "event";
  /** Events whose payload passed validation. */
  emitted: number;
  /**
   * Deliveries that did not happen. An event counts once for each need of a device above for which
   * `queueLimit` events wait already; while that device is replaced, or hasn't told yet what it
   * subscribes to, each event of the port does. It counts once when a new instance emits it before
   * its `activate`.
   */
  dropped: number;
}

/** Counters of one RPC member of a need: the calls the device made. */
export interface CalledRpcMetrics {
  kind: "rpc";
  /** Calls started. */
  calls: number;
  /** Calls that succeeded. */
  ok: number;
  /**
   * Failed calls by error code, `RACK_TIMEOUT` and `RACK_CANCELLED` included, as
   * {@link countError} keeps them.
   */
  errors: Record<string, number>;
  /**
   * Calls started and not finished yet, queued ones included; a call with streams finishes once
   * its result came and its streams ended.
   */
  pending: number;
  /** Calls waiting because the provider's slot is held. */
  queued: number;
  /** Total time from call to result of the finished calls, in milliseconds. */
  timeMs: number;
  /** The streams of the member's calls; present once a call carried one. */
  streams?: StreamMetrics;
}

/** Counters of one event member of a need. */
export interface ReceivedEventMetrics {
  kind: "event";
  /** Events delivered to the device, however many handlers it has. */
  received: number;
}

/** Counters of a provided port, keyed by member name. */
export type PortMetrics = Record<string, ServedRpcMetrics | EmittedEventMetrics>;

/** Counters of a need, keyed by member name. */
export type NeedMetrics = Record<string, CalledRpcMetrics | ReceivedEventMetrics>;

/**
 * The delay of a device's event loop: how late the timer of its event-loop watchdog ran.
 *
 * @decision .agents/decisions/261117_062959-watchdog.md#configuration-and-observation
 */
export interface LoopMetrics {
  /** Delay of the timer's last tick, in ms. */
  delayMs: number;
  /** Largest delay since the instance booted, in ms. */
  maxDelayMs: number;
}

/** Counters of one device's installed instance. */
export interface DeviceMetrics {
  /** Device name. */
  device: string;
  /** Firmware hash of the instance that counted. */
  firmware: string;
  /** Millisecond timestamp of the instance's boot; counters start there. */
  since: number;
  /** How late the device's event loop runs, as the timer of its event-loop watchdog measures. */
  loop: LoopMetrics;
  /** Counters of each provided port, keyed by port name. */
  provides: Record<string, PortMetrics>;
  /** Counters of each need, keyed by need name. */
  needs: Record<string, NeedMetrics>;
}

/**
 * Counters of the calls from outside the rack, through `rack.call`, that the
 * rack's main thread keeps: the same counters as a need's, since the rack is their caller.
 *
 * @decision .agents/decisions/261117_185225-outside-call-metrics.md#decision
 */
export interface OutsideMetrics {
  /** By address, `<device>.<port>`, then by member. */
  ports: Record<string, Record<string, CalledRpcMetrics>>;
  /** Calls to an address or member that didn't exist, which failed with `RACK_NO_ROUTE`. */
  unrouted: number;
}
/** What `rack.metrics()` resolves with. */
export interface RackMetrics {
  /** One entry per device whose installed instance answered, ordered by slot from the bottom up. */
  devices: DeviceMetrics[];
  /** The calls from outside the rack, from its start; empty after `stop()`. */
  outside: OutsideMetrics;
}

/** What an instance reports; the rack adds the device name and firmware hash. */
export type InstanceMetrics = Omit<DeviceMetrics, "device" | "firmware">;

/**
 * How many error codes a counter keeps apart, the first that it counts; racku's own count apart
 * past that too. It counts further ones together, under {@link OTHER_CODES}, so that a device
 * whose errors each have a code of their own fills neither its callers' memory nor the main
 * thread's.
 *
 * @decision .agents/decisions/261224_100858-error-codes-in-counters.md#decision
 */
export const CODES_MAX = 100;

/** What a counter counts the codes past {@link CODES_MAX} under. */
export const OTHER_CODES = "other";

/**
 * A counter of errors by code, which takes any code as a key of its own, `toString`,
 * `constructor`, and `__proto__` included.
 *
 * @decision .agents/decisions/261117_185225-outside-call-metrics.md#decision
 */
export function errorCounts(): Record<string, number> {
  return Object.create(null) as Record<string, number>;
}

/**
 * Counts an error by its code, a long one cut as a report cuts it: the first {@link CODES_MAX}
 * codes and racku's own apart, and further ones together, so that the sum is the number of errors.
 *
 * @param errors A counter that {@link errorCounts} made.
 * @param code The error's code. One that isn't text, as an error of JavaScript code can have,
 *   counts as `RACK_DEVICE_FAULT`, which such an error becomes on its way to another thread.
 */
export function countError(errors: Record<string, number>, code: unknown): void {
  let key = typeof code === "string" ? cutText(code, REPORTED_CODE_MAX) : "RACK_DEVICE_FAULT";
  if (
    errors[key] === undefined &&
    Object.keys(errors).length >= CODES_MAX &&
    !(RACK_CODES as readonly string[]).includes(key)
  ) {
    key = OTHER_CODES;
  }
  errors[key] = (errors[key] ?? 0) + 1;
}
