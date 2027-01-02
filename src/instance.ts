/**
 * The main thread's handle on one device instance: a Worker running `worker.ts`, the main-thread
 * ends of its control port and its data channel, and the Worker's own channel, which carries
 * nothing of racku's but the Worker's first message, the control port.
 *
 * A `chassis` instance's Worker runs the chassis bridge instead, which runs the device in a child
 * process of its own. The main thread drives it through the same requests, replies, data channel,
 * links, and shared counters; it differs only in the Worker that it starts, in how
 * {@link Instance.terminate} ends it, by asking the bridge to end the child, in the bridge's
 * notices, which report the child's process id, its exit, and the end of the bridge's work, and
 * in what the main thread does in the bridge's place when the bridge's Worker ends too soon.
 *
 * @decision .agents/decisions/261116_024226-backplane-links.md#channels
 * @decision .agents/decisions/261116_024226-backplane-links.md#in-flight-calls-holding-and-draining
 * @decision .agents/decisions/261116_024226-backplane-links.md#faults-and-resets
 * @decision .agents/decisions/261117_062959-watchdog.md#feeding-and-checking
 * @decision .agents/decisions/261227_210334-hot-swaps-of-hung-devices.md#what-the-watchdogs-watch
 * @decision .agents/decisions/261117_185131-ending-instances.md#ending-an-instance
 * @decision .agents/decisions/261118_070617-panels-as-devices.md#observation
 * @decision .agents/decisions/261210_222347-long-timeouts.md#where-the-rack-uses-it
 * @decision .agents/decisions/261210_222556-worker-channels.md#what-is-checked-and-where
 * @decision .agents/decisions/261210_222556-worker-channels.md#what-a-failed-check-does
 * @decision .agents/decisions/261210_222556-worker-channels.md#the-control-channel
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
 * @decision .agents/decisions/261210_082430-chassis-form.md#how-an-instance-runs
 * @decision .agents/decisions/261210_082430-chassis-form.md#ending-and-crashes
 * @decision .agents/decisions/261210_082430-chassis-form.md#observation
 * @decision .agents/decisions/261211_025602-chassis-details.md#crash-details
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-log
 * @decision .agents/decisions/261211_025602-chassis-details.md#a-bridge-that-doesnt-end-or-ends-too-soon
 */
import { bridgeUrl, chassisStart, processId } from "./chassis/entries.ts";
import { killGroup, ownGroup, waitGroup } from "./chassis/group.ts";
import { exitCodeText } from "./chassis/wire.ts";
import type { HookName } from "./device.ts";
import { cutMessage, fromWireError, RackError, toWireError } from "./errors.ts";
import type { Firmware } from "./firmware.ts";
import type { InstanceMetrics } from "./metrics.ts";
import { packaged } from "./packaged.ts";
import {
  type AnswerMessage,
  type AskNotice,
  type BridgeNotice,
  type ControlHandOver,
  type ControlNotice,
  type ControlPayload,
  type ControlRequest,
  type DataFromWorker,
  type DataToWorker,
  type EndRequest,
  type Fru,
  fruProblem,
  type InheritedListener,
  type InjectedFault,
  isBridgeNotice,
  isControlNotice,
  isDataFromWorker,
  isReplyValue,
  LISTENER_LIMIT,
  type ListenerReport,
  type LogNotice,
  type Marker,
  type MemberInfo,
  type Reservation,
  type ReserveAsk,
  SHARED_HOOKS,
  SHARED_LENGTH,
  SHARED_LISTENERS,
  SHARED_LOOP,
  SHARED_SERVING,
  SHARED_WATCHDOGS,
  takeWaiting,
  WATCHDOG_LIMIT,
  type WatchdogNotice,
} from "./protocol.ts";
import type { WatchdogStatus } from "./reports.ts";
import { armTimer, LONGEST_TIMER, type LongTimer } from "./timers.ts";

const WORKER_URL = new URL("./worker.ts", import.meta.url).href;

const WINDOWS = process.platform === "win32";

/**
 * How long an instance with listeners has to end its own thread before the rack terminates it, in
 * ms. One whose event loop turns does so at once.
 *
 * @decision .agents/decisions/261226_221627-listener-handover.md#how-an-instance-with-listeners-ends
 */
const OWN_END_MS = 100;

/**
 * How a device's instances run: `sled`, each in a Worker of the rack's process, or `chassis`, each
 * in a child process of its own, which a Worker of the rack's process, the bridge, starts.
 *
 * @decision .agents/decisions/261210_082430-chassis-form.md#declaring-the-form
 */
export type Form = "sled" | "chassis";

/** Where an instance reports what it receives. */
export interface InstanceHost {
  onData(instance: Instance, message: DataFromWorker): void;
  onLog(instance: Instance, notice: LogNotice): void;
  /** The Worker exited; `deliberate` is `true` when the rack terminated it. */
  onExit(instance: Instance, deliberate: boolean, detail: string): void;
  /** A watchdog of the active instance went `timeout` ms without a feed; it is no longer checked. */
  onBite(instance: Instance, name: string, timeout: number): void;
  /** The instance asks to reserve a listener's address; rejects with a `RackError` to refuse. */
  onAsk(instance: Instance, ask: ReserveAsk): Promise<Reservation>;
}

/**
 * A listener of an instance as the main thread reads it: the Worker host's report, with its
 * index and whether it listens, and its counters. `status()` shows it as a `ListenerStatus`.
 */
export interface InstanceListener extends ListenerReport {
  requests: number;
  webSockets: number;
}

export type { WatchdogStatus } from "./reports.ts";

/** A wire from one need of an instance to a provider port. */
export interface Wire {
  provider: string;
  port: string;
}

