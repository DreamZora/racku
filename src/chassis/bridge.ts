/**
 * The chassis bridge: what the Worker of a `chassis` instance runs in the rack's process, in place
 * of the Worker host. It starts the instance's child, which runs the chassis host on its main
 * thread and the unchanged Worker host in a Worker of its own, and stands in for what can't cross
 * a process:
 * - it keeps the rack's ends of the instance's control port, data channel, and links, and sends
 *   each message of theirs over the child's IPC channel, under the link's id, walked by the
 *   relays' outcomes, so that a message that can't cross gets the outcome of its kind;
 * - it passes what the host sends back onto the same ends, checks the host's control messages with
 *   `isControlNotice()`, and writes the counters that the host sends into the instance's shared
 *   counters, which the main thread reads for the watchdogs and `status()`;
 * - it ends the child when the rack asks, or for a cause of its own, by killing the child's
 *   process group on Linux and macOS, or the child on Windows, whose job object ends the rest;
 *   it reports the child's process id, its exit with the cause that names the crash, and when no
 *   process of its group runs any more. On Windows, it reads the whole exit code of a child that
 *   exits with a code, which Bun gives as its low byte, and keeps Bun's code, with a warning, when
 *   the read doesn't give it.
 *
 * Each channel stays first in, first out: the bridge forwards each message from its source's
 * handler at once, sends a request that hands over a port before it listens on the port, and holds
 * everything that it would send in one queue until the child's first message, which must carry
 * the channel's token and the rack's build. What a provider sent on a link crosses before the
 * request that ends the link, which comes on the control port.
 *
 * The bridge doesn't trust the host: code in the child can write to the channel's descriptor. A
 * host message whose envelope, counters, or report fails the bridge's check is a failure of the
 * host, which ends the child; a control message that fails `isControlNotice()`, such as one of the
 * bridge's own kind, is dropped with a warning. The bridge catches its own failures, a frame that
 * Bun can't take among them, with `process.on("uncaughtException")`, which no `error` listener
 * replaces: it kills the child's group, waits for it, and reports the failure as the crash's
 * cause.
 *
 * It runs racku's code only, and imports no device code.
 *
 * @decision .agents/decisions/261210_082430-chassis-form.md#how-an-instance-runs
 * @decision .agents/decisions/261210_082430-chassis-form.md#values-that-cross
 * @decision .agents/decisions/261210_082430-chassis-form.md#ending-and-crashes
 * @decision .agents/decisions/261210_082430-chassis-form.md#the-channel
 * @decision .agents/decisions/261210_082430-chassis-form.md#bounds
 * @decision .agents/decisions/261210_142909-chassis-processes.md#what-ends-with-an-instance
 * @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
 * @decision .agents/decisions/261210_222556-worker-channels.md#the-control-channel
 * @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-childs-build
 * @decision .agents/decisions/261211_025602-chassis-details.md#what-the-relays-check
 * @decision .agents/decisions/261211_025602-chassis-details.md#crash-details
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-log
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#the-chassis-form
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#a-message-that-its-receiver-cant-take
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#a-refusals-own-error
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#the-childs-whole-exit-code-on-windows
 */
import { cutMessage, cutText } from "../errors.ts";
import {
  type ControlRequest,
  controlPortOf,
  isControlNotice,
  type LogNotice,
  SHARED_LENGTH,
  takeWaiting,
} from "../protocol.ts";
import { childEnvironment } from "./child.ts";
import type { ChassisStart } from "./entries.ts";
import { killGroup, waitGroup } from "./group.ts";
import {
  droppedEvent,
  forgedControl,
  type Lane,
  LinkRelay,
  malformedFrom,
  malformedRackControl,
  malformedRackData,
  type Outcome,
  outbound,
  refusal,
  relayEntry,
  sendFailure,
} from "./relay.ts";
import { type ExitCodeRead, failedText, readExitCode } from "./windows.ts";
import {
  exitCodeText,
  type HeldEnds,
  isHello,
  isToBridge,
  NAME_MAX,
  newToken,
  sameToken,
  stripPorts,
  type ToHost,
} from "./wire.ts";

