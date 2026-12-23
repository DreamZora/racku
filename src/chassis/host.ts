/**
 * The chassis host: what a `chassis` instance's child runs on its main thread. It runs the device
 * in a Worker with the unchanged Worker host, as a `sled` device runs, and does for that Worker
 * what the rack's main thread does for a `sled` Worker: it hands it a control port of its own as
 * its first message, drops what device code posts on the Worker's own channel, and gives the
 * Worker new ends for the data channel, the links, and the counters that the bridge kept.
 *
 * It relays the Worker host's messages to the bridge over the child's IPC channel, walked by the
 * relays' outcomes, so that a message that can't cross gets the outcome of its kind: it drops a
 * log notice whose message passes the bound of a log entry's message, and any notice that can't
 * cross, with its warning for the control port. What the Worker sent on its other channels before
 * it answered a request crosses before the answer. It sends the Worker's counters every 100 ms
 * after the boot, and reports the Worker's end with its close code and its last uncaught error,
 * cut to the bound of a log entry's message.
 *
 * Before anything else it checks that it runs as a bridge's child: with an IPC channel, the
 * channel's token, and on Linux and macOS at the head of a process group of its own; otherwise it
 * prints one line on standard error and exits with code 1, before it loads any device. It removes
 * the token and the channel's variables from the environment that the device's Worker gets,
 * ignores SIGINT, SIGTERM, SIGHUP, and on Windows SIGBREAK, so that the rack stops its devices in
 * order, and ends its process group, or on Windows its own process, as soon as its channel closes,
 * which happens when the rack's process ends, however it ends.
 *
 * On Windows, it makes a job object of its own and joins it before its first message, so before
 * any device code loads: the job holds every process that its device starts, whatever program
 * starts it, detached ones included, and ends them as the child's process ends, however it ends.
 * When it can't, it warns once, after its first message, and runs the device with Bun's job
 * objects alone.
 *
 * Importing this module does nothing: {@link runChassisHost} runs the host. It runs racku's code
 * only, and imports no device code.
 *
 * @decision .agents/decisions/261210_082430-chassis-form.md#how-an-instance-runs
 * @decision .agents/decisions/261210_082430-chassis-form.md#the-channel
 * @decision .agents/decisions/261210_082430-chassis-form.md#the-racks-life
 * @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
 * @decision .agents/decisions/261210_222556-worker-channels.md#the-control-channel
 * @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-childs-build
 * @decision .agents/decisions/261211_025602-chassis-details.md#what-the-relays-check
 * @decision .agents/decisions/261212_043208-chassis-log-data.md#a-log-notice-that-cant-cross
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#the-chassis-form
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#a-refusals-own-error
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#what-ends-with-a-chassis-instance-on-windows
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#a-host-whose-job-object-cant-be-made
 */
import { cutMessage } from "../errors.ts";
import {
  type ControlHandOver,
  type ControlRequest,
  type LogNotice,
  takeWaiting,
} from "../protocol.ts";
import { leadsOwnGroup } from "./group.ts";
import {
  droppedEvent,
  foreignPost,
  forgedControl,
  type Lane,
  LinkRelay,
  malformedDeviceData,
  malformedTo,
  type Outcome,
  outbound,
  refusal,
  relayEntry,
  sendFailure,
} from "./relay.ts";
import { type FailedCall, failedText, joinOwnJob, KERNEL32 } from "./windows.ts";
import {
  COUNTERS_MS,
  type CrossingRequest,
  type HostEnds,
  restorePorts,
  TOKEN_VAR,
  type ToBridge,
} from "./wire.ts";

const WINDOWS = process.platform === "win32";

/**
 * How {@link runChassisHost} runs: the Worker host that it starts, the build that it names, and on
 * Windows the library through which it makes its job object.
 */
export interface HostOptions {
  /** The URL of the Worker host's module, which runs the device. */
  workerUrl: string;
  /** The build that the child's first message names, which must be the rack's. */
  build: string;
  /**
   * The library through which the host makes its job object on Windows: `kernel32.dll`, which
   * racku's own callers leave it, unless a test host names one that doesn't exist, so that the
   * host's own `dlopen` fails and its own fallback runs. Nothing of racku reads it from the
   * environment, a file, or a command line.
   *
   * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#a-host-whose-job-object-cant-be-made
   */
  jobLibrary?: string;
}