/** A call from outside the rack that the backplane is routing; see `Backplane`. */
export interface RoutedCall {
  readonly id: number;
  settled: boolean;
}

interface Request {
  /** The kind of request, which decides what the value of its reply must be. */
  op: ControlRequest["op"];
  /** For a hook, which; the Worker host asks the main thread only in `powerOn`. */
  hook: HookName | undefined;
  resolve(value: unknown): void;
  reject(error: unknown): void;
  timer: LongTimer | undefined;
}

/** A watchdog the main thread checks: the event loop's, or one the device armed. */
interface WatchdogState {
  readonly name: string;
  readonly timeout: number;
  /** Index of its feed counter in the shared memory. */
  readonly counter: number;
  /** The counter at the last check. */
  seen: number;
  /** Checks in a row that found no feed. */
  missed: number;
  /** When a check last saw a feed, or when checks began, a millisecond timestamp. */
  fedAt: number;
  timer: ReturnType<typeof setInterval> | undefined;
}

/** The checks without a feed after which a watchdog bites; they run four times per timeout. */
const CHECKS_PER_TIMEOUT = 4;

/**
 * How the timer of a watchdog with this timeout waits from one check to the next: a quarter of
 * the timeout, in `ticks` ticks `every` ms apart, the last of which checks. A timer runs a delay
 * longer than it can wait after 1 ms, so a quarter that is longer passes in equal ticks. A timer
 * drops a delay's fraction, so each tick is its share rounded up to a whole millisecond: four
 * checks span at least the timeout, and less than 1 ms more for each tick.
 *
 * @decision .agents/decisions/261117_062959-watchdog.md#feeding-and-checking
 * @decision .agents/decisions/261210_222347-long-timeouts.md#the-helper
 */
export function checkTicks(timeout: number): { ticks: number; every: number } {
  const quarter = timeout / CHECKS_PER_TIMEOUT;
  const ticks = Math.ceil(quarter / LONGEST_TIMER);
  // The bound is a whole number, so a share within it stays within it rounded up; the bound only
  // guards against a quotient that rounding put a hair above it.
  return { ticks, every: Math.min(Math.ceil(quarter / ticks), LONGEST_TIMER) };
}

/** The errors of requests that the Worker didn't answer in time. */
const UNANSWERED = new WeakSet<object>();

/**
 * Whether `error` failed a request to an instance, such as a hook, because the instance didn't
 * answer within the request's timeout, rather than because the device failed it.
 */
export function timedOut(error: unknown): boolean {
  return typeof error === "object" && error !== null && UNANSWERED.has(error);
}

/** One running instance of a device. */
export class Instance {
  readonly firmware: Firmware;
  /** Name of the slot the instance belongs to; the FRU name once booted. */
  slot: string;
  /** FRU data, set after boot. */
  fru: Fru | undefined;
  /** When its `powerOn` began, by `performance.now()`. */
  began = Number.POSITIVE_INFINITY;
  /** `powerOn` succeeded, so `powerOff` is due. */
  poweredOn = false;
  /** `activate` succeeded and `deactivate` has not run. */
  active = false;
  /**
   * The rack has asked for its `activate`, from when on it can go beyond the state that it restored.
   *
   * @decision .agents/decisions/261226_183908-connected-racks.md#a-state-that-another-instance-went-on-from
   */
  wentOn = false;
  /** Wiring of this instance's needs; set when the instance is assembled into the rack. */
  wiring = new Map<string, Wire>();
  /**
   * The links of this instance's every needs, one for each device they reach, keyed
   * `<need>:<device>`; the backplane sets them when it connects the instance, and keeps them.
   */
  everyWiring = new Map<string, Wire>();
  /** The devices that each every need reaches, as the instance last heard, by need name. */
  everyMembers = new Map<string, MemberInfo[]>();
  /**
   * Calls from outside the rack that this instance hasn't answered, keyed by backplane call id. One
   * that timed out, or that was cancelled, stays until the instance has taken that.
   */
  readonly inFlight = new Map<number, RoutedCall>();
  /** Set once the Worker has exited, or the rack has terminated it. */
  dead = false;
  /** When the rack terminated the Worker, a millisecond timestamp. */
  terminatedAt: number | undefined;
  /** The instance's listeners, as its Worker host last reported them. */
  listenerReports: ListenerReport[] = [];
  /** How the instance runs: in a Worker of the rack's process, or in a child process. */
  readonly form: Form;
  /** The configuration with which it boots. */
  config: unknown;
  /**
   * The process id of a `chassis` instance's child, the first that its bridge reported, which on
   * Linux and macOS is also its process group's; `undefined` until then, and for `sled`.
   */
  pid: number | undefined;