const WINDOWS = process.platform === "win32";

/** A link of the instance, as the bridge holds the rack's end of it. */
interface Link {
  readonly id: number;
  /** The rack's end of the link. */
  readonly end: MessagePort;
  readonly relay: LinkRelay;
  /** The device at the link's other end, which the bridge's warnings name. */
  readonly other: string;
  /** The channel and the direction of what the bridge sends the host on the link. */
  readonly lane: Lane;
}

/** Where a message that the bridge would send the host came from, where a refusal goes back. */
type Source =
  | { readonly kind: "control" }
  | { readonly kind: "data"; readonly port: MessagePort }
  | { readonly kind: "link"; readonly link: Link };

const CONTROL: Source = { kind: "control" };

/** A message that waits for the child's first message. */
interface Waiting {
  readonly envelope: ToHost;
  readonly message: unknown;
  readonly source: Source;
}

/** The warnings that the bridge gives once for the instance. */
type Warning = "rack-data" | "rack-control" | "forged";

/** The main thread's end of the instance's control port is the other end of this one. */
let control: MessagePort | undefined;
/** The build that the child's first message must name: the rack's. */
let build = "";
/** The token of the child's channel, which the child's first message must carry. */
let token = "";
let child: Bun.Subprocess<"ignore", "inherit", "inherit"> | undefined;
/** The child's process id, on Linux and macOS also its process group's. */
let pid: number | undefined;
/** The child's first message passed, so what waits for it goes. */
let greeted = false;
/** What the bridge would send before the child's first message, in order. */
const waiting: Waiting[] = [];
/**
 * The device's name as the bridge knows it, for the places that the errors of its refusals name:
 * the source of the firmware until a boot names the device or answers with its FRU data.
 */
let name = "device";
/** The id of the boot request, whose reply names the device. */
let bootId: number | undefined;
/** The rack's end of the instance's data channel, from its boot. */
let dataPort: MessagePort | undefined;
/** The instance's shared counters, into which the bridge writes the host's. */
let gauge: Int32Array | undefined;
/** The instance's links, by the backplane's id, which it never gives twice. */
const links = new Map<number, Link>();
/** The first cause of the child's end that the bridge learned of, which names the crash. */
let cause: string | undefined;
/** The bridge ends the child: what the rack sends no longer goes to it. */
let ending = false;
/** The host's messages are no longer read: a wrong first message, or a failure of the host. */
let distrusted = false;
/** The kill of the child's group, or on Windows of the child, was sent: once, and never later. */
let killed = false;
/** The child has exited. */
let exited = false;
const warned = new Set<Warning>();

// ---- The first message ----

/**
 * Takes the control port and how to start the child from the Worker's first message, as the
 * Worker host takes its control port, and starts the child. Any other first message ends the
 * Worker with an error, which fails the instance's start as a crash.
 *
 * @decision .agents/decisions/261210_222556-worker-channels.md#the-control-channel
 */
function takeControl(event: MessageEvent<unknown>): void {
  removeEventListener("message", takeControl);
  const port = controlPortOf(event.data);
  const start = chassisOf(event.data);
  if (port === undefined || start === undefined) {
    throw new Error(
      "the bridge's first message must hand over its control port and how to start its child",
    );
  }
  control = port;
  build = start.build;
  // A failure of the bridge's own, such as a frame from the child that Bun can't take, ends the
  // child and names the crash; an `error` listener would leave the Worker to end all the same.
  // Under bun test, the test runner of Bun, up to 1.5.0, calls neither listener, the fifth Bun bug
  // under watch: the failure ends this Worker, and the main thread takes the path of a bridge that
  // ends too soon, killing the child's group in the bridge's place on Linux and macOS, where on
  // Windows the child's host ends its own process as its channel closes.
  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#a-message-that-its-receiver-cant-take
  // @decision .agents/decisions/261216_032223-watching-a-fifth-bun-bug.md#what-racku-does
  process.on("uncaughtException", fail);
  process.on("unhandledRejection", fail);
  port.addEventListener("message", (message) => fromRack((message as MessageEvent<unknown>).data));
  port.start();
  spawnChild(start);
}