/**
 * Runs the chassis host on the child's main thread, as a bridge's child; returns once the host
 * runs, which then lives until its channel closes or the bridge kills its group.
 *
 * It exits with code 1, after one line on standard error and before it loads any device, when the
 * process has no IPC channel, no token in its environment, or on Linux and macOS doesn't lead a
 * process group of its own.
 *
 * On Windows, it joins a job object of its own before its first message, and when it can't, logs
 * a warning after it, once, with the call that failed and its error, and runs the device all the
 * same.
 *
 * @param options The Worker host's module, the build, and the library of the job object.
 * @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
 * @decision .agents/decisions/261210_142909-chassis-processes.md#how-an-executable-runs-as-a-host
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#what-ends-with-a-chassis-instance-on-windows
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#a-host-whose-job-object-cant-be-made
 */
export function runChassisHost(options: HostOptions): void {
  const send = process.send?.bind(process);
  if (send === undefined) {
    refuse("racku: a chassis host runs only as the child of a chassis bridge, over its channel");
  }
  const token = process.env[TOKEN_VAR];
  if (token === undefined) {
    refuse("racku: a chassis host runs only with the token of its bridge's channel");
  }
  // Its kill of its own group, when its channel closes, ends what its device started only when it
  // leads the group.
  if (!WINDOWS && !leadsOwnGroup()) {
    refuse("racku: a chassis host runs only at the head of a process group of its own");
  }
  // The device's Worker and the processes that it starts with this environment don't get them;
  // the environment that the child started with still holds them, as the decision accepts. Bun
  // 1.4.4 puts neither variable of the channel in `process.env`; their deletion guards a release
  // that does.
  delete process.env[TOKEN_VAR];
  delete process.env.NODE_CHANNEL_FD;
  delete process.env.NODE_CHANNEL_SERIALIZATION_MODE;
  for (const signal of WINDOWS
    ? ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"]
    : ["SIGINT", "SIGTERM", "SIGHUP"]) {
    // Ignored, so that a signal for every process of the rack leaves its devices to its ordered
    // stop, and a second signal ends the rack, whose channel's close then ends the child.
    process.on(signal, ignore);
  }
  process.on("disconnect", endSelf);
  const failed = WINDOWS ? joinOwnJob(options.jobLibrary ?? KERNEL32) : undefined;
  send({ token, build: options.build });
  if (failed !== undefined) send({ k: "control", m: jobWarning(failed) } satisfies ToBridge);
  new Host(send as (message: unknown) => boolean, options.workerUrl);
}

/**
 * The warning of a host whose job object couldn't be made, which the rack logs for the device:
 * the processes that its device starts through other programs, and detached ones, can outlive the
 * instance, since only Bun's job objects hold the processes that a Bun process starts without
 * `detached`.
 *
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#a-host-whose-job-object-cant-be-made
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#observation
 */
function jobWarning(failed: FailedCall): LogNotice {
  const pid = process.pid;
  return relayEntry(
    "warn",
    `process ${pid}: its job object couldn't be made, so the processes that its device starts through other programs, and those started detached, can outlive the instance: ${failedText(failed)}`,
    { pid, call: failed.call, error: failed.error },
  );
}

/** Prints one line on standard error and exits with code 1. */
function refuse(line: string): never {
  console.error(line);
  process.exit(1);
}

function ignore(): void {
  // A signal that the host ignores, as its decision has it.
}

/**
 * Ends the host's process group, which it leads, with SIGKILL: the child and what its device
 * started, but what left the group. On Windows, its own process, whose job object ends the rest.
 *
 * @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
 */
function endSelf(): void {
  if (!WINDOWS) {
    try {
      process.kill(-process.pid, "SIGKILL");
    } catch {
      // The group can't be killed: the process ends alone, below.
    }
  }
  process.kill(process.pid, "SIGKILL");
}