  readonly #worker: Worker;
  /** The main thread's end of the control port, which the Worker's first message handed over. */
  readonly #control: MessagePort;
  readonly #data: MessagePort;
  /** The Worker's end of the data channel, transferred with the boot request. */
  readonly #bootPort: MessagePort;
  /** Shared with the Worker, which counts the calls it serves and the feeds of its watchdogs. */
  readonly #gauge = new Int32Array(
    new SharedArrayBuffer(SHARED_LENGTH * Int32Array.BYTES_PER_ELEMENT),
  );
  /** The timeout of the event-loop watchdog; 0 when watchdogs are off. */
  #loopTimeout = 0;
  /** Watchdogs by the index of their feed counter, in the order they were armed. */
  readonly #watchdogs = new Map<number, WatchdogState>();
  /** The watchdogs are checked: the instance has been active, and hasn't ended. */
  #watching = false;
  /** How many hooks the rack has asked the instance for, of every kind. */
  #hooks = 0;
  /** Which of them the instance still has to answer. */
  #unanswered: number | undefined;
  /** Settles when the Worker's thread has stopped, which can come later than {@link dead}. */
  readonly #closed = Promise.withResolvers<void>();
  readonly #host: InstanceHost;
  readonly #requests = new Map<number, Request>();
  readonly #drainWaiters = new Set<() => void>();
  #nextId = 1;
  #deliberate = false;
  #lastError = "";
  /** Device code posted on the Worker's own channel, and the log said so. */
  #foreign = false;
  /** A message on the control port isn't one that the host sends, and the log said so. */
  #forged = false;
  /** A message on the data channel failed its check, and the log said so. */
  #malformedData = false;
  /** The asks the main thread took from the Worker: the host asks once for each listener. */
  #asks = 0;
  /** The instance only reads what its firmware declares, which the log tells at `debug`. */
  #inspecting = false;
  /** A `chassis` bridge reported its child's exit. */
  #childExited = false;
  /** A `chassis` bridge reported that no process of its child's group runs any more. */
  #bridgeEnded = false;

  /**
   * Starts a Worker for the firmware. The Worker gets a copy of the environment as it is now. For
   * a `chassis` instance, the Worker runs the chassis bridge, which starts the instance's child at
   * once, with that environment.
   *
   * @param firmware The firmware to boot later with {@link boot}.
   * @param slot Name of the slot, or the planned name when the model will decide it.
   * @param host Receiver for data messages, logs, and exits.
   * @param form How the instance runs; `sled` by default.
   */
  constructor(firmware: Firmware, slot: string, host: InstanceHost, form: Form = "sled") {
    this.firmware = firmware;
    this.slot = slot;
    this.#host = host;
    this.form = form;
    // Bun Workers otherwise see the environment of process start, not of this moment.
    // @decision .agents/decisions/261112_043034-device-api.md#device-context
    // In an executable, the Worker host is the one packaged inside it.
    // @decision .agents/decisions/261120_011627-single-executables.md#running-an-executable
    const url = form === "chassis" ? bridgeUrl() : (packaged()?.workerUrl ?? WORKER_URL);
    this.#worker = new Worker(url, { env: { ...process.env } as Record<string, string> });
    // The Worker host takes the control port from its first message, before any device code
    // runs, so that racku's control traffic never passes the Worker's own channel. A chassis
    // bridge takes it the same way, with how to start the instance's child.
    // @decision .agents/decisions/261210_222556-worker-channels.md#the-control-channel
    const control = new MessageChannel();
    this.#control = control.port1;
    const handOver: ControlHandOver = { op: "control", port: control.port2 };
    if (form === "chassis") handOver.chassis = chassisStart();
    this.#worker.postMessage(handOver, [control.port2]);
    const channel = new MessageChannel();
    this.#data = channel.port1;
    this.#bootPort = channel.port2;
    // Only device code and its libraries post on the Worker's own channel, so each message there
    // is dropped unread.
    // @decision .agents/decisions/261122_011655-security-review-fixes.md#code-loading-and-the-files-the-rack-writes
    this.#worker.addEventListener("message", () => this.#dropForeign());
    this.#control.addEventListener("message", (event) => {
      const data = (event as MessageEvent<unknown>).data;
      // Only a chassis bridge posts its notices, which report the child after the end too; the
      // relays drop one that the child posts, and a sled instance's port takes none.
      // @decision .agents/decisions/261211_025602-chassis-details.md#what-the-relays-check
      if (this.form === "chassis" && isBridgeNotice(data)) {
        this.#onBridge(data);
        return;
      }
      // What arrives after the end answers nothing that still waits.
      if (this.dead) return;
      // Code that took the port can post on it too; only the Worker host's messages count.
      if (isControlNotice(data)) this.#onControl(data);
      else this.#dropForged();
    });
    this.#control.start();
    this.#worker.addEventListener("error", (event: Event) => {
      // The HTML standard fires a plain Event, without a message, at a Worker whose script fails
      // to load, where Bun 1.4.4 fires an ErrorEvent. A throw in this listener ends the rack's
      // process, so an event without a message leaves the crash's text as it is.
      const text = (event as { message?: unknown }).message;
      if (typeof text !== "string") return;
      // Cut where it arrives: the crash's line, its error, and the errors of the requests and calls
      // that it fails each join it, and the crash's reported form reads it.
      // @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
      this.#lastError = cutMessage(text);
    });
    this.#worker.addEventListener("close", (event: Event) => {
      const code = (event as CloseEvent).code;
      if (this.form === "chassis") {
        this.#bridgeClosed(code);
        return;
      }
      this.#closed.resolve();
      this.#exit(`exited with code ${code}${this.#lastError ? `: ${this.#lastError}` : ""}`);
    });
    this.#data.addEventListener("message", (event) => {
      this.#takeData((event as MessageEvent<unknown>).data);
    });
    this.#data.start();
  }

  /** Calls the instance is serving, from links and from outside the rack. */
  get serving(): number {
    return Atomics.load(this.#gauge, SHARED_SERVING);
  }

  /** The instance's watchdogs, the event loop's first; none when watchdogs are off. */
  get watchdogs(): WatchdogStatus[] {
    return [...this.#watchdogs.values()].map(({ name, timeout, fedAt }) => ({
      name,
      timeout,
      lastFed: fedAt,
    }));
  }

  /** The instance's listeners, with their requests in flight and open WebSockets. */
  get listeners(): InstanceListener[] {
    return this.listenerReports.map((report) => ({
      ...report,
      requests: Atomics.load(this.#gauge, SHARED_LISTENERS + 2 * report.index),
      webSockets: Atomics.load(this.#gauge, SHARED_LISTENERS + 2 * report.index + 1),
    }));
  }

  /** The longest timeout among the instance's watchdogs, or 0 when it has none. */
  get longestWatchdog(): number {
    let longest = 0;
    for (const { timeout } of this.#watchdogs.values()) longest = Math.max(longest, timeout);
    return longest;
  }

  /**
   * Loads the firmware in the Worker and reads its FRU data.
   *
   * @throws RackError from the Worker; `RACK_INVALID_CONFIG` when the config cannot be cloned;
   *   `RACK_MANIFEST` when the FRU data is malformed, or names another device than `name`, or
   *   without one, its model.
   */
  async boot(options: {
    name: string | undefined;
    u: number;
    config: unknown;
    baseDir: string;
    callTimeout: number;
    /** Timeout of the event-loop watchdog, or 0 to check no watchdogs. */
    watchdog: number;
    /** The most unfinished calls of each need, and the most events waiting on each link. */
    queueLimit: number;
    /** The most entries of one level that the instance logs in a window. */
    logLimit: number;
    timeout: number;
  }): Promise<Fru> {
    this.config = options.config;
    this.#loopTimeout = options.watchdog;
    if (options.watchdog > 0) this.#addWatchdog(SHARED_LOOP, "event loop", options.watchdog);
    const value = await this.request(
      {
        op: "boot",
        firmware: this.firmware.url,
        hash: this.firmware.hash,
        source: this.firmware.source,
        name: options.name,
        u: options.u,
        config: options.config,
        baseDir: options.baseDir,
        callTimeout: options.callTimeout,
        gauge: this.#gauge.buffer as SharedArrayBuffer,
        watchdog: options.watchdog,
        queueLimit: options.queueLimit,
        logLimit: options.logLimit,
        port: this.#bootPort,
      },
      options.timeout,
      "boot",
      [this.#bootPort],
    );
    // The rack keys the instance's supervision by the name, so it must be the one asked for.
    const fru = this.#fru(value, options.name, "boot");
    this.fru = fru;
    this.slot = fru.name;
    return fru;
  }

  /**
   * Loads the firmware and reads what the device declares, without a configuration or a context.
   * The instance can only be terminated afterwards.
   *
   * @decision .agents/decisions/261116_233919-automatic-assembly.md#scanned-manifests
   * @param baseDir The rack's base directory.
   * @param config For needs computed from the configuration, the configuration to compute them
   *   from.
   * @throws RackError `RACK_MANIFEST` when the firmware does not default-export a device, or its
   *   FRU data is malformed; `RACK_HOOK_FAILED` when the Worker does not answer within `timeout`
   *   ms.
   */
  async describe(timeout: number, baseDir: string, config?: unknown): Promise<Fru> {
    this.#inspecting = true;
    const value = await this.request(
      {
        op: "describe",
        firmware: this.firmware.url,
        source: this.firmware.source,
        baseDir,
        config,
      },
      timeout,
      "describe",
    );
    return this.#fru(value, undefined, "describe");
  }

  /**
   * The FRU data that a boot or a describe answered with, which {@link fruProblem} checks. Data
   * that fails it fails the request at once, as the host's own answer can.
   *
   * @throws RackError `RACK_MANIFEST` that says what is wrong with the data.
   * @decision .agents/decisions/261210_082430-chassis-form.md#evidence
   */
  #fru(value: unknown, name: string | undefined, what: string): Fru {
    const problem = fruProblem(value, name);
    if (problem === undefined) return value as Fru;
    throw new RackError("RACK_MANIFEST", `${this.slot}: ${what} answered with ${problem}`);
  }

  /**
   * Runs a lifecycle hook in the Worker. The watchdogs are checked from the end of the first
   * `activate` until the instance ends, but for the time in which a hook runs that the instance has
   * begun, which `timeout` bounds. So one that hangs is bitten also while it is asked for a hook,
   * and one whose hook blocks its thread for longer than a watchdog's timeout isn't.
   *
   * @returns The hook's result (the state, for `snapshot`).
   * @throws RackError `RACK_HOOK_FAILED` when the hook fails, times out, or the instance dies.
   */
  async hook(
    hook: HookName,
    timeout: number,
    extra: {
      state?: unknown;
      from?: string;
      stale?: boolean;
      listeners?: InheritedListener[];
    } = {},
  ): Promise<unknown> {
    // @decision .agents/decisions/261227_210334-hot-swaps-of-hung-devices.md#what-the-watchdogs-watch
    this.#unanswered = ++this.#hooks;
    if (hook === "activate") this.wentOn = true;
    try {
      const value = await this.request({ op: "hook", hook, ...extra }, timeout, hook);
      if (hook === "activate") this.#watch();
      return value;
    } catch (error) {
      const cause =
        error instanceof RackError ? error : new RackError("RACK_HOOK_FAILED", String(error));
      if (cause.code === "RACK_HOOK_FAILED") throw cause;
      // The wrap's message holds the device's message cut to 16,384 characters, and its cause the
      // whole message.
      // @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
      const message = `${this.slot}: ${hook} failed: ${cutMessage(cause.message)}`;
      throw new RackError("RACK_HOOK_FAILED", message, {
        hook,
        cause: { code: cause.code, message: cause.message },
      });
    } finally {
      this.#unanswered = undefined;
    }
  }

  /**
   * Sends a request on the control port and waits for its reply.
   *
   * @param transfer Ports that move to the Worker with the request.
   * @throws RackError from the Worker; `RACK_HOOK_FAILED` after `timeout` ms;
   *   `RACK_DEVICE_FAULT` when the instance is gone or dies first; `RACK_INVALID_CONFIG` when
   *   the request cannot be cloned, which only the boot config can cause.
   */
  request(
    message: ControlPayload,
    timeout: number,
    what: string = message.op,
    transfer: Bun.Transferable[] = [],
  ): Promise<unknown> {
    if (this.dead) {
      return Promise.reject(new RackError("RACK_DEVICE_FAULT", `${this.slot}: instance is gone`));
    }
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = armTimer(timeout, () => {
        this.#requests.delete(id);
        const error = new RackError(
          "RACK_HOOK_FAILED",
          `${this.slot}: ${what} timed out after ${timeout} ms`,
        );
        UNANSWERED.add(error);
        reject(error);
      });
      const hook = message.op === "hook" ? message.hook : undefined;
      this.#requests.set(id, { op: message.op, hook, resolve, reject, timer });
      try {
        this.#control.postMessage({ ...message, id }, transfer);
      } catch {
        // DataCloneError: only the boot config comes from outside the framework.
        timer?.clear();
        this.#requests.delete(id);
        reject(new RackError("RACK_INVALID_CONFIG", `${this.slot}: config cannot be cloned`));
      }
    });
  }

  /**
   * Reads the instance's call and event counters.
   *
   * @throws RackError when the instance is gone or does not answer within `timeout` ms.
   */
  async metrics(timeout: number): Promise<InstanceMetrics> {
    return (await this.request({ op: "metrics" }, timeout)) as InstanceMetrics;
  }

  /**
   * Has the instance's Worker cause a fault on purpose, a crash or a hang; resolves once the
   * Worker has scheduled it, before it happens.
   *
   * @throws RackError when the instance is gone or does not answer within `timeout` ms.
   * @decision .agents/decisions/261119_205416-injected-faults.md#protocol
   */
  async injectFault(kind: InjectedFault, timeout: number): Promise<void> {
    await this.request({ op: "fault", kind }, timeout);
  }

  /**
   * Posts a data-channel message to the Worker.
   *
   * @param transfer Buffers to move with the message instead of copying them.
   * @throws DataCloneError when the message cannot be cloned; no buffer is detached then.
   */
  post(message: DataToWorker, transfer?: ArrayBuffer[]): void {
    if (this.dead) return;
    if (transfer === undefined) this.#data.postMessage(message);
    else this.#data.postMessage(message, transfer);
  }

  /**
   * Waits until every hold marker in `markers` has reached the instance and it serves no call,
   * from links or from outside the rack, from where no more calls may come to it.
   *
   * @param streams Wait until no stream is open at the instance, too.
   * @returns `true` once drained, `false` after `timeout` ms.
   * @decision .agents/decisions/261118_071155-backplane-streams.md#swaps-and-resets
   */
  async drain(timeout: number, markers: Marker[] = [], streams = false): Promise<boolean> {
    if (this.dead) return true;
    let timer: LongTimer | undefined;
    const expired = new Promise<boolean>((resolve) => {
      timer = armTimer(timeout, () => resolve(false));
    });
    const drained = (async () => {
      // The instance tells only of the calls that it has taken, and those from outside the rack come
      // on another port than this request. Once it has answered each, or taken its cancel, it has
      // taken them all, and counts those whose implementations still run.
      if (this.inFlight.size > 0) {
        // Such a call can outlast the drain. So a first request has the instance know what had come
        // to it by now, since the log counts by that what it hasn't taken once it powers off.
        // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-operators-see
        const first = { op: "drain" as const, markers: [], streams: false, first: true };
        this.request(first, timeout).catch(() => {
          // The next request waits for the drain, and fails as this one does.
        });
        await this.#externalDrained();
      }
      try {
        await this.request({ op: "drain", markers, streams }, timeout);
      } catch {
        // The instance died, which ends its calls too, or it did not answer in time.
        if (!this.dead) return false;
      }
      this.#takeWaitingData();
      return true;
    })();
    try {
      return await Promise.race([drained, expired]);
    } finally {
      timer?.clear();
    }
  }

  /**
   * Has a {@link drain} of the instance wait no longer for connections to its listeners that have
   * sent no request.
   */
  hurry(timeout: number): void {
    this.request({ op: "hurry" }, timeout).catch(() => {
      // It has ended, or it doesn't answer, which its drain tells.
    });
  }

  /** Wakes {@link drain} waiters when no call from outside the rack is in flight any more. */
  checkDrained(): void {
    if (this.inFlight.size > 0) return;
    for (const done of [...this.#drainWaiters]) done();
    this.#drainWaiters.clear();
  }

  /**
   * Terminates the Worker on purpose; the exit is not treated as a crash. The instance is gone at
   * once, but its thread may run on: see {@link end}. A `chassis` instance asks its bridge to end
   * its child instead, which the bridge does by killing the child's process group, or on Windows
   * the child, whose job object ends the rest.
   *
   * A `sled` instance with listeners ends its thread itself, and the rack terminates it only when
   * it hasn't within `within` ms. Bun, up to 1.5.0, answers a request without a body with `204 No
   * Content` when another thread terminates the one that is taking it, as if the device had handled
   * it; the thread's own end closes the request's connection instead.
   *
   * @decision .agents/decisions/261210_082430-chassis-form.md#ending-and-crashes
   * @decision .agents/decisions/261226_221627-listener-handover.md#how-an-instance-with-listeners-ends
   */
  terminate(within = OWN_END_MS): void {
    if (this.dead) return;
    this.#deliberate = true;
    this.terminatedAt = Date.now();
    if (this.form === "chassis") {
      try {
        this.#control.postMessage({ op: "end" } satisfies EndRequest);
      } catch {
        // A closed port: the bridge's work is done, and the child has ended.
      }
    } else if (this.listenerReports.length > 0) {
      this.#control.postMessage({ op: "end" } satisfies EndRequest);
      const timer = setTimeout(() => this.#worker.terminate(), within);
      void this.closed.then(() => clearTimeout(timer));
    } else {
      this.#worker.terminate();
    }
    this.#exit("terminated by the rack");
  }

  /**
   * Settles when the Worker's thread has stopped, which can come later than {@link dead}; for a
   * `chassis` instance, once its bridge has reported that no process of its child's group runs.
   */
  get closed(): Promise<void> {
    return this.#closed.promise;
  }

  /**
   * Ends the instance, as {@link terminate} does, and waits for its thread to stop. A Worker that
   * hangs in JavaScript stops within milliseconds, or a tenth of a second when the instance has
   * listeners, but one blocked in native code only when that call returns. Outside Windows, one
   * whose loop calls a native function at each turn, such as `Date.now()`, takes tens of
   * milliseconds, and seconds on a busy machine. A `chassis` instance's thread counts as stopped
   * once its bridge has ended, after its child and its child's process group have.
   *
   * @returns Whether the Worker's thread stopped within `timeout` ms.
   */
  async end(timeout: number): Promise<boolean> {
    this.terminate(Math.min(OWN_END_MS, timeout / 2));
    let timer: LongTimer | undefined;
    const expired = new Promise<boolean>((resolve) => {
      timer = armTimer(timeout, () => resolve(false));
    });
    try {
      return await Promise.race([this.#closed.promise.then(() => true), expired]);
    } finally {
      timer?.clear();
    }
  }

  /** Takes a message of the data channel. */
  #takeData(message: unknown): void {
    if (this.dead) return;
    // Code of the device that took its host's end can post here too, so the backplane reads only
    // what passes the check, and a throw while it does is a fault of racku's own.
    // @decision .agents/decisions/261210_222556-worker-channels.md#what-a-failed-check-does
    if (isDataFromWorker(message)) this.#host.onData(this, message);
    else this.#dropMalformedData();
  }

  /**
   * Takes the results and the pieces of streams that wait on the data channel: what the Worker
   * sent before it answered a drain.
   */
  #takeWaitingData(): void {
    for (const message of takeWaiting(this.#data)) this.#takeData(message);
  }

  #externalDrained(): Promise<void> {
    if (this.inFlight.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.#drainWaiters.add(resolve));
  }

  /**
   * Warns, once for the instance, that a message on its data channel failed its check; later ones
   * are dropped without a warning.
   *
   * @decision .agents/decisions/261210_222556-worker-channels.md#what-a-failed-check-does
   */
  #dropMalformedData(): void {
    if (this.#malformedData) return;
    this.#malformedData = true;
    this.#host.onLog(this, {
      op: "log",
      level: "warn",
      message: "dropped a malformed message that the device sent on its data channel",
    });
  }

  /**
   * Warns, once for the instance, that device code posted on its Worker's own channel, which
   * racku uses for nothing but the Worker's first message.
   */
  #dropForeign(): void {
    if (this.#foreign) return;
    this.#foreign = true;
    this.#host.onLog(this, {
      op: "log",
      level: "warn",
      message: "dropped a message that the device posted on its Worker's channel",
    });
  }

  /**
   * Warns, once for the instance and apart from {@link #dropForeign}, that a message on its control
   * port isn't one that its Worker host sends: only a defect of racku's host, or code that took the
   * port, sends one.
   *
   * @decision .agents/decisions/261210_222556-worker-channels.md#the-control-channel
   */
  #dropForged(): void {
    if (this.#forged) return;
    this.#forged = true;
    this.#host.onLog(this, {
      op: "log",
      level: "warn",
      message: "dropped a message on the device's control port that its Worker host doesn't send",
    });
  }

  #onControl(notice: ControlNotice): void {
    if ("op" in notice) {
      if (notice.op === "watchdog") this.#onWatchdog(notice);
      else if (notice.op === "ask") this.#onAsk(notice);
      else if (notice.op === "listeners") this.listenerReports = notice.listeners;
      else this.#host.onLog(this, notice);
      return;
    }
    const request = this.#requests.get(notice.id);
    if (request === undefined) return;
    // A value that the host doesn't answer the request with came from code that took the port,
    // and the host's own reply still follows.
    if (notice.ok && !isReplyValue(request.op, notice.value)) {
      this.#dropForged();
      return;
    }
    this.#requests.delete(notice.id);
    request.timer?.clear();
    if (notice.ok) request.resolve(notice.value);
    else request.reject(fromWireError(notice.error));
  }

  /**
   * Answers a request of the Worker host, unless the instance is gone. The host asks once for each
   * listener that `ctx.serve` opens, which it can only while `powerOn` runs, so the rack's table
   * of listeners takes at most {@link LISTENER_LIMIT} addresses of an instance.
   *
   * @decision .agents/decisions/261210_082430-chassis-form.md#evidence
   */
  #onAsk(notice: AskNotice): void {
    if (!this.#poweringOn()) {
      this.#dropForged();
      return;
    }
    // The host holds the limit for its serve() calls, which it counts as they are made, at once
    // too; this holds it for asks that code which took the control port posts itself.
    if (this.#asks >= LISTENER_LIMIT) {
      const { hostname, declared } = notice.ask;
      const message = `${this.slot}: ctx.serve: an instance has at most ${LISTENER_LIMIT} listeners`;
      // The refusal goes back to the device's thread, which has the whole host name.
      // @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
      const error = new RackError("RACK_HOOK_FAILED", message, {
        listener: `${cutMessage(hostname)}:${declared}`,
      });
      this.#answer({ op: "answer", id: notice.id, ok: false, error: toWireError(error) });
      return;
    }
    this.#asks++;
    this.#host.onAsk(this, notice.ask).then(
      (value) => this.#answer({ op: "answer", id: notice.id, ok: true, value }),
      (error: unknown) =>
        this.#answer({ op: "answer", id: notice.id, ok: false, error: toWireError(error) }),
    );
  }

  #answer(message: AnswerMessage): void {
    if (this.dead) return;
    this.#control.postMessage(message);
  }

  /** Whether the instance's `powerOn` waits for its reply, which comes after the host's asks. */
  #poweringOn(): boolean {
    for (const request of this.#requests.values()) if (request.hook === "powerOn") return true;
    return false;
  }

  // ---- Watchdogs ----

  /** The device armed a watchdog, or cancelled one. */
  #onWatchdog(notice: WatchdogNotice): void {
    // Only the counters of device watchdogs: below them is the event loop's, above, listeners'.
    const { index } = notice;
    if (!(Number.isInteger(index) && index >= 0 && index < WATCHDOG_LIMIT)) return;
    const counter = SHARED_WATCHDOGS + index;
    this.#stopChecking(this.#watchdogs.get(counter));
    this.#watchdogs.delete(counter);
    if (notice.armed === undefined || this.#loopTimeout === 0 || this.dead) return;
    const watchdog = this.#addWatchdog(counter, notice.armed.name, notice.armed.timeout);
    if (this.#watching) this.#startChecking(watchdog);
  }

  #addWatchdog(counter: number, name: string, timeout: number): WatchdogState {
    const watchdog: WatchdogState = {
      name,
      timeout,
      counter,
      seen: 0,
      missed: 0,
      fedAt: Date.now(),
      timer: undefined,
    };
    this.#watchdogs.set(counter, watchdog);
    return watchdog;
  }

  #watch(): void {
    if (this.#watching || this.#loopTimeout === 0 || this.dead) return;
    this.#watching = true;
    for (const watchdog of this.#watchdogs.values()) this.#startChecking(watchdog);
  }

  #unwatch(): void {
    this.#watching = false;
    for (const watchdog of this.#watchdogs.values()) this.#stopChecking(watchdog);
  }

  #startChecking(watchdog: WatchdogState): void {
    this.#stopChecking(watchdog);
    watchdog.seen = Atomics.load(this.#gauge, watchdog.counter);
    watchdog.missed = 0;
    watchdog.fedAt = Date.now();
    // Counting checks instead of comparing clocks keeps a change of the system clock, or a busy
    // main thread, from making a watchdog bite early.
    const { ticks, every } = checkTicks(watchdog.timeout);
    let ticked = 0;
    const timer = setInterval(() => {
      ticked++;
      if (ticked < ticks) return;
      ticked = 0;
      this.#check(watchdog);
    }, every);
    timer.unref();
    watchdog.timer = timer;
  }

  #stopChecking(watchdog: WatchdogState | undefined): void {
    if (watchdog?.timer === undefined) return;
    clearInterval(watchdog.timer);
    watchdog.timer = undefined;
  }

  #check(watchdog: WatchdogState): void {
    const count = Atomics.load(this.#gauge, watchdog.counter);
    if (count !== watchdog.seen) {
      watchdog.seen = count;
      watchdog.missed = 0;
      watchdog.fedAt = Date.now();
      return;
    }
    if (this.#runsHook()) {
      watchdog.missed = 0;
      return;
    }
    watchdog.missed++;
    if (watchdog.missed < CHECKS_PER_TIMEOUT) return;
    this.#unwatch();
    this.#host.onBite(this, watchdog.name, watchdog.timeout);
  }

  /**
   * Whether a hook runs that the instance has begun, and not only one that waits behind what blocks
   * its event loop. The instance takes them in the order in which the rack asks for them, and a
   * `chassis` child's count comes up to 100 ms late, so only the number of the hook tells that that
   * one has begun, and not that the count has moved. A hook that never reached the host, such as one
   * whose state a chassis relay refuses, would leave the two numbers apart; the rack ends every
   * instance with such a one.
   *
   * @decision .agents/decisions/261227_210334-hot-swaps-of-hung-devices.md#what-the-watchdogs-watch
   */
  #runsHook(): boolean {
    if (this.#unanswered === undefined) return false;
    return Atomics.load(this.#gauge, SHARED_HOOKS) >= this.#unanswered;
  }

  #exit(detail: string): void {
    if (this.dead) return;
    this.#unwatch();
    this.dead = true;
    for (const request of this.#requests.values()) {
      request.timer?.clear();
      request.reject(new RackError("RACK_DEVICE_FAULT", `${this.slot}: instance ${detail}`));
    }
    this.#requests.clear();
    // A chassis bridge reports its child's end on the port after the instance is gone.
    if (this.form === "sled") this.#control.close();
    this.#data.close();
    this.#host.onExit(this, this.#deliberate, detail);
  }

  // ---- The chassis bridge ----

  /**
   * A notice of the instance's chassis bridge: the child's start, its exit, or the end of the
   * bridge's work. The log tells the child's start and exit, at `debug` for an instance that only
   * reads what its firmware declares. An exit that the rack didn't cause is a crash, whose detail
   * the bridge names.
   *
   * @decision .agents/decisions/261211_025602-chassis-details.md#the-log
   * @decision .agents/decisions/261211_025602-chassis-details.md#crash-details
   * @decision .agents/decisions/261211_025602-chassis-details.md#stuck-instances
   */
  #onBridge(notice: BridgeNotice): void {
    const level = this.#inspecting ? "debug" : "info";
    switch (notice.kind) {
      case "spawned": {
        // The first process id only: the one that the bridge started, whose group it kills.
        if (this.pid !== undefined) return;
        const pid = notice.pid;
        this.pid = pid;
        this.#host.onLog(this, {
          op: "log",
          level,
          message: `process ${pid} started`,
          data: JSON.stringify({ pid }),
        });
        return;
      }
      case "exited": {
        if (this.#childExited) return;
        this.#childExited = true;
        // The bridge killed the child's group as it saw the exit, which a stuck entry dates.
        this.terminatedAt ??= Date.now();
        const pid = this.pid;
        if (pid !== undefined) {
          const end =
            notice.signal !== null
              ? `ended by ${notice.signal}`
              : `exited with code ${exitCodeText(notice.code ?? 0)}`;
          const data = JSON.stringify(
            notice.signal !== null ? { pid, signal: notice.signal } : { pid, code: notice.code },
          );
          this.#host.onLog(
            this,
            notice.group === "job"
              ? {
                  op: "log",
                  level,
                  message: `process ${pid} ${end}; its job object ends the rest`,
                  data,
                }
              : {
                  op: "log",
                  level,
                  message: `process ${pid} ${end}; its process group was killed`,
                  data,
                },
          );
        }
        this.#exit(notice.detail);
        return;
      }
      case "ended":
        this.#bridgeEnded = true;
        this.#control.close();
        // The bridge's work is done, and nothing of it is left to wait for.
        this.#worker.terminate();
        this.#closed.resolve();
        return;
    }
  }

  /**
   * The bridge's Worker has ended. After the bridge reported that its work is done, nothing is
   * left to do. Before it reported a cause, its own end names the crash: `bridge exited with code
   * <n>`, with its uncaught error.
   *
   * A bridge that reported its child's process id and ended before it reported that its work is
   * done ended too soon: the main thread acts in its place by {@link #actForBridge}, and the
   * instance's thread counts as stopped once that is done.
   *
   * @decision .agents/decisions/261211_025602-chassis-details.md#crash-details
   * @decision .agents/decisions/261211_025602-chassis-details.md#a-bridge-that-doesnt-end-or-ends-too-soon
   */
  #bridgeClosed(code: number): void {
    if (this.#bridgeEnded) return;
    this.#control.close();
    const left = this.pid === undefined ? undefined : this.#actForBridge(this.pid);
    this.#exit(`bridge exited with code ${code}${this.#lastError ? `: ${this.#lastError}` : ""}`);
    if (left === undefined) this.#closed.resolve();
    else void left.then(() => this.#closed.resolve());
  }

  /**
   * Does what the bridge of the child `pid` would have done once its Worker ended too soon, and
   * logs a warning that says what that is.
   *
   * On Linux and macOS, it kills the child's process group, once and at once, unless the bridge
   * had reported the child's exit, which it reports after it killed the group, so that one thread
   * kills a group once. It then waits until no process of the group runs, as the bridge waits: a
   * process that has ended and that nothing has reaped doesn't count, such as the child itself,
   * which no thread reaps once the Worker that started it has ended. It acts only on the first id
   * that the bridge reported, and only on one above 1 that is neither the rack's own process nor
   * its process group, which it must be able to read; otherwise it kills nothing and waits for
   * nothing.
   *
   * On Windows, it ends nothing and waits for nothing: the child's host ends its own process when
   * its channel closes, which happens as the bridge's Worker ends, and the job objects end the
   * rest. An end or a wait by the id would come after the child's own end, when Windows can have
   * given the id to another process. A bridge that ended after it reported the child's exit ended
   * in time there, and gets no warning.
   *
   * @returns What the instance's end waits for, which the rack bounds by `hookTimeout`, after
   *   which the instance is stuck until it is done; `undefined` when it waits for nothing.
   * @decision .agents/decisions/261210_142909-chassis-processes.md#when-a-bridge-ends-without-ending-its-child
   * @decision .agents/decisions/261211_025602-chassis-details.md#a-bridge-that-doesnt-end-or-ends-too-soon
   * @decision .agents/decisions/261211_025602-chassis-details.md#stuck-instances
   * @decision .agents/decisions/261211_025602-chassis-details.md#the-log
   */
  #actForBridge(pid: number): Promise<void> | undefined {
    const data = JSON.stringify({ pid });
    if (WINDOWS) {
      if (this.#childExited) return undefined;
      this.#host.onLog(this, {
        op: "log",
        level: "warn",
        message: `process ${pid}: its bridge ended before it reported the process's exit; the process's host ends itself, and the job objects end the rest`,
        data,
      });
      return undefined;
    }
    const own = ownGroup();
    if (
      pid <= 1 ||
      pid === process.pid ||
      pid === processId() ||
      own === undefined ||
      pid === own
    ) {
      this.#host.onLog(this, {
        op: "log",
        level: "warn",
        message: `process ${pid}: its bridge ended too soon, and the rack ends nothing and waits for nothing, since the id may name its own process or process group`,
        data,
      });
      return undefined;
    }
    if (this.#childExited) {
      this.#host.onLog(this, {
        op: "log",
        level: "warn",
        message: `process ${pid}: its bridge ended after it killed the process's group, before the group ended; the rack waits for the group to end`,
        data,
      });
    } else {
      try {
        killGroup(pid);
      } catch {
        // The system refused the kill for a reason of its own: the wait below takes the instance
        // for stuck, until the group's processes end.
      }
      // A stuck entry dates the instance from this kill, unless the rack ended it before.
      this.terminatedAt ??= Date.now();
      this.#host.onLog(this, {
        op: "log",
        level: "warn",
        message: `process ${pid}: its bridge ended before it reported the process's exit, so the rack killed the process's group, and waits for the group to end`,
        data,
      });
    }
    // waitGroup() throws only for an id that can't name a child's group, which the checks above
    // rule out; the instance's end settles either way.
    return waitGroup(pid).then(
      () => undefined,
      () => undefined,
    );
  }
}