addEventListener("message", takeControl);

/** How to start the child, from the first message: a program with its arguments, and a build. */
function chassisOf(value: unknown): ChassisStart | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const start = (value as { chassis?: unknown }).chassis;
  if (typeof start !== "object" || start === null) return undefined;
  const { argv, build } = start as { argv?: unknown; build?: unknown };
  if (!Array.isArray(argv) || argv.length === 0) return undefined;
  if (!argv.every((part) => typeof part === "string") || typeof build !== "string") {
    return undefined;
  }
  return { argv: [...argv] as string[], build };
}

/**
 * Starts the child: in the rack's working directory, with the instance's environment without
 * Bun's no-orphans mode, its options, and its inspector, and with the channel's token; with the
 * rack's standard output and standard error and no standard input, no window on Windows, and on
 * Linux and macOS detached, in a session and a process group of its own.
 *
 * @decision .agents/decisions/261210_142909-chassis-processes.md#what-ends-with-an-instance
 * @decision .agents/decisions/261211_025602-chassis-details.md#buns-options-in-the-child
 */
function spawnChild(start: ChassisStart): void {
  token = newToken();
  try {
    child = Bun.spawn(start.argv, {
      cwd: process.cwd(),
      env: childEnvironment(process.env, token),
      stdio: ["ignore", "inherit", "inherit"],
      ipc: (message) => fromHost(message),
      serialization: "advanced",
      // On Windows, a child that isn't detached stays in the rack's job object, which ends it with
      // the rack.
      detached: !WINDOWS,
      windowsHide: true,
      onExit: (_child, code, signal) => {
        if (child !== undefined) {
          childExited(code, signal);
          return;
        }
        // Bun may call this before Bun.spawn() returns, as its documentation warns: the exit then
        // waits until the bridge has kept the child and reported its process id, so that it kills
        // and waits for the child's group, and reports the exit after the start. A spawn that threw
        // reported its failure instead.
        queueMicrotask(() => {
          if (child !== undefined) childExited(code, signal);
        });
      },
    });
  } catch (error) {
    cause = `process failed to start: ${textOf(error)}`;
    ending = true;
    report(null, null, "none");
    post({ op: "chassis", kind: "ended" });
    return;
  }
  pid = child.pid;
  post({ op: "chassis", kind: "spawned", pid });
}

// ---- What the rack sends ----

/** A message on the control port: a request, an answer to an ask, or the end of the child. */
function fromRack(data: unknown): void {
  if (isRecord(data) && data.op === "end") {
    ending = true;
    killOnce();
    return;
  }
  if (ending) return;
  if (isRecord(data) && data.op === "answer") {
    act(outbound(data, laneOf(CONTROL)), CONTROL);
    return;
  }
  if (!isRecord(data) || typeof data.op !== "string") {
    warnOnce("rack-control", malformedRackControl());
    return;
  }
  takeRequest(data as unknown as ControlRequest);
}

/**
 * Sends a request of the rack to the host without the ports and the counters that it hands over,
 * which the bridge keeps, and listens on them once the request has gone.
 */