/** A link of the device, as the host holds its end of the link's new channel. */
interface HostLink {
  readonly id: number;
  /** The host's end; the device's Worker holds the other. */
  readonly end: MessagePort;
  readonly relay: LinkRelay;
  /** The device at the link's other end, which the host's warnings name. */
  readonly other: string;
  /** The channel and the direction of what the host sends the bridge on the link. */
  readonly lane: Lane;
}

/** Where a message of the device's Worker came from, where a refusal goes back. */
type Source =
  | { readonly kind: "control" }
  | { readonly kind: "data"; readonly port: MessagePort }
  | { readonly kind: "link"; readonly link: HostLink };

const CONTROL: Source = { kind: "control" };

/** The warnings that the host gives once for the instance. */
type Warning = "foreign" | "forged" | "data";

/** The host of one child: the device's Worker, and what it relays for it. */
class Host {
  readonly #send: (message: unknown) => boolean;
  readonly #worker: Worker;
  /** The host's end of the Worker's control port. */
  readonly #control: MessagePort;
  /** The host's end of the data channel, from the boot. */
  #data: MessagePort | undefined;
  /** The counters that the device's Worker feeds, from the boot. */
  #gauge: Int32Array | undefined;
  #counters: ReturnType<typeof setInterval> | undefined;
  readonly #links = new Map<number, HostLink>();
  /** The requests forwarded to the Worker that wait for replies, by id: each one's op or hook. */
  readonly #requested = new Map<number, string>();
  /** The device's name, for the places that the errors of the host's refusals name. */
  #name = "device";
  #bootId: number | undefined;
  /** The Worker's last uncaught error, cut to the bound of a log entry's message. */
  #lastError = "";
  readonly #warned = new Set<Warning>();