function takeRequest(request: ControlRequest): void {
  if (request.op === "boot") {
    name = request.name ?? request.source;
    bootId = request.id;
  } else if (request.op === "describe") {
    name = request.source;
  } else if (request.op === "down" || request.op === "fail") {
    // What the provider sent on the link before crosses before the request does.
    const link = links.get(request.link);
    if (link !== undefined) relayWaiting(link);
  } else if (request.op === "link" || request.op === "drain") {
    // So does what waits on the links that a new one replaces, and what a drain waits for.
    // @decision .agents/decisions/261226_001038-events-across-swaps.md#the-protocol
    for (const link of links.values()) relayWaiting(link);
  }
  const { message, held } = stripPorts(request);
  const outcome = outbound(message, laneOf(CONTROL));
  act(outcome, CONTROL);
  if (held !== undefined) {
    if (outcome.act === "send") hold(held, request);
    else closeHeld(held);
  }
  // What comes later on a link that is down or dropped is late, and goes nowhere.
  if (request.op === "down" || request.op === "drop") forget(request.link);
}

/** Relays what waits on a link, in order. */
function relayWaiting(link: Link): void {
  for (const message of takeWaiting(link.end)) relay(message, { kind: "link", link });
}

/** Keeps what a boot, a link, or an attach request handed over, and listens on it. */
function hold(held: HeldEnds, request: ControlRequest): void {
  if (held.op === "boot") {
    gauge = new Int32Array(held.gauge);
    const port = held.data;
    dataPort = port;
    const source: Source = { kind: "data", port };
    port.addEventListener("message", (event) =>
      relay((event as MessageEvent<unknown>).data, source),
    );
    port.start();
    return;
  }
  let link: Link;
  if (request.op === "link") {
    // The provider at the other end, `<device>.<port>`, sends the device its results and events.
    const dot = request.provider.indexOf(".");
    const device = dot < 0 ? request.provider : request.provider.slice(0, dot);
    const where = dot < 0 ? [request.provider] : [device, request.provider.slice(dot + 1)];
    link = {
      id: held.link,
      end: held.end,
      relay: new LinkRelay("bridge", "need"),
      other: device,
      lane: { to: "consumer", where, link: true },
    };
  } else if (request.op === "attach") {
    // The consumer at the other end sends the device's port its calls.
    link = {
      id: held.link,
      end: held.end,
      relay: new LinkRelay("bridge", "port"),
      other: request.consumer,
      lane: { to: "provider", where: [name, request.port] },
    };
  } else {
    return;
  }
  links.set(link.id, link);
  const source: Source = { kind: "link", link };
  link.end.addEventListener("message", (event) =>
    relay((event as MessageEvent<unknown>).data, source),
  );
  link.end.start();
}

function closeHeld(held: HeldEnds): void {
  if (held.op === "boot") held.data.close();
  else held.end.close();
}

function forget(id: number): void {
  links.get(id)?.end.close();
  links.delete(id);
}

/** A message of the data channel or of a link from the rack's side, which goes to the host. */
function relay(message: unknown, source: Source): void {
  if (ending) return;
  act(outbound(message, laneOf(source)), source);
}

/** The channel and the direction of what the bridge sends the host from `source`. */
function laneOf(source: Source): Lane {
  switch (source.kind) {
    case "control":
      return { to: "device", where: [name] };
    case "data":
      return { to: "provider", where: [name] };
    case "link":
      return source.link.lane;
  }
}

/**
 * Does what an outcome of the relays says: sends what can cross, posts back where a message came
 * from what a refusal answers, reports a dropped event as taken toward its provider, and warns of
 * a malformed message, each once for its link or the instance.
 *
 * @param retried The outcome is that of a refusal of `send()`, so a second one drops it.
 * @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-log
 */
function act(outcome: Outcome, source: Source, retried = false): void {
  switch (outcome.act) {
    case "send":
      backTo(source, outcome.back);
      deliver(envelopeOf(source, outcome.message, outcome.x), outcome.message, source, retried);
      return;
    case "back":
      backTo(source, outcome.back);
      return;
    case "event":
      if (source.kind !== "link") return;
      postOn(source.link.end, source.link.relay.dropped());
      if (source.link.relay.once("event")) {
        post(droppedEvent(outcome.event, source.link.other, "bridge"));
      }
      return;
    case "malformed":
      warnMalformed(source);
      return;
  }
}

/** The envelope in which a message from `source` crosses to the host. */
function envelopeOf(source: Source, m: unknown, x: ArrayBuffer[]): ToHost {
  switch (source.kind) {
    case "control":
      return { k: "control", m: m as Extract<ToHost, { k: "control" }>["m"] };
    case "data":
      return x.length === 0 ? { k: "data", m } : { k: "data", m, x };
    case "link":
      return x.length === 0
        ? { k: "link", id: source.link.id, m }
        : { k: "link", id: source.link.id, m, x };
  }
}

/** Sends an envelope to the host, or keeps it until the child's first message has passed. */
function deliver(envelope: ToHost, message: unknown, source: Source, retried: boolean): void {
  if (ending) return;
  if (!greeted) {
    waiting.push({ envelope, message, source });
    return;
  }
  send(envelope, message, source, retried);
}

/**
 * Sends an envelope over the child's channel. A message that `send()` refuses gets the outcome of
 * its kind, and the channel carries the next one; one that fails on a channel that has closed, or
 * to a child that has exited, is dropped, since the child's end follows and names the crash; any
 * other error is a failure of the bridge.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#a-message-too-large-to-serialize
 */
function send(envelope: ToHost, message: unknown, source: Source, retried: boolean): void {
  try {
    child?.send(envelope);
  } catch (error) {
    switch (sendFailure(error)) {
      case "refused":
        if (retried) warnMalformed(source);
        else act(refusal(message, laneOf(source)), source, true);
        return;
      case "closed":
        return;
      case "failed":
        fail(error);
        return;
    }
  }
  if (source.kind === "link") source.link.relay.sent(message);
}

/** Posts what a refusal answers where its message came from. */
function backTo(source: Source, messages: readonly unknown[]): void {
  const port =
    source.kind === "control" ? control : source.kind === "data" ? source.port : source.link.end;
  for (const message of messages) postOn(port, message);
}

/** Warns, once for the link or the instance, of a malformed message from the rack's side. */
function warnMalformed(source: Source): void {
  if (source.kind === "link") {
    if (source.link.relay.once("from")) post(malformedFrom(source.link.other, "bridge"));
  } else if (source.kind === "data") {
    warnOnce("rack-data", malformedRackData("bridge"));
  } else {
    warnOnce("rack-control", malformedRackControl());
  }
}

function warnOnce(warning: Warning, notice: LogNotice): void {
  if (warned.has(warning)) return;
  warned.add(warning);
  post(notice);
}

// ---- What the host sends ----

/** A message of the child: its first, then the host's envelopes. */
function fromHost(message: unknown): void {
  if (distrusted) return;
  if (!greeted) {
    greet(message);
    return;
  }
  if (!isToBridge(message)) {
    hostFailed();
    return;
  }
  switch (message.k) {
    case "control":
      toRack(message.m);
      return;
    case "data":
      toPort(dataPort, message.m, message.x);
      return;
    case "link": {
      const link = links.get(message.id);
      // A link that is down or dropped already: its messages are late.
      if (link === undefined) return;
      toPort(link.end, link.relay.back(message.m), message.x);
      return;
    }
    case "counters":
      if (gauge === undefined) return;
      for (let index = 0; index < SHARED_LENGTH; index++) {
        Atomics.store(gauge, index, message.v[index] as number);
      }
      return;
    case "worker":
      endFor(
        `exited with code ${message.code}${message.error === "" ? "" : `: ${cutMessage(message.error)}`}`,
      );
      return;
  }
}

/**
 * Checks the child's first message: the channel's token, compared in constant time, and the
 * rack's build. Anything else fails the start, and the bridge reads nothing more of the host.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-childs-build
 */