  constructor(send: (message: unknown) => boolean, workerUrl: string) {
    this.#send = send;
    // Bun Workers otherwise see the environment of the process's start, which held the token.
    this.#worker = new Worker(workerUrl, { env: { ...process.env } as Record<string, string> });
    const channel = new MessageChannel();
    this.#control = channel.port1;
    this.#worker.postMessage({ op: "control", port: channel.port2 } satisfies ControlHandOver, [
      channel.port2,
    ]);
    // Only device code and its libraries post on the Worker's own channel.
    this.#worker.addEventListener("message", () => this.#warnOnce("foreign", foreignPost()));
    this.#worker.addEventListener("error", (event: Event) => {
      const text = (event as { message?: unknown }).message;
      if (typeof text === "string") this.#lastError = cutMessage(text);
    });
    this.#worker.addEventListener("close", (event: Event) => {
      clearInterval(this.#counters);
      this.#up({ k: "worker", code: (event as CloseEvent).code, error: this.#lastError });
    });
    this.#control.addEventListener("message", (event) =>
      this.#relay((event as MessageEvent<unknown>).data, CONTROL),
    );
    this.#control.start();
    process.on("message", (message: unknown) => this.#fromBridge(message));
  }

  // ---- What the bridge sends ----

  #fromBridge(envelope: unknown): void {
    if (!isRecord(envelope)) return;
    switch (envelope.k) {
      case "control":
        this.#takeControl(envelope.m as CrossingRequest | { op: "answer" });
        return;
      case "data":
        this.#data?.postMessage(envelope.m, buffersOf(envelope.x));
        return;
      case "link": {
        const link = this.#links.get(envelope.id as number);
        // A link that is down or dropped already: its messages are late.
        if (link === undefined) return;
        link.end.postMessage(link.relay.back(envelope.m), buffersOf(envelope.x));
        return;
      }
    }
  }

  /**
   * Passes a request of the rack to the device's Worker with new ports and counters in place of
   * those that the bridge kept, and listens on its ends of them once the request has gone; or an
   * answer to an ask, as it is.
   */
  #takeControl(message: CrossingRequest | { op: "answer" }): void {
    if (message.op === "answer") {
      this.#control.postMessage(message);
      return;
    }
    const { request, transfer, kept } = restorePorts(message as CrossingRequest);
    this.#note(request);
    this.#control.postMessage(request, transfer);
    if (kept !== undefined) this.#hold(kept, request);
    // What comes later on a link that is down or dropped is late, and goes nowhere.
    if (request.op === "down" || request.op === "drop") this.#forget(request.link);
  }

  /** Notes what a request names: its op or hook, for its reply, and the device's name. */
  #note(request: ControlRequest): void {
    this.#requested.set(request.id, request.op === "hook" ? request.hook : request.op);
    if (request.op === "boot") {
      this.#name = request.name ?? request.source;
      this.#bootId = request.id;
    } else if (request.op === "describe") {
      this.#name = request.source;
    }
  }

  #hold(kept: HostEnds, request: ControlRequest): void {
    if (kept.op === "boot") {
      this.#gauge = kept.gauge;
      const port = kept.data;
      this.#data = port;
      const source: Source = { kind: "data", port };
      port.addEventListener("message", (event) =>
        this.#relay((event as MessageEvent<unknown>).data, source),
      );
      port.start();
      // Every 100 ms, so that the main thread's checks of the watchdogs and status() read them.
      // @decision .agents/decisions/261210_082430-chassis-form.md#how-an-instance-runs
      this.#counters = setInterval(() => {
        if (this.#gauge !== undefined) this.#up({ k: "counters", v: new Int32Array(this.#gauge) });
      }, COUNTERS_MS);
      return;
    }
    let link: HostLink;
    if (request.op === "link") {
      // The device's calls go to the provider at the other end, `<device>.<port>`.
      const dot = request.provider.indexOf(".");
      const device = dot < 0 ? request.provider : request.provider.slice(0, dot);
      const where = dot < 0 ? [request.provider] : [device, request.provider.slice(dot + 1)];
      link = {
        id: kept.link,
        end: kept.end,
        relay: new LinkRelay("host", "need"),
        other: device,
        lane: { to: "provider", where },
      };
    } else if (request.op === "attach") {
      // The device's port sends the consumer at the other end its results and events.
      link = {
        id: kept.link,
        end: kept.end,
        relay: new LinkRelay("host", "port"),
        other: request.consumer,
        lane: { to: "consumer", where: [this.#name, request.port], link: true },
      };
    } else {
      return;
    }
    this.#links.set(link.id, link);
    const source: Source = { kind: "link", link };
    link.end.addEventListener("message", (event) =>
      this.#relay((event as MessageEvent<unknown>).data, source),
    );
    link.end.start();
  }

  #forget(id: number): void {
    this.#links.get(id)?.end.close();
    this.#links.delete(id);
  }

  // ---- What the device's Worker sends ----

  /** A message of the device's Worker on its control port, data channel, or a link. */
  #relay(message: unknown, source: Source): void {
    // What the Worker sent before it answered a request crosses before the answer does: the rack
    // ends the instance after some, such as a drain's, and with it what still waits here.
    if (source.kind === "control" && isReply(message)) this.#relayWaiting();
    this.#act(outbound(message, this.#laneOf(source)), source);
  }

  /** Relays what waits on the data channel and on each link, each in its order. */
  #relayWaiting(): void {
    if (this.#data !== undefined) {
      const source: Source = { kind: "data", port: this.#data };
      for (const message of takeWaiting(this.#data)) this.#relay(message, source);
    }
    for (const link of this.#links.values()) {
      const source: Source = { kind: "link", link };
      for (const message of takeWaiting(link.end)) this.#relay(message, source);
    }
  }

  #laneOf(source: Source): Lane {
    switch (source.kind) {
      case "control":
        return { to: "rack", requested: (id) => this.#requested.get(id) };
      case "data":
        return { to: "consumer", where: [this.#name], link: false };
      case "link":
        return source.link.lane;
    }
  }

  /**
   * Does what an outcome of the relays says, as the bridge does: sends what can cross, posts back
   * to the device what a refusal answers, reports a dropped event as taken toward the device, and
   * warns of a malformed message, each once for its link or the instance.
   *
   * @param retried The outcome is that of a refusal of `send()`, so a second one drops it.
   * @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
   * @decision .agents/decisions/261211_025602-chassis-details.md#the-log
   */
  #act(outcome: Outcome, source: Source, retried = false): void {
    switch (outcome.act) {
      case "send":
        for (const message of outcome.back) this.#backTo(source, message);
        this.#sendUp(outcome.message, outcome.x, source, retried);
        return;
      case "back":
        for (const message of outcome.back) this.#backTo(source, message);
        return;
      case "event":
        if (source.kind !== "link") return;
        source.link.end.postMessage(source.link.relay.dropped());
        if (source.link.relay.once("event")) {
          this.#log(droppedEvent(outcome.event, source.link.other, "host"));
        }
        return;
      case "malformed":
        this.#warnMalformed(source);
        return;
    }
  }

  /**
   * Sends a message of the device's Worker to the bridge. A message that `send()` refuses gets the
   * outcome of its kind. Any other error is a failure of the host: it is thrown, so that the
   * child's end names the crash. `process.send()` drops a message on a closed channel without one.
   *
   * @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
   */
  #sendUp(message: unknown, x: ArrayBuffer[], source: Source, retried: boolean): void {
    let envelope: ToBridge;
    if (source.kind === "control") envelope = { k: "control", m: message };
    else if (source.kind === "data")
      envelope = x.length === 0 ? { k: "data", m: message } : { k: "data", m: message, x };
    else
      envelope =
        x.length === 0
          ? { k: "link", id: source.link.id, m: message }
          : { k: "link", id: source.link.id, m: message, x };
    try {
      this.#send(envelope);
    } catch (error) {
      if (sendFailure(error) !== "refused") throw error;
      if (retried) this.#warnMalformed(source);
      else this.#act(refusal(message, this.#laneOf(source)), source, true);
      return;
    }
    if (source.kind === "link") source.link.relay.sent(message);
    if (source.kind === "control") this.#replied(message);
  }

  /** A reply that went to the rack: its request waits no more, and a boot's names the device. */
  #replied(message: unknown): void {
    if (!isReply(message)) return;
    this.#requested.delete(message.id);
    if (message.id !== this.#bootId || message.ok !== true) return;
    const fru = message.value;
    if (isRecord(fru) && typeof fru.name === "string") this.#name = fru.name;
  }

  #backTo(source: Source, message: unknown): void {
    if (source.kind === "control") this.#control.postMessage(message);
    else if (source.kind === "data") source.port.postMessage(message);
    else source.link.end.postMessage(message);
  }

  /** Warns, once for the link or the instance, of a malformed message of the device's Worker. */
  #warnMalformed(source: Source): void {
    if (source.kind === "link") {
      if (source.link.relay.once("to")) this.#log(malformedTo(source.link.other, "host"));
    } else if (source.kind === "data") {
      this.#warnOnce("data", malformedDeviceData("host"));
    } else {
      this.#warnOnce("forged", forgedControl("host"));
    }
  }

  #warnOnce(warning: Warning, notice: unknown): void {
    if (this.#warned.has(warning)) return;
    this.#warned.add(warning);
    this.#log(notice);
  }

  /** Sends a log entry of the host's own to the rack, as a control message of the device's. */
  #log(notice: unknown): void {
    this.#up({ k: "control", m: notice });
  }

  /**
   * Sends a message of the host's own: text and numbers that cross. `process.send()` drops one on a
   * closed channel, and the host then ends its own process.
   */
  #up(envelope: ToBridge): void {
    this.#send(envelope);
  }
}

/** Whether a message of the Worker's control port answers a request, rather than tells the rack. */
function isReply(message: unknown): message is Record<string, unknown> & { id: number } {
  return isRecord(message) && !("op" in message) && typeof message.id === "number";
}

/** The buffers that an envelope lists to move, or none. */
function buffersOf(value: unknown): ArrayBuffer[] {
  return Array.isArray(value) ? (value as ArrayBuffer[]) : [];
}

/** Whether `value` is an object, not an array, whose fields can be read. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