function greet(message: unknown): void {
  if (!isHello(message) || !sameToken(token, message.token)) {
    distrusted = true;
    endFor(`process ${pid} sent a wrong first message`);
    return;
  }
  if (message.build !== build) {
    distrusted = true;
    endFor(
      `process ${pid} is of build ${cutText(message.build, NAME_MAX)}, not the rack's ${build}`,
    );
    return;
  }
  greeted = true;
  for (const item of waiting.splice(0)) {
    if (ending) return;
    send(item.envelope, item.message, item.source, false);
  }
}

/**
 * Passes a control message of the host to the rack's main thread, which checks it again, when it
 * is one that a Worker host posts, and drops any other, such as one of the bridge's own kind, so
 * that nothing in the child can pose as the bridge.
 */
function toRack(message: unknown): void {
  if (!isControlNotice(message)) {
    warnOnce("forged", forgedControl("bridge"));
    return;
  }
  if (!("op" in message) && message.id === bootId && message.ok) {
    const fru = message.value;
    if (isRecord(fru) && typeof fru.name === "string") name = fru.name;
  }
  post(message);
}

/** Posts a message of the host on the rack's end of a channel, moving the buffers that it lists. */
function toPort(
  port: MessagePort | undefined,
  message: unknown,
  x: ArrayBuffer[] | undefined,
): void {
  if (port === undefined) return;
  try {
    port.postMessage(message, x ?? []);
  } catch {
    // What crossed the channel and its check posts within the process; one that doesn't came of
    // a fault of the host.
    hostFailed();
  }
}

function hostFailed(): void {
  distrusted = true;
  endFor(`process ${pid} failed: its host sent a malformed message`);
}

// ---- The child's end ----

/** A failure of the bridge itself, which names the crash. */
function fail(error: unknown): void {
  endFor(`bridge failed: ${textOf(error)}`);
}

/**
 * Ends the child for a cause of the bridge's, the first that it learns of naming the crash: kills
 * its group, or on Windows the child, unless the child has exited already.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#crash-details
 */
function endFor(why: string): void {
  cause ??= why;
  ending = true;
  killOnce();
}

/**
 * Kills the child's process group with SIGKILL on Linux and macOS, once and at that moment, never
 * later, so that no process that has the id since is reached; on Windows, the child alone, with
 * SIGKILL too, whose job object ends the rest, while it hasn't exited.
 *
 * @decision .agents/decisions/261210_142909-chassis-processes.md#what-ends-with-an-instance
 */
function killOnce(): void {
  if (killed || child === undefined || pid === undefined) return;
  killed = true;
  if (WINDOWS) {
    // Bun ends a Windows process with TerminateProcess for SIGINT, SIGTERM, SIGKILL, and SIGQUIT
    // alike, and reports the signal that it was given, so the log names SIGKILL here too; kill()
    // alone would name SIGTERM.
    // @decision .agents/decisions/261211_025602-chassis-details.md#the-log
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    return;
  }
  try {
    killGroup(pid);
  } catch (error) {
    // The system refused the kill for a reason of its own: the wait for the group then takes the
    // instance for stuck, until the group's processes end.
    cause ??= `bridge failed: ${textOf(error)}`;
  }
}

/**
 * The child has exited: its own end names the crash when the bridge had no cause yet, and on
 * Linux and macOS the bridge kills what is left of its group, unless it did already. It reports
 * the exit, waits on Linux and macOS until no process of the group runs, which passes over those
 * that ended and that nothing reaped, and reports that its work is done.
 *
 * On Windows, an exit that Bun reports with a code and no signal takes the child's whole code
 * first, before the crash's detail, the kill, and the report, as {@link wholeCode} reads it.
 *
 * @decision .agents/decisions/261210_142909-chassis-processes.md#what-ends-with-an-instance
 * @decision .agents/decisions/261211_025602-chassis-details.md#crash-details
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#the-childs-whole-exit-code-on-windows
 */
function childExited(reported: number | null, signal: NodeJS.Signals | number | null): void {
  if (exited) return;
  exited = true;
  const code =
    WINDOWS && signal === null && reported !== null && pid !== undefined
      ? wholeCode(pid, reported)
      : reported;
  const named = signal === null ? null : typeof signal === "number" ? `signal ${signal}` : signal;
  const own =
    named !== null
      ? `process ${pid} ended by ${named}`
      : code !== null
        ? `process ${pid} exited with code ${exitCodeText(code)}`
        : `process ${pid} ended`;
  cause ??= greeted ? own : `${own} before its first message`;
  ending = true;
  killOnce();
  report(code, named, WINDOWS ? "job" : "killed");
  void settle();
}

/**
 * The whole exit code of the Windows child `pid`, whose exit Bun reported with `code`: read in the
 * same task as Bun's report, while Bun still holds its handle to the child, since Bun, up to
 * 1.5.0, gives an exit code's low byte only, the sixth Bun bug under watch, so that `0xC0000005`
 * would read as 5. When the read doesn't give it, the code stays Bun's, and the bridge warns
 * first, before the entry of the child's exit, which follows its report.
 *
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#the-childs-whole-exit-code-on-windows
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#a-sixth-bug-of-buns-under-watch
 */
function wholeCode(pid: number, code: number): number {
  const read = readExitCode(pid, code);
  if (read.kind === "whole") return read.code;
  post(unreadWarning(pid, code, read));
  return code;
}

/**
 * The warning of a read of a child's whole exit code that didn't give it, which the rack logs for
 * the device: the code is Bun's, which may be its low byte, and why.
 *
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#observation
 */
function unreadWarning(
  pid: number,
  code: number,
  read: Exclude<ExitCodeRead, { kind: "whole" }>,
): LogNotice {
  let why: string;
  let data: object;
  switch (read.kind) {
    case "failed":
      why = failedText(read.failed);
      data = { pid, code, call: read.failed.call, error: read.failed.error };
      break;
    case "running":
      why = "a process with its id still runs";
      data = { pid, code, running: true };
      break;
    case "disagrees":
      why = `Windows gave ${exitCodeText(read.whole)}, which doesn't agree with it`;
      data = { pid, code, whole: read.whole };
      break;
  }
  return relayEntry(
    "warn",
    `process ${pid}: its whole exit code wasn't read, so its code is Bun's, ${exitCodeText(code)}, which may be its low byte: ${why}`,
    data,
  );
}

/** Waits until no process of the child's group runs, then reports that the bridge's work is done. */
async function settle(): Promise<void> {
  if (!WINDOWS && pid !== undefined) {
    try {
      await waitGroup(pid);
    } catch {
      // An id that can't name a group, which Bun gives no child: nothing to wait for.
    }
  }
  dataPort?.close();
  for (const link of links.values()) link.end.close();
  links.clear();
  post({ op: "chassis", kind: "ended" });
}

function report(
  code: number | null,
  signal: string | null,
  group: "killed" | "job" | "none",
): void {
  post({
    op: "chassis",
    kind: "exited",
    detail: cause ?? `process ${pid} ended`,
    code,
    signal,
    group,
  });
}

// ---- Helpers ----

/** Posts on the control port, which the main thread keeps open until the bridge's work is done. */
function post(message: unknown): void {
  postOn(control, message);
}

function postOn(port: MessagePort | undefined, message: unknown): void {
  try {
    port?.postMessage(message);
  } catch {
    // Only text and numbers that the bridge made go this way, and a closed port drops them.
  }
}

/** An error's text, cut to the bound of a log entry's message, as a crash's cause holds it. */
function textOf(error: unknown): string {
  let text: string;
  try {
    text = String(error);
  } catch {
    text = Object.prototype.toString.call(error);
  }
  return cutMessage(text);
}

/** Whether `value` is an object, not an array, whose fields can be read. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
